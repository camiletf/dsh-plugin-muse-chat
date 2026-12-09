import test from "node:test";
import assert from "node:assert/strict";

import {
  ISSUE_PAIRS,
  ISSUE_PAIR_MIN,
  SHOULD_MERGE,
  countByLabel,
} from "../scripts/semantic/issue-pair-corpus.mjs";
import { runIssuePairs, bigramOverlapOf } from "../scripts/semantic/issue-pair-runner.mjs";

/* 议题配对语料（层③之前的基线）
 *
 * 语料本身也要有闸门——否则悄悄删到只剩几条"全对"的，语料就失去意义了。
 */

const LABELS = ["same", "related", "different", "uncertain"];

test("语料：规模与四类分布都达到门槛", () => {
  assert.ok(ISSUE_PAIRS.length >= ISSUE_PAIR_MIN.total,
    `至少 ${ISSUE_PAIR_MIN.total} 组，实际 ${ISSUE_PAIRS.length}`);
  const counts = countByLabel();
  for (const label of LABELS) {
    assert.ok(counts[label] >= ISSUE_PAIR_MIN[label],
      `${label} 至少 ${ISSUE_PAIR_MIN[label]} 组，实际 ${counts[label]}`);
  }
  assert.equal(ISSUE_PAIRS.length, counts.same + counts.related + counts.different + counts.uncertain);
});

test("语料：id 唯一、标注合法、左右都非空且不相同", () => {
  const ids = new Set();
  for (const item of ISSUE_PAIRS) {
    assert.ok(item.id && !ids.has(item.id), `id 重复：${item.id}`);
    ids.add(item.id);
    assert.ok(LABELS.includes(item.label), `${item.id} 标注非法：${item.label}`);
    assert.ok(item.left.trim() && item.right.trim(), `${item.id} 有空串`);
    assert.notEqual(item.left, item.right, `${item.id} 两边一模一样，测不出东西`);
    assert.ok(item.note && item.note.trim(), `${item.id} 必须写清标注理由`);
  }
});

test("语料：只有 same 算作「应该合并」", () => {
  assert.deepEqual(SHOULD_MERGE, ["same"]);
});

test("当前判定器：字符级全等，绝不误合并（这一项必须恒为 0）", () => {
  const { totals } = runIssuePairs();
  assert.equal(totals.fp, 0, `出现 ${totals.fp} 组误合并——任何新判定器都不能带着它上线`);
});

test("当前判定器：同义改写基本接不住（记住这是已知基线，不是回归）", () => {
  const { totals } = runIssuePairs();
  // 基线实测：same 10 组里只接住 1 组（只差问号那条）
  assert.ok(totals.missRate > 0.8, `漏合并率 ${(totals.missRate * 100).toFixed(1)}%`);
});

test("关键证据：单一覆盖率阈值无法把「应合并」和「不该合并」分开", () => {
  const { rows } = runIssuePairs();
  const sameMin = Math.min(...rows.filter((row) => row.shouldMerge).map((row) => row.overlap));
  const nonSameMax = Math.max(...rows.filter((row) => !row.shouldMerge).map((row) => row.overlap));
  assert.ok(sameMin < nonSameMax,
    `如果区间不再重叠（${sameMin} vs ${nonSameMax}），说明语料变了，阈值方案需要重新评估`);
});

test("事故那一对（ip01）在语料里，且当前判定器接不住", () => {
  const row = ISSUE_PAIRS.find((item) => item.id === "ip01");
  assert.ok(row, "ip01 是 iss-1/iss-3 重复的原始事故，不能被删");
  assert.equal(row.label, "same");
  const { rows } = runIssuePairs({ pairs: [row] });
  assert.equal(rows[0].matched, false, "如果哪天接住了，说明层①增强了，要更新基线文档");
  assert.ok(rows[0].overlap > 0.5 && rows[0].overlap < 0.55, `实测覆盖率 ${rows[0].overlap}`);
});

test("bigramOverlapOf：边界情况", () => {
  assert.equal(bigramOverlapOf("", "abc"), 0);
  assert.equal(bigramOverlapOf("abc", "abc"), 1);
  assert.ok(bigramOverlapOf("缓存选型", "缓存选型方案") > 0.5);
  assert.equal(bigramOverlapOf("abcd", "wxyz"), 0);
});
