import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/* Finalize 任务状态条（v1.3）· 渲染测试
 *
 * 从 client.js 抽取真实的 JobBar 执行。
 * 这里守住的是「用户能看出哪一步坏了、能只重跑那一步」——
 * 而不是像以前那样只给一句「小结生成失败」。 */

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../lib/client.js"), "utf8");

const start = source.indexOf("    const JOB_ORDER = [");
const end = source.indexOf("    /** v1.0：结论卡外面包一层", start);
if (start < 0 || end < 0) throw new Error("JobBar 区块抽取失败");
const jobBarSource = source.slice(start, end);

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
});

const styleProxy = new Proxy(function proxy() {}, {
  get: (_t, key) => (key === "then" ? undefined : styleProxy),
  apply: () => ({}),
});
const T = new Proxy({}, { get: () => "#000" });

// eslint-disable-next-line no-new-func
const factory = new Function(
  "h", "V", "T",
  `${jobBarSource}\nreturn { JobBar, canRetryJob };`,
);
const { JobBar, canRetryJob } = factory(h, styleProxy, T);

const textsOf = (node, out = []) => {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((child) => textsOf(child, out));
    return out;
  }
  if (node.children) textsOf(node.children, out);
  return out;
};
const text = (tree) => textsOf(tree).join(" ");

/** 收集渲染树里的按钮。 */
const buttonsOf = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    node.forEach((child) => buttonsOf(child, out));
    return out;
  }
  if (node.type === "button" && node.props && typeof node.props.onClick === "function") out.push(node);
  if (node.children) buttonsOf(node.children, out);
  return out;
};

const job = (status, over = {}) => ({ status, attempts: 1, runs: 1, written: 0, error: "", ...over });
const all = (status, over) => ({ conclusion: job(status, over), memory: job(status, over), relation: job(status, over) });

/* ---------------- 全部成功 ---------------- */

test("三个任务都成功：显示「整理完成」与三个「已生成」", () => {
  const tree = JobBar({
    jobs: all("succeeded", { written: 1 }),
    onRetry() {},
  });
  const t = text(tree);
  assert.ok(t.includes("整理完成"), t);
  assert.equal((t.match(/已生成/g) || []).length, 3, "三个任务各一个");
});

test("成功时带出写入条数", () => {
  const tree = JobBar({
    jobs: {
      conclusion: job("succeeded", { written: 2 }),
      memory: job("succeeded", { written: 3 }),
      relation: job("succeeded", { written: 1 }),
    },
    onRetry() {},
  });
  const t = text(tree);
  assert.ok(t.includes("2") && t.includes("3"), t);
});

/* ---------------- 部分成功（核心） ---------------- */

test("结论成功、记忆失败：分开显示，只有记忆可重试", () => {
  const tree = JobBar({
    jobs: {
      conclusion: job("succeeded", { written: 1 }),
      memory: job("retryable_failed", { error: "unparsable" }),
      relation: job("succeeded", { written: 1 }),
    },
    onRetry() {},
  });
  const t = text(tree);
  assert.ok(t.includes("整理状态"), "不是「整理完成」");
  assert.ok(t.includes("记忆"), t);
  assert.ok(t.includes("失败·可重试"), t);
  assert.ok(!t.includes("小结生成失败"), "不能退回笼统那句");
  const buttons = buttonsOf(tree);
  assert.equal(buttons.length, 1, "只给失败的这一个重试入口");
});

test("点重试会带上正确的任务名", () => {
  let called = null;
  const tree = JobBar({
    jobs: {
      conclusion: job("succeeded"),
      memory: job("retryable_failed", { error: "x" }),
      relation: job("succeeded"),
    },
    onRetry: (type) => { called = type; },
  });
  const [button] = buttonsOf(tree);
  button.props.onClick();
  assert.equal(called, "memory", "重试的必须是失败的那个任务");
});

test("失败原因露在状态条上，不用点开也知道坏在哪", () => {
  const tree = JobBar({
    jobs: {
      conclusion: job("succeeded"),
      memory: job("retryable_failed", { error: "unparsable（模型返回了 markdown）" }),
      relation: job("succeeded"),
    },
    onRetry() {},
  });
  assert.ok(text(tree).includes("unparsable"), text(tree));
});

/* ---------------- 不给无意义的重试入口 ---------------- */

test("永久失败不给重试按钮", () => {
  const tree = JobBar({
    jobs: { ...all("succeeded"), memory: job("permanent_failed", { error: "结构不对" }) },
    onRetry() {},
  });
  assert.equal(buttonsOf(tree).length, 0);
  assert.ok(text(tree).includes("失败"));
});

test("重试次数用尽后不再给按钮", () => {
  const tree = JobBar({
    jobs: { ...all("succeeded"), memory: job("retryable_failed", { runs: 3, error: "x" }) },
    onRetry() {},
  });
  assert.equal(canRetryJob(job("retryable_failed", { runs: 3 })), false);
  assert.equal(buttonsOf(tree).length, 0, "跑够次数就别再给入口");
});

test("正在重试时按钮消失并显示「重试中…」", () => {
  const tree = JobBar({
    jobs: { ...all("succeeded"), memory: job("retryable_failed", { error: "x" }) },
    retrying: "memory",
    onRetry() {},
  });
  const t = text(tree);
  assert.ok(t.includes("重试中"), t);
  assert.equal(buttonsOf(tree).length, 0, "重试中不重复点");
});

test("三个都还没跑过时不渲染（不占地方）", () => {
  assert.equal(JobBar({ jobs: all("pending"), onRetry() {} }), null);
});

test("没有 jobs 字段时安全返回 null", () => {
  assert.equal(JobBar({ jobs: null, onRetry() {} }), null);
  assert.equal(JobBar({ onRetry() {} }), null);
});
