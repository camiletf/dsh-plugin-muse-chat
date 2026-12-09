import test from "node:test";
import assert from "node:assert/strict";

import {
  applyArgument, logOddsOf, probabilityOf, beliefKeyOf, stanceSnapshot,
  leadingPositionOf, STRENGTH_WEIGHT, DEFAULT_UPTAKE,
} from "../lib/runtime/beliefs.js";
import { resolvePosition, positionRegistryOf, pendingStancesOf, identityOf } from "../lib/runtime/positions.js";
import { applySwitch } from "../lib/runtime/beliefs.js";
import { validateStancePayload } from "../lib/runtime/validate.js";

/* Belief Engine 最小版（arXiv 2605.15343）
 *
 * 立场是**独立的数值状态**（log-odds），每条论据对它增量更新。
 * v1.17 起加了硬门槛：这些是确定性数据校验，不交给模型判断。 */

const REGISTRY_IDS = ["pos-a", "pos-b", "p", "pos-200", "pos-20000"];
const room = () => ({
  beliefs: {}, stanceEvents: [], memories: [], pendingStanceEvents: [],
  positionRegistry: REGISTRY_IDS.map((id) => ({ positionId: id })),
});
/** 论据默认带 sourceMessageId——没有出处的立场不该存在 */
const arg = (over) => ({ sourceMessageId: "m1", ...over });

test("中立起点是 0，概率 0.5", () => {
  const r = room();
  assert.equal(logOddsOf(r, "架构师", "pos-a"), 0);
  assert.equal(probabilityOf(0), 0.5);
});

test("一条支持论据把立场推正", () => {
  const r = room();
  applyArgument(r, arg({ member: "架构师", positionId: "pos-a", polarity: "support" }));
  assert.ok(logOddsOf(r, "架构师", "pos-a") > 0);
});

test("反对论据把立场推负", () => {
  const r = room();
  applyArgument(r, arg({ member: "风险分析师", positionId: "pos-a", polarity: "oppose" }));
  assert.ok(logOddsOf(r, "风险分析师", "pos-a") < 0);
});

test("强度影响移动幅度：strong > medium > weak", () => {
  const w = room(); applyArgument(w, arg({ member: "m", positionId: "p", polarity: "support", strength: "weak" }));
  const m = room(); applyArgument(m, arg({ member: "m", positionId: "p", polarity: "support", strength: "medium" }));
  const s = room(); applyArgument(s, arg({ member: "m", positionId: "p", polarity: "support", strength: "strong" }));
  assert.ok(logOddsOf(w, "m", "p") < logOddsOf(m, "m", "p"));
  assert.ok(logOddsOf(m, "m", "p") < logOddsOf(s, "m", "p"));
});

test("攻防抵消：从 +1 回到 0 是真实的 delta=-1，要记第二条件", () => {
  const r = room();
  applyArgument(r, arg({ member: "m", positionId: "p", polarity: "support" }));
  applyArgument(r, arg({ member: "m", positionId: "p", polarity: "oppose" }));
  assert.equal(logOddsOf(r, "m", "p"), 0);
  assert.equal(r.stanceEvents.length, 2);
  assert.equal(r.stanceEvents[1].delta, -STRENGTH_WEIGHT.medium);
});

test("delta 为 0（uptake=0）→ 丢弃事件", () => {
  const r = room();
  applyArgument(r, arg({ member: "m", positionId: "p", polarity: "support" }), { uptake: 0 });
  assert.equal(r.stanceEvents.length, 0, "什么都没变就不该有事件");
});

test("uptake 可配置：0 时不采纳任何证据", () => {
  const r = room();
  applyArgument(r, arg({ member: "m", positionId: "p", polarity: "support" }), { uptake: 0 });
  assert.equal(logOddsOf(r, "m", "p"), 0);
});

test("anchoring 可配置：1 时先归零再叠加这一条", () => {
  const r = room();
  applyArgument(r, arg({ member: "m", positionId: "p", polarity: "support", strength: "strong" }));
  // 幂等（P3.1）之后：两次表态必须是两条不同的发言，否则第二次会被正确吃掉
  applyArgument(r, arg({ member: "m", positionId: "p", polarity: "support", sourceMessageId: "m-anchor" }), { anchoring: 1 });
  assert.equal(logOddsOf(r, "m", "p"), STRENGTH_WEIGHT.medium * DEFAULT_UPTAKE);
});

test("每次更新都留下可审计事件", () => {
  const r = room();
  applyArgument(r, arg({
    member: "风险分析师", positionId: "pos-b", polarity: "oppose", strength: "strong",
    quote: "我反对直接定 200", sourceMessageId: "m7", issueId: "iss-1",
  }), { at: "2026-12-01T10:00:00.000Z" });
  const event = r.stanceEvents[0];
  assert.equal(event.type, "stance/updated");
  assert.equal(event.delta, -STRENGTH_WEIGHT.strong);
  assert.equal(event.cause.quote, "我反对直接定 200");
  assert.equal(event.cause.sourceMessageId, "m7");
});

/* ---------------- 硬门槛（确定性校验，不交给模型） ---------------- */

test("positionId 为空 → 丢弃", () => {
  const r = room();
  assert.equal(applyArgument(r, arg({ member: "m", positionId: "", polarity: "support" })), null);
  assert.equal(r.stanceEvents.length, 0);
});

test("actor 为空 → 丢弃", () => {
  const r = room();
  assert.equal(applyArgument(r, arg({ member: "", positionId: "p", polarity: "support" })), null);
});

test("sourceMessageId 不存在 → 拒绝入库", () => {
  const r = room();
  assert.equal(applyArgument(r, { member: "m", positionId: "p", polarity: "support" }), null);
  assert.equal(r.stanceEvents.length, 0);
});

test("Position 不在 Registry → 暂存待解析，不生成正式事件", () => {
  const r = room();
  const out = applyArgument(r, arg({ member: "m", positionId: "pos-未知", polarity: "support" }));
  assert.equal(out, null);
  assert.equal(r.stanceEvents.length, 0, "不该产生正式事件");
  assert.equal(pendingStancesOf(r).length, 1, "要进待解析队列");
  assert.equal(pendingStancesOf(r)[0].reason, "position-not-registered");
});

/* ---------------- Position Registry ---------------- */

test("resolvePosition：identity properties 相同 → 复用", () => {
  const r = { positionRegistry: [] };
  const first = resolvePosition(r, { title: "上限定 200", constraints: [{ subject: "检索上限", value: "200", unit: "条" }] });
  const again = resolvePosition(r, { title: "也主张 200 条", constraints: [{ subject: "检索上限", value: "200", unit: "条" }] });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.reason, "identity");
  assert.equal(first.positionId, again.positionId);
});

test("resolvePosition：规范化名称相同 → 复用", () => {
  const r = { positionRegistry: [] };
  const first = resolvePosition(r, { title: "用 Redis" });
  const again = resolvePosition(r, { title: "用redis" });
  assert.equal(again.created, false);
  assert.equal(again.positionId, first.positionId);
});

test("resolvePosition：认不出就新建两个节点（宁可重复不错误合并）", () => {
  const r = { positionRegistry: [] };
  const a = resolvePosition(r, { title: "上限定 200" });
  const b = resolvePosition(r, { title: "上限定 20000" });
  assert.notEqual(a.positionId, b.positionId);
  assert.equal(positionRegistryOf(r).length, 2);
});

test("identityOf：数值类方案的身份由 subject+value+unit 决定", () => {
  assert.equal(identityOf({ constraints: [{ subject: "检索上限", value: "200", unit: "条" }] }), "检索上限|200|条");
  assert.equal(identityOf({ title: "没有数值" }), "", "无数值就没有身份属性");
});


/* ---------------- 四层匹配优先级的边界（v1.18） ---------------- */

test("① 不同 Issue 下即使 identity 相同也不合并", () => {
  const r = { positionRegistry: [], positionSeq: 0 };
  const a = resolvePosition(r, {
    title: "上限定 200", issueId: "iss-1",
    constraints: [{ subject: "检索上限", value: "200", unit: "条" }],
  });
  const b = resolvePosition(r, {
    title: "上限定 200", issueId: "iss-2",
    constraints: [{ subject: "检索上限", value: "200", unit: "条" }],
  });
  assert.notEqual(a.positionId, b.positionId, "不同议题下的同名数值方案是两个节点");
  assert.equal(r.positionRegistry.length, 2);
});

test("② 名称相同但身份属性冲突 → 不合并", () => {
  const r = { positionRegistry: [], positionSeq: 0 };
  const a = resolvePosition(r, {
    title: "上限 200", issueId: "iss-1",
    constraints: [{ subject: "检索上限", value: "200", unit: "条" }],
  });
  const b = resolvePosition(r, {
    title: "上限 200", issueId: "iss-1",
    constraints: [{ subject: "检索上限", value: "20000", unit: "条" }],
  });
  assert.notEqual(a.positionId, b.positionId, "同名但数值不同，绝不能合并");
});

test("④ 新建的 Position 标记为 provisional", () => {
  const r = { positionRegistry: [], positionSeq: 0 };
  const a = resolvePosition(r, { title: "用 Redis" });
  assert.equal(a.reason, "new-provisional");
  assert.equal(r.positionRegistry[0].provisional, true);
});

test("被 identity 确认过的 Position 不再是 provisional", () => {
  const r = { positionRegistry: [], positionSeq: 0 };
  resolvePosition(r, { title: "上限定 200", issueId: "iss-1" });           // provisional
  resolvePosition(r, {
    title: "上限定 200 条", issueId: "iss-1",
    constraints: [{ subject: "检索上限", value: "200", unit: "条" }],
  });
  // 第二次是「新建」还是「命中名称」取决于规范化结果，两种都允许，
  // 但只要它命中了带 identity 的节点，就必须清掉 provisional
  const withIdentity = r.positionRegistry.find((entry) => entry.identity);
  if (withIdentity && withIdentity.positionId) {
    const again = resolvePosition(r, {
      title: "还是 200 条", issueId: "iss-1",
      constraints: [{ subject: "检索上限", value: "200", unit: "条" }],
    });
    if (!again.created) {
      const entry = r.positionRegistry.find((item) => item.positionId === again.positionId);
      assert.equal(entry.provisional, false, "被身份属性确认过就不再是暂定");
    }
  }
});

test("positionId 由程序分配且不撞号", () => {
  const r = { positionRegistry: [], positionSeq: 0 };
  const ids = ["方案甲", "方案乙", "方案丙"].map((title) => resolvePosition(r, { title }).positionId);
  assert.deepEqual(ids, ["pos-1", "pos-2", "pos-3"]);
  // 模拟中间删掉一个，序号仍然往前推
  r.positionRegistry.splice(1, 1);
  const next = resolvePosition(r, { title: "方案丁" }).positionId;
  assert.equal(next, "pos-4", "不能复用已删除的编号");
});


/* ---------------- kind 三分支（v1.21） ----------------
 *
 * 之前模型把「我撤回 20000，支持 200」当成新方案，因为 schema 允许它二选一。
 * 现在 kind 决定哪些字段合法：转移走 switch_support，绝不允许进 propose 分支。 */

const ctx = {
  positions: [{ positionId: "pos-1" }, { positionId: "pos-2" }],
  members: ["技术架构师", "风险分析师"],
};

test("validate：switch_support 需要 from/to 双引用", () => {
  const out = validateStancePayload({
    arguments: [{
      kind: "switch_support", member: "风险分析师", messageId: "m5",
      from: "pos-2", to: "pos-1", quote: "我撤回 20000，支持 200。",
    }],
  }, ctx);
  assert.equal(out.value.length, 1, JSON.stringify(out.problems));
  assert.equal(out.value[0].kind, "switch_support");
  assert.equal(out.value[0].from, "pos-2");
  assert.equal(out.value[0].to, "pos-1");
});

test("validate：switch 的 from/to 必须在方案名单里", () => {
  const out = validateStancePayload({
    arguments: [{ kind: "switch_support", member: "风险分析师", messageId: "m5", from: "pos-9", to: "pos-1", quote: "x" }],
  }, ctx);
  assert.equal(out.value.length, 0);
});

test("validate：from 与 to 相同 → 不是转移", () => {
  const out = validateStancePayload({
    arguments: [{ kind: "switch_support", member: "风险分析师", messageId: "m5", from: "pos-1", to: "pos-1", quote: "x" }],
  }, ctx);
  assert.equal(out.value.length, 0);
});

test("validate：support 必须给 positionId，且不允许 proposal", () => {
  const good = validateStancePayload({
    arguments: [{ kind: "support", member: "技术架构师", messageId: "m2", positionId: "pos-1", quote: "支持 200" }],
  }, ctx);
  assert.equal(good.value.length, 1);

  const bad = validateStancePayload({
    arguments: [{ kind: "support", member: "技术架构师", messageId: "m2", quote: "支持 200" }],
  }, ctx);
  assert.equal(bad.value.length, 0, "没有 positionId 的 support 应被丢弃");
});

test("validate：propose 的 proposal 不许是整句、不许含转移动作词", () => {
  const sentence = validateStancePayload({
    arguments: [{ kind: "propose", member: "风险分析师", messageId: "m5", proposal: "我撤回 20000，支持 200", quote: "x" }],
  }, ctx);
  assert.equal(sentence.value.length, 0, "转移动作词必须被挡回 switch_support");

  const ok = validateStancePayload({
    arguments: [{ kind: "propose", member: "风险分析师", messageId: "m5", proposal: "上限改为 5000 条", quote: "x" }],
  }, ctx);
  assert.equal(ok.value.length, 1);
});

test("applySwitch：一条事件同时带 from / to，belief 双向移动", () => {
  const r = room();
  applyArgument(r, arg({ member: "风险分析师", positionId: "pos-20000", polarity: "support" }));
  const event = applySwitch(r, {
    member: "风险分析师", from: "pos-20000", to: "pos-a",
    sourceMessageId: "m5", quote: "我撤回 20000，支持 200",
  });
  assert.ok(event, "应该产生一条转移事件");
  assert.equal(event.type, "stance/switch_support");
  assert.equal(event.from.positionId, "pos-20000");
  assert.equal(event.to.positionId, "pos-a");
  assert.ok(event.from.delta < 0, "放弃的方案要掉分");
  assert.ok(event.to.delta > 0, "转向的方案要加分");
  assert.ok(logOddsOf(r, "风险分析师", "pos-a") > 0);
  assert.ok(logOddsOf(r, "风险分析师", "pos-20000") < STRENGTH_WEIGHT.medium);
});

test("applySwitch：缺 from/to 或方案未登记 → 不产生事件", () => {
  const r = room();
  assert.equal(applySwitch(r, { member: "A", from: "", to: "pos-a", sourceMessageId: "m1" }), null);
  assert.equal(applySwitch(r, { member: "A", from: "pos-未知", to: "pos-a", sourceMessageId: "m1" }), null);
  assert.equal(r.stanceEvents.length, 0);
});
