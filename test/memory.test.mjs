import test from "node:test";
import assert from "node:assert/strict";
import {
  MEMORY_KINDS,
  MEMORY_STATUS,
  normalizeItem,
  quoteSupported,
  sourcesOf,
  applyItem,
  rejectItem,
  rebuildFromEvents,
  digest, linkConflict, statusesOf, CLAIM_STATUS, RESOLUTION_STATUS,
  recordStanceChange, currentStances, stanceTimeline,
  normalizeInteraction, normalizeStance, activityTimeline, positionSupport } from "../lib/runtime/memory.js";
import { createJournal } from "../lib/runtime/journal.js";
import { mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AT = "2026-11-25T10:00:00.000Z";

const msg = (name, text) => ({ id: `${name}-${Math.random()}`, name, text });

const room = () => ({ id: "room-x", memories: [], memoryEvents: [] });

const makeItem = (over = {}) => {
  const { id = "mem-1", ...raw } = over;
  return normalizeItem(
    {
      kind: "claim",
      title: "方案 A 成本更低",
      content: "主张者认为方案 A 成本更低",
      tags: ["cost"],
      claimedBy: "主张者",
      quote: "方案A成本更低",
      ...raw,
    },
    { id, roomId: "room-x", at: AT, seq: 1, sourceRefs: ["m1"] },
  );
};

/* ---------------- 模型层约束 ---------------- */

test("fact 现在是合法类型（v1.9：客观事实与主张/决策并列管理）", () => {
  // 架构转变：不要把所有记忆都当成 Fact；但 Fact 本身是独立类型，
  // 由模型产出，且必须带证据（这条约束在 validateMemoryPayload 里）。
  const item = normalizeItem(
    { kind: "fact", title: "接口在 22:05 后返回 500", content: "接口返回 500", claimedBy: "架构师" },
    { id: "mem-x", roomId: "room-x", at: AT, seq: 1 },
  );
  assert.ok(item, "fact 应当被接受");
  assert.equal(item.kind, "fact");
  assert.ok(MEMORY_KINDS.includes("fact"), "fact 在允许产出的类型里");
  assert.ok(MEMORY_KINDS.includes("claim"));
});

test("未知类型被丢弃", () => {
  const item = normalizeItem({ kind: "rumor", title: "x" }, { id: "a", roomId: "r", at: AT });
  assert.equal(item, null);
});

test("字段白名单与长度裁剪", () => {
  const item = normalizeItem(
    {
      kind: "claim",
      title: "  很长的标题  ".repeat(20),
      content: "正文",
      tags: ["Cost", "COST", "cost", "a".repeat(40)],
      claimedBy: "主张者",
      quote: "q",
      secret: "不该保留",
    },
    { id: "mem-1", roomId: "room-x", at: AT, seq: 1, sourceRefs: ["m1"] },
  );
  assert.equal(item.title.length, 60, "标题要截断");
  assert.deepEqual(item.tags, ["cost", "a".repeat(16)], "tags 去重 + 截断");
  assert.ok(!("secret" in item), "白名单外字段不能进来");
  assert.equal(item.status, MEMORY_STATUS.active);
});

/* ---------------- 核对准入 ---------------- */

test("quote 必须能在提出者自己的发言里找到", () => {
  const scoped = [msg("主张者", "我觉得方案A成本更低，但要看实施周期"), msg("反驳者", "成本不是唯一因素")];
  const good = makeItem();
  assert.equal(quoteSupported(scoped, good), true);

  const bad = makeItem({ quote: "这句话谁都没说过" });
  assert.equal(quoteSupported(scoped, bad), false);
});

test("不能借用别人的话：claimedBy 是谁就只能在谁的发言里找", () => {
  const scoped = [msg("反驳者", "方案A成本更低这种说法有问题")];
  const item = makeItem({ claimedBy: "主张者" }); // 主张者没说过
  assert.equal(quoteSupported(scoped, item), false, "不能拿反驳者的话当主张者的原话");
});

/* ---------------- 冲突与失效分离 ---------------- */

test("decision 会被新版取代：旧条保留、定格 validUntil、双向链接", () => {
  const r = room();
  const first = makeItem({ id: "mem-1", kind: "decision", title: "采用方案 A", content: "采用方案 A", quote: "采用方案A" });
  applyItem(r, first, AT);

  const second = makeItem({ id: "mem-2", kind: "decision", title: "采用方案 A", content: "改用方案 B", quote: "改用方案B" });
  applyItem(r, second, "2026-11-25T11:00:00.000Z");

  const old = r.memories.find((item) => item.id === "mem-1");
  const next = r.memories.find((item) => item.id === "mem-2");
  assert.equal(r.memories.length, 2, "旧条不能被删");
  assert.equal(old.status, MEMORY_STATUS.superseded);
  assert.equal(old.supersededBy, "mem-2");
  assert.ok(old.validUntil, "旧条要定格失效时间");
  assert.equal(next.status, MEMORY_STATUS.active);
  assert.equal(next.supersedes, "mem-1");
});

test("claim 永远不会被取代：两条并存、互相关联，谁对谁错不裁决", () => {
  const r = room();
  const a = makeItem({ id: "mem-1", title: "方案 A 成本更低", content: "方案 A 成本更低" });
  applyItem(r, a, AT);
  const b = makeItem({ id: "mem-2", title: "方案 A 成本更低", content: "方案 A 成本更高", quote: "成本更高" });
  applyItem(r, b, AT);

  const first = r.memories.find((item) => item.id === "mem-1");
  const second = r.memories.find((item) => item.id === "mem-2");
  assert.equal(first.status, MEMORY_STATUS.active, "观点不因冲突而失效");
  assert.equal(second.status, MEMORY_STATUS.active);
  assert.deepEqual(second.relatedIds, ["mem-1"], "只建立关联");
  assert.ok(first.relatedIds.includes("mem-2"));
  assert.equal(first.supersededBy, undefined);
});

test("完全重复的条目不再写入，只记 merged 事件", () => {
  const r = room();
  applyItem(r, makeItem({ id: "mem-1" }), AT);
  const again = applyItem(r, makeItem({ id: "mem-2" }), AT);
  assert.equal(again.duplicated, true);
  assert.equal(r.memories.length, 1);
  assert.equal(r.memoryEvents.at(-1).type, "memory/merged");
});

test("核对失败只留 rejected 事件，条目不进库", () => {
  const r = room();
  const candidate = makeItem({ id: "mem-9", quote: "编的原话" });
  rejectItem(r, candidate, AT, "quote-not-found");
  assert.equal(r.memories.length, 0);
  assert.equal(r.memoryEvents.length, 1);
  assert.equal(r.memoryEvents[0].type, "memory/rejected");
  assert.equal(r.memoryEvents[0].meta.reason, "quote-not-found");
});

/* ---------------- 可重建 ---------------- */

test("删掉 memories 后，能从 memoryEvents 全量重建", () => {
  const r = room();
  applyItem(r, makeItem({ id: "mem-1", kind: "decision", title: "采用方案 A", content: "采用方案 A", quote: "采用方案A" }), AT);
  applyItem(r, makeItem({ id: "mem-2", kind: "decision", title: "采用方案 A", content: "改用方案 B", quote: "改用方案B" }), "2026-11-25T11:00:00.000Z");
  applyItem(r, makeItem({ id: "mem-3", title: "另一个观点", content: "另一个观点", quote: "另一个观点" }), AT);

  const snapshot = JSON.parse(JSON.stringify(r.memories));
  const rebuilt = rebuildFromEvents(r.memoryEvents);

  assert.equal(rebuilt.length, snapshot.length, "条数一致");
  for (const original of snapshot) {
    const copy = rebuilt.find((item) => item.id === original.id);
    assert.ok(copy, `应能重建 ${original.id}`);
    assert.equal(copy.status, original.status, `${original.id} 状态一致`);
    assert.equal(copy.kind, original.kind);
    assert.equal(copy.title, original.title);
  }
});

/* ---------------- 投影摘要 ---------------- */

test("digest 只给 active / disputed，按时间倒序，可按类型与标签过滤", () => {
  const items = [
    { id: "a", kind: "claim", status: "active", tags: ["cost"], title: "A" },
    { id: "b", kind: "decision", status: "active", tags: ["arch"], title: "B" },
    { id: "c", kind: "claim", status: "superseded", tags: ["cost"], title: "C" },
    { id: "d", kind: "open", status: "disputed", tags: ["risk"], title: "D" },
  ];
  const all = digest(items, { limit: 10 });
  assert.deepEqual(all.map((item) => item.id), ["d", "b", "a"], "superseded 不进投影，倒序");

  assert.deepEqual(digest(items, { limit: 10, kinds: ["claim"] }).map((i) => i.id), ["a"]);
  assert.deepEqual(digest(items, { limit: 10, tags: ["risk"] }).map((i) => i.id), ["d"]);
  assert.equal(digest(items, { limit: 1 }).length, 1);
});

/* ---------------- journal：账本字段回放时合并 ---------------- */
// 正常运行时 write() 每次都落完整的 room.memoryEvents，不会丢历史。
// 合并是一道防御性兜底：防的是「外部脚本直接 append patch」或
// 「将来新增的写入路径忘了带完整数组」——这两种情况会把旧事件静默抹掉。

const withJournal = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-ledger-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("memoryEvents 回放时合并：不完整的 patch 不会抹掉旧事件", () => {
  withJournal((dir) => {
    const journal = createJournal({ dir });
    const room = { id: "r-ledger", messages: [], memoryEvents: [
      { type: "memory/verified", memoryId: "a", at: "2026-11-25T07:00:00.000Z", item: { id: "a" } },
      { type: "memory/verified", memoryId: "b", at: "2026-11-25T07:00:01.000Z", item: { id: "b" } },
    ] };
    journal.write(room); // 落基线

    // 模拟外部脚本直接 append 了一条只带新增事件的 patch
    appendFileSync(join(dir, "r-ledger.jsonl"), JSON.stringify({
      t: "patch", at: "2026-11-25T07:00:02.000Z",
      set: { memoryEvents: [
        { type: "memory/rejected", memoryId: "x", at: "2026-11-25T07:00:02.000Z", meta: { reason: "quote-not-found" } },
      ] },
      del: [],
    }) + "\n");

    const replayed = createJournal({ dir }).load().rooms.get("r-ledger");
    assert.equal(replayed.memoryEvents.length, 3, "三条都应在：旧的没被覆盖掉");
    assert.deepEqual(replayed.memoryEvents.map((event) => event.memoryId), ["a", "b", "x"], "保序，旧在前");
  });
});

test("memoryEvents 合并会去重：同一条事件重复出现只算一次", () => {
  withJournal((dir) => {
    const event = { type: "memory/verified", memoryId: "a", at: "2026-11-25T07:00:00.000Z", item: { id: "a" } };
    const journal = createJournal({ dir });
    journal.write({ id: "r-dedupe", messages: [], memoryEvents: [event] });
    // 同一条又写了一遍
    appendFileSync(join(dir, "r-dedupe.jsonl"), JSON.stringify({
      t: "patch", at: "2026-11-25T07:00:03.000Z", set: { memoryEvents: [event, event] }, del: [],
    }) + "\n");

    const replayed = createJournal({ dir }).load().rooms.get("r-dedupe");
    assert.equal(replayed.memoryEvents.length, 1, "重复的事件只算一次");
  });
});

test("conclusions 不合并：revision 原地改状态后，回放仍是最新状态", () => {
  withJournal((dir) => {
    const journal = createJournal({ dir });
    const room = { id: "r-conc", messages: [], conclusions: [{ id: "rev1", rev: 1, status: "active" }] };
    journal.write(room);
    // v1 被取代，v2 成为 active
    room.conclusions = [
      { id: "rev1", rev: 1, status: "superseded", supersededBy: "rev2" },
      { id: "rev2", rev: 2, status: "active", supersedes: "rev1" },
    ];
    journal.write(room);

    const replayed = createJournal({ dir }).load().rooms.get("r-conc");
    assert.equal(replayed.conclusions[0].status, "superseded", "旧版不能复活成 active");
    assert.equal(replayed.conclusions.filter((item) => item.status === "active").length, 1, "active 唯一");
  });
});

test("正常运行路径：write() 两次落盘，事件一条不少", () => {
  withJournal((dir) => {
    const journal = createJournal({ dir });
    const room = { id: "r-normal", messages: [], memories: [], memoryEvents: [] };
    journal.write(room);
    room.memoryEvents.push({ type: "memory/verified", memoryId: "a", at: "2026-11-25T07:00:00.000Z", item: { id: "a" } });
    journal.write(room);
    room.memoryEvents.push({ type: "memory/verified", memoryId: "b", at: "2026-11-25T07:00:01.000Z", item: { id: "b" } });
    journal.write(room);

    const replayed = createJournal({ dir }).load().rooms.get("r-normal");
    assert.equal(replayed.memoryEvents.length, 2);
  });
});


/* ---------------- v1.8：冲突登记 + 状态拆分 ---------------- */

const item = (over) => ({
  id: over.id,
  kind: over.kind || "claim",
  title: over.title,
  content: over.content,
  tags: over.tags || [],
  issueId: over.issueId,
  claimedBy: over.claimedBy || "架构师",
  status: over.status || "active",
  ...(over.claimStatus ? { claimStatus: over.claimStatus } : {}),
  ...(over.resolutionStatus ? { resolutionStatus: over.resolutionStatus } : {}),
});

test("同题不同值 → 建立冲突组，两条都标 challenged + open，且都不删除", () => {
  const room = {
    memories: [
      item({ id: "m1", title: "检索上限 200", content: "hard_cap = 200", issueId: "检索上限" }),
      item({ id: "m2", title: "检索上限 20000", content: "改为 20000", issueId: "检索上限" }),
    ],
  };
  const reason = linkConflict(room, room.memories[1], "2026-11-30T00:00:00.000Z");
  assert.equal(reason, "different-values");
  assert.equal(room.memories[0].claimStatus, CLAIM_STATUS.challenged, "旧主张被挑战，但仍然有效");
  assert.equal(room.memories[1].claimStatus, CLAIM_STATUS.challenged);
  assert.equal(room.memories[0].resolutionStatus, RESOLUTION_STATUS.open, "争议未解决");
  assert.equal(room.memories[0].conflictGroup, room.memories[1].conflictGroup, "共用同一个冲突组");
  assert.ok(room.memories[0].conflictGroup, "要有组 id");
  assert.equal(room.memories.length, 2, "不许合并、不许删除");
});

test("不同题不建立冲突组", () => {
  const room = {
    memories: [
      item({ id: "m1", title: "缓存用 jsonl", content: "x", tags: ["cache"] }),
      item({ id: "m2", title: "部署用单机", content: "y", tags: ["deploy"] }),
    ],
  };
  assert.equal(linkConflict(room, room.memories[1]), null);
  assert.equal(room.memories[0].conflictGroup, undefined);
});

test("statusesOf：老数据（只有 status）也能推出两个维度", () => {
  assert.deepEqual(
    statusesOf({ kind: "claim", status: "disputed" }),
    { claimStatus: CLAIM_STATUS.challenged, resolutionStatus: RESOLUTION_STATUS.open },
    "被反对 = challenged + open",
  );
  assert.deepEqual(
    statusesOf({ kind: "decision", status: "active" }),
    { claimStatus: CLAIM_STATUS.asserted, resolutionStatus: RESOLUTION_STATUS.resolved },
    "有决策 = asserted + resolved",
  );
  // 被取代 = 已经有新的结论顶替它 → 争议是 resolved 的（但它自己的历史仍然保留）
  assert.deepEqual(
    statusesOf({ kind: "claim", status: "superseded" }),
    { claimStatus: CLAIM_STATUS.superseded, resolutionStatus: RESOLUTION_STATUS.resolved },
  );
});

test("statusesOf：新字段优先于老 status", () => {
  const out = statusesOf({ kind: "claim", status: "active", claimStatus: "challenged", resolutionStatus: "resolved" });
  assert.equal(out.claimStatus, CLAIM_STATUS.challenged);
  assert.equal(out.resolutionStatus, RESOLUTION_STATUS.resolved);
});

test("被反对的主张仍然是「live」（不因被挑战而失效）", () => {
  const item = { kind: "claim", claimStatus: CLAIM_STATUS.challenged, status: "active" };
  assert.equal(statusesOf(item).claimStatus, CLAIM_STATUS.challenged);
  assert.notEqual(item.status, "superseded", "被反对不等于被取代");
});


/* ================= v1.12：Issue / Position / StanceEvent =================
 *
 * 真机场景：风险分析师第 1 轮主张 20000，第 2 轮改口「也主张 200，撤 20000」。
 * 旧模型表示不出来——两条 claim 数值相同、判不出冲突，也看不出他改过主意。
 *
 * 三个实体：Issue（议题）/ Position（方案）/ StanceEvent（立场变化，只追加）。 */

const position = (over) => ({
  id: over.id,
  kind: over.kind || "claim",
  issueId: over.issueId || "检索上限",
  title: over.title,
  content: over.content || over.title,
  claimedBy: over.claimedBy,
  constraints: over.value ? [{ subject: "单次检索条数上限", value: over.value }] : [],
  status: "active",
  createdAt: over.createdAt || "2026-12-01T00:00:00.000Z",
});
/** 仅测试用：按 issue + value 归一，用来搭 fixture。生产代码里 Position id 只能由 Registry 分配。 */
const pid = (item) => {
  const value = (item.constraints && item.constraints[0] && item.constraints[0].value) || item.title || "";
  return `pos-${item.issueId || "x"}-${value}`;
};


test("recordStanceChange：同一成员换方案 → 追加一条立场变化", () => {
  const first = { ...position({ id: "m1", title: "上限定 20000", claimedBy: "风险分析师", value: "20000" }) };
  first.positionId = pid(first);
  const room = { memories: [first], memoryEvents: [], stanceEvents: [] };

  const later = { ...position({ id: "m2", title: "也主张 200，撤 20000", claimedBy: "风险分析师", value: "200", createdAt: "2026-12-01T02:00:00.000Z" }) };
  later.positionId = pid(later);
  room.memories.push(later);

  const event = recordStanceChange(room, later, "2026-12-01T02:00:00.000Z");
  assert.ok(event, "应该产生一条事件");
  assert.equal(event.type, "stance/changed");
  assert.equal(event.member, "风险分析师");
  assert.equal(event.from.value, "20000");
  assert.equal(event.to.value, "200");
  assert.equal(room.stanceEvents.length, 1);
  assert.ok(room.memoryEvents.some((entry) => entry.type === "stance/changed"), "memoryEvents 里也要留痕");
});

test("recordStanceChange：立场没变就不记（不能每次发言都追加）", () => {
  const first = { ...position({ id: "m1", title: "上限定 200", claimedBy: "架构师", value: "200" }) };
  first.positionId = pid(first);
  const room = { memories: [first], memoryEvents: [], stanceEvents: [] };

  const again = { ...position({ id: "m2", title: "再说一次 200", claimedBy: "架构师", value: "200", createdAt: "2026-12-01T03:00:00.000Z" }) };
  again.positionId = pid(again);
  room.memories.push(again);

  assert.equal(recordStanceChange(room, again), null, "同一个 Position 重复表态不算变化");
  assert.equal(room.stanceEvents.length, 0);
});

test("recordStanceChange：不同成员之间不算立场变化", () => {
  const architect = { ...position({ id: "m1", title: "上限 200", claimedBy: "架构师", value: "200" }) };
  architect.positionId = pid(architect);
  const room = { memories: [architect], memoryEvents: [], stanceEvents: [] };

  const risk = { ...position({ id: "m2", title: "上限 20000", claimedBy: "风险分析师", value: "20000" }) };
  risk.positionId = pid(risk);
  room.memories.push(risk);

  assert.equal(recordStanceChange(room, risk), null, "两个人各说各的不叫改主意");
});

test("currentStances / stanceTimeline：读模型", () => {
  const first = { ...position({ id: "m1", title: "上限定 20000", claimedBy: "风险分析师", value: "20000" }) };
  first.positionId = pid(first);
  const room = { memories: [first], memoryEvents: [], stanceEvents: [] };
  const later = { ...position({ id: "m2", title: "也主张 200", claimedBy: "风险分析师", value: "200", createdAt: "2026-12-01T02:00:00.000Z" }) };
  later.positionId = pid(later);
  room.memories.push(later);
  recordStanceChange(room, later, "2026-12-01T02:00:00.000Z");

  const current = currentStances(room, "检索上限");
  assert.equal(current.length, 1, "每位成员只保留最新立场");
  assert.equal(current[0].to.value, "200");

  const timeline = stanceTimeline(room, "检索上限");
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].from.value, "20000");
});


/* ================= v1.13：统一的活动读模型 =================
 *
 * 两种「态度事件」以前各存各的：
 *   stanceEvents —— A 对**某个方案**的态度变化
 *   interactions —— A 对**某个成员**的挑战/支持/补充
 * 现在统一成同一个形状，界面和检索只需要读一个入口。 */

test("normalizeInteraction：成员间的挑战归一成统一事件", () => {
  const event = normalizeInteraction({
    id: "ix-1", at: "2026-12-01T01:00:00.000Z", kind: "challenge",
    from: "风险分析师", to: "架构师", topic: "上限", quote: "我反对",
  });
  assert.equal(event.source, "interaction");
  assert.equal(event.actor, "风险分析师");
  assert.deepEqual(event.target, { type: "member", name: "架构师" });
  assert.equal(event.change, "challenge");
});

test("normalizeStance：立场变化归一成统一事件", () => {
  const event = normalizeStance({
    at: "2026-12-01T02:00:00.000Z", memoryId: "m2", issueId: "检索上限", member: "风险分析师",
    from: { positionId: "pos-a", title: "20000", value: "20000" },
    to: { positionId: "pos-b", title: "200", value: "200" },
  });
  assert.equal(event.source, "stance");
  assert.equal(event.actor, "风险分析师");
  assert.equal(event.target.type, "position");
  assert.equal(event.target.id, "pos-b");
  assert.equal(event.change, "changed");
});

test("activityTimeline：两种事件合并后按时间正序", () => {
  const room = {
    interactions: [{ id: "ix-1", at: "2026-12-01T01:00:00.000Z", kind: "challenge", from: "风险分析师", to: "架构师" }],
    stanceEvents: [{
      at: "2026-12-01T02:00:00.000Z", memoryId: "m2", issueId: "检索上限", member: "风险分析师",
      from: { positionId: "pos-a", title: "20000" }, to: { positionId: "pos-b", title: "200" },
    }],
  };
  const timeline = activityTimeline(room);
  assert.equal(timeline.length, 2, "两种事件都要出现");
  assert.equal(timeline[0].source, "interaction", "早的在前");
  assert.equal(timeline[1].source, "stance");
});

test("activityTimeline：按议题过滤时保留成员间事件（它们没有议题字段）", () => {
  const room = {
    interactions: [{ id: "ix-1", at: "2026-12-01T01:00:00.000Z", kind: "support", from: "A", to: "B" }],
    stanceEvents: [
      { at: "2026-12-01T02:00:00.000Z", memoryId: "m2", issueId: "检索上限", member: "A", from: { positionId: "p1" }, to: { positionId: "p2" } },
      { at: "2026-12-01T03:00:00.000Z", memoryId: "m3", issueId: "缓存选型", member: "A", from: { positionId: "p3" }, to: { positionId: "p4" } },
    ],
  };
  const timeline = activityTimeline(room, { issueId: "检索上限" });
  assert.equal(timeline.length, 2, "一个立场事件 + 一条成员间事件");
  assert.ok(timeline.every((event) => event.source !== "stance" || event.issueId === "检索上限"));
});

test("positionSupport：谁支持哪个 Position", () => {
  const architect = { ...position({ id: "m1", title: "上限定 200", claimedBy: "架构师", value: "200" }) };
  architect.positionId = pid(architect);
  const risk = { ...position({ id: "m2", title: "我也主张 200", claimedBy: "风险分析师", value: "200" }) };
  risk.positionId = pid(risk);
  const old = { ...position({ id: "m3", title: "主张 20000", claimedBy: "风险分析师", value: "20000", createdAt: "2026-11-30T00:00:00.000Z" }) };
  old.positionId = pid(old);
  // 20000 那条已经被 200 取代
  old.status = "superseded";

  const room = { memories: [architect, risk, old] };
  const support = positionSupport(room, "检索上限");
  assert.equal(support.length, 1, "只剩一个活跃 Position：" + JSON.stringify(support));
  assert.equal(support[0].supporters.length, 2, "两个人支持同一个方案");
  assert.deepEqual([...support[0].supporters].sort(), ["架构师", "风险分析师"].sort());
});

test("positionSupport：不同议题分开统计", () => {
  const one = { ...position({ id: "m1", issueId: "检索上限", title: "200", claimedBy: "架构师", value: "200" }) };
  one.positionId = pid(one);
  const two = { ...position({ id: "m2", issueId: "缓存选型", title: "用 Redis", claimedBy: "架构师", value: "" }) };
  two.positionId = pid(two);
  const room = { memories: [one, two] };
  assert.equal(positionSupport(room, "检索上限").length, 1);
  assert.equal(positionSupport(room, "缓存选型").length, 1);
});

/* ---------------- 证据链：精确来源（P2） ---------------- */

test("sourcesOf：把 quote 精确落回到具体消息（不再只是一个布尔）", () => {
  const scoped = [
    { id: "m-a", name: "主张者", text: "我觉得方案A成本更低，但要看实施周期" },
    { id: "m-b", name: "反驳者", text: "成本不是唯一因素" },
  ];
  const out = sourcesOf(scoped, makeItem());
  assert.deepEqual(out.ids, ["m-a"], "必须指向说出这句话的那一条");
  assert.equal(out.via, "quote");
});

test("sourcesOf：一条结论综合多条发言 → 返回多个 id", () => {
  const scoped = [
    { id: "m-a", name: "主张者", text: "方案A成本更低，这点我坚持" },
    { id: "m-b", name: "反驳者", text: "成本不是唯一因素" },
    { id: "m-c", name: "主张者", text: "另外方案A成本更低也有数据支撑" },
  ];
  const out = sourcesOf(scoped, makeItem());
  assert.deepEqual(out.ids.sort(), ["m-a", "m-c"], "数组的意义：一条结论可能来自多条消息");
});

test("sourcesOf：只在 claimedBy 本人的消息里找", () => {
  const scoped = [{ id: "m-b", name: "反驳者", text: "方案A成本更低这种说法有问题" }];
  assert.deepEqual(sourcesOf(scoped, makeItem()).ids, [], "不能拿反驳者的话当主张者的来源");
});

test("sourcesOf：quote 命中不到时退回 content，仍只认本人", () => {
  const scoped = [{ id: "m-a", name: "主张者", text: "主张者认为方案 A 成本更低，我同意" }];
  const item = makeItem({ quote: "这句谁都没说过", content: "主张者认为方案A成本更低" });
  const out = sourcesOf(scoped, item);
  assert.deepEqual(out.ids, ["m-a"]);
  assert.equal(out.via, "content");
});

test("sourcesOf：完全对不上 → 空数组（宁可承认追溯不到，也不编 id）", () => {
  const scoped = [{ id: "m-a", name: "主张者", text: "今天天气不错" }];
  const out = sourcesOf(scoped, makeItem({ quote: "无关的话", content: "也无关" }));
  assert.deepEqual(out.ids, []);
  assert.equal(out.via, "none");
});
