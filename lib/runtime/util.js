/**
 * Muse 群聊 · 纯工具函数（不依赖 ctx，也不改房间状态）
 *
 * 这些函数是 P1 拆分里最先稳定的一层：解析、截断、引用抽取、事件读取。
 */

import { CALL_TIMEOUT_MS } from "./contracts.js";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 一条消息的业务事实源：Agent 的原始发言。
 *
 * message.text 是给 UI 气泡用的预览（可能被截断并补省略号），
 * 业务层（投影 / 总结 / 结论 / 引用核对）一律只能通过这里取内容，
 * 否则会出现「Agent 说了完整的话，系统却拿另一段话来理解和核对」。
 *
 * 用 ?? 而不是 ||：空字符串是合法的「没有内容」，不该被当成缺失而回退到预览。
 */
export const bodyOf = (message) => message?.fullText ?? message?.text ?? "";

/** 宽松 JSON：模型经常裹代码块或加解释，只取第一个 { 到最后一个 }。 */
/**
 * 把字符串字面量里的裸控制字符转义掉。
 *
 * 为什么要这一步：模型写长 content 时会直接换行（
 * "content": "第一行
 * 第二行"
 * ），这在 JSON 里是非法的，JSON.parse 直接抛错。
 * 实测记忆任务因此整批失败（输出 4620 字、finish=stop、却解析不出对象）。
 */
export function escapeControlCharsInStrings(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === "\\") { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

export function parseJsonLoose(value) {
  if (typeof value !== "string") return null;
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const body = value.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch (error) {
    // 第二次尝试：修掉字符串里的裸换行/制表符再说
    try {
      return JSON.parse(escapeControlCharsInStrings(body));
    } catch (again) {
      return null;
    }
  }
}

/** 有的模型不肯吐 JSON：一行一条的纯文本也认。 */
export function parseVerifyText(value) {
  const text = String(value || "");
  if (!text.trim()) return null;
  const items = [];
  for (const line of text.split(/\n+/)) {
    const hit = /^\s*(\d+)\s*[:：.\-、]\s*(true|false|是|否|支持|不支持)/i.exec(line);
    if (!hit) continue;
    items.push({
      index: Number(hit[1]),
      supported: /^(true|是|支持)$/i.test(hit[2]),
      quote: line.slice(hit[0].length).replace(/^[\s\-—:：,，]+/, "").slice(0, 60),
    });
  }
  const answerHit = /(?:answer|结论)\s*[:：]\s*(true|false|是|否)/i.exec(text);
  if (items.length === 0 && !answerHit) return null;
  return { answer: answerHit ? /^(true|是)$/i.test(answerHit[1]) : undefined, items };
}

export function asRows(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object")
    .map((item) => ({ text: String(item.text ?? ""), by: String(item.by ?? "") }))
    .filter((item) => item.text.length > 0);
}

/** 已经内联过的标记，避免同一次调用被重复拼两遍。 */
const INLINE_SEPARATOR = "\n\n---\n\n";

/**
 * 把 `system` 提示词同时写进第一条 user 消息。
 *
 * 真机实测（2026-12-01，gateway 网关 / openai-completions）：pi-ai 对**推理模型**会把
 * system prompt 发成 `developer` 角色，而这个网关在 `reasoning_effort=low` 时会
 * **整段丢弃** developer 消息——系统提示词等于没发。同一个暗号指令的实测矩阵：
 *
 *   effort=none  role=system 遵守 ✅ / role=developer 遵守 ✅
 *   effort=low   role=system 遵守 ✅ / role=developer 忽略 ❌
 *
 * 适配器层已用 `compat.supportsDeveloperRole: false` 修正（走 system 角色），
 * 这里再兜一层：只要指令同时出现在 **user 消息**里，无论适配器把它改成哪个角色都不会丢。
 *
 * 这一层是唯一入口（`openStream`），所以不用在记忆/立场/关系/结论/校验五个模块分别打补丁。
 */
export function withInlineSystem(options = {}) {
  const system = String(options.system || "");
  if (!system.trim()) return options;
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const userIndex = messages.findIndex((message) => message && message.role === "user");
  if (userIndex < 0) return options;
  const target = messages[userIndex];
  const blocks = Array.isArray(target.content) ? target.content : [];
  const textIndex = blocks.findIndex((block) => block && block.type === "text");
  if (textIndex < 0) return options;
  const original = String(blocks[textIndex].text || "");
  // 幂等：已经以同样方式内联过就原样返回
  if (original.startsWith(system + INLINE_SEPARATOR)) return options;
  const nextBlocks = blocks.slice();
  nextBlocks[textIndex] = { ...blocks[textIndex], text: `${system}${INLINE_SEPARATOR}${original}` };
  const nextMessages = messages.slice();
  nextMessages[userIndex] = { ...target, content: nextBlocks };
  return { ...options, messages: nextMessages };
}

/** 带超时的流式调用：超时 abort，调用方按失败处理。 */
export async function openStream(llm, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    // 外部 signal（Dreaming 取消）与内部超时合并；没有 AbortSignal.any 时退回内部超时
    const external = options && options.signal;
    const signal = external && typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function"
      ? AbortSignal.any([controller.signal, external])
      : controller.signal;
    // 指令同时进 user 消息：不依赖适配器把 system 映射成哪个角色
    return { stream: llm.stream({ ...withInlineSystem(options), signal }), controller, timer };
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

/** 收集一次流式调用的文本（调用方负责 clearTimeout）。 */
export async function collectText(opened) {
  let out = "";
  try {
    for await (const chunk of opened.stream) {
      if (chunk && chunk.type === "text-delta" && chunk.text) out += chunk.text;
    }
  } finally {
    clearTimeout(opened.timer);
  }
  return out;
}

/** 会话快照 → 事件数组（eventsSnapshot 可能是函数、数组或 { events }）。 */
export function eventsOf(entry) {
  if (!entry) return null;
  let snapshot;
  try {
    snapshot = typeof entry.eventsSnapshot === "function" ? entry.eventsSnapshot() : entry.eventsSnapshot;
  } catch (error) {
    return null;
  }
  if (Array.isArray(snapshot)) return snapshot;
  if (snapshot && Array.isArray(snapshot.events)) return snapshot.events;
  return null;
}

/** 从 assistant/message 的 data 里拼出纯文本。 */
export function assistantTextOf(data) {
  try {
    const message = data && data.message ? data.message : data;
    const content = message && Array.isArray(message.content) ? message.content : [];
    return content
      .filter((block) => block && block.type === "text")
      .map((block) => String(block.text || ""))
      .join("\n")
      .trim() || null;
  } catch (error) {
    return null;
  }
}

/* --------------------------------------------------------------- 引用抽取 */

const REF_PATTERN = /([A-Za-z0-9_./-]+\.(?:md|markdown|txt|json|ya?ml|toml|ts|tsx|js|mjs|cjs|jsx|py|sh|go|rs|java|sql|css|html)|§[A-Za-z\u4e00-\u9fa5]{1,3}\d*|第\s*\d+\s*行|\bD\d\b|\bm\d+(?:\.\d+)?\b)/g;
export const REF_FILE = /\.(?:md|markdown|txt|json|ya?ml|toml|ts|tsx|js|mjs|cjs|jsx|py|sh|go|rs|java|sql|css|html)$/i;

/** 从一段话里抠引用：反引号里的优先（`技术3.0.md` 这种中文名不会被截成 3.0.md）。 */
/**
 * 归一化：去标点空白、转小写。相似度与分词都按这个口径比。
 */
export function normalizeText(text) {
  return String(text || "").toLowerCase().replace(/[\s，。！？、；：""''（）《》…,.!?;:\-@#*`[\]()]/g, "");
}

/**
 * 字符二元组（bigram）的 Jaccard 相似度。
 *
 * 为什么不用编辑距离：中文短句里「整份重写」和「全量重写」编辑距离很近但共享信息少；
 * bigram 共享「重写」，更贴近「说的是不是一回事」。
 * 为什么不上 embedding：需要外部模型与向量库，属于后续项（见 spec v1.1）。
 */
export function bigramJaccard(left, right) {
  const grams = (text) => {
    const value = normalizeText(text);
    const out = new Set();
    for (let index = 0; index + 2 <= value.length; index += 1) out.add(value.slice(index, index + 2));
    // 单字符文本退化为字符本身，避免永远为 0
    if (value.length === 1) out.add(value);
    return out;
  };
  const a = grams(left);
  const b = grams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / (a.size + b.size - shared);
}

export function extractRefs(text) {
  const out = [];
  const push = (token) => {
    const clean = String(token || "").trim();
    if (!clean || clean.length > 60 || out.includes(clean)) return;
    out.push(clean);
  };
  const source = String(text || "");
  // 反引号里的内容单独认，认完从正文里挖掉：否则 `技术3.0.md` 会被 ASCII 规则再抓成 3.0.md
  const stripped = source.replace(/`([^`\n]{1,60})`/g, (whole, inner) => {
    const token = String(inner).trim();
    if (REF_FILE.test(token) || /^§|^第\s*\d+\s*行$|^D\d$|^m\d+(\.\d+)?$/.test(token)) push(token);
    return " ".repeat(whole.length);
  });
  for (const hit of stripped.matchAll(REF_PATTERN)) {
    const token = hit[1];
    // 中文文件名只认反引号里的，避免把「看下技术3.0.md」整段吞进来
    if (/[\u4e00-\u9fa5]/.test(token)) continue;
    push(token);
  }
  return out;
}

/* 寒暄识别已随 Social 一起删除：寒暄就是普通消息，由 agent 自己判断怎么回应。 */
