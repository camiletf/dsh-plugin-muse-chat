/**
 * Muse 群聊 · Agent Identity（P1 第 1 步）
 *
 * 只做三件事：
 *   1. 把老的 participant（扁平字段）补成 Membership（profileId + 快照 + 会话归属）；
 *   2. 提供「这个成员具备哪些能力」的唯一读法；
 *   3. 提供 dirty 标记（配置变了但会话还没换）。
 *
 * 第 1 步刻意不改行为：老字段（name/role/persona/…）全部保留，调度与路由继续读它们。
 * 等数据模型稳定后再切读取路径。
 */

import { ROLE_CAPABILITY, CAPABILITY } from "./contracts.js";
import { snapshotOf } from "./profiles.js";

/** 从「立场/角色」字符串推导能力（兼容老数据；新配置直接声明 capabilities）。 */
export function roleCapabilities(role) {
  const text = String(role || "");
  const out = [];
  for (const [key, capability] of Object.entries(ROLE_CAPABILITY)) {
    if (text.includes(key) && !out.includes(capability)) out.push(capability);
  }
  return out.length > 0 ? out : [CAPABILITY.generalist];
}

/** 同名但配置不同 → 视为另一个人，不复用。 */
/**
 * 判定「是不是同一个长期身份」。
 *
 * 只比真正长期的特征。**房间级的东西一律不参与**：
 *   · role（本场分工）——同一个 Agent 这次当提出者、下次当挑战者，不该被拆成两个身份；
 *   · provider / model——本房间可以覆盖，覆盖了也不该另起一个身份；
 *   · 由 role 推导出来的 capabilities——那是分工的副作用，不是身份。
 *
 * 没声明的字段视为「不关心」：调用方只传它确实想约束的东西。
 * 这条修的是一个真实缺陷：同名的两个人，只因为本场分工不同就复制出了第二个 Profile。
 */
function sameIdentity(profile, input) {
  if (!profile) return false;
  const pick = (value) => (Array.isArray(value) ? value.join(",") : String(value || "").trim());
  const declared = (value) => {
    if (value === undefined || value === null) return false;
    if (Array.isArray(value)) return true;
    return String(value).trim() !== "";
  };
  for (const key of ["identity", "persona", "limits"]) {
    if (!declared(input[key])) continue; // 没声明就不管
    if (pick(profile[key]) !== pick(input[key])) return false;
  }
  if (Array.isArray(input.capabilities)) {
    if (pick(profile.capabilities) !== pick(input.capabilities)) return false;
  }
  return true;
}

/**
 * 幂等：已有 snapshot + session 就原样返回。
 * 迁移/建房时优先复用「同名且同配置」的 Profile；配置不同则新建一个。
 */
export function ensureMembership(participant, profileStore) {
  if (!participant || typeof participant !== "object") return participant;
  if (participant.snapshot && participant.session && participant.profileId) return participant;

  const name = String(participant.name || "").trim();
  // 显式声明的能力才参与身份判定；没声明时按分工推导，但那是「新建时的初值」，不是身份特征
  const declaredCapabilities = Array.isArray(participant.capabilities) ? participant.capabilities : null;
  const forMatch = {
    identity: typeof participant.identity === "string" ? participant.identity : undefined,
    persona: participant.persona,
    limits: Array.isArray(participant.limits) ? participant.limits : undefined,
    capabilities: declaredCapabilities || undefined,
  };
  const seed = {
    role: participant.role,
    identity: typeof participant.identity === "string" ? participant.identity : "",
    capabilities: declaredCapabilities || roleCapabilities(participant.role),
    limits: Array.isArray(participant.limits) ? participant.limits : [],
    persona: participant.persona,
    provider: participant.provider,
    model: participant.model,
  };
  // 显式指定 profileId 时优先沿用那个长期身份：
  // 这样建房只是在「借用」已有 Agent，不会因为改名或换分工就复制出一个新身份。
  const explicit = participant.profileId
    ? profileStore.get(String(participant.profileId))
    : null;
  const existing = explicit || profileStore.findByName(name);
  let profile = explicit || (sameIdentity(existing, forMatch) ? existing : null);
  if (!profile) {
    const { profile: created } = profileStore.upsert({ name, ...seed });
    profile = created;
  }
  // 临时入参不留在 membership 顶层，避免与快照重复
  delete participant.capabilities;
  delete participant.limits;
  delete participant.identity;

  participant.profileId = profile.id;
  participant.profileVersion = profile.version;
  participant.snapshot = snapshotOf(profile);
  participant.session = {
    ...(participant.sessionId ? { sessionId: participant.sessionId } : {}),
    state: participant.sessionId ? "ready" : "none",
    syncState: "clean",
    ...(participant.modelApplied ? { modelApplied: participant.modelApplied } : {}),
    ...(participant.modelWarning ? { modelWarning: participant.modelWarning } : {}),
  };
  return participant;
}

/** 房间加载时惰性迁移；返回是否发生了改动（用于决定要不要回写）。 */
export function ensureRoomIdentities(room, profileStore) {
  if (!room || !Array.isArray(room.participants)) return false;
  let changed = false;
  for (const participant of room.participants) {
    const before = JSON.stringify(participant);
    ensureMembership(participant, profileStore);
    if (JSON.stringify(participant) !== before) changed = true;
  }
  return changed;
}

/** 能力读法：显式声明优先，其次按 role 推导，最后 generalist。 */
export function capabilitiesOf(participant) {
  const declared = participant && participant.snapshot && participant.snapshot.capabilities;
  if (Array.isArray(declared) && declared.length > 0) return [...declared];
  const role =
    (participant && participant.snapshot && participant.snapshot.role) ||
    (participant && participant.role) ||
    "";
  return roleCapabilities(role);
}

/**
 * 配置变了但会话没换：标记 dirty，下一轮再重建。
 * 同时写顶层的 dirty/dirtyReason —— bridge 已经有这套判断，保持一致，不引入第二套语义。
 */
export function markDirty(participant, reason) {
  const session = participant && participant.session;
  if (!session || session.state === "none") return;
  const why = String(reason || "profile-changed");
  session.syncState = "dirty";
  session.dirtyReason = why;
  session.dirtyAt = new Date().toISOString();
  participant.dirty = true;
  participant.dirtyReason = why;
  participant.dirtyAt = session.dirtyAt;
}

/** 会话已按最新配置重建：清 dirty（两套字段一起清）。 */
export function markClean(participant) {
  const session = participant && participant.session;
  if (session) {
    session.syncState = "clean";
    delete session.dirtyReason;
    delete session.dirtyAt;
  }
  participant.dirty = false;
  participant.dirtyReason = null;
  participant.dirtyAt = null;
}
