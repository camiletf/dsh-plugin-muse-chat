/**
 * Muse 群聊 · 工作区读取（P1）
 *
 * 引用要能点开看原文：本地目录和 SSH 远程工作区都走这里。
 * 路由与调度不直接碰 fs / dshRemote。
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, sep, dirname } from "node:path";

/** @param {{ ctx: object }} deps */
export function createWorkspace({ ctx }) {
  /** 远程工作区映射：本地镜像目录 → { api, machineId, root }。 */
  const remoteRootOf = async (room) => {
    if (!room.remote) return null;
    const api = ctx.get("dshRemote");
    if (!api || typeof api.readFile !== "function") return null;
    try {
      const mirrors = await api.listWorkspaceMirrors();
      const hit = (Array.isArray(mirrors) ? mirrors : []).find((item) => item && item.localMirror
        && room.cwd && String(item.localMirror).toLowerCase() === String(room.cwd).toLowerCase());
      if (hit && hit.remotePath) return { api, machineId: hit.machineId ?? null, root: String(hit.remotePath) };
    } catch (error) { /* 没绑定就退回本地 */ }
    return null;
  };

  /** 读工作区里的一个文本文件（本地或 SSH 远程）。 */
  const readWorkspaceText = async (room, relative) => {
    const rel = String(relative || "").replace(/^\.?\/+/, "");
    if (!rel) return null;
    const remote = await remoteRootOf(room);
    if (remote) {
      try {
        const file = await remote.api.readFile({
          machineId: remote.machineId,
          path: remote.root.replace(/\/+$/, "") + "/" + rel,
          maxBytes: 256 * 1024,
        });
        if (file && typeof file.text === "string") return { text: file.text, path: remote.root + "/" + rel, remote: true };
      } catch (error) { /* 落到本地 */ }
    }
    try {
      const base = resolve(room.cwd || ".");
      const target = resolve(base, rel);
      if (target !== base && !target.startsWith(base + sep)) return null;
      return { text: readFileSync(target, "utf8"), path: target, remote: false };
    } catch (error) {
      return null;
    }
  };

  /** 引用里可能只有文件名：按常见目录逐个试。 */
  const QUOTE_CANDIDATES = ["", "docs/", "docs/adr/", "docs/specs/", "plugins/", "webui/docs/", "webui/"];
  const findWorkspaceFile = async (room, name) => {
    const clean = String(name || "").replace(/^[-*\s]+/, "").trim();
    if (!clean) return null;
    if (clean.includes("/")) return readWorkspaceText(room, clean);
    for (const prefix of QUOTE_CANDIDATES) {
      const hit = await readWorkspaceText(room, prefix + clean);
      if (hit) return hit;
    }
    return null;
  };


  /**
   * 写一个「新」文件：默认不覆盖。目标已存在时抛 code='FILE_EXISTS'，由调用方换名。
   * 远程工作区需要宿主侧 dsh-remote 的 writeFileExclusive 能力；拿不到就明确拒绝。
   */
  const writeWorkspaceText = async (room, relative, text) => {
    const rel = String(relative || "").replace(/^\.?\/+/, "");
    if (!rel) {
      const error = new Error("EMPTY_PATH");
      error.code = "EMPTY_PATH";
      throw error;
    }
    const remote = await remoteRootOf(room);
    // 远程房间但拿不到远程 API：绝不能偷偷写本地镜像，那会把文件放错地方
    if (!remote && room.remote) {
      const error = new Error("这是远程工作区，但插件拿不到写入能力：需要宿主侧提供 dsh-remote 的 writeFileExclusive（本包不含该补丁）");
      error.code = "REMOTE_WRITE_UNAVAILABLE";
      throw error;
    }
    if (remote) {
      const api = remote.api;
      if (typeof api.writeFileExclusive !== "function") {
        const error = new Error("远程工作区暂不支持导出：请重启 DSH 以启用写入能力");
        error.code = "REMOTE_WRITE_UNAVAILABLE";
        throw error;
      }
      try {
        const written = await api.writeFileExclusive({
          machineId: remote.machineId,
          path: remote.root.replace(/\/+$/, "") + "/" + rel,
          text: String(text ?? ""),
        });
        return { path: written.path, remote: true };
      } catch (error) {
        const message = String((error && error.message) || error);
        if (/exist|存在/i.test(message) || (error && error.code === "FILE_EXISTS")) {
          const exists = new Error("FILE_EXISTS");
          exists.code = "FILE_EXISTS";
          throw exists;
        }
        throw error;
      }
    }
    const base = resolve(room.cwd || ".");
    const target = resolve(base, rel);
    if (target !== base && !target.startsWith(base + sep)) {
      const error = new Error("PATH_OUTSIDE_WORKSPACE");
      error.code = "PATH_OUTSIDE_WORKSPACE";
      throw error;
    }
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileSync(target, String(text ?? ""), { flag: "wx" });
    } catch (error) {
      if (error && error.code === "EEXIST") {
        const exists = new Error("FILE_EXISTS");
        exists.code = "FILE_EXISTS";
        throw exists;
      }
      throw error;
    }
    return { path: target, remote: false };
  };

  return { remoteRootOf, readWorkspaceText, findWorkspaceFile, writeWorkspaceText };
}
