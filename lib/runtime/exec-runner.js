/**
 * E3 执行层：受限命令执行。
 *
 * 流程：策略校验 → 工作区校验 → 沙箱解析 → confine → **argv 直启** → 超时/截断 → 收集结果。
 *
 * 三条不能退让的点：
 *   · **不经 shell**：spawn(executable, args)，`shell: false`
 *   · **沙箱不可用就拒绝**：拿不到 sandbox/sandboxPolicy 就返回失败，绝不无隔离降级
 *   · **超时杀进程树**：杀子进程不算杀干净，它生出来的也要一起收
 *
 * 已知缺口：网络不受沙箱约束（DSH 沙箱只治理文件效果）。
 * 这里能做的是策略层拒绝联网命令，那是**程序级缓解**，不是内核强制。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  EXEC_LIMITS,
  clampTimeout,
  commandTextOf,
  normalizeExecutable,
  truncateOutput,
  validateExec,
} from "./exec-policy.js";

/** 执行期间先按 4 倍上限攒着，最后再截断——避免边跑边丢尾部。 */
const RAW_CAP = EXEC_LIMITS.outputBytes * 4;

function appendCapped(current, chunk) {
  const next = current + chunk;
  return next.length > RAW_CAP ? next.slice(next.length - RAW_CAP) : next;
}

/** 杀进程树：Windows 用 taskkill /T，POSIX 用进程组。 */
function killTree(child, spawnImpl) {
  const pid = child && child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnImpl("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      try { process.kill(-pid, "SIGKILL"); } catch (error) { child.kill("SIGKILL"); }
    }
  } catch (error) { /* 已经退出就没什么可杀的 */ }
}

/**
 * 跑一条已批准的 exec 提议。
 *
 * 返回：
 *   { ok, stage, reason?, exitCode?, stdout?, stderr?, timedOut?, durationMs?, command, enforcement? }
 *   stage ∈ policy | sandbox | run —— 便于区分"被策略拒"和"跑失败"。
 */
export async function runExec({ ctx, room, proposal, spawnImpl = spawn, timeoutOverrideMs = null }) {
  const executable = String((proposal && proposal.executable) || "");
  const args = Array.isArray(proposal && proposal.args) ? proposal.args : [];

  // ① 策略
  const check = validateExec({ executable, args, cwd: proposal && proposal.cwd });
  if (!check.ok) return { ok: false, stage: "policy", reason: check.reason, command: commandTextOf(proposal) };

  // ② 工作区
  const base = resolve(String((room && room.cwd) || process.cwd()));
  const cwd = proposal && proposal.cwd ? resolve(base, String(proposal.cwd)) : base;
  if (cwd !== base && !cwd.startsWith(base + sep)) {
    return { ok: false, stage: "policy", reason: "工作目录不在房间工作区内", command: commandTextOf(proposal) };
  }
  if (!existsSync(cwd)) {
    return { ok: false, stage: "policy", reason: "工作目录不存在", command: commandTextOf(proposal) };
  }

  // ③ 沙箱：拿不到就拒绝，绝不无隔离降级
  const sandbox = (() => { try { return ctx.get("sandbox"); } catch (error) { return null; } })();
  const policyService = (() => { try { return ctx.get("sandboxPolicy"); } catch (error) { return null; } })();
  if (!sandbox || typeof sandbox.confine !== "function") {
    return { ok: false, stage: "sandbox", reason: "宿主没有 sandbox 服务，拒绝执行", command: commandTextOf(proposal) };
  }
  if (!policyService || typeof policyService.resolve !== "function") {
    return { ok: false, stage: "sandbox", reason: "宿主没有 sandboxPolicy 服务，拒绝执行", command: commandTextOf(proposal) };
  }
  let policy = null;
  try {
    // workspace-write：跑测试/构建需要写工作区；读写边界由沙箱执行
    policy = policyService.resolve({ mode: "workspace-write" });
  } catch (error) {
    policy = null;
  }
  if (!policy) {
    return { ok: false, stage: "sandbox", reason: "解析不到沙箱策略，拒绝执行", command: commandTextOf(proposal) };
  }

  const rawArgv = [executable, ...args];
  let confined = null;
  try {
    confined = await sandbox.confine(rawArgv, policy);
  } catch (error) {
    const message = String((error && error.message) || error);
    return { ok: false, stage: "sandbox", reason: "沙箱不可用：" + message, command: commandTextOf(proposal) };
  }
  const argv = Array.isArray(confined)
    ? confined
    : (confined && Array.isArray(confined.argv) ? confined.argv : null);
  if (!argv || argv.length === 0) {
    return { ok: false, stage: "sandbox", reason: "沙箱没有返回可执行 argv", command: commandTextOf(proposal) };
  }
  const enforcement = (confined && confined.enforcement) || null;

  // ④ 启动（不经 shell）
  const timeoutMs = timeoutOverrideMs != null
    ? Math.max(50, Number(timeoutOverrideMs))
    : clampTimeout(proposal && proposal.timeoutMs);
  const startedAt = Date.now();

  const outcome = await new Promise((done) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 必须把已捕获的输出一起带出去：漏了它，调用方永远拿到空 stdout
      done({ ...value, stdout, stderr, timedOut, durationMs: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, spawnImpl);
      // 给 kill 一点时间，再兜底收尾
      setTimeout(() => finish({ exitCode: null, signal: "SIGKILL" }), 500);
    }, timeoutMs);

    try {
      child = spawnImpl(argv[0], argv.slice(1), {
        cwd,
        stdio: ["ignore", "pipe", "pipe"], // 禁交互输入
        windowsHide: true,
        shell: false,
        ...(process.platform === "win32" ? {} : { detached: true }), // 独立进程组，便于整树清理
      });
    } catch (error) {
      finish({ exitCode: null, signal: null, spawnError: String((error && error.message) || error) });
      return;
    }
    if (child.stdout) child.stdout.on("data", (chunk) => { stdout = appendCapped(stdout, String(chunk)); });
    if (child.stderr) child.stderr.on("data", (chunk) => { stderr = appendCapped(stderr, String(chunk)); });
    child.on("error", (error) => finish({ exitCode: null, signal: null, spawnError: String((error && error.message) || error) }));
    child.on("close", (code, signal) => finish({ exitCode: code, signal }));
  });

  const out = truncateOutput(outcome.stdout);
  const err = truncateOutput(outcome.stderr);
  return {
    ok: outcome.exitCode === 0 && !outcome.timedOut && !outcome.spawnError,
    stage: "run",
    command: commandTextOf(proposal),
    executable: normalizeExecutable(executable),
    exitCode: outcome.exitCode,
    signal: outcome.signal || null,
    timedOut: Boolean(outcome.timedOut),
    durationMs: outcome.durationMs,
    stdout: out.text,
    stderr: err.text,
    truncated: out.truncated || err.truncated,
    enforcement,
    spawnError: outcome.spawnError || null,
    reason: outcome.timedOut
      ? `执行超时（${timeoutMs}ms），已终止进程树`
      : (outcome.spawnError || (outcome.exitCode === 0 ? null : `退出码 ${outcome.exitCode}`)),
  };
}
