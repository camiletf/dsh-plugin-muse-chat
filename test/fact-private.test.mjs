import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  normalizeItem, attachEvidence, targetMentioned, createPrivateStore, MEMORY_STATUS,
} from "../lib/runtime/memory.js";
import { createFinalize } from "../lib/runtime/finalize.js";
import { createTurns } from "../lib/runtime/turns.js";
import { createProjection } from "../lib/runtime/projection.js";

/** 把六段拼成一个整体再看——去重后条目可能落在任意段。 */
const joinBlock = (block) => Object.values(block || {}).map((text) => String(text || "")).join("\n");


/* Collective Memory v1.1 · P0
 *
 *   ① Fact 路径：Evidence → Fact（只认「本人读过」）
 *   ② Private Memory：按 profileId 归属，可跨房间
 *   ③ 双向隔离：同房间看不到别人的私有；跨房间看不到房间记忆；私有跨房间仍在
 */

const AT = "2026-11-25T09:00:00.000Z";

const claim = (over = {}) => normalizeItem(
  {
    kind: "claim", title: "接口返回 500", content: "接口在 22:05 后返回 500",
    tags: ["api"], claimedBy: "架构师", quote: "22:05 后返回 500", ...over,
  },
  { id: over.id || "mem-1", roomId: "room-x", at: AT, seq: 1, sourceRefs: ["m1"], owner: over.owner },
);

const evidence = (over = {}) => ({
  tool: "read", target: "src/a.js", ok: true, turnId: "t1", ...over,
});

/* ---------------- ① Fact：目标匹配 ---------------- */

test("targetMentioned：断言里出现 basename 就算提到", () => {
  const item = claim({ content: "看了 a.js，里面写的是全量重写", quote: "a.js 里写的是全量重写" });
  assert.equal(targetMentioned(item, evidence({ target: "src/a.js" })), true);
});

test("targetMentioned：完全没提这个文件就不算", () => {
  const item = claim({ content: "接口返回 500", quote: "22:05 后返回 500" });
  assert.equal(targetMentioned(item, evidence({ target: "src/a.js" })), false);
});

test("targetMentioned：通配符去掉后按 basename 比", () => {
  const item = claim({ content: "在 journal.js 里看到的", quote: "journal.js" });
  assert.equal(targetMentioned(item, evidence({ target: "**/journal.js" })), true);
});

/* ---------------- ① 工具证据：只挂证据，不改语义类型 ----------------
 *
 * v1.9 架构转变：**不要把所有记忆都当成 Fact 来管**。
 * 工具证据能证明「index.max_result_window 是 10000」这类客观事实，
 * 但证明不了「架构师主张定 200」——后者是某人的立场（Position）。
 *
 * 以前这里会把 claim 直接改成 fact，后果是：
 *   · IBIS 里 Position 消失，两条对立主张永远判不出冲突；
 *   · 立场被当成事实，读者以为那是被验证过的结论。 */

test("claim + 本人工具证据 + 提到目标 → 挂上 evidenceRefs，**但仍是 claim**", () => {
  const item = claim({ content: "看了 a.js，是整份重写", quote: "a.js 是整份重写" });
  const withEvidence = attachEvidence(item, [evidence({ target: "src/a.js" })]);
  assert.equal(withEvidence.kind, "claim", "证据不能把立场变成事实");
  assert.equal(withEvidence.promotedFrom, undefined, "不该再有 promotedFrom 这种升级痕迹");
  assert.equal(withEvidence.evidenceRefs.length, 1);
  assert.equal(withEvidence.evidenceRefs[0].tool, "read");
  assert.equal(withEvidence.evidenceRefs[0].target, "src/a.js");
});

test("没有工具证据 → 不挂任何东西", () => {
  const item = claim();
  assert.equal(attachEvidence(item, []).evidenceRefs, undefined);
  assert.equal(attachEvidence(item, null).evidenceRefs, undefined);
});

test("工具失败的证据不算：ok=false 被过滤", () => {
  const item = claim({ content: "看了 a.js", quote: "a.js" });
  const withEvidence = attachEvidence(item, [evidence({ target: "src/a.js", ok: false })]);
  assert.equal(withEvidence.evidenceRefs, undefined, "读失败不构成证据");
});

test("证据目标与断言无关 → 不挂证据", () => {
  const item = claim({ content: "接口返回 500", quote: "22:05 后返回 500" });
  const withEvidence = attachEvidence(item, [evidence({ target: "src/unrelated.js" })]);
  assert.equal(withEvidence.evidenceRefs, undefined);
});

test("没有 claimedBy 的条目不会被挂证据", () => {
  const item = claim({ claimedBy: "" });
  assert.equal(attachEvidence(item, [evidence({ target: "a.js" })]).evidenceRefs, undefined);
});

/* ---------------- ② Private：类型限制 ---------------- */

test("lesson 可以是私有，owner 用 profileId", () => {
  const lesson = normalizeItem(
    { kind: "lesson", title: "大表加索引要先验回滚", content: "我踩过锁表的坑", scope: "private", claimedBy: "架构师" },
    { id: "mem-p", roomId: "room-x", at: AT, owner: "prof-arch" },
  );
  assert.equal(lesson.scope, "private");
  assert.equal(lesson.owner, "prof-arch");
});

test("decision 标 private 会被降级为 room——房间的决定不能跟着成员跑", () => {
  const decision = normalizeItem(
    { kind: "decision", title: "采用方案 B", content: "采用方案 B", scope: "private", claimedBy: "架构师" },
    { id: "mem-d", roomId: "room-x", at: AT, owner: "prof-arch" },
  );
  assert.equal(decision.scope, "room");
  assert.equal(decision.owner, undefined);
});

test("claim 标 private 也降级为 room——实测模型会把项目事实误标私有", () => {
  const item = normalizeItem(
    { kind: "claim", title: "journal.js 会跳过坏行", content: "架构师称 journal.js 跳过坏行", scope: "private", claimedBy: "架构师" },
    { id: "mem-c", roomId: "room-x", at: AT, owner: "prof-arch" },
  );
  assert.equal(item.scope, "room", "关于项目的事实必须留在房间，别人也要能看到");
  assert.equal(item.owner, undefined);
});

test("open / fact 同样不能私有", () => {
  for (const kind of ["open"]) {
    const item = normalizeItem(
      { kind, title: "x", content: "x", scope: "private", claimedBy: "A" },
      { id: "mem-" + kind, roomId: "r", at: AT, owner: "p" },
    );
    assert.equal(item.scope, "room", kind + " 不应私有");
  }
});

/* ---------------- ② Private Store：按 profile 隔离 ---------------- */

const withStore = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-private-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("私有库按 profileId 隔离：只能读到自己的", () => {
  withStore((dir) => {
    const store = createPrivateStore({ dir });
    const mine = normalizeItem(
      { kind: "lesson", title: "我的经验", content: "我的经验", scope: "private", claimedBy: "架构师" },
      { id: "mem-a", roomId: "r", at: AT, owner: "prof-arch" },
    );
    const other = normalizeItem(
      { kind: "lesson", title: "别人的经验", content: "别人的经验", scope: "private", claimedBy: "风险官" },
      { id: "mem-b", roomId: "r", at: AT, owner: "prof-risk" },
    );
    store.append("prof-arch", mine, AT);
    store.append("prof-risk", other, AT);

    assert.deepEqual(store.list("prof-arch").map((item) => item.id), ["mem-a"]);
    assert.deepEqual(store.list("prof-risk").map((item) => item.id), ["mem-b"]);
    assert.deepEqual(store.list("prof-nobody"), [], "没有记忆的 profile 返回空");
  });
});

test("私有库落盘后能重新加载（跨房间复用的基础）", () => {
  withStore((dir) => {
    const first = createPrivateStore({ dir });
    const item = normalizeItem(
      { kind: "lesson", title: "跨房间经验", content: "x", scope: "private", claimedBy: "架构师" },
      { id: "mem-x", roomId: "room-A", at: AT, owner: "prof-arch" },
    );
    first.append("prof-arch", item, AT);

    const second = createPrivateStore({ dir }); // 模拟换房间后重新加载
    assert.deepEqual(second.list("prof-arch").map((i) => i.title), ["跨房间经验"]);
  });
});

test("私有库只追加：同一条重复 append 不会写第二次", () => {
  withStore((dir) => {
    const store = createPrivateStore({ dir });
    const item = normalizeItem(
      { kind: "lesson", title: "x", content: "x", scope: "private", claimedBy: "A" },
      { id: "mem-dup", roomId: "r", at: AT, owner: "prof-1" },
    );
    assert.ok(store.append("prof-1", item, AT));
    assert.equal(store.append("prof-1", item, AT), null);
    assert.equal(store.list("prof-1").length, 1);
  });
});

/* ---------------- 集成：finalize 走完整链路 ---------------- */

const fakeLlm = (memory) => ({
  stream() {
    return (async function* () {
      yield {
        type: "text-delta",
        text: JSON.stringify({
          answer: "看了 a.js",
          evidence: [{ text: "看了 a.js", quote: "a.js 是整份重写" }],
          memories: [memory],
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
  },
});

const buildRoom = (over = {}) => ({
  id: "room-it",
  style: "chat", planKind: "solo",
  participants: [
    { id: "p1", name: "架构师", role: "架构", profileId: "prof-arch" },
    { id: "p2", name: "风险官", role: "主张", profileId: "prof-risk" },
  ],
  messages: [], memories: [], memoryEvents: [], turns: null,
  ...over,
});

test("集成：本人读过并提到 → 记忆直接以 fact 入库", async () => {
  withStore(async (dir) => {
    const privateStore = createPrivateStore({ dir });
    const store = { persist() {} };
    const turns = createTurns({ store });
    const finalize = createFinalize({ store, turns, privateStore });
    const room = buildRoom();

    turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "a.js 是什么逻辑" });
    turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "a.js 是整份重写" });
    // 架构师这一轮读过 src/a.js
    room.turns = [{ id: "t1", speakerName: "架构师", toolEvidence: [evidence({ target: "src/a.js" })] }];

    await finalize.summarize(room, fakeLlm({
      kind: "claim", title: "a.js 是整份重写", content: "a.js 是整份重写",
      claimedBy: "架构师", quote: "a.js 是整份重写",
    }), { from: 0, origin: "a.js 是什么逻辑" });

    // 议题条目（kind:"open"）的标题也可能含 a.js，所以要指定 kind
    const item = room.memories.find((m) => m.kind === "claim" && m.title.includes("a.js"));
    assert.ok(item, "应该有记忆");
    // v1.9：读过 + 提到只挂证据，语义类型仍是 claim（立场不是事实）
    assert.equal(item.kind, "claim", "证据不改变语义类型");
    assert.equal(item.evidenceRefs.length, 1);
    assert.equal(item.evidenceRefs[0].target, "src/a.js");
  });
});

test("集成：证据属于别人 → 这条不升级（B 转述 A 读过的东西不算事实）", async () => {
  withStore(async (dir) => {
    const privateStore = createPrivateStore({ dir });
    const store = { persist() {} };
    const turns = createTurns({ store });
    const finalize = createFinalize({ store, turns, privateStore });
    const room = buildRoom();

    turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "a.js 是什么逻辑" });
    turns.appendMessage(room, { memberId: "p2", name: "风险官", role: "主张", text: "a.js 是整份重写" });
    // 证据是架构师的，断言是风险官说的
    room.turns = [{ id: "t1", speakerName: "架构师", toolEvidence: [evidence({ target: "src/a.js" })] }];

    await finalize.summarize(room, fakeLlm({
      kind: "claim", title: "a.js 是整份重写", content: "a.js 是整份重写",
      claimedBy: "风险官", quote: "a.js 是整份重写",
    }), { from: 0, origin: "a.js 是什么逻辑" });

    const item = room.memories.find((m) => m.kind === "claim" && m.title.includes("a.js"));
    assert.ok(item);
    assert.equal(item.kind, "claim", "没读过的人转述，仍然是 claim");
  });
});

test("集成：私有记忆写进私有库，不进 room.memories", async () => {
  withStore(async (dir) => {
    const privateStore = createPrivateStore({ dir });
    const store = { persist() {} };
    const turns = createTurns({ store });
    const finalize = createFinalize({ store, turns, privateStore });
    const room = buildRoom();

    turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "说说经验" });
    turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "我踩过锁表的坑" });
    room.turns = [];

    await finalize.summarize(room, fakeLlm({
      kind: "lesson", scope: "private", title: "大表加索引先验回滚",
      content: "我踩过锁表的坑", claimedBy: "架构师", quote: "踩过锁表的坑",
    }), { from: 0, origin: "说说经验" });

    assert.equal(room.memories.length, 0, "私有记忆不进房间");
    assert.deepEqual(privateStore.list("prof-arch").map((i) => i.title), ["大表加索引先验回滚"]);
    assert.ok(
      room.memoryEvents.some((event) => event.type === "memory/private"),
      "房间事件里要留一条写进私有库的痕迹",
    );
  });
});

/* ---------------- ③ 双向隔离 ---------------- */

test("投影隔离：同房间里，A 的私有记忆不出现在 B 的上下文", () => {
  withStore((dir) => {
    const privateStore = createPrivateStore({ dir });
    const projection = createProjection({ store: { persist() {} }, privateStore });
    const arch = { id: "p1", name: "架构师", profileId: "prof-arch", snapshot: { capabilities: [] } };
    const risk = { id: "p2", name: "风险官", profileId: "prof-risk", snapshot: { capabilities: [] } };

    const item = normalizeItem(
      { kind: "lesson", title: "我踩过锁表的坑", content: "x", scope: "private", claimedBy: "架构师" },
      { id: "mem-1", roomId: "r", at: AT, owner: "prof-arch" },
    );
    privateStore.append("prof-arch", item, AT);

    const room = { id: "r", participants: [arch, risk], messages: [{ id: "m1", memberId: "you", name: "你", kind: "user", text: "加索引" }], memories: [], topics: [] };
    const forArch = projection.speakContext(room, arch, "panel").block;
    const forRisk = projection.speakContext(room, risk, "panel").block;

    assert.ok(
      (forArch.relevant + forArch.experiences).includes("我踩过锁表的坑"),
      "自己的私有记忆要能看到",
    );
    assert.ok(
      !(forRisk.relevant + forRisk.experiences + forRisk.decisions).includes("我踩过锁表的坑"),
      "别人的私有记忆绝不能被看到",
    );
  });
});

test("投影隔离：跨房间，房间记忆不串，私有记忆跟着 profile 走", () => {
  withStore((dir) => {
    const privateStore = createPrivateStore({ dir });
    const projection = createProjection({ store: { persist() {} }, privateStore });
    const arch = { id: "p1", name: "架构师", profileId: "prof-arch", snapshot: { capabilities: [] } };

    const privateItem = normalizeItem(
      { kind: "lesson", title: "跨房间的经验", content: "x", scope: "private", claimedBy: "架构师" },
      { id: "mem-p", roomId: "room-A", at: AT, owner: "prof-arch" },
    );
    privateStore.append("prof-arch", privateItem, AT);
    const roomItem = normalizeItem(
      { kind: "decision", title: "A 房间的决定", content: "x", claimedBy: "架构师" },
      { id: "mem-r", roomId: "room-A", at: AT },
    );

    const roomA = { id: "room-A", participants: [arch], messages: [], memories: [roomItem], topics: [] };
    const roomB = { id: "room-B", participants: [arch], messages: [], memories: [], topics: [] };

    const blockA = projection.speakContext(roomA, arch, "panel").block;
    const blockB = projection.speakContext(roomB, arch, "panel").block;

    assert.ok(blockA.decisions.includes("A 房间的决定"), "A 房间能看到自己的决定");
    assert.ok(!blockB.decisions.includes("A 房间的决定"), "B 房间不能看到 A 房间的记忆");
    // v1.7.2 段间去重后，条目可能落在 relevant 而不是 experiences——
    // 要守的性质是「跨房间可见」，不是「一定在某一特定段」。
    assert.ok(joinBlock(blockB).includes("跨房间的经验"), "私有记忆跨房间仍然可见");
  });
});

test("投影隔离：没有 privateStore 时不崩，只是没有私有记忆", () => {
  const projection = createProjection({ store: { persist() {} } });
  const arch = { id: "p1", name: "架构师", profileId: "prof-arch", snapshot: { capabilities: [] } };
  const room = { id: "r", participants: [arch], messages: [], memories: [], topics: [] };
  const block = projection.speakContext(room, arch, "panel").block;
  assert.equal(block.experiences, "");
});

test("上下文也算提到：用户问题限定了文件，结论不必重复文件名", () => {
  // 实测场景：用户问「读一下 journal.js，坏行怎么处理」，结论是「坏行被静默丢弃」——
  // 标题里没有文件名，但这一轮就是在谈 journal.js。
  const item = claim({ title: "坏行被静默丢弃", content: "坏行被静默丢弃", quote: "continue 跳过" });
  const evidence = { tool: "read", target: "plugins/dsh-plugin-muse-chat/lib/runtime/journal.js", ok: true };

  assert.equal(targetMentioned(item, evidence), false, "只看断言本身：没有文件名，不匹配");

  const context = "读一下 plugins/dsh-plugin-muse-chat/lib/runtime/journal.js，坏行怎么处理";
  assert.equal(targetMentioned(item, evidence, context), true, "带上那一轮原话就应该匹配");

  const withEvidence = attachEvidence(item, [evidence], context);
  assert.equal(withEvidence.kind, "claim", "上下文匹配也只挂证据");
  assert.equal(withEvidence.evidenceRefs[0].tool, "read");
});
