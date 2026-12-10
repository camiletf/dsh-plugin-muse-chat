/**
 * Muse 群聊 · DSH 桥（P1）
 *
 * 这一层是插件与宿主的唯一接口：会话创建/恢复、agent 一轮对话、工具事件、归档。
 * 其余层（scheduler/prompts/finalize）都不直接碰 sessionController。
 */

import { MEMBER_PRESET, ARCHIVE_IDLE_MS } from "./contracts.js";
import { attachMemoryContext, setMemoryBlock } from "./memory-context.js";
import { classifyTurnMessages, speakableTextOf } from "./message-timeline.js";
import { registerMemoryTools } from "../member-memory-tools.js";
import { registerRoomHistoryTools } from "../member-room-tools.js";
import { registerProposeTools } from "../member-propose-tools.js";
import { registerReadOnlyTools } from "../member-read-tools.js";
import { eventsOf, assistantTextOf, sleep } from "./util.js";

/** @param {{ ctx: object, store: { persist: () => void }, turns: { appendMessage: Function } }} deps */
export function createBridge({ ctx, store, turns, getSemantic = () => null, getPrivateStore = () => null }) {
  const { appendMessage } = turns;
  /** 房间 -> 待触发的归档定时器。 */
  const archiveTimers = new Map();

  /**
   * 成员会话的模型 = 成员配置的 provider/model。
   *
   * 不设的话会出现「界面显示 glm-5.3、实际跑宿主默认模型」，
   * 成员之间看起来是异构的，其实全在同一个模型上说话。
   *
   * 失败不阻塞发言：配错一个成员不该拖死整个房间，回退默认模型并记警告。
   */
  const applyMemberModel = async (controller, room, member, sessionId) => {
    if (!member.provider || !member.model) return;
    if (!controller || typeof controller.selectModel !== "function") {
      member.modelWarning = "宿主不支持为会话单独选择模型，已用默认模型";
      return;
    }
    const wanted = `${member.provider}/${member.model}`;
    const applied = `${wanted}@${sessionId}`;
    if (member.modelApplied === applied) return;
    try {
      const result = await controller.selectModel({
        sessionId,
        provider: member.provider,
        model: member.model,
      });
      const selected = result && result.selected ? result.selected : null;
      if (selected && (selected.provider !== member.provider || selected.model !== member.model)) {
        member.modelWarning = `模型没切到 ${wanted}（当前 ${selected.provider}/${selected.model}）`;
      } else {
        delete member.modelWarning;
      }
      member.modelApplied = applied;
    } catch (error) {
      member.modelWarning = `${wanted} 不可用，已回退默认模型`;
      member.modelApplied = applied; // 同一个错误不反复重试
      if (!member.modelWarned) {
        member.modelWarned = true;
        appendMessage(room, {
          memberId: "system",
          name: "系统",
          role: "system",
          text: `（${member.name} 的模型 ${wanted} 用不了，已回退默认模型：${String((error && error.message) || error)}）`,
        });
      }
    }
  };

  /** 成员 = 真实 agent 会话时，懒创建并复用那条会话。 */
  /**
   * 从一轮会话事件里采集「工具证据」（Collective Memory v1.1）。
   *
   * 真实事件形状（2026-11-25 实测）：
   *   tool/call   { turn, step, callId, name, arguments: "{\"pattern\":\"**\/a.js\"}" }
   *   tool/result { turn, step, message: { toolCallId, isError, content:[{type:"text",text}] } }
   *
   * 两个坑：参数是 JSON **字符串**（不是对象）；错误标记在 data.message.isError。
   * 只采成功的调用——工具失败（文件不存在、权限拒绝）不构成证据。
   */
  const collectEvidence = (events, turnId) => {
    const out = [];
    /** callId -> { tool, target } */
    const pending = new Map();
    const order = [];

    for (const event of Array.isArray(events) ? events : []) {
      if (!event || typeof event.type !== "string") continue;
      const data = event.data || {};

      if (event.type === "tool/call") {
        const tool = String(data.name || data.tool || (data.call && data.call.name) || "");
        if (!tool) continue;
        const key = String(data.callId || data.id || `${order.length}`);
        pending.set(key, { tool, target: targetOf(data), at: new Date().toISOString() });
        order.push(key);
        continue;
      }

      if (event.type === "tool/result") {
        const message = data.message || data;
        const key = String(message.toolCallId || message.callId || data.toolCallId || data.callId || "");
        // 优先按 callId 配对；老形状没有 callId 时按先后取最早的未完成调用
        const resolvedKey = pending.has(key) ? key : order.find((item) => pending.has(item));
        if (!resolvedKey) continue;
        const call = pending.get(resolvedKey);
        pending.delete(resolvedKey);
        const failed = Boolean(data.error) || message.isError === true || data.isError === true;
        if (!failed && call.target) {
          out.push({ ...call, ok: true, turnId });
        }
      }
    }
    return out;
  };

  /** 从工具参数里取一个可读的目标（文件路径 / glob 模式 / 命令）。 */
  const targetOf = (data) => {
    // 参数可能是对象，也可能是 JSON 字符串（真实形状就是字符串）
    let args = data.args || data.input || data.parameters || data.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        return "";
      }
    }
    if (!args || typeof args !== "object") return "";
    for (const key of ["file_path", "path", "pattern", "file", "target", "query", "command", "url"]) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
    }
    return "";
  };

  /**
   * 成员模型能不能读图。
   * 只有模型目录明确声明了 inputModalities 且不含 image 时才算不支持；
   * 没声明（旧目录/未知）按可试处理，交给适配器报错。
   */
  const imageCapability = async (member) => {
    if (!member || !member.provider || !member.model) return true;
    try {
      const llm = ctx.get("llm");
      if (!llm || typeof llm.listModels !== "function") return true;
      const models = await llm.listModels(member.provider);
      const hit = (Array.isArray(models) ? models : [])
        .find((item) => String(item && (item.id ?? item.model)) === String(member.model));
      const modalities = hit && hit.inputModalities;
      if (Array.isArray(modalities) && modalities.length > 0) return modalities.includes("image");
    } catch { /* 查不到就按未知处理 */ }
    return true;
  };

  const ensureMemberSession = async (room, member) => {
    const controller = ctx.get("sessionController");
    if (member.sessionId && member.dirty) {
      // 不确定旧 Session 的收件箱是否被消费过，就不把它当干净会话复用：
      // 换一个新的，上下文由 Room 历史（projection 的最近对话）重建
      const stale = member.sessionId;
      member.replacedSessions = [...(Array.isArray(member.replacedSessions) ? member.replacedSessions : []), stale];
      member.replaced = [...(Array.isArray(member.replaced) ? member.replaced : []),
        { sessionId: stale, at: new Date().toISOString(), reason: member.dirtyReason || "cancelled" }];
      member.needsResumeBrief = true;
      member.sessionId = null;
      member.archived = false;
      member.dirty = false;
      member.dirtyAt = null;
      // 同步状态一起清：重建后的会话就是按最新配置建的
      if (member.session) {
        member.session.syncState = "clean";
        delete member.session.dirtyReason;
        delete member.session.dirtyAt;
      }
      const registry = (() => { try { return ctx.get("workspaceRegistry"); } catch (error) { return null; } })();
      if (registry && typeof registry.archiveSession === "function") {
        void registry.archiveSession(stale, { stopActivity: true }).catch(() => {});
      }
    }
    if (member.sessionId) {
      /**
       * 归档状态**以宿主注册表为准**，不采信 member.archived 这个缓存。
       *
       * 实测（0.183.x）：房间静默结束后成员会话被归档，之后 @ 成员，
       * 宿主 agent/pre-step 发现会话已归档，直接返回 { kind: "reject" }，
       * 整轮以 finish=blocked 结束——正文 0 字、1 秒、4 个事件。
       * 而「会话与会话清理」等路径归档时不会更新我们的缓存，
       * 缓存说"没归档"、注册表说"归档了"，于是每次 followup 都撞墙。
       */
      const registry = (() => {
        try { return ctx.get("workspaceRegistry"); } catch (error) { return null; }
      })();
      const archivedIds = registry && Array.isArray(registry.archivedSessionIds)
        ? registry.archivedSessionIds
        : null;
      const archivedNow = Boolean(member.archived)
        || Boolean(archivedIds && archivedIds.includes(member.sessionId));

      if (archivedNow) {
        let resumed = false;
        if (registry && typeof registry.unarchiveSession === "function") {
          try {
            await registry.unarchiveSession({ sessionId: member.sessionId });
            resumed = true;
          } catch (error) { resumed = false; }
        }
        if (resumed) {
          member.archived = false;
        } else {
          // 叫不醒就换一个新会话：宁可重建上下文，也不要每步都被拒
          const stale = member.sessionId;
          member.replacedSessions = [...(Array.isArray(member.replacedSessions) ? member.replacedSessions : []), stale];
          member.replaced = [...(Array.isArray(member.replaced) ? member.replaced : []),
            { sessionId: stale, at: new Date().toISOString(), reason: "archived" }];
          member.needsResumeBrief = true;
          member.sessionId = null;
          member.archived = false;
        }
      }

      if (member.sessionId) {
        // 用户可能改过成员模型：复用会话时也核一次（内部按 provider/model@sessionId 去重）
        await applyMemberModel(controller, room, member, member.sessionId);
        return member.sessionId;
      }
    }
    if (!controller || typeof controller.create !== "function") {
      throw new Error("宿主没有 sessionController，无法创建成员会话");
    }
    let created;
    try {
      created = await controller.create({ cwd: room.cwd, agentPreset: MEMBER_PRESET });
    } catch (error) {
      // 预设失效意味着成员可能拿到写权限：必须显式告诉用户，不能悄悄降级
      room.presetWarning = String((error && error.message) || error);
      if (!room.presetWarned) {
        room.presetWarned = true;
        appendMessage(room, {
          memberId: "system",
          name: "系统",
          role: "system",
          text: `（只读预设 muse-member 未生效，成员暂时拥有默认权限：${room.presetWarning}）`,
        });
      }
      created = await controller.create({ cwd: room.cwd });
    }
    const sessionId = created && (created.sessionId || created.id);
    if (!sessionId) throw new Error("创建成员会话失败");
    member.sessionId = sessionId;
    try {
      if (typeof controller.rename === "function") {
        await controller.rename({ sessionId, title: `群聊成员 · ${member.name}` });
      }
    } catch (error) { /* 改名失败不影响 */ }
    await applyMemberModel(controller, room, member, sessionId);
    store.persist();
    return sessionId;
  };

  /**
   * 让成员在自己的 agent 会话里跑一轮，等它的 assistant 回复。
   *
   * `memoryText` 是这一轮的记忆块：优先注册成**运行时上下文**（原地替换、不进消息历史）；
   * 宿主不支持时退回老做法——把它拼进提示词。
   */
  /**
   * 把 muse 工具注册到**成员 agent 自己的作用域**。
   *
   * 为什么不能注册在插件 ctx 上：`tools.register()` 会注册到调用者 ctx 的作用域层，
   * 而 agent 只继承 root 的全局工具 + 自己的作用域——插件作域是它的**兄弟**，看不见。
   * 实测：插件侧 restrictableNames 有 59 个含我们的 8 个，agent 侧 19 个一个都没有。
   *
   * 注册在 agent.ctx 上反而更稳：宿主文档写明「restrict 只遮全局工具，
   * scoped registrations remain visible」——成员预设的只读白名单挡不到它们。
   */
  const toolsAttached = new WeakSet();
  const attachMemberTools = (agent, room) => {
    if (!agent || !agent.ctx || toolsAttached.has(agent)) return;
    const rooms = store && store.rooms ? store.rooms : [];
    const out = {};
    /**
     * 只读文件工具（read / glob / grep）也要注册在**成员自己的作域**上。
     *
     * 0.114 把注册从全局挪到 agent.ctx 时，只搬了记忆和对话工具，漏了这一组——
     * 结果成员的 `read` 直接消失，整场讨论都在说「我读不到材料」。
     * 回归测试见 test/member-read-tools.test.mjs。
     */
    try {
      out.read = registerReadOnlyTools(agent.ctx) || {};
    } catch (error) {
      out.read = { registered: [], error: String((error && error.message) || error) };
    }
    try {
      out.memory = registerMemoryTools(agent.ctx, {
        rooms,
        semantic: getSemantic(),
        privateStore: getPrivateStore(),
      });
    } catch (error) {
      out.memory = { registered: [], error: String((error && error.message) || error) };
    }
    try {
      out.room = registerRoomHistoryTools(agent.ctx, { rooms });
    } catch (error) {
      out.room = { registered: [], error: String((error && error.message) || error) };
    }
    /**
     * 提议工具：成员"能提，不能做"。
     *
     * 它不是写权限的入口——调用它只会往 room.proposals 里追加一条记录。
     * 真正的执行在批准之后，由插件侧完成（见 proposals.js 与 approve 路由）。
     */
    try {
      out.propose = registerProposeTools(agent.ctx, {
        rooms,
        onChange: () => {
          try { store.persist(); } catch (error) { /* 落盘失败不影响提议入队 */ }
        },
      });
    } catch (error) {
      out.propose = { registered: [], error: String((error && error.message) || error) };
    }
    toolsAttached.add(agent);
    if (room) room.memberTools = out;
  };

  /** 让成员在自己的 agent 会话里跑一轮，等它的 assistant 回复。 */
  const speakWithAgent = async (room, member, text, options = {}) => {
    const { memoryText = "", identityText = "", images = [], waitedMs = 240000 } = typeof options === "number"
      ? { waitedMs: options }
      : (options || {});
    const controller = ctx.get("sessionController");
    const sessions = ctx.get("sessions");
    const sessionId = await ensureMemberSession(room, member);
    const found = await controller.resolveAgent(sessionId);
    const agent = found && found.agent ? found.agent : found;
    if (!agent || typeof agent.followup !== "function") throw new Error("成员会话没有可用的 agent");
    // 运行时再确认一次预设：拿得到就核对，拿不到不误报
    const preset = found && (found.agentPreset
      || (found.agent && found.agent.session && found.agent.session.agentPreset)
      || (found.agent && found.agent.agentPreset));
    if (typeof preset === "string" && preset !== MEMBER_PRESET) {
      room.presetWarning = `成员会话的预设是 ${preset}，不是 ${MEMBER_PRESET}`;
    }

    // 工具注册在成员自己的作用域里（见 attachMemberTools 的注释）
    attachMemberTools(agent, room);

    // 身份 → 系统提示词 section；记忆 → 运行时上下文快照。两条通道各自独立降级。
    const attached = attachMemoryContext(agent, sessionId, identityText);
    let promptText = text;
    if (attached.attached) {
      setMemoryBlock(sessionId, memoryText);
    } else if (memoryText) {
      // 宿主没有 systemPrompt.context：退回「把记忆拼进提示词」，功能不丢
      promptText = `${memoryText}\n\n${promptText}`;
      if (!room.memoryContextWarning) {
        room.memoryContextWarning = `记忆退回提示词（${attached.reason}）`;
      }
    }
    if (!attached.identity && identityText) {
      // 宿主没有 systemPrompt.section：退回「把身份拼进提示词」
      promptText = `${identityText}\n\n${promptText}`;
      if (!room.identitySectionWarning) {
        room.identitySectionWarning = `身份退回提示词（${attached.reason}）`;
      }
    }

    let imageBlocks = [];
    if (Array.isArray(images) && images.length > 0) {
      if (await imageCapability(member)) {
        imageBlocks = images.map((attachment) => ({ type: "image", attachment }));
      } else {
        // 模型不看图：明确告诉它“用户发了图但你看不到”，别让成员凭空猜内容
        const note = `（用户发来 ${images.length} 张图片，但当前模型 ${member.provider}/${member.model} 不支持图片输入）`;
        promptText = `${note}\n\n${promptText}`;
        if (!room.imageWarning) room.imageWarning = note;
      }
    }

    const before = (eventsOf(sessions.get(sessionId)) || []).length;
    await agent.followup({
      id: sessionId,
      role: "user",
      content: [{ type: "text", text: promptText }, ...imageBlocks],
      source: { kind: "user" },
    });

    const started = Date.now();
    const evidence = [];
    while (Date.now() - started < waitedMs) {
      if (room.stopped) throw new Error("讨论已停止");
      const fresh = (eventsOf(sessions.get(sessionId)) || []).slice(before);
      // 活动感：把这一轮里出现过的工具类事件暴露给客户端
      const toolEvent = fresh.find((event) => typeof event.type === "string" && event.type.indexOf("tool") >= 0);
      // 工具名尽量取出来，客户端就能显示「主张者 正在用 read_file」
      const toolData = toolEvent && toolEvent.data ? toolEvent.data : null;
      const toolName = toolData
        ? (toolData.name || toolData.tool || (toolData.call && toolData.call.name) || null)
        : null;
      room.activity = {
        memberId: member.id,
        name: member.name,
        phase: toolEvent ? "tool" : "thinking",
        tool: toolName,
        since: new Date(started).toISOString(),
      };

      // 一轮结束的标志是 turn/end（工具中途的 assistant/message 不算完成）
      const endEvent = fresh.find((event) => event && event.type === "turn/end");
      if (endEvent) {
        // 结束原因是 error 时不能当成「正常但没内容」：
        // 402 余额不足、429 限流都会走到这里，把原因丢掉会让用户以为模型不想说话。
        const reason = endEvent.data && endEvent.data.reason;
        if (reason && reason.kind === "error" && reason.error) {
          const detail = reason.error;
          const error = new Error(
            String(detail.message || detail.code || "模型调用失败").slice(0, 200),
          );
          error.code = detail.code || "MODEL_ERROR";
          error.status = detail.status;
          throw error;
        }
        // 整轮分类：commentary（中间内容）/ final（最终回复）。
        // 以前只取最后一条 assistant 消息，前面写的分析会被最后一句短话顶掉。
        const timeline = classifyTurnMessages(fresh, assistantTextOf);
        // 本轮的工具证据（只含成功的），供记忆提取判定 Fact
        const collected = collectEvidence(fresh, "");
        evidence.push(...collected);
        const spoken = speakableTextOf(timeline);
        return {
          text: spoken,
          messages: timeline.messages,
          commentary: timeline.commentary,
          evidence,
          /**
           * 这一轮的实况。空回复时必须能回答「为什么没有内容」——
           * 否则只能报「没给出内容」，用户和我们都没法判断是限流、截断，
           * 还是模型只吐了推理。
           */
          detail: {
            finish: (reason && reason.kind) || "unknown",
            stop: (reason && reason.reason) || null,
            events: fresh.length,
            textChars: String(spoken || "").length,
            commentaryChars: String(timeline.commentary || "").length,
          },
        };
      }
      await sleep(500);
    }
    throw new Error("成员会话在等待时间内没有回复");
  };

  /**
   * 续跑/新请求前：把被标脏的成员换到新会话（旧会话归档）。
   * 不确认收件箱是否消费过，就不复用旧 Session。
   */
  const rotateDirtySessions = (room) => {
    let rotated = 0;
    for (const member of room.participants || []) {
      if (!member.dirty) continue;
      const stale = member.sessionId;
      if (stale) {
        member.replacedSessions = [...(Array.isArray(member.replacedSessions) ? member.replacedSessions : []), stale];
        member.replaced = [...(Array.isArray(member.replaced) ? member.replaced : []),
          { sessionId: stale, at: new Date().toISOString(), reason: member.dirtyReason || "cancelled" }];
        member.needsResumeBrief = true;
        const registry = (() => { try { return ctx.get("workspaceRegistry"); } catch (error) { return null; } })();
        if (registry && typeof registry.archiveSession === "function") {
          void registry.archiveSession(stale, { stopActivity: true }).catch(() => {});
        }
      }
      member.sessionId = null;
      member.archived = false;
      member.dirty = false;
      member.dirtyAt = null;
      rotated += 1;
    }
    if (rotated > 0) store.persist();
    return rotated;
  };

  /**
   * 真中断：取消成员会话当前这一轮（保留队列）。
   * 返回是否真的发出了取消；拿不到活跃成员时返回 false。
   */
  const cancelTurn = (room) => {
    const controller = ctx.get("sessionController");
    if (!controller || typeof controller.cancel !== "function") return false;
    const activeId = room.activity && room.activity.memberId;
    const target = (room.participants || []).find((member) => member.id === activeId)
      || (room.participants || []).find((member) => member.sessionId);
    const sessionId = target && target.sessionId;
    if (!sessionId) return false;

    // 正在跑的那一轮：取消要留痕，供续跑核对与迟到结果拒写
    const activeTurn = [...(Array.isArray(room.turns) ? room.turns : [])]
      .reverse()
      .find((turn) => turn && turn.speakerId === target.id && turn.status === "speaking");
    const at = new Date().toISOString();
    const record = {
      sessionId,
      turnId: activeTurn ? activeTurn.id : null,
      // DSH 的 followup 不返回 requestId/deliveryId；这里用 turn.id 当请求标识，deliveryId 记 null
      requestId: activeTurn ? activeTurn.id : null,
      deliveryId: null,
      memberId: target.id,
      memberName: target.name,
      at,
    };
    if (!Array.isArray(room.cancellations)) room.cancellations = [];
    room.cancellations.push(record);
    if (room.cancellations.length > 50) room.cancellations.shift();

    // 被取消这一轮的回执没有结果接上，标成 cancelled，客户端不再显示
    if (activeTurn) {
      for (const message of Array.isArray(room.messages) ? room.messages : []) {
        if (message && message.kind === "ack" && message.turnId === activeTurn.id) message.cancelled = true;
      }
    }

    // 这个成员会话可能还留着被取消的输入：标脏，续跑时不再复用
    target.dirty = true;
    target.dirtyAt = at;
    target.dirtyReason = "cancelled";

    try {
      controller.cancel({ sessionId });
      store.persist();
      return true;
    } catch (error) {
      store.persist();
      return false;
    }
  };

  /** 取消某个房间的待归档任务。 */
  const cancelArchive = (room) => {
    const timer = archiveTimers.get(room.id);
    if (timer) {
      clearTimeout(timer);
      archiveTimers.delete(room.id);
    }
  };

  /** 讨论结束后把成员会话归档，避免侧栏堆积（失败不影响讨论结果）。 */
  const archiveMembers = async (room) => {
    const registry = (() => { try { return ctx.get("workspaceRegistry"); } catch (error) { return null; } })();
    if (!registry || typeof registry.archiveSession !== "function") return;
    const done = [];
    for (const member of room.participants) {
      if (!member.sessionId) continue;
      try {
        await registry.archiveSession(member.sessionId, { stopActivity: true });
        member.archived = true;
        done.push(member.sessionId);
      } catch (error) { /* 归档失败不算错 */ }
    }
    if (done.length > 0) {
      room.archivedSessions = done;
      store.persist();
    }
  };

  /** 闲置一段时间后自动归档成员会话（避免侧栏堆积，又不影响继续插话）。 */
  const scheduleArchive = (room) => {
    cancelArchive(room);
    if (room.superseded) return;
    const timer = setTimeout(() => {
      archiveTimers.delete(room.id);
      if (!room.activeRun && room.status !== "running") archiveMembers(room).catch(() => {});
    }, ARCHIVE_IDLE_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
    archiveTimers.set(room.id, timer);
  };

  /**
   * 会话生命周期统计（首版只统计，不自动 GC）。
   * 归档不等于回收：底层归档会话仍占存储，真正删除要走 DSH 的会话管理。
   */
  /** 旧会话清单：新的 replaced 元数据 + 早期只有 id 的 replacedSessions 一起算。 */
  const replacedEntries = (member) => {
    const entries = Array.isArray(member.replaced) ? member.replaced.slice() : [];
    const known = new Set(entries.map((entry) => entry && entry.sessionId));
    for (const id of Array.isArray(member.replacedSessions) ? member.replacedSessions : []) {
      if (!known.has(id)) entries.push({ sessionId: id, at: null, reason: "legacy" });
    }
    return entries;
  };

  const sessionStats = (rooms, { detail = false } = {}) => {
    let active = 0;
    let replaced = 0;
    let archived = 0;
    let openRooms = 0;
    let oldest = null;
    let dirtyMembers = 0;
    let prunedSessions = 0;
    const list = [];
    for (const room of rooms.values()) {
      if (room.status === "running" || room.status === "paused") openRooms += 1;
      const members = [];
      for (const member of room.participants || []) {
        if (member.sessionId) active += 1;
        const old = replacedEntries(member);
        replaced += old.length;
        if (member.dirty) dirtyMembers += 1;
        if (member.archived) archived += 1;
        prunedSessions += old.filter((entry) => entry && entry.prunedAt).length;
        for (const entry of old) {
          if (entry && entry.at && (!oldest || entry.at < oldest)) oldest = entry.at;
        }
        if (detail) {
          members.push({
            name: member.name,
            sessionId: member.sessionId || null,
            dirty: !!member.dirty,
            archived: !!member.archived,
            replaced: old.length,
            replacedSessions: old.map((entry) => ({
              sessionId: entry.sessionId,
              at: entry.at || null,
              prunedAt: entry.prunedAt || null,
            })),
          });
        }
      }
      if (detail) list.push({ id: room.id, topic: room.topic, status: room.status, members });
    }
    return {
      stats: {
        rooms: rooms.size,
        openRooms,
        activeSessions: active,
        replacedSessions: replaced,
        archivedMembers: archived,
        dirtyMembers,
        prunedSessions,
        oldestReplacedAt: oldest,
        oldestReplacedAgeMs: oldest ? Date.now() - Date.parse(oldest) : null,
      },
      ...(detail ? { rooms: list } : {}),
    };
  };

  /**
   * 可控清理（首版）：只处理已经结束的房间，把超过保留期的旧会话再归档一次并标记 prunedAt。
   * 不删除任何会话数据；dryRun 默认 true。
   */
  const cleanupSessions = async (rooms, { dryRun = true, olderThanMs = 7 * 24 * 60 * 60 * 1000 } = {}) => {
    const now = Date.now();
    const registry = (() => { try { return ctx.get("workspaceRegistry"); } catch (error) { return null; } })();
    const candidates = [];
    for (const room of rooms.values()) {
      if (room.status === "running" || room.status === "paused") continue;
      if (room.status !== "done" && !room.superseded) continue;
      for (const member of room.participants || []) {
        for (const entry of replacedEntries(member)) {
          if (!entry || !entry.sessionId || entry.prunedAt) continue;
          const age = entry.at ? now - Date.parse(entry.at) : Number.POSITIVE_INFINITY;
          if (age < olderThanMs) continue;
          candidates.push({ room, member, entry, age });
        }
      }
    }
    const archived = [];
    if (!dryRun) {
      for (const item of candidates) {
        item.entry.prunedAt = new Date().toISOString();
        archived.push(item.entry.sessionId);
        try {
          if (registry && typeof registry.archiveSession === "function") {
            await registry.archiveSession(item.entry.sessionId, { stopActivity: true });
          }
        } catch (error) { /* 归档失败不影响统计 */ }
        item.room.prunedSessions = (item.room.prunedSessions || 0) + 1;
      }
      if (candidates.length > 0) store.persist();
    }
    return {
      dryRun,
      olderThanMs,
      candidates: candidates.length,
      archived: archived.length,
      sessions: dryRun ? candidates.map((item) => item.entry.sessionId) : archived,
      note: "归档不释放存储；真正删除旧会话需要在 DSH 会话管理里操作",
    };
  };

  /** 引擎退出时：所有房间停掉、成员归档。 */
  const shutdown = () => {
    for (const room of store.rooms.values()) {
      room.stopped = true;
      cancelArchive(room);
      archiveMembers(room).catch(() => {});
    }
    store.persist();
  };

  return {
    ensureMemberSession,
    speakWithAgent,
    cancelTurn,
    rotateDirtySessions,
    cancelArchive,
    scheduleArchive,
    archiveMembers,
    shutdown,
    sessionStats,
    cleanupSessions,
    archiveTimers,
  };
}
