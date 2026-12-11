import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDreams, createDreamStore } from "../lib/runtime/dream.js";
import { createPrivateStore } from "../lib/runtime/memory.js";

const at = "2026-12-11T00:00:00.000Z";

const mem = (id, over = {}) => ({
  id,
  kind: "claim",
  scope: "room",
  title: `标题 ${id}`,
  content: `内容 ${id}`,
  tags: ["storage"],
  status: "active",
  claimedBy: "A",
  quote: "",
  sourceRefs: [`msg-${id}`],
  supportingTopics: [],
  createdAt: at,
  updatedAt: at,
  ...over,
});

const makeLlm = (payload) => {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        const text = typeof payload === "function" ? payload(options) : JSON.stringify(payload);
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
};

function makeHarness({ payload, privateItems = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "muse-dream-"));
  const room = {
    id: "r1",
    sessionId: "s1",
    name: "讨论房间",
    topic: "存储选型",
    status: "done",
    activeRun: false,
    participants: [
      { id: "p1", name: "A", profileId: "prof-a" },
      { id: "p2", name: "B", profileId: "prof-b" },
    ],
    memories: [mem("m1"), mem("m2")],
    memoryEvents: [],
  };
  const store = {
    rooms: new Map([["r1", room]]),
    persist() { this.persisted = (this.persisted || 0) + 1; },
  };
  const privateStore = createPrivateStore({ dir });
  for (const item of privateItems) privateStore.append(item.owner, item, at);
  const llm = makeLlm(payload);
  const dreams = createDreams({
    store,
    privateStore,
    dreams: createDreamStore({ dir }),
    getLlm: () => llm,
  });
  return { dir, room, store, privateStore, llm, dreams };
}

test("room dream：先出 review diff，apply 前不改记忆", async () => {
  const payload = {
    summary: "合并两条相同主张",
    ops: [{
      kind: "merge",
      targetIds: ["m1", "m2"],
      after: { kind: "insight", title: "统一存储主张", content: "两条主张说的是同一件事", tags: ["storage"] },
      reason: "同一标签、同一主张",
      evidence: [{ memoryId: "m1" }, { memoryId: "m2" }],
    }],
  };
  const h = makeHarness({ payload });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "review");
  assert.equal(run.ops.length, 1);
  assert.equal(run.ops[0].status, "pending");
  assert.equal(h.room.memories.every((item) => item.status === "active"), true, "apply 前不能改记忆");

  const applied = h.dreams.apply(run.id);
  assert.equal(applied.applied, 1);
  const insight = h.room.memories.find((item) => item.createdBy === "dream");
  assert.ok(insight, "生成 insight");
  assert.equal(insight.kind, "insight");
  assert.deepEqual(insight.consolidates.sort(), ["m1", "m2"]);
  assert.equal(h.room.memories.find((item) => item.id === "m1").status, "superseded");
  assert.equal(h.room.memories.find((item) => item.id === "m2").supersededBy, insight.id);
  assert.ok(h.room.memoryEvents.some((event) => event.type === "memory/consolidated"));
  assert.equal(h.store.persisted, 1);
});

test("私有记忆不进入 room dream 的输入", async () => {
  const payload = { summary: "不动", ops: [] };
  const h = makeHarness({
    payload,
    privateItems: [mem("p-secret", { scope: "private", owner: "prof-a", title: "PRIVATE-SECRET" })],
  });
  await h.dreams.runNow({ scope: "room", roomId: "r1" });
  const prompt = h.llm.calls[0].messages.map((message) => message.content.map((part) => part.text).join("")).join("\n");
  assert.ok(!prompt.includes("PRIVATE-SECRET"), "room dream 不能看到私有记忆");
  assert.ok(!prompt.includes("p-secret"));
});

test("profile dream：合并/归档写回私有库，并落盘可重放", async () => {
  const payload = {
    summary: "归档旧主张",
    ops: [{
      kind: "archive",
      targetIds: ["p1"],
      reason: "已经被 p2 取代",
      evidence: [{ memoryId: "p1" }],
    }],
  };
  const h = makeHarness({
    payload,
    privateItems: [
      mem("p1", { scope: "private", owner: "prof-a" }),
      mem("p2", { scope: "private", owner: "prof-a" }),
    ],
  });
  const run = await h.dreams.runNow({ scope: "profile", profileId: "prof-a" });
  assert.equal(run.status, "review");
  h.dreams.apply(run.id);
  assert.deepEqual(h.privateStore.list("prof-a").map((item) => item.id), ["p2"]);

  const reloaded = createPrivateStore({ dir: h.dir });
  assert.deepEqual(reloaded.list("prof-a").map((item) => item.id), ["p2"], "patch 重放后归档仍生效");
});

test("未知 id / 越权操作会让 run failed，且不写库", async () => {
  const h = makeHarness({
    payload: { summary: "bad", ops: [{ kind: "archive", targetIds: ["m404"], reason: "bad" }] },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "failed");
  assert.match(run.error, /未知|不可操作/);
  assert.equal(h.room.memories.length, 2);
});

test("版本变化后 apply 返回 stale，并且不部分应用", async () => {
  const h = makeHarness({
    payload: {
      summary: "merge",
      ops: [{
        kind: "merge",
        targetIds: ["m1", "m2"],
        after: { title: "合并", content: "合并内容" },
        reason: "重复",
        evidence: [{ memoryId: "m1" }],
      }],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  h.room.memories[0].content = "中途被改了";
  h.room.memories[0].updatedAt = "2026-12-11T00:10:00.000Z";
  assert.throws(() => h.dreams.apply(run.id), (error) => error.code === "E_MUSE_DREAM_STALE");
  assert.equal(h.room.memories.find((item) => item.id === "m1").status, "active");
  assert.equal(h.room.memories.some((item) => item.createdBy === "dream"), false);
});

test("promote / create：提升到私有库与新建 insight", async () => {
  const payload = {
    summary: "提升 + 新建",
    ops: [
      { kind: "promote", targetIds: ["m2"], owner: "prof-a", reason: "对 A 有长期价值", evidence: [{ memoryId: "m2" }] },
      { kind: "create", after: { kind: "insight", title: "跨房间经验", content: "以后优先考虑 SQLite" }, reason: "稳定经验", evidence: [{ memoryId: "m1" }] },
    ],
  };
  const h = makeHarness({ payload });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "review");
  h.dreams.apply(run.id);
  const promoted = h.privateStore.list("prof-a").find((item) => item.promotedFrom === "m2");
  assert.ok(promoted, "m2 被提升到私有库");
  assert.equal(h.room.memories.find((item) => item.id === "m2").promotedToPrivate, promoted.id);
  assert.ok(h.room.memories.some((item) => item.kind === "insight" && item.title === "跨房间经验"));
});

test("reject 只改状态，不动记忆", async () => {
  const h = makeHarness({
    payload: { summary: "x", ops: [{ kind: "archive", targetIds: ["m1"], reason: "x", evidence: [{ memoryId: "m1" }] }] },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  const result = h.dreams.reject(run.id);
  assert.equal(result.rejected, 1);
  assert.equal(result.run.status, "rejected");
  assert.equal(h.room.memories.find((item) => item.id === "m1").status, "active");
});

test("没有候选时不调用模型", async () => {
  const h = makeHarness({ payload: { summary: "x", ops: [] } });
  h.room.memories = [];
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "review");
  assert.deepEqual(run.ops, []);
  assert.equal(h.llm.calls.length, 0);
});
