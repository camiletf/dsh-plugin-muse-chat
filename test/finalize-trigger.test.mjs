import test from "node:test";
import assert from "node:assert/strict";

import {
  shouldAutoFinalize, alreadySummarized, MIN_SPOKEN, MIN_SPEAKERS, MIN_REQUEST_CHARS,
} from "../lib/runtime/finalize-trigger.js";

/* v1.4 · 什么时候自动整理结论
 *
 * 规则（实测后调整过）：
 *   ① 这一轮讨论**跑完**就是可以收敛的时刻——不必等「重复」或「沉默」
 *      （brief 深度只有 2 轮，等不到重复，永远触发不了）；
 *   ② 但寒暄不值得整理——用请求长度挡掉；
 *   ③ 同一轮只整理一次；上次全失败就等人工重试，不反复烧钱。 */

let seq = 0;
const msg = (memberId, text, extra = {}) => ({
  id: "m" + (seq += 1), memberId, name: memberId, kind: "result", text, ...extra,
});

const REQUEST = "OK，现在大家看一下项目架构，评估一下完整性";
const userMsg = (text = REQUEST) => ({ id: "u" + (seq += 1), memberId: "you", name: "你", text });

const roomOf = ({ spoken = [], request = REQUEST, stopReason = null, conclusion = null, jobs = null }) => ({
  id: "r",
  messages: [userMsg(request), ...spoken],
  stopReason,
  conclusion,
  jobs,
});

const TEXT_A = "缓存建议用 Redis，多实例必须看到同一份数据。";
const TEXT_B = "我反对，多一跳网络抖动时更慢，还多一个要运维的组件。";
const TEXT_C = "验收标准要写清 TTL 上限和抖动的降级行为，否则测不了。";

test("发言太少时不整理", () => {
  const room = roomOf({ spoken: [msg("p1", TEXT_A)] });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.should, false);
  assert.ok(verdict.reason.includes("发言太少"), verdict.reason);
});

test("只有一位成员说过话时不整理", () => {
  const room = roomOf({ spoken: [msg("p1", TEXT_A), msg("p1", TEXT_B)] });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.should, false);
  assert.ok(verdict.reason.includes("1 位成员"), verdict.reason);
});

test("寒暄不值得整理（请求太短）", () => {
  for (const text of ["hello", "随便聊聊", "大家都出来说个话"]) {
    const room = roomOf({
      request: text,
      spoken: [msg("p1", TEXT_A), msg("p2", TEXT_B), msg("p3", TEXT_C)],
    });
    const verdict = shouldAutoFinalize(room);
    assert.equal(verdict.should, false, text + " → " + verdict.reason);
    assert.ok(verdict.reason.includes("太短"), verdict.reason);
  }
});

test("实质请求 + 两位成员发过言 → 该整理（不等重复）", () => {
  const room = roomOf({ spoken: [msg("p1", TEXT_A), msg("p2", TEXT_B)] });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.should, true, verdict.reason);
  assert.ok(verdict.reason.includes("跑完"), verdict.reason);
  assert.equal(verdict.turns, 2);
  assert.equal(verdict.speakers, 2);
});

test("brief 深度只有 2 轮也能整理（这是之前的漏洞）", () => {
  // 三位成员但只轮到两位说话：等于 depth=brief 的真实情况
  const room = roomOf({
    spoken: [msg("p1", TEXT_A), msg("p2", TEXT_B)],
    stopReason: null,
  });
  assert.equal(shouldAutoFinalize(room).should, true);
});

test("重复导致的收敛会在 reason 里说明", () => {
  const prior = [msg("p1", TEXT_A), msg("p2", TEXT_B), msg("p3", TEXT_C)];
  const spoken = [...prior, msg("p1", TEXT_A), msg("p2", TEXT_B), msg("p3", TEXT_C)];
  const verdict = shouldAutoFinalize(roomOf({ spoken }));
  assert.equal(verdict.should, true);
  assert.ok(verdict.reason.includes("重复"), verdict.reason);
});

test("达到本场发言上限会在 reason 里说明", () => {
  const room = roomOf({
    spoken: [msg("p1", TEXT_A), msg("p2", TEXT_B), msg("p3", TEXT_C)],
    stopReason: "max-turns",
  });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.should, true);
  assert.ok(verdict.reason.includes("上限"), verdict.reason);
});

test("这一轮已经整理过 → 不重复整理", () => {
  const spoken = [msg("p1", TEXT_A), msg("p2", TEXT_B)];
  const room = roomOf({ spoken, conclusion: { sourceRefs: spoken.map((m) => m.id) } });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.should, false);
  assert.ok(verdict.reason.includes("已经整理过"), verdict.reason);
});

test("上一轮整理过、但这一轮有新发言 → 仍然整理", () => {
  const oldSpoken = [msg("p1", TEXT_A), msg("p2", TEXT_B)];
  const spoken = [...oldSpoken, msg("p3", TEXT_C), msg("p1", TEXT_A)];
  const room = roomOf({ spoken, conclusion: { sourceRefs: oldSpoken.map((m) => m.id) } });
  assert.equal(shouldAutoFinalize(room).should, true, "新发言没被覆盖，应该再整理一次");
});

test("上次三个任务全失败 → 等人工重试，不反复烧钱", () => {
  const room = roomOf({
    spoken: [msg("p1", TEXT_A), msg("p2", TEXT_B)],
    jobs: {
      conclusion: { status: "retryable_failed" },
      memory: { status: "retryable_failed" },
      relation: { status: "permanent_failed" },
    },
  });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.should, false);
  assert.ok(verdict.reason.includes("人工重试"), verdict.reason);
});

test("用户消息和系统消息不算成员发言", () => {
  const room = roomOf({
    spoken: [
      msg("you", REQUEST),
      msg("system", "（讨论开始）"),
      msg("p1", TEXT_A),
    ],
  });
  const verdict = shouldAutoFinalize(room);
  assert.equal(verdict.turns, 1, "只数了 1 条成员发言");
  assert.equal(verdict.should, false);
});

test("alreadySummarized：没有结论时返回 false", () => {
  assert.equal(alreadySummarized({ messages: [msg("p1", TEXT_A)] }), false);
  assert.equal(alreadySummarized(null), false);
});

test("常量与实现一致", () => {
  assert.equal(MIN_SPOKEN, 2);
  assert.equal(MIN_SPEAKERS, 2);
  assert.equal(MIN_REQUEST_CHARS, 10);
});
