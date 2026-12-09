/**
 * 议题语义解析跑分器
 *
 * 走的是**和 finalize 一样的判定契约**：同一个 `memorySystem()` + `summaryBody()` +
 * `memorySchema()`，同样的【已有议题】brief。差别只是把整段讨论换成一句新问题，
 * 这样能低成本逐条测判定，而不用每次都跑完整抽取。
 *
 * 判定器本身不做任何字符串匹配——只有模型给 same_issue 才算合并。
 */

import { memorySystem, memorySchema, summaryBody } from "../../lib/runtime/prompts.js";
import { issueRegistryBrief, issueBriefText } from "../../lib/runtime/issues.js";
import { validateMemoryPayload } from "../../lib/runtime/validate.js";
import { vetoSameMatch } from "../../lib/runtime/issue-veto.js";
import { RESOLUTION_CASES, isMerge } from "./issue-resolution-corpus.mjs";

/** 与生产完全一致的任务说明，不能为了测试放宽。 */
const PRODUCTION_INTENT = "这一轮只提取值得长期记住的记忆条目；不要复述结论，不要给建议，不要写分析。";

const MAX_TOKENS = 2000;
const RETRY_MAX_TOKENS = 3000;

/** 组装一次判定请求（纯函数，便于单测）。 */
export function buildResolutionRequest(testCase) {
  const registry = { issueRegistry: testCase.existing };
  const brief = issueBriefText(issueRegistryBrief(registry, 12, { hint: testCase.incoming }));
  const transcript = [
    `你：${testCase.incoming}`,
    "技术架构师：这个要先确认约束条件再定。",
  ].join("\n");
  const body = summaryBody({
    topic: "议题关系判定",
    transcript,
    memories: [],
    schema: memorySchema(),
    issueGuide: brief,
    intent: PRODUCTION_INTENT,
  });
  return { system: memorySystem(), body, brief };
}

async function callOnce(llm, testCase, budget = MAX_TOKENS) {
  const request = buildResolutionRequest(testCase);
  let raw = "";
  for await (const chunk of llm.stream({
    provider: llm.provider,
    model: llm.model,
    system: request.system,
    messages: [{
      id: `rs-${testCase.id}-${Date.now()}`,
      role: "user",
      content: [{ type: "text", text: request.body }],
      source: { kind: "user" },
    }],
    maxTokens: budget,
  })) {
    if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  } catch {
    parsed = null;
  }
  return { raw, request, check: validateMemoryPayload(parsed) };
}

export async function judgeCase(testCase, llm) {
  let raw = "";
  let check = { ok: false, issues: [], problems: ["未调用"] };
  let error = "";
  try {
    /**
     * 空输出是**瞬时故障**，不是"模型认为不重要"。
     * 实测同一输入有时正常、有时完全空（reasoning 长度波动），必须重试。
     */
    const budgets = [MAX_TOKENS, RETRY_MAX_TOKENS, RETRY_MAX_TOKENS];
    let out = null;
    for (const budget of budgets) {
      out = await callOnce(llm, testCase, budget);
      // 空输出 / 解析失败都算瞬时故障，重试；只有拿到合法 payload 才退出
      if (String(out.raw || "").trim() && out.check.ok) break;
    }
    if (!String(out.raw || "").trim()) error = "empty-output";
    else if (!out.check.ok) error = "invalid-payload";
    raw = out.raw;
    check = out.check;
  } catch (cause) {
    error = String((cause && cause.message) || cause);
  }

  const issue = Array.isArray(check.issues) ? check.issues[0] : null;
  const predicted = issue && issue.relation ? issue.relation : "none";
  const matchedId = issue && issue.matches ? issue.matches : "";

  /**
   * Same-Match Veto（0.164.1）：与生产一致——模型判 same_issue 后过一遍锚点检查。
   * 这里只是为了**量化否决的效果**；生产里真正执行否决的是 planIssues。
   */
  let effective = predicted;
  let veto = null;
  if (predicted === "same_issue") {
    const target = testCase.existing.find((entry) => entry.issueId === matchedId)
      || testCase.existing[0];
    if (target) {
      veto = vetoSameMatch({ incoming: testCase.incoming, target: target.question });
      if (veto.veto) effective = veto.action === "drop" ? "none" : "uncertain";
    }
  }

  return {
    ...testCase,
    predicted,
    effective,
    vetoed: Boolean(veto && veto.veto),
    vetoAction: veto ? veto.action : null,
    vetoReason: veto ? veto.reason : null,
    matchedId,
    judgment: issue && issue.judgment ? issue.judgment : null,
    shouldMerge: testCase.expected === "same_issue",
    merged: isMerge(effective),
    // 期望合并却没合并
    fragmented: testCase.expected === "same_issue" && !isMerge(effective),
    // 不该合并却合并了 —— 最严重的错误
    wrongMerge: testCase.expected !== "same_issue" && isMerge(effective),
    // 错误拒绝：本该合并，却被否决器挡掉了
    wrongReject: testCase.expected === "same_issue" && Boolean(veto && veto.veto),
    matchHit: testCase.expectedMatches ? matchedId === testCase.expectedMatches : null,
    acceptable: testCase.expected === effective || (testCase.acceptable || []).includes(effective),
    problems: check.problems || [],
    error,
    raw,
  };
}

export async function runResolutionSuite({ llm, cases = RESOLUTION_CASES, onProgress = null } = {}) {
  const rows = [];
  for (const testCase of cases) {
    rows.push(await judgeCase(testCase, llm));
    if (typeof onProgress === "function") onProgress(rows[rows.length - 1], rows.length, cases.length);
  }
  return summarizeResolution(rows);
}

export function summarizeResolution(rows) {
  const totals = { total: rows.length, tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const row of rows) {
    if (row.shouldMerge && row.merged) totals.tp += 1;
    else if (row.shouldMerge && !row.merged) totals.fn += 1;
    else if (!row.shouldMerge && row.merged) totals.fp += 1;
    else totals.tn += 1;
  }
  const positives = totals.tp + totals.fn;
  const negatives = totals.fp + totals.tn;
  // 手工构造成本低的行可能没有 effective（否决前=否决后），回退到 predicted
  const relationOf = (row) => (row.effective !== undefined ? row.effective : row.predicted);
  const uncertain = rows.filter((row) => relationOf(row) === "uncertain").length;
  const vetoed = rows.filter((row) => row.vetoed).length;
  const wrongReject = rows.filter((row) => row.wrongReject).length;
  const vetoReasons = {};
  for (const row of rows.filter((item) => item.vetoed)) {
    vetoReasons[row.vetoReason] = (vetoReasons[row.vetoReason] || 0) + 1;
  }
  const emptyOutput = rows.filter((row) => row.error === "empty-output").length;
  const invalidOutput = rows.filter((row) => row.error === "invalid-payload").length;
  const failures = emptyOutput + invalidOutput;
  const byCategory = {};
  for (const row of rows) {
    const bucket = byCategory[row.category] || (byCategory[row.category] = { count: 0, right: 0, wrongMerge: 0 });
    bucket.count += 1;
    if (row.acceptable) bucket.right += 1;
    if (row.wrongMerge) bucket.wrongMerge += 1;
  }
  return {
    rows,
    totals: {
      ...totals,
      sameIssueRecall: positives > 0 ? totals.tp / positives : 0,
      sameIssuePrecision: totals.tp + totals.fp > 0 ? totals.tp / (totals.tp + totals.fp) : 0,
      falseMergeRate: negatives > 0 ? totals.fp / negatives : 0,
      // 碎片化：本该合并却没合并（含被判成 related / new / uncertain）
      fragmentationRate: positives > 0 ? totals.fn / positives : 0,
      uncertainRate: rows.length > 0 ? uncertain / rows.length : 0,
      vetoed,
      vetoReasons,
      wrongReject,
      emptyOutput,
      invalidOutput,
      // 有故障时整轮结论不可靠，不能拿它做验收判断
      reliable: failures === 0,
      acceptableRate: rows.length > 0 ? rows.filter((row) => row.acceptable).length / rows.length : 0,
    },
    byCategory,
  };
}

export function formatResolutionReport(summary) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const { totals, rows, byCategory } = summary;
  const lines = [];
  lines.push("");
  lines.push("=== Issue Semantic Resolution（真实模型判定）===");
  lines.push(`用例 ${totals.total} 组：TP ${totals.tp} / FP ${totals.fp} / FN ${totals.fn} / TN ${totals.tn}`);
  lines.push("");
  lines.push(`  Same Issue Recall     ${pct(totals.sameIssueRecall)}`);
  lines.push(`  Same Issue Precision  ${pct(totals.sameIssuePrecision)}`);
  lines.push(`  **错误合并率**         ${pct(totals.falseMergeRate)}   ← 优先级最高，必须 0`);
  lines.push(`  议题碎片化率           ${pct(totals.fragmentationRate)}`);
  lines.push(`  Uncertain 比例         ${pct(totals.uncertainRate)}`);
  lines.push(`  可接受率（含保守次优）  ${pct(totals.acceptableRate)}`);
  lines.push(`  否决次数               ${totals.vetoed}  ${JSON.stringify(totals.vetoReasons)}`);
  lines.push(`  错误拒绝（否决挡错的）   ${totals.wrongReject}`);
  lines.push(`  故障（空输出 / 解析失败） ${totals.emptyOutput} / ${totals.invalidOutput}${totals.reliable ? "" : "   ← 结论不可靠"}`);
  lines.push("");
  lines.push("按类别：");
  for (const [category, bucket] of Object.entries(byCategory)) {
    const flag = bucket.wrongMerge > 0 ? `  ⚠ 误合并 ${bucket.wrongMerge}` : "";
    lines.push(`  ${category.padEnd(24)} ${bucket.right}/${bucket.count}${flag}`);
  }
  const rejected = rows.filter((row) => row.wrongReject);
  if (rejected.length > 0) {
    lines.push("");
    lines.push(`⚠ 错误拒绝 ${rejected.length} 组（否决器挡错了，必须为 0）：`);
    for (const row of rejected) {
      lines.push(`  ✗ [${row.id}] ${row.vetoReason}：${row.incoming}`);
    }
  }
  const wrong = rows.filter((row) => row.wrongMerge);
  if (wrong.length > 0) {
    lines.push("");
    lines.push(`⚠ 错误合并 ${wrong.length} 组（必须为 0）：`);
    for (const row of wrong) {
      lines.push(`  ✗ [${row.id}] 期望 ${row.expected}，模型给了 ${row.predicted}`);
      lines.push(`      已有：${row.existing.map((item) => item.question).join(" ｜ ")}`);
      lines.push(`      新问：${row.incoming}`);
      if (row.judgment && row.judgment.evidence) lines.push(`      模型依据：${row.judgment.evidence}`);
    }
  }
  const missed = rows.filter((row) => row.fragmented);
  if (missed.length > 0) {
    lines.push("");
    lines.push(`碎片化 ${missed.length} 组（期望合并、实际没合并）：`);
    for (const row of missed) {
      lines.push(`  ✗ [${row.id}] ${row.predicted}`);
      lines.push(`      已有：${row.existing.map((item) => item.question).join(" ｜ ")}`);
      lines.push(`      新问：${row.incoming}`);
      if (row.judgment && row.judgment.distinguishingDifference) {
        lines.push(`      模型说差在：${row.judgment.distinguishingDifference}`);
      }
    }
  }
  const matchMissed = rows.filter((row) => row.matchHit === false);
  if (matchMissed.length > 0) {
    lines.push("");
    lines.push(`候选挑错 ${matchMissed.length} 组：`);
    for (const row of matchMissed) {
      lines.push(`  ✗ [${row.id}] 期望命中 ${row.expectedMatches}，实际 ${row.matchedId || "空"}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
