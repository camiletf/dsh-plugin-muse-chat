import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveIssue,
  findIssueMatch,
  normalizeIssueName,
  issueRegistryBrief,
  issueBriefText,
  checkIssueRelations,
  ISSUE_RELATIONS,
  planIssues } from "../lib/runtime/issues.js";
import { memorySchema, memorySystem, summaryBody, memorySupplementBody } from "../lib/runtime/prompts.js";

/* Issue Registry 语义解析链路（v1.33）
 *
 * 事故背景：schema 里从来没有 `relation` / `matches`，`issueRegistryBrief()` 也没有调用点，
 * 于是四分支语义解析从来没生效——`resolveIssue` 把一切都当 `new_issue`。
 * 真机上同一议题被拆成 iss-1 / iss-2，还凭空多了一个 iss-3「本场讨论」。
 *
 * 这组测试锁四件事：
 *   ① 四种 relation 各自的行为；
 *   ② 契约违约必须报错，不能静默新建；
 *   ③ 别名只在**确认同一议题之后**才写；
 *   ④ `topic:` 兜底标记不注册、模型能看到已有议题、超过 12 条时相关议题不丢。
 */

const room = () => ({ issueRegistry: [] });

const seed = (r, spec) => {
  const out = resolveIssue(r, spec);
  assert.equal(out.ok, true, `种子议题应当成功：${JSON.stringify(out)}`);
  return out.issueId;
};

// ---------------------------------------------------------------- ① 标点不同

test("① 标点不同、内容相同：规范化后全等命中，不需要模型表态", () => {
  const r = room();
  const id = seed(r, { question: "检索条数上限定 200 还是 20000？", relation: "new_issue" });

  // 同一条问题，去掉标点、改空格：应当确定性命中
  const same = resolveIssue(r, { question: "检索条数上限定200还是20000", relation: "" });
  assert.equal(same.ok, true, "确定性命中不需要 relation");
  assert.equal(same.created, false);
  assert.equal(same.issueId, id);
  assert.equal(same.reason, "normalized-match");
  assert.equal(r.issueRegistry.length, 1, "不能多建节点");
  assert.equal(normalizeIssueName("A，B。"), normalizeIssueName("AB"));
});

// ------------------------------------------- ② 标题增加了讨论要求 → same_issue

test("② 多了一句「各自说清理由」：语义判 same_issue 后复用，并登记别名", () => {
  const r = room();
  const id = seed(r, { question: "检索条数上限定 200 还是 20000？", relation: "new_issue" });

  const out = resolveIssue(r, {
    question: "检索条数上限定 200 还是 20000？各自说清理由和硬约束",
    relation: "same_issue",
    matches: id,
  });
  assert.equal(out.ok, true);
  assert.equal(out.created, false);
  assert.equal(out.issueId, id, "必须复用，不能新建");
  assert.equal(out.reason, "model-same-issue");
  assert.equal(r.issueRegistry.length, 1, "真机上这里会多出 iss-2");

  // 别名只在确认同一议题之后写入
  assert.equal(out.aliasAdded, "检索条数上限定 200 还是 20000？各自说清理由和硬约束");
  assert.deepEqual(r.issueRegistry[0].aliases, [out.aliasAdded]);

  // 下次再来同样的表述，确定性就能命中（不必再问模型）
  const again = findIssueMatch(r.issueRegistry, "检索条数上限定 200 还是 20000？各自说清理由和硬约束");
  assert.equal(again.issueId, id);
});

test("②b 别名不会被重复登记成两条", () => {
  const r = room();
  const id = seed(r, { question: "上限定多少", relation: "new_issue" });
  resolveIssue(r, { question: "上限定多少呢", relation: "same_issue", matches: id });
  resolveIssue(r, { question: "上限定多少呢", relation: "same_issue", matches: id });
  assert.equal(r.issueRegistry[0].aliases.length, 1);
});

// --------------------------------------------- ③ 主题相近但问题不同 → related

test("③ 主题相近但不是同一件事：related_issue 新建并记 relatedTo", () => {
  const r = room();
  const id = seed(r, { question: "检索条数上限定多少", relation: "new_issue" });

  const out = resolveIssue(r, {
    question: "这个上限怎么监控和告警",
    relation: "related_issue",
    matches: id,
  });
  assert.equal(out.ok, true);
  assert.equal(out.created, true, "related 要新建节点，不能合并");
  assert.equal(out.relatedTo, id);
  assert.equal(r.issueRegistry.length, 2);
  assert.equal(r.issueRegistry[1].relatedTo, id);
});

// ---------------------------------------------------- ④ 完全不同 → new_issue

test("④ 完全不同的问题：new_issue 新建", () => {
  const r = room();
  seed(r, { question: "检索条数上限定多少", relation: "new_issue" });
  const out = resolveIssue(r, { question: "发布窗口排在周几", relation: "new_issue" });
  assert.equal(out.ok, true);
  assert.equal(out.created, true);
  assert.equal(r.issueRegistry.length, 2);
});

// ------------------------------------------------------- ⑤ 判断不了 → uncertain

test("⑤ 无法判断：uncertain 保守新建，且打上 uncertain 标记", () => {
  const r = room();
  seed(r, { question: "检索条数上限定多少", relation: "new_issue" });
  const out = resolveIssue(r, { question: "要不要顺带把索引重建也做了", relation: "uncertain" });
  assert.equal(out.ok, true);
  assert.equal(out.created, true, "uncertain 一律新建（宁可留两个节点）");
  assert.equal(r.issueRegistry[1].uncertain, true);
  assert.equal(out.reason, "uncertain");
});

// ------------------------------------------------- ⑥ matches 指向不存在的 id

test("⑥ same_issue 指向不存在的 ID：建节点 + 标 unresolved，绝不静默当 new_issue", () => {
  const r = room();
  seed(r, { question: "检索条数上限定多少", relation: "new_issue" });
  const before = r.issueRegistry.length;

  const out = resolveIssue(r, { question: "检索上限设多少", relation: "same_issue", matches: "iss-99" });
  assert.equal(out.ok, true, "关系错了也要能落库（P1：内容不能丢）");
  assert.equal(out.created, true);
  assert.equal(out.unresolved, true, "必须显式标记未解析");
  assert.match(out.error, /matches-unknown/);
  assert.equal(r.issueRegistry.length, before + 1);

  const node = r.issueRegistry[r.issueRegistry.length - 1];
  assert.equal(node.relationUnresolved, true, "标记要挂在节点上，读侧看得见");
  assert.match(node.relationError, /matches-unknown:iss-99/);
});

test("⑥b related_issue 缺 matches / 指向不存在：同样是 unresolved 节点", () => {
  const r = room();
  seed(r, { question: "检索条数上限定多少", relation: "new_issue" });

  const missing = resolveIssue(r, { question: "上限怎么监控", relation: "related_issue" });
  assert.equal(missing.ok, true);
  assert.equal(missing.unresolved, true);
  assert.equal(missing.error, "matches-missing");

  const unknown = resolveIssue(r, { question: "上限怎么告警", relation: "related_issue", matches: "iss-99" });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.unresolved, true);
  assert.match(unknown.error, /matches-unknown/);
});

test("⑥c 自引用：unresolved，不会把节点指到自己身上", () => {
  const r = room();
  const out = resolveIssue(r, { id: "A", question: "议题 A 是什么", relation: "same_issue", matches: "A" });
  assert.equal(out.ok, true);
  assert.equal(out.unresolved, true);
  assert.equal(out.error, "matches-self");
});

test("⑦ relation 缺失：建节点并标 unresolved（不再整轮报错，也不静默当 new_issue）", () => {
  const r = room();
  seed(r, { question: "检索条数上限定多少", relation: "new_issue" });
  const before = r.issueRegistry.length;

  const out = resolveIssue(r, { question: "发布窗口排在周几" });
  assert.equal(out.ok, true);
  assert.equal(out.unresolved, true);
  assert.equal(out.error, "relation-missing");
  assert.equal(r.issueRegistry.length, before + 1);
  assert.equal(r.issueRegistry[r.issueRegistry.length - 1].relationUnresolved, true);
});

test("⑦b relation 非法值：同样建节点 + 标 unresolved", () => {
  const r = room();
  seed(r, { question: "检索条数上限定多少", relation: "new_issue" });
  const out = resolveIssue(r, { question: "发布窗口排在周几", relation: "duplicate" });
  assert.equal(out.ok, true);
  assert.equal(out.unresolved, true);
  assert.match(out.error, /relation-invalid/);
});

test("⑦d 同一个问题重复来：确定性匹配优先，不会因为上次 unresolved 就再建一个", () => {
  const r = room();
  const first = resolveIssue(r, { question: "上限到底定多少", relation: "same_issue", matches: "iss-99" });
  assert.equal(first.unresolved, true);
  const again = resolveIssue(r, { question: "上限到底定多少", relation: "same_issue", matches: "iss-99" });
  assert.equal(again.created, false);
  assert.equal(again.reason, "normalized-match");
  assert.equal(r.issueRegistry.length, 1);
});

test("⑦c checkIssueRelations 在落库前就能发现违约（保证重试不留半截注册表）", () => {
  const r = room();
  const id = seed(r, { question: "检索条数上限定多少", relation: "new_issue" });
  const problems = checkIssueRelations(r, [
    { question: "检索上限设多少", relation: "same_issue", matches: "iss-99" },
    { question: "发布窗口排在周几", relation: "" },
    { question: "检索条数上限定多少" },                              // 确定性命中，不需要 relation
    { question: "上限怎么监控", relation: "related_issue", matches: id }, // 合法
  ]);
  assert.equal(problems.length, 2, problems.join(" | "));
  assert.ok(problems[0].startsWith("matches-unknown"));
  assert.ok(problems[1].startsWith("relation-missing"));
});

// -------------------------------------- ⑧ 补充提取要看到主提取刚写的注册表

test("⑧ 主提取写入后，补充提取的 brief 必须包含新议题（不能复用旧快照）", () => {
  const r = room();
  const before = issueBriefText(issueRegistryBrief(r, 12, { hint: "检索条数上限" }));
  assert.match(before, /还没有任何议题/, "初始应当是空的");

  const id = seed(r, { question: "检索条数上限定 200 还是 20000？", relation: "new_issue" });
  const after = issueBriefText(issueRegistryBrief(r, 12, { hint: "检索条数上限" }));
  assert.ok(after.includes(id), "补充提取必须能看到刚写入的议题");
  assert.ok(after.includes("检索条数上限定"), "brief 要带问题原文");
});

test("⑧b 两条摘要路径都会把 brief 渲染进正文", () => {
  const guide = "· iss-1｜检索条数上限定多少  别名：上限设多少";
  const main = summaryBody({ topic: "T", transcript: "记录", schema: memorySchema(), issueGuide: guide });
  const supplement = memorySupplementBody({ gaps: [], memories: [], schema: memorySchema(), issueGuide: guide });
  assert.ok(main.includes("【已有议题】") && main.includes("iss-1"));
  assert.ok(supplement.includes("【已有议题】") && supplement.includes("iss-1"));
});

// ------------------------------------------ ⑨ 自动整理与手动 Finalize 同契约

test("⑨ 自动整理与手动 Finalize 共用同一套 schema 与 prompt", () => {
  // 两条路径都在 finalize.summarize 里跑同一个 memorySystem/memorySchema/summaryBody，
  // 差别只有 shouldRun 的门槛。这里锁住契约内容本身。
  const schema = memorySchema();
  for (const key of ["relation", "matches"]) {
    assert.ok(schema.includes(key), `schema 必须包含 ${key}`);
  }
  for (const relation of ISSUE_RELATIONS) {
    assert.ok(schema.includes(relation), `schema 必须列出 ${relation}`);
  }
  const system = memorySystem();
  assert.ok(system.includes("已有议题"), "system 要要求先对账");
  assert.ok(system.includes("same_issue") && system.includes("matches"), "system 要说明如何引用已有议题");
  assert.ok(system.includes("讨论要求不是议题身份"), "要把「各自说清理由」这类要求排除在议题身份之外");
});

// --------------------------------------------- ⑩ 超过 12 条时相关议题不能丢

test("⑩ 注册表超过 12 条时，相关的老议题仍然出现在 brief 里", () => {
  const r = room();
  // 先建一条"老"的相关议题
  const target = seed(r, { question: "检索条数上限定 200 还是 20000", relation: "new_issue" });
  // 再灌 20 条无关议题，把它挤出 slice(-12)
  for (let i = 0; i < 20; i += 1) {
    seed(r, { question: `无关议题第 ${i} 号：发布窗口与回滚策略`, relation: "new_issue" });
  }
  assert.equal(r.issueRegistry.length, 21);
  assert.ok(r.issueRegistry.length > 12);

  const brief = issueRegistryBrief(r, 12, { hint: "检索条数上限是不是该放宽到 20000" });
  assert.equal(brief.length, 12, "仍然只给 12 条");
  assert.ok(brief.some((entry) => entry.issueId === target), "相关的老议题不能被截断掉");

  // 没有提示词时退回「最近的 12 条」，行为可预期
  const fallback = issueRegistryBrief(r, 12);
  assert.equal(fallback.length, 12);
  assert.ok(!fallback.some((entry) => entry.issueId === target), "无 hint 时按时间取最近的");
});

// ------------------------------------------------- 兜底标记不能污染注册表

test("topic: 兜底标记不是议题：issueBriefText 不渲染它，resolveIssue 也不该被调用", () => {
  const r = room();
  // 校验层给没挂议题的 Position 塞的是 `topic:<tag>`；它表示"未归入议题"
  const marker = "topic:es";
  assert.ok(marker.startsWith("topic:"));
  // 用它去问 resolveIssue 会被当成一个新议题——所以调用方必须**先分支跳过**，
  // 这条断言就是防回归：只要有人把它交给 resolveIssue，注册表就会多一个节点。
  const out = resolveIssue(r, { id: marker, question: marker, relation: "new_issue" });
  assert.equal(out.ok, true, "resolveIssue 本身不会拒绝它（它只是个字符串）");
  assert.equal(r.issueRegistry.length, 1, "所以调用方必须先分支，见 finalize.recordMemories");
});

/* ---------------- 同批声明内的议题引用（0.156 真机回归） ----------------
 *
 * 真机：模型一次声明两个议题，第二个用 related_issue 指向**同批的第一个议题 id**。
 * 校验只认注册表 → 判 matches-unknown → 整轮记忆抽取作废（job 直接失败）。
 * 太严的校验比没有校验更糟。
 */

test("同批声明内的引用合法：第二个议题可以指向第一个的 id", () => {
  const r = room();
  const problems = checkIssueRelations(r, [
    { id: "检索条数上限", question: "单次检索业务支持的条数上限定为多少", relation: "new_issue", matches: "" },
    { id: "from+size窗口取值", question: "from+size 窗口限制取什么值", relation: "related_issue", matches: "检索条数上限" },
  ]);
  assert.deepEqual(problems, [], "同批引用不该被判非法");
});

test("自引用仍然要拒（自己指向自己没有意义）", () => {
  const r = room();
  const problems = checkIssueRelations(r, [
    { id: "A", question: "议题 A 是什么", relation: "related_issue", matches: "A" },
  ]);
  assert.ok(problems.some((line) => line.startsWith("matches-self")), problems.join("|"));
});

test("指向既不在注册表也不在同批输出里的 id：仍然要拒", () => {
  const r = room();
  const problems = checkIssueRelations(r, [
    { id: "A", question: "议题 A 是什么", relation: "related_issue", matches: "隔壁老王" },
  ]);
  assert.ok(problems.some((line) => line.startsWith("matches-unknown")), problems.join("|"));
});

/* ---------------- 两阶段议题规划（P1） ----------------
 *
 * 用户给的正确顺序：内容校验 → 合法记忆保存 → **Issue ID 分配** → 关系解析。
 * 必须先给本批所有议题分配 id，再解析关系——否则 `B related→A` 里 A 排在后面时就对不上。
 */

const planRoom = () => ({ issueRegistry: [] });

test("两阶段：后向引用（B 在 A 之前声明）也能建立关系", () => {
  const room = planRoom();
  const out = planIssues(room, [
    { id: "B", question: "深翻页怎么做", relation: "related_issue", matches: "A" },
    { id: "A", question: "上限多少", relation: "new_issue" },
  ], "t");
  assert.equal(out.problems.length, 0, out.problems.join("|"));
  const b = room.issueRegistry.find((entry) => entry.question === "深翻页怎么做");
  const a = room.issueRegistry.find((entry) => entry.question === "上限多少");
  assert.equal(b.relatedTo, a.issueId, "后向引用必须能解析到");
  assert.equal(b.relationUnresolved, undefined);
});

test("两阶段：链式 same_issue 收敛到一个节点（C→B→A）", () => {
  const room = planRoom();
  const out = planIssues(room, [
    { id: "A", question: "上限多少", relation: "new_issue" },
    { id: "B", question: "上限定多少合适", relation: "same_issue", matches: "A" },
    { id: "C", question: "上限到底定多少", relation: "same_issue", matches: "B" },
  ], "t");
  assert.equal(out.problems.length, 0, out.problems.join("|"));
  assert.equal(room.issueRegistry.length, 1, "三条说法是同一个议题");
  const mapping = Object.fromEntries(out.mappings.map((m) => [m.declaredId, m.issueId]));
  assert.equal(mapping.B, mapping.A);
  assert.equal(mapping.C, mapping.A);
});

test("两阶段：same_issue 成环 → 各自建节点并标 unresolved（不静默合并）", () => {
  const room = planRoom();
  const out = planIssues(room, [
    { id: "A", question: "问题甲说的是什么", relation: "same_issue", matches: "B" },
    { id: "B", question: "问题乙说的是什么", relation: "same_issue", matches: "A" },
  ], "t");
  assert.equal(room.issueRegistry.length, 2, "环形引用无法判定谁是本体，只能各留一个节点");
  for (const entry of room.issueRegistry) {
    assert.equal(entry.relationUnresolved, true);
    assert.match(entry.relationError, /matches-unknown/);
  }
  assert.equal(out.problems.length, 2);
});

test("两阶段：非法关系只标记，节点照样分配 id（内容不丢）", () => {
  const room = planRoom();
  const out = planIssues(room, [
    { id: "A", question: "上限多少", relation: "same_issue", matches: "iss-99" },
    { id: "B", question: "窗口怎么定", relation: "" },
  ], "t");
  assert.equal(room.issueRegistry.length, 2, "两条都要有稳定 id");
  assert.equal(out.mappings.length, 2);
  for (const entry of room.issueRegistry) {
    assert.equal(entry.relationUnresolved, true, "非法关系必须显式标记");
  }
});

test("planIssues：映射必须带 question（否则物化出来的议题记忆标题会退化成 id）", () => {
  const room = planRoom();
  const out = planIssues(room, [
    { id: "A", question: "单次检索的业务上限定为多少条", relation: "new_issue" },
  ], "t");
  assert.equal(out.mappings.length, 1);
  assert.equal(out.mappings[0].question, "单次检索的业务上限定为多少条", "真机 bug：这里漏了 question，标题变成 iss-1");
  assert.notEqual(out.mappings[0].question, out.mappings[0].issueId);
});
