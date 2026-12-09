/**
 * E3 受限命令执行的**策略层**：纯逻辑，无 IO，可穷举测试。
 *
 * 定位：受限开发命令，不是通用 Shell。
 *
 * 两条铁律：
 *   · 命令必须是 `executable + args[]`，永不经 shell 拼接
 *   · 白名单是**默认拒绝**——不在名单上的可执行文件一律不许
 *
 * 已知缺口（必须显式承认，不许假装）：**网络不在 DSH 沙箱的治理范围内**。
 * 所以这里对已知联网命令做程序级拒绝，但这不是内核强制。
 * 见 docs/specs/e3-sandbox-verification.md。
 */

export const EXEC_LIMITS = {
  /** 默认超时：2 分钟 */
  timeoutMs: 120_000,
  /** 硬上限：10 分钟。提议里写更大的值会被压到这个数 */
  maxTimeoutMs: 600_000,
  /** stdout / stderr 各自的抓取上限 */
  outputBytes: 64 * 1024,
  /** 参数个数与单个参数长度上限（防"把整个脚本塞进 -e"） */
  maxArgs: 32,
  maxArgChars: 2_000,
};

/**
 * 允许的可执行文件白名单（默认拒绝）。
 *
 * 只放**开发时真正会用到**的：构建、测试、看代码。
 * 不放包管理器（install 会联网）、不放网络工具、不放 shell。
 */
export const ALLOWED_EXECUTABLES = new Set([
  // Node 生态
  "node", "npm", "npx", "pnpm", "yarn",
  // 测试与构建
  "pytest", "python", "python3", "tsc", "vitest", "jest", "mocha", "go", "cargo", "rustc", "make",
  // 查看与检索（只读类，安全）
  "git", "rg", "grep", "ls", "cat", "wc", "head", "tail", "find", "tree", "diff",
  // Windows 上常见等价物
  "cmd", "powershell", "pwsh",
]);

/** 子命令级别的禁止（可执行文件在白名单里，但这些子命令不许）。 */
export const DENIED_SUBCOMMANDS = {
  git: ["push", "clean", "reset", "checkout", "rebase", "filter-branch", "gc", "prune"],
  npm: ["install", "i", "ci", "publish", "add", "uninstall", "update"],
  pnpm: ["install", "i", "add", "publish", "update", "dlx"],
  yarn: ["install", "add", "publish", "upgrade"],
  npx: [], // npx 会下载并执行任意包，见下面单独处理
};

/**
 * 一律拒绝的命令：联网、破坏性、或能逃出"一条命令"的语义。
 *
 * 联网这一类是**程序级缓解**，不是沙箱强制——壳里的 `curl` 拦得住，
 * `node -e "require('https')..."` 拦不住。这一点必须写在审批页上。
 */
export const DENIED_EXECUTABLES = new Set([
  // 网络
  "curl", "wget", "ssh", "scp", "sftp", "ftp", "telnet", "nc", "ncat", "netcat", "ping", "nslookup",
  // 破坏性
  "rm", "rmdir", "del", "erase", "format", "shutdown", "reboot", "mkfs", "dd",
  // 权限/账户
  "chmod", "chown", "icacls", "takeown", "sudo", "su", "runas",
  // 进程管理（能杀掉宿主）
  "kill", "killall", "taskkill", "pkill",
  // 会联网的包管理器
  "pip", "pip3", "conda", "apt", "apt-get", "yum", "dnf", "brew", "choco", "winget",
]);

/** 危险参数片段：即使命令在白名单里，这些片段也拒绝（能做任意代码执行的）。 */
const DANGEROUS_ARG_PATTERNS = [
  /^-e$/i, /^--eval$/i, /^-c$/i, /^--command$/i, // node -e / python -c 的形态
  /^-exec$/i, /^-execdir$/i, // find -exec
  /^-delete$/i, // find -delete
  /^--force$/i,
];

/** 归一化可执行文件名（去掉路径与 .exe）。 */
export function normalizeExecutable(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const base = raw.split(/[\\/]/).pop() || "";
  return base.replace(/\.exe$/i, "").toLowerCase();
}

/** 校验一条 exec 提议。返回 { ok, reason }。 */
export function validateExec({ executable, args = [], cwd = "" } = {}) {
  const name = normalizeExecutable(executable);
  if (!name) return { ok: false, reason: "缺少可执行文件名" };
  if (!Array.isArray(args)) return { ok: false, reason: "args 必须是数组（不允许命令字符串）" };
  if (args.length > EXEC_LIMITS.maxArgs) {
    return { ok: false, reason: `参数太多（${args.length}，上限 ${EXEC_LIMITS.maxArgs}）` };
  }
  for (const arg of args) {
    if (typeof arg !== "string") return { ok: false, reason: "每个参数都必须是字符串" };
    if (arg.length > EXEC_LIMITS.maxArgChars) {
      return { ok: false, reason: `单个参数超过 ${EXEC_LIMITS.maxArgChars} 字` };
    }
    // 参数里出现换行/控制字符：典型的多命令走私
    if (/[\u0000-\u001f\u007f]/.test(arg)) return { ok: false, reason: "参数里出现控制字符" };
  }
  if (String(cwd || "").includes("\u0000")) return { ok: false, reason: "cwd 非法" };

  if (DENIED_EXECUTABLES.has(name)) {
    return { ok: false, reason: `${name} 在禁止清单里（网络或破坏性命令）` };
  }
  if (!ALLOWED_EXECUTABLES.has(name)) {
    return { ok: false, reason: `${name} 不在允许清单里（默认拒绝）` };
  }
  // npx 会下载并执行任意包 —— 等同于联网 + 任意代码执行
  if (name === "npx") return { ok: false, reason: "npx 会下载并执行任意包，不在允许范围" };

  const sub = (args[0] || "").toLowerCase();
  const deniedSubs = DENIED_SUBCOMMANDS[name];
  if (Array.isArray(deniedSubs) && deniedSubs.includes(sub)) {
    return { ok: false, reason: `${name} ${sub} 被禁止（会改动仓库或联网）` };
  }
  for (const arg of args) {
    if (DANGEROUS_ARG_PATTERNS.some((pattern) => pattern.test(arg))) {
      return { ok: false, reason: `参数 ${arg} 危险（可执行任意代码）` };
    }
  }
  return { ok: true, reason: null };
}

/** 超时收口：提议给多少都夹在 [1s, 600s] 之间。 */
export function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return EXEC_LIMITS.timeoutMs;
  return Math.max(1_000, Math.min(EXEC_LIMITS.maxTimeoutMs, Math.floor(n)));
}

/** 展示用命令文本：可执行文件 + 参数，**原样**，不加引号美化。 */
export function commandTextOf(proposal) {
  const name = proposal && proposal.executable ? String(proposal.executable) : "";
  const args = Array.isArray(proposal && proposal.args) ? proposal.args : [];
  return [name, ...args].filter(Boolean).join(" ");
}

/**
 * 输出截断：保留头尾，中间标记。
 *
 * 为什么保头尾：报错通常在尾部，而"跑的是什么/开局输出"在头部；
 * 只留头会丢掉退出原因，只留尾会丢掉上下文。
 */
export function truncateOutput(text, limit = EXEC_LIMITS.outputBytes) {
  const value = String(text || "");
  if (value.length <= limit) return { text: value, truncated: false };
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return {
    text: value.slice(0, head) + `\n…[truncated ${value.length - limit} chars]…\n` + value.slice(value.length - tail),
    truncated: true,
  };
}

/** 存进房间的执行结果上限：房间是 JSONL 存储，不能把 64KB 原样塞进去。 */
export const STORED_OUTPUT_BYTES = 8 * 1024;

/**
 * 把执行结果收敛成"可以长期保存"的形态。
 *
 * 为什么不直接存 64KB：房间是追加写的 JSONL，一条命令几十 KB 会把文件撑爆；
 * 而人要看的通常是错误尾部 + 头几行。这里各留 8KB，够定位问题。
 */
export function storedExecResult(outcome, limit = STORED_OUTPUT_BYTES) {
  if (!outcome) return null;
  return {
    exitCode: outcome.exitCode == null ? null : outcome.exitCode,
    timedOut: Boolean(outcome.timedOut),
    durationMs: outcome.durationMs || 0,
    truncated: Boolean(outcome.truncated),
    stdout: truncateOutput(outcome.stdout || "", limit).text,
    stderr: truncateOutput(outcome.stderr || "", limit).text,
    reason: outcome.reason || null,
  };
}
