/**
 * 群聊成员用的只读文件工具（read / glob / grep）。
 *
 * 为什么要自己实现这三个：
 *   预设里的 tool-fs 把 read/glob/grep 注册成 scoped 工具，而 tools.restrict({ allow })
 *   对所有层生效——收口权限时会把 scoped 的读工具一起挡掉，成员就读不了本地文件。
 *   deny 又挡不住同样是 scoped 的 rw_write_file / rw_exec / ssh_exec。
 *
 *   这三个工具注册成**全局工具**，于是：
 *     · 能写进 restrict 的 allow 清单（全局工具才有资格）；
 *     · 成员既有本地读，又拿不到任何写/执行能力；
 *     · 普通会话仍用 tool-fs 的 scoped 版（scoped shadows global），行为不变。
 *
 * 为什么不用 defineTool：插件以 link: 方式安装在 workspace 时，Node 解析不到
 * 宿主的 @deepseek-ai/dsh-tools（第三方插件能 import 是因为它装在 profile/node_modules 下）。
 * ctx.tools.register() 只校验 definition.name / output.schema / output.render，不要求 defineTool，
 * 所以这里直接手写 definition —— 发布到插件市场后也不会因为模块解析方式不同而坏掉。
 *
 * 参数签名照抄 DSH 原生 read/glob/grep，成员的用法不变。
 * 路径解析走 ctx.workingDirectory.ensure(exec.agent)，和 tool-fs 一致。
 */

import { open, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

/** 单次读取上限：超过就拒绝，避免把整个大文件塞进上下文。 */
const MAX_READ_BYTES = 2 * 1024 * 1024;
/** glob 递归上限，防止在超大仓库里卡住。 */
const MAX_GLOB_ENTRIES = 20000;
const MAX_GLOB_RESULTS = 500;
/** grep 上限。 */
const MAX_GREP_FILES = 2000;
const MAX_GREP_MATCHES = 100;
const MAX_GREP_BYTES = 1024 * 1024;
/** 明显是二进制或不值得搜的目录。 */
const SKIP_DIRS = new Set([".git", "node_modules", ".pnpm-store", "dist", "build", ".cache"]);
const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|zst|7z|rar|mp4|mp3|wav|woff2?|ttf|otf|so|dll|exe|bin|class|jar)$/i;

/** 通配符 → 正则。支持 ** / * / ?，够成员用。 */
export function globToRegExp(glob) {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      index += 1;
      if (glob[index + 1] === "/") {
        index += 1;
        out += "(?:.*/)?";
      } else {
        out += ".*";
      }
      continue;
    }
    if (char === "*") { out += "[^/]*"; continue; }
    if (char === "?") { out += "[^/]"; continue; }
    if ("\\^$.|+()[]{}".includes(char)) { out += "\\" + char; continue; }
    out += char;
  }
  return new RegExp(`^${out}$`);
}

/** 无 "/" 的模式按 basename 在任意深度匹配，和原生 glob 的说明一致。 */
export function matchesGlob(path, glob) {
  const normalized = String(path).replace(/\\/g, "/");
  if (!glob.includes("/")) return globToRegExp(glob).test(basename(normalized));
  return globToRegExp(glob).test(normalized);
}

/** 会话当前目录；拿不到就退回进程 cwd（至少路径是确定的）。 */
async function resolveCwd(ctx, exec) {
  try {
    if (exec && exec.agent !== undefined) {
      const workingDirectory = ctx.get("workingDirectory");
      if (workingDirectory && typeof workingDirectory.ensure === "function") {
        const cwd = await workingDirectory.ensure(exec.agent, exec.signal);
        if (typeof cwd === "string" && cwd) return cwd;
      }
    }
  } catch (error) { /* 退回进程 cwd */ }
  return process.cwd();
}

const resolveTarget = (cwd, target) => (isAbsolute(target) ? target : resolve(cwd, target));
const displayPath = (cwd, target) => {
  try {
    const rel = relative(cwd, target);
    return rel && !rel.startsWith("..") ? rel.replace(/\\/g, "/") : target;
  } catch (error) {
    return target;
  }
};

/** 递归遍历，返回文件绝对路径（跳过依赖目录和明显二进制）。 */
async function walkFiles(root, limit) {
  const out = [];
  const queue = [root];
  let visited = 0;
  while (queue.length > 0 && out.length < limit) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      visited += 1;
      if (visited > limit * 4) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SKIP_EXT.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

const textResult = (text) => [{ type: "text", text }];

/**
 * 注册三个只读工具（全局）。
 * @param {object} ctx - 插件上下文
 * @returns {{registered: string[], error?: string}}
 */
export function registerReadOnlyTools(ctx) {
  const tools = (() => {
    try { return ctx && typeof ctx.get === "function" ? ctx.get("tools") : null; } catch (error) { return null; }
  })();
  if (!tools || typeof tools.register !== "function") {
    return { registered: [], error: "拿不到 tools 服务" };
  }

  const registered = [];
  const tryRegister = (definition) => {
    try {
      tools.register(definition);
      registered.push(definition.name);
    } catch (error) {
      return String((error && error.message) || error);
    }
    return null;
  };

  // ---------------------------------------------------------------- read
  tryRegister({
    name: "read",
    description: "Read a text file from the workspace. Paths resolve against the session working directory.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path to read; relative paths resolve against the session workspace." },
        offset: { type: "number", description: "1-based first line to return. Defaults to 1." },
        limit: { type: "number", description: "Maximum number of lines to return. Defaults to 2000." },
      },
      required: ["file_path"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "number" },
          totalLines: { type: "number" },
          text: { type: "string" },
        },
        required: ["path", "offset", "totalLines", "text"],
        additionalProperties: false,
      },
      render: (_args, value) => textResult(value.text),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const cwd = await resolveCwd(ctx, exec);
      const target = resolveTarget(cwd, String(args.file_path || ""));
      const info = await stat(target);
      if (!info.isFile()) throw new Error(`${displayPath(cwd, target)} 不是文件`);
      if (info.size > MAX_READ_BYTES) {
        throw new Error(`${displayPath(cwd, target)} 有 ${Math.round(info.size / 1024)}KB，超过读取上限，请先缩小范围`);
      }
      const handle = await open(target, "r");
      let raw;
      try { raw = await handle.readFile({ encoding: "utf8" }); } finally { await handle.close(); }
      if (raw.includes("\u0000")) throw new Error(`${displayPath(cwd, target)} 像是二进制文件`);
      const all = raw.split("\n");
      if (all.length > 0 && all[all.length - 1] === "") all.pop();
      const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
      const limit = Math.max(1, Math.min(5000, Math.floor(Number(args.limit) || 2000)));
      const slice = all.slice(offset - 1, offset - 1 + limit);
      const header = `${displayPath(cwd, target)} （共 ${all.length} 行，显示第 ${offset}-${offset + slice.length - 1} 行）`;
      const body = slice.map((line, index) => `${offset + index}| ${line}`).join("\n");
      return {
        path: displayPath(cwd, target),
        offset,
        totalLines: all.length,
        text: slice.length === 0 ? `${header}\n\n（没有内容）` : `${header}\n\n${body}`,
      };
    },
  });

  // ---------------------------------------------------------------- glob
  tryRegister({
    name: "glob",
    description: "Find files by path pattern. A pattern without \"/\" matches the basename at any depth; add a separator to anchor the depth.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. \"**/*.ts\" or \"*.md\"." },
        path: { type: "string", description: "Directory to search. Defaults to the session workspace." },
      },
      required: ["pattern"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          root: { type: "string" },
          matches: { type: "array", items: { type: "string" } },
        },
        required: ["pattern", "root", "matches"],
        additionalProperties: false,
      },
      render: (_args, value) => textResult(
        value.matches.length === 0
          ? `在 ${value.root} 没找到匹配 ${value.pattern} 的文件`
          : `${value.matches.length} 个文件匹配 ${value.pattern}：\n${value.matches.map((item) => "- " + item).join("\n")}`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const cwd = await resolveCwd(ctx, exec);
      const pattern = String(args.pattern || "").trim();
      if (!pattern) throw new Error("pattern 不能为空");
      const root = args.path ? resolveTarget(cwd, String(args.path)) : cwd;
      const files = await walkFiles(root, MAX_GLOB_ENTRIES);
      const matches = [];
      for (const file of files) {
        const rel = relative(root, file).replace(/\\/g, "/");
        if (!matchesGlob(rel, pattern)) continue;
        matches.push(rel);
        if (matches.length >= MAX_GLOB_RESULTS) break;
      }
      matches.sort();
      return { pattern, root: displayPath(cwd, root), matches };
    },
  });

  // ---------------------------------------------------------------- grep
  tryRegister({
    name: "grep",
    description: "Search file contents with a regular expression.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "File or directory to search. Defaults to the session workspace." },
        include: { type: "string", description: "One glob filter for file names (e.g. \"*.ts\")." },
      },
      required: ["pattern"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          matches: {
            type: "array",
            items: {
              type: "object",
              properties: {
                file: { type: "string" },
                line: { type: "number" },
                text: { type: "string" },
              },
              required: ["file", "line", "text"],
              additionalProperties: false,
            },
          },
        },
        required: ["pattern", "matches"],
        additionalProperties: false,
      },
      render: (_args, value) => textResult(
        value.matches.length === 0
          ? `没有匹配 ${value.pattern} 的内容`
          : value.matches.map((item) => `${item.file}:${item.line} ${item.text}`).join("\n"),
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const cwd = await resolveCwd(ctx, exec);
      const source = String(args.pattern || "");
      if (!source) throw new Error("pattern 不能为空");
      let regex;
      try {
        regex = new RegExp(source, "i");
      } catch (error) {
        throw new Error(`正则不合法：${String((error && error.message) || error)}`);
      }
      const include = args.include ? String(args.include) : null;
      const root = args.path ? resolveTarget(cwd, String(args.path)) : cwd;
      const rootInfo = await stat(root);
      const files = rootInfo.isFile()
        ? [root]
        : (await walkFiles(root, MAX_GREP_FILES)).filter((file) => (include ? matchesGlob(basename(file), include) : true));

      const matches = [];
      for (const file of files.slice(0, MAX_GREP_FILES)) {
        let info;
        try { info = await stat(file); } catch (error) { continue; }
        if (!info.isFile() || info.size > MAX_GREP_BYTES) continue;
        let raw;
        try {
          const handle = await open(file, "r");
          try { raw = await handle.readFile({ encoding: "utf8" }); } finally { await handle.close(); }
        } catch (error) { continue; }
        if (raw.includes("\u0000")) continue;
        const lines = raw.split("\n");
        for (let index = 0; index < lines.length; index += 1) {
          if (!regex.test(lines[index])) continue;
          matches.push({
            file: displayPath(cwd, file),
            line: index + 1,
            text: lines[index].slice(0, 200),
          });
          if (matches.length >= MAX_GREP_MATCHES) break;
        }
        if (matches.length >= MAX_GREP_MATCHES) break;
      }
      return { pattern: source, matches };
    },
  });

  return { registered };
}
