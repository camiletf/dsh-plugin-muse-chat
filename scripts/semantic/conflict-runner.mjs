/**
 * 冲突检测跑分器（P4）。
 *
 * 走的是**和 finalize 一样的顺序**：
 *   抽取 → 校验 → 解析议题 → 归一记忆 → linkConflict 连冲突组
 *
 * 判据：
 *   ① 真对立必须连成一组，且双方都是 challenged / open
 *   ② 一致意见不能出现冲突组（假阳性比漏判更伤可信度）
 *   ③ 每条 claim 都要有 claimedBy 与 quote（结论的证据基础）
 */

import { memorySystem, memorySchema, summaryBody } from "../../lib/runtime/prompts.js";
import { issueRegistryBrief, issueBriefText, resolveIssue } from "../../lib/runtime/issues.js";
import { validateMemoryPayload } from "../../lib/runtime/validate.js";
import { linkConflict, MEMORY_STATUS, CLAIM_STATUS, RESOLUTION_STATUS } from "../../lib/runtime/memory.js";
import { CONFLICT_CASES } from "./conflict-corpus.mjs";

const MAX_TOKENS = 3000;
const AT = "2026-12-02T00:00:00.000Z";

async function extract(llm, testCase) {
  const room = { issueRegistry: [], memories: [] };
  const guide = issueBriefText(issueRegistryBrief(room, 12, { hint: testCase.transcript }));
  const body = summaryBody({
    topic: testCase.topic,
    transcript: testCase.transcript,
    memories: [],
    schema: memorySchema(),
    issueGuide: guide,
    intent: "这一轮只提取值得长期记住的记忆条目；不要复述结论，不要给建议，不要写分析。",
  });
  let raw = "";
  for await (const chunk of llm.stream({
    provider: llm.provider,
    model: llm.model,
    system: memorySystem(),
    messages: [{ id: `cf-${Date.now()}`, role: "user", content: [{ type: "text", text: body }], source: { kind: "user" } }],
    maxTokens: MAX_TOKENS,
  })) {
    if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
  }
  let parsed = null;
  try { parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { parsed = null; }
  return { room, check: validateMemoryPayload(parsed) };
}

export async function runConflictCase(testCase, llm) {
  let room = { issueRegistry: [], memories: [] };
  let check = { ok: false, value: [], issues: [], problems: ["未调用"] };
  let error = "";
  try {
    const out = await extract(llm, testCase);
    room = out.room;
    check = out.check;
  } catch (e) {
    error = String((e && e.message) || e);
  }

  // 议题：先按契约解析，拿到稳定 id
  const issueMap = new Map();
  for (const issue of check.issues || []) {
    const resolved = resolveIssue(room, {
      id: issue.id, question: issue.question, relation: issue.relation, matches: issue.matches,
    }, AT);
    if (resolved && resolved.ok) issueMap.set(issue.id, resolved.issueId);
  }
  const stableOf = (value) => {
    const id = String(value || "").trim();
    if (!id || id.startsWith("topic:")) return "";
    if (issueMap.has(id)) return issueMap.get(id);
    if ((room.issueRegistry || []).some((entry) => entry && entry.issueId === id)) return id;
    return "";
  };

  // 归一成记忆条目（只要能进冲突判定的 Position）
  const items = [];
  let index = 0;
  for (const item of check.value || []) {
    index += 1;
    items.push({
      ...item,
      id: `cf-${testCase.id}-${index}`,
      issueId: stableOf(item.issueId),
      status: MEMORY_STATUS.active,
    });
  }
  room.memories = items;

  // 连冲突组：与 finalize 相同的调用
  const groups = new Set();
  for (const item of items) {
    const reason = linkConflict(room, item, AT);
    if (reason && item.conflictGroup) groups.add(item.conflictGroup);
  }

  const positions = items.filter((item) => item.kind === "claim" || item.kind === "decision");
  const challenged = positions.filter((item) => item.claimStatus === CLAIM_STATUS.challenged);
  const openOnes = positions.filter((item) => item.resolutionStatus === RESOLUTION_STATUS.open);
  const missingEvidence = positions.filter((item) => !String(item.claimedBy || "").trim() || !String(item.quote || "").trim());

  const checks = [];
  const record = (name, pass, note = "") => checks.push({ name, pass, note });

  record("structure", check.ok, check.ok ? "" : (check.problems || []).join("；"));
  record("min-claims", positions.length >= (testCase.minClaims || 1),
    `期望至少 ${testCase.minClaims || 1} 条主张，实际 ${positions.length}`);

  if (testCase.expectConflict) {
    record("conflict-detected", groups.size >= 1, groups.size >= 1 ? "" : "真对立没被认出来");
    record("both-challenged", challenged.length >= 2, `只有 ${challenged.length} 条被标成 challenged`);
    record("both-open", openOnes.length >= 2, `只有 ${openOnes.length} 条标成 open`);
  } else {
    record("no-false-conflict", groups.size === 0, groups.size === 0 ? "" : `误判出 ${groups.size} 个冲突组（假阳性）`);
  }
  record("has-evidence", missingEvidence.length === 0,
    missingEvidence.length === 0 ? "" : `${missingEvidence.length} 条主张缺 claimedBy 或 quote`);

  return {
    id: testCase.id,
    label: testCase.label,
    ok: check.ok,
    problems: check.problems || [],
    error,
    items: items.length,
    positions: positions.length,
    groups: groups.size,
    challenged: challenged.length,
    checks,
    pass: checks.every((check) => check.pass),
  };
}

export async function runConflictSuite({ llm, cases = CONFLICT_CASES, onProgress = null } = {}) {
  const results = [];
  for (const testCase of cases) {
    results.push(await runConflictCase(testCase, llm));
    if (typeof onProgress === "function") onProgress(results[results.length - 1], results.length, cases.length);
  }
  return summarizeConflicts(results);
}

export function summarizeConflicts(results) {
  const total = results.length;
  const passed = results.filter((item) => item.pass).length;
  const falsePositives = results.filter((item) => item.checks.some((check) => check.name === "no-false-conflict" && !check.pass)).length;
  const misses = results.filter((item) => item.checks.some((check) => check.name === "conflict-detected" && !check.pass)).length;
  return {
    total,
    passed,
    accuracy: total > 0 ? passed / total : 0,
    falsePositives,
    misses,
    failed: results.filter((item) => !item.pass),
    results,
  };
}

export function formatConflictReport(summary) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const lines = [];
  lines.push("");
  lines.push("=== 冲突检测验集（P4）===");
  lines.push(`用例 ${summary.total} 条，通过 ${summary.passed} 条（${pct(summary.accuracy)}）`);
  lines.push(`漏判 ${summary.misses} 条 · 假阳性 ${summary.falsePositives} 条`);
  lines.push("");
  for (const item of summary.results) {
    lines.push(`  ${item.pass ? "✓" : "✗"} [${item.id}] ${item.label}`);
    lines.push(`      条目 ${item.items} · 主张 ${item.positions} · 冲突组 ${item.groups} · challenged ${item.challenged}`);
    for (const check of item.checks.filter((c) => !c.pass)) {
      lines.push(`      ✗ ${check.name}  ${check.note}`);
    }
    if (item.error) lines.push(`      ⚠ ${item.error}`);
  }
  lines.push("");
  return lines.join("\n");
}
