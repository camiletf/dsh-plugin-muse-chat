import test from "node:test";
import assert from "node:assert/strict";
import { similarity, convergenceOf, CONVERGENCE_THRESHOLD } from "../lib/runtime/convergence.js";

const say = (id, text, at) => ({ id, memberId: `m${id}`, name: id, text, at, kind: "result" });
const room = (messages) => ({ messages });

test("相似度：同一句话接近 1，完全不相干接近 0", () => {
  assert.ok(similarity("这个架构分层是三层", "这个架构分层是三层") > 0.99);
  assert.ok(similarity("这个架构分层是三层", "今天中午吃什么") < 0.1);
  assert.ok(similarity("预算大概五十万", "预算大概五十万左右") > CONVERGENCE_THRESHOLD);
});

test("最近一圈都在重复已有内容 → 收敛（repeat）", () => {
  const messages = [
    say("a", "这个架构分成三层，入口在 index.js", "2026-11-23T01:00:00Z"),
    say("b", "预算大概五十万，人力两名", "2026-11-23T01:00:10Z"),
    say("a", "这个架构分成三层，入口在 index.js", "2026-11-23T01:01:00Z"),
    say("b", "预算大概五十万，人力两名左右", "2026-11-23T01:01:10Z"),
  ];
  const result = convergenceOf(room(messages));
  assert.equal(result.converged, true);
  assert.equal(result.reason, "repeat");
  assert.equal(result.count, 2);
});

test("还在补充新信息 → 不收敛", () => {
  const messages = [
    say("a", "这个架构分成三层，入口在 index.js", "2026-11-23T01:00:00Z"),
    say("b", "预算大概五十万，人力两名", "2026-11-23T01:00:10Z"),
    say("a", "还有个风险：旧的迁移脚本没有回滚", "2026-11-23T01:01:00Z"),
    say("b", "兼容性上要确认 node 版本", "2026-11-23T01:01:10Z"),
  ];
  const result = convergenceOf(room(messages));
  assert.equal(result.converged, false);
  assert.equal(result.reason, null);
});

test("大家都 [pass] → 收敛（silence）", () => {
  const messages = [
    say("a", "[pass]", "2026-11-23T01:00:00Z"),
    say("b", "[pass]", "2026-11-23T01:00:10Z"),
  ];
  const result = convergenceOf(room(messages));
  assert.equal(result.converged, true);
  assert.equal(result.reason, "silence");
});

test("回执不算发言，不参与收敛判断", () => {
  const messages = [
    say("a", "这个架构分成三层", "2026-11-23T01:00:00Z"),
    say("b", "预算大概五十万", "2026-11-23T01:00:10Z"),
    { id: "x", memberId: "a", name: "a", kind: "ack", text: "我核对下 README", at: "2026-11-23T01:00:20Z" },
  ];
  assert.equal(convergenceOf(room(messages)).converged, false);
});
