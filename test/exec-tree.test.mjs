import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExec } from "../lib/runtime/exec-runner.js";

/* 超时要杀掉**整棵进程树**，不是只杀子进程。
 *
 * 这条测试跑真实进程（假沙箱把 argv 原样放行），因为"进程有没有真的死"
 * 没法用 mock 证明。父进程会再 spawn 一个孙进程——只杀父会留下孙，
 * 那正是"后台遗留进程"这条要求要防的。
 *
 * 沙箱策略在这里是假的：本测试的目标是进程回收，不是文件隔离。
 */

const SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
  'fs.writeFileSync("grandchild.pid", String(grandchild.pid));',
  'fs.writeFileSync("parent.pid", String(process.pid));',
  "setInterval(() => {}, 1000);",
].join("\n");

/** 进程还活着吗。EPERM 也算活着（有权限问题，不是不存在）。 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

async function waitDead(pid, ms = 6000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (!alive(pid)) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
}

const fakeCtx = (dir) => ({
  get(name) {
    if (name === "sandbox") return { async confine(argv) { return argv; } };
    if (name === "sandboxPolicy") return { resolve: () => ({ mode: "workspace-write", workspaceRoot: dir }) };
    return null;
  },
});

test("超时：父进程和它 spawn 的孙进程都要被收掉", { skip: process.platform === "win32" ? "Windows 上走 taskkill /T，另测" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-tree-"));
  try {
    writeFileSync(join(dir, "child.js"), SCRIPT);
    const out = await runExec({
      ctx: fakeCtx(dir),
      room: { id: "room-tree", cwd: dir },
      proposal: { id: "prop-tree", kind: "exec", executable: "node", args: ["child.js"] },
      timeoutOverrideMs: 1200,
    });

    assert.equal(out.timedOut, true, "应当超时");
    assert.equal(out.ok, false);

    assert.ok(existsSync(join(dir, "parent.pid")), "父进程应该已经起来了");
    assert.ok(existsSync(join(dir, "grandchild.pid")), "孙进程应该已经起来了");
    const parentPid = Number(readFileSync(join(dir, "parent.pid"), "utf8"));
    const grandchildPid = Number(readFileSync(join(dir, "grandchild.pid"), "utf8"));
    assert.ok(parentPid > 0, "pid 要有效");
    assert.ok(grandchildPid > 0, "孙进程 pid 要有效");

    assert.equal(await waitDead(parentPid), true, "父进程必须终止");
    assert.equal(await waitDead(grandchildPid), true, "孙进程也必须终止（证明杀的是整棵树）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("正常结束：进程退出后不留残留（对照组）", { skip: process.platform === "win32" ? "Windows 上走 taskkill /T，另测" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-tree-"));
  try {
    writeFileSync(join(dir, "quick.js"), 'console.log("done");');
    const out = await runExec({
      ctx: fakeCtx(dir),
      room: { id: "room-tree", cwd: dir },
      proposal: { id: "prop-quick", kind: "exec", executable: "node", args: ["quick.js"] },
    });
    assert.equal(out.ok, true, "正常命令应当成功");
    assert.equal(out.timedOut, false);
    assert.match(out.stdout, /done/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
