import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { bodyOf } from "../lib/runtime/util.js";
import { createProjection } from "../lib/runtime/projection.js";

/* P1-3 边界：展示层与业务层分离。
 *
 * message.text 只是给气泡用的预览（可能被截断并补省略号）；
 * Agent 的真实发言是 message.fullText，它是唯一业务事实源。
 * 这组测试同时守「以后新增的总结器/核对器不许再读 text」。 */

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = join(here, "..", "lib", "runtime");

const message = (over = {}) => ({
  id: "m1",
  name: "主张者",
  memberId: "p1",
  kind: "result",
  text: "这是预览…",
  ...over,
});

test("bodyOf：全文优先，用 ?? 不用 ||", () => {
  assert.equal(bodyOf(message({ fullText: "完整发言", text: "预览…" })), "完整发言");
  assert.equal(bodyOf(message({ text: "预览…" })), "预览…", "没有全文时回退到预览");
  // 空字符串是合法的「没有内容」，不该被当成缺失去回退
  assert.equal(bodyOf(message({ fullText: "", text: "预览…" })), "");
  assert.equal(bodyOf(null), "");
  assert.equal(bodyOf(undefined), "");
  assert.equal(bodyOf({}), "");
});

test("投影给成员看的是全文，不是气泡预览", () => {
  const projection = createProjection({ store: {} });
  const long = "A".repeat(120) + "尾部关键句";
  const room = {
    topic: "随便聊聊",
    style: "chat",
    participants: [{ id: "p1", name: "主张者" }, { id: "p2", name: "反驳者" }],
    messages: [
      { id: "u1", memberId: "you", name: "你", role: "user", text: "先看现状" },
      message({ id: "m1", text: long.slice(0, 100) + "…", fullText: long }),
    ],
  };
  const transcript = projection.speakContext(room, room.participants[1], "opening").transcript;
  assert.ok(transcript.includes("尾部关键句"), "成员 B 要能看到 A 被截掉的尾巴");
  assert.ok(!transcript.includes("……"), "不该带着预览的省略号进上下文");
});

test("记录员看的是全文，不是气泡预览", () => {
  const projection = createProjection({ store: {} });
  const long = "B".repeat(120) + "结论在这里";
  const room = {
    participants: [{ id: "p1", name: "主张者" }],
    messages: [message({ text: long.slice(0, 100) + "…", fullText: long })],
  };
  const summary = projection.summaryText(room);
  assert.ok(summary.includes("结论在这里"), "记录员要拿到完整发言");
});

test("总结上下文有总预算，不会把整个房间无限塞进去", () => {
  const projection = createProjection({ store: {} });
  const room = {
    participants: [{ id: "p1", name: "主张者" }],
    messages: Array.from({ length: 6 }, (_, index) => message({
      id: "m" + index,
      text: "预" + index,
      fullText: "x".repeat(4000),
    })),
  };
  const summary = projection.summaryText(room);
  assert.ok(summary.length < 13000, "超预算要截断");
  assert.ok(summary.includes("后略"), "截断要标注，不能悄悄丢");
});

test("业务层不许直接读 message.text（只能走 bodyOf）", () => {
  // util.js 是 bodyOf 的定义处，它自己当然要碰 text
  const allowed = new Set(["util.js"]);
  const offenders = [];
  for (const file of readdirSync(runtimeDir).filter((name) => name.endsWith(".js"))) {
    if (allowed.has(file)) continue;
    const source = readFileSync(join(runtimeDir, file), "utf8");
    // 只抓 message.text / m.text；结论数据是 item.text / row.text，不在此列
    for (const hit of source.matchAll(/\b(?:message|m)\.text\b/g)) {
      const line = source.slice(0, hit.index).split("\n").length;
      offenders.push(`${file}:${line}`);
    }
  }
  assert.deepEqual(offenders, [], "业务层必须用 bodyOf(message) 读取 Agent 发言");
});
