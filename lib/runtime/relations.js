import { bodyOf } from "./util.js";

/**
 * Muse 群聊 · 关系层（Collective Memory v1.0 · M5）
 *
 * 这是 G-Memory 三张图（insight / query / interaction）的第一版落地——
 * 不上图数据库，先用关系字段把「谁回应了谁、哪段讨论生成了哪些记忆」记下来。
 * 将来要换图库，数据已经在。
 *
 * 三条约束：
 *   1. **全部确定性**：关系只从结构信号里推（@名字、时间先后、tag 重合），不让模型填；
 *   2. **只加字段不改行为**：这一步不改变任何发言、路由、整理的结果；
 *   3. **只追加**：关系字段只增不删（与记忆的只追加原则一致）。
 */

/** 把 tags 归一成可比较的键（小写、去空）。 */
const tagKey = (tag) => String(tag || "").trim().toLowerCase();

/** 两个 tag 集合的交集（归一后）。 */
export function sharedTags(left = [], right = []) {
  const a = new Set((Array.isArray(left) ? left : []).map(tagKey).filter(Boolean));
  const b = new Set((Array.isArray(right) ? right : []).map(tagKey).filter(Boolean));
  return [...a].filter((tag) => b.has(tag));
}

/**
 * 消息之间的交互关系。
 *
 * replyTo：正文里 @ 了谁 → 回应的是「那个人在 replyTo 之前最近的一条消息」。
 *          @ 是显式的，所以这条关系可信；没 @ 就不猜。
 * challenges / supports：第一版只留字段，不从语义上猜——
 *          「反对」和「附议」靠关键词判断不可靠，交给后续的模型判定或人工标注。
 */
export function interactionOf(message, prior = []) {
  const text = String(bodyOf(message));
  const mentioned = [...text.matchAll(/@([\u4e00-\u9fa5A-Za-z0-9_-]+)/g)].map((hit) => hit[1]);
  const out = {};
  if (mentioned.length > 0) {
    // 只取第一个 @：一句话回应多个人的情况很少，取全部会制造噪声
    const target = mentioned[0];
    const replied = [...(Array.isArray(prior) ? prior : [])]
      .reverse()
      .find((item) => item && item.name === target && item.id !== message.id);
    if (replied) out.replyTo = replied.id;
  }
  out.challenges = [];
  out.supports = [];
  return out;
}

/**
 * 一段讨论（Topic）与其它段的关系。
 *
 * queryOf：这段讨论是由哪条用户消息发起的。
 * relatedTopics：之前的段里，tag 有重合的那些（按重合数降序，最多 N 个）。
 *                tag 来自各段产生的记忆，不是模型给这段讨论打的标。
 */
export function topicRelations(topic, priorTopics = [], memories = [], { limit = 4 } = {}) {
  const mine = (Array.isArray(memories) ? memories : []).filter(
    (item) => item && Array.isArray(item.supportingTopics) && item.supportingTopics.includes(topic.id),
  );
  const myTags = [...new Set(mine.flatMap((item) => item.tags || []).map(tagKey).filter(Boolean))];

  const related = (Array.isArray(priorTopics) ? priorTopics : [])
    .filter((other) => other && other.id !== topic.id)
    .map((other) => {
      const theirs = (Array.isArray(memories) ? memories : []).filter(
        (item) => item && Array.isArray(item.supportingTopics) && item.supportingTopics.includes(other.id),
      );
      const theirTags = [...new Set(theirs.flatMap((item) => item.tags || []).map(tagKey).filter(Boolean))];
      const overlap = myTags.filter((tag) => theirTags.includes(tag));
      return { id: other.id, overlap };
    })
    .filter((item) => item.overlap.length > 0)
    .sort((left, right) => right.overlap.length - left.overlap.length)
    .slice(0, limit);

  return { queryOf: topic.queryOf || null, relatedTopics: related.map((item) => item.id) };
}

/** 把一条消息的关系字段合并进去（只追加，不覆盖已有的 replyTo）。 */
export function attachInteraction(message, relations) {
  if (!message || !relations) return message;
  if (relations.replyTo && !message.replyTo) message.replyTo = relations.replyTo;
  if (!Array.isArray(message.challenges)) message.challenges = [];
  if (!Array.isArray(message.supports)) message.supports = [];
  return message;
}

/** 给 Topic 补关系字段（只追加）。 */
export function attachTopicRelations(topic, relations) {
  if (!topic || !relations) return topic;
  if (relations.queryOf && !topic.queryOf) topic.queryOf = relations.queryOf;
  if (!Array.isArray(topic.relatedTopics)) topic.relatedTopics = [];
  for (const id of relations.relatedTopics || []) {
    if (!topic.relatedTopics.includes(id)) topic.relatedTopics.push(id);
  }
  return topic;
}

/**
 * 一次讨论产生的记忆 → 这条记忆支撑了哪些段。
 * 记忆的 supportingTopics 只增不删。
 */
export function linkMemoryToTopic(memory, topicId) {
  if (!memory || !topicId) return memory;
  if (!Array.isArray(memory.supportingTopics)) memory.supportingTopics = [];
  if (!memory.supportingTopics.includes(topicId)) memory.supportingTopics.push(topicId);
  return memory;
}
