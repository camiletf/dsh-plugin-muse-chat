import test from "node:test";
import assert from "node:assert/strict";

import {
  validateExtraction, conflictReason, sameTopic, coverageGaps, describeGaps, numbersOf,
  hasDecisionEvidence, objectionAbout, enforceResolution,
  verifyKeyPoint, uncoveredPoints, memoryCoversPoint, describePoints, subjectSimilar,
} from "../lib/runtime/memory-guards.js";

/* v1.8 · 记忆提取的三道程序保障
 *
 * 起因是真机上出过两次归因事故：
 *   · 把两个人不同的主张合并成一条、挂在一个人名下；
 *   · 4 个数字只记了 2 个，两条反对意见整个丢掉。
 * 这些不能只靠提示词，所以要有确定性校验。 */

const mem = (over) => ({
  kind: over.kind || "claim",
  title: over.title || "标题",
  content: over.content || "内容",
  tags: over.tags || [],
  claimedBy: over.claimedBy,
  quote: over.quote,
  sourceMessageId: over.sourceMessageId,
  issueId: over.issueId,
});

/* ---------------- ① 提取校验 ---------------- */

test("claim 没有 claimedBy → 拒收（missing-attribution）", () => {
  const out = validateExtraction(mem({ claimedBy: "" }));
  assert.equal(out.ok, false);
  assert.equal(out.reason, "missing-attribution");
});

test("claim 有归属但没有原话/消息 id → 拒收（missing-evidence）", () => {
  const out = validateExtraction(mem({ claimedBy: "架构师" }));
  assert.equal(out.ok, false);
  assert.equal(out.reason, "missing-evidence");
});

test("claimedBy 写 unknown 时不强制要证据（模型确实不知道是谁）", () => {
  const out = validateExtraction(mem({ claimedBy: "unknown" }));
  assert.equal(out.ok, true);
});

test("有原话或有 sourceMessageId 都能过", () => {
  assert.equal(validateExtraction(mem({ claimedBy: "架构师", quote: "原话" })).ok, true);
  assert.equal(validateExtraction(mem({ claimedBy: "架构师", sourceMessageId: "room-1-m3" })).ok, true);
});

test("decision 和 claim 一样严；lesson / open 不受归因要求约束", () => {
  assert.equal(validateExtraction(mem({ kind: "decision", claimedBy: "" })).reason, "missing-attribution");
  assert.equal(validateExtraction(mem({ kind: "lesson" })).ok, true);
  assert.equal(validateExtraction(mem({ kind: "open" })).ok, true);
});

test("内容为空的条目拒收", () => {
  assert.equal(validateExtraction(null).ok, false);
  assert.equal(validateExtraction({ kind: "lesson", title: "", content: "" }).reason, "empty-content");
});

/* ---------------- ② 冲突检测 ---------------- */

test("同题但数值不同 → 判为冲突（different-values）", () => {
  // v1.9：冲突只认同一个 issueId
  const left = mem({ title: "检索上限 200", content: "hard_cap = 200", issueId: "检索上限" });
  const right = mem({ title: "检索上限 20000", content: "改为 20000", issueId: "检索上限" });
  assert.equal(conflictReason(left, right), "different-values");
});

test("同题且数值相同 → 不算冲突", () => {
  const left = mem({ title: "检索上限 200", content: "hard_cap = 200", tags: ["retrieval"] });
  const right = mem({ title: "检索上限 200", content: "另一个人也说的 200", tags: ["retrieval"] });
  assert.equal(conflictReason(left, right), null);
});

test("一方明确反对 → 判为冲突（opposing-stance）", () => {
  const left = mem({ title: "缓存用 Redis", content: "建议引入 Redis", issueId: "缓存选型" });
  const right = mem({ title: "缓存不用 Redis", content: "我反对引入 Redis", issueId: "缓存选型" });
  assert.equal(conflictReason(left, right), "opposing-stance");
});

test("不同题 → 不是冲突", () => {
  const left = mem({ title: "缓存用 jsonl", content: "x", tags: ["cache"], issueId: "缓存选型" });
  const right = mem({ title: "部署用单机", content: "y", tags: ["deploy"], issueId: "部署形态" });
  assert.equal(conflictReason(left, right), null);
});

/* IBIS：只有 Position 之间才可能冲突 */
test("lesson 不参与冲突（它是知识，不是回答）", () => {
  const left = mem({ kind: "lesson", title: "检索上限实测 200", content: "工具硬上限 200", tags: ["retrieval"], issueId: "检索上限" });
  const right = mem({ kind: "decision", title: "检索上限定 20000", content: "改 20000", tags: ["retrieval"], issueId: "检索上限" });
  assert.equal(conflictReason(left, right), null, "知识 vs 回答 → 不是冲突");
});

test("open 不参与冲突（它是 Issue 本身）", () => {
  const left = mem({ kind: "open", title: "检索上限定多少", content: "待定", tags: ["retrieval"], issueId: "检索上限" });
  const right = mem({ kind: "claim", title: "定 200", content: "200", tags: ["retrieval"], issueId: "检索上限" });
  assert.equal(conflictReason(left, right), null, "Issue vs 它的回答 → 不是冲突");
});

test("同一个 Issue 下的两个 Position 才冲突", () => {
  const left = mem({ kind: "claim", title: "检索上限定 200", content: "200 条", tags: ["r"], issueId: "检索上限" });
  const right = mem({ kind: "decision", title: "检索上限定 20000", content: "20000 条", tags: ["r"], issueId: "检索上限" });
  assert.equal(conflictReason(left, right), "different-values");
});

/* IBIS：判"同题"要求**在回答同一个 Issue**，只认 issueId。
 * 标签/标题相似度不再是依据（v1.9 实测会误连）。 */
test("有 issueId 时按 issueId 判同题（议题身份只有一套）", () => {
  const left = mem({ title: "定 200", tags: ["a"], issueId: "检索上限" });
  const right = mem({ title: "定 20000", tags: ["z"], issueId: "检索上限" });
  const other = mem({ title: "缓存用 jsonl", tags: ["a"], issueId: "缓存选型" });
  assert.equal(sameTopic(left, right), true, "同一个 Issue → 同题（标签不同也算）");
  assert.equal(sameTopic(left, other), false, "不同 Issue → 不同题");
});

test("没有 issueId 一律不算同题（v1.9 只认议题锚点）", () => {
  // 以前还保留「标签 + 标题相似度」的近似，实测把「检索工具硬上限」和
  // 「上限定 200」连成了一组，属于误连。现在没有 issueId 就不判冲突。
  const left = mem({ title: "甲方案", tags: ["a"] });
  const near = mem({ title: "甲方案 变体", tags: ["a", "b"] });
  assert.equal(sameTopic(left, near), false, "没有议题锚点 → 不判同题");
});

/* ---------------- ③ 来源覆盖 ---------------- */

test("数字提取：纯数字与带单位都要捞到", () => {
  const numbers = numbersOf("上限 200，超时 5 分钟，重试 3 次，命中率 82%");
  assert.ok(numbers.includes("200"));
  assert.ok(numbers.includes("5分钟"));
  assert.ok(numbers.includes("3次"));
  assert.ok(numbers.includes("82%"));
});

test("讨论里出现但记忆没覆盖的数字 → 报缺口", () => {
  const scoped = [
    { id: "m1", text: "上限设 200，重试 3 次" },
  ];
  const items = [mem({ content: "上限 200" })];
  const gaps = coverageGaps(scoped, items);
  assert.ok(gaps.numbers.includes("3次"), "3次 没被覆盖：" + gaps.numbers.join(","));
  assert.ok(!gaps.numbers.includes("200"), "200 已覆盖");
});

test("反对意见没被任何记忆提到 → 报缺口", () => {
  const scoped = [{ id: "m1", text: "我反对引入 Redis，因为抖动时更慢，而且多一个要运维的组件。" }];
  const gaps = coverageGaps(scoped, [mem({ content: "缓存层用 jsonl" })]);
  assert.equal(gaps.objections.length, 1);
  assert.ok(describeGaps(gaps).includes("反对意见"));
});

test("覆盖到了就没有缺口", () => {
  const scoped = [{ id: "m1", text: "上限设 200 条。" }];
  const gaps = coverageGaps(scoped, [mem({ content: "上限 200 条" })]);
  assert.deepEqual(gaps.numbers, []);
  assert.deepEqual(gaps.objections, []);
  assert.equal(describeGaps(gaps), "");
});

test("没有材料时返回空缺口，不崩", () => {
  assert.deepEqual(coverageGaps([], []), { numbers: [], objections: [] });
  assert.deepEqual(coverageGaps(null, null), { numbers: [], objections: [] });
});


/* ---------------- v1.8.1：状态兜底 ----------------
 *
 * 真机事故：讨论里有人说「200 不能当护栏用」，那条决定仍被标成 resolved——
 * 之后谁检索都会以为这事谈完了。
 * 规则：**有明确反对、又没有正式决策证据 → 不许 resolved**。 */

const msg = (text, over = {}) => ({ id: over.id || "m1", memberId: over.memberId || "p1", text });

test("有反对意见 + 没有正式决议证据 → resolved 被改成 open", () => {
  const scoped = [
    msg("上限设 200 条。"),
    msg("我反对 200，挡不住 token 爆。", { id: "m2", memberId: "p2" }),
  ];
  const item = { kind: "decision", title: "检索上限定为 200", content: "上限 200 条", claimStatus: "asserted", resolutionStatus: "resolved" };
  assert.equal(enforceResolution(scoped, item), true, "应该被改");
  assert.equal(item.resolutionStatus, "open");
  assert.equal(item.claimStatus, "challenged", "同时标为被挑战，但不删除");
});

test("用户明确拍板 → 保持 resolved", () => {
  const scoped = [
    msg("上限设 200 条。"),
    msg("我反对 200。", { id: "m2", memberId: "p2" }),
    msg("就按 200 定了，不要再讨论。", { id: "m3", memberId: "you" }),
  ];
  const item = { kind: "decision", title: "检索上限定为 200", content: "上限 200 条", claimStatus: "asserted", resolutionStatus: "resolved" };
  assert.equal(enforceResolution(scoped, item), false, "有决议证据就不改");
  assert.equal(item.resolutionStatus, "resolved");
});

test("反对意见说的不是同一组数字 → 不误伤", () => {
  const scoped = [msg("我反对缓存用 Redis。", { id: "m2", memberId: "p2" })];
  const item = { kind: "decision", title: "检索上限定为 200", content: "上限 200 条", claimStatus: "asserted", resolutionStatus: "resolved" };
  assert.equal(enforceResolution(scoped, item), false);
  assert.equal(item.resolutionStatus, "resolved");
});

test("本来就是 open 的不会被改动", () => {
  const scoped = [msg("我反对 200。", { memberId: "p2" })];
  const item = { kind: "claim", title: "上限 200", content: "200", claimStatus: "asserted", resolutionStatus: "open" };
  assert.equal(enforceResolution(scoped, item), false);
});

test("hasDecisionEvidence：只认用户拍板或正式决议措辞", () => {
  assert.equal(hasDecisionEvidence([msg("决定采用方案 B。", { memberId: "you" })]), true);
  assert.equal(hasDecisionEvidence([msg("我觉得方案 B 不错。", { memberId: "p1" })]), false, "建议不算决议");
  assert.equal(hasDecisionEvidence([msg("同意。", { memberId: "p1" })]), false, "附和不算决议");
});

test("objectionAbout：反对句要提到同一个数字才算", () => {
  const item = { title: "上限 200", content: "200 条" };
  assert.equal(objectionAbout([msg("我反对 200，太长。", { memberId: "p2" })], item), true);
  assert.equal(objectionAbout([msg("我反对 Redis。", { memberId: "p2" })], item), false);
});


/* ---------------- 覆盖判据收窄（v1.10.2 真机回归） ----------------
 *
 * 现场：一次真实讨论报出 8 个未覆盖数字
 *   10000、15020、10、5000、10个、20000条、5000条、2147483647
 * 而提取侧只允许 3 条、每条 60 字——这个要求数学上不可能满足，于是永远 incomplete。
 *
 * 现在只要求「带约束语义的句子」里的数字被记住，叙述里的附带数字不再强求。 */

test("叙述里的附带数字不再算缺口", () => {
  const scoped = [{ id: "m1", text: "上次那个问题排查了三轮，第 42 号工单还挂着。" }];
  const gaps = coverageGaps(scoped, [{ title: "无关记忆", content: "讨论得很顺利" }]);
  assert.deepEqual(gaps.numbers, [], "没有约束语义 → 不报缺口");
});

test("带约束语义的数字仍然要抓", () => {
  const scoped = [{ id: "m1", text: "检索上限设为 200 条，超时 30 秒。" }];
  const gaps = coverageGaps(scoped, [{ title: "别的", content: "无关内容" }]);
  assert.ok(gaps.numbers.length > 0, "约束数字要报出来：" + JSON.stringify(gaps.numbers));
});

test("覆盖到了就不报", () => {
  const scoped = [{ id: "m1", text: "检索上限设为 200 条。" }];
  const gaps = coverageGaps(scoped, [{ title: "上限", content: "上限 200 条" }]);
  assert.deepEqual(gaps.numbers, []);
});

test("缺口最多报 5 个（报太多补不完等于没报）", () => {
  const numbers = [101, 202, 303, 404, 505, 606, 707, 808];
  const scoped = [{ id: "m1", text: numbers.map((n) => "上限 " + n + " 条。").join("") }];
  const gaps = coverageGaps(scoped, [{ title: "空", content: "什么都没记" }]);
  assert.ok(gaps.numbers.length <= 5, "最多 5 个：" + gaps.numbers.length);
});

test("反对意见不受收窄影响（一律检查）", () => {
  const scoped = [{ id: "m1", text: "我反对这么做，因为回滚成本没人评估过。" }];
  const gaps = coverageGaps(scoped, [{ title: "别的", content: "讨论很顺利" }]);
  assert.equal(gaps.objections.length, 1, "反对意见必须报出来");
});


/* ---------------- v1.11：模型判语义，程序核证据 ----------------
 *
 * 旧设计的两条错：
 *   · 用正则猜哪个数字重要；
 *   · 只比「字符串有没有出现」，于是「ES 默认窗口 10000」和
 *     「我们把上限定成 10000」被判成同一件事。
 * 现在：模型列 keyPoints 并给 subject/value/quote，程序只核证据、只比 subject+value。 */

const msgOf = (text, over = {}) => ({ id: over.id || "m1", memberId: over.memberId || "p1", name: over.name || "架构师", text });

test("verifyKeyPoint：quote 必须逐字存在", () => {
  const scoped = [msgOf("上限就定 200 条，别再争了。")];
  const ok = verifyKeyPoint({ subject: "上限", value: "200", quote: "上限就定 200 条" }, scoped);
  assert.equal(ok.rejected, undefined, "逐字存在 → 通过");
  assert.equal(ok.sourceMessageId, "m1", "要带上出处");

  const bad = verifyKeyPoint({ subject: "上限", value: "200", quote: "上限就定 300 条" }, scoped);
  assert.equal(bad.rejected, "quote-not-found", "改写过的原话要拒收");
});

test("verifyKeyPoint：发言人对不上要拒收", () => {
  const scoped = [msgOf("上限就定 200 条。", { name: "架构师" })];
  const out = verifyKeyPoint({ subject: "上限", value: "200", speaker: "风险官", quote: "上限就定 200 条" }, scoped);
  assert.equal(out.rejected, "quote-not-found", "不是我说的就不能记在我名下");
});

test("verifyKeyPoint：value 必须在原话里出现", () => {
  const scoped = [msgOf("上限就定 200 条。")];
  const out = verifyKeyPoint({ subject: "上限", value: "20000", quote: "上限就定 200 条" }, scoped);
  assert.equal(out.rejected, "quote-not-found");
});

test("memoryCoversPoint：比 subject+value，不比字符串", () => {
  const esDefault = {
    title: "ES 默认窗口上限 10000", content: "index.max_result_window 默认 10000",
    constraints: [{ subject: "max_result_window 默认值", value: "10000" }],
  };
  // 讨论里争的是「我们的检索上限」，ES 那个 10000 不属于它
  assert.equal(
    memoryCoversPoint(esDefault, { subject: "单次检索条数上限", value: "10000" }),
    false,
    "不同业务对象的同名数字不能算覆盖",
  );
  assert.equal(
    memoryCoversPoint(esDefault, { subject: "max_result_window 默认值", value: "10000" }),
    true,
    "同一个 subject + value 才算覆盖",
  );
});

test("memoryCoversPoint：数值不同不算覆盖", () => {
  const memory = { title: "上限定 200", content: "200 条", constraints: [{ subject: "单次检索条数上限", value: "200" }] };
  assert.equal(memoryCoversPoint(memory, { subject: "单次检索条数上限", value: "20000" }), false);
});

test("uncoveredPoints：只报没被覆盖的，且最多 5 条", () => {
  const memory = { title: "上限定 200", content: "200 条", constraints: [{ subject: "单次检索条数上限", value: "200" }] };
  const points = [
    { subject: "单次检索条数上限", value: "200" },
    ...Array.from({ length: 8 }, (_, i) => ({ subject: "别的约束" + i, value: String(100 + i) })),
  ];
  const missing = uncoveredPoints(points, [memory]);
  assert.equal(missing.length, 5, "最多报 5 条：" + missing.length);
  assert.ok(!missing.some((point) => point.value === "200"), "已覆盖的不该出现");
});

test("describePoints：说清是什么数、多少、谁提的", () => {
  const text = describePoints([{ subject: "单次检索条数上限", value: "200", unit: "条", speaker: "架构师" }]);
  assert.ok(text.includes("单次检索条数上限"), text);
  assert.ok(text.includes("200条"), text);
  assert.ok(text.includes("架构师"), text);
});


/* ---------------- 覆盖匹配的两条真机误报（v1.11.1） ----------------
 *
 * 真机：memoryCoverage.missing = 2，但对应的记忆其实已经存在，只是换了说法。 */

test("换说法的标题也算覆盖（size 是否受…限制 / size 不受…管）", () => {
  const memory = {
    title: "size 不受 max_result_window 管",
    content: "风险分析师指出 size 参数本身不占 result window",
  };
  const point = { type: "constraint", subject: "size 是否受 max_result_window 限制", speaker: "风险分析师" };
  assert.equal(memoryCoversPoint(memory, point), true, "同一件事的两种说法要能匹配上");
});

test("带单位的数值也算覆盖（20000条 / 20000）", () => {
  const memory = { title: "20000 作为单次 size 不可行", content: "20000 条拿不回来" };
  const point = { type: "constraint", subject: "20000 作为单次 size", value: "20000条", speaker: "风险分析师" };
  assert.equal(memoryCoversPoint(memory, point), true, "去掉单位后数字一致就算覆盖");
});

test("数字不同仍然不算覆盖（200 与 20000 不能混）", () => {
  const memory = { title: "上限定 200", content: "200 条" };
  const point = { subject: "单次检索条数上限", value: "20000" };
  assert.equal(memoryCoversPoint(memory, point), false);
});

test("话题不同即使数字相同也不算覆盖", () => {
  const memory = { title: "ES 默认窗口 10000", content: "index.max_result_window 默认 10000" };
  const point = { subject: "单次检索条数上限", value: "10000" };
  assert.equal(memoryCoversPoint(memory, point), false);
});

test("subjectSimilar：同一件事的不同说法要高分，不同事要低分", () => {
  assert.ok(
    subjectSimilar("size 是否受 max_result_window 限制", "size 不受 max_result_window 管") >= 0.6,
    "换说法应当相似",
  );
  assert.ok(
    subjectSimilar("单次检索条数上限", "缓存是否用 Redis") < 0.4,
    "不同话题应当不相似",
  );
});

test("遗留数据带着 issueKey 也不会影响判定（字段已废弃）", () => {
  // 历史房间里的记忆可能还留着 issueKey 字段，不能让它重新变成议题身份
  const left = { kind: "claim", title: "定 200", content: "200", tags: [], issueKey: "检索上限" };
  const right = { kind: "claim", title: "定 20000", content: "20000", tags: [], issueKey: "检索上限" };
  assert.equal(sameTopic(left, right), false, "issueKey 不再参与同题判定");
  assert.equal(conflictReason(left, right), null);
});
