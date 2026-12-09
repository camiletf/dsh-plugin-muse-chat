/**
 * Muse 群聊 · Agent Profile 存储
 *
 * 定位（见 docs/specs/agent-identity-p1.md）：
 *   Profile 是**全局**身份配置，可跨 Room 复用；Session 不是 Profile 的一部分。
 *
 * 落盘：append-only JSONL，一次更新追加一行（版本号递增），加载时取每个 id 的最新行。
 * 与 rooms 同思路，不整份重写。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const DEFAULT_DIR = () => process.env.MUSE_CHAT_DIR || join(homedir(), ".dsh", "muse-chat-rooms");

/** 能力枚举（第一版只内置；自定义注册留后续）。 */
export const CAPABILITY_IDS = Object.freeze([
  "architect",
  "cost",
  "code_review",
  "testing",
  "research",
  "risk",
  "compatibility",
  "generalist",
]);

export const CAPABILITY_NAMES = Object.freeze({
  architect: "架构设计",
  cost: "成本评估",
  code_review: "代码审查",
  testing: "测试验证",
  research: "技术研究",
  risk: "风险识别",
  compatibility: "兼容性",
  generalist: "通用",
});

/** 只接受注册过的能力 ID：不允许自由文本进入路由。 */
export function isCapabilityId(value) {
  return typeof value === "string" && CAPABILITY_IDS.includes(value);
}

export function normalizeCapabilities(input) {
  const list = Array.isArray(input) ? input : [];
  const seen = new Set();
  for (const item of list) {
    const id = String(item || "").trim().toLowerCase();
    if (isCapabilityId(id)) seen.add(id);
  }
  return [...seen];
}

/** 展示名 / 身份标签 / 描述的长度上限（与房间 LIMITS 对齐，防止脏数据撑大文件）。 */
const clamp = (value, max) => String(value || "").slice(0, max);

/**
 * @param {{ dir?: string, file?: string }} [options]
 */
export function createProfileStore(options = {}) {
  const dir = options.dir || DEFAULT_DIR();
  const file = options.file || join(dir, "profiles.jsonl");

  /** @type {Map<string, object>} */
  const profiles = new Map();

  const load = () => {
    if (!existsSync(file)) return;
    const lines = readFileSync(file, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // 坏行跳过，不影响其他 profile
      }
      if (!record || record.t !== "profile" || !record.id) continue;
      const current = profiles.get(record.id);
      if (!current || (Number(record.version) || 0) >= (Number(current.version) || 0)) {
        profiles.set(record.id, { ...record.data, id: record.id, version: Number(record.version) || 1 });
      }
    }
  };

  const persist = (profile) => {
    mkdirSync(dir, { recursive: true });
    const record = {
      t: "profile",
      id: profile.id,
      version: profile.version,
      at: new Date().toISOString(),
      data: { ...profile, id: undefined, version: undefined },
    };
    // 去掉 undefined 字段，保持行紧凑
    for (const key of Object.keys(record.data)) if (record.data[key] === undefined) delete record.data[key];
    appendFileSync(file, JSON.stringify(record) + "\n");
  };

  load();

  return {
    file,

    list() {
      return [...profiles.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    },

    get(id) {
      return profiles.get(String(id || "")) || null;
    },

    /** 按名字找：惰性迁移时复用同名 profile，避免同一成员在多个房间生成重复身份。 */
    findByName(name) {
      const target = String(name || "").trim();
      if (!target) return null;
      return [...profiles.values()].find((profile) => profile.name === target) || null;
    },

    /**
     * 创建或更新。更新时 version + 1，保留 createdAt。
     * @returns {{ profile: object, created: boolean }}
     */
    upsert(input = {}) {
      const id = String(input.id || "").trim();
      const existing = id ? profiles.get(id) : null;
      const now = new Date().toISOString();

      if (existing) {
        const next = {
          ...existing,
          ...pickFields(input),
          id: existing.id,
          version: (Number(existing.version) || 1) + 1,
          createdAt: existing.createdAt || now,
          updatedAt: now,
        };
        profiles.set(next.id, next);
        persist(next);
        return { profile: next, created: false };
      }

      const created = {
        id: id || `prof-${randomUUID().slice(0, 8)}`,
        version: 1,
        ...pickFields(input),
        createdAt: now,
        updatedAt: now,
      };
      profiles.set(created.id, created);
      persist(created);
      return { profile: created, created: true };
    },
  };
}

const TEXT_LIMITS = { name: 24, role: 32, identity: 600, persona: 300, limit: 120 };

/** 只接受白名单字段：模板导入时挡住 session/凭据等脏字段。 */
function pickFields(input) {
  const out = {
    name: clamp(input.name, TEXT_LIMITS.name).trim(),
    role: clamp(input.role, TEXT_LIMITS.role).trim(),
    identity: clamp(input.identity, TEXT_LIMITS.identity).trim(),
    capabilities: normalizeCapabilities(input.capabilities),
    limits: (Array.isArray(input.limits) ? input.limits : [])
      .map((item) => clamp(item, TEXT_LIMITS.limit).trim())
      .filter(Boolean)
      .slice(0, 8),
    persona: clamp(input.persona, TEXT_LIMITS.persona).trim(),
    provider: String(input.provider || "").trim(),
    model: String(input.model || "").trim(),
  };
  return out;
}

/** 生成 Membership 里的只读快照（不含 id / version / 时间戳）。 */
export function snapshotOf(profile) {
  return {
    name: profile.name || "",
    role: profile.role || "",
    identity: profile.identity || "",
    capabilities: Array.isArray(profile.capabilities) ? [...profile.capabilities] : [],
    limits: Array.isArray(profile.limits) ? [...profile.limits] : [],
    persona: profile.persona || "",
    provider: profile.provider || "",
    model: profile.model || "",
  };
}
