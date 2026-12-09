# Muse 群聊：技术架构

> 版本：插件 0.193.0 · DSH 0.2.2-rc.5 · 2026-12

群聊不是一个独立应用，而是**一个普通会话里的第二个视图**：会话本身仍然是 DSH 的会话，
群聊只占用它的「讨论」页签和底部输入框。讨论内容**不写入会话日志**。

---

## 1. 不变量（改代码前先看这几条）

1. **不写会话事件**。早期版本往会话里 append `plugin:*` / `user/message`，导致日志格式校验失败（
   `system/message requires a protected first surface head`、`unknown to this harness and not marked ignorable`）。
   现在讨论只存在房间对象里，会话日志完全不动。
2. **房间绑会话**。`room.sessionId` 就是发起讨论的会话；一个会话同时只有一场有效讨论（旧的标
   `superseded`）。
3. **成员是真实的 DSH agent 会话**（只读预设 `muse-member`，见 §6）：有 cwd、有工具，但没有写权限。
   0.37 之前的「纯 LLM 调用 + 插件自己实现工具循环」已经删除。
4. **渲染完全在插件侧**。DSH 只提供槽位，气泡、右栏、结论卡都由 `lib/client.js` 画。

---

## 2. 组成

```
plugins/dsh-plugin-muse-chat/
├─ lib/index.js     宿主半：路由、房间生命周期、工具注册
├─ lib/client.js    浏览器半：conversation.view 注册「讨论」页签
├─ lib/runtime/     44 个运行时模块（调度、投影、记忆、提议/执行……）
├─ lib/member-*.js  成员侧只读工具（read/glob/grep、记忆、房间历史、muse_propose）
├─ lib/engine.js    纯常量（limits），与 IO 无关，便于单测
├─ lib/ui.html      旧的独立页面（保留，未在主流程使用）
├─ cordis.patch.yml 把插件与两个成员预设插进 profile
└─ test/            67 个测试文件
```

宿主半通过 `ctx.webServer` 注册 `/muse-chat/*` 路由；浏览器半通过 `ctx.slots` 挂一个 `conversation.view` 槽位。

---

## 3. 数据模型

```ts
Room {
  id: string
  sessionId: string            // 绑定的会话
  topic: string
  participants: Member[]       // 2–5
  mode: 'collaborative' | 'independent'
  depth: 'brief' | 'standard' | 'deep'   // 轮次与上限
  status: 'running' | 'done' | 'interrupted'
  messages: Message[]
  conclusion?: { consensus[], divergences[], evidence[] }
  cwd: string                  // 工作区根目录（本地镜像路径）
  remote: boolean              // 是否 SSH 远程工作区
  maxTurns: number
  turns: Turn[]                // 每轮调度记录（审计 / 续跑依据）
  createdAt / updatedAt
  superseded?: boolean
}

Member { id, name, role, provider, model, persona, passed? }

Message {
  id, memberId, name, role,   // 用户插话：memberId 'you', name '你'
  text, at
}

Turn {
  id, index,
  speakerId, speakerName,
  reason: 'round' | 'mention' | 'interject',
  status: 'queued' | 'speaking' | 'spoken' | 'passed' | 'failed',
  messageId?, toolRounds?, ms?, at, error?
}
```

持久化：`~/.dsh/muse-chat-rooms.json`（整个 Map 序列化）。启动时把 `running` 降级为
`interrupted`，并对同一 session 只保留最新一场（其余标 `superseded`），避免打开会话看到过期讨论。

---

## 4. 生命周期

```
用户点「群聊」/「讨论」页签的「新建群聊」
        │
        ▼
POST /muse-chat/api/rooms { sessionId, topic, participants, mode, depth }
        │  · 校验 topic / 人数
        │  · 解析工作区：workspaceRegistry(sessionId) → cwd；检测 .dsh-remote-meta.json → remote
        │  · 旧的 running 房间标 superseded
        │  · rename(session, "群聊 · topic")
        ▼
runRoom(room)   （异步，不阻塞 HTTP）
        │
        ├─ 远程工作区？ listWorkspaceMirrors() → { machineId, remotePath }
        │
        ├─ 调度循环（见 §5）
        │     └─ speakWithTools() → llm.stream（见 §6）
        │
        ├─ 结论：一次 JSON 抽取（共识/分歧/证据，各 ≤20 字）
        └─ status = done，持久化
```

客户端 `GroupChatView` 每 1.5s 轮询 `GET /rooms/:id`（或按会话 `by-session/:id`），
`status === 'running'` 时显示「下一位成员正在发言…」。

---

## 5. 调度器

整场讨论和「插话续跑」共用同一个循环 `runQueue(room, queue, {maxTurns})`，
区别只在**传给它的队列**。

```js
runQueue(room, queue, {maxTurns}) {
  turns = 0
  while (queue.length && turns < maxTurns) {
    item   = queue.shift()
    member = item.member
    if (item.round > 0 && member.passed) continue   // pass 过的人后续轮跳过
    turns += 1
    speakOnce(member)                                // 记一条 Turn
    // 发言后扫 @：被提到的人补进队尾（reason 'mention'）
    for (m of participants) if (speech.includes('@' + m.name)) queue.push({member: m})
  }
}
```

两种队列：

| 入口 | 队列 | 预算 |
|---|---|---|
| 新建讨论 `runRoom` | 一轮一轮排：每轮全员，直到自然收尾或预算用尽 | 见下表 `DEPTH_PLAN` |
| 插话 `runAfterInterject` | **只排队被 @ 的人**；没人被 @ 时只排最后发言的人 | `max(2, 队列长度)` + 3 分钟墙钟 |

`DEPTH_PLAN`（0.24 起）：

| depth | 最多轮数 | 单场发言上限 | 墙钟上限 |
|---|---|---|---|
| brief | 2 | 6 | 4 分钟 |
| standard | 3 | 12 | 8 分钟 |
| deep | 5 | 20 | 15 分钟 |

**自然收尾**：某一轮没人发言（全员 pass），或这一轮发言人数不到一半，就停止追加轮次——
不再“填满轮数才结束”。

**防无限**（三道闸）：

1. 单场：`maxTurns`（6/12/20）；
2. 单房间：`ROOM_TURN_BUDGET = 80`，跨多次插话累计，超了插话直接 409；
3. 时间：单场墙钟（4/8/15 分钟）+ 单次模型调用 180 秒超时（AbortController）。

> 插话不再重跑全场（0.23）。之前 `interject` 直接复用 `runRoom`，导致所有成员把
> 整场再演一遍——这是体感最差的一处，现在只让被点名的人接一句。

要点：

- **队列**而不是固定数组——这是「@ 完就停」bug 的修复点（0.22.1）。
- 不再用「@ 覆盖本轮发言人」的写法：那会让被 @ 的人抢掉本该轮到的成员（0.23.1 移除），
  现在只做「入队追加」。
- `[pass]`：成员回 `[pass]` 时不落消息，只标记 `passed`；后续轮次跳过，但被 @ 时强制恢复。
- `maxTurns` 防互相 @ 死循环。
- `independent` 模式目前仍走同一队列（后续可改为并发一次性回答）。

---

## 5.5 群聊风格（0.39）

| style | 开场队列 | 提示词 | 正文长度 |
|---|---|---|---|
| `chat`（默认） | **每位成员各说一次** | 说你知道的、补充别人没提的侧面、不抬杠 | ≤110 字 |
| `review` | 主张者开场 + 一位对手接一次 | 必须挑具体问题，禁止「同意 X，不过…」 | ≤160 字 |

两种风格之后都交给 @点名驱动。`chat` 的 `stopReason` 常见是 `quiet`（没人被点名）；
`review` 常见是 `budget`（互相点名达到上限）。

## 5.6 任务对象与续跑（0.53）

每轮发言除了 `turns` 还会写一条 `tasks`：

```jsonc
{ "id":"…-k3", "turnId":"…-t3", "memberId":"p1", "memberName":"主张者",
  "reason":"opening|followup|chime|mention|interject",
  "status":"running|done|failed|skipped|interrupted|queued",
  "startedAt":"…", "endedAt":"…", "resultId":"…-m7", "ms":12800 }
```

- 插件重启时，`running` 任务被标为 `interrupted`，房间 `stopReason` 置为 `interrupted`；
- 界面出现「上次讨论被中断，还有 N 个任务没跑完 [继续]」；
- `POST /muse-chat/api/rooms/:id/resume` 只重跑这些任务（复用原任务记录，不新开），跑完重新出结论。

## 6. 成员执行器：真实 Agent 会话（0.37 起唯一形态）

每个成员懒创建一条自己的 DSH 会话，跑一轮完整 agent turn：

```js
const session = await controller.create({ cwd: room.cwd, agentPreset: "muse-member" });
const agent = await controller.resolveAgent(session.sessionId);
await agent.followup({ id: session.sessionId, role: "user", content: [{ type: "text", text: prompt }], source: { kind: "user" } });
// 等到该会话出现 turn/end，取最后一条 assistant/message 作为发言
```

- **工具、上下文、权限全部继承该会话**，插件不再自己实现工具循环；
- 一轮结束的标志是 `turn/end`（工具中途的 `assistant/message` 不算完成）；
- 发言 = 该轮最后的 assistant 正文，超过 800 字截断；
- 讨论结束后调用 `workspaceRegistry.archiveSession` 归档成员会话，侧栏不堆积。

曾经的「轻量模式」（插件自己调 `llm.stream` + 三个只读工具）在 0.37 删除：
它读不了大目录、上下文靠塞、和 agent 模式能力差一个量级，保留只会让人分不清。

## 7. 只读预设 `muse-member`

定义在 `cordis.patch.yml`，成员会话统一用它：

| 插件 | 配置 | 效果 |
|---|---|---|
| `dsh-tool-fs` | `read: false, readImage: false, write: false, edit: false, applyPatch: false` | 不提供写/改；read 交给插件注册的全局 read（能写进 allow 清单） |
| `dsh-tool-fs-search` | `sampleOverCapGlobResults: false` | glob / grep |
| `dsh-tool-working-directory` | — | 相对路径解析 |
| `dsh-persona` | 群聊口吻 | 说话风格 |
| `member-restrict`（本包） | `allow` 白名单 | 兜底收口：全局工具只留只读的；**必须排在最后**，否则远端读工具还没注册就被收口 |

**不包含** bash / pwsh / 写文件 / PTC，所以成员能读代码、能 grep，但改不了工作区。
预设不存在时会退回默认预设，并把原因记在 `room.presetWarning`。

## 7.5 会话与工作区

- `room.cwd` 取会话所属工作区路径（`workspaceRegistry`），远程工作区也可用——
  成员会话继承该会话的工作区绑定，不需要插件自己做 SFTP 读取；
- 远程读写走宿主的 `dshRemote` 服务（`listWorkspaceMirrors` / `readFile` / `writeFileExclusive`）。
  拿不到写入能力时导出明确返回 `REMOTE_WRITE_UNAVAILABLE`，绝不偷偷写本地镜像。

## 8. 渲染层（浏览器半）

| 槽位 | 注册内容 | 作用 |
|---|---|---|
| `conversation.view` | `GroupChatView`，id `muse-chat`，label `讨论` | 讨论页签：话题头、气泡流、右栏、结论卡、输入框、空状态入口 |

输入框在「讨论」页签内部，不再接管宿主 composer；空白会话首页的「群聊」入口也已移除，
建房入口在页签内与 ⋯ 菜单。`roomSessions` 只用来标记哪些会话已有房间。

渲染只用主题 token（`--dsw-*` 派生的 `T.*`），没有自造样式表，跟随主题切换。

---

## 9. 历史：从「插件自己调 llm」到「成员 = 真 agent 会话」

0.37 之前是轻量模式：插件自己调 `llm.stream`，再实现一套只读工具循环。代价是读不了大目录、
上下文只能硬塞、能力和 agent 差一个量级。现在成员一律是真实 agent 会话（§6），
只读由预设 + allow 白名单强制（§7）。早期「不弄脏会话日志」的理由，
在成员会话独立、可归档之后已经不成立。

## 10. 已知限制

- 成员无写权限、无 shell、无测试执行；只能读。
- `independent` 模式未实现并发，仍串行。
- `turns` 只做记录；续跑看 `tasks`（0.53）：进程重启后 `interrupted` 任务可由「继续」重跑。
- 结论卡始终生成（一次额外调用），不想要可以跳过。
- 轮询而非 SSE，1.5s 延迟。
- `cordis.patch.yml` 现在注册 `preset-muse-member`（只读）与 `preset-muse-executor`（执行者）；旧的 `preset-muse-discussion` 已删除。

## 11. 分层（0.57.0 起）

旧的单文件 runtime 已拆成 `lib/runtime/*`，`lib/index.js` 只保留路由与生命周期：

```
index.js     路由 / 生命周期 / 把工作交给 scheduler
 ├ store      房间对象、按会话取最新；落盘交给 journal
 ├ journal    每房间一个 jsonl，只追加增量（P3）
 ├ turns      消息 / 轮次 / 任务账本
 ├ bridge     DSH 唯一接口：成员会话、agent 一轮、工具活动、归档
 ├ projection 上下文投影（唯一允许拼上下文的地方）
 ├ prompts    提示词（纯字符串）
 ├ scheduler  选人 / 预算 / 停止 / 恢复（唯一改 room.status）
 ├ finalize   结论整理 + 校验 + 记忆提取
 ├ memory / positions / beliefs / issues  集体记忆、议题、立场与冲突
 ├ proposals / executor / exec            成员提议 → 批准 → 执行
 └ workspace  引用读原文（本地 / SSH）
```

模块清单见 [`README.md`](../README.md) 的「结构」；改代码前先看本文 §1 的不变量。
规则：依赖只能从上往下；`prompts` 不知道房间，`projection` 不知道模型，`scheduler` 不直接碰 `sessionController`。
