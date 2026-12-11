import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedStore } from "../lib/runtime/memory.js";
import { createDreams, createDreamStore } from "../lib/runtime/dream.js";
import { createPrivateStore } from "../lib/runtime/memory.js";
import { createProjection } from "../lib/runtime/projection.js";

const at = "2026-12-11T00:00:00.000Z";
const mem = (id, over = {}) => ({
  id, kind: "claim", scope: "room", title: `标题 ${id}`, content: `内容 ${id}`,
  tags: ["storage"], status: "active", sourceRefs: [], createdAt: at, updatedAt: at, ...over,
});

const llmFor = (payload) => ({
  stream() {
    return (async function* () {
      yield { type: "text-delta", text: JSON.stringify(payload) };
    })();
  },
});

test("shared store：append / update / remove 都能重放", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-shared-"));
  const store = createSharedStore({ dir });
  store.append(mem("s1", { scope: "shared" }), at);
  store.append(mem("s2", { scope: "shared" }), at);
  assert.equal(store.list().length, 2);
  store.update("s1", { status: "archived", archivedAt: at }, at);
  assert.deepEqual(store.list().map((item) => item.id), ["s2"]);
  store.remove("s2", at);
  assert.equal(store.list().length, 0);

  const reloaded = createSharedStore({ dir });
  assert.equal(reloaded.list().length, 0);
  assert.equal(reloaded.get("s1", { includeInactive: true }).status, "archived");
});

test("room dream 可以把 claim 提升到 shared，撤销会删掉共享副本", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-shared-promote-"));
  const sharedStore = createSharedStore({ dir });
  const room = {
    id: "r1", sessionId: "s1", name: "房间一", status: "done", activeRun: false,
    participants: [{ id: "p1", name: "A", profileId: "prof-a" }],
    memories: [mem("m1")], memoryEvents: [],
  };
  const store = { rooms: new Map([["r1", room]]), persist() {} };
  const privateStore = createPrivateStore({ dir });
  const dreams = createDreams({
    store, privateStore, sharedStore, dreams: createDreamStore({ dir }),
    getLlm: () => llmFor({
      summary: "提升到共享",
      ops: [{ kind: "promote", targetIds: ["m1"], owner: "shared", reason: "跨房间有用", evidence: [{ memoryId: "m1" }] }],
    }),
  });
  const run = await dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "review", run.error);
  dreams.apply(run.id);
  const promoted = sharedStore.list().find((item) => item.promotedFrom === "m1");
  assert.ok(promoted);
  assert.equal(promoted.scope, "shared");
  assert.equal(room.memories[0].promotedToShared, promoted.id);

  dreams.rollback(run.id);
  assert.equal(sharedStore.list().length, 0);
  assert.equal(room.memories[0].promotedToShared, undefined);
});

test("shared scope：shared dream 可以合并共享条目并撤销", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-shared-dream-"));
  const sharedStore = createSharedStore({ dir });
  sharedStore.append(mem("s1", { scope: "shared" }), at);
  sharedStore.append(mem("s2", { scope: "shared" }), at);
  const store = { rooms: new Map(), persist() {} };
  const dreams = createDreams({
    store, sharedStore, privateStore: createPrivateStore({ dir }), dreams: createDreamStore({ dir }),
    getLlm: () => llmFor({
      summary: "合并共享",
      ops: [{ kind: "merge", targetIds: ["s1", "s2"], after: { title: "共享结论", content: "x" }, reason: "重复", evidence: [{ memoryId: "s1" }] }],
    }),
  });
  const run = await dreams.runNow({ scope: "shared" });
  assert.equal(run.status, "review");
  assert.equal(run.roomName, "共享记忆");
  dreams.apply(run.id);
  const insight = sharedStore.list().find((item) => item.createdBy === "dream");
  assert.ok(insight);
  assert.equal(sharedStore.get("s1", { includeInactive: true }).status, "superseded");
  dreams.rollback(run.id);
  assert.deepEqual(sharedStore.list().map((item) => item.id).sort(), ["s1", "s2"]);
});

test("投影会把 shared 记忆召回到所有房间", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-shared-proj-"));
  const sharedStore = createSharedStore({ dir });
  sharedStore.append(mem("s1", { scope: "shared", tags: ["rust"], title: "共享的 Rust 经验" }), at);
  const projection = createProjection({ store: {}, sharedStore });
  const room = { memories: [], topics: [], messages: [], topic: "rust", participants: [{ id: "p1", name: "A" }] };
  const member = { id: "p1", name: "A", profileId: "prof-a", capabilities: ["rust"] };
  const block = projection.speakContext(room, member, "rust").block;
  assert.match(block.relevant, /共享的 Rust 经验/);
});
