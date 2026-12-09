/**
 * 立场事件仲裁（P4.2）
 *
 * 背景：系统里有两条链路各自**直接**往 `room.stanceEvents` 写「改口」这件事——
 *   · 语义（beliefs.js 的 applySwitch）：模型读懂了发言，带 quote / 强度 / log-odds
 *   · 结构（memory.js 的 recordStanceChange）：程序发现 Position 变了，确定性、无数值
 * 两条互不知情，同一件事会被写成两条；而且 beliefs 是在事件之前就被改写的。
 *
 * 这里提供一个**唯一裁决入口**：
 *
 *   arbitrateStance(room, candidate) → { accepted, merged?, existing?, contested?, reason }
 *
 * 裁决只做**确定性**判断，不猜语义：
 *   ① 同一个 factKey（member + from→to）已经有正式事件 → 不再新增，改为合并来源
 *   ② 反方向已经存在（A→B 与 B→A）→ 两条都保留，共享 arbitrationGroup 并标 contested
 *   ③ 没有可回溯的消息 → 接受，但标 evidenceLevel: "structural"
 *   ④ 其余 → 接受
 *
 * 刻意**不自动裁决方向冲突**：结构说 A→B、语义说 B→A 时，自动选一个等于用没有依据的
 * 规则覆盖另一条证据。第一版只把矛盾显式暴露出来，交给读侧或人。
 */

/** 改口事实的键：不带消息、不带时间——这正是「同一件事」该有的粒度。 */
export const factKeyOf = (member, from, to) =>
  `${String(member || "").trim()}::${String(from || "").trim()}->${String(to || "").trim()}`;

/** 方向相反的事实键（A→B 的反向是 B→A）。 */
export const oppositeFactKeyOf = (member, from, to) => factKeyOf(member, to, from);

/** 一对方向相反的事实共享同一个仲裁组 id（与方向无关，稳定）。 */
export const arbitrationGroupOf = (member, from, to) => {
  const pair = [String(from || ""), String(to || "")].sort();
  return `contest::${String(member || "").trim()}::${pair[0]}<->${pair[1]}`;
};

/** 把一次来源合并进已有事件（同一件事被两条链路都报过）。 */
export function mergeSources(event, source) {
  if (!event || !source) return event;
  const sources = new Set(Array.isArray(event.sources) ? event.sources : (event.source ? [event.source] : []));
  sources.add(source);
  event.sources = [...sources];
  return event;
}

/**
 * 把语义链路的证据补进一条已存在的结构事件。
 *
 * 场景：结构链路先从 Position 位移发现了改口（没有 delta），
 * 语义链路随后读懂了同一条发言。这时不该新增事件，而应该让这条事实**变完整**。
 */
export function enrichFact(event, patch = {}) {
  if (!event || !patch) return event;
  if (Number.isFinite(patch.deltaFrom) && !Number.isFinite(event.from && event.from.delta)) {
    event.from = { ...(event.from || {}), delta: patch.deltaFrom };
  }
  if (Number.isFinite(patch.deltaTo) && !Number.isFinite(event.to && event.to.delta)) {
    event.to = { ...(event.to || {}), delta: patch.deltaTo };
  }
  if (patch.quote && !(event.cause && event.cause.quote)) {
    event.cause = { ...(event.cause || {}), quote: patch.quote };
  }
  if (patch.sourceMessageId && !(event.cause && event.cause.sourceMessageId)) {
    event.cause = { ...(event.cause || {}), sourceMessageId: patch.sourceMessageId };
  }
  event.evidenceLevel = "semantic";
  return event;
}

/**
 * 裁决一条候选事件。
 *
 * @param {object} room
 * @param {{ kind: "switch"|"update", member: string, from?: string, to?: string,
 *           source: "semantic"|"structural", provenance?: string[] }} candidate
 * @returns {{accepted:boolean, merged?:boolean, existing?:object, contested?:boolean, reason:string}}
 */
export function arbitrateStance(room, candidate = {}) {
  const kind = candidate.kind === "switch" ? "switch" : "update";
  const source = candidate.source === "structural" ? "structural" : "semantic";
  const events = Array.isArray(room && room.stanceEvents) ? room.stanceEvents : [];
  const provenance = Array.isArray(candidate.provenance) ? candidate.provenance.filter(Boolean) : [];

  // 普通表态不是「事实」，各条独立；只做溯源标记
  if (kind !== "switch") {
    return {
      accepted: true,
      reason: provenance.length > 0 ? "update" : "update-without-provenance",
    };
  }

  const member = String(candidate.member || "").trim();
  const from = String(candidate.from || "").trim();
  const to = String(candidate.to || "").trim();
  const factKey = factKeyOf(member, from, to);

  // ① 同一件事已经记过 → 不新增事件，交给调用方合并来源
  const existing = events.find((event) => event && (
    event.factKey === factKey
    || (event.type === "stance/switch_support"
      && event.member === member
      && event.from && event.to
      && event.from.positionId === from
      && event.to.positionId === to)
    || (event.type === "stance/changed"
      && event.member === member
      && event.from && event.to
      && event.from.positionId === from
      && event.to.positionId === to)
  ));
  if (existing) {
    return { accepted: false, merged: true, existing, reason: "duplicate-fact" };
  }

  // ② 反方向已经存在 → 两条都留，标成争用（不自动裁决谁对）
  const oppositeKey = oppositeFactKeyOf(member, from, to);
  const opposite = events.find((event) => event && event.factKey === oppositeKey);
  if (opposite) {
    opposite.contested = true;
    opposite.arbitrationGroup = arbitrationGroupOf(member, from, to);
    return {
      accepted: true,
      contested: true,
      reason: "opposite-fact-exists",
      arbitrationGroup: arbitrationGroupOf(member, from, to),
    };
  }

  // ③ 没有可回溯的消息 → 接受，但标明证据级别
  if (provenance.length === 0) {
    return { accepted: true, reason: "accepted-without-provenance" };
  }
  return { accepted: true, reason: "accepted" };
}
