import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_EXECUTABLES,
  EXEC_LIMITS,
  clampTimeout,
  commandTextOf,
  normalizeExecutable,
  truncateOutput,
  validateExec,
} from "../lib/runtime/exec-policy.js";

/* E3 策略层：默认拒绝。
 *
 * 这一层挡的是"提议进来"这一步——任何不合规的命令连队列都不该进。
 * 网络那一类只能是程序级缓解（DSH 沙箱不治理网络），所以这里的断言
 * 只声称"壳里拦住了"，不声称"跑不出去"。
 */

const exec = (over = {}) => ({ executable: "node", args: ["--version"], ...over });

test("可执行名归一：去路径、去 .exe、统一小写", () => {
  assert.equal(normalizeExecutable("/usr/bin/node"), "node");
  assert.equal(normalizeExecutable("C:\\Program Files\\nodejs\\NODE.EXE"), "node");
  assert.equal(normalizeExecutable("  git  "), "git");
  assert.equal(normalizeExecutable(""), "");
});

test("白名单：只用 argv，不接 shell 字符串", () => {
  assert.equal(validateExec(exec()).ok, true);
  assert.equal(validateExec({ executable: "git", args: ["status"] }).ok, true);
});

test("Shell 注入：sh/bash 根本不在白名单", () => {
  for (const name of ["sh", "bash", "zsh", "cmd.exe", "powershell.exe"]) {
    const out = validateExec({ executable: name, args: ["-c", "rm -rf /"] });
    assert.equal(out.ok, false, name + " 不该被允许");
  }
});

test("Shell 注入：参数里的控制字符被拒", () => {
  const out = validateExec({ executable: "node", args: ["a\nrm -rf /"] });
  assert.equal(out.ok, false);
  assert.match(out.reason, /控制字符/);
});

test("任意代码执行：node -e / python -c / find -exec 都被拒", () => {
  assert.equal(validateExec({ executable: "node", args: ["-e", "process.exit(0)"] }).ok, false);
  assert.equal(validateExec({ executable: "node", args: ["--eval", "x"] }).ok, false);
  assert.equal(validateExec({ executable: "python", args: ["-c", "print(1)"] }).ok, false);
  assert.equal(validateExec({ executable: "find", args: [".", "-exec", "rm", "{}", ";"] }).ok, false);
  assert.equal(validateExec({ executable: "find", args: [".", "-delete"] }).ok, false);
});

test("网络命令：全部在禁止清单（程序级缓解，不是内核强制）", () => {
  for (const name of ["curl", "wget", "ssh", "scp", "nc", "ping"]) {
    const out = validateExec({ executable: name, args: [] });
    assert.equal(out.ok, false, name + " 必须被拒");
  }
});

test("破坏性命令：删除 / 权限 / 进程", () => {
  for (const name of ["rm", "rmdir", "del", "format", "chmod", "chown", "kill", "taskkill"]) {
    assert.equal(validateExec({ executable: name, args: [] }).ok, false, name);
  }
});

test("会联网的包管理器：被拒", () => {
  for (const name of ["pip", "pip3", "npm", "apt", "brew", "winget"]) {
    if (name === "npm") continue; // npm 在白名单里，靠子命令限制
    assert.equal(validateExec({ executable: name, args: ["x"] }).ok, false, name);
  }
});

test("子命令级限制：git 的改动类子命令被拒，只读类放行", () => {
  for (const sub of ["push", "clean", "reset", "checkout", "rebase"]) {
    assert.equal(validateExec({ executable: "git", args: [sub] }).ok, false, `git ${sub}`);
  }
  for (const sub of ["status", "diff", "log"]) {
    assert.equal(validateExec({ executable: "git", args: [sub] }).ok, true, `git ${sub}`);
  }
});

test("npm：install / publish 被拒，test 放行", () => {
  assert.equal(validateExec({ executable: "npm", args: ["install"] }).ok, false);
  assert.equal(validateExec({ executable: "npm", args: ["publish"] }).ok, false);
  assert.equal(validateExec({ executable: "npm", args: ["test"] }).ok, true);
});

test("npx 无条件拒绝：它会下载并执行任意包", () => {
  const out = validateExec({ executable: "npx", args: ["--version"] });
  assert.equal(out.ok, false);
  assert.match(out.reason, /npx/);
});

test("参数规模限制：太多、太长都拒", () => {
  assert.equal(validateExec({ executable: "node", args: new Array(EXEC_LIMITS.maxArgs + 1).fill("x") }).ok, false);
  assert.equal(validateExec({ executable: "node", args: ["x".repeat(EXEC_LIMITS.maxArgChars + 1)] }).ok, false);
});

test("args 必须是数组：传字符串就是拼 shell，拒绝", () => {
  const out = validateExec({ executable: "node", args: "rm -rf /" });
  assert.equal(out.ok, false);
  assert.match(out.reason, /数组/);
});

test("超时收口：夹在 1s 到 600s", () => {
  assert.equal(clampTimeout(undefined), EXEC_LIMITS.timeoutMs);
  assert.equal(clampTimeout(0), EXEC_LIMITS.timeoutMs);
  assert.equal(clampTimeout(500), 1000);
  assert.equal(clampTimeout(99_000_000), EXEC_LIMITS.maxTimeoutMs);
  assert.equal(clampTimeout(5_000), 5_000);
});

test("输出截断：保头保尾，中间标注", () => {
  const short = truncateOutput("hello");
  assert.equal(short.truncated, false);
  assert.equal(short.text, "hello");

  const long = truncateOutput("A".repeat(1000) + "B".repeat(1000), 200);
  assert.equal(long.truncated, true);
  assert.ok(long.text.startsWith("A"), "开头要在");
  assert.ok(long.text.endsWith("B"), "结尾要在");
  assert.match(long.text, /truncated \d+ chars/);
});

test("命令文本：原样拼接，不做 shell 转义美化", () => {
  assert.equal(commandTextOf({ executable: "node", args: ["--test", "a b"] }), "node --test a b");
  assert.equal(commandTextOf({ executable: "git" }), "git");
  assert.equal(commandTextOf(null), "");
});

test("白名单里没有通配：任何没列出的名字一律拒", () => {
  for (const name of ["unknown-tool", "./script.sh", "make-it-up"]) {
    assert.equal(validateExec({ executable: name, args: [] }).ok, false, name);
  }
  assert.ok(ALLOWED_EXECUTABLES.has("node"));
});

test("落库结果：各留 8KB，超出标注截断", async () => {
  const { storedExecResult, STORED_OUTPUT_BYTES } = await import("../lib/runtime/exec-policy.js");
  const big = "x".repeat(STORED_OUTPUT_BYTES * 3);
  const stored = storedExecResult({ exitCode: 0, stdout: big, stderr: "", durationMs: 12, truncated: true });
  assert.ok(stored.stdout.length <= STORED_OUTPUT_BYTES + 100, "超过 8KB 必须收口");
  assert.equal(stored.exitCode, 0);
  assert.equal(stored.durationMs, 12);
  assert.equal(stored.truncated, true);
  assert.equal(storedExecResult(null), null);
});
