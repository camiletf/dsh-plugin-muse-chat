/**
 * Muse 群聊 · Topic（P5）
 *
 * 首版只支持「一个房间一条活跃 Topic」：
 *   · Debate 开始时开一段（origin = 用户原话）；
 *   · 一次性 Plan（solo/panel/mention）不进 Topic，消息 topicId 为空；
 *   · 结束（quiet/budget/converged）标 concluded，进程中断标 stopped，用户暂停保持 debating；
 *   · 恢复时把 stopped 的一段重新打开，不新开。
 */

import { topicRelations, attachTopicRelations } from "./relations.js";

/** @param {{ store: { persist: () => void } }} deps */
export function createTopics({ store }) {
  const active = (room) => {
    if (!room || !Array.isArray(room.topics)) return null;
    return room.topics.find((topic) => topic && topic.id === room.activeTopicId) || null;
  };

  const index = (room) => {
    const list = Array.isArray(room.topics) ? room.topics : [];
    const current = active(room);
    return current ? list.indexOf(current) + 1 : list.length + 1;
  };

  /** 开一段讨论；已有进行中的段就直接复用。 */
  const open = (room, { origin = "", budget = null } = {}) => {
    const current = active(room);
    if (current && (current.state === "debating" || current.state === "open")) return current;
    if (!Array.isArray(room.topics)) room.topics = [];
    const topic = {
      id: `${room.id}-tp${room.topics.length + 1}`,
      origin: String(origin || "").slice(0, 500),
      state: "debating",
      startedAt: new Date().toISOString(),
      turnCount: 0,
      budget: budget || null,
    };
    room.topics.push(topic);
    room.activeTopicId = topic.id;
    // 用户原话是在开段之前写入的：回填归属，历史段才是自包含的
    const lastUser = [...(Array.isArray(room.messages) ? room.messages : [])]
      .reverse()
      .find((message) => message && message.memberId === "you" && !message.topicId);
    if (lastUser) lastUser.topicId = topic.id;
    // M5：这段讨论由哪条用户消息发起（query graph 的边）
    if (lastUser) topic.queryOf = lastUser.id;
    // 标题：优先用户原话的第一行，截短；以前 projection 读的 topic.title 一直是 undefined
    topic.title = String(origin || "").split("\n")[0].trim().slice(0, 40) || "（无题）";
    store.persist();
    return topic;
  };

  /** 结束当前段（concluded / stopped）。 */
  const close = (room, state, stopReason = null) => {
    const current = active(room);
    if (!current) return null;
    current.state = state;
    if (stopReason) current.stopReason = stopReason;
    current.closedAt = new Date().toISOString();
    // M5：结束时算与之前各段的关系（按各段产生的记忆 tag 重合）
    attachTopicRelations(
      current,
      topicRelations(current, room.topics, room.memories),
    );
    store.persist();
    return current;
  };

  /** 恢复：把 stopped 的段重新打开。 */
  const reopen = (room) => {
    const current = active(room);
    if (!current) return null;
    if (current.state === "stopped") {
      current.state = "debating";
      current.closedAt = null;
      store.persist();
    }
    return current;
  };

  /** 记一轮发言（供界面显示「本段 N 轮」）。 */
  const countTurn = (room) => {
    const current = active(room);
    if (!current) return null;
    current.turnCount = (current.turnCount || 0) + 1;
    return current;
  };

  return { active, index, open, close, reopen, countTurn };
}
