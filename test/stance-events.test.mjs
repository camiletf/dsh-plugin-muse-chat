import test from "node:test";
import assert from "node:assert/strict";

import {
  STANCE_EVENT_TYPES,
  applyArgument,
  applySwitch,
  sameIssueOf,
  logOddsOf,
  beliefKeyOf,
  stanceSnapshot,
  stanceTimelineOf,
  rebuildBeliefs,
  STANCE_SOURCE,
  stanceFactKeyOf,
} from "../lib/runtime/beliefs.js";
import { recordStanceChange } from "../lib/runtime/memory.js";

/* StanceEvent 数据模型（P3.1）
 *
 * 立场是**可审计的事件流**，不是一条会覆盖的当前值：
 *   stance/updated        某人针对一个 Position 的一次表态
 *   stance/switch_support 某人改口：from 撤回、to 增加（双引用，一次事件表达因果）
 *
 * 本阶段只做数据模型 + 确定性规则。模型怎么识别改口是 P3.2，Belief 派生是 P3.3。
 */

const AT = "2026-12-02T00:00:00.000Z";
const MEMBER = "技术架构师";

const roomWith = (positions = [
  { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
  { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
]) => ({ positionRegistry: positions.map((p) => ({ ...p })), stanceEvents: [], beliefs: {} });

const support = (over = {}) => ({
  member: MEMBER, positionId: "pos-1", polarity: "support", sourceMessageId: "m1", quote: "我支持 200",
  ...over,
});

// -------------------------------------------------------------- ① 事件类型

test("① 事件类型来自常量，三条来源都要覆盖到", () => {
  // 真机数据（0.152.0）里 events 分布是 stance/updated×4 + stance/changed×2，
  // 说明除了信念裁判那条链路，记忆位移也会写事件。枚举必须把三种都列出来。
  assert.deepEqual(
    Object.values(STANCE_EVENT_TYPES).sort(),
    ["stance/changed", "stance/switch_support", "stance/updated"],
  );

  const room = roomWith();
  const updated = applyArgument(room, support(), { at: AT });
  assert.equal(updated.type, STANCE_EVENT_TYPES.UPDATED);

  const switched = applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m2", quote: "我撤回 20000" }, { at: AT });
  assert.equal(switched.type, STANCE_EVENT_TYPES.SWITCH);
  assert.deepEqual(room.stanceEvents.map((e) => e.type), ["stance/updated", "stance/switch_support"]);
});

// ---------------------------------------------------------- ② from/to 双引用

test("② 改口事件必须同时带 from 与 to，且各自有 before/after/delta", () => {
  const room = roomWith();
  applyArgument(room, support(), { at: AT }); // 先给 pos-1 一分
  const event = applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m2" }, { at: AT });

  assert.equal(event.from.positionId, "pos-2");
  assert.equal(event.to.positionId, "pos-1");
  for (const side of [event.from, event.to]) {
    assert.equal(typeof side.logoddsBefore, "number");
    assert.equal(typeof side.logoddsAfter, "number");
    assert.equal(typeof side.delta, "number");
    assert.ok(Math.abs((side.logoddsAfter - side.logoddsBefore) - side.delta) < 1e-9, "delta 必须自洽");
  }
  assert.ok(event.from.delta < 0, "from 是撤回，必须为负");
  assert.ok(event.to.delta > 0, "to 是增加，必须为正");
});

test("②b 普通表态只有单引用（它不涉及改口）", () => {
  const room = roomWith();
  const event = applyArgument(room, support(), { at: AT });
  assert.equal(event.from, undefined);
  assert.equal(event.to, undefined);
  assert.equal(event.positionId, "pos-1");
});

// ------------------------------------------------------------ ③ 追加不覆盖

test("③ 事件是追加的：历史事件一条都不丢，Belief 只是当前值", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  applyArgument(room, support({ sourceMessageId: "m2", polarity: "oppose" }), { at: AT });
  applyArgument(room, support({ sourceMessageId: "m3" }), { at: AT });

  assert.equal(room.stanceEvents.length, 3, "三次表态三条事件");
  assert.deepEqual(
    room.stanceEvents.map((e) => e.cause.sourceMessageId),
    ["m1", "m2", "m3"],
    "顺序也要保留",
  );
  // 当前值是派生出来的：+1 -1 +1 = +1
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), 1);
  assert.equal(stanceSnapshot(room).length, 1, "快照只反映当前值");
});

// -------------------------------------------------------------- ④ 同 Issue

test("④ 跨议题的「A 撤回、B 支持」不是改口，必须拒收并留痕", () => {
  const room = roomWith([
    { positionId: "pos-1", title: "上限 200", issueId: "iss-1" },
    { positionId: "pos-9", title: "日志用 jsonl", issueId: "iss-2" },
  ]);
  const rejected = applySwitch(room, { member: MEMBER, from: "pos-9", to: "pos-1", sourceMessageId: "m1" }, { at: AT });
  assert.equal(rejected, null);
  assert.equal(room.stanceEvents.length, 0, "不该产生事件");
  assert.equal(room.stanceRejections.length, 1);
  assert.equal(room.stanceRejections[0].reason, "cross-issue-switch");
});

test("④b 任一边没挂议题就不拦（信息不足时不猜）", () => {
  const room = roomWith([
    { positionId: "pos-1", title: "x" },
    { positionId: "pos-2", title: "y", issueId: "iss-2" },
  ]);
  assert.equal(sameIssueOf(room, "pos-1", "pos-2"), true);
  assert.equal(sameIssueOf(room, "pos-1", "pos-1"), true);
  const room2 = roomWith();
  assert.equal(sameIssueOf(room2, "pos-1", "pos-2"), true, "同 iss-1");
});

test("④c 同 Issue 内的改口正常通过", () => {
  const room = roomWith();
  const event = applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m1" }, { at: AT });
  assert.ok(event);
  assert.equal(room.stanceRejections, undefined, "不该有拒收记录");
});

// ----------------------------------------------------------- ⑤ 坏事件过滤

test("⑤ 空 positionId / 空成员 / 空来源：一律丢弃，不产生事件", () => {
  const cases = [
    [{ ...support(), member: "" }, "member 空"],
    [{ ...support(), positionId: "" }, "positionId 空"],
    [{ ...support(), sourceMessageId: "" }, "sourceMessageId 空"],
    [{ ...support(), polarity: "neutral" }, "polarity 非法"],
  ];
  for (const [argument, label] of cases) {
    const room = roomWith();
    assert.equal(applyArgument(room, argument, { at: AT }), null, label);
    assert.equal(room.stanceEvents.length, 0, label);
  }
});

test("⑤b delta≈0 的事件不落库（锚定抵消掉增量时）", () => {
  const room = roomWith();
  // anchoring=1 会把 before 完全拉回 0；先攒到 0 再表态 → after 仍等值
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });          // 0 → 1
  const event = applyArgument(room, support({ sourceMessageId: "m2", polarity: "oppose" }), { at: AT, anchoring: 0 });
  assert.ok(event, "正常反向表态要记录");
  const flat = applyArgument(room, support({ sourceMessageId: "m3", polarity: "support" }), { at: AT, uptake: 0 });
  assert.equal(flat, null, "uptake=0 → delta=0 → 不该占一条事件");
});

test("⑤c Position 不在注册表 → 进 pending，不产生正式事件", () => {
  const room = roomWith();
  const out = applyArgument(room, support({ positionId: "pos-99" }), { at: AT });
  assert.equal(out, null);
  assert.equal(room.stanceEvents.length, 0);
  assert.equal(room.pendingStanceEvents.length, 1);
  assert.equal(room.pendingStanceEvents[0].reason, "position-not-registered");
});

test("⑤d 改口 from === to 或无来源 → 丢弃", () => {
  const room = roomWith();
  assert.equal(applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-1", sourceMessageId: "m1" }, { at: AT }), null);
  assert.equal(applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "" }, { at: AT }), null);
  assert.equal(room.stanceEvents.length, 0);
});

// ------------------------------------------------------------ ⑥ 重复幂等

test("⑥ 同一条发言重复应用：Belief 不再累计，事件不再增加", () => {
  const room = roomWith();
  const first = applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  assert.ok(first);
  const second = applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });

  assert.equal(second, null, "重放必须被吃掉");
  assert.equal(room.stanceEvents.length, 1);
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), 1, "不能变成 2（那等于“说过两次就更强”）");
});

test("⑥b 同一条发言支持两个不同方案：两条都要，不算重复", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1", positionId: "pos-1" }), { at: AT });
  applyArgument(room, support({ sourceMessageId: "m1", positionId: "pos-2" }), { at: AT });
  assert.equal(room.stanceEvents.length, 2);
});

test("⑥c 两条不同的发言支持同一方案：都要", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  applyArgument(room, support({ sourceMessageId: "m2" }), { at: AT });
  assert.equal(room.stanceEvents.length, 2);
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), 2);
});

test("⑥d 改口重复应用也幂等", () => {
  const room = roomWith();
  const arg = { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m2" };
  applySwitch(room, arg, { at: AT });
  const again = applySwitch(room, arg, { at: AT });
  assert.equal(again, null);
  assert.equal(room.stanceEvents.length, 1);
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), 1);
  assert.equal(logOddsOf(room, MEMBER, "pos-2"), -1);
});

test("⑥e 幂等键持久在房间上（跨轮重放也挡得住）", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  assert.deepEqual(room.stanceAppliedKeys, [`${MEMBER}::m1::pos-1::support`]);
  // 模拟"下一轮重跑同一条"
  const replay = applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  assert.equal(replay, null);
  assert.equal(beliefKeyOf(MEMBER, "pos-1"), `${MEMBER}::pos-1`);
});

/* ---------------- 两条来源合并成一条时间线（P4.1） ----------------
 *
 * 系统里有两条并行的立场记录链路：
 *   立场裁判（模型）→ stance/updated / stance/switch_support
 *   记忆位移（程序）→ stance/changed
 *
 * 消费方不该知道有几种类型，也不该自己处理"同一件事被记两次"。
 * `stanceTimelineOf()` 是推荐的读取入口。
 */

const structuralEvent = (from, to, member = MEMBER, at = AT) => ({
  type: STANCE_EVENT_TYPES.CHANGED,
  source: STANCE_SOURCE.STRUCTURAL,
  factKey: stanceFactKeyOf(member, from, to),
  at, member, issueId: "iss-1",
  from: { positionId: from, title: "旧方案" },
  to: { positionId: to, title: "新方案" },
});

test("时间线：只有程序来源的改口也要出现（模型漏判时它是安全网）", () => {
  const room = { stanceEvents: [structuralEvent("pos-1", "pos-2")] };
  const timeline = stanceTimelineOf(room, { member: MEMBER });
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].kind, "switch");
  assert.deepEqual(timeline[0].sources, [STANCE_SOURCE.STRUCTURAL]);
  assert.equal(timeline[0].from, "pos-1");
  assert.equal(timeline[0].to, "pos-2");
});

test("仲裁：同一件事被两条链路都记了 → 只留一条事实，来源并列", () => {
  const room = roomWith();
  room.stanceEvents.push(structuralEvent("pos-1", "pos-2"));
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m1" }, { at: AT });

  // P4.2：仲裁之后不再产生第二条事件，而是把语义证据补进那条结构事件
  assert.equal(room.stanceEvents.length, 1, "同一 factKey 只允许一条事实");
  const fact = room.stanceEvents[0];
  assert.deepEqual(fact.sources.sort(), [STANCE_SOURCE.SEMANTIC, STANCE_SOURCE.STRUCTURAL].sort());
  assert.equal(fact.evidenceLevel, "semantic", "补了语义证据要升级证据级别");
  assert.ok(Number.isFinite(fact.to.delta), "语义的 delta 要补进来");

  const timeline = stanceTimelineOf(room, { member: MEMBER });
  assert.equal(timeline.length, 1, "时间线里只该出现一次");
});

test("仲裁：语义先记、结构后到 → 同样是合并，数值不被覆盖", () => {
  const room = roomWith();
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m1" }, { at: AT });
  const before = logOddsOf(room, MEMBER, "pos-2");

  // 结构链路随后从记忆位移发现了同一件事
  room.memories = [{
    id: "mem-1", kind: "claim", status: "active", issueId: "iss-1", positionId: "pos-1",
    claimedBy: MEMBER, title: "旧方案", constraints: [], createdAt: "2026-12-02T00:00:00.000Z", sourceRefs: ["m1"],
  }];
  const next = {
    id: "mem-2", kind: "claim", status: "active", issueId: "iss-1", positionId: "pos-2",
    claimedBy: MEMBER, title: "新方案", constraints: [], createdAt: "2026-12-02T00:00:01.000Z", sourceRefs: ["m2"],
  };
  const event = recordStanceChange(room, next, AT);

  assert.equal(event, null, "语义链路已经记过，结构链路不再新增事件");
  assert.equal(room.stanceEvents.length, 1, "仍然只有一条事实");
  assert.deepEqual(room.stanceEvents[0].sources.sort(), [STANCE_SOURCE.SEMANTIC, STANCE_SOURCE.STRUCTURAL].sort());
  assert.equal(logOddsOf(room, MEMBER, "pos-2"), before, "结构事件不该动数值");
});

test("仲裁：反方向并存 → 两条都留，标 contested 且共享仲裁组", () => {
  const room = roomWith();
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m1" }, { at: AT });
  applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m2" }, { at: AT });
  assert.equal(room.stanceEvents.length, 2, "方向相反是两个事实，不能合并");
  assert.equal(room.stanceEvents[0].contested, true);
  assert.ok(room.stanceEvents[0].arbitrationGroup);
});

test("仲裁：不同成员的同一个 from→to 是两件事", () => {
  const room = roomWith();
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m1" }, { at: AT });
  applySwitch(room, { member: "风险分析师", from: "pos-1", to: "pos-2", sourceMessageId: "m2" }, { at: AT });
  assert.equal(room.stanceEvents.length, 2);
});
