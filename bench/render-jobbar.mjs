/**
 * 渲染 Finalize 任务状态条（用于视觉确认）。
 * 与 render-panel-views.mjs 同样思路：抽真实组件 + 真实样式，不手写仿制品。
 *
 * 运行：node bench/render-jobbar.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "lib/client.js"), "utf8");

function sliceObject(text, name) {
  const marker = `const ${name} = {`;
  const index = text.indexOf(marker);
  if (index < 0) throw new Error(`找不到 ${name}`);
  const braceStart = text.indexOf("{", index);
  let depth = 0;
  for (let i = braceStart; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(index, i + 2);
    }
  }
  throw new Error(`${name} 大括号不配对`);
}

const tSource = sliceObject(source, "T");
const vSource = sliceObject(source, "V");
const jobStart = source.indexOf("    const JOB_ORDER = [");
const jobEnd = source.indexOf("    /** v1.0：结论卡外面包一层", jobStart);
const jobSource = source.slice(jobStart, jobEnd);

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
});

// 注意：源码里有 `const T = {...}`，所以不能把 T/V 当参数传进来（会重名）
const realFactory = new Function(
  "h",
  `${tSource}\n${vSource}\n${jobSource}\nreturn { T, V, JobBar };`,
);
const real = realFactory(h);

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const UNITLESS = new Set(["flex", "flexGrow", "flexShrink", "opacity", "zIndex", "fontWeight", "lineHeight", "order"]);

const styleOf = (style) => {
  if (!style || typeof style !== "object") return "";
  const parts = [];
  for (const [key, value] of Object.entries(style)) {
    if (value === undefined || value === null || typeof value === "function") continue;
    const cssKey = key.startsWith("--") ? key : key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
    const cssValue = typeof value === "number" && !UNITLESS.has(key) ? value + "px" : value;
    parts.push(`${cssKey}:${cssValue}`);
  }
  return parts.length ? ` style="${esc(parts.join(";"))}"` : "";
};

const toHtml = (node) => {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return esc(node);
  if (Array.isArray(node)) return node.map(toHtml).join("");
  const tag = typeof node.type === "string" ? node.type : "div";
  const props = node.props || {};
  const attrs = [];
  if (props.title) attrs.push(` title="${esc(props.title)}"`);
  if (props.type === "button") attrs.push(' type="button"');
  if (typeof props.onClick === "function") attrs.push(' class="clickable"');
  return `<${tag}${styleOf(props.style)}${attrs.join("")}>${toHtml(node.children)}</${tag}>`;
};

const job = (status, over = {}) => ({ status, attempts: 1, runs: 1, written: 0, error: "", ...over });

const scenes = [
  ["全部成功", {
    conclusion: job("succeeded", { written: 2 }),
    memory: job("succeeded", { written: 3 }),
    relation: job("succeeded", { written: 1 }),
  }],
  ["部分完成：记忆失败可重试（真实场景：模型回 markdown）", {
    conclusion: job("succeeded", { written: 2 }),
    memory: job("retryable_failed", { error: "unparsable（模型返回了 markdown）" }),
    relation: job("succeeded", { written: 1 }),
  }],
  ["关系第一次失败，已重试成功", {
    conclusion: job("succeeded", { written: 2 }),
    memory: job("succeeded", { written: 3 }),
    relation: job("retryable_failed", { runs: 2, error: "unparsable" }),
  }],
  ["永久失败：不给无意义的重试入口", {
    conclusion: job("succeeded", { written: 2 }),
    memory: job("permanent_failed", { runs: 3, error: "记忆结构不对" }),
    relation: job("succeeded", { written: 1 }),
  }],
];

const body = scenes.map(([label, jobs]) => {
  const tree = real.JobBar({ jobs, onRetry() {} });
  return `<p class="label">${esc(label)}</p><div class="wrap">${toHtml(tree)}</div>`;
}).join("");

writeFileSync(join(here, "jobbar.html"), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<style>
  body { margin:0; background:#fff; font-family:"Microsoft YaHei","PingFang SC",sans-serif; padding:16px 20px; width:760px; }
  .label { font-size:12px; color:#979da6; margin:14px 0 6px; }
  .label:first-child { margin-top:0; }
  .wrap { border:1px dashed rgba(0,0,0,.08); border-radius:8px; padding:8px 10px; }
  .clickable { cursor:pointer; }
  button { font-family:inherit; }
</style></head><body>${body}</body></html>`, "utf8");

console.log("生成 jobbar.html");
