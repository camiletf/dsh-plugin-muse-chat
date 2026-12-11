#!/usr/bin/env node
/**
 * 发布前自动检查：版本/文件/语法/预设。
 * 用法：node scripts/check-release.mjs [--full]
 *   --full 额外跑 npm test
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const full = process.argv.includes("--full");
const results = [];
const check = (name, run) => {
  try {
    const detail = run();
    results.push({ name, ok: true, detail: detail || "" });
  } catch (error) {
    results.push({ name, ok: false, detail: String((error && error.message) || error) });
  }
};

const read = (rel) => readFileSync(join(root, rel), "utf8");

check("package.json 版本是 semver", () => {
  const pkg = JSON.parse(read("package.json"));
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error(`版本不合法：${pkg.version}`);
  const files = pkg.files || [];
  for (const need of ["lib", "cordis.patch.yml", "CHANGELOG.md", "docs"]) {
    if (!files.includes(need)) throw new Error(`files 里缺少 ${need}`);
  }
  return pkg.version;
});

check("必需文件存在", () => {
  const need = ["lib/index.js", "lib/client.js", "cordis.patch.yml", "README.md", "CHANGELOG.md", "docs/RELEASE.md"];
  const runtime = readdirSync(join(root, "lib/runtime")).filter((name) => name.endsWith(".js"));
  if (runtime.length < 10) throw new Error(`runtime 模块过少：${runtime.length}`);
  const missing = need.filter((rel) => !existsSync(join(root, rel)));
  if (missing.length > 0) throw new Error(`缺少：${missing.join(", ")}`);
  return `${need.length} 个文件 + ${runtime.length} 个 runtime 模块`;
});

check("lib 下所有 js 通过语法检查", () => {
  const files = ["lib/index.js", "lib/client.js", "lib/engine.js",
    ...readdirSync(join(root, "lib/runtime")).filter((n) => n.endsWith(".js")).map((n) => `lib/runtime/${n}`)];
  for (const rel of files) {
    const run = spawnSync(process.execPath, ["--check", join(root, rel)], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`${rel}: ${run.stderr.split("\n")[0]}`);
  }
  return `${files.length} 个文件`;
});

check("预设与插件行", () => {
  const yml = read("cordis.patch.yml");
  if (!yml.includes("dsh-plugin-muse-chat")) throw new Error("缺少插件行");
  if (!yml.includes("preset-muse-member")) throw new Error("缺少 preset-muse-member");
  if (/dsh-subprocess-local|dsh-working-directory/.test(yml)) {
    throw new Error("预设里注册了服务提供者，会让宿主报 has been registered");
  }
  if (!yml.includes("muse-member")) throw new Error("预设 id 不对");
  return "插件行 + 只读预设都在，且没有服务注册";
});

check("展示资源：locale / icon / detail", () => {
  const pkg = JSON.parse(read("package.json"));
  const exportsMap = pkg.exports || {};
  if (!exportsMap["./locale/*.json"]) throw new Error("exports 缺少 ./locale/*.json");
  if (!exportsMap["./icon"]) throw new Error("exports 缺少 ./icon");
  const files = pkg.files || [];
  for (const need of ["locale/*.json", "icon.svg"]) {
    if (!files.includes(need)) throw new Error(`files 里缺少 ${need}`);
  }
  const client = pkg.dsh && pkg.dsh.client;
  if (!client || client.platform !== "web") throw new Error("dsh.client.platform 不是 web");
  if (client.immediately !== true) throw new Error("dsh.client.immediately 不是 true");

  const seen = [];
  for (const locale of ["en", "zh"]) {
    const data = JSON.parse(read(`locale/${locale}.json`));
    const meta = (data && data.meta) || {};
    for (const key of ["title", "description", "detail"]) {
      if (typeof meta[key] !== "string" || !meta[key].trim()) {
        throw new Error(`locale/${locale}.json 缺少 meta.${key}`);
      }
    }
    if (!meta.detail.startsWith("docs/") || !meta.detail.endsWith(".md")) {
      throw new Error(`locale/${locale}.json 的 meta.detail 必须是 docs/ 下的 .md`);
    }
    if (!existsSync(join(root, meta.detail))) throw new Error(`meta.detail 指向的文件不存在：${meta.detail}`);
    const lines = read(meta.detail).split(/\r?\n/).filter((line) => line.trim());
    if (lines.length !== 1 || !/^!\[[^\]]+\]\([^)]+\)$/.test(lines[0].trim())) {
      throw new Error(`${meta.detail} 必须是「只有一行图片」的详情页，实际 ${lines.length} 行`);
    }
    const image = lines[0].trim().replace(/^.*\(/, "").replace(/\)$/, "");
    if (!existsSync(join(root, "docs", image))) throw new Error(`详情图不存在：docs/${image}`);
    seen.push(meta.detail);
  }
  return `locale/en + locale/zh + icon.svg + ${seen.join(" / ")}`;
});

check("icon.svg 可解码、尺寸合规", () => {
  const text = read("icon.svg");
  if (!/<svg[\s>]/.test(text)) throw new Error("不是 SVG");
  if (/<script|on\w+\s*=|<foreignObject|<text/i.test(text)) throw new Error("含脚本/事件/文字等不允许的内容");
  if (!/width="36"/.test(text) || !/height="36"/.test(text)) throw new Error("应为 36×36");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > 256 * 1024) throw new Error(`超过 256 KiB：${bytes} bytes`);
  return `${bytes} bytes`;
});

check("README 界面截图存在且被引用", () => {
  const readme = read("README.md");
  const shots = ["overview.png", "dreaming.png", "shared.png"];
  for (const name of shots) {
    const path = join(root, "docs/screenshots", name);
    if (!existsSync(path)) throw new Error(`缺少 docs/screenshots/${name}`);
    const bytes = readFileSync(path);
    if (bytes.length < 10_000) throw new Error(`截图过小：${name}`);
    if (bytes[0] !== 0x89 || bytes.toString("ascii", 1, 4) !== "PNG") throw new Error(`不是 PNG：${name}`);
    if (!readme.includes(name)) throw new Error(`README 未引用 ${name}`);
  }
  return `${shots.length} 张 PNG`;
});

if (full) {
  check("npm test", () => {
    const run = spawnSync("npm", ["test"], { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
    const out = `${run.stdout || ""}\n${run.stderr || ""}`;
    const pass = /(?:^|\s)pass (\d+)/.exec(out);
    const fail = /(?:^|\s)fail (\d+)/.exec(out);
    if (run.status !== 0) throw new Error(`测试失败：pass ${pass && pass[1]} / fail ${fail && fail[1]}`);
    return `pass ${pass ? pass[1] : "?"} / fail ${fail ? fail[1] : "?"}`;
  });
}

for (const item of results) {
  console.log(`${item.ok ? "✅" : "❌"} ${item.name}${item.detail ? " — " + item.detail : ""}`);
}
console.log("");
console.log("手工检查（见 docs/RELEASE.md）：");
console.log("  7. 测试：npm test 全绿");
console.log("  8. 界面：讨论页签 / Plan 选择 / 暂停继续 / 任务台账 / 生成快照下载");
console.log("  9. 展示：插件管理器里确认标题/描述/图标/详情图（中英各一次）");
console.log(" 10. 打包：npm pack --dry-run 核对文件清单（不含 test/bench/旧 tgz）");
console.log(" 11. 迁移：旧 muse-chat-rooms.json 应变成 .bak，抽查房间消息数未变");
console.log(" 12. 回滚预案：降级前把 .bak 改回原名");
console.log(" 13. 提交：git commit 带版本号，CHANGELOG 有对应条目");
console.log(" 14. 演示：截图更新到 docs/screenshots/overview.png");

const failed = results.filter((item) => !item.ok);
if (failed.length > 0) {
  console.error(`\n有 ${failed.length} 项没通过`);
  process.exit(1);
}
console.log("\n自动检查全部通过");
