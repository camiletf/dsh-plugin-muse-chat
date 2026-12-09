import test from "node:test";
import assert from "node:assert/strict";

import {
  observeCall, explainTrace, isRetryableTrace, failureCodeOf, isRetryableCode,
  FAILURE_CODE, costOfDepth, pickReasoningEffort,
} from "../lib/runtime/diagnostics.js";
import { createFinalize } from "../lib/runtime/finalize.js";
import { createTurns } from "../lib/runtime/turns.js";
import { jobOf, JOB_STATUS } from "../lib/runtime/jobs.js";

/* v1.3.1 · raw 为空的诊断
 *
 * 以前不管什么原因都是「输出不是 JSON 对象」，排查全靠猜。
 * 宿主其实把答案都给出来了：finish.reason.kind、failure.code、usage。
 * 这里守住的是「每种原因都能被单独说清楚」。 */

/** 便捷构造：允许直接写 outputTokens / reasoningTokens，内部折成 usage。 */
const at = ({ finish, usage, textChars = 0, reasoningChars = 0, outputTokens, reasoningTokens } = {}) =>
  observeCall({
    finish,
    usage: usage || { outputTokens, reasoningTokens },
    textChars,
    reasoningChars,
  });

/* ---------------- observeCall ---------------- */

test("observeCall 把 finish / usage 归一化", () => {
  const obs = at({
    finish: { reason: { kind: "max-tokens" } },
    usage: { outputTokens: 900, reasoningTokens: 640 },
    textChars: 0,
  });
  assert.equal(obs.kind, "max-tokens");
  assert.equal(obs.code, "");
  assert.equal(obs.outputTokens, 900);
  assert.equal(obs.reasoningTokens, 640);
});

test("observeCall 取出失败码", () => {
  const obs = at({
    finish: { reason: { kind: "error", failure: { code: "AUTH", message: "bad key" } } },
  });
  assert.equal(obs.kind, "error");
  assert.equal(obs.code, "AUTH");
  assert.ok(obs.message.includes("bad key"));
});

test("空 finish 不崩", () => {
  const obs = observeCall({});
  assert.equal(obs.kind, null);
  assert.equal(obs.textChars, 0);
});

/* ---------------- explainTrace：四种空响应的区分 ---------------- */

test("被 max-tokens 截断 → 说清是预算问题", () => {
  const text = explainTrace(at({ finish: { reason: { kind: "max-tokens" } }, outputTokens: 1200 }), 1200);
  assert.ok(text.includes("maxTokens=1200"), text);
  assert.ok(text.includes("截断"), text);
});

test("预算吃光且没有正文 → 归为 reasoning_budget_exhausted", () => {
  const text = explainTrace(
    at({ finish: { reason: { kind: "max-tokens" } }, outputTokens: 1200, reasoningTokens: 1100 }),
    1200,
  );
  assert.ok(text.includes("reasoning_budget_exhausted"), text);
  assert.ok(text.includes("1100"), text);
});

test("有正文但被截断 → 归为 output_truncated，而不是推理吃光", () => {
  const text = explainTrace(
    at({ finish: { reason: { kind: "max-tokens" } }, outputTokens: 1200, reasoningTokens: 300, textChars: 80 }),
    1200,
  );
  assert.ok(text.includes("截断"), text);
  assert.ok(text.includes("推理 300"), text);
});

test("只出推理没正文、但不是预算问题 → reasoning_only", () => {
  const text = explainTrace(
    at({ finish: { reason: { kind: "stop" } }, reasoningChars: 3200, reasoningTokens: 800 }),
    900,
  );
  assert.ok(text.includes("只产出了推理"), text);
  assert.equal(failureCodeOf(at({ finish: { reason: { kind: "stop" } }, reasoningChars: 10 })), "reasoning_only");
});

test("模型真的返回空 → 和「只出推理」要能区分开", () => {
  const text = explainTrace(at({ finish: { reason: { kind: "stop" } }, outputTokens: 3 }), 1200);
  assert.ok(text.includes("空内容"), text);
  assert.ok(!text.includes("推理"), "不该误报成推理问题");
});

test("限流单独归类，并提示可以退避重试", () => {
  const text = explainTrace(
    at({ finish: { reason: { kind: "error", failure: { code: "RATE_LIMIT", message: "slow down" } } } }),
    1200,
  );
  assert.ok(text.includes("RATE_LIMIT"), text);
  assert.ok(text.includes("退避"), text);
  assert.equal(failureCodeOf(at({ finish: { reason: { kind: "error", failure: { code: "RATE_LIMIT" } } } })), "rate_limited");
});

test("被中断要说「中断」，不是「失败」", () => {
  const text = explainTrace(at({ finish: { reason: { kind: "aborted", failure: { code: "ABORTED" } } } }), 1200);
  assert.ok(text.includes("中断"), text);
});

test("模型去调工具了 → 单独说明", () => {
  const text = explainTrace(at({ finish: { reason: { kind: "tool-calls" } } }), 1200);
  assert.ok(text.includes("工具"), text);
});

test("有正文但不是 JSON → 报字数和 finish 原因", () => {
  const text = explainTrace(at({ finish: { reason: { kind: "stop" } }, textChars: 860 }), 1200);
  assert.ok(text.includes("860"), text);
  assert.ok(text.includes("JSON"), text);
});

test("没有 trace 时给兜底文案，不抛异常", () => {
  assert.ok(explainTrace(null, 1000).length > 0);
  assert.ok(explainTrace(undefined, 1000).length > 0);
});

/* ---------------- 重试判断 ---------------- */

test("鉴权 / 额度 / 上下文超限 / 中断不该自动重试", () => {
  for (const code of ["AUTH", "MISSING_CREDENTIAL", "CONTEXT_WINDOW_EXCEEDED", "ACCOUNT_QUOTA"]) {
    assert.equal(isRetryableTrace(at({ finish: { reason: { kind: "error", failure: { code } } } })), false, code);
  }
  assert.equal(isRetryableTrace(at({ finish: { reason: { kind: "aborted", failure: { code: "ABORTED" } } } })), false);
});

test("超预算、空响应这类可以再试", () => {
  assert.equal(isRetryableTrace(at({ finish: { reason: { kind: "max-tokens" } } })), true);
  assert.equal(isRetryableTrace(at({ finish: { reason: { kind: "stop" } } })), true);
});

/* ---------------- 集成：错误信息里带上原因 ---------------- */

const buildRoom = () => ({
  id: "room-diag",
  style: "chat",
  planKind: "single",
  participants: [{ id: "p1", name: "架构师", role: "架构", provider: "mock", model: "m1", profileId: "prof-a" }],
  messages: [], memories: [], memoryEvents: [], interactions: [], conclusions: [], turns: [],
});

/** 只发推理、正文为空、且撞到 max-tokens 的模型。 */
const starvedLlm = () => ({
  stream() {
    return (async function* () {
      yield { type: "reasoning-delta", text: "想".repeat(400) };
      yield { type: "usage", usage: { inputTokens: 100, outputTokens: 1200, reasoningTokens: 1150 } };
      yield { type: "finish", reason: { kind: "max-tokens" } };
    })();
  },
});

const makeWorld = (room) => {
  const store = { persist() {} };
  const turns = createTurns({ store });
  const finalize = createFinalize({ store, turns });
  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "存储怎么选" });
  turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "我建议用 jsonl" });
  return { finalize };
};

test("集成：预算被推理吃光时，错误信息说明原因而不是「不是 JSON 对象」", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, starvedLlm(), { from: 0, origin: "存储怎么选" });

  const job = jobOf(room, "conclusion");
  assert.equal(job.status, JOB_STATUS.RETRYABLE_FAILED);
  assert.ok(job.error.includes("maxTokens"), "要指出是预算问题，实际：" + job.error);
  assert.notEqual(job.error, "输出不是 JSON 对象", "不能只有那句笼统的话");
  assert.ok(job.error.includes("｜"), "要附上原因：" + job.error);
});

test("集成：trace 落盘，能看到 finish 原因与推理 token", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, starvedLlm(), { from: 0, origin: "存储怎么选" });

  const trace = jobOf(room, "conclusion").trace;
  assert.ok(Array.isArray(trace) && trace.length > 0, "要有 trace");
  const last = trace[trace.length - 1];
  assert.equal(last.kind, "max-tokens");
  assert.equal(last.reasoningTokens, 1150);
  assert.equal(last.textChars, 0);
});

test("集成：鉴权失败不浪费第二次调用", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  let calls = 0;
  const authFails = {
    stream() {
      calls += 1;
      return (async function* () {
        yield { type: "finish", reason: { kind: "error", failure: { code: "AUTH", message: "bad key" } } };
      })();
    },
  };
  await finalize.summarize(room, authFails, { from: 0, origin: "存储怎么选" });
  // 结论 / 记忆 / 关系各调一次；鉴权失败是致命的，每个都不重试
  assert.equal(calls, 3, "三个任务各一次，不因致命错误重试");
  assert.ok(jobOf(room, "conclusion").error.includes("AUTH"));
});


/* ---------------- 错误码体系（v1.4） ----------------
 *
 * 多 Agent 平台不是单次问答：「想爆了」「正文没生成」「工具失败」「会话断了」
 * 必须分开归类，否则自动恢复无从下手。 */

test("失败码：推理吃光预算", () => {
  const trace = at({ finish: { reason: { kind: "max-tokens" } }, reasoningTokens: 2400, outputTokens: 2400 });
  assert.equal(failureCodeOf(trace), FAILURE_CODE.REASONING_BUDGET_EXHAUSTED);
});

test("失败码：有正文但被截断", () => {
  const trace = at({ finish: { reason: { kind: "max-tokens" } }, textChars: 120, outputTokens: 2400 });
  assert.equal(failureCodeOf(trace), FAILURE_CODE.OUTPUT_TRUNCATED);
});

test("失败码：只出推理没正文", () => {
  assert.equal(failureCodeOf(at({ finish: { reason: { kind: "stop" } }, reasoningChars: 900 })), FAILURE_CODE.REASONING_ONLY);
});

test("失败码：真空响应", () => {
  assert.equal(failureCodeOf(at({ finish: { reason: { kind: "stop" } } })), FAILURE_CODE.EMPTY_OUTPUT);
});

test("失败码：有正文但不是 JSON", () => {
  assert.equal(failureCodeOf(at({ finish: { reason: { kind: "stop" } }, textChars: 200 })), FAILURE_CODE.INVALID_JSON);
});

test("失败码：工具调用只有调用没有正文", () => {
  assert.equal(failureCodeOf(at({ finish: { reason: { kind: "tool-calls" } } })), FAILURE_CODE.TOOL_CALLS_ONLY);
});

test("失败码：鉴权 / 限流 / 上下文 / 额度 各自独立", () => {
  const codeOf = (code) => failureCodeOf(at({ finish: { reason: { kind: "error", failure: { code } } } }));
  assert.equal(codeOf("AUTH"), FAILURE_CODE.AUTH_FAILED);
  assert.equal(codeOf("MISSING_CREDENTIAL"), FAILURE_CODE.AUTH_FAILED);
  assert.equal(codeOf("RATE_LIMIT"), FAILURE_CODE.RATE_LIMITED);
  assert.equal(codeOf("CONTEXT_WINDOW_EXCEEDED"), FAILURE_CODE.CONTEXT_WINDOW_EXCEEDED);
  assert.equal(codeOf("ACCOUNT_QUOTA"), FAILURE_CODE.QUOTA_EXHAUSTED);
  assert.equal(codeOf("SOMETHING_ELSE"), FAILURE_CODE.PROVIDER_ERROR);
});

test("失败码：中断单独一类", () => {
  assert.equal(
    failureCodeOf(at({ finish: { reason: { kind: "aborted", failure: { code: "ABORTED" } } } })),
    FAILURE_CODE.ABORTED,
  );
});

test("没有 trace 时归为 no_response", () => {
  assert.equal(failureCodeOf(null), FAILURE_CODE.NO_RESPONSE);
});

test("恢复策略：只有限流 / 截断 / 推理吃光 / JSON 不合法值得重试", () => {
  for (const code of [
    FAILURE_CODE.REASONING_BUDGET_EXHAUSTED,
    FAILURE_CODE.OUTPUT_TRUNCATED,
    FAILURE_CODE.RATE_LIMITED,
    FAILURE_CODE.INVALID_JSON,
    FAILURE_CODE.EMPTY_OUTPUT,
  ]) {
    assert.equal(isRetryableCode(code), true, code);
  }
  for (const code of [
    FAILURE_CODE.AUTH_FAILED,
    FAILURE_CODE.CONTEXT_WINDOW_EXCEEDED,
    FAILURE_CODE.QUOTA_EXHAUSTED,
    FAILURE_CODE.ABORTED,
  ]) {
    assert.equal(isRetryableCode(code), false, code);
  }
});

/* ---------------- 深度 → 成本档 ---------------- */

test("深度不只是轮数，也决定推理预算：Brief 低 / Standard 中 / Deep 高", () => {
  const brief = costOfDepth("brief");
  const standard = costOfDepth("standard");
  const deep = costOfDepth("deep");
  assert.ok(brief.budget < standard.budget && standard.budget < deep.budget, "预算要递增");
  assert.ok(brief.reasoningEffortIndex < standard.reasoningEffortIndex
    && standard.reasoningEffortIndex < deep.reasoningEffortIndex, "推理档也要递增");
  assert.equal(brief.label, "低");
  assert.equal(standard.label, "中");
  assert.equal(deep.label, "高");
});

test("未知深度回退到 standard，不抛异常", () => {
  assert.deepEqual(costOfDepth("nonsense"), costOfDepth("standard"));
  assert.deepEqual(costOfDepth(undefined), costOfDepth("standard"));
});

test("pickReasoningEffort：模型声明了档位才传，没声明就返回 undefined", () => {
  const modelInfo = { reasoning: { efforts: [{ id: "low" }, { id: "mid" }, { id: "high" }] } };
  assert.equal(pickReasoningEffort(modelInfo, 0), "low");
  assert.equal(pickReasoningEffort(modelInfo, 2), "high");
  assert.equal(pickReasoningEffort(modelInfo, 9), "high", "越界取最后一档");
  assert.equal(pickReasoningEffort({}, 1), undefined, "模型没声明就不要瞎传");
  assert.equal(pickReasoningEffort(null, 1), undefined);
});
