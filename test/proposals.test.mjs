import test from "node:test";
import assert from "node:assert/strict";
import {
  PROPOSAL_LIMITS,
  addProposal,
  approveProposal,
  hashOf,
  normalizeProposal,
  pendingOf,
  proposalById,
  recordAction,
  rejectProposal,
  riskOf,
  sameProposal,
  vetoOf,
} from "../lib/runtime/proposals.js";

/* 提议：成员能提，不能做。
 *
 * 这一层没有 IO，全部可测。重点不是"能存"，而是"该拦的都拦住了"——
 * 误放行一条路径逃逸的提议，等于给成员一把能改仓库的钥匙。
 */

const draft = (over = {}) => normalizeProposal({
  kind: "write",
  path: "src/cache.js",
  content: "export const key = `cache:${type}`;\n",
  rationale: "缓存 key 没按类型分，导致串读",
  ...over,
}, { member: { name: "角色 2" }, at: "2026-12-03T02:00:00.000Z" });

test("整形：指纹、署名、状态都由程序定", () => {
  const item = draft();
  assert.equal(item.status, "pending");
  assert.equal(item.proposedBy, "角色 2");
  assert.equal(item.contentHash, hashOf(item.content));
  assert.equal(item.contentChars, item.content.length);
  assert.equal(item.at, "2026-12-03T02:00:00.000Z");
});

test("指纹：同样内容同指纹，差一个字符就不同", () => {
  assert.equal(hashOf("abc"), hashOf("abc"));
  assert.notEqual(hashOf("abc"), hashOf("abd"));
  assert.equal(hashOf(undefined), hashOf(""));
});

test("否决：绝对路径 / Windows 盘符一律退回", () => {
  assert.match(vetoOf(draft({ path: "/etc/passwd" })), /相对路径/);
  assert.match(vetoOf(draft({ path: "C:\\Windows\\hosts" })), /相对路径/);
});

test("否决：路径逃逸", () => {
  assert.match(vetoOf(draft({ path: "../../etc/passwd" })), /\.\./);
  assert.match(vetoOf(draft({ path: "src/../../x.js" })), /\.\./);
});

test("否决：不许碰 .git / .dsh / node_modules / .env", () => {
  for (const path of [".git/config", ".dsh/profiles/desktop/cordis.patch.yml", "node_modules/x/index.js", ".env", "src/.env.local"]) {
    assert.ok(vetoOf(draft({ path })), path + " 应该被拦");
  }
});

test("否决：没有理由的提议直接退回", () => {
  assert.match(vetoOf(draft({ rationale: "" })), /理由/);
});

test("否决：未支持的 kind 一律退回（delete 仍不在范围内）", () => {
  assert.match(vetoOf(draft({ kind: "delete" })), /暂不支持/);
});

test("exec：没有 executable 被退回", () => {
  assert.match(vetoOf(draft({ kind: "exec", path: "", args: [] })), /可执行文件/);
});

test("exec：不在白名单被退回（默认拒绝）", () => {
  const item = draft({ kind: "exec", path: "", executable: "curl", args: ["http://x"] });
  assert.match(vetoOf(item), /禁止清单|允许清单/);
});

test("exec：合法的命令通过，且风险是 L4", () => {
  const item = draft({ kind: "exec", path: "", executable: "node", args: ["--version"] });
  assert.equal(vetoOf(item), null);
  assert.equal(riskOf(item), "L4");
});

test("否决：超大内容退回", () => {
  const huge = "x".repeat(PROPOSAL_LIMITS.contentChars + 1);
  assert.match(vetoOf(draft({ content: huge })), /太大/);
});

test("风险：新建 L1，修改 L2，越界 L5", () => {
  assert.equal(riskOf(draft(), { exists: false }), "L1");
  assert.equal(riskOf(draft(), { exists: true }), "L2");
  assert.equal(riskOf(draft({ path: "/etc/passwd" }), { exists: true }), "L5");
});

test("入队：重复的同一份改动不占两格", () => {
  const room = { proposals: [] };
  const first = addProposal(room, draft());
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  const again = addProposal(room, draft());
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);
  assert.equal(room.proposals.length, 1, "重复提议只保留一条");
});

test("入队：内容和路径都变了才算另一条", () => {
  const room = { proposals: [] };
  addProposal(room, draft());
  addProposal(room, draft({ content: "other\n" }));
  addProposal(room, draft({ path: "src/other.js" }));
  assert.equal(room.proposals.length, 3);
});

test("入队：队列满了要拒绝，不能无限堆", () => {
  const room = { proposals: [] };
  for (let i = 0; i < PROPOSAL_LIMITS.queueMax; i += 1) {
    addProposal(room, draft({ path: "src/f" + i + ".js" }));
  }
  const overflow = addProposal(room, draft({ path: "src/last.js" }));
  assert.equal(overflow.ok, false);
  assert.match(overflow.error, /队列已满/);
});

test("入队：不合法的提议根本不进队列", () => {
  const room = { proposals: [] };
  const result = addProposal(room, draft({ path: "../../x" }));
  assert.equal(result.ok, false);
  assert.equal(room.proposals.length, 0);
});

test("状态机：待批 → 批准 / 拒绝，且只能转一次", () => {
  const room = { proposals: [] };
  addProposal(room, draft());
  const id = room.proposals[0].id;
  const ok = approveProposal(room, id, { at: "2026-12-03T03:00:00.000Z" });
  assert.equal(ok.ok, true);
  assert.equal(ok.proposal.status, "approved");
  assert.equal(ok.proposal.approvedBy, "user");
  const twice = rejectProposal(room, id);
  assert.equal(twice.ok, false, "批过的不能再拒");
  assert.match(twice.error, /已经是 approved/);
});

test("状态机：拒绝要留理由", () => {
  const room = { proposals: [] };
  addProposal(room, draft());
  const id = room.proposals[0].id;
  const result = rejectProposal(room, id, { reason: "这个位置有更简单的改法" });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.status, "rejected");
  assert.equal(result.proposal.rejectReason, "这个位置有更简单的改法");
});

test("状态机：找不到的 id 返回错误而不是抛", () => {
  const room = { proposals: [] };
  assert.equal(approveProposal(room, "prop-404").ok, false);
  assert.equal(proposalById(room, "prop-404"), null);
});

test("待批列表只返回 pending", () => {
  const room = { proposals: [] };
  addProposal(room, draft({ path: "a.js" }));
  addProposal(room, draft({ path: "b.js" }));
  approveProposal(room, room.proposals[0].id);
  assert.equal(room.proposals.length, 2);
  assert.equal(pendingOf(room).length, 1);
  assert.equal(pendingOf(room)[0].path, "b.js");
});

test("sameProposal：只认 kind + path + 内容指纹", () => {
  const a = draft();
  assert.equal(sameProposal(a, { ...a }), true);
  assert.equal(sameProposal(a, { ...a, kind: "delete" }), false);
  assert.equal(sameProposal(a, { ...a, contentHash: "deadbeef" }), false);
  assert.equal(sameProposal(null, a), false);
});

test("记账：动作留档并有上限", () => {
  const room = {};
  recordAction(room, { proposalId: "p1" });
  assert.equal(room.actions.length, 1);
  for (let i = 0; i < 250; i += 1) recordAction(room, { proposalId: "p" + i });
  assert.equal(room.actions.length, 200, "只保留最近 200 条");
  assert.equal(room.actions[room.actions.length - 1].proposalId, "p249");
});
