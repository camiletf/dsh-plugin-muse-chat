import test from "node:test";
import assert from "node:assert/strict";

import { parseJsonLoose, escapeControlCharsInStrings } from "../lib/runtime/util.js";

/* v1.9.1 · 真机回归：模型输出里带裸换行，整批记忆失败
 *
 * 现场：记忆任务输出 4620 字、finish=stop、却报「输出不是 JSON」。
 * 原因是 content 里写了多行文本，字符串内的真实换行在 JSON 里非法。
 * 这种修复比让模型改写法可靠——它每次都可能再犯。 */

test("字符串里的裸换行会被修好", () => {
  const bad = '{"a":"第一行\n第二行"}';
  assert.throws(() => JSON.parse(bad), "原样确实非法");
  assert.deepEqual(parseJsonLoose(bad), { a: "第一行\n第二行" });
});

test("制表符和回车同样处理", () => {
  const bad = '{"a":"前\t中\r后"}';
  assert.deepEqual(parseJsonLoose(bad), { a: "前\t中\r后" });
});

test("已经合法的 JSON 不会被改坏", () => {
  assert.deepEqual(parseJsonLoose('{"a":"已经\\n转义过"}'), { a: "已经\n转义过" });
  assert.deepEqual(parseJsonLoose('前缀 {"x":1} 后缀'), { x: 1 });
});

test("转义字符本身不被重复转义", () => {
  const text = '{"a":"路径 C:\\\\dir"}';
  assert.equal(JSON.parse(escapeControlCharsInStrings(text)).a, "路径 C:\\dir");
});

test("嵌套对象里的换行也能修", () => {
  const bad = '{"issues":[{"id":"i1"}],"memories":[{"content":"第一行\n第二行","x":1}]}';
  const out = parseJsonLoose(bad);
  assert.equal(out.memories[0].content, "第一行\n第二行");
  assert.equal(out.issues[0].id, "i1");
});

test("彻底不是 JSON 时仍然返回 null（不要假装成功）", () => {
  assert.equal(parseJsonLoose("这里没有任何对象"), null);
  assert.equal(parseJsonLoose(""), null);
  assert.equal(parseJsonLoose(null), null);
});
