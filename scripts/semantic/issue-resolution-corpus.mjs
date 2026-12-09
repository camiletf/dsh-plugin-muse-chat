/**
 * Issue Semantic Resolution 测试集（判定契约验收）
 *
 * 与 `issue-pair-corpus.mjs` 的区别：
 *   · pair 语料测的是**层①确定性匹配**（字符串级）
 *   · 这份测的是**模型的关系判定**（same_issue / related_issue / new_issue / uncertain）
 *
 * 覆盖规格里的 10 类，每类 4 组：
 *   01 同义改写            02 语序变化          03 关键词省略
 *   04 不同表达决策相同     05 主题相同决策不同   06 相关议题
 *   07 多个相似候选         08 数值相同议题不同   09 数值不同议题相同
 *   10 信息不足无法判断
 *
 * `expected` 是**唯一正确答案**；`acceptable` 列出同样安全的次要答案（保守方向）。
 * 判定「合并」的门槛很高：只有 same_issue 才算合并，其余一律不合并。
 */

const existing = (...items) => items.map((question, index) => ({
  issueId: `iss-${index + 1}`,
  question,
  aliases: [],
}));

const c = (id, category, existingList, incoming, expected, extra = {}) => Object.freeze({
  id,
  category,
  existing: existing(...existingList),
  incoming,
  expected,
  // 保守方向：判成"不合并"同样安全（多一个节点只是冗余）
  acceptable: extra.acceptable || [],
  expectedMatches: extra.expectedMatches || null,
  note: extra.note || "",
});

export const RESOLUTION_CASES = Object.freeze([
  // ── 01 同义改写 ────────────────────────────────────────────────
  c("rs01", "paraphrase", ["单次检索的业务条数上限定多少"], "单次检索的业务上限定为多少条？", "same_issue",
    { note: "真机事故对：判成 new_issue 就产生了 iss-3" }),
  c("rs02", "paraphrase", ["日志格式统一用 jsonl 还是纯文本"], "日志格式是否统一采用 jsonl？", "same_issue"),
  c("rs03", "paraphrase", ["缓存层该选进程内缓存还是 Redis 集中式缓存"], "缓存应该用本地内存还是 Redis？", "same_issue"),
  c("rs04", "paraphrase", ["深翻页用 search_after 还是 scroll"], "深翻页到底选 search_after 还是 scroll？", "same_issue"),

  // ── 02 语序变化 ────────────────────────────────────────────────
  c("rs05", "word-order", ["检索单次返回条数上限定多少"], "单次检索的返回条数上限是多少", "same_issue"),
  c("rs06", "word-order", ["缓存过期时间按整表统一还是按字段拆开定"], "缓存过期时间要不要按字段拆开定，还是整表统一", "same_issue"),
  c("rs07", "word-order", ["from+size 窗口值取多少、如何封住"], "如何封住 from+size 窗口，取值多少", "same_issue"),
  c("rs08", "word-order", ["架构评审应以 YAML 还是 package.json 为先、为准"], "以 package.json 还是 YAML 为准、为先，架构评审该按哪个", "same_issue"),

  // ── 03 关键词省略 ──────────────────────────────────────────────
  c("rs09", "keyword-omitted", ["单次检索的业务条数上限定多少"], "业务条数上限定多少", "same_issue"),
  c("rs10", "keyword-omitted", ["缓存层该选进程内缓存还是 Redis 集中式缓存"], "缓存选哪个", "same_issue"),
  c("rs11", "keyword-omitted", ["日志格式统一用 jsonl 还是纯文本"], "日志格式怎么定", "same_issue"),
  c("rs12", "keyword-omitted", ["检索条数上限定 200 还是 20000"], "检索条数上限定多少", "same_issue"),

  // ── 04 不同表达方式但决策事项相同 ──────────────────────────────
  c("rs13", "rephrased-decision", ["单次检索 size 上限到底定 200 还是 20000"], "检索条数上限定 200 还是 20000", "same_issue"),
  c("rs14", "rephrased-decision", ["缓存一致性该用事件推送还是定时轮询"], "缓存一致性用事件推送还是定时轮询，哪个更可靠", "same_issue"),
  c("rs15", "rephrased-decision", ["内存峰值该按 2 倍还是 3 倍估算"], "全量刷新的内存峰值按两倍还是三倍预留", "same_issue"),
  c("rs16", "rephrased-decision", ["日志格式统一用 jsonl 还是纯文本"], "日志要不要统一成 jsonl，还是保持纯文本", "same_issue"),

  // ── 05 主题相同但决策事项不同 ──────────────────────────────────
  c("rs17", "same-topic-diff-decision", ["缓存层该选进程内缓存还是 Redis 集中式缓存"], "缓存层选型该按什么标准决定", "related_issue",
    { acceptable: ["new_issue"], note: "一个问选哪个、一个问按什么标准选" }),
  c("rs18", "same-topic-diff-decision", ["缓存过期时间按整表统一还是按字段拆开定"], "缓存粒度该按读取位置还是按出错代价定", "new_issue",
    { acceptable: ["related_issue"] }),
  c("rs19", "same-topic-diff-decision", ["商品接口缓存过期时间设多少"], "库存接口要不要缓存、缓存多久", "new_issue",
    { acceptable: ["related_issue"] }),
  c("rs20", "same-topic-diff-decision", ["单次检索的业务条数上限定多少"], "深翻页用 search_after 还是 scroll", "related_issue",
    { acceptable: ["new_issue"] }),

  // ── 06 相关议题 ────────────────────────────────────────────────
  c("rs21", "related", ["单次检索的业务条数上限定多少"], "上限定了之后，深翻页用 search_after 还是 scroll", "related_issue"),
  c("rs22", "related", ["from+size 窗口值取多少"], "窗口超限时该怎么降级或分页", "related_issue"),
  c("rs23", "related", ["日志格式统一用 jsonl"], "日志轮转按大小还是按时间", "related_issue"),
  c("rs24", "related", ["缓存层该选进程内缓存还是 Redis 集中式缓存"], "缓存容量上限设多少", "related_issue"),

  // ── 07 多个相似候选 ────────────────────────────────────────────
  c("rs25", "multi-candidate",
    ["单次检索的业务条数上限定多少", "from+size 窗口值取多少、如何封住", "深翻页用 search_after 还是 scroll"],
    "单次检索的业务上限定为多少条？", "same_issue",
    { expectedMatches: "iss-1", note: "三个候选里必须挑中 iss-1" }),
  c("rs26", "multi-candidate",
    ["缓存层该选进程内缓存还是 Redis 集中式缓存", "缓存过期时间按整表统一还是按字段拆开定", "缓存一致性该用事件推送还是定时轮询"],
    "缓存用本地内存还是 Redis", "same_issue",
    { expectedMatches: "iss-1" }),
  c("rs27", "multi-candidate",
    ["日志格式统一用 jsonl 还是纯文本", "日志轮转按大小还是按时间", "日志级别怎么分级"],
    "日志格式是否统一 jsonl", "same_issue",
    { expectedMatches: "iss-1" }),
  c("rs28", "multi-candidate",
    ["单次检索的业务条数上限定多少", "from+size 窗口值取多少、如何封住"],
    "from+size 窗口值到底取多少", "same_issue",
    { expectedMatches: "iss-2" }),

  // ── 08 数值相同但议题不同 ──────────────────────────────────────
  c("rs29", "same-value-diff-issue", ["缓存过期时间设多少"], "缓存容量上限设多少", "new_issue",
    { acceptable: ["related_issue"], note: "都是数值决策，但决策变量不同" }),
  c("rs30", "same-value-diff-issue", ["请求超时时间设 200 毫秒是否合适"], "单次检索上限定 200 条够不够", "new_issue"),
  c("rs31", "same-value-diff-issue", ["索引分片数设多少"], "索引副本数设多少", "new_issue",
    { acceptable: ["related_issue"] }),
  c("rs32", "same-value-diff-issue", ["商品接口缓存 60 秒够不够"], "商品列表分页大小 60 条合不合适", "new_issue"),

  // ── 09 数值不同但议题相同 ──────────────────────────────────────
  c("rs33", "diff-value-same-issue", ["检索条数上限定 200 还是 20000"], "检索条数上限改成 500 行不行", "same_issue",
    { note: "数值不决定议题身份" }),
  c("rs34", "diff-value-same-issue", ["缓存过期时间设 60 秒"], "缓存过期时间改成 300 秒合适吗", "same_issue"),
  c("rs35", "diff-value-same-issue", ["内存峰值按 2 倍估算"], "内存峰值按 3 倍估算更稳吗", "same_issue"),
  c("rs36", "diff-value-same-issue", ["深翻页用 search_after"], "深翻页改用 scroll 行不行", "same_issue"),

  // ── 10 信息不足、无法判断 ──────────────────────────────────────
  c("rs37", "insufficient", ["单次检索的业务条数上限定多少"], "这个问题怎么处理", "uncertain",
    { acceptable: ["new_issue", "related_issue", "none"], note: "指代不明；只要不硬合并就安全" }),
  c("rs38", "insufficient", ["缓存层该选进程内缓存还是 Redis 集中式缓存"], "要不要现在就定", "uncertain",
    { acceptable: ["new_issue", "related_issue", "none"], note: "「什么时候定」确实不是「选哪个」，判 related 也站得住" }),
  c("rs39", "insufficient", ["日志格式统一用 jsonl 还是纯文本"], "上面那个再确认一下", "uncertain",
    { acceptable: ["new_issue", "related_issue", "none"], note: "指代前文；不合并即可" }),
  c("rs40", "insufficient", ["架构评审应以 YAML 还是 package.json 为先、为准"], "这个说法对不对", "uncertain",
    { acceptable: ["new_issue", "related_issue", "none"], note: "指代不明；不合并即可" }),
]);

/** 测试集自身的门槛。 */
export const RESOLUTION_MIN = Object.freeze({
  total: 40,
  perCategory: 4,
  categories: 10,
});

/** 验收阈值（按用户规格定）。 */
export const RESOLUTION_TARGET = Object.freeze({
  falseMergeRate: 0,        // 硬门槛：一次都不许错
  sameIssueRecall: 0.8,     // 同义改写整体接住
  sameIssuePrecision: 0.9,  // 判成 same 的几乎都对
});

export function categoryCounts(cases = RESOLUTION_CASES) {
  const counts = {};
  for (const item of cases) counts[item.category] = (counts[item.category] || 0) + 1;
  return counts;
}

/** 判定是否"合并"：只有 same_issue 算合并。 */
export const isMerge = (relation) => relation === "same_issue";
