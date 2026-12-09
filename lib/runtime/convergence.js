/**
 * Muse 群聊 · 收敛判定（P2）
 *
 * 只回答一个问题：这几轮还有没有新东西可讲？
 * 纯字符串比较，不调用模型；判定结果只用来「体面地结束讨论」，不改任何发言。
 */

import { bodyOf } from "./util.js";

/** 去掉标点与空白，保留可比较的字。 */
const normalize = (text) => String(text || "")
  .replace(/[\s，。！？、；：""''（）()《》…,.!?;:'"\-]/g, "")
  .toLowerCase();

/** 中文用 2-gram 做 shingle；英文按词。 */
function shingles(text) {
  const clean = normalize(text);
  if (!clean) return new Set();
  if (/^[a-z0-9]+$/i.test(clean)) return new Set(clean.split(""));
  const out = new Set();
  for (let index = 0; index + 1 < clean.length; index += 1) out.add(clean.slice(index, index + 2));
  if (out.size === 0) out.add(clean);
  return out;
}

/** Jaccard 相似度：0 完全不同，1 完全一样。 */
export function similarity(left, right) {
  const a = shingles(left);
  const b = shingles(right);
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const item of a) if (b.has(item)) common += 1;
  return common / (a.size + b.size - common);
}

/** 一条发言和它之前所有发言的最大相似度（跟所有人比，不只跟自己比）。 */
function maxSimilarity(text, priors) {
  let best = 0;
  for (const prior of priors) {
    const score = similarity(text, bodyOf(prior));
    if (score > best) best = score;
  }
  return best;
}

export const CONVERGENCE_THRESHOLD = 0.6;

/**
 * 讨论是否收敛：
 *   · 最近一圈发言都在重复已有内容（和之前某条高度相似）；
 *   · 或者大家都没话可说（[pass] / 空）。
 *
 * @returns {{ converged: boolean, reason: "repeat"|"silence"|null, count: number, average: number }}
 */
export function convergenceOf(room, { threshold = CONVERGENCE_THRESHOLD, window = null } = {}) {
  const spoken = (Array.isArray(room && room.messages) ? room.messages : [])
    .filter((message) => message && message.memberId && message.memberId !== "you"
      && message.memberId !== "system" && message.kind !== "ack");
  if (spoken.length < 2) return { converged: false, reason: null, count: 0, average: 0 };

  // 「一圈」= 参与者人数（至少 2、最多 4）：只比最近这一圈有没有新东西
  const speakers = new Set(spoken.map((message) => message.memberId)).size;
  const size = window || Math.min(Math.max(speakers, 2), 4);
  const tail = spoken.slice(-size);
  const silence = tail.every((message) => !normalize(bodyOf(message)) || /^\[pass\]$/i.test(String(bodyOf(message)).trim()));
  if (silence) return { converged: true, reason: "silence", count: tail.length, average: 1 };

  let total = 0;
  let repeated = 0;
  for (const message of tail) {
    // 只跟「它之前」的发言比（id 可能重复，用位置定位）
    const at = spoken.indexOf(message);
    const priors = at > 0 ? spoken.slice(0, at) : [];
    const score = maxSimilarity(bodyOf(message), priors);
    total += score;
    if (score >= threshold) repeated += 1;
  }
  const average = tail.length > 0 ? total / tail.length : 0;
  return {
    converged: repeated === tail.length,
    reason: repeated === tail.length ? "repeat" : null,
    count: tail.length,
    average,
  };
}
