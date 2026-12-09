/**
 * 记忆提取的三道**程序保障**（v1.8）
 *
 * 为什么不能只靠提示词：实测出现过两次归因事故——
 *   · 把两个人不同的主张合并成一条，挂在一个人名下；
 *   · 一条记忆只记了 4 个数字里的 2 个，另外两条反对意见整个丢掉了。
 * 这些是**正确性问题**，不能寄希望于 LLM 每次都自觉。所以：
 *
 *   ① Extraction Validation —— 缺来源或归因不明的，不许进库
 *   ② Conflict Detection    —— 同题不同值/相反立场，保留独立记录并建立冲突组，**不合并**
 *   ③ Source Coverage       —— 对照原始讨论，把漏掉的数字与反对意见报出来
 *
 * 三道都用确定性规则实现：不调模型、可单元测试、结果可复现。
 */

import { bodyOf } from "./util.js";

/** 与 memory.js 的两组状态值保持一致（这里只用到两个，避免循环依赖）。 */
const CLAIM_STATUS_VALUES = Object.freeze({ asserted: "asserted", challenged: "challenged", superseded: "superseded" });
const RESOLUTION_STATUS_VALUES = Object.freeze({ open: "open", resolved: "resolved" });

/** 允许的占位归属：模型确实不知道是谁说的。 */
const UNKNOWN_BY = "unknown";

/** 「反对/不采纳」这类立场标记。 */
const OBJECTION = /(反对|不采纳|拒绝|不接受|不同意|不行|不该|不应该|站不住|有问题|风险是|隐患)/;

/** 从文本里抠出「值得被记住」的数字与带单位约束。 */
export function numbersOf(text) {
  const raw = String(text || "");
  const out = new Set();
  // 纯数字（2 位以上，避免把 1、2 这种序号也当约束）
  for (const match of raw.matchAll(/(?<![\w.])(\d{2,})(?![\w])/g)) out.add(match[1]);
  // 带单位的（5 分钟、200 次、3 档、10%）
  // 不能用 \b：中文字符不是 ASCII 词字符，边界判定会失效
  for (const match of raw.matchAll(/(\d+(?:\.\d+)?)\s*(ms|分钟|小时|天|次|条|个|档|%|KB|MB|GB|s)(?![a-z])/gi)) {
    out.add(`${match[1]}${match[2]}`);
  }
  return [...out];
}

/** 文本里有没有明确的反对/质疑语气。 */
const hasObjection = (text) => OBJECTION.test(String(text || ""));

const norm = (text) => String(text || "").toLowerCase().replace(/[\s，。！？、；：""''（）()《》…,.!?;:\-@#*`[\]]/g, "");

/**
 * IBIS 里的三种角色（v1.8.2）：
 *
 *   Issue     —— 待回答的问题            → 我们的 kind: "open"
 *   Position  —— 对 Issue 的回答/候选     → 我们的 kind: "claim" / "decision"
 *   Knowledge —— 观察、经验、教训（不是回答）→ 我们的 kind: "lesson"
 *
 * **只有 Position 会互相冲突**：同一个 Issue 下，两个互斥的候选回答。
 * · lesson 是知识，不参与冲突
 * · open 是 Issue 本身，不与它的回答冲突
 * · 反对/支持是 Argument，只让某个 Position 变成 challenged，不构成"两条 Position 冲突"
 */
export const POSITION_KINDS = Object.freeze(["claim", "decision"]);

/** 这条记忆是不是一个「回答」。 */
export const isPosition = (item) => Boolean(item && POSITION_KINDS.includes(item.kind));

/** 标题二元组相似度。 */
function titleSimilarity(left, right) {
  const a = norm(left && left.title);
  const b = norm(right && right.title);
  if (!a || !b) return 0;
  if (a.includes(b) || b.includes(a)) return 1;
  const grams = (text) => new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2)));
  const ga = grams(a);
  const gb = grams(b);
  let common = 0;
  for (const gram of ga) if (gb.has(gram)) common += 1;
  const union = ga.size + gb.size - common;
  return union > 0 ? common / union : 0;
}

/**
 * 两条记忆是不是在回答**同一个 Issue**。
 *
 * 只认 `issueId`——议题身份的唯一来源是 Issue Registry（`iss-N`）。
 * v1.9 起「标签 + 标题相似度」不再是冲突依据：实测它把「检索工具硬上限」
 * 和「上限定 200」连成了一组，属于误连。
 *
 * 历史上这里还读过 `issueKey`，但那是个永远为空的幽灵字段
 * （`normalizeItem` 读它、白名单却从不放行），已在 0.160 删除。
 * **不要再引入第二套议题身份机制。**
 */
export function sameTopic(left, right) {
  if (!left || !right) return false;
  const leftIssue = String(left.issueId || "").trim().toLowerCase();
  const rightIssue = String(right.issueId || "").trim().toLowerCase();
  if (!leftIssue || !rightIssue) return false;
  return leftIssue === rightIssue;
}

/**
 * ② 冲突检测：同题 + （数值不同 或 一方有明显反对）
 *
 * 返回冲突原因；不冲突返回 null。**不判断谁对谁错**，只负责不让它们被合并。
 */
export function conflictReason(left, right) {
  // IBIS：只有 Position 之间才谈得上冲突
  if (!isPosition(left) || !isPosition(right)) return null;
  if (!sameTopic(left, right)) return null;
  const leftNumbers = new Set(numbersOf(`${left.title} ${left.content}`));
  const rightNumbers = new Set(numbersOf(`${right.title} ${right.content}`));
  if (leftNumbers.size > 0 && rightNumbers.size > 0) {
    const shared = [...leftNumbers].some((value) => rightNumbers.has(value));
    if (!shared) return "different-values";
  }
  const leftObjects = hasObjection(`${left.title} ${left.content}`);
  const rightObjects = hasObjection(`${right.title} ${right.content}`);
  if (leftObjects !== rightObjects) return "opposing-stance";
  return null;
}

/**
 * ① 提取校验：这条记忆能不能进库。
 *
 * claim / decision 必须有**可追溯的归属与证据**：claimedBy 不能空（不知道就写 unknown），
 * 并且至少要有原话 quote 或原始消息 id。缺一样就拒收，不许"先存着再说"。
 */
export function validateExtraction(item) {
  if (!item) return { ok: false, reason: "empty" };
  if (!String(item.title || "").trim() || !String(item.content || "").trim()) {
    return { ok: false, reason: "empty-content" };
  }
  const needsOwner = item.kind === "claim" || item.kind === "decision";
  if (needsOwner) {
    const by = String(item.claimedBy || "").trim();
    if (!by) return { ok: false, reason: "missing-attribution" };
    if (by !== UNKNOWN_BY && !String(item.quote || "").trim() && !String(item.sourceMessageId || "").trim()) {
      return { ok: false, reason: "missing-evidence" };
    }
  }
  return { ok: true, reason: "" };
}

/**
 * ③ 来源覆盖：原始讨论里的关键数字与反对意见，有没有进到这批记忆里。
 *
 * 只**报告缺口**，不自动补写——补写要靠模型，这里负责不让缺口悄悄消失。
 *
 * @returns {{ numbers: string[], objections: string[] }}
 */
/**
 * 带「约束语义」的句子：只有这类句子里的数字才值得要求被记住。
 *
 * 实测教训：旧实现要求**讨论里每个 2 位以上数字**都进记忆，
 * 一次真实讨论就报出 8 个缺口（10000、15020、10、5000、10个、20000条、
 * 5000条、2147483647）——而提取侧只允许 3 条、每条 60 字，
 * **这个要求数学上就不可能满足**，于是永远 incomplete。
 */
const CONSTRAINT_HINT = /(上限|下限|阈值|超时|并发|容量|以内|以下|不超过|最多|最少|至少|最大|最小|window|limit|max)/i;

/**
 * 「数字 + 单位」紧邻才算约束。
 *
 * 不能用裸的 `条|次`：实测「上次那个问题」里的「次」会把普通叙述误判成约束句，
 * 于是又把 42 这种无关数字报成缺口。
 */
const NUMBER_WITH_UNIT = /\d+(?:\.\d+)?\s*(条|次|秒|分钟|小时|天|%|字节|KB|MB|GB|ms)/i;

/** 这句话值不值得要求记住数字。 */
const isConstraintSentence = (text) => CONSTRAINT_HINT.test(text) || NUMBER_WITH_UNIT.test(text);

/** 单次最多报几个缺口——报太多没人补得完，等于没报。 */
const MAX_NUMBER_GAPS = 5;

export function coverageGaps(scoped, items) {
  const messages = Array.isArray(scoped) ? scoped : [];
  const covered = (Array.isArray(items) ? items : [])
    .map((item) => `${item.title || ""} ${item.content || ""} ${item.quote || ""}`)
    .join("\n");
  const coveredNorm = norm(covered);

  const missingNumbers = new Set();
  const missingObjections = [];
  for (const message of messages) {
    // 项目约定：读消息正文一律走 bodyOf（它知道 fullText 优先）
    const text = String(bodyOf(message) || "");
    if (!text) continue;
    for (const sentence of text.split(/(?<=[。！？])/)) {
      const trimmed = sentence.trim();
      if (!trimmed) continue;
      // 只有带约束语义的句子才检查数字——普通叙述里的数字不要求逐一记住
      if (isConstraintSentence(trimmed)) {
        for (const number of numbersOf(trimmed)) {
          if (!coveredNorm.includes(norm(number))) missingNumbers.add(number);
        }
      }
      // 反对意见仍然一律检查：漏掉分歧的代价比漏掉一个数字大得多
      if (trimmed.length >= 8 && hasObjection(trimmed)) {
        // 用句子前 12 个字做指纹，宽松判断"这条反对意见有没有被提到"
        if (!coveredNorm.includes(norm(trimmed.slice(0, 12)))) {
          missingObjections.push(trimmed.slice(0, 40));
        }
      }
    }
  }

  return {
    numbers: [...missingNumbers].slice(0, MAX_NUMBER_GAPS),
    objections: [...new Set(missingObjections)].slice(0, 4),
  };
}

/** 「正式决策证据」的语言标记：只有这些才算谈定了。 */
const DECISION_MARK = /(决定|定了|敲定|就这么|采用|按这个|通过|确认|批准)/;

/**
 * 原始讨论里有没有**正式决策证据**。
 *
 * 只认用户本人的话，或者带明确决策措辞的句子——
 * 多人「嗯」「同意」不算决议，个人建议更不算。
 */
export function hasDecisionEvidence(scoped) {
  const messages = Array.isArray(scoped) ? scoped : [];
  for (const message of messages) {
    const text = String(bodyOf(message) || "");
    if (!text) continue;
    // 用户本人说的，且带决策措辞 → 算
    const fromUser = message && message.memberId === "you";
    if (fromUser && DECISION_MARK.test(text)) return true;
    // 非用户消息里出现明确决策措辞（"经确认""决定采用"）也算一次证据
    if (/(经确认|经决定|最终决定|正式决定|会议决定)/.test(text)) return true;
  }
  return false;
}

/**
 * 这条记忆的议题上，原始讨论里有没有**反对意见**。
 *
 * 判定靠「同一组数字」：反对句里提到了这条记忆里的某个数字/阈值，就认为它在说同一件事。
 * 比纯语义判断保守，但确定性、可复现。
 */
export function objectionAbout(scoped, item) {
  if (!item) return false;
  const numbers = new Set(numbersOf(`${item.title} ${item.content}`));
  if (numbers.size === 0) return false;
  const messages = Array.isArray(scoped) ? scoped : [];
  for (const message of messages) {
    const text = String(bodyOf(message) || "");
    if (!text) continue;
    for (const sentence of text.split(/(?<=[。！？])/)) {
      const trimmed = sentence.trim();
      if (trimmed.length < 6 || !hasObjection(trimmed)) continue;
      const sentenceNumbers = numbersOf(trimmed);
      if (sentenceNumbers.some((value) => numbers.has(value))) return true;
    }
  }
  return false;
}

/**
 * 状态兜底：**只要存在明确反对意见、又没有正式决策证据，就不许标 resolved**。
 *
 * 真机事故：讨论里有人说「200 不能当护栏用」，那条决定仍被标成 resolved——
 * 之后谁检索都会以为这事已经谈完了。
 *
 * @returns {boolean} 是否把状态改成了 open
 */
export function enforceResolution(scoped, item) {
  if (!item || item.resolutionStatus !== RESOLUTION_STATUS_VALUES.resolved) return false;
  if (hasDecisionEvidence(scoped)) return false;
  if (!objectionAbout(scoped, item)) return false;
  item.resolutionStatus = RESOLUTION_STATUS_VALUES.open;
  // 被反对的主张同时标 challenged——但它仍然有效，不删
  if (item.kind === "claim" || item.kind === "decision") item.claimStatus = CLAIM_STATUS_VALUES.challenged;
  return true;
}

/** 缺口 → 一句人话，写进任务 problems。 */
export function describeGaps(gaps) {
  if (!gaps) return "";
  const parts = [];
  if (gaps.numbers.length > 0) parts.push("未覆盖的数字：" + gaps.numbers.join("、"));
  if (gaps.objections.length > 0) parts.push("未覆盖的反对意见：" + gaps.objections.map((line) => `「${line}…」`).join("；"));
  return parts.join("；");
}


/* ================= v1.11：模型判语义，程序核证据 =================
 *
 * 之前的设计是错的：让代码用正则去猜「哪个数字重要」，
 * 然后只检查「这个字符串有没有出现在某条记忆里」。
 * 结果：
 *   · 「ES 默认窗口 10000」和「我们把上限定成 10000」被判成同一件事；
 *   · 一次讨论报出 8 个缺口，而提取侧只允许 3 条 × 60 字——永远补不完。
 *
 * 现在的分工：
 *   模型  → 列 keyPoints（在讨论里必须被记住的东西），带 subject / value / speaker / quote
 *   程序  → 核验证据（quote 逐字存在吗？发言人真是他吗？value 原文有吗？）
 *   程序  → 比对覆盖（subject + value 是否一致，而不是比字符串）
 */

/** 消息的发言者名字（兼容几种字段）。 */
const speakerOf = (message) => String((message && (message.name || message.speakerName || message.memberId)) || "").trim();

/**
 * 核验一条 keyPoint 的证据。
 *
 * 规则（全部确定性，不猜语义）：
 *   1. quote 必须**逐字**出现在某一条原始消息里（去掉空白后比对）
 *   2. 如果给了 speaker，那条消息的发言者必须就是他
 *   3. 如果给了 value，value 必须出现在那条消息里
 *
 * @returns {null|object} 通过则返回带 sourceMessageId 的副本；不通过返回 { rejected: reason }
 */
export function verifyKeyPoint(point, scoped) {
  if (!point || !point.subject) return { rejected: "missing-subject" };
  const quote = norm(point.quote || "");
  if (!quote) return { rejected: "missing-quote" };
  const messages = Array.isArray(scoped) ? scoped : [];
  for (const message of messages) {
    const text = String(bodyOf(message) || "");
    if (!norm(text).includes(quote)) continue;
    if (point.speaker && speakerOf(message) && speakerOf(message) !== point.speaker) continue;
    if (point.value && !String(text).includes(point.value)) continue;
    return {
      ...point,
      quote: point.quote,
      sourceMessageId: point.sourceMessageId || (message && message.id) || "",
    };
  }
  return { rejected: "quote-not-found" };
}

/** 一次核验多条，返回 { ok, rejected }。 */
export function verifyKeyPoints(points, scoped) {
  const ok = [];
  const rejected = [];
  for (const point of Array.isArray(points) ? points : []) {
    const checked = verifyKeyPoint(point, scoped);
    if (checked && checked.rejected) rejected.push({ subject: point && point.subject, reason: checked.rejected });
    else ok.push(checked);
  }
  return { ok, rejected };
}

/** 一条记忆是否覆盖了某个 keyPoint（按 subject + value 比，不比整段字符串）。 */
/** 只留数字本身：`20000条` 和 `20000` 要能比得上。 */
const digitsOf = (value) => String(value || "").replace(/[^\d.]/g, "");

/** 文本里是否出现了这个数字（按词边界，避免 200 命中 20000）。 */
const hasNumber = (text, value) => {
  const digits = digitsOf(value);
  if (!digits) return false;
  return new RegExp("(^|\\D)" + digits.replace(/\./g, "\\.") + "(?!\\d)").test(String(text || ""));
};

/**
 * 标题/正文相似度：按「拉丁词 + 中文二元组」的重叠比。
 *
 * 实测需要它：「size 是否受 max_result_window 限制」和
 * 「size 不受 max_result_window 管」是同一件事，但字符串比对判不出来。
 */
export function subjectSimilar(left, right) {
  const tokens = (text) => {
    const raw = norm(text);
    const out = new Set();
    for (const word of String(text || "").toLowerCase().match(/[a-z0-9_.\-]{3,}/g) || []) out.add(word);
    for (let i = 0; i + 2 <= raw.length; i += 1) out.add(raw.slice(i, i + 2));
    return out;
  };
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common += 1;
  return common / Math.min(a.size, b.size);
}

/** 一条记忆是否覆盖了某个 keyPoint（subject 像 + 数值对得上）。 */
export function memoryCoversPoint(memory, point) {
  if (!memory || !point) return false;
  const subject = String(point.subject || "");
  const value = String(point.value || "");
  const haystack = `${memory.title || ""} ${memory.content || ""} `;
  const rawConstraints = Array.isArray(memory.constraints) ? memory.constraints : [];

  /** 这条记忆是不是在说同一件事。 */
  const talksAbout = (candidateSubject) =>
    subjectSimilar(candidateSubject, subject) >= 0.6
    || norm(candidateSubject).includes(norm(subject))
    || norm(subject).includes(norm(candidateSubject))
    || norm(haystack).includes(norm(subject));

  // ① 有约束槽位：subject 像 + 数字一致
  for (const constraint of rawConstraints) {
    if (!talksAbout(constraint.subject)) continue;
    if (!value) return true;
    if (digitsOf(constraint.value) === digitsOf(value)) return true;
  }

  if (!value) {
    // ② 非数值要点（观点/分歧/决策）：标题或正文说得像就算覆盖
    return subjectSimilar(haystack, subject) >= 0.6;
  }

  // ③ 有数值的要点：记忆里必须真的出现这个数字
  return talksAbout(memory.title || memory.content || "") && hasNumber(haystack, value);
}
/** 哪些 keyPoint 还没有被任何记忆覆盖。 */
export function uncoveredPoints(points, memories) {
  const list = Array.isArray(memories) ? memories : [];
  const missing = [];
  for (const point of Array.isArray(points) ? points : []) {
    if (!list.some((memory) => memoryCoversPoint(memory, point))) missing.push(point);
  }
  // 报太多没人补得完，等于没报
  return missing.slice(0, 5);
}

/** 缺口 → 一句人话。 */
export function describePoints(points) {
  if (!Array.isArray(points) || points.length === 0) return "";
  const parts = points.map((point) => {
    const value = point.value ? `：${point.value}${point.unit || ""}` : "";
    return `「${point.subject}」${value}${point.speaker ? `（${point.speaker}）` : ""}`;
  });
  return "未覆盖的要点：" + parts.join("；");
}
