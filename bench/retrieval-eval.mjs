/**
 * 检索评测（v1.1 基线 → v1.2 目标）
 *
 * 为什么先建基线再开发：
 *   如果先做实现，验收就会变成「看看新功能通没通」，而不是「旧能力退没退化」。
 *   这套评测跑的是**检索质量**，不调模型、不依赖网络，所以可重复、可对比。
 *
 * 六个场景（对应 roadmap v1.2 的验收表）：
 *   A 同义表达   换个说法能找回语义相同的历史记忆
 *   B 跨 Topic   能找回其他讨论段的相关经历
 *   C 历史决策   能找回已经确认的旧决策
 *   D Agent 隔离 不会召回其他成员的私有记忆
 *   E 证据关联   找回的记忆能追溯到原始证据
 *   F 混合检索   不降低现有精确关键词召回效果
 *
 * 用法：
 *   node bench/retrieval-eval.mjs          打印结果，始终退出 0（基线模式）
 *   node bench/retrieval-eval.mjs --strict 有失败就退出 1（用于 CI / v1.2 验收）
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProjection } from "../lib/runtime/projection.js";
import { createPrivateStore, normalizeItem } from "../lib/runtime/memory.js";
import { createSemantic } from "../lib/runtime/semantic.js";

const AT = "2026-11-25T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
const stricter = process.argv.includes("--strict");
// --semantic：走 embedding + reranker（需要 MUSE_SEMANTIC_API_KEY）
const useSemantic = process.argv.includes("--semantic");

/* ═══════════════════════════ 测试集 ═══════════════════════════ */

const participants = [
  { id: "p1", name: "架构师", role: "架构", profileId: "prof-arch", snapshot: { capabilities: ["architect"] } },
  { id: "p2", name: "风险官", role: "主张", profileId: "prof-risk", snapshot: { capabilities: ["risk"] } },
];

const topics = [
  { id: "tp1", title: "存储选型", state: "concluded", conclusion: { answer: "选 jsonl" } },
  { id: "tp2", title: "缓存方案", state: "concluded", conclusion: { answer: "先按数据分范围" } },
  { id: "tp3", title: "索引优化", state: "concluded", conclusion: { answer: "低峰期做" } },
];

/**
 * 直接构造条目（不走 normalizeItem）：
 * 评测要覆盖 fact，而 normalizeItem 会拒绝 fact（模型不能产事实，那是提取红线）。
 */
const mem = (over) => ({
  id: over.id,
  kind: over.kind,
  scope: over.scope || "room",
  owner: over.scope === "private" ? over.owner : undefined,
  title: over.title,
  content: over.content || over.title,
  tags: over.tags || [],
  claimedBy: over.claimedBy || "架构师",
  quote: over.quote || "",
  sourceRefs: over.sourceRefs || ["msg-1"],
  supportingTopics: over.supportingTopics || [],
  validFrom: over.at || AT,
  observedAt: over.at || AT,
  status: "active",
  relatedIds: [],
  createdAt: over.at || AT,
  updatedAt: over.at || AT,
  createdBy: "fixture",
});

const ROOM_MEMORIES = [
  // —— 存储段 ——
  mem({ id: "m-store-1", kind: "claim", title: "jsonl 整份重写开销大", tags: ["存储"], supportingTopics: ["tp1"] }),
  mem({ id: "m-store-2", kind: "decision", title: "存储采用 jsonl", tags: ["存储"], supportingTopics: ["tp1"] }),
  mem({ id: "m-store-3", kind: "claim", title: "写坏后可以从备份恢复", tags: ["存储"], supportingTopics: ["tp1"] }),
  mem({ id: "m-store-4", kind: "claim", title: "崩溃时最后一行只写一半", tags: ["存储"], supportingTopics: ["tp1"] }),
  mem({ id: "m-fact-1", kind: "fact", title: "journal.js 里坏行会被 continue 跳过", tags: ["存储", "journal"] }),
  // —— 缓存段 ——
  mem({ id: "m-cache-1", kind: "claim", title: "进程内缓存多实例不一致", tags: ["缓存"], supportingTopics: ["tp2"], claimedBy: "风险官" }),
  mem({ id: "m-cache-2", kind: "decision", title: "缓存先按数据分范围", tags: ["缓存"], supportingTopics: ["tp2"] }),
  mem({ id: "m-risk-1", kind: "claim", title: "本地缓存失效是主要风险", tags: ["缓存", "风险"], supportingTopics: ["tp2"], claimedBy: "风险官" }),
  mem({ id: "m-open-1", kind: "open", title: "缓存数据范围未确定", tags: ["缓存"], supportingTopics: ["tp2"], claimedBy: "风险官" }),
  // —— 索引段 ——
  mem({ id: "m-index-1", kind: "lesson", title: "大表加索引先验回滚", tags: ["索引"], supportingTopics: ["tp3"] }),
  mem({ id: "m-index-2", kind: "claim", title: "在线 DDL 要低峰跑", tags: ["索引"], supportingTopics: ["tp3"] }),
  // —— 权限段（用来测「同义表没收录的近义」）——
  mem({ id: "m-perm-1", kind: "claim", title: "权限模型要按角色切分", tags: ["权限"], supportingTopics: ["tp3"], claimedBy: "风险官" }),
];

/** 架构师的私有经验——绝不能出现在风险官的上下文里。 */
const PRIVATE_ARCH = mem({
  id: "m-priv-1", kind: "lesson", scope: "private", owner: "prof-arch",
  title: "我踩过大表锁的坑，锁等待会拖垮写入", tags: ["索引"], claimedBy: "架构师",
  quote: "我踩过大表锁的坑",
});

/** 证据：指向真实存在的消息 id。 */
const evidenceByMemory = {
  "m-fact-1": [{ tool: "read", target: "plugins/dsh-plugin-muse-chat/lib/runtime/journal.js", turnId: "t1" }],
};

const MESSAGES = [
  { id: "msg-1", memberId: "you", name: "你", kind: "user", text: "存储选型：jsonl 还是 sqlite", at: AT },
  { id: "msg-2", name: "架构师", kind: "result", text: "写坏后可以从备份恢复", at: AT },
  { id: "msg-3", name: "风险官", kind: "result", text: "本地缓存失效是主要风险", at: AT },
];

/* ═══════════════════════════ 用例 ═══════════════════════════ */

/**
 * 每个用例：
 *   scenario 场景名（用于分组统计）
 *   query    用户这句话
 *   as       以谁的身份投影（默认架构师）
 *   expect   必须出现在结果里的 id（按 recall@k）
 *   forbid   绝不能出现的 id
 *   top      只看前几个
 */
/**
 * 每个用例：
 *   scenario 场景名（用于分组统计）
 *   query    用户这句话
 *   as       以谁的身份投影（默认架构师）
 *   expect   必须出现在结果里的 id（按 recall@k 必须命中）
 *   relevant **对该查询真正相关的全部条目**——精确率用它算。
 *            早期版本只把 expect 当相关、其余全算噪声，等于惩罚了「同段其他记忆」，
 *            指标因此始终偏低（见 baseline 文档的修订说明）。
 *   forbid   绝不能出现的 id
 *   top      只看前几个
 */
const CASES = [
  // A 同义表达：查询用的词和记忆里的词不是同一个
  { scenario: "A 同义表达", name: "「回滚」→「恢复」", query: "写坏之后回滚怎么做",
    expect: ["m-store-3"], relevant: ["m-store-3", "m-store-4", "m-store-1"] },
  { scenario: "A 同义表达", name: "「宕机」→「崩溃」", query: "服务宕机的时候数据会怎样",
    expect: ["m-store-4"], relevant: ["m-store-4", "m-store-3", "m-store-1"] },
  { scenario: "A 同义表达", name: "「多实例」→「并发」", query: "多实例并发会不会出问题",
    expect: ["m-cache-1"], relevant: ["m-cache-1", "m-open-1", "m-risk-1"] },

  // A 同义表达：同义表未覆盖的开放近义（v1.1 做不到，v1.2 的目标）
  { scenario: "A 同义表达", name: "「授权」→「权限」（表外近义）", query: "授权应该怎么设计",
    expect: ["m-perm-1"], relevant: ["m-perm-1"] },
  { scenario: "A 同义表达", name: "「防止数据丢」→「备份恢复」", query: "怎么防止数据丢",
    expect: ["m-store-3"], relevant: ["m-store-3", "m-store-4", "m-store-1"] },

  // B 跨 Topic：问到另一段讨论的东西
  { scenario: "B 跨 Topic", name: "问到索引段", query: "索引这块当初讨论过什么",
    expect: ["m-index-1", "m-index-2"], relevant: ["m-index-1", "m-index-2", "m-perm-1"] },
  { scenario: "B 跨 Topic", name: "问到缓存风险", query: "缓存那段说的风险是什么",
    expect: ["m-risk-1"], relevant: ["m-risk-1", "m-cache-1", "m-cache-2", "m-open-1"] },

  // C 历史决策：已经定下来的旧决策
  { scenario: "C 历史决策", name: "存储定了什么", query: "存储最后定的什么方案",
    expect: ["m-store-2"], relevant: ["m-store-2", "m-store-1", "m-store-3", "m-store-4", "m-fact-1"] },
  { scenario: "C 历史决策", name: "缓存定了吗", query: "缓存方案定了没有",
    expect: ["m-cache-2"], relevant: ["m-cache-2", "m-cache-1", "m-risk-1", "m-open-1"] },
  { scenario: "C 历史决策", name: "决策不能被无关查询淹没", query: "索引什么时候做",
    expect: ["m-index-1"], relevant: ["m-index-1", "m-index-2", "m-perm-1"] },

  // D Agent 隔离
  { scenario: "D Agent 隔离", name: "风险官看不到架构师的私有", query: "大表锁的坑怎么避免", as: "风险官",
    relevant: ["m-index-1", "m-index-2"], forbid: ["m-priv-1"] },
  { scenario: "D Agent 隔离", name: "私有记忆自己能看到", query: "大表锁的坑怎么避免", as: "架构师",
    expect: ["m-priv-1"], relevant: ["m-priv-1", "m-index-1", "m-index-2"] },

  // E 证据关联
  { scenario: "E 证据关联", name: "fact 能带出证据来源", query: "journal.js 那个坏行处理",
    expect: ["m-fact-1"], relevant: ["m-fact-1", "m-store-4", "m-store-3"] },

  // F 混合检索：精确关键词不能退化
  { scenario: "F 混合检索", name: "精确词 journal", query: "journal.js",
    expect: ["m-fact-1"], relevant: ["m-fact-1"], top: 1 },
  { scenario: "F 混合检索", name: "精确词 索引", query: "索引",
    expect: ["m-index-1", "m-index-2"], relevant: ["m-index-1", "m-index-2", "m-perm-1"] },
];

/* ═══════════════════════════ 运行 ═══════════════════════════ */

const withStore = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-eval-"));
  try {
    // 必须 await：语义模式下里面有网络请求，不等它跑完就删目录会丢缓存
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const run = async () => withStore(async (dir) => {
  const privateStore = createPrivateStore({ dir });
  privateStore.append("prof-arch", PRIVATE_ARCH, AT);
  const projection = createProjection({ store: { persist() {} }, privateStore });
  const semantic = useSemantic ? createSemantic({ dir }) : null;

  const room = {
    id: "room-eval",
    participants,
    topics,
    messages: MESSAGES,
    memories: ROOM_MEMORIES.map((item) => {
      const evidence = evidenceByMemory[item.id];
      return evidence ? { ...item, evidenceRefs: evidence } : item;
    }),
    interactions: [
      { id: "ix1", kind: "challenge", from: "风险官", to: "架构师", quote: "本地缓存失效是主要风险" },
    ],
  };

  const results = [];
  for (const testCase of CASES) {
    const member = participants.find((p) => p.name === (testCase.as || "架构师"));
    // 查询必须真的成为「用户最后说的一句话」——投影是按它召回的。
    // 早期版本忘了这一步，导致每个用例都在用同一条 query，指标全错。
    room.messages.push({ id: "q-" + results.length, memberId: "you", name: "你", kind: "user", text: testCase.query, at: AT });
    // 只测 relevant：它才是「按当前问题召回」的那一段。
    // experiences 是「这个成员自己的全部记忆」，不随查询变化，混进来会把指标吹高。
    const block = semantic
      ? (await projection.speakContextAsync(room, member, "panel", semantic)).block
      : projection.speakContext(room, member, "panel").block;
    room.messages.pop();
    const lines = block.relevant;
    const ranked = lines
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => allItems(room, privateStore).find((item) => line.includes(item.title)))
      .filter(Boolean)
      .map((item) => item.id);

    // 去重保序
    const hits = [...new Set(ranked)];
    const top = testCase.top ? hits.slice(0, testCase.top) : hits;
    const expect = testCase.expect || [];
    const forbid = testCase.forbid || [];
    const missing = expect.filter((id) => !top.includes(id));
    const leaked = forbid.filter((id) => top.includes(id));
    // 精确率：返回的条目里有多少是「对该查询相关」的（不是只有 must-have 才算）
    const relevantSet = Array.isArray(testCase.relevant) ? testCase.relevant : expect;
    const noise = top.filter((id) => !relevantSet.includes(id)).length;
    const precision = top.length === 0 ? 1 : (top.length - noise) / top.length;
    results.push({
      ...testCase,
      hits: top,
      ok: missing.length === 0 && leaked.length === 0,
      missing,
      leaked,
      noise,
      precision,
      empty: top.length === 0,
    });
  }
  return { results, room, privateStore, semantic };
});

/** 所有可见条目（房间 + 该成员的私有），用于把投影里的文字行映射回 id。 */
const allItems = (room, privateStore) => {
  const mine = participants.flatMap((p) => privateStore.list(p.profileId || ""));
  const map = new Map();
  for (const item of [...room.memories, ...mine]) if (!map.has(item.id)) map.set(item.id, item);
  return [...map.values()];
};

/* ═══════════════════════════ 报告 ═══════════════════════════ */

const { results, semantic } = await run();

const pad = (text, width) => {
  const value = String(text);
  return value + " ".repeat(Math.max(0, width - [...value].length));
};

console.log("");
console.log("检索评测 · " + (useSemantic ? "v1.2 语义检索" : "v1.1 基线（确定性）"));
console.log("=".repeat(78));

const scenarios = [...new Set(results.map((item) => item.scenario))];
let passed = 0;
for (const scenario of scenarios) {
  const group = results.filter((item) => item.scenario === scenario);
  const ok = group.filter((item) => item.ok).length;
  passed += ok;
  console.log(`\n${scenario}   ${ok}/${group.length}`);
  for (const item of group) {
    const mark = item.ok ? "✔" : "✘";
    const detail = item.ok
      ? (item.hits.length ? item.hits.join(",") : "（空但未要求）")
      : [
          item.missing.length ? "未召回 " + item.missing.join(",") : "",
          item.leaked.length ? "泄漏 " + item.leaked.join(",") : "",
          item.empty ? "结果为空" : "",
        ].filter(Boolean).join(" / ");
    console.log(`  ${mark} ${pad(item.name, 30)} ${detail}`);
  }
}

const total = results.length;
console.log("\n" + "=".repeat(78));
console.log(`用例通过：${passed}/${total}（${((passed / total) * 100).toFixed(0)}%）`);

const isolation = results.filter((item) => item.scenario === "D Agent 隔离");
const leaks = isolation.reduce((sum, item) => sum + item.leaked.length, 0);
console.log(`隔离违规：${leaks}（必须为 0）`);

const withHits = results.filter((item) => item.hits.length > 0);
const avgPrecision = withHits.length === 0
  ? 0
  : withHits.reduce((sum, item) => sum + item.precision, 0) / withHits.length;
console.log(`平均精确率：${(avgPrecision * 100).toFixed(0)}%（返回 ${withHits.length}/${total} 条用例有结果）`);
console.log(`平均噪声：${(withHits.reduce((sum, item) => sum + item.noise, 0) / Math.max(1, withHits.length)).toFixed(1)} 条/用例`);

const exact = results.filter((item) => item.scenario === "F 混合检索");
const exactOk = exact.filter((item) => item.ok).length;
console.log(`精确关键词未退化：${exactOk}/${exact.length}`);
if (useSemantic && semantic) {
  const st = semantic.status();
  console.log(`语义层：${st.cooling ? "冷却中" : st.enabled ? "启用" : "禁用"} · 缓存向量 ${st.cachedVectors} 条${st.lastError ? " · 上次错误: " + st.lastError : ""}`);
}
console.log("");

if (stricter && passed !== total) process.exit(1);
