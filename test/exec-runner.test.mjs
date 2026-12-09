import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXEC_LIMITS } from "../lib/runtime/exec-policy.js";
import { runExec } from "../lib/runtime/exec-runner.js";

/* E3 执行层：沙箱不可用就拒绝，绝无隔离降级。
 *
 * 这份测试里 spawn 是假的（真实进程由宿主执行），但**决策路径**是真的：
 * 策略拒、沙箱缺、confine 抛错，这三种都必须连 spawn 都不调。
 */

function fakeChild({ stdout = "", stderr = "", code = 0, hang = false } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  setTimeout(() => {
    if (stdout) child.stdout.emit("data", stdout);
    if (stderr) child.stderr.emit("data", stderr);
    if (!hang) child.emit("close", code, null);
  }, 0);
  return child;
}

function makeCtx({ sandbox = true, policy = true, confine = null } = {}) {
  const calls = [];
  const ctx = {
    get(name) {
      if (name === "sandbox") {
        if (!sandbox) return null;
        return {
          async confine(argv, resolvedPolicy) {
            calls.push({ kind: "confine", argv, policy: resolvedPolicy });
            if (typeof confine === "function") return confine(argv, resolvedPolicy);
            return argv;
          },
        };
      }
      if (name === "sandboxPolicy") {
        if (!policy) return null;
        return { resolve: ({ mode }) => ({ mode, workspaceRoot: "/w" }) };
      }
      return null;
    },
  };
  return { ctx, calls };
}

function makeRoom() {
  const dir = mkdtempSync(join(tmpdir(), "muse-exec-run-"));
  return { dir, room: { id: "room-1", cwd: dir }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const proposal = (over = {}) => ({ id: "prop-1", kind: "exec", executable: "node", args: ["--version"], ...over });

test("策略拒绝：连 spawn 都不调用", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  const spawned = [];
  try {
    const out = await runExec({ ctx, room, proposal: proposal({ executable: "curl", args: ["http://x"] }), spawnImpl: (...a) => spawned.push(a) });
    assert.equal(out.ok, false);
    assert.equal(out.stage, "policy");
    assert.equal(spawned.length, 0);
  } finally { cleanup(); }
});

test("工作区逃逸：cwd 跑出房间就拒绝", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  let spawned = 0;
  try {
    const out = await runExec({ ctx, room, proposal: proposal({ cwd: "../.." }), spawnImpl: () => { spawned += 1; } });
    assert.equal(out.ok, false);
    assert.equal(out.stage, "policy");
    assert.match(out.reason, /工作区内/);
    assert.equal(spawned, 0);
  } finally { cleanup(); }
});

test("沙箱服务缺失：直接拒绝，不降级为无隔离执行", async () => {
  const { ctx } = makeCtx({ sandbox: false });
  const { room, cleanup } = makeRoom();
  let spawned = 0;
  try {
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => { spawned += 1; } });
    assert.equal(out.ok, false);
    assert.equal(out.stage, "sandbox");
    assert.match(out.reason, /拒绝执行/);
    assert.equal(spawned, 0, "沙箱不可用时绝不能再跑");
  } finally { cleanup(); }
});

test("策略服务缺失：同样拒绝", async () => {
  const { ctx } = makeCtx({ policy: false });
  const { room, cleanup } = makeRoom();
  try {
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => { throw new Error("不该被调用"); } });
    assert.equal(out.ok, false);
    assert.equal(out.stage, "sandbox");
  } finally { cleanup(); }
});

test("confine 抛 SANDBOX_UNAVAILABLE：如实上报，不跑", async () => {
  const { ctx } = makeCtx({ confine: () => { throw new Error("SANDBOX_UNAVAILABLE: no runner for win32"); } });
  const { room, cleanup } = makeRoom();
  let spawned = 0;
  try {
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => { spawned += 1; } });
    assert.equal(out.ok, false);
    assert.equal(out.stage, "sandbox");
    assert.match(out.reason, /SANDBOX_UNAVAILABLE/);
    assert.equal(spawned, 0);
  } finally { cleanup(); }
});

test("confine 返回空 argv：也拒绝", async () => {
  const { ctx } = makeCtx({ confine: () => [] });
  const { room, cleanup } = makeRoom();
  try {
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => { throw new Error("不该被调用"); } });
    assert.equal(out.ok, false);
    assert.equal(out.stage, "sandbox");
  } finally { cleanup(); }
});

test("正常执行：argv 直启、shell=false、stdin 关掉", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  const seen = [];
  try {
    const out = await runExec({
      ctx, room, proposal: proposal({ args: ["--version"] }),
      spawnImpl: (file, args, opts) => { seen.push({ file, args, opts }); return fakeChild({ stdout: "v20.0.0\n" }); },
    });
    assert.equal(out.ok, true);
    assert.equal(out.exitCode, 0);
    assert.equal(out.stdout.trim(), "v20.0.0");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].file, "node");
    assert.deepEqual(seen[0].args, ["--version"]);
    assert.equal(seen[0].opts.shell, false, "绝不能开 shell");
    assert.equal(seen[0].opts.stdio[0], "ignore", "禁交互输入");
    assert.equal(seen[0].opts.windowsHide, true);
  } finally { cleanup(); }
});

test("非零退出：ok=false，但输出照常带回", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  try {
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => fakeChild({ stdout: "out", stderr: "boom", code: 2 }) });
    assert.equal(out.ok, false);
    assert.equal(out.exitCode, 2);
    assert.equal(out.stdout, "out");
    assert.equal(out.stderr, "boom");
    assert.match(out.reason, /退出码 2/);
  } finally { cleanup(); }
});

test("超时：杀掉进程树并标记 timedOut", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  let child = null;
  /** taskkill 这一路也是 spawnImpl 调出来的：不能让它把被观察的 child 覆盖掉。 */
  const taskkill = [];
  try {
    const out = await runExec({
      ctx, room, proposal: proposal(),
      timeoutOverrideMs: 60,
      spawnImpl: (file, args) => {
        if (file === "taskkill") { taskkill.push(args.join(" ")); return fakeChild({ hang: true }); }
        child = fakeChild({ hang: true });
        return child;
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.timedOut, true);
    assert.match(out.reason, /超时/);
    /**
     * 杀法按平台分：Windows 走 taskkill /T 杀整棵树（直接 child 由它一起收），
     * POSIX 走进程组信号，组不存在时才退回 child.kill。
     */
    if (process.platform === "win32") {
      assert.match(taskkill[0] || "", /\/pid 4242 \/T \/F/, "Windows 必须用 taskkill /T 杀整棵树");
    } else {
      assert.equal(child.killed, true, "必须真的去杀");
    }
  } finally { cleanup(); }
});

test("输出截断：超长内容保头保尾并标 truncated", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  try {
    const huge = "A".repeat(EXEC_LIMITS.outputBytes) + "B".repeat(EXEC_LIMITS.outputBytes);
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => fakeChild({ stdout: huge }) });
    assert.equal(out.truncated, true);
    assert.ok(out.stdout.length <= EXEC_LIMITS.outputBytes + 100, "截断后不该还是原长");
    assert.match(out.stdout, /truncated/);
  } finally { cleanup(); }
});

test("spawn 抛错：如实上报，不谎报成功", async () => {
  const { ctx } = makeCtx();
  const { room, cleanup } = makeRoom();
  try {
    const out = await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => { throw new Error("ENOENT"); } });
    assert.equal(out.ok, false);
    assert.match(String(out.spawnError), /ENOENT/);
  } finally { cleanup(); }
});

test("强制要求：执行前一定先过 confine", async () => {
  const { ctx, calls } = makeCtx();
  const { room, cleanup } = makeRoom();
  try {
    await runExec({ ctx, room, proposal: proposal(), spawnImpl: () => fakeChild({}) });
    assert.equal(calls.filter((c) => c.kind === "confine").length, 1, "必须调用沙箱");
    assert.equal(calls[0].policy.mode, "workspace-write", "写边界交给沙箱");
  } finally { cleanup(); }
});
