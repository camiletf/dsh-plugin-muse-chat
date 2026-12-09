import test from "node:test";
import assert from "node:assert/strict";

import {
  decideDeterministic,
  fallbackRoute,
  planSpeakers,
  isTopicRoute,
  mentionNames,
  EXECUTION,
  SCOPE,
  LAYER,
} from "../lib/runtime/mode.js";

/* L0 确定性路由（v1.32）
 *
 * v1.23–v1.31 用的是三张正则词表（TOPIC_SIGNALS / ALL_SIGNALS /
 * RESPONSE_ONLY_SIGNALS），那一版已经整表删除。
 *
 * 这里测的是**删掉词表之后 L0 还剩什么**：只认无歧义的显式信号，
 * 任何自然语言措辞都必须落到 null（交给 L1 用模型判断）。
 */

const MEMBERS = [
  { id: "p1", name: "技术架构师" },
  { id: "p2", name: "验收官" },
  { id: "p3", name: "风险分析师" },
];

// ---------------------------------------------------------------- L0 命中的四种

test("① @单个成员：mentioned + response", () => {
  const out = decideDeterministic({ text: "@技术架构师 你怎么看", mentions: [{ id: "p1", name: "技术架构师" }] });
  assert.equal(out.layer, LAYER.L0);
  assert.equal(out.executionType, EXECUTION.response);
  assert.equal(out.recipientScope, SCOPE.mentioned);
  assert.equal(out.reason, "mention:single");
  assert.deepEqual(out.members, ["技术架构师"]);
});

test("② @多个成员：mentioned + response，members 全带上", () => {
  const out = decideDeterministic({
    text: "@技术架构师 @风险分析师 各自说下",
    mentions: ["技术架构师", "风险分析师"],
  });
  assert.equal(out.recipientScope, SCOPE.mentioned);
  assert.equal(out.executionType, EXECUTION.response);
  assert.equal(out.reason, "mention:multi");
  assert.deepEqual(out.members, ["技术架构师", "风险分析师"]);
});

test("③ @all：all + response（全员不等于持续协作）", () => {
  for (const text of ["@all 介绍一下自己", "@ALL 都来说说", "@All 报到"]) {
    const out = decideDeterministic({ text });
    assert.equal(out.recipientScope, SCOPE.all, text);
    assert.equal(out.executionType, EXECUTION.response, text);
    assert.equal(out.reason, "mention:all", text);
  }
});

test("@allison 不是 @all（要有边界）", () => {
  assert.equal(decideDeterministic({ text: "@allison 你看下这个" }), null);
});

test("④ /topic：all + topic", () => {
  const out = decideDeterministic({ text: "/topic 讨论一下存储选型" });
  assert.equal(out.executionType, EXECUTION.topic);
  assert.equal(out.recipientScope, SCOPE.all);
  assert.equal(out.reason, "command:/topic");
});

test("/topic 必须出现在开头，且不能被更长的词吃掉", () => {
  assert.equal(decideDeterministic({ text: "/topics 讨论一下" }), null, "/topics 不是命令");
  assert.equal(decideDeterministic({ text: "用好了/topic 里说的那套" }), null, "句中出现不算命令");
  // 光一个命令也算：命令本身就是显式意图，主题用房间当前的
  assert.equal(decideDeterministic({ text: "/topic" }).executionType, EXECUTION.topic);
  assert.equal(decideDeterministic({ text: "  /topic  " }).executionType, EXECUTION.topic);
});

test("⑥ 显式命令字符串（老客户端）：以字段为准", () => {
  assert.equal(decideDeterministic({ text: "随便说点什么", explicit: "panel" }).recipientScope, SCOPE.all);
  assert.equal(decideDeterministic({ text: "随便说点什么", explicit: "solo" }).recipientScope, SCOPE.auto);
  assert.equal(decideDeterministic({ text: "随便说点什么", explicit: "mention" }).recipientScope, SCOPE.mentioned);
  assert.equal(decideDeterministic({ text: "随便说点什么", explicit: "debate" }).executionType, EXECUTION.topic);
});

test("⑥ 显式对象（新客户端）：executionType / recipientScope 都认", () => {
  const topic = decideDeterministic({ text: "随便", explicit: { executionType: "topic" } });
  assert.equal(topic.executionType, EXECUTION.topic);
  assert.equal(topic.reason, "explicit:field");

  const all = decideDeterministic({ text: "随便", explicit: { recipientScope: "all" } });
  assert.equal(all.recipientScope, SCOPE.all);
  assert.equal(all.executionType, EXECUTION.response);
});

test("显式命令优先级高于 @ 和正文", () => {
  const out = decideDeterministic({
    text: "@技术架构师 你怎么看",
    mentions: ["技术架构师"],
    explicit: { executionType: "topic", recipientScope: "all" },
  });
  assert.equal(out.executionType, EXECUTION.topic, "字段说了算");
  assert.equal(out.recipientScope, SCOPE.all);
});

// ------------------------------------------------- L0 绝不判断自然语言（关键）

test("L0 不做语义：要求持续协作的说法必须落到 null（交给 L1）", () => {
  const topicish = [
    "大家深入讨论一下这个架构",
    "我们把这个问题好好聊透",
    "让他们针对彼此的观点来回交流",
    "架构师和风险分析师继续交锋",
    "别直接给我结论，让他们互相辩论",
    "让他们继续讨论这个分歧",
    "组织一场多轮讨论，最后给我一个结论",
  ];
  for (const text of topicish) {
    assert.equal(decideDeterministic({ text }), null, `${text} 必须交给 L1，不能由 L0 猜`);
  }
});

test("L0 不做语义：全员召集的说法同样落到 null", () => {
  const allish = ["兄弟们出来冒个泡", "大家都出来打个招呼", "各位都说说自己的看法", "都说说自己是负责什么的"];
  for (const text of allish) {
    assert.equal(decideDeterministic({ text }), null, `${text} 必须交给 L1`);
  }
});

test("L0 不做语义：普通提问落到 null", () => {
  const plain = [
    "评审一下这个方案",
    "深入分析一下这个架构",
    "帮我仔细检查这份设计",
    "这个方案有什么问题",
    "今天进度怎么样",
    "随便聊聊",
  ];
  for (const text of plain) {
    assert.equal(decideDeterministic({ text }), null, text);
  }
});

test("回归：『大家深入讨论一下这个架构』以前被判成全员响应，现在必须进 L1", () => {
  // 这是 v1.29 的真机 bug：TOPIC_SIGNALS 里没有这句 → 判成 response + all，
  // Topic 从未启动。删掉词表后它落到 null，由 L1 判断，才有可能判成 topic。
  assert.equal(decideDeterministic({ text: "大家深入讨论一下这个架构" }), null);
});

// ---------------------------------------------------------------- 小工具

test("mentionNames：对象 / id / 名字都能吃，且去重", () => {
  assert.deepEqual(
    mentionNames([{ id: "p1", name: "技术架构师" }, "技术架构师", "验收官"]),
    ["技术架构师", "验收官"],
  );
  assert.deepEqual(mentionNames(["", null, undefined]), []);
  assert.deepEqual(mentionNames(undefined), []);
});

test("fallbackRoute：永远落在最轻的一侧", () => {
  const route = fallbackRoute("judge-failed");
  assert.equal(route.executionType, EXECUTION.response);
  assert.equal(route.recipientScope, SCOPE.auto);
  assert.equal(route.reason, "judge-failed");
});

test("isTopicRoute", () => {
  assert.equal(isTopicRoute({ executionType: "topic" }), true);
  assert.equal(isTopicRoute({ executionType: "response" }), false);
  assert.equal(isTopicRoute(null), false);
});

// ------------------------------------------------- 判定有没有真的落到执行上

test("planSpeakers：topic + all → 全员各说一次，并且追加互相回应那一轮", () => {
  const out = planSpeakers(
    { executionType: "topic", recipientScope: "all", members: [] },
    { participants: MEMBERS },
  );
  assert.equal(out.topicRound, true, "Topic 必须真的落到执行上");
  assert.deepEqual(out.speakers.map((m) => m.name), ["技术架构师", "验收官", "风险分析师"]);
});

test("planSpeakers：topic + 点名 → 只有被点名的人，但仍然要互相回应", () => {
  const out = planSpeakers(
    { executionType: "topic", recipientScope: "mentioned", members: ["技术架构师", "风险分析师"] },
    { participants: MEMBERS },
  );
  assert.equal(out.topicRound, true);
  assert.deepEqual(out.speakers.map((m) => m.name), ["技术架构师", "风险分析师"]);
});

test("planSpeakers：response + all → 全员各答一份，不追加轮次", () => {
  const out = planSpeakers(
    { executionType: "response", recipientScope: "all", members: [] },
    { participants: MEMBERS },
  );
  assert.equal(out.topicRound, false);
  assert.equal(out.speakers.length, 3);
});

test("planSpeakers：结构化点名优先于路由给的 members", () => {
  const out = planSpeakers(
    { executionType: "response", recipientScope: "mentioned", members: ["风险分析师"] },
    { participants: MEMBERS, mentioned: [MEMBERS[1]] },
  );
  assert.deepEqual(out.speakers.map((m) => m.name), ["验收官"]);
});

test("planSpeakers：response + auto → 空列表（交给调用方兜底选人）", () => {
  const out = planSpeakers(
    { executionType: "response", recipientScope: "auto", members: [] },
    { participants: MEMBERS },
  );
  assert.equal(out.topicRound, false);
  assert.deepEqual(out.speakers, []);
});

test("planSpeakers：正文里的 @ 兜底识别", () => {
  const out = planSpeakers(
    { executionType: "response", recipientScope: "auto", members: [] },
    { participants: MEMBERS, text: "@验收官 你看下这条" },
  );
  assert.deepEqual(out.speakers.map((m) => m.name), ["验收官"]);
});
