/**
 * 表达约束对照实验（A / B / C）
 *
 * 目的：只改「提示词约束」，其他全部固定，看三个问题：
 *   A 基线：无字数指标，仅自然表达
 *   B 群聊交流：要求像群里接话、不写完整报告
 *   C 增量讨论：只补充新观点、不重复已有内容
 *
 * 为什么直连网关而不是跑真实房间：
 *   房间里每轮的 transcript、工具执行结果、模型采样都会变——那就不是对照实验了。
 *   这里把 transcript 和「工具发现」都写进固定材料，模型不调用工具，
 *   于是**唯一变量只剩提示词**。
 *
 * 用法：MUSE_BENCH_API_KEY=xxx node bench/expression-experiment.mjs <transcript.txt>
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
const MAX_TOKENS = 6000;

/** 被试：风险分析师（反驳）。身份与 A/B/C 无关，三个版本完全相同。 */
const MEMBER = {
  name: "风险分析师",
  role: "反驳",
  persona: "唱反调",
  duty: "找出前面发言里站不住的地方",
  snapshot: { identity: "专注失败场景与边界条件", limits: ["不代替决策者拍板"] },
};

const QUESTION = "看一下项目架构，评估完整性";

const transcriptPath = process.argv[2];
if (!transcriptPath) {
  console.error("用法：node bench/expression-experiment.mjs <transcript.txt>");
  process.exit(1);
}
const TRANSCRIPT = readFileSync(transcriptPath, "utf8").replace(/^\uFEFF/, "").trim();

/** 三个版本：只在系统提示词末尾追加不同的约束段。 */
const VARIANTS = {
  A: { label: "基线：无字数指标，仅自然表达", extra: "" },
  B: {
    label: "群聊交流：像群里接话，不写完整报告",
    extra: [
      "【这一轮的表达方式】",
      "你是在群里接话，不是提交评审文档。",
      "不要写完整报告：不要用编号章节、「一、二、三」、小标题或分点罗列。",
      "像发消息一样把要说的说出来，该长就长，但保持「在说话」而不是「在写文档」。",
    ].join("\n"),
  },
  C: {
    label: "增量讨论：只补充新观点，不重复已有内容",
    extra: [
      "【这一轮的表达方式】",
      "只补充前面发言里**还没有**的新观点、新证据、新风险。",
      "已经被充分表达过的内容一律不要重复——重复等于没说话。",
      "如果确实没有新东西可说，就明说没有新发现，不要为了发言而重述。",
    ].join("\n"),
  },
};

/** 把讨论记录按发言者切开，便于算「和谁重复」。 */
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
const PRIOR_FILES = new Set((TRANSCRIPT.match(/[A-Za-z0-9_./-]+\.(?:md|json|js|mjs|yml|yaml|ts)/g) || []));

/** 报告式结构：编号列表 / markdown 标题 / 中文序号。 */
function hasReportStructure(text) {
  return /^\s*\d+[.、)]\s/m.test(text)
    || /^#{1,4}\s/m.test(text)
    || /^\s*[一二三四五六七八九十]+、/m.test(text)
    || /^\s*[-*]\s/m.test(text);
}

function sentenceCount(text) {
  return (text.match(/[。！？]/g) || []).length || 1;
}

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
        } catch { /* 忽略解析失败的分片 */ }
      }
    }
    return { text: text.trim(), ms: Date.now() - started };
  } catch (error) {
    return { error: error.name === "AbortError" ? "超时" : String(error.message).slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}

const baseSystem = speechIdentity({ member: MEMBER, others: "技术架构师", style: "review" });
const userMessage = `用户的问题：${QUESTION}\n\n讨论记录：\n${TRANSCRIPT}`;

const results = {};
for (const [key, variant] of Object.entries(VARIANTS)) {
  const system = variant.extra ? `${baseSystem}\n\n${variant.extra}` : baseSystem;
  const rows = [];
  for (let index = 0; index < RUNS; index += 1) {
    const out = await once(system, userMessage);
    if (out.error) {
      rows.push({ error: out.error });
      continue;
    }
    const longest = PRIOR.reduce(
      (best, item) => Math.max(best, similarity(out.text, item.text)),
      0,
    );
    const files = new Set((out.text.match(/[A-Za-z0-9_./-]+\.(?:md|json|js|mjs|yml|yaml|ts)/g) || []));
    const newFiles = [...files].filter((file) => !PRIOR_FILES.has(file)).length;
    rows.push({
      chars: out.text.length,
      sentences: sentenceCount(out.text),
      report: hasReportStructure(out.text),
      overlap: Number(longest.toFixed(3)),
      newFiles,
      ms: out.ms,
      text: out.text,
    });
  }
  results[key] = { label: variant.label, rows };
  const ok = rows.filter((row) => !row.error);
  const avg = (pick) => (ok.length === 0 ? 0 : Math.round(ok.reduce((sum, row) => sum + pick(row), 0) / ok.length));
  console.log(
    `${key} ${variant.label}\n` +
    `   字数 ${avg((r) => r.chars)} · 句数 ${avg((r) => r.sentences)} · ` +
    `报告式 ${ok.filter((r) => r.report).length}/${ok.length} · ` +
    `与已有发言最大重合 ${(ok.reduce((s, r) => s + r.overlap, 0) / Math.max(1, ok.length)).toFixed(3)} · ` +
    `新文件 ${avg((r) => r.newFiles)}`,
  );
}

writeFileSync(
  "./tmp-muse-drill/expression-experiment.json",
  JSON.stringify(results, null, 2),
  "utf8",
);
console.log("\n详细结果已写入 expression-experiment.json");
