/**
 * 评分用的文本匹配工具（确定性，不含模型判断）。
 *
 * `normalizeName` 直接复用 issues.js 的规范化——评分的口径必须和程序判定一致，
 * 否则会出现"程序认为同一个、评分认为不同"的假失败。
 */

import { normalizeIssueName } from "../../lib/runtime/issues.js";

export const normalizeName = (value) => normalizeIssueName(value);

/** 字符二元组重叠数。 */
export function bigramOverlap(left, right) {
  if (!left || !right) return 0;
  const grams = new Set();
  for (let i = 0; i < left.length - 1; i += 1) grams.add(left.slice(i, i + 2));
  if (grams.size === 0) return 0;
  let hits = 0;
  for (let i = 0; i < right.length - 1; i += 1) {
    if (grams.has(right.slice(i, i + 2))) hits += 1;
  }
  return hits;
}
