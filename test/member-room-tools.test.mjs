import test from "node:test";
import assert from "node:assert/strict";

import { registerRoomHistoryTools } from "../lib/member-room-tools.js";
import { READ_ONLY_TOOLS } from "../lib/member-restrict.js";

/* v1.7.3 · Message Store 的 Pull 侧
 *
 * 为什么需要：speechPrompt 只推最近 24 条发言，窗口外的对话原本谁都拿不回来。
 * 这两个工具让成员能自己把早期发言捞出来。
 *
 * 守四件事：
 *   ① 两个工具都注册得上、且都在只读白名单里；
 *   ② 用 member sessionId 能反查房间；不是成员就明确报错（带诊断信息）；
 *   ③ 检索能按关键词/发言人过滤，并如实报告「只给了最近 N 条」；
 *   ④ 按 id / 句柄能读到完整原文。 */

const message = (over) => ({
  id: over.id,
  at: over.at || "2026-11-30T08:00:00.000Z",
  name: over.name || "技术架构师",
  kind: over.kind || "result",
  memberId: over.memberId || "p1",
  text: over.text || "",
  ...(over.refs ? { refs: over.refs } : {}),
});

const ROOM = {
  id: "room-1",
  participants: [
    { id: "p1", name: "技术架构师", sessionId: "sess-a" },
    { id: "p2", name: "风险分析师", sessionId: "sess-b" },
  ],
  memories: [],
  messages: [
    message({ id: "room-1-m1", memberId: "you", name: "你", kind: "user", text: "看一下项目架构" }),
    message({ id: "room-1-m2", name: "技术架构师", text: "只有文档，没有代码仓库。" }),
    message({ id: "room-1-m3", name: "风险分析师", text: "我反对：README 引用的三份文档不存在。" }),
    message({ id: "room-1-m4", name: "技术架构师", text: "分层边界没写清楚。" }),
  ],
};

function makeCtx(defs) {
  return {
    get(name) {
      if (name === "tools") return { register: (definition) => defs.push(definition) };
      return null;
    },
  };
}
const execOf = (sessionId) => ({ agent: { session: { id: sessionId } } });

test("两个消息工具都能注册上", () => {
  const defs = [];
  const result = registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  assert.deepEqual(result.registered.sort(), ["muse_message_get", "muse_room_history"]);
});

test("对话工具**不能**出现在全局白名单里（它们是 agent 作用域注册的）", () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  for (const definition of defs) {
    assert.ok(
      !READ_ONLY_TOOLS.includes(definition.name),
      `${definition.name} 是 scoped 工具，不该出现在全局白名单里`,
    );
  }
});

test("没有 tools 服务时安全返回", () => {
  const result = registerRoomHistoryTools({ get: () => null }, { rooms: [ROOM] });
  assert.deepEqual(result.registered, []);
  assert.ok(result.error.includes("tools"));
});

test("room_history：默认返回最近几条，带句柄与预览", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ limit: 2 }, execOf("sess-a"));
  assert.equal(value.count, 2);
  assert.equal(value.total, 4);
  assert.equal(value.items[0].handle, "m4", "最近的在前");
  assert.ok(value.items[0].preview.includes("分层边界"));
  assert.ok(value.items[0].chars > 0);
});

test("room_history：按关键词过滤", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ query: "文档" }, execOf("sess-a"));
  // m2「只有文档」和 m3「三份文档不存在」都含这个词
  assert.equal(value.count, 2);
  assert.equal(value.items[0].handle, "m3", "最近的在前");
  assert.ok(value.items.every((item) => item.preview.includes("文档")));
});

test("room_history：按发言人过滤", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ speaker: "技术架构师" }, execOf("sess-a"));
  assert.ok(value.items.every((item) => item.name === "技术架构师"));
  assert.equal(value.count, 2);
});

test("room_history：截断时如实说明「不是全部」", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ limit: 1 }, execOf("sess-a"));
  assert.equal(value.count, 1);
  assert.ok(value.hint.includes("不是全部"), value.hint);
});

test("room_history：查不到时提示换关键词", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ query: "完全无关的词汇xyz" }, execOf("sess-a"));
  assert.equal(value.count, 0);
  assert.ok(value.hint.includes("换个关键词"), value.hint);
});

test("message_get：按句柄读完整原文（不是预览）", async () => {
  const defs = [];
  const long = "这是一段很长的发言。".repeat(40); // 400 字，超过预览上限
  registerRoomHistoryTools(makeCtx(defs), {
    rooms: [{ ...ROOM, messages: [message({ id: "room-1-m9", text: long })] }],
  });
  const get = defs.find((d) => d.name === "muse_message_get");
  const value = await get.execute({ id: "m9" }, execOf("sess-a"));
  assert.equal(value.text.length, long.length, "必须给全文，不是 120 字预览");
});

test("message_get：完整 id 也能用", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_message_get");
  const value = await get.execute({ id: "room-1-m3" }, execOf("sess-a"));
  assert.equal(value.name, "风险分析师");
});

test("message_get：带引用时一起返回", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), {
    rooms: [{ ...ROOM, messages: [message({ id: "room-1-m5", text: "见 README", refs: [{ file: "README.md" }] })] }],
  });
  const get = defs.find((d) => d.name === "muse_message_get");
  const value = await get.execute({ id: "m5" }, execOf("sess-a"));
  assert.deepEqual(value.refs, ["README.md"]);
});

test("message_get：id 不存在时报错", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_message_get");
  await assert.rejects(() => get.execute({ id: "m99" }, execOf("sess-a")), /没有 id 为/);
});

test("非成员会话：两个工具都明确拒绝，并带出诊断信息", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: [ROOM] });
  for (const definition of defs) {
    await assert.rejects(
      () => definition.execute({ id: "m1", query: "文档" }, execOf("outsider")),
      (error) => {
        assert.ok(error.message.includes("群聊成员"), error.message);
        assert.ok(error.message.includes("outsider"), "要报出本次会话 id");
        assert.ok(error.message.includes("sess-a"), "要报出房间里的成员会话");
        return true;
      },
    );
  }
});

test("rooms 传 Map 时也能用", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), { rooms: new Map([["room-1", ROOM]]) });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ limit: 3 }, execOf("sess-a"));
  assert.ok(value.count > 0);
});

test("ack 消息不进检索（回执不是发言）", async () => {
  const defs = [];
  registerRoomHistoryTools(makeCtx(defs), {
    rooms: [{ ...ROOM, messages: [...ROOM.messages, message({ id: "room-1-m8", kind: "ack", text: "已读" })] }],
  });
  const history = defs.find((d) => d.name === "muse_room_history");
  const value = await history.execute({ limit: 20 }, execOf("sess-a"));
  assert.ok(value.items.every((item) => item.handle !== "m8"), "回执不该被检索到");
});
