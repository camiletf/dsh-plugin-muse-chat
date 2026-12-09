import test from "node:test";
import assert from "node:assert/strict";
import { parseMessageIntent } from "../lib/runtime/intent.js";
import { planFor } from "../lib/runtime/routing.js";

/* 删除 Social 之后的 Router 语义：
 *
 *   · 不再判断「这句话是不是任务」「是不是寒暄」——那是 agent 的事；
 *   · 只解析两类结构信号：谁参与（audience）、几轮（interaction）；
 *   · action 只分 explain / analyze，用来选提示词侧重，不参与 kind。 */

const MEMBERS = [
  { id: "p1", name: "主张者", role: "主张" },
  { id: "p2", name: "反驳者", role: "反驳" },
  { id: "p3", name: "验收官", role: "验收" },
  { id: "p4", name: "神秘人", role: "implementer" },
];
const room = (over = {}) => ({ participants: MEMBERS, turns: [], totalTurns: 0, ...over });

const parse = (text, over = {}) => {
  const r = room(over.room || {});
  const intent = parseMessageIntent({
    raw: text,
    mentions: over.mentions || [],
    explicit: over.explicit || null,
    room: r,
  });
  return { intent, plan: planFor(intent, r, text) };
};

test("寒暄就是普通消息：没有复数指代就单人，有复数就全员", () => {
  // 单数招呼：一个人回
  for (const text of ["你好", "在吗", "早"]) {
    const { intent, plan } = parse(text);
    assert.equal(plan.kind, "solo", `${text} 应走单答`);
    assert.equal(intent.audience, "default", text);
    assert.equal(plan.targets.length, 1, text);
    assert.equal(intent.interaction, "one_shot", text);
  }
  // 「大家」是对所有人说的，走多人
  const greet = parse("大家好哇");
  assert.equal(greet.intent.audience, "all");
  assert.equal(greet.plan.kind, "panel");
});

test("复数指代 = 全员参与，和是不是寒暄无关", () => {
  for (const text of ["都出来冒个泡", "大家都出来说句话", "你们都是干什么的", "兄弟们介绍下自己", "大家辛苦了"]) {
    const { intent, plan } = parse(text);
    assert.equal(intent.audience, "all", text);
    assert.equal(plan.kind, "panel", text);
    assert.equal(plan.targets.length, 4, text);
  }
});

test("没有复数指代的问题 → 单人（问插件和问群成员都不特殊对待）", () => {
  const { plan, intent } = parse("这个插件是干什么的");
  assert.equal(plan.kind, "solo");
  assert.equal(intent.audience, "default");
});

test("受众优先级：命令 > @ > 复数 > 默认", () => {
  // 命令压过一切
  const cmd = parse("大家都看看", { explicit: "solo" });
  assert.equal(cmd.intent.audience, "default");
  assert.equal(cmd.plan.kind, "solo");
  // @ 压过复数
  const at = parse("@验收官 大家都看看", { mentions: ["p3"] });
  assert.equal(at.intent.audience, "mentioned");
  assert.deepEqual(at.plan.targets.map((m) => m.id), ["p3"]);
  // 复数
  assert.equal(parse("大家都看看").intent.audience, "all");
  // 默认
  assert.equal(parse("看看这个").intent.audience, "default");
});

test("交互优先级：命令=讨论 > 房间已开 Topic > 讨论词 > 一次性", () => {
  assert.equal(parse("随便说说", { explicit: "debate" }).intent.interaction, "debate");
  assert.equal(parse("接着说", { room: { debateOpen: true } }).intent.interaction, "debate");
  assert.equal(parse("大家讨论一下这个架构").intent.interaction, "debate");
  assert.equal(parse("看看这个").intent.interaction, "one_shot");
});

test("房间已开 Topic 时，寒暄也不会退出讨论", () => {
  const { intent, plan } = parse("大家好哇", { room: { debateOpen: true } });
  assert.equal(intent.interaction, "debate", "已在对话题里，继续讨论");
  assert.equal(plan.kind, "debate");
});

test("action 只有解释和分析两档，不再有 smalltalk", () => {
  assert.equal(parse("为什么这么慢").intent.action, "explain");
  assert.equal(parse("分析一下这个架构的风险").intent.action, "analyze");
  assert.equal(parse("大家好哇").intent.action, "explain", "寒暄也走 explain，不再有 smalltalk");
  const all = parse("都说说自己是干什么的").intent;
  assert.ok(["explain", "analyze"].includes(all.action));
});

test("判定来源：命令 > 点名 > 规则 > 兜底", () => {
  assert.equal(parse("随便说说", { explicit: "panel" }).intent.source, "command");
  assert.equal(parse("@反驳者 你看下", { mentions: ["p2"] }).intent.source, "mention");
  assert.equal(parse("大家都看看").intent.source, "rule");
  assert.equal(parse("看看这个").intent.source, "default");
});

test("成员名不会撞词表：@验收官 不会被当成「验收」这个职责", () => {
  const { intent, plan } = parse("@验收官 你看看这个", { mentions: ["p3"] });
  assert.equal(plan.kind, "mention");
  assert.deepEqual(plan.targets.map((m) => m.id), ["p3"]);
});

test("意图里不再有 social / detail 字段", () => {
  const solo = parse("你好").intent;
  assert.equal(solo.matched, "fallback-solo");
  assert.ok(!("social" in solo));
  assert.ok(!("detail" in solo));
  const all = parse("大家好哇").intent;
  assert.equal(all.matched, "panel-intent", "复数指代按 panel 处理，不再是 social");
});
