/**
 * 群聊成员用的记忆工具（Memory Access 第 ④ 层 · 按需检索）
 *
 * 为什么要有这一层：
 *   第 ② 层把记忆塞进运行时上下文，但那是**我们推给它的**——一段固定预算的摘要。
 *   只要记忆一多，大部分条目根本进不了那块，模型不是"忘了"，是我们没给它。
 *   这三个工具把「推」变成「拉」：成员自己决定查什么。
 *
 * 为什么注册成**全局工具**（和 member-read-tools 一致）：
 *   preset 里的 tools.restrict({ allow }) 只接受白名单，而白名单只能写全局工具。
 *   所以要在 muse-member 预设里可用，就必须全局注册 + 加进 READ_ONLY_TOOLS。
 *
 * 为什么名称带 muse_ 前缀：
 *   插件要发布到别人的环境，memory_search 这种通用名很容易和别的插件撞车。
 *
 * 只读原则：这三个都只读。将来若要 memory.forget 这类写操作，
 * 必须另立通道，不能混进成员预设（成员只拿只读工具是安全边界）。
 */

import { recall, recallAsync } from "./runtime/retrieval.js";

/** 一次最多返回几条，避免把检索结果刷屏。 */
const MAX_RESULTS = 10;

/**
 * 从工具执行的 exec 里取会话 id。
 *
 * 宿主给的形状可能不同（agent.session.id / agent.sessionId / agent.id），
 * 而且**带不带 `session-` 前缀不一定统一**——房间里的 participants[].sessionId 是带前缀的。
 * 所以这里把原始值连同「去掉前缀的裸 id」都留着，匹配时两种都比。
 */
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
    // 前缀是 "session-" 而不是 "ses-"；两种方向都登记，谁对谁错由匹配结果说话
    out.add(value.replace(/^session-/, ""));
    out.add(value.startsWith("session-") ? value : "session-" + value);
  }
  return [...out];
}

/** 兼容旧调用点。 */
function sessionIdOf(exec) {
  const ids = sessionIdsOf(exec);
  return ids.length > 0 ? ids[0] : "";
}

const textResult = (text) => [{ type: "text", text }];

/**
 * 把 rooms 统一成可遍历的列表。
 *
 * store 里 rooms 是 `Map<id, room>`（journal.load 的返回值），不是数组。
 * 这里两种都接住——以后换实现也不用改调用点。
 */
function roomListOf(rooms) {
  if (rooms instanceof Map) return [...rooms.values()];
  return Array.isArray(rooms) ? rooms : [];
}

/** 房间里的所有成员。 */
function membersOf(room) {
  return Array.isArray(room && room.participants) ? room.participants : [];
}

/** 记忆条目 → 一行摘要（不返回全文，控制体积）。 */
const lineOf = (item) => `[${item.id}] ${item.kind}｜${item.title}（${item.claimedBy || "未署名"}）`;

/**
 * 条目的**短句柄**：id 形如 `mem-<roomId>-<seq>`，取尾号。
 *
 * 和注入摘要里的 `#3` 是同一个东西——模型看到 `#3` 就能直接 get，
 * 不用先 search 碰运气。这是 Push → Pull 的交接钥匙。
 */
function handleOf(item) {
  const match = /(\d+)$/.exec(String((item && item.id) || ""));
  return match ? match[1] : String((item && item.id) || "").slice(-6);
}

/** 按「完整 id / #句柄 / 纯句柄」找条目。 */
function findMemory(memories, raw) {
  const wanted = String(raw || "").trim();
  if (!wanted) return null;
  const list = Array.isArray(memories) ? memories : [];
  const exact = list.find((item) => item && item.id === wanted);
  if (exact) return exact;
  const bare = wanted.replace(/^#/, "");
  return list.find((item) => item && handleOf(item) === bare) || null;
}

/**
 * 注册记忆工具。
 *
 * @param {object} ctx 插件上下文
 * @param {{ rooms: object[], semantic?: object|null }} deps
 *   rooms    房间数组（找当前成员属于哪个房间）
 *   semantic 语义检索服务，没有就退回确定性检索
 * @returns {{ registered: string[], error?: string }}
 */
export function registerMemoryTools(ctx, { rooms = [], semantic = null, privateStore = null } = {}) {
  const tools = (() => {
    try { return ctx && typeof ctx.get === "function" ? ctx.get("tools") : null; } catch { return null; }
  })();
  if (!tools || typeof tools.register !== "function") {
    return { registered: [], error: "拿不到 tools 服务" };
  }

  /**
   * 谁在调用：用 member session 反查房间与成员。
   * @returns {{ room: object, member: object } | null}
   */
  /**
   * 这位成员能看到的全部记忆：房间共享 + 他自己的私有。
   *
   * 以前只读房间——而注入侧（contextBlock）读的是房间 + 私有，
   * 于是「个人经验」推得进去、查不出来，两条通道视野不一致。
   */
  const memoriesOf = (target) => {
    const roomMemories = Array.isArray(target.room.memories) ? target.room.memories : [];
    const profileId = target.member && target.member.profileId;
    let mine = [];
    if (privateStore && profileId) {
      try {
        mine = privateStore.list(profileId) || [];
      } catch {
        mine = [];
      }
    }
    return [...roomMemories, ...mine];
  };

  const resolve = (exec) => {
    const ids = sessionIdsOf(exec);
    if (ids.length === 0) return null;
    const wanted = new Set(ids);
    for (const room of roomListOf(rooms)) {
      if (!room || room.superseded) continue;
      const member = membersOf(room)
        .find((item) => item && item.sessionId && wanted.has(String(item.sessionId)));
      if (member) return { room, member };
    }
    return null;
  };

  /**
   * 找不到成员时的报错：把「看到了什么」写出来，否则只能靠猜。
   * 这是实测踩过的坑——工具能调用但反查失败，报错只说"不是成员会话"，查不出原因。
   */
  const noMemberError = (exec) => {
    const seen = sessionIdsOf(exec);
    const known = [];
    for (const room of roomListOf(rooms)) {
      if (!room || room.superseded) continue;
      for (const item of membersOf(room)) {
        if (item && item.sessionId) known.push(String(item.sessionId));
      }
    }
    const error = new Error(
      "这不是群聊成员的会话，没有可检索的记忆。"
      + "（本次会话 id：" + (seen[0] || "取不到")
      + "；房间数：" + roomListOf(rooms).length
      + "；房间里的成员会话：" + (known.length > 0 ? known.slice(0, 4).join("、") : "无") + "）",
    );
    // 报错也保持可读：模型看到这段就知道不是自己的问题
    return error;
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

  /* ------------------------------------------------------------ search */
  tryRegister({
    name: "muse_memory_search",
    description: "在本房间沉淀的长期记忆里检索。返回条目 id + 标题 + 类型（不含全文），"
      + "需要细节再用 muse_memory_get。适合查「之前定过什么」「谁提过这个风险」。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "要查的内容；用问题原话或关键词都行。" },
        limit: { type: "number", description: "最多返回几条，默认 5，上限 10。" },
      },
      required: ["query"],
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
                kind: { type: "string" },
                title: { type: "string" },
                by: { type: "string" },
                status: { type: "string" },
              },
            },
          },
        },
        required: ["count", "total", "items"],
      },
      // 同 room_history：总数要每次都摆出来，不能只藏在 hint 里
      render: (_args, value) => textResult(
        `房间共有 ${value.total} 条记忆，本次匹配 ${value.count} 条。\n`
        + (value.count === 0
          ? "（这条查询没有匹配到记忆）"
          : value.items.map((item) =>
              `#${item.handle} [${item.kind}] ${item.title}（${item.by || "未署名"}）${item.status === "disputed" ? "［有争议］" : ""}`,
            ).join("\n"))
        + (value.hint ? `\n\n${value.hint}` : ""),
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const target = resolve(exec);
      if (!target) throw noMemberError(exec);
      const query = String(args.query || "").trim();
      if (!query) throw new Error("query 不能为空");
      const limit = Math.max(1, Math.min(MAX_RESULTS, Math.floor(Number(args.limit) || 5)));
      const memories = memoriesOf(target);
      // 有语义服务就走混合检索，没有就退回确定性检索（同一个出口）
      const items = await recallAsync(memories, {
        member: target.member,
        query,
        topics: [],
        limit,
        semantic,
      });
      const total = memories.filter((item) => item && (item.status === "active" || item.status === "disputed")).length;
      const found = items.slice(0, limit);
      return {
        count: found.length,
        total,
        // 实测教训：只给条数，模型会把一次检索当成全集说「就这些」。
        // 检索是按字面/相似度排的，换个说法往往能捞到更多——这件事必须由工具说出来。
        hint: found.length === 0
          ? (total === 0
            ? "这个房间还没有任何记忆。"
            : `房间里共有 ${total} 条记忆，但这条查询一条都没匹配上。检索按字面和相似度排序，`
              + "换个说法（用记忆里可能出现的词）再查一次；或直接说明没有相关记忆。")
          : (found.length < 3 && total > found.length
            ? `房间里共有 ${total} 条记忆，这次只匹配到 ${found.length} 条——这不代表全部。`
              + "需要更全的话，换个关键词再查一次。"
            : ""),
        items: found.map((item) => ({
          id: item.id,
          handle: handleOf(item),
          kind: item.kind,
          title: item.title,
          by: item.claimedBy || "",
          status: item.status || "active",
        })),
      };
    },
  });

  /* --------------------------------------------------------------- get */
  tryRegister({
    name: "muse_memory_get",
    description: "按 id 取一条记忆的完整内容（正文、标签、状态、谁说的）。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "记忆句柄：注入摘要里的 #3，或 muse_memory_search 返回的完整 id。" },
      },
      required: ["id"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          id: { type: "string" },
          kind: { type: "string" },
          title: { type: "string" },
          content: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          by: { type: "string" },
          status: { type: "string" },
          supersedes: { type: "string" },
        },
        required: ["id", "kind", "title", "content"],
      },
      render: (_args, value) => textResult(
        `[${value.id}] ${value.kind}｜${value.title}\n`
        + `内容：${value.content}\n`
        + `来源：${value.by || "未署名"}${value.tags && value.tags.length ? " · 标签：" + value.tags.join("、") : ""}\n`
        + `状态：${value.status}${value.supersedes ? "（取代了 " + value.supersedes + "）" : ""}`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const target = resolve(exec);
      if (!target) throw noMemberError(exec);
      const id = String(args.id || "").trim();
      const memories = memoriesOf(target);
      const item = findMemory(memories, id);
      if (!item) throw new Error(`没有 id 为 ${id} 的记忆`);
      return {
        id: item.id,
        kind: item.kind,
        title: item.title,
        content: item.content,
        tags: Array.isArray(item.tags) ? item.tags : [],
        by: item.claimedBy || "",
        status: item.status || "active",
        supersedes: item.supersedes || "",
      };
    },
  });

  /* -------------------------------------------------------- get_source */
  tryRegister({
    name: "muse_memory_get_source",
    description: "查一条记忆的出处：谁说的、原话是什么、原始消息 id。用来核对「这句是不是它真说过」。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "记忆句柄：注入摘要里的 #3，或 muse_memory_search 返回的完整 id。" },
      },
      required: ["id"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          by: { type: "string" },
          quote: { type: "string" },
          sourceRefs: { type: "array", items: { type: "string" } },
        },
        required: ["id", "title"],
      },
      render: (_args, value) => textResult(
        `[${value.id}] ${value.title}\n`
        + `出处：${value.by || "未署名"}\n`
        + (value.quote ? `原话：「${value.quote}」\n` : "原话：没有记录（这条是讨论综合，不是某人的原句）\n")
        + (value.sourceRefs && value.sourceRefs.length ? `原始消息：${value.sourceRefs.join("、")}` : "原始消息：未记录"),
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const target = resolve(exec);
      if (!target) throw noMemberError(exec);
      const id = String(args.id || "").trim();
      const memories = memoriesOf(target);
      const item = findMemory(memories, id);
      if (!item) throw new Error(`没有 id 为 ${id} 的记忆`);
      return {
        id: item.id,
        title: item.title,
        by: item.claimedBy || "",
        quote: item.quote || "",
        sourceRefs: Array.isArray(item.sourceRefs) ? item.sourceRefs : [],
      };
    },
  });

  return { registered };
}
