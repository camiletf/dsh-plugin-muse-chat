/**
 * Muse 群聊 · 消息意图解析（一次解析，下游只读结果）
 *
 * Router 只回答「协作怎么组织」，不回答「这句话是什么意思」——后者交给 agent 自己判断。
 * 因此这里只解析两类**结构信号**：
 *   audience     谁参与：default / all / mentioned
 *   interaction  几轮：one_shot / debate
 *
 * 另外附带一个 action（analyze / explain），只用来选发言提示词的侧重，
 * 不参与 kind 判定，也不再有 smalltalk —— 寒暄就是普通消息，由 agent 自然回应。
 *
 * 显式命令 > 结构化 @ > 复数指代 > 默认；不猜语义。
 */

import {
  ANALYZE_PATTERN,
  DEBATE_PATTERN,
  AUDIENCE_ALL_PATTERN,
} from "./contracts.js";

export const AUDIENCE = Object.freeze({
  default: "default",
  all: "all",
  mentioned: "mentioned",
});

export const INTERACTION = Object.freeze({
  oneShot: "one_shot",
  debate: "debate",
});

export const ACTION = Object.freeze({
  explain: "explain",
  analyze: "analyze",
});

/** 判定来源：命令 > 结构化点名 > 规则 > 兜底。 */
export const SOURCE = Object.freeze({
  command: "command",
  mention: "mention",
  rule: "rule",
  fallback: "default",
});

const escapeRe = (value) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 去掉 @成员名：成员名本身可能撞词表（「@验收官」里的「验收」）。 */
function stripMentions(text, participants) {
  let out = String(text || "");
  for (const member of participants) {
    const name = String((member && member.name) || "").trim();
    if (!name) continue;
    out = out.replace(new RegExp("@" + escapeRe(name), "g"), " ");
  }
  return out.trim();
}

/** 正文里的 @名字（老客户端没有结构化 mentions 时兜底）→ 成员 id。 */
function mentionedIds(room, text, mentions = []) {
  const participants = Array.isArray(room && room.participants) ? room.participants : [];
  const byName = new Map(participants.map((member) => [String(member.name || ""), member.id]));
  const ids = [];
  for (const id of Array.isArray(mentions) ? mentions : []) {
    if (id && !ids.includes(id) && participants.some((member) => member.id === id)) ids.push(id);
  }
  for (const hit of String(text || "").matchAll(/@([\u4e00-\u9fa5A-Za-z0-9_-]+)/g)) {
    const id = byName.get(hit[1]);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 显式命令只决定它对应的那一个维度。 */
const COMMAND_AUDIENCE = {
  panel: AUDIENCE.all,
  debate: AUDIENCE.all,
  solo: AUDIENCE.default,
  mention: AUDIENCE.mentioned,
};

/**
 * 解析一条用户消息。
 * @returns {{action:string, audience:string, interaction:string, targets:string[],
 *            source:string, matched:string}}
 */
export function parseMessageIntent({ raw, explicit = null, mentions = [], room = null } = {}) {
  const text = String(raw || "").trim();
  const participants = Array.isArray(room && room.participants) ? room.participants : [];
  const said = mentionedIds(room, text, mentions);
  const command = explicit && COMMAND_AUDIENCE[explicit] ? explicit : null;
  const body = stripMentions(text, participants);
  const plural = AUDIENCE_ALL_PATTERN.test(body);

  // ---------------- audience ----------------
  let audience;
  let targetIds = [];
  if (command && COMMAND_AUDIENCE[command]) {
    audience = COMMAND_AUDIENCE[command];
  } else if (said.length > 0) {
    audience = AUDIENCE.mentioned;
  } else if (plural) {
    audience = AUDIENCE.all;
  } else {
    audience = AUDIENCE.default;
  }
  if (audience === AUDIENCE.mentioned) targetIds = said.slice();
  else if (audience === AUDIENCE.all) targetIds = participants.map((member) => member.id);

  // ---------------- interaction ----------------
  let interaction = INTERACTION.oneShot;
  let interactionMatched = null;
  if (command === "debate") {
    interaction = INTERACTION.debate;
    interactionMatched = "debate-command";
  } else if (room && room.debateOpen) {
    interaction = INTERACTION.debate;
    interactionMatched = "debate-room";
  } else if (DEBATE_PATTERN.test(body)) {
    interaction = INTERACTION.debate;
    interactionMatched = "debate-word";
  }

  // ---------------- action（只影响提示词侧重，不影响 kind） ----------------
  const action = ANALYZE_PATTERN.test(body) ? ACTION.analyze : ACTION.explain;

  // ---------------- source / matched ----------------
  let source;
  let matched;
  if (command) {
    source = SOURCE.command;
    matched = `command:${command}`;
  } else if (audience === AUDIENCE.mentioned) {
    source = SOURCE.mention;
    matched = "mention";
  } else if (interactionMatched) {
    source = SOURCE.rule;
    matched = interactionMatched;
  } else if (audience === AUDIENCE.all) {
    source = SOURCE.rule;
    matched = "panel-intent";
  } else {
    source = SOURCE.fallback;
    matched = "fallback-solo";
  }

  return {
    action,
    audience,
    interaction,
    targets: targetIds,
    source,
    matched,
    confidence: source === SOURCE.fallback ? 0.5 : 1,
  };
}
