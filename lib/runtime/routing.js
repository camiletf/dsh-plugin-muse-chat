/**
 * Muse 群聊 · 路由（P2）
 *
 * 这里只有三条约束（不是原则清单，就是代码里会强制执行的顺序）：
 *   · 用户显式选择 > 一切自动判断；
 *   · 默认 Solo，不允许隐式升级；
 *   · 只把「影响协作组织」的结构信号转成参数，不猜语义（语义交给 agent 自己判断）。
 *
 * 这里不再出现 Social：寒暄就是普通消息，走同一条执行路径。
 */

import {
  CAPABILITY,
  ROLE_CAPABILITY,
  CAPABILITY_PRIORITY,
  CAPABILITY_RULES,
} from "./contracts.js";
import {
  AUDIENCE,
  INTERACTION,
  parseMessageIntent,
} from "./intent.js";
import { decideDeterministic, fallbackRoute, LAYER, SCOPE, EXECUTION } from "./mode.js";
import { intentSystem, intentBody } from "./prompts.js";
import { parseJsonLoose } from "./util.js";
import { lowestReasoningEffort } from "./finalize.js";

/** 成员职责：Profile 里显式配的优先，否则查固定映射表（按角色名包含关系）。 */
/**
 * 这个成员的主能力。
 * 1) 声明过的能力（Membership 快照）：数组第一个即主能力；
 * 2) 老数据没有声明：按 role 字符串推导（兼容）；
 * 3) 都不行：generalist。
 */
export function capabilityOf(member) {
  const declared = member && member.snapshot && member.snapshot.capabilities;
  if (Array.isArray(declared) && declared.length > 0) {
    const valid = declared.filter((id) => CAPABILITY[id]);
    if (valid.length > 0) return valid[0];
  }
  const role = String(
    (member && member.role) || (member && member.snapshot && member.snapshot.role) || "",
  );
  for (const [key, capability] of Object.entries(ROLE_CAPABILITY)) {
    if (role.includes(key)) return capability;
  }
  return CAPABILITY.generalist;
}

/** 是否具备某个能力：多能力成员可以匹配多个，不再只认「主能力」。 */
export function hasCapability(member, capability) {
  const declared = member && member.snapshot && member.snapshot.capabilities;
  if (Array.isArray(declared) && declared.length > 0) return declared.includes(capability);
  return capabilityOf(member) === capability;
}

/** 这段话命中了哪些职责、各命中几次（词面计数，纯确定性）。 */
export function capabilityScores(text) {
  const source = String(text || "");
  const scores = new Map();
  for (const rule of CAPABILITY_RULES) {
    const hits = (source.match(new RegExp(rule.pattern.source, "g")) || []).length;
    if (hits > 0) scores.set(rule.capability, hits);
  }
  return scores;
}

/** 这段话最该交给哪个职责：命中次数多者优先，平手按固定优先级。 */
export function matchedCapability(text) {
  const scores = capabilityScores(text);
  if (scores.size === 0) return null;
  const ranked = [...scores.entries()].sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1];
    return CAPABILITY_PRIORITY.indexOf(left[0]) - CAPABILITY_PRIORITY.indexOf(right[0]);
  });
  return ranked[0][0];
}

const memberById = (room, id) => room.participants.find((member) => member.id === id) || null;

/** Solo 选人：点名 → 职责匹配 → 上一轮发言者 → seat 轮转。 */
export function pickSolo(room, text, mentions = []) {
  const participants = Array.isArray(room && room.participants) ? room.participants : [];
  if (participants.length === 0) return null;

  // 1. 用户明确点名
  for (const id of mentions) {
    const hit = memberById(room, id);
    if (hit) return hit;
  }

  // 2. 职责/能力匹配（同职责多人的话按配置顺序=seat 顺序取第一个）
  const capability = matchedCapability(text);
  if (capability) {
    const hit = participants.find((member) => hasCapability(member, capability));
    if (hit) return hit;
  }

  // 3. 上一轮发言者（接着它说的内容往下说）
  const turns = Array.isArray(room.turns) ? room.turns : [];
  const last = [...turns].reverse().find((turn) => turn && turn.speakerId);
  const lastMember = last ? memberById(room, last.speakerId) : null;
  if (lastMember) return lastMember;

  // 4. seat 固定轮转
  const index = (Number(room.totalTurns) || 0) % participants.length;
  return participants[index];
}

/** 显式命令给出的 kind（命令是 Plan 选择器，只决定 kind 这一层）。 */
const commandOf = (intent) =>
  intent && intent.source === "command" ? String(intent.matched || "").slice("command:".length) : null;

const reasonOf = (intent, kind) => {
  if (intent.source === "command") return "explicit";
  if (intent.source === "mention") return "mention";
  if (kind === "debate") return intent.matched === "debate-room" ? "continue-topic" : "debate-intent";
  if (kind === "panel") return "panel-intent";
  if (kind === "mention") return "mention";
  return "default";
};

/**
 * 把 intent 合成这一轮的执行计划。
 *
 * @returns {{kind:string, action:string, targets:object[], reason:string, intent:object}}
 */
export function planFor(intent, room, text = "") {
  const participants = Array.isArray(room && room.participants) ? room.participants : [];
  const byId = new Map(participants.map((member) => [member.id, member]));
  const command = commandOf(intent);

  let kind;
  if (command) kind = command;
  else if (intent.interaction === INTERACTION.debate) kind = "debate";
  else if (intent.audience === AUDIENCE.all) kind = "panel";
  else if (intent.audience === AUDIENCE.mentioned) kind = "mention";
  else kind = "solo";

  let targets;
  if (kind === "debate" || kind === "panel") {
    targets = participants.slice();
  } else if (kind === "mention") {
    targets = intent.targets.map((id) => byId.get(id)).filter(Boolean);
  } else {
    const one = pickSolo(room, text, intent.targets);
    targets = one ? [one] : [];
  }

  return {
    kind,
    action: intent.action,
    targets,
    reason: reasonOf(intent, kind),
    intent,
  };
}

/**
 * 兼容入口：一次解析 + 合成计划。
 * @returns {{kind, action, targets, reason, intent}}
 */
export function classifyRequest({ room, text, mentions = [], explicit = null }) {
  const intent = parseMessageIntent({ raw: text, explicit, mentions, room });
  return planFor(intent, room, text);
}

/* ============================================================================
 * L1 语义 IntentRouter（v1.32）
 *
 * 上面那些函数判断的是**结构信号**（有没有 @、有没有复数指代）；
 * 这里判断的是**用户希望 Agent 如何协作**——这件事正则做不了。
 *
 * 一次调用同时产出两个正交字段：
 *   recipientScope  auto | mentioned | all     谁说话
 *   executionType   response | topic           说完就散，还是持续推进
 *
 * 分工：
 *   L0（mode.js 的 decideDeterministic）—— 无歧义信号，0 次模型调用
 *   L1（这里的 judgeIntent）—— 1 次轻量调用
 *   校验（validateVerdict）—— 模型输出一律不可信
 *
 * 降级方向永远是**更轻**：宁可少开一次 Topic，不可误开一次昂贵执行。
 * ========================================================================== */

/**
 * 判定调用的输出预算。
 *
 * 规格里写的是 "≤200"，但**真机实测 200 不够**：路由调用走的是宿主适配器的
 * 真实推理档（gateway 声明 ["off","low","medium","max"]，`lowestReasoningEffort`
 * 会挑到 `low`——`off` 在上游会 400），推理先花掉一批 token 才轮到正文。
 * 宁可第一次给够，也不要每次都走"空输出 → 重试"的两倍延迟。
 */
export const JUDGE_MAX_TOKENS = 600;
/** 被推理吃光预算时的重试额度。 */
export const JUDGE_RETRY_MAX_TOKENS = 1800;
/** 路由不能把对话卡住：20 秒拿不到就降级。 */
export const JUDGE_TIMEOUT_MS = 20000;

/**
 * 程序校验（规格第五节，必须做，不可省）。
 *
 * 模型给的任何字段都可能错，且**永远不能因为解析失败而抛错**。
 *
 * @returns {{ value: object, degraded: string[] }}
 */
export function validateVerdict(verdict, { participants = [] } = {}) {
  const degraded = [];
  const people = Array.isArray(participants) ? participants.filter(Boolean) : [];
  const byName = new Map(people.map((member) => [String(member.name || ""), member]));
  const byId = new Map(people.map((member) => [String(member.id || ""), member]));

  // 解析失败 / 不是对象 → 直接落到最轻的一侧
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    return { value: fallbackRoute("judge-unparsable"), degraded: ["unparsable"] };
  }

  // ① executionType 只能是两个枚举值 → 否则降级为 response
  let executionType = String(verdict.executionType || "").trim();
  if (!EXECUTION[executionType]) {
    if (executionType) degraded.push(`executionType:${executionType}`);
    executionType = EXECUTION.response;
  }

  // ② recipientScope 只能是三个枚举值 → 否则降级为 auto
  let recipientScope = String(verdict.recipientScope || "").trim();
  if (!SCOPE[recipientScope]) {
    if (recipientScope) degraded.push(`recipientScope:${recipientScope}`);
    recipientScope = SCOPE.auto;
  }

  // ③ members 里每个名字都必须真的在房间里 → 剔除未知的
  const rawMembers = Array.isArray(verdict.members) ? verdict.members : [];
  const names = [];
  for (const entry of rawMembers) {
    const key = String(entry || "").trim();
    if (!key) continue;
    const hit = byName.get(key) || byId.get(key);
    if (!hit) {
      degraded.push(`member:${key}`);
      continue;
    }
    const name = String(hit.name || key);
    if (!names.includes(name)) names.push(name);
  }
  // 模型点名了人但一个都不在房间里 → 名字全丢，范围退回 auto
  if (rawMembers.length > 0 && names.length === 0) {
    recipientScope = SCOPE.auto;
    degraded.push("members:none-valid");
  }
  // 点名了具体成员，范围却写成 auto → 以点名为准（更贴合用户意图）
  if (names.length > 0 && recipientScope === SCOPE.auto) recipientScope = SCOPE.mentioned;

  /**
   * ④ topic 必须有**至少两个**参与者。
   *
   * 模型有时把 members 留空、只用 recipientScope="all" 表达"全员"——
   * 这时候真正的参与者就是房间里的所有人，按 effective 数量判断。
   *
   * 实测（2026-12-01，52 条语料）：模型偶尔会「判对了 topic，却只点了一个人」。
   * 这种输出自相矛盾（一个人没法互相回应），但**错的只是参与者字段，
   * 不是"要不要协作"这个昂贵判断**。所以这里把范围提升为全员，
   * 而不是把整次 Topic 降级掉——降级掉就又回到了"用户说了讨论，系统却一问一答"。
   */
  const effective = names.length > 0
    ? names.length
    : (recipientScope === SCOPE.all ? people.length : 0);
  if (executionType === EXECUTION.topic && effective < 2 && people.length >= 2) {
    recipientScope = SCOPE.all;
    degraded.push("topic:promoted-all");
  }
  // ⑤ 房间本身不足两人，任何 topic 都不可能成立
  if (executionType === EXECUTION.topic && people.length < 2) {
    degraded.push("topic:room-too-small");
    executionType = EXECUTION.response;
  }

  const reason = String(verdict.reason || "").replace(/\s+/g, " ").trim().slice(0, 120);
  return {
    value: { executionType, recipientScope, members: names, reason },
    degraded,
  };
}

/**
 * 调一次模型判断「这条消息该怎么执行」。
 *
 * 永不超过两次尝试：第一次 200 token，被推理吃光（正文为空）时放宽到 1200。
 * 仍然失败就返回 null，由调用方降级——**路由失败绝不影响对话**。
 *
 * @returns {{verdict: object|null, raw: string, reason: string, trace: object[]}}
 */
export async function judgeIntent(llm, {
  text = "",
  members = [],
  activeTopic = null,
  provider = null,
  model = null,
} = {}) {
  const trace = [];
  if (!llm || typeof llm.stream !== "function") {
    return { verdict: null, raw: "", reason: "no-llm", trace };
  }
  /**
   * 没有 provider/model 就不要发。
   *
   * 真机实测（2026-12-01）：不给这两个字段时，宿主**不报错、只返回空流**——
   * `textChars=0 / reasoningChars=0`，和"模型什么都没说"完全无法区分。
   * 这种静默失败比抛错难查一百倍，所以这里显式快速降级，reason 留 `no-model`。
   */
  if (!provider || !model) {
    return { verdict: null, raw: "", reason: "no-model", trace };
  }

  const criteria = intentSystem();
  /**
   * 判据必须放进 **user 消息**，不能只放在 `system` 字段里。
   *
   * 真机实测（2026-12-01）：同一句话、同一模型，只改"有没有带判据"——
   *   带判据 → response 3/3；不带判据 → topic 3/3。
   * 而真实宿主里「深入分析一下这个架构」被判成 topic 4/5，行为和"不带判据"一致，
   * 说明 `llm.stream` 的 `system` 字段**并没有送到模型**。
   *
   * `intentBody` 自带输出结构，所以少了判据仍然能吐出合法 JSON ——
   * 这正好是最难发现的一种失败：格式对、判断错。
   *
   * 所以正文里放一份判据（唯一实测有效的通道），`system` 也照旧传（对支持的适配器仍然有用）。
   */
  const body = `${criteria}\n\n---\n\n${intentBody({ text, members, activeTopic })}`;
  /**
   * 推理档只能用 finalize.js 的 `lowestReasoningEffort`。
   *
   * 不能自己取"声明里最靠前的那个"：gateway 适配器把 `off` 也声明成一个 effort，
   * 但那个值发到上游会 400（见 finalize.js 的注释）。它只会在
   * `none|low|high|xhigh|max` 里挑，挑不到就留空让适配器用自己的默认。
   */
  const effort = await lowestReasoningEffort(llm, provider, model);
  const modelTag = `${provider}/${model}`;

  let raw = "";
  let verdict = null;
  let lastReason = "unparsable";

  for (let attempt = 0; attempt < 2 && !verdict; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), JUDGE_TIMEOUT_MS);
    const budget = attempt === 0 ? JUDGE_MAX_TOKENS : JUDGE_RETRY_MAX_TOKENS;
    let textChars = 0;
    let reasoningChars = 0;
    try {
      const stream = llm.stream({
        provider,
        model,
        ...(effort ? { reasoningEffort: effort } : {}),
        signal: controller.signal,
        system: attempt === 0
          ? criteria
          : `${criteria}\n\n上一次你的输出不是合法 JSON。这一次只准输出 JSON 本体：不要代码块、不要解释。`,
        messages: [{
          id: `muse-intent-${attempt}-${Date.now()}`,
          role: "user",
          content: [{ type: "text", text: body }],
          source: { kind: "user" },
        }],
        maxTokens: budget,
      });
      raw = "";
      for await (const chunk of stream) {
        if (!chunk) continue;
        if (chunk.type === "text-delta" && chunk.text) { raw += chunk.text; textChars += chunk.text.length; }
        else if (chunk.type === "reasoning-delta" && chunk.text) reasoningChars += chunk.text.length;
      }
    } catch (error) {
      lastReason = `stream-failed:${String((error && error.message) || error).slice(0, 80)}`;
      trace.push({ attempt, model: modelTag, budget, effort: effort || null, textChars, reasoningChars, error: lastReason });
      break;
    } finally {
      clearTimeout(timer);
    }

    trace.push({ attempt, model: modelTag, budget, effort: effort || null, textChars, reasoningChars });
    verdict = parseJsonLoose(raw);
    if (verdict) break;
    lastReason = textChars === 0
      ? `empty-output${reasoningChars > 0 ? `(reasoning=${reasoningChars})` : ""}`
      : "unparsable";
    // 已经有正文却解析不出来，再问一次也是白问
    if (textChars > 0) break;
  }

  return {
    verdict,
    raw: String(raw || "").slice(0, 400),
    reason: verdict ? "" : lastReason,
    trace,
  };
}

/**
 * 统一入口：L0 →（单候选短路）→ L1 → 校验。
 *
 * @returns {{layer:string, executionType:string, recipientScope:string,
 *            members:string[], reason:string, degraded:string[],
 *            trace?:object[], raw?:string}}
 */
export async function routeMessage(llm, {
  text = "",
  mentions = [],
  participants = [],
  activeTopic = null,
  explicit = null,
  provider = null,
  model = null,
} = {}) {
  // ---- L0：无歧义信号，0 次模型调用 ----
  const deterministic = decideDeterministic({ text, mentions, explicit });
  if (deterministic) return { ...deterministic, degraded: [] };

  const people = Array.isArray(participants) ? participants.filter(Boolean) : [];
  const names = people.map((member) => String(member.name || "")).filter(Boolean);

  /**
   * 单候选短路：房间里不足两个人，L1 没有任何可选空间。
   * 这不是"规则判断语义"，是"没有可判断的对象"——同样 0 次模型调用。
   */
  if (people.length < 2) {
    return {
      ...fallbackRoute("single-candidate"),
      layer: LAYER.L0,
      members: names,
      degraded: [],
    };
  }

  // ---- L1：一次轻量语义判断 ----
  const judged = await judgeIntent(llm, { text, members: people, activeTopic, provider, model });
  if (!judged.verdict) {
    return {
      ...fallbackRoute(`judge-${judged.reason || "failed"}`),
      degraded: [judged.reason || "judge-failed"],
      trace: judged.trace,
      raw: judged.raw,
    };
  }

  const { value, degraded } = validateVerdict(judged.verdict, { participants: people });
  return {
    layer: LAYER.L1,
    ...value,
    degraded,
    trace: judged.trace,
    raw: judged.raw,
  };
}
