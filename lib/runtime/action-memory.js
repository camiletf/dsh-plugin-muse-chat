/**
 * 执行结果 → 记忆。
 *
 * 没有这一层，执行完就断了：下一次讨论不知道"上次那个改动到底跑通了没有"。
 * 有了它，「讨论 → 提议 → 执行 → 经验」才闭环。
 *
 * 两类结果对应两种记忆：
 *   成功 → fact（这条改动已经存在于工作区）
 *   失败 → lesson（这条路走不通，原因是什么）
 *
 * 走的是现有的 normalizeItem / applyItem 管线，不另开一套——
 * 所以它会自然地出现在议题面板、审计和关系图里。
 */
import { applyItem, normalizeItem } from "./memory.js";

/** 由执行结果生成记忆条目（纯函数，不写房间）。 */
export function memoryOfAction({ room, proposal, outcome, at }) {
  if (!room || !proposal) return null;
  const ok = Boolean(outcome && outcome.ok);
  const isExec = proposal.kind === "exec";
  const path = isExec
    ? [proposal.executable || "", ...(Array.isArray(proposal.args) ? proposal.args : [])].filter(Boolean).join(" ")
    : String(proposal.path || "");
  const strategy = (outcome && outcome.strategy) || "executor";
  const reason = (outcome && outcome.reason) || "未知原因";
  const rolledBack = Boolean(outcome && outcome.rolledBack);

  const title = isExec
    ? (ok ? `已执行 ${path}` : `命令 ${path} 失败`)
    : (ok ? `已修改 ${path}` : `修改 ${path} 失败`);
  const exit = outcome && outcome.exitCode != null ? `（退出码 ${outcome.exitCode}）` : "";
  const content = ok
    ? (isExec
      ? `${proposal.proposedBy || "成员"} 提议的命令已执行${exit}，用时 ${Math.round((outcome && outcome.durationMs) || 0)}ms。`
        + `理由：${proposal.rationale || "（未写）"}`
      : `${proposal.proposedBy || "成员"} 提议的改动已写入 ${path}（${strategy}，${proposal.contentChars || 0} 字）。`
        + `理由：${proposal.rationale || "（未写）"}`)
    : `${isExec ? "命令" : "提议修改"} ${path} 没有完成：${reason}`
      + (rolledBack ? "（已回滚，文件保持原样）" : "");

  const item = normalizeItem({
    kind: ok ? "fact" : "lesson",
    title,
    content,
    // 执行结果是系统事实，不是谁的原话；留空比编一句假引文诚实
    quote: "",
    claimedBy: "DUEL",
    tags: ok ? ["执行", "已应用"] : ["执行", "失败"],
    issueId: proposal.issueId || undefined,
  }, {
    roomId: room.id,
    seq: (Array.isArray(room.memories) ? room.memories.length : 0) + 1,
    at,
  });
  return item;
}

/**
 * 写入房间。同一条提议只写一条记忆——
 * 重复批准、重试都不该让记忆里堆出多条同义条目。
 */
export function recordActionMemory({ room, proposal, outcome, at }) {
  if (!room || !proposal) return null;
  const memories = Array.isArray(room.memories) ? room.memories : [];
  const already = memories.find((item) => item && item.proposalId === proposal.id);
  if (already) return already;
  const item = memoryOfAction({ room, proposal, outcome, at });
  if (!item) return null;
  item.proposalId = proposal.id;
  applyItem(room, item, at);
  return item;
}
