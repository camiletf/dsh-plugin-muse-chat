import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDreams, createDreamStore } from "../lib/runtime/dream.js";
import { createPrivateStore } from "../lib/runtime/memory.js";

/* Dream 质量回归夹具（Q 阶段）
 *
 * 不是模型评测：用固定 LLM 输出复现「重复 / 矛盾 / 无操作 / 越权 / 非法类型」五类输入，
 * 锁定从 prompt → 校验 → 应用的行为。模型换了以后，这些语义边界不能变。
 */

const at = "2026-12-11T00:00:00.000Z";
const mem = (id, over = {}) => ({
  id, kind: "claim", scope: "room", title: `标题 ${id}`, content: `内容 ${id}`,
  tags: [], status: "active", sourceRefs: [], createdAt: at, updatedAt: at, ...over,
});

function runFixture({ memories, response, privateItems = [] }) {
  const dir = mkdtempSync(join(tmpdir(), "muse-dream-eval-"));
  const room = {
    id: "r1", sessionId: "s1", name: "房间", status: "done", activeRun: false,
    participants: [{ id: "p1", name: "A", profileId: "prof-a" }],
    memories, memoryEvents: [], messages: [],
  };
  const store = { rooms: new Map([["r1", room]]), persist() {} };
  const privateStore = createPrivateStore({ dir });
  for (const item of privateItems) privateStore.append(item.owner, item, at);
  const llm = {
    stream() {
      return (async function* () {
        yield { type: "text-delta", text: JSON.stringify(response) };
      })();
    },
  };
  const dreams = createDreams({
    store, privateStore, dreams: createDreamStore({ dir }), getLlm: () => llm,
  });
  return { room, privateStore, dreams };
}

test("eval：重复主张 → 合并 insight，原条 superseded", async () => {
  const h = runFixture({
    memories: [
      mem("m1", { kind: "claim", title: "SQLite 够用", content: "中小规模用 SQLite" }),
      mem("m2", { kind: "claim", title: "SQLite 足够", content: "中小规模用 SQLite 就行" }),
    ],
    response: {
      summary: "合并重复",
      ops: [{
        kind: "merge", targetIds: ["m1", "m2"],
        after: { title: "SQLite 适合中小规模", content: "两条主张一致" },
        reason: "同一结论",
        evidence: [{ memoryId: "m1" }, { memoryId: "m2" }],
      }],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "review");
  h.dreams.apply(run.id);
  const insight = h.room.memories.find((item) => item.kind === "insight");
  assert.ok(insight);
  assert.equal(h.room.memories.find((item) => item.id === "m1").status, "superseded");
  assert.equal(h.room.memories.find((item) => item.id === "m2").supersededBy, insight.id);
});

test("eval：新旧结论冲突 → supersede 保留旧条历史", async () => {
  const h = runFixture({
    memories: [
      mem("old", { kind: "claim", title: "用方案 A" }),
      mem("next", { kind: "claim", title: "改用方案 B" }),
    ],
    response: {
      summary: "替换旧结论",
      ops: [{
        kind: "supersede", targetIds: ["old"], byId: "next",
        reason: "有了新结论", evidence: [{ memoryId: "next" }],
      }],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  h.dreams.apply(run.id);
  assert.equal(h.room.memories.find((item) => item.id === "old").status, "superseded");
  assert.equal(h.room.memories.find((item) => item.id === "old").supersededBy, "next");
});

test("eval：模型说无事可做 → 不改记忆", async () => {
  const h = runFixture({
    memories: [mem("m1"), mem("m2")],
    response: { summary: "没有需要整理的", ops: [] },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "review");
  assert.deepEqual(run.ops, []);
  assert.deepEqual(h.room.memories.map((item) => item.status), ["active", "active"]);
});

test("eval：模型编造 id → run failed，不写库", async () => {
  const h = runFixture({
    memories: [mem("m1")],
    response: {
      summary: "乱来",
      ops: [{ kind: "archive", targetIds: ["m404"], reason: "清理", evidence: [{ memoryId: "m1" }] }],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "failed");
  assert.match(run.error, /未知|不可操作/);
  assert.equal(h.room.memories[0].status, "active");
});

test("eval：decision/fact 不允许 merge，非法类型直接失败", async () => {
  const h = runFixture({
    memories: [
      mem("d1", { kind: "decision", title: "定 SQLite" }),
      mem("f1", { kind: "fact", title: "实测 1ms" }),
    ],
    response: {
      summary: "非法合并",
      ops: [{
        kind: "merge", targetIds: ["d1", "f1"], after: { title: "合并" },
        reason: "重复", evidence: [{ memoryId: "d1" }],
      }],
    },
  });
  const run = await h.dreams.runNow({ scope: "room", roomId: "r1" });
  assert.equal(run.status, "failed");
  assert.match(run.error, /不允许 merge/);
  assert.equal(h.room.memories.find((item) => item.id === "d1").status, "active");
});
