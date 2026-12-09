import test from "node:test";
import assert from "node:assert/strict";
import { DIFF_LIMITS, lineDiff, linesOf, newFileDiff, summarizeDiff } from "../lib/runtime/diff.js";

test("分行：空串与末尾换行都不产生空行", () => {
  assert.deepEqual(linesOf(""), []);
  assert.deepEqual(linesOf(null), []);
  assert.deepEqual(linesOf("a\nb\n"), ["a", "b"]);
  assert.deepEqual(linesOf("a\n\nb"), ["a", "", "b"]);
});

test("分行：CRLF 不制造噪声", () => {
  assert.deepEqual(linesOf("a\r\nb\r\n"), ["a", "b"]);
});

test("diff：完全一致 → 0 增 0 删", () => {
  const d = lineDiff("a\nb\n", "a\nb\n");
  assert.equal(d.added, 0);
  assert.equal(d.removed, 0);
  assert.equal(d.rows.length, 2);
  assert.ok(d.rows.every((row) => row.type === "same"));
});

test("diff：只加一行", () => {
  const d = lineDiff("a\nb\n", "a\nx\nb\n");
  assert.equal(d.added, 1);
  assert.equal(d.removed, 0);
  assert.equal(d.rows.find((row) => row.type === "add").text, "x");
  assert.equal(summarizeDiff(d), "新增 1 行");
});

test("diff：只删一行", () => {
  const d = lineDiff("a\nx\nb\n", "a\nb\n");
  assert.equal(d.added, 0);
  assert.equal(d.removed, 1);
  assert.equal(summarizeDiff(d), "删除 1 行");
});

test("diff：改一行 = 一删一加，行号各自对", () => {
  const d = lineDiff("a\nold\nc\n", "a\nnew\nc\n");
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
  assert.equal(summarizeDiff(d), "+1 −1");
  const del = d.rows.find((row) => row.type === "del");
  const add = d.rows.find((row) => row.type === "add");
  assert.equal(del.text, "old");
  assert.equal(del.oldNo, 2);
  assert.equal(add.text, "new");
  assert.equal(add.newNo, 2);
});

test("diff：新建文件全是新增，行号连续", () => {
  const d = newFileDiff("a\nb\nc\n");
  assert.equal(d.added, 3);
  assert.equal(d.removed, 0);
  assert.deepEqual(d.rows.map((row) => row.newNo), [1, 2, 3]);
});

test("diff：空新增/空删除的摘要要说人话", () => {
  assert.equal(summarizeDiff(null), "无可比对的内容");
  assert.equal(summarizeDiff({ added: 0, removed: 0 }), "内容没有变化");
});

test("diff：超大文件截断而不是卡死", () => {
  const big = Array.from({ length: DIFF_LIMITS.maxLinesPerSide + 50 }, (_, i) => "line " + i).join("\n");
  const d = lineDiff(big, big + "\nextra");
  assert.equal(d.truncated, true, "超过上限要标截断");
  assert.ok(d.rows.length <= DIFF_LIMITS.maxRows * 2);
});

test("diff：同样的输入永远同样的输出", () => {
  const a = lineDiff("a\nb\nc\n", "a\nB\nc\n");
  const b = lineDiff("a\nb\nc\n", "a\nB\nc\n");
  assert.deepEqual(a, b);
});
