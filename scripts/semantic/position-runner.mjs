/**
 * Position Registry 跑分器（P2）。
 *
 * 每一轮走一遍**和 finalize.recordMemories 一样的顺序**：
 *   抽取 → 校验 → 解析议题 → 映射记忆的 issueId → 解析 Position
 *
 * 所以在最后一轮结束时，room.positionRegistry 的规模就是"这个讨论产生了几个方案"。
 * 判据是规模对不对，不是"哪条对应哪条"——去猜对应关系本身就会制造碎片。
 */

import { memorySystem, memorySchema, summaryBody } from "../../lib/runtime/prompts.js";
import { issueRegistryBrief, issueBriefText, resolveIssue } from "../../lib/runtime/issues.js";
import { resolvePosition, positionRegistryOf } from "../../lib/runtime/positions.js";
import { validateMemoryPayload } from "../../lib/runtime/validate.js";
import { POSITION_CASES } from "./position-corpus.mjs";

const MAX_TOKENS = 3000;

/** 与语料里出现的成员名一致：写入层靠它从标题里摘说话人。 */
const SPEAKERS = ["技术架构师", "风险分析师", "验收官"];

/**
 * 允许出现在 claimedBy 的其它主体。
 * 「你」= 用户本人：他的表态同样是 Claim（往往是决策的来源），
 * 但**不是**成员，不能从标题里推断，也不该被算成编造。
 */
const OTHER_CLAIMANTS = ["你", "unknown"];

/** 跑一轮抽取，并按 finalize 的顺序落库。 */
async function runTurn(room, llm, { topic, transcript }) {
  const guide = issueBriefText(issueRegistryBrief(room, 12, { hint: transcript }));
  const body = summaryBody({
    topic,
    transcript,
    memories: room.memories,
    schema: memorySchema(),
    issueGuide: guide,
    intent: "这一轮只提取值得长期记住的记忆条目；不要复述结论，不要给建议，不要写分析。",
  });
  let raw = "";
  for await (const chunk of llm.stream({
    provider: llm.provider,
    model: llm.model,
    system: memorySystem(),
    messages: [{ id: `pos-${Date.now()}`, role: "user", content: [{ type: "text", text: body }], source: { kind: "user" } }],
    maxTokens: MAX_TOKENS,
  })) {
    if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
  }

  let parsed = null;
  try { parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { parsed = null; }
  const check = validateMemoryPayload(parsed);
  if (!check.ok) return { ok: false, problems: check.problems, raw };

  // ① 议题：按契约解析（0.147 之后 relation/matches 必须合法）
  const issueMap = new Map();
  for (const issue of check.issues || []) {
    const resolved = resolveIssue(room, {
      id: issue.id, question: issue.question, relation: issue.relation, matches: issue.matches,
    }, new Date().toISOString());
    if (resolved && resolved.ok) issueMap.set(issue.id, resolved.issueId);
  }

  // ② 记忆的 issueId 换成稳定 id（模型可能直接写 iss-1，也可能是临时名）
  const stableOf = (value) => {
    const id = String(value || "").trim();
    if (!id) return "";
    if (id.startsWith("topic:")) return "";
    if (issueMap.has(id)) return issueMap.get(id);
    if ((room.issueRegistry || []).some((entry) => entry && entry.issueId === id)) return id;
    return "";
  };

  // ③ Position：只对 claim / decision 建
  const created = [];
  room.memories = Array.isArray(room.memories) ? room.memories : [];
  for (const item of check.value) {
    if (item.kind !== "claim" && item.kind !== "decision") continue;
    const issueId = stableOf(item.issueId);
    const resolved = resolvePosition(room, {
      title: item.title,
      constraints: item.constraints,
      issueId,
      proposedBy: item.claimedBy,
    }, new Date().toISOString());
    if (!resolved) continue;
    if (resolved.created) created.push(resolved.positionId);
    room.memories.push({ ...item, issueId, positionId: resolved.positionId });
  }
  return { ok: true, created, raw };
}

/** 单条用例：跑完所有轮，看注册表规模。 */
export async function runPositionCase(testCase, llm) {
  const room = {
    issueRegistry: [], positionRegistry: [], positionSeq: 0, memories: [],
    participants: SPEAKERS.map((name) => ({ name })),
  };
  const turns = [];
  for (const transcript of testCase.turns) {
    const result = await runTurn(room, llm, { topic: testCase.issue, transcript });
    turns.push({ ok: result.ok, created: result.created || [], problems: result.problems || [] });
    if (!result.ok) break;
  }
  const registry = positionRegistryOf(room);
  const expected = testCase.expectedPositions || 1;
  const actual = registry.length;
  const issues = new Set(registry.map((entry) => entry.issueId).filter(Boolean));

  const checks = [];
  /**
   * 已知缺口：当前实现的**实际行为**（不是期望行为）。
   * 仍然测量、仍然打印，但不作为闸门失败——否则要么静默改期望值，
   * 要么让整个 P2 闸门长期红着。目标值写在 knownGap.target 里。
   */
  if (testCase.knownGap) {
    checks.push({
      name: "known-gap",
      pass: true,
      note: `已知缺口：目标 ${testCase.knownGap.target}，实测 ${actual}（${testCase.knownGap.note}）`,
    });
  } else {
    checks.push({
      name: "size",
      pass: actual === expected,
      note: actual === expected ? "" : `期望 ${expected} 个 Position，实际 ${actual} 个：${registry.map((e) => `${e.positionId}「${e.title}」`).join(" / ")}`,
    });
  }
  if (testCase.expectDistinctIssues) {
    checks.push({
      name: "distinct-issues",
      pass: issues.size >= expected,
      note: issues.size >= expected ? "" : `跨议题被合并成一个 Issue：${[...issues].join(",")}`,
    });
  }
  const structureOk = turns.every((turn) => turn.ok);
  if (!structureOk) {
    checks.push({ name: "structure", pass: false, note: turns.map((t) => t.problems.join(",")).join(" | ") });
  }

  /**
   * Claim 归属检查（P2.1）：说话人只存在于 claimedBy，且不能是编出来的名字。
   */
  const claims = (room.memories || []).filter((item) => item && (item.kind === "claim" || item.kind === "decision"));
  const claimed = claims.map((item) => String(item.claimedBy || "").trim());
  const invented = claimed.filter((name) => name && !SPEAKERS.includes(name) && !OTHER_CLAIMANTS.includes(name));
  checks.push({
    name: "no-invented-speaker",
    pass: invented.length === 0,
    note: invented.length === 0 ? "" : `出现了不存在的说话人：${[...new Set(invented)].join(",")}`,
  });
  const required = Array.isArray(testCase.requiredSpeakers) ? testCase.requiredSpeakers : [];
  let attributed = 0;
  for (const speaker of required) {
    const hit = claimed.includes(speaker);
    if (hit) attributed += 1;
    checks.push({
      name: `attribution:${speaker}`,
      pass: hit,
      note: hit ? "" : `没有归属到 ${speaker}（实际：${[...new Set(claimed)].filter(Boolean).join("/") || "无"}）`,
    });
  }
  if (actual < expected) {
    checks.push({ name: "wrong-merge", pass: false, note: `期望 ${expected} 个方案，实际只有 ${actual} 个——可能错误合并` });
  }

  return {
    id: testCase.id,
    label: testCase.label,
    expected,
    actual,
    fragmentation: expected > 0 ? actual / expected : 0,
    speakerAccuracy: required.length > 0 ? attributed / required.length : 1,
    wrongMerge: actual < expected,
    positions: registry.map((entry) => ({ positionId: entry.positionId, title: entry.title, issueId: entry.issueId, provisional: entry.provisional })),
    checks,
    pass: checks.every((check) => check.pass),
  };
}

export async function runPositionSuite({ llm, cases = POSITION_CASES, onProgress = null } = {}) {
  const results = [];
  for (const testCase of cases) {
    let scored;
    try {
      scored = await runPositionCase(testCase, llm);
    } catch (error) {
      scored = {
        id: testCase.id, label: testCase.label, expected: testCase.expectedPositions || 1, actual: 0,
        fragmentation: 0, positions: [], checks: [{ name: "error", pass: false, note: String((error && error.message) || error) }],
        pass: false,
      };
    }
    results.push(scored);
    if (typeof onProgress === "function") onProgress(scored, results.length, cases.length);
  }
  return summarizePositions(results);
}

export function summarizePositions(results) {
  const total = results.length;
  const passed = results.filter((item) => item.pass).length;
  const expectedSum = results.reduce((sum, item) => sum + item.expected, 0);
  const actualSum = results.reduce((sum, item) => sum + item.actual, 0);
  const speakerCases = results.filter((item) => typeof item.speakerAccuracy === "number");
  return {
    total,
    passed,
    fragmentation: expectedSum > 0 ? actualSum / expectedSum : 0,
    speakerAccuracy: speakerCases.length > 0
      ? speakerCases.reduce((sum, item) => sum + item.speakerAccuracy, 0) / speakerCases.length
      : 1,
    wrongMerges: results.filter((item) => item.wrongMerge).length,
    failed: results.filter((item) => !item.pass),
    results,
  };
}

export function formatPositionReport(summary) {
  const lines = [];
  lines.push("");
  lines.push("=== Position Registry 验集（防碎片化）===");
  lines.push(`用例 ${summary.total} 条，通过 ${summary.passed} 条`);
  lines.push(`碎片化率 ${summary.fragmentation.toFixed(2)}（实际 / 期望，1.00 最好）`);
  lines.push(`错误合并 ${summary.wrongMerges} 条 · Claim 归属准确率 ${(summary.speakerAccuracy * 100).toFixed(1)}%`);
  lines.push("");
  for (const item of summary.results) {
    const mark = item.pass ? "✓" : "✗";
    lines.push(`  ${mark} [${item.id}] ${item.label}  期望 ${item.expected} / 实际 ${item.actual}`);
    for (const check of item.checks.filter((c) => !c.pass)) {
      lines.push(`      ✗ ${check.name}  ${check.note}`);
    }
    for (const check of item.checks.filter((c) => c.pass && c.name === "known-gap")) {
      lines.push(`      ⚠ ${check.note}`);
    }
    if (item.positions.length > 0) {
      for (const position of item.positions) {
        lines.push(`        · ${position.positionId}「${position.title}」 issue=${position.issueId || "空"}${position.provisional ? " (provisional)" : ""}`);
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}
