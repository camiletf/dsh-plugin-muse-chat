import test from "node:test";
import assert from "node:assert/strict";

import {
  RESOLUTION_CASES,
  RESOLUTION_MIN,
  RESOLUTION_TARGET,
  categoryCounts,
  isMerge,
} from "../scripts/semantic/issue-resolution-corpus.mjs";
import {
  buildResolutionRequest,
  summarizeResolution,
} from "../scripts/semantic/issue-resolution-runner.mjs";

/* Issue Semantic Resolution 判定契约（0.164）
 *
 * 这组测试守的是**契约和指标口径**，不是模型输出（模型输出靠 eval:resolution 跑分）。
 * 指标口径错一次，跑分结论就会骗人——所以它必须有自己的测试。
 */

const RELATIONS = ["same_issue", "related_issue", "new_issue", "uncertain"];

test("语料：40 组、10 类各 4 组", () => {
  assert.ok(RESOLUTION_CASES.length >= RESOLUTION_MIN.total);
  const counts = categoryCounts();
  const categories = Object.keys(counts);
  assert.equal(categories.length, RESOLUTION_MIN.categories, `类别数 ${categories.length}`);
  for (const [category, count] of Object.entries(counts)) {
    assert.ok(count >= RESOLUTION_MIN.perCategory, `${category} 只有 ${count} 组`);
  }
});

test("语料：id 唯一、期望值合法、都有已有议题", () => {
  const ids = new Set();
  for (const item of RESOLUTION_CASES) {
    assert.ok(!ids.has(item.id), `id 重复：${item.id}`);
    ids.add(item.id);
    assert.ok(RELATIONS.includes(item.expected), `${item.id} expected 非法：${item.expected}`);
    assert.ok(item.incoming && item.incoming.trim(), `${item.id} 缺 incoming`);
    assert.ok(Array.isArray(item.existing) && item.existing.length > 0, `${item.id} 没有已有议题`);
    for (const entry of item.existing) {
      assert.ok(entry.issueId && entry.question, `${item.id} 的已有议题缺字段`);
    }
  }
});

test("语料：acceptable 只能出现合法关系值", () => {
  for (const item of RESOLUTION_CASES) {
    for (const value of item.acceptable || []) {
      assert.ok(RELATIONS.includes(value) || value === "none", `${item.id} acceptable 非法：${value}`);
      assert.notEqual(value, "same_issue", `${item.id} 不该把 same_issue 放进"保守次优"`);
    }
  }
});

test("只有 same_issue 算合并", () => {
  assert.equal(isMerge("same_issue"), true);
  for (const relation of ["related_issue", "new_issue", "uncertain", "none", undefined]) {
    assert.equal(isMerge(relation), false, String(relation));
  }
});

test("请求：brief 带已有议题，schema 带判定字段，正文含新问题", () => {
  const testCase = RESOLUTION_CASES[0];
  const request = buildResolutionRequest(testCase);
  assert.ok(request.brief.includes(testCase.existing[0].issueId), "brief 要带稳定 id");
  assert.ok(request.body.includes(testCase.incoming), "正文要包含新问题");
  assert.ok(request.body.includes("【已有议题】"), "brief 必须注入正文");
  for (const field of ["subjectMatch", "decisionVariableMatch", "scopeMatch", "distinguishingDifference", "evidence"]) {
    assert.ok(request.system.includes(field) || request.body.includes(field), `契约缺字段 ${field}`);
  }
  assert.ok(request.system.includes("讨论要求不是议题身份"), "同义判据要保留");
});

test("指标：TP/FP/FN/TN 与各项比率", () => {
  const row = (over) => ({
    shouldMerge: false, merged: false, predicted: "new_issue", acceptable: true, ...over,
  });
  const rows = [
    row({ shouldMerge: true, merged: true, predicted: "same_issue" }),      // TP
    row({ shouldMerge: true, merged: true, predicted: "same_issue" }),      // TP
    row({ shouldMerge: true, merged: false, predicted: "new_issue" }),      // FN
    row({ shouldMerge: false, merged: false, predicted: "new_issue" }),     // TN
    row({ shouldMerge: false, merged: false, predicted: "uncertain" }),     // TN
  ];
  const summary = summarizeResolution(rows);
  assert.equal(summary.totals.tp, 2);
  assert.equal(summary.totals.fn, 1);
  assert.equal(summary.totals.fp, 0);
  assert.equal(summary.totals.tn, 2);
  assert.equal(Number(summary.totals.sameIssueRecall.toFixed(3)), 0.667);
  assert.equal(summary.totals.sameIssuePrecision, 1);
  assert.equal(summary.totals.falseMergeRate, 0);
  assert.equal(Number(summary.totals.fragmentationRate.toFixed(3)), 0.333);
  assert.equal(summary.totals.uncertainRate, 0.2);
});

test("指标：误合并会把错误合并率顶起来（这是硬门槛）", () => {
  const summary = summarizeResolution([
    { shouldMerge: false, merged: true, predicted: "same_issue", acceptable: false, category: "x" },
    { shouldMerge: false, merged: false, predicted: "new_issue", acceptable: true, category: "x" },
  ]);
  assert.equal(summary.totals.fp, 1);
  assert.equal(summary.totals.falseMergeRate, 0.5);
  assert.equal(summary.totals.sameIssueRecall, 0);
});

test("指标：故障计数为 0 才标记可靠", () => {
  const clean = summarizeResolution([
    { shouldMerge: true, merged: true, predicted: "same_issue", acceptable: true, category: "x" },
  ]);
  assert.equal(clean.totals.reliable, true);
  const dirty = summarizeResolution([
    { shouldMerge: true, merged: false, predicted: "none", acceptable: false, category: "x", error: "empty-output" },
  ]);
  assert.equal(dirty.totals.emptyOutput, 1);
  assert.equal(dirty.totals.reliable, false);
});

test("验收阈值：错误合并率必须是 0", () => {
  assert.equal(RESOLUTION_TARGET.falseMergeRate, 0);
  assert.ok(RESOLUTION_TARGET.sameIssueRecall > 0 && RESOLUTION_TARGET.sameIssueRecall < 1);
});
