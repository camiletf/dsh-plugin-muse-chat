import test from "node:test";
import assert from "node:assert/strict";

import { normalizeItem, claimOf } from "../lib/runtime/memory.js";
import { resolvePosition, positionRegistryOf, stripSpeakerNames } from "../lib/runtime/positions.js";

/* Claim / Position 写入层解耦（P2.1）
 *
 * 数据模型：
 *   Position = 方案本身（positionId / issueId / title / identity），在 Position Registry 里
 *   Claim    = 某人对某方案的表态（claimId / positionId / claimedBy / quote）
 *
 * 两条硬约束：
 *   ① Position 的标题**不含说话人**——写入层就摘掉，不靠 prompt 自觉；
 *   ② 归属只存在于 Claim.claimedBy，**绝不从标题推断**。
 */

const AT = "2026-12-02T00:00:00.000Z";
const SPEAKERS = ["技术架构师", "风险分析师", "验收官"];

const write = (raw, extra = {}) => normalizeItem(raw, {
  roomId: "room-x", at: AT, seq: 1, speakerNames: SPEAKERS, ...extra,
});

const claim = (over = {}) => ({
  kind: "claim", title: "上限 200 条", content: "上限定 200", claimedBy: "技术架构师", quote: "我建议 200",
  ...over,
});

// ------------------------------------------------ ① Speaker 只影响 Claim

test("① 两个人说同一句话：标题一样、Position 只有一个，Claim 有两个", () => {
  const a = write(claim({ title: "技术架构师主张日志使用 JSONL", claimedBy: "技术架构师" }), { seq: 1 });
  const b = write(claim({ title: "风险分析师主张日志使用 JSONL", claimedBy: "风险分析师" }), { seq: 2 });

  assert.equal(a.title, "主张日志使用 JSONL", "写入层就摘掉说话人");
  assert.equal(b.title, "主张日志使用 JSONL");
  assert.equal(a.claimedBy, "技术架构师");
  assert.equal(b.claimedBy, "风险分析师");

  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  const pa = resolvePosition(room, { title: a.title, issueId: "iss-1" }, AT);
  const pb = resolvePosition(room, { title: b.title, issueId: "iss-1" }, AT);
  assert.equal(pb.positionId, pa.positionId, "说话人不同不该造出第二个方案");
  assert.equal(positionRegistryOf(room).length, 1);

  a.positionId = pa.positionId;
  b.positionId = pb.positionId;
  const claims = [claimOf(a), claimOf(b)];
  assert.equal(claims[0].positionId, claims[1].positionId, "两条 Claim 挂在同一个 Position");
  assert.notEqual(claims[0].claimedBy, claims[1].claimedBy, "但归属是两个人");
  assert.notEqual(claims[0].claimId, claims[1].claimId, "claimId 必须不同");
});

test("①b 已知边界：措辞不同（非仅说话人）仍需第③层语义匹配", () => {
  // 需求里举的例子是「…日志使用 JSONL」vs「日志格式最终定为 JSONL」。
  // 摘掉说话人后两条仍然不同——这是**语义**差异，不能靠字符串归一。
  // 记录下来，避免有人以为解耦已经覆盖了它。
  const a = write(claim({ title: "技术架构师主张日志使用 JSONL" }));
  const b = write(claim({ title: "日志格式最终定为 JSONL" }));
  assert.equal(a.title, "主张日志使用 JSONL");
  assert.equal(b.title, "日志格式最终定为 JSONL");

  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  resolvePosition(room, { title: a.title, issueId: "iss-1" }, AT);
  const second = resolvePosition(room, { title: b.title, issueId: "iss-1" }, AT);
  assert.equal(second.created, true, "当前实现会建两个（第③层未启用）");
});

// ------------------------------------------------------ ② 两个 Claim 一方案

test("② 两位成员支持同一个 Position → 两条 Claim，同一个 positionId", () => {
  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  const items = [
    write(claim({ title: "上限定 200 条", claimedBy: "技术架构师" }), { seq: 1 }),
    write(claim({ title: "上限 200 条", claimedBy: "风险分析师" }), { seq: 2 }),
  ];
  const ids = items.map((item, index) => {
    const resolved = resolvePosition(room, {
      title: item.title,
      constraints: [{ subject: "单次条数上限", value: "200", unit: "条" }],
      issueId: "iss-1",
    }, AT);
    item.positionId = resolved.positionId;
    item.claimId = `${item.claimId}-${index}`;
    return resolved.positionId;
  });
  assert.equal(ids[0], ids[1], "同一个方案只有一个 Position");
  assert.equal(positionRegistryOf(room).length, 1);
  assert.equal(new Set(items.map((item) => claimOf(item).claimId)).size, 2, "Claim 必须两条");
});

// ------------------------------------------------ ③ 同一人两个不同方案

test("③ 同一成员支持两个不同 Position → 两条 Claim，positionId 不同", () => {
  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  const a = write(claim({ title: "上限 200 条", claimedBy: "风险分析师" }), { seq: 1 });
  const b = write(claim({ title: "上限 20000 条", claimedBy: "风险分析师" }), { seq: 2 });
  const pa = resolvePosition(room, { title: a.title, constraints: [{ subject: "上限", value: "200", unit: "条" }], issueId: "iss-1" }, AT);
  const pb = resolvePosition(room, { title: b.title, constraints: [{ subject: "上限", value: "20000", unit: "条" }], issueId: "iss-1" }, AT);
  assert.notEqual(pa.positionId, pb.positionId);
  a.positionId = pa.positionId;
  b.positionId = pb.positionId;
  assert.equal(claimOf(a).claimedBy, claimOf(b).claimedBy, "同一个人");
  assert.notEqual(claimOf(a).positionId, claimOf(b).positionId, "但立场对象不同，不能混成一条");
});

// -------------------------------------------- ④ 第一人称不能被当成 speaker

test("④ 「我方主张 JSONL」不能被解析成 Speaker 身份", () => {
  const item = write(claim({ title: "我方主张 JSONL", claimedBy: "" }));
  assert.equal(item.title, "我方主张 JSONL", "不认识的人称不做处理");
  assert.equal(item.claimedBy, "", "也不能从标题里抠出一个说话人");
  assert.equal(claimOf(item).claimedBy, "");
  // 「我方」不是参与者名，摘名函数不该动它
  assert.equal(stripSpeakerNames("我方主张 JSONL", SPEAKERS), "我方主张 JSONL");
});

test("④b 只有人名的标题不会变成空标签", () => {
  const item = write(claim({ title: "技术架构师", content: "上限定 200", claimedBy: "技术架构师" }));
  assert.equal(item.title, "技术架构师", "摘完为空就退回原文，不造空标题");
});

// ---------------------------------------------------- ⑤ Speaker 缺失不猜

test("⑤ claimedBy 缺失时不猜测，也不从标题推断", () => {
  const item = write({ kind: "claim", title: "技术架构师主张上限 200", content: "x", quote: "q" });
  assert.equal(item.claimedBy, "", "没有就是没有");
  assert.equal(claimOf(item).claimedBy, "", "Claim 里也不能冒出说话人");
  assert.equal(item.title, "主张上限 200", "但标题里的名字仍然摘掉（它属于归属信息）");
});

// -------------------------------------------- ⑥ 同 Position 换表述仍复用

test("⑥ 同一个 Position 换个说法仍能复用（身份三元组优先）", () => {
  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  const a = resolvePosition(room, { title: "上限 200 条", constraints: [{ subject: "单次条数上限", value: "200", unit: "条" }], issueId: "iss-1" }, AT);
  const b = resolvePosition(room, { title: "size 就按两百来", constraints: [{ subject: "单次条数上限", value: "200", unit: "条" }], issueId: "iss-1" }, AT);
  assert.equal(b.positionId, a.positionId);
  assert.equal(b.reason, "identity");
});

// --------------------------------------------------- ⑦ 200 / 20000 不合并

test("⑦ 200 与 20000 仍然是两个不同 Position", () => {
  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  const a = resolvePosition(room, { title: "上限 200 条", constraints: [{ subject: "上限", value: "200", unit: "条" }], issueId: "iss-1" }, AT);
  const b = resolvePosition(room, { title: "上限 20000 条", constraints: [{ subject: "上限", value: "20000", unit: "条" }], issueId: "iss-1" }, AT);
  assert.notEqual(b.positionId, a.positionId);
  assert.equal(b.created, true);
  assert.equal(positionRegistryOf(room).length, 2);
});

// ------------------------------------------------------ ⑧ 跨 Issue 不合并

test("⑧ 跨 Issue 同名仍不合并", () => {
  const room = { positionRegistry: [], positionSeq: 0, participants: SPEAKERS.map((name) => ({ name })) };
  const a = resolvePosition(room, { title: "上限 200 条", issueId: "iss-1" }, AT);
  const b = resolvePosition(room, { title: "上限 200 条", issueId: "iss-2" }, AT);
  assert.equal(b.created, true);
  assert.notEqual(b.positionId, a.positionId);
});

// -------------------------------------------------------- ⑨ 历史数据兼容

test("⑨ 历史记忆（没有 claimId / positionId）能被安全读取", () => {
  const legacy = { id: "mem-legacy-1", kind: "claim", title: "技术架构师主张上限 200", claimedBy: "技术架构师", quote: "我建议 200" };
  const view = claimOf(legacy);
  assert.equal(view.claimId, "mem-legacy-1", "老数据用记忆 id 兜底");
  assert.equal(view.positionId, "", "没有就是空，不瞎猜");
  assert.equal(view.claimedBy, "技术架构师");
  assert.equal(view.stance, "unknown", "立场不在记忆里，不默认成 support");
  assert.equal(legacy.title, "技术架构师主张上限 200", "读取不做原地改写");
});

test("⑨b fact / lesson / open 不是 Claim", () => {
  for (const kind of ["fact", "lesson", "open"]) {
    assert.equal(claimOf({ id: "x", kind, title: "t", claimedBy: "某人" }), null, kind);
  }
});

// -------------------------------------- ⑩ 自动整理与手动 Finalize 同契约

test("⑩ 两条整理路径共用同一个 normalizeItem 调用点（写入契约唯一）", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../lib/runtime/finalize.js", import.meta.url), "utf8");
  const calls = [...source.matchAll(/normalizeItem\(raw,\s*\{/g)];
  assert.equal(calls.length, 1, `写入契约必须只有一个调用点，实际 ${calls.length} 个`);
  const block = source.slice(calls[0].index, calls[0].index + 600);
  assert.match(block, /speakerNames\s*:/, "必须传 speakerNames，否则标题里的说话人摘不掉");
});
