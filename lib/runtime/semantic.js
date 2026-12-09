/**
 * Muse 群聊 · 语义检索（Collective Memory v1.2）
 *
 * 两条能力，都走 gateway-staging 的 OpenAI 兼容接口：
 *   · embedding（bge-m3，1024 维）——负责「召回」，把查询和记忆放到同一空间比距离
 *   · rerank（bge-reranker-v2-m3）——负责「排序」，对候选重新打分
 *
 * 为什么必须两个都要（2026-11-25 实测）：
 *   查询「授权应该怎么设计」：
 *     对「权限模型要按角色切分」 cosine 0.677  ← 对
 *     对「jsonl 整份重写开销大」   cosine 0.487  ← 错，但没差多少
 *   同一对用 reranker：
 *     对「权限模型…」 0.351
 *     对「jsonl…」    0.001     ← 差 300 倍
 *   只用 cosine + 绝对阈值分不开；reranker 才能把噪声压下去。
 *
 * 失败隔离：任何一步失败都不阻塞发言——降级回 v1.1 的确定性召回，并记一次告警。
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 默认端点只是占位：真正用的时候由配置或 MUSE_SEMANTIC_BASE 指定
const DEFAULT_BASE = process.env.MUSE_SEMANTIC_BASE || "https://api.example.com/v1";
/**
 * 默认 embedding 模型（2026-11-25 用 bench/retrieval-eval.mjs 实测选定）：
 *
 *   模型                        通过    精确率  噪声
 *   v1.1 基线（无语义）          13/15   77%    0.6
 *   bge-m3                     15/15   69%    1.0
 *   bge-large-zh-v1.5          15/15   69%    1.0
 *   Qwen3-Embedding-4B +指令   15/15   79%    0.7   ← 选它
 *   text-embedding-3-small     15/15   69%    1.0
 *
 * 两个反直觉的点：
 *   · Qwen3 必须给查询加指令前缀，不加时 top1 只有 6/8（加了 7/8）；
 *   · text-embedding-3-small 的输出和 bge-m3 完全一致——gateway-staging 把它别名到了同一个后端，
 *     别为它多付钱。
 *
 * 代价：Qwen3 是 2560 维（bge-m3 1024），向量缓存大 2.5 倍。
 */
const DEFAULT_EMBED_MODEL = "Qwen3-Embedding-4B";

/** Qwen3-Embedding 的查询指令前缀；文档侧不加。 */
const DEFAULT_QUERY_PREFIX =
  "Instruct: 给定用户的运维问题，找出语义相关的历史记忆条目\nQuery: ";
const DEFAULT_RERANK_MODEL = "bge-reranker-v2-m3";

/** 向量存成 base64 的 Float32：1024 维 = 4KB 二进制 ≈ 5.4KB 文本，比 JSON 数组省一半。 */
const encodeVector = (vector) => Buffer.from(new Float32Array(vector).buffer).toString("base64");
const decodeVector = (text) => {
  const buf = Buffer.from(String(text || ""), "base64");
  if (buf.length % 4 !== 0) return null;
  return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4));
};

export const vectorOf = (text) => createHash("sha1").update(String(text || "")).digest("hex");

/** 余弦相似度（两个向量都已归一化时等于点积，但这里不假设归一）。 */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    na += a[index] * a[index];
    nb += b[index] * b[index];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const DEFAULT_DIR = () => process.env.MUSE_CHAT_DIR || join(homedir(), ".dsh", "muse-chat-rooms");

/**
 * @param {object} options
 * @param {object} [options.ctx]        Cordis context（用来取凭据）
 * @param {string} [options.apiKey]     直接给 key（测试用）
 * @param {string} [options.baseUrl]
 * @param {string} [options.dir]        向量缓存目录
 * @param {boolean} [options.enabled]
 */
export function createSemantic(options = {}) {
  const dir = options.dir || DEFAULT_DIR();
  const cacheFile = options.cacheFile || join(dir, "embeddings.jsonl");
  const baseUrl = String(options.baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  // 允许用环境变量换模型（做对照实验用；生产默认 bge-m3）
  const embedModel = options.embedModel || process.env.MUSE_EMBED_MODEL || DEFAULT_EMBED_MODEL;
  const rerankModel = options.rerankModel || process.env.MUSE_RERANK_MODEL || DEFAULT_RERANK_MODEL;
  // 有些模型（Qwen3-Embedding）需要给查询加指令前缀才发挥得出来
  const queryPrefix = options.queryPrefix !== undefined
    ? options.queryPrefix
    : (process.env.MUSE_EMBED_QUERY_PREFIX !== undefined
      ? process.env.MUSE_EMBED_QUERY_PREFIX
      : (embedModel === DEFAULT_EMBED_MODEL ? DEFAULT_QUERY_PREFIX : ""));
  const enabled = options.enabled !== false;

  /** 文本哈希 -> 向量（内存缓存；落盘持久化） */
  const vectors = new Map();
  /** 失败后的冷却截止时间：服务挂了不要每轮都等超时 */
  let cooldownUntil = 0;
  let lastError = "";
  let keyCache = null;

  // 载入磁盘缓存
  if (existsSync(cacheFile)) {
    try {
      for (const line of readFileSync(cacheFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (record && record.t === "vec" && record.h && record.v) {
          const vector = decodeVector(record.v);
          if (vector) vectors.set(`${record.m}:${record.h}`, vector);
        }
      }
    } catch {
      /* 缓存坏了就当空的，不影响主流程 */
    }
  }

  const persistVector = (hash, vector) => {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        cacheFile,
        JSON.stringify({ t: "vec", m: embedModel, h: hash, v: encodeVector(vector), at: new Date().toISOString() }) + "\n",
      );
    } catch {
      /* 写缓存失败不影响本次检索 */
    }
  };

  /** 取 API key：先问 DSH 凭据服务，再退回环境变量。 */
  const apiKey = async () => {
    if (options.apiKey) return options.apiKey;
    if (keyCache !== null) return keyCache;
    keyCache = "";
    try {
      const credentials = options.ctx && typeof options.ctx.get === "function"
        ? options.ctx.get("credentials")
        : null;
      if (credentials && typeof credentials.resolve === "function") {
        const hit = await credentials.resolve("MUSE_SEMANTIC_API_KEY");
        const value = hit && typeof hit === "object" ? hit.value : hit;
        if (typeof value === "string" && value.trim()) keyCache = value.trim();
      }
    } catch {
      /* 没有凭据服务就走环境变量 */
    }
    if (!keyCache && process.env.MUSE_SEMANTIC_API_KEY) keyCache = String(process.env.MUSE_SEMANTIC_API_KEY).trim();
    return keyCache;
  };

  const cooling = () => Date.now() < cooldownUntil;
  const fail = (error) => {
    lastError = String((error && error.message) || error).slice(0, 200);
    // 退避 60 秒：服务抖动时不要每轮都卡超时
    cooldownUntil = Date.now() + 60_000;
  };

  const post = async (path, body) => {
    const key = await apiKey();
    if (!key) throw new Error("没有可用的 MUSE_SEMANTIC_API_KEY");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(baseUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status} ${text.slice(0, 120)}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * 批量取向量。已经算过的直接命中缓存。
   * @returns {Promise<Map<string, number[]>>} 文本 -> 向量（失败的文本不在 map 里）
   */
  /**
   * 批量取向量。已经算过的直接命中缓存。
   *
   * @param {string[]} texts
   * @param {{ queries?: string[] }} [opts] queries 里的文本会加上 queryPrefix。
   *   为什么区分：Qwen3-Embedding 这类模型要求「查询加指令、文档不加」，
   *   两边用同一种编码方式会明显掉分（实测 margin 0.132 → 0.169）。
   * @returns {Promise<Map<string, number[]>>} 文本 -> 向量（失败的文本不在 map 里）
   */
  const embed = async (texts, opts = {}) => {
    const out = new Map();
    if (!enabled || cooling()) return out;
    const list = [...new Set((Array.isArray(texts) ? texts : []).map((t) => String(t || "").trim()).filter(Boolean))];
    if (list.length === 0) return out;

    const querySet = new Set((Array.isArray(opts.queries) ? opts.queries : []).map((t) => String(t || "").trim()));
    const keyOf = (text) => {
      const encoded = querySet.has(text) && queryPrefix ? queryPrefix + text : text;
      return `${embedModel}:${vectorOf(encoded)}`;
    };

    const missing = [];
    for (const text of list) {
      const hit = vectors.get(keyOf(text));
      if (hit) out.set(text, hit);
      else missing.push(text);
    }
    if (missing.length === 0) return out;

    try {
      const inputs = missing.map((text) => (querySet.has(text) && queryPrefix ? queryPrefix + text : text));
      const payload = await post("/embeddings", { model: embedModel, input: inputs });
      const rows = Array.isArray(payload && payload.data) ? payload.data : [];
      for (const row of rows) {
        const index = Number(row && row.index);
        const vector = row && row.embedding;
        if (!Number.isInteger(index) || !Array.isArray(vector) || vector.length === 0) continue;
        const text = missing[index];
        if (!text) continue;
        vectors.set(keyOf(text), vector);
        persistVector(vectorOf(inputs[index]), vector);
        out.set(text, vector);
      }
    } catch (error) {
      fail(error);
    }
    return out;
  };

  /**
   * 对候选重新打分。失败返回 null（调用方保持原顺序）。
   * @returns {Promise<Map<number, number>|null>} 候选下标 -> 相关度
   */
  const rerank = async (query, documents) => {
    if (!enabled || cooling()) return null;
    const queryText = String(query || "").trim();
    const docs = (Array.isArray(documents) ? documents : []).map((d) => String(d || "").slice(0, 400));
    if (!queryText || docs.length === 0) return null;
    if (docs.length === 1) {
      // 只有一个候选时没必要花一次调用
      return new Map([[0, 1]]);
    }
    try {
      const payload = await post("/rerank", { model: rerankModel, query: queryText, documents: docs });
      const rows = Array.isArray(payload && payload.results) ? payload.results : [];
      const scores = new Map();
      for (const row of rows) {
        const index = Number(row && row.index);
        const score = Number(row && row.relevance_score);
        if (Number.isInteger(index) && Number.isFinite(score)) scores.set(index, score);
      }
      return scores.size > 0 ? scores : null;
    } catch (error) {
      fail(error);
      return null;
    }
  };

  return {
    enabled,
    baseUrl,
    embedModel,
    rerankModel,
    cacheFile,
    embed,
    rerank,
    cosine,
    /** 供诊断：当前是否可用、上次错误、缓存条数 */
    status: () => ({
      enabled,
      cooling: cooling(),
      lastError,
      cachedVectors: vectors.size,
      hasKey: Boolean(options.apiKey) || Boolean(keyCache) || Boolean(process.env.MUSE_SEMANTIC_API_KEY),
    }),
  };
}
