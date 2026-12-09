import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal } from "../lib/runtime/journal.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "muse-journal-"));

const room = (id, messages = []) => ({
  id,
  sessionId: "s-" + id,
  topic: "示例话题",
  status: "done",
  style: "chat",
  depth: "brief",
  createdAt: "2026-11-23T01:00:00.000Z",
  participants: [{ id: "p1", name: "A", role: "主张" }],
  messages,
  turns: [],
  tasks: [],
});

test("一个房间一个 jsonl：写增量、无变化不写、回放一致", () => {
  const dir = tempDir();
  const journal = createJournal({ dir });

  const first = room("r1", [{ id: "r1-m1", memberId: "you", text: "第一句" }]);
  assert.ok(journal.write(first) > 0, "首次写入应该有事件");
  const file = join(dir, "r1.jsonl");
  assert.ok(existsSync(file));
  const linesAfterFirst = readFileSync(file, "utf8").trim().split("\n").length;

  // 没有变化：不追加
  assert.equal(journal.write(first), 0);
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, linesAfterFirst, "无变化不该写");

  // 追加一条消息 + 改状态：只多出消息事件
  const second = room("r1", [
    { id: "r1-m1", memberId: "you", text: "第一句" },
    { id: "r1-m2", memberId: "p1", name: "A", text: "第二句" },
  ]);
  second.status = "paused";
  journal.write(second);
  const linesAfterSecond = readFileSync(file, "utf8").trim().split("\n").length;
  assert.ok(linesAfterSecond > linesAfterFirst, "新增消息要追加");
  assert.ok(linesAfterSecond - linesAfterFirst <= 2, "只追加增量，不该整份重写");

  // 重新加载：和内存一致
  const reloaded = createJournal({ dir }).load();
  const got = reloaded.rooms.get("r1");
  assert.equal(got.messages.length, 2);
  assert.equal(got.status, "paused");
  assert.equal(got.messages[1].text, "第二句");
});

test("旧单文件迁移：一房间一行 legacy，旧文件改名为 .bak", () => {
  const dir = tempDir();
  const legacyFile = join(dir, "..", `legacy-${Date.now()}.json`);
  const rooms = [room("old1", [{ id: "old1-m1", memberId: "you", text: "老消息" }]), room("old2")];
  writeFileSync(legacyFile, JSON.stringify(rooms));

  const journal = createJournal({ dir: join(dir, "rooms"), legacyFile });
  const result = journal.migrateLegacy();
  assert.equal(result.migrated, 2);
  assert.ok(existsSync(legacyFile + ".bak"), "旧文件应改名为 .bak");
  assert.ok(!existsSync(legacyFile), "旧文件名不应再存在");

  const loaded = journal.load();
  assert.equal(loaded.rooms.size, 2);
  assert.equal(loaded.rooms.get("old1").messages.length, 1);

  // 已经有日志时再跑迁移会被跳过，不会重复写入
  const again = createJournal({ dir: join(dir, "rooms"), legacyFile: legacyFile + ".bak" });
  assert.equal(again.migrateLegacy().skipped, "journal-exists");
});

test("没有旧文件时迁移是空操作", () => {
  const dir = tempDir();
  const journal = createJournal({ dir });
  assert.equal(journal.migrateLegacy().migrated, 0);
  assert.equal(journal.load().rooms.size, 0);
});
