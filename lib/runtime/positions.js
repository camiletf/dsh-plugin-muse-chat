/**
 * Position Registry（v1.17）
 *
 * 问题：`positionIdOf` 在没有约束槽位时用标题兜底，模型把整句话写成标题，
 * 于是「风险分析师撤回20000改支持200」变成一个新的 Position——
 * 方案碎片化，跨轮的改口永远接不上。
 *
 * 现在：**Position 的 id 由程序注册分配，模型只负责识别/匹配/提出新方案。**
 *
 * 分层解析，参考 Zep Graphiti V4 的 Entity Resolution：
 *   ① 先比 identity properties（subject + value + unit）
 *   ② 再比规范化后的名称
 *   ③ 模糊匹配 / 模型辅助（目前不启用）
 *   ④ **无法确定时宁可保留两个节点，也不贸然合并**
 */

/** 身份属性：一个 Position 真正"是什么"由这三样决定。 */
export function identityOf(position) {
  if (!position) return "";
  const first = Array.isArray(position.constraints) ? position.constraints[0] : null;
  const subject = String((first && first.subject) || position.subject || "").trim().toLowerCase();
  const value = String((first && first.value) || position.value || "").trim();
  if (!value) return "";
  const rawUnit = String((first && first.unit) || position.unit || "").trim().toLowerCase();
  // 占位符当空单位：「-」「—」「无」「n/a」都不是真实单位。
  // 真机实测：同一条事实被写成 unit="-" 和 unit="条" 两个 Position。
  const unit = /^[-—–_/?]+$/.test(rawUnit) || ["无", "n/a", "na", "none"].includes(rawUnit) ? "" : rawUnit;
  return `${subject}|${value}|${unit}`;
}

/**
 * 两个身份属性是否描述同一个方案。
 *
 * 规则与 `identityConflicts` 的哲学一致：**两边都有值且不同才算不同**。
 * 单位也一样——一边没写单位（或只写了占位符）时不构成区分，
 * 否则「默认 10000」和「默认值是 10000」会变成两个 Position。
 * 但 `5 分钟` 与 `5 秒` 这种两边都有单位且不同的，仍然分开。
 */
export function identityCompatible(left, right) {
  if (!left || !right) return false;
  const [leftSubject, leftValue, leftUnit = ""] = String(left).split("|");
  const [rightSubject, rightValue, rightUnit = ""] = String(right).split("|");
  if (leftSubject !== rightSubject || leftValue !== rightValue) return false;
  if (!leftUnit || !rightUnit) return true;
  return leftUnit === rightUnit;
}

/**
 * 只有 claim / decision 才可能是 Position。
 *
 * 真机实测（房间 44f67cc4）：一条 `fact`「max_result_window 默认值是 10000」
 * 被注册成了 pos-4 —— 事实是世界的真相，不是候选方案，它不该有"谁支持谁反对"。
 * 以前 `recordMemories` 对**所有**记忆都调 resolvePosition，没有区分 kind。
 */
export function canCreatePosition(item) {
  if (!item) return false;
  if (item.kind !== "claim" && item.kind !== "decision") return false;
  /**
   * Position 必须挂在**真实议题**下（0.161）。
   *
   * 没有 issueId 的 Claim 是合法的「未归属主张」，但它不产生 Position——
   * Position 是"某个问题的候选答案"，没有问题就没有候选。
   * `topic:` 前缀是历史伪锚点，同样不认（否则历史数据会继续长出脏 Position）。
   */
  const issueId = String(item.issueId || "").trim();
  return Boolean(issueId) && !issueId.startsWith("topic:");
}

/**
 * 「元陈述」不是方案：说的是"讨论里没说什么"，不是一个可选项。
 *
 * 只在**没有身份属性**时才拦（双条件）——带具体数值的陈述即使措辞含糊也仍有身份，
 * 那是另一类问题，不该在这里一刀切。
 */
const META_STATEMENT = /(未定义|未确认|未明确|未确定|待定|待补充|未知|不清楚|无法确定|没有说明)/;

export function looksLikeMetaStatement(position) {
  const title = String((position && (position.title || position.subject)) || "");
  if (!title) return false;
  return META_STATEMENT.test(title);
}

/**
 * Position 是**方案本身**，不是"谁主张的方案"。
 *
 * 说话人属于 Claim（`claimedBy` / `constraints[].speaker`），
 * 一旦写进标题，两个人提同一个无约束方案就会碎成两个 Position——
 * 实测：`技术架构师主张日志用 jsonl` 与 `风险分析师主张日志用 jsonl`
 * 在有约束时靠身份三元组能救回来，**无约束时救不回来**。
 *
 * 所以做名称匹配前先把**已知成员名**摘掉。这不是猜语义：
 * 名字来自 `room.participants`，是精确子串，摘掉不丢信息（说话人仍在记忆里）。
 */
export function stripSpeakerNames(title, names = []) {
  let out = String(title || "");
  // 长的先替换，避免「技术架构师」被「架构师」先切一半
  for (const name of [...new Set(names)].filter(Boolean).sort((left, right) => right.length - left.length)) {
    out = out.split(name).join("");
  }
  return out.replace(/^[\s:：,，、\-—]+/, "").trim();
}

/** 房间里的说话人名单（用于从标题里摘掉）。 */
const speakerNamesOf = (room) => (Array.isArray(room && room.participants) ? room.participants : [])
  .map((member) => String((member && member.name) || "").trim())
  .filter(Boolean);

/** 名称规范化：去空白与标点，用于第 ② 层。 */
export function normalizePositionName(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s，。！？、；：""''（）()《》…,.!?;:\-@#*`[\]【】]/g, "");
}

export function positionRegistryOf(room) {
  return Array.isArray(room && room.positionRegistry) ? room.positionRegistry : [];
}

/** 待解析队列：引用了一个不在注册表里的 Position，先存着，不生成正式事件。 */
export function pendingStancesOf(room) {
  return Array.isArray(room && room.pendingStanceEvents) ? room.pendingStanceEvents : [];
}

/**
 * 解析一个 Position 候选。
 *
 * @param {object} room
 * @param {{ title?: string, subject?: string, value?: string, unit?: string, issueId?: string }} candidate
 * @returns {{ positionId: string, created: boolean, reason: string }}
 */
/**
 * 解析一个 Position 候选。**匹配优先级严格按下面四层**：
 *
 * ① 同一 Issue 下，identity properties（subject + value + unit）**全部匹配** → 复用
 * ② 规范化名称完全相同，**且无身份属性冲突** → 复用
 * ③ 模糊匹配 / 模型辅助 → 暂不启用
 * ④ 无法确定 → **新建 Provisional Position**（宁可两个节点，也不错误合并）
 *
 * positionId **完全由程序生成**，用房间级序号计数器，删除不会撞号，
 * 模型只能识别/匹配/提出新方案，不能指定 id。
 */
export function resolvePosition(room, candidate, at = new Date().toISOString()) {
  if (!room || !candidate) return null;
  const title = String(candidate.title || candidate.subject || candidate.value || "").trim();
  if (!title) return null;
  room.positionRegistry = Array.isArray(room.positionRegistry) ? room.positionRegistry : [];
  const registry = room.positionRegistry;

  const identity = identityOf(candidate);
  const issueId = String(candidate.issueId || "").trim();

  /* ① 同一 Issue 下 identity 全部匹配 */
  if (identity) {
    const sameIdentity = registry.find((entry) => entry
      && identityCompatible(entry.identity, identity)
      && String(entry.issueId || "").trim() === issueId);
    if (sameIdentity) {
      sameIdentity.lastSeenAt = at;
      // 一旦被身份属性确认过，就不再是暂定
      sameIdentity.provisional = false;
      return { positionId: sameIdentity.positionId, created: false, reason: "identity" };
    }
  }

  /* ② 规范化名称完全相同，且无身份属性冲突 */
  // 先摘掉说话人：Position 是方案本身，说话人属于 Claim
  const subjectTitle = stripSpeakerNames(title, speakerNamesOf(room)) || title;
  const normalized = normalizePositionName(subjectTitle);
  // 第②层同样限定在同一个 Issue 下：Position 归属 Issue，跨议题同名不能合并
  const sameName = registry.find((entry) => entry
    && entry.normalized === normalized
    && String(entry.issueId || "").trim() === issueId
    && !identityConflicts(entry.identity, identity));
  if (sameName) {
    sameName.lastSeenAt = at;
    if (identity && !sameName.identity) sameName.identity = identity;
    return { positionId: sameName.positionId, created: false, reason: "normalized-name" };
  }

  /* ③b 元陈述不是方案：没有身份属性时直接拒绝，不注册 */
  if (!identity && looksLikeMetaStatement({ title })) {
    room.positionRejected = Array.isArray(room.positionRejected) ? room.positionRejected : [];
    room.positionRejected.push({ at, title: title.slice(0, 60), reason: "meta-statement" });
    if (room.positionRejected.length > 50) {
      room.positionRejected.splice(0, room.positionRejected.length - 50);
    }
    return null;
  }

  /* ④ 新建 Provisional Position —— id 由程序分配 */
  room.positionSeq = Number.isInteger(room.positionSeq) ? room.positionSeq + 1 : 1;
  const positionId = `pos-${room.positionSeq}`;
  // proposedBy 只是**记录**最初提出者，绝不参与身份判定
  const proposedBy = String(candidate.proposedBy || "").trim();
  registry.push({
    positionId,
    title,
    normalized,
    identity,
    issueId,
    ...(proposedBy ? { proposedBy } : {}),
    aliases: [],
    provisional: true,
    createdAt: at,
    lastSeenAt: at,
  });
  return { positionId, created: true, reason: "new-provisional" };
}

/** 两个身份属性是否冲突：都有值且不相等才算冲突。 */
export function identityConflicts(left, right) {
  if (!left || !right) return false;
  return left !== right;
}
/** 这个 positionId 在注册表里吗。 */
export const hasPosition = (room, positionId) =>
  positionRegistryOf(room).some((entry) => entry && entry.positionId === positionId);

/** 给模型看的方案清单。 */
export function positionRegistryBrief(room, limit = 10) {
  return positionRegistryOf(room).slice(-limit).map((entry) => ({
    positionId: entry.positionId,
    title: entry.title,
  }));
}

/** 文本里的数字串（排序后比较）：`200` 和 `20000` 必须能分开。 */
const numbersOf = (text) => [...String(text || "").matchAll(/\d+(?:\.\d+)?/g)]
  .map((match) => match[0]).sort();

/** 字符二元组覆盖率。 */
function coverageOf(left, right) {
  if (!left || !right) return 0;
  const grams = new Set();
  for (let i = 0; i < left.length - 1; i += 1) grams.add(left.slice(i, i + 2));
  if (grams.size === 0) return 0;
  let hits = 0;
  for (let i = 0; i < right.length - 1; i += 1) {
    if (grams.has(right.slice(i, i + 2))) hits += 1;
  }
  return hits / Math.max(1, grams.size);
}

/**
 * 去掉「怎么改」的动词：`上限改为 200 条` 与 `上限 200 条` 是同一个方案。
 *
 * 这是**对称**处理（两边都去），所以不会自己制造合并；而且只处理一小撮
 * 封闭的动词，不猜语义。
 */
const MODIFIER_VERBS = /(最终定为|最终改成|改为|改成|设为|定为|调成|调整为|变成)/g;
const coreOf = (text) => normalizePositionName(text).replace(MODIFIER_VERBS, "");

/**
 * `propose` 的等价校验（P3.2 补丁）。
 *
 * 模型偶尔会把「其实已有方案」的表态判成 `propose`——一旦照它新建，
 * Position 凭空多一个，"他改过主意"这件事也跟着丢了。
 *
 * 所以新建之前先问一句：注册表里有没有**等价**的方案？
 *
 * **只用于 propose 这一条路径**——四层匹配优先级是 P2 冻结的契约，一行不动。
 *
 * 判定刻意保守且确定性：
 *   ① 规范化后完全相同
 *   ② 一条包含另一条，且较短那条 ≥ 4 字
 *   ③ 二元组覆盖率 ≥ 0.8
 * 但**两边数字集合不同就一律不等价**——「上限 200 条」与「上限 20000 条」
 * 二元组覆盖率很高，却是两个互斥方案，绝不能合并。
 *
 * @returns {{positionId:string, reason:string}|null}
 */
export function equivalentPositionOf(room, text, issueId = "") {
  const registry = positionRegistryOf(room).filter(Boolean);
  const target = coreOf(text);
  if (!target || target.length < 4) return null; // 太短的串（如「200」）没有辨识度，不参与等价判定
  const targetNumbers = numbersOf(text).join(",");
  const scope = String(issueId || "").trim();

  let best = null;
  for (const entry of registry) {
    const title = String(entry.title || "");
    const candidate = coreOf(title);
    if (!candidate) continue;
    // 跨 Issue 不合并（P2 契约）
    const entryIssue = String(entry.issueId || "").trim();
    if (scope && entryIssue && entryIssue !== scope) continue;
    // 数字不同 → 一定是不同方案
    if (numbersOf(title).join(",") !== targetNumbers) continue;

    let reason = "";
    if (candidate === target) reason = "same-name";
    else if (Math.min(candidate.length, target.length) >= 4
      && (candidate.includes(target) || target.includes(candidate))) reason = "containment";
    else if (target.length >= 4 && coverageOf(target, candidate) >= 0.8) reason = "coverage";
    if (!reason) continue;

    // 多个候选时取「名字更长」的那个（信息更全），结果稳定
    if (!best || candidate.length > best.length) best = { positionId: entry.positionId, reason, length: candidate.length };
  }
  return best ? { positionId: best.positionId, reason: best.reason } : null;
}
