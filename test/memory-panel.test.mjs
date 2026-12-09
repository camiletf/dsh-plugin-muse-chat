import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/* 关系浏览（v1.3）· MemoryPanel 渲染冒烟测试
 *
 * 真正的风险不是图算法，而是详情视图渲染时引用到不存在的变量/样式、或者空数据直接炸。
 * 这里用最小的 React 垫片（h / useState）把**真实组件**跑一遍，检查：
 *   · 列表视图能渲染出条目与「关系 N」标记；
 *   · 详情视图能渲染出各类关系分组、证据、出处发言；
 *   · 各种脏数据不抛异常。
 *
 * 同样从 client.js 源码抽取，测的是已发布的那份代码。
 */

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../lib/client.js"), "utf8");

const sliceBetween = (fromMark, toMark) => {
  const start = source.indexOf(fromMark);
  const end = source.indexOf(toMark, start);
  if (start < 0 || end < 0) throw new Error(`抽取失败: ${fromMark}`);
  return source.slice(start, end);
};

const panelSource = sliceBetween(
  "    const MEM_KIND_LABEL = {",
  "    /** v1.0：结论卡外面包一层，显示版本号与历史变更链；SummaryNote 本身不动。 */",
);

/** 最小 h：保留结构，方便后续遍历取文字。 */
const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
});

/** V 里的值既可能是样式对象也可能是函数（memKind(kind)），统一用可调用的 Proxy。 */
const styleProxy = new Proxy(function proxy() {}, {
  get: (_target, key) => (key === "then" ? undefined : styleProxy),
  apply: () => ({}),
});
const T = new Proxy({}, { get: () => "#000" });
const ICONS = new Proxy({}, { get: () => () => null });

/** useState 垫片：按调用顺序取预设值，setter 不做事（单次渲染）。 */
const makeUseState = (presets) => {
  let index = 0;
  // 组件里的 useState 顺序：filter / kind / needle / history / view / issueId
  // 没给的预设回落到组件默认值——否则新增一个 useState 就会把所有旧用例打挂
  return (defaultValue) => {
    const preset = presets[index] !== undefined ? presets[index] : defaultValue;
    index += 1;
    return [preset, () => {}];
  };
};

const build = (presets) => {
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    "h", "useState", "V", "T", "ICONS",
    `${panelSource}\nreturn { MemoryPanel, memoryGraph };`,
  );
  return factory(h, makeUseState(presets), styleProxy, T, ICONS);
};

/** 把渲染树里所有文字收成一个数组。 */
const textsOf = (node, out = []) => {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, out);
    return out;
  }
  if (node.children) textsOf(node.children, out);
  return out;
};

const joined = (node) => textsOf(node).join(" ");

/* ---------------- 测试数据 ---------------- */

const memories = [
  {
    id: "m-old", kind: "decision", status: "superseded", title: "缓存定用进程内缓存",
    content: "缓存定用进程内缓存", claimedBy: "架构师", quote: "进程内够用",
    tags: ["缓存"], supersededBy: "m-new", relatedIds: [], sourceRefs: ["msg-1"],
    supportingTopics: ["tp1"], createdAt: "2026-11-25T07:00:00.000Z",
  },
  {
    id: "m-new", kind: "decision", status: "active", title: "改用 Redis 作为共享缓存",
    content: "多进程下进程内缓存不一致，改用 Redis", claimedBy: "架构师",
    quote: "多进程下进程内缓存会不一致", tags: ["缓存", "redis"],
    supersedes: "m-old", relatedIds: ["m-fact"], sourceRefs: ["msg-2"],
    supportingTopics: ["tp1"], createdAt: "2026-11-25T07:30:00.000Z",
  },
  {
    id: "m-fact", kind: "fact", status: "active", title: "journal.js 坏行会被 continue 跳过",
    content: "journal.js 坏行会被 continue 跳过", claimedBy: "风险官",
    quote: "JSON.parse 报错后执行 continue", tags: ["journal"],
    relatedIds: ["m-new"], sourceRefs: ["msg-3"], supportingTopics: [],
    evidenceRefs: [{ tool: "read", target: "plugins/x/journal.js" }],
    promotedFrom: "claim", createdAt: "2026-11-25T08:00:00.000Z",
  },
  {
    id: "m-insight", kind: "insight", status: "active", title: "缓存 的 3 条要点",
    content: "1) 旧结论；2) 新结论", claimedBy: "", quote: "", tags: ["缓存"],
    consolidates: ["m-old", "m-new"], relatedIds: [], sourceRefs: [],
    supportingTopics: [], createdAt: "2026-11-25T09:00:00.000Z",
  },
];

const topics = [{ id: "tp1", title: "缓存方案", state: "concluded" }];
const messages = [
  { id: "msg-1", name: "架构师", kind: "result", text: "进程内够用" },
  { id: "msg-2", name: "架构师", kind: "result", text: "多进程下会不一致，改 Redis" },
  { id: "msg-3", name: "风险官", kind: "result", text: "JSON.parse 报错后 continue" },
];
const interactions = [
  { id: "ix1", kind: "challenge", from: "风险官", to: "架构师", quote: "Redis 多一跳网络" },
  { id: "ix2", kind: "support", from: "架构师", to: "风险官", quote: "同意先分数据" },
];

/* ---------------- 列表视图 ---------------- */

test("列表视图：渲染卡片、带来源入口", () => {
  const { MemoryPanel } = build(["live", "all", "", [], "memory"]);
  const tree = MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} });
  const text = joined(tree);
  assert.ok(text.includes("集体记忆"), "标题在");
  assert.ok(text.includes("改用 Redis 作为共享缓存"), "生效中的条目在");
  assert.ok(text.includes("查看来源"), "卡片上要有入口能点开看来源");
  assert.ok(text.includes("全部类型"), "类型筛选项在");
});

test("列表视图：默认只显示生效中的，被取代的不出现在「生效中」", () => {
  const { MemoryPanel } = build(["live", "all", "", [], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("改用 Redis 作为共享缓存"));
  assert.ok(!text.includes("缓存定用进程内缓存"), "被取代的条目不在生效中列表");
});

test("列表视图：切到「全部」时能看见被取代的旧结论", () => {
  const { MemoryPanel } = build(["all", "all", "", [], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("缓存定用进程内缓存"), "旧结论要能翻出来");
  assert.ok(text.includes("已被取代"), "并标出状态");
});

/* ---------------- 关系详情 ---------------- */

test("详情视图：显示「取代了这几条」，旧条目可点穿", () => {
  const { MemoryPanel } = build(["live", "all", "", ["m-new"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("返回集体记忆"), "有返回入口");
  assert.ok(text.includes("取代了这几条"), "关系分组标题");
  assert.ok(text.includes("缓存定用进程内缓存"), "被取代的旧条目列出来了");
  assert.ok(text.includes("→"), "可点穿的箭头");
});

test("详情视图：站在旧条目上能看到「被这条取代」", () => {
  const { MemoryPanel } = build(["all", "all", "", ["m-old"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("被这条取代"), "反向关系的措辞要站在当前条目视角");
  assert.ok(text.includes("改用 Redis 作为共享缓存"), "取代它的新条目列出来了");
});

test("详情视图：fact 显示证据来源", () => {
  const { MemoryPanel } = build(["live", "all", "", ["m-fact"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("证据"), "证据分组在");
  assert.ok(text.includes("read"), "工具名在");
  assert.ok(text.includes("plugins/x/journal.js"), "目标文件在");
});

test("详情视图：显示所属讨论段与出处发言", () => {
  const { MemoryPanel } = build(["live", "all", "", ["m-new"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("所属讨论段"), "讨论段分组在");
  assert.ok(text.includes("缓存方案"), "topic 标题解析出来了");
  assert.ok(text.includes("出处发言"), "出处分组在");
  assert.ok(text.includes("多进程下会不一致，改 Redis"), "原话能回到");
});

test("详情视图：显示针对提出者的立场冲突", () => {
  const { MemoryPanel } = build(["live", "all", "", ["m-new"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("关于 架构师 的立场"), "立场分组在");
  assert.ok(text.includes("反对"), "反对标出来了");
});

test("详情视图：insight 显示「由这几条合并而成」", () => {
  const { MemoryPanel } = build(["live", "all", "", ["m-insight"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("由这几条合并而成"), "合并关系要能看到");
});

/* ---------------- 健壮性 ---------------- */

test("没有任何记忆时不崩，给出引导文案", () => {
  const { MemoryPanel } = build(["live", "all", "", [], "memory"]);
  const text = joined(MemoryPanel({ memories: [], events: [], topics: [], messages: [], interactions: [], onClose() {} }));
  assert.ok(text.includes("还没有沉淀出记忆"), "空状态要有引导");
});

test("脏数据不崩：null 条目、缺失字段、悬空关系", () => {
  const { MemoryPanel } = build(["all", "all", "", [], "memory"]);
  assert.doesNotThrow(() => MemoryPanel({
    memories: [null, { id: "x" }, { id: "y", relatedIds: ["nope"], supersedes: "gone" }],
    events: [null], topics: null, messages: null, interactions: null, onClose() {},
  }));
});

test("详情视图：条目已被删掉时回落到列表，不卡死", () => {
  const { MemoryPanel } = build(["live", "all", "", ["不存在"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(text.includes("集体记忆"), "应回落到列表");
  assert.ok(!text.includes("返回集体记忆"), "不该停在空的详情页");
});

test("生效中的条目不该露出英文 active 徽章", () => {
  // MEM_STATUS_LABEL.active 是空串（表示不显示徽章）。
  // 早期用 `|| item.status` 兜底，空串是假值 → 回退成英文 "active"，徽章就漏出来了。
  const { MemoryPanel } = build(["live", "all", "", [], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  assert.ok(!text.includes("active"), "不应出现英文状态词");
  assert.ok(!text.includes("superseded"), "被取代的也要显示中文");
});

test("关联关系不重复显示：同一条只出现一次", () => {
  // relatedIds 天然双向：m-new 关联 m-fact，m-fact 也关联 m-new。
  // 分成「关联 / 被关联」两组会让同一条出现两次。
  const { MemoryPanel } = build(["live", "all", "", ["m-new"], "memory"]);
  const text = joined(MemoryPanel({ memories, events: [], topics, messages, interactions, onClose() {} }));
  const occurrences = text.split("journal.js 坏行会被 continue 跳过").length - 1;
  assert.equal(occurrences, 1, "关联条目只应出现一次，实际出现 " + occurrences + " 次");
  assert.ok(text.includes("相互关联"), "关联合并成一组");
});
