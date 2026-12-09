/**
 * 立场变化提取跑分器（P3.2）。
 *
 * 流程刻意和 finalize 的立场任务一致：
 *   已登记方案（positionId + title）+ 带 id 的发言 → 模型判断 → 校验 → 落事件
 *
 * 重点指标：**新方案误报**。把「撤回 A、支持 B」判成 `propose`，
 * 就等于凭空造了一个 Position，改口这件事从轨迹里消失。
 */

import { stanceSystem, stanceBody } from "../../lib/runtime/prompts.js";
import { validateStancePayload } from "../../lib/runtime/validate.js";
import { applyArgument, applySwitch, STANCE_EVENT_TYPES } from "../../lib/runtime/beliefs.js";
import { STANCE_CASES } from "./stance-corpus.mjs";

const MAX_TOKENS = 2000;
const AT = "2026-12-02T00:00:00.000Z";

/** 调一次立场判断。 */
async function judgeStance(llm, testCase) {
  const positions = testCase.positions.map((item) => ({ positionId: item.positionId, title: item.title }));
  const body = stanceBody({ positions, messages: testCase.messages });
  let raw = "";
  for await (const chunk of llm.stream({
    provider: llm.provider,
    model: llm.model,
    system: stanceSystem(),
    messages: [{ id: `st-${Date.now()}`, role: "user", content: [{ type: "text", text: body }], source: { kind: "user" } }],
    maxTokens: MAX_TOKENS,
  })) {
    if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
  }
  let parsed = null;
  try { parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { parsed = null; }
  return { raw, parsed };
}

/** 用例里的成员名单：语料可以不写，直接从发言里推导。 */
const membersOf = (testCase) => (Array.isArray(testCase.members) && testCase.members.length > 0
  ? testCase.members
  : [...new Set((testCase.messages || []).map((message) => message.name).filter(Boolean))]);

/** 跑一条用例。 */
export async function runStanceCase(testCase, llm) {
  const members = membersOf(testCase);
  const room = {
    positionRegistry: testCase.positions.map((item) => ({ ...item, aliases: [], provisional: false })),
    participants: members.map((name) => ({ name })),
    stanceEvents: [],
    beliefs: {},
  };

  let raw = "";
  let check = { ok: false, value: [], problems: ["未调用"] };
  try {
    const judged = await judgeStance(llm, testCase);
    raw = judged.raw;
    check = validateStancePayload(judged.parsed, {
      positions: testCase.positions,
      members,
    });
  } catch (error) {
    check = { ok: false, value: [], problems: [String((error && error.message) || error)] };
  }

  // 落事件：与 finalize 相同的顺序
  const applied = [];
  const proposals = [];
  for (const argument of check.value || []) {
    if (argument.kind === "propose") { proposals.push(argument); continue; }
    try {
      if (argument.kind === "switch_support") {
        const event = applySwitch(room, {
          member: argument.member, from: argument.from, to: argument.to,
          strength: argument.strength, quote: argument.quote, sourceMessageId: argument.messageId,
        }, { at: AT });
        if (event) applied.push({ ...argument, type: event.type });
      } else {
        const event = applyArgument(room, {
          member: argument.member, positionId: argument.positionId, polarity: argument.kind,
          strength: argument.strength, quote: argument.quote, sourceMessageId: argument.messageId,
        }, { at: AT });
        if (event) applied.push({ ...argument, type: event.type });
      }
    } catch (error) {
      check.problems.push(`落库失败：${String((error && error.message) || error)}`);
    }
  }

  // 评分：期望的每条判断都要**完整**有对应的实际判断
  // （不能只按 messageId+member 找——一条消息可能对多个方案表态，见 s08）
  const details = [];
  const record = (name, pass, note = "") => details.push({ name, pass, note });
  const actualArguments = check.value || [];
  const satisfies = (argument, expected) => {
    if (argument.messageId !== expected.messageId) return false;
    if (argument.member !== expected.member) return false;
    if (argument.kind !== expected.kind) return false;
    if (expected.positionId && argument.positionId !== expected.positionId) return false;
    if (expected.from && argument.from !== expected.from) return false;
    if (expected.to && argument.to !== expected.to) return false;
    return true;
  };
  for (const expected of testCase.expect) {
    const label = `${expected.messageId}/${expected.member}${expected.positionId ? `→${expected.positionId}` : ""}`;
    const hit = actualArguments.find((argument) => satisfies(argument, expected));
    if (hit) {
      record(`argument:${label}`, true);
      continue;
    }
    // 没命中时，把同一条发言的实际判断打出来，便于定位是模型错还是评分错
    const sameMessage = actualArguments.filter((argument) =>
      argument.messageId === expected.messageId && argument.member === expected.member);
    const seen = sameMessage.map((argument) => `${argument.kind}${argument.positionId ? `/${argument.positionId}` : ""}${argument.from ? `/${argument.from}→${argument.to}` : ""}`);
    record(
      `argument:${label}`,
      false,
      seen.length === 0
        ? "模型没有对这个发言给出立场"
        : `期望 ${expected.kind}${expected.positionId ? `/${expected.positionId}` : ""}${expected.from ? `/${expected.from}→${expected.to}` : ""}，实际给了：${seen.join("；")}`,
    );
  }

  const proposalCount = proposals.length;
  if (testCase.forbidProposal) {
    record("no-new-position", proposalCount === 0,
      proposalCount === 0 ? "" : `把改口判成了新方案：${proposals.map((p) => p.proposal).join(" / ")}`);
  }

  return {
    id: testCase.id,
    label: testCase.label,
    ok: Boolean(check.ok),
    problems: check.problems || [],
    arguments: check.value || [],
    proposals: proposalCount,
    events: room.stanceEvents.length,
    switchEvents: room.stanceEvents.filter((e) => e.type === STANCE_EVENT_TYPES.SWITCH).length,
    details,
    pass: details.every((item) => item.pass),
  };
}

export async function runStanceSuite({ llm, cases = STANCE_CASES, onProgress = null } = {}) {
  const results = [];
  for (const testCase of cases) {
    results.push(await runStanceCase(testCase, llm));
    if (typeof onProgress === "function") onProgress(results[results.length - 1], results.length, cases.length);
  }
  return summarizeStance(results);
}

export function summarizeStance(results) {
  const total = results.length;
  const passed = results.filter((item) => item.pass).length;
  const expectations = results.reduce((sum, item) => sum + item.details.length, 0);
  const met = results.reduce((sum, item) => sum + item.details.filter((d) => d.pass).length, 0);
  const proposals = results.reduce((sum, item) => sum + item.proposals, 0);
  return {
    total,
    passed,
    expectationAccuracy: expectations > 0 ? met / expectations : 0,
    proposals,
    proposalRate: total > 0 ? proposals / total : 0,
    failed: results.filter((item) => !item.pass),
    results,
  };
}

export function formatStanceReport(summary) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const lines = [];
  lines.push("");
  lines.push("=== 立场变化提取验集（P3.2）===");
  lines.push(`用例 ${summary.total} 条，通过 ${summary.passed} 条`);
  lines.push(`期望命中 ${pct(summary.expectationAccuracy)} · 新方案误报 ${summary.proposals} 次`);
  lines.push("");
  for (const item of summary.results) {
    lines.push(`  ${item.pass ? "✓" : "✗"} [${item.id}] ${item.label}  判断 ${item.arguments.length} 条 / 事件 ${item.events} 条（改口 ${item.switchEvents}）`);
    for (const detail of item.details.filter((d) => !d.pass)) {
      lines.push(`      ✗ ${detail.name}  ${detail.note}`);
    }
    if (item.problems.length > 0) {
      lines.push(`      ⚠ 校验问题：${item.problems.slice(0, 3).join("；")}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
