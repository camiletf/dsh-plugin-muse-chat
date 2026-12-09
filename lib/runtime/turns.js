/**
 * Muse 群聊 · 消息与轮次（P1）
 *
 * 房间里的两类账本：
 *   · messages  给用户看的（渲染 + 引用）
 *   · turns/tasks  给调度看的（审计、续跑、任务化）
 */

import { interactionOf, attachInteraction } from "./relations.js";

/** @param {{ store: { persist: () => void } }} deps */
export function createTurns({ store }) {
  /**
   * 一条消息落进房间（统一 id 规则，便于客户端 key 稳定）。
   *
   * M5：落盘时顺带算交互关系——
   *   · 用户消息 = 一次请求，带 requestId，后续发言和记忆都挂在它上面；
   *   · 成员消息如果正文里 @ 了某人，replyTo 指向那个人之前最近的一条。
   * 全部从结构信号推，不让模型填。
   */
  const appendMessage = (room, message) => {
    const topicTag = room.activeTopicId && room.planKind === "debate" ? { topicId: room.activeTopicId } : {};
    const record = { id: `${room.id}-m${room.messages.length + 1}`, at: new Date().toISOString(), ...topicTag, ...message };
    if (message && message.memberId === "you") {
      // 每条用户消息开启一次新的请求
      record.requestId = `req-${room.messages.length + 1}`;
      room.lastRequestId = record.requestId;
    } else if (message && message.memberId && message.memberId !== "system") {
      // 成员发言归属到最近一次请求
      if (room.lastRequestId) record.requestId = room.lastRequestId;
      attachInteraction(record, interactionOf(record, room.messages));
    }
    room.messages.push(record);
    return record;
  };

  /** 记录一轮调度（turns 是审计/续跑的依据，不参与渲染）。 */
  const openTurn = (room, member, reason, existingTaskId) => {
    if (!Array.isArray(room.turns)) room.turns = [];
    const turn = {
      id: `${room.id}-t${room.turns.length + 1}`,
      index: room.turns.length + 1,
      speakerId: member.id,
      speakerName: member.name,
      // 追溯：这一轮是在哪一版身份配置下说的
      ...(member.profileVersion ? { profileVersion: member.profileVersion } : {}),
      reason,
      status: "queued",
      at: new Date().toISOString(),
      ...(room.activeTopicId && room.planKind === "debate" ? { topicId: room.activeTopicId } : {}),
    };
    room.turns.push(turn);
    // 任务对象：重启后靠它判断「哪些还没跑完」；续跑时复用原任务
    if (!Array.isArray(room.tasks)) room.tasks = [];
    if (existingTaskId) {
      const reused = room.tasks.find((task) => task.id === existingTaskId);
      if (reused) {
        reused.status = "running";
        reused.startedAt = new Date().toISOString();
        reused.endedAt = null;
        turn.taskId = reused.id;
        return turn;
      }
    }
    const task = {
      id: `${room.id}-k${room.tasks.length + 1}`,
      turnId: turn.id,
      memberId: member.id,
      memberName: member.name,
      reason,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    room.tasks.push(task);
    turn.taskId = task.id;
    return turn;
  };

  /** 取本轮对应的任务对象。 */
  const taskOf = (room, turn) =>
    (Array.isArray(room.tasks) ? room.tasks.find((task) => task.id === turn.taskId) : null);

  return { appendMessage, openTurn, taskOf, persist: store.persist };
}
