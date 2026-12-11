# Muse Dreaming · 记忆维护解耦设计（v0.1）

> 状态：**M1 / M2 / P0 / M3 / Q 已实现（0.201.0）**；共享库、预算、单条撤销、质量夹具已齐，后续可做空闲调度和更强评测。
>
> 目标：把「维护记忆」从「完成当前讨论」里拆出来，变成独立的、可按计划运行的后台任务。
> 参考 Anthropic Claude Managed Agents 的 Dreaming：任务中只做增量写入，任务外读 transcript + memory store，产出重组后的记忆 diff。

## 0. 一句话

讨论结束时**只写原始记忆，不整理**；Dream 在一段时间后读最近的房间与记忆库，产出一份**可审阅的整理提案**（合并、替换、归档、提升、新建），人批准后才写入，且全程可追溯。

## 1. 现状与问题

现有实现：

- `room.memories[]` + `room.memoryEvents[]`，事件可重放；见 `lib/runtime/memory.js`。
- `finalize` 在结论整理时**顺手**做两件事（`lib/runtime/finalize.js:591`）：
  - 活跃 claim/lesson 超过 24 条时 `consolidate()`，同 kind + 同 tags 合并成一条 insight；
  - 超过 60 天的 claim/lesson/insight `archiveStale()` 归档。
- 私有记忆写 `private-memory.jsonl`，按 `profileId` 归属，只追加（`createPrivateStore`）。
- 检索投影把 room memories + 当前成员 private memories 合并；见 `lib/runtime/projection.js`。

问题：

1. **整理发生在任务路径里**：结论整理本来已经要调模型，再叠一层去重/归档，慢且容易漏；
2. **只有确定性同标签合并**：跨房间的重复经验、语义相同但标签不同的条目、旧结论被新结论推翻，目前没有机制处理；
3. **私有记忆只增不减**：没有跨房间的合并/归档；
4. **没有全局视角**：单房间的 `consolidate` 看不到其他房间对同一件事的沉淀；
5. **没有审阅层**：自动合并/归档一旦写错，用户很难发现。

## 2. 目标与非目标

### 目标

- 解耦：讨论/结论整理链路**不新增** Dream 调用；Dream 独立运行、失败不影响房间；
- 可审阅：先出 diff，默认不自动应用；
- 有证据：每条操作必须能回指已有记忆 id 或消息 id，拒绝模型编造；
- 可追溯：操作落进 `memoryEvents`，有 run / op id，可审计；
- 可控：单次 op 数、候选数、超时、token 预算、并发锁；
- 不动现有数据模型（M1 不改 room schema，只加 dream store）。

### 非目标（M1 不做）

- 不做实时记忆；
- 不做自动应用（先审阅）；
- 不做跨 profile 的私有记忆共享；
- 不做全局共享记忆库（M3 再评估）；
- 不改检索排序/embedding。

## 3. 总体架构

```
 [手动按钮] [可选定时器]
        │
        ▼
 POST /muse-chat/api/dreams  ──►  DreamRunner（后台，单飞锁）
                                   │
                    ┌──────────────┼──────────────┐
                    ▼              ▼              ▼
              读房间快照      读 private store   读上一轮 dream
              (memories)     (当前 profile)     (lastRunAt)
                    │
                    ▼
              候选分组/裁剪（确定性）
                    │
                    ▼
              LLM 产出 JSON diff（不写库）
                    │
                    ▼
              校验（id/scope/kind/证据/预算）
                    │
                    ▼
              DreamRun(status=review) ──► 记忆抽屉「整理建议」
                    │
           ┌────────┴────────┐
           ▼                 ▼
        Apply              Reject
           │                 │
           ▼                 ▼
   memoryEvents/private   只记 run 状态
   store 变更 + 审计
```

关键点：Dream 只**读**房间，先写一份 **DreamRun**；真正修改记忆只发生在 Apply 阶段。

## 4. 数据模型

新增文件：`$MUSE_CHAT_DIR/dreams.jsonl`（默认 `~/.dsh/muse-chat-rooms/dreams.jsonl`），每行一个 run，只追加；内存里保留最近 N 个。

### DreamRun

```ts
{
  id: "dream-<ts>-<rand>",
  at: string,
  status: "running" | "review" | "applied" | "rejected" | "failed" | "stale",
  scope: "room" | "profile" | "workspace",   // M1 用 room/profile
  roomIds: string[],
  profileIds: string[],
  model: { provider: string, model: string },
  baseVersion: { [roomId: string]: string, private?: string },
  input: { rooms: number, memories: number, candidates: number, chars: number },
  usage: { promptTokens?: number, completionTokens?: number, ms: number },
  ops: DreamOp[],
  error?: string,
  appliedAt?: string,
  appliedOps?: string[],
  rejectedAt?: string
}
```

### DreamOp

```ts
{
  id: "op-<run>-<n>",
  kind: "merge" | "supersede" | "archive" | "promote" | "create",
  status: "pending" | "applied" | "rejected" | "stale",
  reason: string,                 // 给用户看的一句话
  evidence: Array<{ roomId?: string, memoryId?: string, messageId?: string }>,
  targetIds: string[],            // 被操作的已有记忆
  before: MemoryItem[],           // 快照（用于审阅 + 回滚）
  after?: MemoryItem,             // merge/create 产生的新条目
  owner?: string                  // promote/private 用 profileId
}
```

### 版本哈希

- 每个 room 对**活跃记忆**算一个稳定 hash：`id|status|updatedAt|content` 排序后 sha256；
- 私有库同理，按 profile；
- Dream 开始时记录 `baseVersion`；Apply 前重新计算，不一致就把该 run 标 `stale`，要求重跑，**绝不部分应用**。

## 5. 候选选择与提示词

### 5.1 确定性候选

M1 候选来源：

- 当前 room 的 `active` / `disputed` 记忆；
- 当前 profile 的 private 记忆；
- 排除 `archived` / `superseded` / `rejected`。

分组键（用于压缩输入）：

1. `positionId`（同一方案的多个 claim）；
2. `issueId`；
3. `kind + tags`；
4. 归一化标题（去空白/标点）完全相同的条目；
5. 同一 `constraintKey`（数字管同一个 subject）。

每组先做确定性去重提示：完全相同的 title/content 只保留一条代表；其余作为“候选重复”送模型判断。

上限：`MAX_CANDIDATES = 300`，`MAX_OPS = 20`，单条 content 截断 300 字，总输入预算约 24k tokens。超出时按「有冲突 > 近期更新 > 未合并过」排序裁剪。

### 5.2 输入给模型什么

M1 **不送完整 transcript**，只送：

- 候选记忆：id、kind、scope、title、content(≤300)、tags、状态、日期、issueId/positionId/claimedBy、约束槽、sourceRefs 数量；
- 每个房间一行摘要：房间名、topic、participants、最近结论一句；
- 每条候选的来源消息 id 列表（用于让模型写 evidence）。

M2 可加「证据片段」：按 sourceRefs 取最多 20 条原话，截断 300 字，只用于核对，不要求模型读全量。

### 5.3 提示词规则（硬约束）

- 只能操作输入里出现的 id；不得编造；
- 默认 `keep`，宁可少合并；
- merge 仅限语义上同一件事（同方案/同标签/同议题）；`decision`、`fact`、`open` 不参与 merge；
- supersede 仅当有更新的证据/结论；必须写 `byId` + evidence；
- archive 仅限低价值/重复的 claim/lesson/insight，不能归档 decision/fact；
- promote 仅限跨房间稳定、对某个 profile 有长期价值的 lesson/claim；
- 私有记忆只在 `scope=profile` 的 run 里出现，禁止出现在 workspace/room run；
- 输出仅 JSON，禁止 Markdown。

### 5.4 输出

```json
{
  "summary": "一句话说明这次整理做了什么",
  "ops": [
    { "kind": "merge", "targetIds": ["mem-a","mem-b"], "after": { "title": "...", "content": "...", "tags": ["..."] }, "reason": "...", "evidence": [{"roomId":"...","memoryId":"mem-a"}] },
    { "kind": "supersede", "targetIds": ["mem-c"], "byId": "mem-d", "reason": "...", "evidence": [{"memoryId":"mem-d"}] },
    { "kind": "archive", "targetIds": ["mem-e"], "reason": "..." },
    { "kind": "promote", "targetIds": ["mem-f"], "owner": "profile-xxx", "reason": "..." },
    { "kind": "create", "after": { "kind":"insight", "title":"...", "content":"..." }, "reason": "...", "evidence": [{"memoryId":"mem-g"}] }
  ]
}
```

## 6. 校验与落地

### 6.1 校验（不通过 → 整条 op 拒掉，不写库）

- id 必须存在于本次快照、状态合法；
- op kind 与 scope 匹配（promote 只在 profile/workspace；private 不可跨 owner）；
- merge 的 kind 只能是 claim/lesson/insight；
- 不能操作 decision/fact/open（除非 supersede 且有 evidence）；
- evidence 必须非空且 id 能在快照里找到；
- after 的 title/content/tags 长度受限；tags 只允许小写；
- 单 run op 数、总目标数、token 上限；
- 版本 hash 一致；
- 同一目标不能被两个 op 同时改。

### 6.2 Apply

新增 `lib/runtime/dream.js`（M1）：

- `createDreams({ store, privateStore })`；
- `run({ scope, roomIds, profileId })`：异步、单飞锁、超时、记录 usage；
- `list({ roomId })` / `get(id)`；
- `apply(runId, opIds)`：
  - 校验版本；
  - 按 op 顺序写：
    - merge：创建 insight（`createdBy: "dream"`，`consolidates: ids`），原条目标 `superseded` + `supersededBy`，事件 `memory/consolidated`；
    - supersede：目标 `superseded` + `supersededBy`，事件 `memory/superseded`；
    - archive：`status=archived`，事件 `memory/archived`；
    - promote：复制到 private store（新 id `mem-private-...`），房间侧写 `promotedToPrivate` + 事件 `memory/promoted`；
    - create：新增 insight/lesson，事件 `memory/dream-created`；
  - 每个 op 写 `memory/dream-applied`（带 runId/opId/reason/evidence）；
  - `persist()` + 私有库 append；
  - 标记 run `applied`、op `applied`；
  - 幂等：已 applied 的 op 跳过。
- `reject(runId, opIds?)`：只改 op/run 状态，不动记忆。

### 6.3 回滚（M2）

- 用 `before` 快照反向恢复状态；merge 产物标记 `archived`，原条目恢复 `active`；
- promote 从私有库删除需要 `privateStore.remove`（M2 增加）；M1 不做回滚，只保证审阅。

## 7. 安全与一致性

- **单飞锁**：同一 profile 同时只允许一个 dream；第二个请求返回 409。
- **快照读**：Dream 运行期间不改 room；Apply 前重算 hash；房间在跑讨论时不允许 Apply（返回 409）。
- **私有隔离**：workspace/room run 的候选**不包含**任何 private 记忆；profile run 只包含该 profile。
- **不阻塞任务**：Dream 不在 finalize 里 await；finalize 只把 `room.dreamDirty = true`（可选）。
- **失败兜底**：所有后台调用走 `background()` / `.catch()`；失败只把 run 标 failed，不影响房间。
- **预算**：`MUSE_DREAM_MAX_CANDIDATES`、`MUSE_DREAM_MAX_OPS`、`MUSE_DREAM_TIMEOUT_MS`、`MUSE_DREAM_MODEL` 环境变量；默认走宿主默认模型。
- **隐私**：M1 不把完整 transcript 发给模型，只发记忆条目和引用 id；M2 的证据片段也截断。

## 8. UI

在现有「集体记忆」抽屉里加第三个页签：**整理建议**（与「议题 / 记忆」并列）。

- 顶部：`上次整理 · 2 小时前`、`现在整理` 按钮（按 room / 按 profile 两种范围）；
- 运行中：`整理中…`（可取消，M2）；
- run 卡片：
  - 时间、范围、模型、耗时、token；
  - `N 条建议` + `应用选中` / `全部拒绝`；
  - 每条 op：
    - 类型标签（合并 / 替换 / 归档 / 提升 / 新建）；
    - `前`：原条目标题、kind、tags、状态；
    - `后`：新 insight/条目预览；
    - `理由` + 证据（记忆 id / 消息 id，可点开）；
    - 单选/复选框；单条应用。
- 空状态：`还没有整理建议。点「现在整理」，从最近的讨论里做一次去重、合并和归档。`
- 失败：显示 `error` 和重试；不挡住记忆列表。
- 应用后 toast：`已合并 3 条、归档 2 条`，刷新房间。
- 记忆列表里：被 dream 合并/替换的条目沿用现在的划线/`superseded` 样式；新 insight 加 `由整理生成` badge。

## 9. 触发

M1（手动）：

- 记忆抽屉「现在整理」→ `POST /muse-chat/api/dreams`；
- 可选范围：当前房间 / 当前 profile（私有记忆）。

M2（计划）：

- 宿主 `setInterval` + `unref()`，默认 **关闭**；打开方式 `MUSE_DREAM_AUTO=1`，间隔 `MUSE_DREAM_INTERVAL_MS`（默认 24h）；
- 每次启动后先检查 `lastRunAt`，避免重启风暴；
- 只在「有新增记忆」时跑；空跑不调用模型；
- 未来做 Settings 开关。

注意：**不在 finalize 内同步触发**。如果希望讨论结束后自动整理，只设置 `room.dreamDirty`，由定时器或下一次打开抽屉时消费。

## 10. API

```
POST /muse-chat/api/dreams
  body: { scope: "room" | "profile", roomId?, profileId?, model? }
  202  { ok: true, run }

GET  /muse-chat/api/dreams?roomId=...&profileId=...
  200  { ok: true, runs: DreamRun[] }

GET  /muse-chat/api/dreams/:id
  200  { ok: true, run }

POST /muse-chat/api/dreams/:id/apply
  body: { ops?: string[] }          // 省略 = 全部 pending
  200  { ok: true, run, applied: number }

POST /muse-chat/api/dreams/:id/reject
  body: { ops?: string[] }
  200  { ok: true, run }
```

错误码沿用现有风格：`E_MUSE_DREAM_RUNNING`（409）、`E_MUSE_DREAM_STALE`（409）、`E_MUSE_DREAM_NO_LLM`（503）、`E_MUSE_DREAM_FAILED`（500）。

## 11. 分阶段

### M1（先做，最小闭环）

- `dream.js` + `dreams.jsonl`；
- 候选分组 + LLM diff + 校验；
- 手动 `room` / `profile` 两种范围；
- 记忆抽屉「整理建议」审阅与应用；
- 单飞锁、版本 hash、私有隔离、`background()` 兜底；
- 不自动、不回滚、不做全局共享记忆。

**迁移策略**：M1 先保留 finalize 里现有的确定性 `consolidate/archiveStale`（它不额外调模型，只做同标签合并与超期归档），避免行为回归；Dream 负责新增的语义层整理。等 Dream 稳定后（M2），用 `MUSE_DREAM_INLINE=0` 关掉 in-band 整理，把确定性合并/归档也搬进 Dream 的确定性预处理器，finalize 只负责写原始记忆和置 `dreamDirty`。

### M2

- 定时触发（默认关）；
- 回滚/撤销；
- 取消运行；
- 证据片段（transcript 截断）；
- Settings 开关。

### M3

- workspace 级 `shared-memory.jsonl`；
- 跨房间 promote/merge；
- 检索注入与投影；
- 共享记忆的审阅/权限/清理。

## 12. 测试与验收

单元测试：

- 候选分组：同 position/同 tags/同标题/冲突；
- 校验：未知 id、跨 scope、私有泄漏、decision/fact 保护、超 op 上限；
- Apply：merge/supersede/archive/promote/create 各自写对事件；幂等；
- 版本冲突 → stale，不部分写；
- LLM 失败/超时 → run failed，房间不变；
- 并发 run → 409。

集成测试（沿用 `test/rooms.test.mjs` 的假宿主）：

- 假 LLM 返回 diff → run review → apply → `room.memories` 出现 insight、原条目 superseded；
- private run 只看到该 profile 的记忆；
- 应用后检索投影能取到新 insight；
- 失败路径不产生 unhandledRejection（接 `background`）。

验收标准：

- finalize 路径没有新增 LLM 调用；
- 未 Apply 前 room 零修改；
- 所有 op 可回指来源 id；
- 私有记忆绝不跨 profile；
- Dream 失败不影响 DSH 存活；
- 单次 dream 有明确 token/时间上限。

## 13. 待定的设计选择

1. **M1 范围**：先只做「当前房间」，还是直接做「当前 profile 的所有房间 + 私有库」？
   - 我倾向：先房间 + 私有库，跨房间共享留 M3；否则需要新的 shared store，改动大。
2. **默认自动应用？** 建议 `false`，全部先审阅。
3. **输入要不要带 transcript？** M1 只带记忆条目，省 token；质量不够再加证据片段。
4. **decision/fact 的保护级别**：M1 禁止 merge/archive，只允许有证据的 supersede；是否允许 dream 修改 decision？
5. **schedule 默认值**：24h 还是只在手动触发；建议手动先行。
6. **review UI 范围**：只放记忆抽屉，还是也给任务台账加一行？建议记忆抽屉。

---

参考：
- Anthropic Claude Managed Agents Dreaming（2026-05-19）：https://claude.com/resources/articles/new-in-claude-managed-agents
- Claude Docs · Dreams：https://platform.claude.com/docs/en/managed-agents/dreams
- Letta sleep-time compute 相关报道：https://www.36kr.com/p/3469029114074503
