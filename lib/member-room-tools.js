/**
 * 群聊成员用的**消息通道**工具（Message Store 的 Pull 侧）
 *
 * 为什么需要：`speechPrompt` 每轮只推最近 24 条完整发言（SPEECH_WINDOW）。
 * 超过窗口的讨论——哪怕只隔了十几轮——**谁都拿不回来**：房间没有工具能读它的消息。
 * 而长期记忆反而随时可查，这正好是反的：越近的东西越该能查。
 *
 * 两个工具：
 *   muse_room_history  检索窗口外的发言（关键词 / 发言人 / 时间）
 *   muse_message_get   按消息 id 读完整原文（含引用）
 *
 * 与 member-memory-tools 的分工：那边读 Memory Store（沉淀过的长期记忆），
 * 这边读 Message Store（原始对话）。两者都在 Context Projection 的 Pull 侧。
 */

import { bodyOf } from "./runtime/util.js";

/** 一次最多返回几条。 */
const MAX_HISTORY = 20;
/** 摘要预览的字符上限——全文用 muse_message_get 取。 */
const PREVIEW_CHARS = 120;

const textResult = (text) => [{ type: "text", text }];

/** rooms 可能是 Map<id, room>（journal.load 的返回值），也可能是数组。 */
function roomListOf(rooms) {
  if (rooms instanceof Map) return [...rooms.values()];
  return Array.isArray(rooms) ? rooms : [];
}

/** 从工具执行的 exec 里取会话 id 的几种可能形态。 */
function sessionIdsOf(exec) {
  const agent = exec && exec.agent;
  if (!agent) return [];
  const raw = [
    agent.session && agent.session.id,
    agent.sessionId,
    agent.id,
    agent.session && agent.session.sessionId,
  ].map((value) => String(value || "").trim()).filter(Boolean);
  const out = new Set();
  for (const value of raw) {
    out.add(value);
    out.add(value.replace(/^session-/, ""));
    out.add(value.startsWith("session-") ? value : "session-" + value);
  }
  return [...out];
}

/** 消息短句柄：id 形如 `<roomId>-m12`，取 `m12` 这一段。 */
function messageHandleOf(message) {
  const match = /-m(\d+)$/.exec(String((message && message.id) || ""));
  return match ? "m" + match[1] : String((message && message.id) || "");
}

/** 按「完整 id / m12 / 12」找消息。 */
function findMessage(messages, raw) {
  const wanted = String(raw || "").trim();
  if (!wanted) return null;
  const list = Array.isArray(messages) ? messages : [];
  const exact = list.find((message) => message && message.id === wanted);
  if (exact) return exact;
  const bare = wanted.replace(/^#/, "");
  return list.find((message) => message && messageHandleOf(message) === bare) || null;
}

const shortDate = (iso) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/**
 * 注册消息通道工具。
 *
 * @param {object} ctx 插件上下文
 * @param {{ rooms: object[]|Map }} deps
 * @returns {{ registered: string[], error?: string }}
 */
export function registerRoomHistoryTools(ctx, { rooms = [] } = {}) {
  const tools = (() => {
    try { return ctx && typeof ctx.get === "function" ? ctx.get("tools") : null; } catch { return null; }
  })();
  if (!tools || typeof tools.register !== "function") {
    return { registered: [], error: "拿不到 tools 服务" };
  }

  const resolve = (exec) => {
    const ids = sessionIdsOf(exec);
    if (ids.length === 0) return null;
    const wanted = new Set(ids);
    for (const room of roomListOf(rooms)) {
      if (!room || room.superseded) continue;
      const member = (Array.isArray(room.participants) ? room.participants : [])
        .find((item) => item && item.sessionId && wanted.has(String(item.sessionId)));
      if (member) return { room, member };
    }
    return null;
  };

  const noMemberError = (exec) => {
    const seen = sessionIdsOf(exec);
    const known = [];
    for (const room of roomListOf(rooms)) {
      if (!room || room.superseded) continue;
      for (const item of Array.isArray(room.participants) ? room.participants : []) {
        if (item && item.sessionId) known.push(String(item.sessionId));
      }
    }
    return new Error(
      "这不是群聊成员的会话，读不到房间对话。"
      + "（本次会话 id：" + (seen[0] || "取不到")
      + "；房间数：" + roomListOf(rooms).length
      + "；房间里的成员会话：" + (known.length > 0 ? known.slice(0, 4).join("、") : "无") + "）",
    );
  };

  const registered = [];
  const tryRegister = (definition) => {
    try {
      tools.register(definition);
      registered.push(definition.name);
      return null;
    } catch (error) {
      return String((error && error.message) || error);
    }
  };

  /* ------------------------------------------------------ room history */
  tryRegister({
    name: "muse_room_history",
    description: "检索本房间更早的发言（包括已经滑出上下文的）。"
      + "按关键词或发言人查，返回消息 id + 时间 + 预览；要看全文再用 muse_message_get。"
      + "适合查「之前谁提过什么」「那次争议的原始说法」。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词，按字面匹配发言内容。留空则不过滤。" },
        speaker: { type: "string", description: "只看某位成员说的话（用发言里的名字）。" },
        limit: { type: "number", description: "最多返回几条，默认 8，上限 20。" },
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          count: { type: "number" },
          total: { type: "number" },
          hint: { type: "string" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                handle: { type: "string" },
                at: { type: "string" },
                name: { type: "string" },
                chars: { type: "number" },
                preview: { type: "string" },
              },
            },
          },
        },
        required: ["count", "total", "items"],
      },
      // 实测教训：total 只在 hint 里被顺带提过一句，limit 够大时压根看不到——
      // 成员因此以为"工具不返回总数"。总数必须每次都摆在第一行。
      render: (_args, value) => textResult(
        `房间共 ${value.total} 条消息，本次匹配 ${value.count} 条。\n`
        + (value.count === 0
          ? "（没有匹配的发言）"
          : value.items.map((item) =>
              `- ${item.handle} · ${item.at} · ${item.name}（${item.chars}字）\n  ${item.preview}`,
            ).join("\n"))
        + (value.hint ? `\n\n${value.hint}` : ""),
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const target = resolve(exec);
      if (!target) throw noMemberError(exec);
      const limit = Math.max(1, Math.min(MAX_HISTORY, Math.floor(Number(args.limit) || 8)));
      const query = String(args.query || "").trim().toLowerCase();
      const speaker = String(args.speaker || "").trim();
      const messages = (Array.isArray(target.room.messages) ? target.room.messages : [])
        .filter((message) => message && message.kind !== "ack" && bodyOf(message));

      const matched = messages.filter((message) => {
        if (speaker && String(message.name || "") !== speaker) return false;
        if (!query) return true;
        return String(bodyOf(message)).toLowerCase().includes(query);
      });

      const picked = matched.slice(-limit).reverse();
      return {
        count: picked.length,
        total: messages.length,
        hint: matched.length > picked.length
          ? `房间共 ${messages.length} 条消息，匹配 ${matched.length} 条，这里只给最近 ${picked.length} 条——不是全部。`
          : (picked.length === 0 && messages.length > 0
            ? `房间共 ${messages.length} 条消息，但这条查询一条都没匹配上；换个关键词再试。`
            : ""),
        items: picked.map((message) => ({
          id: message.id,
          handle: messageHandleOf(message),
          at: shortDate(message.at),
          name: message.name || "成员",
          chars: String(bodyOf(message)).length,
          preview: String(bodyOf(message)).replace(/\s+/g, " ").slice(0, PREVIEW_CHARS),
        })),
      };
    },
  });

  /* ------------------------------------------------------ message get */
  tryRegister({
    name: "muse_message_get",
    description: "按消息 id 读取完整原文（含引用）。id 可以是完整 id，也可以是句柄 m12。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "消息 id 或句柄（如 m12）。" },
      },
      required: ["id"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          id: { type: "string" },
          at: { type: "string" },
          name: { type: "string" },
          text: { type: "string" },
          refs: { type: "array", items: { type: "string" } },
        },
        required: ["id", "name", "text"],
      },
      render: (_args, value) => textResult(
        `${value.name} · ${value.at || ""}\n${value.text}`
        + (value.refs && value.refs.length > 0 ? `\n\n引用：${value.refs.join("、")}` : ""),
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const target = resolve(exec);
      if (!target) throw noMemberError(exec);
      const messages = Array.isArray(target.room.messages) ? target.room.messages : [];
      const found = findMessage(messages, args.id);
      if (!found) throw new Error(`没有 id 为 ${String(args.id || "").trim()} 的消息`);
      const refs = Array.isArray(found.refs)
        ? found.refs.map((ref) => (ref && (ref.file || ref.label)) || "").filter(Boolean)
        : [];
      return {
        id: found.id,
        at: shortDate(found.at),
        name: found.name || "成员",
        text: String(bodyOf(found)),
        refs,
      };
    },
  });

  return { registered };
}
