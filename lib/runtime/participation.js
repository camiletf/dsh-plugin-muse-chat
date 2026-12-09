/**
 * Adaptive Participation（v1.26）
 *
 * 解决的问题：普通群聊里 Agent 不断抢话。
 *
 * 规则（全部确定性，不调模型）：
 *   · 只有**已经参与当前这次交流**的成员，才有资格考虑继续发言
 *   · 没参与的不因为看到消息就自动加入
 *   · 成员可以选择沉默——允许不说话本身就是参与机制的一部分
 *   · 用户明确 @ 或要求全员 → 直通，不经过参与判断
 *   · 连续消息在 debounce 窗口内合并成**同一次交流**，避免重复触发
 *
 * 为什么不用模型判断"谁想说话"：
 *   那需要对每个成员各调一次模型（MindRoom 就是这么做的，成本高）。
 *   第一版先用程序把候选压到 0–2 人，必要时**一次**轻量判断就够。
 */

/** 连续消息合并窗口：这段时间内的多条用户消息算同一次交流。 */
export const EXCHANGE_DEBOUNCE_MS = 3000;

/** 当前交流的状态存在房间上（不是 Room 的"模式"，只是一次交流的记账）。 */
export function exchangeOf(room) {
  const exchange = room && room.exchange;
  return exchange && typeof exchange === "object" ? exchange : null;
}

/**
 * 记一条用户消息：可能开始新交流，也可能并入当前交流。
 *
 * @param {object} room
 * @param {{ text?: string, messageId?: string, at?: string|number, debounceMs?: number }} input
 * @returns {{ newExchange: boolean, speakers: string[], messageCount: number }}
 */
export function noteUserMessage(room, input = {}) {
  if (!room) return { newExchange: false, speakers: [], messageCount: 0 };
  const atMs = input.at === undefined
    ? Date.now()
    : (typeof input.at === "number" ? input.at : Date.parse(String(input.at)));
  const debounce = Number.isFinite(input.debounceMs) ? input.debounceMs : EXCHANGE_DEBOUNCE_MS;
  const previous = exchangeOf(room);
  const gap = previous && Number.isFinite(previous.lastUserAt) ? atMs - previous.lastUserAt : Infinity;

  // 超过 debounce 窗口 → 这是一次新的交流，参与名单重新开始
  if (!previous || gap > debounce) {
    room.exchange = {
      id: `ex-${atMs}`,
      startedAt: new Date(atMs).toISOString(),
      lastUserAt: atMs,
      userMessages: 1,
      speakers: [],
    };
    return { newExchange: true, speakers: [], messageCount: 1 };
  }

  // 窗口内 → 并入同一次交流，参与名单保留
  previous.lastUserAt = atMs;
  previous.userMessages += 1;
  return { newExchange: false, speakers: [...previous.speakers], messageCount: previous.userMessages };
}

/** 记一位成员发了言，把他加进当前交流的参与者。 */
export function noteSpeaker(room, name) {
  const exchange = exchangeOf(room);
  const value = String(name || "").trim();
  if (!exchange || !value) return null;
  if (!Array.isArray(exchange.speakers)) exchange.speakers = [];
  if (!exchange.speakers.includes(value)) exchange.speakers.push(value);
  return exchange;
}

/**
 * 决定这一次谁有资格继续回应。
 *
 * @param {object} room
 * @param {{ mentioned?: string[], scope?: "auto"|"mentioned"|"all",
 *           participants?: Array<{name?:string}>, fallback?: string }} input
 * @returns {{ speakers: string[], reason: string, silent: boolean }}
 */
export function eligibleSpeakers(room, input = {}) {
  const names = (Array.isArray(input.participants) ? input.participants : [])
    .map((participant) => participant && participant.name).filter(Boolean);
  const mentioned = (Array.isArray(input.mentioned) ? input.mentioned : []).filter(Boolean);

  // ① 明确 @ → 直通
  if (mentioned.length > 0) return { speakers: mentioned, reason: "explicit-mention", silent: false };
  // ② 要求全员 → 直通
  if (input.scope === "all") return { speakers: names, reason: "all", silent: false };

  // ③ 只有参与过当前交流的人才有资格
  const exchange = exchangeOf(room);
  const participated = exchange && Array.isArray(exchange.speakers) ? exchange.speakers : [];
  const eligible = names.filter((name) => participated.includes(name));

  if (eligible.length === 0) {
    // 还没人参与过这次交流（比如第一条消息）：交给上层选一个最合适的人
    return { speakers: input.fallback ? [input.fallback] : [], reason: "no-participant", silent: false };
  }
  if (eligible.length === 1) {
    // 只有一个候选 → 直接允许，不做任何额外判断
    return { speakers: eligible, reason: "single-participant", silent: false };
  }
  // 多个候选 → 交给上层做**一次**轻量判断（不逐个调模型）
  return { speakers: eligible, reason: "multi-participant", silent: false };
}

/** 允许沉默：候选里排除掉明确表示不参与的人（目前由上层决定）。 */
export function canStaySilent(candidates) {
  return Array.isArray(candidates) && candidates.length === 0;
}
