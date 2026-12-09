import test from "node:test";
import assert from "node:assert/strict";
import { speechPrompt, speechIdentity } from "../lib/runtime/prompts.js";

/* P0-2：提示词要按 action 换任务语义，而不是所有非 Social 请求共用 explain 模板；
 * 也不能再用「必须 @你 问一句」把「模型不确定」升级成「群聊停摆」。 */

const member = { name: "主张者", role: "主张", persona: "直接给判断" };
const base = { member, others: "反驳者", topic: "这个插件是做什么的", transcript: "", style: "chat", reason: "opening" };

test("提示词按 action 分开：解释和独立分析是两套任务", () => {
  const explain = speechPrompt({ ...base, action: "explain" });
  const analyze = speechPrompt({ ...base, action: "analyze" });
  const fallback = speechPrompt({ ...base, action: undefined });

  assert.match(explain, /这一轮是解释/, "explain 要说明这是解释");
  assert.match(explain, /不要扩展成方案评审/, "explain 不该滑向评审");
  assert.match(analyze, /这一轮是独立分析/, "analyze 要说明这是分析");
  assert.match(analyze, /先给结论[,，]?再给依据/, "analyze 要有依据");
  assert.notEqual(explain, analyze, "两套语义不能是同一段文字");
  assert.ok(!explain.includes("独立分析"), "解释不该带分析任务");
  assert.ok(/按对方的问题直接回答/.test(fallback), "未知 action 要有朴素兜底");
});

test("不再要求成员「必须 @你 拍板」：不确定就说出来", () => {
  for (const action of ["explain", "analyze", undefined]) {
    const text = speechPrompt({ ...base, action });
    assert.ok(!/@你/.test(text), "正文模板不该要求 @用户");
    assert.ok(!/必须[\s\S]{0,12}@/.test(text), "不该把 @用户 写成硬要求");
    assert.match(text, /不确定就直接说不确定/, "不确定只说明，不靠反问推进");
    assert.match(text, /不要替用户做决定/, "仍要禁止替用户拍板");
  }
});

test("chime / followup / 评审有各自任务，不套 explain 模板", () => {
  const chime = speechPrompt({ ...base, reason: "chime", action: "analyze" });
  assert.match(chime, /没人点你名/, "主动插话不该被当成独立分析任务");
  assert.ok(!chime.includes("这一轮是独立分析"));

  const followUp = speechPrompt({ ...base, reason: "followup", action: "explain" });
  assert.match(followUp, /没说透/, "追问有自己的任务");
  assert.ok(!followUp.includes("这一轮是解释"));
});


test("提示词带上 Profile 的 identity 与 limits", () => {
  const prompt = speechPrompt({
    member: {
      name: "架构师",
      snapshot: {
        identity: "擅长大型分布式系统设计与技术选型",
        limits: ["不直接修改文件", "不执行终端命令"],
      },
    },
    others: "反驳者",
    topic: "讨论架构",
    transcript: "你：看下这个架构",
    style: "chat",
    reason: "panel",
    action: "explain",
  });
  assert.ok(prompt.includes("擅长大型分布式系统设计与技术选型"), "identity 应进提示词");
  assert.ok(prompt.includes("不直接修改文件"), "limits 应进提示词");
});

test("没有快照的老成员：提示词不出现空行占位", () => {
  const prompt = speechPrompt({
    member: { name: "老成员" },
    others: "别人",
    topic: "t",
    transcript: "",
    style: "chat",
    reason: "panel",
    action: "explain",
  });
  assert.ok(!prompt.includes("你的专业背景："));
  assert.ok(!prompt.includes("你不做的事："));
});


/* ---------------- 第 ① 层：身份段与轮次段分离 ---------------- */

const MEMBER_A = {
  name: "技术架构师",
  role: "主张",
  persona: "直接给判断",
  duty: "给出方案和代价",
  snapshot: { identity: "擅长系统架构", limits: ["不写实现代码"] },
};

test("身份段逐字稳定：同样的成员与房间环境，输出必须一字不差", () => {
  const a = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  const b = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  assert.equal(a, b, "不稳定就会每轮改系统提示词、毁掉前缀缓存");
});

test("身份段不含本轮内容（问题 / 最近对话 / 长度策略）", () => {
  const text = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  assert.ok(!text.includes("用户的问题"), "本轮问题不能进身份段");
  assert.ok(!text.includes("最近对话"), "最近对话不能进身份段");
  assert.ok(!text.includes("不超过"), "长度策略随 reason 变，不能进身份段");
});

test("身份段带着：名字 / 立场 / 专业背景 / 不做的边界 / 说话风格 / 本场职责", () => {
  const text = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  assert.ok(text.includes("技术架构师"), "名字");
  assert.ok(text.includes("主张"), "立场");
  assert.ok(text.includes("擅长系统架构"), "专业背景");
  assert.ok(text.includes("不写实现代码"), "边界");
  assert.ok(text.includes("直接给判断"), "说话风格");
  assert.ok(text.includes("给出方案和代价"), "本场职责");
});

test("闲聊与评审的身份段不同（角色规矩不同）", () => {
  const review = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  const chat = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "chat" });
  assert.ok(review.includes("挑问题"), "评审要挑问题");
  assert.ok(chat.includes("不是评审"), "闲聊不抬杠");
  assert.notEqual(review, chat);
});

test("omitIdentity=true 时，本轮提示词里没有身份行", () => {
  const text = speechPrompt({
    member: MEMBER_A, others: "风险分析师", topic: "缓存选型", transcript: "你：缓存选型",
    style: "review", reason: "opening", action: "", omitIdentity: true,
  });
  assert.ok(!text.includes("你是「技术架构师」"), text.slice(0, 80));
  assert.ok(text.includes("缓存选型"), "但本轮问题要在");
});

test("omitIdentity=false（降级路径）时，身份行仍在提示词里", () => {
  const text = speechPrompt({
    member: MEMBER_A, others: "风险分析师", topic: "缓存选型", transcript: "",
    style: "review", reason: "opening", action: "",
  });
  assert.ok(text.includes("你是「技术架构师」"));
});

test("身份段 + 本轮段拼起来，覆盖原先提示词里的关键约束（降级不丢规矩）", () => {
  const identity = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  const turn = speechPrompt({
    member: MEMBER_A, others: "风险分析师", topic: "缓存选型", transcript: "",
    style: "review", reason: "opening", action: "", omitIdentity: true,
  });
  const whole = identity + "\n\n" + turn;
  for (const must of ["[pass]", "不要替用户做决定", "先给出有边界的判断", "@名字"]) {
    assert.ok(whole.includes(must), "降级拼接后仍要有：" + must);
  }
});


/* ---------------- v1.5.2：允许「有发现的」过程话 ----------------
 *
 * 以前一刀切禁止过程话，模型把中间发现全塞进 reasoning 块，用户什么都看不到。
 * 现在允许过程，但必须是「发现」不是「进度」。 */

test("身份段带「自然表达原则」，且不设任何字数指标", () => {
  const text = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  assert.ok(text.includes("【自然表达原则】"), "原则要在");
  assert.ok(text.includes("不设置固定字数、句数或最低输出长度"), "明确不设长度指标");
  assert.ok(text.includes("不为了追求简短而省略"), "完整性优先");
  assert.ok(text.includes("不刻意凑字数，也不人为压缩"), "核心原则");
  assert.ok(text.includes("通过独立交付物承载"), "长内容走交付物");
  assert.ok(!/不超过\s*\d+\s*字/.test(text), "身份段里不能残留任何字数上限");
});

test("加了过程规则之后，身份段仍然逐字稳定（缓存不能坏）", () => {
  const a = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  const b = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  assert.equal(a, b);
});

test("过程话的旧规则已下线：不再允许主动汇报过程", () => {
  const text = speechIdentity({ member: MEMBER_A, others: "风险分析师", style: "review" });
  assert.ok(!text.includes("先说一句过程"), "v1.5.5 已不允许主动说过程");
  assert.ok(text.includes("不主动输出内部推理过程或工具执行流水账"), "改为明确禁止");
});
