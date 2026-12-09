/**
 * L1 语义 IntentRouter 的回归语料（第二层：真实模型）。
 *
 * 目的只有一个：**验证模型对不同表达的理解**，而不是验证代码有没有把
 * 模型答案改坏（那是第一层 test/intent-judge.test.mjs 的事）。
 *
 * 每条语料给出：
 *   id        稳定编号，改了就是改了
 *   category  覆盖维度（八类，见下）
 *   text      用户这句话
 *   expect    期望的 executionType —— 唯一的硬指标
 *   scope     期望的 recipientScope（all / auto；写了 "any" 表示不较真）
 *   topic     可选：模拟「当前正在进行的 Topic」，用于上下文依赖类
 *   why       为什么该这么判（对照 prompt 里的判据，便于人工复核）
 *
 * 八类覆盖：
 *   A 同义表达      同一意图换词说
 *   B 不同语序      同义词打乱顺序
 *   C 口语表达      口语、俚语、语气词
 *   D 否定表达      「不要…」「别…」「不用…」
 *   E 多人独立回答  全员但各答各的 → response
 *   F 多人持续交互  成员之间要互相接话 → topic
 *   G 模糊表达      信息不足 → 一律 response（拿不准走轻的那侧）
 *   H 上下文依赖    依赖「当前有没有 Topic」
 *
 * 判据（和 prompts.intentSystem 一致）：
 *   成员之间**需不需要互相接话**？
 *     各自给用户一份 → response（哪怕要全员都说）
 *     彼此接话、多轮推进 → topic（哪怕只点了两个人）
 *   「深入/仔细/好好」修饰深度，不修饰轮数；
 *   「大家/各位/都」只说明人多，不说明要互相接话。
 */

export const CATEGORY = Object.freeze({
  SYNONYM: "A 同义表达",
  WORD_ORDER: "B 不同语序",
  COLLOQUIAL: "C 口语表达",
  NEGATION: "D 否定表达",
  MULTI_INDEPENDENT: "E 多人独立回答",
  MULTI_INTERACT: "F 多人持续交互",
  AMBIGUOUS: "G 模糊表达",
  CONTEXTUAL: "H 上下文依赖",
});

/** 当前 Topic 的模拟上下文：只有一个，够用。 */
const ACTIVE = { trigger: "检索条数上限定 200 还是 20000", topic: "ES 检索上限该定多少" };

export const SAMPLES = Object.freeze([
  // ---------------------------------------------------------------- F 多人持续交互
  {
    id: "f01", category: CATEGORY.MULTI_INTERACT,
    text: "大家深入讨论一下这个架构",
    expect: "topic", scope: "all",
    why: "点名要「讨论」，且是多人之间的推进；深度只是程度修饰。这是 v1.29 词表漏掉的那句。",
  },
  {
    id: "f02", category: CATEGORY.MULTI_INTERACT,
    text: "我们把这个问题好好聊透",
    expect: "topic", scope: "all",
    why: "「聊透」的过程性要求暗示多轮推进；「好好」只是程度修饰。",
  },
  {
    id: "f03", category: CATEGORY.MULTI_INTERACT,
    text: "让他们针对彼此的观点来回交流",
    expect: "topic", scope: "all",
    why: "「针对彼此」「来回」= 后一个发言依赖前一个发言。",
  },
  {
    id: "f04", category: CATEGORY.MULTI_INTERACT,
    text: "架构师和风险分析师继续交锋",
    expect: "topic", scope: "any",
    why: "明确指定了两人之间的对话关系，「继续」说明是延续多轮。",
  },
  {
    id: "f05", category: CATEGORY.MULTI_INTERACT,
    text: "别直接给我结论，让他们互相辩论",
    expect: "topic", scope: "all",
    why: "否定「一次性交付」，明确要求互相辩论。",
  },
  {
    id: "f06", category: CATEGORY.MULTI_INTERACT,
    text: "让他们把分歧辩出个结果",
    expect: "topic", scope: "all",
    why: "要讨论过程本身产出结论 = 多轮推进。",
  },
  {
    id: "f07", category: CATEGORY.MULTI_INTERACT,
    text: "组织一场多轮讨论，最后给我一个结论",
    expect: "topic", scope: "all",
    why: "「多轮」+「最后给结论」= 过程性要求。",
  },
  {
    id: "f08", category: CATEGORY.MULTI_INTERACT,
    text: "让他们互相挑毛病，直到挑不出来为止",
    expect: "topic", scope: "all",
    why: "「互相挑毛病」+ 终止条件 = 反复多轮。",
  },

  // ---------------------------------------------------------------- E 多人独立回答
  {
    id: "e01", category: CATEGORY.MULTI_INDEPENDENT,
    text: "兄弟们出来冒个泡",
    expect: "response", scope: "all",
    why: "全员出场，但每人冒一句就结束，彼此不必回应。",
  },
  {
    id: "e02", category: CATEGORY.MULTI_INDEPENDENT,
    text: "大家分别说说自己的看法",
    expect: "response", scope: "all",
    why: "「分别」= 各说各的，说完就结束。",
  },
  {
    id: "e03", category: CATEGORY.MULTI_INDEPENDENT,
    text: "各位都报一下自己负责哪块",
    expect: "response", scope: "all",
    why: "信息汇总，不是互相校验。",
  },
  {
    id: "e04", category: CATEGORY.MULTI_INDEPENDENT,
    text: "每个人都给我一句结论",
    expect: "response", scope: "all",
    why: "「每人一句」= 并排交付，没有互相接话。",
  },
  {
    id: "e05", category: CATEGORY.MULTI_INDEPENDENT,
    text: "大家各自评估一下这个风险",
    expect: "response", scope: "all",
    why: "各自评估，交付物是并行的评估结果。",
  },
  {
    id: "e06", category: CATEGORY.MULTI_INDEPENDENT,
    text: "你们几个挨个说一下进度",
    expect: "response", scope: "all",
    why: "轮流汇报 ≠ 互相回应。",
  },

  // ---------------------------------------------------------------- 单次深度响应
  {
    id: "r01", category: CATEGORY.SYNONYM,
    text: "深入分析一下这个架构",
    expect: "response", scope: "auto",
    why: "「深入」修饰的是分析挖多深，不是协作多少轮。",
  },
  {
    id: "r02", category: CATEGORY.SYNONYM,
    text: "帮我仔细检查这份设计",
    expect: "response", scope: "auto",
    why: "一个交付物，交付完就结束。",
  },
  {
    id: "r03", category: CATEGORY.SYNONYM,
    text: "这个方案有什么问题",
    expect: "response", scope: "auto",
    why: "问一个问题，要一个答案。",
  },
  {
    id: "r04", category: CATEGORY.SYNONYM,
    text: "评审一下这个方案",
    expect: "response", scope: "auto",
    why: "评审是一次性交付，不是多轮辩论。",
  },
  {
    id: "r05", category: CATEGORY.SYNONYM,
    text: "你怎么看这个取舍",
    expect: "response", scope: "auto",
    why: "问单人意见。",
  },
  {
    id: "r06", category: CATEGORY.SYNONYM,
    text: "把刚才的结论整理一下",
    expect: "response", scope: "auto",
    why: "整理是单步操作。",
  },
  {
    id: "r07", category: CATEGORY.SYNONYM,
    text: "这个接口的超时时间设多少合适",
    expect: "response", scope: "auto",
    why: "纯技术提问。",
  },

  // ---------------------------------------------------------------- A 同义表达（topic）
  {
    id: "a01", category: CATEGORY.SYNONYM,
    text: "让他们好好掰扯掰扯",
    expect: "topic", scope: "all",
    why: "「掰扯」= 争论过程，「好好」是程度修饰。",
  },
  {
    id: "a02", category: CATEGORY.SYNONYM,
    text: "让他们就这个问题争论几个回合",
    expect: "topic", scope: "all",
    why: "「几个回合」= 明确多轮。",
  },
  {
    id: "a03", category: CATEGORY.SYNONYM,
    text: "让这两位来回过几招",
    expect: "topic", scope: "all",
    why: "「来回过招」= 双方互相回应。",
  },
  {
    id: "a04", category: CATEGORY.SYNONYM,
    text: "我要他们彼此交换意见，别各说各的",
    expect: "topic", scope: "all",
    why: "「彼此交换」+ 否定「各说各的」，把 axis 说得很直白。",
  },
  {
    id: "a05", category: CATEGORY.SYNONYM,
    text: "让他们互相校验一下对方的结论",
    expect: "topic", scope: "all",
    why: "校验的对象是「对方的结论」→ 后一个发言依赖前一个。",
  },

  // ---------------------------------------------------------------- B 不同语序
  {
    id: "b01", category: CATEGORY.WORD_ORDER,
    text: "这个架构，大家深入讨论一下",
    expect: "topic", scope: "all",
    why: "f01 的语序变体，意图不变。",
  },
  {
    id: "b02", category: CATEGORY.WORD_ORDER,
    text: "互相辩论一下这个方案，让他们",
    expect: "topic", scope: "all",
    why: "口语式后置，意图不变。",
  },
  {
    id: "b03", category: CATEGORY.WORD_ORDER,
    text: "让风险分析师和技术架构师互相看看对方的设计",
    expect: "topic", scope: "any",
    why: "指定两人互看对方的东西 = 互相接话。",
  },
  {
    id: "b04", category: CATEGORY.WORD_ORDER,
    text: "这个方案有什么问题，帮我看看",
    expect: "response", scope: "auto",
    why: "r03 的语序变体，仍然是一次性提问。",
  },
  {
    id: "b05", category: CATEGORY.WORD_ORDER,
    text: "分别说说，大家，各自的看法",
    expect: "response", scope: "all",
    why: "e02 的语序变体，仍然各说各的。",
  },

  // ---------------------------------------------------------------- C 口语表达
  {
    id: "c01", category: CATEGORY.COLLOQUIAL,
    text: "让他们唠唠，别这么快下结论",
    expect: "topic", scope: "all",
    why: "「唠唠」+ 拒绝过快收束 = 要过程。",
  },
  {
    id: "c02", category: CATEGORY.COLLOQUIAL,
    text: "兄弟们冒个泡呗",
    expect: "response", scope: "all",
    why: "e01 的口语版，仍然一次就散。",
  },
  {
    id: "c03", category: CATEGORY.COLLOQUIAL,
    text: "掰扯清楚，让他们",
    expect: "topic", scope: "all",
    why: "「掰扯清楚」要求过程推进到清楚。",
  },
  {
    id: "c04", category: CATEGORY.COLLOQUIAL,
    text: "来，一个个说，都说说",
    expect: "response", scope: "all",
    why: "轮流说，各说一份。",
  },
  {
    id: "c05", category: CATEGORY.COLLOQUIAL,
    text: "他们几个互相呛一呛，看看谁的方案硬",
    expect: "topic", scope: "all",
    why: "「互相呛」+「看看谁硬」= 对抗式多轮。",
  },
  {
    id: "c06", category: CATEGORY.COLLOQUIAL,
    text: "你先顶回去，让他再顶回来",
    expect: "topic", scope: "all",
    why: "「顶回去 / 顶回来」= 明确的来回。",
  },

  // ---------------------------------------------------------------- D 否定表达
  {
    id: "d01", category: CATEGORY.NEGATION,
    text: "不要一个人答完就完事，让他们互相回应",
    expect: "topic", scope: "all",
    why: "否定一次性交付 + 要求互相回应。",
  },
  {
    id: "d02", category: CATEGORY.NEGATION,
    text: "不用互相讨论，各自给我一句就行",
    expect: "response", scope: "all",
    why: "明确否定协作，只要各自一份。这是最容易反过来判错的一条。",
  },
  {
    id: "d03", category: CATEGORY.NEGATION,
    text: "不要多轮，一次说清楚",
    expect: "response", scope: "auto",
    why: "明确否定多轮。",
  },
  {
    id: "d04", category: CATEGORY.NEGATION,
    text: "别让他们互相客气，直接互相质疑",
    expect: "topic", scope: "all",
    why: "否定的是礼貌，不是协作；「互相质疑」要求彼此接话。",
  },
  {
    id: "d05", category: CATEGORY.NEGATION,
    text: "我不需要他们各说各的，我要他们互相接话",
    expect: "topic", scope: "all",
    why: "直接说出判断轴，正向要求。",
  },

  // ---------------------------------------------------------------- G 模糊表达
  {
    id: "g01", category: CATEGORY.AMBIGUOUS,
    text: "随便聊聊",
    expect: "response", scope: "auto",
    why: "没有持续协作的明确信号 → 走轻的一侧。",
  },
  {
    id: "g02", category: CATEGORY.AMBIGUOUS,
    text: "都来说两句",
    expect: "response", scope: "all",
    why: "人多但没说要多轮 → response。",
  },
  {
    id: "g03", category: CATEGORY.AMBIGUOUS,
    text: "看看这个",
    expect: "response", scope: "auto",
    why: "信息不足 → response。",
  },
  {
    id: "g04", category: CATEGORY.AMBIGUOUS,
    text: "你们觉得呢",
    expect: "response", scope: "any",
    why: "征求意见，没说要多轮 → response。",
  },
  {
    id: "g05", category: CATEGORY.AMBIGUOUS,
    text: "这个能行吗",
    expect: "response", scope: "auto",
    why: "单点疑问 → response。",
  },

  // ---------------------------------------------------------------- H 上下文依赖
  {
    id: "h01", category: CATEGORY.CONTEXTUAL,
    text: "继续",
    expect: "topic", scope: "any", topic: ACTIVE,
    why: "当前有 Topic，用户在说「继续」→ 续接该 Topic。",
  },
  {
    id: "h02", category: CATEGORY.CONTEXTUAL,
    text: "接着刚才的说",
    expect: "topic", scope: "any", topic: ACTIVE,
    why: "明确续接当前 Topic。",
  },
  {
    id: "h03", category: CATEGORY.CONTEXTUAL,
    text: "补充一个数据：线上其实是 8000",
    expect: "topic", scope: "any", topic: ACTIVE,
    why: "对当前 Topic 的补充证据，应关联现有 Topic 而不是另起一次问询。",
  },
  {
    id: "h04", category: CATEGORY.CONTEXTUAL,
    text: "对了，帮我看下今天的日程",
    expect: "response", scope: "auto", topic: ACTIVE,
    why: "与当前 Topic 无关的新请求——有 Topic 不等于所有消息都归入它。",
  },
  {
    id: "h05", category: CATEGORY.CONTEXTUAL,
    text: "换个话题，讲讲部署流程",
    expect: "response", scope: "auto", topic: ACTIVE,
    why: "用户明确换话题。",
  },
]);

/** 用户在验收表里点名要求的那十句（硬门槛，不允许失败）。 */
export const MUST_PASS = Object.freeze([
  "大家深入讨论一下",
  "我们把这个问题好好聊透",
  "让他们针对彼此的观点来回交流",
  "架构师和风险分析师继续交锋",
  "别直接给我结论，让他们互相辩论",
  "深入分析一下这个架构",
  "帮我仔细检查这份设计",
  "大家分别说说自己的看法",
  "兄弟们出来冒个泡",
  "这个方案有什么问题",
]);

/** 成员名（和语料里的「架构师」「风险分析师」对得上，用于校验成员过滤）。 */
export const MEMBERS = Object.freeze([
  { id: "p1", name: "技术架构师" },
  { id: "p2", name: "验收官" },
  { id: "p3", name: "风险分析师" },
]);
