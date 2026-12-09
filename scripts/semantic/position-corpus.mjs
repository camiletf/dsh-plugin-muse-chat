/**
 * Position Registry 验收集（P2）。
 *
 * 要回答的问题只有一个：**同一个方案，换个说法会不会碎成两个 Position？**
 *
 * 每个用例给若干「轮」，逐轮跑真实抽取 → 解析议题 → 解析 Position，
 * 然后看注册表规模。判据是**集合层面**的（涨没涨），不去猜"哪一条对应哪一条"——
 * 猜测本身就是碎片化的来源。
 */

export const POSITION_CASES = Object.freeze([
  {
    id: "p01",
    label: "同一方案换说法：注册表不该增长",
    issue: "检索条数上限定多少",
    turns: [
      "你：单次检索条数上限就定 200 条，理由说清楚\n技术架构师：我主张单次返回条数上限定 200 条，业务上够用，而且不会撞 from+size 的窗口。",
      "你：那 size 到底按多少？\n技术架构师：还是 200，我不建议动。200 条已经是业务合理线。",
    ],
    expectedPositions: 1,
  },

  {
    id: "p02",
    label: "对立方案必须分开：不能合并成一条",
    issue: "检索条数上限定多少",
    turns: [
      "你：上限定 200 还是 20000？\n技术架构师：我主张上限定 200 条，业务合理线。\n风险分析师：我主张上限定 20000 条，但要同时封 from+size 窗口。",
    ],
    expectedPositions: 2,
  },

  {
    id: "p03",
    label: "跨议题同名不合并：Position 归属 Issue",
    issue: "缓存与日志两件事",
    turns: [
      "你：缓存和日志分别怎么定？\n技术架构师：缓存方案我主张用本地 LRU，容量 512MB。\n风险分析师：日志我都主张用 jsonl，结构化好检索。",
    ],
    expectedPositions: 2,
    expectDistinctIssues: true,
  },

  {
    id: "p04",
    label: "完全重复的陈述：不产生新节点",
    issue: "日志格式用 jsonl 还是纯文本",
    turns: [
      "你：日志用什么格式？\n技术架构师：我主张用 jsonl。",
      "你：再说一次，日志用什么格式？\n技术架构师：我还是主张用 jsonl。",
      "你：最后确认一遍？\n技术架构师：确认，就是 jsonl。",
    ],
    expectedPositions: 1,
    // 已知缺口（P2 实测）：没有约束槽位的方案只能靠「规范化标题」匹配，
    // 而模型每次重述都会重新命名 → 每轮多一个节点。
    // 目标值是 1；这里显式标出来，不让它悄悄变成"期望 2"。
    knownGap: {
      target: 1,
      note: "定性方案没有身份属性，只能靠标题；靠 prompt 约束「标题不写态度/理由」才复用得上，属于弱保障",
    },
  },
  // ---------------- P2.1：Speaker 出现在标题里 / 第一人称 / 归属缺失 ----------------

  {
    id: "p05",
    label: "Speaker 在标题开头（同一方案两人说）",
    issue: "日志格式用 jsonl 还是纯文本",
    turns: [
      "你：日志用什么格式？\n技术架构师：我主张日志用 jsonl。\n风险分析师：我也主张日志用 jsonl，结构化好检索。",
    ],
    expectedPositions: 1,
    requiredSpeakers: ["技术架构师", "风险分析师"],
  },

  {
    id: "p06",
    label: "Speaker 夹在标题中间",
    issue: "缓存实现选型",
    turns: [
      "你：缓存怎么实现？\n技术架构师：缓存这块技术架构师主张用本地 LRU，容量 512MB。\n风险分析师：缓存这块风险分析师也支持本地 LRU，容量 512MB。",
    ],
    expectedPositions: 1,
    requiredSpeakers: ["技术架构师", "风险分析师"],
  },

  {
    id: "p07",
    label: "第一人称「我方」「我们」不算 Speaker",
    issue: "日志格式用 jsonl 还是纯文本",
    turns: [
      "你：日志用什么格式？\n技术架构师：我方主张日志用 jsonl。\n风险分析师：我们这边也倾向 jsonl。",
    ],
    expectedPositions: 1,
    requiredSpeakers: ["技术架构师", "风险分析师"],
  },

  {
    id: "p08",
    label: "多人提出不同方案：必须分开",
    issue: "缓存实现选型",
    turns: [
      "你：缓存怎么实现？\n技术架构师：我主张本地 LRU，容量 512MB。\n风险分析师：我主张 Redis，容量 2GB，换跨节点一致。",
    ],
    expectedPositions: 2,
    requiredSpeakers: ["技术架构师", "风险分析师"],
  },
]);

/** 碎片化率 = 实际建出的 Position 数 / 期望数；1.0 最好。 */
export const POSITION_MAX_FRAGMENTATION = 1.35;
