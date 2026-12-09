/**
 * Muse 群聊 · 架构契约（P0）
 *
 * 这里只放**不变量与状态枚举**，不放业务逻辑。
 * 目标架构的分层见 docs/specs/muse-chat-runtime-v2.md：
 *
 *   Client UI → Plugin Host（routes/lifecycle）→ Runtime
 *              ├─ store      房间/消息/turn 持久化
 *              ├─ scheduler  选人、预算、停止、恢复
 *              ├─ projection 上下文投影（唯一入口）
 *              ├─ prompts    提示词块（纯函数）
 *              ├─ members    成员会话（DSH bridge）
 *              └─ finalize   结论 + 校验
 */

import { LIMITS } from "../engine.js";

export { LIMITS };

/** 成员会话使用的只读预设（见 cordis.patch.yml）。 */
export const MEMBER_PRESET = "muse-member";

/** 每个深度档的预算：轮数、总发言上限、墙钟上限。 */
export const DEPTH_PLAN = {
  brief: { rounds: 2, maxTurns: 6, wallMs: 4 * 60 * 1000 },
  standard: { rounds: 3, maxTurns: 12, wallMs: 8 * 60 * 1000 },
  deep: { rounds: 5, maxTurns: 20, wallMs: 15 * 60 * 1000 },
};

/** 闲聊比评审多给一些额度：人多、话短、还要留出追问与插话。 */
export const CHAT_DEPTH_PLAN = {
  brief: { maxTurns: 10, wallMs: 6 * 60 * 1000 },
  standard: { maxTurns: 16, wallMs: 12 * 60 * 1000 },
  deep: { maxTurns: 24, wallMs: 20 * 60 * 1000 },
};

/** 讨论结束后闲置多久自动归档成员会话（有插话就重新计时）。 */
export const ARCHIVE_IDLE_MS = 10 * 60 * 1000;
/** 闲聊模式下，允许「没人点名也自己接一句」的总次数。 */
export const CHIME_BUDGET = 3;
/** 闲聊模式下，开场之后追加的「追问/补充」轮数。 */
export const CHAT_FOLLOW_UPS = 2;
/** 单场讨论里「互相点名」派活的总次数上限。 */
export const MENTION_BUDGET = 8;
/** 一场讨论跨多次插话的总发言上限，防止无限续聊。 */
export const ROOM_TURN_BUDGET = 80;
/** 单次模型调用的超时（毫秒）。 */
export const CALL_TIMEOUT_MS = 180000;

/* ------------------------------------------------------------------ 状态枚举
 * P1 只做结构拆分，下面这些枚举先作为契约存在；P2 起由 scheduler 真正写入。
 */

/** 房间生命周期。paused 是用户主动暂停（可以继续），interrupted 是进程中断（靠任务续跑）。 */
export const ROOM_STATUS = Object.freeze({
  idle: "idle",
  running: "running",
  paused: "paused",
  interrupted: "interrupted",
  done: "done",
});

/** 一次请求的处理方式。solo/panel/mention 是一次性回答，debate 是有界讨论。 */
export const PLAN_KIND = Object.freeze({
  solo: "solo",
  panel: "panel",
  mention: "mention",
  debate: "debate",
});

/** 讨论的作用域：一个 Topic 有界，收敛/超预算/被停即结束。 */
export const TOPIC_STATE = Object.freeze({
  open: "open",
  debating: "debating",
  converging: "converging",
  concluded: "concluded",
  stopped: "stopped",
});

/** 每一轮发言的意图（取代现在散落的 reason 字符串）。 */
export const TURN_INTENT = Object.freeze({
  opening: "opening",
  challenge: "challenge",
  mention: "mention",
  followup: "followup",
  chime: "chime",
  interject: "interject",
  resume: "resume",
});

/**
 * 结论版本的状态。
 * active     当前生效的那一版（同一房间任何时候只有一个）
 * superseded 被新版取代（旧版保留，可回看）
 * disputed   结论本身存在争议（与所有成员看法都不一致时标记）
 * unverified 结论里的证据没全部核对通过
 */
export const CONCLUSION_STATUS = Object.freeze({
  active: "active",
  superseded: "superseded",
  disputed: "disputed",
  unverified: "unverified",
});

/** 结束原因。 */
export const STOP_REASON = Object.freeze({
  converged: "converged",
  quiet: "quiet",
  budget: "budget",
  paused: "paused",
  interrupted: "interrupted",
  awaitingUser: "awaiting_user",
  awaitingConfirmation: "awaiting_confirmation",
});

/* ------------------------------------------------------------------ 数据形状
 *
 * @typedef {Object} Room
 * @property {string} id
 * @property {string} sessionId            绑定的 DSH 会话
 * @property {string} topic                用户说的第一句（空房间时为空）
 * @property {string} status               ROOM_STATUS
 * @property {string} [stopReason]         STOP_REASON
 * @property {"chat"|"review"} style
 * @property {"brief"|"standard"|"deep"} depth
 * @property {Member[]} participants
 * @property {Message[]} messages
 * @property {Turn[]} turns
 * @property {Task[]} tasks
 * @property {Plan[]} [plans]              P2 起：每次请求的 Plan
 * @property {Topic[]} [topics]            P2 起：有界讨论
 * @property {Object} [conclusion]         记录员整理 + 校验后的结论
 * @property {string} [conclusionError]
 *
 * @typedef {Object} Member
 * @property {string} id
 * @property {string} name
 * @property {string} role                 立场（主张/反驳/成本/验收/外部）
 * @property {string} provider
 * @property {string} model
 * @property {string} [persona]             说话风格；必须进 TurnIntent（P2 修）
 * @property {string} [sessionId]           真实 agent 会话
 *
 * @typedef {Object} Message
 * @property {string} id
 * @property {"you"|string} memberId
 * @property {string} name
 * @property {"text"|"ack"|"result"|"system"} [kind]
 * @property {string} text
 * @property {string} at
 * @property {string[]} [refs]              引用（文件名 / 第 n 行 / 编号）
 * @property {string} [turnId]
 *
 * @typedef {Object} Turn             一轮调度（审计 + 续跑依据）
 * @property {string} id
 * @property {string} memberId
 * @property {string} reason           TURN_INTENT
 * @property {"speaking"|"spoken"|"no_new_info"|"failed"|"interrupted"} status
 * @property {string} [taskId]
 * @property {string} [error]
 *
 * @typedef {Object} Task            任务化：回执 -> 后台执行 -> 结果
 * @property {string} id
 * @property {string} memberId
 * @property {"running"|"done"|"failed"|"skipped"|"interrupted"|"queued"} status
 *
 * @typedef {Object} Plan            一次用户请求的处理计划（P2）
 * @property {string} id
 * @property {string} kind            PLAN_KIND
 * @property {"explain"|"analyze"} action
 * @property {string[]} targets
 * @property {string} state
 *
 * @typedef {Object} Topic           有界讨论（P2）
 * @property {string} id
 * @property {string} originRequestId 原始请求，不依赖标题
 * @property {string} state           TOPIC_STATE
 * @property {Object} digest          { consensus, divergences, open }
 * @property {Object} budget          { maxTurns, usedTurns, wallMs }
 */

/* ------------------------------------------------------------------ 路由契约
 * 确定性路由：分类、选人、Social 响应人数都不允许调用模型做判断。
 * 职责（capability）来自 Profile 配置（member.capability）或下面这张固定映射表。
 */

/** 职责/能力枚举。 */
export const CAPABILITY = Object.freeze({
  architect: "architect",
  testing: "testing",
  cost: "cost",
  code_review: "code_review",
  research: "research",
  risk: "risk",
  compatibility: "compatibility",
  generalist: "generalist",
});

/** 成员配置里的「立场/角色」→ 职责。改这里等于改路由行为，必须走代码评审。 */
export const ROLE_CAPABILITY = Object.freeze({
  架构: "architect",
  验收: "testing",
  测试: "testing",
  成本: "cost",
  资源: "cost",
  风险: "risk",
  安全: "risk",
  兼容: "compatibility",
  审查: "code_review",
  评审: "code_review",
  研究: "research",
  主张: "generalist",
  反驳: "generalist",
  外部: "generalist",
});

/** 一个问题命中多个职责时的优先级（越靠前越优先）。 */
export const CAPABILITY_PRIORITY = Object.freeze([
  "risk",
  "architect",
  "testing",
  "code_review",
  "cost",
  "compatibility",
  "research",
  "generalist",
]);

/** 职责关键词表：只做词面匹配，不做语义推断。 */
export const CAPABILITY_RULES = Object.freeze([
  { capability: "cost", pattern: /成本|预算|花费|费用|开销|资源消耗|多少钱|省钱|人力|排期成本/ },
  { capability: "testing", pattern: /验收|测试|用例|覆盖率|回归|断言|通过率|怎么验|自测/ },
  { capability: "architect", pattern: /架构|分层|模块|接口|边界|设计|耦合|目录结构|数据流/ },
  { capability: "risk", pattern: /风险|安全|越权|泄露|故障|回滚|事故|权限|稳定性/ },
  { capability: "compatibility", pattern: /兼容|版本|升级|迁移|向后|破坏性|旧数据/ },
]);

/** 显式选择（消息级或命令）优先于一切自动判断。 */
export const PLAN_KINDS = Object.freeze(["solo", "panel", "mention", "debate"]);

/** 明确「持续讨论」意图的词表（不含问号判断，避免把普通提问升级成讨论）。 */
export const DEBATE_PATTERN = /(讨论|辩|争论|吵一吵|各自观点|互相看|探讨|评审|评议)/;
/** 多人/全员判断只有一处：AUDIENCE_ALL_PATTERN（见下面「一次解析」词表）。 */

/** 本轮做什么（与 kind 正交：kind 决定谁参与，action 决定做什么）。 */
export const ACTION = Object.freeze({
  explain: "explain",
  analyze: "analyze",
});

/** 分析类动作的判据（只决定发言提示词的侧重，不参与 kind 判定）。 */
export const ANALYZE_PATTERN = /(分析|评估|评价|审查|检查|排查|对比|方案|架构|成本|预算|风险|兼容|测试|验收|代码|实现|性能|接口|分层)/;
/* ------------------------------------------------------------------ *
 * 路由用的词表（只保留结构信号）
 *
 * 删掉 Social 之后，Router 不再判断「这句话是不是任务」：
 *   · 复数指代 → 决定 participants
 *   · 讨论词   → 决定 interaction
 *   · 分析词   → 只决定发言提示词的侧重（action），不参与 kind
 * ------------------------------------------------------------------ */

/** 复数指代 / 明确要求全员：决定 audience=all（不再有人数上限）。 */
export const AUDIENCE_ALL_PATTERN = /(都(?:出来|来说|来说说|说说|说|讲|冒泡|来|在|到|回|吃|忙|睡)|所有人|全员|每个人|每一位|每一个人|大家|各位|兄弟们|你们|咱们|大伙)/;
