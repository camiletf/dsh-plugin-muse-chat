import test from "node:test";
import assert from "node:assert/strict";

import {
  judgeIntent,
  validateVerdict,
  routeMessage,
  JUDGE_MAX_TOKENS,
  JUDGE_RETRY_MAX_TOKENS,
} from "../lib/runtime/routing.js";
import { intentSystem, intentSchema, intentBody } from "../lib/runtime/prompts.js";

/* 第一层：固定模型输出。
 *
 * 这里**不测模型判得对不对**（那是第二层 intent-semantic 的事），
 * 只测「模型给出这个答案之后，系统会不会正确执行它」：
 *   · L0 短路，一次模型都不调
 *   · 结构校验：非法枚举、未知成员、参与者不足 → 降级
 *   · 解析失败 / 报错 / 空输出 → 降级，永不抛错
 *   · 判定结果真的落到执行分支上（planSpeakers）
 */

const MEMBERS = [
  { id: "p1", name: "技术架构师" },
  { id: "p2", name: "验收官" },
  { id: "p3", name: "风险分析师" },
];

/**
 * 假 llm：按顺序吐出预置的流式分片，并记录每次调用的参数。
 * `resolveModelInfo` 可选——用来验证「按声明档位挑最弱推理档」。
 */
function fakeLlm(replies, { declared = null, throwOnCall = null } = {}) {
  const calls = [];
  return {
    calls,
    resolveModelInfo: async () => (declared ? { reasoning: { efforts: declared.map((id) => ({ id })) } } : {}),
    stream(options) {
      calls.push(options);
      if (throwOnCall !== null) throw throwOnCall;
      const chunks = replies.length > 0 ? replies.shift() : [{ type: "text-delta", text: "{}" }];
      return (async function* gen() {
        for (const chunk of chunks) yield chunk;
      })();
    },
  };
}

/**
 * 所有 L1 调用都必须带 provider/model。
 *
 * 真机实测：不给这两个字段时宿主不报错、只返回空流，路由会静默降级成 response。
 * 所以测试也一律走这个包装，把"缺模型"挡在测试外面。
 */
const routeOf = (llm, options) => routeMessage(llm, { provider: "mock", model: "m1", ...options });
const judgeOf = (llm, options) => judgeIntent(llm, { provider: "mock", model: "m1", ...options });

/** 一次调用就吐出这段 JSON。 */
const replyJson = (value) => [[{ type: "text-delta", text: JSON.stringify(value) }]];

// ------------------------------------------------------------ L0 短路（0 次调用）

test("L0 命中：@成员 一次模型调用都不发", async () => {
  const llm = fakeLlm([]);
  const route = await routeOf(llm, {
    text: "@技术架构师 你怎么看",
    mentions: [MEMBERS[0]],
    participants: MEMBERS,
  });
  assert.equal(llm.calls.length, 0, "L0 必须 0 次调用");
  assert.equal(route.layer, "L0");
  assert.equal(route.recipientScope, "mentioned");
  assert.equal(route.executionType, "response");
});

test("L0 命中：/topic 也不调模型", async () => {
  const llm = fakeLlm([]);
  const route = await routeOf(llm, { text: "/topic 存储选型", participants: MEMBERS });
  assert.equal(llm.calls.length, 0);
  assert.equal(route.executionType, "topic");
  assert.equal(route.recipientScope, "all");
});

test("单候选短路：房间里只有一个人，L1 没有可判断对象 → 0 次调用", async () => {
  const llm = fakeLlm([]);
  const route = await routeOf(llm, { text: "大家深入讨论一下", participants: [MEMBERS[0]] });
  assert.equal(llm.calls.length, 0);
  assert.equal(route.executionType, "response", "一个人不可能开 Topic");
  assert.equal(route.recipientScope, "auto");
  assert.equal(route.reason, "single-candidate");
});

test("房间空的也不炸", async () => {
  const llm = fakeLlm([]);
  const route = await routeOf(llm, { text: "大家讨论一下", participants: [] });
  assert.equal(route.executionType, "response");
  assert.equal(llm.calls.length, 0);
});

test("没有 provider/model 就快速降级，一次调用都不发", async () => {
  // 真机教训（2026-12-01）：不给 provider/model 时宿主不报错、只返回空流，
  // 路由于是静默降级成 response —— Topic 永远开不起来，还查不出来。
  // 所以缺模型必须显式快速失败，留下 judge-no-model 这条线索。
  const llm = fakeLlm(replyJson({ executionType: "topic", recipientScope: "all" }));
  const route = await routeMessage(llm, { text: "大家深入讨论一下", participants: MEMBERS });
  assert.equal(llm.calls.length, 0, "缺模型时不该发请求");
  assert.equal(route.executionType, "response");
  assert.match(route.reason, /no-model/);
  assert.deepEqual(route.degraded, ["no-model"]);
});

// --------------------------------------------------------- L1 正常路径（1 次调用）

test("L1：模型说是 response + auto，就按 response + auto 执行", async () => {
  const llm = fakeLlm(replyJson({ executionType: "response", recipientScope: "auto", members: [], reason: "一次性提问" }));
  const route = await routeOf(llm, { text: "这个方案有什么问题", participants: MEMBERS });
  assert.equal(llm.calls.length, 1);
  assert.equal(route.layer, "L1");
  assert.equal(route.executionType, "response");
  assert.equal(route.recipientScope, "auto");
  assert.deepEqual(route.degraded, []);
  assert.equal(route.reason, "一次性提问");
});

test("L1：模型说是 topic + all，就真的开 Topic", async () => {
  const llm = fakeLlm(replyJson({ executionType: "topic", recipientScope: "all", members: [], reason: "要成员互相回应" }));
  const route = await routeOf(llm, { text: "大家深入讨论一下这个架构", participants: MEMBERS });
  assert.equal(llm.calls.length, 1);
  assert.equal(route.executionType, "topic");
  assert.equal(route.recipientScope, "all");
  assert.deepEqual(route.degraded, []);
});

test("L1 只看这条消息：prompt 里带成员和当前 Topic，但不带聊天记录", async () => {
  const llm = fakeLlm(replyJson({ executionType: "response", recipientScope: "auto" }));
  await routeOf(llm, {
    text: "接着刚才说的",
    participants: MEMBERS,
    activeTopic: { trigger: "存储选型", topic: "ES 上限" },
  });
  const sent = llm.calls[0];
  const body = sent.messages[0].content[0].text;
  assert.match(body, /技术架构师/, "成员名要在正文里");
  assert.match(body, /ES 上限/, "当前 Topic 要在正文里");
  assert.ok(!/讨论记录|transcript/i.test(body), "路由不该看到整场讨论");
});

test("L1：推理档只在合法枚举里挑，绝不用适配器声明的 off", async () => {
  // gateway 适配器把 off 也声明成一个 effort，但那个值发到上游会 400。
  // 所以必须走 finalize.js 的 lowestReasoningEffort（只在 none|low|high|xhigh|max 里挑）。
  const llm = fakeLlm(replyJson({ executionType: "response", recipientScope: "auto" }), {
    declared: ["off", "medium", "low", "max"],
  });
  await routeOf(llm, { text: "随便聊聊", participants: MEMBERS });
  assert.equal(llm.calls[0].maxTokens, JUDGE_MAX_TOKENS);
  assert.equal(llm.calls[0].reasoningEffort, "low", "off 不能用，退而求其次挑 low");
});

test("L1：模型没声明推理档位时不要瞎传", async () => {
  const llm = fakeLlm(replyJson({ executionType: "response", recipientScope: "auto" }));
  await routeOf(llm, { text: "随便聊聊", participants: MEMBERS });
  assert.equal("reasoningEffort" in llm.calls[0], false);
});

test("判据必须走 user 消息，不能只靠 system 字段", async () => {
  // 真机证据（2026-12-01）：宿主 llm.stream 的 system 字段没送到模型。
  // 同一句话、同一模型：带判据 response 3/3，不带判据 topic 3/3；
  // 生产环境里「深入分析一下这个架构」被判 topic 4/5，行为和"不带判据"一致。
  const llm = fakeLlm(replyJson({ executionType: "response", recipientScope: "auto" }));
  await routeOf(llm, { text: "深入分析一下这个架构", participants: MEMBERS });
  const sent = llm.calls[0];
  const body = sent.messages[0].content[0].text;
  assert.match(body, /说给/, "判据要出现在正文里——那是唯一实测有效的通道");
  assert.match(body, /拿不准就返回 response/, "保守兜底也要在正文里");
  assert.ok(String(sent.system || "").length > 0, "system 照旧传，但不能是唯一通道");
});

test("L1：预算 600 起，空输出才放宽到 1800", () => {
  // 规格写 ≤200，但真实适配器的 low 档推理会先吃掉一批 token（实测推理 689–1464 字）。
  assert.equal(JUDGE_MAX_TOKENS, 600);
  assert.equal(JUDGE_RETRY_MAX_TOKENS, 1800);
});

// ------------------------------------------------------------ 结构校验与降级

test("校验：executionType 非法 → 降级 response，并留下痕迹", () => {
  const { value, degraded } = validateVerdict(
    { executionType: "deep", recipientScope: "all" },
    { participants: MEMBERS },
  );
  assert.equal(value.executionType, "response");
  assert.ok(degraded.some((item) => item.startsWith("executionType:")), degraded.join(","));
});

test("校验：recipientScope 非法 → 降级 auto", () => {
  const { value, degraded } = validateVerdict(
    { executionType: "response", recipientScope: "everyone" },
    { participants: MEMBERS },
  );
  assert.equal(value.recipientScope, "auto");
  assert.ok(degraded.some((item) => item.startsWith("recipientScope:")));
});

test("校验：不在房间里的成员被剔除", () => {
  const { value, degraded } = validateVerdict(
    { executionType: "response", recipientScope: "mentioned", members: ["技术架构师", "隔壁老王"] },
    { participants: MEMBERS },
  );
  assert.deepEqual(value.members, ["技术架构师"]);
  assert.ok(degraded.includes("member:隔壁老王"));
});

test("校验：所有成员都不在房间里 → members 清空，范围退回 auto", () => {
  const { value, degraded } = validateVerdict(
    { executionType: "response", recipientScope: "all", members: ["隔壁老王", "楼上小李"] },
    { participants: MEMBERS },
  );
  assert.deepEqual(value.members, []);
  assert.equal(value.recipientScope, "auto");
  assert.ok(degraded.includes("members:none-valid"));
});

test("校验：topic 只点了 1 个人 → 把范围提升为全员，而不是掐掉 Topic", () => {
  // 真实模型实测会给出「topic + 只点一个人」这种自相矛盾的输出。
  // 错的只是参与者字段，不是"要不要协作"这个昂贵判断，所以提升范围而不是降级。
  const { value, degraded } = validateVerdict(
    { executionType: "topic", recipientScope: "mentioned", members: ["技术架构师"] },
    { participants: MEMBERS },
  );
  assert.equal(value.executionType, "topic", "判对了 topic 就不该被参与者字段拖下水");
  assert.equal(value.recipientScope, "all");
  assert.ok(degraded.includes("topic:promoted-all"));
});

test("校验：topic + all（members 留空）→ 按房间里的人数算，够 2 人就放行", () => {
  const { value, degraded } = validateVerdict(
    { executionType: "topic", recipientScope: "all", members: [] },
    { participants: MEMBERS },
  );
  assert.equal(value.executionType, "topic");
  assert.deepEqual(degraded, []);
});

test("校验：房间不足两人时任何 topic 都不可能成立", () => {
  const { value, degraded } = validateVerdict(
    { executionType: "topic", recipientScope: "all", members: [] },
    { participants: [MEMBERS[0]] },
  );
  assert.equal(value.executionType, "response");
  assert.ok(degraded.includes("topic:room-too-small"));
});

test("校验：null / 数组 / 字符串一律降级 response + auto", () => {
  for (const bad of [null, undefined, [], "topic", 42]) {
    const { value, degraded } = validateVerdict(bad, { participants: MEMBERS });
    assert.equal(value.executionType, "response", String(bad));
    assert.equal(value.recipientScope, "auto", String(bad));
    assert.deepEqual(degraded, ["unparsable"]);
  }
});

test("校验：点名了人但范围写成 auto → 以点名为准", () => {
  const { value } = validateVerdict(
    { executionType: "response", recipientScope: "auto", members: ["风险分析师"] },
    { participants: MEMBERS },
  );
  assert.equal(value.recipientScope, "mentioned");
});

test("校验：members 用 id 也能认", () => {
  const { value } = validateVerdict(
    { executionType: "response", recipientScope: "mentioned", members: ["p2"] },
    { participants: MEMBERS },
  );
  assert.deepEqual(value.members, ["验收官"]);
});

// ------------------------------------------------- 解析失败 / 报错：绝不抛错

test("模型输出不是 JSON → 降级 response + auto，不抛错", async () => {
  const llm = fakeLlm([[{ type: "text-delta", text: "我觉得应该讨论一下" }]]);
  const route = await routeOf(llm, { text: "大家深入讨论一下", participants: MEMBERS });
  assert.equal(route.executionType, "response");
  assert.equal(route.recipientScope, "auto");
  assert.ok(route.degraded.length > 0);
  assert.match(route.reason, /judge-/);
});

test("模型输出被代码块包住 → 仍然能解析", async () => {
  const llm = fakeLlm([[
    { type: "text-delta", text: "```json\n" },
    { type: "text-delta", text: '{"executionType":"topic","recipientScope":"all","members":[]}' },
    { type: "text-delta", text: "\n```" },
  ]]);
  const route = await routeOf(llm, { text: "让他们互相辩论", participants: MEMBERS });
  assert.equal(route.executionType, "topic");
});

test("流式调用直接抛错 → 降级，不抛出去", async () => {
  const llm = fakeLlm([], { throwOnCall: new Error("ECONNRESET") });
  const route = await routeOf(llm, { text: "大家讨论一下", participants: MEMBERS });
  assert.equal(route.executionType, "response");
  assert.equal(route.recipientScope, "auto");
  assert.match(route.degraded[0], /stream-failed/);
});

test("没有 llm 服务 → 降级，不抛错", async () => {
  for (const llm of [null, undefined, {}, { stream: "not-a-function" }]) {
    const route = await routeOf(llm, { text: "大家讨论一下", participants: MEMBERS });
    assert.equal(route.executionType, "response");
    assert.equal(route.recipientScope, "auto");
  }
});

test("被推理吃光预算（正文为空）→ 放宽预算重试一次", async () => {
  const llm = fakeLlm([
    [{ type: "reasoning-delta", text: "嗯，这条消息……".repeat(20) }],
    [{ type: "text-delta", text: '{"executionType":"response","recipientScope":"auto"}' }],
  ]);
  const route = await routeOf(llm, { text: "这个方案有什么问题", participants: MEMBERS });
  assert.equal(llm.calls.length, 2, "空输出要重试一次");
  assert.equal(llm.calls[0].maxTokens, JUDGE_MAX_TOKENS);
  assert.equal(llm.calls[1].maxTokens, JUDGE_RETRY_MAX_TOKENS);
  assert.equal(route.executionType, "response");
});

test("重试两次还是空 → 降级，并把推理字数记进 trace（排查用）", async () => {
  const llm = fakeLlm([
    [{ type: "reasoning-delta", text: "想了很多".repeat(50) }],
    [{ type: "reasoning-delta", text: "还在想".repeat(50) }],
  ]);
  const route = await routeOf(llm, { text: "大家讨论一下", participants: MEMBERS });
  assert.equal(llm.calls.length, 2);
  assert.equal(route.executionType, "response");
  assert.match(route.degraded[0], /empty-output/);
  assert.ok(route.trace[0].reasoningChars > 0, "推理字数要能看见");
});

test("有正文但解析不出来 → 不重试（再问一次也是白问）", async () => {
  const llm = fakeLlm([[{ type: "text-delta", text: "这不是 JSON" }]]);
  await routeOf(llm, { text: "大家讨论一下", participants: MEMBERS });
  assert.equal(llm.calls.length, 1);
});

test("judgeIntent 单独可用：返回 verdict + trace", async () => {
  const llm = fakeLlm(replyJson({ executionType: "topic", recipientScope: "all", members: ["技术架构师", "验收官"] }));
  const judged = await judgeOf(llm, { text: "让他们互相讨论", members: MEMBERS });
  assert.equal(judged.verdict.executionType, "topic");
  assert.equal(judged.trace.length, 1);
  assert.equal(judged.reason, "");
});

// --------------------------------- 用户给的十句：模型答对时系统必须照做

/**
 * 这十句是**验收表**。第一层只能证明「模型答对时，系统没有把它改坏」；
 * 模型自己判得对不对，由第二层的真实模型回归（test/intent-semantic.test.mjs）负责。
 */
const ACCEPTANCE = [
  ["大家深入讨论一下", "topic", "all"],
  ["我们把这个问题好好聊透", "topic", "all"],
  ["让他们针对彼此的观点来回交流", "topic", "all"],
  ["架构师和风险分析师继续交锋", "topic", "all"],
  ["别直接给我结论，让他们互相辩论", "topic", "all"],
  ["深入分析一下这个架构", "response", "auto"],
  ["帮我仔细检查这份设计", "response", "auto"],
  ["大家分别说说自己的看法", "response", "all"],
  ["兄弟们出来冒个泡", "response", "all"],
  ["这个方案有什么问题", "response", "auto"],
];

test("十句验收：模型答对时，路由结果原样落到执行侧（不被改坏）", async () => {
  for (const [text, executionType, recipientScope] of ACCEPTANCE) {
    const llm = fakeLlm(replyJson({ executionType, recipientScope, members: [], reason: "fixed" }));
    const route = await routeOf(llm, { text, participants: MEMBERS });
    assert.equal(route.layer, "L1", `${text} 必须走 L1`);
    assert.equal(route.executionType, executionType, `${text} → executionType`);
    assert.equal(route.recipientScope, recipientScope, `${text} → recipientScope`);
    assert.deepEqual(route.degraded, [], `${text} 不该被降级`);
  }
});

test("十句验收：只有点名和 /topic 能绕过 L1，自然语言一律走模型", async () => {
  for (const [text] of ACCEPTANCE) {
    const llm = fakeLlm(replyJson({ executionType: "response", recipientScope: "auto" }));
    await routeOf(llm, { text, participants: MEMBERS });
    assert.equal(llm.calls.length, 1, `${text} 必须经过 L1`);
  }
});

// ------------------------------------------------------------- prompt 契约

test("intentSystem 只讲判据，不给例句（避免又滑回关键词匹配）", () => {
  const system = intentSystem();
  assert.match(system, /说给/, "核心判据（话是说给谁的）要在");
  assert.match(system, /程度副词/, "要提醒程度副词不改变判断");
  assert.match(system, /谓语/, "要看谓语而不是副词");
  assert.match(system, /人数/, "要提醒人数不等于协作");
  assert.match(system, /拿不准就返回 response/, "要有保守兜底");
  // 关键：不许出现验收表里的原句
  for (const [text] of ACCEPTANCE) {
    assert.ok(!system.includes(text), `prompt 里不该出现验收原句：${text}`);
  }
});

test("intentSchema 的三个键齐全", () => {
  const schema = intentSchema();
  for (const key of ["executionType", "recipientScope", "members", "reason"]) {
    assert.ok(schema.includes(key), key);
  }
});

test("intentBody：没有活跃 Topic 时明确说没有", () => {
  const body = intentBody({ text: "随便聊聊", members: MEMBERS });
  assert.match(body, /当前没有正在进行的 Topic/);
  assert.match(body, /随便聊聊/);
});

test("intentBody：超长消息要截断，别把 prompt 撑爆", () => {
  const body = intentBody({ text: "很长的句子。".repeat(500), members: MEMBERS });
  assert.ok(body.length < 2000, `正文长度 ${body.length}`);
});
