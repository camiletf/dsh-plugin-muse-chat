import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/* 新建群聊向导（v1.4）· 渲染测试
 *
 * 从 client.js 抽取真实的 SetupModal 执行（与 memory-panel / jobbar 同一套手法）。
 * 重点守：双栏布局能渲染、成员卡片带分工与模型、右栏有「身份与分工的区别」说明、
 * 脏数据不崩。 */

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../lib/client.js"), "utf8");

const sliceBetween = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`抽取失败: ${from}`);
  return source.slice(start, end);
};

const block = sliceBetween(
  "    const DUTY_OPTIONS = [",
  "    function HeroEntry",
);

const h = (type, props, ...children) => {
  const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
  // 函数组件要真的执行一遍，否则 h(ModelAvatar, ...) 只会变成一个没有子节点的空壳
  if (typeof type === "function") return type({ ...(props || {}), children: kids });
  return { type, props: props || {}, children: kids };
};

const styleProxy = new Proxy(function proxy() {}, {
  get: (_t, key) => (key === "then" ? undefined : styleProxy),
  apply: () => ({}),
});

/** 按调用顺序喂 useState 的初始值。 */
const makeUseState = (presets) => {
  let index = 0;
  return (defaultValue) => {
    const value = index < presets.length ? presets[index] : defaultValue;
    index += 1;
    return [value, () => {}];
  };
};

const icons = new Proxy({}, { get: () => () => null });

const build = (presets) => {
  // eslint-disable-next-line no-new-func
  // ModelAvatar 定义在抽取块之外，这里给个最小的桩：只暴露 provider/model/size 便于断言
  const ModelAvatar = ({ provider, model, size }) =>
    h("span", { "data-model": String(model || ""), "data-provider": String(provider || ""), "data-size": String(size || "") },
      h("span", null, "avatar:" + String(model || "")));
  const factory = new Function(
    "h", "useState", "useEffect", "S", "T", "ICONS", "ModelAvatar",
    `${block}\nreturn { SetupModal, DUTY_OPTIONS, DUTY_LABEL, DUTY_DEFAULT_TEXT };`,
  );
  // CAP_LABEL 已在抽取的块里声明，不能再当参数传（会重名）
  return factory(h, makeUseState(presets), () => {}, styleProxy, {}, icons, ModelAvatar);
};

const textsOf = (node, out = []) => {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { node.forEach((child) => textsOf(child, out)); return out; }
  if (node.children) textsOf(node.children, out);
  return out;
};
const text = (tree) => textsOf(tree).join(" ");

const MEMBERS = [
  { key: "a", profileId: "prof-1", name: "技术架构师", capabilities: ["architect"], identity: "擅长系统架构", role: "主张", duty: DUTY_TEXT("主张"), provider: "gateway", model: "deepseek-v4-flash", override: false },
  { key: "b", profileId: "prof-2", name: "风险分析师", capabilities: ["risk"], identity: "", role: "反驳", duty: DUTY_TEXT("反驳"), provider: "gateway", model: "glm-5.3", override: false },
  { key: "c", profileId: "prof-3", name: "验证工程师", capabilities: ["testing"], identity: "", role: "验收", duty: DUTY_TEXT("验收"), provider: "gateway", model: "glm-5.3", override: true },
];

function DUTY_TEXT(role) {
  return ({
    主张: "提出可执行的方案或技术路线\n说明关键假设、依据与代价",
    反驳: "找出方案里不成立的地方",
    验收: "只问能不能验证、怎么验收",
  })[role] || "";
}

/** useState 顺序：step, profiles, catalog, sessionModel, members, activeKey, tab, … */
const preset = (over = {}) => ([
  over.step || 2,
  // 显式传 null 要能保留（用来测加载态）
  "profiles" in over ? over.profiles : [{ id: "prof-1", name: "技术架构师" }],
  over.catalog || [{ id: "gateway", name: "gateway", models: [{ id: "m1", name: "M1" }] }],
  over.sessionModel || null,
  over.members || MEMBERS,
  over.activeKey || "a",
  over.tab || "detail",
  "",
  "chat", "collaborative", "standard", false, "",
]);

const render = (over) => {
  const api = build(preset(over));
  return { api, tree: api.SetupModal({ onClose() {}, onStart() {} }) };
};

/* ---------------- 基础渲染 ---------------- */

test("成员配置步骤：双栏渲染，成员与分工都在", () => {
  const { tree } = render();
  const t = text(tree);
  assert.ok(t.includes("新建群聊"), t.slice(0, 120));
  assert.ok(t.includes("成员配置"));
  assert.ok(t.includes("技术架构师"));
  assert.ok(t.includes("风险分析师"));
  assert.ok(t.includes("验证工程师"));
  assert.ok(t.includes("方案提出者"), "分工标签");
  assert.ok(t.includes("方案挑战者"));
  assert.ok(t.includes("方案验收者"));
});

test("成员卡片按模型显示对应头像", () => {
  const { tree } = render();
  const t = text(tree);
  assert.ok(t.includes("avatar:deepseek-v4-flash"), "DeepSeek 成员要用对应头像");
  assert.ok(t.includes("avatar:glm-5.3"), "GLM 成员要用对应头像");
});

test("三个步骤条都在", () => {
  const { tree } = render();
  const t = text(tree);
  assert.ok(t.includes("话题设置"));
  assert.ok(t.includes("成员配置"));
  assert.ok(t.includes("确认创建"));
});

test("不再让用户选执行方式：讨论策略组已移除", () => {
  // 0.166：房间永远是普通群聊，Response / Topic 由 IntentRouter 按每条消息决定。
  // 用户界面不应该再出现「讨论风格 / 发言方式 / 讨论深度」这三组开关。
  const { tree } = render();
  const t = text(tree);
  for (const label of ["讨论风格", "发言方式", "讨论深度", "全局讨论策略"]) {
    assert.ok(!t.includes(label), "不该再出现：" + label);
  }
  assert.ok(!t.includes("独立首答"), "独立首答也不再是用户选项");
});

test("确认页说明执行方式由系统决定", () => {
  const { tree } = render({ step: 3 });
  const t = text(tree);
  assert.ok(t.includes("按每条消息的意图自动选择"), t.slice(0, 400));
  assert.ok(t.includes("Response") || t.includes("一次性响应"));
});

/* ---------------- 重点：身份与分工的区别 ---------------- */

test("右栏保留「身份与分工的区别」说明（用户最想保留的那段）", () => {
  const { tree } = render();
  const t = text(tree);
  assert.ok(t.includes("身份与分工的区别"), t.slice(-300));
  assert.ok(t.includes("Agent Profile（长期身份）"));
  assert.ok(t.includes("可跨房间复用"));
  assert.ok(t.includes("本场分工（房间职责）"));
  assert.ok(t.includes("可按需变更"));
});

test("右栏显示当前成员的职责指引与字数", () => {
  const { tree } = render();
  const t = text(tree);
  assert.ok(t.includes("职责与行为指引"));
  assert.ok(/\/ 200/.test(t), "要有字数上限提示");
  // 职责内容在 textarea 的 value 上，不在子节点里
  const areas = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type === "textarea") areas.push(node);
    if (node.children) walk(node.children);
  };
  walk(tree);
  assert.ok(areas.length > 0, "要有职责输入框");
  assert.ok(String(areas[0].props.value).includes("提出可执行的方案"), "默认职责文本");
});

test("模型配置：没覆盖时说明跟随当前会话", () => {
  const { tree } = render({ activeKey: "a" });
  assert.ok(text(tree).includes("跟随当前会话的模型"));
});

test("模型配置：有当前会话模型时，继承成员显示实际模型与品牌头像", () => {
  const { tree } = render({
    sessionModel: { provider: "deepseek-account", model: "deepseek-flash", name: "DeepSeek-V4.1-Flash" },
  });
  const t = text(tree);
  assert.ok(t.includes("跟随 · DeepSeek-V4.1-Flash"), t.slice(-500));
  const inherited = (t.match(/avatar:deepseek-flash/g) || []).length;
  assert.ok(inherited >= 2, "没覆盖的成员都该显示当前会话模型");
  assert.ok(t.includes("avatar:glm-5.3"), "覆盖了模型的成员仍显示自己的模型");
});

test("模型配置：覆盖时露出 provider/model 选择", () => {
  const { tree } = render({ activeKey: "c" });
  const t = text(tree);
  assert.ok(t.includes("使用本房间指定的模型"), t.slice(-400));
  assert.ok(t.includes("gateway"), "provider 下拉");
});

/* ---------------- 其他步骤 ---------------- */

test("第 3 步是确认创建，汇总话题 / 成员 / 执行方式", () => {
  const { tree } = render({ step: 3 });
  const t = text(tree);
  assert.ok(t.includes("确认创建"));
  assert.ok(t.includes("技术架构师（方案提出者）"), t);
  // 0.166：不再展示「讨论策略」摘要，改成说明执行方式由系统决定
  assert.ok(t.includes("执行方式"), t);
  assert.ok(!t.includes("自由讨论"), "不该再出现讨论风格摘要");
});

test("页脚说明复用了几个已有 Agent", () => {
  const { tree } = render();
  assert.ok(text(tree).includes("复用 3 个已有 Agent"), text(tree).slice(-200));
});

test("第 1 步是群聊名称 + 讨论主题", () => {
  const { tree } = render({ step: 1 });
  const t = text(tree);
  assert.ok(t.includes("群聊信息"), "步骤标题");
  assert.ok(t.includes("群聊名称"), "名称是必填项");
  assert.ok(t.includes("讨论主题"), "主题是讨论的起点");
  assert.ok(!t.includes("讨论风格"), "第 1 步不该出现讨论策略");
});

/* ---------------- 健壮性 ---------------- */

test("还没读到 Agent 列表时显示加载态，不崩", () => {
  const { tree } = render({ profiles: null });
  assert.ok(text(tree).includes("正在读取已有 Agent"));
});

test("空成员列表不崩", () => {
  assert.doesNotThrow(() => render({ members: [], activeKey: "", step: 2 }));
});

test("成员缺字段不崩", () => {
  assert.doesNotThrow(() => render({
    members: [{ key: "x", role: "主张" }], activeKey: "x",
  }));
});

test("结构说明页签解释四层", () => {
  const { tree } = render({ tab: "structure" });
  const t = text(tree);
  assert.ok(t.includes("Agent Profile") && t.includes("本场分工"));
  assert.ok(t.includes("职责指引") && t.includes("模型"));
});
