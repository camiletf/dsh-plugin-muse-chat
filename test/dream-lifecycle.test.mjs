import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDreams, createDreamStore } from "../lib/runtime/dream.js";
import { createPrivateStore } from "../lib/runtime/memory.js";

const at = "2026-12-11T00:00:00.000Z";
const mem = (id) => ({
  id, kind: "claim", scope: "room", title: `标题 ${id}`, content: `内容 ${id}`,
  tags: [], status: "active", sourceRefs: [], createdAt: at, updatedAt: at,
});

const payload = {
  summary: "merge",
  ops: [{
    kind: "merge", targetIds: ["m1", "m2"], after: { title: "合并", content: "x" },
    reason: "重复", evidence: [{ memoryId: "m1" }],
  }],
};

function harness({ dir = null } = {}) {
  const base = dir || mkdtempSync(join(tmpdir(), "muse-dream-life-"));
  const room = {
    id: "r1", sessionId: "s1", name: "房间一", status: "done", activeRun: false,
    participants: [{ id: "p1", name: "A", profileId: "prof-a" }],
    memories: [mem("m1"), mem("m2")], memoryEvents: [],
  };
  const store = { rooms: new Map([["r1", room]]), persist() {} };
  const privateStore = createPrivateStore({ dir: base });
  const llm = {
    stream() {
      return (async function* () {
        yield { type: "text-delta", text: JSON.stringify(payload) };
      })();
    },
  };
  const dreamStore = createDreamStore({ dir: base });
  const dreams = createDreams({ store, privateStore, dreams: dreamStore, getLlm: () => llm });
  return { dir: base, room, store, dreams, dreamStore };
}

test("启动恢复：遗留 running 变 interrupted，不再假装在跑", () => {
  const base = mkdtempSync(join(tmpdir(), "muse-dream-recover-"));
  const store = createDreamStore({ dir: base });
  store.save({
    id: "dream-stale-running", at, updatedAt: at, status: "running", scope: "room",
    roomIds: ["r1"], profileIds: [], baseVersion: "x", ops: [],
  });
  // 重新创建服务会触发恢复
  createDreams({
    store: { rooms: new Map(), persist() {} },
    privateStore: createPrivateStore({ dir: base }),
    dreams: store,
    getLlm: () => null,
  });
  const recovered = store.get("dream-stale-running");
  assert.equal(recovered.status, "interrupted");
  assert.match(recovered.error, /进程重启/);
});

test("pendingCount：只数 review 里还 pending 的 op", async () => {
  const h = harness();
  assert.equal(h.dreams.pendingCount({ roomId: "r1" }), 0);
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(h.dreams.pendingCount({ roomId: "r1" }), 1);
  h.dreams.reject(run.id);
  assert.equal(h.dreams.pendingCount({ roomId: "r1" }), 0);
});

test("run 记录 trigger / roomName，自动与手动可区分", async () => {
  const h = harness();
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1", trigger: "auto" });
  assert.equal(run.trigger, "auto");
  assert.equal(run.roomName, "房间一");
});

test("保留策略：run 文件最多留 200 条", () => {
  const base = mkdtempSync(join(tmpdir(), "muse-dream-retain-"));
  const store = createDreamStore({ dir: base });
  for (let index = 0; index < 205; index += 1) {
    store.save({
      id: "run-" + index, at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      status: "review", scope: "room", roomIds: ["r1"], profileIds: [], ops: [],
    });
  }
  assert.equal(store.list({ limit: 1000 }).length, 200);
  // 最新的保留，最旧的被裁掉
  assert.ok(store.get("run-204"));
  assert.equal(store.get("run-0"), null);
});
