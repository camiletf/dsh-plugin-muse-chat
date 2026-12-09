/**
 * 议题配对跑分器
 *
 * 目的：在启用第③层之前，先把**当前判定能力**量出来，并给阈值决策提供数据。
 *
 *   · 当前能力 = `findIssueMatch`（字符级归一后全等）
 *   · 危险指标 = **误合并率（falseMergeRate）**：把"不该合并"的配对接上了
 *   · 门槛指标 = 漏合并率（missRate）：同义改写没接上
 *
 * 顺序永远是：先保证 fp = 0，再谈 recall。多一个节点只是冗余，
 * 误合并会把两个不同问题的立场/冲突/决议混在一起，且无法回退。
 */

import { findIssueMatch, normalizeIssueName } from "../../lib/runtime/issues.js";
import { ISSUE_PAIRS, SHOULD_MERGE, countByLabel } from "./issue-pair-corpus.mjs";

const grams = (text) => new Set(
  Array.from({ length: Math.max(0, text.length - 1) }, (_, index) => text.slice(index, index + 2)),
);

/** 归一后字符串的二元组 Jaccard 覆盖。 */
export function bigramOverlapOf(left, right) {
  const a = normalizeIssueName(left);
  const b = normalizeIssueName(right);
  if (!a || !b) return 0;
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let common = 0;
  for (const gram of ga) if (gb.has(gram)) common += 1;
  const union = ga.size + gb.size - common;
  return union > 0 ? common / union : 0;
}

const median = (values) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

/**
 * 用**当前**的层①判定跑一遍语料。
 *
 * @returns {{rows:Array, totals:object, byLabel:object, sweep:Array}}
 */
export function runIssuePairs({ pairs = ISSUE_PAIRS } = {}) {
  const rows = pairs.map((item) => {
    const registry = [{ issueId: "iss-1", question: item.left, aliases: [] }];
    const matched = Boolean(findIssueMatch(registry, item.right));
    const exact = normalizeIssueName(item.left) === normalizeIssueName(item.right);
    return {
      ...item,
      matched,
      exact,
      overlap: Number(bigramOverlapOf(item.left, item.right).toFixed(3)),
      shouldMerge: SHOULD_MERGE.includes(item.label),
    };
  });

  const totals = { total: rows.length, tp: 0, fn: 0, fp: 0, tn: 0 };
  for (const row of rows) {
    if (row.shouldMerge && row.matched) totals.tp += 1;
    else if (row.shouldMerge && !row.matched) totals.fn += 1;
    else if (!row.shouldMerge && row.matched) totals.fp += 1;
    else totals.tn += 1;
  }
  const positives = totals.tp + totals.fn;
  const negatives = totals.fp + totals.tn;
  totals.missRate = positives > 0 ? totals.fn / positives : 0;
  totals.falseMergeRate = negatives > 0 ? totals.fp / negatives : 0;
  totals.accuracy = totals.total > 0 ? (totals.tp + totals.tn) / totals.total : 0;

  const byLabel = {};
  for (const label of ["same", "related", "different", "uncertain"]) {
    const subset = rows.filter((row) => row.label === label);
    byLabel[label] = {
      count: subset.length,
      matched: subset.filter((row) => row.matched).length,
      overlapMin: subset.length ? Math.min(...subset.map((row) => row.overlap)) : 0,
      overlapMedian: Number(median(subset.map((row) => row.overlap)).toFixed(3)),
      overlapMax: subset.length ? Math.max(...subset.map((row) => row.overlap)) : 0,
    };
  }

  /**
   * 阈值扫描：如果允许"覆盖率 ≥ 阈值就合并"，各阈值下会误合并几条、漏合并几条。
   * 这是选阈值时唯一该看的东西——不能只看 recall。
   */
  const sweep = [];
  for (let threshold = 0.40; threshold <= 0.9001; threshold += 0.05) {
    const t = Number(threshold.toFixed(2));
    let fp = 0;
    let fn = 0;
    for (const row of rows) {
      const wouldMerge = row.overlap >= t;
      if (wouldMerge && !row.shouldMerge) fp += 1;
      if (!wouldMerge && row.shouldMerge) fn += 1;
    }
    sweep.push({ threshold: t, falseMerge: fp, miss: fn });
  }

  return { rows, totals, byLabel, sweep };
}

export function formatIssuePairReport(result) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const { totals, byLabel, rows, sweep } = result;
  const lines = [];
  lines.push("");
  lines.push("=== 议题配对语料（层③之前的基线）===");
  lines.push(`配对 ${totals.total} 组：TP ${totals.tp} / FN ${totals.fn} / FP ${totals.fp} / TN ${totals.tn}`);
  lines.push(`漏合并 ${pct(totals.missRate)} · **误合并 ${pct(totals.falseMergeRate)}** · 准确率 ${pct(totals.accuracy)}`);
  lines.push("");
  lines.push("按标注分类：");
  for (const label of ["same", "related", "different", "uncertain"]) {
    const row = byLabel[label];
    lines.push(`  ${label.padEnd(10)} ${String(row.count).padStart(2)} 组 · 被判合并 ${row.matched} · 覆盖率 ${row.overlapMin}~${row.overlapMax}（中位 ${row.overlapMedian}）`);
  }
  lines.push("");
  lines.push("阈值扫描（如果改成「覆盖率 ≥ 阈值就合并」）：");
  for (const row of sweep) {
    const mark = row.falseMerge === 0 ? "  ← 无误合并" : "";
    lines.push(`  阈值 ${row.threshold.toFixed(2)}  → 误合并 ${row.falseMerge} / 漏合并 ${row.miss}${mark}`);
  }
  lines.push("");
  const misses = rows.filter((row) => row.shouldMerge && !row.matched);
  if (misses.length > 0) {
    lines.push(`漏合并明细（${misses.length} 组）：`);
    for (const row of misses) {
      lines.push(`  ✗ [${row.id}] 覆盖率 ${row.overlap}`);
      lines.push(`      ${row.left}`);
      lines.push(`    vs ${row.right}`);
    }
    lines.push("");
  }
  const wrong = rows.filter((row) => !row.shouldMerge && row.matched);
  if (wrong.length > 0) {
    lines.push(`⚠ 误合并明细（${wrong.length} 组）——这一项必须为 0：`);
    for (const row of wrong) {
      lines.push(`  ✗ [${row.id}] ${row.label} 覆盖率 ${row.overlap}`);
      lines.push(`      ${row.left}`);
      lines.push(`    vs ${row.right}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export { countByLabel };
