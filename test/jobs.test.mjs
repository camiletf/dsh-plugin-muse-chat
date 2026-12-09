import test from "node:test";
import assert from "node:assert/strict";

import {
  JOB_STATUS, JOB_TYPES, JOB_LABEL, MAX_ATTEMPTS, MAX_RUNS,
  ensureJobs, jobOf, beginJob, finishJob, noteAttempt, canRetry, hasAttemptsLeft,
  overallStatus, jobSummary, describeJobStatus, jobKeyOf,
} from "../lib/runtime/jobs.js";

import {
  validateConclusion, validateMemoryPayload, validateRelationPayload, failureKind,
} from "../lib/runtime/validate.js";

/* Collective Memory v1.3 · Finalize 拆分
 *
 * 两条要守住的东西：
 *   ① 三个任务各自有状态，**任意一个失败不影响其他**（允许部分成功）；
 *   ② 校验不能只看 JSON.parse 成功——结构不对要重试，局部坏数据只丢那一条。 */

const setAll = (room, statuses) => {
  const jobs = ensureJobs(room);
  for (const type of JOB_TYPES) {
    jobs[type].status = statuses[type];
    if (statuses[type] === JOB_STATUS.SUCCEEDED) jobs[type].written = 1;
  }
  return room;
};

/* ---------------- 任务状态机 ---------------- */

test("ensureJobs：老房间没有 jobs 字段时补齐三个任务", () => {
  const room = { id: "r" };
  const jobs = ensureJobs(room);
  assert.deepEqual(Object.keys(jobs).sort(), [...JOB_TYPES].sort());
  assert.equal(jobs.conclusion.status, JOB_STATUS.PENDING);
  assert.equal(jobs.memory.attempts, 0);
});

test("ensureJobs：重复调用不重置已有状态", () => {
  const room = { id: "r" };
  beginJob(room, "memory");
  ensureJobs(room);
  ensureJobs(room);
  assert.equal(jobOf(room, "memory").runs, 1, "执行次数不能被重置");
});

test("beginJob 累加执行次数、重置本轮模型调用数，finishJob 记录结果与原始输出", () => {
  const room = { id: "r" };
  beginJob(room, "conclusion", { key: "tp1@rev1#conclusion" });
  assert.equal(jobOf(room, "conclusion").status, JOB_STATUS.RUNNING);
  assert.equal(jobOf(room, "conclusion").runs, 1, "执行了一次");
  assert.equal(jobOf(room, "conclusion").attempts, 0, "本轮还没调模型");
  noteAttempt(room, "conclusion");
  noteAttempt(room, "conclusion");
  assert.equal(jobOf(room, "conclusion").attempts, 2, "调了两次模型");

  finishJob(room, "conclusion", {
    status: JOB_STATUS.SUCCEEDED, written: 1, raw: '{"answer":"x"}',
  });
  const job = jobOf(room, "conclusion");
  assert.equal(job.status, JOB_STATUS.SUCCEEDED);
  assert.equal(job.written, 1);
  assert.equal(job.raw, '{"answer":"x"}');
  assert.equal(job.key, "tp1@rev1#conclusion");
});

test("失败时保留原始输出——markdown 也要留着，方便重新处理", () => {
  const room = { id: "r" };
  const markdown = "**定：本次用进程内缓存**\n理由：没有证据表明需要跨机一致";
  beginJob(room, "conclusion");
  finishJob(room, "conclusion", {
    status: JOB_STATUS.RETRYABLE_FAILED, raw: markdown, error: "unparsable",
  });
  assert.equal(jobOf(room, "conclusion").raw, markdown, "原始输出必须原样保留");
  assert.equal(jobOf(room, "conclusion").error, "unparsable");
});

test("重试机会：失败后可人工重跑，跑够 MAX_RUNS 次就记永久失败", () => {
  const room = { id: "r" };
  for (let run = 1; run <= MAX_RUNS; run += 1) {
    beginJob(room, "memory");
    finishJob(room, "memory", { status: JOB_STATUS.RETRYABLE_FAILED, error: "x" });
    // 每轮都调了两次模型（正常 + 修正提示词）
    noteAttempt(room, "memory");
    noteAttempt(room, "memory");
  }
  const job = jobOf(room, "memory");
  assert.equal(job.runs, MAX_RUNS);
  assert.equal(canRetry(job), false, "跑够次数后不再可重试");
  assert.equal(hasAttemptsLeft(job), false);
});

test("已成功的任务不该被当成可重试", () => {
  const room = { id: "r" };
  beginJob(room, "memory");
  finishJob(room, "memory", { status: JOB_STATUS.SUCCEEDED });
  assert.equal(canRetry(jobOf(room, "memory")), false);
  assert.equal(hasAttemptsLeft(jobOf(room, "memory")), true, "但还有次数概念");
});

/* ---------------- 部分成功（核心规范） ---------------- */

test("全部成功 → complete", () => {
  const room = setAll({ id: "r" }, {
    conclusion: JOB_STATUS.SUCCEEDED, memory: JOB_STATUS.SUCCEEDED, relation: JOB_STATUS.SUCCEEDED,
  });
  assert.equal(overallStatus(room), "complete");
});

test("结论成功、记忆失败 → partial（不是失败，不许回滚结论）", () => {
  const room = setAll({ id: "r" }, {
    conclusion: JOB_STATUS.SUCCEEDED, memory: JOB_STATUS.RETRYABLE_FAILED, relation: JOB_STATUS.SUCCEEDED,
  });
  assert.equal(overallStatus(room), "partial");
});

test("只有结论成功、其余都失败 → 仍是 partial", () => {
  const room = setAll({ id: "r" }, {
    conclusion: JOB_STATUS.SUCCEEDED, memory: JOB_STATUS.PERMANENT_FAILED, relation: JOB_STATUS.RETRYABLE_FAILED,
  });
  assert.equal(overallStatus(room), "partial");
});

test("三个全失败 → failed", () => {
  const room = setAll({ id: "r" }, {
    conclusion: JOB_STATUS.RETRYABLE_FAILED, memory: JOB_STATUS.RETRYABLE_FAILED, relation: JOB_STATUS.PERMANENT_FAILED,
  });
  assert.equal(overallStatus(room), "failed");
});

test("有任务在跑 → running", () => {
  const room = setAll({ id: "r" }, {
    conclusion: JOB_STATUS.SUCCEEDED, memory: JOB_STATUS.RUNNING, relation: JOB_STATUS.PENDING,
  });
  assert.equal(overallStatus(room), "running");
});

test("全部 pending → empty", () => {
  assert.equal(overallStatus({ id: "r" }), "empty");
});

test("describeJobStatus 分开说每个任务，而不是一句「生成失败」", () => {
  const room = setAll({ id: "r" }, {
    conclusion: JOB_STATUS.SUCCEEDED, memory: JOB_STATUS.RETRYABLE_FAILED, relation: JOB_STATUS.PENDING,
  });
  const { overall, text } = describeJobStatus(room);
  assert.equal(overall, "partial");
  assert.ok(text.includes("结论：已生成"), text);
  assert.ok(text.includes("记忆：失败，可重试"), text);
  assert.ok(text.includes("关系：待处理"), text);
  assert.ok(!text.includes("小结生成失败"), "不能再是笼统的一句话");
});

test("jobSummary 带出重试可用性", () => {
  const room = { id: "r" };
  beginJob(room, "memory");
  finishJob(room, "memory", { status: JOB_STATUS.RETRYABLE_FAILED, error: "boom" });
  const view = jobSummary(room).jobs.memory;
  assert.equal(view.label, "记忆");
  assert.equal(view.status, JOB_STATUS.RETRYABLE_FAILED);
  assert.equal(view.retryable, true);
  assert.equal(view.error, "boom");
  assert.ok(JOB_LABEL.memory);
});

test("幂等键包含 topic + 结论版本 + 任务类型", () => {
  const a = jobKeyOf({ topicId: "tp1", revision: 3, type: "memory" });
  const b = jobKeyOf({ topicId: "tp1", revision: 3, type: "memory" });
  const c = jobKeyOf({ topicId: "tp1", revision: 4, type: "memory" });
  const d = jobKeyOf({ topicId: "tp1", revision: 3, type: "relation" });
  assert.equal(a, b, "同参数同键（重试不产生新键）");
  assert.notEqual(a, c, "新版本是新键");
  assert.notEqual(a, d, "不同任务不同键");
});

/* ---------------- 结论校验 ---------------- */

test("结论：不是对象 → 不可用（该重试）", () => {
  for (const bad of [null, "markdown", 42, ["a"]]) {
    assert.equal(validateConclusion(bad).ok, false, JSON.stringify(bad));
  }
});

test("结论：只有 markdown 文本（真实失败场景）→ 不可用", () => {
  // 实测模型返回的是这种纯文本，parseJsonLoose 拿不到 JSON
  const result = validateConclusion(null);
  assert.equal(result.ok, false);
  assert.equal(failureKind(result), "retryable_failed");
});

test("结论：verdict 形状有 answer 与数组字段 → 可用", () => {
  const result = validateConclusion({
    answer: "用进程内缓存",
    consensus: [{ text: "一致同意", quote: "同意" }],
    divergences: [],
    open: [{ text: "容量上限待定", quote: "待定" }],
  }, "verdict");
  assert.equal(result.ok, true);
  assert.equal(result.value.answer, "用进程内缓存");
  assert.equal(result.value.consensus.length, 1);
  assert.deepEqual(result.problems, []);
});

test("结论：数组里混进非对象 → 丢掉那条并记问题（不整批失败）", () => {
  const result = validateConclusion({
    answer: "x", consensus: [{ text: "a" }, "坏数据", null], divergences: [], open: [],
  }, "verdict");
  assert.equal(result.ok, true, "局部坏数据不该让整批失败");
  assert.equal(result.value.consensus.length, 1);
  assert.ok(result.problems.some((p) => p.includes("不是对象")));
});

test("结论：必填字段全缺 → 不可用", () => {
  assert.equal(validateConclusion({ foo: 1 }, "verdict").ok, false);
});

/* ---------------- 记忆校验 ---------------- */

test("记忆：缺少 memories 字段 → 不可用（结构问题，该重试）", () => {
  assert.equal(validateMemoryPayload({ answer: "x" }).ok, false);
  assert.equal(validateMemoryPayload({ memories: "nope" }).ok, false);
});

test("记忆：memories 是空数组 → 可用（这次确实没什么可记的）", () => {
  const result = validateMemoryPayload({ memories: [] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, []);
});

test("记忆：模型直接产 fact → 丢弃（fact 必须由证据推导）", () => {
  const result = validateMemoryPayload({
    memories: [{ kind: "fact", title: "接口返回 500", claimedBy: "架构师" }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.length, 0, "fact 不该入库");
  assert.ok(result.problems.some((p) => p.includes("fact")));
});

test("记忆：缺 title 或缺 claimedBy → 只丢那一条", () => {
  const result = validateMemoryPayload({
    memories: [
      { kind: "claim", title: "有效的一条", claimedBy: "架构师", quote: "原话" },
      { kind: "claim", title: "", claimedBy: "架构师" },
      { kind: "decision", title: "没有归属", claimedBy: "" },
    ],
  });
  assert.equal(result.value.length, 1, "只保留有效的那条");
  assert.equal(result.value[0].title, "有效的一条");
  assert.ok(result.problems.length >= 2);
});

test("记忆：字段超长会被裁到上限", () => {
  const result = validateMemoryPayload({
    memories: [{ kind: "claim", title: "长".repeat(200), claimedBy: "架构师", content: "内".repeat(1000) }],
  });
  assert.ok(result.value[0].title.length <= 60);
  assert.ok(result.value[0].content.length <= 240);
});

/* ---------------- 关系校验 ---------------- */

test("关系：未知类型 / 缺 from / 缺原话 → 丢弃", () => {
  const result = validateRelationPayload({
    interactions: [
      { kind: "challenge", from: "风险官", to: "架构师", quote: "我反对" },
      { kind: "attack", from: "风险官", to: "架构师", quote: "x" },
      { kind: "support", from: "", to: "架构师", quote: "x" },
      { kind: "extend", from: "架构师", to: "风险官", quote: "" },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.length, 1, "只留完整的那条");
  assert.equal(result.value[0].kind, "challenge");
});

test("关系：缺 interactions 字段 → 不可用", () => {
  assert.equal(validateRelationPayload({ memories: [] }).ok, false);
});
