/**
 * Belief Engine（最小版，v1.16）
 *
 * 参照 arXiv 2605.15343 "Belief Engine: Making Agent Stance Auditable in LLM Deliberation"：
 * 立场不是一个"从 claim 推导出来的副产品"，而是**独立的数值状态**，
 * 用 log-odds 表示，每条论据对它做增量更新。
 *
 * 为什么值得改：我们现在靠「模型主动写出一条新 claim」才能判出立场变化——
 * 实测成员明明说了「撤回 20000，支持 200」，模型却记成了别的事，立场变化就丢了。
 *  Belief Engine 里立场是状态，即使某次抽取漏了，轨迹依然在。
 *
 * 两个可调参数：
 *   UPTAKE     新论据能把立场推动多少（采纳率）
 *   ANCHORING  立场被拉回初始值的强度（锚定）
 */

import { hasPosition, positionRegistryOf } from "./positions.js";
import { arbitrateStance, mergeSources, enrichFact } from "./stance-arbiter.js";

/**
 * StanceEvent 的事件类型。
 *
 * 全部**追加**到 `room.stanceEvents`，绝不覆盖历史。但要注意来源不止一处：
 *
 *   stance/updated        某人针对**一个** Position 的一次表态（beliefs.js，带 log-odds）
 *   stance/switch_support 模型判出的改口：from 撤回、to 增加（beliefs.js，带 log-odds）
 *   stance/changed        程序从**记忆位移**推出来的改口（memory.js 的 recordStanceChange，
 *                         确定性、有 from/to 和自己的幂等键，但**不带 log-odds**）
 *
 * 前两个来自"立场裁判"那条模型链路，第三个来自"记忆抽取"链路。
 * 两条链路互补：模型漏判时记忆位移仍能留下改口痕迹。
 * 但消费方必须知道有**三种**，不能只看 beliefs.js 里那两个。
 */
export const STANCE_EVENT_TYPES = Object.freeze({
  UPDATED: "stance/updated",
  SWITCH: "stance/switch_support",
  CHANGED: "stance/changed",
});

/**
 * 事件来源（P4.1）。
 *
 *   semantic   —— 立场裁判读懂了发言（带 quote、带强度、**带 log-odds**）
 *   structural —— 程序发现同一个人在同一议题下的 Position 变了（确定性、**不带 log-odds**）
 *
 * **权威划分**：
 *   · `beliefs` 的数值只归 semantic：它有权重和采纳率，能算增量；
 *     structural 没有强度信息，如果也动数值就会和 semantic 重复累计。
 *   · 「他改过主意」这件事归**两者并集**：structural 是安全网
 *     （模型漏判时它照样能留下痕迹），semantic 提供可读的证据与方向。
 *   · 消费方只该读 `stanceTimelineOf()`，不要自己分类型处理。
 */
export const STANCE_SOURCE = Object.freeze({
  SEMANTIC: "semantic",
  STRUCTURAL: "structural",
});

/** 改口事实的键：同一个 member + from → to 视为同一件事，两条来源可合并。 */
export const stanceFactKeyOf = (member, from, to) =>
  `${String(member || "").trim()}::${String(from || "").trim()}->${String(to || "").trim()}`;

/**
 * 幂等键（P3.1）。
 *
 * 现实风险：finalize 会重试（实测 attempts 到过 5），同一条发言可能被**重复应用**，
 * 于是 log-odds 双倍累计——立场变成"说过两次就算更强"。
 * 所以按「谁 · 哪条发言 · 对哪个方案 · 什么方向」去重，重放不会再累加。
 */
const argumentKeyOf = (member, sourceMessageId, positionId, polarity) =>
  `${member}::${sourceMessageId}::${positionId}::${polarity}`;
const switchKeyOf = (member, sourceMessageId, from, to) =>
  `${member}::${sourceMessageId}::${from}->${to}`;

/** 已经应用过的幂等键（存在房间上，跨轮持久）。 */
const appliedKeysOf = (room) => {
  room.stanceAppliedKeys = Array.isArray(room.stanceAppliedKeys) ? room.stanceAppliedKeys : [];
  return room.stanceAppliedKeys;
};

/** 拒收记录（有界）：坏事件不该静默消失，要能看见为什么被拒。 */
const rejectStance = (room, record) => {
  room.stanceRejections = Array.isArray(room.stanceRejections) ? room.stanceRejections : [];
  room.stanceRejections.push(record);
  if (room.stanceRejections.length > 50) room.stanceRejections.splice(0, room.stanceRejections.length - 50);
  return null;
};

/**
 * 两个 Position 是否属于同一个 Issue。
 *
 * 改口（A→B）必须发生在**同一个议题**内：跨议题的"A 撤回、B 支持"不是改口，
 * 是两个独立表态被模型拼在了一起。任一边没有挂议题时不拦（信息不足，不猜）。
 */
export function sameIssueOf(room, left, right) {
  const registry = positionRegistryOf(room);
  const fromEntry = registry.find((entry) => entry && entry.positionId === left);
  const toEntry = registry.find((entry) => entry && entry.positionId === right);
  const fromIssue = fromEntry && String(fromEntry.issueId || "").trim();
  const toIssue = toEntry && String(toEntry.issueId || "").trim();
  if (!fromIssue || !toIssue) return true;
  return fromIssue === toIssue;
}

/** 论据强度 → 权重。数值是初始设定，可调。 */
export const STRENGTH_WEIGHT = Object.freeze({ weak: 0.5, medium: 1, strong: 2 });

/** 默认采纳率：每条论据的权重乘这个系数。 */
export const DEFAULT_UPTAKE = 1;

/** 默认锚定强度：0 = 完全按证据走；1 = 完全不动。 */
export const DEFAULT_ANCHORING = 0;

/** 视角键：一个成员对一个 Position 的立场。 */
export const beliefKeyOf = (member, positionId) => `${String(member || "").trim()}::${String(positionId || "").trim()}`;

/** 读一个成员对某个 Position 的当前 log-odds（默认 0 = 中立）。 */
export function logOddsOf(room, member, positionId) {
  const beliefs = room && room.beliefs && typeof room.beliefs === "object" ? room.beliefs : {};
  const entry = beliefs[beliefKeyOf(member, positionId)];
  return entry && Number.isFinite(entry.logodds) ? entry.logodds : 0;
}

/** 把 log-odds 转成人话（概率）。 */
export const probabilityOf = (logodds) => 1 / (1 + Math.exp(-Number(logodds) || 0));

/**
 * 施加一条论据：更新 log-odds 并追加一条可审计的更新事件。
 *
 * @param {object} room
 * @param {{ member: string, positionId: string, polarity: "support"|"oppose", strength?: "weak"|"medium"|"strong",
 *           quote?: string, sourceMessageId?: string, issueId?: string }} argument
 * @param {{ uptake?: number, anchoring?: number, at?: string }} options
 * @returns {null|object} 更新事件；参数不全或没有实际移动时返回 null
 */
export function applyArgument(room, argument, options = {}) {
  if (!room || !argument) return null;
  const member = String(argument.member || "").trim();
  const positionId = String(argument.positionId || "").trim();
  const sourceMessageId = String(argument.sourceMessageId || "").trim();

  /**
   * 硬门槛（v1.17）——**这些是确定性数据校验，不交给模型判断**。
   *
   *   positionId 为空            → 丢弃
   *   actor 为空                 → 丢弃
   *   sourceMessageId 不存在     → 拒绝入库（无法审计的立场不该存在）
   *   Position 不在 Registry     → 暂存待解析，**不自动创建正式事件**
   */
  if (!member) return null;
  if (!positionId) return null;
  if (!sourceMessageId) return null;
  if (!hasPosition(room, positionId)) {
    room.pendingStanceEvents = Array.isArray(room.pendingStanceEvents) ? room.pendingStanceEvents : [];
    room.pendingStanceEvents.push({
      at: options.at || new Date().toISOString(),
      reason: "position-not-registered",
      member, positionId, sourceMessageId,
      polarity: argument.polarity,
    });
    return null;
  }

  const polarity = argument.polarity === "oppose" ? -1 : argument.polarity === "support" ? 1 : 0;
  if (polarity === 0) return null;

  /** 幂等（P3.1）：同一条发言对同一个方案的同向表态，重放不再累计。 */
  const appliedKeys = appliedKeysOf(room);
  const argumentKey = argumentKeyOf(member, sourceMessageId, positionId, argument.polarity);
  if (appliedKeys.includes(argumentKey)) return null;

  const uptake = Number.isFinite(options.uptake) ? options.uptake : DEFAULT_UPTAKE;
  const anchoring = Number.isFinite(options.anchoring) ? options.anchoring : DEFAULT_ANCHORING;
  const at = options.at || new Date().toISOString();

  room.beliefs = room.beliefs && typeof room.beliefs === "object" ? room.beliefs : {};
  const key = beliefKeyOf(member, positionId);
  const before = room.beliefs[key] && Number.isFinite(room.beliefs[key].logodds) ? room.beliefs[key].logodds : 0;
  const weight = STRENGTH_WEIGHT[argument.strength] || STRENGTH_WEIGHT.medium;

  // 锚定：先把当前值往 0（中立）拉一点，再叠加新论据
  const anchored = before * (1 - anchoring);
  const after = anchored + polarity * weight * uptake;

  // delta 为 0 = 什么都没变，不该占一条事件
  if (Math.abs(after - before) < 1e-9) return null;

  room.beliefs[key] = { logodds: after, member, positionId, updatedAt: at };

  room.stanceEvents = Array.isArray(room.stanceEvents) ? room.stanceEvents : [];
  const event = {
    type: STANCE_EVENT_TYPES.UPDATED,
    source: STANCE_SOURCE.SEMANTIC,
    sources: [STANCE_SOURCE.SEMANTIC],
    provenance: [sourceMessageId],
    evidenceLevel: "semantic",
    at,
    member,
    positionId,
    issueId: argument.issueId,
    delta: after - before,
    logoddsBefore: before,
    logoddsAfter: after,
    cause: {
      polarity: argument.polarity,
      strength: argument.strength || "medium",
      quote: argument.quote || "",
      sourceMessageId: argument.sourceMessageId || "",
    },
  };
  room.stanceEvents.push(event);
  appliedKeys.push(argumentKey);
  return event;
}

/**
 * 所有成员的立场快照（读模型）。信念状态本身不带议题，按 positionId 归属。
 *
 * @returns {Array<{ member: string, positionId: string, logodds: number, support: number }>}
 */
export function stanceSnapshot(room) {
  const beliefs = room && room.beliefs && typeof room.beliefs === "object" ? room.beliefs : {};
  return Object.values(beliefs)
    .filter((entry) => entry && entry.positionId)
    .map((entry) => ({
      member: entry.member,
      positionId: entry.positionId,
      logodds: entry.logodds,
      support: probabilityOf(entry.logodds),
    }))
    .sort((left, right) => right.logodds - left.logodds);
}

/** 一个成员当前最偏向哪个 Position（log-odds 最大的那个）。 */
export function leadingPositionOf(room, member) {
  const beliefs = room && room.beliefs && typeof room.beliefs === "object" ? room.beliefs : {};
  let best = null;
  for (const entry of Object.values(beliefs)) {
    if (!entry || entry.member !== member) continue;
    if (!best || entry.logodds > best.logodds) best = entry;
  }
  return best ? { positionId: best.positionId, logodds: best.logodds } : null;
}/**
 * 立场转移（v1.21）：**放弃 from，转向 to**，作为**一条事件**记录。
 *
 * 为什么不能拆成两条 support：拆开之后，"他改过主意"这件事就消失了——
 * 只剩两条互不相干的表态，读的人看不出因果。
 * 一条 switch_support 同时携带 from / to 与两个 delta，才是可审计的。
 *
 * Belief 投影：from 撤回一分证据，to 增加一分证据，两边都重新计算。
 */
export function applySwitch(room, argument, options = {}) {
  if (!room || !argument) return null;
  const member = String(argument.member || "").trim();
  const from = String(argument.from || "").trim();
  const to = String(argument.to || "").trim();
  const sourceMessageId = String(argument.sourceMessageId || "").trim();
  if (!member || !from || !to || from === to) return null;
  if (!sourceMessageId) return null;
  if (!hasPosition(room, from) || !hasPosition(room, to)) return null;

  /**
   * 同 Issue 校验（P3.1）：改口（A→B）必须发生在**同一个议题**内。
   * 跨议题的「A 撤回、B 支持」不是改口，是两个独立表态被模型拼在一起，
   * 硬记成 switch 会把两条无关的立场轨迹串起来。
   */
  if (!sameIssueOf(room, from, to)) {
    return rejectStance(room, {
      at: options.at || new Date().toISOString(),
      reason: "cross-issue-switch",
      member, from, to, sourceMessageId,
    });
  }

  /** 幂等（P3.1）：同一条发言的同一次改口只应用一次。 */
  const appliedKeys = appliedKeysOf(room);
  const switchKey = switchKeyOf(member, sourceMessageId, from, to);
  if (appliedKeys.includes(switchKey)) return null;

  const uptake = Number.isFinite(options.uptake) ? options.uptake : DEFAULT_UPTAKE;
  const weight = STRENGTH_WEIGHT[argument.strength] || STRENGTH_WEIGHT.medium;
  const at = options.at || new Date().toISOString();

  room.beliefs = room.beliefs && typeof room.beliefs === "object" ? room.beliefs : {};
  const fromKey = beliefKeyOf(member, from);
  const toKey = beliefKeyOf(member, to);
  const anchoring = Number.isFinite(options.anchoring) ? options.anchoring : DEFAULT_ANCHORING;
  const beforeFrom = room.beliefs[fromKey] && Number.isFinite(room.beliefs[fromKey].logodds) ? room.beliefs[fromKey].logodds : 0;
  const beforeTo = room.beliefs[toKey] && Number.isFinite(room.beliefs[toKey].logodds) ? room.beliefs[toKey].logodds : 0;
  // 与 applyArgument 保持同一套算术（含锚定），否则两边的当前值口径会不一致
  const afterFrom = beforeFrom * (1 - anchoring) - weight * uptake;
  const afterTo = beforeTo * (1 - anchoring) + weight * uptake;
  if (Math.abs(afterFrom - beforeFrom) < 1e-9 && Math.abs(afterTo - beforeTo) < 1e-9) return null;

  /**
   * 仲裁必须在**任何写入之前**（P4.2）。
   *
   * 以前是先改 `beliefs` 再 push 事件——一旦要去重，数值已经改掉、没有回退路径。
   * 现在同一个 `factKey` 只允许一条事实：结构链路记过了就补证据，不再新增事件。
   */
  const verdict = arbitrateStance(room, {
    kind: "switch",
    member,
    from,
    to,
    source: STANCE_SOURCE.SEMANTIC,
    provenance: [sourceMessageId],
  });
  const factKey = stanceFactKeyOf(member, from, to);

  // 数值只归语义链路：即使是合并，这次语义证据也应当被采纳（否则结构事件永远没有数值）
  room.beliefs[fromKey] = { logodds: afterFrom, member, positionId: from, updatedAt: at };
  room.beliefs[toKey] = { logodds: afterTo, member, positionId: to, updatedAt: at };
  appliedKeys.push(switchKey);

  if (!verdict.accepted) {
    const existing = verdict.existing;
    mergeSources(existing, STANCE_SOURCE.SEMANTIC);
    enrichFact(existing, {
      deltaFrom: afterFrom - beforeFrom,
      deltaTo: afterTo - beforeTo,
      quote: argument.quote || "",
      sourceMessageId,
    });
    return existing;
  }

  room.stanceEvents = Array.isArray(room.stanceEvents) ? room.stanceEvents : [];
  const event = {
    type: STANCE_EVENT_TYPES.SWITCH,
    source: STANCE_SOURCE.SEMANTIC,
    sources: [STANCE_SOURCE.SEMANTIC],
    factKey,
    at,
    member,
    from: { positionId: from, logoddsBefore: beforeFrom, logoddsAfter: afterFrom, delta: afterFrom - beforeFrom },
    to: { positionId: to, logoddsBefore: beforeTo, logoddsAfter: afterTo, delta: afterTo - beforeTo },
    cause: {
      quote: argument.quote || "",
      sourceMessageId,
      strength: argument.strength || "medium",
    },
    evidenceLevel: "semantic",
    ...(verdict.contested ? { contested: true, arbitrationGroup: verdict.arbitrationGroup } : {}),
  };
  room.stanceEvents.push(event);
  return event;
}



/* ============================ P3.3：Belief 是派生状态 ============================
 *
 * 事件流是**唯一真相**，`room.beliefs` 只是它的投影。
 * 这样才可能有三个保证：
 *   · 可重建   —— 删掉 beliefs，从事件重放能得回同一个状态
 *   · 可审计   —— 每次变化对应一条带 quote 的事件
 *   · 不重算   —— 重放走的是事件里记录的 after 值，不会把 delta 再叠一次
 */

/**
 * 从事件流重建 belief（纯函数，不改 room）。
 *
 * 刻意使用事件里记录的 `logoddsAfter` 而不是重算 delta：
 * 重算会把「当时用了什么锚定/采纳率」重新猜一遍，而且重复应用会再叠一次。
 * 取记录值 = 幂等 + 与当时状态严格一致。
 */
export function rebuildBeliefs(room, events = null) {
  const list = Array.isArray(events)
    ? events
    : (Array.isArray(room && room.stanceEvents) ? room.stanceEvents : []);
  const next = {};
  const put = (member, positionId, logodds, at) => {
    if (!member || !positionId || !Number.isFinite(logodds)) return;
    next[beliefKeyOf(member, positionId)] = { logodds, member, positionId, updatedAt: at };
  };
  for (const event of list) {
    if (!event || !event.member) continue;
    if (event.type === STANCE_EVENT_TYPES.UPDATED) {
      put(event.member, event.positionId, event.logoddsAfter, event.at);
      continue;
    }
    if (event.type === STANCE_EVENT_TYPES.SWITCH) {
      put(event.member, event.from && event.from.positionId, event.from && event.from.logoddsAfter, event.at);
      put(event.member, event.to && event.to.positionId, event.to && event.to.logoddsAfter, event.at);
    }
  }
  return next;
}

/**
 * 用事件流覆盖 `room.beliefs`，并报告增量状态是否与重放一致。
 *
 * `matched: false` 说明有人在绕过事件直接改 beliefs——那是 bug，不是正常路径。
 */
export function reconcileBeliefs(room) {
  if (!room) return { matched: false, before: {}, after: {} };
  const before = room.beliefs && typeof room.beliefs === "object" ? { ...room.beliefs } : {};
  const after = rebuildBeliefs(room);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  let matched = true;
  for (const key of keys) {
    const a = before[key] && before[key].logodds;
    const b = after[key] && after[key].logodds;
    if (!Number.isFinite(a) && !Number.isFinite(b)) continue;
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 1e-9) { matched = false; break; }
  }
  room.beliefs = after;
  return { matched, before, after };
}

/**
 * 立场历史（读模型）：某成员 / 某方案的完整轨迹。
 *
 * 一个方案既可能出现在 `positionId`（表态），也可能出现在 `from` / `to`（改口），
 * 三种都要算进来——否则"他撤回了我"这件事在对方的历史里看不到。
 */
export function stanceHistoryOf(room, { member = "", positionId = "" } = {}) {
  const list = Array.isArray(room && room.stanceEvents) ? room.stanceEvents : [];
  const who = String(member || "").trim();
  const target = String(positionId || "").trim();
  return list.filter((event) => {
    if (!event) return false;
    if (who && event.member !== who) return false;
    if (!target) return true;
    if (event.type === STANCE_EVENT_TYPES.UPDATED) return event.positionId === target;
    return (event.from && event.from.positionId === target) || (event.to && event.to.positionId === target);
  });
}

/**
 * 立场时间线（P4.1）：把**两条来源**合并成一条可读轨迹。
 *
 * 这是推荐的读取入口。消费方不需要知道有 `stance/updated` / `switch_support` /
 * `changed` 三种类型，也不需要自己处理"同一件事被记了两次"。
 *
 * 合并规则：同 member、同 from→to 的改口只出一条，`sources` 里列出哪些链路报了它。
 *   · 只有 structural → 说明模型这轮漏判了，但程序从 Position 位移里兜住了
 *   · 只有 semantic  → 说明模型读出来了，但记忆位移没体现（可能没形成新 Position）
 *   · 两者都有       → 强证据：读懂了、也真的换了方案
 *
 * @returns {Array<{at, member, kind:"update"|"switch", sources:string[], ...}>}
 */
export function stanceTimelineOf(room, { member = "", positionId = "" } = {}) {
  const list = Array.isArray(room && room.stanceEvents) ? room.stanceEvents : [];
  const who = String(member || "").trim();
  const target = String(positionId || "").trim();
  const entries = [];
  const byFact = new Map();

  for (const event of list) {
    if (!event) continue;
    if (who && event.member !== who) continue;
    const isUpdate = event.type === STANCE_EVENT_TYPES.UPDATED;
    const kind = isUpdate ? "update" : "switch";
    const from = isUpdate ? "" : String((event.from && event.from.positionId) || "");
    const to = isUpdate ? "" : String((event.to && event.to.positionId) || "");
    if (target) {
      const touches = isUpdate ? event.positionId === target : (from === target || to === target);
      if (!touches) continue;
    }
    const fallbackSource = event.type === STANCE_EVENT_TYPES.CHANGED
      ? STANCE_SOURCE.STRUCTURAL
      : STANCE_SOURCE.SEMANTIC;
    const entry = {
      at: event.at,
      member: event.member,
      kind,
      sources: Array.isArray(event.sources) && event.sources.length > 0
        ? event.sources.slice()
        : [event.source || fallbackSource],
      ...(isUpdate
        ? { positionId: event.positionId, delta: event.delta }
        : { from, to, deltaFrom: event.from && event.from.delta, deltaTo: event.to && event.to.delta }),
      ...(event.cause && event.cause.quote ? { quote: event.cause.quote } : {}),
      ...(event.from && event.from.title ? { fromTitle: event.from.title } : {}),
      ...(event.to && event.to.title ? { toTitle: event.to.title } : {}),
    };

    if (!isUpdate) {
      const factKey = event.factKey || stanceFactKeyOf(event.member, from, to);
      const existing = byFact.get(factKey);
      if (existing) {
        // 同一件事被两条链路都记了：合并成一条，来源并列
        existing.sources = [...new Set([...existing.sources, ...entry.sources])];
        if (String(entry.at) < String(existing.at)) existing.at = entry.at;
        continue;
      }
      byFact.set(factKey, entry);
    }
    entries.push(entry);
  }
  return entries.sort((left, right) => String(left.at).localeCompare(String(right.at)));
}
