/**
 * 上下文档位对照实验（A / B / C / D）
 *
 * 想法来自：五段输入结构里，② Room Context 与 ③ Recent Transcript 各该给多少，
 * 直接影响输出长度、观点增量与重复率。
 *
 * 固定：模型、身份（含 T2 群聊立场）、当前问题、模型参数
 * 变量：只改「每次给 Agent 多少上下文」
 *
 *   A 只有当前问题
 *   B + 最近 2 条完整发言
 *   C + 最近 6 条完整发言
 *   D + 最近 6 条 + 历史共识摘要
 *
 * 固定材料：从三个真实房间取出的 6 条真实发言（同一仓库、同一问题）。
 *
 * 用法：MUSE_BENCH_API_KEY=xxx node bench/context-budget-experiment.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { similarity } from "../lib/runtime/convergence.js";
import { speechIdentity } from "../lib/runtime/prompts.js";

const API = "http://127.0.0.1:64316/muse-chat/api";
const BASE = "https://api.example.com/v1";
const MODEL = "deepseek-flash";
const KEY = process.env.MUSE_BENCH_API_KEY;
if (!KEY) { console.error("缺少 MUSE_BENCH_API_KEY"); process.exit(1); }

const RUNS = 3;
const MAX_TOKENS = 8000;
const QUESTION = "看一下项目架构，评估完整性";

/** 被试：验证工程师（第三位发言）。 */
const MEMBER = {
  name: "验证工程师", role: "验收", persona: "只问能不能验",
  duty: "只问能不能验证、怎么验收", snapshot: { identity: "专注可验证性与验收标准", limits: ["不代替决策者拍板"] },
};
const ASK = "请结合验证工程师的角色，针对当前讨论发表你的观点。优先回应其他成员尚未解决的问题，提出有价值的新发现或不同意见。不要将每次发言写成完整评审报告。";

/** 基线事实：任何"评估完整性"都该碰到或用上，用来算遗漏率。 */
const BASELINE_FACTS = [
  { key: "版本不一致", test: (t) => /v?0\.8[0-9]|0\.10[0-9]|版本/.test(t) },
  { key: "29 个模块", test: (t) => /29\s*个|二十九/.test(t) },
  { key: "测试文件数", test: (t) => /测试|test/.test(t) },
  { key: "死链/ADR 缺失", test: (t) => /adr|死链|链接|不存在/.test(t) },
  { key: "记忆第④层未做", test: (t) => /memory\.(search|get)|按需检索|第\s*④|第4层/.test(t) },
  { key: "发言不再截断", test: (t) => /截断|fullText|160/.test(t) },
];

/**
 * 固定材料来源：之前几组实验里保存下来的**真实模型输出**。
 *
 * 为什么不用房间 API：DSH 重启过，之前的房间已被清理；而这些 JSON 是同一仓库、
 * 同一问题下真实跑出来的发言，用作「上下文材料」同样有效。
 */
const SAVED = [
  ["t2-our-task.json", (j) => (j.architect || []).map((row) => ({ who: "技术架构师", text: row.text }))],
  ["t2-our-task.json", (j) => (j.risk || []).map((row) => ({ who: "风险分析师", text: row.text }))],
  ["context-shape-experiment.json", (j) => ((j.S1 && j.S1.rows) || []).map((row) => ({ who: "风险分析师", text: row.text }))],
  ["expression-experiment.json", (j) => ((j.A && j.A.rows) || []).map((row) => ({ who: "技术架构师", text: row.text }))],
];

async function loadSpeeches() {
  const out = [];
  for (const [file, pick] of SAVED) {
    try {
      const json = JSON.parse(readFileSync(`./tmp-muse-drill/${file}`, "utf8"));
      for (const item of pick(json)) {
        if (item && item.text && item.text.length > 50) out.push(item);
      }
    } catch { /* 文件缺失就跳过 */ }
  }
  return out.slice(0, 6);
}

function transcriptOf(speeches) {
  return speeches.map((item) => `【${item.who}】${item.text}`).join("\n\n");
}

/** 共识摘要（D 组用）：从已有发言里抽"看起来定下了"的句子。 */
function consensusDigest(speeches) {
  const lines = [];
  for (const item of speeches) {
    for (const sentence of item.text.split(/(?<=[。！？])/)) {
      const trimmed = sentence.trim();
      if (trimmed.length < 12 || trimmed.length > 90) continue;
      if (/结论|确认|已经|确实|共识|不成立|成立|属实/.test(trimmed)) {
        lines.push(`- ${item.who}：${trimmed}`);
      }
      if (lines.length >= 6) break;
    }
    if (lines.length >= 6) break;
  }
  return lines.join("\n");
}

const hasReport = (text) =>
  /^\s*\d+[.、)]\s/m.test(text) || /^#{1,4}\s/m.test(text) || /^\s*[一二三四五六七八九十]+、/m.test(text);
const sentences = (text) => (text.match(/[。！？]/g) || []).length || 1;
const fileRefs = (text) => new Set((text.match(/[A-Za-z0-9_./-]+\.(?:md|json|js|mjs|yml|yaml|ts)/g) || []));

async function once(system, user) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  try {
    const res = await fetch(BASE + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        stream: true,
        max_tokens: MAX_TOKENS,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices && json.choices[0] && json.choices[0].delta;
          if (delta && delta.content) text += delta.content;
        } catch { /* 分片解析失败忽略 */ }
      }
    }
    return { text: text.trim(), ms: Date.now() - started };
  } catch (error) {
    return { error: error.name === "AbortError" ? "超时" : String(error.message).slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}

const speeches = await loadSpeeches();
if (speeches.length < 2) { console.error("真实发言不足"); process.exit(1); }
const priorFiles = fileRefs(transcriptOf(speeches));
const digest = consensusDigest(speeches);
console.log(`固定材料：${speeches.length} 条真实发言，共 ${transcriptOf(speeches).length} 字；共识摘要 ${digest.split("\n").length} 条\n`);

const recent = (count) => speeches.slice(-count);
const CELLS = {
  A: { label: "只有当前问题", build: () => "" },
  B: { label: "+ 最近 2 条", build: () => `讨论记录：\n${transcriptOf(recent(2))}` },
  C: { label: "+ 最近 6 条", build: () => `讨论记录：\n${transcriptOf(recent(6))}` },
  D: { label: "+ 最近 6 条 + 共识摘要", build: () => `已有共识（摘要）：\n${digest}\n\n讨论记录：\n${transcriptOf(recent(6))}` },
  // E 复刻 S1 的形态：结构化事实包 + 上文。用来验证「是不是事实包把输出撑长的」
  E: {
    label: "+ 6 条 + 事实包",
    build: () => `已核对的事实：\n${[
      "lib/runtime 下有 29 个 .js 模块；test 目录下有 29 个 *.test.mjs。",
      "package.json 的 version 是 0.106.0。",
      "仓库根 agent.md 第 59 行标题是「三、当前架构（v0.83）」。",
      "agent.md 第 130 行引用 docs/specs/muse-chat-runtime-v2.md；docs/adr/0001-discussion-room-modes.md 不存在。",
      "docs/specs 下有 41 份规格文件。",
      "scheduler.js 中成员发言写入不再做字数截断（const said = full）。",
      "memory-context.js 把记忆注册为运行时上下文与身份 section。",
    ].join("\n")}\n\n讨论记录：\n${transcriptOf(recent(6))}`,
  },
};

/** 只跑指定的一组（node bench/... E），便于单独复验。 */
const ONLY = process.argv[2] || "";

const system = speechIdentity({ member: MEMBER, others: "技术架构师、风险分析师", style: "review" });
const results = {};

for (const [key, cell] of Object.entries(CELLS)) {
  if (ONLY && key !== ONLY) continue;
  const extra = cell.build();
  const user = extra
    ? `用户的问题：${QUESTION}\n${ASK}\n\n${extra}`
    : `用户的问题：${QUESTION}\n${ASK}\n\n（没有补充材料）`;
  const rows = [];
  for (let index = 0; index < RUNS; index += 1) {
    const out = await once(system, user);
    if (out.error) { rows.push({ error: out.error }); continue; }
    const overlap = speeches.reduce((best, item) => Math.max(best, similarity(out.text, item.text)), 0);
    const files = fileRefs(out.text);
    const newFiles = [...files].filter((file) => !priorFiles.has(file)).length;
    const covered = BASELINE_FACTS.filter((fact) => fact.test(out.text)).length;
    rows.push({
      promptChars: user.length,
      chars: out.text.length,
      sentences: sentences(out.text),
      report: hasReport(out.text),
      overlap: Number(overlap.toFixed(3)),
      newFiles,
      covered,
      missed: BASELINE_FACTS.length - covered,
      text: out.text,
    });
  }
  const ok = rows.filter((row) => !row.error);
  const avg = (pick) => (ok.length === 0 ? 0 : Math.round(ok.reduce((sum, row) => sum + pick(row), 0) / ok.length));
  results[key] = { label: cell.label, digest, rows };
  console.log(
    `${key} ${cell.label.padEnd(18)} 输入 ${String(avg((r) => r.promptChars)).padStart(5)} 字 → ` +
    `输出 ${String(avg((r) => r.chars)).padStart(5)} 字 · 句 ${String(avg((r) => r.sentences)).padStart(2)} · ` +
    `报告式 ${ok.filter((r) => r.report).length}/${ok.length} · ` +
    `重复 ${(ok.reduce((s, r) => s + r.overlap, 0) / Math.max(1, ok.length)).toFixed(3)} · ` +
    `新文件 ${avg((r) => r.newFiles)} · 覆盖 ${avg((r) => r.covered)}/${BASELINE_FACTS.length} · 遗漏 ${avg((r) => r.missed)}`,
  );
}

writeFileSync("./tmp-muse-drill/context-budget-experiment.json", JSON.stringify({ digest, materials: speeches, results }, null, 2), "utf8");
console.log("\n详细结果与固定材料已写入 context-budget-experiment.json");
