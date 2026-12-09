/**
 * L0 确定性路由（v1.32，取代 v1.23–v1.31 的正则词表）
 *
 * 历史：v1.23 把「该不该开 Topic」实现成 `room.style` 改写（闲聊 → 深度讨论的
 * Room 状态转换），按收敛方案这是明确不要的。v1.29 起改成每条消息独立判定，
 * 但用的是**三张正则词表**（TOPIC_SIGNALS / ALL_SIGNALS / RESPONSE_ONLY_SIGNALS）。
 *
 * 词表的问题不是"不全"，是**方向错了**：
 *   · 它判断"用户说了哪个词"，而真正要判断的是"用户希望 Agent 如何协作"；
 *   · 「大家深入讨论一下这个架构」不在表里 → 判成全员响应，Topic 从未启动；
 *   · 不命中时没有任何信号，只能靠用户报 bug。
 *
 * 所以这一层退回它唯一能负责的东西——**没有歧义的结构信号**：
 *
 *   ① @单个成员        → mentioned / response
 *   ② @多个成员        → mentioned / response
 *   ③ @all             → all / response
 *   ④ /topic 命令      → all / topic
 *   ⑤ 已有 Topic 关联  → 交给 L1（"这条消息是否属于当前 Topic" 是语义判断）
 *   ⑥ 显式 UI 字段     → 以字段为准
 *
 * **L0 不做自然语言**：不认"讨论""评审""互相""冒泡"任何措辞。
 * 没命中就返回 null，由调用方交给 L1（`routing.js` 的 judgeIntent）。
 *
 * 本模块不产生任何模型调用，也不碰 Room 的持久状态。
 */

/** 执行类型：一次性响应 vs 持续协作。 */
export const EXECUTION = Object.freeze({
  response: "response",
  topic: "topic",
});

/** 收件人范围：系统挑一个 / 点名 / 全员。 */
export const SCOPE = Object.freeze({
  auto: "auto",
  mentioned: "mentioned",
  all: "all",
});

/** 判定发生在哪一层（写进 room.lastRoute，用于排查）。 */
export const LAYER = Object.freeze({
  L0: "L0",
  L1: "L1",
});

/** `/topic` 必须出现在消息开头，避免「用好了/topic 里说的」这种误伤。 */
const TOPIC_COMMAND = /^\/topic(?=\s|$)/i;

/**
 * `@all` 前后不能紧跟成员名里的字，避免 `@allison` 被当成全员召唤。
 * 中文名里出现 "all" 的可能性极低，但仍然要求边界。
 */
const ALL_MENTION = /@all(?![A-Za-z0-9_\u4e00-\u9fa5])/i;

/**
 * 显式命令 → 路由结果（规则 ⑥）。
 *
 * `debate` 在旧体系里就是"多轮辩论"，映射到 topic 是忠实的；
 * `panel` / `solo` / `mention` 都是一次性响应，只差在谁说话。
 */
const COMMAND_ROUTE = Object.freeze({
  solo: { executionType: EXECUTION.response, recipientScope: SCOPE.auto },
  panel: { executionType: EXECUTION.response, recipientScope: SCOPE.all },
  mention: { executionType: EXECUTION.response, recipientScope: SCOPE.mentioned },
  debate: { executionType: EXECUTION.topic, recipientScope: SCOPE.all },
});

/** mention 可能是成员对象、id 或名字，统一取成名字（L0 只需要知道"点了谁"）。 */
export function mentionNames(mentions = []) {
  const out = [];
  for (const item of Array.isArray(mentions) ? mentions : []) {
    const name = typeof item === "string" ? item : (item && (item.name || item.id));
    const value = String(name || "").trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/** 显式字段可能是字符串命令（老客户端）或对象（新客户端）。 */
function explicitRouteOf(explicit) {
  if (!explicit) return null;
  if (typeof explicit === "string") {
    const preset = COMMAND_ROUTE[explicit];
    return preset ? { ...preset, reason: `explicit:${explicit}` } : null;
  }
  if (typeof explicit !== "object") return null;
  const executionType = EXECUTION[explicit.executionType] ? explicit.executionType : null;
  const recipientScope = SCOPE[explicit.recipientScope] ? explicit.recipientScope : null;
  if (!executionType && !recipientScope) return null;
  return {
    executionType: executionType || EXECUTION.response,
    recipientScope: recipientScope || SCOPE.auto,
    reason: "explicit:field",
  };
}

/**
 * L0：只在**没有歧义**时给结论。
 *
 * @param {object} input
 * @param {string} input.text       用户这条消息
 * @param {Array}  input.mentions   结构化点名的成员（对象 / id / 名字）
 * @param {*}      input.explicit   请求体里的显式选择（字符串命令或 {executionType, recipientScope}）
 * @returns {{layer:string, executionType:string, recipientScope:string, members:string[], reason:string}|null}
 *          命中 → 路由结果；未命中 → null（交给 L1）
 */
export function decideDeterministic({ text, mentions = [], explicit = null } = {}) {
  const value = String(text || "");
  const names = mentionNames(mentions);

  // ⑥ 显式 UI 字段最优先：用户已经明确选了，任何自动判断都不该覆盖它
  const explicitRoute = explicitRouteOf(explicit);
  if (explicitRoute) {
    return { layer: LAYER.L0, ...explicitRoute, members: names };
  }

  // ④ /topic：字面命令，不解释
  if (TOPIC_COMMAND.test(value.trim())) {
    return {
      layer: LAYER.L0,
      executionType: EXECUTION.topic,
      recipientScope: SCOPE.all,
      members: names,
      reason: "command:/topic",
    };
  }

  // ①② @成员：点名即指定收件人，永远是一次性响应
  if (names.length > 0) {
    return {
      layer: LAYER.L0,
      executionType: EXECUTION.response,
      recipientScope: SCOPE.mentioned,
      members: names,
      reason: names.length > 1 ? "mention:multi" : "mention:single",
    };
  }

  // ③ @all：全员，但不代表要持续协作（是否 Topic 由 L1 判断）
  if (ALL_MENTION.test(value)) {
    return {
      layer: LAYER.L0,
      executionType: EXECUTION.response,
      recipientScope: SCOPE.all,
      members: [],
      reason: "mention:all",
    };
  }

  // ⑤ 已有 Topic 是否相关是语义判断 → 不在这里处理
  return null;
}

/** 这条消息是否命中了 L0（不调模型）。 */
export const isDeterministic = (input) => decideDeterministic(input) !== null;

/** 一条路由结果是否是 Topic。 */
export const isTopicRoute = (route) => Boolean(route) && route.executionType === EXECUTION.topic;

/**
 * 兜底路由：任何判断失败都落到「单次响应 + 系统挑人」。
 * 降级方向永远是更轻的那一侧——宁可少开一次 Topic，不可误开一次昂贵执行。
 */
export const fallbackRoute = (reason = "default") => ({
  layer: LAYER.L1,
  executionType: EXECUTION.response,
  recipientScope: SCOPE.auto,
  members: [],
  reason,
});

/**
 * 路由结果 → 这一轮实际发言的人 + 是否需要追加一轮互相回应。
 *
 * 抽成纯函数是为了能单独测「判定有没有真的落到执行上」：
 * v1.29 就吃过这个亏——`executionType: "topic"` 判出来了，
 * 但执行侧什么都没做，用户看到的和普通一问一答完全一样。
 *
 * 四条优先级（与 runAfterInterject 的历史行为一致）：
 *   ① 全员         → 所有成员各说一次
 *   ② 结构化点名   → 被点名的人
 *   ③ 路由点名的成员 → 路由给的 members（用户没写 @，但说了"让架构师和风险分析师…"）
 *   ④ 正文里的 @   → 兜底识别
 *
 * @returns {{speakers: object[], topicRound: boolean}}
 */
export function planSpeakers(route, { participants = [], mentioned = [], text = "" } = {}) {
  const people = (Array.isArray(participants) ? participants : []).filter(Boolean);
  const named = (Array.isArray(mentioned) ? mentioned : []).filter(Boolean);
  const routeNames = Array.isArray(route && route.members) ? route.members.filter(Boolean) : [];
  const source = String(text || "");

  let speakers = [];
  if (route && route.recipientScope === SCOPE.all) {
    speakers = people.slice();
  } else if (named.length > 0) {
    speakers = named.slice();
  } else if (routeNames.length > 0) {
    speakers = people.filter((member) => member.name && routeNames.includes(member.name));
  } else {
    speakers = people.filter((member) => member.name && source.includes("@" + member.name));
  }

  return {
    speakers,
    topicRound: Boolean(route) && route.executionType === EXECUTION.topic,
  };
}
