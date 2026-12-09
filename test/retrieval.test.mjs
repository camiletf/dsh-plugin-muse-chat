import test from "node:test";
import assert from "node:assert/strict";

import { termsOf, keywordRecall, expandByRelations, mergeUnique, recall } from "../lib/runtime/retrieval.js";
import { createProjection } from "../lib/runtime/projection.js";

/* Collective Memory v1.0 · M6：检索
 *
 * 三层召回，全部确定性：tag 命中 → 关键词召回 → 关联扩展。
 * 语义 Top-K 明确不在这里。 */

const mem = (over) => ({
  id: over.id,
  kind: over.kind || "claim",
  title: over.title,
  content: over.content || over.title,
  tags: over.tags || [],
  status: over.status || "active",
  claimedBy: over.claimedBy || "",
  relatedIds: over.relatedIds || [],
  supportingTopics: over.supportingTopics || [],
  requestId: over.requestId,
});

const ARCHITECT = { id: "p1", name: "架构师", snapshot: { capabilities: ["architect"] } };

/* ---------------- 分词 ---------------- */

test("termsOf：英文标识符按整词，中文按 2 字窗", () => {
  const terms = termsOf("jsonl 的回滚怎么做 sqlite3");
  assert.ok(terms.includes("jsonl"));
  assert.ok(terms.includes("sqlite3"));
  assert.ok(terms.includes("回滚"));
  assert.ok(terms.includes("怎么"));
  assert.ok(!terms.includes("的"), "单字不成窗");
});

test("termsOf：方案讨论里的短标识符要能抽到——「方案 A」「选 B」「版本 v1」", () => {
  // 这些是方案讨论里最常见的指代；直接把最短长度降到 1 会放进 the/a/of，
  // 所以只在「方案/选/用/版本」这类引导词后面才单独成词。
  assert.ok(termsOf("方案 A 有兼容性问题").includes("a"));
  assert.ok(termsOf("存储为什么选 B").includes("b"));
  assert.ok(termsOf("选 A").includes("a"));
  assert.ok(termsOf("版本 v1 和 P0").includes("v1"));
  // 孤立的短编号没有引导词，不抽——噪声大于信号
  assert.ok(!termsOf("版本 v1 和 P0").includes("p0"));
});

test("termsOf：太短的英文词被丢弃（避免 the/a/of 之类的噪声）", () => {
  assert.deepEqual(termsOf("a an to of api"), ["api"]);
  assert.deepEqual(termsOf(""), []);
});

/* ---------------- 关键词召回 ---------------- */

test("关键词召回：用户问到的词出现在记忆里就能召回，与 tag 无关", () => {
  // 这就是 M5 实测里召不回的场景：tag 里没有「回滚」
  const memories = [
    mem({ id: "a", title: "大表加索引要先验证回滚", tags: ["storage", "jsonl"] }),
    mem({ id: "b", title: "接口返回 500", tags: ["api"] }),
  ];
  const hits = keywordRecall(memories, "回滚怎么办");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].item.id, "a", "「回滚」出现在标题里，应该能召回");
  assert.equal(hits[0].score, 1);
});

test("关键词召回：命中多的排前面", () => {
  const memories = [
    mem({ id: "weak", title: "提到 jsonl 一次" }),
    mem({ id: "strong", title: "jsonl 迁移到 sqlite 的回滚方案", content: "jsonl 回滚" }),
  ];
  const hits = keywordRecall(memories, "jsonl 回滚");
  assert.equal(hits[0].item.id, "strong");
  assert.ok(hits[0].score > hits[1].score);
});

test("关键词召回：superseded 的不召回，空查询返回空", () => {
  const memories = [mem({ id: "old", title: "回滚旧方案", status: "superseded" })];
  assert.deepEqual(keywordRecall(memories, "回滚"), []);
  assert.deepEqual(keywordRecall(memories, ""), []);
});

/* ---------------- 关联扩展 ---------------- */

test("关联扩展：命中的决策 → 带出它关联的依据", () => {
  const memories = [
    mem({ id: "d1", kind: "decision", title: "采用方案 B", relatedIds: ["c1"] }),
    mem({ id: "c1", kind: "claim", title: "方案 A 有兼容性问题" }),
    mem({ id: "x", kind: "claim", title: "无关的一条" }),
  ];
  const seeds = [memories[0]];
  const expanded = expandByRelations(seeds, memories, []);
  assert.deepEqual(expanded.map((item) => item.id), ["c1"], "应带出决策的依据，不带动无关的");
});

test("关联扩展：同一次讨论产生的记忆一起带出", () => {
  const memories = [
    mem({ id: "a", title: "jsonl 会穿插脏数据", requestId: "req-1" }),
    mem({ id: "b", title: "选型缺关键前提", requestId: "req-1" }),
    mem({ id: "c", title: "另一场讨论的", requestId: "req-2" }),
  ];
  const expanded = expandByRelations([memories[0]], memories, []);
  assert.deepEqual(expanded.map((item) => item.id), ["b"]);
});

test("关联扩展：沿 Topic 的 relatedTopics 走到相邻段的记忆", () => {
  const memories = [
    mem({ id: "a", title: "存储选型用 jsonl", supportingTopics: ["tp1"] }),
    mem({ id: "b", title: "回滚要先验证", supportingTopics: ["tp2"] }),
  ];
  const topics = [{ id: "tp1", relatedTopics: ["tp2"] }];
  const expanded = expandByRelations([memories[0]], memories, topics);
  assert.deepEqual(expanded.map((item) => item.id), ["b"], "tp1 关联 tp2，应带出 tp2 的记忆");
});

test("关联扩展：只走一跳，不递归", () => {
  const memories = [
    mem({ id: "a", relatedIds: ["b"] }),
    mem({ id: "b", relatedIds: ["c"] }),
    mem({ id: "c", title: "隔了两跳" }),
  ];
  const expanded = expandByRelations([memories[0]], memories, []);
  assert.deepEqual(expanded.map((item) => item.id), ["b"], "c 是 a 的二跳邻居，不应被带出");
});

test("关联扩展：不带出自己、不带出已失效的", () => {
  const memories = [
    mem({ id: "a", requestId: "req-1" }),
    mem({ id: "dead", title: "已失效", requestId: "req-1", status: "superseded" }),
  ];
  const expanded = expandByRelations([memories[0]], memories, []);
  assert.deepEqual(expanded, []);
});

/* ---------------- 合并 ---------------- */

test("mergeUnique：去重，前面的优先", () => {
  const a = { id: "a" };
  const b = { id: "b" };
  assert.deepEqual(mergeUnique([a, b], [b, { id: "c" }]).map((item) => item.id), ["a", "b", "c"]);
  assert.deepEqual(mergeUnique(null, undefined, []), []);
});

/* ---------------- 组合召回 ---------------- */

test("recall：三层叠加——tag 命中在前，关键词补位，关联扩展垫后", () => {
  const memories = [
    mem({ id: "arch", title: "分层按模块边界切", tags: ["architect"] }),
    mem({ id: "rb", title: "回滚要先验证", tags: ["storage"] }),
    mem({ id: "why", title: "回滚没验证过导致事故", relatedIds: ["rb"] }),
    mem({ id: "other", title: "完全无关的一条", tags: ["api"] }),
  ];
  const out = recall(memories, { member: ARCHITECT, query: "回滚怎么办", topics: [], limit: 8 });
  const ids = out.map((item) => item.id);
  assert.equal(ids[0], "arch", "tag 命中的排最前（角色化）");
  assert.ok(ids.includes("rb"), "关键词命中的要在");
  assert.ok(ids.includes("why"), "关联扩展应带出 rb 的关联记忆");
  assert.ok(!ids.includes("other"), "既不相关也不关联的不该进来");
});

test("recall：没有查询、没有 tag 命中时，只补通用记忆", () => {
  const memories = [
    mem({ id: "g1", kind: "lesson", title: "通用经验", tags: [] }),
    mem({ id: "p1", kind: "claim", title: "别人的专业记忆", tags: ["risk"] }),
  ];
  const out = recall(memories, { member: ARCHITECT, query: "", topics: [], limit: 8 });
  assert.deepEqual(out.map((item) => item.id), ["g1"], "别人的专业标签不进来");
});

test("recall：遵守 limit", () => {
  const memories = Array.from({ length: 20 }, (_, index) =>
    mem({ id: "m" + index, title: "回滚方案 " + index }));
  assert.equal(recall(memories, { member: null, query: "回滚", topics: [], limit: 5 }).length, 5);
});

/* ---------------- 接进投影 ---------------- */

test("投影里 relevant 段真的用上了关键词召回（M5 实测缺口）", () => {
  const projection = createProjection({ store: { persist() {} } });
  const room = {
    id: "r",
    participants: [ARCHITECT],
    // 用户此刻问的是「回滚」，但记忆的 tag 里没有「回滚」也没有 architect
    messages: [{ id: "m1", memberId: "you", name: "你", kind: "user", text: "回滚脚本没验证过，怎么办" }],
    memories: [
      mem({ id: "a", title: "大表加索引要先验证回滚", tags: ["storage", "jsonl"], claimedBy: "风险官" }),
      mem({ id: "b", title: "接口返回 500", tags: ["api"] }),
    ],
    topics: [],
  };
  const block = projection.speakContext(room, ARCHITECT, "panel").block;
  assert.ok(block.relevant.includes("大表加索引要先验证回滚"), "只看 tag 召不回，靠关键词应该召回");
  assert.ok(!block.relevant.includes("接口返回 500"), "没命中的不该进来");
});

test("投影里 recall 走到了关联扩展：召回决策时带出它的依据", () => {
  const projection = createProjection({ store: { persist() {} } });
  const room = {
    id: "r",
    participants: [ARCHITECT],
    messages: [{ id: "m1", memberId: "you", name: "你", kind: "user", text: "存储为什么选 B" }],
    memories: [
      mem({ id: "d", kind: "decision", title: "存储选型采用方案 B", relatedIds: ["c"] }),
      mem({ id: "c", kind: "claim", title: "方案 A 有兼容性问题" }),
      mem({ id: "noise", kind: "claim", title: "完全无关" }),
    ],
    topics: [],
  };
  const block = projection.speakContext(room, ARCHITECT, "panel").block;
  const whole = Object.values(block).join("\n");
  // 去重后决策落在 decisions、依据落在 relevant——两段加起来仍然是「决策+依据」
  assert.ok(whole.includes("存储选型采用方案 B"), "决策要在");
  assert.ok(whole.includes("方案 A 有兼容性问题"), "决策的依据应该一起带出");
  assert.ok(!whole.includes("完全无关"), "无关的不该进");
});

test("兜底补足只在没召回到东西时触发：召回了相关的，就不再硬塞无关的", () => {
  // hit 带专业标签，所以它不是「通用记忆」，不会被兜底捞进来
  const memories = [
    mem({ id: "hit", title: "回滚要先验证", tags: ["storage"] }),
    mem({ id: "generic", kind: "lesson", title: "一条通用经验", tags: [] }),
  ];
  // 有命中：只给命中的，不追加通用记忆
  const withHit = recall(memories, { member: null, query: "回滚", topics: [], limit: 8 });
  assert.deepEqual(withHit.map((item) => item.id), ["hit"]);

  // 没命中：才用通用记忆兜底，别让段空着
  const noHit = recall(memories, { member: null, query: "接口超时", topics: [], limit: 8 });
  assert.deepEqual(noHit.map((item) => item.id), ["generic"]);
});

/* ---------------- 已知边界：同义不同词召不回 ---------------- */
// 这组测试记录的是 M6 的设计边界，不是期望行为。
// 将来接入语义 Top-K 后，「崩溃恢复」那条应该开始失败——那是提醒把它改掉的信号。

test("【边界】字面命中能召回：问「回滚重写」，记忆标题里也有这两个词", () => {
  const memories = [
    mem({ id: "j", title: "jsonl 回滚需重写全量文件", tags: ["存储", "jsonl", "回滚"] }),
    mem({ id: "s", title: "sqlite 回滚靠事务与快照", tags: ["存储", "sqlite", "回滚"] }),
  ];
  const out = recall(memories, { member: null, query: "回滚要不要重写整个文件", topics: [], limit: 8 });
  assert.deepEqual(out.map((item) => item.id), ["j", "s"]);
});

test("同义不同词现在能召回：问「崩溃恢复」，记忆里写的是「回滚」", () => {
  // P1-3 之前这条是边界：确定性匹配只认字面，「恢复」和「回滚」对不上，召不回。
  // 加了受控同义词表之后，这条边界被推远了。
  const memories = [
    mem({ id: "j", title: "jsonl 回滚需重写全量文件", tags: ["存储", "jsonl", "回滚"] }),
  ];
  const out = recall(memories, { member: null, query: "崩溃之后怎么恢复", topics: [], limit: 8 });
  assert.deepEqual(out.map((item) => item.id), ["j"], "同义词扩展把「恢复」映射到了「回滚」");
});

test("【仍存的边界】同义词表没收录的说法，还是召不回", () => {
  // 「授权」和「权限」意思接近，但没进同义词表——这一层「语义」是人工维护的，不是模型理解。
  const memories = [
    mem({ id: "p", title: "权限模型要按角色切分", tags: ["权限"] }),
  ];
  const out = recall(memories, { member: null, query: "授权怎么做", topics: [], limit: 8 });
  assert.deepEqual(out, [], "没进表的近义词召不回——这是已知边界，不是 bug");
});

test("模糊相似能捞到换一种说法的记忆：问「全量重写」命中「…需重写全量文件」", () => {
  const memories = [mem({ id: "j", title: "jsonl 回滚需重写全量文件", tags: ["存储"] })];
  const out = recall(memories, { member: null, query: "全量重写", topics: [], limit: 8 });
  assert.ok(out.some((item) => item.id === "j"), "字符二元组重合度足够，应该捞到");
});

test("无关问题不召回：不制造噪声", () => {
  const memories = [
    mem({ id: "j", title: "jsonl 回滚需重写全量文件", tags: ["存储", "jsonl", "回滚"] }),
  ];
  const out = recall(memories, { member: null, query: "接口超时怎么办", topics: [], limit: 8 });
  assert.deepEqual(out, []);
});
