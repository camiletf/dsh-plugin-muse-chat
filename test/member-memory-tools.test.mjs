import test from "node:test";
import assert from "node:assert/strict";

import { registerMemoryTools } from "../lib/member-memory-tools.js";
import { READ_ONLY_TOOLS } from "../lib/member-restrict.js";

/* v1.6 · Memory Access 第 ④ 层：按需检索工具
 *
 * 守四件事：
 *   ① 三个工具都能注册上；
 *   ② 工具名都在只读白名单里（否则 preset 的 restrict 会静默挡掉，装上却用不了）；
 *   ③ 用 member 的 sessionId 能反查到房间与成员，不是成员就明确报错；
 *   ④ 查得到、查不到、id 不存在，三种情况行为都对。 */

const memory = (over) => ({
  id: over.id,
  kind: over.kind || "fact",
  title: over.title || "标题",
  content: over.content || "内容",
  tags: over.tags || [],
  claimedBy: over.claimedBy || "技术架构师",
  quote: over.quote || "",
  sourceRefs: over.sourceRefs || [],
  status: over.status || "active",
});

const ROOM = {
  id: "room-1",
  participants: [{ id: "p1", name: "技术架构师", sessionId: "sess-a" }],
  memories: [
    memory({ id: "m1", kind: "fact", title: "缓存用 jsonl", content: "缓存写入 jsonl 文件，不引入 Redis", tags: ["architect"] }),
    memory({ id: "m2", kind: "decision", title: "检索层不加缓存", content: "检索层暂不加缓存，先观察命中率", quote: "检索层别加缓存" }),
  ],
};

/** 抓取注册的 definition。 */
function makeCtx(defs) {
  return {
    get(name) {
      if (name === "tools") return { register: (definition) => defs.push(definition) };
      return null;
    },
  };
}

const execOf = (sessionId) => ({ agent: { session: { id: sessionId } } });

test("三个记忆工具都能注册上", () => {
  const defs = [];
  const result = registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  assert.deepEqual(result.registered.sort(), ["muse_memory_get", "muse_memory_get_source", "muse_memory_search"]);
  assert.equal(defs.length, 3);
});

test("记忆工具**不能**出现在全局白名单里（它们是 agent 作用域注册的）", () => {
  // v1.7.4：这 8 个工具注册在成员 agent 自己的作用域上。
  // 宿主文档：restrict 只遮全局工具，scoped 注册保持可见。
  // 若把它们写进 allow，restrict 反而会因为「scope-local name」抛错。
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  for (const definition of defs) {
    assert.ok(
      !READ_ONLY_TOOLS.includes(definition.name),
      `${definition.name} 是 scoped 工具，不该出现在全局白名单里`,
    );
  }
});

test("没有 tools 服务时安全返回，不抛", () => {
  const result = registerMemoryTools({ get: () => null }, { rooms: [ROOM] });
  assert.deepEqual(result.registered, []);
  assert.ok(result.error.includes("tools"));
  assert.deepEqual(registerMemoryTools(null, {}).registered, []);
});

test("search：能按关键词找到记忆，返回 id/标题/类型而不是全文", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, execOf("sess-a"));
  assert.ok(value.count > 0, "应该能查到");
  assert.ok(value.items.every((item) => item.id && item.title && item.kind));
  assert.ok(value.items.every((item) => item.content === undefined), "列表不返回全文");
});

test("search：查不到时返回空列表，不抛错", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "完全无关的词汇xyz" }, execOf("sess-a"));
  assert.equal(value.count, 0);
  assert.deepEqual(value.items, []);
});

test("search：query 为空直接报错", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await assert.rejects(() => search.execute({ query: "  " }, execOf("sess-a")), /query/);
});

test("get：按 id 取回完整内容", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_memory_get");
  const value = await get.execute({ id: "m2" }, execOf("sess-a"));
  assert.equal(value.id, "m2");
  assert.equal(value.kind, "decision");
  assert.ok(value.content.includes("先观察命中率"));
  assert.equal(value.by, "技术架构师");
});

test("get：id 不存在时报明确错误", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_memory_get");
  await assert.rejects(() => get.execute({ id: "nope" }, execOf("sess-a")), /没有 id 为 nope 的记忆/);
});

test("get_source：返回原话与原始消息 id", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const source = defs.find((d) => d.name === "muse_memory_get_source");
  const value = await source.execute({ id: "m2" }, execOf("sess-a"));
  assert.equal(value.quote, "检索层别加缓存");
  assert.deepEqual(value.sourceRefs, []);
  assert.equal(value.by, "技术架构师");
});

test("非成员会话：三个工具都明确拒绝", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  for (const definition of defs) {
    await assert.rejects(
      () => definition.execute({ id: "m1", query: "缓存" }, execOf("someone-else")),
      /群聊成员/,
    );
  }
});

test("没有 agent 时也明确拒绝，不会崩", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await assert.rejects(() => search.execute({ query: "缓存" }, {}), /群聊成员/);
});

test("已归档（superseded）的房间不再响应", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [{ ...ROOM, superseded: true }] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await assert.rejects(() => search.execute({ query: "缓存" }, execOf("sess-a")), /群聊成员/);
});


/* ---------------- sessionId 形态兼容（v1.6.1 实测回归） ----------------
 *
 * 真机踩到的坑：工具能调用（没被 restrict 挡掉），但用 sessionId 反查房间失败，
 * 报「这不是群聊成员的会话」。原因是宿主给的 id 与房间 participant.sessionId
 * 的**前缀形态不一定一致**。这里把三种形状都锁住。 */

test("房间存带前缀、宿主给裸 id：也能匹配上", async () => {
  const defs = [];
  const room = { id: "r", participants: [{ id: "p1", name: "A", sessionId: "session-abc" }], memories: [ROOM.memories[0]] };
  registerMemoryTools(makeCtx(defs), { rooms: [room] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, { agent: { session: { id: "abc" } } });
  assert.ok(value.count >= 0, "不应该抛「不是成员」");
});

test("房间存裸 id、宿主给带前缀：也能匹配上", async () => {
  const defs = [];
  const room = { id: "r", participants: [{ id: "p1", name: "A", sessionId: "abc" }], memories: [ROOM.memories[0]] };
  registerMemoryTools(makeCtx(defs), { rooms: [room] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, { agent: { session: { id: "session-abc" } } });
  assert.ok(value.count >= 0);
});

test("agent.id 也能当会话 id 用", async () => {
  const defs = [];
  const room = { id: "r", participants: [{ id: "p1", name: "A", sessionId: "abc" }], memories: [ROOM.memories[0]] };
  registerMemoryTools(makeCtx(defs), { rooms: [room] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, { agent: { id: "abc" } });
  assert.ok(value.count >= 0);
});

test("匹配失败时，报错里要带上「它看到了什么」，不能只说不是成员", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await assert.rejects(
    () => search.execute({ query: "缓存" }, { agent: { session: { id: "outsider" } } }),
    (error) => {
      assert.ok(error.message.includes("群聊成员"), "保留原有判断");
      assert.ok(error.message.includes("outsider"), "要报出本次会话 id：" + error.message);
      assert.ok(error.message.includes("sess-a"), "要报出房间里的成员会话：" + error.message);
      return true;
    },
  );
});


/* ---------------- rooms 是 Map 不是数组（v1.6.2 实测回归） ----------------
 *
 * 真机踩到的坑：工具能调用，但永远匹配不到成员，报错只说「不是成员会话」。
 * 根因是 store 里 rooms 是 Map<id, room>（journal.load 的返回值），
 * 而工具按数组处理 → 拿到空列表。
 * 这条测试直接锁住「Map 也能用」。 */

test("rooms 传 Map 时也能找到成员", async () => {
  const defs = [];
  const rooms = new Map([
    ["room-1", ROOM],
    ["room-2", { id: "room-2", participants: [], memories: [] }],
  ]);
  registerMemoryTools(makeCtx(defs), { rooms });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, execOf("sess-a"));
  assert.ok(value.count > 0, "Map 里的房间要能被找到");
});

test("rooms 传 Map 时，get 与 get_source 也都能用", async () => {
  const defs = [];
  const rooms = new Map([["room-1", ROOM]]);
  registerMemoryTools(makeCtx(defs), { rooms });
  const get = defs.find((d) => d.name === "muse_memory_get");
  const source = defs.find((d) => d.name === "muse_memory_get_source");
  assert.equal((await get.execute({ id: "m2" }, execOf("sess-a"))).id, "m2");
  assert.equal((await source.execute({ id: "m2" }, execOf("sess-a"))).quote, "检索层别加缓存");
});

test("匹配失败时，报错要带「房间数」，能区分数据源问题和匹配问题", async () => {
  const defs = [];
  const rooms = new Map([["room-1", ROOM]]);
  registerMemoryTools(makeCtx(defs), { rooms });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await assert.rejects(
    () => search.execute({ query: "缓存" }, execOf("outsider")),
    (error) => {
      assert.ok(error.message.includes("房间数：1"), "要报出看到的房间数：" + error.message);
      return true;
    },
  );
});

test("空 Map 也不崩，报「房间数：0」", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: new Map() });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await assert.rejects(
    () => search.execute({ query: "缓存" }, execOf("sess-a")),
    (error) => {
      assert.ok(error.message.includes("房间数：0"), error.message);
      return true;
    },
  );
});


/* ---------------- 检索覆盖面要说清楚（v1.7.1） ----------------
 *
 * 实测：模型查一次，拿到 1 条，就下结论「这个房间的决策就这些」。
 * 检索是按字面/相似度排的，换个说法结果不同——这件事必须由工具说出来，
 * 否则模型会把一次检索当成全集。 */

test("查不到时：报出房间总数，并提示换说法再查", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "完全无关词xyz" }, execOf("sess-a"));
  assert.equal(value.count, 0);
  assert.equal(value.total, 2, "要报出房间里一共几条");
  assert.ok(value.hint.includes("换个说法"), "要提示换说法：" + value.hint);
});

test("只查到少数时：明说不代表全部", async () => {
  const defs = [];
  const room = {
    id: "r",
    participants: [{ id: "p1", name: "A", sessionId: "sess-a" }],
    memories: [
      memory({ id: "k1", title: "缓存用 jsonl", content: "缓存写入 jsonl" }),
      memory({ id: "k2", title: "检索不加缓存", content: "检索层先不加" }),
      memory({ id: "k3", title: "单机部署", content: "限定单实例" }),
    ],
  };
  registerMemoryTools(makeCtx(defs), { rooms: [room] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存", limit: 1 }, execOf("sess-a"));
  assert.equal(value.count, 1);
  assert.equal(value.total, 3);
  assert.ok(value.hint.includes("不代表全部"), value.hint);
});

test("房间里一条记忆都没有时：明确说没有，而不是让人反复重查", async () => {
  const defs = [];
  const room = { id: "r", participants: [{ id: "p1", name: "A", sessionId: "sess-a" }], memories: [] };
  registerMemoryTools(makeCtx(defs), { rooms: [room] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, execOf("sess-a"));
  assert.equal(value.count, 0);
  assert.equal(value.total, 0);
  assert.ok(value.hint.includes("还没有任何记忆"), value.hint);
});

test("查得比较全时不啰嗦：不给 hint", async () => {
  const defs = [];
  const room = {
    id: "r",
    participants: [{ id: "p1", name: "A", sessionId: "sess-a" }],
    memories: [
      memory({ id: "z1", title: "权限边界", content: "权限相关" }),
      memory({ id: "z2", title: "权限校验", content: "权限相关" }),
      memory({ id: "z3", title: "权限审计", content: "权限相关" }),
    ],
  };
  registerMemoryTools(makeCtx(defs), { rooms: [room] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "权限", limit: 5 }, execOf("sess-a"));
  assert.ok(value.count >= 3, "应该查到 3 条");
  assert.equal(value.hint, "", "查得全的时候不要加提示");
});


/* ---------------- 短句柄：#3 就能取到全文（v1.7.2） ----------------
 *
 * 注入摘要里给的是 `- #3 [lesson] …`，如果只能按完整 id 取，
 * 模型就得先 search 再 get——Push 与 Pull 之间没有钥匙。
 * 这里锁住三种形态：完整 id / #句柄 / 纯句柄。 */

test("get：用 #句柄 能取到全文", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_memory_get");
  const value = await get.execute({ id: "#2" }, execOf("sess-a"));
  assert.equal(value.id, "m2");
  assert.ok(value.content.includes("先观察命中率"));
});

test("get：纯句柄也能用", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_memory_get");
  const value = await get.execute({ id: "1" }, execOf("sess-a"));
  assert.equal(value.id, "m1");
});

test("get：完整 id 仍然可用（向后兼容）", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_memory_get");
  assert.equal((await get.execute({ id: "m1" }, execOf("sess-a"))).id, "m1");
});

test("get_source：也能用句柄", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const source = defs.find((d) => d.name === "muse_memory_get_source");
  const value = await source.execute({ id: "#2" }, execOf("sess-a"));
  assert.equal(value.quote, "检索层别加缓存");
});

test("search 结果带 handle，且与注入摘要的写法一致", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存" }, execOf("sess-a"));
  assert.ok(value.items.length > 0);
  for (const item of value.items) {
    assert.match(item.handle, /^\d+$/, "句柄应该就是尾号：" + item.id);
  }
  // 句柄要能直接回查
  const get = defs.find((d) => d.name === "muse_memory_get");
  const first = value.items[0];
  const back = await get.execute({ id: "#" + first.handle }, execOf("sess-a"));
  assert.equal(back.id, first.id, "search 给的句柄必须能直接取回同一条");
});

test("句柄不存在时报错，不静默返回错条目", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const get = defs.find((d) => d.name === "muse_memory_get");
  await assert.rejects(() => get.execute({ id: "#99" }, execOf("sess-a")), /没有 id 为/);
});


/* ---------------- 总数要摆出来 + 私有记忆可查（v1.7.5） ----------------
 *
 * 真机反馈（风险分析师）："total 不是拿不到，limit 不小于命中数时工具不吐那行尾巴。"
 * 它是对的——total 在结构化输出里，但 render 从来没打印过。
 * 另外：注入侧读房间+私有，工具只读房间，个人经验推得进去查不出来。 */

test("search 的渲染里始终有总数（不依赖 hint）", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "缓存", limit: 10 }, execOf("sess-a"));
  const rendered = search.output.render({}, value).map((block) => block.text).join("");
  assert.ok(rendered.includes("房间共有 2 条记忆"), "总数要在第一行：" + rendered);
  assert.ok(rendered.includes("本次匹配"), rendered);
});

test("search 查不到时也要报总数", async () => {
  const defs = [];
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM] });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "完全无关xyz" }, execOf("sess-a"));
  const rendered = search.output.render({}, value).map((block) => block.text).join("");
  assert.ok(rendered.includes("房间共有 2 条记忆"), rendered);
});

test("私有记忆也能被 search 查到（和注入侧视野一致）", async () => {
  const defs = [];
  const ROOM2 = {
    id: "room-1",
    participants: [{ id: "p1", name: "技术架构师", sessionId: "sess-a", profileId: "prof-a" }],
    memories: [memory({ id: "m1", title: "房间共享的一条", content: "共享" })],
  };
  const privateStore = {
    list(profileId) {
      return profileId === "prof-a"
        ? [memory({ id: "pv1", kind: "lesson", title: "我的私有经验", content: "私有" })]
        : [];
    },
  };
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM2], privateStore });
  const search = defs.find((d) => d.name === "muse_memory_search");
  const value = await search.execute({ query: "私有经验" }, execOf("sess-a"));
  assert.ok(value.items.some((item) => item.title.includes("私有经验")), "私有记忆要能查到");
});

test("按 member.profileId 取私有库（隔离交给 privateStore）", async () => {
  // privateStore.list(profileId) 本身按归属过滤，所以这里只验证「问的是对的人」。
  const defs = [];
  const asked = [];
  const ROOM2 = {
    id: "room-1",
    participants: [{ id: "p1", name: "技术架构师", sessionId: "sess-a", profileId: "prof-a" }],
    memories: [],
  };
  const privateStore = {
    list(profileId) {
      asked.push(profileId);
      return [];
    },
  };
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM2], privateStore });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await search.execute({ query: "任意" }, execOf("sess-a"));
  assert.deepEqual(asked, ["prof-a"], "必须用调用者自己的 profileId");
});

test("没有 profileId 的成员不会去碰私有库", async () => {
  const defs = [];
  const asked = [];
  const ROOM2 = {
    id: "room-1",
    participants: [{ id: "p1", name: "技术架构师", sessionId: "sess-a" }],
    memories: [],
  };
  const privateStore = { list(profileId) { asked.push(profileId); return []; } };
  registerMemoryTools(makeCtx(defs), { rooms: [ROOM2], privateStore });
  const search = defs.find((d) => d.name === "muse_memory_search");
  await search.execute({ query: "任意" }, execOf("sess-a"));
  assert.deepEqual(asked, [], "没有 profileId 就不该查私有库");
});
