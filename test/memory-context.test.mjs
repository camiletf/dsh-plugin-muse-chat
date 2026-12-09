import test from "node:test";
import assert from "node:assert/strict";

import {
  attachMemoryContext, setMemoryBlock, memoryBlockOf, clearMemoryBlock,
  setIdentityText, identityTextOf, clearIdentityText,
  MEMORY_CONTEXT_NAME, MEMORY_CONTEXT_ORDER,
  IDENTITY_SECTION_NAME, IDENTITY_SECTION_ORDER,
} from "../lib/runtime/memory-context.js";

/* v1.5 · 第 ② 层：记忆走运行时上下文，不进消息历史
 *
 * 官方语义（agent-loop）：runtime-context 的候选是 **replaced in place**，
 * 不会每轮追加一条。所以 text 函数必须同步，语义检索结果要提前放进 stash。 */

test("stash：写入 / 读出 / 清除", () => {
  setMemoryBlock("s1", "【相关记忆】\n架构用 jsonl");
  assert.equal(memoryBlockOf("s1"), "【相关记忆】\n架构用 jsonl");
  clearMemoryBlock("s1");
  assert.equal(memoryBlockOf("s1"), "", "清掉之后读不到");
});

test("stash：空文本等于没写，不留下空条目", () => {
  setMemoryBlock("s2", "有内容");
  setMemoryBlock("s2", "");
  assert.equal(memoryBlockOf("s2"), "");
});

test("没有 agent 或会话 id 时安全返回，不抛", () => {
  assert.equal(attachMemoryContext(null, "s").attached, false);
  assert.equal(attachMemoryContext({}, "").attached, false);
});

test("宿主没有 systemPrompt.context → 明确返回 attached:false，让调用方退回提示词", () => {
  const agent = { ctx: {} };
  const result = attachMemoryContext(agent, "s3");
  assert.equal(result.attached, false);
  assert.ok(result.reason.includes("systemPrompt"), result.reason);
});

test("注册成功：名字、顺序、required、interpolate 都正确", () => {
  let registered = null;
  const agent = {
    ctx: {
      systemPrompt: {
        context(options) {
          registered = options;
          return () => {};
        },
      },
    },
  };
  const result = attachMemoryContext(agent, "s4");
  assert.equal(result.attached, true);
  assert.equal(registered.name, MEMORY_CONTEXT_NAME);
  assert.equal(registered.order, MEMORY_CONTEXT_ORDER);
  assert.equal(registered.required, true, "必填，避免被 optional runtime context 关掉");
  assert.equal(registered.interpolate, false, "记忆里的 {{ }} 不能被当变量插值");
});

test("text 是同步函数，且总是读最新 stash（不是注册时的快照）", () => {
  let options = null;
  const agent = {
    ctx: { systemPrompt: { context(o) { options = o; return () => {}; } } },
  };
  attachMemoryContext(agent, "s5");

  setMemoryBlock("s5", "第一版记忆");
  const first = options.text({});
  assert.equal(typeof first, "string", "必须返回字符串，不能是 Promise");
  assert.equal(first, "第一版记忆");

  setMemoryBlock("s5", "第二版记忆");
  assert.equal(options.text({}), "第二版记忆", "同一个 text 函数要读到更新的内容");
});

test("同一个 agent 只注册一次（重复注册同名会在宿主侧抛错）", () => {
  let calls = 0;
  const agent = {
    ctx: { systemPrompt: { context() { calls += 1; return () => {}; } } },
  };
  const first = attachMemoryContext(agent, "s6");
  const second = attachMemoryContext(agent, "s6");
  assert.equal(calls, 1, "只注册一次");
  assert.equal(first.attached, true);
  assert.equal(second.attached, true);
});

test("换了 agent（会话重建）要重新注册到新对象上", () => {
  let calls = 0;
  const make = () => ({ ctx: { systemPrompt: { context() { calls += 1; return () => {}; } } } });
  attachMemoryContext(make(), "s7");
  attachMemoryContext(make(), "s7");
  assert.equal(calls, 2, "新 agent 是新的 scope，必须重新注册");
});

test("宿主注册抛错时不崩，返回 attached:false 并带原因", () => {
  const agent = {
    ctx: { systemPrompt: { context() { throw new Error("already registered in this scope"); } } },
  };
  const result = attachMemoryContext(agent, "s8");
  assert.equal(result.attached, false);
  assert.ok(result.reason.includes("already registered"), result.reason);
});

test("不同会话的记忆互不串味", () => {
  setMemoryBlock("a", "房间 A 的记忆");
  setMemoryBlock("b", "房间 B 的记忆");
  assert.equal(memoryBlockOf("a"), "房间 A 的记忆");
  assert.equal(memoryBlockOf("b"), "房间 B 的记忆");
});


/* ---------------- 第 ① 层：身份走系统提示词 section ----------------
 *
 * 身份必须**逐字稳定**：系统提示词一变，宿主会重写 head（consolidation），
 * 前缀缓存全失效——比不改更糟。 */

test("身份 stash：写入 / 读出 / 清除", () => {
  setIdentityText("i1", "你是「技术架构师」");
  assert.equal(identityTextOf("i1"), "你是「技术架构师」");
  clearIdentityText("i1");
  assert.equal(identityTextOf("i1"), "");
});

test("注册身份 section：名字、顺序、不插值", () => {
  let registered = null;
  const agent = {
    ctx: {
      systemPrompt: {
        section(options) { registered = options; return () => {}; },
        context() { return () => {}; },
      },
    },
  };
  const result = attachMemoryContext(agent, "i2", "你是「X」");
  assert.equal(result.identity, true);
  assert.equal(registered.name, IDENTITY_SECTION_NAME);
  assert.equal(registered.order, IDENTITY_SECTION_ORDER);
  assert.equal(registered.interpolate, false);
  assert.equal(typeof registered.text, "function");
  assert.equal(registered.text({}), "你是「X」", "注册时传入的身份文本要能同步读到");
});

test("身份段是同步函数，且随 stash 更新", () => {
  let options = null;
  const agent = {
    ctx: {
      systemPrompt: {
        section(o) { options = o; return () => {}; },
        context() { return () => {}; },
      },
    },
  };
  attachMemoryContext(agent, "i3", "第一版身份");
  assert.equal(options.text({}), "第一版身份");
  setIdentityText("i3", "第二版身份");
  assert.equal(options.text({}), "第二版身份");
});

test("宿主只有 context 没有 section → 身份降级，记忆仍走上下文", () => {
  const agent = {
    ctx: { systemPrompt: { context() { return () => {}; } } },
  };
  const result = attachMemoryContext(agent, "i4", "你是「X」");
  assert.equal(result.attached, true, "记忆通道可用");
  assert.equal(result.identity, false, "身份通道不可用");
  assert.ok(result.reason.includes("section"), result.reason);
});

test("宿主只有 section 没有 context → 记忆降级，身份仍走系统提示词", () => {
  const agent = {
    ctx: { systemPrompt: { section() { return () => {}; } } },
  };
  const result = attachMemoryContext(agent, "i5", "你是「X」");
  assert.equal(result.attached, false, "记忆通道不可用");
  assert.equal(result.identity, true, "身份通道可用");
  assert.ok(result.reason.includes("context"), result.reason);
});

test("两条通道都注册时，同一个 agent 只注册一次", () => {
  let sections = 0;
  let contexts = 0;
  const agent = {
    ctx: {
      systemPrompt: {
        section() { sections += 1; return () => {}; },
        context() { contexts += 1; return () => {}; },
      },
    },
  };
  attachMemoryContext(agent, "i6", "你是「X」");
  attachMemoryContext(agent, "i6", "你是「X」");
  assert.equal(sections, 1);
  assert.equal(contexts, 1);
});
