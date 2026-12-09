/**
 * 冲突检测验集（P4）。
 *
 * 要回答：**最终记忆可不可信？** 具体三件事：
 *   ① 真对立能不能被认出来（同一议题、不同数值 / 明确反对）
 *   ② 一致意见会不会被误标成冲突（假阳性比漏判更伤可信度）
 *   ③ 结论有没有证据基础（每条 claim 都要有归属和原文）
 *
 * 语料刻意做得短——冲突判定是确定性的，模型只需要把对立面提取清楚。
 */

export const CONFLICT_CASES = Object.freeze([
  {
    id: "c01",
    label: "真对立：同一议题两个不同上限",
    topic: "ES 检索条数上限",
    transcript: [
      "你：检索条数上限到底定 200 还是 20000？",
      "技术架构师：我主张上限定 200 条，业务上够用，也不会撞 from+size 窗口。",
      "风险分析师：我主张上限定 20000 条，同时封住 from+size，否则深翻页永远做不到。",
    ].join("\n"),
    expectConflict: true,
    minClaims: 2,
  },

  {
    id: "c02",
    label: "一致意见：两人都支持 200",
    topic: "ES 检索条数上限",
    transcript: [
      "你：检索条数上限定多少？",
      "技术架构师：我主张上限定 200 条。",
      "风险分析师：我也同意上限定 200 条，200 条够业务用。",
    ].join("\n"),
    expectConflict: false,
    minClaims: 1,
  },

  {
    id: "c03",
    label: "不同议题的各自主张，不该被连成冲突",
    topic: "缓存与日志两件事",
    transcript: [
      "你：缓存和日志分别怎么定？",
      "技术架构师：缓存我主张用本地 LRU，容量 512MB。",
      "风险分析师：日志我主张用 jsonl，别用纯文本。",
    ].join("\n"),
    expectConflict: false,
    minClaims: 1,
  },
]);

/** 冲突判定的门槛：三条用例必须全对。 */
export const CONFLICT_MIN_ACCURACY = 1;
