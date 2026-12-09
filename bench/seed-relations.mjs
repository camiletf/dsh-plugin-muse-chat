/**
 * 给一个真实房间注入「带完整关系」的记忆数据，用来验证关系浏览 UI。
 *
 * 为什么需要：模型的结论产出有时不是 JSON（unparsable），
 * 那样就一条记忆都提取不出来，没法验证界面。
 * 这里直接按**产品代码写出的字段结构**追加一条 journal patch，
 * 让面板吃到的是真实的 room 数据，而不是测试夹具。
 */

import { readFileSync, appendFileSync } from "node:fs";

const file = process.argv[2];
const roomId = process.argv[3];
if (!file || !roomId) {
  console.error("用法: node seed-relations.mjs <journal.jsonl> <roomId>");
  process.exit(1);
}

const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
let room = null;
for (const row of rows) {
  if (row.t === "legacy" || row.t === "reset") room = row.room;
  // 消息是单独追加的 msg 事件，不是 patch —— 漏了它就拿不到 message id
  else if (row.t === "msg" && room) {
    if (!Array.isArray(room.messages)) room.messages = [];
    room.messages.push(...(row.messages || []));
  } else if (row.t === "patch" && room && row.set) {
    for (const [key, value] of Object.entries(row.set)) room[key] = value;
  }
}
if (!room) {
  console.error("房间不存在");
  process.exit(1);
}

const at = new Date().toISOString();
const earlier = new Date(Date.parse(at) - 20 * 60 * 1000).toISOString();
const speaker = (room.participants || [])[0]?.name || "架构师";
const challenger = (room.participants || [])[1]?.name || "风险官";
const topicId = (room.topics || [])[0]?.id || "tp1";
const msgIds = (room.messages || []).filter((m) => m && m.id && m.kind === "result").map((m) => m.id);

const memories = [
  {
    id: `${roomId}-seed-1`, kind: "decision", scope: "room",
    title: "缓存定用进程内缓存", content: "缓存定用进程内缓存作为唯一缓存层",
    tags: ["缓存", "选型"], claimedBy: speaker,
    quote: (room.messages || []).find((m) => m && m.kind === "result" && m.name === speaker)?.text?.slice(0, 40) || "进程内缓存",
    sourceRefs: msgIds.slice(0, 2), supportingTopics: [topicId],
    relatedIds: [], validFrom: earlier, observedAt: earlier, status: "superseded",
    supersededBy: `${roomId}-seed-2`, createdAt: earlier, updatedAt: at, createdBy: "seed",
  },
  {
    id: `${roomId}-seed-2`, kind: "decision", scope: "room",
    title: "补上容量上限与 TTL", content: "进程内缓存必须配容量上限和过期时间",
    tags: ["缓存", "运维"], claimedBy: challenger,
    quote: (room.messages || []).find((m) => m && m.kind === "result" && m.name === challenger)?.text?.slice(0, 40) || "要设上限",
    sourceRefs: msgIds.slice(-2), supportingTopics: [topicId],
    relatedIds: [`${roomId}-seed-3`], validFrom: at, observedAt: at, status: "active",
    supersedes: `${roomId}-seed-1`, createdAt: at, updatedAt: at, createdBy: "seed",
  },
  {
    id: `${roomId}-seed-3`, kind: "claim", scope: "room",
    title: "内存占满会连业务一起挂", content: "不设上限时缓存占满内存会拖垮业务进程",
    tags: ["缓存", "风险"], claimedBy: challenger,
    quote: (room.messages || []).find((m) => m && m.name === challenger)?.text?.slice(0, 40) || "内存占满",
    sourceRefs: msgIds.slice(-1), supportingTopics: [topicId],
    relatedIds: [`${roomId}-seed-2`], validFrom: at, observedAt: at, status: "disputed",
    createdAt: at, updatedAt: at, createdBy: "seed",
  },
  {
    id: `${roomId}-seed-4`, kind: "fact", scope: "room",
    title: "journal.js 坏行会被 continue 跳过", content: "journal.js 解析失败的行直接 continue",
    tags: ["journal"], claimedBy: speaker,
    quote: "JSON.parse 报错后执行 continue",
    sourceRefs: msgIds.slice(0, 1), supportingTopics: [],
    relatedIds: [], validFrom: at, observedAt: at, status: "active",
    evidenceRefs: [{ tool: "read", target: "plugins/dsh-plugin-muse-chat/lib/runtime/journal.js" }],
    promotedFrom: "claim", createdAt: at, updatedAt: at, createdBy: "seed",
  },
];

const interactions = [
  {
    id: `${roomId}-ix1`, kind: "challenge", from: challenger, to: speaker,
    quote: memories[2].quote, topic: "容量上限", at, requestId: "seed",
  },
];

appendFileSync(
  file,
  JSON.stringify({ t: "patch", at, set: { memories, interactions }, del: [] }) + "\n",
);
console.log(`已注入：${memories.length} 条记忆（含取代链、关联、证据、合并候选）+ ${interactions.length} 条立场`);
