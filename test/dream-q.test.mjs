import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDreams, createDreamStore, createDreamSettings, createDreamScheduler, DREAM_DEFAULT_SETTINGS, DREAM_BUDGETS,
} from "../lib/runtime/dream.js";
import { createPrivateStore } from "../lib/runtime/memory.js";

const at = "2026-12-11T00:00:00.000Z";
const mem = (id, over = {}) => ({
  id, kind: "claim", scope: "room", title: `标题 ${id}`, content: `内容 ${id}`,
  tags: [], status: "active", sourceRefs: [], createdAt: at, updatedAt: at, ...over,
});

function makeLlm(payload, usage = null) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        yield { type: "text-delta", text: JSON.stringify(payload) };
        if (usage) yield { type: "usage", usage };
      })();
    },
  };
}

function harness({ payload, memories = [mem("m1"), mem("m2")], messages = [], privateItems = [], usage = null, onSpend = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "muse-dream-q-"));
  const room = {
    id: "r1", sessionId: "s1", name: "房间", status: "done", activeRun: false,
    participants: [{ id: "p1", name: "A", profileId: "prof-a" }],
    memories, memoryEvents: [], messages,
  };
  const store = { rooms: new Map([["r1", room]]), persist() {} };
  const privateStore = createPrivateStore({ dir });
  for (const item of privateItems) privateStore.append(item.owner, item, at);
  const llm = makeLlm(payload, usage);
  const dreams = createDreams({
    store, privateStore, dreams: createDreamStore({ dir }),
    getLlm: () => llm, onSpend,
  });
  return { dir, room, privateStore, dreams, llm };
}

test("预算：默认 200k，addSpend 跨天归零，非法值拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-budget-"));
  const settings = createDreamSettings({ dir });
  assert.equal(settings.get().dailyBudgetTokens, DREAM_DEFAULT_SETTINGS.dailyBudgetTokens);
  assert.ok(DREAM_BUDGETS.includes(DREAM_DEFAULT_SETTINGS.dailyBudgetTokens), "默认预算必须能通过设置校验");
  settings.set({ dailyBudgetTokens: 100000 });
  settings.addSpend(1234, "2026-12-11T10:00:00.000Z");
  assert.equal(settings.get().spentTokens, 1234);
  settings.addSpend(66, "2026-12-11T11:00:00.000Z");
  assert.equal(settings.get().spentTokens, 1300);
  settings.addSpend(10, "2026-12-12T00:01:00.000Z");
  assert.equal(settings.get().spentTokens, 10);
  settings.set({ dailyBudgetTokens: 100000 });
  assert.equal(createDreamSettings({ dir }).get().dailyBudgetTokens, 100000);
  assert.throws(() => settings.set({ dailyBudgetTokens: 12345 }), /预算/);
});

test("预算超了：自动调度不再起 run", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-budget-sched-"));
  const settings = createDreamSettings({ dir });
  settings.set({ auto: true, intervalMs: 3600000, dailyBudgetTokens: 100000 });
  settings.addSpend(100000);
  const starts = [];
  const scheduler = createDreamScheduler({
    dreams: { start(options) { starts.push(options); } },
    settings,
    store: { rooms: new Map([["r1", { id: "r1", memories: [mem("m1")] }]]) },
    getLlm: () => ({}),
    checkMs: 60000, initialDelayMs: 60000,
  });
  scheduler.tick();
  assert.equal(starts.length, 0);
  scheduler.stop();
});

test("usage：记录 tokens 并回调预算记账", async () => {
  let spent = 0;
  const h = harness({
    payload: { summary: "noop", ops: [] },
    usage: { inputTokens: 100, outputTokens: 50 },
    onSpend: (tokens) => { spent += tokens; },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.usage.totalTokens, 150);
  assert.equal(spent, 150);
});

test("profile 证据：按 sourceRefs 回房间取原话，不把整段 room 记忆带进 profile prompt", async () => {
  const h = harness({
    payload: { summary: "x", ops: [] },
    memories: [mem("room-only", { title: "ROOM-ONLY-MEMORY" })],
    messages: [{ id: "msg-p1", name: "A", memberId: "p1", text: "这是私有记忆的原话" }],
    privateItems: [mem("p1", { scope: "private", owner: "prof-a", title: "私有标题", sourceRefs: ["msg-p1"] })],
  });
  await h.dreams.runNow({ scope: "profile", profileId: "prof-a" });
  const prompt = h.llm.calls[0].messages.map((message) => message.content.map((part) => part.text).join("")).join("\n");
  assert.match(prompt, /这是私有记忆的原话/, "profile prompt 应带被引用消息的原话");
  assert.ok(!prompt.includes("ROOM-ONLY-MEMORY"), "不能把整段 room 记忆带进 profile prompt");
  const run = h.dreams.list({ profileId: "prof-a" })[0];
  assert.equal(run.status, "review");
  assert.equal(run.input.candidates, 1);
});

test("单条撤销：只回滚选中的 op，其余保持 applied，最终可全部撤销", async () => {
  const h = harness({
    memories: [mem("m1"), mem("m2"), mem("m3")],
    payload: {
      summary: "两条操作",
      ops: [
        { kind: "merge", targetIds: ["m1", "m2"], after: { title: "合并", content: "x" }, reason: "重复", evidence: [{ memoryId: "m1" }] },
        { kind: "archive", targetIds: ["m3"], reason: "旧", evidence: [{ memoryId: "m3" }] },
      ],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  const applied = h.dreams.apply(run.id);
  assert.equal(applied.applied, 2);
  const [first, second] = applied.run.ops;
  const undo1 = h.dreams.rollback(run.id, [first.id]);
  assert.equal(undo1.rolledBack, 1);
  assert.equal(h.room.memories.find((item) => item.id === "m1").status, "active");
  assert.equal(h.room.memories.find((item) => item.id === "m2").status, "active");
  assert.equal(h.room.memories.find((item) => item.id === "m3").status, "archived");
  assert.equal(undo1.run.status, "applied", "还有一条 applied，run 仍是 applied");
  const undo2 = h.dreams.rollback(run.id, [second.id]);
  assert.equal(h.room.memories.find((item) => item.id === "m3").status, "active");
  assert.equal(undo2.run.status, "rolledback");
});
