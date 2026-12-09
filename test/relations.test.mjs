import test from "node:test";
import assert from "node:assert/strict";

import {
  interactionOf,
  attachInteraction,
  topicRelations,
  attachTopicRelations,
  linkMemoryToTopic,
  sharedTags,
} from "../lib/runtime/relations.js";
import { createTurns } from "../lib/runtime/turns.js";
import { createTopics } from "../lib/runtime/topics.js";
import { createFinalize } from "../lib/runtime/finalize.js";
import { createProjection } from "../lib/runtime/projection.js";

/* Collective Memory v1.0 · M5：关系层
 *
 * G-Memory 三张图的第一版落地——不上图库，先用关系字段记下来。
 * 三条约束：全部确定性、只加字段不改行为、只追加。 */

const msg = (id, name, text, over = {}) => ({ id, name, kind: "result", text, ...over });

/* ---------------- tag 重合 ---------------- */

test("sharedTags：归一大小写、去空、取交集", () => {
  assert.deepEqual(sharedTags(["Cost", "risk", ""], ["cost", "arch"]), ["cost"]);
  assert.deepEqual(sharedTags([], ["x"]), []);
  assert.deepEqual(sharedTags(null, undefined), []);
});

/* ---------------- 消息交互关系 ---------------- */

test("@了某人 → replyTo 指向那个人之前最近的一条消息", () => {
  const prior = [
    msg("m1", "架构师", "我建议用 jsonl"),
    msg("m2", "风险官", "回滚要先验证"),
    msg("m3", "架构师", "补充一下迁移路径"),
  ];
  const reply = msg("m4", "反驳者", "@架构师 迁移路径没说清");
  const relations = interactionOf(reply, prior);
  assert.equal(relations.replyTo, "m3", "应指向架构师最近的那条，不是第一条");
});

test("没 @ 任何人就不猜：replyTo 不存在", () => {
  const prior = [msg("m1", "架构师", "我建议用 jsonl")];
  const reply = msg("m2", "反驳者", "这个建议有问题");
  const relations = interactionOf(reply, prior);
  assert.ok(!("replyTo" in relations), "没 @ 就不该制造关系");
});

test("@ 的人之前没说过话：不建关系", () => {
  const prior = [msg("m1", "架构师", "我建议用 jsonl")];
  const reply = msg("m2", "反驳者", "@神秘人 你怎么看");
  const relations = interactionOf(reply, prior);
  assert.ok(!("replyTo" in relations));
});

test("challenges / supports 第一版只留空字段，不从语义上猜", () => {
  const relations = interactionOf(msg("m1", "A", "我反对这个方案"), []);
  assert.deepEqual(relations.challenges, []);
  assert.deepEqual(relations.supports, []);
});

test("attachInteraction 只追加：已有的 replyTo 不被覆盖", () => {
  const message = { id: "m2", replyTo: "m0" };
  attachInteraction(message, { replyTo: "m1", challenges: [], supports: [] });
  assert.equal(message.replyTo, "m0", "已有的关系不能被改写");
  assert.deepEqual(message.challenges, []);
  assert.deepEqual(message.supports, []);
});

/* ---------------- Topic 关系 ---------------- */

const memoryWith = (id, topicId, tags) => ({
  id, kind: "claim", title: id, tags, supportingTopics: topicId ? [topicId] : [],
});

test("relatedTopics：按各段记忆的 tag 重合排序，取前 N", () => {
  const memories = [
    memoryWith("a", "tp1", ["storage", "jsonl"]),
    memoryWith("b", "tp2", ["storage", "sqlite"]),
    memoryWith("c", "tp3", ["risk", "rollback"]),
    memoryWith("d", "tp4", ["storage", "jsonl", "migration"]),
  ];
  const current = { id: "tp5" };
  const prior = [{ id: "tp1" }, { id: "tp2" }, { id: "tp3" }, { id: "tp4" }];
  // 当前段的记忆：storage + jsonl
  memories.push(memoryWith("e", "tp5", ["storage", "jsonl"]));

  const relations = topicRelations(current, prior, memories);
  // tp1(2) = tp4(2) > tp2(1)，tp3 无重合
  assert.deepEqual(relations.relatedTopics.slice(0, 2).sort(), ["tp1", "tp4"]);
  assert.equal(relations.relatedTopics[2], "tp2");
  assert.ok(!relations.relatedTopics.includes("tp3"), "tag 没重合的不该关联");
});

test("没有任何记忆时，relatedTopics 为空而不是报错", () => {
  const relations = topicRelations({ id: "tp1" }, [{ id: "tp0" }], []);
  assert.deepEqual(relations.relatedTopics, []);
});

test("attachTopicRelations 只追加、去重", () => {
  const topic = { id: "tp2", relatedTopics: ["tp1"] };
  attachTopicRelations(topic, { queryOf: "m9", relatedTopics: ["tp1", "tp0"] });
  assert.deepEqual(topic.relatedTopics, ["tp1", "tp0"], "已有的不重复");
  assert.equal(topic.queryOf, "m9");
  attachTopicRelations(topic, { queryOf: "mX", relatedTopics: [] });
  assert.equal(topic.queryOf, "m9", "queryOf 不能被改写");
});

test("linkMemoryToTopic：supportingTopics 只增不删、去重", () => {
  const memory = { supportingTopics: ["tp1"] };
  linkMemoryToTopic(memory, "tp1");
  assert.deepEqual(memory.supportingTopics, ["tp1"]);
  linkMemoryToTopic(memory, "tp2");
  assert.deepEqual(memory.supportingTopics, ["tp1", "tp2"]);
});

/* ---------------- 接线：消息落盘 ---------------- */

test("用户消息落盘时拿到 requestId，后续成员发言归属到同一请求", () => {
  const turns = createTurns({ store: { persist() {} } });
  const room = { id: "r", messages: [], participants: [] };

  const user = turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "用 jsonl 还是 sqlite" });
  assert.equal(user.requestId, "req-1");
  assert.equal(room.lastRequestId, "req-1");

  const architect = turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "jsonl 够用" });
  assert.equal(architect.requestId, "req-1", "成员发言应归属到最近一次请求");

  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "那风险呢" });
  const risk = turns.appendMessage(room, { memberId: "p2", name: "风险官", role: "主张", text: "@架构师 你说的够用是指什么规模" });
  assert.equal(risk.requestId, "req-3");
  assert.equal(risk.replyTo, architect.id, "@架构师 应指回他的发言");
});

test("系统消息不参与交互关系，也不挂 requestId", () => {
  const turns = createTurns({ store: { persist() {} } });
  const room = { id: "r", messages: [], participants: [] };
  turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "hi" });
  const system = turns.appendMessage(room, { memberId: "system", name: "系统", role: "system", text: "（小结生成失败）" });
  assert.ok(!("requestId" in system));
  assert.ok(!("replyTo" in system));
});

/* ---------------- 接线：Topic ---------------- */

test("开段时记 queryOf 与 title；结束时算 relatedTopics", () => {
  const store = { persist() {} };
  const turns = createTurns({ store });
  const topics = createTopics({ store });
  const room = { id: "r", messages: [], participants: [], memories: [], topics: [] };

  const first = turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "存储选型\n用 jsonl 还是 sqlite" });
  const t1 = topics.open(room, { origin: first.text });
  assert.equal(t1.queryOf, first.id, "queryOf 指向发起消息");
  assert.equal(t1.title, "存储选型", "title 取原话第一行");

  // 第一段的记忆
  room.memories.push(memoryWith("a", t1.id, ["storage"]));
  topics.close(room, "concluded");

  // 第二段：同一主题
  const second = turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "存储的回滚怎么做" });
  room.activeTopicId = null;
  const t2 = topics.open(room, { origin: second.text });
  room.memories.push(memoryWith("b", t2.id, ["storage", "rollback"]));
  topics.close(room, "concluded");

  assert.deepEqual(t2.relatedTopics, [t1.id], "第二段应关联到第一段（tag 重合）");
  assert.equal(t2.queryOf, second.id);
});

/* ---------------- 接线：记忆归属 ---------------- */

test("solo/panel 整理出的记忆带 requestId（以前只有 debate 才有归属）", async () => {
  const store = { persist() {} };
  const turns = createTurns({ store });
  const finalize = createFinalize({ store, turns });
  const room = {
    id: "r", style: "chat", planKind: "solo", participants: [], memories: [], memoryEvents: [],
    messages: [],
  };
  const user = turns.appendMessage(room, { memberId: "you", name: "你", role: "user", text: "为什么用 jsonl" });
  turns.appendMessage(room, { memberId: "p1", name: "架构师", role: "架构", text: "为了避免整份重写，以前越写越慢" });

  // 用假的 llm：返回一条能核对上的 claim
  const llm = {
    stream() {
      return (async function* () {
        yield {
          type: "text-delta",
          text: JSON.stringify({
            answer: "为了避免整份重写",
            evidence: [{ text: "避免整份重写", quote: "避免整份重写" }],
            memories: [
              { kind: "claim", title: "用 jsonl 是为避免整份重写", content: "避免整份重写", claimedBy: "架构师", quote: "避免整份重写" },
            ],
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };

  await finalize.summarize(room, llm, { from: 0, origin: "为什么用 jsonl" });
  // v1.9 Issue-first：会先落一条 kind:"open" 的议题，这里只看主张本身
  const written = room.memories.filter((m) => m.kind !== "open");
  assert.equal(written.length, 1);
  assert.equal(written[0].requestId, user.requestId, "记忆应归属到发起它的那次请求");
  assert.deepEqual(written[0].supportingTopics, [], "solo 不进 Topic，supportingTopics 仍为空");
});

/* ---------------- Thread Summary 用上了 title ---------------- */

test("Thread Summary 现在用 title，不再把整段原话当标题", () => {
  const projection = createProjection({ store: { persist() {} } });
  const longOrigin = "存储选型" + "细节".repeat(100);
  const room = {
    id: "r", participants: [], memories: [],
    topics: [{ id: "t1", state: "concluded", title: "存储选型", origin: longOrigin, conclusion: { answer: "选 jsonl" } }],
  };
  const member = { id: "p1", name: "架构师", snapshot: { capabilities: ["architect"] } };
  const block = projection.speakContext(room, member, "panel").block;
  assert.ok(block.threadSummary.startsWith("存储选型：选 jsonl"), "标题应是 title，不是 origin");
  assert.ok(!block.threadSummary.includes("细节细节"), "原话细节不该进摘要");
});
