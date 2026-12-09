import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProfileStore, CAPABILITY_IDS, normalizeCapabilities, snapshotOf } from "../lib/runtime/profiles.js";
import {
  roleCapabilities,
  ensureMembership,
  ensureRoomIdentities,
  capabilitiesOf,
  markDirty,
  markClean,
} from "../lib/runtime/identity.js";

const withStore = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-prof-"));
  const store = createProfileStore({ dir });
  try {
    fn(store, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/* ---------------- Profile 存储 ---------------- */

test("Profile 创建从 v1 开始，更新时版本递增且保留 createdAt", () => {
  withStore((store) => {
    const { profile, created } = store.upsert({
      name: "主张者",
      role: "技术负责人",
      identity: "擅长整体架构",
      capabilities: ["architect", "cost"],
      persona: "直接给判断",
      provider: "gateway",
      model: "m1",
    });
    assert.equal(created, true);
    assert.equal(profile.version, 1);

    const { profile: v2 } = store.upsert({ id: profile.id, persona: "谨慎分析" });
    assert.equal(v2.version, 2);
    assert.equal(v2.persona, "谨慎分析");
    assert.equal(v2.createdAt, profile.createdAt, "createdAt 不能被更新覆盖");
    assert.equal(store.get(profile.id).version, 2, "内存里也是最新版");
  });
});

test("Profile 只接受白名单字段：session / 凭据 / 未知字段都进不来", () => {
  withStore((store) => {
    const { profile } = store.upsert({
      name: "A",
      sessionId: "session-should-not-survive",
      apiKey: "sk-secret",
      modelApplied: "whatever",
      capabilities: ["architect"],
    });
    assert.ok(!("sessionId" in profile));
    assert.ok(!("apiKey" in profile));
    assert.ok(!("modelApplied" in profile));
  });
});

test("同名 Profile 可被复用；不同名各自独立", () => {
  withStore((store) => {
    const a = store.upsert({ name: "主张者" }).profile;
    assert.equal(store.findByName("主张者").id, a.id);
    const b = store.upsert({ name: "反驳者" }).profile;
    assert.notEqual(a.id, b.id);
    assert.equal(store.list().length, 2);
  });
});

test("能力只认注册过的 ID，自由文本被丢弃", () => {
  assert.deepEqual(normalizeCapabilities(["architect", "架构设计", "cost", "architect", ""]), [
    "architect",
    "cost",
  ]);
  assert.ok(!normalizeCapabilities(["随便写的"]).length);
  assert.ok(CAPABILITY_IDS.includes("testing"));
  assert.ok(CAPABILITY_IDS.includes("code_review"));
});

test("快照不含 id / version / 时间戳", () => {
  const snap = snapshotOf({
    id: "prof-1",
    version: 3,
    name: "A",
    role: "B",
    identity: "C",
    capabilities: ["risk"],
    limits: ["不改文件"],
    persona: "D",
    provider: "p",
    model: "m",
    createdAt: "x",
    updatedAt: "y",
  });
  assert.deepEqual(Object.keys(snap).sort(), [
    "capabilities",
    "identity",
    "limits",
    "model",
    "name",
    "persona",
    "provider",
    "role",
  ]);
});

/* ---------------- 迁移 ---------------- */

const LEGACY = () => ({
  id: "p1",
  name: "主张者",
  role: "技术负责人",
  persona: "直接给判断",
  provider: "gateway",
  model: "m1",
});

test("老 participant 迁移成 Membership：profileId / 快照 / 会话归属", () => {
  withStore((store) => {
    const member = LEGACY();
    const before = JSON.stringify(member);
    const out = ensureMembership(member, store);
    assert.notEqual(JSON.stringify(out), before, "应该发生了迁移");

    assert.ok(out.profileId.startsWith("prof-"));
    assert.equal(out.profileVersion, 1);
    assert.equal(out.snapshot.name, "主张者");
    assert.equal(out.snapshot.persona, "直接给判断");
    // 「技术负责人」不在映射表里 → 只能落到 generalist。
    // 这正是为什么要引入显式 capabilities：role 字符串靠不住。
    assert.deepEqual(out.snapshot.capabilities, ["generalist"]);
    assert.deepEqual(out.snapshot.limits, []);
    assert.equal(out.session.state, "none");
    assert.equal(out.session.syncState, "clean");

    // 老字段保留（第 1 步行为不变）
    assert.equal(out.name, "主张者");
    assert.equal(out.role, "技术负责人");
  });
});

test("迁移幂等：已有快照的不会被再次改写，也不会重复建 Profile", () => {
  withStore((store) => {
    const member = LEGACY();
    ensureMembership(member, store);
    const first = JSON.stringify(member);
    const count = store.list().length;

    ensureMembership(member, store);
    assert.equal(JSON.stringify(member), first, "第二次不应变化");
    assert.equal(store.list().length, count, "不应重复建 Profile");
  });
});

test("同名同配置跨房间复用；同名不同配置视为另一个人", () => {
  withStore((store) => {
    const roomA = { participants: [LEGACY()] };
    const roomB = { participants: [LEGACY()] }; // 完全相同的配置
    ensureRoomIdentities(roomA, store);
    ensureRoomIdentities(roomB, store);

    assert.equal(store.list().length, 1, "同名同配置只应有一个 Profile");
    assert.equal(roomA.participants[0].profileId, roomB.participants[0].profileId);

    // 改了 persona：应新建一个，不能静默沿用旧的那份
    const roomC = { participants: [{ ...LEGACY(), persona: "另一个房间的版本" }] };
    ensureRoomIdentities(roomC, store);
    assert.equal(store.list().length, 2);
    assert.notEqual(roomC.participants[0].profileId, roomA.participants[0].profileId);
    assert.equal(roomC.participants[0].snapshot.persona, "另一个房间的版本");
  });
});

test("已有的 sessionId 迁到 session 里，并标成 ready", () => {
  withStore((store) => {
    const member = { ...LEGACY(), sessionId: "session-abc", modelApplied: "gateway/m1@session-abc" };
    ensureMembership(member, store);
    assert.equal(member.session.sessionId, "session-abc");
    assert.equal(member.session.state, "ready");
    assert.equal(member.session.modelApplied, "gateway/m1@session-abc");
  });
});

/* ---------------- 能力读法 ---------------- */

test("能力读取：显式声明优先，其次 role 推导，最后 generalist", () => {
  const declared = { snapshot: { capabilities: ["risk", "cost"], role: "技术负责人" } };
  assert.deepEqual(capabilitiesOf(declared), ["risk", "cost"]);

  const derived = { snapshot: { capabilities: [], role: "架构" } };
  assert.deepEqual(capabilitiesOf(derived), ["architect"]);

  const nothing = { snapshot: { capabilities: [], role: "门外汉" } };
  assert.deepEqual(capabilitiesOf(nothing), ["generalist"]);
});

test("role 推导：一个 role 可命中多个能力，顺序按映射表", () => {
  assert.deepEqual(roleCapabilities("架构与成本"), ["architect", "cost"]);
  assert.deepEqual(roleCapabilities("验收"), ["testing"]);
  assert.deepEqual(roleCapabilities(""), ["generalist"]);
});

/* ---------------- dirty ---------------- */

test("dirty 标记与清除：会话存在才标，重建后回 clean", () => {
  const member = { session: { state: "ready", syncState: "clean" } };
  markDirty(member, "persona-changed");
  assert.equal(member.session.syncState, "dirty");
  assert.equal(member.session.dirtyReason, "persona-changed");
  assert.ok(member.session.dirtyAt);

  markClean(member);
  assert.equal(member.session.syncState, "clean");
  assert.ok(!("dirtyReason" in member.session));
  assert.ok(!("dirtyAt" in member.session));

  // 没有会话就没必要标
  const noSession = { session: { state: "none", syncState: "clean" } };
  markDirty(noSession, "x");
  assert.equal(noSession.session.syncState, "clean");
});

/* ---------------- v1.4：复用已有 Agent Profile ---------------- */

test("显式给 profileId 时沿用那个长期身份，不按名字新建", () => {
  withStore((store) => {
    const { profile: existing } = store.upsert({
      name: "技术架构师",
      role: "架构",
      identity: "擅长系统架构",
      capabilities: ["architect"],
      persona: "直接给判断",
      provider: "gateway",
      model: "m1",
    });
    const before = store.list().length;

    // 本场分工换成「反驳」，但身份还是那一个
    const member = ensureMembership(
      { name: "技术架构师", role: "反驳", profileId: existing.id, provider: "gateway", model: "m2" },
      store,
    );

    assert.equal(member.profileId, existing.id, "必须复用同一个身份");
    assert.equal(store.list().length, before, "不该因此多出一个 Profile");
    assert.equal(member.role, "反驳", "本场分工记在成员上");
    assert.equal(member.snapshot.capabilities[0], "architect", "长期身份的能力不受本场分工影响");
    assert.equal(member.snapshot.persona, "直接给判断", "长期人设不被覆盖");
  });
});

test("profileId 指向不存在的身份时，退回按名字匹配，不炸", () => {
  withStore((store) => {
    assert.doesNotThrow(() => ensureMembership(
      { name: "新人", role: "主张", profileId: "prof-does-not-exist" },
      store,
    ));
  });
});

test("本场职责指引记在成员上，不写进 Profile", () => {
  withStore((store) => {
    const { profile } = store.upsert({ name: "验证工程师", role: "验收", capabilities: ["testing"] });
    const member = ensureMembership(
      { name: "验证工程师", role: "验收", profileId: profile.id, duty: "只问能不能验证、怎么验收" },
      store,
    );
    assert.equal(member.duty, "只问能不能验证、怎么验收", "职责在成员上");
    assert.equal(store.get(profile.id).duty, undefined, "Profile 不该被写进 duty");
  });
});

test("本场分工不同不该拆出第二个身份（同名 → 复用）", () => {
  withStore((store) => {
    const first = ensureMembership({ name: "风险分析师", role: "风险", capabilities: ["risk"] }, store);
    const before = store.list().length;

    // 下一次进房间当「验收」——分工变了，但人还是同一个人
    const second = ensureMembership({ name: "风险分析师", role: "验收" }, store);

    assert.equal(second.profileId, first.profileId, "必须复用同一个身份");
    assert.equal(store.list().length, before, "不该多出一个 Profile");
    assert.equal(second.role, "验收", "本场分工记在成员上");
    assert.equal(second.snapshot.capabilities[0], "risk", "长期能力不因分工改变");
  });
});

test("没声明的 provider/model 不参与身份判定（房间级覆盖不该另起身份）", () => {
  withStore((store) => {
    const first = ensureMembership({ name: "架构师", role: "架构", provider: "gateway", model: "m1" }, store);
    const before = store.list().length;
    // 这次在本房间覆盖模型，但没传 provider/model 到身份层
    const second = ensureMembership({ name: "架构师", role: "架构" }, store);
    assert.equal(second.profileId, first.profileId);
    assert.equal(store.list().length, before);
  });
});

test("同名的不同人（身份描述不同）仍然分开建", () => {
  withStore((store) => {
    const a = ensureMembership({ name: "评审员", role: "评审", identity: "偏保守" }, store);
    const b = ensureMembership({ name: "评审员", role: "评审", identity: "偏激进" }, store);
    assert.notEqual(a.profileId, b.profileId, "身份描述不同就该是两个身份");
  });
});
