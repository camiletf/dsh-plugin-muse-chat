/**
 * 行级 diff：让人在批准之前，看见**到底哪几行会变**。
 *
 * 为什么必须有：L2（修改已有文件）的批准，如果只看到"理由 + 字数"，
 * 等于盲批。人批的应该是"这 3 行会变成那 3 行"，不是一个抽象的意图。
 *
 * 实现选择：LCS（最长公共子序列）。没有引入 diff 库——
 * 提议的内容本来就有上限（200k 字），而这里的展示再按行数截断，
 * 复杂度可控，且能保证同输入同输出（可测）。
 */

/** 展示用的行数上限：超过就截断，避免一次渲染几千行。 */
export const DIFF_LIMITS = {
  maxLinesPerSide: 800,
  maxRows: 1200,
};

/** 把文本切成行（保留空行；末尾换行不额外产生一行）。 */
export function linesOf(text) {
  if (text === null || text === undefined) return [];
  const value = String(text);
  if (value === "") return [];
  // CRLF 不该变成「每行都改了」——先归一化行尾
  const parts = value.replace(/\r\n/g, "\n").split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * 逐行 diff。
 *
 * 返回 { rows, added, removed, truncated }：
 *   rows: [{ type: 'same'|'add'|'del', text, oldNo, newNo }]
 */
export function lineDiff(before, after, { maxLinesPerSide = DIFF_LIMITS.maxLinesPerSide } = {}) {
  const a = linesOf(before);
  const b = linesOf(after);
  const truncated = a.length > maxLinesPerSide || b.length > maxLinesPerSide;
  const left = truncated ? a.slice(0, maxLinesPerSide) : a;
  const right = truncated ? b.slice(0, maxLinesPerSide) : b;

  // LCS 表：n*m 个格子。上限 800*800 = 64 万，可接受。
  const n = left.length;
  const m = right.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] === right[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const rows = [];
  let i = 0;
  let j = 0;
  let oldNo = 1;
  let newNo = 1;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      rows.push({ type: "same", text: left[i], oldNo, newNo });
      i += 1; j += 1; oldNo += 1; newNo += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      rows.push({ type: "del", text: left[i], oldNo, newNo: null });
      i += 1; oldNo += 1;
    } else {
      rows.push({ type: "add", text: right[j], oldNo: null, newNo });
      j += 1; newNo += 1;
    }
  }
  while (i < n) { rows.push({ type: "del", text: left[i], oldNo, newNo: null }); i += 1; oldNo += 1; }
  while (j < m) { rows.push({ type: "add", text: right[j], oldNo: null, newNo }); j += 1; newNo += 1; }

  const added = rows.filter((row) => row.type === "add").length;
  const removed = rows.filter((row) => row.type === "del").length;
  return { rows, added, removed, truncated };
}

/** 一句话摘要：批准页顶部的「改了几行」。 */
export function summarizeDiff(diff) {
  if (!diff) return "无可比对的内容";
  if (diff.added === 0 && diff.removed === 0) return "内容没有变化";
  if (diff.removed === 0) return `新增 ${diff.added} 行`;
  if (diff.added === 0) return `删除 ${diff.removed} 行`;
  return `+${diff.added} −${diff.removed}`;
}

/** 新建文件时的展示：全部是新增，不必跑 LCS。 */
export function newFileDiff(content, options = {}) {
  const lines = linesOf(content);
  const max = options.maxLinesPerSide || DIFF_LIMITS.maxLinesPerSide;
  const truncated = lines.length > max;
  const shown = truncated ? lines.slice(0, max) : lines;
  return {
    rows: shown.map((text, index) => ({ type: "add", text, oldNo: null, newNo: index + 1 })),
    added: lines.length,
    removed: 0,
    truncated,
  };
}
