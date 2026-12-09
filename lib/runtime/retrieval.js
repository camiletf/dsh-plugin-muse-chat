/**
 * Muse 群聊 · 检索（Collective Memory v1.0 · M6）
 *
 * 四层召回，从便宜到贵，全部确定性、不调模型、不做 embedding：
 *
 *   ① tag 命中     记忆的 tags 与成员 capabilities 有交集（M4 已有，角色化的基础）
 *   ② 关键词召回   用户此刻这句话里的词，出现在记忆的 title / content / tags 里
 *   ②b 同义扩展    关键词表 + 受控同义词表（P1-3）：解决「回滚」vs「恢复」召不回
 *   ②c 模糊相似    字符二元组（bigram）Jaccard：解决换一种说法召不回
 *   ③ 关联扩展     沿关系多走一跳：命中的记忆 → 它的 relatedIds、同 requestId、
 *                  所属 Topic 的 relatedTopics 里的记忆
 *
 * 为什么需要 ②：M5 实测里，记忆 tag 是「存储,jsonl,sqlite,风险」，
 * 用户问「回滚怎么办」——没有一条 tag 命中，relevant 段就是空的。记忆在库里却召不回。
 *
 * 为什么需要 ③：一条决策往往和它的依据（evidence/claim）一起产生，只召回决策本身，
 * 成员看到「已定用 B」却不知道为什么定，容易重新讨论。
 *
 * 语义 Top-K 不在这里：它需要 embedding 基础设施，是明确的后续项。
 *
 * ── 这一层够不着什么（实测，2026-11-25）────────────────────────────────
 * 记忆标题是「jsonl 回滚需重写全量文件」时：
 *   问「回滚要不要重写整个文件」 → 命中（「回滚」「重写」在标题里）
 *   问「崩溃之后怎么恢复」       → 空（「恢复」与「回滚」同义但不同词）
 * 确定性匹配只认字面，不认同义。这是设计边界，不是 bug——
 * 同义召回必须靠语义 Top-K。在那之前，靠两样东西兜着：
 *   1. agent 自己的会话历史（同一房间里它记得自己说过什么）；
 *   2. 提取时把常用同义词一起写进 tags。
 */

/** 归一成可比较的 token：小写、去标点空白。 */
import { bigramJaccard } from "./util.js";

const norm = (text) => String(text || "").toLowerCase().replace(/[\s，。！？、；：""''（）《》…,.!?;:\-@#*`[\]()]/g, "");

/**
 * 从一句话里抽出可用于召回的词。
 * 中文没有空格，所以用「滑窗 + 最短长度」：英文/数字按整词，中文按 2 字窗。
 * 这是召回，不是分词——宁可多召回几条，由后面的打分排序。
 *
 * 短标识符（方案 A、选项 B、版本 v1、P0）是方案讨论里最常见的指代，
 * 但直接把最短长度降到 1 会把 the/a/of 全放进来。
 * 折中：单字符只有在「方案 / 选项 / 版本 / 路线 / 第 N」这类词后面才单独成词。
 */
const SHORT_LABEL = /(?:方案|选项|路线|计划|采用|改用|换成|还是|选|用)\s*([a-z])\b/gi;
/** 「版本 v1」「阶段 P0」「第 2 版」这类 1–2 字符的编号。 */
const SHORT_CODE = /(?:版本|阶段|迭代|优先级|第)\s*([a-z]?\d{1,2}|[a-z]\d?)\b/gi;

export function termsOf(text, { minLatin = 3, cjkWindow = 2 } = {}) {
  const raw = String(text || "");
  const out = new Set();
  // 紧跟在「方案 / 选项 …」后面的单字符：A、B、1、0
  for (const hit of raw.matchAll(SHORT_LABEL)) out.add(hit[1].toLowerCase());
  for (const hit of raw.matchAll(SHORT_CODE)) out.add(hit[1].toLowerCase());
  // 英文 / 数字标识符（jsonl、sqlite、api、500、v2 …）
  for (const hit of raw.matchAll(/[a-z0-9_][a-z0-9_.-]+/gi)) {
    const token = hit[0].toLowerCase();
    if (token.length >= minLatin) out.add(token);
  }
  // 中文 2 字窗
  const cjk = raw.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const run of cjk) {
    for (let index = 0; index + cjkWindow <= run.length; index += 1) {
      out.add(run.slice(index, index + cjkWindow));
    }
  }
  return [...out];
}

/**
 * 受控同义词表（P1-3）。
 *
 * 这是这一层「语义」的全部来源——不是 embedding，是一张人工维护的小表。
 * 原则：只收运维场景里**确实同义**的说法，不收「相关但不同」的词，
 * 否则会把「回滚」的召回污染成「所有关于故障的记忆」。
 */
export const SYNONYMS = Object.freeze({
  回滚: ["恢复", "退回", "撤销", "rollback", "revert"],
  恢复: ["回滚", "重新加载", "recover"],
  崩溃: ["宕机", "挂了", "中断", "crash", "崩溃恢复"],
  存储: ["持久化", "落盘", "storage"],
  缓存: ["cache"],
  报错: ["异常", "错误", "失败", "error", "exception"],
  性能: ["延迟", "慢", "耗时", "latency", "perf"],
  风险: ["故障", "事故", "隐患", "risk"],
  索引: ["index"],
  部署: ["上线", "发布", "deploy", "release"],
  测试: ["验证", "校验", "test", "verify"],
  配置: ["config", "设置"],
  日志: ["log", "logging"],
  并发: ["多进程", "多线程", "concurrency"],
  一致性: ["不一致", "同步", "consistent"],
  迁移: ["升级", "migrate", "migration"],
  备份: ["快照", "backup", "snapshot"],
  回放: ["重放", "replay"],
});

/** 把一组词按同义词表扩展（含反向：表里是别人同义词的，也要能扩回来）。 */
export function expandTerms(terms) {
  const out = new Set(terms);
  const reverse = new Map();
  for (const [head, alts] of Object.entries(SYNONYMS)) {
    for (const alt of alts) {
      const list = reverse.get(alt) || [];
      list.push(head);
      reverse.set(alt, list);
    }
  }
  for (const term of terms) {
    for (const alt of SYNONYMS[term] || []) out.add(alt);
    for (const head of reverse.get(term) || []) out.add(head);
  }
  return [...out];
}

/** 一条记忆的可检索文本。 */
const haystackOf = (item) =>
  norm([item.title, item.content, ...(Array.isArray(item.tags) ? item.tags : [])].join(" "));

/**
 * 关键词召回：句子里的词有多少个出现在记忆里。
 * @returns {Array<{item: object, score: number}>} 按命中数降序，0 命中的不返回。
 */
export function keywordRecall(memories, query, { limit = 6, synonyms = true } = {}) {
  const base = termsOf(query);
  if (base.length === 0) return [];
  const terms = synonyms ? expandTerms(base) : base;
  const scored = [];
  for (const item of Array.isArray(memories) ? memories : []) {
    if (!item || (item.status !== "active" && item.status !== "disputed")) continue;
    const haystack = haystackOf(item);
    let hits = 0;
    for (const term of terms) {
      if (term && haystack.includes(norm(term))) hits += 1;
    }
    if (hits > 0) scored.push({ item, score: hits });
  }
  return scored.sort((left, right) => right.score - left.score).slice(0, limit);
}

/**
 * 模糊相似召回（P1-3）：整句与条目的字符二元组重合度。
 *
 * 关键词召回是「词对得上」，这一层是「话像不像」——
 * 「整份重写」和「全量重写」共享「重写」，关键词层对不上，这层能捞到。
 * 阈值不能低：0.2 以下多是巧合重合（「采用方案 A」和「采用方案 B」就有 0.6，
 * 但那两个是不同方案），所以这里只作为**补充**，权重低于关键词命中。
 */
export function fuzzyRecall(memories, query, { limit = 4, threshold = 0.34 } = {}) {
  const scored = [];
  for (const item of Array.isArray(memories) ? memories : []) {
    if (!item || (item.status !== "active" && item.status !== "disputed")) continue;
    const text = [item.title, item.content].filter(Boolean).join(" ");
    const score = bigramJaccard(query, text);
    if (score >= threshold) scored.push({ item, score });
  }
  return scored.sort((left, right) => right.score - left.score).slice(0, limit);
}

/**
 * 关联扩展：沿关系多走一跳。
 *   · 命中记忆的 relatedIds；
 *   · 与命中记忆同 requestId 的其它记忆（同一次讨论产生的）；
 *   · 命中记忆所属 Topic 的 relatedTopics 里，其它记忆。
 * 只走一跳；不递归——递归会把整库都拉进来。
 */
export function expandByRelations(seeds, memories, topics = [], { limit = 4 } = {}) {
  const all = Array.isArray(memories) ? memories : [];
  const byId = new Map(all.map((item) => [item && item.id, item]));
  const alive = (item) => item && (item.status === "active" || item.status === "disputed");
  const seedIds = new Set((Array.isArray(seeds) ? seeds : []).map((item) => item && item.id).filter(Boolean));
  const found = new Set();

  const topicIds = new Set();
  const requestIds = new Set();
  for (const seed of Array.isArray(seeds) ? seeds : []) {
    if (!seed) continue;
    for (const id of seed.relatedIds || []) if (!seedIds.has(id)) found.add(id);
    for (const id of seed.supportingTopics || []) topicIds.add(id);
    if (seed.requestId) requestIds.add(seed.requestId);
  }
  // 所属 Topic 的相邻段
  const neighborTopics = new Set();
  for (const topic of Array.isArray(topics) ? topics : []) {
    if (!topic || !topicIds.has(topic.id)) continue;
    for (const id of topic.relatedTopics || []) neighborTopics.add(id);
  }

  for (const item of all) {
    if (!alive(item) || seedIds.has(item.id)) continue;
    if ((item.supportingTopics || []).some((id) => neighborTopics.has(id))) found.add(item.id);
    else if (item.requestId && requestIds.has(item.requestId)) found.add(item.id);
  }
  return [...found].map((id) => byId.get(id)).filter(alive).slice(0, limit);
}

/** 去重合并，保持前面的优先。 */
export function mergeUnique(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

/**
 * 组合召回：tag 命中 → 关键词召回 → 关联扩展，各自限量后合并。
 * 这是 contextBlock 的 ③ relevant 段实际用的入口。
 */
export function recall(memories, { member = null, query = "", topics = [], limit = 8 } = {}) {
  const caps = (member && member.snapshot && Array.isArray(member.snapshot.capabilities))
    ? member.snapshot.capabilities
    : [];
  const othersTags = (item) => (item.tags || []).filter((tag) => !caps.includes(tag));

  // ① tag 命中（角色化）
  const byTag = (Array.isArray(memories) ? memories : [])
    .filter((item) => item && (item.status === "active" || item.status === "disputed"))
    .filter((item) => caps.length > 0 && (item.tags || []).some((tag) => caps.includes(tag)))
    .slice(-6).reverse();

  // ② 关键词召回（与角色无关：用户问到了，谁都应该看得到）
  const byKeyword = keywordRecall(memories, query, { limit }).map((row) => row.item);
  // ②c 模糊相似：换一种说法也能捞到（权重最低，只补位）
  // 以前写死 limit: 3，调用方要 8 条时它仍然只补 3 条——查询换个问法结果数就变，
  // 模型因此以为「这个房间里没有更多记忆」。现在跟着 limit 走。
  const byFuzzy = fuzzyRecall(memories, query, { limit: Math.min(limit, 6) }).map((row) => row.item);

  // ③ 关联扩展
  const expanded = expandByRelations([...byTag, ...byKeyword, ...byFuzzy], memories, topics, { limit: 4 });

  // 补足：无专业标签的通用记忆（与 M4 规则一致，别人的专业标签不进来）
  const generic = (Array.isArray(memories) ? memories : [])
    .filter((item) => item && (item.status === "active" || item.status === "disputed"))
    .filter((item) => ["claim", "lesson", "insight"].includes(item.kind))
    .filter((item) => othersTags(item).length === 0)
    .slice(-4).reverse();

  // 兜底补足只在前面三层都没召回到东西时才生效。
  // 以前无条件追加，结果「已经召回了相关的，还要再硬塞几条无关的」——
  // 相关记忆段里混进噪声，比空着更糟。
  const hit = mergeUnique(byTag, byKeyword, byFuzzy, expanded);
  if (hit.length > 0) return hit.slice(0, limit);
  return generic.slice(0, limit);
}

/* ═══════════════════════════════════════════════════════════════════════
 * v1.2：语义召回（embedding 召回 + reranker 排序）
 *
 * 与同步 recall 的关系：
 *   · 同步 recall 是降级路径，也是「精确关键词」的来源；
 *   · 本函数在它之上叠加语义召回，再用 reranker 重排。
 *
 * 关键保护：**精确关键词命中永远排在最前**。
 * 上语义最容易牺牲的就是精确召回（用户搜「journal.js」时语义模型可能觉得
 * 「配置加载」更相关），所以 keyword 命中被钉在顶部，不参与重排。
 * ═══════════════════════════════════════════════════════════════════════ */


/** 低于这个余弦值的不进候选——绝对阈值分不干净，只用来挡明显的噪声。 */
export const SEMANTIC_FLOOR = 0.35;
/** 语义层最多带几条候选进重排。 */
export const SEMANTIC_TOP_K = 8;
/** 融合分低于这个值的不进最终结果（实测：相关条目普遍 ≥0.42，噪声多在 0.3 以下）。 */
export const SEMANTIC_CUT = Number(process.env.MUSE_CUT || 0.42);
/**
 * **默认**返回条数（调用方没给 limit 时用它）。
 *
 * 注意它以前是「硬上限」：`Math.min(limit, SEMANTIC_MAX)` 会把调用方的 limit: 8
 * 砍成 4。结果是记忆一多，注入上限**恒为 4 条**，而记忆工具要 10 条也只给 4 条。
 */
export const SEMANTIC_MAX = Number(process.env.MUSE_MAX || 4);
/** 任何调用方都不能超过这个硬上限——防止某处传个 limit: 9999 把上下文撑爆。 */
export const SEMANTIC_HARD_MAX = Number(process.env.MUSE_HARD_MAX || 20);

/**
 * 余弦与重排分的融合权重。
 *
 * 为什么不能只用 reranker：实测查询「怎么防止数据丢」时，
 *   「写坏后可以从备份恢复」 rerank 0.010（对但分低）
 *   「缓存先按数据分范围」   rerank 0.147（错但分高）
 * 单看 rerank 会排反。余弦在长句上更稳，两者融合后噪声明显下降。
 */
const COSINE_WEIGHT = 0.6;
const RERANK_WEIGHT = 0.4;

/** 一条记忆送去 embedding / rerank 的文本。 */
export const semanticTextOf = (item) =>
  [item && item.title, item && item.content].filter(Boolean).join("。").slice(0, 400);

/**
 * v1.2 语义召回：embedding 召回 → reranker 重排 → 融合打分截断。
 *
 * 保护规则：**精确关键词命中永远排在最前且不参与重排**。
 * 上语义最容易牺牲的就是精确召回（用户搜「journal.js」时语义模型可能觉得
 * 「配置加载」更相关），所以 keyword 命中被钉在顶部。
 *
 * @returns {Promise<object[]>}
 */
export async function recallAsync(memories, { member = null, query = "", topics = [], limit = 8, semantic = null } = {}) {
  const alive = (item) => item && (item.status === "active" || item.status === "disputed");
  const all = (Array.isArray(memories) ? memories : []).filter(alive);

  // ① v1.1 的确定性层（tag / 关键词 / 模糊 / 关联）——同时是降级路径
  const base = recall(all, { member, query, topics, limit });
  // 调用方的 limit 说了算；SEMANTIC_MAX 只作默认值，SEMANTIC_HARD_MAX 兜住失控
  const wanted = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : SEMANTIC_MAX;
  const ceiling = Math.min(wanted, SEMANTIC_HARD_MAX);
  if (!semantic || !semantic.enabled || all.length === 0 || !String(query || "").trim()) {
    return base.slice(0, ceiling);
  }
  const status = typeof semantic.status === "function" ? semantic.status() : { enabled: true, cooling: false };
  if (!status.enabled || status.cooling) return base.slice(0, ceiling);

  // ② 语义召回：查询与各条记忆一起算向量（记忆侧命中磁盘缓存，只有首次真的发请求）
  let vectors = null;
  try {
    // queries 标注出哪一条是查询：Qwen3 这类模型要求查询加指令前缀
    vectors = await semantic.embed([String(query), ...all.map(semanticTextOf)], { queries: [String(query)] });
  } catch {
    return base.slice(0, ceiling);
  }
  const queryVector = vectors && vectors.get(String(query));
  if (!queryVector) return base.slice(0, ceiling);

  const cosineOf = new Map();
  for (const item of all) {
    const vector = vectors.get(semanticTextOf(item));
    if (!vector) continue;
    const score = semantic.cosine(queryVector, vector);
    if (score >= SEMANTIC_FLOOR) cosineOf.set(item.id, score);
  }

  // ③ 锚点：精确关键词命中，钉在最前，不参与重排
  const keywordHits = keywordRecall(all, query, { limit: Math.max(ceiling, SEMANTIC_TOP_K) }).map((row) => row.item);
  const pinnedIds = new Set(keywordHits.map((item) => item.id));

  // ④ 候选池：语义命中的 top-K + v1.1 各层的结果
  const semanticHits = [...cosineOf.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, Math.max(ceiling, SEMANTIC_TOP_K))
    .map(([id]) => all.find((item) => item.id === id))
    .filter(Boolean);
  const pool = mergeUnique(semanticHits, base).filter((item) => !pinnedIds.has(item.id));

  // ⑤ 重排 + 融合打分
  let rerankScores = null;
  try {
    rerankScores = await semantic.rerank(query, pool.map(semanticTextOf));
  } catch {
    rerankScores = null;
  }
  const scored = pool.map((item, index) => {
    const cos = cosineOf.get(item.id) || 0;
    const rk = rerankScores && rerankScores.has(index) ? rerankScores.get(index) : 0;
    return { item, mix: COSINE_WEIGHT * cos + RERANK_WEIGHT * rk, cos, rk };
  });
  scored.sort((left, right) => right.mix - left.mix);

  // ⑥ 截断：融合分不够的不给（噪声）；全被截掉时至少留一条，别让模型以为没有记忆
  let kept = scored.filter((row) => row.mix >= SEMANTIC_CUT).map((row) => row.item);
  if (kept.length === 0 && scored.length > 0) kept = [scored[0].item];

  return mergeUnique(keywordHits, kept).slice(0, ceiling);
}

