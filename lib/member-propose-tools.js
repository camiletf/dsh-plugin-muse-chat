/**
 * 成员侧的**提议**工具：能提，不能做。
 *
 * 成员是只读 agent（`muse-member` 预设把 write/edit 关掉了），遇到"这里得改"时
 * 只能说出来。说出来之后没有任何东西接住它——这个工具就是那个接住它的东西：
 * 把"该改什么"写成结构化的一条记录，进房间队列，等人批准。
 *
 * 它**永不**触碰工作区。唯一的副作用是 `room.proposals.push(...)`。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { addProposal, hashOf, normalizeProposal, riskOf, vetoOf, PROPOSAL_LIMITS } from "./runtime/proposals.js";

const textResult = (text) => [{ type: "text", text }];

function roomListOf(rooms) {
  if (rooms instanceof Map) return [...rooms.values()];
  return Array.isArray(rooms) ? rooms : [];
}

function sessionIdsOf(exec) {
  const agent = exec && exec.agent;
  if (!agent) return [];
  return [
    agent.session && agent.session.id,
    agent.sessionId,
    agent.id,
    agent.session && agent.session.sessionId,
  ].map((value) => String(value || "").trim()).filter(Boolean);
}

/** 解析后的绝对路径必须仍在房间工作区里，否则不认。 */
function resolveInside(cwd, relative) {
  const base = resolve(String(cwd || process.cwd()));
  const target = resolve(base, relative);
  if (target !== base && !target.startsWith(base + sep)) return null;
  return target;
}

export function registerProposeTools(ctx, { rooms = [], onChange = null } = {}) {
  const tools = (() => {
    try { return ctx && typeof ctx.get === "function" ? ctx.get("tools") : null; } catch { return null; }
  })();
  if (!tools || typeof tools.register !== "function") {
    return { registered: [], error: "拿不到 tools 服务" };
  }

  const resolveMember = (exec) => {
    const ids = sessionIdsOf(exec);
    if (ids.length === 0) return null;
    const wanted = new Set(ids);
    for (const room of roomListOf(rooms)) {
      if (!room || room.superseded) continue;
      const member = (Array.isArray(room.participants) ? room.participants : [])
        .find((item) => item && item.sessionId && wanted.has(String(item.sessionId)));
      if (member) return { room, member };
    }
    return null;
  };

  const registered = [];
  const tryRegister = (definition) => {
    try {
      tools.register(definition);
      registered.push(definition.name);
    } catch (error) {
      registered.push({ name: definition.name, error: String((error && error.message) || error) });
    }
  };

  tryRegister({
    name: "muse_propose",
    description: "提议一次动作，交给人类批准。你只能提议，不能执行——"
      + "调用它不会改动任何文件、也不会运行任何命令，只会把提议放进队列等人批。"
      + "\n\n两种 kind："
      + "\n· write：改一个文件。给 path（相对工作区）+ content（完整新内容）。"
      + "\n· exec：跑一条命令。给 executable + args[]（**数组，不是命令字符串**）。"
      + "命令必须在白名单内，且网络访问不受沙箱约束——别提议需要联网的命令。"
      + "\n\n必须写清 rationale（为什么）。一条提议只做一件事。",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["write", "exec"], description: "write 改文件；exec 跑命令。省略时按有没有 executable 判断。" },
        path: { type: "string", description: "write 用：相对工作区的文件路径。不允许绝对路径和 ..。" },
        content: { type: "string", description: "write 用：文件的**完整新内容**（不是补丁）。" },
        executable: { type: "string", description: "exec 用：可执行文件名，例如 node、git、npm。必须在白名单内。" },
        args: { type: "array", items: { type: "string" }, description: "exec 用：参数数组。不要拼 shell 字符串，不要用管道/重定向。" },
        cwd: { type: "string", description: "exec 用：相对工作区的目录，可空。" },
        rationale: { type: "string", description: "为什么改。必填——没有理由的提议会被退回。" },
        issueId: { type: "string", description: "这条提议对应的议题 id（可空）。" },
        evidence: {
          type: "array",
          items: { type: "string" },
          description: "依据：记忆 id 或消息 id，让批准的人能追溯。",
        },
      },
      required: ["rationale"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          status: { type: "string" },
          id: { type: "string" },
          risk: { type: "string" },
          reason: { type: "string" },
        },
        required: ["status"],
      },
      render: (_args, value) => textResult(
        value.status === "queued"
          ? `已提交提议 ${value.id}（风险 ${value.risk}），等待人类批准。你没有改动任何文件。`
          : (value.status === "duplicate"
            ? `这条提议已经提过了（${value.id}），不用重复提交。`
            : `提议被退回：${value.reason || "未知原因"}`),
      ),
    },
    async execute(args, exec) {
      const target = resolveMember(exec);
      if (!target) {
        return { status: "error", reason: "这条会话没有对应的房间成员" };
      }
      const { room, member } = target;
      const input = (args && typeof args === "object") ? { ...args } : {};
      if (!input.kind) input.kind = input.executable ? "exec" : "write";
      const draft = normalizeProposal(input, { member });
      const veto = vetoOf(draft);
      if (veto) {
        return { status: "vetoed", reason: veto };
      }
      const absolute = draft.kind === "exec" ? room.cwd : resolveInside(room.cwd, draft.path);
      if (!absolute) {
        return { status: "vetoed", reason: "路径不在房间工作区内" };
      }
      const isExec = draft.kind === "exec";
      const exists = isExec ? false : existsSync(absolute);
      const before = !isExec && exists ? readFileSync(absolute, "utf8") : null;
      const risk = riskOf(draft, { exists });
      // 存下"提议时文件长什么样"：批准时用它判断文件有没有被别人改过
      const added = addProposal(room, {
        ...draft,
        risk,
        absolutePath: absolute,
        beforeExists: exists,
        beforeHash: before === null ? null : hashOf(before),
      });
      if (!added.ok) {
        return { status: "vetoed", reason: added.error };
      }
      room.updatedAt = new Date().toISOString();
      if (typeof onChange === "function") {
        try { onChange(room, added.proposal); } catch (error) { /* 通知失败不影响提议入队 */ }
      }
      return {
        status: added.duplicate ? "duplicate" : "queued",
        id: added.proposal.id,
        risk: added.proposal.risk,
      };
    },
  });

  return { registered };
}

export { PROPOSAL_LIMITS };
