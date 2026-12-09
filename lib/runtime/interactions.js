/**
 * Muse 群聊 · 认知关系（Collective Memory v1.1 · P1-2）
 *
 * 记的是「谁对谁的观点做了什么」：challenge 反对 / support 支持 / extend 补充。
 *
 * 为什么这一层不能全确定性：判断「这是反对还是补充」需要读懂语义，
 * 关键词匹配会把「我同意，但是…」判成反对、把「补充一点」判成支持。
 *
 * 所以采用：**模型提出 + 确定性核验**。
 *   ① from / to 必须是这个房间的真实成员，且不能是自己对自己；
 *   ② quote 必须是 from 的原话（逐字比对，与引用核对同一套口径）；
 *   ③ 核验不过的关系一律丢弃，不进 room.interactions。
 *
 * 这样即使模型判断错了立场，读者也能顺着 quote 回到原话自己看。
 */

import { bodyOf, normalizeText } from "./util.js";

export const INTERACTION_KINDS = Object.freeze(["challenge", "support", "extend"]);

export const INTERACTION_LABEL = Object.freeze({
  challenge: "反对",
  support: "支持",
  extend: "补充",
});

const clamp = (value, max) => String(value ?? "").trim().slice(0, max);
const squash = (text) => normalizeText(text);

/** 某个成员在本次请求里说过的全部话（压成一段，便于 contains 比对）。 */
const wordsOf = (scoped, name) => squash(
  (Array.isArray(scoped) ? scoped : [])
    .filter((message) => message && message.name === name)
    .map((message) => bodyOf(message))
    .join(""),
);

/**
 * 核验一条模型提出的关系。
 *
 * @returns {object|null} 通过则返回规范化后的关系，否则 null（丢弃，不猜）
 */
export function verifyInteraction(raw, { scoped = [], participants = [], at, requestId } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const kind = String(raw.kind || "").trim().toLowerCase();
  if (!INTERACTION_KINDS.includes(kind)) return null;

  const names = new Set((Array.isArray(participants) ? participants : [])
    .map((member) => String((member && member.name) || "")).filter(Boolean));
  const from = clamp(raw.from, 24);
  const to = clamp(raw.to, 24);
  if (!names.has(from) || !names.has(to)) return null; // 必须是房间里的真实成员
  if (from === to) return null; // 自己对自己没有关系

  const quote = clamp(raw.quote, 120);
  if (!quote) return null; // 没有原话就没有依据
  const pool = wordsOf(scoped, from);
  if (!pool) return null;
  // 逐字核对：取前 24 字，与引用核对同一口径
  if (!pool.includes(squash(quote).slice(0, 24))) return null;

  return {
    id: raw.id ? clamp(raw.id, 60) : null, // 由调用方补
    kind,
    from,
    to,
    quote,
    // 关系指向的那个点（模型概括，不参与核验，仅作展示）
    topic: clamp(raw.topic, 60),
    at: at || new Date().toISOString(),
    requestId: requestId || undefined,
  };
}

/** 关系是否已经被记过（同 kind + from + to + quote 只记一次）。 */
const keyOf = (item) =>
  `${item.kind}|${item.from}|${item.to}|${squash(item.quote).slice(0, 40)}`;

/**
 * 把核验通过的关系写进房间（只追加、去重）。
 * @returns {object[]} 实际新增的关系
 */
export function recordInteractions(room, verified, at) {
  if (!Array.isArray(room.interactions)) room.interactions = [];
  if (!Array.isArray(room.memoryEvents)) room.memoryEvents = [];
  const existing = new Set(room.interactions.map(keyOf));
  const added = [];
  for (const item of Array.isArray(verified) ? verified : []) {
    if (!item) continue;
    const key = keyOf(item);
    if (existing.has(key)) continue;
    existing.add(key);
    const record = {
      ...item,
      id: item.id || `ix-${room.id}-${room.interactions.length + 1}`,
      at: item.at || at || new Date().toISOString(),
    };
    room.interactions.push(record);
    added.push(record);
    room.memoryEvents.push({
      type: "interaction/recorded",
      at: record.at,
      memoryId: record.id,
      meta: { kind: record.kind, from: record.from, to: record.to },
    });
  }
  return added;
}

/**
 * 投影用摘要：还在生效的「反对/补充」关系。
 * 支持关系不进来——它不产生待办，只产生噪声。
 */
export function openInteractions(room, { limit = 3 } = {}) {
  const list = Array.isArray(room && room.interactions) ? room.interactions : [];
  return list
    .filter((item) => item && item.kind !== "support")
    .slice(-limit)
    .reverse();
}
