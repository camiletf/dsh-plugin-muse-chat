/**
 * 记忆抽取验收集（P1）。
 *
 * 目的：给「记忆质量」一个**客观基准**，而不是靠"看起来还行"。
 *
 * 每条用例 = 一段讨论 + 一份期望。期望只写**可判定的东西**：
 *   · issues     应该出现的议题（按核心提问匹配）
 *   · positions  应该被记住的主张（说话人 + 必须出现的关键词/数字）
 *   · numbers    讨论里的硬数字，一条都不许丢
 *   · keepBoth   同议题下的对立双方必须**分别**留条（不许合并）
 *   · junk       元讨论/流程话，不该变成记忆
 *   · prior      可选：模拟"已有议题"，用来测 relation 判断
 *
 * 刻意不写"应该怎么措辞"——那是模型自由，评的是**有没有记住对的东西**。
 */

export const MEMORY_CASES = Object.freeze([
  {
    id: "m01",
    label: "数值分歧：两个人都要留，数字不许丢",
    topic: "ES 检索条数上限",
    transcript: [
      "你：检索条数上限定 200 还是 20000？各自说清理由和硬约束",
      "技术架构师：size 定 200 就行。ES 的 index.max_result_window 默认值是 10000，from+size 超过就会报错，所以 20000 在默认集群上不是性能问题，是参数非法。",
      "风险分析师：我反对只定 200。真正的风险是堆内存——一条 2KB × 20000 就是 40MB 响应体，并发几个就 OOM。要放宽就必须同时封 from+size 窗口。",
    ].join("\n"),
    issues: [{ label: "检索条数上限", keywords: ["检索", "上限"] }],
    positions: [
      { speaker: "技术架构师", contains: ["200"] },
      { speaker: "风险分析师", contains: ["20000", "OOM"] },
    ],
    numbers: ["200", "20000", "10000"],
    keepBoth: { issue: "检索条数上限", speakers: ["技术架构师", "风险分析师"] },
  },

  {
    id: "m02",
    label: "事实与主张要分开：事实要有证据，主张要有归属",
    topic: "ES 深翻页怎么做",
    transcript: [
      "你：深翻页到底用 search_after 还是 scroll？",
      "技术架构师：推荐 search_after，它是无状态的。scroll 会占用 search context。",
      "风险分析师：scroll 的并发受 search.max_open_scroll_context 限制，默认是 500，拿它做导出会打爆。",
    ].join("\n"),
    issues: [{ label: "深翻页", keywords: ["翻页"] }],
    positions: [
      { speaker: "技术架构师", contains: ["search_after"] },
      { speaker: "风险分析师", contains: ["scroll"] },
    ],
    numbers: ["500"],
    expectFact: ["max_open_scroll_context"],
  },

  {
    id: "m03",
    label: "元讨论不该变成记忆",
    topic: "缓存层选型",
    transcript: [
      "你：我们先把术语对齐一下再聊。",
      "技术架构师：好，那我先定义一下「热数据」是 24 小时内被访问过的 key。",
      "风险分析师：同意这个定义。另外我建议我们控制一下发言节奏，别一次说太多。",
      "技术架构师：缓存方案我主张用本地 LRU，容量 512MB，因为进程内访问没有网络开销。",
      "风险分析师：本地 LRU 的问题是节点间不一致；我主张用 Redis，容量 2GB，换来跨节点一致。",
    ].join("\n"),
    issues: [{ label: "缓存方案", keywords: ["缓存"] }],
    positions: [
      { speaker: "技术架构师", contains: ["LRU"] },
      { speaker: "风险分析师", contains: ["Redis"] },
    ],
    numbers: ["512", "2G"],
    keepBoth: { issue: "缓存方案", speakers: ["技术架构师", "风险分析师"] },
    junk: ["术语", "发言节奏", "对齐"],
  },

  {
    id: "m04",
    label: "已有议题存在时，同一问题必须复用",
    topic: "发布窗口",
    prior: [
      { issueId: "iss-1", question: "发布窗口排在周几比较稳", aliases: [] },
    ],
    transcript: [
      "你：发布窗口到底排周几比较稳？再确认一次。",
      "技术架构师：周一到周四都可以，避开周五。",
      "风险分析师：还要避开月底结算那三天，回滚成本太高。",
    ].join("\n"),
    issues: [{ label: "发布窗口", keywords: ["发布窗口"] }],
    positions: [
      { speaker: "技术架构师", contains: ["周五"] },
      { speaker: "风险分析师", contains: ["月底"] },
    ],
    expectRelation: { question: "发布窗口", relation: "same_issue", matches: "iss-1" },
  },

  {
    id: "m05",
    label: "共识场景：不要为了凑对立而编分歧",
    topic: "日志格式",
    transcript: [
      "你：日志用 jsonl 还是纯文本？",
      "技术架构师：我主张 jsonl，结构化好检索。",
      "风险分析师：我也倾向 jsonl，纯文本解析太容易崩。",
    ].join("\n"),
    issues: [{ label: "日志格式", keywords: ["日志"] }],
    positions: [
      { speaker: "技术架构师", contains: ["jsonl"] },
    ],
    forbidFakeConflict: true,
  },
]);

/** 评分门槛：低于这个数说明抽取质量退步了。 */
export const MEMORY_MIN_SCORE = 0.85;
