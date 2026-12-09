import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/* 关系浏览（v1.3）· memoryGraph 逻辑
 *
 * client.js 是 window.__ModuleLoader__ 的 IIFE，没有可 import 的出口。
 * 所以这里直接从源码里抽出 memoryGraph 再执行——测的是**已发布的那份代码**，
 * 而不是另写一份仿制品。（如果函数被改名或删掉，这个测试会直接失败。）
 */

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../lib/client.js"), "utf8");

const extract = (name) => {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`client.js 里找不到 ${name}`);
  // 从函数起点扫到匹配的收尾大括号
  let depth = 0;
  let index = source.indexOf("{", start);
  for (; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      // 连函数签名一起截取：只取函数体会变成裸 block，拿不到函数名
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`${name} 大括号不配对`);
};

// eslint-disable-next-line no-new-func
const memoryGraph = new Function(`${extract("memoryGraph")}; return memoryGraph;`)();

const mem = (over) => ({
  id: over.id,
  kind: over.kind || "claim",
  title: over.title || over.id,
  status: over.status || "active",
  relatedIds: over.relatedIds || [],
  consolidates: over.consolidates || [],
  supersedes: over.supersedes,
  supersededBy: over.supersededBy,
});

const edgesOf = (graph, id) => ({
  out: (graph.out.get(id) || []).map((edge) => edge.kind + ":" + edge.otherId).sort(),
  in: (graph.inn.get(id) || []).map((edge) => edge.kind + ":" + edge.otherId).sort(),
});

test("取代关系是双向的：只写了 supersedes 也能从旧条目走回新条目", () => {
  const graph = memoryGraph([
    mem({ id: "old", status: "superseded", supersededBy: "new" }),
    mem({ id: "new", supersedes: "old" }),
  ]);
  // 数据里经常只写一边，两边都要能走
  assert.deepEqual(edgesOf(graph, "old").in, ["supersede:new"], "站在旧条目上要能看到「谁取代了我」");
  assert.deepEqual(edgesOf(graph, "new").out, ["supersede:old"], "站在新条目上要能看到「我取代了谁」");
});

test("只写了 supersededBy 时也建立双向边", () => {
  const graph = memoryGraph([
    mem({ id: "old", supersededBy: "new" }),
    mem({ id: "new" }),
  ]);
  assert.deepEqual(edgesOf(graph, "new").out, ["supersede:old"]);
  assert.deepEqual(edgesOf(graph, "old").in, ["supersede:new"]);
});

test("两边都写时不会重复建边", () => {
  const graph = memoryGraph([
    mem({ id: "old", supersededBy: "new" }),
    mem({ id: "new", supersedes: "old" }),
  ]);
  assert.equal(edgesOf(graph, "new").out.length, 1, "同一条边只算一次");
  assert.equal(edgesOf(graph, "old").in.length, 1);
});

test("关联是双向的", () => {
  const graph = memoryGraph([mem({ id: "a", relatedIds: ["b"] }), mem({ id: "b" })]);
  assert.deepEqual(edgesOf(graph, "a").out, ["related:b"]);
  assert.deepEqual(edgesOf(graph, "b").in, ["related:a"], "被关联方也要看到");
});

test("合并：insight 指向每一条原文", () => {
  const graph = memoryGraph([
    mem({ id: "i", kind: "insight", consolidates: ["x", "y", "z"] }),
    mem({ id: "x" }), mem({ id: "y" }), mem({ id: "z" }),
  ]);
  assert.equal(edgesOf(graph, "i").out.length, 3);
  for (const id of ["x", "y", "z"]) {
    assert.deepEqual(edgesOf(graph, id).in, ["consolidate:i"], id + " 要知道自己被合并进哪条");
  }
});

test("指向不存在的条目时安静跳过，不产生悬空边", () => {
  const graph = memoryGraph([mem({ id: "a", relatedIds: ["missing"], supersedes: "gone" })]);
  assert.deepEqual(edgesOf(graph, "a").out, [], "悬空引用不建边");
  assert.equal(graph.byId.has("missing"), false);
});

test("自引用不建边", () => {
  const graph = memoryGraph([mem({ id: "a", relatedIds: ["a"], supersedes: "a" })]);
  assert.deepEqual(edgesOf(graph, "a").out, []);
  assert.deepEqual(edgesOf(graph, "a").in, []);
});

test("空数据与脏数据不崩", () => {
  assert.deepEqual(memoryGraph([]).byId.size, 0);
  assert.doesNotThrow(() => memoryGraph([null, undefined, { id: "ok" }]));
  const graph = memoryGraph([{ id: "n", relatedIds: null, consolidates: "not-an-array" }]);
  assert.deepEqual(edgesOf(graph, "n").out, []);
});

test("一条记忆可以同时有多种关系，互不覆盖", () => {
  const graph = memoryGraph([
    mem({ id: "a", relatedIds: ["b"], supersedes: "b" }),
    mem({ id: "b" }),
  ]);
  assert.deepEqual(edgesOf(graph, "a").out, ["related:b", "supersede:b"]);
});
