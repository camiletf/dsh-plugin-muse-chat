/**
 * 模型头像：把三个品牌标记重画成统一规格的矢量。
 *
 * 原图只有几十像素，直接放大会糊；SVG 在任何尺寸下都清晰（这就是「高清」的做法）。
 * 统一规则：
 *   · 同一个 24×24 画布，圆角矩形底片（rx=6）
 *   · 标记居中，视觉重量一致
 *   · 品牌色保留：DeepSeek 蓝鲸 / GLM 黑底白 Z / Kimi 黑底白 K + 蓝点
 *
 * 这个脚本只用来生成对比图检查画得像不像。
 */
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** 三个标记的矢量定义（与 client.js 里保持一致）。 */
const MARKS = {
  deepseek: {
    label: "DeepSeek",
    tile: "#ffffff",
    stroke: "#e3e7f0",
    svg: `
      <path d="M12.8 5.6c3.8 0 6.9 3 7.1 6.7l1.9-1.3c.7-.5 1.6.2 1.3 1l-.9 3.2.9 3.2c.3.8-.6 1.5-1.3 1l-2.4-1.6c-1.3 2.2-3.6 3.6-6.3 3.6H9.2c-.9 0-1.6-.7-1.6-1.6 0-.9.7-1.6 1.6-1.6h1.3c-2.8-1.1-4.8-3.9-4.8-7.1 0-4.2 3.4-7.5 7.5-7.5Z" fill="#4D6BFE"/>
      <circle cx="10.2" cy="11.6" r="1.05" fill="#ffffff"/>
      <path d="M5.9 16.6c1.7 1.2 3.9 1.7 6 1.2" stroke="#ffffff" stroke-width="1.05" stroke-linecap="round" fill="none" opacity=".9"/>
    `,
  },
  glm: {
    label: "GLM",
    tile: "#0f1115",
    stroke: "#0f1115",
    svg: `
      <path d="M7.4 7.2h9.2v2.5l-5.6 5h5.6v2.3H7.4v-2.5l5.6-5H7.4V7.2Z" fill="#ffffff"/>
    `,
  },
  kimi: {
    label: "Kimi",
    tile: "#0f1115",
    stroke: "#0f1115",
    svg: `
      <path d="M8.4 6.6h2.4v10.8H8.4V6.6Z" fill="#ffffff" rx="1"/>
      <path d="M11.1 11.6 15.2 6.6h3l-4.4 5.4 4.7 5.4h-3.1L11.1 12.7v-1.1Z" fill="#ffffff"/>
      <circle cx="17.9" cy="7.4" r="1.5" fill="#3b82f6"/>
    `,
  },
  fallback: {
    label: "其他",
    tile: "#f1f3f5",
    stroke: "#e3e7f0",
    svg: `<path d="M12 7.2a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2Zm-4.4 9.2c0-2 2-3.2 4.4-3.2s4.4 1.2 4.4 3.2v.6H7.6v-.6Z" fill="#979da6"/>`,
  },
};

const icon = (key, size) => {
  const m = MARKS[key];
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect x="0.5" y="0.5" width="23" height="23" rx="6" fill="${m.tile}" stroke="${m.stroke}"/>
    ${m.svg}
  </svg>`;
};

const cell = (key, note) => `
  <div class="cell">
    ${icon(key, 96)}
    <div class="tag">${MARKS[key].label}</div>
    <div class="row">${icon(key, 40)}${icon(key, 24)}${icon(key, 16)}</div>
    <div class="note">${note}</div>
  </div>`;

writeFileSync(join(here, "model-avatars.html"), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<style>
  body { margin:0; padding:20px 24px; background:#fff; font-family:"Microsoft YaHei","PingFang SC",sans-serif; width:760px; }
  h3 { font-size:13px; color:#43454a; margin:0 0 14px; font-weight:600; }
  .grid { display:flex; gap:22px; }
  .cell { display:flex; flex-direction:column; align-items:center; gap:8px; }
  .tag { font-size:12px; color:#292724; }
  .row { display:flex; align-items:center; gap:8px; margin-top:4px; }
  .note { font-size:10px; color:#979da6; max-width:150px; text-align:center; line-height:1.5; }
</style></head><body>
<h3>统一规格：24×24 圆角底片 · 标记居中 · 品牌色保留</h3>
<div class="grid">
  ${cell("deepseek", "白底 + 品牌蓝鲸")}
  ${cell("glm", "黑底 + 白色 Z")}
  ${cell("kimi", "黑底 + 白色 K + 蓝点")}
  ${cell("fallback", "未识别模型")}
</div>
</body></html>`, "utf8");

console.log("生成 model-avatars.html");
