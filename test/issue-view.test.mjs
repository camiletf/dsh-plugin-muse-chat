import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/* 议题视图的纯逻辑（U1）
 *
 * 这几个函数住在浏览器 bundle（lib/client.js）里，客户端不能 import 服务端模块。
 * 为了**测真实实现而不是复制一份**，这里把函数源码从 client.js 抽出来求值。
 * 好处：没有第二份逻辑会漂移；坏处：函数签名变了测试会直接炸——那正是我们要的。
 */

const SOURCE = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

function extract(name) {
  const start = SOURCE.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, `client.js 里找不到 ${name}——视图逻辑被改名或被删了`);
  // 从函数定义开始，按缩进 4 空格的闭合花括号切片
  const end = SOURCE.indexOf("\n    }\n", start);
  assert.ok(end > start, `${name} 的闭合括号找不到`);
  return SOURCE.slice(start, end + "\n    }\n".length);
}

const sandbox = new Function(`${extract("beliefRowsOf")}\n${extract("supportOf")}\n${extract("issueBoardOf")}
  return { beliefRowsOf, supportOf, issueBoardOf };`)();

const { beliefRowsOf, supportOf, issueBoardOf } = sandbox;

const issue = (issueId, question) => ({ issueId, question, aliases: [] });
const position = (positionId, issueId, title, identity) => ({ positionId, issueId, title, identity });
const memory = (over) => ({
  id: over.id || "m1",
  kind: over.kind || "claim",
  title: over.title || "t",
  issueId: over.issueId === undefined ? "iss-1" : over.issueId,
  positionId: over.positionId,
  conflictGroup: over.conflictGroup,
  conflictReason: over.conflictReason,
  sourceMessageIds: over.sourceMessageIds || [],
});

// ------------------------------------------------------------ 分组与状态

test("状态是推导的：有 decision → 已定，有冲突组 → 冲突，否则未决", () => {
  const board = issueBoardOf({
    issues: [issue("iss-1", "A"), issue("iss-2", "B"), issue("iss-3", "C")],
    memories: [
      memory({ id: "d1", kind: "decision", issueId: "iss-1" }),
      memory({ id: "c1", issueId: "iss-2", conflictGroup: "conflict-x" }),
      memory({ id: "c2", issueId: "iss-3" }),
    ],
  });
  const byId = Object.fromEntries(board.rows.map((row) => [row.issue.issueId, row.status]));
  assert.equal(byId["iss-1"], "resolved");
  assert.equal(byId["iss-2"], "conflict");
  assert.equal(byId["iss-3"], "open");
});

test("议题与方案、证据按 issueId 归拢；孤立数据不串门", () => {
  const board = issueBoardOf({
    issues: [issue("iss-1", "A"), issue("iss-2", "B")],
    positions: [position("pos-1", "iss-1", "方案一"), position("pos-2", "iss-2", "方案二")],
    memories: [memory({ id: "m1", issueId: "iss-1" }), memory({ id: "m2", issueId: "iss-2" })],
  });
  const first = board.rows.find((row) => row.issue.issueId === "iss-1");
  assert.equal(first.positions.length, 1);
  assert.equal(first.positions[0].positionId, "pos-1");
  assert.equal(first.memories.length, 1);
  assert.equal(first.memories[0].id, "m1");
});

test("未归属：只算 claim / decision，且不算进任何议题", () => {
  const board = issueBoardOf({
    issues: [issue("iss-1", "A")],
    memories: [
      memory({ id: "u1", kind: "claim", issueId: null }),
      memory({ id: "u2", kind: "decision", issueId: null }),
      memory({ id: "u3", kind: "fact", issueId: null }),
      memory({ id: "u4", kind: "lesson", issueId: null }),
    ],
  });
  assert.deepEqual(board.unassigned.map((item) => item.id).sort(), ["u1", "u2"]);
  assert.equal(board.rows[0].memories.length, 0);
});

// ------------------------------------------------------------ 立场强度

test("立场强度：log-odds 换成概率；没人表态时是 null 而不是 0", () => {
  const rows = [
    { member: "架构师", positionId: "pos-1", logodds: 1.2 },
    { member: "风险分析师", positionId: "pos-1", logodds: -0.8 },
    { member: "验收官", positionId: "pos-2", logodds: 0.4 },
  ];
  const first = supportOf(rows, "pos-1");
  assert.equal(first.supporters.length, 1, "只有 logodds > 0 的算支持");
  assert.equal(first.supporters[0].member, "架构师");
  assert.ok(first.prob > 0.7 && first.prob < 0.85, `实际 ${first.prob}`);
  assert.equal(supportOf(rows, "pos-404").prob, null, "没人表态 ≠ 0%");
});

test("beliefs 是对象：摊平成数组后再过滤空值", () => {
  const rows = beliefRowsOf({
    "a::pos-1": { member: "a", positionId: "pos-1", logodds: 1 },
    "b::pos-1": null,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].member, "a");
  assert.deepEqual(beliefRowsOf(null), []);
  assert.deepEqual(beliefRowsOf(undefined), []);
});

// ------------------------------------------------------------ 立场变化

test("立场变化：把事件归到议题，改口用 from/to 双向落位", () => {
  const board = issueBoardOf({
    issues: [issue("iss-1", "A"), issue("iss-2", "B")],
    positions: [position("pos-1", "iss-1", "甲"), position("pos-2", "iss-2", "乙")],
    stanceEvents: [
      { type: "stance/switch_support", member: "架构师", at: "2026-12-02T01:00:00Z", from: { positionId: "pos-2" }, to: { positionId: "pos-1" } },
      { type: "stance/updated", member: "风险分析师", at: "2026-12-02T02:00:00Z", positionId: "pos-1" },
      { type: "stance/updated", member: "外人", at: "2026-12-02T03:00:00Z", positionId: "pos-404" },
    ],
  });
  const one = board.changesOf("iss-1");
  const two = board.changesOf("iss-2");
  assert.equal(one.length, 2, "改口的两端都落在 iss-1 / iss-2 上");
  assert.equal(two.length, 1, "from 端落在 iss-2");
  assert.equal(one[0].event.member, "架构师");
  assert.ok(one[0].event.at <= one[1].event.at, "按时间正序");
  assert.equal(board.changesOf("iss-404").length, 0, "指向不存在方案的事件被丢掉");
});

test("空房间不炸：全空输入也能得到空看板", () => {
  const board = issueBoardOf({});
  assert.deepEqual(board.rows, []);
  assert.deepEqual(board.unassigned, []);
  assert.equal(board.changesOf("x").length, 0);
});
