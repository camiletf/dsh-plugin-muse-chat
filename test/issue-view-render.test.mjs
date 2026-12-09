import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/* 议题视图的渲染冒烟
 *
 * 只覆盖数据逻辑的测试抓不到「V.xxx is not a function」「读取 undefined」这类
 * 只有在浏览器里才会炸的错误；这份把视图函数真的跑一遍。
 *
 * 0.169 改版后：抽屉头是「集体记忆 / 本群讨论沉淀」，详情分 概览 / 观点 / 证据 三个子页签。
 */

const SOURCE = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

function extract(name) {
  const start = SOURCE.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, `client.js 里找不到 ${name}`);
  const end = SOURCE.indexOf("\n    }\n", start);
  assert.ok(end > start, `${name} 的闭合括号找不到`);
  return SOURCE.slice(start, end + "\n    }\n".length);
}

const CODE = [
  (SOURCE.match(/const CLIENT_VERSION = '[^']+';/) || ["const CLIENT_VERSION = 'x';"])[0],
  extract("beliefRowsOf"), extract("supportOf"), extract("issueBoardOf"),
  extract("ViewSwitch"), extract("paneHead"), extract("IssueBoardView"),
  extract("quoteCard"), extract("IssueDetailView"),
].join("\n");

/** 按顺序喂 useState 的初始值。 */
const makeUseState = (presets) => {
  let index = 0;
  return (defaultValue) => {
    const value = index < presets.length ? presets[index] : defaultValue;
    index += 1;
    return [value, () => {}];
  };
};

function makeHarness(presets = []) {
  const h = (tag, props, ...children) => {
    if (typeof tag === "function") return tag({ ...(props || {}), children });
    return { tag, props: props || {}, children: children.flat(Infinity).filter((child) => child != null) };
  };
  // V 的每一项既可能是样式对象，也可能是 (…) => 样式：桩要同时满足两种用法
  const V = new Proxy({}, {
    get: (_target, key) => {
      const fn = () => ({ __style: String(key) });
      fn.__style = String(key);
      return fn;
    },
  });
  const T = { bg: "#fff", fill: "#f5f5f5", line: "#ddd", text: "#111", text2: "#333", text3: "#666", text4: "#999", brand: "#b45e43" };
  const ICONS = { close: () => "×" };
  const MEM_KIND_LABEL = { fact: "事实", claim: "主张", decision: "决策", lesson: "经验", open: "待定", insight: "洞察" };
  const factory = new Function(
    "h", "V", "T", "ICONS", "MEM_KIND_LABEL", "useState",
    `${CODE}
    return { issueBoardOf, ViewSwitch, IssueBoardView, IssueDetailView };`,
  );
  return factory(h, V, T, ICONS, MEM_KIND_LABEL, makeUseState(presets));
}

/** 把树里的所有文本拼起来。 */
function textOf(node) {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  return textOf(node.children);
}

const styleKeysOf = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((child) => styleKeysOf(child, out)); return out; }
  const style = node.props && node.props.style;
  if (style) out.push(typeof style === "function" ? style.__style : JSON.stringify(style));
  styleKeysOf(node.children || [], out);
  return out;
};

const issue = (issueId, question, extra = {}) => ({ issueId, question, aliases: [], ...extra });
const position = (positionId, issueId, title, identity, proposedBy) => ({ positionId, issueId, title, identity, proposedBy });
const memory = (over) => ({
  id: over.id || "m1",
  kind: over.kind || "claim",
  title: over.title || "一条记忆",
  content: over.content,
  issueId: over.issueId === undefined ? "iss-1" : over.issueId,
  positionId: over.positionId,
  quote: over.quote,
  claimedBy: over.claimedBy || "架构师",
  createdAt: over.createdAt || "2026-12-02T03:36:00Z",
  conflictGroup: over.conflictGroup,
  conflictReason: over.conflictReason,
  sourceMessageIds: over.sourceMessageIds || [],
  sourceUnresolved: over.sourceUnresolved,
});

const SAMPLE = {
  issues: [
    issue("iss-1", "这个 demo-room 挂载点为空，没有架构可看，下一步该做什么", { relatedTo: "iss-2" }),
    issue("iss-2", "from+size 窗口值取多少"),
    issue("iss-3", "日志格式怎么定", { mergeVetoed: { reason: "no-semantic-anchor" } }),
  ],
  positions: [
    position("pos-1", "iss-1", "先验证挂载类型再谈架构", "挂载类型|未知|", "角色 1"),
    position("pos-2", "iss-1", "挂载类型不挡下一步", "挂载类型|不阻塞|", "角色 2"),
    position("pos-3", "iss-2", "窗口 10000", "窗口|10000|", "角色 3"),
  ],
  memories: [
    memory({ id: "m1", kind: "decision", issueId: "iss-1", positionId: "pos-1", title: "先验证挂载类型", content: "先验证挂载类型，再谈架构" }),
    memory({ id: "m2", kind: "fact", issueId: "iss-1", title: "挂载指向远端", quote: "demo-room 挂载指向远端目录", claimedBy: "角色 2" }),
    memory({ id: "m3", kind: "claim", issueId: "iss-1", positionId: "pos-2", title: "类型不挡下一步", quote: "挂载类型不挡下一步", claimedBy: "角色 2" }),
    memory({ id: "m4", kind: "claim", issueId: "iss-1", positionId: "pos-999", title: "悬空方案", quote: "真正有代码的是另一台", claimedBy: "角色 3" }),
    memory({ id: "m5", issueId: "iss-1", title: "无来源主张", claimedBy: "角色 1", sourceUnresolved: true }),
    memory({ id: "u1", kind: "claim", issueId: null, title: "未归属主张", quote: "这句没挂到议题" }),
  ],
  beliefs: {
    "架构师::pos-1": { member: "架构师", positionId: "pos-1", logodds: 1.4 },
    "风险分析师::pos-1": { member: "风险分析师", positionId: "pos-1", logodds: -0.6 },
  },
  stanceEvents: [],
};

// ------------------------------------------------------------ 列表

test("列表：抽屉头 + 议题/记忆页签 + 分组", () => {
  const lib = makeHarness();
  const board = lib.issueBoardOf(SAMPLE);
  const tree = lib.IssueBoardView({ board, onOpen: () => {}, onClose: () => {}, onSwitch: () => {}, memoryCount: 12 });
  const text = textOf(tree);
  assert.match(text, /集体记忆/);
  assert.match(text, /本群讨论沉淀/);
  assert.match(text, /议题/);
  assert.match(text, /记忆/);
  assert.match(text, /12/, "记忆页签要带条数");
  assert.match(text, /这个 demo-room 挂载点为空/);
  assert.match(text, /未决|已达成结论/);
});

test("列表：空且没整理过 → 引导去点整理结论", () => {
  const lib = makeHarness();
  const board = lib.issueBoardOf({});
  const tree = lib.IssueBoardView({ board, onOpen: () => {}, onClose: () => {}, onSwitch: () => {}, jobs: {} });
  const text = textOf(tree);
  assert.match(text, /还没有整理过/);
  assert.match(text, /整理结论/);
});

test("列表：整理过但没有议题 → 说明这是正确结果", () => {
  const lib = makeHarness();
  const board = lib.issueBoardOf({});
  const tree = lib.IssueBoardView({
    board, onOpen: () => {}, onClose: () => {}, onSwitch: () => {},
    jobs: { conclusion: { status: "succeeded" }, memory: { status: "succeeded" } },
  });
  const text = textOf(tree);
  assert.match(text, /整理过了/);
  assert.match(text, /闲聊/);
});

// ------------------------------------------------------------ 详情

test("详情概览：面包屑 + 状态 + 标题 + 方案 + 结论 + 关键事实 + 相关观点", () => {
  const lib = makeHarness(["overview"]);
  const board = lib.issueBoardOf(SAMPLE);
  const tree = lib.IssueDetailView({ board, issueId: "iss-1", onBack: () => {}, onClose: () => {} });
  const text = textOf(tree);
  assert.match(text, /议题列表 \/ iss-1/);
  assert.match(text, /已达成结论/, "有 decision 要标已达成结论");
  assert.match(text, /这个 demo-room 挂载点为空/);
  assert.match(text, /2 个方案 · 5 条证据/, "iss-1 有 2 个方案 5 条证据");
  assert.match(text, /方案/);
  assert.match(text, /先验证挂载类型再谈架构/);
  assert.match(text, /提出：角色 1/);
  assert.match(text, /结论/);
  assert.match(text, /先验证挂载类型，再谈架构/);
  assert.match(text, /关键事实/);
  assert.match(text, /demo-room 挂载指向远端目录/);
  assert.match(text, /相关观点/);
  assert.match(text, /挂载类型不挡下一步/);
});

test("详情观点：只列观点，带引文与署名", () => {
  const lib = makeHarness(["points"]);
  const board = lib.issueBoardOf(SAMPLE);
  const tree = lib.IssueDetailView({ board, issueId: "iss-1", onBack: () => {}, onClose: () => {} });
  const text = textOf(tree);
  assert.match(text, /挂载类型不挡下一步/);
  assert.match(text, /角色 2/);
  assert.doesNotMatch(text, /demo-room 挂载指向远端目录/, "事实不属于观点页");
});

test("详情证据：带来源核对状态", () => {
  const lib = makeHarness(["evidence"]);
  const board = lib.issueBoardOf(SAMPLE);
  const tree = lib.IssueDetailView({ board, issueId: "iss-1", onBack: () => {}, onClose: () => {} });
  const text = textOf(tree);
  assert.match(text, /追溯不到原话/, "sourceUnresolved 要显示");
  assert.match(text, /无来源/);
});

test("详情：三个子页签都在", () => {
  const lib = makeHarness(["overview"]);
  const board = lib.issueBoardOf(SAMPLE);
  const tree = lib.IssueDetailView({ board, issueId: "iss-1", onBack: () => {}, onClose: () => {} });
  const text = textOf(tree);
  for (const label of ["概览", "观点", "证据"]) assert.ok(text.includes(label), label);
});

test("详情：未归属视图列出主张", () => {
  const lib = makeHarness();
  const board = lib.issueBoardOf(SAMPLE);
  const tree = lib.IssueDetailView({ board, issueId: "__unassigned", onBack: () => {}, onClose: () => {} });
  const text = textOf(tree);
  assert.match(text, /未归属主张/);
  assert.match(text, /link-issue/);
});

test("详情：找不到的议题返回 null 而不是抛错", () => {
  const lib = makeHarness(["overview"]);
  const board = lib.issueBoardOf(SAMPLE);
  assert.equal(lib.IssueDetailView({ board, issueId: "iss-404", onBack: () => {}, onClose: () => {} }), null);
});

test("页签切换：ViewSwitch 渲染计数与高亮", () => {
  const lib = makeHarness();
  const tree = lib.ViewSwitch({ view: "issue", onChange: () => {}, issueCount: 3, memoryCount: 12 });
  const text = textOf(tree);
  assert.match(text, /议题/);
  assert.match(text, /记忆/);
  assert.match(text, /3/);
  assert.match(text, /12/);
  const keys = styleKeysOf(tree);
  assert.ok(keys.includes("tabOn"), "当前页签要高亮");
  assert.ok(keys.includes("tab"), "另一个页签是普通样式");
});
