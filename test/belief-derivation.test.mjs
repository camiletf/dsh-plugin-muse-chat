import test from "node:test";
import assert from "node:assert/strict";

import {
  STANCE_EVENT_TYPES,
  applyArgument,
  applySwitch,
  rebuildBeliefs,
  reconcileBeliefs,
  stanceHistoryOf,
  logOddsOf,
  beliefKeyOf,
  STRENGTH_WEIGHT,
} from "../lib/runtime/beliefs.js";

/* Belief 是派生状态（P3.3）
 *
 * 事件流是唯一真相，`room.beliefs` 只是投影。这样才能：
 *   · 可重建：删掉 beliefs，重放事件能得回同一个状态
 *   · 可审计：每次变化对应一条带 quote 的事件
 *   · 不重算：重放取事件里记录的 after 值，不会把 delta 再叠一次
 */

const AT = "2026-12-02T00:00:00.000Z";
const MEMBER = "技术架构师";

const roomWith = () => ({
  positionRegistry: [
    { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
    { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
  ],
  stanceEvents: [],
  beliefs: {},
});

const support = (over = {}) => ({ member: MEMBER, positionId: "pos-1", polarity: "support", sourceMessageId: "m1", ...over });

// ---------------------------------------------------------- ① 可重建

test("① 重放事件能得回同一个信念状态", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });                       // pos-1: 0 → 1
  applyArgument(room, support({ polarity: "oppose", sourceMessageId: "m2" }), { at: AT });   // pos-1: 1 → 0
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m3" }, { at: AT }); // pos-1: -1, pos-2: 1

  const rebuilt = rebuildBeliefs(room);
  assert.equal(rebuilt[beliefKeyOf(MEMBER, "pos-1")].logodds, -1);
  assert.equal(rebuilt[beliefKeyOf(MEMBER, "pos-2")].logodds, 1);
  assert.equal(rebuilt[beliefKeyOf(MEMBER, "pos-1")].logodds, logOddsOf(room, MEMBER, "pos-1"), "与增量状态一致");
  assert.equal(rebuilt[beliefKeyOf(MEMBER, "pos-2")].logodds, logOddsOf(room, MEMBER, "pos-2"));
});

test("①b 删掉 beliefs 也能重建（事件才是真相）", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  applyArgument(room, support({ sourceMessageId: "m2" }), { at: AT });
  const snapshot = JSON.parse(JSON.stringify(room.beliefs));

  room.beliefs = {}; // 模拟丢失
  const restored = rebuildBeliefs(room);
  assert.deepEqual(restored, snapshot);
});

test("①c 重放不会把 delta 再叠一次（取记录值，不重算）", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1", strength: "strong" }), { at: AT });
  // 重放两次应当仍然等于一次的结果
  assert.equal(rebuildBeliefs(room)[beliefKeyOf(MEMBER, "pos-1")].logodds, rebuildBeliefs(room)[beliefKeyOf(MEMBER, "pos-1")].logodds);
  assert.equal(rebuildBeliefs(room)[beliefKeyOf(MEMBER, "pos-1")].logodds, STRENGTH_WEIGHT.strong);
});

// ------------------------------------------------------ ② 历史保留

test("② A→B→A：三件事都留在历史里，当前值回到原点", () => {
  const room = roomWith();
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m1" }, { at: AT });
  applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m2" }, { at: AT });

  assert.equal(room.stanceEvents.length, 2, "改口两次就是两条事件，不合并");
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), 0);
  assert.equal(logOddsOf(room, MEMBER, "pos-2"), 0);
  assert.equal(stanceHistoryOf(room, { member: MEMBER }).length, 2);
});

test("②b 立场历史要包含「作为 from 被撤回」的那个方案", () => {
  const room = roomWith();
  applySwitch(room, { member: MEMBER, from: "pos-2", to: "pos-1", sourceMessageId: "m1" }, { at: AT });

  const history = stanceHistoryOf(room, { positionId: "pos-2" });
  assert.equal(history.length, 1, "撤回方也要能在对方历史里查到");
  assert.equal(history[0].type, STANCE_EVENT_TYPES.SWITCH);
  assert.equal(stanceHistoryOf(room, { positionId: "pos-1" }).length, 1, "转向方同样");
  assert.equal(stanceHistoryOf(room, { member: "别人" }).length, 0, "按成员过滤要生效");
});

test("②c 普通表态的历史也能按方案查到", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  applyArgument(room, support({ sourceMessageId: "m2", positionId: "pos-2" }), { at: AT });
  assert.equal(stanceHistoryOf(room, { positionId: "pos-1" }).length, 1);
  assert.equal(stanceHistoryOf(room, { positionId: "pos-2" }).length, 1);
  assert.equal(stanceHistoryOf(room).length, 2, "不传参数就是全部");
});

// ------------------------------------------------------------ ③ 原子性

test("③ 改口的 to 没登记 → 两边都不许动（原子）", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT }); // pos-1 = 1
  const before = JSON.parse(JSON.stringify(room.beliefs));

  const event = applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-99", sourceMessageId: "m2" }, { at: AT });
  assert.equal(event, null);
  assert.deepEqual(room.beliefs, before, "from 也不能被扣掉");
  assert.equal(room.stanceEvents.length, 1, "不该多出一条事件");
});

test("③b 改口的 from 没登记 → 同样两边不动", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1", positionId: "pos-2" }), { at: AT });
  const before = JSON.parse(JSON.stringify(room.beliefs));
  assert.equal(applySwitch(room, { member: MEMBER, from: "pos-99", to: "pos-2", sourceMessageId: "m2" }, { at: AT }), null);
  assert.deepEqual(room.beliefs, before);
});

test("③c 改口的 from/to 都要有 before/after 记录（可审计）", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  const event = applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m2" }, { at: AT });
  assert.equal(event.from.logoddsBefore, 1);
  assert.equal(event.from.logoddsAfter, 0);
  assert.equal(event.to.logoddsBefore, 0);
  assert.equal(event.to.logoddsAfter, 1);
  for (const side of [event.from, event.to]) {
    assert.equal(side.logoddsAfter, side.logoddsBefore + side.delta);
  }
});

// --------------------------------------------------------- ④ 锚定一致

test("④ 改口与普通表态用同一套算术（含锚定）", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1", strength: "strong" }), { at: AT }); // pos-1 = 2
  applySwitch(room, { member: MEMBER, from: "pos-1", to: "pos-2", sourceMessageId: "m2" }, { at: AT, anchoring: 1 });
  // anchoring=1 → 先把当前值拉到 0，再叠加
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), -STRENGTH_WEIGHT.medium, "from：0 - 1");
  assert.equal(logOddsOf(room, MEMBER, "pos-2"), STRENGTH_WEIGHT.medium, "to：0 + 1");
});

// ------------------------------------------------------ ⑤ 不一致能被发现

test("⑤ 有人绕过事件直接改 beliefs → reconcile 必须报警", () => {
  const room = roomWith();
  applyArgument(room, support({ sourceMessageId: "m1" }), { at: AT });
  const clean = reconcileBeliefs(room);
  assert.equal(clean.matched, true, "正常路径必须一致");

  room.beliefs[beliefKeyOf(MEMBER, "pos-1")].logodds = 99; // 篡改
  const dirty = reconcileBeliefs(room);
  assert.equal(dirty.matched, false, "篡改必须被发现");
  assert.equal(logOddsOf(room, MEMBER, "pos-1"), 1, "并且被事件流纠正回来");
});

// ------------------------------------------------------------ ⑥ 幂等

test("⑥ 重复应用同一事件不改变重放结果", () => {
  const room = roomWith();
  const arg = { member: MEMBER, positionId: "pos-1", polarity: "support", sourceMessageId: "m1" };
  applyArgument(room, arg, { at: AT });
  applyArgument(room, arg, { at: AT }); // 重放，被幂等吃掉
  assert.equal(room.stanceEvents.length, 1);
  assert.equal(rebuildBeliefs(room)[beliefKeyOf(MEMBER, "pos-1")].logodds, 1, "不能变成 2");
});
