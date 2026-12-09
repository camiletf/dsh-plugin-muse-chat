import test from "node:test";
import assert from "node:assert/strict";

import {
  consolidate, consolidatableCount, archiveStale, digest,
  MEMORY_STATUS, CONSOLIDATE_MIN_GROUP, ARCHIVE_AFTER_DAYS,
} from "../lib/runtime/memory.js";

/* Collective Memory v1.1 · P1-1：合并与归档
 *
 * 解决的问题：只追加不删除，房间讨论久了 memories 会到几百条；
 * 投影是硬截断，老条目会被挤出但它们并没失效。
 *
 * 两个动作都不丢信息：合并 = 原文全部保留 + 一条 insight 列清单；归档 = 改状态，还能取回。 */

const AT = "2026-11-25T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;

const mem = (over) => ({
  id: over.id,
  kind: over.kind || "claim",
  scope: "room",
  title: over.title || over.id,
  content: over.content || over.title || over.id,
  tags: over.tags || [],
  claimedBy: over.claimedBy || "架构师",
  quote: over.quote || "",
  sourceRefs: over.sourceRefs || [],
  supportingTopics: [],
  status: over.status || MEMORY_STATUS.active,
  validFrom: over.validFrom || AT,
  updatedAt: over.updatedAt || over.validFrom || AT,
  createdAt: over.createdAt || AT,
  relatedIds: [],
});

const roomWith = (memories) => ({ id: "room-c", memories, memoryEvents: [] });

/* ---------------- 合并 ---------------- */

test("同类型同标签满 3 条 → 合并成一条 insight，原文全部保留并指向它", () => {
  const room = roomWith([
    mem({ id: "a", kind: "lesson", title: "大表加索引先验回滚", tags: ["索引"] }),
    mem({ id: "b", kind: "lesson", title: "在线 DDL 要低峰跑", tags: ["索引"] }),
    mem({ id: "c", kind: "lesson", title: "锁等待要提前压测", tags: ["索引"] }),
  ]);
  const result = consolidate(room, { at: AT });

  assert.ok(result.created, "应该产生 insight");
  assert.equal(result.merged, 3);
  assert.equal(result.created.kind, "insight");
  assert.deepEqual(result.created.consolidates, ["a", "b", "c"], "要能回指每一条原文");
  assert.ok(result.created.content.includes("大表加索引先验回滚"), "清单里要有原文标题");

  for (const id of ["a", "b", "c"]) {
    const item = room.memories.find((m) => m.id === id);
    assert.equal(item.status, MEMORY_STATUS.superseded, "原文标为被取代，但不删除");
    assert.equal(item.supersededBy, result.created.id);
    assert.ok(item.validUntil, "要定格失效时间");
  }
  assert.equal(room.memories.length, 4, "3 条原文 + 1 条 insight，一条都没丢");
});

test("不足 3 条不合并", () => {
  const room = roomWith([
    mem({ id: "a", kind: "lesson", tags: ["x"] }),
    mem({ id: "b", kind: "lesson", tags: ["x"] }),
  ]);
  const result = consolidate(room, { at: AT });
  assert.equal(result.created, null);
  assert.equal(room.memories.filter((m) => m.kind === "insight").length, 0);
});

test("决策与事实不参与合并——它们各自独立生效，合并会掩盖分歧", () => {
  const room = roomWith([
    mem({ id: "d1", kind: "decision", tags: ["架构"] }),
    mem({ id: "d2", kind: "decision", tags: ["架构"] }),
    mem({ id: "d3", kind: "decision", tags: ["架构"] }),
    mem({ id: "f1", kind: "fact", tags: ["架构"] }),
    mem({ id: "f2", kind: "fact", tags: ["架构"] }),
    mem({ id: "f3", kind: "fact", tags: ["架构"] }),
  ]);
  const result = consolidate(room, { at: AT });
  assert.equal(result.created, null, "决策/事实不该被合并");
  assert.ok(room.memories.every((m) => m.status === MEMORY_STATUS.active));
});

test("不同标签分组各自独立：只合并最大的那组", () => {
  const room = roomWith([
    mem({ id: "a1", kind: "lesson", tags: ["索引"] }),
    mem({ id: "a2", kind: "lesson", tags: ["索引"] }),
    mem({ id: "a3", kind: "lesson", tags: ["索引"] }),
    mem({ id: "b1", kind: "lesson", tags: ["缓存"] }),
    mem({ id: "b2", kind: "lesson", tags: ["缓存"] }),
  ]);
  const result = consolidate(room, { at: AT });
  assert.equal(result.merged, 3, "只合并索引那组（3 条），缓存那组只有 2 条不动");
  const cached = room.memories.filter((m) => m.id.startsWith("b"));
  assert.ok(cached.every((m) => m.status === MEMORY_STATUS.active), "另一组不受影响");
});

test("已失效/已归档的条目不会被再次合并", () => {
  const room = roomWith([
    mem({ id: "a", kind: "lesson", tags: ["x"], status: MEMORY_STATUS.superseded }),
    mem({ id: "b", kind: "lesson", tags: ["x"], status: MEMORY_STATUS.superseded }),
    mem({ id: "c", kind: "lesson", tags: ["x"], status: MEMORY_STATUS.active }),
  ]);
  assert.equal(consolidatableCount(room), 1);
  assert.equal(consolidate(room, { at: AT }).created, null);
});

test("合并会写 lifecycle 事件，便于重放追溯", () => {
  const room = roomWith([
    mem({ id: "a", kind: "lesson", tags: ["x"] }),
    mem({ id: "b", kind: "lesson", tags: ["x"] }),
    mem({ id: "c", kind: "lesson", tags: ["x"] }),
  ]);
  consolidate(room, { at: AT });
  const types = room.memoryEvents.map((event) => event.type);
  assert.equal(types.filter((t) => t === "memory/consolidated").length, 3, "每条原文一条事件");
  assert.ok(types.includes("memory/verified"), "insight 本身也要有 verified 事件");
});

/* ---------------- 归档 ---------------- */

test("太久没动的非承重记忆被归档，决策与事实不动", () => {
  const old = new Date(Date.parse(AT) - (ARCHIVE_AFTER_DAYS + 10) * DAY).toISOString();
  const room = roomWith([
    mem({ id: "old-claim", kind: "claim", validFrom: old, updatedAt: old }),
    mem({ id: "old-lesson", kind: "lesson", validFrom: old, updatedAt: old }),
    mem({ id: "old-decision", kind: "decision", validFrom: old, updatedAt: old }),
    mem({ id: "old-fact", kind: "fact", validFrom: old, updatedAt: old }),
    mem({ id: "fresh-claim", kind: "claim", validFrom: AT, updatedAt: AT }),
  ]);
  const result = archiveStale(room, { at: AT });

  assert.equal(result.archived, 2, "老的 claim + lesson");
  assert.equal(room.memories.find((m) => m.id === "old-claim").status, MEMORY_STATUS.archived);
  assert.equal(room.memories.find((m) => m.id === "old-lesson").status, MEMORY_STATUS.archived);
  assert.equal(room.memories.find((m) => m.id === "old-decision").status, MEMORY_STATUS.active, "决策是承重的，不归档");
  assert.equal(room.memories.find((m) => m.id === "old-fact").status, MEMORY_STATUS.active, "事实也不归档");
  assert.equal(room.memories.find((m) => m.id === "fresh-claim").status, MEMORY_STATUS.active);
});

test("没到期的不会被归档", () => {
  const recent = new Date(Date.parse(AT) - 5 * DAY).toISOString();
  const room = roomWith([mem({ id: "r", kind: "claim", validFrom: recent, updatedAt: recent })]);
  assert.equal(archiveStale(room, { at: AT }).archived, 0);
});

test("归档会写事件，且不是删除", () => {
  const old = new Date(Date.parse(AT) - (ARCHIVE_AFTER_DAYS + 1) * DAY).toISOString();
  const room = roomWith([mem({ id: "x", kind: "lesson", validFrom: old, updatedAt: old })]);
  archiveStale(room, { at: AT });
  assert.equal(room.memories.length, 1, "条目还在");
  assert.ok(room.memoryEvents.some((event) => event.type === "memory/archived"));
  assert.ok(room.memories[0].archivedAt, "要记归档时间，便于取回");
});

/* ---------------- 与投影的关系 ---------------- */

test("被归档的不进投影（digest 只给 active / disputed）", () => {
  const items = [
    mem({ id: "a", title: "还在用的" }),
    mem({ id: "b", title: "已归档的", status: MEMORY_STATUS.archived }),
  ];
  assert.deepEqual(digest(items).map((item) => item.id), ["a"]);
});

test("合并后的 insight 会进投影，原文不再进", () => {
  const room = roomWith([
    mem({ id: "a", kind: "lesson", title: "经验一", tags: ["x"] }),
    mem({ id: "b", kind: "lesson", title: "经验二", tags: ["x"] }),
    mem({ id: "c", kind: "lesson", title: "经验三", tags: ["x"] }),
  ]);
  consolidate(room, { at: AT });
  const visible = digest(room.memories, { limit: 10 });
  assert.deepEqual(visible.map((item) => item.kind), ["insight"], "只剩 insight 可见");
  assert.ok(!visible.some((item) => item.id === "a"), "原文被取代，不再进投影");
});
