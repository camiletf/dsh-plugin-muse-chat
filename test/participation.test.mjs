import test from "node:test";
import assert from "node:assert/strict";

import {
  noteUserMessage, noteSpeaker, eligibleSpeakers, exchangeOf, EXCHANGE_DEBOUNCE_MS,
} from "../lib/runtime/participation.js";

/* Adaptive Participation（v1.26）
 *
 * 普通群聊里 Agent 不断抢话。规则：
 *   只有**已参与当前这次交流**的成员才有资格继续；没参与的不自动加入；
 *   允许沉默；@ 与全员直通；连续消息在 debounce 窗口内合并。 */

const room = () => ({ participants: [{ name: "架构师" }, { name: "风险官" }, { name: "记录员" }] });

test("窗口外的消息开启新交流，参与名单清空", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  noteSpeaker(r, "架构师");
  const out = noteUserMessage(r, { at: 1000 + EXCHANGE_DEBOUNCE_MS + 1 });
  assert.equal(out.newExchange, true);
  assert.deepEqual(out.speakers, [], "新交流重新开始，谁都没参与");
});

test("窗口内的连续消息并入同一次交流，参与名单保留", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  noteSpeaker(r, "架构师");
  const out = noteUserMessage(r, { at: 1500 });
  assert.equal(out.newExchange, false);
  assert.deepEqual(out.speakers, ["架构师"], "连续追发不该丢掉已有参与关系");
  assert.equal(out.messageCount, 2);
});

test("只有参与过的人有资格继续", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  noteSpeaker(r, "架构师");
  const out = eligibleSpeakers(r, { participants: r.participants, scope: "auto" });
  assert.deepEqual(out.speakers, ["架构师"], "没参与的人不该自动加入");
  assert.equal(out.reason, "single-participant");
});

test("明确 @ → 直通，不经过参与判断", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  const out = eligibleSpeakers(r, { participants: r.participants, mentioned: ["风险官"], scope: "auto" });
  assert.deepEqual(out.speakers, ["风险官"]);
  assert.equal(out.reason, "explicit-mention");
});

test("要求全员 → 全都在名单里", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  const out = eligibleSpeakers(r, { participants: r.participants, scope: "all" });
  assert.equal(out.speakers.length, 3);
  assert.equal(out.reason, "all");
});

test("还没人参与时退回上层指定的候选", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  const out = eligibleSpeakers(r, { participants: r.participants, scope: "auto", fallback: "架构师" });
  assert.deepEqual(out.speakers, ["架构师"]);
  assert.equal(out.reason, "no-participant");
});

test("多候选交给上层做一次判断，不逐个调模型", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  noteSpeaker(r, "架构师");
  noteSpeaker(r, "风险官");
  const out = eligibleSpeakers(r, { participants: r.participants, scope: "auto" });
  assert.equal(out.speakers.length, 2);
  assert.equal(out.reason, "multi-participant");
});

test("允许沉默：没有候选时 speakers 为空", () => {
  const r = room();
  noteUserMessage(r, { at: 1000 });
  const out = eligibleSpeakers(r, { participants: r.participants, scope: "auto" });
  assert.deepEqual(out.speakers, []);
});

test("exchangeOf：没有交流记账时返回 null", () => {
  assert.equal(exchangeOf({}), null);
  assert.equal(exchangeOf(null), null);
});
