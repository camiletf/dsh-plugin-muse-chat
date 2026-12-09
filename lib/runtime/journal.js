/**
 * Muse 群聊 · 房间事件日志（P3）
 *
 * 一个房间一个 jsonl，只追加、不重写：
 *   {"t":"legacy","room":{...}}        迁移进来的旧房间（整份快照，只出现一次）
 *   {"t":"msg","messages":[...]}       新增的消息
 *   {"t":"patch","set":{...},"del":[]} 其他顶层字段的变化（status/conclusion/tasks/...）
 *   {"t":"reset","room":{...}}         消息变少等异常情况：整份重写
 *
 * 读取时按行回放，得到和写入前完全一致的房间对象。
 */

import {
  readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, existsSync, renameSync,
} from "node:fs";
import { join } from "node:path";

/** 运行时字段不进日志。 */
const VOLATILE = ["stopped", "activeRun", "activity", "debug"];

/**
 * 只增不减的账本字段：回放时用「合并」而不是「覆盖」。
 *
 * 这些字段是「记忆可重建」的唯一依据。patch 的 set 本来是整体覆盖
 * （`room[key] = value`），对 status/conclusion 这类「最新值」字段是对的，
 * 但对账本是错的：任何一处写入没带上完整数组，历史就静默丢失。
 * 合并后即使写入方只带了新增的那几条，旧事件也保得住。
 */
// 注意：conclusions 不在这里。它的 revision 会被原地改状态（v1 → superseded），
// 合并时「旧在前」会让旧的 active 状态复活，破坏 M2 的「active 唯一」。
// 只有纯追加、从不原地修改的账本才能合并。
const LEDGER_FIELDS = new Set(["memoryEvents"]);

/** 事件的去重键：同一条事件只算一次。 */
const ledgerKeyOf = (event) => {
  if (!event || typeof event !== "object") return null;
  if (event.type && event.memoryId && event.at) return `${event.type}|${event.memoryId}|${event.at}`;
  if (event.id) return `id:${event.id}`;
  return null;
};

/** 把新写入的账本条目合并进已有的（按去重键，保序，旧在前）。 */
const mergeLedger = (existing, incoming) => {
  const before = Array.isArray(existing) ? existing : [];
  const added = Array.isArray(incoming) ? incoming : [];
  const seen = new Set();
  const out = [];
  for (const item of [...before, ...added]) {
    const key = ledgerKeyOf(item);
    if (key === null) {
      out.push(item); // 没有稳定键的，原样保留，不去重
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const plain = (room) => {
  const out = {};
  for (const [key, value] of Object.entries(room)) {
    if (!VOLATILE.includes(key)) out[key] = clone(value);
  }
  return out;
};
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** @param {{ dir: string, legacyFile?: string }} options */
export function createJournal({ dir, legacyFile = null }) {
  mkdirSync(dir, { recursive: true });
  /** 每个房间最后一次落盘的内容，用来算增量。 */
  const snapshots = new Map();
  /** 房间 id -> 文件路径（迁移/加载时确定，写入不再重复拼接）。 */
  const files = new Map();

  const fileFor = (roomId) => {
    if (!files.has(roomId)) files.set(roomId, join(dir, `${roomId}.jsonl`));
    return files.get(roomId);
  };

  const appendLines = (file, events) => {
    if (events.length === 0) return 0;
    appendFileSync(file, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    return events.length;
  };

  /** 回放一个文件。 */
  const replay = (file) => {
    let room = null;
    let lines = 0;
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      return null;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        continue; // 半个 JSON（进程被杀）忽略最后一行
      }
      lines += 1;
      if (event.t === "legacy" || event.t === "reset") {
        room = event.room ? clone(event.room) : room;
      } else if (event.t === "msg" && room) {
        if (!Array.isArray(room.messages)) room.messages = [];
        room.messages.push(...(event.messages || []));
      } else if (event.t === "patch" && room) {
        for (const [key, value] of Object.entries(event.set || {})) {
          room[key] = LEDGER_FIELDS.has(key) ? mergeLedger(room[key], value) : value;
        }
        for (const key of event.del || []) delete room[key];
      }
    }
    if (!room || !room.id) return null;
    return { room, lines };
  };

  /** 读所有房间（未做运行态修正，那是 store 的事）。 */
  const load = () => {
    const rooms = new Map();
    let filesRead = 0;
    let linesRead = 0;
    let broken = 0;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const result = replay(join(dir, name));
      filesRead += 1;
      if (!result) {
        broken += 1;
        continue;
      }
      linesRead += result.lines;
      const room = result.room;
      rooms.set(room.id, room);
      files.set(room.id, join(dir, name));
      snapshots.set(room.id, plain(room));
    }
    return { rooms, stats: { files: filesRead, lines: linesRead, broken } };
  };

  /**
   * 把旧的单文件迁移成每房间一个 jsonl。只在目标目录没有房间文件时执行；
   * 迁移完把旧文件改名成 .bak（不删除）。
   */
  const migrateLegacy = () => {
    if (!legacyFile || !existsSync(legacyFile)) return { migrated: 0, skipped: "no-legacy" };
    const existing = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    if (existing.length > 0) return { migrated: 0, skipped: "journal-exists" };
    let list;
    try {
      list = JSON.parse(readFileSync(legacyFile, "utf8"));
    } catch (error) {
      return { migrated: 0, skipped: "bad-legacy" };
    }
    if (!Array.isArray(list)) return { migrated: 0, skipped: "bad-legacy" };
    let migrated = 0;
    for (const room of list) {
      if (!room || typeof room.id !== "string" || typeof room.sessionId !== "string") continue;
      const at = new Date().toISOString();
      writeFileSync(fileFor(room.id), JSON.stringify({ t: "legacy", at, room }) + "\n");
      snapshots.set(room.id, plain(room));
      migrated += 1;
    }
    try {
      renameSync(legacyFile, legacyFile + ".bak");
    } catch (error) { /* 改名失败不影响迁移结果 */ }
    return { migrated, skipped: null };
  };

  /** 写入一个房间的增量。没有变化就不写。 */
  const write = (room) => {
    if (!room || typeof room.id !== "string") return 0;
    const next = plain(room);
    const prev = snapshots.get(room.id) || null;

    // 新房间（或迁移后第一次写）：先落一份基线快照，后面的改动都追加在它上面
    if (!prev) {
      appendLines(fileFor(room.id), [{ t: "legacy", at: new Date().toISOString(), room: next }]);
      snapshots.set(room.id, next);
      return 1;
    }

    const events = [];
    const prevMessages = prev && Array.isArray(prev.messages) ? prev.messages : [];
    const nextMessages = Array.isArray(next.messages) ? next.messages : [];

    if (nextMessages.length > prevMessages.length) {
      events.push({ t: "msg", at: new Date().toISOString(), messages: nextMessages.slice(prevMessages.length) });
    } else if (nextMessages.length < prevMessages.length) {
      // 消息被裁剪/替换（目前只有异常路径会这样）：整份重写，保证回放一致
      events.push({ t: "reset", at: new Date().toISOString(), room: next });
    }

    const set = {};
    const del = [];
    const keys = new Set([...Object.keys(prev || {}), ...Object.keys(next)]);
    for (const key of keys) {
      if (key === "messages") continue;
      if (!(key in next)) {
        del.push(key);
        continue;
      }
      if (!prev || !same(prev[key], next[key])) set[key] = next[key];
    }
    if (Object.keys(set).length > 0 || del.length > 0) {
      events.push({ t: "patch", at: new Date().toISOString(), set, del });
    }

    if (events.length === 0) return 0;
    appendLines(fileFor(room.id), events);
    snapshots.set(room.id, next);
    return events.length;
  };

  /** 写所有房间（调用方仍是 persistRooms()，没有变化时是空操作）。 */
  const writeAll = (rooms) => {
    let written = 0;
    for (const room of rooms.values()) written += write(room);
    return written;
  };

  /** 载入后修正过运行态：把快照对齐，避免启动时写一堆无意义的 patch。 */
  const sync = (room) => {
    if (room && typeof room.id === "string") snapshots.set(room.id, plain(room));
  };

  return { dir, load, write, writeAll, migrateLegacy, sync, fileFor, snapshots };
}
