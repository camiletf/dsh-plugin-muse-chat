import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { LIMITS } from "./engine.js";
import { DEPTH_PLAN, ROOM_TURN_BUDGET } from "./runtime/contracts.js";
import { createStore } from "./runtime/store.js";
import { createProfileStore, isCapabilityId, CAPABILITY_IDS } from "./runtime/profiles.js";
import { createPrivateStore, createSharedStore, auditEvidenceChain, linkClaimToIssue } from "./runtime/memory.js";
import { runProposal } from "./runtime/executor.js";
import { runExec } from "./runtime/exec-runner.js";
import { storedExecResult } from "./runtime/exec-policy.js";
import { lineDiff, newFileDiff, summarizeDiff } from "./runtime/diff.js";
import { recordActionMemory } from "./runtime/action-memory.js";
import {
  approveProposal,
  hashOf,
  pendingOf,
  proposalById,
  recordAction,
  rejectProposal,
  vetoOf,
} from "./runtime/proposals.js";
import { createSemantic } from "./runtime/semantic.js";
import { ensureMembership, ensureRoomIdentities, markDirty } from "./runtime/identity.js";
import { snapshotOf } from "./runtime/profiles.js";
import { createTurns } from "./runtime/turns.js";
import { createBridge } from "./runtime/bridge.js";
import { createProjection } from "./runtime/projection.js";
import { createFinalize } from "./runtime/finalize.js";
import { createDreams, createDreamStore, createDreamSettings, createDreamScheduler } from "./runtime/dream.js";
import { jobSummary } from "./runtime/jobs.js";
import { createWorkspace } from "./runtime/workspace.js";
import { createScheduler } from "./runtime/scheduler.js";
import { createTopics } from "./runtime/topics.js";
import { createArtifacts } from "./runtime/artifact.js";
import { classifyRequest, planFor } from "./runtime/routing.js";
import { EXECUTION, SCOPE } from "./runtime/mode.js";
import { parseMessageIntent } from "./runtime/intent.js";
import { registerReadOnlyTools } from "./member-read-tools.js";
import { registerMemoryTools } from "./member-memory-tools.js";
import { registerRoomHistoryTools } from "./member-room-tools.js";
import * as memberRestrict from "./member-restrict.js";

/**
 * Muse 群聊 · 宿主半（视图页签版）
 *
 * 讨论内容只存在「房间」对象里，不写入任何会话日志；客户端用
 * conversation.view 注册一个「讨论」页签来渲染它。
 *
 *   GET  /muse-chat/                    独立页面（旧形态，保留）
 *   GET  /muse-chat/api/models          宿主已配置的 provider / model
 *   GET  /muse-chat/api/rooms           房间列表
 *   POST /muse-chat/api/rooms           用当前会话开一场讨论（绑定 sessionId）
 *   POST /muse-chat/api/rooms/:id/finalize  按需生成结论卡
 *   GET  /muse-chat/api/rooms/:id       房间快照（客户端轮询）
 *   GET  /muse-chat/api/rooms/by-session/:sessionId  按会话取最新房间
 */

const ROUTE_PREFIX = "/muse-chat";
const UI_HTML = readFileSync(new URL("./ui.html", import.meta.url), "utf8");
/**
 * 插件版本（0.164.2）：以前运行时**完全不暴露版本**，验收时无法确认
 * "磁盘上的是 0.164.1，正在跑的到底是不是"。现在从 package.json 读一次挂到 diagnostics 上。
 */
const ENGINE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "";
  } catch {
    return "";
  }
})();

const inject = ["webServer"];

/** E3 受限命令执行的功能开关：默认关闭，显式设置 MUSE_EXEC=1 才启用。 */
function execEnabled() {
  return process.env.MUSE_EXEC === "1";
}

function json(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function text(res, body, status = 200) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

/** 二进制响应：房间里的图片（成员看的是 durable ref，客户端要能拿到字节）。 */
function binary(res, mediaType, bytes) {
  const body = Buffer.from(bytes);
  res.writeHead(200, {
    "content-type": mediaType || "application/octet-stream",
    "content-length": body.byteLength,
    "cache-control": "private, max-age=31536000, immutable",
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > limit) {
        body = body.slice(0, limit);
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
    req.on("close", () => resolve(null));
  });
}

/**
 * 后台任务兜底。
 *
 * 插件宿主和 DSH 在同一个进程里，`void something()` 一旦 reject 就是
 * unhandledRejection；Node 默认会把它升级成未捕获异常。这里统一吞掉并留日志，
 * 保证「一次后台讨论失败」不会把整个 DSH 带下去。
 */
function background(promise, label) {
  if (!promise || typeof promise.catch !== "function") return promise;
  return promise.catch((error) => {
    try {
      console.warn(`[muse-chat] ${label} failed: ${(error && error.message) || error}`);
    } catch { /* 日志失败也不能再抛 */ }
  });
}

function normalizeModels(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === "string") return { id: item, name: item };
      if (!item || typeof item !== "object") return null;
      const id = item.id ?? item.model ?? item.name ?? item.slug;
      if (typeof id !== "string" || !id) return null;
      return { id, name: String(item.name ?? item.displayName ?? id) };
    })
    .filter(Boolean);
}

/**
 * 用户当前会话正在用的模型。
 *
 * 从 session 的 modelSelection 投影读：{ lastUsed: { provider, model } }。
 * “继承模型”在 0.196 起指的就是这个，而不是宿主的全局默认模型。
 */
function sessionModelOf(ctx, sessionId) {
  try {
    const sessions = ctx.get("sessions");
    const session = sessions && typeof sessions.get === "function" ? sessions.get(sessionId) : null;
    if (!session) return null;
    const projections = ctx.get("sessionProjections");
    if (!projections || typeof projections.snapshot !== "function") return null;
    const snapshot = projections.snapshot(session);
    const selection = snapshot && snapshot.values ? snapshot.values.modelSelection : null;
    const last = selection && (selection.lastUsed || selection.current);
    if (!last || typeof last.provider !== "string" || typeof last.model !== "string") return null;
    if (!last.provider || !last.model) return null;
    return { provider: last.provider, model: last.model };
  } catch {
    return null;
  }
}

/** 从模型输出里抠出 JSON（容忍 ```json 围栏和前后废话）。 */

export function apply(ctx, config = {}) {
  /**
   * 群聊成员的本地读工具（read / glob / grep）注册成全局工具。
   *
   * 必须自己做：预设里 tool-fs 的那三个是 scoped 注册，而收口权限用的
   * tools.restrict({ allow }) 对所有层生效——会把 scoped 读工具一起挡掉，
   * 成员就读不了本地文件。全局工具才写得进 allow 清单。
   * 手写 definition，不依赖 @deepseek-ai/dsh-tools（link: 安装时解析不到宿主包）。
   * 注册失败只记录，绝不让插件加载失败。
   */
  /**
   * 工具注册结果。**必须可观测**——
   * 注册失败时插件照常起来（API 可用），但成员那边静默少一堆工具，
   * 只靠读代码根本查不出原因（实测踩过：重启后连 read/glob 都没了）。
   */
  const toolRegistration = {};

  const store = createStore();
  const { rooms, clientReports, persist: persistRooms, latestRoomFor } = store;
  const profileStore = createProfileStore();
  // 私有记忆：全局文件，按 profileId 归属（跨房间复用）
  const privateStore = createPrivateStore();
  // M3 共享记忆：工作区级，所有房间可召回
  const sharedStore = createSharedStore();
  const dreamStore = createDreamStore();
  // Dreaming（M1）：记忆维护独立于讨论任务，先出 diff，人批准后写回
  const dreams = createDreams({
    store,
    privateStore,
    sharedStore,
    dreams: dreamStore,
    getLlm: () => ctx.get("llm"),
    onSpend: (tokens) => dreamSettings.addSpend(tokens),
  });
  const dreamSettings = createDreamSettings();
  const dreamScheduler = createDreamScheduler({
    dreams,
    settings: dreamSettings,
    store,
    getLlm: () => ctx.get("llm"),
  });
  /** 房间响应带一个 pending 数，客户端用共享轮询顺便刷新「整理」徽章。 */
  const roomPayload = (room) => (room
    ? { ...room, dreamPending: dreams.pendingCount({ roomId: room.id }) }
    : null);
  // 桥接给 bridge 用：成员工具注册时需要语义检索服务（它在 bridge 之后才创建）
  let semanticRef = null;
  // 语义检索（v1.2）：gateway-staging 的 embedding + reranker。
  // 没有可用 key 或服务不通时自动降级到 v1.1 的确定性召回。
  const semantic = createSemantic({ ctx });
semanticRef = semantic;

/**
 * Memory Access 第 ④ 层的工具**不在这里注册**。
 *
 * 插件 ctx 的注册进入的是插件自己的作用域层，而 agent 只继承 root 全局 + 自己的作用域——
 * 插件作域是它的兄弟，继承不到（实测：插件侧 restrictableNames 有 59 个含我们的 8 个，
 * agent 侧 19 个一个都没有）。
 *
 * 真正的注册在 bridge.js 的 attachMemberTools()：拿到成员 agent 后，
 * 在它的 agent.ctx 上注册。宿主文档写明「restrict 只遮全局工具，
 * scoped registrations remain visible」，所以成员预设的只读白名单也挡不到它们。
 *
 * 这里只留诊断占位，真实结果写在 room.memberTools 上。
 */
toolRegistration.where = "member-agent-scope";
toolRegistration.seeAlso = "room.memberTools";

  // 惰性迁移（P1 第 1 步）：老房间的扁平 participant 补成 Membership。
  // 幂等——已有 snapshot/session 的不再变；只在真的改了才回写。
  let migratedRooms = 0;
  for (const room of rooms.values()) {
    if (ensureRoomIdentities(room, profileStore)) migratedRooms += 1;
  }
  if (migratedRooms > 0) {
    persistRooms();
    console.log("[muse-chat] 身份结构迁移完成：" + migratedRooms + " 个房间");
  }
  const turns = createTurns({ store });
  const { appendMessage, openTurn, taskOf } = turns;
  // semantic 在 bridge 之后创建：用 getter 延迟取，避免顺序耦合
  const bridge = createBridge({
    ctx,
    store,
    turns,
    getSemantic: () => semanticRef,
    getPrivateStore: () => privateStore,
  });
  const {
    ensureMemberSession,
    speakWithAgent,
    cancelTurn,
    cancelArchive,
    scheduleArchive,
    archiveMembers,
    sessionStats,
    cleanupSessions,
  } = bridge;
  const projection = createProjection({ store, privateStore, sharedStore });
  const finalize = createFinalize({ store, turns, privateStore });
  const { summarize } = finalize;
  const workspace = createWorkspace({ ctx });
  const { findWorkspaceFile, writeWorkspaceText } = workspace;
  const topics = createTopics({ store });
  const artifacts = createArtifacts({ store });
  const scheduler = createScheduler({ ctx, store, turns, bridge, projection, finalize, workspace, topics, semantic });
  const { runRoom, runAfterInterject, resolveRoute, resumePaused, runInterrupted, executePlan } = scheduler;

  /**
   * 确定性路由（只解析结构信号，不猜语义）：
   *   · 显式选择优先；
   *   · review 是房间级策略：评审房间默认 Review Debate，只有纯问候例外走 Social；
   *   · 其余按「寒暄 > 点名 > 讨论 > 多人 > Solo」分类。
   */
  const planForText = (room, text, mentionedIds = [], explicit = null) => {
    const withOrigin = (plan) => ({ ...plan, origin: text });
    // 一次解析：建房间首条消息与后续插话都走这里，判定不会出现两套
    const intent = parseMessageIntent({ raw: text, explicit, mentions: mentionedIds, room });
    if (explicit) return withOrigin(planFor(intent, room, text));
    if (room.style === "review") {
      // 评审房间是「房间级策略」：一律走讨论，不再为寒暄开特例
      return { kind: "debate", action: "analyze", targets: room.participants.slice(), reason: "review", origin: text, intent };
    }
    return withOrigin(planFor(intent, room, text));
  };









  /** 成员发一次言：构造上下文 → 工具循环 → 落消息。返回本轮 turn 记录。 */

  const routes = {
    "POST /muse-chat/api/client-report": async (req, res) => {
      const payload = await readBody(req);
      clientReports.push({
        at: new Date().toISOString(),
        event: payload && payload.event,
        detail: payload && payload.detail,
      });
      while (clientReports.length > 30) clientReports.shift();
      json(res, { ok: true });
    },

    "GET /muse-chat/api/client-report": (req, res) => json(res, { ok: true, reports: clientReports }),

    /**
     * 诊断：工具到底注册上了没有。
     *
     * 为什么需要：注册失败时插件照常起（API 可用），但成员那边静默少一堆工具。
     * 只有 HTTP 能一眼看到，比翻日志快。
     */
    "GET /muse-chat/api/diagnostics": (req, res) => {
      const tools = (() => {
        try { return ctx.get("tools"); } catch { return null; }
      })();

      /**
       * `tools.view(ctx).restrictableNames` 就是 member-restrict 计算白名单时用的那个集合。
       * 我们的工具必须出现在这里，否则 preset 的 restrict 会把它们过滤掉——
       * 这是「插件侧注册成功、成员侧看不到」的唯一分界线。
       */
      let restrictable = [];
      try {
        const view = tools && typeof tools.view === "function" ? tools.view(ctx) : null;
        const names = view && view.restrictableNames;
        if (names instanceof Set) restrictable = [...names];
        else if (Array.isArray(names)) restrictable = names;
      } catch { /* 拿不到就算了 */ }

      const ours = ["read", "glob", "grep", "muse_memory_search", "muse_memory_get",
        "muse_memory_get_source", "muse_room_history", "muse_message_get"];

      json(res, {
        ok: true,
        engineVersion: ENGINE_VERSION,
        toolsService: !!tools,
        toolServiceKeys: tools ? Object.keys(tools) : null,
        registration: toolRegistration,
        restrictableCount: restrictable.length,
        restrictableMuse: restrictable.filter((name) => String(name).indexOf("muse_") === 0),
        restrictableRead: restrictable.filter((name) => ["read", "glob", "grep"].includes(name)),
        missingFromRestrictable: ours.filter((name) => !restrictable.includes(name)),
        // agent 作域侧的白名单实况：能区分「没注册」和「被过滤」
        restrictReport: (() => {
          try {
            return memberRestrict.restrictReport;
          } catch {
            return null;
          }
        })(),
        /**
         * 证据链体检（0.162）。
         *
         * 以前 `auditEvidenceChain()` 只有测试在用——能力写出来了却没有调用点，
         * 和当初 `issueRegistryBrief` 零调用点导致四分支设计空转是同一类问题。
         * 现在挂到这里：`unassignedClaims` 是**合法**的未归属主张，
         * 真正要盯的是 `danglingIssue` / `danglingPosition` 这两个数。
         */
        evidenceChain: (() => {
          const summary = {
            rooms: 0,
            unassignedClaims: 0,
            legacyTopic: 0,
            danglingIssue: 0,
            danglingPosition: 0,
            badRooms: [],
          };
          for (const room of rooms.values()) {
            let audit;
            try {
              audit = auditEvidenceChain(room);
            } catch {
              continue;
            }
            summary.rooms += 1;
            summary.unassignedClaims += audit.unassignedClaims.length;
            summary.legacyTopic += audit.legacyTopic.length;
            summary.danglingIssue += audit.danglingIssue.length;
            summary.danglingPosition += audit.danglingPosition.length;
            if (!audit.ok) {
              summary.badRooms.push({
                roomId: room.id,
                danglingIssue: audit.danglingIssue.length,
                danglingPosition: audit.danglingPosition.length,
              });
            }
          }
          summary.badRooms = summary.badRooms.slice(0, 10);
          return summary;
        })(),
      });
    },

    /** 探针：看能不能通过 dsh-remote 读到远程工作区（SSH）里的文件。 */
    "GET /muse-chat/api/probe/remote": async (req, res) => {
      const steps = [];
      try {
        const dshRemote = ctx.get("dshRemote");
        steps.push({ step: "dshRemote", present: !!dshRemote, keys: dshRemote ? Object.keys(dshRemote) : null });
        const url = new URL(req.url ?? "/", "http://x");
        const sessionId = url.searchParams.get("sessionId");
        if (dshRemote && typeof dshRemote.resolveDirBinding === "function") {
          const entry = ctx.get("sessions")?.get(sessionId);
          const local = entry && entry.header ? entry.header.cwd : null;
          try {
            const binding = await dshRemote.resolveDirBinding({ sessionId, local });
            steps.push({
              step: "binding",
              keys: binding ? Object.keys(binding) : null,
              machine: binding && binding.machine ? String(binding.machine.name || binding.machine.id || binding.machine) : null,
              hasPool: !!(binding && binding.pool),
              poolKeys: binding && binding.pool ? Object.keys(binding.pool).slice(0, 20) : null,
              ws: binding && binding.ws ? Object.keys(binding.ws) : null,
              remoteRoot: binding && binding.ws ? (binding.ws.remotePath || binding.ws.root || null) : null,
            });
          } catch (error) {
            steps.push({ step: "binding", error: String((error && error.message) || error) });
          }
        }
        if (dshRemote && typeof dshRemote.readDir === "function") {
          try {
            const mirrors = await dshRemote.listWorkspaceMirrors();
            const list = Array.isArray(mirrors) ? mirrors : [];
            const entry = ctx.get("sessions")?.get(sessionId);
            const url2 = new URL(req.url ?? "/", "http://x");
            const local = url2.searchParams.get("cwd") || (entry && entry.header ? entry.header.cwd : null);
            const hit = list.find((item) => item && local && String(item.localMirror).toLowerCase() === String(local).toLowerCase());
            steps.push({
              step: "mirror",
              sessionCwd: local,
              registeredCwds: [...(() => { try { return (ctx.get("workspaceRegistry")?.list() || []).map((w) => w.path); } catch (error) { return []; } })()],
              mirrors: list.slice(0, 8).map((item) => ({ local: item.localMirror, remote: item.remotePath, machineId: item.machineId })),
              hit: hit ? { remotePath: hit.remotePath, machineId: hit.machineId } : null,
            });
            if (hit) {
              const listing = await dshRemote.readDir({ machineId: hit.machineId, path: hit.remotePath });
              steps.push({ step: "readDir", path: listing.path, count: listing.items.length, first: listing.items.slice(0, 12).map((item) => item.name + (item.type === "dir" ? "/" : "")) });
            }
          } catch (error) {
            steps.push({ step: "readDir", error: String((error && error.message) || error) });
          }
        }
      } catch (error) {
        steps.push({ step: "error", error: String((error && error.message) || error) });
      }
      json(res, { ok: true, steps });
    },

    "GET /muse-chat/api/rooms": (req, res) => json(res, {
      ok: true,
      rooms: [...rooms.values()].map((room) => roomPayload(room)),
    }),

    "POST /muse-chat/api/rooms": async (req, res) => {
      const payload = await readBody(req);
      if (payload === null) {
        json(res, { ok: false, error: { message: "请求体不是合法 JSON" } }, 400);
        return;
      }
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
      const topic = typeof payload.topic === "string" ? payload.topic.trim().slice(0, LIMITS.topicChars) : "";
      // 群聊名称（0.166）：用户在新建页填的，用于在多个房间之间辨认；空则回落到 topic
      const name = typeof payload.name === "string" ? payload.name.trim().slice(0, 60) : "";
      if (!sessionId) {
        json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "缺少 sessionId" } }, 400);
        return;
      }
      // 能力必须是注册过的 ID：自由文本会让「选人」重新变成字符串猜测
      if (Array.isArray(payload.participants)) {
        for (const item of payload.participants) {
          const list = Array.isArray(item?.capabilities) ? item.capabilities : [];
          const invalid = list.filter((id) => !isCapabilityId(String(id || "").trim().toLowerCase()));
          if (invalid.length > 0) {
            json(res, {
              ok: false,
              error: {
                code: "E_MUSE_CAPABILITY",
                message: `未注册的能力：${invalid.join("、")}（可用：${CAPABILITY_IDS.join(" / ")}）`,
              },
            }, 400);
            return;
          }
        }
      }
      // 话题可以留空：先建一个空房间，用户在里面说第一句，那句话就是话题。
      // “继承模型” = 用户当前会话正在用的模型（不是全局默认）。
      const sessionModel = sessionModelOf(ctx, sessionId);
      const participants = Array.isArray(payload.participants)
        ? payload.participants.slice(0, LIMITS.maxParticipants).map((item, index) => {
            let provider = typeof item?.provider === "string" ? item.provider.trim() : "";
            let model = typeof item?.model === "string" ? item.model.trim() : "";
            const inheritModel = item?.inheritModel === true || !provider || !model;
            if (inheritModel && sessionModel) {
              provider = sessionModel.provider;
              model = sessionModel.model;
            }
            const member = {
              id: `p${index + 1}`,
              name: typeof item?.name === "string" && item.name.trim() ? item.name.trim().slice(0, 24) : `角色${index + 1}`,
              role: typeof item?.role === "string" ? item.role : "implementer",
              model,
              provider,
              ...(inheritModel && sessionModel ? { modelSource: "session" } : {}),
              persona: typeof item?.persona === "string" ? item.persona.slice(0, LIMITS.personaChars) : "",
              // 本场职责指引：房间级，不进长期身份
              duty: typeof item?.duty === "string" ? item.duty.slice(0, LIMITS.dutyChars) : "",
              // 显式复用已有身份时带上 profileId，ensureMembership 会沿用它而不是新建
              ...(typeof item?.profileId === "string" && item.profileId.trim()
                ? { profileId: item.profileId.trim() }
                : {}),
              ...(item?.mode === "agent" || item?.mode === "chat" ? { mode: item.mode } : {}),
            };
            // 请求里显式给了能力就按声明的来（第 2 步起用于选人）
            if (Array.isArray(item?.capabilities) || Array.isArray(item?.limits) || typeof item?.identity === "string") {
              member.capabilities = Array.isArray(item?.capabilities) ? item.capabilities : undefined;
              member.limits = Array.isArray(item?.limits) ? item.limits : undefined;
              member.identity = typeof item?.identity === "string" ? item.identity : undefined;
            }
            ensureMembership(member, profileStore);
            return member;
          })
        : [];
      if (participants.length < LIMITS.minParticipants) {
        json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: `至少需要 ${LIMITS.minParticipants} 个角色` } }, 400);
        return;
      }

      const previous = latestRoomFor(sessionId);
      if (previous && previous.status === "running") {
        json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "这个会话已经有一场讨论在进行" } }, 409);
        return;
      }
      if (previous) {
        previous.superseded = true;
        cancelArchive(previous);
        void background(archiveMembers(previous), "archive previous room");
      }

      const room = {
        id: randomUUID(),
        sessionId,
        name: name || topic,
        topic,
        participants,
        mode: payload.mode === "独立回答" ? "independent" : "collaborative",
        style: payload.style === "review" ? "review" : "chat",
        taskMode: payload.taskMode !== false,
        depth: ["brief", "standard", "deep"].includes(payload.depth) ? payload.depth : "standard",
        status: topic ? "running" : "idle",
        maxTurns: (DEPTH_PLAN[payload.depth] || DEPTH_PLAN.standard).maxTurns,
        totalTurns: 0,
        turns: [],
        messages: [],
        conclusion: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      // 讨论的工作区根目录：优先会话所属工作区，其次会话 cwd，最后进程 cwd。
      let cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : null;
      if (!cwd) {
        try {
          const registry = ctx.get("workspaceRegistry");
          const workspaces = registry && typeof registry.list === "function" ? registry.list() : [];
          const owner = workspaces.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId));
          if (owner && owner.path) cwd = owner.path;
        } catch (error) { /* 忽略 */ }
      }
      if (!cwd) {
        try {
          const entry = ctx.get("sessions")?.get(sessionId);
          if (entry && entry.header && entry.header.cwd) cwd = entry.header.cwd;
        } catch (error) { /* 忽略 */ }
      }
      room.cwd = cwd || process.cwd();
      try {
        if (existsSync(join(room.cwd, ".dsh-remote-meta.json"))) room.remote = true;
      } catch (error) { /* 忽略 */ }
      if (payload.debug === true) { room.debugEnabled = true; room.debug = []; }
      rooms.set(room.id, room);
      persistRooms();

      if (topic) {
        try {
          const controller = ctx.get("sessionController");
          if (controller && typeof controller.rename === "function") {
            await controller.rename({ sessionId, title: `群聊 · ${topic}` });
          }
        } catch (error) {
          room.renameError = String((error && error.message) || error);
        }
        background(executePlan(room, planForText(room, topic, [], payload.explicit || null)), "opening discussion");
      }
      json(res, { ok: true, room }, 201);
    },

    "GET /muse-chat/api/session-model": async (req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const sessionId = (url.searchParams.get("sessionId") || "").trim();
      if (!sessionId) {
        json(res, { ok: false, error: { message: "缺少 sessionId" } }, 400);
        return;
      }
      const model = sessionModelOf(ctx, sessionId);
      if (!model) {
        json(res, { ok: true, model: null });
        return;
      }
      let name = model.model;
      try {
        const llm = ctx.get("llm");
        if (llm) {
          const list = normalizeModels(await llm.listModels(model.provider));
          const hit = list.find((item) => item.id === model.model);
          if (hit) name = hit.name;
        }
      } catch { /* 名称只影响展示，失败用 id */ }
      json(res, { ok: true, model: { ...model, name } });
    },

    "POST /muse-chat/api/dreams": async (req, res) => {
      const payload = await readBody(req);
      if (!payload || typeof payload !== "object") {
        json(res, { ok: false, error: { code: "E_MUSE_DREAM_BODY", message: "请求体不是合法 JSON" } }, 400);
        return;
      }
      try {
        const run = dreams.start({
          scope: ["profile", "shared"].includes(payload.scope) ? payload.scope : "room",
          roomId: payload.roomId,
          profileId: payload.profileId,
          trigger: "manual",
        });
        json(res, { ok: true, run }, 202);
      } catch (error) {
        json(res, {
          ok: false,
          error: { code: (error && error.code) || "E_MUSE_DREAM", message: String((error && error.message) || error) },
        }, (error && error.status) || 400);
      }
    },

    "GET /muse-chat/api/dreams": (req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      json(res, {
        ok: true,
        runs: dreams.list({
          roomId: url.searchParams.get("roomId") || null,
          profileId: url.searchParams.get("profileId") || null,
          scope: url.searchParams.get("scope") || null,
        }),
      });
    },

    "GET /muse-chat/api/shared-memory": (req, res) => {
      json(res, { ok: true, memories: sharedStore.list() });
    },

    "GET /muse-chat/api/dream-settings": (req, res) => {
      json(res, { ok: true, settings: dreamSettings.get() });
    },

    "POST /muse-chat/api/dream-settings": async (req, res) => {
      const payload = await readBody(req);
      if (!payload || typeof payload !== "object") {
        json(res, { ok: false, error: { code: "E_MUSE_DREAM_SETTINGS", message: "请求体不是合法 JSON" } }, 400);
        return;
      }
      try {
        const settings = dreamSettings.set({
          ...(Object.prototype.hasOwnProperty.call(payload, "auto") ? { auto: payload.auto } : {}),
          ...(Object.prototype.hasOwnProperty.call(payload, "intervalMs") ? { intervalMs: payload.intervalMs } : {}),
          ...(Object.prototype.hasOwnProperty.call(payload, "dailyBudgetTokens")
            ? { dailyBudgetTokens: payload.dailyBudgetTokens } : {}),
        });
        // 改完立刻唤醒一次调度器：打开自动/换间隔不用等 30 分钟
        dreamScheduler.wake();
        json(res, { ok: true, settings });
      } catch (error) {
        json(res, {
          ok: false,
          error: { code: (error && error.code) || "E_MUSE_DREAM_SETTINGS", message: String((error && error.message) || error) },
        }, (error && error.status) || 400);
      }
    },

    "GET /muse-chat/api/models": async (req, res) => {
      const llm = ctx.get("llm");
      if (!llm) {
        json(res, { ok: false, error: { code: "E_MUSE_NO_LLM", message: "宿主没有 llm 服务" } }, 503);
        return;
      }
      try {
        const providers = (llm.listProviders?.() ?? []).map((provider) => ({
          id: String(provider.id ?? provider.name),
          name: String(provider.name ?? provider.id),
        }));
        const result = [];
        for (const provider of providers) {
          let models = [];
          try {
            models = normalizeModels(await llm.listModels(provider.id));
          } catch {
            models = [];
          }
          result.push({ ...provider, models });
        }
        json(res, { ok: true, providers: result });
      } catch (error) {
        json(res, { ok: false, error: { message: String((error && error.message) || error) } }, 500);
      }
    },

    "GET /muse-chat": (req, res) => text(res, UI_HTML),
    "GET /muse-chat/": (req, res) => text(res, UI_HTML),
  };

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const method = req.method ?? "GET";
      const key = `${method} ${pathname}`;
      if (routes[key]) {
        await routes[key](req, res);
        return;
      }

      if (pathname === "/muse-chat/api/sessions" && method === "GET") {
        json(res, { ok: true, ...sessionStats(rooms, { detail: url.searchParams.get("detail") === "1" }) });
        return;
      }
      if (pathname === "/muse-chat/api/sessions/cleanup" && method === "POST") {
        const payload = (await readBody(req)) || {};
        const result = await cleanupSessions(rooms, {
          dryRun: payload.dryRun !== false,
          olderThanMs: Number(payload.olderThanMs) >= 0 ? Number(payload.olderThanMs) : undefined,
        });
        json(res, { ok: true, ...result });
        return;
      }

      const artifactPost = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/artifact$/i.exec(pathname);
      if (artifactPost && method === "POST") {
        const room = rooms.get(artifactPost[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        const payload = (await readBody(req)) || {};
        const artifact = artifacts.generate(room, { topicId: payload.topicId || null });
        if (!artifact) {
          json(res, { ok: false, error: { message: "这段还没有可导出的讨论" } }, 409);
          return;
        }
        json(res, { ok: true, artifact }, 201);
        return;
      }
      const artifactExport = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/artifact\/([^/]+)\/export$/i.exec(pathname);
      if (artifactExport && method === "POST") {
        const room = rooms.get(artifactExport[1]);
        const artifact = room ? artifacts.find(room, decodeURIComponent(artifactExport[2])) : null;
        if (!artifact) {
          json(res, { ok: false, error: { message: "快照不存在" } }, 404);
          return;
        }
        const topicIndex = Array.isArray(room.topics) ? room.topics.indexOf(room.topics.find((item) => item.id === artifact.topicId)) + 1 : 1;
        const slug = String(room.topics.find((item) => item.id === artifact.topicId)?.origin || "topic")
          .replace(/[\\/:*?"<>|\s]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 24) || `topic-${topicIndex}`;
        let written = null;
        try {
          for (let attempt = 1; attempt <= 50; attempt += 1) {
            const name = attempt === 1 ? `${slug}-v${artifact.version}.md` : `${slug}-v${artifact.version}-${attempt}.md`;
            try {
              const result = await writeWorkspaceText(room, `docs/muse-artifacts/${name}`, artifact.markdown);
              written = { ...result, relative: `docs/muse-artifacts/${name}` };
              break;
            } catch (error) {
              if (error && error.code === "FILE_EXISTS") continue;
              throw error;
            }
          }
        } catch (error) {
          json(res, { ok: false, error: { code: (error && error.code) || "EXPORT_FAILED", message: String((error && error.message) || error) } }, 500);
          return;
        }
        if (!written) {
          json(res, { ok: false, error: { message: "同名文件太多，换一个标题再试" } }, 409);
          return;
        }
        json(res, { ok: true, ...written });
        return;
      }
      const artifactGet = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/artifact\/([^/]+)$/i.exec(pathname);
      if (artifactGet && method === "GET") {
        const room = rooms.get(artifactGet[1]);
        const artifact = room ? artifacts.find(room, decodeURIComponent(artifactGet[2])) : null;
        if (!artifact) {
          json(res, { ok: false, error: { message: "快照不存在" } }, 404);
          return;
        }
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="muse-artifact-${artifact.id}.md"`,
        });
        res.end(artifact.markdown);
        return;
      }

      /** 房间图片：成员用的是 durable ref，客户端用它渲染缩略图。 */
      const roomAttachment = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/attachments\/([^/]+)$/i.exec(pathname);
      if (roomAttachment && method === "GET") {
        const room = rooms.get(roomAttachment[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        const wanted = decodeURIComponent(roomAttachment[2]);
        let ref = null;
        for (const message of Array.isArray(room.messages) ? room.messages : []) {
          const hit = (Array.isArray(message.images) ? message.images : [])
            .find((item) => item && String(item.attachmentId) === wanted);
          if (hit) { ref = hit; break; }
        }
        if (!ref) {
          json(res, { ok: false, error: { message: "图片不存在" } }, 404);
          return;
        }
        const attachments = ctx.get("attachments");
        if (!attachments || typeof attachments.readImage !== "function") {
          json(res, { ok: false, error: { message: "宿主没有 attachments 服务" } }, 503);
          return;
        }
        try {
          const stored = await attachments.readImage(ref);
          binary(res, ref.mediaType, stored.data);
        } catch (error) {
          json(res, { ok: false, error: { message: "图片读取失败" } }, 404);
        }
        return;
      }

      const roomById = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})$/i.exec(pathname);
      if (roomById) {
        const room = rooms.get(roomById[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        json(res, { ok: true, room: roomPayload(room) });
        return;
      }

      const roomBySession = /^\/muse-chat\/api\/rooms\/by-session\/([^/]+)$/.exec(pathname);
      if (roomBySession) {
        const room = latestRoomFor(decodeURIComponent(roomBySession[1]));
        json(res, { ok: true, room: roomPayload(room) });
        return;
      }

      /**
       * 「本次请求」的范围：从最后一条用户消息开始。
       * origin 用本次请求的原文，不是建房时的标题——
       * 否则第二轮的结论会把第一轮的话题当成「本次请求」写进去。
       */
      const summarizeScopeOf = (room) => {
        const messages = Array.isArray(room.messages) ? room.messages : [];
        const lastUserIndex = messages.reduce(
          (acc, message, index) => (message && message.memberId === "you" ? index : acc),
          -1,
        );
        const lastUser = [...messages].reverse().find((message) => message && message.memberId === "you");
        return {
          from: lastUserIndex >= 0 ? lastUserIndex : 0,
          origin: (lastUser && lastUser.text) || room.topic,
        };
      };

      // 结论卡改为按需生成：solo / panel / mention 不再自动出卡
      const finalizeMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/finalize$/i.exec(pathname);
      if (finalizeMatch && method === "POST") {
        const room = rooms.get(finalizeMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "房间不存在" } }, 404);
          return;
        }
        if (room.status === "running" || room.activeRun) {
          json(res, { ok: false, error: { code: "E_MUSE_RUNNING", message: "房间这一轮还没结束，稍后再整理" } }, 409);
          return;
        }
        try {
          const llm = ctx.get("llm");
          if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
          const result = await summarize(room, llm, summarizeScopeOf(room));
          persistRooms();
          // 三个任务各自的状态一起返回：界面上不再只有一句「生成失败」
          json(res, { ok: true, conclusion: room.conclusion || null, jobs: result || jobSummary(room) });
        } catch (error) {
          json(res, { ok: false, error: { code: "E_MUSE_FINALIZE", message: String((error && error.message) || error) } }, 500);
        }
        return;
      }

      /**
       * 给一条**未归属**的主张补关联到真实议题（0.162）。
       *
       * 未归属是合法状态（`issueId: null` + `issueLinkStatus: "unassigned"`），
       * 但它没有 Position、也不参与议题级判定。确认了"它回答的是哪个问题"之后用这个补。
       * 原样保留 claimId / claimedBy / quote / 来源，只补锚点。
       */
      /* ── 提议：成员提，人批准，插件执行 ────────────────────────────
       * 成员侧只有 muse_propose（只写 room.proposals）；执行只发生在这里，
       * 而且必须满足：仍待批 → 仍合法 → 目标在工作区内 → 文件没被改过。
       */
      const proposalsMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/proposals$/i.exec(pathname);
      if (proposalsMatch && method === "GET") {
        const room = rooms.get(proposalsMatch[1]);
        if (!room) { json(res, { ok: false, error: { message: "房间不存在" } }, 404); return; }
        const list = Array.isArray(room.proposals) ? room.proposals : [];
        // 待批准的提议带上 diff：批准的人要看的是"哪几行会变"，不是"改了个文件"
        const withDiff = list.map((item) => {
          if (!item || item.status !== "pending") return item;
          try {
            const target = resolve(String(room.cwd || process.cwd()), item.path);
            const before = existsSync(target) ? readFileSync(target, "utf8") : null;
            const diff = before === null ? newFileDiff(item.content) : lineDiff(before, item.content);
            const currentHash = before === null ? null : hashOf(before);
            const recorded = item.beforeHash === undefined ? null : item.beforeHash;
            return {
              ...item,
              diff: { ...diff, summary: summarizeDiff(diff) },
              // 提议之后文件被改过：批准会被 409 拒绝，界面上先说清楚
              stale: currentHash !== recorded,
            };
          } catch (error) {
            return item;
          }
        });
        json(res, {
          ok: true,
          pending: pendingOf(room).length,
          proposals: withDiff,
        });
        return;
      }

      const proposalAct = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/proposals\/([^/]+)\/(approve|reject)$/i.exec(pathname);
      if (proposalAct && method === "POST") {
        const room = rooms.get(proposalAct[1]);
        if (!room) { json(res, { ok: false, error: { message: "房间不存在" } }, 404); return; }
        const at = new Date().toISOString();
        const payload = (await readBody(req)) || {};
        if (proposalAct[3] === "reject") {
          const result = rejectProposal(room, proposalAct[2], { at, reason: payload.reason || "" });
          if (!result.ok) { json(res, { ok: false, error: { message: result.error } }, 400); return; }
          store.persist();
          json(res, { ok: true, proposal: result.proposal });
          return;
        }
        const item = proposalById(room, proposalAct[2]);
        if (!item) { json(res, { ok: false, error: { message: "提议不存在" } }, 404); return; }
        if (item.status !== "pending") {
          json(res, { ok: false, error: { message: `这条提议已经是 ${item.status}` } }, 409);
          return;
        }
        const veto = vetoOf(item);
        if (veto) { json(res, { ok: false, error: { message: veto } }, 400); return; }

        if (item.kind === "exec") {
          if (!execEnabled()) {
            json(res, { ok: false, error: { message: "受限命令执行未启用（MUSE_EXEC 未打开）" } }, 403);
            return;
          }
          const execOutcome = await runExec({ ctx, room, proposal: item });
          // 输出必须留在提议上：响应只返回一次，刷新页面就没了
          item.result = storedExecResult(execOutcome);
          recordAction(room, {
            proposalId: item.id,
            kind: "exec",
            command: execOutcome.command,
            at,
            ok: Boolean(execOutcome.ok),
            stage: execOutcome.stage || "run",
            exitCode: execOutcome.exitCode == null ? null : execOutcome.exitCode,
            timedOut: Boolean(execOutcome.timedOut),
            durationMs: execOutcome.durationMs || 0,
            enforcement: execOutcome.enforcement || null,
            reason: execOutcome.reason || null,
          });
          recordActionMemory({
            room,
            proposal: item,
            outcome: {
              ok: Boolean(execOutcome.ok),
              reason: execOutcome.reason,
              exitCode: execOutcome.exitCode,
              durationMs: execOutcome.durationMs,
            },
            at,
          });
          if (execOutcome.ok) {
            item.status = "applied";
            item.appliedAt = at;
            approveProposal(room, item.id, { at, by: "user" });
            item.status = "applied";
          } else {
            item.status = "failed";
            item.failedAt = at;
            item.failReason = execOutcome.reason;
          }
          store.persist();
          json(res, {
            ok: Boolean(execOutcome.ok),
            stage: execOutcome.stage || "run",
            command: execOutcome.command,
            exitCode: execOutcome.exitCode,
            timedOut: Boolean(execOutcome.timedOut),
            durationMs: execOutcome.durationMs || 0,
            stdout: execOutcome.stdout || "",
            stderr: execOutcome.stderr || "",
            truncated: Boolean(execOutcome.truncated),
            enforcement: execOutcome.enforcement || null,
            proposal: item,
            ...(execOutcome.ok ? {} : { error: { message: execOutcome.reason || "执行失败" } }),
          }, execOutcome.ok ? 200 : 409);
          return;
        }
        const base = resolve(String(room.cwd || process.cwd()));
        const target = resolve(base, item.path);
        if (target !== base && !target.startsWith(base + sep)) {
          json(res, { ok: false, error: { message: "目标不在房间工作区内" } }, 400);
          return;
        }
        const before = existsSync(target) ? readFileSync(target, "utf8") : null;
        const currentHash = before === null ? null : hashOf(before);
        if (currentHash !== item.beforeHash) {
          json(res, { ok: false, error: { message: "文件在提议之后被改过，请重新提议" }, stale: true }, 409);
          return;
        }
        // 优先交给执行者会话（E2）；宿主给不了执行者时退回直接写盘（E1 行为）
        const outcome = await runProposal({ ctx, room, proposal: item });
        let strategy = "executor";
        if (!outcome.ok && outcome.fallback) {
          try {
            writeFileSync(target, item.content, "utf8");
            strategy = "direct";
          } catch (error) {
            json(res, { ok: false, error: { message: `写入失败：${(error && error.message) || error}` } }, 500);
            return;
          }
        } else if (!outcome.ok) {
          item.status = "failed";
          item.failedAt = at;
          item.failReason = outcome.reason;
          item.executorSessionId = outcome.sessionId || null;
          recordAction(room, {
            proposalId: item.id,
            path: item.path,
            at,
            strategy,
            ok: false,
            reason: outcome.reason,
            rolledBack: Boolean(outcome.rolledBack),
          });
          // 失败 → lesson：让下次讨论知道这条路走不通，以及为什么
          recordActionMemory({
            room,
            proposal: item,
            outcome: { ok: false, reason: outcome.reason, rolledBack: Boolean(outcome.rolledBack) },
            at,
          });
          store.persist();
          json(res, {
            ok: false,
            error: { message: outcome.reason || "执行失败" },
            rolledBack: Boolean(outcome.rolledBack),
          }, 409);
          return;
        }
        approveProposal(room, item.id, { at, by: "user" });
        item.status = "applied";
        item.appliedAt = at;
        item.executorSessionId = outcome.sessionId || null;
        recordAction(room, {
          proposalId: item.id,
          path: item.path,
          at,
          strategy,
          created: before === null,
          beforeBytes: before === null ? 0 : before.length,
          afterBytes: item.content.length,
          beforeHash: item.beforeHash,
          afterHash: item.contentHash,
        });
        // 执行结果回灌记忆：成功 → fact。闭环靠这一步。
        const actionMemory = recordActionMemory({
          room, proposal: item, outcome: { ok: true, strategy }, at,
        });
        item.memoryId = actionMemory ? actionMemory.id : null;
        store.persist();
        json(res, { ok: true, proposal: item, created: before === null, strategy });
        return;
      }

      const linkIssueMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/memories\/([^/]+)\/link-issue$/i.exec(pathname);
      if (linkIssueMatch && method === "POST") {
        const room = rooms.get(linkIssueMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "房间不存在" } }, 404);
          return;
        }
        const body = await readBody(req);
        const issueId = String((body && body.issueId) || "").trim();
        if (!issueId) {
          json(res, { ok: false, error: { code: "E_MUSE_BAD_BODY", message: "需要 issueId" } }, 400);
          return;
        }
        let memoryId = linkIssueMatch[2];
        try {
          memoryId = decodeURIComponent(memoryId);
        } catch { /* 保持原样 */ }
        const linked = linkClaimToIssue(room, memoryId, issueId);
        if (!linked.ok) {
          const notFound = linked.reason === "memory-not-found" || linked.reason === "issue-not-found";
          json(res, {
            ok: false,
            error: { code: "E_MUSE_LINK", message: linked.reason },
          }, notFound ? 404 : 400);
          return;
        }
        persistRooms();
        json(res, {
          ok: true,
          duplicate: Boolean(linked.duplicate),
          memoryId: linked.memory.id,
          issueId: linked.memory.issueId,
          positionId: linked.positionId || null,
        });
        return;
      }

      // 单任务重试：结论成功、记忆失败时，只重跑记忆，不动已经写好的结论
      const retryMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/retry$/i.exec(pathname);
      if (retryMatch && method === "POST") {
        const room = rooms.get(retryMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "房间不存在" } }, 404);
          return;
        }
        if (room.status === "running" || room.activeRun) {
          json(res, { ok: false, error: { code: "E_MUSE_RUNNING", message: "房间这一轮还没结束" } }, 409);
          return;
        }
        const body = (await readBody(req)) || {};
        const which = String((body && body.job) || "").trim();
        if (!["conclusion", "memory", "relation"].includes(which)) {
          json(res, {
            ok: false,
            error: { code: "E_MUSE_JOB", message: "job 必须是 conclusion / memory / relation" },
          }, 400);
          return;
        }
        const current = jobSummary(room).jobs[which];
        if (current && current.status === "succeeded") {
          json(res, { ok: false, error: { code: "E_MUSE_JOB_DONE", message: `${current.label}已经成功，无需重试` } }, 409);
          return;
        }
        try {
          const llm = ctx.get("llm");
          if (!llm || typeof llm.stream !== "function") throw new Error("宿主没有 llm 服务");
          const result = await summarize(room, llm, summarizeScopeOf(room), { only: which });
          persistRooms();
          json(res, { ok: true, conclusion: room.conclusion || null, jobs: result || jobSummary(room) });
        } catch (error) {
          json(res, { ok: false, error: { code: "E_MUSE_RETRY", message: String((error && error.message) || error) } }, 500);
        }
        return;
      }
      // 可复用的 Agent Profile：建房时直接挑现有身份，不必每次重写人设
      const profilesMatch = /^\/muse-chat\/api\/profiles$/i.exec(pathname);
      if (profilesMatch && method === "GET") {
        const list = (typeof profileStore.list === "function" ? profileStore.list() : [])
          .map((profile) => ({
            id: profile.id,
            name: profile.name || "",
            role: profile.role || "",
            identity: profile.identity || "",
            capabilities: Array.isArray(profile.capabilities) ? [...profile.capabilities] : [],
            limits: Array.isArray(profile.limits) ? [...profile.limits] : [],
            persona: profile.persona || "",
            provider: profile.provider || "",
            model: profile.model || "",
            version: profile.version || 1,
            // 这个身份出现在多少个房间里：让用户知道它是「长期存在」的
            rooms: new Set(
              [...rooms.values()]
                .filter((room) => (room.participants || []).some((member) => member && member.profileId === profile.id))
                .map((room) => room.id),
            ).size,
          }));
        json(res, { ok: true, profiles: list });
        return;
      }

      // 身份配置导出：只带配置，不带 Session / 运行态 / 凭据
      const templateMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/templates$/i.exec(pathname);
      if (templateMatch && method === "GET") {
        const room = rooms.get(templateMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "房间不存在" } }, 404);
          return;
        }
        const profiles = (room.participants || []).map((member) => {
          const snap = member.snapshot || {};
          return {
            name: snap.name ?? member.name ?? "",
            role: snap.role ?? member.role ?? "",
            identity: snap.identity ?? "",
            capabilities: Array.isArray(snap.capabilities) ? [...snap.capabilities] : [],
            limits: Array.isArray(snap.limits) ? [...snap.limits] : [],
            persona: snap.persona ?? member.persona ?? "",
            provider: snap.provider ?? member.provider ?? "",
            model: snap.model ?? member.model ?? "",
          };
        });
        json(res, {
          ok: true,
          template: { schemaVersion: 1, exportedAt: new Date().toISOString(), profiles },
        });
        return;
      }

      // 改成员身份配置：Profile 版本 +1；影响人格/模型的改动标 dirty，下一轮重建会话
      const memberMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/members\/([A-Za-z0-9_-]+)$/i.exec(pathname);
      if (memberMatch && method === "PATCH") {
        const room = rooms.get(memberMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { code: "E_MUSE_ROOM", message: "房间不存在" } }, 404);
          return;
        }
        const member = (room.participants || []).find((item) => item.id === memberMatch[2]);
        if (!member) {
          json(res, { ok: false, error: { code: "E_MUSE_MEMBER", message: "成员不存在" } }, 404);
          return;
        }
        if (!member.profileId) {
          json(res, { ok: false, error: { code: "E_MUSE_PROFILE", message: "这个成员还没有身份配置，等下一次加载完成迁移" } }, 409);
          return;
        }
        const payload = (await readBody(req)) || {};
        if (Array.isArray(payload.capabilities)) {
          const invalid = payload.capabilities.filter((id) => !isCapabilityId(String(id || "").trim().toLowerCase()));
          if (invalid.length > 0) {
            json(res, {
              ok: false,
              error: {
                code: "E_MUSE_CAPABILITY",
                message: `未注册的能力：${invalid.join("、")}（可用：${CAPABILITY_IDS.join(" / ")}）`,
              },
            }, 400);
            return;
          }
        }
        const fields = ["name", "role", "identity", "capabilities", "limits", "persona", "provider", "model"];
        const patch = {};
        for (const key of fields) if (key in payload) patch[key] = payload[key];
        if (Object.keys(patch).length === 0) {
          json(res, { ok: false, error: { code: "E_MUSE_PROFILE", message: "没有可改的字段" } }, 400);
          return;
        }
        const { profile } = profileStore.upsert({ id: member.profileId, ...patch });
        member.snapshot = snapshotOf(profile);
        member.profileVersion = profile.version;
        // 老字段同步：调度与路由目前仍读它们
        if (patch.name !== undefined) member.name = profile.name;
        if (patch.role !== undefined) member.role = profile.role;
        if (patch.persona !== undefined) member.persona = profile.persona;
        if (patch.provider !== undefined) member.provider = profile.provider;
        if (patch.model !== undefined) member.model = profile.model;
        // 名字/头像不影响会话；其余改了就得换会话
        const rebuild = ["role", "identity", "persona", "capabilities", "provider", "model"].some(
          (key) => key in patch,
        );
        if (rebuild) markDirty(member, "profile-changed");
        persistRooms();
        json(res, { ok: true, member, rebuild });
        return;
      }

      const interjectMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/interject$/i.exec(pathname);
      if (interjectMatch && method === "POST") {
        const room = rooms.get(interjectMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        if (room.status === "running") {
          json(res, { ok: false, error: { message: "讨论进行中，等成员说完再插话" } }, 409);
          return;
        }
        if ((room.totalTurns || 0) >= ROOM_TURN_BUDGET) {
          json(res, { ok: false, error: { message: `这场讨论已经用满 ${ROOM_TURN_BUDGET} 条发言上限，请重新开一场` } }, 409);
          return;
        }
        // 图片会以 base64 放进 JSON：4 张 5MB 的图 ≈ 27MB，默认 64KB 上限不够
        const payload = await readBody(req, 48 * 1024 * 1024);
        const text = payload && typeof payload.text === "string" ? payload.text.trim().slice(0, LIMITS.topicChars) : "";
        /**
         * 图片：最多 4 张，先交给宿主 attachments 落盘。
         * 成员轮次里要用 durable ref（ImageBlock），不能把 base64 塞进提示词。
         */
        const rawImages = payload && Array.isArray(payload.images) ? payload.images.slice(0, 4) : [];
        const imageParts = [];
        for (const item of rawImages) {
          const mediaType = item && typeof item.mediaType === "string" ? item.mediaType : "";
          const data = item && typeof item.data === "string" ? item.data : "";
          if (!/^image\/(png|jpeg|webp|gif)$/i.test(mediaType) || !data) {
            json(res, { ok: false, error: { message: "图片格式不支持（只收 PNG/JPEG/WebP/GIF）" } }, 400);
            return;
          }
          const name = item && typeof item.name === "string" ? item.name.slice(0, 80) : undefined;
          imageParts.push({ type: "image", mediaType, data, ...(name ? { name } : {}) });
        }
        let images = [];
        if (imageParts.length > 0) {
          const attachments = ctx.get("attachments");
          if (!attachments || typeof attachments.admitPromptContent !== "function") {
            json(res, { ok: false, error: { message: "宿主没有 attachments 服务，收不了图片" } }, 503);
            return;
          }
          try {
            const admitted = await attachments.admitPromptContent(imageParts);
            images = admitted
              .filter((part) => part && part.type === "image" && part.attachment)
              .map((part) => part.attachment);
          } catch (error) {
            json(res, { ok: false, error: { message: String((error && error.message) || error) } }, 400);
            return;
          }
        }
        if (!text && images.length === 0) {
          json(res, { ok: false, error: { message: "插话内容不能为空" } }, 400);
          return;
        }
        // 纯图片消息：路由/话题需要一个可读文本；界面仍然只显示图片
        const routeText = text || "（用户发来一张图片）";
        // 结构化 mention 优先（UI 芯片）；老客户端没有该字段时回退正文解析
        const mentioned = Array.isArray(payload && payload.mentions)
          ? payload.mentions.map((id) => room.participants.find((member) => member.id === id)).filter(Boolean)
          : [];
        // 房间里还没有任何成员发言 ⇒ 这是第一句，它决定话题，并触发完整开场
        const firstSay = !room.topic
          || !(room.messages || []).some((message) => message.memberId
            && message.memberId !== "you" && message.memberId !== "system");
        const record = appendMessage(room, {
          memberId: "you", name: "你", role: "user", text,
          ...(images.length > 0 ? { images } : {}),
        });
        // 每条用户消息的图片只投递给每个成员一次（见 scheduler.speakOnce）
        room.lastRequestImages = images.length > 0 ? { requestId: record.requestId, images } : null;
        room.awaitingUser = false;
        if (room.stopReason === "awaiting_user" || room.stopReason === "paused") room.stopReason = null;
        room.pausedByUser = false;
        room.stopped = false;
        room.status = "running";
        if (firstSay) room.topic = routeText.slice(0, LIMITS.topicChars);
        room.updatedAt = new Date().toISOString();
        persistRooms();
        const mentionedIds = mentioned.map((member) => member.id);
        /**
         * 统一路由（v1.32）：L0 确定性 → L1 语义 → 程序校验。
         *
         * 这一步必须在**分流之前**——以前路由藏在 runAfterInterject 里，
         * 而只有 debate 房间会走到那里，普通群里说「大家深入讨论一下」
         * 连判定都不会发生（首句更是被 planForText 的正则直接决定）。
         */
        const route = await resolveRoute(room, routeText, mentioned, payload.explicit || null);
        room.lastRoute = {
          at: new Date().toISOString(),
          ...route,
          text: routeText.slice(0, 60),
          entered: true,
          source: firstSay ? "interject-first" : "interject",
        };
        if (firstSay) {
          try {
            const controller = ctx.get("sessionController");
            if (controller && typeof controller.rename === "function") {
              void controller.rename({ sessionId: room.sessionId, title: `群聊 · ${room.topic.slice(0, 24)}` })
                .catch(() => {});
            }
          } catch (error) { /* 改名失败不影响讨论 */ }
          const plan = planForText(room, routeText, mentionedIds, payload.explicit || null);
          // 路由是权威：判定为 topic 就必须走完整开场队列，不能被正则改回 solo
          if (route.executionType === EXECUTION.topic) plan.kind = "debate";
          plan.route = route;
          background(executePlan(room, plan), "interject discussion");
        } else if (
          route.executionType === EXECUTION.topic
          || route.recipientScope !== SCOPE.auto
          || room.debateOpen
          || room.planKind === "debate"
        ) {
          // 讨论已经开着，或这次判定要全员/多人/持续协作：只让相关的人接
          background(runAfterInterject(room, routeText, mentioned, route), "route interject");
        } else {
          // 单答/多人/寒暄房间：这是新的一次请求，重新分类
          background(executePlan(room, planForText(room, routeText, mentionedIds, payload.explicit || null)), "classify discussion");
        }
        json(res, { ok: true, room }, 202);
        return;
      }

      const quoteMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/quote$/i.exec(pathname);
      if (quoteMatch) {
        const room = rooms.get(quoteMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        const file = url.searchParams.get("file") || "";
        const lineNo = Math.max(1, Number(url.searchParams.get("line")) || 1);
        const found = await findWorkspaceFile(room, file);
        if (!found) {
          json(res, { ok: false, error: { message: `找不到文件：${file}` } }, 404);
          return;
        }
        const lines = String(found.text).split("\n");
        const from = Math.max(1, lineNo - 3);
        const to = Math.min(lines.length, lineNo + 3);
        const slice = [];
        for (let index = from; index <= to; index += 1) {
          slice.push({ n: index, text: lines[index - 1] ?? "" });
        }
        json(res, {
          ok: true,
          path: found.path,
          remote: !!found.remote,
          total: lines.length,
          line: Math.min(lineNo, lines.length),
          lines: slice,
        });
        return;
      }

      const resumeMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/resume$/i.exec(pathname);
      if (resumeMatch && method === "POST") {
        const room = rooms.get(resumeMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        // 暂停是异步收尾（等当前 turn 被取消）：这时点继续不能 409，要接上
        if (room.pausedByUser) {
          if (room.activeRun || room.status === "running") {
            room.resumeAfterPause = true;
            room.updatedAt = new Date().toISOString();
            persistRooms();
            json(res, { ok: true, resumed: "pending", room }, 202);
            return;
          }
          background(resumePaused(room), "resume room");
          json(res, { ok: true, resumed: 1, room }, 202);
          return;
        }
        if (room.status === "running" || room.activeRun) {
          json(res, { ok: false, error: { message: "讨论还在进行" } }, 409);
          return;
        }
        if (room.status === "paused") {
          background(resumePaused(room), "resume room");
          json(res, { ok: true, resumed: (room.pendingQueue || []).length || 1, room }, 202);
          return;
        }
        const interrupted = (Array.isArray(room.tasks) ? room.tasks : [])
          .filter((task) => task && (task.status === "interrupted" || task.status === "queued")).length;
        if (interrupted === 0) {
          json(res, { ok: true, resumed: 0, room });
          return;
        }
        background(runInterrupted(room), "resume interrupted room");
        json(res, { ok: true, resumed: interrupted, room }, 202);
        return;
      }

      const stopMatch = /^\/muse-chat\/api\/rooms\/([0-9a-f-]{8,})\/stop$/i.exec(pathname);
      if (stopMatch && method === "POST") {
        const room = rooms.get(stopMatch[1]);
        if (!room) {
          json(res, { ok: false, error: { message: "房间不存在" } }, 404);
          return;
        }
        if (room.status !== "running" && !room.activeRun) {
          json(res, { ok: false, error: { message: "讨论没在进行" } }, 409);
          return;
        }
        room.stopped = true;
        room.pausedByUser = true;
        // 真中断：不等当前成员把工具调用跑完，直接取消它这一轮（队列保留）
        cancelTurn(room);
        room.updatedAt = new Date().toISOString();
        persistRooms();
        json(res, { ok: true, room });
        return;
      }

      const dreamGet = /^\/muse-chat\/api\/dreams\/([0-9a-z-]{8,})$/i.exec(pathname);
      if (dreamGet && method === "GET") {
        const run = dreams.get(dreamGet[1]);
        if (!run) {
          json(res, { ok: false, error: { code: "E_MUSE_DREAM_NOT_FOUND", message: "整理记录不存在" } }, 404);
          return;
        }
        json(res, { ok: true, run });
        return;
      }

      const dreamApply = /^\/muse-chat\/api\/dreams\/([0-9a-z-]{8,})\/apply$/i.exec(pathname);
      if (dreamApply && method === "POST") {
        const payload = (await readBody(req)) || {};
        try {
          const result = dreams.apply(dreamApply[1], Array.isArray(payload.ops) ? payload.ops : null);
          json(res, { ok: true, ...result });
        } catch (error) {
          json(res, {
            ok: false,
            error: { code: (error && error.code) || "E_MUSE_DREAM", message: String((error && error.message) || error) },
          }, (error && error.status) || 500);
        }
        return;
      }

      const dreamReject = /^\/muse-chat\/api\/dreams\/([0-9a-z-]{8,})\/reject$/i.exec(pathname);
      if (dreamReject && method === "POST") {
        const payload = (await readBody(req)) || {};
        try {
          const result = dreams.reject(dreamReject[1], Array.isArray(payload.ops) ? payload.ops : null);
          json(res, { ok: true, ...result });
        } catch (error) {
          json(res, {
            ok: false,
            error: { code: (error && error.code) || "E_MUSE_DREAM", message: String((error && error.message) || error) },
          }, (error && error.status) || 500);
        }
        return;
      }

      const dreamCancel = /^\/muse-chat\/api\/dreams\/([0-9a-z-]{8,})\/cancel$/i.exec(pathname);
      if (dreamCancel && method === "POST") {
        try {
          const run = dreams.cancel(dreamCancel[1]);
          json(res, { ok: true, run });
        } catch (error) {
          json(res, {
            ok: false,
            error: { code: (error && error.code) || "E_MUSE_DREAM", message: String((error && error.message) || error) },
          }, (error && error.status) || 500);
        }
        return;
      }

      const dreamRollback = /^\/muse-chat\/api\/dreams\/([0-9a-z-]{8,})\/rollback$/i.exec(pathname);
      if (dreamRollback && method === "POST") {
        const payload = (await readBody(req)) || {};
        try {
          const result = dreams.rollback(dreamRollback[1], Array.isArray(payload.ops) ? payload.ops : null);
          json(res, { ok: true, ...result });
        } catch (error) {
          json(res, {
            ok: false,
            error: { code: (error && error.code) || "E_MUSE_DREAM", message: String((error && error.message) || error) },
          }, (error && error.status) || 500);
        }
        return;
      }

      json(res, { ok: false, error: { message: `未知路由：${key}` } }, 404);
    } catch (error) {
      // 响应可能已经开始（流式中断/连接关闭），这时再 json 会二次抛错；
      // 整个 handler 是 async 的，二次抛错会变成 unhandledRejection。
      try {
        if (res.headersSent) res.end();
        else json(res, { ok: false, error: { message: String((error && error.message) || error) } }, 500);
      } catch { /* 连接已断，什么都不做 */ }
    }
  };

  const dispose = ctx.webServer.register({
    kind: "prefix",
    path: ROUTE_PREFIX,
    handler,
  });

  const cleanup = () => {
    dreamScheduler.stop();
    bridge.shutdown();
  };

  ctx.effect?.(() => () => {
    dispose?.();
    cleanup();
  }, "dsh-plugin-muse-chat: routes");

  ctx.effect?.(() => {
    dreamScheduler.start();
    return () => dreamScheduler.stop();
  }, "dsh-plugin-muse-chat: dream scheduler");

  const systemPrompt = ctx.get("systemPrompt");
  if (systemPrompt?.section) {
    ctx.effect?.(
      () =>
        systemPrompt.section({
          name: "plugin:muse-chat",
          order: 215,
          text:
            "Muse 群聊：新建会话时点「群聊」可以拉 2-5 个角色就一个话题讨论，" +
            "讨论内容在会话的「讨论」页签里查看。",
        }),
      "dsh-plugin-muse-chat: prompt section",
    );
  }

  return dispose;
}

export { LIMITS, inject };
