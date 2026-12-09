/**
 * 任务措辞对照实验：完整评审 vs 群聊交流
 *
 * 假设（来自上一轮 A/B/C 的发现）：同一任务下改约束词影响很小，
 * 真正主导输出形态的是**任务措辞本身**——「全面评审」会诱发逐项覆盖维度。
 *
 * 固定：模型、身份、transcript、工具发现（材料里给，不调工具）
 * 变量：只有用户这句话
 *
 * 两种任务措辞沿用用户给的版本（把角色名换成实际被试，其余一字不改）：
 *   T1 完整评审：全面评审，分析优势、不足、风险及优化建议
 *   T2 群聊交流：针对当前讨论发表观点，优先回应未解决问题，不要写成完整评审报告
 *
 * 用法：MUSE_BENCH_API_KEY=xxx node bench/task-framing-experiment.mjs <transcript.txt>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { similarity } from "../lib/runtime/convergence.js";
import { speechIdentity } from "../lib/runtime/prompts.js";

const BASE = "https://api.example.com/v1";
const MODEL = "deepseek-flash";
const KEY = process.env.MUSE_BENCH_API_KEY;
if (!KEY) {
  console.error("缺少 MUSE_BENCH_API_KEY");
  process.exit(1);
}

const RUNS = 3;
const MAX_TOKENS = 8000;

/** 被试：风险分析师（反驳）——在真实 transcript 里它属于「第二位发言」。 */
const MEMBER = {
  name: "风险分析师",
  role: "反驳",
  persona: "唱反调",
  duty: "找出前面发言里站不住的地方",
  snapshot: { identity: "专注失败场景与边界条件", limits: ["不代替决策者拍板"] },
};

const TASKS = {
  T1: {
    label: "完整评审任务",
    question: "请作为风险分析师，全面评审当前系统的架构设计，分析优势、不足、风险及优化建议。",
  },
  T2: {
    label: "群聊交流任务",
    question: "请结合风险分析师的角色，针对当前讨论发表你的观点。优先回应其他成员尚未解决的问题，提出有价值的新发现或不同意见。不要将每次发言都写成完整评审报告。",
  },
};

const transcriptPath = process.argv[2];
if (!transcriptPath) {
  console.error("用法：node bench/task-framing-experiment.mjs <transcript.txt>");
  process.exit(1);
}
const TRANSCRIPT = readFileSync(transcriptPath, "utf8").replace(/^\uFEFF/, "").trim();

const PRIOR_FILES = new Set((TRANSCRIPT.match(/[A-Za-z0-9_./-]+\.(?:md|json|js|mjs|yml|yaml|ts)/g) || []));

function priorSpeeches(text) {
  const parts = [];
  const re = /【([^】]+)】([\s\S]*?)(?=【[^】]+】|$)/g;
  let match = re.exec(text);
  while (match) {
    parts.push({ who: match[1], text: match[2].trim() });
    match = re.exec(text);
  }
  return parts;
}
const PRIOR = priorSpeeches(TRANSCRIPT);

/** 报告式结构：编号列表 / markdown 标题 / 中文序号 / 分点。 */
function hasReportStructure(text) {
  return /^\s*\d+[.、)]\s/m.test(text)
    || /^#{1,4}\s/m.test(text)
    || /^\s*[一二三四五六七八九十]+、/m.test(text)
    || /^\s*[-*]\s/m.test(text);
}

/** 「全面评审」的四个维度覆盖情况：优势 / 不足 / 风险 / 建议。 */
function dimensionCoverage(text) {
  const dims = [
    ["优势", /优势|优点|长处|做得好的|好处/],
    ["不足", /不足|缺陷|问题|短板|欠缺/],
    ["风险", /风险|隐患|会坏|失败/],
    ["建议", /建议|优化|改进|应当|需要补/],
  ];
  return dims.filter(([, re]) => re.test(text)).map(([name]) => name);
}

const sentenceCount = (text) => (text.match(/[。！？]/g) || []).length || 1;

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

const system = speechIdentity({ member: MEMBER, others: "技术架构师", style: "review" });
const results = {};

for (const [key, task] of Object.entries(TASKS)) {
  const user = `用户的问题：${task.question}\n\n讨论记录：\n${TRANSCRIPT}`;
  const rows = [];
  for (let index = 0; index < RUNS; index += 1) {
    const out = await once(system, user);
    if (out.error) { rows.push({ error: out.error }); continue; }
    const overlap = PRIOR.reduce((best, item) => Math.max(best, similarity(out.text, item.text)), 0);
    const files = new Set((out.text.match(/[A-Za-z0-9_./-]+\.(?:md|json|js|mjs|yml|yaml|ts)/g) || []));
    rows.push({
      chars: out.text.length,
      sentences: sentenceCount(out.text),
      report: hasReportStructure(out.text),
      overlap: Number(overlap.toFixed(3)),
      newFiles: [...files].filter((file) => !PRIOR_FILES.has(file)).length,
      dims: dimensionCoverage(out.text),
      ms: out.ms,
      text: out.text,
    });
  }
  results[key] = { label: task.label, question: task.question, rows };

  const ok = rows.filter((row) => !row.error);
  const avg = (pick) => (ok.length === 0 ? 0 : Math.round(ok.reduce((sum, row) => sum + pick(row), 0) / ok.length));
  console.log(
    `${key} ${task.label}\n` +
    `   字数 ${avg((r) => r.chars)} · 句数 ${avg((r) => r.sentences)} · ` +
    `报告式 ${ok.filter((r) => r.report).length}/${ok.length} · ` +
    `维度覆盖 ${(ok.reduce((s, r) => s + r.dims.length, 0) / Math.max(1, ok.length)).toFixed(1)}/4 · ` +
    `与已有发言最大重合 ${(ok.reduce((s, r) => s + r.overlap, 0) / Math.max(1, ok.length)).toFixed(3)} · ` +
    `新文件 ${avg((r) => r.newFiles)}`,
  );
  console.log(`   维度：${ok.map((r) => r.dims.join("+") || "(无)").join(" | ")}`);
  console.log(`   开头：${(ok[0] ? ok[0].text.slice(0, 80) : "").replace(/\n/g, " ")}\n`);
}

writeFileSync(
  "./tmp-muse-drill/task-framing-experiment.json",
  JSON.stringify(results, null, 2),
  "utf8",
);
console.log("详细结果已写入 task-framing-experiment.json");
