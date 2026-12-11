/**
 * Muse 群聊 · 记忆条目（Collective Memory v1.0 · M3）
 *
 * 三条原则（对应 spec 的 P0）：
 *   1. 只做 ADD：新条目追加，旧条目不改内容，只改状态；
 *   2. Claim 与 Fact 分离：提取模型只能产出 claim / decision / lesson / open，
 *      **fact 不在这里产出**——它需要外部证据（文件、日志）比对，留给后续路径；
 *   3. 观点冲突与事实失效分离：
 *      - decision 会被新版 decision 取代（superseded，旧条保留、定格 validUntil）
 *      - claim / lesson / open 永远不会被取代，只可能被标 disputed（两条并存）
 *
 * 记忆的一切变化都记进 room.memoryEvents[]（即 Event Store），
 * 因此 room.memories[] 是可以从事件全量重放的物化结果。
 */

import { bodyOf } from "./util.js";
import { stripSpeakerNames, canCreatePosition, resolvePosition } from "./positions.js";
import { STANCE_EVENT_TYPES, STANCE_SOURCE, stanceFactKeyOf } from "./beliefs.js";
import { arbitrateStance, mergeSources } from "./stance-arbiter.js";
import { conflictReason } from "./memory-guards.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 提取模型允许产出的类型（v1.9）。
 *
 * 架构转变：**不要把所有记忆都当成 Fact 来管**。四类并列：
 *   fact     客观事实（有证据）——不是"某人的主张"
 *   claim    个人主张 / Position（必须挂在议题上）
 *   decision 决策（选定了哪个 Position）
 *   lesson   经验观察（Knowledge，不参与冲突）
 *   open     尚未解决的议题（Issue 本身）
 */
export const MEMORY_KINDS = Object.freeze(["fact", "claim", "decision", "lesson", "open"]);

/** 全部类型（含保留的 fact，仅用于读取历史数据）。 */
export const ALL_MEMORY_KINDS = Object.freeze(["claim", "fact", "decision", "lesson", "open", "insight"]);

export const MEMORY_STATUS = Object.freeze({
  active: "active",
  disputed: "disputed",
  superseded: "superseded",
  rejected: "rejected",
  // 归档：仍然有效，但太久没用到，暂时不进投影（还能按需取回）
  archived: "archived",
});

/**
 * 主张状态：这条断言**在争论里处于什么位置**。
 *   asserted    还没人反对
 *   challenged  有人提了相反/不同的说法（仍然有效，不是失效）
 *   superseded  被更新的决策或结论取代
 *
 * 注意：被反对 ≠ 从历史里消失。这是 v1.8 与旧 `status` 最大的区别。
 */
export const CLAIM_STATUS = Object.freeze({
  asserted: "asserted",
  challenged: "challenged",
  superseded: "superseded",
});

/**
 * 解决状态：这个争议**谈完了没有**。
 *   open      还没有明确结论
 *   resolved  有明确证据（用户确认 / 共同决议）说明谈完了
 *
 * 与 claimStatus 正交：一条 challenged 的主张可以是 open 也可以是 resolved；
 * 一条 resolved 的争议里，双方的历史主张仍然保留。
 */
export const RESOLUTION_STATUS = Object.freeze({
  open: "open",
  resolved: "resolved",
});

/**
 * 给老数据补上两个维度（只读派生，不写回）。
 * 旧 `status` 把「被反对」和「已失效」混在一起，这里拆开。
 */
export function statusesOf(item) {
  if (!item) return { claimStatus: CLAIM_STATUS.asserted, resolutionStatus: RESOLUTION_STATUS.open };
  const claimStatus = item.claimStatus
    || (item.status === MEMORY_STATUS.superseded ? CLAIM_STATUS.superseded
      : item.status === MEMORY_STATUS.disputed ? CLAIM_STATUS.challenged
        : CLAIM_STATUS.asserted);
  const resolutionStatus = item.resolutionStatus
    || (item.kind === "open" ? RESOLUTION_STATUS.open
      : claimStatus === CLAIM_STATUS.challenged ? RESOLUTION_STATUS.open
        : RESOLUTION_STATUS.resolved);
  return { claimStatus, resolutionStatus };
}

/**
 * 立场变化事件（v1.12）：**派生**，不让模型再判一次。
 *
 * 场景：风险分析师第 1 轮主张 20000，第 2 轮改口「也主张 200，撤 20000」。
 * 以前模型里表示不出来——两条 claim 数值相同，判不出冲突，也看不出他改过主意。
 *
 * 现在的规则（确定性）：
 *   同一成员 + 同一议题 + Position 变了 → 追加一条 `stance/changed`。
 *   **只在变化时追加**，每次发言都记会把日志淹掉。
 *
 * 只增不改：旧 Position 仍然保留，事件里记着 from/to，随时能追溯。
 */
export function recordStanceChange(room, item, at = new Date().toISOString()) {
  if (!room || !item) return null;
  if (item.kind !== "claim" && item.kind !== "decision") return null;
  const issueId = String(item.issueId || "").trim();
  if (!issueId || !item.positionId) return null;
  const speaker = String(item.claimedBy || "").trim();
  if (!speaker) return null;

  // 同一个议题里，这位成员「上一条还活着的主张」
  const previous = (Array.isArray(room.memories) ? room.memories : [])
    .filter((candidate) => candidate
      && candidate.id !== item.id
      && (candidate.kind === "claim" || candidate.kind === "decision")
      && String(candidate.issueId || "").trim() === issueId
      && String(candidate.claimedBy || "").trim() === speaker
      && isLiveMemory(candidate))
    .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")))[0];

  if (!previous || previous.positionId === item.positionId) return null;

  /**
   * 幂等键：同一个议题、同一个成员、同一对 from→to，只记一次。
   *
   * 为什么需要：插话后记忆会重跑一次提取，模型的表述略有不同就可能重复触发，
   * 同一条「20000 → 200」会记成两条，读模型和界面都会被灌水。
   */
  const idempotentKey = `${issueId}::${speaker}::${previous.positionId}::${item.positionId}`;
  const already = (Array.isArray(room.stanceEvents) ? room.stanceEvents : [])
    .some((existing) => existing && existing.key === idempotentKey);
  if (already) return null;

  /**
   * 仲裁（P4.2）：同一 factKey 只允许一条事实。
   *
   * 结构链路是先到的那个（它跑在 recordMemories 里），所以这里的合并方向是
   * 「语义已经记过了 → 我只补来源，不新增事件」。
   */
  const factKey = stanceFactKeyOf(speaker, previous.positionId, item.positionId);
  const verdict = arbitrateStance(room, {
    kind: "switch",
    member: speaker,
    from: previous.positionId,
    to: item.positionId,
    source: STANCE_SOURCE.STRUCTURAL,
    provenance: Array.isArray(item.sourceRefs) ? item.sourceRefs.filter(Boolean) : [],
  });
  if (!verdict.accepted) {
    mergeSources(verdict.existing, STANCE_SOURCE.STRUCTURAL);
    return null;
  }

  const event = {
    type: STANCE_EVENT_TYPES.CHANGED,
    source: STANCE_SOURCE.STRUCTURAL,
    sources: [STANCE_SOURCE.STRUCTURAL],
    factKey,
    key: idempotentKey,
    at,
    memoryId: item.id,
    issueId,
    member: speaker,
    /**
     * 可回溯的消息 id（P4.2）。
     *
     * 用 `sourceRefs` 而不是 `sourceMessageId`：真机实测 9 条记忆里
     * `sourceMessageId` 是 0/9 空、`sourceRefs` 是 9/9 有值。
     * 补错字段会得到一个"补了但仍然为空"的假修复。
     */
    provenance: Array.isArray(item.sourceRefs) ? item.sourceRefs.filter(Boolean) : [],
    evidenceLevel: "structural",
    from: { positionId: previous.positionId, title: previous.title, value: (previous.constraints && previous.constraints[0] && previous.constraints[0].value) || "" },
    to: { positionId: item.positionId, title: item.title, value: (item.constraints && item.constraints[0] && item.constraints[0].value) || "" },
  };
  room.stanceEvents = Array.isArray(room.stanceEvents) ? room.stanceEvents : [];
  room.stanceEvents.push(event);
  room.memoryEvents = Array.isArray(room.memoryEvents) ? room.memoryEvents : [];
  room.memoryEvents.push({ ...event, meta: { from: event.from.positionId, to: event.to.positionId } });
  return event;
}

/** 某个议题下每位成员的**当前**立场（读模型：同一成员取最后一条）。 */
export function currentStances(room, issueId) {
  const latest = new Map();
  for (const event of Array.isArray(room && room.stanceEvents) ? room.stanceEvents : []) {
    if (issueId && event.issueId !== issueId) continue;
    latest.set(`${event.issueId}::${event.member}`, event);
  }
  return [...latest.values()];
}

/** 某个议题的立场变化时间线（按时间正序）。 */
export function stanceTimeline(room, issueId) {
  return (Array.isArray(room && room.stanceEvents) ? room.stanceEvents : [])
    .filter((event) => !issueId || event.issueId === issueId)
    .slice()
    .sort((left, right) => String(left.at || "").localeCompare(String(right.at || "")));
}

/* ================= v1.13：统一的活动读模型 =================
 *
 * 房间里有两种「态度事件」，以前各存各的、各读各的：
 *   stanceEvents  —— A 对**某个方案**的态度变化（派生，v1.12）
 *   interactions  —— A 对**某个成员**的立场（挑战/支持/补充，模型判断）
 *
 * 它们形状不同，但回答的是同一类问题：「谁在什么时候对什么表了什么态」。
 * 统一成同一个事件形状之后，界面和检索都只需要读一个入口。
 */

/** interactions 记录 → 统一事件。 */
export function normalizeInteraction(record) {
  if (!record) return null;
  return {
    source: "interaction",
    id: record.id,
    at: record.at,
    actor: record.from,
    target: { type: "member", name: record.to },
    change: record.kind || "support",
    topic: record.topic || "",
    quote: record.quote || "",
  };
}

/** stanceEvent → 统一事件。 */
export function normalizeStance(event) {
  if (!event) return null;
  return {
    source: "stance",
    id: event.memoryId,
    at: event.at,
    actor: event.member,
    target: {
      type: "position",
      id: event.to && event.to.positionId,
      label: event.to && event.to.title,
    },
    change: "changed",
    from: event.from,
    to: event.to,
    issueId: event.issueId,
  };
}

/**
 * 一个议题下发生过的所有态度事件（按时间正序）。
 * @param {{ issueId?: string }} options interactions 没有议题字段，不按议题过滤
 */
export function activityTimeline(room, { issueId } = {}) {
  const stances = (Array.isArray(room && room.stanceEvents) ? room.stanceEvents : [])
    .filter((event) => !issueId || event.issueId === issueId)
    .map(normalizeStance)
    .filter(Boolean);
  const interactions = (Array.isArray(room && room.interactions) ? room.interactions : [])
    .map(normalizeInteraction)
    .filter(Boolean);
  return [...stances, ...interactions]
    .sort((left, right) => String(left.at || "").localeCompare(String(right.at || "")));
}

/**
 * 谁支持哪个 Position（读模型）：同一个议题下的活跃主张，按 positionId 归堆。
 *
 * 这是「立场收敛」的判据来源——两个 Position 各有几个支持者，一眼能看出。
 */
export function positionSupport(room, issueId) {
  const byPosition = new Map();
  for (const item of Array.isArray(room && room.memories) ? room.memories : []) {
    if (!item || item.issueId !== issueId) continue;
    if (item.kind !== "claim" && item.kind !== "decision") continue;
    if (!isLiveMemory(item) || !item.positionId) continue;
    const bucket = byPosition.get(item.positionId)
      || { positionId: item.positionId, title: item.title, supporters: new Set(), kind: item.kind };
    if (item.claimedBy) bucket.supporters.add(item.claimedBy);
    bucket.title = item.title;
    if (item.kind === "decision") bucket.kind = "decision";
    byPosition.set(item.positionId, bucket);
  }
  return [...byPosition.values()].map((bucket) => ({
    positionId: bucket.positionId,
    title: bucket.title,
    kind: bucket.kind,
    supporters: [...bucket.supporters],
  }));
}

/**
 * 一级去重：这个 Position 是不是已经被同一个成员用同样的内容表过态了。
 *
 * 只在「同成员 + 同 Position + 同正文」时判重——换个说法说过同一件事，
 * 仍然算新的一次表态（信息量不同），但**完全相同的内容**不该反复入库。
 */
export function findDuplicatePosition(room, item) {
  if (!room || !item || !item.positionId) return null;
  const speaker = String(item.claimedBy || "").trim();
  const content = squash(item.content || item.title || "");
  return (Array.isArray(room.memories) ? room.memories : []).find((candidate) => candidate
    && candidate.positionId === item.positionId
    && String(candidate.claimedBy || "").trim() === speaker
    && squash(candidate.content || candidate.title || "") === content
    && isLiveMemory(candidate)) || null;
}

/** 这条记忆现在还能不能作为「当前有效」的东西被引用。 */
export const isLiveMemory = (item) =>
  item && (item.status === MEMORY_STATUS.active || item.status === MEMORY_STATUS.disputed);

/**
 * ② 冲突登记（确定性）：同题不同值或相反立场 → **各自保留**，只建立冲突组。
 *
 * 不做合并、不判断谁对谁错。被反对的主张仍然有效，只是标记为 challenged、
 * 争议状态留 open，等后续有明确决议再标记 resolved。
 *
 * @returns {string|null} 冲突原因（"different-values" / "opposing-stance"）
 */
export function linkConflict(room, item, at = new Date().toISOString()) {
  if (!item || !room) return null;
  const others = (Array.isArray(room.memories) ? room.memories : [])
    .filter((candidate) => candidate && candidate.id !== item.id && isLiveMemory(candidate));
  for (const other of others) {
    const reason = conflictReason(item, other);
    if (!reason) continue;
    const group = item.conflictGroup || other.conflictGroup || `conflict-${other.id}`;
    item.conflictGroup = group;
    other.conflictGroup = group;
    item.claimStatus = CLAIM_STATUS.challenged;
    other.claimStatus = CLAIM_STATUS.challenged;
    item.resolutionStatus = RESOLUTION_STATUS.open;
    other.resolutionStatus = RESOLUTION_STATUS.open;
    item.conflictReason = reason;
    other.conflictReason = other.conflictReason || reason;
    other.updatedAt = at;
    item.updatedAt = at;
    return reason;
  }
  return null;
}

/** 会被新版取代的类型；其余类型只会被标 disputed。 */
const SUPERSEDABLE = new Set(["decision"]);

/**
 * 可以写成私有记忆的类型（v1.1）。
 *
 * 只有 lesson。
 *
 * 本来想让 claim 也能私有（「我一向主张先写测试」）。实测发现问题：模型会把
 * **关于项目的事实**也标成 private（「架构师称 journal.js 会 continue 跳过」），
 * 结果房间里的其他成员看不到这条信息——一个共享事实被私有化了。
 *
 * 私有的判据是「这条是不是关于这个成员自己」。「journal.js 怎么处理坏行」不是，
 * 而确定性代码分不清。所以先收窄到 lesson（个人经验），claim 一律留在房间。
 * 私有记忆会跨房间复用，房间的事实跟着成员跑到别的房间是错的。
 */
const PRIVATE_KINDS = new Set(["lesson"]);

/** 每条条目允许留下最多几条证据。 */
const MAX_EVIDENCE = 3;

const LIMITS = { title: 60, content: 300, quote: 80, tag: 16, tags: 5, items: 12 };

const squash = (text) => String(text || "").replace(/[\s，。！？、；：""''（）《》…,.!?;:\-]/g, "").toLowerCase();

const clamp = (value, max) => String(value ?? "").trim().slice(0, max);

/**
 * 只认**真实议题 id**：`null` 表示"未归属"，是合法状态。
 * `topic:` 前缀是历史遗留的伪锚点，一律不认（0.161）。
 */
const declaredIssueIdOf = (raw) => {
  const id = clamp(raw && raw.issueId, 40);
  return id && !id.startsWith("topic:") ? id : null;
};

/**
 * 归一化约束槽位：只留「能核对」的四个要素 + 出处。
 * 缺 subject 或 value 的槽位直接丢掉——它无法参与覆盖判定。
 */
export function normalizeConstraints(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const row of raw.slice(0, 6)) {
    if (!row || typeof row !== "object") continue;
    const subject = clamp(row.subject, 40);
    const value = clamp(row.value, 24);
    if (!subject || !value) continue;
    out.push({
      subject,
      value,
      unit: clamp(row.unit, 8) || undefined,
      speaker: clamp(row.speaker, 24) || undefined,
      quote: clamp(row.quote, 80) || undefined,
      sourceMessageId: clamp(row.sourceMessageId, 80) || undefined,
    });
  }
  return out;
}


/** 一条约束的比对键：管什么 + 多少。 */
export const constraintKeyOf = (constraint) =>
  `${String(constraint && constraint.subject || "").trim().toLowerCase()}::${String(constraint && constraint.value || "").trim()}`;

/**
 * 把「议题」归一成一条记忆（v1.9 · Issue-first）。
 *
 * 议题 = IBIS 的 Issue，用 kind:"open" 表示，issueId 就是它自己。
 * 先建议题、再把 Position 挂上去，才不会出现 issueId 为空的裸主张。
 */
export function normalizeIssue(raw, ctx = {}) {
  if (!raw || typeof raw !== "object") return null;
  const id = clamp(raw.id || raw.issueId, 40);
  const question = clamp(raw.question || raw.title || raw.text || id, 80);
  if (!id) return null;
  const at = ctx.at || new Date().toISOString();
  return {
    id: ctx.id || `mem-${ctx.roomId || "r"}-${ctx.seq || Date.now()}`,
    kind: "open",
    issueId: id,
    scope: "room",
    title: question,
    content: question,
    tags: Array.isArray(raw.tags) ? raw.tags.map((tag) => clamp(tag, 16)).filter(Boolean).slice(0, 4) : [],
    claimedBy: "",
    quote: "",
    sourceRefs: Array.isArray(ctx.sourceRefs) ? ctx.sourceRefs.slice(0, 20) : [],
    supportingTopics: Array.isArray(ctx.supportingTopics) ? ctx.supportingTopics.slice(0, 6) : [],
    requestId: ctx.requestId || undefined,
    validFrom: at,
    validUntil: undefined,
    observedAt: at,
    status: MEMORY_STATUS.active,
    claimStatus: CLAIM_STATUS.asserted,
    resolutionStatus: RESOLUTION_STATUS.open,
    conflictGroup: undefined,
    sourceMessageId: undefined,
    supersedes: undefined,
    supersededBy: undefined,
    relatedIds: [],
    createdAt: at,
    updatedAt: at,
  };
}

/** 只接受白名单字段，挡住模型乱塞的东西。 */
/**
 * Claim 视图（P2.1）：把一条 `claim` / `decision` 记忆投影成 Claim。
 *
 * 数据模型：
 *   Position = 方案本身（在 Position Registry 里，标题不含说话人）
 *   Claim    = 某人对某方案的表态（就是这里）
 *
 * 历史数据没有 `claimId`，用记忆 id 兜底；没有 `positionId` 就留空。
 * **绝不从 title 推断归属**——旧数据里可能还残留「某某主张 X」的标题，
 * 但那只是文字，不构成归属；归属只看 `claimedBy`。
 *
 * `stance` 的权威来源是 StanceEvent（P3）。这里只把记忆自带的声明透出来，
 * 没有就写 `unknown`——默认成 support 等于凭空造立场。
 */
export function claimOf(item) {
  if (!item) return null;
  if (item.kind !== "claim" && item.kind !== "decision") return null;
  return {
    claimId: String(item.claimId || item.id || ""),
    positionId: String(item.positionId || ""),
    claimedBy: String(item.claimedBy || "").trim(),
    stance: String(item.stance || "").trim() || "unknown",
    quote: String(item.quote || ""),
  };
}

export function normalizeItem(raw, ctx = {}) {
  if (!raw || typeof raw !== "object") return null;
  const kind = String(raw.kind || "").trim().toLowerCase();
  if (!MEMORY_KINDS.includes(kind)) return null; // fact 也会在这里被挡掉

  /**
   * Position 的标题只描述**方案本身**。
   *
   * v0.149（P2.1 写入层解耦）：以前靠 prompt 保证「标题不写说话人」，
   * 但模型会写成「技术架构师主张日志用 jsonl」——说话人一旦进入标题，
   * 同一个方案换个人说就会在 Position Registry 里碎成两个节点。
   *
   * 现在在**写入层**摘掉已知成员名（精确子串，不猜语义）。归属信息不丢：
   * 它本来就独立存在 `claimedBy` 与 `constraints[].speaker` 里。
   */
  const speakerNames = Array.isArray(ctx.speakerNames) ? ctx.speakerNames.filter(Boolean) : [];
  const rawTitle = clamp(raw.title, LIMITS.title);
  // 摘完为空（标题只有人名）就退回原文，不要造出空标题；
  // 没摘过就原样保留，别做多余的 trim（切片末尾可能是空格，trim 会改变长度）
  const stripped = rawTitle && speakerNames.length > 0 ? stripSpeakerNames(rawTitle, speakerNames) : "";
  const title = stripped || rawTitle;
  const content = clamp(raw.content || raw.title, LIMITS.content);
  if (!title && !content) return null;

  const tags = (Array.isArray(raw.tags) ? raw.tags : [])
    .map((tag) => clamp(tag, LIMITS.tag).toLowerCase())
    .filter(Boolean);
  const uniqueTags = [...new Set(tags)].slice(0, LIMITS.tags);

  const at = ctx.at || new Date().toISOString();
  // 私有只对 lesson / claim 开放；其它类型即使模型标了 private 也降级为 room
  const wantsPrivate = raw.scope === "private" && PRIVATE_KINDS.has(kind);
  return {
    id: ctx.id || `mem-${ctx.roomId || "r"}-${ctx.seq || Date.now()}`,
    kind,
    scope: wantsPrivate ? "private" : "room",
    // 归属用 profileId（跨房间稳定），不是房间内的 member.id
    owner: wantsPrivate ? clamp(raw.owner || ctx.owner, 40) || undefined : undefined,

    title: title || content.slice(0, LIMITS.title),
    content: content || title,
    tags: uniqueTags,

    /**
     * Claim 与 Position 在写入层分离（P2.1）：
     *   · Position 是方案（positionId + 干净标题 + identity），在 Position Registry 里；
     *   · Claim 是「某人对某方案的表态」——`claimId` + `positionId` + `claimedBy` + `quote`。
     * `claimedBy` 只在这里保存，**绝不从 title 推断**。
     */
    ...(kind === "claim" || kind === "decision"
      ? { claimId: ctx.claimId || `claim-${ctx.roomId || "r"}-${ctx.seq || Date.now()}` }
      : {}),
    claimedBy: clamp(raw.claimedBy, 32),
    quote: clamp(raw.quote, LIMITS.quote),
    sourceRefs: Array.isArray(ctx.sourceRefs) ? ctx.sourceRefs.slice(0, 20) : [],
    supportingTopics: Array.isArray(ctx.supportingTopics) ? ctx.supportingTopics.slice(0, 6) : [],
    // 归属到哪次用户请求：solo/panel 不进 Topic，但记忆仍要知道自己来自哪次讨论
    requestId: ctx.requestId || undefined,

    validFrom: at,
    validUntil: undefined,
    observedAt: ctx.observedAt || at,

    status: MEMORY_STATUS.active,
    // v1.8：两个正交维度（`status` 保留给老读者）
    claimStatus: Object.values(CLAIM_STATUS).includes(raw.claimStatus)
      ? raw.claimStatus
      : CLAIM_STATUS.asserted,
    resolutionStatus: Object.values(RESOLUTION_STATUS).includes(raw.resolutionStatus)
      ? raw.resolutionStatus
      : (kind === "open" ? RESOLUTION_STATUS.open : RESOLUTION_STATUS.resolved),
    // 同一议题上互相矛盾的主张共用一个组 id，方便一起取回
    conflictGroup: clamp(raw.conflictGroup, 40) || undefined,
    /** 归属到哪条原始消息：能回溯到的记忆才算证据 */
    sourceMessageId: clamp(raw.sourceMessageId || ctx.sourceMessageId, 80) || undefined,
    /**
     * IBIS 的 Issue 锚点：这条 Position 在回答**哪个问题**。
     * 同一个 issueId 下的多个 Position 才是互斥候选（真正的冲突）。
     *
     * 议题身份**只有** issueId 一套（Issue Registry 分配的 iss-N）。
     * 历史上有过 issueKey，但白名单从不放行、永远是 undefined，0.160 已删除。
     */
    issueId: declaredIssueIdOf(raw),
    /** 未归属议题的显式状态（无 issueId 的 Claim 是合法的） */
    issueLinkStatus: raw.issueLinkStatus === "unassigned" ? "unassigned" : undefined,
    /** 未归属时保留的线索，只做检索辅助，**绝不参与身份匹配** */
    topicHint: clamp(raw.topicHint, 40) || undefined,
    /** 归一前的原始 issueId 拼写（模型把它写成 question 文本时留痕） */
    issueIdRepaired: clamp(raw.issueIdRepaired, 60) || undefined,
    /** 注册表归一前，模型原本写的议题名 */
    issueIdOriginal: clamp(raw.issueIdOriginal, 60) || undefined,
    /**
     * 约束槽位（v1.11）：把「数字管的是什么」单独存下来。
     *
     * 以前数字被揉进 content，覆盖检查只能做字符串比对——
     * 「ES 默认窗口 10000」和「我们把上限定成 10000」会被判成同一件事。
     * 有了 subject，才比得出「数的是不是同一个东西」。
     */
    constraints: normalizeConstraints(raw.constraints),

    supersedes: undefined,
    supersededBy: undefined,
    relatedIds: [],

    createdAt: at,
    updatedAt: at,
    createdBy: ctx.createdBy || "finalize",
  };
}

/**
 * 确定性核对：条目引用的原话必须真的出自「提出者」的发言。
 * 这是准入条件——核对不过的直接丢弃，不进 Memory Store。
 */
/**
 * 证据链（P2）：把一条记忆**精确落回**到具体消息。
 *
 * 以前只有布尔判断（`quoteSupported`）——知道"quote 在这批消息里"，
 * 但不知道"是哪一条"。真机 9 条记忆 0 条能追溯，就是差这一步。
 *
 * 匹配顺序：
 *   ① `quote` 逐字命中（前 24 字，压掉空白与标点）
 *   ② 命中不到 → `content` 前 16 字
 * 归属过滤：有 `claimedBy` 时**只在该成员的消息里找**，不能被反驳者的话冒充。
 *
 * 返回**数组**：一条结论可能综合了多条发言，不一定只来自一次表态。
 *
 * @returns {{ ids: string[], via: "quote"|"content"|"none" }}
 */
export function sourcesOf(scoped, item) {
  if (!item) return { ids: [], via: "none" };
  const pool = (Array.isArray(scoped) ? scoped : []).filter((message) => {
    if (!message) return false;
    if (!item.claimedBy) return true;
    return message.name === item.claimedBy;
  });
  if (pool.length === 0) return { ids: [], via: "none" };

  const quote = squash(item.quote);
  const content = squash(item.content);
  const collect = (key) => {
    const ids = [];
    for (const message of pool) {
      const body = squash(bodyOf(message));
      if (body && body.includes(key) && message.id && !ids.includes(message.id)) ids.push(message.id);
    }
    return ids;
  };

  if (quote) {
    const byQuote = collect(quote.slice(0, 24));
    if (byQuote.length > 0) return { ids: byQuote, via: "quote" };
  }
  if (content) {
    const byContent = collect(content.slice(0, 16));
    if (byContent.length > 0) return { ids: byContent, via: "content" };
  }
  return { ids: [], via: "none" };
}

export function quoteSupported(scoped, item) {
  return sourcesOf(scoped, item).ids.length > 0;
}



/**
 * 证据目标是否被这条断言提到。
 *
 * 只做字面比对：证据目标是 `src/a.js`，断言里要出现 `a.js`（basename）或整个路径。
 * 通配符（形如两份星号加斜杠）去掉通配后按 basename 比。
 * 不做语义推断——「我读了这个文件」和「文件里那行是对的」是两回事，见 spec v1.1 §一。
 */
export function targetMentioned(item, evidence, contextText = "") {
  const target = String((evidence && evidence.target) || "").trim();
  if (!target) return false;
  // 断言本身，加上「这条断言所在那几轮的原话」：
  // 真实场景里用户已经限定过文件（「读一下 journal.js，里面怎么处理坏行」），
  // 成员的结论往往不再重复文件名——只看断言会把这种最该升级的情况漏掉。
  const haystack = squash(
    `${item.content || ""} ${item.quote || ""} ${item.title || ""} ${contextText || ""}`,
  );
  if (!haystack) return false;
  const base = target.split(/[\\/]/).pop() || target;
  const cleaned = base.replace(/[*?]/g, "");
  if (cleaned.length >= 3 && haystack.includes(squash(cleaned))) return true;
  return haystack.includes(squash(target).slice(0, 40));
}

/**
 * claim → fact 的唯一入口。
 *
 * 判据（spec v1.1 §2.2，确定性、不调模型）：
 *   ① 有明确提出者 claimedBy
 *   ② 该提出者在本次请求里有一轮带 ok=true 的工具证据
 *   ③ 断言提到了那个目标
 *
 * 三者同时满足才升级；否则原样返回 claim。
 * 升级后的 fact **不是「世界为真」的断言**，只是「他读了它，然后这么说」。
 */
/**
 * 把「本人读过的工具证据」挂到一条记忆上（v1.9）。
 *
 * **不改语义类型**——这是架构转变的核心：
 *   工具证据能证明「index.max_result_window 是 10000」这类**客观事实**，
 *   但证明不了「架构师主张定 200」——后者是**某人的立场**，不是世界的事实。
 *
 * 以前这里会把 claim 直接改成 fact，结果：
 *   · 立场被当成事实，IBIS 里的 Position 消失；
 *   · 两条对立主张因此永远不可能被判成冲突（fact 不参与冲突判定）。
 *
 * 现在只挂 evidenceRefs，kind 原样保留。
 */
export function attachEvidence(item, evidences, contextText = "") {
  if (!item || !item.claimedBy) return item;
  if (item.kind !== "claim" && item.kind !== "decision" && item.kind !== "fact") return item;
  const pool = (Array.isArray(evidences) ? evidences : [])
    .filter((evidence) => evidence && evidence.ok !== false && evidence.target);
  if (pool.length === 0) return item;
  const hit = pool.find((evidence) => targetMentioned(item, evidence, contextText));
  if (!hit) return item;
  return {
    ...item,
    evidenceRefs: pool
      .filter((evidence) => targetMentioned(item, evidence, contextText))
      .slice(0, MAX_EVIDENCE)
      .map((evidence) => ({
        tool: String(evidence.tool || "").slice(0, 40),
        target: String(evidence.target || "").slice(0, 120),
        turnId: evidence.turnId || undefined,
      })),
  };
}

/** 去重键：同类型 + 同标题（压缩后）。 */
const keyOf = (item) => `${item.kind}::${squash(item.title).slice(0, 40)}`;

/**
 * 写入一条已核对的条目：
 *   · 同键已存在且内容一致 → 不重复写（记 merged）；
 *   · 同键已存在、类型可取代（decision）→ 旧条 superseded，新条 supersedes 旧条；
 *   · 同键已存在、类型不可取代（claim 等）→ 两条并存，互相 relatedIds 关联。
 *
 * @returns {{ item: object|null, duplicated: boolean, events: object[] }}
 */
export function applyItem(room, item, at) {
  if (!Array.isArray(room.memories)) room.memories = [];
  if (!Array.isArray(room.memoryEvents)) room.memoryEvents = [];

  const key = keyOf(item);
  const existing = room.memories.filter(
    (candidate) => candidate && candidate.status !== MEMORY_STATUS.rejected && keyOf(candidate) === key,
  );

  // 完全重复：不写新条目，只记一条 merged
  const same = existing.find((candidate) => squash(candidate.content) === squash(item.content));
  if (same) {
    room.memoryEvents.push({
      type: "memory/merged",
      at,
      memoryId: same.id,
      meta: { incoming: item.title },
    });
    return { item: null, duplicated: true, events: room.memoryEvents.slice(-1) };
  }

  const events = [];
  const target = existing.find((candidate) => candidate.status === MEMORY_STATUS.active)
    || existing.find((candidate) => candidate.status === MEMORY_STATUS.disputed);

  if (target && SUPERSEDABLE.has(item.kind)) {
    // 决策被新版取代：旧条保留、定格，新条指回旧条
    target.status = MEMORY_STATUS.superseded;
    target.supersededBy = item.id;
    target.validUntil = at;
    target.updatedAt = at;
    item.supersedes = target.id;
    events.push({ type: "memory/superseded", at, memoryId: target.id, meta: { by: item.id } });
  } else if (target) {
    // 观点类：不改旧条内容，只建立关联（两条并存，谁对谁错不裁决）
    item.relatedIds = [target.id];
    target.relatedIds = [...new Set([...(target.relatedIds || []), item.id])];
    target.updatedAt = at;
    events.push({ type: "memory/linked", at, memoryId: target.id, meta: { with: item.id } });
  }

  room.memories.push(item);
  // verified 事件带完整快照：重建时只靠事件即可，不必回头再跑模型
  events.push({ type: "memory/verified", at, memoryId: item.id, item: { ...item }, meta: { kind: item.kind } });
  room.memoryEvents.push(...events);
  return { item, duplicated: false, events };
}

/** 核对失败的条目：只留一条 rejected 事件，条目本身不入库。 */
export function rejectItem(room, candidate, at, reason) {
  if (!Array.isArray(room.memoryEvents)) room.memoryEvents = [];
  room.memoryEvents.push({
    type: "memory/rejected",
    at,
    memoryId: candidate && candidate.id,
    meta: { title: candidate && candidate.title, reason: String(reason || "").slice(0, 80) },
  });
}

/**
 * 纯函数：从事件重放物化出条目列表。
 * 用于「删掉 memories[] 后能从 Event Store 恢复」的验收。
 */
export function rebuildFromEvents(events) {
  const byId = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || !event.memoryId) continue;
    const current = byId.get(event.memoryId);
    if (event.type === "memory/verified" && event.item) {
      byId.set(event.memoryId, { ...event.item });
    } else if (event.type === "memory/superseded" && current) {
      current.status = MEMORY_STATUS.superseded;
      current.validUntil = event.at;
      current.supersededBy = event.meta && event.meta.by;
    }
  }
  return [...byId.values()];
}

/** 给投影用的摘要：只取 active（或指定状态），按时间倒序。 */
export function digest(memories, { limit = 8, kinds = null, tags = null } = {}) {
  const list = (Array.isArray(memories) ? memories : []).filter((item) => {
    if (!item) return false;
    if (item.status !== MEMORY_STATUS.active && item.status !== MEMORY_STATUS.disputed) return false;
    if (kinds && !kinds.includes(item.kind)) return false;
    if (tags && tags.length > 0 && !(item.tags || []).some((tag) => tags.includes(tag))) return false;
    return true;
  });
  return list.slice(-limit).reverse();
}

/* ═══════════════════════════════════════════════════════════════════════
 * Private Memory Store（v1.1）
 *
 * 私有记忆放全局文件，不按房间分：
 *   · 要跨房间复用——放房间里每个房间都得扫，而且删房间会连带删掉成员的长期记忆；
 *   · 归属用 profileId（跨房间稳定），不是房间内的 member.id。
 * ═══════════════════════════════════════════════════════════════════════ */

const DEFAULT_PRIVATE_DIR = () =>
  process.env.MUSE_CHAT_DIR || join(homedir(), ".dsh", "muse-chat-rooms");

export function createPrivateStore(options = {}) {
  const dir = options.dir || DEFAULT_PRIVATE_DIR();
  const file = options.file || join(dir, "private-memory.jsonl");
  /** profileId -> MemoryItem[] */
  const byOwner = new Map();

  const load = () => {
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // 半个 JSON（进程被杀）忽略最后一行
      }
      if (!record || !record.profileId) continue;
      if (record.t === "verified" && record.item) {
        const list = byOwner.get(record.profileId) || [];
        // 同一条只留一次
        if (!list.some((item) => item.id === record.item.id)) list.push(record.item);
        byOwner.set(record.profileId, list);
        continue;
      }
      // Dreaming（M1/M2）：私有记忆的状态变更只追加 patch，不重写文件
      if (record.t === "patched" && record.id && record.changes) {
        const list = byOwner.get(record.profileId) || [];
        const index = list.findIndex((entry) => entry && entry.id === record.id);
        if (index >= 0) {
          list[index] = record.replace
            ? { ...record.changes, id: record.id, scope: "private", owner: record.profileId }
            : Object.assign(list[index], record.changes);
        }
        continue;
      }
      if (record.t === "removed" && record.id) {
        const list = byOwner.get(record.profileId) || [];
        byOwner.set(record.profileId, list.filter((entry) => !entry || entry.id !== record.id));
      }
    }
  };
  load();

  return {
    file,

    /** 某个成员的私有记忆（含 disputed；superseded 不给投影，但保留在盘上）。 */
    list(profileId, { includeInactive = false } = {}) {
      const all = byOwner.get(String(profileId || "")) || [];
      return includeInactive
        ? all.slice()
        : all.filter((item) => item.status === MEMORY_STATUS.active || item.status === MEMORY_STATUS.disputed);
    },

    /** 写入一条已核对的私有条目（只追加）。 */
    append(profileId, item, at) {
      const owner = String(profileId || "").trim();
      if (!owner || !item) return null;
      const list = byOwner.get(owner) || [];
      if (list.some((existing) => existing.id === item.id)) return null;
      const record = {
        t: "verified",
        at: at || new Date().toISOString(),
        profileId: owner,
        item: { ...item, scope: "private", owner },
      };
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify(record) + "\n");
      byOwner.set(owner, [...list, record.item]);
      return record.item;
    },

    /**
     * 原地更新一条私有记忆（Dreaming 用）。
     *
     * private store 仍然是 append-only：变更写成 `patched` 记录，重放时合并。
     * 这样 M2 的回滚/审计可以直接从事件流恢复，不需要重写整份文件。
     */
    update(profileId, id, changes, at, options = {}) {
      const owner = String(profileId || "").trim();
      if (!owner || !id || !changes || typeof changes !== "object") return null;
      const list = byOwner.get(owner) || [];
      const index = list.findIndex((entry) => entry && entry.id === id);
      if (index < 0) return null;
      if (options.replace) {
        list[index] = { ...changes, id: String(id), scope: "private", owner };
      } else {
        Object.assign(list[index], changes);
      }
      const record = {
        t: "patched",
        at: at || new Date().toISOString(),
        profileId: owner,
        id: String(id),
        changes: { ...changes },
        ...(options.replace ? { replace: true } : {}),
      };
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify(record) + "\n");
      return list[index];
    },

    /** 删除一条私有记忆（Dreaming 撤销用；仍然只追加 removed 记录）。 */
    remove(profileId, id, at) {
      const owner = String(profileId || "").trim();
      if (!owner || !id) return false;
      const list = byOwner.get(owner) || [];
      const index = list.findIndex((entry) => entry && entry.id === id);
      if (index < 0) return false;
      list.splice(index, 1);
      byOwner.set(owner, list);
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify({
        t: "removed",
        at: at || new Date().toISOString(),
        profileId: owner,
        id: String(id),
      }) + "\n");
      return true;
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════
 * Shared Memory（M3）
 *
 * 工作区级、所有房间都能召回的记忆。和 private store 一样是 append-only 事件流：
 *   verified → patched → removed
 * Dream 可以把房间里的 lesson/claim 提升到这里，也可以单独整理共享库。
 * ═══════════════════════════════════════════════════════════════════════ */

export function createSharedStore(options = {}) {
  const dir = options.dir || DEFAULT_PRIVATE_DIR();
  const file = options.file || join(dir, "shared-memory.jsonl");
  const items = new Map();

  const load = () => {
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record) continue;
      if (record.t === "verified" && record.item && record.item.id) {
        if (!items.has(record.item.id)) {
          items.set(record.item.id, { ...record.item, scope: "shared" });
        }
        continue;
      }
      if (record.t === "patched" && record.id && record.changes) {
        const current = items.get(record.id);
        if (!current) continue;
        items.set(record.id, record.replace
          ? { ...record.changes, id: record.id, scope: "shared" }
          : Object.assign(current, record.changes));
        continue;
      }
      if (record.t === "removed" && record.id) items.delete(record.id);
    }
  };
  load();

  const normalize = (item) => {
    const next = { ...item, scope: "shared" };
    delete next.owner;
    return next;
  };
  const list = ({ includeInactive = false } = {}) => {
    const all = [...items.values()];
    return includeInactive
      ? all
      : all.filter((item) => item.status === MEMORY_STATUS.active || item.status === MEMORY_STATUS.disputed);
  };

  return {
    file,
    list,
    get(id, { includeInactive = false } = {}) {
      const item = items.get(String(id || ""));
      if (!item) return null;
      if (!includeInactive && item.status !== MEMORY_STATUS.active && item.status !== MEMORY_STATUS.disputed) return null;
      return item;
    },
    append(item, at) {
      if (!item || !item.id) return null;
      const normalized = normalize(item);
      if (items.has(normalized.id)) return null;
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify({
        t: "verified",
        at: at || new Date().toISOString(),
        item: normalized,
      }) + "\n");
      items.set(normalized.id, normalized);
      return normalized;
    },
    update(id, changes, at, options = {}) {
      const current = items.get(String(id || ""));
      if (!current || !changes || typeof changes !== "object") return null;
      const next = options.replace
        ? normalize({ ...changes, id: String(id) })
        : Object.assign(current, changes);
      items.set(String(id), next);
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify({
        t: "patched",
        at: at || new Date().toISOString(),
        id: String(id),
        changes: { ...changes },
        ...(options.replace ? { replace: true } : {}),
      }) + "\n");
      return next;
    },
    remove(id, at) {
      const key = String(id || "");
      if (!items.has(key)) return false;
      items.delete(key);
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify({
        t: "removed",
        at: at || new Date().toISOString(),
        id: key,
      }) + "\n");
      return true;
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════
 * Consolidation / Archive（v1.1 · P1-1）
 *
 * 解决的问题：只追加不删除，房间讨论几个月后 memories 会到几百条；
 * digest 是硬截断（决策只取最近 5 条），老决策会被挤出投影但它们并没失效。
 *
 * 两个动作都不丢信息：
 *   · 合并：原文全部保留（标 superseded），新生成一条 insight 列出它们；
 *   · 归档：状态改 archived，仍可显式取回，只是不再进投影。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 可以合并的类型。决策/事实不合并——它们各自独立生效，合并会掩盖分歧。 */
const CONSOLIDATABLE = new Set(["claim", "lesson"]);

/** 触发自动合并的阈值：活跃的 claim+lesson 超过这个数才动手。 */
export const CONSOLIDATE_TRIGGER = 24;
/** 每组至少这么多条才值得合并。 */
export const CONSOLIDATE_MIN_GROUP = 3;
/** 超过这么多天的非决策记忆可以归档。 */
export const ARCHIVE_AFTER_DAYS = 60;

const active = (item) =>
  item && (item.status === MEMORY_STATUS.active || item.status === MEMORY_STATUS.disputed);

/** 标签签名：同类型 + 同一组标签算一组（确定性分组，不做模糊聚类）。 */
const groupKeyOf = (item) =>
  `${item.kind}::${[...new Set((item.tags || []).map((tag) => String(tag).toLowerCase()))].sort().join(",")}`;

/**
 * 把「同类型 + 同标签」的一组记忆合并成一条 insight。
 *
 * 为什么不按相似度聚类：中文短标题上 bigram 相似度不可靠——
 * 「采用方案 A」和「采用方案 B」相似度 0.6，但那两个是不同的方案，合并就是错的。
 * 标签是提取时打的，语义上已经分过组，用它更稳。
 *
 * 原文一条都不丢：全部标 superseded 并指向新条目；insight 里列出每条的标题。
 *
 * @returns {{ created: object|null, merged: number, events: object[] }}
 */
export function consolidate(room, { at = new Date().toISOString(), minGroup = CONSOLIDATE_MIN_GROUP } = {}) {
  if (!Array.isArray(room.memories)) return { created: null, merged: 0, events: [] };

  // 按组收集活跃条目
  const groups = new Map();
  for (const item of room.memories) {
    if (!active(item) || !CONSOLIDATABLE.has(item.kind)) continue;
    const key = groupKeyOf(item);
    const list = groups.get(key) || [];
    list.push(item);
    groups.set(key, list);
  }

  // 先处理最大的一组；一次只合并一组，避免一次请求里出现多条 insight
  const target = [...groups.entries()]
    .filter(([, list]) => list.length >= minGroup)
    .sort((left, right) => right[1].length - left[1].length)[0];
  if (!target) return { created: null, merged: 0, events: [] };

  const [key, list] = target;
  const kind = list[0].kind;
  const tags = [...new Set(list.flatMap((item) => item.tags || []))];
  const id = `mem-${room.id}-insight-${(Array.isArray(room.memories) ? room.memories.length : 0) + 1}`;

  const insight = {
    id,
    kind: "insight",
    scope: "room",
    title: `${tags.length > 0 ? tags.join("/") : kind} 的 ${list.length} 条要点`,
    content: list.map((item, index) => `${index + 1}) ${item.title}`).join("；").slice(0, 600),
    tags,
    claimedBy: "",
    quote: "",
    sourceRefs: [...new Set(list.flatMap((item) => item.sourceRefs || []))].slice(0, 20),
    supportingTopics: [...new Set(list.flatMap((item) => item.supportingTopics || []))].slice(0, 6),
    validFrom: at,
    observedAt: at,
    status: MEMORY_STATUS.active,
    // 合并出来的条目要能回指每一条原文
    consolidates: list.map((item) => item.id),
    relatedIds: [],
    createdAt: at,
    updatedAt: at,
    createdBy: "consolidate",
    groupKey: key,
  };

  const events = [];
  for (const item of list) {
    item.status = MEMORY_STATUS.superseded;
    item.supersededBy = id;
    item.validUntil = at;
    item.updatedAt = at;
    events.push({ type: "memory/consolidated", at, memoryId: item.id, meta: { into: id } });
  }
  room.memories.push(insight);
  events.push({
    type: "memory/verified",
    at,
    memoryId: id,
    item: { ...insight },
    meta: { kind: "insight", consolidated: list.length },
  });

  if (!Array.isArray(room.memoryEvents)) room.memoryEvents = [];
  room.memoryEvents.push(...events);
  return { created: insight, merged: list.length, events };
}

/** 活跃的、可合并的记忆有多少（用于决定要不要触发合并）。 */
export function consolidatableCount(room) {
  return (Array.isArray(room.memories) ? room.memories : [])
    .filter((item) => active(item) && CONSOLIDATABLE.has(item.kind)).length;
}

/**
 * 归档太久没动过的记忆。
 *
 * 只归档 claim / lesson / insight：决策和事实是承重的，不能因为「旧」就不给模型看。
 * 归档不是删除——状态改 archived，显式传 includeArchived 还能取回来。
 */
export function archiveStale(room, { at = new Date().toISOString(), olderThanDays = ARCHIVE_AFTER_DAYS } = {}) {
  if (!Array.isArray(room.memories)) return { archived: 0, events: [] };
  const cutoff = Date.parse(at) - olderThanDays * 24 * 60 * 60 * 1000;
  const events = [];
  let archived = 0;

  for (const item of room.memories) {
    if (!active(item)) continue;
    if (!["claim", "lesson", "insight"].includes(item.kind)) continue;
    const stamp = Date.parse(item.updatedAt || item.validFrom || item.createdAt || "");
    if (Number.isNaN(stamp) || stamp > cutoff) continue;
    item.status = MEMORY_STATUS.archived;
    item.archivedAt = at;
    item.updatedAt = at;
    archived += 1;
    events.push({ type: "memory/archived", at, memoryId: item.id, meta: { olderThanDays } });
  }

  if (events.length > 0) {
    if (!Array.isArray(room.memoryEvents)) room.memoryEvents = [];
    room.memoryEvents.push(...events);
  }
  return { archived, events };
}

/**
 * 把一条**未归属**的主张补关联到真实议题（0.161）。
 *
 * 未归属的 Claim 是合法的，但它没有 Position、也不参与议题级判定。
 * 之后确认了它回答的是哪个问题时，用这个函数补上——**原样保留**
 * `claimId` / `claimedBy` / `quote` / `sourceMessageIds`，只补锚点。
 *
 * @returns {{ok:boolean, reason?:string, memory?:object, positionId?:string}}
 */
export function linkClaimToIssue(room, memoryId, issueId, at = new Date().toISOString()) {
  if (!room) return { ok: false, reason: "no-room" };
  const id = String(memoryId || "").trim();
  const target = String(issueId || "").trim();
  if (!id || !target) return { ok: false, reason: "missing-argument" };
  // 伪锚点不是锚点
  if (target.startsWith("topic:")) return { ok: false, reason: "pseudo-issue" };
  const issue = (Array.isArray(room.issueRegistry) ? room.issueRegistry : [])
    .find((entry) => entry && entry.issueId === target);
  if (!issue) return { ok: false, reason: "issue-not-found" };
  const memory = (Array.isArray(room.memories) ? room.memories : [])
    .find((item) => item && item.id === id);
  if (!memory) return { ok: false, reason: "memory-not-found" };
  if (memory.kind !== "claim" && memory.kind !== "decision") return { ok: false, reason: "not-a-position-kind" };

  /**
   * 幂等（0.164.2）：已经挂在同一个议题上就直接返回，不重复写事件。
   * 以前每次调用都追加一条 memory/linked-issue，重试会把事件日志灌满。
   */
  if (String(memory.issueId || "").trim() === target && !memory.issueLinkStatus) {
    return { ok: true, duplicate: true, memory, positionId: memory.positionId, issue };
  }

  const claimIdBefore = memory.claimId;
  memory.issueId = target;
  memory.issueLinkStatus = undefined;
  memory.topicHint = undefined;
  memory.issueLinkedAt = at;
  memory.updatedAt = at;
  // 补锚点不能改身份
  if (claimIdBefore) memory.claimId = claimIdBefore;

  // 有真实议题之后才有资格挂 Position（此时才可能解析出方案）
  let positionId = memory.positionId;
  if (!positionId && canCreatePosition(memory)) {
    const resolved = resolvePosition(room, {
      title: memory.title,
      constraints: memory.constraints,
      issueId: target,
      proposedBy: memory.claimedBy,
    }, at);
    if (resolved) {
      positionId = resolved.positionId;
      memory.positionId = positionId;
      memory.positionUnresolved = undefined;
    }
  }
  room.memoryEvents = Array.isArray(room.memoryEvents) ? room.memoryEvents : [];
  room.memoryEvents.push({
    type: "memory/linked-issue",
    at,
    memoryId: memory.id,
    meta: { issueId: target, positionId: positionId || "" },
  });
  return { ok: true, memory, positionId, issue };
}

/**
 * 证据链体检（0.161）：**区分「未归属」和「悬空」**。
 *
 * 规格：
 *   · `issueId = null`  → 合法的未归属主张，**不算悬空**
 *   · `issueId` 非空    → 必须存在于 Issue Registry，否则是悬空
 *   · `topic:` 前缀     → 不再是合法 Issue ID，单独统计（历史数据）
 *   · `positionId` 非空 → 必须存在于 Position Registry
 *
 * @returns {{ok:boolean, totals:object, unassignedClaims:Array, legacyTopic:Array,
 *            danglingIssue:Array, danglingPosition:Array}}
 */
export function auditEvidenceChain(room) {
  const issues = new Set((Array.isArray(room && room.issueRegistry) ? room.issueRegistry : [])
    .map((entry) => entry && entry.issueId).filter(Boolean));
  const positions = new Set((Array.isArray(room && room.positionRegistry) ? room.positionRegistry : [])
    .map((entry) => entry && entry.positionId).filter(Boolean));
  const memories = (Array.isArray(room && room.memories) ? room.memories : []).filter(Boolean);

  const result = {
    totals: { memories: memories.length, issues: issues.size, positions: positions.size },
    unassignedClaims: [],
    legacyTopic: [],
    danglingIssue: [],
    danglingPosition: [],
  };

  for (const memory of memories) {
    const rawIssue = String(memory.issueId || "").trim();
    const isClaim = memory.kind === "claim" || memory.kind === "decision";
    if (!rawIssue) {
      // fact / lesson / open 本来就不挂议题，不算"未归属主张"
      if (isClaim) result.unassignedClaims.push({ id: memory.id, topicHint: memory.topicHint || null });
    } else if (rawIssue.startsWith("topic:")) {
      result.legacyTopic.push({ id: memory.id, issueId: rawIssue });
    } else if (!issues.has(rawIssue)) {
      result.danglingIssue.push({ id: memory.id, issueId: rawIssue });
    }
    const positionId = String(memory.positionId || "").trim();
    if (positionId && !positions.has(positionId)) {
      result.danglingPosition.push({ id: memory.id, positionId });
    }
  }

  result.ok = result.danglingIssue.length === 0 && result.danglingPosition.length === 0;
  return result;
}
