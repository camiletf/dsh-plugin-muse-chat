/**
 * Muse Dreaming（M1）：把「维护记忆」从讨论任务里解耦出来。
 *
 * 讨论/结论整理只写原始记忆；Dream 在后台读一份**快照**，让模型产出
 * 合并/替换/归档/提升/新建的 diff，先存成 DreamRun(review)，人批准后再写回。
 *
 * 设计见 docs/DREAMING.md。这一版刻意不做：
 *   · 自动应用 / 定时触发
 *   · 回滚（只保留 before 快照，留给 M2）
 *   · workspace 级共享记忆库（M3）
 */

import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { MEMORY_STATUS } from "./memory.js";
import { openStream, parseJsonLoose, bodyOf } from "./util.js";

const MAX_CANDIDATES = 200;
const MAX_OPS = 20;
const MAX_CONTENT = 180;
const MAX_REASON = 200;
const MAX_TITLE = 120;
const MAX_TOKENS = 2400;
const RUN_LIMIT = 50;
const MAX_STORED_RUNS = 200;

const MERGEABLE = new Set(["claim", "lesson", "insight"]);
const ARCHIVABLE = new Set(["claim", "lesson", "insight"]);
const CREATEABLE = new Set(["insight", "lesson"]);
const LIVE = new Set([MEMORY_STATUS.active, MEMORY_STATUS.disputed]);

const dreamDir = () =>
  process.env.MUSE_CHAT_DIR || join(homedir(), ".dsh", "muse-chat-rooms");

const dreamError = (code, message, status = 400) => {
  const error = new Error(String(message || code));
  error.code = code;
  error.status = status;
  return error;
};

const isLive = (item) => Boolean(item && LIVE.has(item.status));
const clamp = (value, max) => String(value || "").trim().slice(0, max);

function usageOf(raw) {
  const usage = raw && typeof raw === "object" ? raw : {};
  const inputTokens = Number(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens) || 0;
  const outputTokens = Number(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens) || 0;
  const totalTokens = Number(usage.totalTokens ?? usage.total_tokens) || (inputTokens + outputTokens);
  return { inputTokens, outputTokens, totalTokens };
}

/** 稳定版本哈希：只覆盖会影响 diff 的字段。 */
export function versionOf(items) {
  const payload = (Array.isArray(items) ? items : [])
    .filter(isLive)
    .map((item) => [item.id, item.status, item.updatedAt || item.createdAt || "",
      item.title || "", item.content || "", item.supersededBy || ""].join("\u0001"))
    .sort()
    .join("\u0002");
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

const compact = (item) => ({
  id: String(item.id || ""),
  kind: String(item.kind || ""),
  scope: String(item.scope || "room"),
  title: clamp(item.title, MAX_TITLE),
  content: clamp(item.content, MAX_CONTENT),
  tags: (Array.isArray(item.tags) ? item.tags : []).slice(0, 6).map((tag) => String(tag)),
  status: String(item.status || ""),
  createdAt: item.createdAt || null,
  updatedAt: item.updatedAt || null,
  issueId: item.issueId || null,
  positionId: item.positionId || null,
  claimedBy: item.claimedBy || null,
  constraintKeys: (Array.isArray(item.constraints) ? item.constraints : [])
    .map((constraint) => constraint && constraint.subject).filter(Boolean).slice(0, 4),
  sourceRefs: (Array.isArray(item.sourceRefs) ? item.sourceRefs : []).slice(0, 4),
  supportingTopics: (Array.isArray(item.supportingTopics) ? item.supportingTopics : []).slice(0, 4),
  consolidates: Array.isArray(item.consolidates) ? item.consolidates.slice(0, 10) : undefined,
});

const union = (lists) => [...new Set(lists.flat().filter(Boolean))];

/* ───────────────────────── Dream Store（jsonl）───────────────────────── */

export function createDreamStore(options = {}) {
  const dir = options.dir || dreamDir();
  const file = options.file || join(dir, "dreams.jsonl");
  const byId = new Map();

  const load = () => {
    byId.clear();
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || record.t !== "run" || !record.run || !record.run.id) continue;
      byId.set(String(record.run.id), record.run);
    }
  };
  load();

  const save = (run) => {
    if (!run || !run.id) return null;
    mkdirSync(dir, { recursive: true });
    const snapshot = { ...run };
    delete snapshot._items;
    appendFileSync(file, JSON.stringify({ t: "run", at: new Date().toISOString(), run: snapshot }) + "\n");
    byId.set(String(run.id), snapshot);
    // 保留策略：文件只保留最近 200 个 run，避免无限增长
    if (byId.size > MAX_STORED_RUNS) {
      const keep = [...byId.values()]
        .sort((left, right) => String(right.at || "").localeCompare(String(left.at || "")))
        .slice(0, MAX_STORED_RUNS);
      writeFileSync(file, keep.map((entry) => JSON.stringify({ t: "run", at: new Date().toISOString(), run: entry })).join("\n") + "\n");
      byId.clear();
      for (const entry of keep) byId.set(String(entry.id), entry);
    }
    return snapshot;
  };

  const get = (id) => byId.get(String(id || "")) || null;

  const list = ({ roomId = null, profileId = null, limit = RUN_LIMIT } = {}) => {
    const rows = [...byId.values()]
      .filter((run) => {
        if (!roomId && !profileId) return true;
        const roomOk = !roomId || (Array.isArray(run.roomIds) && run.roomIds.includes(roomId));
        const profileOk = !profileId || (Array.isArray(run.profileIds) && run.profileIds.includes(profileId));
        if (roomId && profileId) return roomOk || profileOk;
        return roomId ? roomOk : profileOk;
      })
      .sort((left, right) => String(right.at || "").localeCompare(String(left.at || "")));
    return rows.slice(0, Math.max(1, Math.min(1000, Number(limit) || RUN_LIMIT)));
  };

  return { file, dir, load, save, get, list };
}

/* ───────────────────────── 设置与定时器（M2）───────────────────────── */

export const DREAM_INTERVALS = Object.freeze([
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  7 * 24 * 60 * 60 * 1000,
]);

export const DREAM_BUDGETS = Object.freeze([0, 100_000, 200_000, 500_000, 2_000_000]);

export const DREAM_DEFAULT_SETTINGS = Object.freeze({
  auto: false,
  intervalMs: 24 * 60 * 60 * 1000,
  dailyBudgetTokens: 200_000,
  spentDay: null,
  spentTokens: 0,
  lastAutoRunAt: null,
  versions: {},
});

/** 自动整理的设置；默认关闭，只由用户在「整理」页签打开。 */
export function createDreamSettings(options = {}) {
  const dir = options.dir || dreamDir();
  const file = options.file || join(dir, "dream-settings.json");
  let state = { ...DREAM_DEFAULT_SETTINGS, versions: {} };

  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") {
        state = {
          ...state,
          auto: Boolean(raw.auto),
          intervalMs: DREAM_INTERVALS.includes(Number(raw.intervalMs))
            ? Number(raw.intervalMs) : state.intervalMs,
          dailyBudgetTokens: DREAM_BUDGETS.includes(Number(raw.dailyBudgetTokens))
            ? Number(raw.dailyBudgetTokens) : state.dailyBudgetTokens,
          spentDay: typeof raw.spentDay === "string" ? raw.spentDay : null,
          spentTokens: Math.max(0, Number(raw.spentTokens) || 0),
          lastAutoRunAt: typeof raw.lastAutoRunAt === "string" ? raw.lastAutoRunAt : null,
          versions: raw.versions && typeof raw.versions === "object" ? { ...raw.versions } : {},
        };
      }
    } catch { /* 坏文件用默认值，下一次写入覆盖 */ }
  }

  const get = () => ({ ...state, versions: { ...state.versions } });
  const write = () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
  };
  const set = (patch = {}) => {
    const next = { ...state };
    if ("auto" in patch) next.auto = Boolean(patch.auto);
    if ("intervalMs" in patch) {
      const interval = Number(patch.intervalMs);
      if (!DREAM_INTERVALS.includes(interval)) {
        throw dreamError("E_MUSE_DREAM_SETTINGS", "不支持的整理间隔", 400);
      }
      next.intervalMs = interval;
    }
    if ("dailyBudgetTokens" in patch) {
      const budget = Number(patch.dailyBudgetTokens);
      if (!DREAM_BUDGETS.includes(budget)) {
        throw dreamError("E_MUSE_DREAM_SETTINGS", "不支持的每日预算", 400);
      }
      next.dailyBudgetTokens = budget;
    }
    state = next;
    write();
    return get();
  };
  const addSpend = (tokens, at) => {
    const amount = Math.max(0, Number(tokens) || 0);
    const day = String(at || new Date().toISOString()).slice(0, 10);
    if (state.spentDay !== day) {
      state.spentDay = day;
      state.spentTokens = 0;
    }
    state.spentTokens += amount;
    write();
    return get();
  };
  const setInternal = (patch = {}) => {
    if ("lastAutoRunAt" in patch) state.lastAutoRunAt = patch.lastAutoRunAt;
    if ("versions" in patch) state.versions = { ...(patch.versions || {}) };
    write();
    return get();
  };
  return { file, dir, get, set, addSpend, setInternal };
}

export const DREAM_CHECK_MS = 30 * 60 * 1000;
export const DREAM_AUTO_MAX_ROOMS = 3;

/**
 * 定时整理（M2）。默认关闭；打开后每 30 分钟检查一次，
 * 到间隔就为「有新记忆且版本变了」的房间各起一个 review run。
 * 只生成建议，不自动应用。
 */
export function createDreamScheduler({
  dreams, settings, store, getLlm = () => null, log = console,
  checkMs = DREAM_CHECK_MS, initialDelayMs = 60_000, maxRooms = DREAM_AUTO_MAX_ROOMS,
} = {}) {
  let timer = null;
  let stopped = false;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(tick, checkMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  };

  const tick = () => {
    if (stopped) return;
    let changed = null;
    try {
      const current = settings.get();
      if (current.auto) {
        const llm = getLlm();
        const today = new Date().toISOString().slice(0, 10);
        const spent = current.spentDay === today ? Number(current.spentTokens) || 0 : 0;
        const budget = Number(current.dailyBudgetTokens) || 0;
        const budgetExceeded = budget > 0 && spent >= budget;
        const last = Date.parse(current.lastAutoRunAt || "") || 0;
        if (budgetExceeded) {
          log.warn?.(`[muse-chat] auto dream skipped: daily budget ${spent}/${budget} tokens`);
        } else if (llm && Date.now() - last >= current.intervalMs) {
          const versions = { ...current.versions };
          let started = 0;
          for (const room of store.rooms.values()) {
            if (started >= maxRooms) break;
            if (!room || !Array.isArray(room.memories)) continue;
            const live = room.memories.filter(isLive);
            if (live.length === 0) continue;
            const version = versionOf(room.memories);
            if (versions[room.id] === version) continue;
            try {
              dreams.start({ scope: "room", roomId: room.id, trigger: "auto" });
              versions[room.id] = version;
              started += 1;
            } catch (error) {
              if (error && error.code !== "E_MUSE_DREAM_RUNNING") {
                log.warn?.(`[muse-chat] auto dream skipped ${room.id}: ${error.message || error}`);
              }
            }
          }
          changed = { lastAutoRunAt: new Date().toISOString(), versions };
        }
      }
    } catch (error) {
      log.warn?.(`[muse-chat] auto dream failed: ${(error && error.message) || error}`);
    }
    if (changed) {
      try { settings.setInternal(changed); } catch { /* 写失败下次再来 */ }
    }
    schedule();
  };

  return {
    start() {
      if (stopped || timer) return;
      timer = setTimeout(tick, initialDelayMs);
      if (timer && typeof timer.unref === "function") timer.unref();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    wake() {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, 50);
      if (timer && typeof timer.unref === "function") timer.unref();
    },
    tick,
  };
}

/* ───────────────────────── 候选快照 ───────────────────────── */

function chooseCandidates(items) {
  return (Array.isArray(items) ? items : [])
    .filter(isLive)
    .sort((left, right) => {
      const disputed = (item) => (item.status === MEMORY_STATUS.disputed ? 0 : 1);
      const status = disputed(left) - disputed(right);
      if (status !== 0) return status;
      return String(right.updatedAt || right.createdAt || "").localeCompare(String(left.updatedAt || left.createdAt || ""));
    })
    .slice(0, MAX_CANDIDATES);
}

/* ───────────────────────── 模型输入 ───────────────────────── */

/** 私有记忆的 sourceRefs 分散在各房间：只取被这些记忆引用过的原话，不扫整段 transcript。 */
function profileEvidence(items, store) {
  const byRef = new Map();
  for (const item of items) {
    for (const ref of [...(item.sourceRefs || []), item.sourceMessageId].filter(Boolean)) {
      const list = byRef.get(String(ref)) || [];
      list.push(String(item.id));
      byRef.set(String(ref), list);
    }
  }
  if (byRef.size === 0) return {};
  const out = {};
  let scanned = 0;
  for (const room of store && store.rooms ? store.rooms.values() : []) {
    for (const message of Array.isArray(room.messages) ? room.messages : []) {
      if (scanned >= 200) break;
      const owners = byRef.get(String(message && message.id));
      if (!owners) continue;
      scanned += 1;
      for (const id of owners) {
        const list = out[id] || (out[id] = []);
        if (list.length >= 2) continue;
        const text = String(bodyOf(message) || "").slice(0, 300);
        if (!text) continue;
        list.push({
          id: message.id,
          by: message.name || message.memberId || "",
          room: room.name || room.topic || "",
          text,
        });
      }
    }
    if (scanned >= 200) break;
  }
  return out;
}

const DREAM_RULES = [
  "你是记忆整理器，不是任务执行者；只整理输入里已有的记忆，不产出新事实。",
  "只能操作 memories 里出现过的 id，禁止编造 id。",
  "merge 只在语义上是同一件事时使用；decision/fact/open 不参与 merge。",
  "supersede 必须有更新的证据（byId 或 evidence 指向已有记忆/消息），旧条目保留历史。",
  "archive 只用于低价值/重复的 claim/lesson/insight；不能归档 decision/fact。",
  "promote 只把对某个 profile 有长期价值的 lesson/claim 提升到该 profile 的私有库，或提升到 shared 共享库。",
  "create 仅限 insight/lesson，且必须有至少一个 evidence。",
  "memories[].evidence 是来源原话片段，只能用来核对；不能把片段之外的内容当事实。",
  "没有把握时选择不操作；返回的 ops 可以为空。",
  "只输出 JSON 本体，不要 Markdown、不要解释。",
];

const OUTPUT_SCHEMA = {
  summary: "一句话说明这次整理做了什么",
  ops: [{
    kind: "merge | supersede | archive | promote | create",
    targetIds: ["已有记忆 id"],
    byId: "supersede 时指向新结论的 id",
    owner: "promote 时的目标：成员 profileId 或 shared",
    after: {
      kind: "insight | lesson",
      title: "新条目标题",
      content: "新条目正文",
      tags: ["小写标签"],
    },
    reason: "给用户看的一句话",
    evidence: [{ memoryId: "已有记忆 id", roomId: "可选", messageId: "可选" }],
  }],
};

function promptBody(scope, target, items) {
  const room = target.room || null;
  const evidenceFor = (item) => {
    const fromProfile = target.evidenceById && target.evidenceById[item.id];
    if (Array.isArray(fromProfile) && fromProfile.length > 0) return fromProfile;
    if (!room) return undefined;
    const refs = new Set([...(item.sourceRefs || []), item.sourceMessageId].filter(Boolean));
    if (refs.size === 0) return undefined;
    const rows = (Array.isArray(room.messages) ? room.messages : [])
      .filter((message) => message && refs.has(message.id))
      .slice(0, 2)
      .map((message) => ({
        id: message.id,
        by: message.name || message.memberId || "",
        text: String(bodyOf(message) || "").slice(0, 300),
      }))
      .filter((row) => row.text);
    return rows.length > 0 ? rows : undefined;
  };
  const memories = items.map((item) => {
    const row = compact(item);
    const evidence = evidenceFor(item);
    return evidence ? { ...row, evidence } : row;
  });
  return JSON.stringify({
    scope,
    room: room ? {
      id: room.id,
      name: room.name || "",
      topic: room.topic || "",
      participants: (room.participants || []).map((member) => ({
        name: member.name, profileId: member.profileId || null,
      })),
    } : null,
    profileId: target.profileId || null,
    memories,
    rules: DREAM_RULES,
    output: OUTPUT_SCHEMA,
  }, null, 2);
}

function dreamSystem() {
  return [
    "你是 Muse 群聊的「Dreaming」记忆整理进程。",
    "你在讨论结束后运行，只负责把记忆库整理成更高信噪比的状态；你不会回答用户，也不执行任务。",
    "输入是记忆条目的快照，输出是一份可审阅的 diff。",
    "严禁编造输入里不存在的事实或 id；宁可什么都不改。",
  ].join("\n");
}

/* ───────────────────────── 模型调用 ───────────────────────── */

async function callDream(llm, scope, target, items, signal) {
  const body = promptBody(scope, target, items);
  let lastRaw = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const opened = await openStream(llm, {
      ...(signal ? { signal } : {}),
      system: attempt === 0
        ? dreamSystem()
        : dreamSystem() + "\n上一次你的输出不是合法 JSON。这一次只准输出 JSON 本体。",
      messages: [{
        id: `muse-dream-${Date.now()}-${attempt}`,
        role: "user",
        content: [{ type: "text", text: body }],
        source: { kind: "user" },
      }],
      maxTokens: MAX_TOKENS,
    });
    let raw = "";
    let usage = null;
    try {
      for await (const chunk of opened.stream) {
        if (!chunk) continue;
        if (chunk.type === "text-delta" && chunk.text) raw += chunk.text;
        else if (chunk.type === "usage") usage = chunk.usage || usage;
      }
    } finally {
      clearTimeout(opened.timer);
    }
    lastRaw = raw;
    const parsed = parseJsonLoose(raw);
    if (parsed) return { parsed, raw, usage };
  }
  const error = dreamError("E_MUSE_DREAM_JSON", "模型没有返回合法的整理 JSON", 502);
  error.raw = lastRaw.slice(0, 500);
  throw error;
}

/* ───────────────────────── 校验 ───────────────────────── */

function opAllowedForScope(kind, scope) {
  if (kind === "promote") return scope === "room";
  return ["merge", "supersede", "archive", "create"].includes(kind);
}

function normalizeEvidence(raw, allowedIds) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 6).map((entry) => ({
    memoryId: entry && entry.memoryId ? String(entry.memoryId) : undefined,
    roomId: entry && entry.roomId ? String(entry.roomId) : undefined,
    messageId: entry && entry.messageId ? String(entry.messageId) : undefined,
  })).filter((entry) => {
    if (entry.memoryId && !allowedIds.has(entry.memoryId)) return false;
    return Boolean(entry.memoryId || entry.messageId);
  });
}

function validateOps(parsed, { scope, target, allowedIds, byId, allowShared = false }) {
  if (!parsed || typeof parsed !== "object") throw dreamError("E_MUSE_DREAM_INVALID", "整理结果不是对象", 422);
  const rawOps = Array.isArray(parsed.ops) ? parsed.ops.slice(0, MAX_OPS) : [];
  const ops = [];
  const touched = new Set();

  for (const raw of rawOps) {
    if (!raw || typeof raw !== "object") continue;
    const kind = String(raw.kind || "").trim();
    if (!opAllowedForScope(kind, scope)) throw dreamError("E_MUSE_DREAM_INVALID", `不允许的操作：${kind}`, 422);

    const targetIds = [...new Set((Array.isArray(raw.targetIds) ? raw.targetIds : [])
      .map((id) => String(id || "")).filter(Boolean))];
    if (kind !== "create" && targetIds.length === 0) {
      throw dreamError("E_MUSE_DREAM_INVALID", `${kind} 缺少 targetIds`, 422);
    }
    for (const id of targetIds) {
      if (!allowedIds.has(id)) throw dreamError("E_MUSE_DREAM_INVALID", `未知或不可操作 id：${id}`, 422);
      if (touched.has(id)) throw dreamError("E_MUSE_DREAM_INVALID", `同一目标被多个操作修改：${id}`, 422);
    }
    const before = targetIds.map((id) => byId.get(id)).filter(Boolean);
    if (kind !== "create" && before.length !== targetIds.length) {
      throw dreamError("E_MUSE_DREAM_INVALID", "目标快照不完整", 422);
    }

    const reason = clamp(raw.reason, MAX_REASON) || kind;
    const evidence = normalizeEvidence(raw.evidence, allowedIds);
    if ((kind === "supersede" || kind === "create") && evidence.length === 0) {
      throw dreamError("E_MUSE_DREAM_INVALID", `${kind} 缺少证据`, 422);
    }

    if (kind === "merge") {
      if (!before.every((item) => MERGEABLE.has(item.kind))) {
        throw dreamError("E_MUSE_DREAM_INVALID", "decision/fact/open 不允许 merge", 422);
      }
    }
    if (kind === "archive") {
      if (!before.every((item) => ARCHIVABLE.has(item.kind))) {
        throw dreamError("E_MUSE_DREAM_INVALID", "decision/fact/open 不允许 archive", 422);
      }
    }
    if (kind === "supersede") {
      if (targetIds.length !== 1) throw dreamError("E_MUSE_DREAM_INVALID", "supersede 只能改一条", 422);
      const by = String(raw.byId || "");
      if (!allowedIds.has(by) || by === targetIds[0]) {
        throw dreamError("E_MUSE_DREAM_INVALID", "supersede 的 byId 无效", 422);
      }
    }
    if (kind === "promote") {
      const owner = String(raw.owner || "").trim();
      const members = (target.room && target.room.participants) || [];
      if (owner === "shared") {
        if (!allowShared) throw dreamError("E_MUSE_DREAM_INVALID", "宿主没有共享库，不能提升到 shared", 422);
      } else if (!owner || !members.some((member) => member && member.profileId === owner)) {
        throw dreamError("E_MUSE_DREAM_INVALID", "promote 的 owner 不是本房间成员或 shared", 422);
      }
      if (!before.every((item) => item.kind === "claim" || item.kind === "lesson")) {
        throw dreamError("E_MUSE_DREAM_INVALID", "只有 claim/lesson 能提升为私有/共享记忆", 422);
      }
    }
    if (kind === "create") {
      const after = raw.after && typeof raw.after === "object" ? raw.after : {};
      const afterKind = String(after.kind || "insight");
      if (!CREATEABLE.has(afterKind)) throw dreamError("E_MUSE_DREAM_INVALID", "只能新建 insight/lesson", 422);
      if (!clamp(after.title, MAX_TITLE) && !clamp(after.content, MAX_CONTENT)) {
        throw dreamError("E_MUSE_DREAM_INVALID", "新建条目没有内容", 422);
      }
    }

    for (const id of targetIds) touched.add(id);
    ops.push({
      id: `op-${Date.now().toString(36)}-${ops.length + 1}`,
      kind,
      status: "pending",
      reason,
      evidence,
      targetIds,
      before: before.map((item) => JSON.parse(JSON.stringify(item))),
      after: raw.after && typeof raw.after === "object" ? {
        kind: String(raw.after.kind || "insight"),
        title: clamp(raw.after.title, MAX_TITLE),
        content: clamp(raw.after.content, MAX_CONTENT),
        tags: (Array.isArray(raw.after.tags) ? raw.after.tags : []).slice(0, 6)
          .map((tag) => clamp(tag, 24).toLowerCase()).filter(Boolean),
      } : undefined,
      owner: raw.owner ? String(raw.owner) : undefined,
      byId: raw.byId ? String(raw.byId) : undefined,
    });
  }
  return {
    summary: clamp(parsed.summary, 240) || (ops.length > 0 ? `整理出 ${ops.length} 条建议` : "没有需要整理的记忆"),
    ops,
  };
}

/* ───────────────────────── 主服务 ───────────────────────── */

export function createDreams({
  store,
  privateStore = null,
  sharedStore = null,
  getLlm = () => null,
  dreams = createDreamStore(),
  now = () => new Date().toISOString(),
  onSpend = null,
} = {}) {
  const locks = new Map();
  const aborts = new Map();

  const roomOf = (roomId) => {
    const room = store && store.rooms ? store.rooms.get(String(roomId || "")) : null;
    if (!room) throw dreamError("E_MUSE_DREAM_ROOM", "房间不存在", 404);
    return room;
  };

  const snapshotFor = ({ scope, roomId, profileId }) => {
    if (scope === "room") {
      const room = roomOf(roomId);
      const items = chooseCandidates(Array.isArray(room.memories) ? room.memories : []);
      return {
        scope,
        roomId: room.id,
        profileId: null,
        room,
        items,
        allItems: Array.isArray(room.memories) ? room.memories : [],
        baseVersion: versionOf(room.memories),
      };
    }
    if (scope === "profile") {
      const owner = String(profileId || "").trim();
      if (!owner) throw dreamError("E_MUSE_DREAM_PROFILE", "缺少 profileId", 400);
      if (!privateStore || typeof privateStore.list !== "function") {
        throw dreamError("E_MUSE_DREAM_PROFILE", "宿主没有私有记忆库", 503);
      }
      const items = chooseCandidates(privateStore.list(owner));
      return {
        scope,
        roomId: null,
        profileId: owner,
        room: null,
        items,
        allItems: items,
        evidenceById: profileEvidence(items, store),
        baseVersion: versionOf(items),
      };
    }
    if (scope === "shared") {
      if (!sharedStore || typeof sharedStore.list !== "function") {
        throw dreamError("E_MUSE_DREAM_SHARED", "宿主没有共享记忆库", 503);
      }
      const items = chooseCandidates(sharedStore.list());
      return {
        scope,
        roomId: null,
        profileId: null,
        room: null,
        items,
        allItems: items,
        baseVersion: versionOf(items),
      };
    }
    throw dreamError("E_MUSE_DREAM_SCOPE", `不支持的整理范围：${scope}`, 400);
  };

  const publicRun = (run) => {
    if (!run) return null;
    const copy = { ...run };
    delete copy._items;
    delete copy._raw;
    return copy;
  };

  const finish = (run, changes) => {
    Object.assign(run, changes, { updatedAt: now() });
    dreams.save(run);
  };

  const execute = async (run, snapshot) => {
    if (run.cancelRequested) {
      finish(run, { status: "cancelled", error: "已取消" });
      return run;
    }
    const controller = new AbortController();
    aborts.set(run.id, controller);
    try {
      if (snapshot.items.length === 0) {
        finish(run, {
          status: "review",
          summary: "没有需要整理的记忆",
          ops: [],
          usage: { ms: 0 },
        });
        return run;
      }
      const llm = getLlm();
      if (!llm || typeof llm.stream !== "function") {
        throw dreamError("E_MUSE_DREAM_NO_LLM", "宿主没有可用的 llm 服务", 503);
      }
      const started = Date.now();
      const asked = await callDream(llm, snapshot.scope, {
        room: snapshot.room,
        profileId: snapshot.profileId,
        evidenceById: snapshot.evidenceById,
      }, snapshot.items, controller.signal);
      const allowedIds = new Set(snapshot.items.map((item) => String(item.id)));
      const byId = new Map(snapshot.items.map((item) => [String(item.id), item]));
      const checked = validateOps(asked.parsed, {
        scope: snapshot.scope, target: { room: snapshot.room, profileId: snapshot.profileId },
        allowedIds, byId, allowShared: Boolean(sharedStore),
      });
      const tokens = usageOf(asked.usage);
      finish(run, {
        status: "review",
        summary: checked.summary,
        ops: checked.ops,
        usage: { ...tokens, ms: Date.now() - started },
      });
      if (typeof onSpend === "function" && tokens.totalTokens > 0) {
        try { onSpend(tokens.totalTokens, run); } catch { /* 记账失败不影响整理 */ }
      }
      return run;
    } catch (error) {
      const cancelled = run.cancelRequested || (error && (error.name === "AbortError" || error.code === "ABORT_ERR"));
      finish(run, {
        status: cancelled ? "cancelled" : "failed",
        error: cancelled ? "已取消" : String((error && error.message) || error).slice(0, 300),
      });
      return run;
    } finally {
      aborts.delete(run.id);
    }
  };

  const runs = new Map();

  // 进程重启后，上次没跑完的 run 不可能再继续：标 interrupted，留一个可重试入口
  try {
    for (const previous of dreams.list({ limit: 1000 })) {
      if (previous && previous.status === "running") {
        dreams.save({
          ...previous,
          status: "interrupted",
          error: "进程重启，整理已中断",
          updatedAt: now(),
        });
      }
    }
  } catch { /* 恢复失败不影响服务启动 */ }

  const begin = ({ scope, roomId, profileId, trigger = "manual" }) => {
    const snapshot = snapshotFor({ scope, roomId, profileId });
    const key = scope === "room" ? `room:${snapshot.roomId}`
      : scope === "shared" ? "shared:workspace"
        : `profile:${snapshot.profileId}`;
    if (locks.has(key)) {
      throw dreamError("E_MUSE_DREAM_RUNNING", "这个范围已经有一次整理在进行", 409);
    }
    const run = {
      id: `dream-${randomUUID()}`,
      at: now(),
      updatedAt: now(),
      status: "running",
      trigger: trigger === "auto" ? "auto" : "manual",
      scope,
      roomIds: snapshot.roomId ? [snapshot.roomId] : [],
      profileIds: snapshot.profileId ? [snapshot.profileId] : [],
      roomName: snapshot.room ? (snapshot.room.name || snapshot.room.topic || "")
        : scope === "shared" ? "共享记忆" : null,
      baseVersion: snapshot.baseVersion,
      input: {
        rooms: snapshot.roomId ? 1 : 0,
        memories: snapshot.allItems.filter(isLive).length,
        candidates: snapshot.items.length,
      },
      model: null,
      summary: "",
      ops: [],
      usage: null,
    };
    runs.set(run.id, run);
    dreams.save(run);
    locks.set(key, run.id);
    return { run, snapshot, key };
  };

  const start = ({ scope, roomId, profileId, trigger = "manual" }) => {
    const { run, snapshot, key } = begin({ scope, roomId, profileId, trigger });
    // 后台执行；绝不让异常穿透到 HTTP/进程
    Promise.resolve()
      .then(() => execute(run, snapshot))
      .catch((error) => {
        finish(run, { status: "failed", error: String((error && error.message) || error).slice(0, 300) });
      })
      .finally(() => {
        locks.delete(key);
        runs.set(run.id, run);
      });
    return publicRun(run);
  };

  const runNow = async ({ scope, roomId, profileId, trigger = "manual" }) => {
    const { run, snapshot, key } = begin({ scope, roomId, profileId, trigger });
    try {
      await execute(run, snapshot);
    } finally {
      locks.delete(key);
      runs.set(run.id, run);
    }
    return publicRun(run);
  };

  const get = (id) => {
    const liveRun = runs.get(String(id || ""));
    if (liveRun) return publicRun(liveRun);
    return publicRun(dreams.get(id));
  };

  const list = ({ roomId = null, profileId = null, scope = null } = {}) => {
    const live = [...runs.values()];
    const merged = new Map();
    for (const run of [...dreams.list({ roomId, profileId }), ...live]) {
      if (!run || !run.id) continue;
      if (scope && run.scope !== scope) continue;
      const roomOk = !roomId || (run.roomIds || []).includes(roomId);
      const profileOk = !profileId || (run.profileIds || []).includes(profileId);
      if (roomId && profileId) { if (!roomOk && !profileOk) continue; }
      else if (roomId && !roomOk) continue;
      else if (profileId && !profileOk) continue;
      merged.set(run.id, publicRun(run));
    }
    return [...merged.values()].sort((left, right) => String(right.at || "").localeCompare(String(left.at || "")));
  };

  /** 某个房间/成员还有多少条未审阅的整理建议（给徽章用）。 */
  const pendingCount = ({ roomId = null, profileId = null, scope = null } = {}) => list({ roomId, profileId, scope })
    .filter((run) => run.status === "review")
    .reduce((total, run) => total + (run.ops || []).filter((op) => op.status === "pending").length, 0);

  const currentItemsFor = (run) => {
    if (run.scope === "room") {
      const room = roomOf(run.roomIds && run.roomIds[0]);
      return { room, items: Array.isArray(room.memories) ? room.memories : [] };
    }
    if (run.scope === "shared") {
      return { room: null, shared: true, items: sharedStore ? sharedStore.list() : [] };
    }
    const owner = run.profileIds && run.profileIds[0];
    return { room: null, profileId: owner, items: privateStore.list(owner) };
  };

  const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  const newInsight = (op, run, at, extra = {}) => {
    const after = op.after || {};
    const before = op.before || [];
    const titles = before.map((item) => item.title).filter(Boolean);
    return {
      id: newId("mem-dream"),
      kind: after.kind === "lesson" ? "lesson" : "insight",
      scope: extra.scope || "room",
      ...(extra.owner ? { owner: extra.owner } : {}),
      title: after.title || `整理：${titles.slice(0, 3).join(" / ") || "合并条目"}`,
      content: after.content || titles.join("；"),
      tags: after.tags && after.tags.length > 0 ? after.tags : union(before.map((item) => item.tags || [])),
      claimedBy: "",
      quote: "",
      sourceRefs: union(before.map((item) => item.sourceRefs || [])).slice(0, 20),
      supportingTopics: union(before.map((item) => item.supportingTopics || [])).slice(0, 6),
      validFrom: at,
      observedAt: at,
      status: MEMORY_STATUS.active,
      consolidates: before.map((item) => item.id),
      relatedIds: [],
      createdAt: at,
      updatedAt: at,
      createdBy: "dream",
      ...extra,
    };
  };

  const applyOne = (run, op, at, room, profileId) => {
    if (room && !Array.isArray(room.memoryEvents)) room.memoryEvents = [];
    op.createdIds = [];
    if (op.kind === "merge") {
      const insight = newInsight(op, run, at, { scope: run.scope, owner: profileId || undefined });
      if (run.scope === "room") {
        for (const id of op.targetIds) {
          const item = (room.memories || []).find((entry) => entry && entry.id === id);
          if (!item) continue;
          item.status = MEMORY_STATUS.superseded;
          item.supersededBy = insight.id;
          item.validUntil = at;
          item.updatedAt = at;
          room.memoryEvents = Array.isArray(room.memoryEvents) ? room.memoryEvents : [];
          room.memoryEvents.push({ type: "memory/consolidated", at, memoryId: id, meta: { into: insight.id, dream: run.id } });
        }
        room.memories.push(insight);
        room.memoryEvents.push({ type: "memory/dream-created", at, memoryId: insight.id, item: { ...insight }, meta: { runId: run.id, opId: op.id } });
      } else {
        const targetStore = run.scope === "shared" ? sharedStore : privateStore;
        for (const id of op.targetIds) {
          if (run.scope === "shared") {
            targetStore.update(id, {
              status: MEMORY_STATUS.superseded, supersededBy: insight.id, validUntil: at, updatedAt: at,
            }, at);
          } else {
            targetStore.update(profileId, id, {
              status: MEMORY_STATUS.superseded, supersededBy: insight.id, validUntil: at, updatedAt: at,
            }, at);
          }
        }
        if (run.scope === "shared") targetStore.append(insight, at);
        else targetStore.append(profileId, insight, at);
      }
      op.createdIds = [insight.id];
      return;
    }

    if (op.kind === "supersede") {
      const byId = String(op.byId);
      if (run.scope === "room") {
        const item = (room.memories || []).find((entry) => entry && entry.id === op.targetIds[0]);
        if (!item) return;
        item.status = MEMORY_STATUS.superseded;
        item.supersededBy = byId;
        item.validUntil = at;
        item.updatedAt = at;
        room.memoryEvents.push({ type: "memory/superseded", at, memoryId: item.id, meta: { by: byId, dream: run.id } });
      } else {
        const targetStore = run.scope === "shared" ? sharedStore : privateStore;
        const changes = {
          status: MEMORY_STATUS.superseded, supersededBy: byId, validUntil: at, updatedAt: at,
        };
        if (run.scope === "shared") targetStore.update(op.targetIds[0], changes, at);
        else targetStore.update(profileId, op.targetIds[0], changes, at);
      }
      return;
    }

    if (op.kind === "archive") {
      if (run.scope === "room") {
        const item = (room.memories || []).find((entry) => entry && entry.id === op.targetIds[0]);
        if (!item) return;
        item.status = MEMORY_STATUS.archived;
        item.archivedAt = at;
        item.updatedAt = at;
        room.memoryEvents.push({ type: "memory/archived", at, memoryId: item.id, meta: { dream: run.id } });
      } else {
        const targetStore = run.scope === "shared" ? sharedStore : privateStore;
        const changes = { status: MEMORY_STATUS.archived, archivedAt: at, updatedAt: at };
        if (run.scope === "shared") targetStore.update(op.targetIds[0], changes, at);
        else targetStore.update(profileId, op.targetIds[0], changes, at);
      }
      return;
    }

    if (op.kind === "promote") {
      if (run.scope !== "room") return;
      const item = (room.memories || []).find((entry) => entry && entry.id === op.targetIds[0]);
      const owner = String(op.owner || "");
      if (!item || !owner) return;
      if (owner === "shared") {
        if (!sharedStore) return;
        const copy = {
          ...item,
          id: newId("mem-shared"),
          scope: "shared",
          promotedFrom: item.id,
          createdAt: at,
          updatedAt: at,
          createdBy: "dream",
        };
        delete copy.owner;
        sharedStore.append(copy, at);
        item.promotedToShared = copy.id;
        item.updatedAt = at;
        op.createdIds = [copy.id];
        op.createdFor = "shared";
        room.memoryEvents.push({
          type: "memory/shared-promoted", at, memoryId: item.id,
          meta: { to: copy.id, dream: run.id },
        });
        return;
      }
      const copy = {
        ...item,
        id: newId("mem-private"),
        scope: "private",
        owner,
        promotedFrom: item.id,
        createdAt: at,
        updatedAt: at,
        createdBy: "dream",
      };
      privateStore.append(owner, copy, at);
      item.promotedToPrivate = copy.id;
      item.updatedAt = at;
      op.createdIds = [copy.id];
      op.createdFor = "profile";
      room.memoryEvents.push({
        type: "memory/promoted", at, memoryId: item.id,
        meta: { to: copy.id, owner, dream: run.id },
      });
      return;
    }

    if (op.kind === "create") {
      const created = newInsight(op, run, at, { scope: run.scope, owner: profileId || undefined });
      created.consolidates = [];
      created.kind = op.after && op.after.kind === "lesson" ? "lesson" : "insight";
      if (run.scope === "room") {
        room.memories.push(created);
        room.memoryEvents.push({ type: "memory/dream-created", at, memoryId: created.id, item: { ...created }, meta: { runId: run.id, opId: op.id } });
      } else if (run.scope === "shared") {
        sharedStore.append(created, at);
      } else {
        privateStore.append(profileId, created, at);
      }
      op.createdIds = [created.id];
    }
  };

  const apply = (id, opIds = null) => {
    const run = runs.get(String(id || "")) || dreams.get(id);
    if (!run) throw dreamError("E_MUSE_DREAM_NOT_FOUND", "整理记录不存在", 404);
    if (run.status !== "review") throw dreamError("E_MUSE_DREAM_STATE", `当前状态不能应用：${run.status}`, 409);

    const { room, items, profileId, shared } = currentItemsFor(run);
    if (run.scope === "room" && room && (room.activeRun || room.status === "running")) {
      throw dreamError("E_MUSE_DREAM_BUSY", "房间还在讨论，稍后再应用整理", 409);
    }
    const currentVersion = versionOf(items);
    if (currentVersion !== run.baseVersion) {
      run.status = "stale";
      run.error = "记忆在整理之后发生了变化，请重新整理";
      finish(run, {});
      throw dreamError("E_MUSE_DREAM_STALE", run.error, 409);
    }

    const wanted = Array.isArray(opIds) && opIds.length > 0
      ? new Set(opIds.map(String))
      : new Set((run.ops || []).filter((op) => op.status === "pending").map((op) => op.id));
    const at = now();
    let applied = 0;

    for (const op of run.ops || []) {
      if (op.status === "applied" || !wanted.has(op.id)) continue;
      if (op.status !== "pending") continue;
      applyOne(run, op, at, room, profileId);
      op.status = "applied";
      applied += 1;
    }

    if (run.scope === "room") store.persist();
    const pending = (run.ops || []).some((op) => op.status === "pending");
    const newVersion = versionOf(run.scope === "room"
      ? (room.memories || [])
      : shared ? sharedStore.list() : privateStore.list(profileId));
    finish(run, {
      baseVersion: newVersion,
      appliedOps: union([run.appliedOps || [], run.ops.filter((op) => op.status === "applied").map((op) => op.id)]),
      ...(pending ? {} : { status: "applied", appliedAt: at }),
    });
    return { run: publicRun(run), applied };
  };

  const reject = (id, opIds = null) => {
    const run = runs.get(String(id || "")) || dreams.get(id);
    if (!run) throw dreamError("E_MUSE_DREAM_NOT_FOUND", "整理记录不存在", 404);
    if (run.status !== "review") throw dreamError("E_MUSE_DREAM_STATE", `当前状态不能拒绝：${run.status}`, 409);
    const wanted = Array.isArray(opIds) && opIds.length > 0 ? new Set(opIds.map(String)) : null;
    let rejected = 0;
    for (const op of run.ops || []) {
      if (op.status !== "pending") continue;
      if (wanted && !wanted.has(op.id)) continue;
      op.status = "rejected";
      rejected += 1;
    }
    const pending = (run.ops || []).some((op) => op.status === "pending");
    finish(run, {
      rejectedAt: now(),
      ...(pending ? {} : { status: "rejected" }),
    });
    return { run: publicRun(run), rejected };
  };

  const cancel = (id) => {
    const run = runs.get(String(id || "")) || dreams.get(id);
    if (!run) throw dreamError("E_MUSE_DREAM_NOT_FOUND", "整理记录不存在", 404);
    if (run.status !== "running") throw dreamError("E_MUSE_DREAM_STATE", `当前状态不能取消：${run.status}`, 409);
    run.cancelRequested = true;
    const controller = aborts.get(String(run.id));
    if (controller) {
      controller.abort();
      dreams.save(run);
    } else {
      finish(run, { status: "cancelled", error: "进程已重启，整理已停止" });
    }
    return publicRun(run);
  };

  const rollback = (id, opIds = null) => {
    const run = runs.get(String(id || "")) || dreams.get(id);
    if (!run) throw dreamError("E_MUSE_DREAM_NOT_FOUND", "整理记录不存在", 404);
    const appliedOps = (run.ops || []).filter((op) => op.status === "applied");
    if (run.status !== "applied" && !(run.status === "review" && appliedOps.length > 0)) {
      throw dreamError("E_MUSE_DREAM_STATE", `当前状态不能撤销：${run.status}`, 409);
    }
    const wanted = Array.isArray(opIds) && opIds.length > 0 ? new Set(opIds.map(String)) : null;
    const selected = appliedOps.filter((op) => !wanted || wanted.has(op.id));
    if (selected.length === 0) {
      throw dreamError("E_MUSE_DREAM_STATE", "没有可撤销的已应用建议", 409);
    }
    const { room, items, profileId, shared } = currentItemsFor(run);
    if (run.scope === "room" && room && (room.activeRun || room.status === "running")) {
      throw dreamError("E_MUSE_DREAM_BUSY", "房间还在讨论，稍后再撤销整理", 409);
    }
    const currentVersion = versionOf(items);
    if (currentVersion !== run.baseVersion) {
      run.status = "stale";
      run.error = "应用之后记忆又发生了变化，无法安全撤销";
      finish(run, {});
      throw dreamError("E_MUSE_DREAM_STALE", run.error, 409);
    }

    const at = now();
    let rolledBack = 0;
    for (const op of [...selected].reverse()) {
      for (const before of op.before || []) {
        if (!before || !before.id) continue;
        if (run.scope === "room") {
          const list = room.memories || (room.memories = []);
          const index = list.findIndex((item) => item && item.id === before.id);
          const restored = JSON.parse(JSON.stringify(before));
          if (index >= 0) list[index] = restored;
          else list.push(restored);
        } else if (run.scope === "shared") {
          sharedStore.update(before.id, JSON.parse(JSON.stringify(before)), at, { replace: true });
        } else {
          privateStore.update(profileId, before.id, JSON.parse(JSON.stringify(before)), at, { replace: true });
        }
      }
      for (const createdId of op.createdIds || []) {
        if (run.scope === "room") {
          const beforeLength = (room.memories || []).length;
          room.memories = (room.memories || []).filter((item) => !item || item.id !== createdId);
          if (room.memories.length !== beforeLength) {
            room.memoryEvents = Array.isArray(room.memoryEvents) ? room.memoryEvents : [];
            room.memoryEvents.push({
              type: "memory/dream-rolledback", at, memoryId: createdId,
              meta: { runId: run.id, opId: op.id },
            });
          }
          if (op.createdFor === "shared") sharedStore.remove(createdId, at);
        } else if (run.scope === "shared") {
          sharedStore.remove(createdId, at);
        } else {
          privateStore.remove(profileId, createdId, at);
        }
      }
      op.status = "rolledback";
      rolledBack += 1;
    }

    if (run.scope === "room" && room) {
      room.memoryEvents = Array.isArray(room.memoryEvents) ? room.memoryEvents : [];
      room.memoryEvents.push({ type: "memory/dream-rolledback", at, meta: { runId: run.id } });
      store.persist();
    }
    const newVersion = versionOf(run.scope === "room"
      ? (room && room.memories) || []
      : shared ? sharedStore.list() : privateStore.list(profileId));
    const remainingApplied = (run.ops || []).some((op) => op.status === "applied");
    const pending = (run.ops || []).some((op) => op.status === "pending");
    finish(run, {
      status: remainingApplied ? "applied" : pending ? "review" : "rolledback",
      baseVersion: newVersion,
      rolledBackAt: at,
    });
    return { run: publicRun(run), rolledBack };
  };

  return { start, runNow, get, list, apply, reject, cancel, rollback, pendingCount, store: dreams };
}
