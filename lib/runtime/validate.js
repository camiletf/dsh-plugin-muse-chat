/**
 * Muse 群聊 · 模型输出校验（Collective Memory v1.3）
 *
 * 原则：**不能只判断 JSON.parse 成功就算数**。
 *
 *   · 结构根本不对（不是对象、必填字段全缺）→ 返回 ok:false，上层用修正提示词重试；
 *   · 局部有问题（4 条候选里 1 条没有 title）→ 丢掉那 1 条，把问题记进 problems，
 *     其余照常入库。宁可保住 3 条，也不因为 1 条坏数据整批丢弃。
 *
 * 所以返回值统一是 { ok, value, problems }：
 *   ok           这一批能不能用
 *   value        能用的那部分（已规范化）
 *   problems     非致命问题，给界面看
 */

import { MEMORY_KINDS, ALL_MEMORY_KINDS } from "./memory.js";
import { INTERACTION_KINDS } from "./interactions.js";
import { ISSUE_RELATIONS } from "./issues.js";

const clamp = (value, max) => String(value ?? "").trim().slice(0, max);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * 结论任务：按形状校验。
 *
 * 形状决定必填的数组字段：
 *   verdict → consensus / divergences / open
 *   roster  → points
 *   single  → evidence
 */
const SHAPE_FIELDS = Object.freeze({
  verdict: ["facts", "consensus", "divergences", "open"],
  roster: ["points"],
  single: ["evidence"],
});

export function validateConclusion(parsed, shape = "verdict", { fields = null } = {}) {
  const problems = [];
  if (!isObject(parsed)) {
    return { ok: false, value: null, problems: ["输出不是 JSON 对象"] };
  }
  const answer = typeof parsed.answer === "string" ? clamp(parsed.answer, 80) : "";
  const expected = fields || SHAPE_FIELDS[shape] || SHAPE_FIELDS.verdict;
  const present = expected.filter((field) => Array.isArray(parsed[field]));
  if (!answer && present.length === 0) {
    return {
      ok: false,
      value: null,
      problems: [`缺少 ${expected.join(" / ")} 与 answer，无法作为结论`],
    };
  }
  if (present.length === 0) problems.push(`${shape} 形状下 ${expected.join(" / ")} 都不是数组，按空结论处理`);

  const value = { answer: answer || null };
  for (const field of expected) {
    const rows = Array.isArray(parsed[field]) ? parsed[field] : [];
    if (!Array.isArray(parsed[field])) continue;
    const kept = rows.filter((row) => isObject(row));
    if (kept.length !== rows.length) problems.push(`${field} 里有 ${rows.length - kept.length} 条不是对象，已丢弃`);
    value[field] = kept;
  }
  return { ok: true, value, problems };
}

/**
 * 记忆任务：校验候选列表。
 *
 * fact 由证据推导（promoteToFact），模型不许直接产 —— 这里直接拒掉。
 */
export function validateMemoryPayload(parsed) {
  const problems = [];
  if (!isObject(parsed)) {
    return { ok: false, value: [], problems: ["输出不是 JSON 对象"] };
  }
  if (!Array.isArray(parsed.memories)) {
    // 明确给了空数组是合法结果（这次没什么值得记的）；字段缺失才算结构问题
    if (parsed.memories === undefined) {
      return { ok: false, value: [], problems: ['缺少 "memories" 字段'] };
    }
    return { ok: false, value: [], problems: ['"memories" 不是数组'] };
  }

  /**
   * Issue-first（v1.9）：先收议题，再把 Position 归进去。
   * 议题缺失时，后面会根据 memories 里的 issueId 自动补建。
   */
  const issues = [];
  const issueProblems = [];
  for (const row of Array.isArray(parsed.issues) ? parsed.issues.slice(0, 6) : []) {
    if (!isObject(row)) continue;
    const id = clamp(row.id, 40);
    const question = clamp(row.question || row.title || row.text, 80);
    if (!id) {
      problems.push("议题缺少 id，已丢弃");
      continue;
    }
    /**
     * v1.33：议题必须带 `relation` / `matches`。
     *
     * 之前 schema 里根本没有这两个字段，`resolveIssue` 只能把一切当 new_issue，
     * 于是「四分支语义解析」只是一行默认值。
     *
     * 缺字段/非法值记进 `issueProblems`（给调用方决定有界重试还是显式降级），
     * 但**议题本身仍然保留**——它可能已经挂了记忆，丢掉议题等于丢记忆。
     */
    const relation = clamp(row.relation, 24).toLowerCase();
    const matches = clamp(row.matches, 40);
    const label = question || id;
    if (!relation) {
      issueProblems.push(`议题「${label}」缺少 relation`);
    } else if (!ISSUE_RELATIONS.includes(relation)) {
      issueProblems.push(`议题「${label}」的 relation 非法（${relation}）`);
    } else if ((relation === "same_issue" || relation === "related_issue") && !matches) {
      issueProblems.push(`议题「${label}」声明 ${relation} 但没有 matches`);
    }
    /**
     * 判定依据（0.164）：三个布尔 + 两条短文本，用来审计「为什么判成这个关系」。
     * 不是必填——模型偶尔会漏；缺了不影响判定，但不能编造。
     */
    const boolOf = (value) => (value === true ? true : value === false ? false : undefined);
    const judgment = {
      subjectMatch: boolOf(row.subjectMatch),
      decisionVariableMatch: boolOf(row.decisionVariableMatch),
      scopeMatch: boolOf(row.scopeMatch),
      distinguishingDifference: clamp(row.distinguishingDifference, 60) || undefined,
      evidence: clamp(row.evidence, 80) || undefined,
    };
    issues.push({ id, question: question || id, relation: relation || null, matches, judgment });
  }

  const usable = [];
  for (const row of parsed.memories.slice(0, 8)) {
    if (!isObject(row)) {
      problems.push("候选不是对象");
      continue;
    }
    const kind = clamp(row.kind, 16).toLowerCase();
    // v1.9：fact 现在是合法类型——它是**客观事实**，与主张/论据/决策并列管理。
    // 仍然要求它带证据（evidence 或 quote），否则等于让模型猜。
    if (kind === "fact") {
      const evidence = clamp(row.evidence || row.evidenceRef || row.quote, 120);
      const title = clamp(row.title, 60);
      if (!title) {
        problems.push("fact 缺少 title，已丢弃");
        continue;
      }
      if (!evidence) {
        problems.push(`fact「${title}」没有证据（evidence/quote），已丢弃`);
        continue;
      }
    }
    if (!MEMORY_KINDS.includes(kind) && kind !== "fact") {
      const hint = ALL_MEMORY_KINDS.includes(kind) ? `${kind} 不能由提取产出` : "未知类型";
      problems.push(`${hint}「${kind || "空"}」，已丢弃`);
      continue;
    }
    const title = clamp(row.title, 60);
    if (!title) {
      problems.push("候选缺少 title，已丢弃");
      continue;
    }
    const claimedBy = clamp(row.claimedBy, 24);
    const quote = clamp(row.quote, 120);
    // 除 open 以外都要说清是谁提的：没有归属的记忆无法核对
    if (!claimedBy && kind !== "open") {
      problems.push(`「${title}」没有 claimedBy，已丢弃`);
      continue;
    }
    // Position 必须挂在议题上——这是判「两条在打架」的唯一可靠依据。
    const tagList = Array.isArray(row.tags) ? row.tags.map((tag) => clamp(tag, 16)).filter(Boolean).slice(0, 4) : [];
    // 只有 Position 需要议题锚点：lesson 是知识、fact 是客观事实，都不挂在议题上。
    //
    // **不再伪造 `topic:` 锚点**（0.161）。以前没有 issueId 时生成 `topic:<tag>`，
    // 那个 id 不在 Issue Registry 里，本质是第二套身份——和 issueKey 同类的问题，
    // 只是它在生效。现在：没有就是 null，标 `issueLinkStatus: unassigned`，
    // 记忆照常落库，但**不参与议题级判定**。
    const isPosition = kind === "claim" || kind === "decision";
    const declaredIssueId = clamp(row.issueId, 40);
    // 历史/模型给的 topic: 一律不认，避免伪锚点从别的入口混进来
    const usableIssueId = declaredIssueId && !declaredIssueId.startsWith("topic:") ? declaredIssueId : "";
    const issueId = isPosition ? (usableIssueId || null) : null;
    const issueLinkStatus = isPosition && !usableIssueId ? "unassigned" : undefined;
    // 标签只在"未归属"时当作辅助线索，**绝不参与身份匹配**
    const topicHint = isPosition && !usableIssueId
      ? (tagList[0] || title.slice(0, 8) || undefined)
      : undefined;
    usable.push({
      kind,
      title,
      content: clamp(row.content, 240) || title,
      tags: tagList,
      claimedBy,
      quote,
      scope: row.scope === "private" ? "private" : "room",
      // v1.9：这些字段以前被白名单丢掉，导致状态/冲突组永远是空的
      issueId,
      issueLinkStatus,
      topicHint,
      sourceMessageId: clamp(row.sourceMessageId, 80),
      claimStatus: clamp(row.claimStatus, 16),
      resolutionStatus: clamp(row.resolutionStatus, 16),
      conflictGroup: clamp(row.conflictGroup, 40),
      evidence: clamp(row.evidence || row.evidenceRef || "", 120),
      // v1.11：约束槽位（subject + value + 出处）
      constraints: Array.isArray(row.constraints) ? row.constraints.slice(0, 6) : [],
    });
  }
  /**
   * keyPoints：模型列的「这轮讨论里必须记住的东西」——事实/约束/观点/分歧/决策。
   *
   * 它们**不是记忆**，而是覆盖检查的对照表：
   * 模型负责判断"什么重要"，程序负责核验"证据是否真实"，两者职责分开。
   */
  const keyPoints = [];
  for (const row of Array.isArray(parsed.keyPoints) ? parsed.keyPoints.slice(0, 12) : []) {
    if (!isObject(row)) continue;
    const subject = clamp(row.subject || row.text || "", 40);
    if (!subject) continue;
    keyPoints.push({
      type: clamp(row.type, 16) || "constraint",
      subject,
      value: clamp(row.value, 24) || "",
      unit: clamp(row.unit, 8) || "",
      speaker: clamp(row.speaker || row.claimedBy, 24) || "",
      quote: clamp(row.quote, 120) || "",
      sourceMessageId: clamp(row.sourceMessageId, 80) || "",
    });
  }

  // Issue-first：把议题一起带出去，调用方先建议题再挂 Position
  return { ok: true, value: usable, issues, issueProblems, keyPoints, problems };
}

/** 关系任务：校验立场候选（引用的真实性由 verifyInteraction 再核一次）。 */
export function validateRelationPayload(parsed) {
  const problems = [];
  if (!isObject(parsed)) {
    return { ok: false, value: [], problems: ["输出不是 JSON 对象"] };
  }
  if (!Array.isArray(parsed.interactions)) {
    if (parsed.interactions === undefined) {
      return { ok: false, value: [], problems: ['缺少 "interactions" 字段'] };
    }
    return { ok: false, value: [], problems: ['"interactions" 不是数组'] };
  }

  const usable = [];
  for (const row of parsed.interactions.slice(0, 6)) {
    if (!isObject(row)) {
      problems.push("候选不是对象");
      continue;
    }
    const kind = clamp(row.kind, 16).toLowerCase();
    if (!INTERACTION_KINDS.includes(kind)) {
      problems.push(`未知关系类型「${kind || "空"}」，已丢弃`);
      continue;
    }
    const from = clamp(row.from, 24);
    const to = clamp(row.to, 24);
    const quote = clamp(row.quote, 120);
    if (!from || !to) {
      problems.push("缺少 from / to，已丢弃");
      continue;
    }
    if (!quote) {
      problems.push(`${from}→${to} 没有原话，已丢弃`);
      continue;
    }
    usable.push({ kind, from, to, quote, topic: clamp(row.topic, 60) });
  }
  return { ok: true, value: usable, problems };
}

/**
 * 严重程度：这一批失败该记 retryable 还是 permanent。
 *
 * 解析失败、结构缺失 → 可能是模型抖动，值得重试；
 * 校验通过但一条都没剩（全被丢弃）→ 不算失败，是「这次确实没什么可记的」。
 */
export const failureKind = (result) => (result && result.ok ? null : "retryable_failed");

/**
 * 论据裁决的校验：只放行「成员和方案都在名单里」的条目。
 * quote 的逐字核对由调用方再用原始消息验一遍（程序只管证据）。
 */
export function validateStancePayload(parsed, { positions = [], members = [] } = {}) {
  if (!isObject(parsed) || !Array.isArray(parsed.arguments)) {
    return { ok: false, value: [], problems: ['缺少 "arguments" 数组'] };
  }
  const allowedPositions = new Set((Array.isArray(positions) ? positions : []).map((item) => item.positionId));
  const allowedMembers = new Set((Array.isArray(members) ? members : []).map((item) => String(item || "").trim()));
  const value = [];
  const problems = [];

  for (const row of parsed.arguments.slice(0, 10)) {
    if (!isObject(row)) continue;
    const kind = String(row.kind || "").trim();
    const member = clamp(row.member, 24);
    const messageId = clamp(row.messageId, 80);
    const strength = ["weak", "medium", "strong"].includes(row.strength) ? row.strength : "medium";
    const quote = clamp(row.quote, 80);
    if (!allowedMembers.has(member)) { problems.push("未知成员"); continue; }
    if (!messageId) { problems.push("缺少 messageId"); continue; }
    if (!quote) { problems.push("缺少 quote"); continue; }

    /* support / oppose：对已登记方案表态，**禁止 proposal** */
    if (kind === "support" || kind === "oppose") {
      const positionId = clamp(row.positionId, 40);
      if (!allowedPositions.has(positionId)) { problems.push(`未知方案「${positionId}」`); continue; }
      value.push({ kind, member, messageId, quote, strength, positionId });
      continue;
    }

    /* switch_support：from/to 双引用，**禁止 proposal** */
    if (kind === "switch_support") {
      const from = clamp(row.from, 40);
      const to = clamp(row.to, 40);
      if (!allowedPositions.has(from) || !allowedPositions.has(to)) {
        problems.push(`switch 的 from/to 必须都是已登记方案（${from} → ${to}）`);
        continue;
      }
      if (from === to) { problems.push("from 与 to 相同，不是转移"); continue; }
      value.push({ kind, member, messageId, quote, strength, from, to });
      continue;
    }

    /* propose：只允许新方案，**禁止 positionId**，且必须是短语 */
    if (kind === "propose") {
      const proposal = clamp(row.proposal, 40);
      if (!proposal) { problems.push("propose 缺少 proposal"); continue; }
      if (proposal.length > 24) { problems.push(`proposal 太长（${proposal.length} 字），要求是短语`); continue; }
      if (/(撤回|改口|放弃|转而|改为支持)/.test(proposal)) {
        problems.push("proposal 里出现转移动作词——这种句子应走 switch_support");
        continue;
      }
      value.push({ kind, member, messageId, quote, strength, proposal });
      continue;
    }

    problems.push(`未知 kind「${kind || "空"}」`);
  }

  return { ok: true, value, problems };
}