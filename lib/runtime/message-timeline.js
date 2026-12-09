/**
 * Muse 群聊 · 一轮发言的消息时间线（v1.5.1）
 *
 * 为什么需要：原来只取「本轮最后一条 assistant 消息」——
 *
 *   const said = answers.length > 0 ? assistantTextOf(answers[answers.length - 1].data) : null;
 *
 * 结果 agent 先写了一段分析、再补一句短总结时，**前面的全丢**。
 *
 * Meta Model API 的 Responses 协议里，assistant 消息带可选 `phase`：
 *   · `commentary`   中间内容（比如调用工具前的短前言）
 *   · 不带 phase     按 final answer 处理
 * 并明确要求「**不要只用“是不是数组最后一条”判断 final**」。
 *
 * 我们没有那个字段，所以在本地按**结构**推断：
 *   · final     = 本轮最后一条文本，且它之后没有工具事件
 *   · commentary = 其余文本（通常出现在工具调用之前）
 *
 * 注意这是**推断**，不是模型的声明。宁可保守：判不准时把内容留成 commentary，
 * 由调用方决定怎么用，绝不直接丢。
 */

/** 参与时间线的事件类型。 */
const TEXT_EVENT = "assistant/message";
const TOOL_EVENTS = new Set(["tool/call", "tool/result"]);

/**
 * 把一轮事件压成消息列表并分类。
 *
 * @param {Array<{type: string, data?: object}>} events 本轮（turn 起点之后）的事件
 * @param {(data: object) => (string|null)} textOf 从事件里取可见文本（已过滤 reasoning / 工具块）
 * @returns {{ messages: Array<{seq:number,text:string,final:boolean}>, finalText: string, commentary: string[] }}
 */
export function classifyTurnMessages(events, textOf) {
  const items = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event.type !== "string") continue;
    if (event.type === TEXT_EVENT) {
      // 取值函数来自上层（assistantTextOf），它抛错不该让整轮发言失败
      let text = null;
      if (typeof textOf === "function") {
        try {
          text = textOf(event.data);
        } catch {
          text = null;
        }
      }
      const trimmed = String(text || "").trim();
      // 只有工具调用的 assistant 消息没有文本块，这里自然被过滤掉
      if (trimmed) items.push({ kind: "text", text: trimmed });
      continue;
    }
    if (TOOL_EVENTS.has(event.type)) items.push({ kind: "tool" });
  }

  let lastText = -1;
  let lastTool = -1;
  items.forEach((item, index) => {
    if (item.kind === "text") lastText = index;
    else lastTool = index;
  });

  const messages = [];
  items.forEach((item, index) => {
    if (item.kind !== "text") return;
    // final 必须同时满足：是最后一条文本，且它之后没有工具事件
    const isFinal = index === lastText && index > lastTool;
    messages.push({ seq: messages.length, text: item.text, final: isFinal });
  });

  return {
    messages,
    finalText: messages.filter((item) => item.final).map((item) => item.text).join("\n\n"),
    commentary: messages.filter((item) => !item.final).map((item) => item.text),
  };
}

/**
 * 这一轮该当成「群里说的话」的文本。
 *
 * 正常情况就是 finalText；但模型有时以工具调用收尾（没有 final），
 * 这时退回最后一条文本——**不能因为分类判不出 final 就把内容丢掉**。
 */
export function speakableTextOf(classified) {
  if (!classified) return "";
  if (classified.finalText) return classified.finalText;
  const messages = Array.isArray(classified.messages) ? classified.messages : [];
  return messages.length > 0 ? messages[messages.length - 1].text : "";
}
