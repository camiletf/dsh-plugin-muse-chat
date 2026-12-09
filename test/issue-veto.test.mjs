import test from "node:test";
import assert from "node:assert/strict";

import { vetoSameMatch, anchorsOf, anchorTextOf } from "../lib/runtime/issue-veto.js";
import { planIssues } from "../lib/runtime/issues.js";
import { bigramOverlapOf } from "../scripts/semantic/issue-pair-runner.mjs";

/* Same-Match Veto（0.164.1）
 *
 * 真实模型四轮跑分 0/0/0/2：出错的两组是「这个问题怎么处理」「要不要现在就定」，
 * 与已有议题的字符重叠都是 0.000——模型凭上下文指代入的。
 *
 * 否决判据不是全局重叠阈值（那会误拒 rs10「缓存选哪个」，它重叠只有 0.045
 * 但「缓存」是明确锚点），而是**语义锚点充分性**。
 */

const room = (issues = []) => ({ issueRegistry: issues });
const existing = (issueId, question) => ({ issueId, question, aliases: [] });

// ------------------------------------------------------------ ① 无锚点必须拦

test("否决：rs37「这个问题怎么处理」→ 不构成独立议题，不建节点", () => {
  const verdict = vetoSameMatch({ incoming: "这个问题怎么处理", target: "单次检索的业务条数上限定多少" });
  assert.equal(verdict.veto, true);
  assert.equal(verdict.action, "drop", "连讨论对象都没有，连议题都不算");
  assert.equal(verdict.reason, "no-semantic-anchor");
  assert.deepEqual(verdict.anchors, []);
});

test("否决：rs38「要不要现在就定」→ 同样是动作词，不建节点", () => {
  const verdict = vetoSameMatch({ incoming: "要不要现在就定", target: "缓存层该选进程内缓存还是 Redis 集中式缓存" });
  assert.equal(verdict.veto, true);
  assert.equal(verdict.action, "drop");
});

test("否决：指代 + 讨论动作词都不能充当锚点", () => {
  for (const incoming of ["上面那个再确认一下", "这个说法对不对", "那件事怎么看", "再确认一下"]) {
    const verdict = vetoSameMatch({ incoming, target: "日志格式统一用 jsonl 还是纯文本" });
    assert.equal(verdict.veto, true, `${incoming} 应该被拦`);
    assert.equal(verdict.action, "drop", incoming);
  }
});

// ------------------------------------------------------------ ② 低重叠但要放行

test("不否决：rs10「缓存选哪个」重叠只有 0.045，但「缓存」是明确锚点", () => {
  const incoming = "缓存选哪个";
  const target = "缓存层该选进程内缓存还是 Redis 集中式缓存";
  const overlap = bigramOverlapOf(incoming, target);
  assert.ok(overlap < 0.1, `这条本来就是低重叠（${overlap}）`);
  const verdict = vetoSameMatch({ incoming, target });
  assert.equal(verdict.veto, false, "低重叠不自动否决");
  assert.ok(verdict.shared.includes("缓存"), "锚点必须被识别出来");
});

test("不否决：同义改写不能因为字符不同被误拒", () => {
  const pairs = [
    ["单次检索的业务上限定为多少条？", "单次检索的业务条数上限定多少"],
    ["业务条数上限定多少", "单次检索的业务条数上限定多少"],
    ["日志格式怎么定", "日志格式统一用 jsonl 还是纯文本"],
    ["检索条数上限定多少", "检索条数上限定 200 还是 20000"],
    ["如何封住 from+size 窗口，取值多少", "from+size 窗口值取多少、如何封住"],
  ];
  for (const [incoming, target] of pairs) {
    const verdict = vetoSameMatch({ incoming, target });
    assert.equal(verdict.veto, false, `${incoming} 被误拒了`);
  }
});

// ------------------------------------------------------------ ③ planIssues 集成

test("集成：same_issue 但无锚点 → 不创建 Issue，映射为 null", () => {
  const r = room([existing("iss-1", "单次检索的业务条数上限定多少")]);
  const out = planIssues(r, [
    { id: "这个", question: "这个问题怎么处理", relation: "same_issue", matches: "iss-1" },
  ], "t");

  assert.equal(r.issueRegistry.length, 1, "不许凭空多一个节点");
  const mapping = out.mappings[0];
  assert.equal(mapping.issueId, null, "映射为 null，记忆保持 unanchored");
  assert.equal(out.droppedIds.length, 1);
  assert.equal(out.droppedIds[0].reason, "no-semantic-anchor");
});

test("集成：same_issue 有共享锚点 → 正常合并，不记否决", () => {
  const r = room([existing("iss-1", "缓存层该选进程内缓存还是 Redis 集中式缓存")]);
  const out = planIssues(r, [
    { id: "缓存选型", question: "缓存选哪个", relation: "same_issue", matches: "iss-1" },
  ], "t");

  assert.equal(r.issueRegistry.length, 1, "应该合并进已有议题");
  assert.equal(out.mappings[0].issueId, "iss-1");
  assert.equal(out.droppedIds.length, 0);
  assert.equal(r.issueRegistry[0].mergeVetoed, undefined, "放行时不留否决记录");
});

test("集成：same_issue 有锚点但对不上 → 降级建节点并留档 mergeVetoed", () => {
  const r = room([existing("iss-1", "单次检索的业务条数上限定多少")]);
  const out = planIssues(r, [
    { id: "超时", question: "请求超时时间设多少", relation: "same_issue", matches: "iss-1" },
  ], "t");

  assert.equal(r.issueRegistry.length, 2, "降级为独立议题");
  const created = r.issueRegistry[1];
  assert.ok(created.mergeVetoed, "必须留否决记录");
  assert.equal(created.mergeVetoed.action, "downgrade");
  assert.equal(created.mergeVetoed.reason, "anchor-mismatch");
  assert.equal(created.mergeVetoed.targetId, "iss-1");
  assert.equal(out.mappings[0].issueId, created.issueId);
});

test("集成：related_issue 完全不受否决机制影响", () => {
  const r = room([existing("iss-1", "单次检索的业务条数上限定多少")]);
  const out = planIssues(r, [
    { id: "深翻页", question: "要不要现在就定", relation: "related_issue", matches: "iss-1" },
  ], "t");

  assert.equal(r.issueRegistry.length, 2);
  const created = r.issueRegistry[1];
  assert.equal(created.relatedTo, "iss-1", "关联照旧建立");
  assert.equal(created.mergeVetoed, undefined, "否决只管 same_issue");
  assert.equal(out.droppedIds.length, 0);
});

test("集成：new_issue / uncertain 不受影响", () => {
  for (const relation of ["new_issue", "uncertain"]) {
    const r = room([existing("iss-1", "单次检索的业务条数上限定多少")]);
    planIssues(r, [{ id: "x", question: "这个问题怎么处理", relation }], "t");
    assert.equal(r.issueRegistry.length, 2, relation);
    assert.equal(r.issueRegistry[1].mergeVetoed, undefined, relation);
  }
});

// ------------------------------------------------------------ ④ 诊断不得伪装成模型输出

test("否决记录与模型 judgment 分开存放，不混进模型输出", () => {
  const r = room([existing("iss-1", "单次检索的业务条数上限定多少")]);
  const judgment = { subjectMatch: false, evidence: "模型自己的依据" };
  planIssues(r, [
    { id: "超时", question: "请求超时时间设多少", relation: "same_issue", matches: "iss-1", judgment },
  ], "t");

  const created = r.issueRegistry[1];
  assert.deepEqual(created.judgment, judgment, "模型原始 judgment 原样保留");
  assert.ok(created.mergeVetoed, "否决记录单独一份");
  assert.equal(created.judgment.mergeVetoed, undefined, "不许写进 judgment");
});

test("锚点抽取：单字不成锚点，通用词不残留", () => {
  assert.deepEqual(anchorsOf("这个问题怎么处理"), []);
  assert.ok(anchorsOf("缓存选哪个").includes("缓存"));
  assert.equal(anchorTextOf("这个说法对不对"), "");
});
