import test from "node:test";
import assert from "node:assert/strict";

import { validateMemoryPayload } from "../lib/runtime/validate.js";
import {
  normalizeItem,
  applyItem,
  linkConflict,
  recordStanceChange,
  linkClaimToIssue,
  auditEvidenceChain,
  MEMORY_STATUS,
} from "../lib/runtime/memory.js";
import { conflictReason, sameTopic } from "../lib/runtime/memory-guards.js";
import { canCreatePosition } from "../lib/runtime/positions.js";

/* Unanchored Claim（0.161）
 *
 * 产品决策：**没有 Issue 锚点的 Claim 必须保留，不拒收**，
 * 但不允许用 `topic:<tag>` 充当 issueId。
 *
 *   · Claim 可以独立存在，issueId = null
 *   · 未归属不产生 Position，也不产生 StanceEvent
 *   · 不参与议题级冲突检测
 *   · 之后可以补关联真实议题（保留原 claimId / claimedBy / quote / 来源）
 */

const AT = "2026-12-02T00:00:00.000Z";
const CTX = { roomId: "room-u", at: AT, seq: 1, sourceRefs: ["m1"] };

const rawClaim = (over = {}) => ({
  kind: "claim",
  title: "日志用 jsonl",
  content: "日志建议用 jsonl，便于检索",
  tags: ["logging"],
  claimedBy: "架构师",
  quote: "日志建议用 jsonl",
  ...over,
});

const build = (over = {}) => {
  const payload = validateMemoryPayload({ memories: [rawClaim(over)] });
  assert.equal(payload.ok, true, JSON.stringify(payload.problems));
  const value = payload.value.find((item) => item.kind === "claim");
  return normalizeItem(value, { ...CTX, id: over.id || "mem-1" });
};

// ------------------------------------------------------------ ①②⑦

test("① 没有 issueId 的 Claim 照常落库（不拒收）", () => {
  const item = build();
  assert.ok(item, "必须产生一条记忆");
  assert.equal(item.issueId, null, "未归属就是 null");
  assert.equal(item.issueLinkStatus, "unassigned", "要显式标未归属");
  assert.equal(item.claimedBy, "架构师");
  assert.equal(item.quote, "日志建议用 jsonl");

  const room = { memories: [], memoryEvents: [] };
  const result = applyItem(room, item, AT);
  assert.equal(result.duplicated, false);
  assert.equal(room.memories.length, 1, "必须真的落库");
});

test("② 不再生成 topic: 伪 ID（模型给的 topic: 也不认）", () => {
  assert.equal(build().issueId, null);
  const legacy = build({ issueId: "topic:logging" });
  assert.equal(legacy.issueId, null, "topic: 不是合法 Issue ID");
  assert.equal(legacy.issueLinkStatus, "unassigned");
});

test("②b topicHint 保留线索，但不参与身份匹配", () => {
  const left = build({ title: "甲方案", id: "mem-a" });
  const right = build({ title: "乙方案", id: "mem-b" });
  assert.equal(left.topicHint, "logging", "第一个标签留作线索");
  assert.equal(sameTopic(left, right), false, "同样的 topicHint 也不等于同一个议题");
  assert.equal(conflictReason(left, right), null, "未归属的主张不参与冲突检测");
});

test("③ 两条 topicHint 相同的 Claim 不会自动合并", () => {
  const room = { memories: [], memoryEvents: [] };
  const first = build({ id: "mem-1", title: "日志用 jsonl", content: "日志用 jsonl" });
  const second = build({ id: "mem-2", title: "日志用纯文本", content: "日志用纯文本" });
  applyItem(room, first, AT);
  applyItem(room, second, AT);
  assert.equal(room.memories.length, 2, "同 topicHint 不是同议题，不能合并");
});

// ------------------------------------------------------------ ④⑤⑥

test("④ 无 Issue 的 Claim 不产生 Position", () => {
  const item = build();
  assert.equal(canCreatePosition(item), false, "没有议题就没有候选答案");
  assert.equal(item.positionId, undefined);
  assert.equal(item.positionUnresolved, undefined, "未归属不是'解析失败'，不该打这个标记");
});

test("⑤ 无 Position 的 Claim 不产生 StanceEvent", () => {
  const room = { memories: [], memoryEvents: [], stanceEvents: [] };
  const previous = build({ id: "mem-1", title: "日志用 jsonl", content: "日志用 jsonl" });
  const later = build({ id: "mem-2", title: "日志用纯文本", content: "日志用纯文本" });
  room.memories.push(previous);
  room.memories.push(later);
  assert.equal(recordStanceChange(room, later, AT), null, "没有 Position 就没有立场变化");
  assert.equal(room.stanceEvents.length, 0);
});

test("⑥ 无 Issue 的 Claim 不参与议题级冲突检测", () => {
  const left = build({ id: "mem-1", title: "上限 200 条", content: "上限 200 条" });
  const right = build({ id: "mem-2", title: "上限 20000 条", content: "上限 20000 条" });
  const room = { memories: [left, right], memoryEvents: [] };
  assert.equal(linkConflict(room, left, AT), null);
  assert.equal(left.conflictGroup, undefined);
  assert.equal(right.conflictGroup, undefined);
});

test("⑦ 已有真实 Issue 的 Claim 正常处理（仍会产生 Position）", () => {
  const payload = validateMemoryPayload({
    memories: [rawClaim({
      issueId: "iss-1",
      constraints: [{ subject: "日志格式", value: "jsonl", unit: "", speaker: "架构师", quote: "日志建议用 jsonl" }],
    })],
  });
  const value = payload.value.find((item) => item.kind === "claim");
  assert.equal(value.issueId, "iss-1");
  assert.equal(value.issueLinkStatus, undefined, "有锚点就不该标未归属");
  assert.equal(value.topicHint, undefined);
  const item = normalizeItem(value, { ...CTX, id: "mem-1" });
  assert.equal(canCreatePosition(item), true);
});

// ------------------------------------------------------------ ⑧

test("⑧ 后续补关联真实议题：保留 claimId / claimedBy / quote / 来源", () => {
  const item = build({ id: "mem-1" });
  // sourceMessageIds 是 finalize 反查写入的，这里模拟一条已经过完 finalize 的记忆
  item.sourceMessageIds = ["m1"];
  const room = {
    memories: [item],
    memoryEvents: [],
    issueRegistry: [{ issueId: "iss-1", question: "日志格式怎么定" }],
    positionRegistry: [],
    positionSeq: 0,
  };
  const claimIdBefore = item.claimId;
  const linked = linkClaimToIssue(room, item.id, "iss-1", AT);

  assert.equal(linked.ok, true, linked.reason);
  assert.equal(item.issueId, "iss-1");
  assert.equal(item.issueLinkStatus, undefined, "补上之后不再是未归属");
  assert.equal(item.claimId, claimIdBefore, "claimId 不能变");
  assert.equal(item.claimedBy, "架构师");
  assert.equal(item.quote, "日志建议用 jsonl");
  assert.deepEqual(item.sourceMessageIds, ["m1"]);
  assert.ok(room.positionRegistry.length > 0, "补锚点之后才可能挂 Position");
});

test("⑧b 补关联到不存在的议题 / 伪议题 → 拒绝，不改数据", () => {
  const item = build({ id: "mem-1" });
  const room = { memories: [item], memoryEvents: [], issueRegistry: [] };
  assert.equal(linkClaimToIssue(room, item.id, "iss-9", AT).reason, "issue-not-found");
  assert.equal(linkClaimToIssue(room, item.id, "topic:logging", AT).reason, "pseudo-issue");
  assert.equal(item.issueId, null, "失败的补关联不能动数据");
});

// ------------------------------------------------------------ ⑨⑩

test("⑨ issueId = null 不算悬空引用", () => {
  const room = {
    memories: [build({ id: "mem-1" })],
    issueRegistry: [],
    positionRegistry: [],
  };
  const audit = auditEvidenceChain(room);
  assert.equal(audit.ok, true, "未归属是合法状态");
  assert.equal(audit.danglingIssue.length, 0);
  assert.equal(audit.unassignedClaims.length, 1, "单独统计，不当成错误");
  assert.equal(audit.unassignedClaims[0].topicHint, "logging");
});

test("⑩ 非空但不存在的 issueId 仍然算悬空", () => {
  const item = build({ id: "mem-1", issueId: "iss-99" });
  const room = { memories: [item], issueRegistry: [], positionRegistry: [] };
  const audit = auditEvidenceChain(room);
  assert.equal(audit.ok, false, "放宽松不等于放过真悬空");
  assert.equal(audit.danglingIssue.length, 1);
  assert.equal(audit.danglingIssue[0].issueId, "iss-99");
});

test("⑩b 历史 topic: 锚点单独统计，不混进悬空", () => {
  const legacy = build({ id: "mem-1" });
  legacy.issueId = "topic:logging"; // 模拟历史数据
  const room = { memories: [legacy], issueRegistry: [], positionRegistry: [] };
  const audit = auditEvidenceChain(room);
  assert.equal(audit.legacyTopic.length, 1, "历史数据单独一类");
  assert.equal(audit.danglingIssue.length, 0, "不在'悬空'里重复计数");
  assert.equal(audit.ok, true);
});

test("⑩c positionId 非空但不在注册表 → 悬空", () => {
  const item = build({ id: "mem-1", issueId: "iss-1" });
  item.positionId = "pos-99";
  const room = {
    memories: [item],
    issueRegistry: [{ issueId: "iss-1", question: "日志格式" }],
    positionRegistry: [],
  };
  const audit = auditEvidenceChain(room);
  assert.equal(audit.ok, false);
  assert.equal(audit.danglingPosition.length, 1);
});

test("⑧c 补关联幂等：重复调用不重复写事件", () => {
  const item = build({ id: "mem-1" });
  const room = {
    memories: [item],
    memoryEvents: [],
    issueRegistry: [{ issueId: "iss-1", question: "日志格式怎么定" }],
    positionRegistry: [],
    positionSeq: 0,
  };
  const first = linkClaimToIssue(room, item.id, "iss-1", AT);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, undefined);
  const eventsAfterFirst = room.memoryEvents.filter((event) => event.type === "memory/linked-issue").length;

  const second = linkClaimToIssue(room, item.id, "iss-1", AT);
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true, "第二次必须显式告诉调用方是重复");
  assert.equal(
    room.memoryEvents.filter((event) => event.type === "memory/linked-issue").length,
    eventsAfterFirst,
    "重复调用不许再写事件",
  );
  assert.equal(item.issueId, "iss-1");
});
