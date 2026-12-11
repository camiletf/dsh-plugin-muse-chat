import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDreams, createDreamStore, createDreamSettings, createDreamScheduler, versionOf,
} from "../lib/runtime/dream.js";
import { createPrivateStore } from "../lib/runtime/memory.js";

const at = "2026-12-11T00:00:00.000Z";
const mem = (id, over = {}) => ({
  id, kind: "claim", scope: "room", title: `标题 ${id}`, content: `内容 ${id}`,
  tags: ["storage"], status: "active", claimedBy: "A", quote: "",
  sourceRefs: [`msg-${id}`], supportingTopics: [], createdAt: at, updatedAt: at, ...over,
});

const makeLlm = (payload) => {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        yield { type: "text-delta", text: typeof payload === "function" ? payload(options) : JSON.stringify(payload) };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
};

function makeHarness({ payload = { summary: "x", ops: [] }, messages = [], llm = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "muse-dream-m2-"));
  const room = {
    id: "r1", sessionId: "s1", name: "房间", topic: "存储", status: "done", activeRun: false,
    participants: [{ id: "p1", name: "A", profileId: "prof-a" }],
    memories: [mem("m1"), mem("m2")],
    memoryEvents: [],
    messages,
  };
  const store = { rooms: new Map([["r1", room]]), persist() { this.count = (this.count || 0) + 1; } };
  const privateStore = createPrivateStore({ dir });
  const fake = llm || makeLlm(payload);
  const dreams = createDreams({
    store, privateStore, getLlm: () => fake, dreams: createDreamStore({ dir }),
  });
  return { dir, room, store, privateStore, llm: fake, dreams };
}

test("rollback：merge 后可撤销，原条目恢复、insight 删除", async () => {
  const h = makeHarness({
    payload: {
      summary: "merge",
      ops: [{ kind: "merge", targetIds: ["m1", "m2"], after: { title: "合并", content: "合并内容" }, reason: "重复", evidence: [{ memoryId: "m1" }] }],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  h.dreams.apply(run.id);
  const insight = h.room.memories.find((item) => item.createdBy === "dream");
  assert.ok(insight);
  const result = h.dreams.rollback(run.id);
  assert.equal(result.run.status, "rolledback");
  assert.equal(h.room.memories.find((item) => item.id === "m1").status, "active");
  assert.equal(h.room.memories.find((item) => item.id === "m2").status, "active");
  assert.equal(h.room.memories.some((item) => item.id === insight.id), false);
  assert.ok(h.room.memoryEvents.some((event) => event.type === "memory/dream-rolledback"));
});

test("rollback：profile merge 撤销后私有库恢复并可重放", async () => {
  const h = makeHarness();
  h.privateStore.append("prof-a", mem("p1", { scope: "private", owner: "prof-a" }), at);
  h.privateStore.append("prof-a", mem("p2", { scope: "private", owner: "prof-a" }), at);
  h.llm = makeLlm({
    summary: "merge",
    ops: [{ kind: "merge", targetIds: ["p1", "p2"], after: { title: "合并", content: "x" }, reason: "重复", evidence: [{ memoryId: "p1" }] }],
  });
  // 重新建一个使用该 llm 的实例
  const dreams = createDreams({
    store: h.store, privateStore: h.privateStore, getLlm: () => h.llm,
    dreams: createDreamStore({ dir: h.dir }),
  });
  const run = await dreams.runNow({ scope: "profile", profileId: "prof-a" });
  dreams.apply(run.id);
  assert.equal(h.privateStore.list("prof-a").filter((item) => item.kind === "insight").length, 1);
  dreams.rollback(run.id);
  assert.deepEqual(h.privateStore.list("prof-a").map((item) => item.id).sort(), ["p1", "p2"]);
  const reloaded = createPrivateStore({ dir: h.dir });
  assert.deepEqual(reloaded.list("prof-a").map((item) => item.id).sort(), ["p1", "p2"]);
});

test("cancel：AbortSignal 真的中止模型调用，run 标 cancelled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dream-cancel-"));
  const room = {
    id: "r1", sessionId: "s1", status: "done", activeRun: false,
    participants: [{ id: "p1", name: "A", profileId: "prof-a" }],
    memories: [mem("m1")], memoryEvents: [],
  };
  const store = { rooms: new Map([["r1", room]]), persist() {} };
  const llm = {
    stream(options) {
      const signal = options.signal;
      return (async function* () {
        await new Promise((resolve, reject) => {
          if (signal && signal.aborted) { const e = new Error("aborted"); e.name = "AbortError"; reject(e); return; }
          if (signal) signal.addEventListener("abort", () => {
            const e = new Error("aborted"); e.name = "AbortError"; reject(e);
          }, { once: true });
        });
        yield { type: "text-delta", text: "{}" };
      })();
    },
  };
  const dreams = createDreams({
    store, privateStore: createPrivateStore({ dir }), getLlm: () => llm,
    dreams: createDreamStore({ dir }),
  });
  const run = dreams.start({ scope: "room", roomId: "r1" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  dreams.cancel(run.id);
  for (let i = 0; i < 20; i += 1) {
    const current = dreams.get(run.id);
    if (current && current.status === "cancelled") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(dreams.get(run.id).status, "cancelled");
});

test("evidence：room dream 的输入带来源原话片段，profile 不带房间 transcript", async () => {
  const h = makeHarness({
    payload: { summary: "x", ops: [] },
    messages: [{ id: "msg-m1", name: "A", memberId: "p1", text: "这是 m1 的原话证据", kind: "result" }],
  });
  await h.dreams.runNow({ scope: "room", roomId: "r1" });
  const prompt = h.llm.calls[0].messages.map((m) => m.content.map((p) => p.text).join("")).join("\n");
  assert.ok(prompt.includes("这是 m1 的原话证据"), "room prompt 应带 evidence 片段");
  assert.ok(prompt.includes('"evidence"'));
});

test("settings / scheduler：默认关闭，到期后只为新记忆房间起 review", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dream-sched-"));
  const settings = createDreamSettings({ dir });
  assert.equal(settings.get().auto, false);
  settings.set({ auto: true, intervalMs: 3600000 });
  const reloaded = createDreamSettings({ dir });
  assert.equal(reloaded.get().auto, true);
  assert.equal(reloaded.get().intervalMs, 3600000);

  const starts = [];
  const dreams = { start(options) { starts.push(options); return { id: "run-" + starts.length }; } };
  const room = { id: "r1", memories: [mem("m1")] };
  const store = { rooms: new Map([["r1", room]]) };
  const scheduler = createDreamScheduler({
    dreams, settings, store, getLlm: () => ({}), checkMs: 60000, initialDelayMs: 60000,
  });
  scheduler.tick();
  assert.deepEqual(starts, [{ scope: "room", roomId: "r1", trigger: "auto" }]);
  assert.ok(settings.get().lastAutoRunAt);
  assert.equal(settings.get().versions.r1, versionOf(room.memories));
  scheduler.tick();
  assert.equal(starts.length, 1, "版本没变时第二次不重复启动");
  scheduler.stop();
});
