import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  verifyInteraction, recordInteractions, openInteractions,
  INTERACTION_KINDS, INTERACTION_LABEL,
} from "../lib/runtime/interactions.js";
import { createFinalize } from "../lib/runtime/finalize.js";
import { createTurns } from "../lib/runtime/turns.js";
import { createProjection } from "../lib/runtime/projection.js";

/* Collective Memory v1.1 · P1-2：认知关系
 *
 * 模型提出，确定性核验：from/to 必须是真实成员，quote 必须逐字对得上。
 * 核验不过就丢——宁可不记，也不留读者无法溯源的立场。 */

const AT = "2026-11-25T11:00:00.000Z";
const participants = [
  { id: "p1", name: "架构师", role: "架构" },
  { id: "p2", name: "风险官", role: "主张" },
];
const scoped = [
  { id: "m1", name: "架构师", kind: "result", text: "我建议用 jsonl，写起来简单" },
  { id: "m2", name: "风险官", kind: "result", text: "我反对，多进程追加会写坏文件" },
];

const raw = (over = {}) => ({
  kind: "challenge", from: "风险官", to: "架构师",
  topic: "存储选型", quote: "我反对，多进程追加会写坏文件", ...over,
});

/* ---------------- 核验 ---------------- */

test("from/to 是真实成员且 quote 对得上 → 通过", () => {
  const out = verifyInteraction(raw(), { scoped, participants, at: AT });
  assert.ok(out);
  assert.equal(out.kind, "challenge");
  assert.equal(out.from, "风险官");
  assert.equal(out.to, "架构师");
  assert.equal(out.quote, "我反对，多进程追加会写坏文件");
});

test("三种关系都认：challenge / support / extend", () => {
  for (const kind of INTERACTION_KINDS) {
    assert.ok(INTERACTION_LABEL[kind], kind + " 要有中文标签");
    const out = verifyInteraction(raw({ kind }), { scoped, participants, at: AT });
    assert.equal(out && out.kind, kind);
  }
});

test("未知关系类型被丢弃", () => {
  assert.equal(verifyInteraction(raw({ kind: "attack" }), { scoped, participants, at: AT }), null);
});

test("from 或 to 不是房间成员 → 丢弃", () => {
  assert.equal(verifyInteraction(raw({ from: "路人" }), { scoped, participants, at: AT }), null);
  assert.equal(verifyInteraction(raw({ to: "路人" }), { scoped, participants, at: AT }), null);
});

test("自己对自己 → 丢弃", () => {
  assert.equal(verifyInteraction(raw({ from: "架构师", to: "架构师" }), { scoped, participants, at: AT }), null);
});

test("quote 不是 from 的原话 → 丢弃（不能编造立场）", () => {
  const out = verifyInteraction(raw({ quote: "我从没说过这句" }), { scoped, participants, at: AT });
  assert.equal(out, null);
});

test("借用别人的话当自己的立场 → 丢弃", () => {
  // quote 是架构师说的，但 from 写的是风险官
  const out = verifyInteraction(
    raw({ from: "风险官", quote: "我建议用 jsonl，写起来简单" }),
    { scoped, participants, at: AT },
  );
  assert.equal(out, null, "不能拿别人的原话当自己的立场");
});

test("没有 quote → 丢弃", () => {
  assert.equal(verifyInteraction(raw({ quote: "" }), { scoped, participants, at: AT }), null);
});

/* ---------------- 写入 ---------------- */

test("写入时去重：同 kind + from + to + quote 只记一次", () => {
  const room = { id: "r-ix", interactions: [], memoryEvents: [] };
  const verified = verifyInteraction(raw(), { scoped, participants, at: AT });
  assert.equal(recordInteractions(room, [verified, verified], AT).length, 1);
  assert.equal(room.interactions.length, 1);
  assert.ok(room.memoryEvents.some((event) => event.type === "interaction/recorded"));
});

test("不同 kind 或不同对象算不同关系", () => {
  const room = { id: "r-ix2", interactions: [], memoryEvents: [] };
  const a = verifyInteraction(raw(), { scoped, participants, at: AT });
  const b = verifyInteraction(raw({ kind: "extend" }), { scoped, participants, at: AT });
  recordInteractions(room, [a, b], AT);
  assert.equal(room.interactions.length, 2);
});

/* ---------------- 投影摘要 ---------------- */

test("投影摘要忽略 support，只留反对/补充，最近的在前", () => {
  const room = {
    interactions: [
      { id: "1", kind: "support", from: "架构师", to: "风险官", quote: "同意" },
      { id: "2", kind: "challenge", from: "风险官", to: "架构师", quote: "我反对" },
      { id: "3", kind: "extend", from: "架构师", to: "风险官", quote: "补充一点" },
    ],
  };
  const out = openInteractions(room, { limit: 3 });
  assert.deepEqual(out.map((item) => item.kind), ["extend", "challenge"], "support 不进摘要");
});

/* ---------------- 接进投影 ---------------- */

test("未解决段会带上还没化解的立场冲突", () => {
  const projection = createProjection({ store: { persist() {} } });
  const arch = { id: "p1", name: "架构师", profileId: "prof-a", snapshot: { capabilities: [] } };
  const room = {
    id: "r",
    participants: [arch, { id: "p2", name: "风险官", profileId: "prof-r" }],
    messages: [{ id: "m1", memberId: "you", name: "你", kind: "user", text: "存储怎么选" }],
    memories: [],
    topics: [],
    interactions: [{ id: "1", kind: "challenge", from: "风险官", to: "架构师", quote: "多进程会写坏文件" }],
  };
  const block = projection.speakContext(room, arch, "panel").block;
  assert.ok(block.unresolved.includes("风险官"), "要显示是谁提的");
  assert.ok(block.unresolved.includes("反对"), "要显示关系类型");
  assert.ok(block.unresolved.includes("多进程会写坏文件"), "要带上原话");
});

/* ---------------- 集成 ---------------- */

const fakeLlm = (payload) => ({
  stream() {
    return (async function* () {
      yield { type: "text-delta", text: JSON.stringify(payload) };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
  },
});

const buildRoom = () => ({
  id: "room-ix",
  style: "chat", planKind: "solo",
  participants: [
    { id: "p1", name: "架构师", role: "架构", profileId: "prof-a" },
    { id: "p2", name: "风险官", role: "主张", profileId: "prof-r" },
  ],
  messages: [], memories: [], memoryEvents: [], interactions: [], turns: [],
});

test("集成：整理时登记关系，核验不过的不进房间", async () => {
  const store = { persist() {} };
  const turns = createTurns({ store });
  const finalize = createFinalize({ store, turns });
  const room = buildRoom();

  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "存储怎么选" });
  turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "我建议用 jsonl，写起来简单" });
  turns.appendMessage(room, { memberId: "p2", name: "风险官", role: "主张", text: "我反对，多进程追加会写坏文件" });

  await finalize.summarize(room, fakeLlm({
    answer: "还没定",
    evidence: [{ text: "有分歧", quote: "我反对" }],
    interactions: [
      { kind: "challenge", from: "风险官", to: "架构师", topic: "存储", quote: "我反对，多进程追加会写坏文件" },
      { kind: "challenge", from: "风险官", to: "架构师", quote: "编造的原话" },
      { kind: "challenge", from: "路人", to: "架构师", quote: "我反对" },
    ],
  }), { from: 0, origin: "存储怎么选" });

  assert.equal(room.interactions.length, 1, "只留核验通过的那条");
  assert.equal(room.interactions[0].from, "风险官");
  assert.equal(room.interactions[0].kind, "challenge");
});
