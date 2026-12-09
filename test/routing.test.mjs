import test from "node:test";
import assert from "node:assert/strict";
import {
  capabilityOf,
  hasCapability,
  matchedCapability,
  pickSolo,
  classifyRequest,
} from "../lib/runtime/routing.js";

/* 确定性路由：不许调模型，全部靠结构信号与配置。
 * 删除 Social 之后，这里不再有「寒暄 / 任务」的分类测试——
 * 寒暄就是普通消息，只按 audience / interaction 决定怎么组织。 */

const MEMBERS = [
  { id: "p1", name: "架构师", role: "架构" },
  { id: "p2", name: "验收官", role: "验收" },
  { id: "p3", name: "成本官", role: "成本" },
  { id: "p4", name: "风险官", role: "风险" },
];
const room = (over = {}) => ({ participants: MEMBERS, turns: [], totalTurns: 0, ...over });

test("职责来自配置或固定映射，不看模型脸色", () => {
  assert.equal(capabilityOf({ role: "架构" }), "architect");
  assert.equal(capabilityOf({ role: "验收" }), "testing");
  assert.equal(capabilityOf({ role: "成本" }), "cost");
  assert.equal(capabilityOf({ role: "风险" }), "risk");
  assert.equal(capabilityOf({ role: "兼容" }), "compatibility");
  assert.equal(capabilityOf({ role: "主张" }), "generalist");
  // 声明的能力优先于 role 推导（老字段 capability 已废弃，读快照）
  assert.equal(capabilityOf({ role: "主张", snapshot: { capabilities: ["risk"] } }), "risk");
  assert.equal(capabilityOf({ role: "主张", snapshot: { capabilities: ["risk", "cost"] } }), "risk", "数组第一个是主能力");
});

test("命中多个职责时按固定优先级收敛", () => {
  assert.equal(matchedCapability("这个方案的架构怎么分层"), "architect");
  assert.equal(matchedCapability("预算大概多少"), "cost");
  // 架构 + 风险 平手 → 风险优先（CAPABILITY_PRIORITY 里 risk 在前）
  assert.equal(matchedCapability("架构有什么风险"), "risk");
  assert.equal(matchedCapability("今天天气不错"), null);
});

test("Solo 选人：点名 > 职责 > 上一轮发言者 > seat 轮转", () => {
  assert.equal(pickSolo(room(), "随便聊聊", ["p2"]).id, "p2");
  assert.equal(pickSolo(room(), "这个预算多少", []).id, "p3");
  assert.equal(
    pickSolo(room({ turns: [{ speakerId: "p4" }] }), "今天天气不错", []).id,
    "p4",
  );
  assert.equal(pickSolo(room({ totalTurns: 1 }), "今天天气不错", []).id, "p2");
});

test("分类：命令 > 点名 > 讨论 > 复数 > Solo", () => {
  const r = room();
  // 命令压过一切
  assert.equal(classifyRequest({ room: r, text: "兄弟们出来冒个泡", explicit: "solo" }).kind, "solo");
  // 复数指代 → 全员
  assert.equal(classifyRequest({ room: r, text: "兄弟们出来冒个泡" }).kind, "panel");
  // 无复数 → 单人
  assert.equal(classifyRequest({ room: r, text: "这个插件的架构怎么落的？" }).kind, "solo");
  // 点名
  assert.equal(classifyRequest({ room: r, text: "@验收官 你看下这条", mentions: ["p2"] }).kind, "mention");
  // 讨论词 → debate（即使有复数）
  assert.equal(classifyRequest({ room: r, text: "大家讨论一下这个架构" }).kind, "debate");
});

test("寒暄没有特殊路径：措辞一样就一样处理", () => {
  const r = room();
  // 同一件事（问职责），换措辞不应分叉
  assert.equal(classifyRequest({ room: r, text: "都说说自己是负责什么的" }).kind, "panel");
  assert.equal(classifyRequest({ room: r, text: "你们都是干什么的" }).kind, "panel");
  assert.equal(classifyRequest({ room: r, text: "都说说自己是干什么的" }).kind, "panel");
  // 单数招呼 → 单人
  assert.equal(classifyRequest({ room: r, text: "你好" }).kind, "solo");
  assert.equal(classifyRequest({ room: r, text: "早" }).kind, "solo");
});

test("已有讨论时后续消息留在同一个 Topic，不新建也不升级", () => {
  const r = room({ debateOpen: true });
  assert.equal(classifyRequest({ room: r, text: "那成本呢" }).kind, "debate");
  // 但显式 Solo 仍然优先
  assert.equal(classifyRequest({ room: r, text: "就一个人答", explicit: "solo" }).kind, "solo");
});

test("targets：多人给全体，点名只给被点的人", () => {
  const r = room();
  const panel = classifyRequest({ room: r, text: "大家都看看" });
  assert.deepEqual(panel.targets.map((m) => m.id).sort(), ["p1", "p2", "p3", "p4"]);

  const mention = classifyRequest({ room: r, text: "@风险官 你看下", mentions: ["p4"] });
  assert.deepEqual(mention.targets.map((m) => m.id), ["p4"]);

  const solo = classifyRequest({ room: r, text: "这个大概多少成本" });
  assert.equal(solo.targets.length, 1);
  assert.equal(solo.targets[0].id, "p3");
});

test("action：分析词决定 analyze，否则 explain（不再有 smalltalk）", () => {
  const r = room();
  assert.equal(classifyRequest({ room: r, text: "分析一下这个架构的风险" }).action, "analyze");
  assert.equal(classifyRequest({ room: r, text: "这个插件是做什么的" }).action, "explain");
  assert.equal(classifyRequest({ room: r, text: "你好" }).action, "explain");
});

test("多能力成员：声明了什么就能匹配什么", () => {
  assert.equal(hasCapability({ snapshot: { capabilities: ["architect", "risk"] } }, "risk"), true);
  assert.equal(hasCapability({ snapshot: { capabilities: ["architect"] } }, "risk"), false);
  // 混合房间：只有声明了 risk 的人会在「风险」话题里被选中
  const room = {
    participants: [
      { id: "p1", snapshot: { capabilities: ["architect"] } },
      { id: "p2", snapshot: { capabilities: ["architect", "risk"] } },
    ],
    turns: [],
    totalTurns: 0,
  };
  assert.equal(pickSolo(room, "这里有什么风险", []).id, "p2");
  assert.equal(pickSolo(room, "这个架构怎么分层", []).id, "p1", "都具备 architect 时按顺序取第一个");
});

test("两会话同名字但能力不同：各自按自己的声明被选中", () => {
  const room = {
    participants: [
      { id: "p1", snapshot: { capabilities: ["cost"] } },
      { id: "p2", snapshot: { capabilities: ["testing"] } },
    ],
    turns: [],
    totalTurns: 0,
  };
  assert.equal(pickSolo(room, "预算大概多少", []).id, "p1");
  assert.equal(pickSolo(room, "这个怎么验收", []).id, "p2");
});
