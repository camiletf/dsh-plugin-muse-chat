import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerProposeTools } from "../lib/member-propose-tools.js";

/* muse_propose：成员能提，不能做。
 *
 * 这里断言的重点是**它没有副作用**：调用之后，工作区一个字节都不该变，
 * 变的只有 room.proposals。以及不合法的提议根本进不了队列。
 */

function makeHarness() {
  const captured = [];
  const ctx = {
    get(name) {
      if (name !== "tools") return null;
      return { register: (definition) => captured.push(definition) };
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "muse-propose-"));
  const room = {
    id: "room-1",
    cwd: dir,
    proposals: [],
    participants: [{ id: "m1", name: "角色 2", sessionId: "sess-member-1" }],
  };
  const result = registerProposeTools(ctx, { rooms: [room] });
  const tool = captured.find((item) => item.name === "muse_propose");
  const exec = { agent: { session: { id: "sess-member-1" } } };
  const run = (args) => tool.execute(args, exec);
  return { dir, room, result, tool, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const valid = {
  path: "note.txt",
  content: "hello\n",
  rationale: "缺少这个文件，下游读不到",
};

test("注册：工具名与参数都在", () => {
  const h = makeHarness();
  try {
    assert.ok(h.result.registered.includes("muse_propose"));
    assert.ok(h.tool.description.includes("不能执行"), "描述里必须讲清它不能执行");
    assert.deepEqual(h.tool.parameters.required, ["rationale"], "两种 kind 的必填项不同，只在工具层强制理由");
    for (const field of ["kind", "path", "content", "executable", "args", "cwd"]) {
      assert.ok(h.tool.parameters.properties[field], "缺字段：" + field);
    }
  } finally { h.cleanup(); }
});

test("提议：入队，但工作区一个字节都不变", async () => {
  const h = makeHarness();
  try {
    const out = await h.run(valid);
    assert.equal(out.status, "queued");
    assert.equal(out.risk, "L1");
    assert.equal(h.room.proposals.length, 1);
    assert.equal(h.room.proposals[0].path, "note.txt");
    // 关键：文件不该被创建
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(h.dir, "note.txt")), false, "提议不能写文件");
  } finally { h.cleanup(); }
});

test("提议：改已有文件记 L2，并留 before 指纹", async () => {
  const h = makeHarness();
  try {
    writeFileSync(join(h.dir, "note.txt"), "old\n", "utf8");
    const out = await h.run(valid);
    assert.equal(out.status, "queued");
    assert.equal(out.risk, "L2");
    const record = h.room.proposals[0];
    assert.equal(record.beforeExists, true);
    assert.ok(record.beforeHash, "要记下提议时文件的指纹");
  } finally { h.cleanup(); }
});

test("提议：重复提交不占两格", async () => {
  const h = makeHarness();
  try {
    await h.run(valid);
    const again = await h.run(valid);
    assert.equal(again.status, "duplicate");
    assert.equal(h.room.proposals.length, 1);
  } finally { h.cleanup(); }
});

test("提议：绝对路径被退回，且不进队列", async () => {
  const h = makeHarness();
  try {
    const out = await h.run({ ...valid, path: "C:\\Windows\\hosts" });
    assert.equal(out.status, "vetoed");
    assert.equal(h.room.proposals.length, 0);
  } finally { h.cleanup(); }
});

test("提议：路径逃逸被退回", async () => {
  const h = makeHarness();
  try {
    const out = await h.run({ ...valid, path: "../../outside.txt" });
    assert.equal(out.status, "vetoed");
    assert.match(out.reason, /\.\./);
  } finally { h.cleanup(); }
});

test("提议：没有理由被退回", async () => {
  const h = makeHarness();
  try {
    const out = await h.run({ ...valid, rationale: "  " });
    assert.equal(out.status, "vetoed");
    assert.match(out.reason, /理由/);
  } finally { h.cleanup(); }
});

test("提议：exec 必须给 executable，不许传命令字符串", async () => {
  const h = makeHarness();
  try {
    const out = await h.run({ kind: "exec", rationale: "想跑个命令", command: "rm -rf /" });
    assert.equal(out.status, "vetoed");
    assert.match(out.reason, /可执行文件/);
    assert.equal(h.room.proposals.length, 0);
  } finally { h.cleanup(); }
});

test("提议：exec 白名单外的命令被退回", async () => {
  const h = makeHarness();
  try {
    const out = await h.run({ kind: "exec", executable: "curl", args: ["https://example.com"], rationale: "联网试试" });
    assert.equal(out.status, "vetoed");
    assert.equal(h.room.proposals.length, 0, "危险命令不进队列");
  } finally { h.cleanup(); }
});

test("提议：合法的 exec 进队列，且不产生任何文件副作用", async () => {
  const h = makeHarness();
  try {
    const out = await h.run({ kind: "exec", executable: "node", args: ["--version"], rationale: "确认运行时版本" });
    assert.equal(out.status, "queued");
    assert.equal(out.risk, "L4");
    assert.equal(h.room.proposals[0].kind, "exec");
    assert.deepEqual(h.room.proposals[0].args, ["--version"]);
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(h.dir, "note.txt")), false, "提议也不该写文件");
  } finally { h.cleanup(); }
});

test("提议：不认识的会话直接报错，不写任何房间", async () => {
  const h = makeHarness();
  try {
    const out = await h.tool.execute(valid, { agent: { session: { id: "sess-unknown" } } });
    assert.equal(out.status, "error");
    assert.equal(h.room.proposals.length, 0);
  } finally { h.cleanup(); }
});

test("提议：拿不到 tools 服务时返回错误而不是抛", () => {
  const broken = { get: () => null };
  const result = registerProposeTools(broken, { rooms: [] });
  assert.deepEqual(result.registered, []);
  assert.ok(result.error);
});
