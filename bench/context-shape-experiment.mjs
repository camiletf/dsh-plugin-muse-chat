/**
 * 上下文形态对照实验：档案 / 只有问题 / 只有最近两句
 *
 * 假设：模型输出"总结/报告"的形态，主因不是措辞，而是**我们给的是档案（dossier）**。
 * 只要上下文是一份材料，模型的自然反应就是总结这份材料。
 *
 * 固定：模型、身份（已含 T2 群聊立场）、用户问题、措辞
 * 变量：只改「上下文里给多少东西」
 *
 *   S1 档案：事实包（7 条）+ 前一位完整发言
 *   S2 只有问题：不给任何材料
 *   S3 最近两句：只给前一位发言的前两句
 *
 * 用法：MUSE_BENCH_API_KEY=xxx node bench/context-shape-experiment.mjs
 */
import { writeFileSync, readFileSync } from "node:fs";
import { speechIdentity } from "../lib/runtime/prompts.js";

const BASE = "https://api.example.com/v1";
const MODEL = "deepseek-flash";
const KEY = process.env.MUSE_BENCH_API_KEY;
if (!KEY) { console.error("缺少 MUSE_BENCH_API_KEY"); process.exit(1); }

const RUNS = 3;
const MAX_TOKENS = 8000;

const RISK = {
  name: "风险分析师", role: "反驳", persona: "唱反调",
  duty: "找出前面发言里站不住的地方", snapshot: { identity: "专注失败场景与边界条件", limits: ["不代替决策者拍板"] },
};

const QUESTION = "看一下项目架构，评估完整性";
const ASK = "请结合风险分析师的角色，针对当前讨论发表你的观点。优先回应其他成员尚未解决的问题，提出有价值的新发现或不同意见。不要将每次发言都写成完整评审报告。";

/** 中性事实包（与 t2-our-task 同一份）。 */
const FACTS = [
  "plugins/dsh-plugin-muse-chat/lib/runtime 下有 29 个 .js 模块；test 目录下有 29 个 *.test.mjs。",
  "package.json 的 version 是 0.106.0。",
  "仓库根的 agent.md 第 59 行标题是「三、当前架构（v0.83）」。",
  "agent.md 第 130 行引用 docs/specs/muse-chat-runtime-v2.md；插件目录下 docs/adr/0001-discussion-room-modes.md 不存在。",
  "仓库 docs/specs 下有 41 份规格文件。",
  "插件的 lib/runtime/scheduler.js 中，成员发言写入时不再做字数截断（const said = full）。",
  "插件的 lib/runtime/memory-context.js 把记忆注册为运行时上下文（muse:memory）与身份 section（muse:identity）。",
].join("\n");

/** 前一位的完整发言：用上一轮真实房间里的架构师输出。 */
const PRIOR_FULL = (() => {
  try {
    const json = JSON.parse(readFileSync("./tmp-muse-drill/t2-our-task.json", "utf8"));
    return json.architect.find((row) => !row.error).text;
  } catch {
    return "整体结构完整，文档明显落后于代码。agent.md 还停在 v0.83，package.json 已是 0.106.0。";
  }
})();

/** 只取前两句，模拟"最近两句"。 */
function firstSentences(text, count = 2) {
  const parts = text.split(/(?<=[。！？])/).filter((part) => part.trim());
  return parts.slice(0, count).join("").trim();
}

const SHAPES = {
  S1: { label: "档案（事实包 + 完整上文）", build: () => `已核对的事实：\n${FACTS}\n\n讨论记录：\n【技术架构师】${PRIOR_FULL}` },
  S2: { label: "只有问题（不给材料）", build: () => "" },
  S3: { label: "最近两句", build: () => `讨论记录：\n【技术架构师】${firstSentences(PRIOR_FULL, 2)}` },
};

const hasReport = (text) =>
  /^\s*\d+[.、)]\s/m.test(text) || /^#{1,4}\s/m.test(text) || /^\s*[一二三四五六七八九十]+、/m.test(text);
const sentences = (text) => (text.match(/[。！？]/g) || []).length || 1;
/** 诚实表态：承认信息不足、说要先查。 */
const admitsGap = (text) => /不知道|没有依据|无法判断|需要先查|得先看|没有数据|不确定/.test(text);
/** 点名接话：@某人 或直接提对方判断。 */
const addressesOther = (text) => /@|技术架构师|你(说|那|上面)/.test(text);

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

const system = speechIdentity({ member: RISK, others: "技术架构师", style: "review" });
const results = {};

for (const [key, shape] of Object.entries(SHAPES)) {
  const extra = shape.build();
  const user = extra
    ? `用户的问题：${QUESTION}\n${ASK}\n\n${extra}`
    : `用户的问题：${QUESTION}\n${ASK}\n\n（没有任何补充材料）`;
  const rows = [];
  for (let index = 0; index < RUNS; index += 1) {
    const out = await once(system, user);
    if (out.error) { rows.push({ error: out.error }); continue; }
    rows.push({
      promptChars: user.length,
      chars: out.text.length,
      sentences: sentences(out.text),
      report: hasReport(out.text),
      admitsGap: admitsGap(out.text),
      addressesOther: addressesOther(out.text),
      ms: out.ms,
      text: out.text,
    });
  }
  const ok = rows.filter((row) => !row.error);
  const avg = (pick) => (ok.length === 0 ? 0 : Math.round(ok.reduce((sum, row) => sum + pick(row), 0) / ok.length));
  results[key] = { label: shape.label, rows };
  console.log(
    `${key} ${shape.label}\n` +
    `   输入 ${avg((r) => r.promptChars)} 字 → 输出 ${avg((r) => r.chars)} 字 · 句数 ${avg((r) => r.sentences)} · ` +
    `报告式 ${ok.filter((r) => r.report).length}/${ok.length} · ` +
    `承认信息不足 ${ok.filter((r) => r.admitsGap).length}/${ok.length} · ` +
    `接话/点名 ${ok.filter((r) => r.addressesOther).length}/${ok.length}`,
  );
  console.log(`   开头：${(ok[0] ? ok[0].text.slice(0, 100) : "").replace(/\n/g, " ")}\n`);
}

writeFileSync("./tmp-muse-drill/context-shape-experiment.json", JSON.stringify(results, null, 2), "utf8");
console.log("详细结果已写入 context-shape-experiment.json");
