/**
 * 0.164.1 真机验收回放（确定性）
 *
 * 用**生产同一条链路**（planIssues → 候选映射 → normalizeItem → applyItem）
 * 回放 0.164 实测到的错误输出，验证否决、放行、降级、unassigned 落库。
 *
 *   node scripts/accept-1641.mjs
 *
 * 退出码：0 全过 / 1 有失败项。
 */

import { planIssues } from "../lib/runtime/issues.js";
import { normalizeItem, applyItem, auditEvidenceChain, MEMORY_STATUS } from "../lib/runtime/memory.js";
import { vetoSameMatch } from "../lib/runtime/issue-veto.js";

const AT = "2026-12-02T00:00:00.000Z";
const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok, detail });

const roomWith = (question, issueId = "iss-1") => ({
  issueRegistry: [{ issueId, question, aliases: [] }],
  memories: [],
  memoryEvents: [],
  positionRegistry: [],
  positionSeq: 0,
});

/**
 * 生产 recordMemories 的候选重映射（finalize.js 里那 6 行）：
 * hit.issueId 为 null 时，候选落成未归属。
 */
function remapCandidate(plan, candidate) {
  const hit = plan.mappings.find((entry) => entry.declaredId === candidate.issueId);
  if (!hit) return candidate;
  candidate.issueIdOriginal = candidate.issueId;
  candidate.issueId = hit.issueId || null;
  if (!hit.issueId) candidate.issueLinkStatus = "unassigned";
  return candidate;
}

function storeClaim(room, candidate, text) {
  const item = normalizeItem({
    kind: "claim",
    title: candidate.title,
    content: candidate.content,
    claimedBy: "架构师",
    quote: text,
    issueId: candidate.issueId,
    issueLinkStatus: candidate.issueLinkStatus,
    tags: ["验收"],
  }, { roomId: room.id || "room-acc", at: AT, seq: room.memories.length + 1, sourceRefs: ["m1"] });
  item.sourceMessageIds = ["m1"];
  applyItem(room, item, AT);
  return item;
}

// ─────────────────── ②③ rs37 / rs38：原始错误输出必须被拦下 ───────────────────
{
  const cases = [
    { id: "rs37", incoming: "这个问题怎么处理", target: "单次检索的业务条数上限定多少" },
    { id: "rs38", incoming: "要不要现在就定", target: "缓存层该选进程内缓存还是 Redis 集中式缓存" },
  ];
  for (const item of cases) {
    const room = roomWith(item.target);
    // 0.164 实测的模型输出：relation = same_issue
    const plan = planIssues(room, [
      { id: "新议题", question: item.incoming, relation: "same_issue", matches: "iss-1" },
    ], AT);
    const merged = room.issueRegistry.length === 1 && plan.mappings[0].issueId === "iss-1";
    check(`②③ ${item.id} 不被错误合并`, !merged && room.issueRegistry.length === 1,
      `节点数 ${room.issueRegistry.length}，映射 ${JSON.stringify(plan.mappings[0].issueId)}`);
    check(`②③ ${item.id} 判定为 drop`, plan.droppedIds.length === 1 && plan.mappings[0].issueId === null,
      JSON.stringify(plan.droppedIds[0] || null));
  }
}

// ─────────────────── ④ rs10：低重叠合法匹配必须放行 ───────────────────
{
  const room = roomWith("缓存层该选进程内缓存还是 Redis 集中式缓存");
  const plan = planIssues(room, [
    { id: "缓存选型", question: "缓存选哪个", relation: "same_issue", matches: "iss-1" },
  ], AT);
  check("④ rs10 低重叠仍然合并", room.issueRegistry.length === 1 && plan.mappings[0].issueId === "iss-1",
    `节点数 ${room.issueRegistry.length}`);
  check("④ rs10 未记否决", room.issueRegistry[0].mergeVetoed === undefined);
}

// ─────────────────── ⑤ drop 后 Claim 落库且 issueId=null ───────────────────
{
  const room = roomWith("单次检索的业务条数上限定多少");
  room.id = "room-acc";
  const plan = planIssues(room, [
    { id: "新议题", question: "这个问题怎么处理", relation: "same_issue", matches: "iss-1" },
  ], AT);
  const candidate = remapCandidate(plan, {
    issueId: "新议题", title: "先确认约束条件再定上限", content: "要先确认约束条件，再定上限",
  });
  const item = storeClaim(room, candidate, "先确认约束条件再定");
  check("⑤ Claim 正常落库", room.memories.some((entry) => entry.id === item.id), `记忆 ${room.memories.length} 条`);
  check("⑤ issueId = null", item.issueId === null, String(item.issueId));
  check("⑤ 标记 unassigned", item.issueLinkStatus === "unassigned", String(item.issueLinkStatus));
  check("⑤ 没有产生 Position", !item.positionId && room.positionRegistry.length === 0);
  const audit = auditEvidenceChain(room);
  check("⑤ 体检不把它算成悬空", audit.ok && audit.danglingIssue.length === 0 && audit.unassignedClaims.length === 1,
    JSON.stringify({ ok: audit.ok, dangling: audit.danglingIssue.length, unassigned: audit.unassignedClaims.length }));
}

// ─────────────────── ⑥ downgrade：建独立 Issue 并保存 mergeVetoed ───────────────────
{
  const room = roomWith("单次检索的业务条数上限定多少");
  const plan = planIssues(room, [
    { id: "超时", question: "请求超时时间设多少", relation: "same_issue", matches: "iss-1" },
  ], AT);
  const created = room.issueRegistry[1];
  check("⑥ 降级创建独立 Issue", room.issueRegistry.length === 2 && plan.mappings[0].issueId === created.issueId,
    `节点数 ${room.issueRegistry.length}`);
  check("⑥ 保存 mergeVetoed", Boolean(created && created.mergeVetoed && created.mergeVetoed.reason === "anchor-mismatch"),
    JSON.stringify(created && created.mergeVetoed));
  check("⑥ mergeVetoed 不混进 judgment", created && (!created.judgment || created.judgment.mergeVetoed === undefined));
}

// ─────────────────── ⑦ related_issue 不受影响 ───────────────────
{
  const room = roomWith("单次检索的业务条数上限定多少");
  const plan = planIssues(room, [
    { id: "深翻页", question: "要不要现在就定", relation: "related_issue", matches: "iss-1" },
  ], AT);
  const created = room.issueRegistry[1];
  check("⑦ related_issue 照建节点并关联", room.issueRegistry.length === 2 && created.relatedTo === "iss-1",
    `relatedTo=${created && created.relatedTo}`);
  check("⑦ related_issue 不过否决", created.mergeVetoed === undefined && plan.droppedIds.length === 0);
}

// ─────────────────── ⑨ auditEvidenceChain 能发现真悬空 ───────────────────
{
  const room = roomWith("单次检索的业务条数上限定多少");
  room.memories.push({
    id: "mem-dangling", kind: "claim", title: "悬空主张", content: "x",
    issueId: "iss-999", status: MEMORY_STATUS.active,
  });
  room.memories.push({
    id: "mem-pos", kind: "claim", title: "悬空方案", content: "y",
    issueId: "iss-1", positionId: "pos-999", status: MEMORY_STATUS.active,
  });
  const audit = auditEvidenceChain(room);
  check("⑨ 发现悬空 issueId", !audit.ok && audit.danglingIssue.length === 1, JSON.stringify(audit.danglingIssue));
  check("⑨ 发现悬空 positionId", audit.danglingPosition.length === 1, JSON.stringify(audit.danglingPosition));
}

// ─────────────────── 汇总 ───────────────────
let failed = 0;
for (const row of results) {
  if (!row.ok) failed += 1;
  console.log(`  ${row.ok ? "✔" : "✗"} ${row.name}${row.ok || !row.detail ? "" : `  ← ${row.detail}`}`);
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed === 0 ? 0 : 1);
