/**
 * Issue Registry（v1.15）
 *
 * 问题：以前每轮提取让模型自由生成 issueId，同一件事每轮换个名字——
 * 实测一场讨论切出 5 个议题，「200 上限」的主张和「200 与 20000 是分工」的主张
 * 落在不同议题下，于是同一成员的三次表态没有一次被判成立场变化。
 *
 * 现在改成「注册表 + 模型判断 + 程序分配」：
 *
 *   读取已有 Issue Registry
 *        ↓
 *   模型提取当前议题，并对每个候选给出判断：
 *     same_issue / related_issue / new_issue / uncertain
 *        ↓
 *   程序分配或复用稳定 issueId
 *
 * 原则（参考 Zep 的实体解析）：
 *   **不确定时宁可保留两个节点，也不要错误合并两个实体。**
 *   所以 uncertain 一律新建，绝不自动合并；自动合并只发生在
 *   「规范化后完全相同」或「命中别名」这种确定性情形。
 */

import { vetoSameMatch } from "./issue-veto.js";

export const ISSUE_RELATIONS = Object.freeze(["same_issue", "related_issue", "new_issue", "uncertain"]);

/** 名称规范化：去掉空白与常见标点，用于确定性比对。 */
export function normalizeIssueName(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s，。！？、；：""''（）()《》…,.!?;:\-@#*`[\]【】]/g, "");
}

/** 房间的议题注册表（读）。 */
export function issueRegistryOf(room) {
  return Array.isArray(room && room.issueRegistry) ? room.issueRegistry : [];
}

/**
 * 确定性匹配：只认「规范化后完全相同」或「命中别名」。
 * 模糊相似度**不**在这里做——那属于模型判断的范畴。
 */
export function findIssueMatch(registry, question) {
  const target = normalizeIssueName(question);
  if (!target) return null;
  for (const entry of Array.isArray(registry) ? registry : []) {
    if (!entry) continue;
    if (normalizeIssueName(entry.question) === target) return entry;
    const aliasHit = (Array.isArray(entry.aliases) ? entry.aliases : [])
      .some((alias) => normalizeIssueName(alias) === target);
    if (aliasHit) return entry;
  }
  return null;
}

/** 下一个稳定 id：来自注册表序号，跨轮不变。 */
export function nextIssueId(registry) {
  return `iss-${(Array.isArray(registry) ? registry.length : 0) + 1}`;
}

/**
 * 归一一个议题候选，决定它该用哪个 issueId。
 *
 * v1.33：**禁止静默默认**。以前 `relation` 缺失时直接当 `new_issue`，
 * 于是"模型没按 schema 输出"和"模型明确说是新议题"在代码里无法区分，
 * 整条四分支语义解析链路就等于没接。现在缺字段/非法值一律返回 `ok: false`，
 * 由调用方决定重试还是显式降级——**不能悄悄新建**。
 *
 * 唯一可以绕过 relation 的是**确定性全等匹配**：规范化后完全一样就是同一个议题，
 * 这不需要模型表态，也不需要它给 matches。
 *
 * @param {object} room
 * @param {{ id?: string, question: string, relation?: string, matches?: string, aliases?: string[] }} candidate
 * @param {string} at
 * @returns {{ok:true, issueId:string, question:string, created:boolean, relatedTo?:string, reason:string, aliasAdded?:string}
 *          | {ok:false, error:string, detail?:string}}
 */
export function resolveIssue(room, candidate, at = new Date().toISOString()) {
  if (!room) return { ok: false, error: "no-room" };
  const question = String((candidate && (candidate.question || candidate.id)) || "").trim();
  if (!question) return { ok: false, error: "no-question" };
  room.issueRegistry = Array.isArray(room.issueRegistry) ? room.issueRegistry : [];
  const registry = room.issueRegistry;

  /* ① 确定性优先：规范化后完全相同或命中别名 → 直接复用（不依赖模型表态） */
  const deterministic = findIssueMatch(registry, question);
  if (deterministic) {
    deterministic.lastSeenAt = at;
    return {
      ok: true,
      issueId: deterministic.issueId,
      question: deterministic.question,
      created: false,
      reason: "normalized-match",
    };
  }

  /**
   * ② 从这里开始需要模型判断。**判断不了不等于不能落库**（P1）。
   *
   * 旧行为：relation 缺失/非法、matches 指不到 → 返回 ok:false → 上层抛错 →
   *        整轮记忆作废。真机上因此丢过一整轮的提取结果。
   *
   * 新行为：**先给议题分配稳定 id**，关系合法就建立关系，非法就标
   *        `relationUnresolved` + `relationError` 并保留节点。
   *        既不会丢掉内容，也不会把 same_issue 悄悄当成 new_issue——
   *        标记会一直挂在节点上，读侧看得见。
   */
  const relation = String((candidate && candidate.relation) || "").trim();
  const matches = String((candidate && candidate.matches) || "").trim();
  const selfId = String((candidate && candidate.id) || "").trim();

  const createNode = (extra = {}) => {
    const issueId = nextIssueId(registry);
    registry.push({
      issueId,
      question,
      aliases: [],
      ...(extra.relatedTo ? { relatedTo: extra.relatedTo } : {}),
      ...(extra.relationUnresolved ? { relationUnresolved: true, relationError: extra.relationError } : {}),
      ...(extra.uncertain ? { uncertain: true } : {}),
      createdAt: at,
      lastSeenAt: at,
    });
    return {
      ok: true,
      issueId,
      question,
      created: true,
      ...(extra.relatedTo ? { relatedTo: extra.relatedTo } : {}),
      ...(extra.relationUnresolved
        ? { unresolved: true, error: extra.relationError, reason: "relation-unresolved" }
        : { reason: extra.reason || "new_issue" }),
    };
  };
  const unresolved = (error) => createNode({ relationUnresolved: true, relationError: error });

  // 关系本身不可用：仍然建节点，但明确标记（绝不静默当 new_issue）
  if (!relation) return unresolved("relation-missing");
  if (!ISSUE_RELATIONS.includes(relation)) return unresolved(`relation-invalid:${relation}`);

  /* ③ same_issue：指向得到就合并；指不到就建节点 + 标记 unresolved */
  if (relation === "same_issue") {
    if (!matches) return unresolved("matches-missing");
    if (matches === selfId) return unresolved("matches-self");
    const target = registry.find((entry) => entry && entry.issueId === matches);
    if (!target) return unresolved(`matches-unknown:${matches}`);
    // 只有**确认同一议题之后**才登记别名，且统一走规范化后的文本
    const alias = question.slice(0, 80);
    let aliasAdded;
    if (alias && normalizeIssueName(alias) !== normalizeIssueName(target.question)
      && !(Array.isArray(target.aliases) ? target.aliases : []).some((item) => normalizeIssueName(item) === normalizeIssueName(alias))) {
      target.aliases = Array.isArray(target.aliases) ? target.aliases : [];
      target.aliases.push(alias);
      aliasAdded = alias;
    }
    target.lastSeenAt = at;
    return {
      ok: true,
      issueId: target.issueId,
      question: target.question,
      created: false,
      reason: "model-same-issue",
      ...(aliasAdded ? { aliasAdded } : {}),
    };
  }

  /* ④ related_issue：指向得到就关联；指不到就建节点 + 标记 */
  if (relation === "related_issue") {
    if (!matches) return unresolved("matches-missing");
    if (matches === selfId) return unresolved("matches-self");
    if (!registry.some((entry) => entry && entry.issueId === matches)) {
      return unresolved(`matches-unknown:${matches}`);
    }
    return createNode({ relatedTo: matches, reason: relation });
  }

  /* ⑤ new_issue / uncertain → 新建（Zep 原则：宁可留两个节点，也不错误合并） */
  return createNode({ uncertain: relation === "uncertain", reason: relation });
}

/** 一条注册表条目的模型视图。 */
const briefOf = (entry) => ({
  issueId: entry.issueId,
  question: entry.question,
  aliases: Array.isArray(entry.aliases) ? entry.aliases.slice(0, 3) : [],
  ...(entry.relatedTo ? { relatedTo: entry.relatedTo } : {}),
});

/** 字符二元组重叠数：便宜、确定性，只用来排序候选，不作判定。 */
function bigramOverlap(left, right) {
  if (!left || !right) return 0;
  const grams = new Set();
  for (let i = 0; i < left.length - 1; i += 1) grams.add(left.slice(i, i + 2));
  if (grams.size === 0) return 0;
  let hit = 0;
  for (let i = 0; i < right.length - 1; i += 1) {
    if (grams.has(right.slice(i, i + 2))) hit += 1;
  }
  return hit;
}

/**
 * 把注册表压缩成给模型看的候选清单（id + 问题 + 别名）。
 *
 * v1.33：以前是 `slice(-12)`——**只取最近 12 条**，议题一多，相关的老议题就掉出视野，
 * 模型只能新建。现在按「与当前文本的字符重叠」排序后再截断，
 * 仍然保留最近的条目（重叠为 0 时按时间倒序），最后按时间正序输出，稳定可复现。
 *
 * @param {object} room
 * @param {number} limit 最多给几条
 * @param {{hint?: string}} options hint = 本次要判断的文本（讨论记录/待补要点），用来挑相关议题
 */
export function issueRegistryBrief(room, limit = 12, { hint = "" } = {}) {
  const registry = issueRegistryOf(room).filter(Boolean);
  if (registry.length <= limit) return registry.map(briefOf);
  const hintNorm = normalizeIssueName(hint);
  const ranked = registry.map((entry, index) => ({
    entry,
    index,
    score: hintNorm ? bigramOverlap(hintNorm, normalizeIssueName(String(entry.question || ""))) : 0,
  }));
  ranked.sort((left, right) => right.score - left.score || right.index - left.index);
  return ranked.slice(0, Math.max(1, limit))
    .sort((left, right) => left.index - right.index)
    .map((item) => briefOf(item.entry));
}

/** 给模型看的候选清单正文（一次拼好，三条路径共用）。 */
export function issueBriefText(brief) {
  const rows = Array.isArray(brief) ? brief : [];
  if (rows.length === 0) return "（还没有任何议题，本次提取可以新建）";
  return rows.map((entry) => {
    const aliases = entry.aliases && entry.aliases.length > 0 ? `  别名：${entry.aliases.join(" / ")}` : "";
    const related = entry.relatedTo ? `  相关：${entry.relatedTo}` : "";
    return `· ${entry.issueId}｜${entry.question}${aliases}${related}`;
  }).join("\n");
}

/**
 * 落库**之前**的议题契约校验（纯函数，不写注册表）。
 *
 * 为什么要在写之前查：契约违约要能触发一次重试，而重试不能留下半截的注册表
 * （否则每重试一次就多几个节点，正是这次要修的病）。
 *
 * 规范化后完全相同的议题不需要 relation —— 确定性匹配本来就够。
 *
 * @returns {string[]} 问题列表，空数组表示全部合法
 */
export function checkIssueRelations(room, issues = []) {
  const registry = issueRegistryOf(room);
  const list = Array.isArray(issues) ? issues.filter(Boolean) : [];
  /**
   * 同一份输出里声明的议题 id 也算合法目标。
   *
   * 真机教训（0.155.0）：模型一次声明两个议题，第二个用 `related_issue` 指向
   * **同批的第一个议题 id**（注册表里还没有它，因为它也是这次才建的）。
   * 只看注册表就判成 `matches-unknown` → 整轮记忆抽取作废。
   * 太严的校验比没有校验更糟。
   */
  const declaredIds = new Set(list.map((issue) => String(issue.id || "").trim()).filter(Boolean));
  const problems = [];
  for (const issue of list) {
    const label = String(issue.question || issue.id || "").trim();
    if (!label) continue;
    if (findIssueMatch(registry, label)) continue; // 确定性命中，不需要模型表态
    const relation = String(issue.relation || "").trim();
    if (!relation) { problems.push(`relation-missing:${label}`); continue; }
    if (!ISSUE_RELATIONS.includes(relation)) { problems.push(`relation-invalid:${relation}:${label}`); continue; }
    if (relation === "same_issue" || relation === "related_issue") {
      const matches = String(issue.matches || "").trim();
      if (!matches) problems.push(`matches-missing:${label}`);
      else if (matches === String(issue.id || "").trim()) problems.push(`matches-self:${label}`);
      else if (!registry.some((entry) => entry && entry.issueId === matches) && !declaredIds.has(matches)) {
        problems.push(`matches-unknown:${matches}:${label}`);
      }
    }
  }
  return problems;
}

/**
 * 两阶段议题规划（P1 / 0.158）。
 *
 * 用户给的正确顺序：
 *
 *   模型输出 → 内容校验 → 合法记忆保存 → **Issue ID 分配** → 关系解析
 *                                                      ├ 合法 → 建立关系
 *                                                      └ 非法 → unresolved + warning
 *
 * 为什么必须两阶段：模型可能写 `B related_issue → A` 而 A 排在 B 后面。
 * 一边解析一边建节点的话，处理 B 时 A 还没有 id，只能判 unresolved。
 * 先把所有 id 分配好，再统一解析关系，前后向引用都能对上。
 *
 * 阶段 1a：确定性匹配（规范化全等 / 别名）直接复用，不需要模型表态
 * 阶段 1b：`same_issue` 且目标已可解析 → 复用目标（支持链式，带防环）
 * 阶段 1c：其余 → 建节点，关系留到阶段 2
 * 阶段 2 ：`related_issue` 建关联；其余非法关系标 unresolved
 *
 * @returns {{ mappings: Array<{declaredId:string, issueId:string, created:boolean}>, problems: string[] }}
 */
export function planIssues(room, issueList, at = new Date().toISOString()) {
  const registry = issueRegistryOf(room);
  room.issueRegistry = registry;
  const list = (Array.isArray(issueList) ? issueList : []).filter(Boolean);
  const mappings = [];
  const problems = [];
  const mapped = new Map();          // declaredId → { issueId, question, created }
  const deferred = [];               // same_issue 等待目标出现
  const pending = [];                // 已建节点，关系待解析
  const vetoes = new Map();          // same_issue 被否决的记录（declaredId → 详情）
  const droppedIds = [];             // 因为不构成独立议题而没建节点的声明名

  const targetOf = (matches) => {
    const key = String(matches || "").trim();
    if (!key) return null;
    if (mapped.has(key)) return mapped.get(key).issueId;
    const hit = registry.find((entry) => entry && entry.issueId === key);
    return hit ? hit.issueId : null;
  };

  const bind = (issue, issueId, question, created) => {
    const declaredId = String((issue && issue.id) || "").trim();
    if (declaredId) mapped.set(declaredId, { issueId, question, created });
    // question 必须带出去：finalize 用它物化 issue 记忆，漏了就会退化成 title=issueId
    mappings.push({ declaredId, issueId, question, created });
  };

  // ---- 阶段 1a：确定性匹配 ----
  for (const issue of list) {
    const question = String(issue.question || issue.id || "").trim();
    if (!question) continue;
    const deterministic = findIssueMatch(registry, question);
    if (!deterministic) continue;
    deterministic.lastSeenAt = at;
    bind(issue, deterministic.issueId, deterministic.question, false);
  }

  const unresolvedSoFar = (issue) => {
    const declaredId = String((issue && issue.id) || "").trim();
    return declaredId ? mapped.has(declaredId) : false;
  };

  // ---- 阶段 1b：先建「非 same_issue」的节点（它们不依赖别人）----
  for (const issue of list) {
    if (unresolvedSoFar(issue)) continue;
    const question = String(issue.question || issue.id || "").trim();
    if (!question) continue;
    // same_issue 可能指向本批里的任意一条，留到 1c 等它们都到位
    if (String(issue.relation || "").trim() === "same_issue") continue;
    const issueId = nextIssueId(registry);
    const declaredId = String(issue.id || "").trim();
    registry.push({
      issueId, question, aliases: [], createdAt: at, lastSeenAt: at,
      // 判定依据随节点一起留档：事后能回答「当时为什么判成新议题」
      ...(issue.judgment ? { judgment: issue.judgment } : {}),
      // 否决记录单独挂在 mergeVetoed 上，**不写进 judgment**（那是模型的原始输出）
      ...(vetoes.has(declaredId) ? { mergeVetoed: vetoes.get(declaredId) } : {}),
    });
    pending.push({ issueId, issue });
    bind(issue, issueId, question, true);
  }

  // ---- 阶段 1c：same_issue 链式复用（目标现在都已分配 id）----
  /**
   * Same-Match Veto（0.164.1）：模型说 same_issue 时，先过语义锚点充分性检查。
   *
   *   放行      → 照旧合并
   *   drop      → 新议题本身不成立（「这个问题怎么处理」）→ **不建节点**，
   *               记忆保持 unanchored
   *   downgrade → 有锚点但对不上目标 → 当独立议题建节点，关系降级为 uncertain
   *
   * 判据见 `issue-veto.js`：不是全局字符重叠阈值（那会误拒「缓存选哪个」这种
   * 重叠 0.045 但锚点明确的合法改写）。
   */
  const sameIssueQueue = list.filter((issue) => {
    if (unresolvedSoFar(issue)) return false;
    const question = String(issue.question || issue.id || "").trim();
    return question && String(issue.relation || "").trim() === "same_issue";
  });
  let progressed = true;
  while (progressed && sameIssueQueue.length > 0) {
    progressed = false;
    for (let index = sameIssueQueue.length - 1; index >= 0; index -= 1) {
      const issue = sameIssueQueue[index];
      const declaredId = String(issue.id || "").trim();
      const matches = String(issue.matches || "").trim();
      if (!matches || matches === declaredId) continue; // 自引用留到阶段 2 标 unresolved
      const targetId = targetOf(matches);
      if (!targetId) continue;
      const target = registry.find((entry) => entry && entry.issueId === targetId);
      if (!target) continue;
      const question = String(issue.question || declaredId).trim();
      const verdict = vetoSameMatch({ incoming: question, target: target.question });
      if (verdict.veto) {
        vetoes.set(declaredId, {
          action: verdict.action,
          reason: verdict.reason,
          anchors: verdict.anchors.slice(0, 6),
          shared: verdict.shared.slice(0, 6),
          targetId: target.issueId,
          targetQuestion: target.question,
          at,
        });
        if (verdict.action === "drop") {
          // 不创建 Issue：映射到 null，记忆落成「未归属」（0.161 的 unanchored 通道）
          bind(issue, null, question, false);
          droppedIds.push({ declaredId, question, ...vetoes.get(declaredId) });
          sameIssueQueue.splice(index, 1);
          progressed = true;
        }
        // downgrade：留在队列里，交给 1d 建节点
        continue;
      }
      const alias = question.slice(0, 80);
      if (alias && normalizeIssueName(alias) !== normalizeIssueName(target.question)
        && !(Array.isArray(target.aliases) ? target.aliases : []).some((item) => normalizeIssueName(item) === normalizeIssueName(alias))) {
        target.aliases = Array.isArray(target.aliases) ? target.aliases : [];
        target.aliases.push(alias);
      }
      target.lastSeenAt = at;
      bind(issue, target.issueId, target.question, false);
      sameIssueQueue.splice(index, 1);
      progressed = true;
    }
  }

  // ---- 阶段 1d：剩下的 same_issue（目标始终没出现 / 成环 / 被否决）→ 建节点 ----
  for (const issue of sameIssueQueue) {
    if (unresolvedSoFar(issue)) continue;
    const question = String(issue.question || issue.id || "").trim();
    if (!question) continue;
    const issueId = nextIssueId(registry);
    const declaredId = String(issue.id || "").trim();
    registry.push({
      issueId, question, aliases: [], createdAt: at, lastSeenAt: at,
      // 判定依据随节点一起留档：事后能回答「当时为什么判成新议题」
      ...(issue.judgment ? { judgment: issue.judgment } : {}),
      // 否决记录单独挂在 mergeVetoed 上，**不写进 judgment**（那是模型的原始输出）
      ...(vetoes.has(declaredId) ? { mergeVetoed: vetoes.get(declaredId) } : {}),
    });
    pending.push({ issueId, issue });
    bind(issue, issueId, question, true);
  }

  // ---- 阶段 2：解析关系 ----
  for (const { issueId, issue } of pending) {
    const entry = registry.find((item) => item && item.issueId === issueId);
    if (!entry) continue;
    const relation = String(issue.relation || "").trim();
    const declaredId = String(issue.id || "").trim();
    const matches = String(issue.matches || "").trim();
    const markUnresolved = (error) => {
      entry.relationUnresolved = true;
      entry.relationError = error;
      problems.push(`${error}:${entry.question}`);
    };

    if (!relation) { markUnresolved("relation-missing"); continue; }
    if (!ISSUE_RELATIONS.includes(relation)) { markUnresolved(`relation-invalid:${relation}`); continue; }
    if (relation === "new_issue" || relation === "uncertain") {
      if (relation === "uncertain") entry.uncertain = true;
      continue;
    }
    if (matches && matches === declaredId) { markUnresolved("matches-self"); continue; }
    if (!matches) { markUnresolved("matches-missing"); continue; }
    const targetId = targetOf(matches);
    if (!targetId || targetId === issueId) { markUnresolved(`matches-unknown:${matches}`); continue; }
    if (relation === "related_issue") entry.relatedTo = targetId;
    // same_issue 走到这里说明目标始终没出现（阶段 1b 已处理可解析的），标记而不是静默当新议题
    if (relation === "same_issue") markUnresolved(`matches-unknown:${matches}`);
  }

  return { mappings, problems, droppedIds };
}
