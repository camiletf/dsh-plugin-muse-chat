import test from "node:test";
import assert from "node:assert/strict";

import { createTurns } from "../lib/runtime/turns.js";
import { createFinalize } from "../lib/runtime/finalize.js";

/* v1.9 验收：记忆不再统一按 Fact 管理
 *
 * 场景：检索条数上限只有两个候选——
 *   架构师主张 200，风险分析师主张 20000。
 * 讨论里还有一条客观事实（ES 默认窗口 10000）和若干观察。
 *
 * 期望：
 *   ① 200 / 20000 是两个不同成员的 Position
 *   ② 两者拥有相同的 issueId
 *   ③ ES 10000 是独立 fact，带证据
 *   ④ lesson 不会因为数字不同就进冲突组
 *   ⑤ 没有正式决议 → resolutionStatus 保持 open
 */

const buildRoom = () => ({
  id: "room-ibis",
  style: "review",
  planKind: "debate",
  activeTopicId: "t1",
  participants: [
    { id: "p1", name: "架构师", role: "架构", provider: "mock", model: "m1", profileId: "prof-a" },
    { id: "p2", name: "风险官", role: "主张", provider: "mock", model: "m1", profileId: "prof-r" },
  ],
  messages: [],
  memories: [],
  memoryEvents: [],
  interactions: [],
  conclusions: [],
  turns: [],
});

const payload = {
  answer: "两边都还站得住，需要拍板",
  evidence: [],
  issues: [{ id: "检索上限", question: "检索条数上限定多少", relation: "new_issue", matches: "" }],
  memories: [
    {
      kind: "claim", issueId: "检索上限", title: "上限定 200",
      content: "单次检索最多 200 条", claimedBy: "架构师", quote: "我主张定 200",
    },
    {
      kind: "claim", issueId: "检索上限", title: "上限定 20000",
      content: "单次检索放到 20000 条", claimedBy: "风险官", quote: "我主张定 20000",
    },
    {
      kind: "fact", title: "ES 默认窗口上限 10000",
      content: "index.max_result_window 默认 10000", claimedBy: "风险官",
      evidence: "index.max_result_window",
    },
    {
      kind: "lesson", title: "from+size 也要封顶",
      content: "只限 size 不够，from+size 总窗口同样要封顶", claimedBy: "风险官",
    },
    {
      kind: "lesson", title: "滚动游标有并发上限",
      content: "search.max_open_scroll_context 限制同时开着的游标数", claimedBy: "风险官",
    },
  ],
};

const llm = {
  stream() {
    return (async function* () {
      yield { type: "text-delta", text: JSON.stringify(payload) };
      yield { type: "finish", reason: { kind: "stop" } };
    })();
  },
};

const run = async () => {
  const store = { persist() {}, persistRooms() {} };
  const turns = createTurns({ store });
  const finalize = createFinalize({ store, turns });
  const room = buildRoom();
  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "检索上限定 200 还是 20000" });
  turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "我主张定 200" });
  turns.appendMessage(room, { memberId: "p2", name: "风险官", role: "主张", text: "我主张定 20000" });
  await finalize.summarize(room, llm, { from: 0, origin: "检索上限定 200 还是 20000" });
  return room;
};

test("① 两个对立主张都是 Position，且分属不同成员", async () => {
  const room = await run();
  const claims = room.memories.filter((item) => item.kind === "claim");
  assert.equal(claims.length, 2, "两条主张都要在：" + JSON.stringify(room.memories.map((m) => m.kind + ":" + m.title)));
  const bys = claims.map((item) => item.claimedBy).sort();
  assert.deepEqual(bys, ["架构师", "风险官"], "分属两个成员");
  assert.ok(claims.some((item) => /200\b/.test(item.content) && !/20000/.test(item.content)), "有 200 那条");
  assert.ok(claims.some((item) => /20000/.test(item.content)), "有 20000 那条");
});

test("② 两条主张拥有相同的 issueId", async () => {
  const room = await run();
  const claims = room.memories.filter((item) => item.kind === "claim");
  const issues = new Set(claims.map((item) => item.issueId));
  assert.equal(issues.size, 1, "同一个议题：" + [...issues].join(","));
  assert.ok(claims[0].issueId, "issueId 不能为空");
});

test("②b 议题本身也落成了一条 open 记忆", async () => {
  const room = await run();
  const issue = room.memories.find((item) => item.kind === "open");
  assert.ok(issue, "议题要单独建条");
  // v1.15：id 由注册表分配（iss-N），不再是模型写的名字
  assert.match(issue.issueId, /^iss-\d+$/, "议题 id 应来自注册表：" + issue.issueId);
  assert.ok(
    (room.issueRegistry || []).some((entry) => entry.issueId === issue.issueId),
    "注册表里要有对应条目",
  );
});

test("③ ES 10000 是独立的 fact，带证据，且不参与冲突", async () => {
  const room = await run();
  const fact = room.memories.find((item) => item.kind === "fact");
  assert.ok(fact, "事实要独立成条");
  assert.ok(/10000/.test(fact.content), fact.content);
  assert.equal(fact.claimStatus, "asserted", "事实不是立场，不该被挑战");
  assert.equal(fact.conflictGroup, undefined, "事实不参与冲突分组");
});

test("④ lesson 不会因为数字不同就进冲突组", async () => {
  const room = await run();
  const lessons = room.memories.filter((item) => item.kind === "lesson");
  assert.ok(lessons.length >= 2, "应该有若干 lesson；实际：" + JSON.stringify(room.memories.map((m) => m.kind + ":" + m.title)));
  for (const lesson of lessons) {
    assert.equal(lesson.conflictGroup, undefined, `lesson「${lesson.title}」不该进冲突组`);
  }
});

test("⑤ 没有正式决议 → 两条主张的 resolutionStatus 都是 open", async () => {
  const room = await run();
  const claims = room.memories.filter((item) => item.kind === "claim");
  for (const claim of claims) {
    assert.equal(claim.resolutionStatus, "open", `「${claim.title}」争议未解决`);
    assert.equal(claim.claimStatus, "challenged", `「${claim.title}」有对立方案，应标 challenged`);
  }
});

test("⑥ 两条主张被同一个 conflictGroup 连起来", async () => {
  const room = await run();
  const claims = room.memories.filter((item) => item.kind === "claim");
  assert.ok(claims[0].conflictGroup, "应建立冲突组");
  assert.equal(claims[0].conflictGroup, claims[1].conflictGroup, "同一个组");
  assert.equal(room.memories.length, claims.length + room.memories.filter((i) => i.kind !== "claim").length);
});


/* ---------------- 议题 id 归一（v1.10.1 真机回归） ----------------
 *
 * 真机现场：模型把议题的 question 文本当成 issueId 抄进了 Position
 *   议题 id = "检索上限"
 *   两条主张的 issueId 却是 "检索上限" 和 "检索条数上限应设为 200 还是 20000"
 * 结果同一个议题下的两个对立主张判不出冲突，conflictGroup 全是空的。 */

const runWith = async (payloadOverride) => {
  const store = { persist() {}, persistRooms() {} };
  const turns = createTurns({ store });
  const finalize = createFinalize({ store, turns });
  const room = buildRoom();
  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "检索上限定 200 还是 20000" });
  turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "我主张定 200" });
  turns.appendMessage(room, { memberId: "p2", name: "风险官", role: "主张", text: "我主张定 20000" });
  const llm = {
    stream() {
      return (async function* () {
        yield { type: "text-delta", text: JSON.stringify(payloadOverride) };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  await finalize.summarize(room, llm, { from: 0, origin: "检索上限定 200 还是 20000" });
  return room;
};

test("Position 把 question 当 issueId 抄进来时，要归一回去", async () => {
  const room = await runWith({
    answer: "两边都还站得住",
    evidence: [],
    issues: [{ id: "检索上限", question: "检索条数上限应设为 200 还是 20000", relation: "new_issue", matches: "" }],
    memories: [
      {
        kind: "claim", issueId: "检索上限", title: "上限定 200",
        content: "单次检索最多 200 条", claimedBy: "架构师", quote: "我主张定 200",
      },
      {
        // ← 真机就是这么写的：把 question 文本当 id
        kind: "claim", issueId: "检索条数上限应设为 200 还是 20000", title: "上限定 20000",
        content: "单次检索放到 20000 条", claimedBy: "风险官", quote: "我主张定 20000",
      },
    ],
  });

  const claims = room.memories.filter((item) => item.kind === "claim");
  assert.equal(claims.length, 2, "两条主张都要在");
  const ids = new Set(claims.map((item) => item.issueId));
  assert.equal(ids.size, 1, "归一后必须共用同一个 issueId：" + JSON.stringify([...ids]));
  // v1.15：注册表分配稳定 id；把 question 当 id 抄的那条会被归到同一个节点
  assert.match([...ids][0], /^iss-\d+$/);
  assert.ok(
    claims.some((item) => item.issueIdOriginal),
    "被归一的条目要留下模型原本的拼写，便于排查",
  );
  assert.ok(claims.every((item) => item.conflictGroup), "归一后应该能判出冲突");
  assert.equal(claims[0].conflictGroup, claims[1].conflictGroup, "同一个冲突组");
});
