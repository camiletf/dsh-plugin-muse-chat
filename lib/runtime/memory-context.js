/**
 * Muse 群聊 · 成员 agent 的提示词载体（v1.5，Memory Access 第 ①② 层）
 *
 * 两条通道，都注册在**该成员 agent 自己的作用域**里（`agent.ctx`），
 * 不影响主会话、不影响其他成员，agent 销毁时自动注销：
 *
 *   ① \`systemPrompt.section({ name: 'muse:identity' })\` → 系统提示词
 *      - 放「你是谁、什么立场、什么规矩」——同一成员跨轮不变
 *      - 稳定才能吃到 provider 的前缀缓存；一变就会触发宿主重写 head
 *
 *   ② \`systemPrompt.context({ name: 'muse:memory' })\` → 运行时上下文快照
 *      - 放「当前沉淀下来的记忆」——每轮可以变
 *      - 官方语义：candidate **replaced in place**，会话里始终只有一份，不进消息历史
 *
 * 两条约束：
 *   · text 必须是**同步**函数（返回 string），语义检索结果要提前塞进 stash；
 *   · 同一 scope 内同名只能注册一次（重复注册会抛），用 WeakSet 按 agent 去重。
 */

/** 身份 section 名。 */
export const IDENTITY_SECTION_NAME = "muse:identity";
/** 记忆 context 名。 */
export const MEMORY_CONTEXT_NAME = "muse:memory";

/**
 * 排序：身份放在运行时上下文之前的位置。
 * 只求「不扰动宿主已有条目」的确定性，不追求语义上的最优先。
 */
export const IDENTITY_SECTION_ORDER = 1000;
export const MEMORY_CONTEXT_ORDER = 9000;

/** 已经注册过的 agent（按对象去重，换 agent 时会重新注册到新对象上）。 */
const registered = new WeakSet();

/** 每个会话的当前内容；由调用方在发言前写入。 */
const memoryStash = new Map();
const identityStash = new Map();

/* ---------------- 记忆块 ---------------- */

export function setMemoryBlock(sessionId, text) {
  if (!sessionId) return;
  const value = String(text || "");
  if (value) memoryStash.set(sessionId, value);
  else memoryStash.delete(sessionId);
}

export function memoryBlockOf(sessionId) {
  return (sessionId && memoryStash.get(sessionId)) || "";
}

export function clearMemoryBlock(sessionId) {
  memoryStash.delete(sessionId);
}

/* ---------------- 身份段 ---------------- */

export function setIdentityText(sessionId, text) {
  if (!sessionId) return;
  const value = String(text || "");
  if (value) identityStash.set(sessionId, value);
  else identityStash.delete(sessionId);
}

export function identityTextOf(sessionId) {
  return (sessionId && identityStash.get(sessionId)) || "";
}

export function clearIdentityText(sessionId) {
  identityStash.delete(sessionId);
}

/* ---------------- 注册 ---------------- */

/**
 * 给一个成员 agent 注册身份 section 与记忆 context。
 *
 * 两者独立降级：宿主缺 section 就退回「身份拼进提示词」，缺 context 就退回「记忆拼进提示词」。
 *
 * @returns {{ attached: boolean, identity: boolean, reason: string }}
 */
export function attachMemoryContext(agent, sessionId, identityText = "") {
  if (!agent || !sessionId) {
    return { attached: false, identity: false, reason: "没有 agent 或会话 id" };
  }
  if (identityText) setIdentityText(sessionId, identityText);

  const systemPrompt = agent.ctx && agent.ctx.systemPrompt;
  if (!systemPrompt || (typeof systemPrompt.context !== "function" && typeof systemPrompt.section !== "function")) {
    return { attached: false, identity: false, reason: "宿主没有 systemPrompt" };
  }

  if (registered.has(agent)) {
    return { attached: true, identity: true, reason: "已注册" };
  }

  const reasons = [];
  let attached = false;
  let identity = false;

  // ① 身份 → 系统提示词 section
  if (typeof systemPrompt.section === "function") {
    try {
      systemPrompt.section({
        name: IDENTITY_SECTION_NAME,
        order: IDENTITY_SECTION_ORDER,
        interpolate: false,
        text: () => identityTextOf(sessionId),
      });
      identity = true;
    } catch (error) {
      reasons.push("身份 section 注册失败：" + String((error && error.message) || error).slice(0, 80));
    }
  } else {
    reasons.push("宿主没有 systemPrompt.section");
  }

  // ② 记忆 → 运行时上下文
  if (typeof systemPrompt.context === "function") {
    try {
      systemPrompt.context({
        name: MEMORY_CONTEXT_NAME,
        order: MEMORY_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        // 同步读 stash：语义检索的结果已经在 followup 之前算好放进去了
        text: () => memoryBlockOf(sessionId),
      });
      attached = true;
    } catch (error) {
      reasons.push("记忆 context 注册失败：" + String((error && error.message) || error).slice(0, 80));
    }
  } else {
    reasons.push("宿主没有 systemPrompt.context");
  }

  if (attached || identity) registered.add(agent);
  return { attached, identity, reason: reasons.join("；") || "ok" };
}
