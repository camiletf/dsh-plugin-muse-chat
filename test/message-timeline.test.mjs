import test from "node:test";
import assert from "node:assert/strict";

import { classifyTurnMessages, speakableTextOf } from "../lib/runtime/message-timeline.js";

/* v1.5.1 · commentary / final 分类
 *
 * 依据 Meta Model API Responses 的 phase 语义：
 *   · commentary   中间内容
 *   · 不带 phase   按 final answer 处理
 *   · 官方明确「不要只用“是不是数组最后一条”判断 final」
 * 我们没有 phase 字段，按结构推断；判不出来也绝不丢内容。 */

const text = (value) => ({ type: "assistant/message", data: { message: { content: [{ type: "text", text: value }] } } });
const toolCall = { type: "tool/call", data: { name: "read_file" } };
const toolResult = { type: "tool/result", data: { message: { content: [{ type: "text", text: "file body" }] } } };

/** 模拟 assistantTextOf：只取 text 块。 */
const textOf = (data) => {
  const content = data && data.message && Array.isArray(data.message.content) ? data.message.content : [];
  return content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim() || null;
};

test("没有工具调用、只有一条文本 → 它是 final", () => {
  const out = classifyTurnMessages([text("我看了目录，没有代码。")], textOf);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].final, true);
  assert.equal(out.finalText, "我看了目录，没有代码。");
  assert.deepEqual(out.commentary, []);
});

test("没有工具、多条文本 → 只有最后一条是 final，前面的是 commentary（不再被丢弃）", () => {
  const out = classifyTurnMessages([
    text("先看目录结构。"),
    text("再看规格文档。"),
    text("结论：这是规格库，不是代码库。"),
  ], textOf);
  assert.equal(out.messages.length, 3);
  assert.deepEqual(out.messages.map((m) => m.final), [false, false, true]);
  assert.equal(out.finalText, "结论：这是规格库，不是代码库。");
  assert.deepEqual(out.commentary, ["先看目录结构。", "再看规格文档。"], "中间那条必须保留");
});

test("文本 → 工具 → 文本：工具前的是 commentary，工具后的才是 final", () => {
  const out = classifyTurnMessages([
    text("我先读一下 README。"),
    toolCall,
    toolResult,
    text("README 说这是规格库。"),
  ], textOf);
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0].final, false);
  assert.equal(out.messages[1].final, true);
  assert.deepEqual(out.commentary, ["我先读一下 README。"]);
});

test("模型以工具调用收尾（没有 final）→ 全部判为 commentary，但内容仍能取出", () => {
  const out = classifyTurnMessages([
    text("我去查一下规格。"),
    toolCall,
    toolResult,
  ], textOf);
  assert.equal(out.finalText, "", "没有 finalText");
  assert.deepEqual(out.commentary, ["我去查一下规格。"]);
  assert.equal(speakableTextOf(out), "我去查一下规格。", "但发言不能因此变空");
});

test("多条工具交错：只有最后一段文本是 final", () => {
  const out = classifyTurnMessages([
    text("A"),
    toolCall, toolResult,
    text("B"),
    toolCall, toolResult,
    text("C"),
  ], textOf);
  assert.deepEqual(out.messages.map((m) => m.final), [false, false, true]);
  assert.deepEqual(out.commentary, ["A", "B"]);
});

test("空白文本不算消息（只有工具调用的 assistant 消息要被过滤）", () => {
  const out = classifyTurnMessages([
    text("   "),
    text(""),
    toolCall,
    text("真正的回答"),
  ], textOf);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].text, "真正的回答");
  assert.equal(out.messages[0].final, true);
});

test("只有工具事件 → 没有消息", () => {
  const out = classifyTurnMessages([toolCall, toolResult], textOf);
  assert.equal(out.messages.length, 0);
  assert.equal(out.finalText, "");
  assert.equal(speakableTextOf(out), "");
});

test("空输入 / 非数组 不崩", () => {
  for (const input of [[], null, undefined, "nope"]) {
    const out = classifyTurnMessages(input, textOf);
    assert.equal(out.messages.length, 0);
    assert.equal(speakableTextOf(out), "");
  }
});

test("seq 从 0 起连续编号（时间线语义）", () => {
  const out = classifyTurnMessages([text("A"), toolCall, text("B"), text("C")], textOf);
  assert.deepEqual(out.messages.map((m) => m.seq), [0, 1, 2]);
  assert.deepEqual(out.messages.map((m) => m.final), [false, false, true], "C 之后没有工具，是 final");
});

test("不认识的事件类型被忽略", () => {
  const out = classifyTurnMessages([
    { type: "step/start", data: {} },
    text("回答"),
    { type: "turn/end", data: { reason: { kind: "stop" } } },
  ], textOf);
  assert.equal(out.messages.length, 1);
  assert.equal(out.finalText, "回答");
});

test("textOf 抛错时按「没有文本」处理，不中断整轮", () => {
  const out = classifyTurnMessages(
    [text("x"), toolCall, text("y")],
    () => { throw new Error("boom"); },
  );
  assert.equal(out.messages.length, 0, "取不到文本就当这轮没有文本消息");
  assert.equal(speakableTextOf(out), "");
});
