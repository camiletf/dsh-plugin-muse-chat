/**
 * Issue Same-Match Veto（0.164.1）
 *
 * 背景：真实模型跑分里，`same_issue` 偶尔被误判。四轮 40 组语料实测 0/0/0/2，
 * 出错的两组是「这个问题怎么处理」「要不要现在就定」——**句子里没有一个实词**
 * 和已有议题重合（字符重叠 0.000），模型是凭上下文指代入的。
 *
 * 否决判据**不是**全局字符重叠阈值（那会把 rs10「缓存选哪个」这种
 * 重叠 0.045 的合法改写一起拒掉），而是**语义锚点充分性**：
 *
 *   1. 把通用指代词、讨论动作词从新议题里剥掉，剩下的才是"锚点文本"
 *   2. 锚点文本为空 → 它本身不构成独立议题 → **不创建 Issue**，Claim 保持 unanchored
 *   3. 锚点文本非空，但与目标议题**一个锚点都不共享** → 关系无法确认 → 降级 uncertain
 *   4. 有共享锚点 → 放行（哪怕字符重叠很低）
 *
 * 低字符重叠**不自动否决**——「缓存选哪个」与「缓存层该选进程内缓存还是
 * Redis 集中式缓存」重叠只有 0.045，但「缓存」是明确锚点，必须放行。
 */

/** 通用指代词 / 名词化 / 讨论动作词：都不能充当语义锚点。 */
const GENERIC_PATTERNS = [
  // 指代词
  /这个/g, /那个/g, /这些/g, /那些/g, /上面(那个|这个)?/g, /上述(的)?/g,
  /前述(的)?/g, /前面(那个|这个)?/g, /刚才(那个|这个)?/g, /这条/g, /那条/g,
  // 名词化
  /说法/g, /选项/g, /事情/g, /件事/g, /那件/g, /情况/g, /问题/g, /议题/g, /怎么看/g, /如何看/g,
  // 疑问词：不能充当锚点（否则「多少」会让任何两个问题"共有锚点"）
  /多少/g, /什么/g, /哪些/g, /哪个/g, /如何/g, /怎么/g, /为何/g, /是否/g, /几点/g,
  // 讨论动作 / 话语词
  /怎么处理/g, /怎么办/g, /怎么定/g, /怎么选/g, /处理/g, /确认/g, /考虑/g, /要不要/g, /是不是/g, /对不对/g,
  /行不行/g, /合不合适/g, /合适吗/g, /可以吗/g, /再确认/g, /确认一下/g, /再说一下/g,
  /看一下/g, /定一下/g, /先这样/g, /现在就定/g, /选哪个/g, /挑哪个/g, /用哪个/g,
  /先/g, /再/g, /就/g, /定/g, /现在/g, /到底/g, /一下/g, /吧/g, /呢/g, /吗/g,
];

const PUNCT = /[\s，。！？、；：""''（）()《》…,.!?;:\-@#*`[\]【】]/g;

/** 剥掉通用词后剩下的文本。 */
export function anchorTextOf(text) {
  let value = String(text || "");
  for (const pattern of GENERIC_PATTERNS) value = value.replace(pattern, " ");
  return value.replace(PUNCT, "").trim();
}

/**
 * 从锚点文本里切出内容词：CJK 连续段按 2 字滑窗，拉丁文按 ≥3 字母词。
 * 单字不成锚点（「上」「下」这种不足以支撑对应关系）。
 */
export function anchorsOf(text) {
  const raw = anchorTextOf(text);
  if (!raw) return [];
  const out = new Set();
  for (const run of raw.match(/[\u4e00-\u9fa5]+/g) || []) {
    if (run.length === 1) continue;
    if (run.length === 2) { out.add(run); continue; }
    for (let index = 0; index + 2 <= run.length; index += 1) out.add(run.slice(index, index + 2));
  }
  for (const word of raw.match(/[a-zA-Z][a-zA-Z0-9_]{2,}/g) || []) out.add(word.toLowerCase());
  return [...out];
}

/**
 * 两条议题之间共享多少锚点（用目标议题的**完整**归一文本做包含判断）。
 */
export function sharedAnchors(incoming, target) {
  const targetText = String(target || "").toLowerCase().replace(PUNCT, "");
  if (!targetText) return [];
  return anchorsOf(incoming).filter((anchor) => targetText.includes(anchor.toLowerCase()));
}

/**
 * 裁决：这条 same_issue 该不该被否决。
 *
 * @returns {{
 *   veto:boolean,
 *   action:"allow"|"drop"|"downgrade",
 *   reason:string,
 *   anchors:string[],
 *   shared:string[],
 * }}
 */
export function vetoSameMatch({ incoming, target }) {
  const anchors = anchorsOf(incoming);
  const shared = sharedAnchors(incoming, target);

  // ① 剥掉通用词后什么都不剩 → 它本身不构成独立议题
  if (anchors.length === 0) {
    return { veto: true, action: "drop", reason: "no-semantic-anchor", anchors, shared };
  }

  // ② 有锚点，但和目标议题一个都不共享 → 关系无法确认（降级，不是丢弃）
  if (shared.length === 0) {
    return { veto: true, action: "downgrade", reason: "anchor-mismatch", anchors, shared };
  }

  // ③ 有共享锚点 → 放行。字符重叠再低也不否决。
  return { veto: false, action: "allow", reason: "anchored", anchors, shared };
}
