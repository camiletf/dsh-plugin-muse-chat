import test from "node:test";
import assert from "node:assert/strict";

import {
  identityOf,
  normalizePositionName,
  identityConflicts,
  resolvePosition,
  hasPosition,
  positionRegistryOf,
  positionRegistryBrief,
  stripSpeakerNames,
  equivalentPositionOf,
  canCreatePosition,
} from "../lib/runtime/positions.js";

/* Position Registry（P2 验收 · 确定性层）
 *
 * 要防的是**方案身份碎片化**：同一个方案换个说法就变成一个新 Position，
 * 于是「谁支持谁」「谁改口了」永远接不上。
 *
 * 解析优先级（positions.js）：
 *   ① 同一 Issue 下 identity（subject|value|unit）全等 → 复用
 *   ② 同一 Issue 下规范化标题全等，且无身份冲突 → 复用
 *   ④ 其余 → 新建 provisional（id 由程序分配）
 *
 * 设计原则仍是 Zep 那条：**拿不准就留两个节点，不贸然合并**。
 * 所以这组测试同时锁「该合的合」「不该合的不合」。
 */

const room = () => ({ positionRegistry: [], positionSeq: 0 });

const P = (over = {}) => ({ title: "上限定 200", constraints: [{ subject: "单次检索条数上限", value: "200", unit: "条" }], issueId: "iss-1", ...over });

// ---------------------------------------------------------------- 身份三元组

test("identity = subject|value|unit，value 缺失就没有身份", () => {
  assert.equal(identityOf(P()), "单次检索条数上限|200|条");
  assert.equal(identityOf({ constraints: [{ subject: "A", value: "200", unit: "条" }] }), "a|200|条");
  assert.equal(identityOf({ constraints: [{ subject: "A", unit: "条" }] }), "", "没有 value 就不算有身份");
  assert.equal(identityOf(null), "");
});

test("单位大小写不影响身份，但数值必须逐字相同", () => {
  const upper = identityOf({ constraints: [{ subject: "容量", value: "2", unit: "GB" }] });
  const lower = identityOf({ constraints: [{ subject: "容量", value: "2", unit: "gb" }] });
  assert.equal(upper, lower, "单位大小写不该造成碎片");

  const base = identityOf({ constraints: [{ subject: "容量", value: "2", unit: "gb" }] });
  const spelled = identityOf({ constraints: [{ subject: "容量", value: "2GB", unit: "" }] });
  assert.notEqual(base, spelled, "2 和 2GB 目前**不**等价——这是已知缺口，见文档");
});

test("identityConflicts 只在两边都有值且不等时成立", () => {
  assert.equal(identityConflicts("a|x|", "a|x|"), false);
  assert.equal(identityConflicts("a|x|", "a|y|"), true);
  assert.equal(identityConflicts("", "a|y|"), false, "一边没身份不算冲突");
  assert.equal(identityConflicts(null, "a|y|"), false);
});

// ------------------------------------------------------------ ① identity 命中

test("① 标题完全不同，但身份三元组一致 → 复用同一个 Position", () => {
  const r = room();
  const first = resolvePosition(r, P(), "t1");
  const second = resolvePosition(r, P({ title: "size 就按 200 来" }), "t2");

  assert.equal(first.created, true);
  assert.equal(second.created, false, "换了标题也必须复用");
  assert.equal(second.positionId, first.positionId);
  assert.equal(second.reason, "identity");
  assert.equal(positionRegistryOf(r).length, 1);

  // 命中后 provisional 会被确认
  assert.equal(positionRegistryOf(r)[0].provisional, false);
});

// -------------------------------------------------------- ② 规范化名称命中

test("② 身份查不到时退回「规范化标题全等」，但必须同 Issue 且不冲突", () => {
  const r = room();
  const first = resolvePosition(r, { title: "上限设 200 条", issueId: "iss-1" }, "t1");
  const second = resolvePosition(r, { title: "上限设 200 条！", issueId: "iss-1" }, "t2");
  assert.equal(second.created, false);
  assert.equal(second.positionId, first.positionId);
  assert.equal(second.reason, "normalized-name", "标点差异要能被规范化吃掉");
});

test("② 同标题但身份冲突 → 不能合并（数值不同就是两个方案）", () => {
  const r = room();
  const a = resolvePosition(r, P(), "t1");
  const b = resolvePosition(r, P({ constraints: [{ subject: "单次检索条数上限", value: "20000", unit: "条" }] }), "t2");
  assert.equal(b.created, true, "200 和 20000 是两个方案，绝不能合并");
  assert.notEqual(b.positionId, a.positionId);
});

// ------------------------------------------------------------- 不该合并的情形

test("跨 Issue 同名不能合并（Position 归属 Issue）", () => {
  const r = room();
  const a = resolvePosition(r, P({ title: "上限设 200", issueId: "iss-1" }), "t1");
  const b = resolvePosition(r, P({ title: "上限设 200", issueId: "iss-2" }), "t2");
  assert.equal(b.created, true);
  assert.notEqual(b.positionId, a.positionId);
});

test("完全没有身份的候选，只能靠标题；标题不同就是两个节点", () => {
  const r = room();
  const a = resolvePosition(r, { title: "用 jsonl", issueId: "iss-1" }, "t1");
  const b = resolvePosition(r, { title: "结构化日志更好", issueId: "iss-1" }, "t2");
  assert.equal(b.created, true, "保守不合并");
  assert.notEqual(b.positionId, a.positionId);
});

// ------------------------------------------------------------------ id 分配

test("id 由程序分配且单调递增，模型不参与命名", () => {
  const r = room();
  const a = resolvePosition(r, P(), "t1");
  const b = resolvePosition(r, P({ constraints: [{ subject: "x", value: "1", unit: "" }] }), "t2");
  assert.match(a.positionId, /^pos-\d+$/);
  assert.equal(a.positionId, "pos-1");
  assert.equal(b.positionId, "pos-2");
  assert.equal(r.positionSeq, 2);
});

test("hasPosition 只在注册表里查得到时为真", () => {
  const r = room();
  const a = resolvePosition(r, P(), "t1");
  assert.equal(hasPosition(r, a.positionId), true);
  assert.equal(hasPosition(r, "pos-99"), false);
});

test("positionRegistryBrief 给模型的是 id + 标题", () => {
  const r = room();
  resolvePosition(r, P(), "t1");
  const brief = positionRegistryBrief(r, 10);
  assert.deepEqual(brief, [{ positionId: "pos-1", title: "上限定 200" }]);
});

test("normalizePositionName 抹掉标点与空白", () => {
  assert.equal(normalizePositionName("上限定 200 条！"), normalizePositionName("上限定200条"));
});

// -------------------------------------------------- 已知缺口：必须显式记录

test("已知缺口：subject 由模型自由生成，换个说法就判不成同一身份", () => {
  // 这不是 bug 的"期望行为"，而是当前实现的**已知局限**，
  // 用测试钉在这里，避免有人以为身份匹配是稳的。
  const r = room();
  const a = resolvePosition(r, {
    title: "缓存用本地 LRU",
    constraints: [{ subject: "缓存实现", value: "512", unit: "MB" }],
    issueId: "iss-1",
  }, "t1");
  const b = resolvePosition(r, {
    title: "缓存还是走进程内那个",
    constraints: [{ subject: "缓存容量", value: "512", unit: "MB" }],
    issueId: "iss-1",
  }, "t2");
  assert.equal(b.created, true, "subject 不同 → 判成两个方案（当前实现如此）");
  assert.notEqual(b.positionId, a.positionId);
});

/* ---------------- Position 不含 Speaker（P2.1 数据模型修正） ----------------
 *
 * 数据模型：
 *   Position = 方案本身（positionId / issueId / title / subject / value / unit）
 *   Claim    = 谁对哪个方案表态（speakerId / stance / quote）
 *
 * 说话人写进标题会污染第②层（规范化名称匹配）：
 *   两个人提**同一个无约束方案** → 标题只差人名 → 判成两个方案。
 * 有约束时身份三元组能救回来，无约束时救不回来。
 */

const withSpeakers = () => ({
  positionRegistry: [],
  positionSeq: 0,
  participants: [{ name: "技术架构师" }, { name: "风险分析师" }],
});

test("两个人提同一个无约束方案 → 必须复用同一个 Position", () => {
  const r = withSpeakers();
  const a = resolvePosition(r, { title: "技术架构师主张日志用 jsonl", issueId: "iss-1" }, "t1");
  const b = resolvePosition(r, { title: "风险分析师主张日志用 jsonl", issueId: "iss-1" }, "t2");
  assert.equal(b.created, false, "同一个方案不该因为换了个人提就变成两个");
  assert.equal(b.positionId, a.positionId);
  assert.equal(positionRegistryOf(r).length, 1);
});

test("stripSpeakerNames 精确摘名，不会把方案内容一起切掉", () => {
  assert.equal(stripSpeakerNames("技术架构师主张日志用 jsonl", ["技术架构师", "风险分析师"]), "主张日志用 jsonl");
  assert.equal(stripSpeakerNames("风险分析师：缓存用 Redis", ["风险分析师"]), "缓存用 Redis");
  // 长名字优先：不能先被「架构师」切一半
  assert.equal(stripSpeakerNames("技术架构师说的", ["架构师", "技术架构师"]), "说的");
  // 不是成员的名字不该被动
  assert.equal(stripSpeakerNames("外部顾问建议 X", ["技术架构师"]), "外部顾问建议 X");
});

test("说话人在结构里，但不在 Position 身份里", () => {
  const r = withSpeakers();
  const a = resolvePosition(r, {
    title: "上限 200 条",
    constraints: [{ subject: "单次条数上限", value: "200", unit: "条", speaker: "技术架构师" }],
    issueId: "iss-1",
    proposedBy: "技术架构师",
  }, "t1");
  assert.equal(a.created, true);
  const entry = positionRegistryOf(r)[0];
  assert.equal(entry.proposedBy, "技术架构师", "最初提出者可以记，但不参与判定");
  assert.equal(entry.identity, "单次条数上限|200|条", "身份三元组里没有 speaker");

  // 换个人提同一个方案：身份一命中就复用，proposedBy 仍然是第一个
  const b = resolvePosition(r, {
    title: "风险分析师主张上限 200 条",
    constraints: [{ subject: "单次条数上限", value: "200", unit: "条", speaker: "风险分析师" }],
    issueId: "iss-1",
    proposedBy: "风险分析师",
  }, "t2");
  assert.equal(b.created, false);
  assert.equal(positionRegistryOf(r)[0].proposedBy, "技术架构师", "proposedBy 不因后来者覆盖");
});

test("摘掉人名之后标题仍不同 → 仍然分开（不做语义猜测）", () => {
  const r = withSpeakers();
  const a = resolvePosition(r, { title: "技术架构师主张日志用 jsonl", issueId: "iss-1" }, "t1");
  const b = resolvePosition(r, { title: "技术架构师建议日志采用 jsonl 格式", issueId: "iss-1" }, "t2");
  assert.equal(b.created, true, "只摘人名不猜语义，谓语不同仍视为两个（留给第③层）");
  assert.notEqual(b.positionId, a.positionId);
});

/* ---------------- propose 的等价校验（P3.2 补丁） ----------------
 *
 * 模型偶尔会把"其实已有方案"的表态判成 propose。照它新建，Position 凭空多一个，
 * 而"他改过主意"也跟着丢了。所以在新建之前先问：注册表里有没有等价方案？
 *
 * 判定必须确定性且保守——尤其**数字不同绝不合并**（200 vs 20000 二元组覆盖率很高，
 * 但它们是两个互斥方案）。
 */

const eqRoom = () => ({
  positionRegistry: [
    { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
    { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    { positionId: "pos-3", title: "日志用 jsonl", issueId: "iss-2" },
    { positionId: "pos-4", title: "日志用纯文本", issueId: "iss-2" },
  ],
});

test("等价校验：同名与「改为」这类改写都要合并", () => {
  const r = eqRoom();
  assert.equal(equivalentPositionOf(r, "上限 200 条", "iss-1").positionId, "pos-1");
  assert.equal(equivalentPositionOf(r, "上限改为 200 条", "iss-1").positionId, "pos-1");
  assert.equal(equivalentPositionOf(r, "20000 条上限", "iss-1").positionId, "pos-2");
});

test("等价校验：包含关系与语序变化都要合并", () => {
  const r = eqRoom();
  assert.equal(equivalentPositionOf(r, "日志用 jsonl 格式", "iss-2").positionId, "pos-3");
  assert.equal(equivalentPositionOf(r, "日志用纯文本", "iss-2").positionId, "pos-4");
});

test("等价校验：数字不同绝不合并（200 vs 20000 是互斥方案）", () => {
  const r = eqRoom();
  assert.equal(equivalentPositionOf(r, "上限 500 条", "iss-1"), null);
  assert.equal(equivalentPositionOf(r, "上限 20000 条", "iss-1").positionId, "pos-2", "20000 要能对上 pos-2");
  assert.equal(equivalentPositionOf(r, "上限 200 条", "iss-1").positionId, "pos-1", "200 要能对上 pos-1");
});

test("等价校验：不同方案不合并", () => {
  const r = eqRoom();
  assert.equal(equivalentPositionOf(r, "日志用纯文本", "iss-2").positionId, "pos-4");
  assert.equal(equivalentPositionOf(r, "缓存用 Redis", "iss-1"), null);
});

test("等价校验：过短的串没有辨识度，不参与判定", () => {
  const r = eqRoom();
  assert.equal(equivalentPositionOf(r, "200", "iss-1"), null);
  assert.equal(equivalentPositionOf(r, "", "iss-1"), null);
});

test("等价校验：跨 Issue 不合并（P2 契约不变）", () => {
  const r = eqRoom();
  assert.equal(equivalentPositionOf(r, "上限 200 条", "iss-2"), null);
});

/* ---------------- Position 准入门槛（P4.3） ----------------
 *
 * 真机（房间 44f67cc4）里 6 个 Position 有 4 个是脏的：
 *   pos-3 / pos-4  同一条 **fact** 被注册了两次，只差单位 "-" 与 "条"
 *   pos-5          「窗口取值未定义」——说的是"讨论里没说什么"，不是方案
 *
 * 根因不是标题写得好不好，是**准入没有门槛**：recordMemories 对所有记忆都调 resolvePosition。
 */

test("准入：只有挂在真实议题下的 claim / decision 才可能是 Position", () => {
  assert.equal(canCreatePosition({ kind: "claim", issueId: "iss-1" }), true);
  assert.equal(canCreatePosition({ kind: "decision", issueId: "iss-1" }), true);
  for (const kind of ["fact", "lesson", "open", "unknown"]) {
    assert.equal(canCreatePosition({ kind, issueId: "iss-1" }), false, kind);
  }
  assert.equal(canCreatePosition(null), false);
  // 0.161：未归属的主张是合法的，但它没有"回答哪个问题"，所以不产生 Position
  assert.equal(canCreatePosition({ kind: "claim", issueId: null }), false, "未归属 → 无 Position");
  assert.equal(canCreatePosition({ kind: "claim", issueId: "" }), false);
  assert.equal(canCreatePosition({ kind: "claim", issueId: "topic:检索" }), false, "伪锚点不算锚点");
});

test("准入：事实不会长成 Position（真机 pos-4 的成因）", () => {
  const room = { positionRegistry: [], positionSeq: 0 };
  const fact = {
    kind: "fact",
    title: "max_result_window 默认值是 10000",
    constraints: [{ subject: "index.max_result_window 默认值", value: "10000", unit: "条" }],
    issueId: "",
  };
  // recordMemories 现在的写法：不是 Position 就不调 resolvePosition
  const resolved = canCreatePosition(fact) ? resolvePosition(room, fact, "t1") : null;
  assert.equal(resolved, null);
  assert.equal(positionRegistryOf(room).length, 0, "事实不该进 Position Registry");
});

test("准入：元陈述没有身份时被拒绝，并留下记录", () => {
  const room = { positionRegistry: [], positionSeq: 0 };
  const out = resolvePosition(room, { title: "窗口取值未定义", issueId: "iss-2" }, "t1");
  assert.equal(out, null, "元陈述不是方案");
  assert.equal(positionRegistryOf(room).length, 0);
  assert.equal(room.positionRejected.length, 1);
  assert.equal(room.positionRejected[0].reason, "meta-statement");
});

test("准入：带身份的陈述即使措辞含糊也放行（双条件，不搞一刀切）", () => {
  const room = { positionRegistry: [], positionSeq: 0 };
  const out = resolvePosition(room, {
    title: "窗口取值未定义，先按 20000 试",
    constraints: [{ subject: "窗口取值", value: "20000", unit: "条" }],
    issueId: "iss-2",
  }, "t1");
  assert.ok(out, "有身份就该建");
  assert.equal(out.created, true);
});

test("身份：单位占位符「-」等同于空单位（真机 pos-3/pos-4 的分裂成因）", () => {
  assert.equal(
    identityOf({ constraints: [{ subject: "x", value: "10000", unit: "-" }] }),
    identityOf({ constraints: [{ subject: "x", value: "10000", unit: "" }] }),
  );
  // 但真实不同的单位仍然要区分
  assert.notEqual(
    identityOf({ constraints: [{ subject: "x", value: "5", unit: "分钟" }] }),
    identityOf({ constraints: [{ subject: "x", value: "5", unit: "秒" }] }),
  );
});

test("身份：同 subject+value，单位从「-」变成「条」时合并成同一个 Position", () => {
  const room = { positionRegistry: [], positionSeq: 0 };
  const a = resolvePosition(room, {
    title: "max_result_window 默认 10000",
    constraints: [{ subject: "index.max_result_window 默认值", value: "10000", unit: "-" }],
    issueId: "",
  }, "t1");
  const b = resolvePosition(room, {
    title: "max_result_window 默认值是 10000",
    constraints: [{ subject: "index.max_result_window 默认值", value: "10000", unit: "条" }],
    issueId: "",
  }, "t2");
  assert.equal(b.positionId, a.positionId, "占位符单位不该造出第二个 Position");
  assert.equal(b.created, false);
  assert.equal(positionRegistryOf(room).length, 1);
});
