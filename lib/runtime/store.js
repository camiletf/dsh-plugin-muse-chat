/**
 * Muse 群聊 · 房间存储（P1 起；P3 改为事件日志）
 *
 * 职责边界没变：只管「房间在哪儿、怎么落盘、怎么按会话取最新」。
 * 落盘从「整份 JSON 重写」换成「每房间一个 jsonl，只追加增量」（journal）。
 */

import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createJournal } from "./journal.js";

/**
 * @returns {{ rooms: Map<string, object>, clientReports: Array, roomsFile: string,
 *             persist: () => void, latestRoomFor: (sessionId: string) => object|null,
 *             stats: object }}
 */
export function createStore() {
  const home = join(homedir(), ".dsh");
  // 测试/多实例可以指到别的目录；默认放在 ~/.dsh/muse-chat-rooms/
  const dir = process.env.MUSE_CHAT_DIR || join(home, "muse-chat-rooms");
  const legacyFile = join(home, "muse-chat-rooms.json");
  const journal = createJournal({ dir, legacyFile });

  // 旧格式只迁移一次：迁移后旧文件改名成 .bak，不删除
  const migration = journal.migrateLegacy();
  const loaded = journal.load();
  const rooms = loaded.rooms;
  const clientReports = [];

  /** 上次没跑完：用户暂停的停在 paused（可继续），其余算中断；清掉运行时标记。 */
  /** 结论版本迁移（M2）：老房间只有单个 conclusion → 转成一条 revision。 */
  const migrateConclusions = (room) => {
    if (!room.conclusion || Array.isArray(room.conclusions)) return room;
    const single = room.conclusion;
    room.conclusions = [
      {
        ...single,
        id: `${room.id}-rev1`,
        rev: 1,
        status: "active",
        reason: "",
        at: single.at || new Date().toISOString(),
      },
    ];
    room.conclusion = room.conclusions[0];
    return room;
  };

  const normalize = (room) => {
    migrateConclusions(room);
    if (room.status === "running") room.status = room.pausedByUser ? "paused" : "interrupted";
    for (const key of ["stopped", "activeRun", "activity"]) delete room[key];
    if (Array.isArray(room.tasks)) {
      for (const task of room.tasks) {
        if (task && task.status === "running") {
          task.status = "interrupted";
          task.endedAt = null;
        }
      }
      if (room.tasks.some((task) => task.status === "interrupted") && room.status === "done") {
        room.stopReason = "interrupted";
      }
    }
  };

  for (const room of rooms.values()) {
    normalize(room);
    // 修正后的房间与日志对齐，避免启动时写一堆无意义的 patch
    journal.sync(room);
  }

  // 同一个会话只保留最新一场，旧的标为 superseded（避免打开会话看到历史讨论）
  const bySession = new Map();
  for (const room of rooms.values()) {
    const bucket = bySession.get(room.sessionId) || [];
    bucket.push(room);
    bySession.set(room.sessionId, bucket);
  }
  for (const bucket of bySession.values()) {
    bucket.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
    for (const room of bucket.slice(1)) {
      room.superseded = true;
      journal.sync(room);
    }
  }

  const persist = () => {
    try {
      journal.writeAll(rooms);
    } catch (error) {
      /* 持久化失败不影响本次运行 */
    }
  };

  const latestRoomFor = (sessionId) =>
    [...rooms.values()]
      .filter((room) => room.sessionId === sessionId && !room.superseded)
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))[0] ?? null;

  /** 读所有房间文件（诊断用；正常启动已经在上面加载过了）。 */
  const reload = () => {
    const result = journal.load();
    return result.stats;
  };

  return {
    rooms,
    clientReports,
    roomsFile: legacyFile,
    roomsDir: dir,
    persist,
    latestRoomFor,
    reload,
    journal,
    stats: {
      ...loaded.stats,
      migrated: migration.migrated,
      migrationSkipped: migration.skipped,
      dir,
      filesOnDisk: (() => {
        try {
          return readdirSync(dir).filter((name) => name.endsWith(".jsonl")).length;
        } catch (error) {
          return 0;
        }
      })(),
    },
  };
}

/** 兼容旧的导入口（有些脚本会读这个常量）。 */
export const LEGACY_ROOMS_FILE = join(homedir(), ".dsh", "muse-chat-rooms.json");

/** 只读旧文件用的辅助函数：迁移校验脚本会用。 */
export function readLegacyRooms(file = LEGACY_ROOMS_FILE) {
  try {
    const list = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}
