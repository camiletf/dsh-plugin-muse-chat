/**
 * 探针：看 Context Block 现在到底渲染成什么样（v1.7.2 去重 + 句柄后）
 *
 * 用法：node bench/probe-block.mjs
 */
import { createProjection, BLOCK_BUDGET } from "../lib/runtime/projection.js";
import { memoryBlockText } from "../lib/runtime/prompts.js";

const projection = createProjection({ store: { persist() {} } });
const ARCH = { id: "p1", name: "架构师", profileId: "prof-a", snapshot: { capabilities: ["architect"] } };
const AT = "2026-11-30T08:00:00.000Z";

const room = {
  id: "r", participants: [ARCH], topics: [], interactions: [], memoryEvents: [], messages: [],
  memories: [
    { id: "mem-r-1", kind: "decision", title: "缓存用 jsonl", content: "缓存层用 jsonl 追加写", tags: ["architect"], status: "active", claimedBy: "架构师", supportingTopics: [], createdAt: AT, updatedAt: AT },
    { id: "mem-r-2", kind: "open", title: "检索层要不要加上限", content: "还没定", tags: ["architect"], status: "active", claimedBy: "架构师", supportingTopics: [], createdAt: AT, updatedAt: AT },
    { id: "mem-r-3", kind: "lesson", title: "向量缓存只增不减", content: "需要按模型分文件", tags: ["architect"], status: "active", claimedBy: "架构师", supportingTopics: [], createdAt: AT, updatedAt: AT },
  ],
};

const block = projection.speakContext(room, ARCH, "panel").block;

console.log("=== 各段 ===");
for (const [key, value] of Object.entries(block)) {
  console.log(`${key.padEnd(14)} ${String(value || "").length} 字`);
}
const total = Object.values(block).reduce((sum, text) => sum + String(text || "").length, 0);
console.log(`\n合计 ${total} 字 / 预算 ${BLOCK_BUDGET.total}`);

console.log("\n=== 实际注入的文本 ===");
console.log(memoryBlockText(block));

const handles = String(Object.values(block).join("\n"))
  .split("\n").filter((line) => line.startsWith("- #"))
  .map((line) => line.slice(2, line.indexOf(" ", 2)));
console.log("\n出现过的句柄:", handles.join(", "), "| 有无重复:", new Set(handles).size === handles.length ? "无 ✅" : "有 ❌");
