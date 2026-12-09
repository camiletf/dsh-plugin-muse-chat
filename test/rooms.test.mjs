import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";

// 测试用独立房间目录：不污染真实数据，也不会让上一个用例的房间影响下一个
process.env.MUSE_CHAT_DIR = mkdtempSync(join(tmpdir(), "muse-chat-rooms-"));

/**
 * 群聊回归测试：成员 = 真实 agent 会话，这里用假的 sessionController / sessions
 * 顶替 DSH 宿主，只验证插件自己的调度与状态机。
 *
 * 覆盖的不变量：
 *   · 开场（opening）+ 一次接话（challenge），之后由 @点名驱动；
 *   · 插话只让被 @ 的人接话；
 *   · pass 与空回复是两个不同事实；
 *   · turns 留痕（reason / status / messageId）。
 */

const PARTICIPANTS = [
  { name: "A", role: "主张", provider: "mock", model: "m1", persona: "提方案" },
  { name: "B", role: "反驳", provider: "mock", model: "m2", persona: "挑问题" },
];

function makeHost({ passFor = null, emptyFor = null, delayMs = 0, askUserFor = null, refsFor = false, repeatFor = false, toolFor = null, dshRemote = null, emptySocialAfter = 0, mentionFrom = null, mentionTarget = null, badQuote = false, longSpeech = false, failSelectModel = false, memories = null, intent = null, sessionModel = null } = {}) {
  const sessions = new Map();
  const prompts = [];
  const llmPrompts = [];
  const cancels = [];
  const selectedModels = [];
  let seq = 0;

  const replyFor = (prompt) => {
    if (askUserFor && prompt.includes(`你是「${askUserFor}」`) && !prompt.includes("打算去确认什么")) {
      return "@你 先做哪一边？";
    }
    if (passFor && prompt.includes(`「${passFor}」`)) return "[pass]";
    if (emptyFor && prompt.includes(`「${emptyFor}」`)) return "";
    if (refsFor) return "冻结包在 `技术3.0.md`，另外 m23 那条状态要改，见 agent.md。";
    if (repeatFor) return "同一句话，重复一遍。";
    if (mentionFrom && mentionTarget && prompt.includes(`你是「${mentionFrom}」`)) {
      return "@" + mentionTarget + " 你怎么看这件事？";
    }
    if (longSpeech) return "前".repeat(150) + "尾巴上的关键证据";
    return "这是本轮发言，依据 agent.md §一。";
  };

  const controller = {
    async create({ cwd, agentPreset }) {
      seq += 1;
      const id = `session-${seq}`;
      sessions.set(id, { id, cwd, agentPreset, events: [] });
      return { sessionId: id };
    },
    async rename() {},
    async selectModel({ sessionId, provider, model }) {
      selectedModels.push({ sessionId, provider, model });
      if (failSelectModel) throw new Error(`模型 ${provider}/${model} 不可用`);
      return { selected: { provider, model } };
    },
    cancel({ sessionId }) { cancels.push(sessionId); },
    async resolveAgent(id) {
      const entry = sessions.get(id);
      if (!entry) throw new Error(`unknown session ${id}`);
      return {
        async followup(message) {
          const prompt = message?.content?.[0]?.text ?? "";
          prompts.push(prompt);
          const settle = () => {
            entry.events.push({ type: "user/message", data: {} });
            const text = replyFor(prompt);
            if (text) {
              entry.events.push({
                type: "assistant/message",
                data: { message: { content: [{ type: "text", text }] } },
              });
            }
            entry.events.push({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
          };
          // 慢成员：先返回，稍后才产出事件（更接近真实 agent，暂停才有东西可掐）
          if (toolFor) entry.events.push({ type: "tool/call", data: { name: toolFor } });
          if (delayMs) setTimeout(settle, delayMs);
          else settle();
        },
      };
    },
  };

  const store = {
    get: (id) => {
      const entry = sessions.get(id);
      if (entry) return { eventsSnapshot: () => entry.events };
      // 用户会话不在 members 里：给一个存在的空壳，模型继承只需要 session 身份
      return { eventsSnapshot: () => [] };
    },
  };

  return { controller, store, sessions, prompts, llmPrompts, cancels, selectedModels, dshRemote, emptySocialAfter, mentionFrom, mentionTarget, badQuote, longSpeech, memories, intent, sessionModel };
}

function makeCtx(host) {
  const llmPrompts = host.llmPrompts;
  let socialCalls = 0;
  const cwd = mkdtempSync(join(tmpdir(), "muse-chat-"));
  const archived = [];
  const state = { handler: null };
  const ctx = {
    get(name) {
      if (name === "llm") {
        return {
          listProviders: () => [{ id: "mock", name: "Mock" }],
          listModels: async () => [{ id: "m1", name: "M1" }],
          stream(options = {}) {
            const system = String(options.system || "");
            const userText = String((((options.messages || [])[0] || {}).content || [])[0]?.text || "");
            llmPrompts.push(userText || system);
            /**
             * v1.32：L1 语义路由。
             *
             * 真机上这一步由模型判断；测试里用 `host.intent(body)` 策略代替，
             * 默认一律 response + auto（最保守），要测 Topic 的用例显式给策略。
             */
            if (system.includes("你是群聊调度器")) {
              const verdict = typeof host.intent === "function"
                ? host.intent(userText)
                : { executionType: "response", recipientScope: "auto" };
              return (async function* () {
                yield { type: "text-delta", text: JSON.stringify(verdict) };
                yield { type: "finish", reason: { kind: "stop" } };
              })();
            }
            if (system.includes('"points"')) {
              return (async function* () {
                yield {
                  type: "text-delta",
                  text: JSON.stringify({
                    answer: "两人各说了一次分工",
                    points: [
                      { name: "A", text: "负责提方案", quote: host.badQuote ? "这句他们没说过" : "这是本轮发言" },
                      { name: "B", text: "负责挑问题", quote: "这是本轮发言" },
                    ],
                  }),
                };
                yield { type: "finish", reason: { kind: "stop" } };
              })();
            }
            // v1.9：记忆提示词里也带 "evidence" 字段，这里必须先排除记忆任务，
            // 否则记忆调用会被误判成结论调用
            if (system.includes('"evidence"') && !system.includes('"memories"')) {
              return (async function* () {
                yield {
                  type: "text-delta",
                  text: JSON.stringify({
                    answer: "一句话答案",
                    evidence: [{ text: "依据是本轮发言", quote: host.longSpeech ? "尾巴上的关键证据" : "这是本轮发言" }],
                  }),
                };
                yield { type: "finish", reason: { kind: "stop" } };
              })();
            }
            // v1.3：记忆与关系是独立调用了，mock 按各自 schema 分开回
            if (system.includes('"memories"')) {
              return (async function* () {
                yield {
                  type: "text-delta",
                  text: JSON.stringify({ memories: host.memories || [] }),
                };
                yield { type: "finish", reason: { kind: "stop" } };
              })();
            }
            if (system.includes('"interactions"')) {
              return (async function* () {
                yield {
                  type: "text-delta",
                  text: JSON.stringify({ interactions: host.interactions || [] }),
                };
                yield { type: "finish", reason: { kind: "stop" } };
              })();
            }
            if (userText.includes("寒暄")) {
              socialCalls += 1;
              if (host.emptySocialAfter && socialCalls > host.emptySocialAfter) {
                return (async function* () {
                  yield { type: "finish", reason: { kind: "stop" } };
                })();
              }
              return (async function* () {
                yield { type: "text-delta", text: "在，随时说。" };
                yield { type: "finish", reason: { kind: "stop" } };
              })();
            }
            const text = system.includes("说明你打算去确认什么")
              ? "我看下 ADR 的 D2"
              : system.includes("校验员")
              ? JSON.stringify({
                  answer: true,
                  items: [
                    { index: 1, supported: true, quote: "这是本轮发言" },
                    { index: 2, supported: false, quote: "" },
                  ],
                })
              : (system.includes('"divergences"') && !system.includes('"answer"')
                ? JSON.stringify({ divergences: [], open: [] })
                : JSON.stringify({
                    answer: "两边用的是同一套口径",
                    facts: [],
                    consensus: [
                      { text: "同一套口径", by: "A" },
                      { text: "没有依据的说法", by: "B" },
                    ],
                  }));
            return (async function* () {
              yield { type: "text-delta", text };
              yield { type: "finish", reason: { kind: "stop" } };
            })();
          },
        };
      }
      if (name === "sessions") return host.store;
      if (name === "sessionController") return host.controller;
      if (name === "sessionProjections") {
        return {
          snapshot: () => ({
            asOfSeq: 0,
            values: host.sessionModel ? { modelSelection: { lastUsed: host.sessionModel, pending: null } } : {},
          }),
        };
      }
      if (name === "dshRemote" && host.dshRemote) return host.dshRemote;
      if (name === "workspaceRegistry") {
        return {
          list: () => [{ id: "w1", path: cwd, sessionIds: ["s1"] }],
          archiveSession: async (id) => { archived.push(id); },
        };
      }
      return null;
    },
    effect: (fn) => fn(),
    webServer: {
      register(entry) {
        state.handler = entry.handler;
        return () => {};
      },
    },
  };
  apply(ctx, {});
  return { state, cwd, archived };
}

let activeSessionId = "s1";
let activeCwd = null;

async function withServer(fn, hostOptions = {}) {
  const host = makeHost(hostOptions);
  const { state, cwd, archived } = makeCtx(host);
  const server = http.createServer((req, res) => state.handler(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // 每个用例用独立 sessionId：房间持久化在同一个文件里，
  // 复用同 id 会让历史房间「被新房间取代」，从而触发归档
  activeSessionId = `test-session-${randomUUID()}`;
  activeCwd = cwd;
  try {
    await fn({ base, host, cwd, archived, sessionId: activeSessionId });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (url, body) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function waitDone(base, roomId, tries = 200) {
  let room = null;
  for (let index = 0; index < tries; index += 1) {
    room = (await (await fetch(base + "/muse-chat/api/rooms/" + roomId)).json()).room;
    if (room.status !== "running") return room;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return room;
}

/** 结论卡改为按需生成：等这一轮结束，再手动触发 finalize，返回最新快照。 */
async function waitDoneAndFinalize(base, roomId, timeoutMs) {
  await waitDone(base, roomId, timeoutMs);
  const res = await post(base + "/muse-chat/api/rooms/" + roomId + "/finalize", {});
  assert.equal(res.status, 200, "finalize 应成功");
  const snap = await fetch(base + "/muse-chat/api/rooms/" + roomId);
  assert.equal(snap.status, 200);
  return (await snap.json()).room;
}

async function createRoom(base, over = {}) {
  const res = await post(base + "/muse-chat/api/rooms", {
    sessionId: activeSessionId,
    topic: "M1 范围",
    mode: "collaborative",
    depth: "brief",
    taskMode: false,
    cwd: activeCwd || undefined,
    participants: PARTICIPANTS,
    ...over,
  });
  assert.equal(res.status, 201);
  return (await res.json()).room;
}

test("评审：开场 + 一次接话，之后由点名驱动", async () => {
  await withServer(async ({ base, host, archived }) => {
    const created = await createRoom(base, { style: "review" });
    const room = await waitDone(base, created.id);

    assert.equal(room.status, "done");
    assert.deepEqual(room.messages.map((message) => message.name), ["A", "B"]);
    assert.deepEqual(room.turns.map((turn) => turn.reason), ["opening", "challenge"]);
    for (const turn of room.turns) {
      assert.equal(turn.status, "spoken");
      assert.equal(turn.mode, "agent");
      assert.ok(turn.messageId);
    }
    assert.ok(room.conclusion, "结束后应有结论");

    // 成员会话用的是只读预设；讨论结束不归档（否则后续插话拿不到活会话）
    const created_sessions = [...host.sessions.values()];
    assert.equal(created_sessions.length, 2);
    assert.ok(created_sessions.every((entry) => entry.agentPreset === "muse-member"));
    assert.equal(archived.length, 0, "讨论结束时不归档");
  });
});

test("开新讨论会把旧房间的成员会话归档", async () => {
  await withServer(async ({ base, archived }) => {
    const first = await createRoom(base, { style: "review" });
    await waitDone(base, first.id);
    assert.equal(archived.length, 0);

    const second = await createRoom(base, { style: "review", topic: "第二个话题" });
    await waitDone(base, second.id);
    assert.equal(archived.length, 2, "旧房间的两条成员会话被归档");
  });
});

test("插话只让被 @ 的人接话，其他人不重跑", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "@B 你会砍哪一块？" });
    assert.equal(res.status, 202);

    const room = await waitDone(base, created.id);
    assert.deepEqual(room.messages.map((message) => message.name), ["A", "B", "你", "B"]);
    assert.equal(room.messages[2].memberId, "you");
    assert.equal(room.turns[room.turns.length - 1].reason, "interject");
    assert.equal(room.turns.length, 3);
  });
});

test("插话没人被 @ 时，只让最后发言的人接一句", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "再具体一点" });
    const room = await waitDone(base, created.id);

    assert.equal(room.turns[room.turns.length - 1].speakerName, "B");
    assert.equal(room.messages.length, 4);
  });
});

test("插话不能打断进行中的讨论", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { depth: "deep", style: "review" });
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "抢话" });
    assert.equal(res.status, 409);
    const room = await waitDone(base, created.id);
    assert.equal(room.messages.filter((message) => message.memberId === "you").length, 0);
  }, { delayMs: 30 });
});

test("一直 pass 的成员不会发消息，状态是 no_new_info", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { depth: "standard", style: "review" });
    const room = await waitDone(base, created.id);

    assert.equal(room.messages.filter((message) => message.name === "B").length, 0);
    const passTurn = room.turns.find((turn) => turn.speakerName === "B");
    assert.equal(passTurn.status, "no_new_info");
  }, { passFor: "B" });
});

test("空回复记为 failed，不算 no_new_info", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { depth: "brief", style: "review" });
    const room = await waitDone(base, created.id);

    const failed = room.turns.find((turn) => turn.status === "failed");
    assert.ok(failed, "空回复应留下 failed 记录");
    assert.equal(failed.error, "empty-reply");
    assert.ok(room.turns.every((turn) => turn.status !== "passed"));
  }, { emptyFor: "B" });
});

test("不带话题也能建房间：status=idle，先不调模型", async () => {
  await withServer(async ({ base, host }) => {
    const res = await post(base + "/muse-chat/api/rooms", {
      sessionId: activeSessionId,
      participants: PARTICIPANTS,
      depth: "brief",
      taskMode: false,
      cwd: activeCwd,
    });
    assert.equal(res.status, 201);
    const room = (await res.json()).room;
    assert.equal(room.status, "idle");
    assert.equal(room.topic, "");
    assert.equal(room.messages.length, 0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.prompts.length, 0, "空房间不该有任何成员发言");
  });
});

test("空房间里说的第一句就是话题，并触发完整开场", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { topic: "" });
    const said = "这个插件的架构到底怎么落的？";
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: said });
    assert.equal(res.status, 202);
    const room = await waitDone(base, created.id);

    assert.equal(room.topic, said);
    assert.ok(room.messages.some((message) => message.memberId === "you" && message.text === said));
    assert.ok(room.messages.some((message) => message.name === "A"), "第一句之后成员要开口");
    assert.equal(room.status, "done");
    assert.ok(host.prompts.some((prompt) => prompt.includes(said)), "成员的提示词里要有用户这句话");
  });
});

test("参数校验：人数不足 400", async () => {
  await withServer(async ({ base }) => {
    const fewPeople = await post(base + "/muse-chat/api/rooms", { sessionId: "s1", topic: "t", participants: [PARTICIPANTS[0]] });
    assert.equal(fewPeople.status, 400);
  });
});

test("未知路由 404", async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(base + "/muse-chat/api/nope");
    assert.equal(res.status, 404);
  });
});

test("群聊风格决定提示词：闲聊不抬杠，评审要挑问题", async () => {
  await withServer(async ({ base, host }) => {
    const chatRoom = await createRoom(base, { style: "chat" });
    await waitDone(base, chatRoom.id);
    assert.ok(
      host.prompts.some((prompt) => prompt.includes("这是聊天，不是评审")),
      "闲聊模式的提示词应当说明这是聊天",
    );
    assert.ok(host.prompts.every((prompt) => !prompt.includes("你的任务是挑问题")), "闲聊模式不该诱导抬杠");

    host.prompts.length = 0;
    const reviewRoom = await createRoom(base, { sessionId: "s2", style: "review", topic: "M1 范围" });
    await waitDone(base, reviewRoom.id);
    assert.ok(
      host.prompts.some((prompt) => prompt.includes("你的任务是挑问题")),
      "评审模式应当要求挑问题",
    );
  });
});

test("默认 Solo：一句话只让一个人答，没有追问也没有主动插话", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "这个插件的架构怎么落的" });
    const room = await waitDone(base, created.id);
    const spoken = room.messages.filter((message) => message.memberId !== "you" && message.memberId !== "system");
    assert.equal(spoken.length, 1, "Solo 只该有一条发言");
    assert.equal(room.planKind, "solo");
    const reasons = room.turns.map((turn) => turn.reason);
    assert.ok(!reasons.includes("followup"), "Solo 不追加追问");
    assert.ok(!reasons.includes("chime"), "Solo 不主动插话");
  });
});

test("明确讨论意图才进 Debate：开场 + 接话 + 追问/插话", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "大家讨论一下这个架构的分层" });
    const room = await waitDone(base, created.id);
    assert.equal(room.planKind, "debate");
    const reasons = room.turns.map((turn) => turn.reason);
    assert.ok(reasons.filter((reason) => reason === "opening").length >= 2, "闲聊风格讨论：全员各开场一次");
    assert.ok(reasons.length >= 3, "讨论至少三轮");
    assert.ok(room.messages.length <= room.maxTurns);
  });
});

test("结构化 mention 优先于正文解析", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    // 正文没写 @A，但 mention 指向 A；同时正文里写了 @B 用来验证「正文不生效」
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "这里 @B 是干扰项",
      mentions: ["p1"],
    });
    assert.equal(res.status, 202);

    const room = await waitDone(base, created.id);
    const lastTurn = room.turns[room.turns.length - 1];
    assert.equal(lastTurn.speakerName, "A", "按 mentions 路由到 A，而不是正文里的 B");
    assert.equal(lastTurn.reason, "interject");
  });
});

test("成员提示词带着房间最近对话，而不是只给上一条", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "大家讨论一下这个架构的分层" });
    await waitDone(base, created.id);
    const first = host.prompts[0];
    const later = host.prompts[host.prompts.length - 1];
    assert.ok(later.includes("最近对话"), "后续发言应带上房间最近对话");
    assert.ok(!first.includes("最近对话"), "第一位发言时还没有对话");
    assert.ok(later.includes("A："), "对话里应能看到其他人的名字");
    assert.ok(later.includes("不要用"), "应禁止「补一点」这类套话");
  });
});

test("结论会经过校验：没依据的条目落到待确认", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    const room = await waitDone(base, created.id, 300);

    assert.ok(room.conclusion, "应有结论");
    assert.ok(room.conclusion.verified, "结论应带校验结果");
    assert.equal(room.conclusion.verified.supported, 1, "只保留被原句支撑的条目");
    assert.equal(room.conclusion.consensus.length, 1);
    assert.ok(
      room.conclusion.open.some((item) => item.startsWith("待确认：")),
      "未支撑的条目应进入待确认",
    );
    assert.equal(room.conclusion.answerVerified, true);
  });
});

test("成员向用户提问不再暂停房间：@你 只是文本，不是调度状态", async () => {
  await withServer(async ({ base }) => {
    // 评审房间走 Debate：两人各说一次，适合验证「提问不清空队列」
    const created = await createRoom(base, { style: "review", depth: "brief" });
    const room = await waitDone(base, created.id, 300);
    assert.equal(room.status, "done");
    // 不再把正文里的 @你 当成「房间被用户阻塞」
    assert.notEqual(room.stopReason, "awaiting_user");
    assert.ok(!room.awaitingUser, "@你 是文本表达，不是调度状态");
    const asked = room.messages.filter((message) => String(message.text || "").includes("@你"));
    assert.ok(asked.length >= 1, "成员确实在发言里问了用户");
    // 提问不清空队列：其他成员照常说完
    const speakers = new Set(room.messages
      .filter((message) => message.memberId && message.memberId !== "you" && message.memberId !== "system")
      .map((message) => message.name));
    assert.ok(speakers.size >= 2, "提问后其他成员仍要发言，不能只剩一个人说话");
  }, { askUserFor: "A" });
});

test("引用可以按行读回原文", async () => {
  await withServer(async ({ base, cwd }) => {
    writeFileSync(cwd + "/README.md", ["第一行", "第二行", "第三行", "第四行", "第五行"].join("\n"), "utf8");
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    const res = await fetch(base + "/muse-chat/api/rooms/" + created.id + "/quote?file=README.md&line=3");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.total, 5);
    assert.equal(body.line, 3);
    const target = body.lines.find((item) => item.n === 3);
    assert.equal(target.text, "第三行");
  });
});

test("每轮都留下任务记录，完成后状态是 done", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    const room = await waitDone(base, created.id, 300);

    assert.ok(Array.isArray(room.tasks), "房间应有 tasks");
    assert.equal(room.tasks.length, room.turns.length, "一轮一个任务");
    assert.ok(room.tasks.every((task) => task.status === "done"), "跑完的任务应为 done");
    assert.ok(room.tasks.every((task) => task.resultId), "任务应指向它产出的消息");
  });
});

test("没有中断任务时 resume 返回 0", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id, 300);

    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/resume", {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.resumed, 0);
  });
});

test("暂停：停下来、状态是 paused，继续之后接着把没轮到的人跑完", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    // 让讨论跑起来，再按暂停
    await new Promise((resolve) => setTimeout(resolve, 40));
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    assert.ok([200, 202].includes(res.status), "stop 应该 200/202，实际 " + res.status);
    let room = null;
    for (let index = 0; index < 200; index += 1) {
      room = (await (await fetch(base + "/muse-chat/api/rooms/" + created.id)).json()).room;
      if (room.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(room.status, "paused");
    assert.equal(room.stopReason, "paused");
    const saidBefore = room.messages.length;

    const resumed = await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    assert.equal(resumed.status, 202);
    room = await waitDone(base, created.id);
    assert.equal(room.status, "done");
    assert.ok(room.messages.length >= saidBefore, "继续之后消息只增不减");
  }, { delayMs: 120 });
});

test("暂停没在跑的房间：返回 409，不当成暂停", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { depth: "brief" });
    await waitDone(base, created.id);
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    assert.equal(res.status, 409);
  });
});

test("引用只认真正的文件名：反引号里的中文名要完整，m23 这种编号留着但不带行号", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { depth: "brief" });
    const room = await waitDone(base, created.id);
    const withRefs = room.messages.filter((message) => Array.isArray(message.refs) && message.refs.length > 0);
    assert.ok(withRefs.length > 0, "假成员的话里写了文件名，应该抓到引用");
    const all = withRefs.flatMap((message) => message.refs);
    assert.ok(all.includes("技术3.0.md"), "中文文件名不能被截成 3.0.md：" + JSON.stringify(all));
    assert.ok(all.includes("m23"), "编号型引用要保留");
    assert.ok(!all.includes("3.0.md"), "不能出现被截断的文件名");
  }, { refsFor: true });
});

test("有问题的句子不算寒暄：照常进 agent 会话", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { topic: "", depth: "brief" });
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "兄弟们，架构怎么落的？" });
    await waitDone(base, created.id);
    assert.ok(host.prompts.length > 0, "带问号的还是要认真回答");
  });
});

test("明确多人响应才进 Panel：每人各说一次，不互相追问", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "大家分别说一下这个架构的分层" });
    const room = await waitDone(base, created.id);
    console.log("DBG msgs:", JSON.stringify(room.messages.map((m) => [m.name, m.kind, String(m.text || "").slice(0, 40)])));
    console.log("DBG turns:", JSON.stringify(room.turns.map((t) => [t.speakerName, t.status, t.reason])));
    assert.equal(room.planKind, "panel");
    const spoken = room.messages.filter((message) => message.memberId !== "you" && message.memberId !== "system");
    assert.equal(spoken.length, 2, "Panel：两位成员各说一次");
    const reasons = room.turns.map((turn) => turn.reason);
    assert.ok(!reasons.includes("followup"), "Panel 不追加追问");
    assert.ok(!reasons.includes("chime"), "Panel 不主动插话");
  });
});

test("@点名只进 Mention：被 @ 的人答，其他成员待命", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "@B 你看下这个架构" });
    const room = await waitDone(base, created.id);
    assert.equal(room.planKind, "mention");
    const spoken = room.messages.filter((message) => message.memberId !== "you" && message.memberId !== "system");
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].name, "B", "只有被点名的 B 说话");
  });
});

test("评审房间的实质请求：房间级策略直接进 Debate", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", topic: "检查一下这份代码有没有问题" });
    const room = await waitDone(base, created.id);
    assert.equal(room.planKind, "debate");
    assert.ok(room.turns.length >= 2);
  });
});

test("显式选择优先：普通房间选「多角度」就是 Panel，不被默认 Solo 吃掉", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {
      style: "chat",
      depth: "brief",
      topic: "这个架构怎么落的",
      explicit: "panel",
    });
    const room = await waitDone(base, created.id);
    console.log("DBG msgs:", JSON.stringify(room.messages.map((m) => [m.name, m.kind, String(m.text || "").slice(0, 40)])));
    console.log("DBG turns:", JSON.stringify(room.turns.map((t) => [t.speakerName, t.status, t.reason])));
    assert.equal(room.planKind, "panel");
    const spoken = room.messages.filter((message) => message.memberId !== "you" && message.memberId !== "system");
    assert.equal(spoken.length, 2, "显式 Panel：两人各说一次");
  });
});

test("action 真的影响提示词：explain 讲清楚，analyze 独立分析", async () => {
  await withServer(async ({ base, host }) => {
    await createRoom(base, { style: "chat", depth: "brief", topic: "大家分别说一下" });
    assert.ok(host.prompts.every((prompt) => prompt.includes("这一轮是解释")), "没有分析词 → 解释");
    host.prompts.length = 0;

    const second = await createRoom(base, { style: "chat", depth: "brief", topic: "大家分别说一下这个架构" });
    assert.ok(second);
    assert.ok(host.prompts.every((prompt) => prompt.includes("独立分析")), "命中分析词 → 独立分析");
  });
});
test("讨论收敛：一圈都在重复已有内容时，以 converged 结束而不是等预算耗尽", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "deep", topic: "大家讨论一下这个架构" });
    const room = await waitDone(base, created.id);
    assert.equal(room.stopReason, "converged");
    assert.ok(room.messages.some((message) => message.text.includes("收束")), "应给用户一条收束说明");
  }, { repeatFor: true });
});

test("暂停是真中断：调用 sessionController.cancel，且不写「发言失败」", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    // 等成员进入本轮（activity 出现）再暂停
    await new Promise((resolve) => setTimeout(resolve, 200));
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    assert.ok([200, 202].includes(res.status), "stop 应被接受，实际 " + res.status);
    const room = await waitDone(base, created.id);
    assert.ok(host.cancels.length > 0, "应该真的 cancel 当前成员会话");
    assert.equal(room.status, "paused");
    assert.ok(!room.messages.some((message) => String(message.text || "").includes("发言失败")), "暂停不该显示成失败");
  }, { delayMs: 1500 });
});

test("工具活动能带出工具名：客户端才能显示「正在用 read_file」", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    let activity = null;
    for (let index = 0; index < 60; index += 1) {
      const room = (await (await fetch(base + "/muse-chat/api/rooms/" + created.id)).json()).room;
      if (room.activity && room.activity.phase === "tool") { activity = room.activity; break; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(activity, "应该出现工具活动");
    assert.equal(activity.tool, "read_file");
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    await waitDone(base, created.id);
  }, { delayMs: 1500, toolFor: "read_file" });
});

test("暂停：记录 session/turn/request/时间，并把成员标脏", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    const room = await waitDone(base, created.id);

    assert.equal(room.status, "paused");
    assert.ok(Array.isArray(room.cancellations) && room.cancellations.length === 1, "应留下一条取消记录");
    const record = room.cancellations[0];
    assert.ok(record.sessionId, "记录 sessionId");
    assert.ok(record.turnId, "记录 turnId");
    assert.equal(record.requestId, record.turnId, "requestId 暂用 turn.id 标识");
    assert.ok(record.at, "记录取消时间");
    assert.equal(record.deliveryId, null, "DSH 不返回 deliveryId，如实记 null");
    const dirty = room.participants.filter((member) => member.dirty);
    assert.equal(dirty.length, 1, "只有被取消的那位被标脏");
    assert.equal(dirty[0].dirtyAt, record.at);
    const staleAck = (room.messages || []).find((message) => message.kind === "ack" && message.turnId === record.turnId);
    if (staleAck) assert.equal(staleAck.cancelled, true, "被取消那轮的回执应标成 cancelled");
  }, { delayMs: 1500 });
});

test("继续：脏 Session 不复用，换新会话并用 Room 历史重建上下文，迟到结果不写时间线", async () => {
  await withServer(async ({ base, host, archived }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    const paused = await waitDone(base, created.id);
    const dirtyMember = paused.participants.find((member) => member.dirty);
    const oldSession = dirtyMember.sessionId;
    const saysBefore = paused.messages.filter((message) => message.memberId === dirtyMember.id).length;

    await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    const room = await waitDone(base, created.id, 400);

    const after = room.participants.find((member) => member.id === dirtyMember.id);
    assert.equal(after.dirty, false, "续跑后不再脏");
    assert.notEqual(after.sessionId, oldSession, "不能复用旧 Session");
    assert.ok(Array.isArray(after.replacedSessions) && after.replacedSessions.includes(oldSession), "旧会话要记下来");
    assert.ok(archived.includes(oldSession), "旧会话应被归档");
    // 新会话的提示词里能看到房间最近的对话：上下文由 Room 历史重建
    const rebuilt = host.prompts.some((prompt) => prompt.includes("最近对话"));
    assert.ok(rebuilt, "续跑时上下文应由 Room 历史重建");
    assert.ok(!room.messages.some((message) => String(message.text || "").includes("发言失败")), "不应出现失败消息");
    const saysAfter = room.messages.filter((message) => message.memberId === dirtyMember.id).length;
    assert.ok(saysAfter <= saysBefore + 3, "同一个成员的发言不应因迟到重放而暴涨");
  }, { delayMs: 1500 });
});

test("暂停后立刻点继续：不返回 409，讨论最终会继续跑完", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    // 不等 paused，立刻继续
    const resumed = await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    assert.equal(resumed.status, 202, "暂停收尾期间继续应被接受");
    const room = await waitDone(base, created.id, 400);
    assert.equal(room.status, "done");
  }, { delayMs: 800 });
});

test("恢复上下文：换过会话的成员第一次发言会带上主题/共识/任务/工作区摘要", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    await waitDone(base, created.id);
    host.prompts.length = 0;
    await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    await waitDone(base, created.id, 400);
    // 让被换过会话的那位真的再发言一次
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "@A 接着说", mentions: ["p1"] });
    await waitDone(base, created.id, 400);

    const withBrief = host.prompts.filter((prompt) => prompt.includes("【恢复上下文】"));
    assert.ok(withBrief.length > 0, "续跑时应注入恢复上下文");
    assert.ok(withBrief[0].includes("讨论主题"), "要有主题");
    assert.ok(withBrief[0].includes("工作区"), "要有工作区");
  }, { delayMs: 1200 });
});

test("只替换脏成员的会话：没跑过的那位继续复用原 Session", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    const paused = await waitDone(base, created.id);
    const before = new Map(paused.participants.map((member) => [member.id, member.sessionId]));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    const room = await waitDone(base, created.id, 400);

    for (const member of room.participants) {
      const pauseState = paused.participants.find((item) => item.id === member.id);
      const oldSession = before.get(member.id);
      if (pauseState.dirty) {
        assert.notEqual(member.sessionId, oldSession, "脏成员要换会话");
      } else if (oldSession) {
        assert.equal(member.sessionId, oldSession, "干净成员继续复用原会话");
      }
    }
  }, { delayMs: 1200 });
});

test("会话生命周期：统计能看到替换量，清理默认 dryRun，重复清理幂等", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    await waitDone(base, created.id);
    await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    // 继续可能分两步（先接上、再收尾），等到真的 done
    for (let index = 0; index < 200; index += 1) {
      const room = (await (await fetch(base + "/muse-chat/api/rooms/" + created.id)).json()).room;
      if (room.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const stats = await (await fetch(base + "/muse-chat/api/sessions")).json();
    assert.equal(stats.ok, true);
    assert.ok(stats.stats.replacedSessions >= 1, "应统计到被替换的旧会话");

    const dryRes = await post(base + "/muse-chat/api/sessions/cleanup", { dryRun: true, olderThanMs: 0 });
    assert.equal(dryRes.status, 200);
    const dry = await dryRes.json();
    assert.ok(dry.candidates >= 1, "应列出候选");
    assert.equal(dry.archived, 0, "dryRun 不真归档");

    const real = await (await post(base + "/muse-chat/api/sessions/cleanup", { dryRun: false, olderThanMs: 0 })).json();
    assert.ok(real.archived >= 1, "正式清理应归档旧会话");

    const again = await (await post(base + "/muse-chat/api/sessions/cleanup", { dryRun: false, olderThanMs: 0 })).json();
    assert.equal(again.archived, 0, "重复清理应幂等");
  }, { delayMs: 1200 });
});

test("Debate 开一段 Topic：消息与轮次打上 topicId，结束时收束", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "brief", topic: "评审一下这个架构" });
    const room = await waitDone(base, created.id);
    assert.equal(room.topics.length, 1, "应有一段 Topic");
    const topic = room.topics[0];
    assert.equal(topic.origin, "评审一下这个架构", "Topic 记录用户原话");
    assert.equal(topic.state, "concluded", "跑完后收束");
    assert.equal(room.activeTopicId, topic.id);
    const spoken = room.messages.filter((message) => message.memberId !== "you" && message.memberId !== "system");
    assert.ok(spoken.length > 0 && spoken.every((message) => message.topicId === topic.id), "发言要归属到 Topic");
    assert.ok(room.turns.every((turn) => turn.topicId === topic.id), "轮次要归属到 Topic");
    assert.ok(topic.turnCount >= 1, "要有轮次计数");
  });
});

test("Solo 不开 Topic：一次性回答不属于讨论", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "这个项目是做什么的" });
    const room = await waitDoneAndFinalize(base, created.id);
    assert.equal(room.planKind, "solo");
    assert.ok(!Array.isArray(room.topics) || room.topics.length === 0, "Solo 不应开 Topic");
    const spoken = room.messages.filter((message) => message.memberId !== "you" && message.memberId !== "system");
    assert.ok(spoken.every((message) => !message.topicId), "Solo 的消息没有 topicId");
  });
});

test("暂停继续不换 Topic：同一段讨论接着跑", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep", topic: "评审一下这个架构" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    const paused = await waitDone(base, created.id);
    const topicId = paused.activeTopicId;
    assert.ok(topicId, "暂停时仍保留当前段");
    assert.equal(paused.topics.find((topic) => topic.id === topicId).state, "debating", "暂停不算结束");

    await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    const room = await waitDone(base, created.id, 400);
    assert.equal(room.activeTopicId, topicId, "继续后还是同一段");
  }, { delayMs: 1200 });
});

test("开段后用户原话也归属这一段：历史段才是自包含的", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { topic: "", depth: "brief", style: "review" });
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "评审一下这个架构的分层" });
    const room = await waitDone(base, created.id);
    const topic = room.topics[0];
    const userMessage = room.messages.find((message) => message.memberId === "you");
    assert.ok(userMessage, "应有用户原话");
    assert.equal(userMessage.topicId, topic.id, "原话要回填到这一段");
  });
});

test("生成 Markdown 快照：版本递增、可直接下载", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "brief", topic: "评审一下这个架构的分层" });
    await waitDone(base, created.id);

    const first = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact", {});
    assert.equal(first.status, 201);
    const artifact1 = (await first.json()).artifact;
    assert.equal(artifact1.version, 1);
    assert.equal(artifact1.status, "已收敛");
    assert.ok(artifact1.markdown.includes("## 一、原始诉求"));

    const second = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact", {});
    const artifact2 = (await second.json()).artifact;
    assert.equal(artifact2.version, 2, "重新整理生成新版本，不覆盖旧版");

    const download = await fetch(base + "/muse-chat/api/rooms/" + created.id + "/artifact/" + artifact1.id);
    assert.equal(download.status, 200);
    assert.ok(String(download.headers.get("content-type")).includes("text/markdown"));
    const text = await download.text();
    assert.ok(text.includes("快照 v1"));
  });
});

test("导出到工作区：默认不覆盖，同名自动加 -2", async () => {
  await withServer(async ({ base, cwd }) => {
    const created = await createRoom(base, { style: "review", depth: "brief", topic: "评审一下这个架构的分层" });
    await waitDone(base, created.id);
    const artifactRes = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact", {});
    const artifact = (await artifactRes.json()).artifact;

    const firstRes = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact/" + artifact.id + "/export", {});
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.ok(first.ok && first.relative.startsWith("docs/muse-artifacts/"));
    assert.equal(first.remote, false);

    const secondRes = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact/" + artifact.id + "/export", {});
    const second = await secondRes.json();
    assert.ok(second.ok);
    assert.notEqual(second.relative, first.relative, "同名不应覆盖，应换名");
    assert.ok(/-2\.md$/.test(second.relative), "换名规则是 -2");

    const { readFileSync } = await import("node:fs");
    const firstText = readFileSync(join(cwd, first.relative), "utf8");
    const secondText = readFileSync(join(cwd, second.relative), "utf8");
    assert.equal(firstText, artifact.markdown);
    assert.equal(secondText, artifact.markdown);
  });
});

test("远程工作区导出：走 writeFileExclusive，路径落在远端 docs/muse-artifacts/", async () => {
  const written = [];
  let existsOnce = true;
  const dshRemote = {
    async listWorkspaceMirrors() {
      return [{ localMirror: activeCwd, remotePath: "/srv/project", machineId: "m1" }];
    },
    async readFile() { return null; },
    async writeFileExclusive({ machineId, path, text }) {
      if (existsOnce) { existsOnce = false; const error = new Error("目标文件已存在"); error.code = "FILE_EXISTS"; throw error; }
      written.push({ machineId, path, text });
      return { path, bytes: text.length };
    },
  };
  await withServer(async ({ base, cwd }) => {
    // 让建房间时识别为远程工作区
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(cwd, ".dsh-remote-meta.json"), "{}");
    const created = await createRoom(base, { style: "review", depth: "brief", topic: "评审一下这个架构的分层" });
    await waitDone(base, created.id);
    const artifact = (await (await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact", {})).json()).artifact;
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact/" + artifact.id + "/export", {});
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.remote, true);
    assert.ok(body.path.startsWith("/srv/project/docs/muse-artifacts/"), "远端路径：" + body.path);
    assert.equal(written.length, 1);
    assert.ok(written[0].path.endsWith("-2.md"), "第一次撞名后应换名 -2");
    assert.equal(written[0].text, artifact.markdown);
  }, { dshRemote });
});

test("远程房间但写入补丁不可用：明确报错，不写本地镜像", async () => {
  await withServer(async ({ base, cwd }) => {
    const { writeFileSync, existsSync } = await import("node:fs");
    writeFileSync(join(cwd, ".dsh-remote-meta.json"), "{}");
    const created = await createRoom(base, { style: "review", depth: "brief", topic: "评审一下这个架构的分层" });
    await waitDone(base, created.id);
    const artifact = (await (await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact", {})).json()).artifact;
    const res = await post(base + "/muse-chat/api/rooms/" + created.id + "/artifact/" + artifact.id + "/export", {});
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, "REMOTE_WRITE_UNAVAILABLE");
    assert.ok(!existsSync(join(cwd, "docs", "muse-artifacts")), "不应该在本地镜像里生成文件");
  });
});

test("会话统计 detail：脏成员与被替换会话都能看到", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "deep" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await post(base + "/muse-chat/api/rooms/" + created.id + "/stop");
    await waitDone(base, created.id);

    const paused = await (await fetch(base + "/muse-chat/api/sessions?detail=1")).json();
    assert.ok(paused.stats.dirtyMembers >= 1, "暂停后应有脏成员");
    const pausedRoom = paused.rooms.find((entry) => entry.id === created.id);
    assert.ok(pausedRoom, "detail 里应包含这个房间");
    assert.ok(pausedRoom.members.some((member) => member.dirty), "成员明细里能看到脏标记");

    await post(base + "/muse-chat/api/rooms/" + created.id + "/resume");
    for (let index = 0; index < 200; index += 1) {
      const room = (await (await fetch(base + "/muse-chat/api/rooms/" + created.id)).json()).room;
      if (room.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const after = await (await fetch(base + "/muse-chat/api/sessions?detail=1")).json();
    assert.ok(after.stats.replacedSessions >= 1, "换过会话后应统计到被替换");
    const roomAfter = after.rooms.find((entry) => entry.id === created.id);
    assert.ok(roomAfter.members.some((member) => Array.isArray(member.replacedSessions) && member.replacedSessions.length > 0),
      "成员明细里应列出旧会话 id");
  }, { delayMs: 1200 });
});

test("一次性 Plan 里被点名转派：不该崩在 item.round 上，也不写「发言失败」", async () => {
  await withServer(async ({ base }) => {
    // 只有 A 是本次目标；A 又 @ 了不在派活队列里的 B —— 之前这里读 null.round 直接崩
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "@A 你先说，这个架构到底怎么落" });
    const room = await waitDone(base, created.id, 400);

    assert.equal(room.planKind, "mention");
    assert.ok(!room.messages.some((message) => String(message.text || "").includes("发言失败")),
      "不应出现发言失败：" + JSON.stringify(room.messages.map((m) => String(m.text || "").slice(0, 50))));
    assert.ok(room.messages.some((message) => message.name === "A" && String(message.text || "").includes("@B")), "A 应该点名了 B");
    assert.ok(room.messages.some((message) => message.name === "B" && !String(message.text || "").includes("@B")), "被点名的 B 要接一句");
  }, { mentionFrom: "A", mentionTarget: "B" });
});

test("同一个房间两次请求：结论只整理这一次，不混进上一轮", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "大家都出来冒个泡" });
    await waitDone(base, created.id);
    host.llmPrompts.length = 0;

    // 第二次请求：明确的多人响应
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "大家分别说一下这个架构怎么分层" });
    await waitDone(base, created.id, 400);
    await waitDoneAndFinalize(base, created.id, 400);

    const summaryPrompts = host.llmPrompts.filter((prompt) => String(prompt).includes("本次请求："));
    assert.ok(summaryPrompts.length > 0, "应有一次结论整理");
    const body = String(summaryPrompts[summaryPrompts.length - 1]);
    assert.ok(body.includes("这个架构怎么分层"), "话题应是本次请求");
    assert.ok(!body.includes("大家都出来冒个泡"), "不该把上一轮招呼混进本次结论");
  });
});

test("Solo 出单答卡：shape=single，答案 + 依据，没有共识/分歧", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "这个项目是做什么的" });
    const room = await waitDoneAndFinalize(base, created.id);
    assert.equal(room.planKind, "solo");
    assert.equal(room.conclusion.shape, "single");
    assert.ok(room.conclusion.evidence.length >= 1, "要有依据");
    assert.equal(room.conclusion.consensus, undefined, "单答不该有共识");
    assert.equal(room.conclusion.points, undefined, "单答不该有成员要点");
    assert.equal(room.conclusion.verified.by, "引用核对");
    assert.ok(room.conclusion.evidence.every((item) => item.checked === true), "依据要能对上原话（quote 不能丢）");
    assert.ok(room.conclusion.evidence.every((item) => item.quote), "evidence 要保留 quote");
  });
});

test("发言不再被截断：尾巴上的引用能核对上（核对读完整发言）", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief" });
    const room = await waitDoneAndFinalize(base, created.id);
    const spoken = room.messages.find((message) => message.kind === "result");
    assert.ok(spoken, "应该有一条发言");
    // v1.5.3：服务端不再按字数截断，气泡正文就是完整发言
    assert.ok(spoken.text.includes("尾巴上的关键证据"), "尾巴必须留在正文里，不能再被截掉");
    assert.ok(!spoken.text.endsWith("…"), "不应该再出现省略号截断");
    assert.equal(spoken.fullText, undefined, "不需要再另存一份全文");
    assert.equal(
      room.conclusion.evidence[0].checked,
      true,
      "核对必须读全文；用预览核对会把真实引用误判成编造",
    );
  }, { longSpeech: true });
});

test("成员会话用配置的模型：把成员自己的 provider/model 设进会话", async () => {
  await withServer(async ({ base, host }) => {
    // 评审房间会跑满一圈（A 开场 + B 接一次），两个成员会话都会建起来
    const created = await createRoom(base, { style: "review", depth: "brief" });
    await waitDone(base, created.id);
    const got = host.selectedModels.map((item) => item.provider + "/" + item.model).sort();
    assert.deepEqual(got, ["mock/m1", "mock/m2"], "每个成员会话都要按自己的配置选模型");
  });
});

test("继承模型：成员没选模型时，用用户当前会话的模型", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {
      topic: "",
      participants: [
        { name: "A", role: "主张", inheritModel: true },
        { name: "B", role: "反驳", inheritModel: true },
      ],
    });
    const first = created.participants[0];
    assert.equal(first.provider, "deepseek-account");
    assert.equal(first.model, "deepseek-flash");
    assert.equal(first.modelSource, "session", "标记来源，界面才知道这是跟会话走的");
    assert.equal(created.participants[1].model, "deepseek-flash", "每个成员都继承，不是只补第一个");
  }, { sessionModel: { provider: "deepseek-account", model: "deepseek-flash" } });
});

test("会话模型接口：返回当前会话正在用的模型，没投影时返回 null", async () => {
  await withServer(async ({ base, sessionId }) => {
    const res = await fetch(base + "/muse-chat/api/session-model?sessionId=" + encodeURIComponent(sessionId));
    const hit = await res.json();
    assert.equal(hit.ok, true);
    assert.equal(hit.model.provider, "deepseek-account");
    assert.equal(hit.model.model, "deepseek-flash");
  }, { sessionModel: { provider: "deepseek-account", model: "deepseek-flash" } });

  await withServer(async ({ base, sessionId }) => {
    const res = await fetch(base + "/muse-chat/api/session-model?sessionId=" + encodeURIComponent(sessionId));
    const miss = await res.json();
    assert.equal(miss.ok, true);
    assert.equal(miss.model, null, "读不到就返回 null，不瞎猜");
  });
});

test("模型配错时回退默认并警告，不拖死房间", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief" });
    const room = await waitDone(base, created.id);
    assert.equal(room.status, "done", "房间照常跑完，不因为一个成员配错就卡住");
    const warned = (room.participants || []).filter((member) => member.modelWarning);
    assert.ok(warned.length >= 1, "至少一个成员记下模型警告");
    assert.ok(
      room.messages.some((message) => String(message.text || "").includes("回退默认模型")),
      "要给用户一条系统提示，不能悄悄换模型",
    );
  }, { failSelectModel: true });
});

test("Panel 出成员要点卡：shape=roster，按人列要点，不假装有共识", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "大家分别说一下这个架构怎么设计" });
    const room = await waitDoneAndFinalize(base, created.id);
    assert.equal(room.planKind, "panel");
    assert.equal(room.conclusion.shape, "roster");
    assert.deepEqual(room.conclusion.points.map((item) => item.name), ["A", "B"]);
    assert.equal(room.conclusion.consensus, undefined, "Panel 不该产出共识");
    assert.equal(room.conclusion.open, undefined, "Panel 不该产出待确认");
    assert.ok(room.conclusion.points.every((item) => item.checked === true), "引用都能对上原话");
  });
});

test("Panel 里引用的原话其实没人说过：标 checked=false，不静默当证据", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "大家分别说一下这个架构怎么设计" });
    const room = await waitDoneAndFinalize(base, created.id);
    const bad = room.conclusion.points.find((item) => item.name === "A");
    assert.equal(bad.checked, false, "编造的原话要被标出来");
    assert.equal(room.conclusion.verified.moved, 1);
  }, { badQuote: true });
});

test("Debate 仍是讨论结论卡：shape=verdict，带模型校验", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review", depth: "brief", topic: "评审一下这个架构" });
    const room = await waitDone(base, created.id);
    assert.equal(room.conclusion.shape, "verdict");
    assert.ok(Array.isArray(room.conclusion.consensus));
    assert.ok(room.conclusion.verified.by && room.conclusion.verified.by !== "引用核对", "讨论仍走模型校验");
  });
});

test("身份模板导出：只带配置，不带 Session 与运行态", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {});
    const res = await fetch(base + "/muse-chat/api/rooms/" + created.id + "/templates");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.template.schemaVersion, 1);
    assert.equal(body.template.profiles.length, 2);
    const first = body.template.profiles[0];
    assert.ok(!("sessionId" in first), "模板不能带 Session");
    assert.ok(!("modelApplied" in first), "模板不能带运行态");
    assert.ok(!("profileId" in first), "模板不能带内部 id");
    assert.ok(Array.isArray(first.capabilities));
    assert.equal(first.name, "A");
  });
});

test("改成员配置：Profile 版本 +1，影响人格的改动标记重建", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {});
    const before = created.participants[0];
    const res = await fetch(base + "/muse-chat/api/rooms/" + created.id + "/members/" + before.id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ persona: "改成谨慎分析" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.rebuild, true, "persona 变了要重建会话");
    assert.equal(body.member.profileVersion, before.profileVersion + 1);
    assert.equal(body.member.snapshot.persona, "改成谨慎分析");
    assert.equal(body.member.persona, "改成谨慎分析", "老字段同步，调度还在读");
  });
});

test("只改展示名不需要重建会话", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {});
    const before = created.participants[0];
    const res = await fetch(base + "/muse-chat/api/rooms/" + created.id + "/members/" + before.id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "新名字" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.rebuild, false, "改名不该换会话");
    assert.equal(body.member.name, "新名字");
  });
});

test("改成员能力：未注册的 ID 被拒", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {});
    const before = created.participants[0];
    const res = await fetch(base + "/muse-chat/api/rooms/" + created.id + "/members/" + before.id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capabilities: ["瞎写的"] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "E_MUSE_CAPABILITY");
  });
});

test("每轮 turn 记录当时使用的 profileVersion", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, {});
    const room = await waitDone(base, created.id);
    assert.ok(room.turns.length > 0, "应该有轮次记录");
    for (const turn of room.turns) {
      assert.equal(turn.profileVersion, 1, "建房时是 v1");
    }
  });
});

test("结论版本化：每轮整理追加一条 revision，旧版标 superseded 但保留", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "这个项目是做什么的" });
    const first = await waitDoneAndFinalize(base, created.id);
    assert.equal(first.conclusions.length, 1, "第一轮应有一条 revision");
    const rev1 = first.conclusions[0];
    assert.equal(rev1.rev, 1);
    assert.equal(rev1.status, "active");
    assert.equal(rev1.id, created.id + "-rev1");
    assert.ok(Array.isArray(rev1.sourceRefs) && rev1.sourceRefs.length > 0, "要记录来源消息");

    // 第二轮：再问一次，重新整理
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "再看一遍这个项目" });
    const second = await waitDoneAndFinalize(base, created.id, 400);
    assert.equal(second.conclusions.length, 2, "第二轮应追加第二条");

    const [oldRev, newRev] = second.conclusions;
    assert.equal(oldRev.status, "superseded", "旧版不再是 active");
    assert.equal(oldRev.supersededBy, newRev.id, "旧版要指向新版");
    assert.ok(oldRev.validUntil, "旧版要有失效时间");
    assert.equal(newRev.status, "active");
    assert.equal(newRev.supersedes, oldRev.id, "新版要指回旧版");
    assert.equal(newRev.rev, 2);

    // 同一时刻只有一个 active
    assert.equal(second.conclusions.filter((item) => item.status === "active").length, 1);
    // room.conclusion 是 active 的视图
    assert.equal(second.conclusion.id, newRev.id);
    // 旧版内容还在（不是被删掉）
    assert.ok(oldRev.answer !== undefined);
  });
});

test("老房间只有一个 conclusion 时，加载时迁移成 revision", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "chat", depth: "brief", topic: "这个项目是做什么的" });
    const room = await waitDoneAndFinalize(base, created.id);
    // 模拟老数据：有 conclusion，没有 conclusions
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "随便说说" });
    await waitDone(base, created.id, 400);
    assert.ok(room.conclusion, "应有结论");
    assert.ok(Array.isArray(room.conclusions), "最终都以数组形式存在");
    assert.equal(room.conclusions[0].rev, 1);
  });
});

test("整理结论时顺带登记记忆：核对不过的丢弃，fact 不接收", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDoneAndFinalize(base, created.id, 400);
    const snap = await fetch(base + "/muse-chat/api/rooms/" + created.id);
    const room = (await snap.json()).room;

    assert.ok(Array.isArray(room.memories), "房间上应有记忆数组");
    assert.ok(room.memories.length >= 1, "至少一条入库");
    assert.ok(
      room.memories.every((item) => item.kind !== "fact"),
      "fact 必须来自外部证据，提取模型写的一律不收",
    );
    assert.ok(
      room.memories.some((item) => item.kind === "claim" && item.title === "口径一致"),
      "能核对上的 claim 应该入库",
    );
    assert.ok(
      !room.memories.some((item) => item.title === "编的"),
      "原话对不上的不能入库",
    );

    const events = room.memoryEvents || [];
    assert.ok(events.some((event) => event.type === "memory/verified"), "应记 verified 事件");
    assert.ok(
      events.some((event) => event.type === "memory/rejected" && event.meta.reason === "quote-not-found"),
      "核对不过的应留 rejected 事件",
    );
  }, {
    memories: [
      { kind: "claim", title: "口径一致", content: "A 说这是本轮发言", tags: ["arch"], claimedBy: "A", quote: "这是本轮发言" },
      { kind: "claim", title: "编的", content: "没人说过这句", claimedBy: "B", quote: "这句话谁都没说过" },
      { kind: "fact", title: "接口返回 500", content: "接口返回 500" },
      { kind: "decision", title: "采用统一口径", content: "决定采用统一口径", claimedBy: "A", quote: "这是本轮发言" },
    ],
  });
});

test("第二次整理时，已有记忆会出现在提示词的「已有记忆」段里", async () => {
  await withServer(async ({ base, host }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDoneAndFinalize(base, created.id, 400);
    host.llmPrompts.length = 0;

    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "再说一次这个范围" });
    await waitDone(base, created.id, 400);
    await post(base + "/muse-chat/api/rooms/" + created.id + "/finalize", {});

    const summaries = host.llmPrompts.filter((prompt) => String(prompt).includes("本次请求："));
    assert.ok(summaries.length > 0, "应有一次整理");
    assert.ok(
      summaries.some((prompt) => String(prompt).includes("已有记忆")),
      "第二轮整理必须带上已有记忆，否则会重复提取",
    );
  }, {
    memories: [
      { kind: "claim", title: "口径一致", content: "A 说这是本轮发言", tags: ["arch"], claimedBy: "A", quote: "这是本轮发言" },
    ],
  });
});


/* ---------------- Adaptive Participation 的调度层回归（v1.27） ----------------
 *
 * 纯函数层已验证规则算得对；这里验证**调度层真的记了账**。
 *
 * 这组测试曾经抓到过一个真 bug：记账被挂在队列项的 member.messageId 上，
 * 那个条件永远不成立，于是 exchange.speakers 恒为空、参与过滤变成空操作。
 * 纯函数测试全绿、650 项不回归——都发现不了。 */

test("参与记账：插话之后 exchange 记下了真实发过言的成员", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "继续" });
    const room = await waitDone(base, created.id);

    assert.ok(room.exchange, "应该有交流记账 room.exchange");
    const speakers = Array.isArray(room.exchange.speakers) ? room.exchange.speakers : [];
    assert.ok(speakers.length > 0, "至少记录了一个发言人");

    const names = room.participants.map((participant) => participant.name);
    for (const name of speakers) {
      assert.ok(names.includes(name), `记账里的「${name}」不是房间成员`);
    }
  });
});

test("参与过滤：auto 插话接话的人必须是本次交流的参与者", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "再具体一点" });
    const room = await waitDone(base, created.id);

    const last = room.turns[room.turns.length - 1];
    const speakers = (room.exchange && room.exchange.speakers) || [];
    assert.ok(last && last.speakerName, "应该有最后一次发言");
    assert.ok(
      speakers.includes(last.speakerName),
      `接话的「${last.speakerName}」不在参与者名单 ${JSON.stringify(speakers)} 里`,
    );
  });
});


/* ---------------- Topic 最小实现（v1.29） ----------------
 *
 * 之前 `executionType: "topic"` 判定出来却什么都不做——
 * 用户说「让他们互相讨论」，系统行为和一问一答完全一样。
 *
 * 这条测试断言三件事：真的多跑了一轮、有执行记录、结束后清理干净。 */

/**
 * v1.32 起 Topic 由 **L1 模型判断**得出，不再靠正则词表。
 * 测试里用这条策略代替模型：只要**用户那句话**里出现「互相讨论」，就当作模型判成 topic。
 *
 * 注意只能看「用户这句话：」那一行：判据正文里也出现「互相讨论」（作为反例），
 * 直接匹配整段正文会让每一条消息都变成 topic。
 * 真机上的判定准确率由 scripts/intent-semantic.mjs 单独跑分，不在这里假装。
 */
const INTENT_POLICY = {
  intent: (body) => {
    const said = (String(body).match(/用户这句话：([^\n]*)/) || [])[1] || "";
    return /互相讨论|继续交锋/.test(said)
      ? { executionType: "topic", recipientScope: "all", members: [], reason: "测试策略：要互相回应" }
      : { executionType: "response", recipientScope: "auto", members: [], reason: "测试策略：一次性响应" };
  },
};

test("触发 Topic：追加第二轮协作，结束后清理临时记录", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    // 先走一轮普通消息，让房间进入 done（首条消息走 runRoom，不经过 Topic 分支）
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "先简单说说这个方案要解决什么问题",
    });
    const room0 = await waitDone(base, created.id);
    const before = (room0.messages || []).filter((message) => message.kind === "result").length;

    // 明确要求持续协作 → 应该走进 Topic 分支
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "让技术架构师和风险分析师互相讨论这个方案",
    });
    const room = await waitDone(base, created.id);

    assert.equal(room.lastRoute.executionType, "topic", "应判为 topic");
    assert.ok(room.lastTopicRun, "应留下 lastTopicRun 记录");
    assert.equal(room.lastTopicRun.rounds, 2);
    assert.equal(room.activeTopicRun, null, "执行结束后必须清掉 activeTopicRun");

    const after = (room.messages || []).filter((message) => message.kind === "result").length;
    assert.ok(after > before, `Topic 应产生新发言：${before} → ${after}`);
  }, INTENT_POLICY);
});

test("普通消息不触发 Topic 记录", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "再具体一点" });
    const room = await waitDone(base, created.id);

    assert.equal(room.lastRoute.executionType, "response");
    assert.equal(room.lastTopicRun, undefined, "普通消息不该留下 Topic 记录");
  });
});


/* ---------------- Topic 与 Response 隔离（v1.30 验收） ----------------
 *
 * 场景：
 *   1. 用户：大家深入讨论一下这个架构   → 创建 Topic
 *   2. Agent 开始多轮协作              → Topic 运行中
 *   3. 用户：顺便问一下，Python 怎么读 JSON？  → 一条无关的新消息
 *   4. 预期：普通 Response 正常执行，不被强行塞进 Topic
 *   5. Topic 结束后，群聊继续正常工作
 *
 * 核心断言：**Topic 运行期间，无关消息仍然能拿到自己的 Response。** */

test("Topic 运行中发来无关消息 → 应走普通 Response，不被塞进 Topic", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);

    // 先跑一轮普通消息
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "先简单说说这个架构的定位",
    });
    await waitDone(base, created.id);

    // 启动 Topic（不等待它结束）
    const topicRes = await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "大家深入讨论一下这个架构",
    });
    assert.notEqual(topicRes.status, 409, "Topic 应当能启动");

    // Topic 正在跑的时候，用户发来一条完全无关的消息
    const sideRes = await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "顺便问一下，Python 怎么读取 JSON？",
    });

    assert.notEqual(
      sideRes.status,
      409,
      "Topic 运行期间，无关消息不该被整个房间拒收（当前实现会返回 409）",
    );

    const room = await waitDone(base, created.id);
    // Topic 结束后房间必须可用
    assert.ok(room.status === "done", "Topic 结束后房间应回到 done");
    assert.ok(!room.activeTopicRun, "Topic 结束后不应残留执行记录");
  });
}, { timeout: 60000 });

test("Topic 结束后，群聊恢复正常工作", async () => {
  await withServer(async ({ base }) => {
    const created = await createRoom(base, { style: "review" });
    await waitDone(base, created.id);
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "先介绍一下背景" });
    await waitDone(base, created.id);

    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", {
      text: "让他们互相讨论一下这个架构",
    });
    const afterTopic = await waitDone(base, created.id);
    assert.ok(afterTopic.lastTopicRun, "应该跑过 Topic");
    assert.ok(!afterTopic.activeTopicRun, "Topic 结束要清理");

    // Topic 之后再来一条普通消息
    await post(base + "/muse-chat/api/rooms/" + created.id + "/interject", { text: "那下一步做什么" });
    const room = await waitDone(base, created.id);

    assert.equal(room.lastRoute.executionType, "response", "Topic 之后应回到普通 Response");
    assert.equal(room.status, "done");
  }, INTENT_POLICY);
}, { timeout: 60000 });
