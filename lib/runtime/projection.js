/**
 * Muse 群聊 · 上下文投影（P1）
 *
 * 唯一允许「从房间拼上下文」的地方：
 *   · speakContext  成员发言前看到的最近对话 + 寒暄判定
 *   · summaryText   记录员看到的完整讨论记录
 * 提示词本身在 prompts.js，调度在 scheduler.js；这里只决定「给什么」。
 */

import { bodyOf } from "./util.js";
import { digest } from "./memory.js";
import { recall, recallAsync } from "./retrieval.js";
import { openInteractions, INTERACTION_LABEL } from "./interactions.js";

/** 成员一次发言能看到的上文条数。 */
export const SPEECH_WINDOW = 24;
/**
 * 上文总额度（字符）——**安全阀，不是日常限制**。
 *
 * 权衡只发生在**消息之间**：整条进或整条不进，**绝不切单条内容**。
 *
 * 以前这里是 `SPEECH_LINE_CHARS = 160`，把每条发言砍到 160 字：
 * 实测成员一次说 1288 字时，下一位只看到 12%。那是在消息内部删减——
 * 公开项目（Vibex / Meta Responses）都不这么干：要么整段历史照发靠窗口兜住，
 * 要么给 agent 一个「读会话」的工具自己拉。
 *
 * 我们的窗口是 1,000,000 token，24000 字（≈1.8 万 token）只占 1.8%，
 * 正常房间根本碰不到这个上限。
 */
export const SPEECH_TOTAL_CHARS = 24000;
/**
 * Context Block 的六段预算（字符）。裁剪顺序固定为 ①→⑥：
 * recent 先砍，decisions / unresolved 最后才砍——决策与悬空问题比最近几句闲话重要。
 */
/**
 * Context Block 的段预算（字符）。
 *
 * v1.7.2 起**没有 recent 段**：它算了、裁了，但 memoryBlockText 从不渲染
 * （最近对话由 speechPrompt 单独传）。留着它只会让 total 永远不触发裁剪。
 *
 * total 现在等于各段上限之和——它不是"要写满"，是"最多这么多"。
 */
export const BLOCK_BUDGET = Object.freeze({
  total: 2000,
  threadSummary: 300,
  relevant: 500,
  experiences: 300,
  decisions: 500,
  unresolved: 400,
});
/** Topic 摘要最多带几条历史段的结论。 */
export const THREAD_SUMMARY_TOPICS = 3;
/** 总结上下文的总额度：只在异常长讨论时生效，正常结果碰不到。 */
export const SUMMARY_TOTAL_CHARS = 12000;

/** @param {{ store: object }} deps */
export function createProjection({ store, privateStore = null, sharedStore = null }) {
  /** 最近几条（回执不算发言，不进上下文）。 */
  const recentMessages = (room, limit = SPEECH_WINDOW) =>
    (Array.isArray(room.messages) ? room.messages : []).filter((message) => message.kind !== "ack").slice(-limit);

  /**
   * 压成「谁：说了什么」的多行文本，给成员看。
   *
   * 只按**整条**取舍：从最近往前累加，超总额度就停，绝不切半句。
   */
  const speakTranscript = (room) => {
    const lines = recentMessages(room).map(
      (message) => `${message.name}：${String(bodyOf(message)).replace(/\s+/g, " ").trim()}`,
    );
    const picked = [];
    let total = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      // 至少保留最后一条：哪怕它自己就超预算，也不能让成员收到空上下文
      if (picked.length > 0 && total + line.length > SPEECH_TOTAL_CHARS) break;
      picked.unshift(line);
      total += line.length;
    }
    return picked.join("\n");
  };

  /** 用户最后说的一句（寒暄判定看它，不看话题标题）。 */
  const lastUserText = (room) => {
    const found = [...(Array.isArray(room.messages) ? room.messages : [])]
      .reverse()
      .find((message) => message.memberId === "you" && bodyOf(message));
    return String((found && found.text) || "").trim();
  };

  /**
   * 六段 Context Block（Collective Memory v1.0 · M4）。
   *
   *   ① recent         共享  最近几条消息（原有 speakTranscript）
   *   ② threadSummary  共享  历史讨论段的结论摘要
   *   ③ relevant       角色化 按成员 capabilities 召回的记忆
   *   ④ experiences    角色化 该成员本人参与过的记忆
   *   ⑤ decisions      共享  已定决策
   *   ⑥ unresolved     共享  未解决问题
   *
   * 超总预算时按 ①→⑥ 裁剪；每段各自有上限，单段再长也不会挤掉别的段。
   */
  const clip = (text, max) => {
    const value = String(text || "");
    return value.length <= max ? value : value.slice(0, max) + "…";
  };

  const capabilityTags = (member) => {
    const declared = member && member.snapshot && member.snapshot.capabilities;
    return Array.isArray(declared) && declared.length > 0 ? declared : [];
  };

  /** ② 历史段的结论：只取已结束的 Topic，按时间倒序。 */
  const threadSummaryOf = (room) => {
    const topics = (Array.isArray(room.topics) ? room.topics : [])
      .filter((topic) => topic && (topic.state === "concluded" || topic.state === "stopped"))
      .slice(-THREAD_SUMMARY_TOPICS);
    if (topics.length === 0) return "";
    return topics
      .map((topic) => {
        const answer = topic.conclusion && topic.conclusion.answer
          ? String(topic.conclusion.answer)
          : "";
        return answer ? `${topic.title || topic.origin || "（无题）"}：${answer}` : "";
      })
      .filter(Boolean)
      .join("\n");
  };

  /** 成员本人参与过的记忆：claimedBy 是他，或 owner 是他。 */
  /**
   * 属于这个成员自己的记忆。
   *
   * 两个坑：
   *   · 不能只扫 room.memories——私有记忆在私有库里，那样「你自己记下的」永远是空的；
   *   · owner 存的是 profileId（跨房间稳定），不是房间内的 member.id。
   */
  const ownMemories = (memories, member) =>
    (Array.isArray(memories) ? memories : []).filter(
      (item) =>
        item &&
        (item.claimedBy === member.name
          || (item.owner && member.profileId && item.owner === member.profileId)) &&
        (item.status === "active" || item.status === "disputed"),
    );

  /**
   * 条目的**短句柄**：记忆 id 形如 `mem-<roomId>-<seq>`，取尾号当句柄。
   * 推给模型的摘要里带 `#3`，它就能直接 `muse_memory_get("#3")` 取全文——
   * 不用先 search 碰运气。这是 Push 与 Pull 之间的那把钥匙。
   */
  const handleOf = (item) => {
    // 尾号即可（真实 id 是 mem-<roomId>-<seq>；测试里的 id 可能没有连字符）
    const match = /(\d+)$/.exec(String((item && item.id) || ""));
    return match ? match[1] : String((item && item.id) || "").slice(-6);
  };
  /** 只到天的短日期：摘要里不需要时分秒。 */
  const shortDate = (iso) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const lineOf = (item) => {
    const when = shortDate(item.updatedAt || item.createdAt);
    const who = item.claimedBy || "";
    const meta = [who, when].filter(Boolean).join(" · ");
    const by = meta ? `（${meta}）` : "";
    const flag = item.status === "disputed" ? "［有争议］" : "";
    return `- #${handleOf(item)} [${item.kind}] ${item.title}${by}${flag}`;
  };

  const contextBlock = (room, member, query = "", relevantOverride = null) => {
    // 共享记忆 = 本房间的；私有记忆按 profileId 取（跨房间复用，且看不到别人的）
    const roomMemories = Array.isArray(room.memories) ? room.memories : [];
    const profileId = member && member.profileId ? member.profileId : null;
    const privateMemories = privateStore && profileId ? privateStore.list(profileId) : [];
    const sharedMemories = sharedStore ? sharedStore.list() : [];
    const memories = [...roomMemories, ...privateMemories, ...sharedMemories];
    const caps = capabilityTags(member);
    const mine = ownMemories(memories, member);
    // ③ 相关记忆 = 三层召回（见 retrieval.js）：
    //    tag 命中（角色化）→ 关键词命中（用户此刻问到了什么）→ 沿关系多走一跳。
    //    M5 实测：记忆 tag 是「存储,jsonl,sqlite」，用户问「回滚怎么办」，
    //    只看 tag 一条都召不回——所以必须有第二层。
    // 召回要放在去重之前算（它需要完整候选），但只保留还没被别的段拿走的条目
    const rawRelevant = Array.isArray(relevantOverride)
      ? relevantOverride
      : recall(memories, { member, query, topics: room.topics, limit: 8 });
    /**
     * 段间去重：一条记忆**只在一个段里出现**。
     *
     * 以前四段各取各的，同一条会被渲染三到四遍——实测 2 条记忆渲染出 4 段、
     * 占掉大半预算。按「语义最强的段优先」分配：
     *   已定决策 → 还没解决的 → 相关记忆 → 你自己记下的
     */
    const claimedIds = new Set();
    const takeFresh = (items) => {
      const out = [];
      for (const item of Array.isArray(items) ? items : []) {
        if (!item || !item.id || claimedIds.has(item.id)) continue;
        claimedIds.add(item.id);
        out.push(item);
      }
      return out;
    };

    // 决策不能按「最近 5 条」硬截断：老决策仍然有效，被挤出去会让成员重新讨论。
    // 上限放宽到 12，超出后由合并/归档收口。
    const decisions = takeFresh(digest(memories, { limit: 12, kinds: ["decision"] }));
    const unresolvedMemories = takeFresh(digest(memories, { limit: 5, kinds: ["open"] }));
    // P1-2：还没化解的立场冲突也是「未解决」，一起放进这一段
    const unresolvedLines = openInteractions(room, { limit: 3 }).map(
      (item) => "- " + item.from + " " + (INTERACTION_LABEL[item.kind] || item.kind)
        + " " + item.to + "：「" + String(item.quote || "").slice(0, 50) + "」",
    );
    const unresolved = [...unresolvedMemories.map(lineOf), ...unresolvedLines].join("\n");

    const B = BLOCK_BUDGET;
    // 剩下的按「相关 → 自己的经验」分配（两步都跳过已被上面拿走的条目）
    const relevant = takeFresh(rawRelevant);
    const mineFresh = takeFresh(mine);

    const sections = [
      ["threadSummary", threadSummaryOf(room), B.threadSummary],
      ["relevant", relevant.map(lineOf).join("\n"), B.relevant],
      ["experiences", mineFresh.map(lineOf).join("\n"), B.experiences],
      ["decisions", decisions.map(lineOf).join("\n"), B.decisions],
      ["unresolved", unresolved, B.unresolved],
    ];

    // 先按单段上限裁
    let sized = sections.map(([key, text, max]) => [key, clip(text, max)]);
    // 再按总预算从 ① 开始砍
    const total = () => sized.reduce((sum, [, text]) => sum + text.length, 0);
    for (let index = 0; index < sized.length && total() > B.total; index += 1) {
      const [key, text] = sized[index];
      if (!text) continue;
      const over = total() - B.total;
      sized[index] = [key, clip(text, Math.max(0, text.length - over))];
    }
    return Object.fromEntries(sized);
  };

  /** 成员发言时需要的全部上下文。 */
  const speakContext = (room, member, reason) => {
    // 直接带 topic 建房的路径没有「你」的消息，退回用 topic 判断寒暄/意图
    const rawUser = lastUserText(room) || String(room.topic || "").trim();
    const reviewStyle = room.style === "review";
    // recent 只作为局部值传给 contextBlock，不挂在 room 上（会被 journal 当成待落盘字段）
    const recentText = speakTranscript(room);
    return {
      transcript: recentText,
      block: contextBlock(room, member, rawUser),
      others: room.participants
        .filter((item) => item.id !== member.id)
        .map((item) => item.name)
        .join("、") || "（只有你）",
      rawUser,
      reviewStyle,
      followUp: reason === "followup",
      chime: reason === "chime",
      topic: room.topic,
      style: room.style,
    };
  };

  /** 记录员看到的完整记录（系统提示不算发言）。 */
  const summaryText = (room) => {
    const joined = (Array.isArray(room.messages) ? room.messages : [])
      .filter((message) => message.role !== "system")
      .map((message) => `【${message.name}】${bodyOf(message)}`)
      .join("\n\n");
    // 读全文不等于无限塞：超预算时截断并标注，别让一次总结吃掉整个上下文
    return joined.length <= SUMMARY_TOTAL_CHARS
      ? joined
      : joined.slice(0, SUMMARY_TOTAL_CHARS) + "\n\n（后略：超出本次总结的上下文预算）";
  };

  /**
   * 恢复上下文：新会话没有旧记忆，但 Room 是事实源。
   * 注入：主题 / 已达成共识 / 未解决分歧 / 引用过的文件 / 未完成任务 / 工作区。
   */
  const resumeBrief = (room, member) => {
    const conclusion = room.conclusion || {};
    const consensus = (Array.isArray(conclusion.consensus) ? conclusion.consensus : [])
      .map((item) => String((item && item.text) || "")).filter(Boolean).slice(0, 6);
    const open = [
      ...(Array.isArray(conclusion.open) ? conclusion.open : []),
      ...(Array.isArray(conclusion.divergences) ? conclusion.divergences : []),
    ].map((item) => String((item && item.text) || item || "")).filter(Boolean).slice(0, 6);
    const files = new Set();
    for (const message of Array.isArray(room.messages) ? room.messages : []) {
      for (const ref of Array.isArray(message.refs) ? message.refs : []) {
        if (/\.[a-z0-9]{2,5}$/i.test(String(ref))) files.add(String(ref));
      }
    }
    const pending = (Array.isArray(room.tasks) ? room.tasks : [])
      .filter((task) => task && (task.status === "interrupted" || task.status === "queued"));
    const parts = [
      "【恢复上下文】你之前的会话因为暂停被取消了，这是一个新会话。以群里已经定下的事为准继续，不要重复讨论。",
      `讨论主题：${room.topic || "（未定）"}`,
    ];
    if (consensus.length > 0) parts.push("已达成共识：" + consensus.map((text, index) => `${index + 1}) ${text}`).join("；"));
    if (open.length > 0) parts.push("未解决/待确认：" + open.map((text, index) => `${index + 1}) ${text}`).join("；"));
    if (files.size > 0) parts.push("已引用过的文件：" + [...files].slice(0, 8).join("、"));
    if (pending.length > 0) {
      parts.push("未完成的任务：" + pending.slice(0, 6)
        .map((task) => `${task.memberName || ""} ${task.reason || ""}`.trim()).filter(Boolean).join("；"));
    }
    if (room.cwd) parts.push(`工作区：${room.cwd}`);
    parts.push("这份摘要是从群聊记录里整理出来的；与最近对话冲突时，以最近对话为准。");
    return parts.join("\n");
  };

  /**
   * 异步版 speakContext（v1.2）：relevant 段走语义召回 + 重排。
   * 语义层不可用或出错时自动退回同步 recall——发言永远不会因为检索挂了而中断。
   */
  const speakContextAsync = async (room, member, reason, semantic = null) => {
    const sync = speakContext(room, member, reason);
    if (!semantic || !semantic.enabled) return sync;
    const roomMemories = Array.isArray(room.memories) ? room.memories : [];
    const profileId = member && member.profileId ? member.profileId : null;
    const privateMemories = privateStore && profileId ? privateStore.list(profileId) : [];
    const sharedMemories = sharedStore ? sharedStore.list() : [];
    const memories = [...roomMemories, ...privateMemories, ...sharedMemories];
    try {
      const relevant = await recallAsync(memories, {
        member, query: sync.rawUser, topics: room.topics, limit: 8, semantic,
      });
      return {
        ...sync,
        block: contextBlock(room, member, sync.rawUser, relevant),
      };
    } catch {
      return sync; // 兜底：任何异常都退回 v1.1 行为
    }
  };

  return { recentMessages, speakTranscript, lastUserText, speakContext, speakContextAsync, summaryText, resumeBrief, contextBlock };
}
