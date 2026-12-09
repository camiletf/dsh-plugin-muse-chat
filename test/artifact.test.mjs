import test from "node:test";
import assert from "node:assert/strict";
import { buildArtifactMarkdown, artifactStatus } from "../lib/runtime/artifact.js";

const room = (over = {}) => ({
  id: "r1",
  topic: "讨论一下 RAG 知识库应该采用什么架构",
  participants: [{ name: "Deepseek" }, { name: "GLM" }],
  topics: [
    { id: "r1-tp1", origin: "讨论一下 RAG 知识库应该采用什么架构", state: "concluded", stopReason: "converged", startedAt: "2026-11-23T06:00:00.000Z" },
  ],
  messages: [
    { id: "m1", memberId: "you", text: "讨论一下 RAG 知识库应该采用什么架构", topicId: "r1-tp1" },
    { id: "m2", memberId: "p1", kind: "result", text: "建议混合召回", refs: ["retrieval.py", "第 120 行"], topicId: "r1-tp1" },
  ],
  conclusion: {
    answer: "建议采用混合召回 + Reranker 的技术路线。",
    consensus: [{ text: "采用向量与词法混合召回" }, { text: "引入 Reranker" }],
    divergences: [],
    open: [{ text: "增量索引的实现方案尚未统一" }],
  },
  ...over,
});
const topicOf = (r) => r.topics[0];

test("已收敛的讨论：Markdown 含标题/状态/原始诉求/答案/共识/待确认/证据", () => {
  const r = room();
  const topic = topicOf(r);
  assert.equal(artifactStatus(topic), "已收敛");
  const md = buildArtifactMarkdown({ room: r, topic, version: 1, at: "2026-11-23T08:00:00.000Z" });
  assert.ok(md.startsWith("# "), "有标题");
  assert.ok(md.includes("**已收敛**"), "标收敛状态");
  assert.ok(md.includes("Topic #1"), "标段号");
  assert.ok(md.includes("参与成员：Deepseek、GLM"), "标成员");
  assert.ok(md.includes("## 一、原始诉求"));
  assert.ok(md.includes("## 二、最终答案"));
  assert.ok(md.includes("建议采用混合召回 + Reranker"), "有最终答案");
  assert.ok(md.includes("- 采用向量与词法混合召回"), "有共识条目");
  assert.ok(md.includes("- 增量索引的实现方案尚未统一"), "有待确认");
  assert.ok(md.includes("retrieval.py:120"), "证据带文件名与行号");
  assert.ok(md.includes("快照 v1"), "标版本");
});

test("预算耗尽 / 用户停止 / 中断：必须标未收敛并写清原因", () => {
  const cases = [
    [{ state: "concluded", stopReason: "budget" }, "未收敛（预算耗尽）"],
    [{ state: "concluded", stopReason: "paused" }, "未收敛（用户暂停）"],
    [{ state: "stopped", stopReason: "interrupted" }, "未收敛（进程中断）"],
    [{ state: "stopped" }, "未收敛（用户停止）"],
  ];
  for (const [state, expected] of cases) {
    assert.equal(artifactStatus(state), expected);
  }
});

test("没有结论时明确写「讨论没有得出结论」，不编造", () => {
  const r = room({ conclusion: null });
  const md = buildArtifactMarkdown({ room: r, topic: topicOf(r), version: 2 });
  assert.ok(md.includes("讨论没有得出结论"));
  assert.ok(md.includes("没有形成可复述的共识"));
  assert.ok(md.includes("快照 v2"), "版本号递增");
});

test("范围只收本段消息：其他段的引用不进证据", () => {
  const r = room({
    messages: [
      { id: "m1", memberId: "p1", text: "本段引用", refs: ["a.md"], topicId: "r1-tp1" },
      { id: "m2", memberId: "p2", text: "别段引用", refs: ["b.md"], topicId: "r1-tp0" },
    ],
  });
  const md = buildArtifactMarkdown({ room: r, topic: topicOf(r), version: 1 });
  assert.ok(md.includes("a.md"));
  assert.ok(!md.includes("b.md"), "别的段的引用不应混进来");
});

test("图片：独立小节写文件名/尺寸/附件 id；没有图片时不出现该节", () => {
  const r = room({
    messages: [
      {
        id: "m1", memberId: "you", text: "看这张图", topicId: "r1-tp1",
        images: [{ attachmentId: "att-abc", name: "shot.png", width: 800, height: 600 }],
      },
      { id: "m2", memberId: "p1", kind: "result", text: "收到", topicId: "r1-tp1" },
    ],
  });
  const md = buildArtifactMarkdown({ room: r, topic: topicOf(r), version: 1 });
  assert.ok(md.includes("## 六、图片"), "有图就该有图片小节");
  assert.ok(md.includes("你：shot.png（800×600） · 附件 `att-abc`"), "文件名、尺寸、附件 id 都要在");
  assert.ok(md.includes("图片保存在 DSH 附件里"), "说明图片不在 Markdown 里复制");

  const plain = buildArtifactMarkdown({ room: room(), topic: topicOf(room()), version: 1 });
  assert.ok(!plain.includes("## 六、图片"), "没有图片时不该出现空小节");
});
