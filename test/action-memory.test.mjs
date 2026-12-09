import test from "node:test";
import assert from "node:assert/strict";
import { memoryOfAction, recordActionMemory } from "../lib/runtime/action-memory.js";

/* 执行结果回灌记忆：成功 → fact，失败 → lesson。
 *
 * 这一层的风险不是"写不出来"，而是"写出一堆同义条目"——
 * 所以重点是去重和措辞诚实（失败就是失败，不能记成"已完成"）。
 */

const proposal = (over = {}) => ({
  id: "prop-1",
  path: "src/cache.js",
  contentChars: 128,
  rationale: "缓存 key 没按类型分",
  proposedBy: "角色 2",
  issueId: "iss-3",
  ...over,
});

const room = () => ({ id: "room-1", memories: [], memoryEvents: [] });

test("成功 → fact，标题说清改了哪个文件", () => {
  const r = room();
  const memory = recordActionMemory({ room: r, proposal: proposal(), outcome: { ok: true, strategy: "executor" }, at: "2026-12-03T04:00:00.000Z" });
  assert.ok(memory);
  assert.equal(memory.kind, "fact");
  assert.match(memory.title, /src\/cache\.js/);
  assert.match(memory.content, /executor/);
  assert.match(memory.content, /缓存 key 没按类型分/);
  assert.equal(memory.claimedBy, "DUEL");
  assert.equal(r.memories.length, 1);
});

test("失败 → lesson，写清原因，并说明有没有回滚", () => {
  const r = room();
  const memory = recordActionMemory({
    room: r,
    proposal: proposal(),
    outcome: { ok: false, reason: "写入内容与批准的内容不一致", rolledBack: true },
    at: "2026-12-03T04:00:00.000Z",
  });
  assert.equal(memory.kind, "lesson");
  assert.match(memory.title, /失败/);
  assert.match(memory.content, /不一致/);
  assert.match(memory.content, /已回滚/);
  assert.equal(r.memories.length, 1);
});

test("失败但没回滚：不能暗示文件已经还原", () => {
  const r = room();
  const memory = recordActionMemory({
    room: r,
    proposal: proposal(),
    outcome: { ok: false, reason: "执行者没有写出文件", rolledBack: false },
    at: "2026-12-03T04:00:00.000Z",
  });
  assert.equal(memory.kind, "lesson");
  assert.doesNotMatch(memory.content, /已回滚/);
});

test("议题归属要带过去：执行结果挂回同一条议题", () => {
  const r = room();
  const memory = recordActionMemory({ room: r, proposal: proposal({ issueId: "iss-3" }), outcome: { ok: true }, at: "2026-12-03T04:00:00.000Z" });
  assert.equal(memory.issueId, "iss-3");
});

test("没有议题归属也能写：不强行造一个 iss-N", () => {
  const r = room();
  const memory = recordActionMemory({ room: r, proposal: proposal({ issueId: null }), outcome: { ok: true }, at: "2026-12-03T04:00:00.000Z" });
  assert.ok(!memory.issueId, "不该凭空造议题 id");
  assert.equal(r.memories.length, 1);
});

test("同一条提议只写一条记忆：重复批准不会堆", () => {
  const r = room();
  const first = recordActionMemory({ room: r, proposal: proposal(), outcome: { ok: true }, at: "2026-12-03T04:00:00.000Z" });
  const again = recordActionMemory({ room: r, proposal: proposal(), outcome: { ok: true }, at: "2026-12-03T04:05:00.000Z" });
  assert.equal(r.memories.length, 1);
  assert.equal(again.id, first.id);
});

test("记忆上留下提议 id，能反查是哪一条改动产生的", () => {
  const r = room();
  const memory = recordActionMemory({ room: r, proposal: proposal({ id: "prop-9" }), outcome: { ok: true }, at: "2026-12-03T04:00:00.000Z" });
  assert.equal(memory.proposalId, "prop-9");
});

test("纯函数：生成条目不写房间", () => {
  const r = room();
  const item = memoryOfAction({ room: r, proposal: proposal(), outcome: { ok: true }, at: "2026-12-03T04:00:00.000Z" });
  assert.ok(item);
  assert.equal(r.memories.length, 0, "memoryOfAction 不该有副作用");
});

test("缺房间或提议：返回 null 而不是抛", () => {
  assert.equal(memoryOfAction({ room: null, proposal: proposal() }), null);
  assert.equal(memoryOfAction({ room: room(), proposal: null }), null);
  assert.equal(recordActionMemory({ room: null, proposal: proposal() }), null);
});
