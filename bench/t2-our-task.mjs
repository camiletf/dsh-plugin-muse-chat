/**
 * T2（群聊交流）措辞 × 我们的真实任务
 *
 * 问题：用「群聊交流」措辞跑「看一下项目架构，评估完整性」，技术架构师和风险分析师各会输出多少字？
 *
 * 控制变量：
 *   · 同一模型 deepseek-flash、同一参数
 *   · 同一份材料（用户问题 + 已核对的事实，事实从仓库实测得到，不含结论）
 *   · 风险分析师额外带「技术架构师」的第一条发言作为讨论记录
 *   · 都不调用工具（工具发现已在材料里）
 *
 * 唯一变量：角色身份 + 是否有上文。
 */
import { writeFileSync } from "node:fs";
import { speechIdentity } from "../lib/runtime/prompts.js";

const BASE = "https://api.example.com/v1";
const MODEL = "deepseek-flash";
const KEY = process.env.MUSE_BENCH_API_KEY;
if (!KEY) { console.error("缺少 MUSE_BENCH_API_KEY"); process.exit(1); }

const RUNS = 3;
const MAX_TOKENS = 8000;

const QUESTION = "看一下项目架构，评估完整性";

/** 中性事实包：从仓库实测得到，只有数据没有结论。 */
const FACTS = [
  "plugins/dsh-plugin-muse-chat/lib/runtime 下有 29 个 .js 模块；test 目录下有 29 个 *.test.mjs。",
  "package.json 的 version 是 0.105.0。",
  "仓库根的 agent.md 第 59 行标题是「三、当前架构（v0.83）」。",
  "agent.md 第 130 行引用 docs/specs/muse-chat-runtime-v2.md；插件目录下 docs/adr/0001-discussion-room-modes.md 不存在。",
  "仓库 docs/specs 下有 41 份规格文件。",
  "插件的 lib/runtime/scheduler.js 中，成员发言写入时不再做字数截断（const said = full）。",
  "插件的 lib/runtime/memory-context.js 把记忆注册为运行时上下文（muse:memory）与身份 section（muse:identity）。",
].join("\n");

const ARCHITECT = {
  name: "技术架构师", role: "主张", persona: "直接给判断",
  duty: "给出方案与代价", snapshot: { identity: "擅长系统架构与工程可行性", limits: [] },
};
const RISK = {
  name: "风险分析师", role: "反驳", persona: "唱反调",
  duty: "找出前面发言里站不住的地方", snapshot: { identity: "专注失败场景与边界条件", limits: ["不代替决策者拍板"] },
};

/** T2 措辞（把角色名替换成实际被试，其余一字不改）。 */
const t2 = (name) =>
  `请结合${name}的角色，针对当前讨论发表你的观点。优先回应其他成员尚未解决的问题，提出有价值的新发现或不同意见。不要将每次发言都写成完整评审报告。`;

const material = (question, transcript) =>
  `用户的问题：${question}\n\n已核对的事实：\n${FACTS}${transcript ? `\n\n讨论记录：\n${transcript}` : ""}`;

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
        } catch { /* 忽略分片解析失败 */ }
      }
    }
    return { text: text.trim(), ms: Date.now() - started };
  } catch (error) {
    return { error: error.name === "AbortError" ? "超时" : String(error.message).slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}

const hasReport = (text) =>
  /^\s*\d+[.、)]\s/m.test(text) || /^#{1,4}\s/m.test(text) || /^\s*[一二三四五六七八九十]+、/m.test(text);
const sentences = (text) => (text.match(/[。！？]/g) || []).length || 1;

const out = {};

/* ---------- ① 技术架构师（第一位发言，无上文） ---------- */
{
  const system = speechIdentity({ member: ARCHITECT, others: "风险分析师", style: "review" });
  const user = material(`${QUESTION}\n${t2(ARCHITECT.name)}`, "");
  const rows = [];
  for (let index = 0; index < RUNS; index += 1) {
    const result = await once(system, user);
    if (result.error) { rows.push({ error: result.error }); continue; }
    rows.push({
      chars: result.text.length, sentences: sentences(result.text),
      report: hasReport(result.text), ms: result.ms, text: result.text,
    });
  }
  out.architect = rows;
  const ok = rows.filter((row) => !row.error);
  console.log(`技术架构师（${ok.length}/${RUNS} 成功）：${ok.map((r) => r.chars + " 字").join(", ")}`);
}

/* ---------- ② 风险分析师（带架构师第一条发言当上文） ---------- */
{
  const priorText = out.architect.find((row) => !row.error)?.text || "";
  const system = speechIdentity({ member: RISK, others: "技术架构师", style: "review" });
  const user = material(`${QUESTION}\n${t2(RISK.name)}`, `【技术架构师】${priorText}`);
  const rows = [];
  for (let index = 0; index < RUNS; index += 1) {
    const result = await once(system, user);
    if (result.error) { rows.push({ error: result.error }); continue; }
    rows.push({
      chars: result.text.length, sentences: sentences(result.text),
      report: hasReport(result.text), ms: result.ms, text: result.text,
    });
  }
  out.risk = rows;
  out.priorChars = priorText.length;
  const ok = rows.filter((row) => !row.error);
  console.log(`风险分析师（${ok.length}/${RUNS} 成功，上文 ${priorText.length} 字）：${ok.map((r) => r.chars + " 字").join(", ")}`);
}

writeFileSync("./tmp-muse-drill/t2-our-task.json", JSON.stringify(out, null, 2), "utf8");

for (const [key, label] of [["architect", "技术架构师"], ["risk", "风险分析师"]]) {
  const ok = out[key].filter((row) => !row.error);
  const chars = ok.map((r) => r.chars);
  const avg = Math.round(chars.reduce((sum, n) => sum + n, 0) / Math.max(1, chars.length));
  console.log(`\n${label}：均值 ${avg} 字 · 范围 ${Math.min(...chars)}~${Math.max(...chars)} · 句数均值 ${Math.round(ok.reduce((s, r) => s + r.sentences, 0) / ok.length)} · 报告式 ${ok.filter((r) => r.report).length}/${ok.length}`);
  console.log(`  开头：${ok[0].text.slice(0, 90).replace(/\n/g, " ")}`);
}
