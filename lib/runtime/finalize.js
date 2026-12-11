/**
 * Muse 群聊 · 结论与校验（P1）
 *
 * 两条独立调用：
 *   · summarize  记录员：只整理不裁决，输出 answer/consensus/divergences/open
 *   · verify     另一个模型：逐条判断能否在记录里找到原句，找不到的挪进「待确认」
 */

import { bodyOf, extractRefs } from "./util.js";
import { validateExtraction, enforceResolution, verifyKeyPoints, uncoveredPoints, describePoints } from "./memory-guards.js";
import { linkConflict, recordStanceChange } from "./memory.js";
import { resolveIssue, planIssues, issueRegistryBrief, issueBriefText, checkIssueRelations } from "./issues.js";
import { resolvePosition, positionRegistryBrief, equivalentPositionOf, canCreatePosition } from "./positions.js";
import { applyArgument, applySwitch } from "./beliefs.js";
import { LIMITS } from "./contracts.js";
import { openStream, parseJsonLoose, parseVerifyText, asRows } from "./util.js";
import * as prompts from "./prompts.js";
import {
  normalizeItem, normalizeIssue, quoteSupported, sourcesOf, applyItem, rejectItem, attachEvidence,
  consolidate, consolidatableCount, archiveStale, CONSOLIDATE_TRIGGER,
} from "./memory.js";
import { verifyInteraction, recordInteractions } from "./interactions.js";
import {
  JOB_STATUS, JOB_TYPES, MAX_ATTEMPTS, MAX_RUNS, ensureJobs, beginJob, finishJob, jobOf,
  noteAttempt, hasAttemptsLeft, canRetry, jobKeyOf, jobSummary, describeJobStatus,
} from "./jobs.js";
import { validateConclusion, validateMemoryPayload, validateRelationPayload, validateStancePayload } from "./validate.js";
import {
  observeCall, explainTrace, isRetryableTrace, failureCodeOf, costOfDepth,
} from "./diagnostics.js";

/** @param {{ store: { persist: Function }, turns: { appendMessage: Function } }} deps */
/** 单个任务的预算上限：翻倍重试时不超过这个值（避免一个任务烧掉整场预算）。 */
// 实测：一次复杂讨论的记忆提取，推理能吃到 16120 字（≈5000 token），
// 正文还要 2500 字。6000 token 装不下，所以天花板放到 12000。
const BUDGET_CEILING = 12000;

/**
 * 记录员优先用「轻量/快」的模型。
 *
 * 为什么：记录员只做「整理成 JSON」，不需要长推理链。
 * 实测（2026-11-26）：用 deepseek-v4-pro 当记录员，它把 2400 token 全花在
 * 6443 字推理上，正文一个字没剩，结论直接失败。
 * 换成 flash 这类模型，同样的整理任务 1 次就过。
 *
 * 找不到 flash 就退回第一个可用成员——总比不整理强。
 */
const WRITER_PREFER = /flash|lite|mini|small|turbo|fast|instant/i;

/**
 * 记录员的固定预算。
 *
 * 实测（2026-11-26，真实 transcript 直连网关）：
 *   预算 1200 → 正文 0 字（被截断）；预算 3000 → 能完整收尾。
 * 所以 3000 是「够用」的下限；被推理吃光时仍会按错误码翻倍重试。
 */
/**
 * 推理档从弱到强。降档时往左走，到底就返回 null（不再降）。
 * 顺序与 VALID_EFFORTS 一致，单独列出是因为它表达的是"强度次序"而不是"合法取值"。
 */
const EFFORT_LADDER = ["off", "none", "low", "medium", "high", "xhigh", "max"];

/**
 * 返回比当前弱一档的推理档；已经在最弱或不是合法档位时返回 null。
 *
 * **必须按适配器声明的档位降**：实测 gateway 适配器声明的是
 * `["off","low","medium","max"]`，直接传 `none` 会被它自己拒掉
 * （UNSUPPORTED_REASONING_EFFORT），白白浪费一次重试。
 *
 * @param declared 适配器声明的档位；拿不到时退回完整阶梯。
 */
export function lowerEffort(effort, declared = null) {
  const pool = Array.isArray(declared) && declared.length > 0 ? declared : EFFORT_LADDER;
  const index = EFFORT_LADDER.indexOf(String(effort || ""));
  if (index <= 0) return null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (pool.includes(EFFORT_LADDER[i])) return EFFORT_LADDER[i];
  }
  return null;
}

export const RECORDER_BUDGET = 3000;

/**
 * 上游只接受这四个字符串（另有 1–100 的整数）。
 *
 * 实测（2026-11-26，直连网关，耗时随强度单调递增）：
 *   none 1.3s < low 4.0s < high 6.1s < xhigh 7.4s < max 10.4s
 *   传 `off` / `minimal` / `medium` → **400**（报错只说 low|high|xhigh|max 或整数）。
 *
 * 注意 `none`：官方报错信息里没列它，但实测**能过**，而且最接近「关掉思考」——
 * 报错文案只列了 low/high/xhigh/max，说明 none 走的是另一个校验分支。
 */
export const VALID_EFFORTS = Object.freeze(["none", "low", "high", "xhigh", "max"]);

/** 适配器为这个模型声明了哪些推理档（排查用：能看到 none 在不在）。 */
export async function declaredEffortIds(llm, provider, model) {
  const resolve = llm && (llm.resolveModelInfo || llm.resolveModel);
  if (typeof resolve !== "function") return [];
  try {
    const info = await resolve.call(llm, provider, model);
    const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts)
      ? info.reasoning.efforts : [];
    return efforts.map((effort) => String((effort && effort.id) || "").trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 从模型声明的 efforts 里挑一个**上游接受**的最低档。
 *
 * 不能盲目取 efforts[0]：适配器可能把 "off" 也声明成一个 effort，
 * 那个值发到上游会 400。所以只在合法枚举里挑；一个都没有就返回 undefined（不发）。
 */
export async function lowestReasoningEffort(llm, provider, model) {
  const resolve = llm && (llm.resolveModelInfo || llm.resolveModel);
  if (typeof resolve !== "function") return undefined;
  try {
    const info = await resolve.call(llm, provider, model);
    const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts)
      ? info.reasoning.efforts : null;
    if (!efforts || efforts.length === 0) return undefined;
    const ids = efforts.map((effort) => String((effort && effort.id) || "").trim().toLowerCase());
    // 按「从低到高」的优先级挑第一个被上游接受的
    for (const candidate of VALID_EFFORTS) {
      if (ids.includes(candidate)) return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 记录员优先用「轻量/快」的模型。
 *
 * 为什么：记录员只做「整理成 JSON」，不需要长推理链。
 * 找不到 flash 类就退回第一个可用成员——总比不整理强。
 */
export function pickRecorderModel(participants) {
  const list = (Array.isArray(participants) ? participants : [])
    .filter((item) => item && item.provider && item.model);
  if (list.length === 0) return null;
  return list.find((item) => WRITER_PREFER.test(String(item.model))) || list[0];
}

export function createFinalize({ store, turns, privateStore = null }) {
  const { appendMessage } = turns;

  /** 卡片形状由 Plan 决定：讨论 → verdict；多人各答 → roster；单人 → single。 */
  const shapeOf = (room) => {
    if (room.planKind === "debate") return "verdict";
    if (room.planKind === "panel") return "roster";
    return "single";
  };

  /** 只保留 text+quote 的行（asRows 会丢掉 quote）。 */
  const quoteRows = (value) => (Array.isArray(value) ? value : [])
    .filter((item) => item && typeof item === "object")
    .map((item) => ({ text: String(item.text ?? "").trim(), quote: String(item.quote ?? "").trim() }))
    .filter((item) => item.text);

  const squash = (text) => String(text || "").replace(/[\s，。！？、；：""''（）《》…,.!?;:\-]/g, "").toLowerCase();

  /** 某位成员（名字）在这次请求里说过的话。 */
  const saidBy = (scoped, name) => squash(
    scoped.filter((message) => message && message.name === name).map((message) => bodyOf(message)).join(""),
  );

  /**
   * roster / single 的核对不调模型：只判断「引用的原话是否真的出自这位成员」。
   * 这是可验证的事实，不需要另一个模型再判一次。
   */
  const checkQuotes = (scoped, conclusion) => {
    const rows = conclusion.shape === "roster" ? conclusion.points : conclusion.evidence;
    let supported = 0;
    for (const row of rows) {
      const pool = conclusion.shape === "roster" ? saidBy(scoped, row.name) : squash(scoped.map((m) => bodyOf(m)).join(""));
      const quote = squash(row.quote);
      const text = squash(row.text);
      const hit = quote && pool.includes(quote.slice(0, 24))
        ? true
        : (text && pool.includes(text.slice(0, 12)));
      row.checked = !!hit;
      if (hit) supported += 1;
    }
    conclusion.verified = {
      checked: rows.length,
      supported,
      moved: rows.length - supported,
      by: "引用核对",
    };
    return conclusion;
  };

  /** 结论：只整理、不裁决；失败就不给结论卡。 */
  /** 挑一个和记录员不同的模型来校验结论（找不到就退回记录员）。 */
  const pickVerifier = (room, writer) => {
    const sameAs = (member) => writer && member.provider === writer.provider && member.model === writer.model;
    const other = room.participants.find((member) => member.provider && member.model && member.id !== "you" && !sameAs(member));
    return other || writer;
  };

  /**
   * 结论校验：逐条判断「共识」是否能在讨论记录里找到原句支撑。
   * 找不到支撑的条目会被移出共识，落到「待确认」，避免把模型推断当成结论。
   */
  const verifyConclusion = async (room, llm, transcript, conclusion, writer) => {
    if (!conclusion || (conclusion.consensus.length === 0
      && (conclusion.facts || []).length === 0 && !conclusion.answer)) return;
    try {
      const verifier = pickVerifier(room, writer);
      // 事实和共识一起送去核对：事实更容易被当成"显然成立"而漏检
      const claims = [...(conclusion.facts || []), ...conclusion.consensus]
        .map((item, index) => `${index + 1}. ${item.text}（${item.by || "未署名"}）`)
        .join("\n");
      const system = prompts.verifySystem();
      const body = prompts.verifyBody({
        topic: room.topic,
        answer: conclusion.answer,
        claims,
        transcript,
      });

      let parsed = null;
      let raw = "";
      // 第一次用「和记录员不同的模型」，被截断或空回复时换记录员模型、加大额度重试
      for (let attempt = 0; attempt < 3 && !parsed; attempt += 1) {
        const who = attempt === 1 ? writer : verifier;
        const opened = await openStream(llm, {
          ...(who && who.provider ? { provider: who.provider } : {}),
          ...(who && who.model ? { model: who.model } : {}),
          system: attempt === 2 ? system + "\n只输出 JSON 本体，一个字符都不要多说。" : system,
          messages: [{
            id: `muse-verify-${attempt}-${Date.now()}`,
            role: "user",
            content: [{ type: "text", text: body }],
            source: { kind: "user" },
          }],
          maxTokens: attempt === 0 ? LIMITS.summaryMaxTokens : LIMITS.summaryMaxTokens * 3,
        });
        raw = "";
        try {
          for await (const chunk of opened.stream) {
            if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
          }
        } finally {
          clearTimeout(opened.timer);
        }
        parsed = parseJsonLoose(raw);
      }
      if (!parsed) {
        // JSON 不行就换纯文本格式再问一次（有的模型只肯逐行回答）
        try {
          const opened = await openStream(llm, {
            ...(verifier && verifier.provider ? { provider: verifier.provider } : {}),
            ...(verifier && verifier.model ? { model: verifier.model } : {}),
            system: prompts.verifyTextSystem(),
            messages: [{
              id: `muse-verify-text-${Date.now()}`,
              role: "user",
              content: [{ type: "text", text: body }],
              source: { kind: "user" },
            }],
            maxTokens: LIMITS.summaryMaxTokens * 3,
          });
          raw = "";
          try {
            for await (const chunk of opened.stream) {
              if (chunk && chunk.type === "text-delta" && chunk.text) raw += chunk.text;
            }
          } finally {
            clearTimeout(opened.timer);
          }
          parsed = parseVerifyText(raw);
        } catch (error) { /* 兜底也失败就算了 */ }
      }
      if (!parsed) {
        conclusion.verifyError = `unparsable: ${String(raw || "").slice(0, 120) || "（空输出）"}`;
        return;
      }
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      const supported = [];
      const moved = [];
      conclusion.consensus.forEach((item, index) => {
        const hit = items.find((entry) => Number(entry && entry.index) === index + 1);
        if (hit && hit.supported === true) {
          supported.push({ ...item, quote: String(hit.quote || "").slice(0, 60) || undefined });
        } else {
          moved.push(item);
        }
      });
      conclusion.consensus = supported;
      conclusion.answerVerified = parsed.answer === true;
      for (const item of moved) {
        if (conclusion.open.length >= 3) break;
        conclusion.open.push(`待确认：${item.text}`);
      }
      conclusion.verified = {
        checked: items.length,
        supported: supported.length,
        moved: moved.length,
        by: verifier && verifier.provider ? `${verifier.provider}/${verifier.model}` : "同记录员",
      };
      store.persist();
    } catch (error) {
      conclusion.verifyError = String((error && error.message) || error);
    }
  };

  /**
   * @param {{ from?: number, origin?: string }} [scope]
   *   from  = 本次请求的第一条消息下标（一次性 Plan 只总结这一次，不把房间历史混进结论）
   *   origin = 本次请求的原话（当话题不是讨论时使用）
   */
  /**
   * 把模型给的记忆候选登记进 Memory Store。
   *
   * 准入规则（M3）：
   *   · claim / decision 必须带可核对的原话——观点要能指回是谁说的；
   *   · lesson / open 是讨论的综合，允许没有原话，但一旦给了引用就必须核对得上；
   *   · 任何一条核对不过都只留一条 memory/rejected 事件，条目不进库。
   */
  /** 本次整理覆盖的消息里，最近一条用户消息的 requestId。 */
  const lastRequestIdOf = (scoped) => {
    const found = [...(Array.isArray(scoped) ? scoped : [])]
      .reverse()
      .find((message) => message && message.memberId === "you" && message.requestId);
    return found ? found.requestId : null;
  };

  const recordMemories = (room, scoped, candidates, revision, issues = []) => {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { written: 0, problems: [], relationProblems: [] };
    }
    const at = (revision && revision.at) || new Date().toISOString();
    const sourceRefs = (revision && revision.sourceRefs) || [];
    const base = Array.isArray(room.memories) ? room.memories.length : 0;
    // 本次请求里每个成员的工具证据：Fact 的判据只认「本人读过」
    const evidenceBySpeaker = new Map();
    for (const turn of Array.isArray(room.turns) ? room.turns : []) {
      if (!turn || !Array.isArray(turn.toolEvidence) || turn.toolEvidence.length === 0) continue;
      const list = evidenceBySpeaker.get(turn.speakerName) || [];
      evidenceBySpeaker.set(turn.speakerName, [...list, ...turn.toolEvidence]);
    }
    let written = 0;
    let seq = 0;
    /** 本次真正写进房间的条目：给来源覆盖检查用 */
    const admitted = [];

    /**
     * ① Issue-first（v1.9）：**先建议题，再把 Position 挂上去**。
     *
     * 以前 Position 带着一个可能为空的议题名进来，没有议题锚点时
     * 两条对立主张根本判不出"它们在回答同一个问题"。
     * 现在议题先落成一条 kind:"open" 的记忆，Position 再引用它的 id。
     */
    const knownIssues = new Set(
      (Array.isArray(room.memories) ? room.memories : [])
        .map((entry) => entry && entry.issueId).filter(Boolean),
    );
    const issueList = [
      ...(Array.isArray(issues) ? issues : []),
    ];
    /**

    /**
     * 议题规划（P1 / 0.158）：**两阶段**。
     *
     * 正确的顺序是：内容校验 → 合法记忆保存 → **Issue ID 分配** → 关系解析。
     * 先把本批所有议题的稳定 id 分配好，再统一解析关系——这样
     * `B related_issue → A` 无论 A 排在 B 前面还是后面都能对上。
     *
     * 关系非法只降级为节点上的 `relationUnresolved`，**不再让整轮记忆作废**。
     * 确定性优先：规范化相同或命中别名直接复用，不让模型插手；
     * uncertain 一律新建（Zep 原则：宁可留两个节点，也不要错误合并）。
     */
    const resolutions = [];
    const relationProblems = [];
    let plan;
    try {
      plan = planIssues(room, issueList, at);
    } catch (error) {
      plan = { mappings: [], problems: [`plan-threw:${String((error && error.message) || error)}`] };
    }
    for (const entry of plan.mappings) {
      if (!entry.declaredId) continue;
      resolutions.push({ originalId: entry.declaredId, issueId: entry.issueId });
    }
    relationProblems.push(...plan.problems);

    // 新建的议题要物化成一条 issue 记忆（注册表是结构，记忆是内容）
    for (const entry of plan.mappings.filter((item) => item.created)) {
      const record = normalizeIssue({ id: entry.issueId, question: entry.question }, {
        roomId: room.id,
        at,
        seq: base + seq + 1,
        sourceRefs,
        supportingTopics: room.activeTopicId ? [room.activeTopicId] : [],
        requestId: lastRequestIdOf(scoped),
      });
      if (!record) continue;
      record.issueId = entry.issueId;
      applyItem(room, record, at);
      seq += 1;
      written += 1;
    }

    // 把候选身上的「模型临时名」换成注册表里的稳定 id
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      const hit = resolutions.find((entry) => entry.originalId === candidate.issueId);
      if (hit) {
        candidate.issueIdOriginal = candidate.issueId;
        /**
         * Same-Match Veto 把这条议题 **drop** 掉了（映射为 null）：
         * 不创建 Issue，Claim 保持 unanchored —— 0.161 定义的合法状态。
         */
        candidate.issueId = hit.issueId || null;
        if (!hit.issueId) candidate.issueLinkStatus = "unassigned";
      }
    }

    /**
     * 候选带着**没声明过**的议题名。
     *
     * 两种情况必须分开处理：
     *   · `topic:` 前缀是校验层兜底出来的临时标记，意思是「这条记忆不属于任何已声明议题」。
     *     它**不是一个议题**，绝不能在注册表里凭空造一个「本场讨论」节点——
     *     以前这里把 topic: 映射成字面量再交给 resolveIssue，于是 iss-3 = 本场讨论。
     *     现在直接跳过：保留原标记给读侧当"未归入议题"，不注册。
     *   · 其余名字是模型引用了它自己没声明的议题：仍然给它一个稳定 id（否则记忆失去锚点），
     *     但**显式记为降级**，不再静默新建。
     */
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      if (!candidate || !candidate.issueId) continue;
      if (String(candidate.issueId).startsWith("topic:")) continue;
      if (resolutions.some((entry) => entry.issueId === candidate.issueId)) continue;
      /**
       * 模型直接把 brief 里的稳定 id 写进记忆（`issueId: "iss-1"`）——这是**好事**，
       * 说明它真的看到了已有议题。这种情况必须直接复用，绝不能当新议题：
       * v1.33 第一版就在这里造出了 `question: "iss-1"` 这种节点。
       */
      const existing = (Array.isArray(room.issueRegistry) ? room.issueRegistry : [])
        .find((entry) => entry && entry.issueId === candidate.issueId);
      if (existing) {
        existing.lastSeenAt = at;
        continue;
      }
      const fallback = resolveIssue(room, {
        id: candidate.issueId,
        question: candidate.issueId,
        relation: "new_issue",
      }, at);
      if (!fallback || !fallback.ok) {
        relationProblems.push(`undeclared-rejected:${candidate.issueId}`);
        continue;
      }
      candidate.issueIdOriginal = candidate.issueId;
      candidate.issueId = fallback.issueId;
      resolutions.push({ originalId: candidate.issueIdOriginal, issueId: fallback.issueId });
      relationProblems.push(`undeclared-issue:${candidate.issueIdOriginal}`);
    }

    for (const raw of candidates.slice(0, 8)) {
      const item = normalizeItem(raw, {
        roomId: room.id,
        at,
        seq: base + seq + 1,
        sourceRefs,
        supportingTopics: room.activeTopicId ? [room.activeTopicId] : [],
        // 本次整理覆盖的消息里，最近一条用户消息就是归属的请求
        requestId: lastRequestIdOf(scoped),
        // 写入层就摘掉标题里的说话人：Position 是方案，归属独立存在 claimedBy
        speakerNames: (room.participants || []).map((member) => member && member.name).filter(Boolean),
      });
      if (!item) continue;
      /**
       * 提取校验（准入）：缺归因或证据的条目不许进库（不靠模型自觉）
       *
       * **必须在 Position 分配之前**（0.158.1）。真机：一条 claim 因为没有 claimedBy
       * 被丢弃，但它创建的 Position 已经进了注册表——变成一个没有记忆引用的孤儿方案。
       * 先准入、再注册。
       */
      const admission = validateExtraction(item);
      if (!admission.ok) {
        rejectItem(room, item, at, admission.reason);
        continue;
      }
      const needsQuote = item.kind === "claim" || item.kind === "decision";
      const hasQuote = !!item.quote;
      if (needsQuote && !hasQuote) {
        rejectItem(room, item, at, "missing-quote");
        continue;
      }
      if (hasQuote && !quoteSupported(scoped, item)) {
        rejectItem(room, item, at, "quote-not-found");
        continue;
      }

      /**
       * 证据链（P2）：把这条记忆精确落回到具体消息。
       *
       * 确定性反查，不靠模型：谁说的就只在谁的消息里找，quote 逐字命中优先。
       * 命中不到就标 `sourceUnresolved`——**宁可承认追溯不到，也不编一个 id**。
       */
      const sources = sourcesOf(scoped, item);
      if (sources.ids.length > 0) {
        item.sourceMessageIds = sources.ids;
      } else {
        item.sourceUnresolved = true;
      }

      /**
       * Position 的 id **只能由 Registry 分配**（P0 / 0.157）。
       *
       * 以前这里还有一条兜底：`resolvePosition` 返回 null 时用 `positionIdOf()`
       * 造一个 `pos-<issue>-<key>`。那个 id 不在 `positionRegistry` 里——
       * 记忆带着一个查不到方案的 positionId，属于**悬空引用**。
       *
       * 现在的规则：
       *   · fact / lesson / open —— 本来就不该有 Position：不分配、也不标记
       *   · claim / decision —— 解析成功才拿 id；失败则**保留记忆内容**，
       *     并显式标记 `positionUnresolved`，让"这条主张还没挂上方案"可观测
       */
      const resolvedPosition = canCreatePosition(item)
        ? resolvePosition(room, {
          title: item.title,
          constraints: item.constraints,
          issueId: item.issueId,
          // 只记录最初提出者，不参与身份判定（Position 是方案，不是"谁的方案"）
          proposedBy: item.claimedBy,
        }, at)
        : null;
      if (resolvedPosition) {
        item.positionId = resolvedPosition.positionId;
      } else if (canCreatePosition(item)) {
        item.positionUnresolved = true;
      }

      // ① 升级判定（确定性）：本人读过 + 断言（或它所在那轮的原话）提到了那个目标 → fact
      const evidences = evidenceBySpeaker.get(item.claimedBy) || [];
      let promoted = item;
      if (evidences.length > 0) {
        // 这条断言引用的消息原文：用来判断「这一轮是不是在谈那个文件」
        const refIds = new Set(Array.isArray(item.sourceRefs) ? item.sourceRefs : []);
        const contextText = (Array.isArray(scoped) ? scoped : [])
          .filter((message) => message && refIds.has(message.id))
          .map((message) => bodyOf(message))
          .join("\n");
        promoted = attachEvidence(item, evidences, contextText);
      }

      // ② 私有分流：lesson / claim 可以是私有，写进全局私有库（按 profileId 归属）
      if (promoted.scope === "private" && privateStore) {
        const speaker = (room.participants || []).find((member) => member && member.name === promoted.claimedBy);
        const profileId = speaker && speaker.profileId ? speaker.profileId : null;
        if (!profileId) {
          rejectItem(room, promoted, at, "private-without-profile");
          continue;
        }
        if (privateStore.append(profileId, promoted, at)) {
          written += 1;
          seq += 1;
          // 房间事件里只留一条「写进私有库」的痕迹，条目不进 room.memories
          room.memoryEvents = Array.isArray(room.memoryEvents) ? room.memoryEvents : [];
          room.memoryEvents.push({
            type: "memory/private",
            at,
            memoryId: promoted.id,
            meta: { profileId, kind: promoted.kind },
          });
        }
        continue;
      }

      const result = applyItem(room, promoted, at);
      if (!result.duplicated) {
        written += 1;
        seq += 1;
        admitted.push(promoted);
      }
      // ② 冲突登记：同题不同值/相反立场 → 各自保留、建立冲突组，绝不合并
      linkConflict(room, promoted, at);
      // ②c 立场变化（派生，不经模型）：同一成员在同一议题上换了 Position → 追加一条事件
      recordStanceChange(room, promoted, at);
      // ②b 状态兜底：原讨论里有针对这条议题的反对意见、又没有正式决议证据 → 不许标 resolved
      enforceResolution(scoped, promoted);
    }

    // P1-1：条目太多时合并同组（一次只合一组，避免一轮里冒出一堆 insight）
    // M2：MUSE_DREAM_INLINE=0 时关掉 in-band 整理，交给 Dreaming 后台处理。
    if (process.env.MUSE_DREAM_INLINE !== "0" && consolidatableCount(room) > CONSOLIDATE_TRIGGER) {
      consolidate(room, { at });
    }
    // 太久没动过的非承重记忆归档（决策/事实不动）
    if (process.env.MUSE_DREAM_INLINE !== "0") archiveStale(room, { at });

    // 覆盖检查挪到调用处（那里要做"发现缺口 → 补一次"的闭环）
    return { written, problems: [], admitted, relationProblems };
  };

  /**
   * 登记成员之间的立场关系（P1-2）。
   *
   * 模型负责判断「这是反对还是补充」，我们负责核验「这两个人真的说过这些话」。
   * 核验不过的直接丢——宁可不记，也不留一条读者无法溯源的立场。
   */
  const recordInteractionsSafe = (room, scoped, candidates, revision) => {
    if (!Array.isArray(candidates) || candidates.length === 0) return 0;
    const at = (revision && revision.at) || new Date().toISOString();
    const verified = [];
    for (const raw of candidates.slice(0, 4)) {
      const checked = verifyInteraction(raw, {
        scoped,
        participants: room.participants,
        at,
        requestId: revision && revision.requestId,
      });
      if (checked) verified.push(checked);
    }
    return recordInteractions(room, verified, at).length;
  };

  /**
   * 调一次模型并把输出解析成 JSON。
   *
   * 解析失败会用**修正提示词**再试一次（明确告诉它上次不是 JSON）。
   * 原始输出无论成败都返回，由调用方留存在 job 上——markdown 也要留着，
   * 那是后续重新处理的唯一依据。
   */
  const callJson = async (llm, { system, body, budget, provider, model, signal, onAttempt, effort }) => {
    let raw = "";
    let parsed = null;
    const trace = [];
    /**
     * 本轮实际使用的预算。推理型模型（如 DeepSeek-V4-Pro / GLM）会把 token 先花在推理上，
     * 预算不足时 **正文一个字都不剩**——实测 2400 token 全被 6443 字推理吃光。
     * 所以检测到「被截断且没有正文」时，下一轮预算翻倍。
     */
    let budgetNow = budget;
    /** 当前一次实际使用的推理档：被推理吃光时可以逐级降档 */
    let effortNow = effort;
    /** 适配器真的支持哪些档位——降档不能越过它，否则会被适配器直接拒掉 */
    const declaredEfforts = await declaredEffortIds(llm, provider, model);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (typeof onAttempt === "function") onAttempt();
      const opened = await openStream(llm, {
        ...(signal ? { signal } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        // 显式压低推理档：不传时适配器会按模型默认值补一个较高的档，
        // 记录员只做整理，长推理会把输出预算全吃掉（实测正文 0 字）
        ...(effortNow ? { reasoningEffort: effortNow } : {}),
        system: attempt === 0
          ? system
          : `${system}\n\n上一次你的输出不是合法 JSON。这一次只准输出 JSON 本体：不要代码块、不要解释、不要标题、不要任何多余字符。`,
        messages: [{
          id: `muse-job-${attempt}-${Date.now()}`,
          role: "user",
          content: [{ type: "text", text: body }],
          source: { kind: "user" },
        }],
        maxTokens: budgetNow,
      });
      raw = "";
      // 这几个是「raw 为什么是空的」的唯一线索：finish 原因、用量、推理正文长度
      let finish = null;
      let usage = null;
      let reasoningChars = 0;
      try {
        for await (const chunk of opened.stream) {
          if (!chunk) continue;
          if (chunk.type === "text-delta" && chunk.text) raw += chunk.text;
          else if (chunk.type === "reasoning-delta" && chunk.text) reasoningChars += chunk.text.length;
          else if (chunk.type === "usage") usage = chunk.usage || usage;
          else if (chunk.type === "finish") finish = chunk;
        }
      } finally {
        clearTimeout(opened.timer);
      }
      const observed = observeCall({ finish, usage, textChars: raw.length, reasoningChars });
      trace.push(observed);
      parsed = parseJsonLoose(raw);
      if (parsed) break;
      // 鉴权/额度/上下文超限这类，再试一次也是白试
      if (!isRetryableTrace(observed)) break;
      /**
       * 被 max-tokens 截断时怎么走，取决于**是谁把预算吃掉的**。
       *
       * 实测（2026-11-30，记忆任务）：
       *   budget 3000 → 推理 10902 字（正文 0，截断）
       *   budget 6000 → 推理 16120 字（正文 2523 字，截断）
       * 两次都没想完，而且**预算翻倍后它想得更久**——加预算是在喂它。
       *
       * 实验对照（同提示词、budget 8000）：推理 0–2939 字就自己停了。
       * 结论：长推理不是"空间不够"，是"偶发的一场没有边界的长思考"。
       * 所以：
       *   · 推理明显多于正文 → **降一档推理，预算不变**
       *   · 正文写满、推理不多（真的是内容放不下）→ 才翻倍
       */
      if (observed.kind === "max-tokens") {
        const reasoningHeavy = observed.reasoningChars > Math.max(observed.textChars, 400);
        if (reasoningHeavy) {
          // 没指定过的档位（undefined）直接压到声明里最弱的那档。
          // 注意：这里**绝不翻倍**——翻倍只会让它想得更久。
          const lower = lowerEffort(effortNow, declaredEfforts)
            || (effortNow ? null : (declaredEfforts.length > 0 ? declaredEfforts[0] : "none"));
          if (!lower) {
            // 已经是能用的最弱档还想爆 —— 再试一次也没有新信息，直接如实失败。
            throw jobFailure(
              `推理吃满预算（${observed.reasoningChars} 字），且已无可降的推理档`
              + `｜可用档位：${declaredEfforts.join("/") || "未知"}`,
              raw,
              trace,
            );
          }
          effortNow = lower;
        } else if (budgetNow < BUDGET_CEILING) {
          budgetNow = Math.min(budgetNow * 2, BUDGET_CEILING);
        }
      }
    }
    return { raw, parsed, trace };
  };

  /** 带原始输出的失败，让 job 能把「模型到底回了什么」留下来。 */
  const jobFailure = (message, raw, trace, code) => {
    const error = new Error(String(message || "任务失败").slice(0, 240));
    error.raw = String(raw || "");
    if (Array.isArray(trace)) error.trace = trace;
    if (typeof code === "string") error.code = code;
    return error;
  };

  /**
   * 跑一个任务：独立 try/catch、独立持久化。
   *
   * 架构硬规则：**任何单个任务失败，不得回滚其他已经成功的结果。**
   * 所以这里每个任务结束都 store.persist() 一次，后面的任务失败也改不了前面的。
   */
  const runJob = async (room, type, { key, runner }) => {
    const job = beginJob(room, type, { key });
    if (type !== "relation") room.activity = null;
    try {
      const result = (await runner(job)) || {};
      finishJob(room, type, {
        status: JOB_STATUS.SUCCEEDED,
        written: result.written,
        raw: result.raw,
        problems: result.problems,
        trace: result.trace,
      });
    } catch (error) {
      const status = hasAttemptsLeft(job) ? JOB_STATUS.RETRYABLE_FAILED : JOB_STATUS.PERMANENT_FAILED;
      finishJob(room, type, {
        status,
        raw: (error && error.raw) || job.raw,
        error: (error && error.message) || String(error),
        trace: (error && error.trace) || job.trace,
        code: (error && error.code) || "",
      });
    }
    /**
     * 完整性标记（v1.10）：**不把部分结果伪装成完整记忆**。
     *
     * 以前只要任务跑完就算成功——被拒收几条、覆盖检查还缺口，界面上看不出来，
     * 读者会以为这轮讨论已经被完整记住了。现在把这些如实挂在房间上。
     */
    if (type === "memory") {
      const done = jobOf(room, type);
      const reasons = [];
      if (done.status !== JOB_STATUS.SUCCEEDED) {
        reasons.push(done.error ? `提取失败：${done.error}` : "提取失败");
      }
      for (const problem of Array.isArray(done.problems) ? done.problems : []) {
        if (String(problem).indexOf("来源覆盖") === 0) reasons.push(String(problem));
      }
      // 记住这次提取覆盖到哪条消息——插话强制刷新时据此避免重复烧模型
      const roomMessages = Array.isArray(room.messages) ? room.messages : [];
      if (roomMessages.length > 0) room.memoryLastMessageId = roomMessages[roomMessages.length - 1].id;

      room.memoryIncomplete = reasons.length > 0
        ? { at: new Date().toISOString(), reasons: reasons.slice(0, 6) }
        : null;
    }

    store.persist();
    return jobOf(room, type);
  };

  /**
   * 把没做完的任务如实写进系统消息。
   *
   * 以前是一句「小结生成失败」，看不出到底哪一步坏了；
   * 现在分开说：结论好了、记忆失败可重试、关系待处理。
   */
  const noteJobStatus = (room) => {
    const { overall, jobs } = jobSummary(room);
    if (overall === "complete" || overall === "empty" || overall === "running") {
      room.summaryNoted = "";
      room.conclusionError = "";
      return;
    }
    const bad = JOB_TYPES.filter((type) => jobs[type].status === JOB_STATUS.RETRYABLE_FAILED
      || jobs[type].status === JOB_STATUS.PERMANENT_FAILED);
    if (bad.length === 0) return;
    // 结论失败时保留旧字段，老读路径还能看到原因
    if (jobs.conclusion.status !== JOB_STATUS.SUCCEEDED) {
      room.conclusionError = jobs.conclusion.error || "conclusion-failed";
    }
    const text = `（整理未全部完成 · ${describeJobStatus(room).text}）`;
    if (room.summaryNoted === text) return; // 同样的状态不重复刷屏
    room.summaryNoted = text;
    appendMessage(room, {
      memberId: "system",
      name: "系统",
      role: "system",
      text,
    });
  };

  const summarize = async (room, llm, scope = {}, options = {}) => {
    if (!room || room.stopped || !Array.isArray(room.messages) || room.messages.length === 0) {
      return jobSummary(room);
    }

    const from = Number.isInteger(scope.from) && scope.from >= 0 ? scope.from : 0;
    const scoped = (Array.isArray(room.messages) ? room.messages : []).slice(from);
    const transcript = scoped
      .filter((message) => message.role !== "system")
      .map((message) => `【${message.name}】${bodyOf(message)}`)
      .join("\n\n");
    const question = String(scope.origin || room.topic || "").trim() || room.topic;

    // 记录员优先轻量模型；没有就用目录里的第一个可用模型
    let writer = pickRecorderModel(room.participants);
    if (!writer) {
      try {
        const providers = (typeof llm.listProviders === "function" ? llm.listProviders() : []) || [];
        for (const provider of providers) {
          const models = await llm.listModels(provider.id ?? provider.name);
          const model = Array.isArray(models) && models.length > 0
            ? (models[0].id ?? models[0].model ?? models[0]) : null;
          if (model) {
            writer = { provider: String(provider.id ?? provider.name), model: String(model) };
            break;
          }
        }
      } catch (error) { /* 忽略 */ }
    }

    const shape = shapeOf(room);
    // 记下记录员的完整配置，排查「为什么整理失败」时一眼能看到模型/档位/预算
    if (writer && writer.provider && writer.model) {
      room.recorderModel = `${writer.provider}/${writer.model}`;
    }
    const previousRevision = (Array.isArray(room.conclusions) ? room.conclusions : [])
      .find((item) => item && item.status === "active") || null;
    // 预算给足：推理型模型会先花掉一批 token 才吐正文，预算太小会一个字都拿不到
    // 深度不只决定聊几轮，也决定「愿意为这次整理花多少推理」：
    // brief 少想少说，deep 才值得多花。实测 model 会把 token 先花在推理上。
    // 预算按深度给，但不低于记录员的最低可用值（实测 3000 才稳定收尾）
    const depthCost = costOfDepth(room.depth);
    const budget = Number.isInteger(scope.budget) && scope.budget > 0
      ? scope.budget
      : Math.max(depthCost.budget, RECORDER_BUDGET);
    // 记录员固定用最低推理档；拿不到就留空（让适配器用自己的默认）
    const recorderEffort = writer && writer.provider && writer.model
      ? await lowestReasoningEffort(llm, writer.provider, writer.model)
      : undefined;
    /** 适配器为这个模型声明了哪些推理档——决定 recorderEffort 能不能取到 none */
    const declaredEfforts = writer && writer.provider && writer.model
      ? await declaredEffortIds(llm, writer.provider, writer.model)
      : [];
    if (writer && writer.provider && writer.model) {
      room.recorderConfig = {
        provider: writer.provider,
        model: writer.model,
        effort: recorderEffort || "(适配器默认)",
        budget,
        declaredEfforts,
      };
    }
    const requestId = lastRequestIdOf(scoped);
    const sourceRefs = scoped
      .filter((message) => message && message.kind !== "ack" && message.id)
      .map((message) => message.id);
    const at = new Date().toISOString();
    // 记忆与关系用的上下文：**不依赖结论是否成功**
    const context = { at, sourceRefs, requestId };
    const revisionNo = (Array.isArray(room.conclusions) ? room.conclusions.length : 0) + 1;

    ensureJobs(room);
    const only = typeof options.only === "string" ? options.only : null;
    const shouldRun = (type) => !only || only === type;
    const keyFor = (type) => jobKeyOf({
      roomId: room.id, topicId: scope.topicId || room.activeTopicId, revision: revisionNo, type,
    });

    /* ─────────── 任务 A：结论 ─────────── */
    if (shouldRun("conclusion")) {
      await runJob(room, "conclusion", {
        key: keyFor("conclusion"),
        runner: async () => {
          /**
           * 问记录员一次。
           *
           * v1.4.1：一次要 5 段 JSON 对推理型模型太重——实测推理写到上万字、正文一个字不剩。
           * 现在拆成「主判断」与「分歧」两次，每次 schema 更小。
           */
          const askPart = async (part, fields) => {
            const asked = await callJson(llm, {
              onAttempt: () => noteAttempt(room, "conclusion"),
              effort: recorderEffort,
              system: prompts.conclusionSystem({
                style: room.style, shape, previous: previousRevision && previousRevision.answer, part,
              }),
              body: prompts.summaryBody({
                topic: question, transcript, memories: [],
                schema: prompts.conclusionSchema(shape, part),
              }),
              budget,
              provider: writer && writer.provider,
              model: writer && writer.model,
              signal: scope.signal,
            });
            const checked = validateConclusion(asked.parsed, shape, { fields });
            if (!checked.ok) {
              const last = asked.trace[asked.trace.length - 1];
              const why = explainTrace(last, budget);
              throw jobFailure(
                `${checked.problems[0] || "结论结构不对"}｜${why}`,
                asked.raw, asked.trace, failureCodeOf(last),
              );
            }
            return {
              value: checked.value,
              problems: checked.problems,
              raw: asked.raw,
              trace: asked.trace,
              parsed: asked.parsed,
            };
          };

          let parsedValue;
          let problems = [];
          let raw = "";
          let trace = [];
          /** 模型给的变化理由（只有主判断那次会带） */
          let reasonText = "";

          if (shape === "verdict") {
            // 第一段：建议 + 事实 + 共识（必须有，否则整条结论不成立）
            const main = await askPart("main", ["facts", "consensus"]);
            reasonText = typeof (main.parsed && main.parsed.reason) === "string"
              ? String(main.parsed.reason).trim().slice(0, 200) : "";
            parsedValue = { ...main.value };
            problems = problems.concat(main.problems);
            raw = main.raw;
            trace = main.trace;

            // 第二段：分歧 + 待补证据。拿不到也不影响结论成立，如实记一条问题即可。
            try {
              const split = await askPart("split", ["divergences", "open"]);
              parsedValue.divergences = split.value.divergences || [];
              parsedValue.open = split.value.open || [];
              problems = problems.concat(split.problems);
              raw = raw + "\n--- 分歧段 ---\n" + split.raw;
              trace = trace.concat(split.trace);
            } catch (error) {
              problems = problems.concat([
                "分歧段没拿到（结论仍然成立）：" + String((error && error.message) || error).slice(0, 80),
              ]);
            }
          } else {
            const single = await askPart("all", null);
            reasonText = typeof (single.parsed && single.parsed.reason) === "string"
              ? String(single.parsed.reason).trim().slice(0, 200) : "";
            parsedValue = single.value;
            problems = single.problems;
            raw = single.raw;
            trace = single.trace;
          }

          const check = { value: parsedValue, problems };

          const answer = String(parsedValue.answer || "").trim().slice(0, 80) || null;
          let conclusion;
          if (shape === "roster") {
            conclusion = {
              shape,
              answer,
              points: (parsedValue.points || [])
                .map((item) => ({
                  name: String(item.name || "").trim().slice(0, 24),
                  text: String(item.text || "").trim().slice(0, 60),
                  quote: String(item.quote || "").trim().slice(0, 60),
                }))
                .filter((item) => item.text)
                .slice(0, 6),
            };
          } else if (shape === "single") {
            conclusion = { shape, answer, evidence: quoteRows(parsedValue.evidence).slice(0, 4) };
          } else {
            conclusion = {
              shape,
              answer,
              facts: asRows(parsedValue.facts).slice(0, 4),
              consensus: room.style === "chat" ? asRows(parsedValue.consensus).slice(0, 3) : asRows(parsedValue.consensus),
              divergences: room.style === "chat" ? [] : asRows(parsedValue.divergences),
              open: Array.isArray(parsedValue.open)
                ? parsedValue.open.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 3)
                : [],
            };
          }

          const rows = conclusion.shape === "roster"
            ? conclusion.points.length
            : conclusion.shape === "single"
            ? conclusion.evidence.length
            : conclusion.consensus.length + conclusion.divergences.length + conclusion.open.length
              + (conclusion.facts || []).length;
          if (rows === 0 && !conclusion.answer) {
            throw jobFailure("empty-conclusion（模型没给出任何结论内容）", raw);
          }

          const history = Array.isArray(room.conclusions) ? room.conclusions : [];
          const revision = conclusion;
          revision.id = `${room.id}-rev${history.length + 1}`;
          revision.rev = history.length + 1;
          revision.status = "active";
          revision.reason = reasonText;
          revision.at = at;
          revision.sourceRefs = sourceRefs;
          if (previousRevision) {
            previousRevision.status = "superseded";
            previousRevision.supersededBy = revision.id;
            previousRevision.validUntil = revision.at;
            revision.supersedes = previousRevision.id;
          }
          room.conclusions = [...history, revision];
          room.conclusion = revision;

          if (conclusion.shape === "verdict") {
            await verifyConclusion(room, llm, transcript, conclusion, writer);
          } else {
            checkQuotes(scoped, conclusion);
          }
          return { written: revision.rev, problems: check.problems, raw, trace };
        },
      });
    }

    /**
     * 两个任务的实际预算，**算一次、两处共用**：
     * 调用用它，报错也用它。否则诊断会说假话（实测踩过）。
     */
    /**
     * 记忆任务的起始预算单独调高。
     *
     * 实测：一次复杂讨论的记忆提取，推理要吃掉 16120 字（≈5000 token），
     * 正文还有 2500 字——3000 的起始预算两次都撞在 max-tokens 上。
     * 结论/关系任务结构简单得多，仍用 RECORDER_BUDGET。
     */
    const memoryBudget = Math.max(budget, RECORDER_BUDGET);
    const relationBudget = Math.max(budget, RECORDER_BUDGET);

    /**
     * 议题目录：**每次调用前现取**，不复用任何快照。
     *
     *   · 自动整理 / 手动 Finalize —— 同一个 summarize()，只是 shouldRun 门槛不同；
     *   · 补充提取 —— 跑在主提取写库之后，必须读到**新写入**的议题，否则又会分裂
     *     （iss-1 / iss-2 就是这么来的）。
     * hint 用当前要判断的文本，让相关的老议题也能进候选（不再是 slice(-12)）。
     */
    const issueGuideFor = (hint) => issueBriefText(issueRegistryBrief(room, 12, { hint }));

    /* ─────────── 任务 B：记忆 ─────────── */
    if (shouldRun("memory")) {
      await runJob(room, "memory", {
        key: keyFor("memory"),
        runner: async () => {
          const { raw, parsed, trace } = await callJson(llm, {
            onAttempt: () => noteAttempt(room, "memory"),
            effort: recorderEffort,
            system: prompts.memorySystem(),
            body: prompts.summaryBody({
              topic: question, transcript, memories: room.memories,
              schema: prompts.memorySchema(),
              // 已有议题必须进正文，否则模型填不了 relation/matches
              issueGuide: issueGuideFor(transcript),
              intent: "这一轮只提取值得长期记住的记忆条目；不要复述结论，不要给建议，不要写分析。",
            }),
            budget: memoryBudget,
            provider: writer && writer.provider,
            model: writer && writer.model,
            signal: scope.signal,
          });
          const check = validateMemoryPayload(parsed);
          if (!check.ok) {
            const why = explainTrace(trace[trace.length - 1], memoryBudget);
            throw jobFailure(`${check.problems[0] || "记忆结构不对"}｜${why}`, raw, trace);
          }
          /**
           * 议题关系契约（v1.33）。
           *
           * `relation` 缺失/非法、`matches` 指向不存在的议题，一律**先失败一次**，
           * 此时**还没有写注册表**——重试要保持干净，否则每重试一次就多几个节点，
           * 正是 iss-1 / iss-2 的成因。
           *
           * 第二次仍然不合法才显式降级：保留记忆（不丢内容），把问题记到
           * `room.issueRelationProblems` 里，界面和排查都能看到。
           */
          /**
           * 议题关系问题**不再让整轮失败**（P1，0.158）。
           *
           * 关系是"锦上添花"：判错了顶多少一层关联；而抛错会让**已经提取好的记忆
           * 全部作废**——真机（房间 02619cfb）上已经发生过一次，整轮记忆都没写进去。
           *
           * 现在只记录 warning，由 `resolveIssue` 逐个降级为
           * 「建节点 + relationUnresolved」，内容照常落库。
           */
          const relationIssues = checkIssueRelations(room, check.issues);
          room.issueRelationProblems = relationIssues.slice(0, 6);
          room.issueRelationRetries = 0;
          /**
           * 落库 → 覆盖检查 → 有缺口就**补一次** → 再检查。
           *
           * 只补一次：反复补会不停烧模型调用，而且缺口常常是同一批数字，
           * 补不进来就说明模型确实归不出人，继续重试没有信息增益。
           */
          const before = Array.isArray(room.memories) ? room.memories.length : 0;
          const recorded = recordMemories(room, scoped, check.value, context, check.issues);
          const problems = [...check.problems, ...recorded.problems];
          // 落库阶段的议题降级（引用了没声明的议题名）也要留痕，不能只写在返回值里丢掉
          if (Array.isArray(recorded.relationProblems) && recorded.relationProblems.length > 0) {
            const known = Array.isArray(room.issueRelationProblems) ? room.issueRelationProblems : [];
            room.issueRelationProblems = [...known, ...recorded.relationProblems].slice(0, 6);
            problems.push(...recorded.relationProblems);
          }
          let written = recorded.written;
          let rawAll = raw;

          try {
            /**
             * 覆盖检查（v1.11）：模型负责「什么重要」，程序负责「证据是否真实」。
             *
             * 上一版让代码用正则猜哪个数字重要、再比字符串有没有出现，两条都错：
             *   · 「ES 默认窗口 10000」和「我们把上限定成 10000」被判成同一件事；
             *   · 一次讨论报出 8 个缺口，而提取侧只允许 3 条 × 60 字，永远补不完。
             */
            /**
             * 论据裁决（Belief Engine 第 ① 步的窄版本）。
             *
             * 只回答一个问题：**这段发言里，谁支持/反对哪个已登记的方案**。
             * 不抽新方案、不总结、不分析——任务越窄推理越短。
             * 立场是状态：即使这轮记忆抽取漏了什么，立场轨迹依然会更新。
             */
            try {
              // 方案清单来自 Position 注册表——即使某轮记忆提取漏了，方案也还在
              const positions = positionRegistryBrief(room, 10);
              const memberNames = (Array.isArray(room.participants) ? room.participants : [])
                .map((item) => item && item.name).filter(Boolean);
              if (positions.length > 0 && memberNames.length > 0) {
                // 逻辑上逐条判断：每条消息带 id，模型按条表态；物理上一次调用（micro-batch）
                const stanceMessages = (Array.isArray(scoped) ? scoped : [])
                  .filter((message) => message && message.id)
                  .map((message) => ({
                    id: message.id,
                    name: (message && (message.name || message.memberId)) || "",
                    text: bodyOf(message),
                  }));
                const asked = await callJson(llm, {
                  onAttempt: () => noteAttempt(room, "memory"),
                  effort: "off",
                  system: prompts.stanceSystem(),
                  body: prompts.stanceBody({ positions, messages: stanceMessages }),
                  budget: 1500,
                  provider: writer && writer.provider,
                  model: writer && writer.model,
                  signal: scope.signal,
                });
                const judged = validateStancePayload(asked.parsed, { positions, members: memberNames });
                const stanceAt = new Date().toISOString();
                for (const argument of judged.value) {
                  // 程序核证据：messageId 必须真实存在，且 quote 逐字出现在那条消息里
                  const source = (Array.isArray(scoped) ? scoped : [])
                    .find((message) => message && message.id === argument.messageId);
                  if (!source) continue;
                  if (!String(bodyOf(source) || "").includes(argument.quote)) continue;

                  const common = { member: argument.member, sourceMessageId: argument.messageId, quote: argument.quote, strength: argument.strength };

                  // 转移：一条事件，同时带 from / to
                  if (argument.kind === "switch_support") {
                    applySwitch(room, { ...common, from: argument.from, to: argument.to }, { at: stanceAt });
                    continue;
                  }

                  /**
                   * 提出新方案：程序登记成暂定方案。
                   *
                   * **先做等价校验**（P3.2 补丁）：模型偶尔会把"其实已有方案"的表态判成
                   * propose——照它新建，Position 凭空多一个，而"他改过主意"也跟着丢了。
                   * 所以新建之前先问：注册表里有没有等价方案？有就归到它下面。
                   *
                   * 判定是确定性的（不含模型、不含模糊匹配），规则见 positions.js。
                   */
                  if (argument.kind === "propose") {
                    const proposalIssue = Array.isArray(room.issueRegistry) && room.issueRegistry[0]
                      ? room.issueRegistry[0].issueId : "";
                    const equivalent = equivalentPositionOf(room, argument.proposal, proposalIssue);
                    if (equivalent) {
                      room.positionReuseLog = Array.isArray(room.positionReuseLog) ? room.positionReuseLog : [];
                      room.positionReuseLog.push({
                        at: stanceAt,
                        proposal: String(argument.proposal || "").slice(0, 40),
                        positionId: equivalent.positionId,
                        reason: equivalent.reason,
                        sourceMessageId: argument.messageId,
                      });
                      if (room.positionReuseLog.length > 50) {
                        room.positionReuseLog.splice(0, room.positionReuseLog.length - 50);
                      }
                      applyArgument(room, { ...common, positionId: equivalent.positionId, polarity: "support" }, { at: stanceAt });
                      continue;
                    }
                    const resolvedPosition = resolvePosition(room, {
                      title: argument.proposal,
                      issueId: proposalIssue,
                    }, stanceAt);
                    if (!resolvedPosition) continue;
                    applyArgument(room, { ...common, positionId: resolvedPosition.positionId, polarity: "support" }, { at: stanceAt });
                    continue;
                  }

                  // support / oppose
                  applyArgument(room, { ...common, positionId: argument.positionId, polarity: argument.kind }, { at: stanceAt });
                }
              }
            } catch (error) {
              // 裁决失败不影响记忆本身：立场只是额外一层
              try { room.stanceError = String((error && error.message) || error).slice(0, 160); } catch { /* 忽略 */ }
            }

            const verified = verifyKeyPoints(check.keyPoints, scoped);
            const points = verified.ok;
            const gapsBefore = uncoveredPoints(points, room.memories.slice(before));
            if (gapsBefore.length > 0) {
              const asked = await callJson(llm, {
                onAttempt: () => noteAttempt(room, "memory"),
                effort: recorderEffort,
                system: prompts.memorySupplementSystem(),
                // 只发缺口清单 + 这些要点的原文，**不发整段讨论**——
                // 发全文等于让模型重新做一次全局分析，正是之前推理爆炸的成因
                body: prompts.memorySupplementBody({
                  gaps: gapsBefore,
                  memories: room.memories,
                  schema: prompts.memorySchema(),
                  // 现取：主提取刚写完注册表，补充提取必须看到新议题
                  issueGuide: issueGuideFor(gapsBefore
                    .map((gap) => `${(gap && gap.subject) || ""}${(gap && gap.value) || ""}${(gap && gap.quote) || ""}`)
                    .join(" ")),
                }),
                budget: memoryBudget,
                provider: writer && writer.provider,
                model: writer && writer.model,
                signal: scope.signal,
              });
              const again = validateMemoryPayload(asked.parsed);
              if (again.ok) {
                const second = recordMemories(room, scoped, again.value, context, again.issues);
                written += second.written;
                problems.push(...second.problems);
                rawAll = rawAll + "\n--- 补充提取 ---\n" + asked.raw;
                room.memorySupplement = { at: new Date().toISOString(), written: second.written, gaps: gapsBefore };
              } else {
                problems.push("补充提取结构不对：" + (again.problems[0] || ""));
              }
            }
            // 补完再检查一次：仍然缺的就如实报出来，不假装齐了
            const gapsAfter = uncoveredPoints(points, room.memories.slice(before));
            const text = describePoints(gapsAfter);
            if (text) problems.push("来源覆盖（补过仍缺）：" + text);
            // 留痕：这轮模型列了几个要点、有几个证据核不过、最后还缺几个
            room.memoryCoverage = {
              at: new Date().toISOString(),
              points: points.length,
              rejected: verified.rejected.length,
              missing: gapsAfter.length,
            };
          } catch (error) {
            problems.push("补充提取失败：" + String((error && error.message) || error).slice(0, 80));
          }

          return { written, problems, raw: rawAll, trace };
        },
      });
    }

    /* ─────────── 任务 C：关系构建（独立调用，不依赖结论） ─────────── */
    if (shouldRun("relation")) {
      await runJob(room, "relation", {
        key: keyFor("relation"),
        runner: async () => {
          const { raw, parsed, trace } = await callJson(llm, {
            onAttempt: () => noteAttempt(room, "relation"),
            effort: recorderEffort,
            system: prompts.relationSystem(),
            body: prompts.summaryBody({
              topic: question, transcript, memories: [],
              schema: prompts.relationSchema(),
              intent: "这一轮只判断成员之间的立场（谁反对谁、谁支持谁），不要复述结论。",
            }),
            budget: relationBudget,
            provider: writer && writer.provider,
            model: writer && writer.model,
            signal: scope.signal,
          });
          const check = validateRelationPayload(parsed);
          if (!check.ok) {
            const why = explainTrace(trace[trace.length - 1], relationBudget);
            throw jobFailure(`${check.problems[0] || "关系结构不对"}｜${why}`, raw, trace);
          }
          const written = recordInteractionsSafe(room, scoped, check.value, context);
          return { written, problems: check.problems, raw, trace };
        },
      });
    }

    noteJobStatus(room);
    store.persist();
    return jobSummary(room);
  };

  return { pickVerifier, verifyConclusion, summarize };
}
