/**
 * 工作区守卫：执行者**只能动被批准的那一个文件**。
 *
 * 为什么需要它：执行者是一个带 write/edit 的 DSH agent 会话，而 DSH 的 preset
 * 是静态的——没法"这次只给它一个写操作"。所以它能写任何落在工作区里的路径。
 * 光靠指令说"不要动别的"是请求，不是约束。
 *
 * 这里的做法是**执行前后做快照对比**：
 *   执行前 → 记下工作区每个文件的指纹（小文件连内容一起存）
 *   执行后 → 除被批准的那个之外，只要有文件被改/被建/被删，全部回滚并判失败
 *
 * 已知边界：
 *   · 大文件（超过 maxContentBytes）只记指纹不存内容，被改了**无法还原**，会如实报告
 *   · `.git` / `node_modules` 等目录跳过（体量太大），落在那里的改动不会被发现
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export const GUARD_LIMITS = {
  maxFiles: 2_000,
  /** 超过这个大小只记指纹，不存内容（存了整个工作区会占几百 MB） */
  maxContentBytes: 64 * 1024,
  skipNames: new Set([".git", "node_modules", ".cache", ".next", "dist", "build", "coverage", ".turbo"]),
};

const sha = (buffer) => createHash("sha256").update(buffer).digest("hex").slice(0, 16);

function walk(root, current, out, limit) {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch (error) {
    return;
  }
  for (const entry of entries) {
    if (out.size >= limit) return;
    const absolute = join(current, entry.name);
    // 符号链接不跟随：跟出去就跑到工作区之外了
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (GUARD_LIMITS.skipNames.has(entry.name)) continue;
      walk(root, absolute, out, limit);
      continue;
    }
    if (!entry.isFile()) continue;
    let stat;
    try { stat = statSync(absolute); } catch (error) { continue; }
    if (stat.size > GUARD_LIMITS.maxContentBytes) {
      // 大文件：只记大小+时间，无法还原，但能被发现
      out.set(relative(root, absolute), { size: stat.size, hash: null, buffer: null });
      continue;
    }
    let buffer;
    try { buffer = readFileSync(absolute); } catch (error) { continue; }
    out.set(relative(root, absolute), { size: buffer.length, hash: sha(buffer), buffer });
  }
}

/** 拍快照。返回 { root, files: Map<rel, {size,hash,buffer}>, truncated }。 */
export function snapshotWorkspace(root, { limit = GUARD_LIMITS.maxFiles } = {}) {
  const base = resolve(String(root || process.cwd()));
  const files = new Map();
  walk(base, base, files, limit);
  return { root: base, files, truncated: files.size >= limit };
}

/**
 * 对比快照。
 *
 * 返回 { created, modified, deleted, unrestorable }：
 *   created  现在有、快照里没有
 *   modified 两边都有但内容（或大小）不同
 *   deleted  快照里有、现在没有
 *   unrestorable 改了但没存内容（大文件），无法还原
 */
export function diffWorkspace(root, snapshot) {
  const base = resolve(String(root || process.cwd()));
  const current = snapshotWorkspace(base, { limit: snapshot.files.size + 500 });
  const created = [];
  const modified = [];
  const deleted = [];
  const unrestorable = [];

  for (const [rel, now] of current.files) {
    const before = snapshot.files.get(rel);
    if (!before) { created.push(rel); continue; }
    if (before.hash && now.hash) {
      if (before.hash !== now.hash) modified.push(rel);
    } else if (before.size !== now.size) {
      modified.push(rel);
      unrestorable.push(rel);
    }
  }
  for (const [rel, before] of snapshot.files) {
    if (!current.files.has(rel)) {
      deleted.push(rel);
      if (!before.buffer) unrestorable.push(rel);
    }
  }
  return { created, modified, deleted, unrestorable };
}

/**
 * 回滚目标之外的改动。
 *
 * keep：被批准的那个文件，不在这里处理（它由执行层单独校验）。
 */
export function restoreWorkspace(root, snapshot, { keep = [] } = {}) {
  const base = resolve(String(root || process.cwd()));
  const keepSet = new Set(keep.map((item) => String(item).split(sep).join(sep)));
  const diff = diffWorkspace(base, snapshot);
  const restored = [];
  const removed = [];
  const failed = [];

  for (const rel of diff.created) {
    if (keepSet.has(rel)) continue;
    try { unlinkSync(join(base, rel)); removed.push(rel); } catch (error) { failed.push({ rel, error: String(error && error.message) }); }
  }
  for (const rel of diff.modified) {
    if (keepSet.has(rel)) continue;
    const before = snapshot.files.get(rel);
    if (!before || !before.buffer) { failed.push({ rel, error: "文件过大，没有存内容，无法还原" }); continue; }
    try { writeFileSync(join(base, rel), before.buffer); restored.push(rel); } catch (error) { failed.push({ rel, error: String(error && error.message) }); }
  }
  for (const rel of diff.deleted) {
    if (keepSet.has(rel)) continue;
    const before = snapshot.files.get(rel);
    if (!before || !before.buffer) { failed.push({ rel, error: "文件过大，没有存内容，无法还原" }); continue; }
    try { writeFileSync(join(base, rel), before.buffer); restored.push(rel); } catch (error) { failed.push({ rel, error: String(error && error.message) }); }
  }
  return { restored, removed, failed, diff };
}
