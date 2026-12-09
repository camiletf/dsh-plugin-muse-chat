import test from "node:test";
import assert from "node:assert/strict";

import { memoryWorthKeeping, MEMORY_MIN_CHARS } from "../lib/runtime/finalize-trigger.js";

/* 记忆写入的价值门槛（v1.24）
 *
 * 以前每次插话都跑一次记忆任务（1–3 次模型调用，还可能触发补充提取）。
 * 一句「今天天气不错」也会启动整套结构化提取——成本大头在这里。 */

test("短小的寒暄不值得写入", () => {
  assert.equal(memoryWorthKeeping({ text: "今天天气不错" }).keep, false);
  assert.equal(memoryWorthKeeping({ text: "嗯" }).keep, false);
  assert.equal(memoryWorthKeeping({ text: "" }).keep, false);
});

test("决策性表述必须记", () => {
  for (const text of ["就定 200", "以后都按这个来", "结论是走异步", "拍板了"]) {
    const out = memoryWorthKeeping({ text });
    assert.equal(out.keep, true, text);
    assert.equal(out.reason, "decision");
  }
});

test("带数值的约束必须记", () => {
  const out = memoryWorthKeeping({ text: "超时设 30 秒" });
  assert.equal(out.keep, true);
  assert.equal(out.reason, "constraint");
});

test("明确异议必须记（分歧是重要信息）", () => {
  const out = memoryWorthKeeping({ text: "我反对这么改" });
  assert.equal(out.keep, true);
  assert.equal(out.reason, "objection");
});

test("够长的消息算实质性内容", () => {
  const text = "啊".repeat(MEMORY_MIN_CHARS);
  const out = memoryWorthKeeping({ text });
  assert.equal(out.keep, true);
  assert.equal(out.reason, "substantive");
});

test("房间已经在协作执行中 → 一律记", () => {
  assert.equal(memoryWorthKeeping({ text: "嗯", room: { mode: "topic" } }).keep, true);
  assert.equal(memoryWorthKeeping({ text: "嗯", room: { style: "review" } }).keep, true);
});

test("房间已有议题或方案 → 说明是正经讨论，记", () => {
  assert.equal(memoryWorthKeeping({ text: "好", room: { issueRegistry: [{ issueId: "iss-1" }] } }).keep, true);
  assert.equal(memoryWorthKeeping({ text: "好", room: { positionRegistry: [{ positionId: "pos-1" }] } }).keep, true);
});

test("空房间里的寒暄 → 不记", () => {
  assert.equal(memoryWorthKeeping({ text: "在吗", room: {} }).keep, false);
});
