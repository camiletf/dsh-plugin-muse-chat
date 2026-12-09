import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { withInlineSystem, openStream } from "../lib/runtime/util.js";

/* System prompt 透传的回归防线（0.146.3）
 *
 * 真机事故（2026-12-01）：pi-ai 对推理模型把 system prompt 发成 `developer` 角色，
 * 而 gateway 网关在 reasoning_effort=low 时**整段丢弃** developer 消息。
 * 结果：memorySystem / stanceSystem / verifySystem / relationSystem / conclusionSystem
 * 五套规则全都没生效，输出却仍是合法 JSON —— 无法从结果上看出问题。
 *
 * 暗号实测（同一句话、同一模型）：
 *   effort=none  role=system 遵守 ✅ / role=developer 遵守 ✅
 *   effort=low   role=system 遵守 ✅ / role=developer 忽略 ❌
 *
 * 所以这里锁两件事：
 *   ① 共享调用层必须把指令同时写进 user 消息（不依赖适配器的角色映射）；
 *   ② finalize.js 里每一条 LLM 调用都必须继续传 system —— 防止以后新增调用点忘记。
 */

const SYSTEM = "SYSTEM_PROMPT_PROBE_MEMORY_001 只准输出 JSON。";
const BODY = "本次请求：把这段讨论整理成记忆。";

const optionsWith = (over = {}) => ({
  system: SYSTEM,
  messages: [{ id: "m1", role: "user", content: [{ type: "text", text: BODY }], source: { kind: "user" } }],
  maxTokens: 300,
  ...over,
});

// ---------------------------------------------------------------- ① 内联

test("指令同时写进第一条 user 消息", () => {
  const out = withInlineSystem(optionsWith());
  const text = out.messages[0].content[0].text;
  assert.ok(text.includes(SYSTEM), "暗号必须出现在正文里");
  assert.ok(text.includes(BODY), "原正文不能被吃掉");
  assert.ok(text.indexOf(SYSTEM) < text.indexOf(BODY), "指令在前，正文在后");
  assert.equal(out.system, SYSTEM, "system 字段照旧保留");
});

test("幂等：重复内联不会拼两遍", () => {
  const once = withInlineSystem(optionsWith());
  const twice = withInlineSystem(once);
  const text = twice.messages[0].content[0].text;
  assert.equal(text.split(SYSTEM).length - 1, 1, "暗号只应出现一次");
});

test("没有 system 就原样返回（不制造空分隔符）", () => {
  const input = optionsWith({ system: "" });
  assert.equal(withInlineSystem(input), input);
  const missing = optionsWith();
  delete missing.system;
  assert.equal(withInlineSystem(missing), missing);
});

test("没有 user 消息 / 没有 text block 时不动请求", () => {
  const onlySystem = optionsWith({ messages: [{ id: "s1", role: "system", content: [{ type: "text", text: "x" }] }] });
  assert.equal(withInlineSystem(onlySystem), onlySystem);
  const noText = optionsWith({ messages: [{ id: "m1", role: "user", content: [] }] });
  assert.equal(withInlineSystem(noText), noText);
  assert.deepEqual(withInlineSystem(undefined), {}, "不给参数也不能炸");
});

test("不改动调用方传进来的对象（纯函数）", () => {
  const input = optionsWith();
  withInlineSystem(input);
  assert.equal(input.messages[0].content[0].text, BODY, "入参不能被就地改写");
});

// ------------------------------------------- ② openStream 是所有调用的唯一入口

test("openStream 交给 llm.stream 的请求里已经带上指令", async () => {
  const seen = [];
  const llm = {
    stream(options) {
      seen.push(options);
      return (async function* gen() { yield { type: "text-delta", text: "{}" }; })();
    },
  };
  const opened = await openStream(llm, optionsWith());
  for await (const _ of opened.stream) { /* 消费掉 */ }
  clearTimeout(opened.timer);

  assert.equal(seen.length, 1);
  const sent = seen[0];
  assert.ok(sent.messages[0].content[0].text.includes(SYSTEM), "正文里必须有指令");
  assert.equal(sent.system, SYSTEM, "system 仍然照传");
  assert.ok(sent.signal, "超时控制不能被这段改造弄丢");
});

// -------------------------- ③ 源码级守卫：finalize.js 每条调用都必须传 system

test("finalize.js 的每条 LLM 调用都带 system（防止新增调用点忘记）", () => {
  const source = readFileSync(new URL("../lib/runtime/finalize.js", import.meta.url), "utf8");
  const callSites = [...source.matchAll(/(?:callJson|openStream)\(llm,\s*\{/g)];
  assert.ok(callSites.length >= 5, `至少应有 5 处调用，实际 ${callSites.length}`);

  const missing = [];
  for (const hit of callSites) {
    // 取该调用点往后一段，覆盖到同一次调用的参数对象
    const window = source.slice(hit.index, hit.index + 900);
    if (!/\bsystem\s*:/.test(window)) {
      const line = source.slice(0, hit.index).split("\n").length;
      missing.push(line);
    }
  }
  assert.deepEqual(missing, [], `这些行的调用没有传 system：${missing.join(", ")}`);
});
