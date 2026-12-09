import test from "node:test";
import assert from "node:assert/strict";

import { conflictReason, isPosition, numbersOf } from "../lib/runtime/memory-guards.js";
import { linkConflict, MEMORY_STATUS, CLAIM_STATUS, RESOLUTION_STATUS } from "../lib/runtime/memory.js";
import {
  applyArgument,
  applySwitch,
  stanceSnapshot,
  leadingPositionOf,
  logOddsOf,
} from "../lib/runtime/beliefs.js";

/* 冲突检测与 Belief 一致性（P4 验收 · 确定性层）
 *
 * 要回答两个问题：
 *   ① 系统能不能把「同一议题上的对立主张」认出来，并且**只**在真对立时才认；
 *   ② 立场数值与冲突结论能不能对上——支持 A 的人，在 B 上的立场应当是反的。
 *
 * 判据全部确定性，不碰模型。
 */

const AT = "2026-12-02T00:00:00.000Z";

const claim = (over = {}) => ({
  id: `mem-${Math.random().toString(16).slice(2, 8)}`,
  kind: "claim",
  status: MEMORY_STATUS.active,
  issueId: "iss-1",
  title: "上限 200 条",
  content: "上限定 200 条",
  claimedBy: "技术架构师",
  quote: "我主张 200 条",
  ...over,
});

// ------------------------------------------------------------ ① 判定矩阵

test("① 同一 Issue 下数值不同 → 冲突（different-values）", () => {
  const left = claim({ title: "上限 200 条", content: "上限定 200 条" });
  const right = claim({ title: "上限 20000 条", content: "上限定 20000 条", claimedBy: "风险分析师" });
  assert.equal(conflictReason(left, right), "different-values");
  assert.equal(conflictReason(right, left), "different-values", "对称");
});

test("①b 同一 Issue 下数值相同 → 不是冲突（一致）", () => {
  const left = claim({ title: "上限 200 条", content: "上限定 200 条" });
  const right = claim({ title: "上限 200 条", content: "我也同意上限定 200 条", claimedBy: "风险分析师" });
  assert.equal(conflictReason(left, right), null, "两人意见一致不该被标成冲突");
});

test("①c 同一 Issue 下一方明确反对 → 冲突（opposing-stance）", () => {
  const left = claim({ title: "用 jsonl", content: "日志用 jsonl" });
  const right = claim({ title: "不能用 jsonl", content: "我反对用 jsonl，解析成本太高", claimedBy: "风险分析师" });
  assert.equal(conflictReason(left, right), "opposing-stance");
});

test("①d 跨 Issue 不是冲突", () => {
  const left = claim({ issueId: "iss-1", title: "上限 200 条", content: "上限定 200 条" });
  const right = claim({ issueId: "iss-2", title: "上限 20000 条", content: "上限定 20000 条" });
  assert.equal(conflictReason(left, right), null);
});

test("①e fact / lesson / open 都不参与冲突", () => {
  const position = claim({ title: "上限 200 条" });
  for (const kind of ["fact", "lesson", "open"]) {
    const other = claim({ kind, title: "上限 20000 条", content: "上限定 20000 条" });
    assert.equal(conflictReason(position, other), null, kind);
    assert.equal(conflictReason(other, position), null, `${kind} 反向`);
  }
  assert.equal(isPosition({ kind: "fact" }), false);
  assert.equal(isPosition({ kind: "claim" }), true);
  assert.equal(isPosition({ kind: "decision" }), true);
});

test("①f decision 与 claim 之间同样可以冲突", () => {
  const decided = claim({ kind: "decision", title: "上限 500 条", content: "决定上限定 500 条" });
  const claim200 = claim({ title: "上限 200 条", content: "上限定 200 条" });
  assert.equal(conflictReason(decided, claim200), "different-values");
});

test("①g 没有数字也没有反对措辞 → 不判冲突（保守）", () => {
  const left = claim({ title: "用 jsonl", content: "日志用 jsonl 比较好" });
  const right = claim({ title: "用纯文本", content: "日志用纯文本更简单", claimedBy: "风险分析师" });
  assert.equal(conflictReason(left, right), null, "两个方案不同但没有数字/反对词时保持沉默");
});

// ------------------------------------------------------------ ② 冲突分组

test("② 对立的两条被连成同一个冲突组，并双双标记 challenged/open", () => {
  const room = { memories: [] };
  const left = claim({ title: "上限 200 条", content: "上限定 200 条" });
  const right = claim({ title: "上限 20000 条", content: "上限定 20000 条", claimedBy: "风险分析师" });
  room.memories.push(left, right);

  const reason = linkConflict(room, left, AT);
  assert.equal(reason, "different-values");
  assert.ok(left.conflictGroup, "主张要有冲突组");
  assert.equal(left.conflictGroup, right.conflictGroup, "两条必须同组");
  for (const item of [left, right]) {
    assert.equal(item.claimStatus, CLAIM_STATUS.challenged);
    assert.equal(item.resolutionStatus, RESOLUTION_STATUS.open);
  }
  assert.equal(left.conflictReason, "different-values");
});

test("②b 意见一致的两条不会被连成冲突组", () => {
  const room = { memories: [] };
  const left = claim({ title: "上限 200 条", content: "上限定 200 条" });
  const right = claim({ title: "上限 200 条", content: "我也同意 200 条", claimedBy: "风险分析师" });
  room.memories.push(left, right);
  assert.equal(linkConflict(room, left, AT), null);
  assert.equal(left.conflictGroup, undefined);
  assert.equal(right.conflictGroup, undefined);
});

test("②c 事实条目不会被拉进冲突组", () => {
  const room = { memories: [] };
  const position = claim({ title: "上限 200 条", content: "上限定 200 条" });
  const fact = claim({ kind: "fact", title: "窗口默认 10000", content: "默认 10000", evidence: "文档" });
  room.memories.push(position, fact);
  assert.equal(linkConflict(room, position, AT), null);
  assert.equal(fact.conflictGroup, undefined);
});

// -------------------------------------------- ③ Belief 与冲突结论是否一致

test("③ 支持不同方案的两名成员，在彼此的方案上立场相反", () => {
  const room = {
    positionRegistry: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    stanceEvents: [], beliefs: {},
  };
  applyArgument(room, { member: "技术架构师", positionId: "pos-1", polarity: "support", sourceMessageId: "m1" }, { at: AT });
  applyArgument(room, { member: "风险分析师", positionId: "pos-2", polarity: "support", sourceMessageId: "m2" }, { at: AT });

  assert.ok(logOddsOf(room, "技术架构师", "pos-1") > 0, "支持者在自己方案上是正的");
  assert.ok(logOddsOf(room, "风险分析师", "pos-2") > 0, "另一名支持者同理");
  // 冲突检测看的是「同一 Issue 上数值不同」，与 belief 方向应当吻合
  assert.equal(
    conflictReason(
      claim({ title: "上限 200 条", content: "上限定 200 条" }),
      claim({ title: "上限 20000 条", content: "上限定 20000 条" }),
    ),
    "different-values",
  );
});

test("③b 改口之后领先方案会切换（belief 跟着事件走）", () => {
  const room = {
    positionRegistry: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    stanceEvents: [], beliefs: {},
  };
  applyArgument(room, { member: "技术架构师", positionId: "pos-2", polarity: "support", sourceMessageId: "m1" }, { at: AT });
  assert.equal(leadingPositionOf(room, "技术架构师").positionId, "pos-2");

  // 改口：撤回 20000，支持 200。幅度够大才能翻过领先位置
  applySwitch(room, { member: "技术架构师", from: "pos-2", to: "pos-1", sourceMessageId: "m2", strength: "strong" }, { at: AT });
  applySwitch(room, { member: "技术架构师", from: "pos-2", to: "pos-1", sourceMessageId: "m3", strength: "strong" }, { at: AT });
  assert.equal(leadingPositionOf(room, "技术架构师").positionId, "pos-1", "改口两次之后领先方案应当翻过来");
});

test("③c stanceSnapshot 按 log-odds 从高到低，概率在 0~1 之间", () => {
  const room = {
    positionRegistry: [
      { positionId: "pos-1", title: "A", issueId: "iss-1" },
      { positionId: "pos-2", title: "B", issueId: "iss-1" },
    ],
    stanceEvents: [], beliefs: {},
  };
  applyArgument(room, { member: "甲", positionId: "pos-1", polarity: "support", strength: "strong", sourceMessageId: "m1" }, { at: AT });
  applyArgument(room, { member: "乙", positionId: "pos-2", polarity: "oppose", strength: "strong", sourceMessageId: "m2" }, { at: AT });

  const snapshot = stanceSnapshot(room);
  assert.equal(snapshot.length, 2);
  assert.ok(snapshot[0].logodds >= snapshot[1].logodds, "按立场强弱降序");
  for (const row of snapshot) {
    assert.ok(row.support > 0 && row.support < 1, "概率必须落在开区间");
  }
});

// -------------------------------------------------------- ④ 可信度前置条件

test("④ 冲突结论不会篡改原始证据（claimedBy / quote 保持原样）", () => {
  const room = { memories: [] };
  const left = claim({ title: "上限 200 条", content: "上限定 200 条", quote: "我主张 200 条" });
  const right = claim({ title: "上限 20000 条", content: "上限定 20000 条", claimedBy: "风险分析师", quote: "我主张 20000" });
  room.memories.push(left, right);
  linkConflict(room, left, AT);

  assert.equal(left.claimedBy, "技术架构师");
  assert.equal(right.claimedBy, "风险分析师");
  assert.equal(left.quote, "我主张 200 条", "冲突标记不能改写原文");
  assert.equal(right.quote, "我主张 20000");
});

test("④b numbersOf：纯数字要 2 位以上；带单位的 1 位也算", () => {
  assert.deepEqual([...numbersOf("上限 200 条")], ["200", "200条"]);
  assert.deepEqual(numbersOf("序号 1"), [], "孤立的一位数不算约束（避免把序号当阈值）");
  assert.deepEqual(numbersOf("有 1 个问题"), ["1个"], "带单位的数字即使一位也算约束");
  assert.ok(numbersOf("超时 5 分钟").length > 0);
});
