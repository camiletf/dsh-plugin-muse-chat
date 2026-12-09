/**
 * Muse 群聊 · 任务诊断（Collective Memory v1.3.1 / v1.4）
 *
 * 宿主的 StreamChunk 协议把答案都给出来了：
 *   finish.reason.kind ∈ stop | tool-calls | max-tokens | aborted | error
 *   finish.reason.failure.code            失败码（AUTH / RATE_LIMIT / …）
 *   usage.outputTokens / reasoningTokens  输出与推理各用了多少
 *   reasoning-delta 块                    推理正文（与可见正文分开流）
 *
 * v1.4 把「诊断」升级成**错误码**：
 * 多 Agent 平台不是单次问答——「Agent 想爆了」「正文没生成」「工具失败」「会话断了」
 * 是四件不同的事，不能一起归成 empty_output，否则自动恢复无从下手。
 */

/** 任务失败码。新码只能加，不能改语义——重试策略和界面都依赖它。 */
export const FAILURE_CODE = Object.freeze({
  /** 推理把输出预算吃光，正文一个字都没剩（可加预算 / 降推理档恢复） */
  REASONING_BUDGET_EXHAUSTED: "reasoning_budget_exhausted",
  /** 预算用尽但吐出了部分正文（截断） */
  OUTPUT_TRUNCATED: "output_truncated",
  /** 只出推理，没有正文，但不是预算问题 */
  REASONING_ONLY: "reasoning_only",
  /** 模型正常结束但什么都没说 */
  EMPTY_OUTPUT: "empty_output",
  /** 有正文但不是合法 JSON */
  INVALID_JSON: "invalid_json",
  /** 模型去调工具了，没给正文 */
  TOOL_CALLS_ONLY: "tool_calls_only",
  /** provider 侧错误（含鉴权、限流、上下文超限等，看 detail） */
  PROVIDER_ERROR: "provider_error",
  /** 鉴权/凭据问题：重试无用 */
  AUTH_FAILED: "auth_failed",
  /** 限流：可以退避重试 */
  RATE_LIMITED: "rate_limited",
  /** 上下文超限：重试无用，要减上下文 */
  CONTEXT_WINDOW_EXCEEDED: "context_window_exceeded",
  /** 额度耗尽（Account quota）：重试无用，要充值/开通 */
  QUOTA_EXHAUSTED: "quota_exhausted",
  /** 被取消 */
  ABORTED: "aborted",
  /** 没拿到任何响应 */
  NO_RESPONSE: "no_response",
});

const FATAL_PROVIDER_CODES = new Set([
  "AUTH",
  "MISSING_CREDENTIAL",
  "INVALID_CREDENTIAL",
  "NO_ADAPTER",
  "CONTEXT_WINDOW_EXCEEDED",
  "ACCOUNT_QUOTA",
]);

export const FAILURE_LABEL = Object.freeze({
  reasoning_budget_exhausted: "推理吃光预算，正文没生成",
  output_truncated: "输出被截断",
  reasoning_only: "只有推理，没有正文",
  empty_output: "模型返回空内容",
  invalid_json: "输出不是合法 JSON",
  tool_calls_only: "模型去调工具了",
  provider_error: "模型服务报错",
  auth_failed: "鉴权失败",
  rate_limited: "被限流",
  context_window_exceeded: "上下文超限",
  quota_exhausted: "额度耗尽",
  aborted: "调用被中断",
  no_response: "没有拿到响应",
});

/**
 * 一次模型调用的可观测事实。
 */
export function observeCall({ finish, usage, textChars = 0, reasoningChars = 0 }) {
  const reason = (finish && finish.reason) || null;
  const failure = (reason && reason.failure) || null;
  return {
    kind: (reason && reason.kind) || null,
    code: (failure && failure.code) || "",
    message: String((failure && failure.message) || "").slice(0, 160),
    textChars,
    reasoningChars,
    outputTokens: Number(usage && usage.outputTokens) || 0,
    reasoningTokens: Number(usage && usage.reasoningTokens) || 0,
  };
}

/**
 * 把观测事实**归类成错误码**。
 *
 * 顺序有讲究：先看 finish 原因，再看正文与推理的构成。
 * 「推理吃光预算」和「模型真空响应」都表现为正文为空，但恢复手段完全不同。
 */
export function failureCodeOf(trace) {
  if (!trace) return FAILURE_CODE.NO_RESPONSE;
  const reasoned = trace.reasoningChars > 0 || trace.reasoningTokens > 0;

  if (trace.kind === "error" || trace.kind === "aborted") {
    if (trace.kind === "aborted") return FAILURE_CODE.ABORTED;
    const code = String(trace.code || "");
    if (code === "AUTH" || code === "MISSING_CREDENTIAL" || code === "INVALID_CREDENTIAL" || code === "NO_ADAPTER") {
      return FAILURE_CODE.AUTH_FAILED;
    }
    if (code === "RATE_LIMIT") return FAILURE_CODE.RATE_LIMITED;
    if (code === "CONTEXT_WINDOW_EXCEEDED") return FAILURE_CODE.CONTEXT_WINDOW_EXCEEDED;
    if (code === "ACCOUNT_QUOTA" || code === "QUOTA") return FAILURE_CODE.QUOTA_EXHAUSTED;
    return FAILURE_CODE.PROVIDER_ERROR;
  }
  if (trace.kind === "max-tokens") {
    if (trace.textChars === 0 && reasoned) return FAILURE_CODE.REASONING_BUDGET_EXHAUSTED;
    return FAILURE_CODE.OUTPUT_TRUNCATED;
  }
  if (trace.kind === "tool-calls") return FAILURE_CODE.TOOL_CALLS_ONLY;
  if (trace.textChars === 0) {
    return reasoned ? FAILURE_CODE.REASONING_ONLY : FAILURE_CODE.EMPTY_OUTPUT;
  }
  return FAILURE_CODE.INVALID_JSON;
}

/** 这个错误码值不值得自动重试。 */
export function isRetryableCode(code) {
  if (!code) return true;
  const fatal = new Set([
    FAILURE_CODE.AUTH_FAILED,
    FAILURE_CODE.CONTEXT_WINDOW_EXCEEDED,
    FAILURE_CODE.QUOTA_EXHAUSTED,
    FAILURE_CODE.ABORTED,
  ]);
  return !fatal.has(code);
}

/** 兼容旧调用点：trace 是否值得重试。 */
export const isRetryableTrace = (trace) => isRetryableCode(failureCodeOf(trace));

/**
 * 人能看懂的一句解释（含错误码，便于排查时对照）。
 */
export function explainTrace(trace, budget) {
  const code = failureCodeOf(trace);
  if (code === FAILURE_CODE.NO_RESPONSE) return "没有拿到模型响应";

  if (code === FAILURE_CODE.AUTH_FAILED) {
    return `鉴权失败（${trace.code}）${trace.message ? "：" + trace.message : ""}`;
  }
  if (code === FAILURE_CODE.RATE_LIMITED) return "被限流（RATE_LIMIT），退避后可以再试";
  if (code === FAILURE_CODE.CONTEXT_WINDOW_EXCEEDED) return "上下文超限（CONTEXT_WINDOW_EXCEEDED），需要减少上下文";
  if (code === FAILURE_CODE.QUOTA_EXHAUSTED) return `额度耗尽（${trace.code || "QUOTA"}），需要充值或开通后重试`;
  if (code === FAILURE_CODE.PROVIDER_ERROR) {
    return `模型服务报错（${trace.code || "unknown"}）${trace.message ? "：" + trace.message : ""}`;
  }
  if (code === FAILURE_CODE.ABORTED) return `调用被中断（${trace.code || "unknown"}）`;

  if (code === FAILURE_CODE.REASONING_BUDGET_EXHAUSTED) {
    const used = trace.reasoningTokens || trace.reasoningChars;
    const unit = trace.reasoningTokens ? " tokens" : " 字";
    return `推理吃光预算：模型先花了 ${used}${unit} 推理，` +
      `maxTokens=${budget} 没给正文留下任何空间（reasoning_budget_exhausted）`;
  }
  if (code === FAILURE_CODE.OUTPUT_TRUNCATED) {
    const reasoning = trace.reasoningTokens ? `，其中推理 ${trace.reasoningTokens}` : "";
    return `输出被 maxTokens=${budget} 截断（已用 ${trace.outputTokens} tokens${reasoning}）`;
  }
  if (code === FAILURE_CODE.REASONING_ONLY) {
    return "模型只产出了推理、没有正文";
  }
  if (code === FAILURE_CODE.EMPTY_OUTPUT) {
    return `模型返回空内容（finish=${trace.kind || "未知"}，输出 ${trace.outputTokens} tokens）`;
  }
  if (code === FAILURE_CODE.TOOL_CALLS_ONLY) return "模型去调工具了，没有产出正文";
  return `输出不是 JSON（${trace.textChars} 字，finish=${trace.kind || "未知"}）`;
}

/**
 * 深度 → 输出预算与推理档（v1.4）。
 *
 * 深度不只是"聊几轮"：Brief 该少想少说，Deep 才值得多花推理。
 * reasoningEffort 只有在我们直接调 llm.stream 时能传（finalize 三个任务），
 * 成员发言走 agent 会话，宿主没有暴露这个参数——那一层只能靠选模型间接控制。
 */
export const DEPTH_COST = Object.freeze({
  brief: { label: "低", budget: 1200, reasoningEffortIndex: 0 },
  standard: { label: "中", budget: 3000, reasoningEffortIndex: 1 },
  deep: { label: "高", budget: 6000, reasoningEffortIndex: 2 },
});

export const costOfDepth = (depth) => DEPTH_COST[depth] || DEPTH_COST.standard;

/**
 * 根据模型声明的 reasoning.efforts 选一个档位。
 * 模型没声明就返回 undefined（不要瞎传）。
 */
export function pickReasoningEffort(modelInfo, index) {
  const efforts = modelInfo && modelInfo.reasoning && Array.isArray(modelInfo.reasoning.efforts)
    ? modelInfo.reasoning.efforts
    : null;
  if (!efforts || efforts.length === 0) return undefined;
  const at = Math.min(Math.max(index, 0), efforts.length - 1);
  return efforts[at] && efforts[at].id;
}
