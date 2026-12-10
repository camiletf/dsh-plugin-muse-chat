/**
 * Muse 群聊 · 调度器（P1）
 *
 * 一次用户请求怎么被拆成一轮轮发言：
 *   runRoom（开场+接话+追问+主动插话） / runAfterInterject（点名路由）
 *   resumePaused（用户暂停后继续） / runInterrupted（进程中断后续跑）
 * 它只通过 bridge 调 agent、通过 projection 拿上下文、通过 prompts 拿提示词。
 */

import {
  DEPTH_PLAN,
  CHAT_DEPTH_PLAN,
  CHIME_BUDGET,
  CHAT_FOLLOW_UPS,
  MENTION_BUDGET,
  ROOM_TURN_BUDGET,
} from "./contracts.js";
import { sleep, openStream, extractRefs, bodyOf } from "./util.js";
import * as prompts from "./prompts.js";
import { convergenceOf } from "./convergence.js";
import { shouldAutoFinalize } from "./finalize-trigger.js";
import { decideDeterministic, fallbackRoute, planSpeakers, LAYER, SCOPE, EXECUTION } from "./mode.js";
import { routeMessage } from "./routing.js";
import { pickRecorderModel } from "./finalize.js";
import { noteUserMessage, noteSpeaker, eligibleSpeakers } from "./participation.js";
import { memoryWorthKeeping } from "./finalize-trigger.js";

/** 一次性 Plan 期间被 @ 追加上限：避免两个人互相点名把「只说一次」变成无限讨论。 */
const PLAN_MENTION_EXTRA = 2;

/** @param {{ ctx: object, store: object, turns: object, bridge: object, projection: object, finalize: object, workspace: object }} deps */
export function createScheduler({ ctx, store, turns, bridge, projection, finalize, workspace, topics, semantic = null }) {
  const { rooms, persist: persistRooms } = store;
  const { appendMessage, openTurn, taskOf } = turns;

  /** 正在自动整理的房间：轮询会反复触发检查，用它挡住重复进入。 */
  const autoSummarizing = new Set();

  /** 正在进行的 Topic（只用来告诉 L1「用户在不在某个 Topic 里」）。 */
  const activeTopicOf = (room) => {
    const run = room && room.activeTopicRun;
    if (!run) return null;
    return { trigger: run.trigger, topic: room.topic };
  };

  /**
   * 路由调用该用哪个模型。
   *
   * 必须显式指定 provider/model：真机实测不给这两个字段时，宿主**不报错、
   * 只返回空流**（`textChars=0 / reasoningChars=0`），和"模型没说话"无法区分，
   * 结果就是每一次路由都静默降级成 response——Topic 永远开不起来。
   *
   * 挑选顺序与记录员一致（`pickRecorderModel`：优先 flash 类），
   * 成员都没配模型时退回宿主目录里的第一个可用模型。
   */
  const resolveRouteModel = async (llm, room) => {
    let who = pickRecorderModel(room && room.participants);
    if (who) return who;
    try {
      const providers = (typeof llm.listProviders === "function" ? llm.listProviders() : []) || [];
      for (const provider of providers) {
        const models = await llm.listModels(provider.id ?? provider.name);
        const model = Array.isArray(models) && models.length > 0
          ? (models[0].id ?? models[0].model ?? models[0]) : null;
        if (model) return { provider: String(provider.id ?? provider.name), model: String(model) };
      }
    } catch { /* 拿不到就让 judgeIntent 快速降级，别把对话卡住 */ }
    return null;
  };

  /**
   * 统一路由入口（v1.32）：L0 确定性 → L1 语义 → 校验。
   *
   * 以前这里是 `decideExecution(text, {mentionedCount})`——三张正则词表。
   * 词表判断的是"用户说了哪个词"，而真正要判断的是"用户希望 Agent 如何协作"，
   * 所以现在除了 @ / @all / /topic 这些无歧义信号，其余一律交给一次模型判断。
   *
   * 路由失败**永远不会抛错**：最差落到 response + auto。
   */
  const resolveRoute = async (room, text, mentioned = [], explicit = null) => {
    const llm = ctx.get("llm");
    try {
      const who = await resolveRouteModel(llm, room);
      if (who) room.routeModel = `${who.provider}/${who.model}`;
      return await routeMessage(llm, {
        text,
        mentions: mentioned,
        participants: Array.isArray(room && room.participants) ? room.participants : [],
        activeTopic: activeTopicOf(room),
        explicit,
        provider: who ? who.provider : null,
        model: who ? who.model : null,
      });
    } catch (error) {
      return {
        ...fallbackRoute(`route-failed:${String((error && error.message) || error).slice(0, 60)}`),
        degraded: ["route-failed"],
      };
    }
  };

  /**
   * 讨论收敛后自动整理一次结论。
   *
   * 为什么要自动：讨论跑完 7 轮、出现了方案/质疑/验收疑问，但没有收敛——
   * 用户得自己去找「整理结论」。判断条件在 finalize-trigger.js，这里只负责执行。
   *
   * 不 await：整理要调 3 次模型（结论/记忆/关系），不能把「讨论结束」的响应拖住。
   * 客户端每 1.5–2.5 秒轮询房间，结果出来了会自动显示。
   */
  /**
   * 自动整理。
   *
   * 每次调用都写 room.lastAutoSummarize —— **包括每一个提前返回的分支**。
   * 为什么必须这样：这个函数有 5 个静默返回点，「为什么没整理」曾经完全不可观测，
   * 只能靠猜（猜错过一次：以为是守卫没清，其实 finally 里清得好好的）。
   */
  const noteAutoSummarize = (room, detail) => {
    try { room.lastAutoSummarize = { at: new Date().toISOString(), ...detail }; } catch { /* 忽略 */ }
  };

  const autoSummarize = (room, { forceMemory = false } = {}) => {
    if (!room) return;
    if (autoSummarizing.has(room.id)) {
      noteAutoSummarize(room, { skipped: "busy", forceMemory });
      return;
    }
    if (typeof finalize?.summarize !== "function") {
      noteAutoSummarize(room, { skipped: "no-finalize", forceMemory });
      return;
    }
    const verdict = shouldAutoFinalize(room);
    const memoryOnly = forceMemory && !verdict.should;
    if (!verdict.should && !memoryOnly) {
      noteAutoSummarize(room, { skipped: "verdict", forceMemory, verdictShould: verdict.should });
      return;
    }
    if (memoryOnly) {
      const messages = Array.isArray(room.messages) ? room.messages : [];
      const lastId = messages.length > 0 ? messages[messages.length - 1].id : "";
      if (lastId && room.memoryLastMessageId === lastId) {
        noteAutoSummarize(room, { skipped: "same-message", forceMemory, memoryOnly, lastId });
        return;
      }

      // 价值门槛：一句「今天天气不错」不该启动整套结构化提取
      const lastUser = [...messages].reverse().find((message) => message && message.memberId === "you");
      const worth = memoryWorthKeeping({ text: lastUser ? bodyOf(lastUser) : "", room });
      if (!worth.keep) {
        noteAutoSummarize(room, { skipped: "low-value", forceMemory, memoryOnly, reason: worth.reason });
        return;
      }
    }
    const llm = ctx.get("llm");
    if (!llm || typeof llm.stream !== "function") {
      noteAutoSummarize(room, { skipped: "no-llm", forceMemory, memoryOnly });
      return;
    }
    const runMessages = Array.isArray(room.messages) ? room.messages : [];
    noteAutoSummarize(room, {
      skipped: "none",
      forceMemory,
      memoryOnly,
      verdictShould: verdict.should,
      messageCount: runMessages.length,
      lastId: runMessages.length > 0 ? runMessages[runMessages.length - 1].id : "",
    });
    autoSummarizing.add(room.id);
    const messages = Array.isArray(room.messages) ? room.messages : [];
    const lastUserIndex = messages.reduce(
      (acc, message, index) => (message && message.memberId === "you" ? index : acc),
      -1,
    );
    const lastUser = [...messages].reverse().find((message) => message && message.memberId === "you");
    room.activity = { name: "记录员", phase: "summarizing", since: new Date().toISOString() };
    store.persist();

    Promise.resolve()
      .then(() => finalize.summarize(room, llm, {
        from: lastUserIndex >= 0 ? lastUserIndex : 0,
        origin: (lastUser && lastUser.text) || room.topic,
      }, memoryOnly ? { only: "memory" } : {}))
      .catch(() => { /* 自动整理失败不打扰用户；状态已经记在 room.jobs 上 */ })
      .finally(() => {
        room.activity = null;
        autoSummarizing.delete(room.id);
        store.persist();
      });
  };
  const { speakWithAgent, cancelArchive, scheduleArchive, rotateDirtySessions } = bridge;
  const { summarize } = finalize;
  const { findWorkspaceFile, readWorkspaceText } = workspace;

  const speakOnce = async (room, member, queue, item, reason, llm) => {
    // 全场发言计数必须在「每一次真正发言」时累加：
    // 以前只有 runQueue 加，一次性 Plan（solo/panel/mention）全程是 0，
    // 导致 pickSolo 的座次轮转永远停在第一个人，ROOM_TURN_BUDGET 也管不住它们。
    room.totalTurns = (room.totalTurns || 0) + 1;
    // 回执已删除：轮次一开就把「谁在处理」写进 activity，前端据此显示真实状态
    // （建会话 / 调模型 / 调工具的进度由 bridge 后续覆盖，这里只补最早的空档）
    room.activity = {
      memberId: member.id,
      name: member.name,
      phase: "thinking",
      tool: null,
      since: new Date().toISOString(),
    };
    const turn = openTurn(room, member, reason, item && item.taskId);
    const started = Date.now();
    turn.status = "speaking";
    try {
      // v1.2：有语义层就走异步投影（relevant 用 embedding + reranker）；
      // 语义层不可用或出错时 projection 内部会退回同步路径。
      const seen = semantic && typeof projection.speakContextAsync === "function"
        ? await projection.speakContextAsync(room, member, reason, semantic)
        : projection.speakContext(room, member, reason);
      const { transcript, others, rawUser, reviewStyle, followUp, chime, block } = seen;
      turn.mode = "agent";
      // 记忆块与身份段都从提示词里拿出来（v1.5 第 ①② 层）
      // 这里只取文本，真正的注入在 bridge 里做：身份→系统提示词 section，记忆→运行时上下文
      const memoryText = prompts.memoryBlockText(block) || "";
      const identityText = prompts.speechIdentity({ member, others, style: room.style });
      const prompt = prompts.speechPrompt({
        member,
        others,
        topic: room.topic,
        transcript,
        block: null,
        omitIdentity: true,
        style: room.style,
        reason,
        action: room.planAction,
      });
      // 换过会话的成员第一次发言：补一份恢复上下文（Room 是事实源，会话只是执行上下文）
      let brief = null;
      if (member.needsResumeBrief) {
        brief = projection.resumeBrief(room, member);
        member.needsResumeBrief = false;
      }
      const agentPrompt = brief ? `${brief}\n\n${prompt}` : prompt;
      /**
       * 用户发的图片：只给每个成员投递一次（按 requestId 去重）。
       * 成员会话是持久的，第一次看到后图片就在它的上下文里了；每轮都塞会重复计费。
       */
      const pendingImages = room.lastRequestImages;
      const images = pendingImages
        && pendingImages.requestId
        && Array.isArray(pendingImages.images)
        && member.imageDeliveredFor !== pendingImages.requestId
        ? pendingImages.images
        : [];
      if (images.length > 0) member.imageDeliveredFor = pendingImages.requestId;
      const turnPromise = speakWithAgent(room, member, agentPrompt, { memoryText, identityText, images });
      turnPromise.catch(() => {});
      let saidByAgent = "";
      let turnDetail = null;
      try {
        // v1.1：发言结果带上了本轮的工具证据，落在 turn 上供记忆提取判定 Fact
        const outcome = await turnPromise;
        if (outcome && typeof outcome === "object") {
          saidByAgent = outcome.text || "";
          // 本轮分过类的完整消息：final / commentary 都留着
          if (Array.isArray(outcome.messages) && outcome.messages.length > 0) {
            turn.messages = outcome.messages;
          }
          // 过程消息单独存：现在不当作群里的话展示，但不能丢
          if (Array.isArray(outcome.commentary) && outcome.commentary.length > 0) {
            turn.commentary = outcome.commentary;
          }
          if (outcome.detail) turnDetail = outcome.detail;
          if (Array.isArray(outcome.evidence) && outcome.evidence.length > 0) {
            turn.toolEvidence = outcome.evidence.map((item) => ({ ...item, turnId: turn.id }));
          }
        } else {
          saidByAgent = outcome || "";
        }
      } catch (error) {
        // 调用失败（余额不足 / 限流 / 模型报错）：写清真实原因，别让用户去猜
        const code = (error && error.code) || "call-failed";
        const message = String((error && error.message) || error).slice(0, 200);
        turn.status = "failed";
        turn.error = code;
        turn.errorMessage = message;
        const failedTask = taskOf(room, turn);
        if (failedTask) {
          failedTask.status = "failed";
          failedTask.error = code;
          failedTask.endedAt = new Date().toISOString();
        }
        appendMessage(room, {
          memberId: member.id,
          name: member.name,
          role: member.role,
          text: `（${member.name} 调用失败：${message}${code ? " · " + code : ""}）`,
        });
        return turn;
      }
      if (room.planKind === "debate") topics.countTurn(room);
      // 这一轮在等待期间被取消/中断：即使模型后来把结果送回来，也不写进有效时间线
      if (turn.status === "interrupted" || room.stopped) {
        turn.status = "interrupted";
        turn.error = turn.error || "cancelled";
        const cancelledTask = taskOf(room, turn);
        if (cancelledTask && cancelledTask.status === "running") {
          cancelledTask.status = "interrupted";
          cancelledTask.endedAt = null;
        }
        return turn;
      }
      const full = String(saidByAgent || "").trim();
      // v1.5.3：不再按字数硬截断。
      // 不再有任何按字数的截断（v1.5.5 去掉了 toChatLine）：
      // 模型说什么就展示什么，密度交给客户端（长气泡默认折叠，内容不丢）。
      const said = full;
      // 引用抽出来放卡片里，正文只留结论
      const refs = extractRefs(full)
        .slice(0, 4);
      const explicitlyPassed = !!said && said.indexOf("[pass]") === 0;
      if (!explicitlyPassed && !said) {
        /**
         * finish=stop 且一个字都没有 —— 这不是失败，是模型"没有补充"。
         *
         * 实测依据：房间里 Kimi 连续成功 4 次后，出现两次 1.1s 的空回复，
         * 而它前一轮刚说了 12 秒、把话题讲完了。把这种情况记成失败会让
         * 用户收到「连续 2 次没有返回内容，建议换模型」的错误建议。
         * 真正的失败（限流、截断、报错）走的是上面的 catch，finish 不会是 stop。
         */
        const silent = turnDetail && turnDetail.finish === "stop" && turnDetail.textChars === 0;
        if (silent) {
          turn.status = "silent";
          turn.detail = turnDetail;
          turn.ms = Date.now() - started;
          const silentTask = taskOf(room, turn);
          if (silentTask && silentTask.status === "running") {
            silentTask.status = "skipped";
            silentTask.endedAt = new Date().toISOString();
          }
          member.failStreak = 0;
          persistRooms();
          return turn;
        }
        // 其余空回复（截断 / 未知 finish）：这是失败，不是「没有新内容」
        turn.status = "failed";
        turn.error = turn.error && turn.error !== "empty-reply" ? turn.error : "empty-reply";
        const failedTask = taskOf(room, turn);
        if (failedTask) {
          failedTask.status = "failed";
          failedTask.error = turn.error;
          failedTask.endedAt = new Date().toISOString();
        }
        turn.ms = Date.now() - started;
        turn.detail = turnDetail;
        /**
         * 光说「没给出内容」没法诊断。把 finish 原因、正文字数、事件数一起报出来：
         *   finish=stop 且 0 字  → 模型确实返回了空正文
         *   finish=length        → 被 maxTokens 截断
         *   textChars=0 但有 commentary → 内容全被分到"过程消息"里了
         */
        const why = turnDetail
          ? `finish=${turnDetail.finish}${turnDetail.stop ? "/" + turnDetail.stop : ""}`
            + ` · 正文 ${turnDetail.textChars} 字`
            + (turnDetail.commentaryChars ? ` · 过程 ${turnDetail.commentaryChars} 字` : "")
            + ` · ${turnDetail.events} 个事件`
          : "";
        const record = appendMessage(room, {
          memberId: member.id,
          name: member.name,
          role: member.role,
          text: `（${member.name} 这次没给出内容${why ? "：" + why : ""}，已跳过）`,
        });
        turn.messageId = record.id;
        member.failStreak = (member.failStreak || 0) + 1;
        if (member.failStreak === 2) {
          appendMessage(room, {
            memberId: "system",
            name: "系统",
            role: "system",
            text: `（${member.name} 的模型 ${member.model || "?"} 连续 2 次没有返回内容，建议在设置里换一个模型）`,
          });
        }
        persistRooms();
        return turn;
      }
      if (explicitlyPassed) {
        // 这是「本轮没有新内容」这个事实，不是结束信号
        member.noNewInfo = (member.noNewInfo || 0) + 1;
        member.passStreak = member.noNewInfo;
        member.passed = true;
        turn.status = "no_new_info";
        turn.ms = Date.now() - started;
        const skipTask = taskOf(room, turn);
        if (skipTask) {
          skipTask.status = "skipped";
          skipTask.endedAt = new Date().toISOString();
        }
        return turn;
      }
      member.failStreak = 0;
      member.passStreak = 0;
      member.noNewInfo = 0;
      member.passed = false;
      const record = appendMessage(room, {
        memberId: member.id,
        name: member.name,
        role: member.role,
        mode: "agent",
        kind: "result",
        text: said,
        ...(refs.length > 0 ? { refs } : {}),

        // 本轮的过程消息（commentary）：不混进气泡，单独挂在消息上供界面弱化展示
        ...(Array.isArray(turn.commentary) && turn.commentary.length > 0
          ? { commentary: turn.commentary.slice(0, 6) }
          : {}),
      });
      turn.messageId = record.id;
      turn.status = "spoken";
      // v1.27 修正：真正发言了才算参与本次交流。
      // 以前把它挂在队列项的 member.messageId 上，那个条件永远不会成立，
      // 导致 exchange.speakers 恒为空、参与过滤变成空操作。
      try { noteSpeaker(room, turn.speakerName); } catch { /* 记账失败不影响发言 */ }

      turn.ms = Date.now() - started;
      const doneTask = taskOf(room, turn);
      if (doneTask) {
        doneTask.status = "done";
        doneTask.resultId = record.id;
        doneTask.endedAt = new Date().toISOString();
        doneTask.ms = turn.ms;
      }
      persistRooms();

      // 主动插话只属于讨论：一次性 Plan 说完就停，不能借这条把「只说一次」变成多轮
      if (room.planKind === "debate" && !reviewStyle && (room.chimeBudget ?? CHIME_BUDGET) > 0) {
        const spokenIds = new Set(room.messages.slice(-3).map((message) => message.memberId));
        const lastSpeakerId = (room.messages[room.messages.length - 1] || {}).memberId;
        const eligible = room.participants.filter((item) => item.id !== member.id && item.id !== lastSpeakerId);
        const candidate = eligible.find((item) => !spokenIds.has(item.id)) || eligible[0];
        if (candidate) {
          room.chimeBudget = (room.chimeBudget ?? CHIME_BUDGET) - 1;
          queue.push({ member: candidate, round: 0, reason: "chime" });
        }
      }

      // 不再扫描正文里的「@你」来决定房间是否等待用户。
      // 文本里的 @你 可能只是称呼、提问或一条建议，和「执行真的被用户输入阻塞」是两件事；
      // 一个成员提出非阻塞问题，也不该把其他成员的发言队列清空。
      // 需要用户介入时，只能由结构化信号表示（见 docs/specs「TurnOutcome」），而不是正则。
      // @点名 = 派活：受独立预算限制，避免两个人无限对呛
      if (!room.mentionBudget) room.mentionBudget = MENTION_BUDGET;
      for (const candidate of room.participants) {
        if (candidate.id === member.id) continue;
        if (!said.includes("@" + candidate.name)) continue;
        if (queue.some((pending) => pending.member.id === candidate.id)) continue;
        if (!room.mentionBudget) {
          appendMessage(room, {
            memberId: "system",
            name: "系统",
            role: "system",
            text: `（互相点名已达 ${MENTION_BUDGET} 次上限，讨论到此结束；想继续可以直接插话）`,
          });
          break;
        }
        room.mentionBudget -= 1;
        candidate.passed = false;
        candidate.noNewInfo = 0;
        // 一次性 Plan（panel/solo/mention）传进来的 item 是 null：这里不能直接读 item.round
        queue.push({ member: candidate, round: ((item && item.round) || 0) + 1, reason: "mention" });
      }
    } catch (error) {
      // 用户暂停导致的取消不是「失败」：不往聊天里写错误，只把这一轮标成中断
      if (room.stopped || room.pausedByUser) {
        turn.status = "interrupted";
        turn.error = "paused";
        turn.ms = Date.now() - started;
        const pausedTask = taskOf(room, turn);
        if (pausedTask) {
          pausedTask.status = "interrupted";
          pausedTask.endedAt = null;
        }
      } else {
        const record = appendMessage(room, {
          memberId: member.id,
          name: member.name,
          role: member.role,
          text: `（发言失败：${String((error && error.message) || error)}）`,
        });
        turn.status = "failed";
        turn.messageId = record.id;
        turn.error = String((error && error.message) || error);
        turn.ms = Date.now() - started;
      }
    }
    return turn;
  };

  /**
   * 跑一个队列。整场讨论和「插话后只让相关成员接话」共用这一个循环，
   * 区别只在传入的队列和 maxTurns。
   */

  const runQueue = async (room, queue, { maxTurns, reason, llm, deadline }) => {
    let turns = 0;
    while (queue.length > 0 && turns < maxTurns) {
      if (room.stopped) {
        // 暂停：把还没轮到的人记下来，「继续」时从这儿接着跑
        room.pendingQueue = queue.map((item) => ({
          memberId: item.member.id,
          reason: item.reason,
          round: item.round,
        }));
        break;
      }
      if (deadline && Date.now() > deadline) break;
      if ((room.totalTurns || 0) >= ROOM_TURN_BUDGET) break;
      const item = queue.shift();
      const member = item.member;
      // 开场/接话/被点名/插话都必须接；只有「轮转发起」才跳过没话说的成员
      const mustSpeak = item.reason !== "round";
      if (!mustSpeak && member.passed) continue;
      turns += 1;
      await speakOnce(room, member, queue, item, item.reason || reason, llm);
      persistRooms();
      // 同一个人连续两次没有新内容：把他从后续派活里摘掉，但不终止整场
      if ((member.noNewInfo || 0) >= 2) {
        member.passed = true;
      }
    }
    return turns;
  };

  /** 讨论收敛时补一条系统消息，解释为什么停下。 */
  const noteStale = (room, text) => {
    room.stopReason = "stale";
    const last = room.messages[room.messages.length - 1];
    if (last && last.memberId === "system") return;
    appendMessage(room, { memberId: "system", name: "系统", role: "system", text });
    persistRooms();
  };

  /** 整场讨论：全员 × 轮次。 */
  const runRoom = async (room, presetRoute = null) => {
    const llm = ctx.get("llm");
    if (room.activeRun) return;
    cancelArchive(room);
    room.activeRun = true;
    try {
      if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
      const basePlan = DEPTH_PLAN[room.depth] || DEPTH_PLAN.standard;
      const chatPlan = CHAT_DEPTH_PLAN[room.depth] || CHAT_DEPTH_PLAN.standard;
      const plan = room.style === "chat"
        ? { ...basePlan, maxTurns: chatPlan.maxTurns, wallMs: chatPlan.wallMs }
        : basePlan;
      room.maxTurns = plan.maxTurns;
      const deadline = Date.now() + plan.wallMs;

      /**
       * 开场只有两步：主张者开场 → 一位对手接一次。
       * 之后完全由 @点名驱动（谁被点名谁接），不再「每轮全员发言」。
       */
      const queue = [];
      if (room.style === "review") {
        // 评审：主张者开场，一位对手接一次，之后交给 @点名
        const opener = room.participants[0];
        if (opener) queue.push({ member: opener, round: 0, reason: "opening" });
        const challenger = room.participants.find((participant) => participant.id !== (opener && opener.id)
          && participant.role === "反驳")
          || room.participants.find((participant) => participant.id !== (opener && opener.id));
        if (challenger && room.participants.length > 1) {
          queue.push({ member: challenger, round: 0, reason: "challenge" });
        }
      } else {
        // 闲聊：每个人各说一次（补充不同侧面），再挑 1-2 个没展开的点追问一句
        for (const participant of room.participants) {
          queue.push({ member: participant, round: 0, reason: "opening" });
        }
        const followUps = Math.min(CHAT_FOLLOW_UPS, room.participants.length);
        for (let index = 0; index < followUps; index += 1) {
          queue.push({ member: room.participants[index], round: 0, reason: "followup" });
        }
      }

      /**
       * 首条消息也走路由（v1.28 / v1.32 接入 L1）。
       *
       * 以前路由只接在 runAfterInterject 上：房间的第一条消息走 runRoom，
       * @某个成员会被完全无视，固定变成"主张者 + 一位对手"两人发言。
       */
      try {
        const userMessage = [...room.messages].reverse()
          .find((message) => message && message.memberId === "you");
        const firstText = String(bodyOf(userMessage) || "");
        const mentionedNames = room.participants
          .filter((participant) => participant && participant.name && firstText.includes("@" + participant.name))
          .map((participant) => participant.name);
        // 调用方（executePlan）通常已经路由过一次，直接复用，避免同一句问两次模型
        const firstRoute = presetRoute || await resolveRoute(room, firstText, mentionedNames);
        room.lastRoute = {
          at: new Date().toISOString(), ...firstRoute,
          text: firstText.slice(0, 60), entered: true, source: "runRoom",
        };
        noteUserMessage(room, { text: firstText, at: Date.now() });

        if (firstRoute.recipientScope === SCOPE.mentioned && mentionedNames.length > 0) {
          queue.length = 0;
          for (const participant of room.participants) {
            if (mentionedNames.includes(participant.name)) {
              queue.push({ member: participant, round: 0, reason: "opening" });
            }
          }
        } else if (firstRoute.recipientScope === SCOPE.all) {
          queue.length = 0;
          for (const participant of room.participants) {
            queue.push({ member: participant, round: 0, reason: "opening" });
          }
        }
        /**
         * Topic：首条消息就要持续协作。
         *
         * 开场队列本来就是"全员各说一次 + 追问"，已经是一次多轮推进，
         * 所以这里**不重排队列**，只把 Topic 实例挂上去（可观测 + 让后续
         * 消息知道当前在一个 Topic 里），结束时清掉。
         */
        if (firstRoute.executionType === EXECUTION.topic) {
          room.activeTopicRun = {
            at: new Date().toISOString(),
            trigger: firstText.slice(0, 60),
            rounds: 1,
            source: "runRoom",
          };
        }
      } catch { /* 路由失败时保持原队列 */ }

      const usedTurns = await runQueue(room, queue, {
        maxTurns: plan.maxTurns,
        reason: "opening",
        llm,
        deadline,
      });

      if (!room.stopReason && usedTurns >= plan.maxTurns) {
        room.stopReason = "budget";
        appendMessage(room, {
          memberId: "system",
          name: "系统",
          role: "system",
          text: `（已达本场 ${plan.maxTurns} 条发言上限，讨论到此结束；想继续可以直接插话）`,
        });
      }

      // 收敛：最近几条都在重复已有内容 / 都没话可说 → 体面结束（预算优先，其次收敛）
      if (!room.stopReason) {
        const convergence = convergenceOf(room);
        if (convergence.converged) {
          room.stopReason = "converged";
          appendMessage(room, {
            memberId: "system",
            name: "系统",
            role: "system",
            text: convergence.reason === "silence"
              ? "（大家都没新东西可说了，讨论收束）"
              : `（最近 ${convergence.count} 条发言和前面高度重复，按当前结论收束）`,
          });
          persistRooms();
        }
      }

      // 没被点名、也没人接话时的说明
      const spoken = room.messages.filter((message) => message.memberId && message.memberId !== "you" && message.memberId !== "system");
      if (spoken.length === 0) {
        noteStale(room, "（没有人有可说的内容，讨论到此结束）");
      } else {
        // 谁全程没发过言：明确告诉用户怎么把它叫进来（点名驱动下它就该待命）
        const spokeIds = new Set(spoken.map((message) => message.memberId));
        const idle = room.participants.filter((participant) => !spokeIds.has(participant.id));
        if (idle.length > 0) {
          appendMessage(room, {
            memberId: "system",
            name: "系统",
            role: "system",
            text: `（${idle.map((participant) => participant.name).join("、")} 还没发言 —— 在输入框 @${idle[0].name} 可以叫它接话）`,
          });
        }
        const mentionedMember = room.messages.some((message) => room.participants.some((participant) =>
          participant.name && String(bodyOf(message) || "").includes("@" + participant.name)));
        if (!mentionedMember && !room.awaitingUser) {
          room.stopReason = room.stopReason || "quiet";
          persistRooms();
        }
      }
      if (room.pausedByUser) {
        room.stopReason = "paused";
        appendMessage(room, {
          memberId: "system",
          name: "系统",
          role: "system",
          text: "（已暂停：点「继续」让成员接着说，或直接发言推进）",
        });
        persistRooms();
      } else {
        await summarize(room, llm);
      }
    } catch (error) {
      appendMessage(room, {
        memberId: "system",
        name: "系统",
        role: "system",
        text: `（讨论无法启动：${String((error && error.message) || error)}）`,
      });
    }
    room.activity = null;
    room.activeRun = false;
    room.status = room.pausedByUser ? "paused" : "done";
    // Topic 结束：清掉执行期间的临时记录，Room 回到普通群聊（不写任何持久状态）
    if (room.activeTopicRun) {
      room.lastTopicRun = { ...room.activeTopicRun, endedAt: new Date().toISOString() };
      room.activeTopicRun = null;
    }
    if (!room.pausedByUser && topics.active(room)) {
      topics.close(
        room,
        room.stopReason === "interrupted" ? "stopped" : "concluded",
        room.stopReason || null,
      );
    }
    room.updatedAt = new Date().toISOString();
    persistRooms();
    if (room.resumeAfterPause && room.pausedByUser) {
      // 暂停收尾期间用户已经点了继续：直接接上
      room.resumeAfterPause = false;
      resumePaused(room).catch(() => {});
      return;
    }
    scheduleArchive(room);
  };

  /**
   * 插话后的续跑：只为「被点名的人」排队，不重跑整场。
   * 没人被点名时，让最后发言的人接用户的话。
   */
  const runAfterInterject = async (room, text, mentioned = [], presetRoute = null) => {
    const llm = ctx.get("llm");
    const mentionedList = Array.isArray(mentioned) ? mentioned.filter(Boolean) : [];
    /**
     * 入口就记路由（v1.28 / v1.32）。
     *
     * 以前 `lastRoute` 写在 activeRun 守卫**之后**——被挡住时完全不可观测，
     * 真机排查时看到的是"lastRoute 空 + 两个人发言"，分不清是没路由还是首轮内容。
     *
     * 这里只记 **L0** 的判定（0 次模型调用）：被挡住时不该为了诊断白花一次调用。
     * 真正跑起来之后会用完整路由（含 L1）覆盖它，`layer` 字段区分。
     */
    try {
      const l0 = presetRoute || decideDeterministic({ text, mentions: mentionedList });
      room.lastRoute = {
        at: new Date().toISOString(),
        layer: LAYER.L0,
        ...(l0 || {
          executionType: EXECUTION.response,
          recipientScope: SCOPE.auto,
          members: [],
          reason: "pending-l1",
        }),
        text: String(text || "").slice(0, 60),
        entered: true,
        skipped: room.activeRun ? "busy" : "",
      };
    } catch { /* 诊断失败不影响插话 */ }
    if (room.activeRun) return;
    cancelArchive(room);
    room.activeRun = true;
    try {
      if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
      /**
       * Lead Dispatcher（v1.25 → v1.32）：决定这一次谁来回答、以及要不要持续推进。
       *
       * 三件事一次做完：
       *   · @成员 / @多人 → 指定成员分别响应（L0，0 次调用）
       *   · 全员召集       → 全员各响应一次（L0 或 L1）
       *   · 其余          → L1 判断「各答各的」还是「互相接话」（1 次轻量调用）
       *
       * 只改「谁说话、说几轮」，不改任何执行引擎。
       */
      const route = presetRoute || await resolveRoute(room, text, mentionedList);
      room.lastRoute = { at: new Date().toISOString(), ...route, text: String(text || "").slice(0, 60) };
      // Adaptive Participation：记这次用户消息属于哪一次交流
      try { noteUserMessage(room, { text, at: Date.now() }); } catch { /* 记账失败不影响插话 */ }

      const { speakers, topicRound } = planSpeakers(route, {
        participants: room.participants,
        mentioned: mentionedList,
        text,
      });
      if (speakers.length === 0) {
        const lastSpeaker = [...room.messages].reverse()
          .find((message) => message.memberId && message.memberId !== "you" && message.memberId !== "system");
        const fallback = (lastSpeaker && room.participants.find((item) => item.id === lastSpeaker.memberId))
          || room.participants[0];
        if (fallback) speakers.push(fallback);
      }
      /**
       * 参与过滤（v1.27）：auto 路径下，只让**已参与本次交流**的成员发言。
       *
       * 保守规则：过滤后如果一个人都不剩，就退回原候选——
       * 宁可多问一句，也不要因为记账缺失让房间彻底沉默。
       */
      if (route.recipientScope === SCOPE.auto) {
        try {
          const eligible = eligibleSpeakers(room, { participants: room.participants, scope: "auto" });
          if (eligible.speakers.length > 0) {
            const allowed = new Set(eligible.speakers);
            const filtered = speakers.filter((member) => member && allowed.has(member.name));
            if (filtered.length > 0 && filtered.length < speakers.length) {
              speakers.length = 0;
              for (const member of filtered) speakers.push(member);
              room.lastParticipationFilter = { at: new Date().toISOString(), kept: filtered.map((m) => m.name), reason: eligible.reason };
            }
          }
        } catch { /* 过滤失败不影响插话 */ }
      }

      const queue = speakers.map((member) => {
        member.passed = false;
        return { member, round: 0, reason: "interject" };
      });

      /**
       * Topic：临时执行实例（v1.29）。
       *
       * 以前 `executionType: "topic"` 判定出来了却**什么都不做**——
       * 用户说「让他们互相讨论」，系统行为和普通一问一答完全一样。
       *
       * 这里只做最小实现：追加一轮互相回应，跑完就结束。
       * Topic 不改变 Room 的生命周期，也不写任何 Room 状态；
       * 只在执行期间挂一个 `activeTopicRun` 记录，结束后清掉。
       */
      let topicRun = null;
      if (topicRound) {
        topicRun = {
          at: new Date().toISOString(),
          trigger: String(text || "").slice(0, 60),
          rounds: 2,
          layer: route.layer,
        };
        room.activeTopicRun = topicRun;
        // 第二轮：让成员看到彼此上一轮的说法再回应
        for (const participant of room.participants) {
          participant.passed = false;
          queue.push({ member: participant, round: 1, reason: "topic" });
        }
      }
      await runQueue(room, queue, {
        maxTurns: Math.max(2, queue.length),
        reason: "interject",
        llm,
        deadline: Date.now() + 3 * 60 * 1000,
      });

      // 插话不是一次完整请求的结束：结论卡改为按需生成
    } catch (error) {
      appendMessage(room, {
        memberId: "system",
        name: "系统",
        role: "system",
        text: `（插话后无法继续：${String((error && error.message) || error)}）`,
      });
    }
    room.activity = null;
    room.activeRun = false;
    room.status = "done";
    room.updatedAt = new Date().toISOString();
    persistRooms();
    scheduleArchive(room);
    // 插话常常只有一个人接话，走不到完整整理的门槛；记忆仍然要更新
    // Topic 结束：清掉执行期间的临时记录，Room 回到普通群聊
    if (room.activeTopicRun) {
      room.lastTopicRun = { ...room.activeTopicRun, endedAt: new Date().toISOString() };
      room.activeTopicRun = null;
    }
    autoSummarize(room, { forceMemory: true });
  };

  /** 继续一场被用户暂停的讨论：接着跑暂停时没轮到的人。 */
  const resumePaused = async (room) => {
    rotateDirtySessions(room);
    topics.reopen(room);
    const llm = ctx.get("llm");
    if (room.activeRun) return 0;
    cancelArchive(room);
    const pending = Array.isArray(room.pendingQueue) ? room.pendingQueue : [];
    const queue = [];
    for (const item of pending) {
      const member = room.participants.find((entry) => entry.id === item.memberId);
      if (member) queue.push({ member, round: item.round || 0, reason: item.reason || "resume" });
    }
    room.pendingQueue = [];
    room.stopped = false;
    room.pausedByUser = false;
    if (queue.length === 0) {
      // 没有排队的人：就当一次「继续讨论」，让每人再补一句
      for (const member of room.participants.slice(0, 2)) {
        queue.push({ member, round: 0, reason: "followup" });
      }
    }
    room.activeRun = true;
    room.status = "running";
    room.stopReason = null;
    room.awaitingUser = false;
    room.updatedAt = new Date().toISOString();
    persistRooms();
    try {
      if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
      await runQueue(room, queue, {
        maxTurns: Math.max(2, queue.length),
        reason: "resume",
        llm,
        deadline: Date.now() + 5 * 60 * 1000,
      });
      // 续跑同样不自动出卡：需要结论时手动触发
    } catch (error) {
      room.conclusionError = String((error && error.message) || error);
    }
    room.activity = null;
    room.activeRun = false;
    room.status = room.pausedByUser ? "paused" : "done";
    room.stopReason = room.pausedByUser ? "paused" : room.stopReason;
    persistRooms();
    return queue.length;
  };

  /** 续跑被中断的任务：只重跑没完成的那几条，不重开整场。 */
  const runInterrupted = async (room) => {
    rotateDirtySessions(room);
    topics.reopen(room);
    const llm = ctx.get("llm");
    if (room.activeRun) return 0;
    cancelArchive(room);
    room.activeRun = true;
    room.status = "running";
    room.stopReason = null;
    room.awaitingUser = false;
    let resumed = 0;
    try {
      if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
      const pending = (Array.isArray(room.tasks) ? room.tasks : [])
        .filter((task) => task && (task.status === "interrupted" || task.status === "queued"));
      const queue = [];
      for (const task of pending) {
        const member = room.participants.find((item) => item.id === task.memberId);
        if (!member) continue;
        task.status = "queued";
        queue.push({ member, round: 0, reason: task.reason || "opening", taskId: task.id });
        resumed += 1;
      }
      persistRooms();
      if (resumed > 0) {
        await runQueue(room, queue, {
          maxTurns: Math.max(2, resumed),
          reason: "resume",
          llm,
          deadline: Date.now() + 5 * 60 * 1000,
        });
        // 续跑同样不自动出卡
      }
    } catch (error) {
      room.conclusionError = String((error && error.message) || error);
    }
    room.activity = null;
    room.activeRun = false;
    room.status = "done";
    room.updatedAt = new Date().toISOString();
    persistRooms();
    scheduleArchive(room);
    autoSummarize(room);
    return resumed;
  };


  /** 非讨论类 Plan（solo / panel / mention）：每家只说一轮，不追问、不插话。 */
  const runPlan = async (room, plan) => {
    const llm = ctx.get("llm");
    if (room.activeRun) return 0;
    cancelArchive(room);
    room.activeRun = true;
    room.status = "running";
    room.stopReason = null;
    room.planKind = plan.kind;
    room.planAction = plan.action || null;
    room.planReason = plan.reason || null;
    room.intent = plan.intent || null;
    const targets = Array.isArray(plan.targets) && plan.targets.length > 0
      ? plan.targets
      : room.participants.slice(0, 1);
    let spoke = 0;
    // 一次性 Plan 也是一条队列：计划里的人各说一次；期间有人 @ 别人，最多再补 2 轮
    const queue = targets.map((member) => ({ member, round: 0, reason: plan.kind }));
    const cap = targets.length + PLAN_MENTION_EXTRA;
    try {
      if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
      while (queue.length > 0 && spoke < cap) {
        if (room.stopped) break;
        if ((room.totalTurns || 0) >= ROOM_TURN_BUDGET) break;
        const item = queue.shift();
        await speakOnce(room, item.member, queue, item, plan.kind, llm);
        spoke += 1;
        persistRooms();
      }
      // 一次性 Plan（solo / panel / mention）不再自动生成结论卡：
      // 回答本身就是内容，面板直接展示聊天记录。
      // 需要结论时由用户手动触发（POST /rooms/:id/finalize），或 Debate 收束时自动生成。
    } catch (error) {
      room.conclusionError = String((error && error.message) || error);
    }
    room.activity = null;
    room.activeRun = false;
    room.status = room.pausedByUser ? "paused" : "done";
    room.stopReason = room.pausedByUser
      ? "paused"
      : (room.stopReason || "quiet");
    room.updatedAt = new Date().toISOString();
    persistRooms();
    if (room.resumeAfterPause && room.pausedByUser) {
      // 暂停收尾期间用户已经点了继续：直接接上
      room.resumeAfterPause = false;
      resumePaused(room).catch(() => {});
      return spoke;
    }
    scheduleArchive(room);
    return spoke;
  };

  /** 按 Plan 执行：只有 debate 会跑整场（开场/接话/追问/主动插话），其余只说一轮。 */
  const executePlan = async (room, plan) => {
    if (!plan) return 0;
    rotateDirtySessions(room);
    room.planKind = plan.kind;
    room.planAction = plan.action || null;
    room.planReason = plan.reason || null;
    room.intent = plan.intent || null;
    if (plan.kind === "debate") {
      room.debateOpen = true;
      topics.open(room, { origin: plan.origin || room.topic, budget: plan.budget || null });
      await runRoom(room, plan.route || null);
      return 1;
    }
    return runPlan(room, plan);
  };

  return {
    executePlan,
    speakOnce,
    runQueue,
    noteStale,
    runRoom,
    runAfterInterject,
    resolveRoute,
    resumePaused,
    runInterrupted,
  };
}
