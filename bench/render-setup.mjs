/**
 * 渲染「新建群聊」向导（用于视觉确认）。
 * 与其它渲染脚本同一思路：抽真实组件 + 真实样式，不手写仿制品。
 *
 * 运行：node bench/render-setup.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "lib/client.js"), "utf8");

function sliceObject(text, name) {
  const marker = "const " + name + " = {";
  const index = text.indexOf(marker);
  if (index < 0) throw new Error("找不到 " + name);
  const braceStart = text.indexOf("{", index);
  let depth = 0;
  for (let i = braceStart; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(index, i + 2);
    }
  }
  throw new Error(name + " 大括号不配对");
}

const tSource = sliceObject(source, "T");
const sSource = sliceObject(source, "S");
const iconStart = source.indexOf("    const ICONS = {");
const iconEnd = source.indexOf("    const V = {", iconStart);
const iconSource = source.slice(iconStart, iconEnd);
// 品牌头像那一块也要抽进来，截图才和真实渲染一致
const brandStart = source.indexOf("    const BRANDS = {");
const brandEnd = source.indexOf("    function Chip(", brandStart);
const brandSource = source.slice(brandStart, brandEnd);
const wizardStart = source.indexOf("    const DUTY_OPTIONS = [");
const wizardEnd = source.indexOf("    function HeroEntry", wizardStart);
const wizardSource = source.slice(wizardStart, wizardEnd);

const h = (type, props, ...children) => {
  const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
  if (typeof type === "function") return type({ ...(props || {}), children: kids });
  return { type, props: props || {}, children: kids };
};

const makeUseState = (presets) => {
  let index = 0;
  return (value) => {
    const preset = index < presets.length ? presets[index] : value;
    index += 1;
    return [preset, () => {}];
  };
};

const factory = new Function(
  "h", "useState", "useEffect",
  `${tSource}\n${sSource}\n${iconSource}\n${brandSource}\n${wizardSource}\nreturn { T, S, ICONS, SetupModal };`,
);

const MEMBERS = [
  { key: "a", profileId: "prof-1", name: "技术架构师", capabilities: ["architect"], identity: "擅长系统架构设计、技术选型与工程可行性评估，关注长期演进与成本。", role: "主张", duty: "提出可执行的方案或技术路线\n说明关键假设、依据与代价\n回应其他成员的挑战与质疑\n根据新证据及时修正方案", provider: "gateway", model: "deepseek-v4-flash", override: false },
  { key: "b", profileId: "prof-2", name: "风险分析师", capabilities: ["risk"], identity: "专注失败场景与边界条件，习惯先问「哪里会坏」。", role: "反驳", duty: "找出方案里不成立的地方\n指出边界条件与失败场景\n要求给出可验证的依据\n被证据说服时明确收回", provider: "gateway", model: "glm-5.3", override: false },
  { key: "c", profileId: "prof-3", name: "验证工程师", capabilities: ["testing"], identity: "只关心能不能验证、怎么验收。", role: "验收", duty: "只问能不能验证、怎么验收\n给出明确的验收标准\n确认证据是否足以支撑结论\n不代替主管拍板", provider: "gateway", model: "glm-5.3", override: true },
];

const presets = [
  2,
  [{ id: "prof-1" }, { id: "prof-2" }, { id: "prof-3" }],
  [{ id: "gateway", name: "gateway", models: [{ id: "m1", name: "deepseek-v4-flash" }] }],
  MEMBERS,
  "a",
  "detail",
  "缓存用 Redis 还是进程内缓存",
  "review", "collaborative", "standard", false, "",
];

const { T, S, ICONS, SetupModal } = factory(h, makeUseState(presets), () => {});
const tree = SetupModal({ onClose() {}, onStart() {} });

/* ---------------- 渲染树 → HTML ---------------- */

const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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

// SVG 属性：viewBox 保持驼峰，其余转 kebab
const SVG_ATTR = new Set(["viewBox", "fill", "stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin", "cx", "cy", "r", "d", "x", "y", "width", "height", "rx", "points", "transform", "href", "preserveAspectRatio", "opacity"]);
const attrOf = (key, value) => {
  if (!SVG_ATTR.has(key)) return null;
  const keepCamel = key === "viewBox" || key === "preserveAspectRatio";
  const name = keepCamel ? key : key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
  return `${name}="${esc(value)}"`;
};

const toHtml = (node) => {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return esc(node);
  if (Array.isArray(node)) return node.map(toHtml).join("");
  const tag = typeof node.type === "string" ? node.type : "div";
  const ns = tag === "svg" ? ' xmlns="http://www.w3.org/2000/svg"' : "";
  const props = node.props || {};
  const attrs = [];
  for (const [key, value] of Object.entries(props)) {
    if (key === "style" || key === "children") continue;
    const attr = attrOf(key, value);
    if (attr) attrs.push(attr);
  }
  if (props.title) attrs.push(` title="${esc(props.title)}"`);
  if (typeof props.onClick === "function") attrs.push(' class="clickable"');
  // 表单控件的属性要原样带出去，否则 <input type=checkbox> 会退化成文本框
  if (props.type) attrs.push(` type="${esc(props.type)}"`);
  if (props.disabled) attrs.push(" disabled");
  if (props.checked) attrs.push(" checked");
  if (props.placeholder) attrs.push(` placeholder="${esc(props.placeholder)}"`);
  if (props.rows) attrs.push(` rows="${esc(props.rows)}"`);
  if (props.maxLength) attrs.push(` maxlength="${esc(props.maxLength)}"`);
  if (tag === "option" && props.value !== undefined) attrs.push(` value="${esc(props.value)}"`);
  // HTML 的 textarea / select 没有 value 属性语义，内容要放进标签里
  const inner = tag === "textarea"
    ? esc(props.value === undefined ? "" : props.value)
    : toHtml(node.children);
  return `<${tag}${ns}${styleOf(props.style)}${attrs.length ? " " + attrs.join(" ") : ""}>${inner}</${tag}>`;
};

writeFileSync(join(here, "setup.html"), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<style>
  body { margin:0; background:#eef0f3; font-family:"Microsoft YaHei","PingFang SC",sans-serif; padding:18px; }
  .overlay { position:static !important; display:block !important; background:transparent !important; padding:0 !important; }
  .clickable { cursor:pointer; }
  button, select, textarea, input { font-family:inherit; }
  svg { display:block; }
</style></head><body>${toHtml(tree)}</body></html>`, "utf8");

console.log("生成 setup.html");
