/**
 * 把真实组件的渲染结果转成静态 HTML（用于截图验证）。
 *
 * 为什么这样做：DSH 的 SPA 在 headless 里渲染不出来（白屏），
 * 但如果只截图一个手写仿制品，就证明不了组件本身能跑。
 *
 * 这里的做法是：
 *   · 从 lib/client.js 抽出真实的 T（主题 token）、V（样式表）、MemoryPanel（组件）；
 *   · 用最小 React 垫片把组件真正执行一遍，拿到渲染树；
 *   · 把渲染树里的 style 对象原样写进 HTML。
 * 唯一手写的部分是最外层容器。
 *
 * 运行：node bench/render-panel-views.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "lib/client.js"), "utf8");

/** 从 `const NAME = {` 开始，按大括号配对截取整个字面量语句。 */
function sliceObject(text, name) {
  const marker = `const ${name} = {`;
  const start = text.indexOf(marker);
  if (start < 0) throw new Error(`找不到 ${name}`);
  const braceStart = text.indexOf("{", start);
  let depth = 0;
  for (let index = braceStart; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 2); // 含结尾分号
    }
  }
  throw new Error(`${name} 大括号不配对`);
}

const tSource = sliceObject(source, "T");
const vSource = sliceObject(source, "V");
const panelStart = source.indexOf("    const MEM_KIND_LABEL = {");
const panelEnd = source.indexOf("    /** v1.0：结论卡外面包一层", panelStart);
const panelSource = source.slice(panelStart, panelEnd);

/* ---------------- 最小 React 垫片 ---------------- */

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
});

const makeUseState = (presets) => {
  let index = 0;
  return () => {
    const value = presets[index];
    index += 1;
    return [value, () => {}];
  };
};

const build = (presets) => {
  const factory = new Function(
    "h", "useState", "ICONS",
    `${tSource}\n${vSource}\n${panelSource}\nreturn { T, V, MemoryPanel };`,
  );
  const icons = new Proxy({}, { get: () => () => null });
  return factory(h, makeUseState(presets), icons);
};

/* ---------------- 渲染树 → HTML ---------------- */

const esc = (text) => String(text)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** React 会把数字样式的值补成 px；无单位的属性除外。 */
const UNITLESS = new Set([
  "flex", "flexGrow", "flexShrink", "opacity", "zIndex", "fontWeight",
  "lineHeight", "order", "gridRow", "gridColumn",
]);

const styleOf = (style) => {
  if (!style || typeof style !== "object") return "";
  const parts = [];
  for (const [key, value] of Object.entries(style)) {
    if (value === undefined || value === null || typeof value === "function") continue;
    const cssKey = key.startsWith("--") ? key : key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
    const cssValue = (typeof value === "number" && !UNITLESS.has(key)) ? value + "px" : value;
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

/* ---------------- 演示数据（覆盖各类关系） ---------------- */

const memories = [
  {
    id: "m-old", kind: "decision", status: "superseded", title: "缓存定用进程内缓存",
    claimedBy: "架构师", quote: "进程内缓存够用，不必引外部组件",
    tags: ["缓存"], supersededBy: "m-new", relatedIds: [], sourceRefs: ["msg-1"],
    supportingTopics: ["tp1"], createdAt: "2026-11-25T07:00:00.000Z",
  },
  {
    id: "m-new", kind: "decision", status: "active", title: "改用 Redis 作为共享缓存",
    claimedBy: "架构师", quote: "多进程下进程内缓存会不一致",
    tags: ["缓存", "redis"], supersedes: "m-old", relatedIds: ["m-fact"],
    sourceRefs: ["msg-2"], supportingTopics: ["tp1"], createdAt: "2026-11-25T07:30:00.000Z",
  },
  {
    id: "m-fact", kind: "fact", status: "active", title: "journal.js 坏行会被 continue 跳过",
    claimedBy: "风险官", quote: "JSON.parse 报错后执行 continue，直接跳过该行",
    tags: ["journal"], relatedIds: ["m-new"], sourceRefs: ["msg-3"], supportingTopics: ["tp1"],
    evidenceRefs: [
      { tool: "glob", target: "**/dsh-plugin-muse-chat/lib/runtime/journal.js" },
      { tool: "read", target: "plugins/dsh-plugin-muse-chat/lib/runtime/journal.js" },
    ],
    promotedFrom: "claim", createdAt: "2026-11-25T08:00:00.000Z",
  },
  {
    id: "m-risk", kind: "claim", status: "disputed", title: "Redis 多一跳网络，抖动时更慢",
    claimedBy: "风险官", quote: "Redis 多一跳网络，抖动时比进程内还慢",
    tags: ["缓存", "风险"], relatedIds: ["m-new"], sourceRefs: ["msg-4"],
    supportingTopics: ["tp1"], createdAt: "2026-11-25T08:20:00.000Z",
  },
  {
    id: "m-open", kind: "open", status: "active", title: "缓存数据范围还没定",
    claimedBy: "风险官", quote: "到底缓存哪些数据，还没结论",
    tags: ["缓存"], relatedIds: [], sourceRefs: ["msg-4"], supportingTopics: ["tp1"],
    createdAt: "2026-11-25T08:30:00.000Z",
  },
  {
    id: "m-insight", kind: "insight", status: "active", title: "缓存 的 3 条要点",
    claimedBy: "", quote: "", tags: ["缓存"],
    consolidates: ["m-old", "m-new", "m-risk"], relatedIds: [], sourceRefs: [],
    supportingTopics: ["tp1"], createdAt: "2026-11-25T09:00:00.000Z",
  },
];

const topics = [{ id: "tp1", title: "缓存方案：进程内还是 Redis", state: "concluded" }];
const messages = [
  { id: "msg-1", name: "架构师", kind: "result", text: "进程内缓存够用，不必引外部组件" },
  { id: "msg-2", name: "架构师", kind: "result", text: "多进程下进程内缓存会不一致，改用 Redis" },
  { id: "msg-3", name: "风险官", kind: "result", text: "JSON.parse 报错后执行 continue，直接跳过该行" },
  { id: "msg-4", name: "风险官", kind: "result", text: "Redis 多一跳网络，抖动时比进程内还慢" },
];
const interactions = [
  { id: "ix1", kind: "challenge", from: "风险官", to: "架构师", quote: "Redis 多一跳网络，抖动时比进程内还慢" },
  { id: "ix2", kind: "support", from: "架构师", to: "风险官", quote: "同意先分数据" },
];

/**
 * 有真实房间 JSON 时优先用它：验证的是「真实数据 → 真实组件」，
 * 而不是我编的夹具。
 */
const realRoomPath = process.argv[2];
// 去掉 BOM：Windows 上用 PowerShell 存的文件常带 ﻿，JSON.parse 会直接拒
const room = realRoomPath
  ? JSON.parse(readFileSync(realRoomPath, "utf8").replace(/^\uFEFF/, ""))
  : null;

const props = room
  ? {
      memories: room.memories || [],
      events: room.memoryEvents || [],
      topics: room.topics || [],
      messages: room.messages || [],
      interactions: room.interactions || [],
      onClose() {},
    }
  : { memories, events: [], topics, messages, interactions, onClose() {} };

// 详情视图要聚焦到「有关系的那一条」，真实房间就从第一条有关系的开始
const focusId = (() => {
  if (!room) return "m-new";
  const list = props.memories;
  const hasEdge = list.find((item) =>
    item && (item.supersedes || item.supersededBy || (item.relatedIds || []).length > 0
      || (item.consolidates || []).length > 0));
  return hasEdge ? hasEdge.id : (list[0] && list[0].id) || null;
})();

/* ---------------- 生成视图 ---------------- */

const listTree = build(["live", "all", []]).MemoryPanel(props);
const detailTree = build(["live", "all", focusId ? [focusId] : []]).MemoryPanel(props);
// 有证据（evidenceRefs）的那条单独出一张
const evidenceId = (props.memories.find((item) => item && (item.evidenceRefs || []).length > 0) || {}).id;
const factTree = evidenceId ? build(["live", "all", [evidenceId]]).MemoryPanel(props) : null;

const shell = (title, tree, note) => `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<style>
  body { margin:0; background:#fff; font-family:"Microsoft YaHei","PingFang SC",sans-serif; padding:16px 20px; width:820px; }
  .label { font-size:12px; color:#979da6; margin:0 0 8px; line-height:1.6; }
  .clickable { cursor:pointer; }
  .card { border:1px solid rgba(0,0,0,.08); border-radius:10px; overflow:hidden; margin-bottom:14px; }
  button { font-family:inherit; }
</style></head><body>
<p class="label">${esc(title)}</p>
<div class="card">${toHtml(tree)}</div>
<p class="label">${esc(note)}</p>
</body></html>`;

writeFileSync(join(here, "view-list.html"), shell(
  "① 列表：有关系标记的条目整行可点",
  listTree,
  "「可展开关系 6」和每条后面的「关系 N」来自真实的关系索引计算",
), "utf8");

writeFileSync(join(here, "view-detail.html"), shell(
  "② 关系详情：新决策（点箭头可穿到被取代的旧决策）",
  detailTree,
  "取代 / 关联 / 讨论段 / 出处发言 / 立场，全部来自 room 里的真实字段",
), "utf8");

if (factTree) writeFileSync(join(here, "view-fact.html"), shell(
  "③ 关系详情：fact 的证据来源",
  factTree,
  "证据是他自己读到的东西——不是「已证实为真」，是「他读了它，然后这么说」",
), "utf8");

console.log("生成 3 个视图 HTML");
