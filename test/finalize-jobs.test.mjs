import test from "node:test";
import assert from "node:assert/strict";

import {
  createFinalize, pickRecorderModel, lowestReasoningEffort, RECORDER_BUDGET, lowerEffort, VALID_EFFORTS,
  declaredEffortIds,
} from "../lib/runtime/finalize.js";
import { createTurns } from "../lib/runtime/turns.js";
import { JOB_STATUS, jobSummary, ensureJobs, jobOf } from "../lib/runtime/jobs.js";

/* Collective Memory v1.3 · Finalize 三个独立任务
 *
 * 这是整套改动的核心验收：
 *   ① 结论成功、记忆失败 → **结论不许回滚**，状态是 partial；
 *   ② 失败任务的原始输出（哪怕是 markdown）必须留存；
 *   ③ 解析失败用修正提示词重试一次；
 *   ④ 单任务重试只重跑那一个，不动已成功的；
 *   ⑤ 重复执行不产生重复记忆（幂等）。
 */

const VERDICT_JSON = JSON.stringify({
  answer: "用 jsonl",
  consensus: [{ text: "jsonl 够用", by: "架构师" }],
  divergences: [],
  open: [],
});

const MARKDOWN = "**定：用 jsonl**\n理由：写起来简单，不需要事务";

/**
 * 可编排的假模型：按 system 提示词分辨是哪个任务，各自按队列返回。
 * 队列里只剩一条时会重复使用（模拟「一直失败」）。
 */
const scriptedLlm = (scripts) => {
  const calls = { conclusion: 0, memory: 0, relation: 0 };
  const queues = {};
  for (const [key, value] of Object.entries(scripts)) {
    queues[key] = Array.isArray(value) ? [...value] : [value];
  }
  const take = (key) => {
    calls[key] += 1;
    const queue = queues[key];
    if (!queue || queue.length === 0) return "";
    const value = queue.length > 1 ? queue.shift() : queue[0];
    return typeof value === "function" ? value() : value;
  };
  return {
    calls,
    stream(options = {}) {
      const system = String(options.system || "");
      // 结论现在拆两次：main（answer/facts/consensus）与 split（divergences/open）
      const key = system.includes('"memories"')
        ? "memory"
        : system.includes('"interactions"')
        ? "relation"
        : (system.includes('"divergences"') && !system.includes('"answer"') ? "split" : "conclusion");
      // split 段没在脚本里给就用空分歧，避免每条用例都要写一遍
      const text = key === "split" && !queues.split ? JSON.stringify({ divergences: [], open: [] }) : take(key);
      return (async function* () {
        if (text) yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
};

const buildRoom = (over = {}) => ({
  id: "room-jobs",
  style: "chat",
  planKind: "single",
  participants: [
    { id: "p1", name: "架构师", role: "架构", provider: "mock", model: "m1", profileId: "prof-a" },
    { id: "p2", name: "风险官", role: "主张", provider: "mock", model: "m1", profileId: "prof-r" },
  ],
  messages: [],
  memories: [],
  memoryEvents: [],
  interactions: [],
  conclusions: [],
  turns: [],
  ...over,
});

const makeWorld = (room) => {
  const store = { persist() {}, persistRooms() {} };
  const turns = createTurns({ store });
  const finalize = createFinalize({ store, turns });
  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "存储怎么选" });
  turns.appendMessage(room, {
    memberId: "p1", name: "架构师", role: "架构", text: "我建议用 jsonl，写起来简单",
  });
  turns.appendMessage(room, {
    memberId: "p2", name: "风险官", role: "主张", text: "我反对，多进程追加会写坏文件",
  });
  return { store, turns, finalize };
};

/* ---------------- ① 部分成功：结论保住 ---------------- */

test("记忆任务失败（模型回 markdown）时，结论照常写入且不回滚", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const llm = scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: MARKDOWN,          // ← 记忆任务拿到的是纯文本
    relation: JSON.stringify({ interactions: [] }),
  });

  const result = await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });

  assert.ok(room.conclusion, "结论必须已经写入");
  assert.equal(room.conclusion.answer, "用 jsonl");
  assert.equal(result.overall, "partial", "整体是部分完成，不是失败");
  assert.equal(result.jobs.conclusion.status, JOB_STATUS.SUCCEEDED);
  assert.equal(result.jobs.memory.status, JOB_STATUS.RETRYABLE_FAILED);
});

test("记忆失败时，已经写好的结论一条都不能丢", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON, memory: MARKDOWN, relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  assert.equal((room.conclusions || []).length, 1, "结论版本还在");
  assert.equal(room.conclusion.status, "active");
  assert.equal(room.memories.filter((item) => item.kind !== "open").length, 0, "记忆确实没写进去（失败就是失败）");
});

test("结论失败时，记忆仍然独立执行并写入", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const result = await finalize.summarize(room, scriptedLlm({
    conclusion: MARKDOWN,   // ← 结论坏了
    memory: JSON.stringify({
      memories: [{
        kind: "decision", title: "采用 jsonl", content: "用 jsonl 存", claimedBy: "架构师",
        quote: "我建议用 jsonl",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  assert.equal(result.jobs.conclusion.status, JOB_STATUS.RETRYABLE_FAILED);
  assert.equal(result.jobs.memory.status, JOB_STATUS.SUCCEEDED, "记忆不该被结论的失败连坐");
  // v1.9 Issue-first：会先落一条 kind:"open" 的议题，所以不能只数总数
  assert.ok(room.memories.some((item) => item.kind === "decision"), "决策要写进去");
  /**
   * 0.161：没有 issueId 的 Claim 是**合法的未归属主张**。
   * 以前靠 `topic:` 伪 id 充当"归属标记"，现在改成 null + issueLinkStatus。
   * 两条都要守住：内容不能丢，也不许再造伪锚点。
   */
  assert.ok(
    !(room.issueRegistry || []).some((entry) => entry && entry.question === "本场讨论"),
    "不该凭空造「本场讨论」议题",
  );
  const decision = room.memories.find((item) => item.kind === "decision");
  assert.equal(decision.issueId, null, "未归属就是 null，不是 topic: 伪 id");
  assert.equal(decision.issueLinkStatus, "unassigned", "要显式标未归属");
  assert.ok(
    !room.memories.some((item) => String(item.issueId || "").startsWith("topic:")),
    "不许再产生 topic: 伪锚点",
  );
  assert.equal(room.conclusions.length, 0, "结论确实没生成");
});

/* ---------------- ② 原始输出留存 ---------------- */

test("失败任务保留模型原始输出（markdown 也留着，方便重新处理）", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: MARKDOWN, memory: MARKDOWN, relation: MARKDOWN,
  }), { from: 0, origin: "存储怎么选" });

  const job = jobOf(room, "conclusion");
  assert.ok(job.raw.includes("定：用 jsonl"), "原始 markdown 必须留存，实际：" + job.raw.slice(0, 60));
  assert.ok(job.error, "还要记下失败原因");
});

/* ---------------- ③ 解析失败用修正提示词重试 ---------------- */

test("第一次回 markdown、第二次回 JSON → 自动重试成功", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const llm = scriptedLlm({
    conclusion: [MARKDOWN, VERDICT_JSON],  // 第一次坏，第二次好
    memory: JSON.stringify({ memories: [] }),
    relation: JSON.stringify({ interactions: [] }),
  });

  const result = await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });

  assert.equal(result.jobs.conclusion.status, JOB_STATUS.SUCCEEDED, "重试后应该成功");
  assert.equal(jobOf(room, "conclusion").attempts, 2, "应该试了两次");
  assert.ok(room.conclusion, "结论写进去了");
});

test("两次都失败 → 记 retryable_failed，不再自己重试，但允许人工重跑", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const llm = scriptedLlm({
    conclusion: MARKDOWN, memory: JSON.stringify({ memories: [] }), relation: JSON.stringify({ interactions: [] }),
  });
  const result = await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.equal(result.jobs.conclusion.status, JOB_STATUS.RETRYABLE_FAILED);
  assert.equal(llm.calls.conclusion, 2, "一次正常 + 一次修正提示词，共两次");
  assert.equal(jobOf(room, "conclusion").attempts, 2, "本轮调了两次模型");
  assert.equal(result.jobs.conclusion.retryable, true, "还能人工重跑");
  assert.ok(jobOf(room, "conclusion").raw, "原始输出留着");
});

/* ---------------- ④ 单任务重试 ---------------- */

test("只重试记忆任务：结论不被重跑，也不会多一个版本", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const llm = scriptedLlm({
    conclusion: VERDICT_JSON,
    // 第一次执行：正常调用与修正提示词调用都失败；人工重试时才转好
    memory: [
      MARKDOWN,
      MARKDOWN,
      JSON.stringify({
        memories: [{
          kind: "decision", title: "采用 jsonl", content: "用 jsonl 存",
          claimedBy: "架构师", quote: "我建议用 jsonl",
        }],
      }),
    ],
    relation: JSON.stringify({ interactions: [] }),
  });

  // 第一次：记忆失败
  const first = await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.equal(first.jobs.memory.status, JOB_STATUS.RETRYABLE_FAILED);
  const revisionsAfterFirst = room.conclusions.length;

  // 重试：只跑记忆
  const second = await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" }, { only: "memory" });

  assert.equal(second.jobs.memory.status, JOB_STATUS.SUCCEEDED, "重试后记忆成功");
  assert.equal(room.memories.filter((item) => item.kind !== "open").length, 1, "记忆写进来了");
  assert.equal(room.conclusions.length, revisionsAfterFirst, "结论没有被重跑出新版本");
});

test("重试成功的关系任务不会影响已有记忆", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const llm = scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      memories: [{
        kind: "decision", title: "采用 jsonl", content: "用 jsonl 存",
        claimedBy: "架构师", quote: "我建议用 jsonl",
      }],
    }),
    relation: [
      MARKDOWN,
      MARKDOWN,
      JSON.stringify({
        interactions: [{
          kind: "challenge", from: "风险官", to: "架构师", quote: "我反对，多进程追加会写坏文件",
        }],
      }),
    ],
  });

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.equal(room.memories.filter((item) => item.kind !== "open").length, 1);
  assert.equal((room.interactions || []).length, 0, "关系第一次失败");

  const retried = await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" }, { only: "relation" });
  assert.equal(retried.jobs.relation.status, JOB_STATUS.SUCCEEDED);
  assert.equal(room.interactions.length, 1, "关系补上了");
  assert.equal(room.memories.filter((item) => item.kind !== "open").length, 1, "记忆没被动过");
});

/* ---------------- ⑤ 幂等 ---------------- */

test("记忆任务重复执行不产生重复条目", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const payload = JSON.stringify({
    memories: [{
      kind: "decision", title: "采用 jsonl", content: "用 jsonl 存",
      claimedBy: "架构师", quote: "我建议用 jsonl",
    }],
  });
  const llm = scriptedLlm({ conclusion: VERDICT_JSON, memory: payload, relation: JSON.stringify({ interactions: [] }) });

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  const countAfterFirst = room.memories.filter((item) => item.kind !== "open").length;
  assert.equal(countAfterFirst, 1);

  // 再跑一次记忆任务（同一条内容）
  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" }, { only: "memory" });
  assert.equal(room.memories.filter((item) => item.kind !== "open").length, 1, "重复执行不该多出一条");
});

test("每个任务都有稳定幂等键（topic + 版本 + 类型）", async () => {
  const room = buildRoom({ activeTopicId: "tp1" });
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON, memory: JSON.stringify({ memories: [] }), relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  const jobs = ensureJobs(room);
  assert.ok(jobs.conclusion.key.includes("#conclusion"));
  assert.ok(jobs.memory.key.includes("#memory"));
  assert.ok(jobs.relation.key.includes("#relation"));
});

/* ---------------- 状态消息 ---------------- */

test("部分完成时写一条说明三个任务各自状态的消息，而不是「小结生成失败」", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON, memory: MARKDOWN, relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  const systemMessages = room.messages.filter((message) => message.role === "system");
  assert.equal(systemMessages.length, 1, "应该有一条状态消息");
  const text = String(systemMessages[0].text);
  assert.ok(text.includes("结论"), text);
  assert.ok(text.includes("记忆"), text);
  assert.ok(text.includes("重试"), text);
  assert.ok(!text.includes("小结生成失败"), "不能是笼统的一句话");
});

test("全部成功时不写状态消息", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON, memory: JSON.stringify({ memories: [] }), relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });
  assert.equal(room.messages.filter((message) => message.role === "system").length, 0);
});

test("同样的失败状态重复整理不会刷屏", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const llm = scriptedLlm({
    conclusion: VERDICT_JSON, memory: MARKDOWN, relation: JSON.stringify({ interactions: [] }),
  });
  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  const first = room.messages.filter((message) => message.role === "system").length;
  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" }, { only: "memory" });
  const second = room.messages.filter((message) => message.role === "system").length;
  assert.equal(second, first, "同样的状态不重复追加");
});


/* ---------------- 预算自适应（推理型模型会吃光 token） ---------------- */

test("预算被推理吃光时，下一轮**降档**而不是翻倍（v1.10 改策略）", async () => {
  // 旧策略是"翻倍再试"。实测证明这条路是错的：
  // budget 3000 → 推理 10902 字；budget 6000 → 推理 16120 字，两次都被截断。
  // 翻倍等于给它更多空间继续想。现在改成降一档推理，预算保持不变。
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  const seen = [];
  const llm = {
    stream(options = {}) {
      const system = String(options.system || "");
      const isMemory = system.includes('"memories"');
      if (isMemory) {
        seen.push({ effort: options.reasoningEffort, maxTokens: options.maxTokens });
        if (seen.length === 1) {
          return (async function* () {
            yield { type: "reasoning-delta", text: "想".repeat(8000) };
            yield { type: "usage", usage: { outputTokens: options.maxTokens, reasoningTokens: 0 } };
            yield { type: "finish", reason: { kind: "max-tokens" } };
          })();
        }
      }
      const text = isMemory
        ? JSON.stringify({ memories: [] })
        : system.includes('"interactions"')
        ? JSON.stringify({ interactions: [] })
        : JSON.stringify({ answer: "x", facts: [], consensus: [] });
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });

  assert.ok(seen.length >= 2, "应该重试了一次");
  assert.equal(seen[1].maxTokens, seen[0].maxTokens, "预算不该翻倍");
  assert.ok(seen[1].effort, "第二次要显式指定一个更弱的推理档：" + JSON.stringify(seen));
});;

test("预算足够时不会多花一次调用", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  const budgets = [];
  const ok = {
    stream(options = {}) {
      const system = String(options.system || "");
      if (!system.includes('"memories"') && !system.includes('"interactions"')) budgets.push(options.maxTokens);
      const text = system.includes('"memories"')
        ? JSON.stringify({ memories: [] })
        : system.includes('"interactions"')
        ? JSON.stringify({ interactions: [] })
        : JSON.stringify({ answer: "用 jsonl", consensus: [], divergences: [], open: [] });
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  await finalize.summarize(room, ok, { from: 0, origin: "存储怎么选" });
  assert.equal(budgets.length, 1, "成功就不该重试");
});


/* ---------------- 记录员选模型：优先轻量 ----------------
 *
 * 实测：用 deepseek-v4-pro 当记录员，它把 2400 token 全花在 6443 字推理上，
 * 正文 0 字，结论直接失败。记录员只做「整理成 JSON」，不需要长推理链。 */

test("有 flash 成员时，记录员选 flash 而不是排在前面的 pro", () => {
  const picked = pickRecorderModel([
    { provider: "gateway", model: "deepseek-v4-pro" },
    { provider: "gateway", model: "deepseek-flash" },
  ]);
  assert.equal(picked.model, "deepseek-flash", "不能再用思考链很长的 pro");
});

test("flashx 也算轻量模型", () => {
  const picked = pickRecorderModel([
    { provider: "gateway", model: "glm-5.3" },
    { provider: "gateway", model: "glm-5.3-flashx" },
  ]);
  assert.equal(picked.model, "glm-5.3-flashx");
});

test("没有轻量模型时退回第一个可用成员，不能没有记录员", () => {
  const picked = pickRecorderModel([
    { provider: "gateway", model: "deepseek-v4-pro" },
    { provider: "gateway", model: "glm-5.3" },
  ]);
  assert.equal(picked.model, "deepseek-v4-pro");
});

test("没有配置模型的成员要跳过", () => {
  const picked = pickRecorderModel([
    { provider: "", model: "" },
    { name: "空成员" },
    { provider: "gateway", model: "deepseek-flash" },
  ]);
  assert.equal(picked.model, "deepseek-flash");
});

test("一个都没有时返回 null，不崩", () => {
  assert.equal(pickRecorderModel([]), null);
  assert.equal(pickRecorderModel(null), null);
});

test("整理时把选中的记录员记在 room.recorderModel 上，便于排查", async () => {
  const room = buildRoom();
  room.participants = [
    { id: "p1", name: "架构师", role: "架构", provider: "mock", model: "heavy-pro", profileId: "prof-a" },
    { id: "p2", name: "风险官", role: "主张", provider: "mock", model: "light-flash", profileId: "prof-r" },
  ];
  const { finalize } = makeWorld(room);
  const llm = {
    stream() {
      const payload = JSON.stringify({ answer: "x", consensus: [], divergences: [], open: [] });
      return (async function* () {
        yield { type: "text-delta", text: payload };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.equal(room.recorderModel, "mock/light-flash", "记录员应该是轻量模型");
});


/* ---------------- 记录员固定配置：flash + 低推理档 + 3000 ----------------
 *
 * 实测：不传 reasoningEffort 时，适配器会按模型默认补一个较高的档，
 * 记录员把输出预算全花在推理上，正文 0 字。显式压低才治本。 */

test("记录员预算固定下限是 3000（实测 1200 会一个字都不剩）", () => {
  assert.equal(RECORDER_BUDGET, 3000);
});

test("lowestReasoningEffort：取模型声明的最低档", async () => {
  const llm = {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "low" }, { id: "medium" }, { id: "high" }] } }),
  };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "deepseek-flash"), "low");
});

test("模型没声明 efforts → 返回 undefined，不瞎传（传错宿主会抛 INVALID_MODEL_INFO）", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: undefined }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "x"), undefined);
  const empty = { resolveModelInfo: async () => ({ reasoning: { efforts: [] } }) };
  assert.equal(await lowestReasoningEffort(empty, "gateway", "x"), undefined);
});

test("宿主没有解析接口 → 返回 undefined", async () => {
  assert.equal(await lowestReasoningEffort({}, "gateway", "x"), undefined);
  assert.equal(await lowestReasoningEffort(null, "gateway", "x"), undefined);
});

test("解析抛错 → 静默返回 undefined，不影响整理", async () => {
  const llm = { resolveModelInfo: async () => { throw new Error("boom"); } };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "x"), undefined);
});

test("整理时把记录员配置（模型/档位/预算）记在房间上", async () => {
  const room = buildRoom();
  room.depth = "brief";
  const { finalize } = makeWorld(room);
  const llm = {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "low" }, { id: "high" }] } }),
    stream() {
      const payload = JSON.stringify({ answer: "x", consensus: [], divergences: [], open: [] });
      return (async function* () {
        yield { type: "text-delta", text: payload };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.ok(room.recorderConfig, "要有 recorderConfig");
  assert.equal(room.recorderConfig.effort, "low", "记录员用最低推理档");
  assert.equal(room.recorderConfig.budget, 3000, "brief 也要抬到 3000");
});


/* ---------------- 推理档白名单（上游只认四个字符串） ----------------
 *
 * 实测：reasoning_effort 传 `off` 直接 400（上游枚举之外）；
 * 它本身是「思考强度」不是开关，压到 low 也只是推理变浅。 */

test("模型声明了 off 时要跳过它，选合法的 low", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "off" }, { id: "low" }, { id: "high" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), "low");
});

test("只声明了 off → 不发任何档位（发了会 400）", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "off" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), undefined);
});

test("medium 已不被上游接受，要往更高档挑", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "medium" }, { id: "high" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), "high");
});

test("非枚举的自定义档位也要跳过", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "minimal" }, { id: "max" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), "max");
});

test("优先低档：low / high 都在时选 low", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "max" }, { id: "high" }, { id: "low" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), "low", "与声明顺序无关，按强度从低到高挑");
});

test("VALID_EFFORTS 与实测枚举一致（含 none）", () => {
  // 实测：none 1.3s < low 4.0s < high 6.1s < xhigh 7.4s < max 10.4s
  // off / minimal / medium 都 400
  assert.deepEqual([...VALID_EFFORTS], ["none", "low", "high", "xhigh", "max"]);
});

test("模型声明了 none 就优先用它（实测最快，1.3s）", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "none" }, { id: "low" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), "none");
});

test("只声明了 off 但没声明 none → 不发（发了 400）", async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "off" }] } }) };
  assert.equal(await lowestReasoningEffort(llm, "gateway", "m"), undefined);
  assert.deepEqual(await declaredEffortIds(llm, "gateway", "m"), ["off"], "但能把声明的档位读出来");
});


/* ---------------- 截断也要翻倍（v1.7.6 真机回归） ----------------
 *
 * 实测：记忆任务第一次返回 93 字残片就撞 max-tokens（textChars > 0），
 * 旧的翻倍条件只认 textChars === 0，于是第二次仍然用原预算，两次都死在同一处。
 * 只要 finish 是 max-tokens，就说明预算不够——不分有没有吐出残片。 */

test("有残片但被 max-tokens 截断时，同样要翻倍预算", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  const seenBudgets = [];
  let call = 0;
  const truncatedThenOk = {
    stream(options = {}) {
      const system = String(options.system || "");
      const isJobCall = !system.includes('"memories"') ? true : true;
      if (isJobCall) {
        seenBudgets.push(options.maxTokens);
        call += 1;
        if (call === 1) {
          // 第一次：吐出半截 JSON 就被截断（textChars > 0）
          return (async function* () {
            yield { type: "text-delta", text: '{"memories":[{"kind":"claim","title":"半' };
            yield { type: "usage", usage: { inputTokens: 10, outputTokens: options.maxTokens, reasoningTokens: 0 } };
            yield { type: "finish", reason: { kind: "max-tokens" } };
          })();
        }
      }
      const text = system.includes('"memories"')
        ? JSON.stringify({ memories: [] })
        : system.includes('"interactions"')
        ? JSON.stringify({ interactions: [] })
        : JSON.stringify({ answer: "x", facts: [], consensus: [] });
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, truncatedThenOk, { from: 0, origin: "存储怎么选" });

  assert.ok(seenBudgets.length >= 2, "应该至少试了两次：" + seenBudgets.join(","));
  assert.ok(seenBudgets[1] > seenBudgets[0], `第二次预算要更大：${seenBudgets.join(" → ")}`);
});


/* ---------------- 覆盖闭环：有缺口就补一次（v1.8.1） ----------------
 *
 * 真机：三条记忆全来自同一个人，另一个人的反对意见整个没进记忆。
 * 现在发现缺口会自动补一次，并且**只补一次**——反复补只会烧模型调用。 */

test("首次提取漏掉反对意见 → 自动补一次，并写进记忆", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  let supplementCalls = 0;
  let memoryCalls = 0;
  const llm = {
    stream(options = {}) {
      const system = String(options.system || "");
      const isSupplement = system.includes("只补这些缺口");
      const isMemory = system.includes('"memories"');
      let text;
      if (isSupplement) {
        supplementCalls += 1;
        // 补上那条被漏掉的反对意见
        text = JSON.stringify({
          memories: [{
            kind: "claim",
            title: "多进程追加会写坏文件",
            content: "反对用 jsonl 多进程追加",
            claimedBy: "风险官",
            quote: "我反对，多进程追加会写坏文件",
            tags: ["storage"],
          }],
        });
      } else if (isMemory) {
        memoryCalls += 1;
        // 第一次故意什么都不提，但列出「必须记住的要点」触发覆盖检查
        text = JSON.stringify({
          memories: [],
          keyPoints: [{
            type: "objection", subject: "多进程追加会写坏文件",
            speaker: "风险官", quote: "我反对，多进程追加会写坏文件",
          }],
        });
      } else if (system.includes('"interactions"')) {
        text = JSON.stringify({ interactions: [] });
      } else {
        text = JSON.stringify({ answer: "x", facts: [], consensus: [] });
      }
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });

  assert.equal(memoryCalls, 1, "首次提取只调一次");
  assert.equal(supplementCalls, 1, "补充提取只调一次，不循环");
  assert.equal(room.memories.filter((item) => item.kind !== "open").length, 1, "补进来的记忆要落库");
  const added = room.memories.filter((item) => item.kind !== "open");
  assert.ok(added[0].title.includes("写坏"), added[0].title);
  assert.ok(room.memorySupplement, "要留下补充提取的痕迹");
});

test("首次提取已经覆盖时，不触发补充调用", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  let supplementCalls = 0;
  const llm = {
    stream(options = {}) {
      const system = String(options.system || "");
      if (system.includes("只补这些缺口")) supplementCalls += 1;
      let text;
      if (system.includes('"memories"')) {
        // 把那条反对意见完整记下来 → 没有缺口
        text = JSON.stringify({
          memories: [{
            kind: "claim",
            title: "多进程追加会写坏文件",
            content: "反对用 jsonl 多进程追加",
            claimedBy: "风险官",
            quote: "我反对，多进程追加会写坏文件",
          }],
        });
      } else if (system.includes('"interactions"')) {
        text = JSON.stringify({ interactions: [] });
      } else {
        text = JSON.stringify({ answer: "x", facts: [], consensus: [] });
      }
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.equal(supplementCalls, 0, "没缺口就别多调一次模型");
});


/* ---------------- 重试策略：推理吃满预算时降档，不翻倍（v1.10） ----------------
 *
 * 实测（2026-11-30 记忆任务）：
 *   budget 3000 → 推理 10902 字（正文 0，截断）
 *   budget 6000 → 推理 16120 字（正文 2523 字，截断）
 * 翻倍之后它想得更久——加预算是在喂它。对照实验里 budget 8000 反而自己就停了。
 *
 * 所以：推理明显多于正文 → 降一档推理，预算不变；
 *       正文写满、推理不多（内容真的放不下）→ 才翻倍。
 */

test("lowerEffort：逐级降档，到底返回 null", () => {
  // 阶梯：off < none < low < medium < high < xhigh < max
  assert.equal(lowerEffort("max"), "xhigh");
  assert.equal(lowerEffort("high"), "medium");
  assert.equal(lowerEffort("medium"), "low");
  assert.equal(lowerEffort("low"), "none");
  assert.equal(lowerEffort("none"), "off");
  assert.equal(lowerEffort("off"), null, "最弱档不能再降");
  assert.equal(lowerEffort(undefined), null);
});

test("lowerEffort：只按适配器声明的档位降（真机踩过 none 被拒）", () => {
  // gateway 适配器声明的是 off/low/medium/max，它**没有 none**——
  // 直接传 none 会被适配器拒掉（UNSUPPORTED_REASONING_EFFORT），白烧一次重试。
  const declared = ["off", "low", "medium", "max"];
  assert.equal(lowerEffort("medium", declared), "low", "跳过未声明的 none");
  assert.equal(lowerEffort("low", declared), "off", "low 往下是 off");
  assert.equal(lowerEffort("off", declared), null, "到声明的最弱档就停");
  assert.equal(lowerEffort("max", declared), "medium", "max 跳过未声明的 xhigh/high");
});

test("推理吃满预算 → 第二次降一档，预算不翻倍", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  const seen = [];
  const llm = {
    stream(options = {}) {
      const system = String(options.system || "");
      const isMemory = system.includes('"memories"');
      if (isMemory) {
        seen.push({ effort: options.reasoningEffort, maxTokens: options.maxTokens });
        // 第一次：推理吃掉全部预算，正文 0
        if (seen.length === 1) {
          return (async function* () {
            yield { type: "reasoning-delta", text: "想".repeat(6000) };
            yield { type: "usage", usage: { outputTokens: options.maxTokens, reasoningTokens: 0 } };
            yield { type: "finish", reason: { kind: "max-tokens" } };
          })();
        }
      }
      const text = isMemory
        ? JSON.stringify({ memories: [] })
        : system.includes('"interactions"')
        ? JSON.stringify({ interactions: [] })
        : JSON.stringify({ answer: "x", facts: [], consensus: [] });
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });

  assert.ok(seen.length >= 2, "应该重试了一次：" + JSON.stringify(seen));
  assert.equal(seen[1].maxTokens, seen[0].maxTokens, "预算不该翻倍");
  assert.notEqual(seen[1].effort, seen[0].effort, "推理档应该降了：" + JSON.stringify(seen));
  assert.equal(seen[1].effort, lowerEffort(seen[0].effort || "low"), "降且只降一档");
});

test("正文写满但推理不多 → 才翻倍预算", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  const seen = [];
  const llm = {
    stream(options = {}) {
      const system = String(options.system || "");
      const isMemory = system.includes('"memories"');
      if (isMemory) {
        seen.push({ effort: options.reasoningEffort, maxTokens: options.maxTokens });
        if (seen.length === 1) {
          return (async function* () {
            // 推理很短，正文写了一大堆但没写完
            yield { type: "reasoning-delta", text: "短".repeat(50) };
            yield { type: "text-delta", text: '{"issues":[],"memories":[{"kind":"claim","title":"半' };
            yield { type: "usage", usage: { outputTokens: options.maxTokens, reasoningTokens: 0 } };
            yield { type: "finish", reason: { kind: "max-tokens" } };
          })();
        }
      }
      const text = isMemory
        ? JSON.stringify({ memories: [] })
        : system.includes('"interactions"')
        ? JSON.stringify({ interactions: [] })
        : JSON.stringify({ answer: "x", facts: [], consensus: [] });
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });

  assert.ok(seen.length >= 2, "应该重试了一次");
  assert.ok(seen[1].maxTokens > seen[0].maxTokens, `预算应该翻倍：${seen.map((x) => x.maxTokens).join(" → ")}`);
});

test("记忆任务不靠加预算解决：仍用 RECORDER_BUDGET 起步", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  let firstMemoryBudget = null;
  const llm = {
    stream(options = {}) {
      const system = String(options.system || "");
      const isMemory = system.includes('"memories"');
      if (isMemory && firstMemoryBudget === null) firstMemoryBudget = options.maxTokens;
      const text = isMemory
        ? JSON.stringify({ memories: [] })
        : system.includes('"interactions"')
        ? JSON.stringify({ interactions: [] })
        : JSON.stringify({ answer: "x", facts: [], consensus: [] });
      return (async function* () {
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  await finalize.summarize(room, llm, { from: 0, origin: "存储怎么选" });
  assert.equal(firstMemoryBudget, RECORDER_BUDGET, "起步仍是 3000，不是 8000");
});


/* ---------------- 完整性标记（v1.10） ----------------
 *
 * 以前任务跑完就算成功——被拒收几条、覆盖检查还缺口，界面上看不出来，
 * 读者会以为这轮讨论已经被完整记住了。现在如实挂在 room.memoryIncomplete 上。 */

test("记忆任务失败 → 标记 incomplete，并写明原因", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: MARKDOWN,
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  assert.ok(room.memoryIncomplete, "失败必须标记 incomplete");
  assert.ok(
    room.memoryIncomplete.reasons.some((line) => line.includes("提取失败")),
    "原因里要写清失败：" + JSON.stringify(room.memoryIncomplete.reasons),
  );
});

test("记忆任务完整成功 → 不标记 incomplete", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    // 把讨论里的反对意见完整记下来 → 没有缺口
    memory: JSON.stringify({
      memories: [{
        kind: "claim", title: "多进程追加会写坏文件", content: "反对用 jsonl 多进程追加",
        claimedBy: "风险官", quote: "我反对，多进程追加会写坏文件",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  assert.equal(room.memoryIncomplete, null, "完整时不该挂标记：" + JSON.stringify(room.memoryIncomplete));
});

test("成功但覆盖检查仍有缺口 → 标记 incomplete", async () => {
  const room = buildRoom();
  const { finalize } = makeWorld(room);

  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      memories: [],
      keyPoints: [{
        type: "objection", subject: "多进程追加会写坏文件",
        speaker: "风险官", quote: "我反对，多进程追加会写坏文件",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "存储怎么选" });

  assert.ok(room.memoryIncomplete, "有缺口就要标记");
  assert.ok(
    room.memoryIncomplete.reasons.some((line) => line.includes("来源覆盖")),
    "原因里要标明覆盖缺口：" + JSON.stringify(room.memoryIncomplete.reasons),
  );
});

/* ---------------- Issue Registry：稳定 id 直引用（v1.33 真机回归） ----------------
 *
 * 真机事故：模型看到 brief 之后，会直接把 `iss-1` 写进记忆的 issueId（这是对的），
 * 但兜底分支把"未声明的名字"一律当新议题，于是造出了 `question: "iss-1"` 的节点。
 * 这里锁住：引用已存在的稳定 id 必须直接复用，注册表不能增长。
 */
test("记忆直接引用已有稳定议题 id 时，不新建节点", async () => {
  const room = buildRoom({ messages: [
    { id: "m1", memberId: "p1", name: "架构师", role: "architect", at: new Date().toISOString(), text: "上限定 200，业务上够用了。我建议 200" },
  ] });
  room.issueRegistry = [{
    issueId: "iss-1",
    question: "检索条数上限定多少",
    aliases: [],
    createdAt: "2026-12-02T00:00:00.000Z",
    lastSeenAt: "2026-12-02T00:00:00.000Z",
  }];
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "claim", issueId: "iss-1", title: "上限定 200", content: "上限定 200",
        claimedBy: "架构师", quote: "我建议 200",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "检索条数上限定多少" });

  assert.equal(room.issueRegistry.length, 1, "引用 iss-1 不该再造节点");
  assert.equal(room.issueRegistry[0].issueId, "iss-1");
  assert.ok(
    room.memories.some((item) => item.issueId === "iss-1"),
    "记忆要挂在已有的 iss-1 上，实际：" + JSON.stringify(room.memories),
  );
  assert.deepEqual(room.issueRelationProblems || [], [], "不该有降级记录");
});

test("记忆引用一个既没声明也不存在的议题名时，仍然给稳定 id 并显式记降级", async () => {
  const room = buildRoom({ messages: [
    { id: "m1", memberId: "p1", name: "架构师", role: "architect", at: new Date().toISOString(), text: "上限定 200，业务上够用了。我建议 200" },
  ] });
  room.issueRegistry = [];
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "claim", issueId: "某个没声明的议题", title: "上限定 200", content: "上限定 200",
        claimedBy: "架构师", quote: "我建议 200",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "检索条数上限定多少" });

  assert.equal(room.issueRegistry.length, 1, "记忆不能失去锚点");
  assert.ok(room.memories.some((item) => item.issueId), "记忆要挂在议题上");
  assert.ok(
    (room.issueRelationProblems || []).some((line) => line.startsWith("undeclared-issue:")),
    "降级要留痕：" + JSON.stringify(room.issueRelationProblems),
  );
});

/* ---------------- P0：Position ID 只能由 Registry 分配 ----------------
 *
 * 以前 finalize 有一条兜底：resolvePosition 返回 null 时用 positionIdOf() 造
 * `pos-<issue>-<key>`。那个 id 不在 positionRegistry 里 —— 记忆带着一个查不到方案的
 * positionId，属于悬空引用。
 *
 * 现在的规则：
 *   · fact / lesson / open —— 本来就不该有 Position：不分配、也不标记
 *   · claim / decision —— 解析成功才拿 id；失败则保留内容并标 positionUnresolved
 */

const positionRoom = (messages = []) => buildRoom({
  messages: [
    { id: "m1", memberId: "p1", name: "架构师", role: "architect", at: new Date().toISOString(), text: "窗口取值未定义，先按 200 条试" },
    ...messages,
  ],
});

test("P0：claim 解析不出 Position → 保留记忆、不设 positionId、标 unresolved", async () => {
  const room = positionRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "claim", issueId: "iss-1",
        title: "窗口取值未定义",           // 元陈述：无 identity，resolvePosition 会拒绝
        content: "窗口取值未定义", claimedBy: "架构师",
        quote: "窗口取值未定义",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "窗口取值未定义" });

  const claim = room.memories.find((item) => item.kind === "claim");
  assert.ok(claim, "记忆内容不能因为没挂上方案就被丢掉");
  assert.equal(claim.positionId, undefined, "不许用兜底字符串造一个注册表里没有的 Position");
  assert.equal(claim.positionUnresolved, true, "必须显式标记关联未解析");
  assert.ok(!(room.positionRegistry || []).some((entry) => entry.positionId === claim.positionId));
});

test("P0：fact 不分配 positionId，也不标 unresolved（它本来就不该有方案）", async () => {
  const room = positionRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "fact", title: "窗口默认 10000", content: "默认 10000",
        claimedBy: "架构师", quote: "窗口取值未定义", evidence: "配置文件",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "窗口取值未定义" });

  const fact = room.memories.find((item) => item.kind === "fact");
  assert.ok(fact, "事实要写进去");
  assert.equal(fact.positionId, undefined, "事实没有 Position");
  assert.equal(fact.positionUnresolved, undefined, "事实不该被打上 unresolved（那是 Position 才有的概念）");
});

test("P0：能解析出方案时，positionId 一定来自注册表", async () => {
  const room = positionRoom();
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "claim", issueId: "iss-1", title: "上限定 200 条", content: "上限定 200 条",
        claimedBy: "架构师", quote: "200 条",
        constraints: [{ subject: "单次检索条数上限", value: "200", unit: "条", speaker: "架构师", quote: "200 条" }],
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "窗口取值未定义" });

  const claim = room.memories.find((item) => item.kind === "claim");
  assert.ok(claim && claim.positionId, "应该拿到 Position");
  assert.ok(
    (room.positionRegistry || []).some((entry) => entry.positionId === claim.positionId),
    "positionId 必须真的在注册表里（不许是兜底造的）",
  );
  assert.equal(claim.positionUnresolved, undefined);
});

/* ---------------- P1：关系错误不再让整批记忆丢失 ----------------
 *
 * 真机（房间 02619cfb）上，议题关系违约让整个记忆任务抛错，**一条记忆都没写进去**。
 * 现在的顺序是：
 *   内容校验 → 合法记忆保存 → Issue ID 分配 → 关系解析（合法建立 / 非法标 unresolved）
 */

test("P1：议题关系非法时，记忆照常落库，只把关系标成 unresolved", async () => {
  const room = buildRoom({
    messages: [{
      id: "m1", memberId: "p1", name: "架构师", role: "architect",
      at: new Date().toISOString(), text: "我主张上限定 200 条，业务够用",
    }],
  });
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [{
        id: "检索上限", question: "单次检索条数上限定多少",
        relation: "same_issue", matches: "iss-99",     // 指向一个不存在的议题
      }],
      memories: [{
        kind: "claim", issueId: "检索上限", title: "上限定 200 条", content: "上限定 200 条",
        claimedBy: "架构师", quote: "上限定 200 条",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "上限定 200 条" });

  assert.equal(room.jobs.memory.status, JOB_STATUS.SUCCEEDED, "关系错了不许让整轮失败");
  assert.ok(room.memories.length > 0, "记忆必须写进去");

  const issue = (room.issueRegistry || [])[0];
  assert.ok(issue, "议题仍然要分配稳定 id");
  assert.equal(issue.relationUnresolved, true, "非法关系要显式标记，不能静默当 new_issue");
  assert.match(issue.relationError, /matches-unknown/);

  const claim = room.memories.find((item) => item.kind === "claim");
  assert.equal(claim.issueId, issue.issueId, "记忆要挂在真实节点上（不许悬空引用）");
  assert.ok(Array.isArray(room.issueRelationProblems) && room.issueRelationProblems.length > 0, "warning 要留在房间上");
});

test("P4.3b：被准入校验丢弃的记忆，不许留下孤儿 Position", async () => {
  const room = buildRoom({
    messages: [{
      id: "m1", memberId: "p1", name: "架构师", role: "architect",
      at: new Date().toISOString(), text: "我主张上限定 200 条",
    }],
  });
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "claim", issueId: "iss-1", title: "上限定 200 条", content: "上限定 200 条",
        claimedBy: "",                     // 缺归因 → 准入会拒
        quote: "上限定 200 条",
        constraints: [{ subject: "单次检索条数上限", value: "200", unit: "条" }],
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "上限定 200 条" });

  assert.equal(room.memories.filter((item) => item.kind === "claim").length, 0, "缺归因的主张不该进库");
  assert.equal((room.positionRegistry || []).length, 0,
    "记忆被丢弃了，它创建的 Position 也不许留下（真机上出过 pos-2/pos-3 孤儿）");
});

/* ---------------- P2：每一条记忆都要能追溯回具体消息 ----------------
 *
 * 真机 9 条记忆 0 条 sourceMessageId——内容无法回到原话。
 * 现在是确定性反查：谁说的只在谁的消息里找，quote 逐字命中优先。
 */

test("P2：claim 能追溯到说出这句话的那条消息", async () => {
  const room = buildRoom({
    messages: [{
      id: "m1", memberId: "p1", name: "架构师", role: "architect",
      at: new Date().toISOString(), text: "我主张上限定 200 条，业务够用",
    }],
  });
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "claim", issueId: "iss-1", title: "上限定 200 条", content: "上限定 200 条",
        claimedBy: "架构师", quote: "上限定 200 条",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "上限定 200 条" });

  const claim = room.memories.find((item) => item.kind === "claim");
  assert.deepEqual(claim.sourceMessageIds, ["m1"], "必须指向那条消息");
  assert.equal(claim.sourceUnresolved, undefined);
});

test("P2：对不上原话的条目承认追溯不到，不编造 id", async () => {
  const room = buildRoom({
    messages: [{
      id: "m1", memberId: "p1", name: "架构师", role: "architect",
      at: new Date().toISOString(), text: "我主张上限定 200 条，业务够用",
    }],
  });
  const { finalize } = makeWorld(room);
  await finalize.summarize(room, scriptedLlm({
    conclusion: VERDICT_JSON,
    memory: JSON.stringify({
      issues: [],
      memories: [{
        kind: "fact", title: "ES 默认窗口 10000", content: "ES 的默认窗口是 10000",
        claimedBy: "架构师", quote: "", evidence: "官方文档",
      }],
    }),
    relation: JSON.stringify({ interactions: [] }),
  }), { from: 0, origin: "上限定 200 条" });

  const fact = room.memories.find((item) => item.kind === "fact");
  assert.ok(fact, "事实要落库");
  assert.equal(fact.sourceMessageIds, undefined, "对不上就不给 id");
  assert.equal(fact.sourceUnresolved, true, "要显式承认追溯不到");
});
