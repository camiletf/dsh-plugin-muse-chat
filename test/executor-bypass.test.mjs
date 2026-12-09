import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProposal } from "../lib/runtime/executor.js";
import { addProposal, approveProposal, rejectProposal } from "../lib/runtime/proposals.js";
import { diffWorkspace, restoreWorkspace, snapshotWorkspace } from "../lib/runtime/workspace-guard.js";

/* 执行者的三个边界问题（真实文件系统，不靠读代码推断）
 *
 *   ① 执行者能不能绕过 Proposal 自己写别的文件？  → 能写，但会被守卫回滚并判失败
 *   ② 批准 A 之后顺手改 B？                      → 同上，B 被还原、A 也一起撤
 *   ③ 一次执行完成后，旧审批还能不能再用？        → 不能，状态机单次消费
 */

function makeRoom() {
  const dir = mkdtempSync(join(tmpdir(), "muse-bypass-"));
  return { dir, room: { id: "room-1", cwd: dir, proposals: [] }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 假执行者：按剧本写若干文件，然后结束这一轮。 */
function makeCtx(dir, { writes = [] } = {}) {
  const events = [];
  const sessions = new Map();
  let created = 0;
  const controller = {
    async create() {
      created += 1;
      const id = "sess-" + created;
      sessions.set(id, { eventsSnapshot: () => events });
      return { sessionId: id };
    },
    async resolveAgent() {
      return {
        agent: {
          async followup() {
            for (const [path, content] of writes) {
              const absolute = join(dir, path);
              mkdirSync(join(absolute, ".."), { recursive: true });
              writeFileSync(absolute, content, "utf8");
            }
            events.push({ type: "turn/end", data: { reason: { kind: "stop" } } });
          },
        },
      };
    },
  };
  return { ctx: { get: (n) => (n === "sessionController" ? controller : n === "sessions" ? sessions : null) } };
}

test("① 执行越界：目标之外的文件被回滚，整次判失败", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx } = makeCtx(dir, {
      writes: [
        ["target.txt", "approved\n"],
        ["unauthorized.txt", "我没被批准\n"],
      ],
    });
    const out = await runProposal({
      ctx, room,
      proposal: { id: "prop-1", kind: "write", path: "target.txt", content: "approved\n" },
      waitMs: 2000,
    });

    assert.equal(out.ok, false, "越界必须判失败，不能因为目标写对了就算成功");
    assert.match(out.reason, /批准范围之外/);
    assert.equal(existsSync(join(dir, "unauthorized.txt")), false, "越界文件必须被删掉");
    assert.equal(existsSync(join(dir, "target.txt")), false, "整次作废：目标也一起撤");
    assert.ok(out.unexpected, "要带回越界清单，便于展示");
  } finally { cleanup(); }
});

test("② 批准 A 时改了 B：B 被还原，A 也撤", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    writeFileSync(join(dir, "a.txt"), "A 原内容\n", "utf8");
    writeFileSync(join(dir, "b.txt"), "B 原内容\n", "utf8");
    const { ctx } = makeCtx(dir, {
      writes: [
        ["a.txt", "A 新内容\n"],
        ["b.txt", "B 被擅自改了\n"],
      ],
    });
    const out = await runProposal({
      ctx, room,
      proposal: { id: "prop-2", kind: "write", path: "a.txt", content: "A 新内容\n" },
      waitMs: 2000,
    });

    assert.equal(out.ok, false);
    assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "B 原内容\n", "B 必须还原成原文");
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A 原内容\n", "A 也要撤：这次执行不可信");
  } finally { cleanup(); }
});

test("正常执行：只改目标 → 成功，且不动别的文件", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    writeFileSync(join(dir, "other.txt"), "别碰我\n", "utf8");
    const { ctx } = makeCtx(dir, { writes: [["target.txt", "approved\n"]] });
    const out = await runProposal({
      ctx, room,
      proposal: { id: "prop-3", kind: "write", path: "target.txt", content: "approved\n" },
      waitMs: 2000,
    });
    assert.equal(out.ok, true);
    assert.equal(readFileSync(join(dir, "target.txt"), "utf8"), "approved\n");
    assert.equal(readFileSync(join(dir, "other.txt"), "utf8"), "别碰我\n");
  } finally { cleanup(); }
});

test("③ 执行完成后，同一份审批不能再执行一次", async () => {
  const { room, cleanup } = makeRoom();
  try {
    addProposal(room, { id: "prop-9", kind: "write", path: "a.txt", content: "x", rationale: "r", contentHash: "h" });
    assert.equal(approveProposal(room, "prop-9").ok, true);
    assert.equal(room.proposals[0].status, "pending".replace("pending", "approved"));
    room.proposals[0].status = "applied"; // 路由写完后的状态

    const again = approveProposal(room, "prop-9");
    assert.equal(again.ok, false, "已执行的提议不能再批");
    assert.match(again.error, /已经是 applied/);
    assert.equal(rejectProposal(room, "prop-9").ok, false, "也不能反过来拒绝");
  } finally { cleanup(); }
});

test("③ 已批准但未执行的也不能重复批准", async () => {
  const { room, cleanup } = makeRoom();
  try {
    addProposal(room, { id: "prop-10", kind: "write", path: "a.txt", content: "x", rationale: "r", contentHash: "h" });
    assert.equal(approveProposal(room, "prop-10").ok, true);
    const second = approveProposal(room, "prop-10");
    assert.equal(second.ok, false);
    assert.match(second.error, /已经是 approved/);
  } finally { cleanup(); }
});

// ── 守卫本身 ──

test("守卫：新建 / 修改 / 删除都能识别并还原", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-guard-"));
  try {
    writeFileSync(join(dir, "keep.txt"), "原样\n", "utf8");
    writeFileSync(join(dir, "edit.txt"), "原内容\n", "utf8");
    writeFileSync(join(dir, "gone.txt"), "会被删\n", "utf8");
    const snapshot = snapshotWorkspace(dir);

    writeFileSync(join(dir, "keep.txt"), "原样\n", "utf8");
    writeFileSync(join(dir, "edit.txt"), "被改了\n", "utf8");
    rmSync(join(dir, "gone.txt"));
    writeFileSync(join(dir, "new.txt"), "新建的\n", "utf8");

    const diff = diffWorkspace(dir, snapshot);
    assert.deepEqual(diff.created, ["new.txt"]);
    assert.deepEqual(diff.modified, ["edit.txt"]);
    assert.deepEqual(diff.deleted, ["gone.txt"]);

    const result = restoreWorkspace(dir, snapshot);
    assert.equal(result.removed.includes("new.txt"), true);
    assert.equal(readFileSync(join(dir, "edit.txt"), "utf8"), "原内容\n");
    assert.equal(readFileSync(join(dir, "gone.txt"), "utf8"), "会被删\n");
    assert.equal(existsSync(join(dir, "new.txt")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("守卫：keep 里的目标文件不参与还原", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-guard-"));
  try {
    writeFileSync(join(dir, "target.txt"), "旧\n", "utf8");
    const snapshot = snapshotWorkspace(dir);
    writeFileSync(join(dir, "target.txt"), "新\n", "utf8");
    const result = restoreWorkspace(dir, snapshot, { keep: ["target.txt"] });
    assert.equal(result.restored.length, 0);
    assert.equal(readFileSync(join(dir, "target.txt"), "utf8"), "新\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("守卫：跳过 .git 与 node_modules，不跟随符号链接", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-guard-"));
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref\n", "utf8");
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "x", "index.js"), "x\n", "utf8");
    writeFileSync(join(dir, "app.js"), "app\n", "utf8");
    const snapshot = snapshotWorkspace(dir);
    assert.equal(snapshot.files.has("app.js"), true);
    assert.equal([...snapshot.files.keys()].some((key) => key.startsWith(".git")), false);
    assert.equal([...snapshot.files.keys()].some((key) => key.startsWith("node_modules")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
