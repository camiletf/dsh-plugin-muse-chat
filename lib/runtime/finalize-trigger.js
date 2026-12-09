/**
 * Muse 群聊 · 什么时候自动整理结论（v1.4）
 *
 * 注意：这里**不是**重新实现收敛判定。收敛判定在 \`convergence.js\`
 * （2-gram 重复度：最近一圈都在重复已有内容，或大家都没话可说）。
 * 这个模块只回答一个额外的问题：**此刻该不该触发一次整理**。
 *
 * 三条硬约束（都是真实踩过的坑）：
 *   ① 不是每轮都整理——只有「说完了」才整理，否则会生成一堆半成品结论；
 *   ② 收敛不等于没有分歧——有分歧照常整理，只是要如实写进「尚存的分歧」；
 *   ③ 同一轮讨论只整理一次——轮询会反复触发检查，靠已整理标记挡住。
 */

import { convergenceOf } from "./convergence.js";

/**
 * 至少这么多条成员发言才值得整理。
 *
 * 原来是 3。实测发现问题：brief 深度只有 2 轮（rounds: 2），
 * 三位成员里有一位根本没轮到——按 3 条算永远触发不了整理。
 * 2 条 + 2 位成员已经构成「一个观点 + 一个回应」，够整理了。
 */
export const MIN_SPOKEN = 2;

/**
 * 用户这次请求至少这么长，才值得收敛出结论卡。
 *
 * 目的是挡住「hello」「大家都出来说个话」这类寒暄——它们也会跑完一轮，
 * 但为它们生成结论卡只是噪声（还要多烧三次模型调用）。
 */
export const MIN_REQUEST_CHARS = 10;
/** 至少这么多位成员发过言。 */
export const MIN_SPEAKERS = 2;

/** 这一轮里成员的发言（排除用户、系统、回执）。 */
const spokenOf = (room) => (Array.isArray(room && room.messages) ? room.messages : [])
  .filter((message) => message && message.memberId
    && message.memberId !== "you" && message.memberId !== "system"
    && message.kind !== "ack");

/**
 * 最新的结论是否已经覆盖了最后一条成员发言。
 *
 * 按「最后一条成员发言的 id 是否落在结论的 sourceRefs 里」判断——
 * 比时间戳稳，也比「有没有 conclusion」准（有 conclusion 也可能是上一轮的）。
 */
export function alreadySummarized(room) {
  const conclusion = room && room.conclusion;
  if (!conclusion) return false;
  const refs = new Set(Array.isArray(conclusion.sourceRefs) ? conclusion.sourceRefs : []);
  if (refs.size === 0) return false;
  const spoken = spokenOf(room);
  const last = spoken[spoken.length - 1];
  return Boolean(last && refs.has(last.id));
}

/**
 * 此刻该不该自动整理。
 *
 * @returns {{ should: boolean, reason: string, turns: number, speakers: number }}
 */
export function shouldAutoFinalize(room) {
  const spoken = spokenOf(room);
  const speakers = new Set(spoken.map((message) => message.memberId)).size;
  const base = { turns: spoken.length, speakers };

  if (spoken.length < MIN_SPOKEN) {
    return { ...base, should: false, reason: `发言太少（${spoken.length}/${MIN_SPOKEN}）` };
  }
  if (speakers < MIN_SPEAKERS) {
    return { ...base, should: false, reason: `只有 ${speakers} 位成员说过话` };
  }
  if (alreadySummarized(room)) {
    return { ...base, should: false, reason: "这一轮已经整理过" };
  }
  // 已经整理失败并且没新发言时不要反复烧钱
  const failed = room && room.jobs
    && ["conclusion", "memory", "relation"].every((type) => {
      const job = room.jobs[type];
      return job && (job.status === "permanent_failed" || job.status === "retryable_failed");
    });
  if (failed) return { ...base, should: false, reason: "上次整理全部失败，等人工重试" };

  // 用户这次问得有实质内容才值得整理（寒暄不生成结论卡）
  const messages = Array.isArray(room.messages) ? room.messages : [];
  const lastUser = [...messages].reverse().find((message) => message && message.memberId === "you");
  const request = String((lastUser && (lastUser.text || lastUser.fullText)) || "").trim();
  if (request.length < MIN_REQUEST_CHARS) {
    return { ...base, should: false, reason: `这次请求太短（${request.length}/${MIN_REQUEST_CHARS}），不值得整理` };
  }

  // 到这里说明这一轮讨论已经跑完了——「跑完」本身就是可以收敛的时刻。
  // 收敛原因只用来写日志，不再是触发条件（brief 深度 2 轮就跑完，等不到"重复"）。
  const convergence = convergenceOf(room);
  const why = convergence.converged
    ? (convergence.reason === "silence" ? "大家都说完了" : `最近 ${convergence.count} 条在重复已有内容`)
    : (room.stopReason === "max-turns" ? "已达本场发言上限" : "本轮讨论已跑完");

  return { ...base, should: true, reason: why };
}

/* ================= 记忆写入的价值门槛（v1.24） =================
 *
 * 以前**每次插话**都会跑一次记忆任务（1–3 次模型调用，还可能触发补充提取）。
 * 结果是：一句「今天天气不错」也会启动整套结构化提取。
 *
 * 门槛用确定性规则，不交给模型判断——理由和路由一样：代价不对称。
 * 误判成"不记"只是少记一条，误判成"记"是白白烧掉一次完整提取。
 */

/** 决策性表述：这些话定下了东西，必须记。 */
const DECISION_SIGNALS = /(决定|定了|就定|敲定|就用|就按|以后都|结论是|拍板|确认采用|按这个)/;

/** 带数值的约束：阈值、上限、超时之类。 */
const CONSTRAINT_SIGNALS = /\d+\s*(条|次|秒|分钟|小时|天|%|KB|MB|GB|ms)/i;

/** 明确表达异议：分歧本身是重要信息。 */
const OBJECTION_SIGNALS = /(反对|不同意|不接受|有问题|站不住|风险是|隐患|不该|不应该)/;

/** 低于这个长度、又没有任何信号的消息，不值得为它跑一次提取。 */
export const MEMORY_MIN_CHARS = 30;

/**
 * 这条用户消息值不值得写入长期记忆。
 *
 * @param {{ text?: string, room?: object }} input
 * @returns {{ keep: boolean, reason: string }}
 */
export function memoryWorthKeeping({ text = "", room = null } = {}) {
  const value = String(text || "").trim();
  if (!value) return { keep: false, reason: "empty" };

  // 已经处于协作执行中的房间，讨论内容值得记
  if (room && (room.mode === "topic" || room.style === "review")) {
    return { keep: true, reason: "topic" };
  }
  // 房间里已经有议题/方案/立场，说明这是正经讨论
  if (room) {
    const hasIssues = Array.isArray(room.issueRegistry) && room.issueRegistry.length > 0;
    const hasPositions = Array.isArray(room.positionRegistry) && room.positionRegistry.length > 0;
    if (hasIssues || hasPositions) return { keep: true, reason: "has-structure" };
  }

  if (DECISION_SIGNALS.test(value)) return { keep: true, reason: "decision" };
  if (CONSTRAINT_SIGNALS.test(value)) return { keep: true, reason: "constraint" };
  if (OBJECTION_SIGNALS.test(value)) return { keep: true, reason: "objection" };
  if (value.length >= MEMORY_MIN_CHARS) return { keep: true, reason: "substantive" };

  return { keep: false, reason: "low-value" };
}
