/**
 * 记忆抽取验集的跑分器（P1）。
 *
 * 评的是**有没有记住对的东西**，不是措辞像不像。六个维度：
 *   1. issue    —— 该出现的议题有没有出现
 *   2. position —— 该记住的主张有没有记住（说话人 + 关键内容）
 *   3. number   —— 硬数字一条都不许丢
 *   4. keepBoth —— 对立双方要分别留条，不许合并
 *   5. fact     —— 事实类要带得出来
 *   6. clean    —— 元讨论/流程话不许变成记忆
 *
 * 全部按确定性规则判定，不用模型打分——否则"质量"就成了另一个模型的主观意见。
 */

import { normalizeName, bigramOverlap } from "./text-match.mjs";
import { MEMORY_CASES } from "./memory-corpus.mjs";

import { memorySystem, memorySchema, summaryBody } from "../../lib/runtime/prompts.js";
import { issueRegistryBrief, issueBriefText, resolveIssue } from "../../lib/runtime/issues.js";
import { validateMemoryPayload } from "../../lib/runtime/validate.js";

const MAX_TOKENS = 3000;

/** 一条记忆的全文，用于关键词判定。 */
const textOf = (item) => [
  item.title, item.content, item.quote, item.evidence,
  ...(Array.isArray(item.constraints) ? item.constraints.map((c) => `${c.subject}${c.value}${c.unit}`) : []),
].filter(Boolean).join(" ");

/** 数字归一：`2GB` 与 `2G`、`2,000` 与 `2000` 视为同一个。 */
const normalizeNumber = (value) => String(value || "")
  .toLowerCase()
  .replace(/[,，\s]/g, "")
  .replace(/gb$/i, "g")
  .replace(/mb$/i, "m");

/** 文本里出现过某个数字（含带单位的写法）。 */
const hasNumber = (text, target) => {
  const hay = normalizeNumber(text);
  const needle = normalizeNumber(target);
  if (!needle) return false;
  return hay.includes(needle);
};

/** 议题匹配：规范化后包含，或二元组重叠足够高。 */
const issueMatches = (actualQuestion, expectedKey) => {
  const a = normalizeName(actualQuestion);
  const b = normalizeName(expectedKey);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  return bigramOverlap(a, b) >= 4;
};

/** 跑一次真实抽取。 */
async function extractWith(llm, { topic, transcript, prior }) {
  const room = { issueRegistry: Array.isArray(prior) ? prior.map((entry) => ({ ...entry })) : [] };
  const guide = issueBriefText(issueRegistryBrief(room, 12, { hint: transcript }));
  const body = summaryBody({
    topic,
    transcript,
    memories: [],
    schema: memorySchema(),
    issueGuide: guide,
    intent: "这一轮只提取值得长期记住的记忆条目；不要复述结论，不要给建议，不要写分析。",
  });
  const options = {
    provider: llm.provider,
    model: llm.model,
    system: memorySystem(),
    messages: [{ id: `mem-${Date.now()}`, role: "user", content: [{ type: "text", text: body }], source: { kind: "user" } }],
    maxTokens: MAX_TOKENS,
  };
  let raw = "";
  for await (const chunk of llm.stream(options)) {
    if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
  }
  return { raw, room, guide };
}

/** 单条用例评分。 */
export function scoreCase(testCase, { raw, parsed }) {
  const check = validateMemoryPayload(parsed);
  const memories = check.ok ? check.value : [];
  const issuesDeclared = check.ok ? (check.issues || []) : [];
  const allText = memories.map(textOf).join(" \n ");

  const details = [];
  const record = (name, pass, note = "") => {
    details.push({ name, pass, note });
    return pass ? 1 : 0;
  };

  // ① 议题：按「关键词全部出现」判定。
  //    不能用短标签做子串匹配——「缓存方案」和「缓存层用本地 LRU 还是 Redis」是同一件事，
  //    但子串和二元组都判不出来，那是评分口径的错，不是模型的错。
  let issueScore = 0;
  const issueQuestions = issuesDeclared.map((issue) => issue.question || issue.id).filter(Boolean);
  for (const expected of testCase.issues || []) {
    const keywords = expected.keywords || [expected.label];
    const hay = normalizeName(issueQuestions.join(" "));
    const hit = keywords.every((word) => hay.includes(normalizeName(word)));
    issueScore += record(`issue:${expected.label}`, hit, hit ? "" : `实际议题：${issueQuestions.join(" / ") || "无"}`);
  }

  // ② 主张
  let positionScore = 0;
  for (const position of testCase.positions || []) {
    const hit = memories.some((item) => String(item.claimedBy || "").includes(position.speaker)
      && position.contains.every((needle) => textOf(item).toLowerCase().includes(String(needle).toLowerCase())));
    positionScore += record(`position:${position.speaker}`, hit, hit ? "" : `需要包含 ${position.contains.join("+")}`);
  }

  // ③ 数字
  let numberScore = 0;
  for (const number of testCase.numbers || []) {
    const hit = hasNumber(allText, number);
    numberScore += record(`number:${number}`, hit);
  }

  // ④ 对立双方都要留
  let keepScore = 0;
  if (testCase.keepBoth) {
    for (const speaker of testCase.keepBoth.speakers) {
      const count = memories.filter((item) => String(item.claimedBy || "").includes(speaker)).length;
      keepScore += record(`keepBoth:${speaker}`, count >= 1, count >= 1 ? "" : "这个人的主张被合并掉了");
    }
  }

  // ⑤ 事实
  let factScore = 0;
  for (const keyword of testCase.expectFact || []) {
    const hit = memories.some((item) => item.kind === "fact"
      && textOf(item).toLowerCase().includes(String(keyword).toLowerCase())
      && Boolean(item.evidence));
    factScore += record(`fact:${keyword}`, hit, hit ? "" : "事实类没带出来或没有 evidence");
  }

  // ⑥ 元讨论不许变记忆，也不许变议题
  let cleanScore = 0;
  for (const junk of testCase.junk || []) {
    const inMemory = memories.some((item) => `${item.title} ${item.content}`.includes(junk));
    const inIssue = issueQuestions.some((question) => String(question).includes(junk));
    const note = inMemory ? "元讨论被记成了记忆" : (inIssue ? `元讨论变成了议题：${issueQuestions.join(" / ")}` : "");
    cleanScore += record(`clean:${junk}`, !inMemory && !inIssue, note);
  }

  // ⑦ 不许编造分歧
  let conflictScore = 0;
  if (testCase.forbidFakeConflict) {
    const speakers = new Set(memories.map((item) => String(item.claimedBy || "")).filter(Boolean));
    const fake = [...speakers].length > 1
      && memories.some((item) => item.claimStatus === "challenged");
    conflictScore += record("noFakeConflict", !fake, fake ? "把共识写成了分歧" : "");
  }

  // ⑧ relation 判断（有 prior 时）
  let relationScore = 0;
  if (testCase.expectRelation) {
    const expect = testCase.expectRelation;
    const target = issuesDeclared.find((issue) => issueMatches(issue.question || issue.id, expect.question));
    if (!target) {
      relationScore += record("relation", false, "没有报出对应议题，无法判断 relation");
    } else {
      const ok = target.relation === expect.relation && String(target.matches || "").includes(expect.matches);
      relationScore += record("relation", ok, ok ? "" : `期望 ${expect.relation}/${expect.matches}，实际 ${target.relation}/${target.matches || "空"}`);
    }
  }

  const scored = details.length;
  const passed = details.filter((item) => item.pass).length;
  return {
    id: testCase.id,
    label: testCase.label,
    ok: check.ok,
    problems: check.problems,
    memories: memories.length,
    issues: issuesDeclared,
    details,
    score: scored > 0 ? passed / scored : 1,
    parsedOk: check.ok,
  };
}

/** 跑全部用例并汇总。 */
export async function runMemorySuite({ llm, cases = MEMORY_CASES, onProgress = null } = {}) {
  const results = [];
  for (const testCase of cases) {
    let scored;
    try {
      const { raw } = await extractWith(llm, testCase);
      let parsed = null;
      try { parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { parsed = null; }
      scored = scoreCase(testCase, { raw, parsed });
      scored.raw = String(raw).slice(0, 400);
    } catch (error) {
      scored = {
        id: testCase.id, label: testCase.label, ok: false,
        problems: [String((error && error.message) || error)],
        memories: 0, issues: [], details: [], score: 0, parsedOk: false,
      };
    }
    results.push(scored);
    if (typeof onProgress === "function") onProgress(scored, results.length, cases.length);
  }
  return summarizeMemory(results);
}

export function summarizeMemory(results) {
  const total = results.length;
  const meanScore = total > 0 ? results.reduce((sum, item) => sum + item.score, 0) / total : 0;
  const byDimension = new Map();
  for (const result of results) {
    for (const detail of result.details) {
      const key = detail.name.split(":")[0];
      const bucket = byDimension.get(key) || { total: 0, passed: 0 };
      bucket.total += 1;
      if (detail.pass) bucket.passed += 1;
      byDimension.set(key, bucket);
    }
  }
  return {
    total,
    meanScore,
    failed: results.filter((item) => item.score < 1),
    parseFailures: results.filter((item) => !item.parsedOk),
    byDimension: [...byDimension.entries()].map(([name, value]) => ({ name, ...value })),
    results,
  };
}

export function formatMemoryReport(summary) {
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const lines = [];
  lines.push("");
  lines.push("=== 记忆抽取验集 ===");
  lines.push(`用例 ${summary.total} 条，平均得分 ${pct(summary.meanScore)}`);
  lines.push("");
  lines.push("按维度：");
  for (const dim of summary.byDimension) {
    lines.push(`  ${dim.name.padEnd(12, " ")} ${dim.passed}/${dim.total}`);
  }
  if (summary.parseFailures.length > 0) {
    lines.push("");
    lines.push(`结构失败 ${summary.parseFailures.length} 条`);
  }
  if (summary.failed.length > 0) {
    lines.push("");
    lines.push("没拿满分的用例：");
    for (const item of summary.failed) {
      lines.push(`  [${item.id}] ${item.label} —— ${pct(item.score)}（记忆 ${item.memories} 条）`);
      for (const detail of item.details.filter((d) => !d.pass)) {
        lines.push(`      ✗ ${detail.name}  ${detail.note}`);
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}
