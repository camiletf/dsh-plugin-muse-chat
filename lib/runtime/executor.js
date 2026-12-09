/**
 * 执行层：把一条**已批准**的提议交给执行者会话去做，然后核对结果。
 *
 * 为什么不直接 writeFileSync（E1 的做法）：
 *   直接写盘意味着"批准"= "插件替成员动手"，成员仍然没有执行能力，
 *   而我们的目标是让**成员参与的流程**落到执行上。执行者会话是那条通道。
 *
 * 核心约束（和 DSH 的限制对齐）：
 *   · preset 是静态的，**无法**"这次只给它一个写操作"——所以收口靠三件事：
 *       ① 指令里只有一条结构化动作
 *       ② 执行前记快照，执行后**逐字节比对**
 *       ③ 不一致 → 回滚 + 记为 failed
 *   · 一次一命：每次执行建新会话，不复用上下文（否则它会"顺手"多做一件事）
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { eventsOf } from "./util.js";
import { restoreWorkspace, snapshotWorkspace } from "./workspace-guard.js";

/** 执行者预设（见 cordis.patch.yml）。 */
export const EXECUTOR_PRESET = "muse-executor";

/** 一条指令，只描述一个动作：不给模型发挥空间。 */
export function instructionOf(proposal) {
  return [
    "只做一件事，不要做任何额外操作。",
    "目标文件：" + proposal.path + "（相对当前工作区）",
    "把它的完整内容替换为 <content> 之间的文本，一个字都不要改。",
    "不要读取其他文件，不要修改其他文件，不要加注释、不要格式化、不要解释。",
    "<content>",
    proposal.content,
    "</content>",
  ].join("\n");
}

/** 把提议的路径解析成绝对路径；越界返回 null。 */
export function resolveTarget(cwd, relativePath) {
  const raw = String(relativePath || "");
  if (!raw) return null;
  // 绝对路径一律不认：POSIX 的 /x 与 Windows 的 C:\x 都要拦，
  // 否则同一条提议在 Linux 上会被当成相对文件名悄悄放过去
  if (isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw)) return null;
  const base = resolve(String(cwd || process.cwd()));
  const target = resolve(base, raw);
  if (target !== base && !target.startsWith(base + sep)) return null;
  return target;
}

/** 执行期间等待：优先看文件是否已经写对，其次看这一轮是否结束。 */
async function waitFor({ sessions, sessionId, before, target, untilMs }) {
  const started = Date.now();
  while (Date.now() - started < untilMs) {
    const fresh = before === -1 ? [] : (eventsOf(sessions.get(sessionId)) || []).slice(before);
    const end = fresh.find((event) => event && event.type === "turn/end");
    if (end) {
      const reason = end.data && end.data.reason;
      return { ended: true, reason: reason || null };
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  return { ended: false, reason: null };
}

/**
 * 跑一条提议。
 *
 * 返回 { ok, strategy, sessionId, reason, rolledBack }：
 *   ok=false + fallback=true 表示宿主给不了执行者会话，调用方可以退回直接写盘。
 */
export async function runProposal({ ctx, room, proposal, waitMs = 180_000, guard = true }) {
  const target = resolveTarget(room && room.cwd, proposal && proposal.path);
  if (!target) return { ok: false, reason: "目标不在房间工作区内" };

  const controller = ctx.get("sessionController");
  const sessions = ctx.get("sessions");
  if (!controller || typeof controller.create !== "function") {
    return { ok: false, fallback: true, reason: "宿主没有 sessionController" };
  }

  const before = existsSync(target) ? readFileSync(target, "utf8") : null;
  /**
   * 执行者带着 write/edit 工具，能写工作区里任何路径——
   * 指令说"不要动别的"只是请求。这里拍快照，执行后比对，
   * 目标之外的任何改动都回滚（见下方 restoreWorkspace）。
   */
  const snapshot = guard ? snapshotWorkspace(room.cwd) : null;

  let sessionId = null;
  try {
    const created = await controller.create({ cwd: room.cwd, agentPreset: EXECUTOR_PRESET });
    sessionId = created && created.sessionId ? created.sessionId : String(created || "");
    const found = await controller.resolveAgent(sessionId);
    const agent = found && found.agent ? found.agent : found;
    if (!agent || typeof agent.followup !== "function") {
      return { ok: false, fallback: true, reason: "执行者会话没有可用的 agent" };
    }
    const offset = (eventsOf(sessions.get(sessionId)) || []).length;
    await agent.followup({
      id: sessionId,
      role: "user",
      content: [{ type: "text", text: instructionOf(proposal) }],
      source: { kind: "user" },
    });
    await waitFor({ sessions, sessionId, before: offset, target, untilMs: waitMs });

    const actual = existsSync(target) ? readFileSync(target, "utf8") : null;

    /** 把目标文件恢复到执行前（越界时连目标一起撤：同一次执行既然越界了，整次作废）。 */
    const rollbackTarget = () => {
      try {
        if (before === null) {
          if (existsSync(target)) { unlinkSync(target); return true; }
          return false;
        }
        if (actual !== before) { writeFileSync(target, before, "utf8"); return true; }
        return false;
      } catch (error) {
        return "failed:" + String((error && error.message) || error);
      }
    };
    const rollbackFailed = (value) => typeof value === "string" && value.startsWith("failed:");

    // 守卫：目标之外只要被动过，整次作废
    let unexpected = null;
    if (snapshot) {
      const guard = restoreWorkspace(room.cwd, snapshot, { keep: [proposal.path] });
      const touched = guard.restored.length + guard.removed.length + guard.failed.length;
      if (touched > 0) {
        unexpected = {
          restored: guard.restored,
          removed: guard.removed,
          failed: guard.failed,
        };
      }
    }

    if (unexpected) {
      const targetReverted = rollbackTarget();
      const names = [
        ...unexpected.restored, ...unexpected.removed, ...unexpected.failed.map((item) => item.rel),
      ].slice(0, 5);
      return {
        ok: false,
        strategy: "executor",
        sessionId,
        reason: "执行者改动了批准范围之外的文件：" + names.join("、")
          + (rollbackFailed(targetReverted) ? "（且目标文件回滚失败）" : "（已全部回滚）"),
        rolledBack: true,
        unexpected,
      };
    }

    if (actual === proposal.content) {
      return { ok: true, strategy: "executor", sessionId, wrote: true };
    }

    // 不一致：回滚到执行前，然后如实报告
    const rolledBackValue = rollbackTarget();
    if (rollbackFailed(rolledBackValue)) {
      return { ok: false, strategy: "executor", sessionId, reason: "执行结果不一致，且回滚失败：" + String(rolledBackValue).replace("failed:", "") };
    }
    return {
      ok: false,
      strategy: "executor",
      sessionId,
      reason: actual === null ? "执行者没有写出文件" : "写入内容与批准的内容不一致",
      rolledBack: Boolean(rolledBackValue),
    };
  } catch (error) {
    return { ok: false, strategy: "executor", sessionId, fallback: true, reason: String((error && error.message) || error) };
  }
}
