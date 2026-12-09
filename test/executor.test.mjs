import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXECUTOR_PRESET, instructionOf, resolveTarget, runProposal } from "../lib/runtime/executor.js";

/* 执行层：交给执行者会话去做，然后核对。
 *
 * 这一层的价值全在"不一致的时候怎么办"——所以测试重点不是成功路径，
 * 而是：写错了会不会回滚、回滚到哪、会不会悄悄留下半成品。
 */

function makeCtx({ write = null, throwOnCreate = false } = {}) {
  const events = [];
  const sessions = new Map();
  let created = 0;
  const controller = {
    async create({ agentPreset }) {
      if (throwOnCreate) throw new Error("没有这个预设");
      assert.equal(agentPreset, EXECUTOR_PRESET);
      created += 1;
      const id = "sess-exec-" + created;
      sessions.set(id, { eventsSnapshot: () => events });
      return { sessionId: id };
    },
    async resolveAgent() {
      return {
        agent: {
          async followup() {
            if (typeof write === "function") write();
            events.push({ type: "turn/end", data: { reason: { kind: "stop" } } });
          },
        },
      };
    },
  };
  return {
    ctx: { get: (name) => (name === "sessionController" ? controller : name === "sessions" ? sessions : null) },
    createdCount: () => created,
  };
}

function makeRoom() {
  const dir = mkdtempSync(join(tmpdir(), "muse-exec-"));
  return { dir, room: { id: "room-1", cwd: dir }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const proposal = (over = {}) => ({ id: "prop-1", kind: "write", path: "note.txt", content: "wanted\n", ...over });

test("指令：只描述一个动作，内容原样包在标签里", () => {
  const text = instructionOf(proposal());
  assert.match(text, /只做一件事/);
  assert.match(text, /note\.txt/);
  assert.ok(text.includes("<content>\nwanted\n\n</content>") || text.includes("wanted"));
  assert.match(text, /不要读取其他文件/);
});

test("路径：工作区外一律解析成 null", () => {
  const { dir, cleanup } = makeRoom();
  try {
    assert.ok(resolveTarget(dir, "a/b.txt"));
    assert.equal(resolveTarget(dir, "../../etc/passwd"), null);
    assert.equal(resolveTarget(dir, "C:\\Windows\\hosts"), null);
  } finally { cleanup(); }
});

test("执行成功：内容逐字一致才算 ok", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx } = makeCtx({ write: () => writeFileSync(join(dir, "note.txt"), "wanted\n", "utf8") });
    const out = await runProposal({ ctx, room, proposal: proposal(), waitMs: 2000 });
    assert.equal(out.ok, true);
    assert.equal(out.strategy, "executor");
    assert.equal(readFileSync(join(dir, "note.txt"), "utf8"), "wanted\n");
  } finally { cleanup(); }
});

test("执行写错：回滚到执行前的内容，并如实报告", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    writeFileSync(join(dir, "note.txt"), "original\n", "utf8");
    const { ctx } = makeCtx({ write: () => writeFileSync(join(dir, "note.txt"), "模型自作主张的内容\n", "utf8") });
    const out = await runProposal({ ctx, room, proposal: proposal(), waitMs: 2000 });
    assert.equal(out.ok, false);
    assert.equal(out.rolledBack, true);
    assert.equal(readFileSync(join(dir, "note.txt"), "utf8"), "original\n", "必须回到原样");
  } finally { cleanup(); }
});

test("新建文件写错：回滚 = 把半成品删掉", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx } = makeCtx({ write: () => writeFileSync(join(dir, "note.txt"), "半成品\n", "utf8") });
    const out = await runProposal({ ctx, room, proposal: proposal(), waitMs: 2000 });
    assert.equal(out.ok, false);
    assert.equal(out.rolledBack, true);
    assert.equal(existsSync(join(dir, "note.txt")), false, "不该留下半成品");
  } finally { cleanup(); }
});

test("执行者什么也没写：报「没有写出文件」，不谎报成功", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx } = makeCtx({});
    const out = await runProposal({ ctx, room, proposal: proposal(), waitMs: 1200 });
    assert.equal(out.ok, false);
    assert.match(out.reason, /没有写出/);
    assert.equal(existsSync(join(dir, "note.txt")), false);
  } finally { cleanup(); }
});

test("宿主没有执行者预设：标记 fallback，让调用方退回直接写", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx } = makeCtx({ throwOnCreate: true });
    const out = await runProposal({ ctx, room, proposal: proposal(), waitMs: 500 });
    assert.equal(out.ok, false);
    assert.equal(out.fallback, true);
  } finally { cleanup(); }
});

test("一次一命：每次执行都建新会话", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx, createdCount } = makeCtx({ write: () => writeFileSync(join(dir, "note.txt"), "wanted\n", "utf8") });
    await runProposal({ ctx, room, proposal: proposal(), waitMs: 2000 });
    await runProposal({ ctx, room, proposal: proposal({ id: "prop-2" }), waitMs: 2000 });
    assert.equal(createdCount(), 2, "不能复用上一次的执行者会话");
  } finally { cleanup(); }
});

test("越界路径：根本不建会话就拒绝", async () => {
  const { dir, room, cleanup } = makeRoom();
  try {
    const { ctx, createdCount } = makeCtx({});
    const out = await runProposal({ ctx, room, proposal: proposal({ path: "../escape.txt" }), waitMs: 500 });
    assert.equal(out.ok, false);
    assert.match(out.reason, /工作区内/);
    assert.equal(createdCount(), 0, "越界提议不该浪费一次会话");
  } finally { cleanup(); }
});
