/**
 * 提议（Proposal）：成员能"提"，不能"做"。
 *
 * 为什么需要这一层：成员是只读 agent，遇到"这里得改一下"只能说出来；
 * 说出来之后没有任何东西接住它。提议是那句"该改"的结构化载体——
 * 成员写进房间队列，人批准后由插件执行。
 *
 * 这一层的铁律：
 *   · 提议**永不**直接触碰工作区，它只写 room.proposals
 *   · 否决由程序判定，不采信模型自评的风险等级
 *   · 一条提议只做一件事（一个文件），复合动作拆开逐条审
 */
import { createHash } from "node:crypto";
import { validateExec } from "./exec-policy.js";

/** 队列上限：房间可能长期运行，不能无限堆积。 */
export const PROPOSAL_LIMITS = {
  queueMax: 50,
  contentChars: 200_000,
  pathChars: 300,
  rationaleChars: 500,
};

/** 允许被提议的越界前缀：这些目录/文件一律 L5，没有批准入口。 */
const FORBIDDEN_PREFIXES = [".git", ".dsh", "node_modules", ".ssh", ".env"];

/** 内容指纹：批准时用它确认"批准的就是现在这份内容"。 */
export function hashOf(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 16);
}

/** 把任意输入收敛成一条结构化的提议草稿（不判定，只整形）。 */
export function normalizeProposal(input, { member = null, at = new Date().toISOString() } = {}) {
  const raw = input && typeof input === "object" ? input : {};
  const content = typeof raw.content === "string" ? raw.content : "";
  const kind = String(raw.kind || "write").trim();
  const executable = typeof raw.executable === "string" ? raw.executable.trim().slice(0, 120) : "";
  const args = Array.isArray(raw.args) ? raw.args.map((item) => String(item)).slice(0, 32) : [];
  // exec 的指纹 = 可执行文件 + 参数，绑定"批准的到底是哪条命令"
  const commandHash = hashOf(JSON.stringify([executable, ...args]));
  return {
    id: String(raw.id || "").trim() || null,
    kind,
    path: typeof raw.path === "string" ? raw.path.trim().slice(0, PROPOSAL_LIMITS.pathChars) : "",
    content,
    contentChars: content.length,
    contentHash: kind === "exec" ? commandHash : hashOf(content),
    executable,
    args,
    cwd: typeof raw.cwd === "string" ? raw.cwd.trim().slice(0, PROPOSAL_LIMITS.pathChars) : "",
    timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : 120000,
    rationale: typeof raw.rationale === "string" ? raw.rationale.trim().slice(0, PROPOSAL_LIMITS.rationaleChars) : "",
    evidence: Array.isArray(raw.evidence) ? raw.evidence.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 8) : [],
    issueId: typeof raw.issueId === "string" && raw.issueId.trim() ? raw.issueId.trim() : null,
    proposedBy: member && member.name ? member.name : (typeof raw.proposedBy === "string" ? raw.proposedBy : ""),
    status: "pending",
    at,
  };
}

/**
 * 危险判定。返回否决理由，null 表示放行。
 *
 * 这里刻意**不看模型自评**：模型说 L1 不算数，路径和内容才是事实。
 */
export function vetoOf(proposal) {
  if (!proposal || typeof proposal !== "object") return "空的提议";
  if (!proposal.rationale) return "缺少理由：提议必须说明为什么改";
  if (proposal.kind === "exec") {
    // 命令策略在 exec-policy 里：白名单、子命令、危险参数、控制字符
    const check = validateExec({
      executable: proposal.executable,
      args: proposal.args,
      cwd: proposal.cwd,
    });
    if (!check.ok) return check.reason;
    return null;
  }
  if (proposal.kind !== "write") return `暂不支持 kind=${proposal.kind}`;
  if (!proposal.path) return "缺少目标文件路径";
  const path = proposal.path;
  if (path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path)) return "只接受相对路径";
  const segments = path.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => segment === "..")) return "路径不能包含 ..";
  const lower = segments.join("/").toLowerCase();
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (lower === prefix || lower.startsWith(prefix + "/")) return `不允许改动 ${prefix}`;
  }
  // 任意层级出现这些名字也拦：src/.env.local、packages/x/.git/config 一样危险
  const dangerous = lower.split("/").find((segment) =>
    segment === ".git" || segment === ".ssh" || segment === "node_modules"
    || segment === ".env" || segment.startsWith(".env."));
  if (dangerous) return `不允许改动 ${dangerous}`;
  if (proposal.contentChars > PROPOSAL_LIMITS.contentChars) {
    return `内容太大（${proposal.contentChars} 字，上限 ${PROPOSAL_LIMITS.contentChars}）`;
  }
  return null;
}

/**
 * 风险等级。程序算，不采信模型。
 *
 * L1 新建  L2 修改  L5 越界（veto 已经拦掉，留在这里是为了自解释）
 */
export function riskOf(proposal, { exists = false } = {}) {
  if (vetoOf(proposal)) return "L5";
  // 命令执行单独一级：写文件错了能回滚，命令错了可能回不来了
  if (proposal.kind === "exec") return "L4";
  return exists ? "L2" : "L1";
}

/** 队列里是否已有同一条（同路径 + 同内容指纹）：重复提议不该占两格。 */
export function sameProposal(a, b) {
  return Boolean(a && b && a.kind === b.kind && a.path === b.path && a.contentHash === b.contentHash);
}

/** 追加一条提议。返回 { ok, proposal, duplicate }。 */
export function addProposal(room, proposal) {
  if (!room) return { ok: false, error: "房间不存在" };
  if (!Array.isArray(room.proposals)) room.proposals = [];
  const veto = vetoOf(proposal);
  if (veto) return { ok: false, error: veto };
  const existing = room.proposals.find((item) => item && item.status === "pending" && sameProposal(item, proposal));
  if (existing) return { ok: true, duplicate: true, proposal: existing };
  if (room.proposals.length >= PROPOSAL_LIMITS.queueMax) {
    return { ok: false, error: `提议队列已满（${PROPOSAL_LIMITS.queueMax} 条），先处理后清一清` };
  }
  // status 必须有默认值：直接构造的提议（不是走 normalizeProposal 的）否则会变成
  // 「已经是 undefined」，既批不了也拒不了
  const next = { ...proposal, id: proposal.id || `prop-${room.proposals.length + 1}`, status: proposal.status || "pending" };
  room.proposals.push(next);
  return { ok: true, proposal: next, duplicate: false };
}

/** 待批准的提议（按队列顺序）。 */
export function pendingOf(room) {
  const list = Array.isArray(room && room.proposals) ? room.proposals : [];
  return list.filter((item) => item && item.status === "pending");
}

/** 按 id 找一条。 */
export function proposalById(room, proposalId) {
  const list = Array.isArray(room && room.proposals) ? room.proposals : [];
  return list.find((item) => item && item.id === proposalId) || null;
}

/** 标记批准。只改状态，写盘由调用方做（保持这一层无 IO）。 */
export function approveProposal(room, proposalId, { at = new Date().toISOString(), by = "user" } = {}) {
  const item = proposalById(room, proposalId);
  if (!item) return { ok: false, error: "提议不存在" };
  if (item.status !== "pending") return { ok: false, error: `这条提议已经是 ${item.status || "未知状态"}` };
  item.status = "approved";
  item.approvedBy = by;
  item.approvedAt = at;
  return { ok: true, proposal: item };
}

/** 标记拒绝。 */
export function rejectProposal(room, proposalId, { at = new Date().toISOString(), by = "user", reason = "" } = {}) {
  const item = proposalById(room, proposalId);
  if (!item) return { ok: false, error: "提议不存在" };
  if (item.status !== "pending") return { ok: false, error: `这条提议已经是 ${item.status || "未知状态"}` };
  item.status = "rejected";
  item.rejectedBy = by;
  item.rejectedAt = at;
  item.rejectReason = String(reason || "").slice(0, 200);
  return { ok: true, proposal: item };
}

/** 记账：一次执行的前后快照。 */
export function recordAction(room, action) {
  if (!room) return null;
  if (!Array.isArray(room.actions)) room.actions = [];
  room.actions.push(action);
  if (room.actions.length > 200) room.actions.splice(0, room.actions.length - 200);
  return action;
}
