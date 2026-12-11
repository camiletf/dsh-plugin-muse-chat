import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STANCE_EVENT_TYPES as STANCE_TYPES } from "../lib/runtime/beliefs.js";

/* 接线闸门（0.147.1 冻结）
 *
 * 连着三次事故，形状都一样：**代码写了，但没接上**，而且不报错。
 *
 *   0.146.2  system prompt 被适配器改写成 developer，网关整段丢弃
 *            → 不是没写提示词，是它没到模型
 *   0.147.0  Issue Registry 的四分支语义解析
 *            → issueRegistryBrief() 写了但零调用点，schema 里也没有 relation 字段
 *   0.147.1  模型直引稳定 id 被当成新议题
 *            → 接通之后才暴露，说明"接线"本身就是高风险动作
 *
 * 这三类失败的共同点是：**单元测试全绿、日志无异常、结果仍然是合法 JSON**。
 * 所以这里不看行为，只看「有没有接上」——源码级断言。
 *
 * 注意：这类测试故意读源码而不是 import，因为它要防的正是"import 不到但也不报错"。
 */

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

/** 取某个调用点之后的一小段，用来检查同一次调用的参数对象。 */
const windowAfter = (source, index, size = 700) => source.slice(index, index + size);

// ------------------------------------------- ① 记忆提取必须带 issueGuide

test("闸门：两条记忆提取路径都必须传 issueGuide（否则模型又看不到已有议题）", () => {
  const source = read("../lib/runtime/finalize.js");

  // ① 主提取：summaryBody 有几处调用（结论/关系任务也用同一个 body 构造器），
  //    只对**记忆**那两处（带 memorySchema 的 / 补充提取）要求 issueGuide
  const summaryCalls = [...source.matchAll(/prompts\.summaryBody\(\s*\{/g)];
  const memoryCalls = summaryCalls.filter((hit) => windowAfter(source, hit.index).includes("memorySchema"));
  assert.ok(memoryCalls.length >= 1, "找不到主提取的 summaryBody 调用点");
  for (const hit of memoryCalls) {
    assert.match(
      windowAfter(source, hit.index),
      /issueGuide\s*:/,
      "主提取没有 issueGuide——模型又看不到已有议题了",
    );
  }

  // ② 补充提取：必须带 issueGuide，而且是现取的
  const supplement = [...source.matchAll(/prompts\.memorySupplementBody\(\s*\{/g)];
  assert.ok(supplement.length >= 1, "找不到补充提取的调用点");
  for (const hit of supplement) {
    const block = windowAfter(source, hit.index, 900);
    assert.match(block, /issueGuide\s*:/, "补充提取没有 issueGuide");
    assert.match(block, /issueGuideFor\(/, "补充提取必须现取 brief，不能传快照");
  }
});

test("闸门：issueRegistryBrief 必须真的被调用（它曾经是一段死代码）", () => {
  const source = read("../lib/runtime/finalize.js");
  assert.match(source, /issueRegistryBrief/, "finalize 必须 import issueRegistryBrief");
  const calls = [...source.matchAll(/issueRegistryBrief\s*\(/g)];
  // 一次是 import 解构不算调用；至少要有一处真正的调用
  assert.ok(calls.length >= 1, "issueRegistryBrief 只有 import 没有调用 —— 又变成死代码了");
  // 更严格：调用必须出现在 issueGuideFor 里，且带 hint
  assert.match(source, /issueRegistryBrief\(\s*room\s*,\s*12\s*,\s*\{\s*hint/, "brief 必须带 hint 现取");
});

test("闸门：brief 现取，不能提前算好放进变量复用", () => {
  const source = read("../lib/runtime/finalize.js");
  // 允许的形式：const issueGuideFor = (hint) => issueBriefText(issueRegistryBrief(room, 12, { hint }));
  assert.match(source, /const\s+issueGuideFor\s*=\s*\(hint\)\s*=>/, "必须保留 issueGuideFor 这个按需构造器");
  // 禁止的形态：在 summarize 顶部一次性算出快照再复用
  assert.doesNotMatch(
    source,
    /const\s+\w+\s*=\s*issueBriefText\(issueRegistryBrief\(room/,
    "不允许把 brief 算成快照——补充提取必须看到主提取刚写入的议题",
  );
});

// ------------------------------------------- ② schema 契约必须带着 relation

test("闸门：memorySchema 的 issues 必须带 relation 与 matches", () => {
  // 直接读源码，避免"改了函数但 schema 还是旧的"
  const source = read("../lib/runtime/prompts.js");
  const schemaHits = [...source.matchAll(/"issues":\[\{[^}]*\}\]/g)];
  assert.ok(schemaHits.length >= 1, "找不到 issues 的 schema 片段");
  for (const hit of schemaHits) {
    assert.ok(hit[0].includes("relation"), `issues schema 缺 relation：${hit[0].slice(0, 80)}`);
    assert.ok(hit[0].includes("matches"), `issues schema 缺 matches：${hit[0].slice(0, 80)}`);
  }
});

test("闸门：两种关系的 matches 必填规则仍在 prompt 里", () => {
  const source = read("../lib/runtime/prompts.js");
  assert.match(source, /same_issue[\s\S]{0,120}matches/, "same_issue 要说明必须给 matches");
  assert.match(source, /讨论要求不是议题身份/, "要把「各自说清理由」排除在议题身份之外");
});

// ------------------------------------------- ③ system prompt 的双通道

test("闸门：openStream 必须把 system 内联进消息（适配器换角色也不会丢）", () => {
  const source = read("../lib/runtime/util.js");
  assert.match(source, /export function withInlineSystem/, "withInlineSystem 不能被删");
  assert.match(
    source,
    /llm\.stream\(\{\s*\.\.\.withInlineSystem\(options\)/,
    "openStream 必须走 withInlineSystem，否则又只剩 system 单通道",
  );
});

test("闸门：judgeIntent 必须走 lowestReasoningEffort（不能自己挑 off）", () => {
  const source = read("../lib/runtime/routing.js");
  assert.match(source, /lowestReasoningEffort/, "推理档只能走 finalize 里那个白名单函数");
  assert.doesNotMatch(source, /EFFORT_ORDER/, "不许再自己造一套档位顺序（曾经挑到上游会 400 的 off）");
  assert.match(source, /reason: "no-model"/, "缺 provider/model 必须快速失败，不能静默发空请求");
});

test("闸门：路由判据必须同时进 user 消息（system 单通道曾经静默失效）", () => {
  const source = read("../lib/runtime/routing.js");
  assert.match(source, /const body = `\$\{criteria\}/, "判据要拼进正文");
});

// ------------------------------------------- ④ 兜底不许污染注册表

test("闸门：topic: 兜底标记必须在 resolveIssue 之前被跳过", () => {
  const source = read("../lib/runtime/finalize.js");
  const guard = /String\(candidate\.issueId\)\.startsWith\("topic:"\)\s*\)\s*continue;/;
  assert.match(source, guard, "topic: 分支必须直接 continue，绝不能交给 resolveIssue 建节点");
  assert.doesNotMatch(source, /"本场讨论"/, "「本场讨论」这个假议题必须彻底消失");
});

test("闸门：稳定 id 直引用必须先查注册表再决定是否新建", () => {
  const source = read("../lib/runtime/finalize.js");
  assert.match(
    source,
    /entry\.issueId === candidate\.issueId[\s\S]{0,200}existing\.lastSeenAt/,
    "引用已存在的稳定 id 必须直接复用（0.147.1 的回归点）",
  );
});
// ------------------------------------------- ⑤ Position 不许含 Speaker

test("闸门：Position 的名称匹配必须摘掉说话人（数据模型：Position 是方案，Claim 才是谁主张）", () => {
  const source = read("../lib/runtime/positions.js");
  assert.match(source, /export function stripSpeakerNames/, "stripSpeakerNames 不能被删");
  assert.match(
    source,
    /stripSpeakerNames\(title,\s*speakerNamesOf\(room\)\)/,
    "第②层名称匹配必须先摘说话人——否则两个人提同一个无约束方案会碎成两个 Position",
  );
});

test("闸门：proposedBy 只记录，不许进入身份三元组", () => {
  const source = read("../lib/runtime/positions.js");
  // 只取 identityOf 的函数体，别把后面 stripSpeakerNames 的注释也算进来
  const match = source.match(/export function identityOf[\s\S]*?\n\}/);
  assert.ok(match, "找不到 identityOf");
  const identityBlock = match[0];
  assert.doesNotMatch(identityBlock, /speaker|proposedBy|claimedBy/, "身份三元组里不允许出现说话人字段");
});

// ------------------------------------------- ⑥ 写入层：Position 不含 Speaker

test("闸门：normalizeItem 必须在写入层摘掉标题里的说话人", () => {
  const source = read("../lib/runtime/memory.js");
  assert.match(source, /stripSpeakerNames\(rawTitle,\s*speakerNames\)/, "写入层必须摘人名，不能只靠 prompt");
  assert.match(source, /ctx\.speakerNames/, "说话人名单来自调用方（room.participants）");
});

test("闸门：Claim 投影不许从 title 推断归属", () => {
  const source = read("../lib/runtime/memory.js");
  const block = source.match(/export function claimOf[\s\S]*?\n\}/);
  assert.ok(block, "找不到 claimOf");
  assert.doesNotMatch(block[0], /title/, "Claim 的 claimedBy 只能来自 claimedBy 字段，不许读 title");
  assert.match(block[0], /claimedBy:\s*String\(item\.claimedBy/, "归属必须直接读 claimedBy");
});

// ------------------------------------------- ⑥ StanceEvent 数据模型（P3.1）

test("闸门：事件类型必须来自常量，不许散落成字符串字面量", () => {
  const source = read("../lib/runtime/beliefs.js");
  const literal = [...source.matchAll(/type:\s*["']stance\//g)];
  assert.equal(literal.length, 0, "事件类型必须写 STANCE_EVENT_TYPES.xxx，不能再写字面量");
  assert.match(source, /STANCE_EVENT_TYPES\.UPDATED/);
  assert.match(source, /STANCE_EVENT_TYPES\.SWITCH/);
});

test("闸门：两类事件都必须先查幂等键再落库", () => {
  const source = read("../lib/runtime/beliefs.js");
  const argBlock = source.match(/export function applyArgument[\s\S]*?\n\}/)[0];
  const switchBlock = source.match(/export function applySwitch[\s\S]*?\n\}/)[0];
  assert.match(argBlock, /appliedKeys\.includes\(argumentKey\)/, "applyArgument 必须先查幂等");
  assert.match(argBlock, /appliedKeys\.push\(argumentKey\)/, "成功后才登记幂等键");
  assert.match(switchBlock, /appliedKeys\.includes\(switchKey\)/, "applySwitch 必须先查幂等");
  assert.match(switchBlock, /appliedKeys\.push\(switchKey\)/, "成功后才登记幂等键");
});

test("闸门：改口必须做同 Issue 校验", () => {
  const source = read("../lib/runtime/beliefs.js");
  assert.match(source, /sameIssueOf\(room,\s*from,\s*to\)/, "跨议题的 A→B 不是改口");
  assert.match(source, /cross-issue-switch/, "拒收要留痕");
});

// ------------------------------------------- ⑦ propose 等价校验 / Belief 派生

test("闸门：propose 必须先做等价校验再新建（防「其实已有方案」被凭空多建一个）", () => {
  const source = read("../lib/runtime/finalize.js");
  const proposeBlock = source.slice(Math.max(0, source.indexOf('kind === "propose"')), source.indexOf('kind === "propose"') + 1600);
  assert.match(proposeBlock, /equivalentPositionOf\(room, argument\.proposal/, "propose 分支必须查等价方案");
  assert.ok(
    proposeBlock.indexOf("equivalentPositionOf") < proposeBlock.indexOf("resolvePosition"),
    "等价校验必须发生在 resolvePosition（新建）之前",
  );
  assert.match(proposeBlock, /positionReuseLog/, "复用要留痕，便于观察 propose 误报率");
});

test("闸门：Belief 必须是事件流的派生状态", () => {
  const source = read("../lib/runtime/beliefs.js");
  assert.match(source, /export function rebuildBeliefs/, "必须能从事件重建");
  assert.match(source, /export function reconcileBeliefs/, "必须能发现绕过事件的篡改");
  assert.match(source, /export function stanceHistoryOf/, "必须能查立场历史");
  // 重建必须取记录值，而不是重算 delta（否则重放会叠加）
  const rebuild = source.match(/export function rebuildBeliefs[\s\S]*?\n\}/)[0];
  assert.match(rebuild, /logoddsAfter/, "重建要取事件里记录的 after 值");
  assert.doesNotMatch(rebuild, /weight|uptake|anchoring/, "重建不许重算算术");
});

// ------------------------------------------- ⑧ 事件类型必须全在枚举里

test("闸门：事件类型不许散落成字面量（枚举之外一律不允许）", () => {
  // 真机暴露过的问题：beliefs.js 里改了枚举，memory.js 里还在写裸字符串，
  // 结果 events 里同时出现 stance/changed 与两个 beliefs 类型，枚举是残缺的。
  const allowed = new Set(Object.values(STANCE_TYPES));
  const offenders = [];

  // beliefs.js：字面量只允许出现在枚举定义块里
  const beliefs = read("../lib/runtime/beliefs.js");
  const enumBlockEnd = beliefs.indexOf("});", beliefs.indexOf("STANCE_EVENT_TYPES"));
  const outsideEnum = beliefs.slice(enumBlockEnd);
  for (const match of outsideEnum.matchAll(/type:\s*["'`](stance\/[a-z_]+)["'`]/g)) {
    offenders.push("beliefs.js 枚举块之外: " + match[1]);
  }

  // memory.js / finalize.js：一个裸字面量都不许有
  for (const file of ["../lib/runtime/memory.js", "../lib/runtime/finalize.js"]) {
    const source = read(file);
    for (const match of source.matchAll(/type:\s*["'`](stance\/[a-z_]+)["'`]/g)) {
      offenders.push(file + ": " + match[1]);
    }
  }

  assert.deepEqual(offenders, [], "必须写 STANCE_EVENT_TYPES.xxx：" + offenders.join(", "));
  assert.equal(allowed.size, 3, "三种来源：updated / switch_support / changed");
});

// ------------------------------------------- ⑨ Arbiter 接入（P4.2）

test("闸门：两条写入路径都必须先过仲裁", () => {
  const beliefs = read("../lib/runtime/beliefs.js");
  const memory = read("../lib/runtime/memory.js");
  assert.match(beliefs, /arbitrateStance\(room,\s*\{/, "语义链路必须先仲裁");
  assert.match(memory, /arbitrateStance\(room,\s*\{/, "结构链路必须先仲裁");
});

test("闸门：仲裁必须发生在 beliefs 写入之前（否则拒绝时无法回退）", () => {
  const source = read("../lib/runtime/beliefs.js");
  const switchBlock = source.match(/export function applySwitch[\s\S]*?\n\}/)[0];
  const verdictAt = switchBlock.indexOf("arbitrateStance");
  const beliefAt = switchBlock.indexOf("room.beliefs[fromKey] =");
  assert.ok(verdictAt > 0 && beliefAt > 0, "找不到仲裁或数值写入");
  assert.ok(verdictAt < beliefAt, "必须先裁决、后改数值：顺序反了就没有回退路径");
});

test("闸门：结构事件必须带 provenance（用 sourceRefs，不是 sourceMessageId）", () => {
  const source = read("../lib/runtime/memory.js");
  const block = source.match(/export function recordStanceChange[\s\S]*?\n\}/)[0];
  assert.match(block, /provenance:\s*Array\.isArray\(item\.sourceRefs\)/, "溯源要用 sourceRefs（实测 sourceMessageId 是空的）");
  assert.doesNotMatch(block, /sourceMessageId\s*:/, "不许再补一个实际为空的字段（注释里的说明不算）");
});

// ------------------------------------------- ⑩ Position 准入门槛（P4.3）

test("闸门：只有 claim/decision 才允许创建 Position", () => {
  const source = read("../lib/runtime/finalize.js");
  const block = source.match(/const resolvedPosition = canCreatePosition\(item\)[\s\S]{0,700}/);
  assert.ok(block, "finalize 必须用 canCreatePosition 把关——真机上一条 fact 长出了 pos-4");
  assert.match(block[0], /canCreatePosition\(item\)\s*\?/, "必须按 kind 分流");
});

test("闸门：第①层身份匹配必须容忍缺单位（否则占位符会造出重复 Position）", () => {
  const source = read("../lib/runtime/positions.js");
  assert.match(source, /identityCompatible\(entry\.identity, identity\)/, "第①层要用 identityCompatible，不能用字符串全等");
  const fn = source.match(/export function identityCompatible[\s\S]*?\n\}/);
  assert.ok(fn, "identityCompatible 不能被删");
  assert.match(fn[0], /if \(!leftUnit \|\| !rightUnit\) return true/, "一边没单位要不构成区分");
});

// ------------------------------------------- ⑪ Position ID 单一所有权（P0）

test("闸门：Position id 只能由 Registry 分配，不许再有兜底生成器", () => {
  const source = read("../lib/runtime/memory.js");
  assert.doesNotMatch(source, /export function positionIdOf/, "positionIdOf 已经没有分配权，不许复活");
  assert.doesNotMatch(source, /`pos-\$\{squash\(/, "不许再用字符串拼一个注册表里不存在的 Position id");
});

test("闸门：finalize 拿不到方案时必须标记 unresolved，而不是造 id", () => {
  const source = read("../lib/runtime/finalize.js");
  assert.match(source, /positionUnresolved = true/, "解析失败要显式标记");
  const block = source.match(/const resolvedPosition = canCreatePosition\(item\)[\s\S]{0,900}/);
  assert.ok(block, "找不到 Position 解析块");
  assert.doesNotMatch(block[0], /positionIdOf/, "不许在解析块里兜底造 id");
  assert.match(block[0], /if \(resolvedPosition\) \{\s*item\.positionId = resolvedPosition\.positionId;/, "只有 Registry 给的 id 才能落到记忆上");
});

// ------------------------------------------- ⑫ 关系错误不许让整轮失败（P1）

test("闸门：议题关系问题只能降级，不许再抛错让整轮记忆作废", () => {
  const source = read("../lib/runtime/finalize.js");
  assert.doesNotMatch(source, /throw jobFailure\(`议题关系不合法/, "曾经因为这条把整轮记忆丢掉了");
  const gate = source.match(/const relationIssues = checkIssueRelations[\s\S]{0,400}/);
  assert.ok(gate, "找不到关系预检");
  assert.doesNotMatch(gate[0], /throw /, "预检只能记 warning");
  assert.match(gate[0], /issueRelationProblems/, "问题要留在房间上可观测");
});

test("闸门：resolveIssue 遇到非法关系必须建节点并标记，不许返回失败", () => {
  const source = read("../lib/runtime/issues.js");
  const fn = source.match(/export function resolveIssue[\s\S]*?\n\}/);
  assert.ok(fn, "找不到 resolveIssue");
  assert.match(fn[0], /relationUnresolved: true/, "节点上要有标记");
  assert.match(fn[0], /const unresolved = \(error\) => createNode/, "降级路径要显式");
  // 关系分支里不允许再出现 ok:false（那会让内容落不了库）
  const relationBranches = fn[0].slice(fn[0].indexOf("const relation = "));
  assert.doesNotMatch(relationBranches, /ok: false/, "关系问题不许直接把整条判失败");
});

test("闸门：recordMemories 必须走两阶段 planIssues（先分配 id，再解析关系）", () => {
  const source = read("../lib/runtime/finalize.js");
  assert.match(source, /planIssues\(room, issueList, at\)/, "议题必须先统一分配 id");
  const planAt = source.indexOf("planIssues(room, issueList, at)");
  const remapAt = source.indexOf("原始名换成注册表里的稳定 id");
  assert.ok(planAt > 0, "找不到 planIssues 调用");
  // planIssues 必须在候选改写之前：否则关系解析时拿不到稳定 id
  if (remapAt > 0) assert.ok(planAt < remapAt, "关系解析必须在候选改名之前完成");
});

test("闸门：准入校验必须排在 Position 注册之前（否则被丢弃的记忆会留下孤儿方案）", () => {
  const source = read("../lib/runtime/finalize.js");
  const admissionAt = source.indexOf("const admission = validateExtraction(item)");
  const positionAt = source.indexOf("const resolvedPosition = canCreatePosition(item)");
  assert.ok(admissionAt > 0 && positionAt > 0, "两个锚点都要在");
  assert.ok(admissionAt < positionAt, "先准入、再注册 —— 反了就会留下没有记忆引用的 Position");
});

test("闸门：planIssues 的映射必须带 question", () => {
  const source = read("../lib/runtime/issues.js");
  assert.match(source, /mappings\.push\(\{ declaredId, issueId, question, created \}\)/,
    "漏了 question，物化出来的议题记忆标题会退化成 id");
});

// ------------------------------------------- ⑬ 证据链（P2）

test("闸门：来源必须由程序反查，不许让模型编 id", () => {
  const schema = read("../lib/runtime/prompts.js");
  assert.doesNotMatch(schema, /sourceMessageIds/, "schema 不许要求模型给来源 id（先只做确定性反查）");
  const memory = read("../lib/runtime/memory.js");
  assert.match(memory, /export function sourcesOf/, "反查函数必须在");
  const finalize = read("../lib/runtime/finalize.js");
  assert.match(finalize, /const sources = sourcesOf\(scoped, item\)/, "finalize 要用反查结果");
  assert.match(finalize, /item\.sourceUnresolved = true/, "追溯不到要显式标记，不编 id");
});

test("闸门：quoteSupported 与 sourcesOf 不许各写一套匹配逻辑", () => {
  const source = read("../lib/runtime/memory.js");
  const block = source.match(/export function quoteSupported[\s\S]*?\n\}/);
  assert.ok(block, "找不到 quoteSupported");
  assert.match(block[0], /sourcesOf\(scoped, item\)\.ids\.length > 0/,
    "两者必须是同一份逻辑，否则会各自漂移");
  assert.doesNotMatch(block[0], /haystack\.includes/, "旧的拼接匹配要删干净");
});

// ------------------------------------------- ⑭ 议题身份只有一套（P3）

test("闸门：不许复活 issueKey（议题身份只能有 issueId）", () => {
  const files = [
    "../lib/runtime/memory.js",
    "../lib/runtime/memory-guards.js",
    "../lib/runtime/validate.js",
    "../lib/runtime/finalize.js",
  ];
  const offenders = [];
  for (const file of files) {
    const code = read(file)
      .split("\n")
      .filter((line) => {
        const trimmed = line.trim();
        return !trimmed.startsWith("*") && !trimmed.startsWith("//") && !trimmed.startsWith("/*");
      })
      .join("\n");
    if (/issueKey/.test(code)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], "注释里说明历史可以，代码里不许再用");
});

test("闸门：Position 的议题锚点只能是 issueId", () => {
  const source = read("../lib/runtime/memory.js");
  const block = source.match(/issueId: declaredIssueIdOf\(raw\)/);
  assert.ok(block, "normalizeItem 只认真实议题 id（null 表示未归属）");
});

// ------------------------------------------- ⑮ 不再伪造 topic: 锚点（0.161）

test("闸门：validate 不许再生成 topic: 伪 Issue ID", () => {
  const source = read("../lib/runtime/validate.js");
  const block = source.match(/const usableIssueId[\s\S]{0,400}/);
  assert.ok(block, "找不到 issueId 归一逻辑");
  assert.doesNotMatch(block[0], /`topic:\$\{/, "不许再拼 topic: id");
  assert.match(block[0], /startsWith\("topic:"\)/, "历史 topic: 要显式不认");
});

test("闸门：未归属的主张不许产生 Position", () => {
  const source = read("../lib/runtime/positions.js");
  const fn = source.match(/export function canCreatePosition[\s\S]*?\n\}/);
  assert.ok(fn, "找不到 canCreatePosition");
  assert.match(fn[0], /issueId\.startsWith\("topic:"\)/, "伪锚点也要挡");
  assert.match(fn[0], /Boolean\(issueId\)/, "必须有真实议题");
});

// ------------------------------------------- ⑯ 能力必须接上（0.162）

test("闸门：新增能力必须有生产调用点（历史上 issueRegistryBrief 零调用点让整套设计空转）", () => {
  const sources = ["../lib/index.js", "../lib/runtime/finalize.js", "../lib/runtime/memory.js"]
    .map(read)
    .join("\n");
  for (const name of ["auditEvidenceChain", "linkClaimToIssue"]) {
    const uses = (sources.match(new RegExp(name, "g")) || []).length;
    assert.ok(uses >= 2, `${name} 只有定义没有调用点（定义 1 + 调用 ≥1）`);
  }
});

test("闸门：证据链体检要出现在 diagnostics 里", () => {
  const source = read("../lib/index.js");
  assert.match(source, /evidenceChain: \(\(\) => \{/, "diagnostics 必须把体检结果报出来");
  assert.match(source, /danglingIssue \+= audit\.danglingIssue\.length/, "要统计真悬空");
  assert.match(source, /unassignedClaims \+= audit\.unassignedClaims\.length/, "未归属单独统计");
});

test("闸门：补关联路由要校验房间与 issueId", () => {
  const source = read("../lib/index.js");
  const block = source.match(/linkIssueMatch && method === "POST"[\s\S]{0,1200}/);
  assert.ok(block, "找不到 link-issue 路由");
  assert.match(block[0], /房间不存在/, "房间要先查");
  assert.match(block[0], /需要 issueId/, "空 issueId 要拒");
  assert.match(block[0], /persistRooms\(\)/, "改完要落盘");
});

// ------------------------------------------- ⑰ 运行时版本可见（0.164.2）

test("闸门：diagnostics 必须暴露插件版本（否则验收无法确认运行时加载了什么）", () => {
  const source = read("../lib/index.js");
  assert.match(source, /const ENGINE_VERSION = \(\(\) => \{/, "版本要在加载时读出来");
  assert.match(source, /engineVersion: ENGINE_VERSION/, "必须挂到 diagnostics 上");
  const pkg = JSON.parse(read("../package.json"));
  assert.ok(pkg.version, "package.json 要有 version");
});

// ------------------------------------------- ⑱ 记忆面板在右侧抽屉（0.167）

test("闸门：记忆面板必须挂在右侧抽屉里，不能内嵌在主列", () => {
  const source = read("../lib/client.js");
  // 0.172.1 之后抽屉挂载是多行的（要带实测高度），只查这两样都在
  const mount = source.slice(source.indexOf("memOpen && room ? h('div', {"), source.indexOf("h(MemoryPanel, {") + 20);
  assert.ok(mount.includes("V.drawer"), "面板要放进抽屉");
  assert.match(source, /\{ \.\.\.V\.drawer, position: 'sticky'/, "抽屉要 sticky + 定高，否则头部跟不住");
  assert.match(source, /shell: \{ display: 'flex', flexDirection: 'row'/, "外壳必须是横向布局");
  const columnPart = source.slice(
    source.indexOf("return h('div', { style: V.shell },"),
    source.indexOf("V.drawer },"),
  );
  assert.doesNotMatch(columnPart, /h\(MemoryPanel, \{/, "主列里不许再出现面板：顶部横条会把讨论挤扁");
});

// ------------------------------------------- ⑲ 布局比例与工具抽屉（0.168）

test("闸门：群聊是主工作区，记忆抽屉不超过 30%", () => {
  const source = read("../lib/client.js");
  const drawer = source.match(/drawer: \{[\s\S]{0,240}/);
  assert.ok(drawer, "找不到抽屉样式");
  assert.match(drawer[0], /width: '30%'/, "抽屉宽度必须是 30%，群聊占大头");
  assert.doesNotMatch(drawer[0], /width: '46%'/, "46% 会把群聊挤小");
});

test("闸门：抽屉里不许再并排两栏（30% 放不下）", () => {
  const source = read("../lib/client.js");
  assert.doesNotMatch(source, /V\.twoCol/, "两栏布局已删，改用列表 → 钻取");
  const issueBranch = source.match(/if \(view === 'issue'\) \{[\s\S]{0,600}/);
  assert.ok(issueBranch, "找不到议题分支");
  assert.match(issueBranch[0], /return issueId\s*\n?\s*\? h\(IssueDetailView/, "选中才进详情");
  assert.match(issueBranch[0], /onBack: \(\) => setIssueId\(null\)/, "详情要有返回列表");
});

test("闸门：输入框不再有模式选择（默认自动调度）", () => {
  const source = read("../lib/client.js");
  assert.doesNotMatch(source, /PLAN_MODES/, "模式表已删");
  assert.doesNotMatch(source, /'方式'/, "输入框上方那行「方式」已删");
  assert.match(source, /explicit: null/, "显式模式恒为 null，交给 IntentRouter");
});


// ------------------------------------------- ⑳ 抽屉头部常驻（0.170）

test("闸门：抽屉头必须用 sticky 常驻（不能靠 overflow 裁剪）", () => {
  const source = read("../lib/client.js");
  const pane = source.match(/pane: \{[^}]*\}/);
  assert.ok(pane, "找不到 pane 样式");
  // 曾经用 overflow:hidden 让内部滚，但 sticky 只对最近的滚动祖先生效，
  // 加了 overflow 之后 sticky 反而失效——两者不能同时用
  assert.doesNotMatch(pane[0], /overflow: 'hidden'/, "pane 不能 overflow:hidden，否则 sticky 失效");
  const fixed = source.match(/paneFixed: \{[^}]*\}/);
  assert.ok(fixed, "找不到 paneFixed 样式");
  assert.match(fixed[0], /position: 'sticky'/, "抽屉头要 sticky");
  assert.match(fixed[0], /top: 0/, "贴顶");
  // 0.173.1：sticky 从 head 上移到了 headStack（把搜索条和三个浮层一起包住）
  const stack = source.match(/headStack: \{[^}]*\}/);
  assert.ok(stack, "找不到 headStack 样式");
  assert.match(stack[0], /position: 'sticky'/, "顶栏容器要 sticky");
  const head = source.match(/head: \{[^}]*\}/);
  assert.ok(head, "找不到聊天顶栏样式");
  assert.match(head[0], /position: 'relative'/, "head 要 relative，给菜单和浮层当定位参照");
  const body = source.match(/paneBody: \{[^}]*\}/);
  assert.ok(body, "找不到 paneBody 样式");
  assert.match(body[0], /overflowY: 'auto'/, "正文自己滚");
});

test("闸门：记忆页签提供搜索 + 类型/状态筛选", () => {
  const source = read("../lib/client.js");
  assert.match(source, /placeholder: '搜索记忆…'/, "要有搜索框");
  assert.match(source, /'类型：' \+ label/, "类型下拉");
  assert.match(source, /'状态：' \+ label/, "状态下拉");
});

// ------------------------------------------- ㉑ 客户端版本可见（0.170.1）

test("闸门：client.js 的版本号必须与 package.json 一致", () => {
  const source = read("../lib/client.js");
  const pkg = JSON.parse(read("../package.json"));
  const hit = source.match(/const CLIENT_VERSION = '([0-9.]+)';/);
  assert.ok(hit, "client.js 要声明 CLIENT_VERSION");
  assert.equal(hit[1], pkg.version,
    `client ${hit[1]} ≠ package ${pkg.version}——发版时忘了同步，浏览器会显示错的版本`);
});

test("闸门：抽屉里要显示客户端版本（否则无从判断 bundle 是不是旧的）", () => {
  const source = read("../lib/client.js");
  assert.match(source, /'· v' \+ CLIENT_VERSION/, "副标题要带版本号");
});

// ------------------------------------------- ㉒ 填满高度 + 菜单分组（0.171）

test("闸门：根节点要用实测高度，且量不准时退回 CSS", () => {
  const source = read("../lib/client.js");
  assert.match(source, /function useFillHeight\(\)/, "要有实测高度的 hook");
  assert.match(source, /ref: shellRef/, "根节点要挂 ref");
  assert.match(source, /window\.innerHeight - top/, "按视口剩余高度算");
  assert.match(source, /height: shellHeight \+ 'px'/, "算出来要用在根节点上");
});

test("闸门：⋯ 菜单按设计分组，窄栏才把「集体记忆」收进菜单", () => {
  const source = read("../lib/client.js");
  assert.match(source, /'本轮讨论'/, "第一组");
  assert.match(source, /'房间管理'/, "第二组");
  assert.match(source, /menuItemDanger/, "清理项要用危险样式");
  const start = source.indexOf("menu ? h('div', {");
  const end = source.indexOf("清理房间会话与记忆…", start);
  assert.ok(start > 0 && end > start, "找不到菜单块");
  const menuBlock = source.slice(start, end + 40);
  // 顶部已有「集体记忆」按钮；菜单里的那一份必须是 compact 条件分支
  const hit = menuBlock.indexOf("'集体记忆'");
  assert.ok(hit > 0, "窄栏菜单里要有集体记忆入口");
  assert.ok(menuBlock.slice(Math.max(0, hit - 240), hit).includes("compact ?"), "集体记忆只能出现在窄栏菜单");
});


test("闸门：⋯ 菜单与设计图一致（图标 / 分组 / 不多不少）", () => {
  const source = read("../lib/client.js");
  const start = source.indexOf("menu ? h('div', {");
  const end = source.indexOf("清理房间会话与记忆…", start);
  assert.ok(start > 0 && end > start, "找不到菜单块");
  const block = source.slice(start, end + 40);
  for (const label of ["本轮讨论", "房间管理", "开始新一轮讨论", "重新生成本轮结论", "成员能力与权限", "复制房间 ID", "清理房间会话与记忆…"]) {
    assert.ok(block.includes(label), "缺：" + label);
  }
  for (const icon of ["ICONS.play", "ICONS.doc", "ICONS.users", "ICONS.copy", "ICONS.trash"]) {
    assert.ok(block.includes(icon), "缺图标：" + icon);
  }
  assert.ok(!block.includes("会话与会话清理"), "设计图里没有这一项");
  // 窄栏会多出「集体记忆 / 任务台账」，但必须挂在 compact 条件上
  assert.ok(block.includes("'任务台账'"), "窄栏菜单里要有任务台账入口");
  assert.ok(block.includes("V.menuItemDanger"), "清理项要用危险样式");
});

// ------------------------------------------- ㉓ 三个浮层跟着顶栏（0.173.1）

test("闸门：搜索条 / 成员 / 任务台账三个浮层必须在 sticky 顶栏容器里", () => {
  const source = read("../lib/client.js");
  const start = source.indexOf("style: V.headStack }");
  assert.ok(start > 0, "找不到 headStack");
  const end = source.indexOf("        sessionPanel,", start);
  assert.ok(end > start, "找不到 headStack 的结束位置");
  const stack = source.slice(start, end);
  for (const [label, marker] of [
    ["搜索条", "V.searchBar"],
    ["任务台账", "失败或未完成的任务会在暂停/继续时保留"],
    ["成员浮层", "位成员 · 只读预设 · 看不到写操作"],
  ]) {
    assert.ok(stack.includes(marker), `${label} 不在 headStack 里，滚对话时会跟着走`);
  }
  // ⋯ 菜单在 head 常量里（head 又被放进 stack），位置要早于 stack 的挂载点
  const menuAt = source.indexOf("menu ? h('div', {");
  assert.ok(menuAt > 0 && menuAt < start, "⋯ 菜单必须在 head 里，而不是根节点的直接子节点");
});

// ------------------------------------------- ㉔ 执行者预设（0.174.0）

test("闸门：执行者预设可写、成员预设只读，两条路不能混", () => {
  const yml = read("../cordis.patch.yml");
  const execAt = yml.indexOf("id: muse-executor");
  const memberAt = yml.indexOf("id: muse-member");
  assert.ok(execAt > 0, "缺 muse-executor 预设声明");
  assert.ok(memberAt > 0, "缺 muse-member 预设声明");
  const execBlock = yml.slice(execAt);
  const memberBlock = yml.slice(memberAt, execAt);
  assert.match(execBlock, /write: true/, "执行者必须能写");
  assert.match(execBlock, /edit: true/, "执行者必须能改");
  assert.match(execBlock, /dsh-tool-fs/, "执行者用宿主原生 fs 工具");
  assert.match(memberBlock, /write: false/, "成员不能写");
  assert.match(memberBlock, /member-restrict/, "成员必须收口");
  assert.doesNotMatch(execBlock, /member-restrict/, "执行者挂 restrict 就写不了了");
});

// ------------------------------------------- ㉕ 提议链路（0.175.0）

test("闸门：成员侧注册了 muse_propose，且挂着提醒「不能执行」", () => {
  const bridge = read("../lib/runtime/bridge.js");
  assert.match(bridge, /registerProposeTools/, "bridge 要给成员注册提议工具");
  const tools = read("../lib/member-propose-tools.js");
  assert.match(tools, /name: "muse_propose"/);
  assert.match(tools, /不能执行/, "工具描述必须讲清它不能执行");
  assert.match(tools, /只写 room\.proposals|room\.proposals\.push|addProposal/, "它只能写房间队列");
});

test("闸门：提议的批准/拒绝路由在，且批准前会复核", () => {
  const source = read("../lib/index.js");
  assert.match(source, /proposals\\\/\(\[\^\/\]\+\)\\\/\(approve\|reject\)/, "要有 approve/reject 路由");
  assert.match(source, /文件在提议之后被改过/, "批准前必须校验文件没被改过");
  assert.match(source, /目标不在房间工作区内/, "批准前必须复核路径");
  assert.match(source, /writeFileSync\(target, item\.content/, "批准后才写盘");
  assert.doesNotMatch(source, /executor-probe/, "验证用的探针路由不能留在代码里");
  assert.doesNotMatch(source, /debug\/seed-proposal/, "验证用的 seed 路由不能留在代码里");
});

test("闸门：成员预设置信只读，提议工具不等于写权限", () => {
  const yml = read("../cordis.patch.yml");
  const memberAt = yml.indexOf("id: muse-member");
  const execAt = yml.indexOf("id: muse-executor");
  const memberBlock = yml.slice(memberAt, execAt);
  assert.match(memberBlock, /write: false/, "成员必须仍然不能写");
  assert.match(memberBlock, /member-restrict/, "成员必须仍然被收口");
});

// ------------------------------------------- ㉖ 执行者链路（0.176.0）

test("闸门：批准后先走执行者会话，直接写盘只能是兜底", () => {
  const source = read("../lib/index.js");
  const runAt = source.indexOf("runProposal({ ctx, room, proposal: item })");
  assert.ok(runAt > 0, "批准必须交给执行者");
  const directAt = source.indexOf("writeFileSync(target, item.content", runAt);
  assert.ok(directAt > runAt, "直接写盘只能出现在执行者之后（兜底路径）");
  assert.match(source, /outcome\.fallback/, "兜底要有明确判定条件");
});

test("闸门：执行结果不一致必须回滚，不能留下半成品", () => {
  const exec = read("../lib/runtime/executor.js");
  assert.match(exec, /actual === proposal\.content/, "逐字节比对，不看模型怎么说");
  assert.match(exec, /unlinkSync\(target\)/, "新建文件写坏了要删掉");
  assert.match(exec, /writeFileSync\(target, before/, "已有文件写坏了要还原");
  assert.match(exec, /EXECUTOR_PRESET = "muse-executor"/);
  assert.match(exec, /不要读取其他文件/, "指令里要限死动作范围");
});

test("闸门：验证用的临时路由不许留在代码里", () => {
  const source = read("../lib/index.js");
  assert.doesNotMatch(source, /debug\/seed-proposal/, "seed 路由必须删掉");
  assert.doesNotMatch(source, /executor-probe/, "探针路由必须删掉");
});

// ------------------------------------------- ㉗ 批准前看得见 diff（0.177.0）

test("闸门：待批准提议必须带 diff 与 stale 标记", () => {
  const source = read("../lib/index.js");
  assert.match(source, /lineDiff\(before, item\.content\)/, "要真的算 diff");
  assert.match(source, /newFileDiff\(item\.content\)/, "新建文件单独处理");
  assert.match(source, /summary: summarizeDiff\(diff\)/, "要有「改了几行」的摘要");
  assert.match(source, /stale: currentHash !== recorded/, "提议后文件被改过要标出来");
  const client = read("../lib/client.js");
  assert.match(client, /V\.diffBox/, "界面要渲染 diff");
  assert.match(client, /文件在提议之后被改过/, "stale 要在批准前就提示");
});

test("闸门：临时 seed 路由不许留下", () => {
  assert.doesNotMatch(read("../lib/index.js"), /debug\/seed-proposal/);
});

// ------------------------------------------- ㉘ 执行结果回灌记忆（0.178.0）

test("闸门：批准成功与失败都要写回记忆", () => {
  const source = read("../lib/index.js");
  assert.match(source, /import \{ recordActionMemory \}/, "要引入回灌模块");
  const okAt = source.indexOf("outcome: { ok: true, strategy }");
  const failAt = source.indexOf("outcome: { ok: false, reason: outcome.reason");
  assert.ok(okAt > 0, "成功路径要回灌");
  assert.ok(failAt > 0, "失败路径也要回灌（失败 → lesson）");
  // 失败分支在前、成功在后（失败会 return），所以不比先后，只确认两条都在
  assert.notEqual(okAt, failAt);
});

test("闸门：回灌走现有记忆管线，不另起一套", () => {
  const mod = read("../lib/runtime/action-memory.js");
  assert.match(mod, /from "\.\/memory\.js"/, "必须复用 memory.js");
  assert.match(mod, /normalizeItem\(/, "走 normalizeItem");
  assert.match(mod, /applyItem\(/, "走 applyItem");
  assert.match(mod, /kind: ok \? "fact" : "lesson"/, "成功 fact / 失败 lesson");
  assert.match(mod, /proposalId/, "要留提议 id 便于反查与去重");
  assert.doesNotMatch(read("../lib/index.js"), /debug\/seed-proposal/);
});

// ------------------------------------------- ㉙ E3 受限命令执行（0.179.0）

test("闸门：E3 默认关闭，开关只认环境变量", () => {
  const source = read("../lib/index.js");
  assert.match(source, /function execEnabled\(\)/, "要有开关");
  assert.match(source, /process\.env\.MUSE_EXEC === "1"/, "必须显式打开");
  assert.match(source, /受限命令执行未启用/, "关闭时要明确拒绝");
});

test("闸门：命令执行必须 argv 直启，不许 shell", () => {
  const runner = read("../lib/runtime/exec-runner.js");
  assert.match(runner, /shell: false/, "绝不开 shell");
  assert.match(runner, /stdio: \["ignore", "pipe", "pipe"\]/, "禁交互输入");
  assert.match(runner, /spawnImpl\(argv\[0\], argv\.slice\(1\)/, "按 argv 启动");
  assert.doesNotMatch(runner, /execSync|exec\(`/, "不许用字符串命令执行");
});

test("闸门：沙箱不可用必须拒绝，不许无隔离降级", () => {
  const runner = read("../lib/runtime/exec-runner.js");
  assert.match(runner, /宿主没有 sandbox 服务，拒绝执行/);
  assert.match(runner, /宿主没有 sandboxPolicy 服务，拒绝执行/);
  assert.match(runner, /沙箱不可用：/);
  const sandboxAt = runner.indexOf("sandbox.confine(rawArgv, policy)");
  const spawnAt = runner.indexOf("spawnImpl(argv[0]");
  assert.ok(sandboxAt > 0 && spawnAt > sandboxAt, "confine 必须在 spawn 之前");
});

test("闸门：命令白名单默认拒绝，且联网命令在禁止清单", () => {
  const policy = read("../lib/runtime/exec-policy.js");
  assert.match(policy, /ALLOWED_EXECUTABLES/);
  assert.match(policy, /不在允许清单里（默认拒绝）/);
  for (const name of ["curl", "wget", "ssh", "rm", "chmod"]) {
    assert.ok(policy.includes(`"${name}"`), "禁止清单缺 " + name);
  }
  assert.match(policy, /npx 会下载并执行任意包/, "npx 必须拦");
  assert.match(policy, /网络不在 DSH 沙箱的治理范围内/, "缺口要写在代码里，不能只在文档里");
});

test("闸门：超级时与输出都收口", () => {
  const runner = read("../lib/runtime/exec-runner.js");
  assert.match(runner, /killTree/, "超时要杀进程树");
  assert.match(runner, /truncateOutput/, "输出要截断");
  const policy = read("../lib/runtime/exec-policy.js");
  assert.match(policy, /maxTimeoutMs: 600_000/, "硬上限 10 分钟");
  assert.match(policy, /outputBytes: 64 \* 1024/, "输出 64KB");
});

// ------------------------------------------- ㉚ 执行输出与历史（0.180.0）

test("闸门：执行输出要落库，不能只在响应里返回一次", () => {
  const source = read("../lib/index.js");
  assert.match(source, /storedExecResult\(execOutcome\)/, "输出要存在提议上");
  assert.match(read("../lib/runtime/exec-policy.js"), /STORED_OUTPUT_BYTES = 8 \* 1024/, "落库要收口到 8KB");
});

test("闸门：提议卡片按 kind 分流，exec 显示命令与输出", () => {
  const client = read("../lib/client.js");
  assert.match(client, /item\.kind === 'exec'/, "exec 单独一个分支");
  assert.match(client, /V\.cmdBox/, "命令要有等宽展示");
  assert.match(client, /V\.resultBadge/, "要显示成功/失败");
  assert.match(client, /item\.result\.stdout/, "要显示 stdout");
  assert.match(client, /item\.result\.stderr/, "要显示 stderr");
});

test("闸门：执行历史有独立视图和入口", () => {
  const client = read("../lib/client.js");
  assert.match(client, /issueId === '__actions'/, "要有执行记录视图");
  assert.match(client, /onOpen\('__actions'\)/, "列表里要有入口");
  assert.match(client, /actions: room\.actions/, "数据要透传");
  assert.match(client, /每一次批准执行都留档/, "要说清这是审计");
});

// ------------------------------------------- ㉛ 执行范围守卫（0.182.0）

test("闸门：执行必须先拍快照，越界要整次回滚", () => {
  const exec = read("../lib/runtime/executor.js");
  assert.match(exec, /snapshotWorkspace\(room\.cwd\)/, "执行前要拍快照");
  assert.match(exec, /restoreWorkspace\(room\.cwd, snapshot, \{ keep: \[proposal\.path\] \}\)/, "目标之外也要还原");
  assert.match(exec, /执行者改动了批准范围之外的文件/, "要明确报出来");
  const snapshotAt = exec.indexOf("snapshotWorkspace(room.cwd)");
  const followupAt = exec.indexOf("agent.followup(");
  assert.ok(snapshotAt > 0 && followupAt > snapshotAt, "快照必须在执行之前");
});

test("闸门：越界时连目标也撤，不留半个现场", () => {
  const exec = read("../lib/runtime/executor.js");
  const unexpected = exec.slice(exec.indexOf("if (unexpected) {"));
  assert.match(unexpected.slice(0, 600), /rollbackTarget\(\)/, "越界要回滚目标");
  assert.match(exec, /整次作废|已全部回滚/, "语义要说清楚");
});

test("闸门：守卫不跟随符号链接，且跳过 .git / node_modules", () => {
  const guard = read("../lib/runtime/workspace-guard.js");
  assert.match(guard, /isSymbolicLink\(\)\) continue/, "符号链接不跟随");
  assert.match(guard, /skipNames/, "要跳过重目录");
  assert.match(guard, /\.git/, "跳过 .git");
  assert.match(guard, /node_modules/, "跳过 node_modules");
});

test("闸门：addProposal 必须自带 pending 默认值", () => {
  const search = read("../lib/runtime/proposals.js");
  assert.match(search, /status: proposal\.status \|\| "pending"/, "没有 status 的提议要能正常走状态机");
});

// ------------------------------------------- ㉜ 结论收口 + 空回复归因（0.183.0）

test("闸门：结论卡过期必须收起来（不能挂着上一轮的结论）", () => {
  const client = read("../lib/client.js");
  assert.match(client, /const conclusionVisible = Boolean\(room\.conclusion\)/, "要有可见性判断");
  assert.match(client, /lastUserAt/, "要看结论之后有没有新的用户发言");
  assert.match(client, /conclusionVisible\s*\n?\s*\? h\(SummaryCard/, "渲染要用这个判断");
});

test("闸门：空回复必须能解释原因（finish / 字数 / 事件数）", () => {
  const bridge = read("../lib/runtime/bridge.js");
  assert.match(bridge, /finish: \(reason && reason\.kind\) \|\| "unknown"/, "要记 finish");
  assert.match(bridge, /textChars:/, "要记正文字数");
  const scheduler = read("../lib/runtime/scheduler.js");
  assert.match(scheduler, /turn\.detail = turnDetail/, "要落到 turn 上");
  assert.match(scheduler, /finish=\$\{turnDetail\.finish\}/, "消息里要带诊断");
});

test("闸门：finish=stop 的空回复是「没有补充」，不是失败", () => {
  const scheduler = read("../lib/runtime/scheduler.js");
  assert.match(scheduler, /const silent = turnDetail && turnDetail\.finish === "stop"/, "要区分");
  assert.match(scheduler, /turn\.status = "silent"/, "记成 silent");
  assert.match(scheduler, /member\.failStreak = 0/, "不能累计失败次数（否则会误导用户换模型）");
  const silentAt = scheduler.indexOf("turn.status = \"silent\"");
  const failedAt = scheduler.indexOf("turn.status = \"failed\";", silentAt);
  assert.ok(silentAt > 0 && failedAt > silentAt, "silent 分支要在失败分支之前 return");
});

// ------------------------------------------- ㉝ 归档门与状态条（0.184.0）

test("闸门：归档状态必须以宿主注册表为准，不能只信本地缓存", () => {
  const bridge = read("../lib/runtime/bridge.js");
  assert.match(bridge, /archivedSessionIds/, "要读注册表的归档集合");
  assert.match(bridge, /const archivedNow = Boolean\(member\.archived\)/, "缓存与注册表取或");
  const gateAt = bridge.indexOf("archivedNow");
  const unarchiveAt = bridge.indexOf("unarchiveSession({ sessionId: member.sessionId })");
  assert.ok(unarchiveAt > gateAt, "判定之后才恢复");
  assert.match(bridge, /reason: "archived"/, "叫不醒就换新会话，而不是把请求打进墙");
});

test("闸门：底部整理状态条不能通栏拉满", () => {
  const client = read("../lib/client.js");
  const bar = client.match(/jobBar: \{[\s\S]{0,320}/);
  assert.ok(bar, "找不到 jobBar 样式");
  assert.match(bar[0], /display: 'inline-flex'/, "要自适应宽度");
  assert.match(bar[0], /width: 'fit-content'/, "不能拉满");
  assert.doesNotMatch(bar[0], /background: T\.fill/, "不再是一整条底色");
});

// ------------------------------------------- ㉞ 创建向导不能"点了没反应"（0.185.0）

test("闸门：创建向导不强制任何字段", () => {
  const client = read("../lib/client.js");
  const btn = client.match(/disabled: busy \|\|[^\n]*/);
  assert.ok(btn, "找不到创建按钮的 disabled 条件");
  assert.doesNotMatch(btn[0], /roomName\.trim\(\)/,
    "空名不该让按钮变灰——灰按钮「点了没反应」比提示更难懂");
  // 0.187：连提示都不要——两个字段都空也能一路往下走
  assert.doesNotMatch(client, /先填个群聊名称/, "不许再用提示拦住往下走");
  assert.match(client, /onClick: \(\) => \{ if \(step < 3\) setStep\(step \+ 1\); else submit\(\); \}/, "按钮必须无条件前进");
});

test("闸门：名称为空要兜底，而不是创建失败", () => {
  const client = read("../lib/client.js");
  assert.match(client, /name: roomName\.trim\(\) \|\| topic\.trim\(\)\.slice\(0, 20\) \|\| '新群聊'/,
    "空名用主题，再空用默认名");
});

test("闸门：连点两次不能建出两个房间", () => {
  const client = read("../lib/client.js");
  assert.match(client, /submittingRef\.current/, "要有提交幂等守卫");
  const submitAt = client.indexOf("const submit = () => {");
  const guard = client.slice(submitAt, submitAt + 400);
  assert.match(guard, /submittingRef\.current/, "守卫必须在 submit 入口");
});

// ------------------------------------------- ㉟ 弹窗不能再被面板关住（0.188.0）

// ------------------------------------------- ㊱ 共享轮询 / 图片 / 文字按钮（0.195）

test("闸门：房间快照只走一条轮询通道（视图与输入框共用）", () => {
  const source = read("../lib/client.js");
  assert.match(source, /function useRoomChannel\(sessionId\)/, "要有共享的 room 通道");
  assert.match(source, /const \[room, setRoom\] = useRoomChannel\(sessionId\)/, "视图要订阅通道");
  assert.match(source, /const \[room, setRoom, roomLoaded\] = useRoomChannel\(sessionId\)/, "输入框要订阅通道");
  assert.doesNotMatch(source, /setInterval\(load, 2500\)/, "输入框不该再自己轮询");
  assert.doesNotMatch(source, /const every = running \? 1500 : 2500/, "视图不该再自己轮询");
});

test("闸门：图片既能搜到，也能进 Markdown 快照", () => {
  const client = read("../lib/client.js");
  assert.match(client, /const imageHit = \(message\)/, "搜索要识别图片消息");
  assert.match(client, /图片附图/, "搜「图片」要命中图片消息");
  const artifact = read("../lib/runtime/artifact.js");
  assert.match(artifact, /const imagesOf =/, "快照要收集图片");
  assert.match(artifact, /## 六、图片/, "有图要有独立小节");
});

test("闸门：成员 / 任务台账在桌面宽度要带文字，窄栏才收进菜单", () => {
  const client = read("../lib/client.js");
  assert.match(client, /h\('span', null, '成员'\)/, "成员按钮要有文字");
  assert.match(client, /tasksOpen \? '收起' : '台账'/, "台账按钮要有文字");
  assert.match(client, /compact \? h\('button',[\s\S]{0,300}'任务台账'/, "窄栏菜单保留任务台账入口");
});

test("闸门：继承模型 = 用户当前会话的模型，不再落到空的「继承」", () => {
  const client = read("../lib/client.js");
  assert.match(client, /api\/session-model\?sessionId=/, "前端要读当前会话的模型");
  assert.match(client, /inheritModel: true/, "不覆盖时把继承意图交给宿主解析");
  assert.match(client, /跟随当前会话/, "勾选框文案要说清楚跟的是谁");
  assert.match(client, /const effectiveModel = \(item\)/, "头像/芯片显示实际会用哪个模型");
  const host = read("../lib/index.js");
  assert.match(host, /function sessionModelOf\(ctx, sessionId\)/, "宿主从 modelSelection 投影读会话模型");
  assert.match(host, /modelSource: "session"/, "标记模型来源");
  assert.match(host, /GET \/muse-chat\/api\/session-model/, "要有查询当前会话模型的路由");
});

test("闸门：主流模型厂商都有官方 logo 映射", () => {
  const client = read("../lib/client.js");
  for (const brand of ["kimi", "minimax", "bytedance", "baidu", "huawei", "nvidia", "mistral", "meta", "xai", "openrouter"]) {
    assert.match(client, new RegExp("^      " + brand + ': "', "m"), brand + " 要有官方 logo path");
  }
  assert.match(client, /if \(\/minimax\|abab\//, "模型名要能认出 MiniMax");
  assert.match(client, /if \(\/doubao\|bytedance\|volcengine\|seed-/, "模型名要能认出豆包/字节");
});

test("闸门：Dreaming M1 的路由 / UI / 私有 patch 都在", () => {
  const host = read("../lib/index.js");
  assert.match(host, /createDreams/);
  assert.match(host, /"POST \/muse-chat\/api\/dreams"/);
  assert.match(host, /dreamReject/);
  const dream = read("../lib/runtime/dream.js");
  assert.match(dream, /export function createDreams/);
  assert.match(dream, /E_MUSE_DREAM_STALE/);
  assert.match(dream, /baseVersion/);
  const memory = read("../lib/runtime/memory.js");
  assert.match(memory, /t: "patched"/, "私有库要能重放 patch");
  const client = read("../lib/client.js");
  assert.match(client, /function DreamPanel/);
  assert.match(client, /整理本房间/);
  assert.match(client, /记忆整理/);
  assert.match(client, /\['dream', '整理'/, "ViewSwitch 要有整理页签");
});

test("闸门：Dreaming M2 的定时 / 取消 / 撤销 / 设置都在", () => {
  const host = read("../lib/index.js");
  assert.match(host, /createDreamSettings/);
  assert.match(host, /createDreamScheduler/);
  assert.match(host, /dreamCancel/);
  assert.match(host, /dreamRollback/);
  assert.match(host, /"GET \/muse-chat\/api\/dream-settings"/);
  const dream = read("../lib/runtime/dream.js");
  assert.match(dream, /export function createDreamScheduler/);
  assert.match(dream, /DREAM_INTERVALS/);
  assert.match(dream, /const rollback = \(id, opIds/);
  const client = read("../lib/client.js");
  assert.match(client, /const rollbackRun/);
  assert.match(client, /saveSettings/);
  assert.match(client, /自动/);
  const memory = read("../lib/runtime/memory.js");
  assert.match(memory, /t: "removed"/, "撤销要能从私有库删除");
});

test("闸门：Dreaming 收件箱 / 生命周期 / 徽章", () => {
  const host = read("../lib/index.js");
  assert.match(host, /pendingCount/);
  assert.match(host, /roomPayload/);
  const dream = read("../lib/runtime/dream.js");
  assert.match(dream, /MAX_STORED_RUNS/);
  assert.match(dream, /status: "interrupted"/);
  assert.match(dream, /const pendingCount/);
  assert.match(dream, /trigger === "auto"/);
  const client = read("../lib/client.js");
  assert.match(client, /dreamPending/);
  assert.match(client, /本房间/);
  assert.match(client, /全部/);
  assert.match(client, /重试/);
  assert.match(client, /待审阅/);
});

test("闸门：Dreaming M3 共享记忆 / 投影", () => {
  const memory = read("../lib/runtime/memory.js");
  assert.match(memory, /export function createSharedStore/);
  assert.match(memory, /shared-memory\.jsonl/);
  const host = read("../lib/index.js");
  assert.match(host, /createSharedStore/);
  assert.match(host, /"GET \/muse-chat\/api\/shared-memory"/);
  const dream = read("../lib/runtime/dream.js");
  assert.match(dream, /scope === "shared"/);
  assert.match(dream, /promotedToShared/);
  assert.match(dream, /owner === "shared"/);
  const projection = read("../lib/runtime/projection.js");
  assert.match(projection, /sharedStore\.list\(\)/);
  const client = read("../lib/client.js");
  assert.match(client, /整理共享记忆/);
  assert.match(client, /shared-memory/);
});

test("闸门：Dreaming Q 预算 / profile 证据 / 单条撤销 / eval", () => {
  const dream = read("../lib/runtime/dream.js");
  assert.match(dream, /dailyBudgetTokens/);
  assert.match(dream, /const addSpend =/);
  assert.match(dream, /function profileEvidence/);
  assert.match(dream, /const rollback = \(id, opIds/);
  assert.match(dream, /remainingApplied/);
  const host = read("../lib/index.js");
  assert.match(host, /dailyBudgetTokens/);
  assert.match(host, /dreams\.rollback\(dreamRollback\[1\], Array\.isArray\(payload\.ops\)/);
  const client = read("../lib/client.js");
  assert.match(client, /dailyBudgetTokens/);
  assert.match(client, /撤销这条/);
  assert.match(client, /fmtTokens/);
  const evalSource = read("../test/dream-eval.test.mjs");
  assert.match(evalSource, /eval：重复主张/);
});



