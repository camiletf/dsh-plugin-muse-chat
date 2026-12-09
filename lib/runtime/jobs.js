/**
 * Muse 群聊 · 整理任务状态（Collective Memory v1.3 · Finalize 拆分）
 *
 * 为什么要有这个：原来「整理结论」是一次 LLM 调用同时产出结论、记忆、关系。
 * 模型一旦不吐 JSON（实测：返回 markdown），**三样东西一起丢**，界面上只有一句
 * 「小结生成失败」——结论没了、记忆没了、关系没了，而且没法单独重试。
 *
 * 现在拆成三个独立任务，各有自己的状态：
 *
 *   Finalize
 *     ├── Conclusion Job   只产出结论
 *     ├── Memory Job       只产出记忆候选
 *     └── Relation Job     只产出成员立场（确定性优先，必要时才调模型）
 *
 * 核心规范（写进 docs/specs 的硬规则）：
 *   **任何单个任务失败，不得回滚其他已经成功的结果。**
 *   允许「结论成功、记忆失败」这样的部分完成状态。
 */

export const JOB_STATUS = Object.freeze({
  PENDING: "pending",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  /** 失败但可以再试（解析失败、模型抖动、网络问题） */
  RETRYABLE_FAILED: "retryable_failed",
  /** 再试也没意义（结构根本不对、配置缺失） */
  PERMANENT_FAILED: "permanent_failed",
});

export const JOB_TYPES = Object.freeze(["conclusion", "memory", "relation"]);

export const JOB_LABEL = Object.freeze({
  conclusion: "结论",
  memory: "记忆",
  relation: "关系",
});

/**
 * 一次任务执行里最多调几次模型：正常一次 + 解析失败后带修正提示词再试一次。
 * 再失败就记 retryable_failed，交给人工或后续队列——不在这里无限重试。
 */
export const MAX_ATTEMPTS = 2;

/** 一个任务最多能被「重新执行」几次（含自动重试与人工重试），超过就记永久失败。 */
export const MAX_RUNS = 3;

/**
 * 幂等键：topicId + 结论版本 + 任务类型。
 *
 * 重试时用同一个键，写入靠内容去重（同 kind + 同 title；关系靠 kind|from|to|quote），
 * 所以重复执行不会产生重复条目，也不会覆盖已成功写入的内容。
 */
export const jobKeyOf = ({ roomId, topicId, revision, type }) =>
  `${topicId || roomId || "room"}@rev${revision || 0}#${type}`;

const blankJob = (type) => ({
  type,
  status: JOB_STATUS.PENDING,
  /** 本次执行里已经调了几次模型 */
  attempts: 0,
  /** 这个任务一共被执行过几次（自动重试 + 人工重试） */
  runs: 0,
  key: "",
  error: "",
  /** 原始输出留存：无论 JSON、markdown、代码块还是异常文本都留着，方便重新处理 */
  raw: "",
  /** 本次写入的条数（记忆条数 / 关系条数 / 结论版本号） */
  written: 0,
  /** 校验发现的问题（非致命，比如某一条候选被丢弃） */
  problems: [],
  /** 失败码（reasoning_budget_exhausted / invalid_json / auth_failed…），重试策略看它 */
  code: "",
  /**
   * 每次模型调用的可观测事实（finish 原因 / 失败码 / 输出与推理 token）。
   * 用途：解释「raw 为什么是空的」——超预算、被拦、还是模型真空响应。
   */
  trace: [],
  at: "",
});

/** 房间上补齐 jobs 结构（老房间没有这个字段）。 */
export function ensureJobs(room) {
  if (!room) return null;
  if (!room.jobs || typeof room.jobs !== "object") room.jobs = {};
  for (const type of JOB_TYPES) {
    const current = room.jobs[type];
    room.jobs[type] = current && typeof current === "object"
      ? { ...blankJob(type), ...current, type }
      : blankJob(type);
  }
  return room.jobs;
}

export const jobOf = (room, type) => ensureJobs(room)[type];

/** 把某个任务标记为开始。 */
export function beginJob(room, type, { key, resetAttempts = true } = {}) {
  const job = jobOf(room, type);
  job.status = JOB_STATUS.RUNNING;
  job.runs = (Number(job.runs) || 0) + 1;
  // 每次执行都从 0 开始数「本轮调了几次模型」
  if (resetAttempts) job.attempts = 0;
  if (key) job.key = key;
  job.error = "";
  job.code = "";
  job.problems = [];
  job.trace = [];
  job.at = new Date().toISOString();
  return job;
}

/** 任务结束（成功或失败）。失败时保留原始输出。 */
export function finishJob(room, type, { status, written, raw, error, problems, trace, code } = {}) {
  const job = jobOf(room, type);
  job.status = status || job.status;
  if (Number.isFinite(written)) job.written = written;
  /**
   * 保留原始输出的**头尾**，不是只留开头。
   *
   * 实测教训：记忆任务输出 4620 字却解析失败，而 job.raw 只存了前 1200 字——
   * JSON 通常是在结尾断掉的，只留开头等于把最有用的证据丢掉了。
   */
  if (typeof raw === "string") {
    const LIMIT = 1800;
    const HEAD = 800;
    job.raw = raw.length <= LIMIT
      ? raw
      : raw.slice(0, HEAD) + `\n…（中间省略 ${raw.length - LIMIT} 字）…\n` + raw.slice(raw.length - (LIMIT - HEAD));
  }
  if (error) job.error = String(error).slice(0, 300);
  if (Array.isArray(problems)) job.problems = problems.slice(0, 8);
  if (Array.isArray(trace)) job.trace = trace.slice(-4);
  if (typeof code === "string") job.code = code;
  job.at = new Date().toISOString();
  return job;
}

/** 记一次模型调用（由调用方在真正发请求时调用）。 */
export function noteAttempt(room, type) {
  const job = jobOf(room, type);
  job.attempts = (Number(job.attempts) || 0) + 1;
  return job.attempts;
}

/** 这个任务还能不能再重跑（人工/队列触发）。 */
export const canRetry = (job) =>
  Boolean(job)
  && (job.status === JOB_STATUS.RETRYABLE_FAILED || job.status === JOB_STATUS.PENDING)
  && (Number(job.runs) || 0) < MAX_RUNS;

/** 失败后还有没有重跑机会（决定记 RETRYABLE 还是 PERMANENT）。 */
export const hasAttemptsLeft = (job) =>
  Boolean(job) && (Number(job.runs) || 0) < MAX_RUNS;

/**
 * 整体状态：complete / partial / failed / running / empty
 *
 * 「部分完成」是一等公民，不是错误——它正是拆分任务想要的结果。
 */
export function overallStatus(room) {
  const jobs = ensureJobs(room);
  const list = JOB_TYPES.map((type) => jobs[type]);
  if (list.every((job) => job.status === JOB_STATUS.PENDING)) return "empty";
  if (list.some((job) => job.status === JOB_STATUS.RUNNING)) return "running";
  const ok = list.filter((job) => job.status === JOB_STATUS.SUCCEEDED).length;
  const failed = list.filter(
    (job) => job.status === JOB_STATUS.RETRYABLE_FAILED || job.status === JOB_STATUS.PERMANENT_FAILED,
  ).length;
  if (failed === 0) return "complete";
  if (ok === 0) return "failed";
  return "partial";
}

/** 给界面/接口用的精简视图。 */
export function jobSummary(room) {
  const jobs = ensureJobs(room);
  const view = {};
  for (const type of JOB_TYPES) {
    const job = jobs[type];
    view[type] = {
      label: JOB_LABEL[type],
      status: job.status,
      attempts: job.attempts,
      runs: job.runs,
      written: job.written,
      error: job.error,
      code: job.code,
      problems: job.problems,
      /** 最后一次模型调用的诊断事实，界面/排查用 */
      trace: Array.isArray(job.trace) && job.trace.length > 0 ? job.trace[job.trace.length - 1] : null,
      retryable: canRetry(job),
      at: job.at,
    };
  }
  return { overall: overallStatus(room), jobs: view };
}

/** 一句话描述，给系统消息和界面用。 */
export function describeJobStatus(room) {
  const { overall, jobs } = jobSummary(room);
  const parts = [];
  for (const type of JOB_TYPES) {
    const job = jobs[type];
    if (job.status === JOB_STATUS.SUCCEEDED) parts.push(`${job.label}：已生成${job.written ? `（${job.written}）` : ""}`);
    else if (job.status === JOB_STATUS.PENDING) parts.push(`${job.label}：待处理`);
    else if (job.status === JOB_STATUS.RUNNING) parts.push(`${job.label}：处理中`);
    else if (job.status === JOB_STATUS.RETRYABLE_FAILED) parts.push(`${job.label}：失败，可重试`);
    else parts.push(`${job.label}：失败`);
  }
  return { overall, text: parts.join(" · ") };
}
