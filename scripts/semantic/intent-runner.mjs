/**
 * L1 语义回归的跑分器（真实模型）。
 *
 * 它只做一件事：把语料逐条喂给**真正的 routeMessage**，看模型判成什么。
 * 不 mock、不修 prompt、不改语料——跑出多少就是多少。
 *
 * 配置（任一来源，按顺序）：
 *   ① 环境变量  MUSE_SEMANTIC_BASE_URL / MUSE_SEMANTIC_API_KEY / MUSE_SEMANTIC_MODEL
 *   ② 本机凭据  C:\Users\<you>\.dsh\.credentials.yaml 里的 MUSE_BENCH_API_KEY
 *
 * 拿不到配置就抛错——**绝不用规则假装通过**。
 */

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { routeMessage } from "../../lib/runtime/routing.js";
import { SAMPLES, MEMBERS, MUST_PASS } from "./intent-corpus.mjs";

const DEFAULT_BASE_URL = "https://api.example.com/v1";
const DEFAULT_MODEL = "deepseek-flash";

/** 从 DSH 凭据文件里挖出 MUSE_BENCH_API_KEY（只在本机跑分时用）。 */
function readCredentialsKey() {
  const candidates = [
    process.env.MUSE_SEMANTIC_CREDENTIALS,
    join(homedir(), ".dsh", ".credentials.yaml"),
  ].filter(Boolean);
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    const hit = /MUSE_BENCH_API_KEY:\s*(\S+)/.exec(text);
    if (hit) return hit[1].replace(/^["']|["']$/g, "");
  }
  return "";
}

export function resolveSemanticConfig() {
  const apiKey = process.env.MUSE_SEMANTIC_API_KEY || readCredentialsKey();
  if (!apiKey) return null;
  return {
    baseUrl: process.env.MUSE_SEMANTIC_BASE_URL || DEFAULT_BASE_URL,
    apiKey,
    model: process.env.MUSE_SEMANTIC_MODEL || DEFAULT_MODEL,
    effort: process.env.MUSE_SEMANTIC_EFFORT || "none",
  };
}

/** 是否具备跑第二层的条件（CI / 无网络环境下会返回 false）。 */
export const semanticEnabled = () => resolveSemanticConfig() !== null;

/**
 * 把 OpenAI 兼容网关包成 DSH 的 `llm`（只需 stream + resolveModelInfo）。
 *
 * 用非流式请求再合成分片：路由只要一次短输出，没必要维护 SSE 解析。
 */
export function createGatewayLlm({ baseUrl, apiKey, model, effort = "none", dropSystem = true }) {
  const url = baseUrl.replace(/\/+$/, "") + "/chat/completions";
  return {
    // 真机教训：judgeIntent 现在**必须**拿到 provider/model（否则宿主返回空流）。
    // 这里把网关自己的身份挂上，跑分调用照样带齐。
    provider: "semantic-gateway",
    model,
    /**
     * 默认**不把 system 消息发出去**，对齐真实宿主的行为。
     *
     * 真机证据：宿主的 llm.stream 不会把 system 字段送到模型，
     * 只有 user 消息有效。跑分如果还发 system，测的就是一条生产上不存在的路径，
     * 会把"判据其实没到模型"这种问题藏起来。要复现旧行为就设 dropSystem=false。
     */
    dropSystem,
    /** 声明档位，让 judgeIntent 能挑最弱的那一档（省推理、省时间）。 */
    async resolveModelInfo() {
      return { reasoning: { efforts: ["none", "low", "high", "max"].map((id) => ({ id })) } };
    },
    stream(options = {}) {
      // 生成器里的 this 不是这个对象，先把开关取出来
      const withSystem = dropSystem === false && Boolean(options.system);
      return (async function* generate() {
        const body = {
          model,
          max_tokens: options.maxTokens || 600,
          messages: [
            ...(withSystem ? [{ role: "system", content: String(options.system) }] : []),
            { role: "user", content: String(options.messages?.[0]?.content?.[0]?.text || "") },
          ],
        };
        if (effort) body.reasoning_effort = effort;
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: options.signal || AbortSignal.timeout(120000),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${String(await res.text()).slice(0, 160)}`);
        }
        const data = await res.json();
        const message = data?.choices?.[0]?.message || {};
        const reasoning = String(message.reasoning_content || message.reasoning || "");
        if (reasoning) yield { type: "reasoning-delta", text: reasoning };
        const content = String(message.content || "");
        if (content) yield { type: "text-delta", text: content };
      })();
    },
  };
}

/** 单条跑一遍。 */
async function runOne(llm, sample) {
  const route = await routeMessage(llm, {
    text: sample.text,
    participants: MEMBERS,
    activeTopic: sample.topic || null,
    provider: llm.provider || "semantic-gateway",
    model: llm.model || "semantic-model",
  });
  const actual = route.executionType;
  const scopeOk = !sample.scope || sample.scope === "any" || sample.scope === route.recipientScope;
  return {
    id: sample.id,
    category: sample.category,
    text: sample.text,
    expect: sample.expect,
    actual,
    scopeExpect: sample.scope || "any",
    scopeActual: route.recipientScope,
    layer: route.layer,
    degraded: route.degraded || [],
    reason: route.reason,
    pass: actual === sample.expect,
    scopeOk,
    why: sample.why,
  };
}

/** 限流并发跑一批语料（默认调参集；留出集通过 samples 传入）。 */
export async function runSemanticSuite({
  llm,
  concurrency = 4,
  onProgress = null,
  samples = SAMPLES,
  checkMustPass = true,
} = {}) {
  const results = new Array(samples.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, samples.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= samples.length) return;
      const sample = samples[index];
      try {
        results[index] = await runOne(llm, sample);
      } catch (error) {
        results[index] = {
          id: sample.id,
          category: sample.category || "-",
          text: sample.text,
          expect: sample.expect,
          actual: "<error>",
          scopeExpect: sample.scope || "any",
          scopeActual: "-",
          layer: "-",
          degraded: [String((error && error.message) || error).slice(0, 120)],
          reason: "",
          pass: false,
          scopeOk: false,
          why: sample.why,
        };
      }
      if (typeof onProgress === "function") onProgress(results[index], results.filter(Boolean).length, samples.length);
    }
  });
  await Promise.all(workers);
  return summarize(results.filter(Boolean), { samples, checkMustPass });
}

/** 汇总：executionType 准确率是硬指标，recipientScope 单独统计。 */
export function summarize(results, { samples = SAMPLES, checkMustPass = true } = {}) {
  const total = results.length;
  const passed = results.filter((item) => item.pass).length;
  const scopePassed = results.filter((item) => item.pass && item.scopeOk).length;

  const byCategory = new Map();
  for (const item of results) {
    const key = item.category || "未分类";
    const bucket = byCategory.get(key) || { total: 0, passed: 0, misses: [] };
    bucket.total += 1;
    if (item.pass) bucket.passed += 1;
    else bucket.misses.push(item);
    byCategory.set(key, bucket);
  }

  // 误开 Topic 是最贵的错误，单独统计
  const falseTopic = results.filter((item) => item.expect === "response" && item.actual === "topic");
  const missedTopic = results.filter((item) => item.expect === "topic" && item.actual === "response");

  /**
   * 验收十句：用户点名要求的那十条措辞，一条都不许错。
   *
   * 按 MUST_PASS 逐条核对（而不是按语料条目），所以「这个方案有什么问题」
   * 这种既是独立语料、又是 b04 前缀的句子不会被重复计数。
   */
  const mustPass = checkMustPass
    ? MUST_PASS.map((text) => {
      const sample = samples.find((item) => item.text === text)
        || samples.find((item) => item.text.startsWith(text));
      const result = sample ? results.find((item) => item.id === sample.id) : null;
      return {
        text,
        id: sample ? sample.id : "<missing>",
        expect: sample ? sample.expect : "?",
        actual: result ? result.actual : "<missing>",
        pass: Boolean(result && result.pass),
      };
    })
    : [];

  return {
    total,
    passed,
    accuracy: total > 0 ? passed / total : 0,
    scopeAccuracy: total > 0 ? scopePassed / total : 0,
    failed: results.filter((item) => !item.pass),
    falseTopic,
    missedTopic,
    byCategory: [...byCategory.entries()].map(([category, value]) => ({ category, ...value })),
    mustPass: {
      total: mustPass.length,
      passed: mustPass.filter((item) => item.pass).length,
      failed: mustPass.filter((item) => !item.pass),
      items: mustPass,
    },
    results,
  };
}

/** 人可以读的报告。 */
export function formatReport(summary, { verbose = true } = {}) {
  const lines = [];
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  lines.push("");
  lines.push("=== L1 语义回归（真实模型）===");
  lines.push(`样本 ${summary.total} 条，executionType 正确 ${summary.passed} 条 → ${pct(summary.accuracy)}`);
  lines.push(`同时 recipientScope 也正确 ${Math.round(summary.scopeAccuracy * summary.total)} 条 → ${pct(summary.scopeAccuracy)}`);
  lines.push(`误开 Topic（最贵的错）${summary.falseTopic.length} 条 / 漏开 Topic ${summary.missedTopic.length} 条`);
  lines.push("");
  lines.push("按类目：");
  for (const bucket of summary.byCategory) {
    lines.push(`  ${String(bucket.category).padEnd(16, " ")} ${bucket.passed}/${bucket.total}`);
  }
  lines.push("");
  lines.push(`验收十句：${summary.mustPass.passed}/${summary.mustPass.total} 通过`);
  if (verbose && summary.failed.length > 0) {
    lines.push("");
    lines.push("判错的样本：");
    for (const item of summary.failed) {
      lines.push(`  [${item.id}] ${item.text}`);
      lines.push(`      期望 ${item.expect} / 实际 ${item.actual}${item.degraded.length > 0 ? `  降级=${item.degraded.join(",")}` : ""}`);
      lines.push(`      理由：${item.reason || "(空)"}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
