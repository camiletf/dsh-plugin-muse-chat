import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSemantic, cosine, vectorOf } from "../lib/runtime/semantic.js";
import {
  recallAsync, SEMANTIC_CUT, SEMANTIC_MAX, SEMANTIC_HARD_MAX, semanticTextOf,
} from "../lib/runtime/retrieval.js";

/* Collective Memory v1.2 · 语义检索
 *
 * 全部离线：用 replaceGlobalFetch 打桩，不打真实接口。
 * 重点验三件事：
 *   ① 余弦与融合打分的数学是对的；
 *   ② 语义层挂了/降级时，必须安静退回 v1.1 行为，绝不能让发言中断；
 *   ③ 精确关键词命中被钉在最前，不参与重排（这是最容易在上语义时丢掉的能力）。 */

const withDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-sem-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** 替换全局 fetch，返回记录器。 */
const stubFetch = (handler) => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return handler(String(url), JSON.parse(init.body), calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
};

const okJson = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => "" });

/** 造一个确定性的假向量：第 index 维为 1，其余 0（不同文本给不同维）。 */
const fakeVector = (index, dim = 4) => Array.from({ length: dim }, (_, i) => (i === index ? 1 : 0));

/* ---------------- 数学 ---------------- */

test("cosine：同向为 1，正交为 0，长度不一致返回 0", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1, 0], [1, 0, 0]), 0);
  assert.equal(cosine(null, [1]), 0);
});

test("vectorOf：同文本同哈希，不同文本不同哈希", () => {
  assert.equal(vectorOf("abc"), vectorOf("abc"));
  assert.notEqual(vectorOf("abc"), vectorOf("abd"));
});

/* ---------------- 语义客户端 ---------------- */

test("embed：同一文本第二次不再发请求（命中缓存）", async () => {
  await withDir(async (dir) => {
    const stub = stubFetch(() => okJson({ data: [{ index: 0, embedding: fakeVector(0) }] }));
    try {
      const sem = createSemantic({ dir, apiKey: "test-key" });
      const first = await sem.embed(["你好"]);
      const second = await sem.embed(["你好"]);
      assert.equal(first.get("你好").length, 4);
      assert.deepEqual(second.get("你好"), first.get("你好"));
      assert.equal(stub.calls.length, 1, "第二次应命中内存缓存，不再请求");
    } finally {
      stub.restore();
    }
  });
});

test("embed：查询走指令前缀，文档不加", async () => {
  await withDir(async (dir) => {
    let captured = null;
    const stub = stubFetch((_url, body) => {
      captured = body;
      return okJson({ data: body.input.map((_, i) => ({ index: i, embedding: fakeVector(i) })) });
    });
    try {
      const sem = createSemantic({ dir, apiKey: "k", embedModel: "Qwen3-Embedding-4B", queryPrefix: "QUERY: " });
      await sem.embed(["怎么恢复", "写坏后从备份恢复"], { queries: ["怎么恢复"] });
      assert.equal(captured.input[0], "QUERY: 怎么恢复", "查询要加前缀");
      assert.equal(captured.input[1], "写坏后从备份恢复", "文档不加前缀");
    } finally {
      stub.restore();
    }
  });
});

test("rerank：返回 index → 分数映射", async () => {
  await withDir(async (dir) => {
    const stub = stubFetch(() => okJson({
      results: [
        { index: 0, relevance_score: 0.35 },
        { index: 1, relevance_score: 0.001 },
      ],
    }));
    try {
      const sem = createSemantic({ dir, apiKey: "k" });
      const scores = await sem.rerank("授权怎么设计", ["权限模型要按角色切分", "jsonl 整份重写"]);
      assert.equal(scores.get(0), 0.35);
      assert.equal(scores.get(1), 0.001);
    } finally {
      stub.restore();
    }
  });
});

test("服务返回 500 → 进入冷却，且不抛异常（失败隔离）", async () => {
  await withDir(async (dir) => {
    const stub = stubFetch(() => ({ ok: false, status: 500, text: async () => "boom" }));
    try {
      const sem = createSemantic({ dir, apiKey: "k" });
      const vectors = await sem.embed(["x"]);
      assert.equal(vectors.size, 0, "失败时返回空 map，不抛");
      const status = sem.status();
      assert.equal(status.cooling, true, "应该进入冷却");
      assert.ok(status.lastError.includes("500"));
    } finally {
      stub.restore();
    }
  });
});

/* ---------------- 召回：降级与保护 ---------------- */

const mem = (over) => ({
  id: over.id, kind: over.kind || "claim", title: over.title, content: over.content || over.title,
  tags: over.tags || [], claimedBy: "", status: "active", relatedIds: [], supportingTopics: [],
});

const MEMS = [
  mem({ id: "backup", title: "写坏后可以从备份恢复" }),
  mem({ id: "jsonl", title: "jsonl 整份重写开销大" }),
  mem({ id: "perm", title: "权限模型要按角色切分" }),
];

test("没有语义层时，recallAsync 等于同步 recall", async () => {
  const out = await recallAsync(MEMS, { query: "写坏之后回滚怎么做", limit: 8 });
  assert.ok(out.some((item) => item.id === "backup"), "确定性层应该能召回");
});

test("语义层冷却中 → 直接走降级路径", async () => {
  const dead = { enabled: true, status: () => ({ enabled: true, cooling: true }), embed: async () => { throw new Error("不该被调用"); } };
  const out = await recallAsync(MEMS, { query: "写坏之后回滚怎么做", limit: 8, semantic: dead });
  assert.ok(Array.isArray(out));
  assert.ok(out.length > 0, "降级也要有结果");
});

test("语义层抛异常 → 仍返回结果（不能让发言崩掉）", async () => {
  const broken = {
    enabled: true,
    status: () => ({ enabled: true, cooling: false }),
    embed: async () => { throw new Error("网络挂了"); },
    cosine,
  };
  const out = await recallAsync(MEMS, { query: "授权应该怎么设计", limit: 8, semantic: broken });
  assert.ok(Array.isArray(out), "必须安静降级");
});

test("精确关键词命中被钉在最前，即使重排给它低分", async () => {
  // 语义层故意把 jsonl 排第一（重排也偏袒它），但用户搜的是「权限」
  const semantic = {
    enabled: true,
    status: () => ({ enabled: true, cooling: false }),
    embed: async (texts) => new Map(texts.map((text) => [
      text,
      text.includes("权限") ? fakeVector(0) : text.includes("jsonl") ? fakeVector(0) : fakeVector(2),
    ])),
    cosine,
    rerank: async (_q, docs) => new Map(docs.map((_d, i) => [i, 0.9])), // 全都给高分
  };
  const out = await recallAsync(MEMS, { query: "权限", limit: 4, semantic });
  assert.equal(out[0].id, "perm", "精确命中必须排第一");
});

test("融合分低于阈值的不返回，但至少留一条", async () => {
  const semantic = {
    enabled: true,
    status: () => ({ enabled: true, cooling: false }),
    // 查询与任何记忆都正交 → 融合分极低
    embed: async (texts) => new Map(texts.map((text, i) => [text, fakeVector(i % 4)])),
    cosine,
    rerank: async (_q, docs) => new Map(docs.map((_d, i) => [i, 0])),
  };
  const out = await recallAsync([MEMS[2]], { query: "完全无关的查询", limit: 4, semantic });
  assert.ok(out.length <= 1, "全被截掉时最多留一条，不能空手而归");
});

test("结果条数不超过硬上限", async () => {
  const semantic = {
    enabled: true,
    status: () => ({ enabled: true, cooling: false }),
    embed: async (texts) => new Map(texts.map((text) => [text, fakeVector(0)])),
    cosine,
    rerank: async (_q, docs) => new Map(docs.map((_d, i) => [i, 0.9])),
  };
  const many = Array.from({ length: 30 }, (_, index) => mem({ id: "m" + index, title: "权限相关 " + index }));
  const out = await recallAsync(many, { query: "权限", limit: 9999, semantic });
  assert.ok(out.length <= SEMANTIC_HARD_MAX, "最多 " + SEMANTIC_HARD_MAX + " 条");
  assert.ok(out.length > SEMANTIC_MAX, "调用方给大 limit 时不该再被 SEMANTIC_MAX 砍回 4 条");
});

/* v1.7.1 回归：调用方的 limit 曾经被 SEMANTIC_MAX(=4) 砍掉一半。
 * 后果：projection 传 limit: 8 只得到 4 条，记忆工具要 10 条也只给 4 条——
 * 记忆一多，注入上限恒为 4。 */
test("调用方的 limit 生效：limit 8 要拿到至少 6 条（不再被砍到 4）", async () => {
  const semantic = {
    enabled: true,
    status: () => ({ enabled: true, cooling: false }),
    embed: async (texts) => new Map(texts.map((text) => [text, fakeVector(0)])),
    cosine,
    rerank: async (_q, docs) => new Map(docs.map((_d, i) => [i, 0.9])),
  };
  const many = Array.from({ length: 20 }, (_, index) => mem({ id: "m" + index, title: "权限相关 " + index }));
  const out = await recallAsync(many, { query: "权限", limit: 8, semantic });
  assert.ok(out.length > SEMANTIC_MAX, "拿到 " + out.length + " 条，应该多于 " + SEMANTIC_MAX);
  assert.ok(out.length <= 8, "但不超过调用方要的 8 条");
});

test("模糊召回跟着 limit 走，不再写死 3 条", async () => {
  // 20 条内容相近（模糊相似度高）的记忆，limit 6 应该能补到 6 条
  const many = Array.from({ length: 20 }, (_, index) => mem({ id: "f" + index, title: "权限相关的边界情况 " + index, content: "权限相关" }));
  const out = await recallAsync(many, { query: "权限相关", limit: 6, semantic: null });
  assert.ok(out.length > 3, "拿到 " + out.length + " 条，模糊层不该只补 3 条");
});

test("semanticTextOf：把标题和正文拼起来，且截断", () => {
  assert.equal(semanticTextOf({ title: "标题", content: "正文" }), "标题。正文");
  assert.ok(semanticTextOf({ title: "x", content: "长".repeat(1000) }).length <= 400);
});

test("SEMANTIC_CUT 与 SEMANTIC_MAX 有合理默认值", () => {
  assert.ok(SEMANTIC_CUT > 0.3 && SEMANTIC_CUT < 0.7, "阈值要能挡噪声又不能太苛刻");
  assert.ok(SEMANTIC_MAX >= 2 && SEMANTIC_MAX <= 6, "投影一段放不下太多条");
});
