# CHANGELOG

> 只记录对使用者有影响的变化。逐项与 Muse 的对照见 [`docs/muse-comparison.md`](docs/muse-comparison.md)。

## 0.201.0 — Dreaming Q：预算 / profile 证据 / 单条撤销 / 评估夹具

### 预算

- `dream-settings.json` 新增 `dailyBudgetTokens`（默认 200k，可设不限/100k/500k/2M）与 `spentTokens/spentDay`。
- 自动整理启动前检查当日预算，超了直接跳过并 warn；手动整理不受限。
- 记录每次 run 的 input/output/total tokens；UI 显示耗时 + tokens，以及「今日已用 / 预算」。
- `POST /muse-chat/api/dream-settings` 支持 `dailyBudgetTokens`。

### profile 证据

- 私有记忆的 `sourceRefs` 会回到原房间取最多 2 条原话片段（每条 300 字），只给被引用的消息，不把整段 room 记忆带进 profile prompt。

### 单条撤销

- `POST /dreams/:id/rollback` 支持 `{ ops: [id] }`，只回滚选中的已应用建议；其余保持 applied，全部回滚后 run 才变 rolledback。
- UI 每个已应用 op 增加「撤销这条」。

### 质量夹具

- 新增 `test/dream-eval.test.mjs`：重复主张合并、冲突替换、无操作、编造 id、decision/fact 非法合并五类回归。

### 验证

- `node --test test/*.test.mjs`：1139 条，1132 通过，0 失败，7 跳过。
- 新增 `test/dream-q.test.mjs`：预算、usage 记账、profile 证据、单条撤销。
- README 增加三张界面预览（`docs/screenshots/overview.png`、`dreaming.png`、`shared.png`），`check-release` 会校验存在并被引用。

## 0.200.0 — Dreaming M3：共享记忆

### 共享库

- 新增 `shared-memory.jsonl` + `createSharedStore`：工作区级 append-only 记忆库，所有房间可召回。
- room dream 的 `promote` 现在支持 `owner: "shared"`：把跨房间有用的 lesson/claim 提升到共享库；撤销时删除共享副本。
- 新增 `scope: "shared"` 的 Dream：单独整理共享库（merge / supersede / archive / create），同样走 review、版本 hash、cancel、rollback。
- 投影层把 shared 记忆并入成员上下文，所有房间都能检索到；`GET /muse-chat/api/shared-memory` 可列出共享库。

### UI / API

- 「整理」页签增加「共享」范围：显示共享库摘要、整理共享记忆、共享 run。
- promote op 显示 `→ 共享` / `→ profile` 目标。
- `GET /muse-chat/api/dreams?scope=shared` 只返回共享 run；`POST /dreams` 接受 `scope: "shared"`。

### 验证

- `node --test test/*.test.mjs`：1128 条，1121 通过，0 失败，7 跳过。
- 新增 `test/shared-memory.test.mjs`：shared store 重放、promote/rollback、shared dream merge/rollback、投影召回。

## 0.199.0 — Dreaming P0：收件箱、生命周期、评审安全

### 可见性

- 「集体记忆」按钮显示待审阅徽章；房间轮询响应带 `dreamPending`，自动 run 完成后徽章会自动刷新。
- 「整理」页签增加「本房间 / 全部」范围切换；全部范围可看到其他房间的 auto run。
- run 卡显示 `trigger`（自动/手动）和房间名；新增筛选：待审阅 / 已应用 / 已拒绝·撤销 / 失败 / 全部，默认只看待审阅。

### 生命周期

- 启动时把遗留 `running` run 标为 `interrupted`，不再假装还在跑；失败/中断/过期/取消的 run 可以「重试」。
- `dreams.jsonl` 保留最近 200 个 run，旧记录自动压缩，避免无限增长。
- 修改自动整理设置后立即 `wake()` 调度器，不用等 30 分钟。

### 评审安全

- 整理建议**默认不勾选**，必须逐条选择；含 archive/supersede/promote 的应用会二次确认。
- op 显示 before 的 kind/正文摘要、after 正文、证据 id，而不是只显示标题。
- 所有 run 都带触发方式与房间名，便于审计“这次是谁发起的”。

### 验证

- `node --test test/*.test.mjs`：1123 条，1116 通过，0 失败，7 跳过。
- 新增 `test/dream-lifecycle.test.mjs`：启动恢复、pendingCount、trigger/roomName、200 条保留策略。

## 0.198.0 — Dreaming M2：定时 / 取消 / 撤销 / 设置

### 调度

- 新增 `dream-settings.json` + `GET/POST /muse-chat/api/dream-settings`：`auto`（默认关）+ `intervalMs`（1h/6h/24h/7d）。
- 新增 `createDreamScheduler`：每 30 分钟检查一次；到期后为「有新记忆且版本变了」的房间起步 review run（单次最多 3 个），只生成建议，不自动应用。
- 定时器 `unref()` + dispose 清理；失败只 warn，不拖宿主。

### 取消 / 撤销

- `POST /dreams/:id/cancel`：AbortSignal 真正中止模型调用；状态 `cancelled`，不写记忆。
- `POST /dreams/:id/rollback`：只对已应用的 run；按 before 快照反向恢复目标，删除 merge/create/promote 产生的新条目；状态 `rolledback`。
- 私有库新增 `removed` 记录与 `update(..., { replace: true })`，撤销后重放可恢复。
- 应用/撤销都做版本 hash 校验；应用后记忆又变了会返回 `stale`，不覆盖。

### 证据片段

- room dream 的每一条候选记忆会带最多 2 条 `sourceRefs` 原话片段（每条 300 字），只用于核对；profile dream 不读房间 transcript。

### 迁移开关

- `MUSE_DREAM_INLINE=0` 时关闭 finalize 里的确定性 consolidate/archive，交给 Dream 处理；默认仍开启以保持旧行为。

### UI

- 「整理」页签增加：自动整理开关、间隔选择、取消运行、撤销已应用的整理。
- 状态新增 `cancelled` / `rolledback`。

### 验证

- `node --test test/*.test.mjs`：1118 条，1111 通过，0 失败，7 跳过。
- 新增 `test/dream-m2.test.mjs`：rollback（room/profile）、cancel（AbortSignal）、evidence 片段、settings/定时器。

## 0.197.0 — Dreaming M1：记忆维护与讨论解耦

### 新能力

- 新增 `lib/runtime/dream.js` + `dreams.jsonl`：Dream 在后台读记忆快照，产出**可审阅的 diff**，默认不自动应用。
- 支持两种范围：当前房间（`room`）、当前成员的私有记忆（`profile`）。
- 操作：`merge`（合并成 insight）、`supersede`（新结论替换旧结论）、`archive`（归档低价值/超期）、`promote`（提升到某 profile 私有库）、`create`（新建 insight/lesson，必须带证据）。
- 安全：单飞锁、版本 hash（变了就 `stale`，不部分应用）、room run 看不到 private 记忆、所有后台异常走 `background()` 兜底。
- 私有库支持 append-only 的 `patched` 记录 + `update()`，Dream 可以合并/归档私有记忆而不重写文件。

### UI

- 「集体记忆」抽屉新增第三个页签 **整理**：整理本房间 / 整理该 Profile、运行状态、逐条勾选应用、全部拒绝、stale/失败提示。
- 应用后刷新房间；被合并/替换的条目沿用现有 `superseded` 样式，新条目带 `createdBy: "dream"`。

### API

- `POST /muse-chat/api/dreams`（202，后台运行）
- `GET /muse-chat/api/dreams?roomId=|profileId=`
- `GET /muse-chat/api/dreams/:id`
- `POST /muse-chat/api/dreams/:id/apply` `{ ops?: string[] }`
- `POST /muse-chat/api/dreams/:id/reject` `{ ops?: string[] }`

### 验证

- `node --test test/*.test.mjs`：1112 条，1105 通过，0 失败，7 跳过。
- 新增 `test/dream.test.mjs`：review/apply、私有隔离、profile patch 重放、未知 id、stale、promote/create、reject、空候选。

## 0.196.1 — 安装文档 / 宿主稳定性兜底

### 文档

- README 的安装说明改成 **npm 优先**：`dsh plugin add @camiletf/dsh-plugin-muse-chat`，并保留本地目录、tgz 和 GitHub Release 备用；补上 npm 包页链接。

### 稳定性（宿主同进程，不能让后台任务把 DSH 带崩）

- 新增 `background()` 兜底：所有 `executePlan` / `runAfterInterject` / `resumePaused` / `runInterrupted` / `archiveMembers` 的 fire-and-forget 调用都接住 rejection 并打日志，不再产生 unhandledRejection。
- 路由 handler 整体包进 try/catch：`new URL()` 解析失败不再在 try 外抛出；响应已开始时只 `res.end()`，避免二次写 header 抛错。
- `readBody` 补 `close` 事件兜底，连接被客户端掐断时 promise 不会永远悬着。
- 定时器里的归档调用同样接住 rejection。

### 验证

- `node --test test/*.test.mjs`：1103 条，1096 通过，0 失败，7 跳过。
- `node scripts/check-release.mjs`：全部通过。

## 0.196.0 — 模型继承当前会话 / 官方品牌头像

### 模型：继承的是「你现在用的模型」

- 新建群聊的「跟随当前会话」不再落到空模型：宿主从会话的 `modelSelection` 投影读出用户当前正在用的 provider/model，建房时写进每个未覆盖的成员（并标记 `modelSource: "session"`）。
- 新增 `GET /muse-chat/api/session-model?sessionId=…`；向导里直接显示「当前会话：DeepSeek-V4.1-Flash」，成员卡片和详情头像也显示实际模型。
- 勾选「使用本房间指定的模型」时预填当前会话模型，不再出现一个空的「继承」。
- 没读到投影时返回 `null` 并退回宿主默认模型，不瞎猜。

### 头像：各家模型用官方标记

- 新增 Moonshot / Kimi、MiniMax、字节 / 豆包、百度、华为、NVIDIA、Mistral、Meta、xAI、OpenRouter、阿里云的官方 SVG 标记（simple-icons，CC0）；模型名和 provider 名都能识别。
- Kimi 从手绘 K 换成官方 Moonshot 标记；DeepSeek 仍用官方鲸鱼。
- 未识别的厂商退回品牌色字母底片，不再显示通用人像。

### 验证

- `node --test test/*.test.mjs`：1103 条，1096 通过，0 失败，7 跳过。
- 新增：继承模型建房、会话模型接口、向导继承头像、品牌 logo 闸门。

## 0.195.1 — 深色主题：消灭白块

深色主题实机验收时发现的对比问题。

### 根因

`T.fill` / `T.fill2` 对应的 `--dsw-alias-fill-l*` 在当前 Claude 皮肤下没有定义，回退到了写死的浅色 `#f5f6f7 / #f1f3f5`。所以头像、日期 pill、@ 成员 chips、用户头像、发送按钮在深色下全是白块。

### 修复

- 新增 `--muse-soft`（`label-primary 7% + bg-base`），替换全部 36 处 `background: T.fill / T.fill2`。
- 自己的气泡改用 `--muse-self-bg`（绿色 26% + bg-base）：浅色是淡绿，深色自动变暗绿；文字统一用 `label-primary`。
- 用户头像加 `T.line2` 描边、图标从 `text4` 提到 `text2`，深色下不再是“黑底黑图标”。

### 验证

- 深色主题实机截图：头像、日期 pill、chips、发送按钮均不再发白，用户气泡和角色 chip 对比度正常。
- `node --test test/*.test.mjs`：1098 条，1091 通过，0 失败，7 跳过。

## 0.195.0 — 一条轮询 / 图片进快照 / 桌面文字按钮

### 轮询合并

- 新增 `useRoomChannel`：按 session 共享同一份房间快照，视图与输入框只订阅、不再各自轮询；有订阅者才轮，`running` 时 1.5s、否则 2.5s。
- 建房 / 插话 / 暂停 / 继续 / 整理的结果立即推给两边，不用等下一轮轮询。

### 图片

- Markdown 快照新增「六、图片」：文件名、尺寸、附件 id，并注明原图在 DSH 附件里（不把 base64 复制进 Markdown）；没有图片时不出现这一节。
- 讨论搜索能按图片文件名命中；搜「图 / 图片 / 附图」也会列出带图消息。

### 可用性

- 顶部「成员 / 任务台账」在桌面宽度改成图标 + 文字按钮（台账展开时显示「收起」），窄栏仍收进 ⋯。

### 验证

- `node --test test/*.test.mjs`：1098 条，1091 通过，0 失败，7 跳过。
- `node scripts/check-release.mjs`：全部通过。

## 0.194.0 — 单输入框 / 图片 / 深色主题 / 窄栏紧凑

这一版只动界面与输入，不改讨论逻辑。

### 输入框

- 讨论页签挂载时接管宿主 composer，卸载时归还：页签里不再出现两个输入框；切回「对话」自动恢复原生输入框。
- 输入框改为自动增高 `textarea`（Enter 发送 / Shift+Enter 换行，最高 132px）。
- 支持图片：粘贴、拖入或点图标，最多 4 张、单张 5MB；宿主 `attachments` 落盘后以 `ImageBlock` 交给成员，纯文本模型会收到「看不到图」的说明。
- 没有房间时输入框位置显示引导，不再是必然失败的死输入框。

### 外观与可用性

- 新增 `.muse-scope` 作用域样式层：hover / active / focus-visible / disabled、输入卡片 focus-within 光环、细滚动条、reduced-motion，不碰宿主和其他插件。
- 深色主题：新增一组由 DSH token + `color-mix` 派生的颜色变量，替换 74 处写死浅色（错误/警告/成功/角色/记忆类型/任务状态/冲突框/提案 diff 等）；修复主按钮「白字白底」和图片删除按钮的对比。
- 头部：结束且无结论时直接显示「生成结论 / 重新整理」；桌面宽度保留完整元信息，窄栏只留状态 + 搜索 + ⋯。
- 无模型的成员头像改为中性 token 底 + 内描边；图标按钮补 `aria-label`；暂停 tooltip 改成「立即取消当前轮」。
- 窄栏紧凑模式（< 560px）：隐藏头像列/时间、气泡缩小、成员 chips 收成一个 `@` 按钮、⋯ 菜单补充集体记忆与任务台账、记忆抽屉改为覆盖式；用 ResizeObserver 跟随侧栏宽度实时切换。

### 验证

- `node --test test/*.test.mjs`：1094 条，1087 通过，0 失败，7 跳过。
- `node scripts/check-release.mjs`：全部通过。

## 0.193.0 — 可发布形态：插件管理器展示 + 打包校验

这一版不改讨论逻辑，只把包整理成能对外发布的形态。

### 插件管理器展示

- 新增 `locale/en.json`、`locale/zh.json`（`meta.title` / `meta.description` / `meta.detail`）；
- 新增 `icon.svg`：36×36 原创标记（两个重叠的对话气泡，带透明隔断），不画底板、不含文字；
- 新增 `docs/DETAIL.md`、`docs/DETAIL.zh.md` 与 `docs/preview.svg`：单图详情页（无文字插图，明暗主题都能读）；
- `package.json` 导出 `./locale/*.json` 与 `./icon`，`files` 同步补上；`dsh.client` 补 `immediately: true`。

### 打包与校验

- `scripts/check-release.mjs` 增加三项自动检查：locale / icon / detail 的存在与格式、`meta.detail` 必须指向真实存在的「一行图片」文档、`icon.svg` 必须可解码且 ≤ 256 KiB；
- 删除仓库里的旧包 `camiletf-dsh-plugin-muse-chat-0.3.0.tgz`（0.3.0，远落后于当前代码）与一次性脚本 `.splice.mjs`；
- 用 `npm pack --dry-run`（或 `pnpm pack`）核对实际打包清单。

### 修复

- `test/exec-runner.test.mjs` 的「超时：杀掉进程树并标记 timedOut」在 Windows 上失败：`taskkill` 与真实进程都走 `spawnImpl`，mock 会把被观察的 `child` 覆盖成 taskkill 那一路，断言永远看到 `killed=false`。改为按平台断言（Windows 断言 `taskkill /pid … /T /F`，POSIX 断言 `child.kill`）。

### 验证

- `node --test test/*.test.mjs`：1094 条，1087 通过，0 失败，7 跳过（Windows / Node 24.21.0）。
- `node scripts/check-release.mjs`：全部通过。

## 0.192.1 — 内网信息清理

为了让代码能脱离内网传播，清理了写死的模型网关地址与内部工作区名，端点改为 `MUSE_SEMANTIC_BASE` / `MUSE_BENCH_BASE` 环境变量。替换记录保留在发布者本地，不随包与仓库发布。

> 0.184–0.192 之间的迭代没有逐条补记：本仓库从 0.183.0 直接跳到 0.192.1（清理版），0.183 之前的条目仍然有效。

## 0.183.0 — 讨论视图 UI 打磨

这一版只动界面，不改讨论逻辑与数据。

### 会话视图
- 新增作用域样式层：hover / focus-visible / disabled / 深色兜底 / reduced-motion / 自定义滚动条。
- 头部重排：成员堆叠 + 房间标题 + 状态点 + 元信息；操作收口为「记忆（带条数）/ 搜索 / 更多」，成员与任务台账进「更多」菜单。
- 原始诉求改为可折叠行，窄栏不再长期占三行。
- 消息：32px 头像、全宽气泡、引用面板、过程折叠、文件引用 chips、空状态与日期 pill 统一。
- composer：自适应 textarea、focus-within 高亮、@ 候选浮层、Enter/Shift+Enter、发送/暂停状态。

### 新建群聊
- 分工徽章按主张/反驳/验收分色，不再用警报红。
- 成员卡支持键盘操作；窄屏改为单列。

### 修复
- IDE 窄栏（讨论视图实际宽度 220px）下，viewport 媒体查询不生效 → 改用 container query。
- 房间数据回来得比首帧晚时，`useFillHeight` 不再重新测量，导致视图被撑到上万像素、内部不滚动 → 改为回调 ref + ResizeObserver。
- 修复搜索条回归闸门：保留 `V.searchBar` 挂载，搜索条仍在 sticky 顶栏里。

### 验证
- `node --test test/*.test.mjs`：1081 通过 / 0 失败 / 5 跳过。
- 真实 DSH 页面截图：窄栏会话、集体记忆抽屉均正常渲染。

## 0.178.0 — E4：执行结果回灌记忆，闭环合上

之前执行完就断了：下一次讨论不知道"上次那个改动到底跑通了没有"。
现在两种结果都会写回房间记忆，走的是现有管线（所以会自然出现在议题面板和关系图里）。

### 两类结果

| 结果 | 记忆类型 | 内容 |
|---|---|---|
| 成功 | `fact` | 「已修改 `<path>`」+ 谁提的、走的哪种执行、多少字、理由 |
| 失败 | `lesson` | 「修改 `<path>` 失败」+ 原因 + **有没有回滚** |

失败但没回滚时，措辞不会暗示"文件已还原"——`已回滚` 只在真的回滚了才出现。

### 三条约束

1. **复用 `normalizeItem` / `applyItem`**，不另开一套写入路径
2. **同一条提议只写一条记忆**（按 `proposalId` 去重）：重复批准、重试都不堆同义条目
3. **议题归属带过去**：提议挂在 `iss-3`，记忆也挂 `iss-3`；提议没有议题就不造一个

记忆上留 `proposalId`，能从一条记忆反查到是哪次改动产生的。

### 验证（真实跑通）

```
房间 20ed5b8c（16 条记忆）
提议 prop-… issueId=iss-1
批准 → ok=True  strategy=executor
       memoryId=mem-20ed5b8c-…-17
记忆数 16 → 17
kind=fact  issueId=iss-1  title=已修改 muse-e4b-check.txt
content=role1 提议的改动已写入 …（executor，18 字）。理由：E4 issue link
```

另一条（房间无议题）也验了：`issueId` 留空，没有凭空造 `iss-N`。

### 测试

`action-memory.test.mjs` 9 条：成功/失败措辞、回滚标注、议题携带、去重、
纯函数无副作用、缺参数返回 null。闸门 +2 条。
`npm test`：1029 tests / 1024 pass / 5 skipped。

## 0.177.0 — E2.5：批准之前先看见 diff

上一版批准 L2 提议时，界面上只有「路径 + 风险 + 理由 + 字数」——**盲批**。
现在批准页直接画出会变的那几行。

### 行级 diff（自己写的 LCS，没有引依赖）

`lib/runtime/diff.js`：

- `lineDiff(before, after)` → `{ rows, added, removed, truncated }`
- 每行带 `oldNo` / `newNo`，新增 `+`、删除 `−`、未变空
- 行尾归一化（CRLF 不会变成"每行都改了"）
- 超过 800 行截断并标 `truncated`，摘要 `+3 −2` / `新增 1 行` / `内容没有变化`
- 新建文件走 `newFileDiff`，不必跑 LCS

### API

`GET /rooms/:id/proposals` 现在对**待批准**的条目附上：

```json
{ "diff": { "rows": [...], "added": 3, "removed": 2, "summary": "+3 −2" },
  "stale": false }
```

`stale` 是**读时**判断：拿当前文件内容算指纹，和提议时记的 `beforeHash` 比。
提前告诉用户"你现在批会被拒绝"，比点下去再吃 409 好。

### UI

提议卡片里多了 diff 块：文件路径 + 摘要，最多显示 40 行，
超出提示「还有 N 行没有显示」；文件被改过时先挂一条红字提示。

### 验证（真实跑通）

```
提议 prop-5  risk=L2
GET /proposals → 摘要 +3 −2  truncated=False  stale=False
  [del]   1 ﻿line one        ← UTF-8 BOM 也算差异，没有忽略
  [del]   2 todo: replace me
  [add]   1 line one
  [add]   2 todo: done
  [same]  3 line three
  [add]   4 line four

提议后改文件 →
GET /proposals → stale=True，摘要跟着变成 +4 −1
批准 → 409「文件在提议之后被改过」，文件保持别人的改动
```

### 测试

`diff.test.mjs` 10 条（分行、CRLF、增删改、行号、截断、幂等），闸门 +2 条。
`npm test`：1018 tests / 1013 pass / 5 skipped。

## 0.176.0 — E2：批准后交给执行者会话，不一致就回滚

E1 是「批准 → 插件直接写盘」。成员仍然没有执行能力，只是换个地方按了按钮。
E2 把执行交给**独立的执行者会话**（`muse-executor` 预设），并且核对它真的做对了。

### 链路

```
成员 --muse_propose--> 队列 --人批准--> 执行者会话（muse-executor）
                                          ↓
                                     逐字节比对
                              ┌───────────┴───────────┐
                          一致 → applied          不一致 → 回滚 + failed
```

### 为什么不用「只给它一个操作」那种收口

DSH 的 preset 是**静态声明**，无法在会话内按操作裁剪工具集。
所以收口换成三件事：

1. **指令只有一条结构化动作**，不含发挥空间
2. **执行前记快照**，执行后逐字节比对
3. **不一致就回滚**，并记为 failed

加一条：**一次一命**——每次执行建新会话，不复用上下文，避免它"顺手"多做一件事。

### 兜底

宿主给不了执行者会话时（没有该预设 / `sessionController.create` 失败），
标记 `fallback` 后退回 E1 的直接写盘，并在 `room.actions.strategy` 里记 `direct`，
不假装自己走了执行者。

### 记账

`room.actions` 每条现在带 `strategy`（`executor` / `direct`）、`ok`、`reason`、
`rolledBack`，以及前后字节数与指纹。提议上记 `executorSessionId`，可回溯整场会话。

### 验证（真实跑通）

```
提议 prop-4 risk=L1
批准前文件存在吗: False
批准（走执行者会话） 耗时 8.4s
ok=True status=applied strategy=executor session=session-2adba51e-…
结果：文件存在，内容 ["E2: written by the executor session\n"]
room.actions 记下 strategy=executor
```

单元测试覆盖了真实环境不容易造的分支：写错内容回滚到原文、新建文件写坏后删除、
执行者什么都没写、宿主没有预设时 fallback、越界路径根本不建会话。

### 测试

`executor.test.mjs` 9 条，闸门 +3 条（先执行后兜底、回滚必须存在、临时路由必须删掉）。
`npm test`：1006 tests / 1001 pass / 5 skipped。

## 0.175.0 — 成员能提，不能做：`muse_propose` + 提议队列

E1 上线。成员第一次有了"能动手"的表达方式，但**它仍然一个字节都改不了**。

### 链路

```
成员（只读 agent）
  └─ muse_propose({ path, content, rationale })
        ↓ 只写 room.proposals，不碰工作区
提议队列（待批准）
        ↓ 人在抽屉里点「批准并写入」
插件执行（校验通过才写盘）
```

### 成员侧：`muse_propose`

- 必须给 `rationale`（没理由的提议直接退回）
- 一条提议只能改**一个文件**，内容是完整新内容
- 工具描述里写明「你只能提议，不能执行——调用它不会改动任何文件」

### 程序判定（不采信模型自评）

| 规则 | 处理 |
|---|---|
| 绝对路径 / 盘符 | 退回 |
| 含 `..` 的路径 | 退回 |
| `.git` / `.dsh` / `node_modules` / `.ssh` / `.env`（任意层级） | 退回 |
| 内容超过 200k 字 | 退回 |
| `kind` 不是 `write`（E1 只做写文件） | 退回 |
| 同路径 + 同内容的重复提议 | 不占两格 |

风险等级由程序算：文件不存在 L1、已存在 L2、越界 L5（L5 根本进不了队列）。

### 批准侧的三重复核

批准时依次验证，任一不过就不写：

1. 仍是 `pending`（批过的不能再批）
2. 重新跑一遍 veto（规则可能已变）
3. 目标仍在 `room.cwd` 内
4. **文件指纹没变**——提议时记下 `beforeHash`，批准时比对；
   不一致说明有人在这之间改过文件，返回 409「请重新提议」

写入后记 `room.actions`（前/后字节数、前后指纹、是否新建），`pending` 归零。

### UI

记忆抽屉的议题页签顶部出现横幅「N 条提议待批准（成员只提，不会自己动手）」，
点进去是提议列表：路径、风险、理由、依据、字数，以及「拒绝 / 批准并写入」。

### 验证（真实跑通，不是推演）

| 场景 | 结果 |
|---|---|
| 提议后 | 队列 pending=1，**文件不存在** |
| 批准后 | `status=applied`、`created=true`、文件内容逐字一致、pending=0 |
| 拒绝后 | 状态 `rejected`，**文件不存在** |
| 提议后别人改了文件，再批准 | **409 拦住**，文件保持别人的改动 |

### 测试

`proposals.test.mjs` 19 条（否决规则、风险、队列上限、状态机、记账），
`member-propose-tools.test.mjs` 10 条（重点断言**提议不写文件**），
闸门 3 条（工具注册、批准复核、成员仍只读）。

`npm test`：994 tests / 989 pass / 5 skipped。

## 0.173.1 — 搜索条 / 成员 / 任务台账三个浮层也跟着顶栏

0.173.0 只把 ⋯ 菜单挪进了顶栏，另外三个浮层还挂在根节点上——同一个毛病：

| 元素 | 定位参照 | 结果 |
|---|---|---|
| 搜索条 | 根节点（跟着滚） | 滚对话时消失 |
| 任务台账浮层 | 根节点 `absolute` | 跟着滚 |
| 成员浮层 | 根节点 `absolute` | 跟着滚 |

改法：顶栏外面再包一层 **sticky 容器 `headStack`**，把 `head`（含 ⋯ 菜单）
和这三个浮层一起收进去。

```
headStack  position: sticky; top: 0        ← 唯一的 sticky
 ├ head                 position: relative  ← 只当定位参照
 │   └ …菜单（absolute，参照 head）
 ├ 搜索条            （flow）
 ├ 任务台账浮层       （absolute，参照 headStack）
 └ 成员浮层           （absolute，参照 headStack）
```

要点：**sticky 只能有一层**。之前 head 自己是 sticky、菜单是它的子节点，看着没问题；
但另外三个浮层不在 head 里，就各自跟着根节点走。

### 测试

新增闸门：四个浮层（搜索条 / 任务台账 / 成员 / ⋯ 菜单）都必须在 `headStack` 范围内。
写这条时踩了一下：⋯ 菜单在 `head` 常量里，不在 stack 的文本范围内——
改成断言「菜单位置早于 headStack 挂载点」。

`npm test`：961 tests / 956 pass / 5 skipped。

## 0.173.0 — ⋯ 菜单与记忆抽屉不再跟着滚

两条反馈都指向同一个根因的两个侧面。

### ① ⋯ 菜单跟着滚

菜单是 `position: absolute`，而它挂在**根节点**上（根节点有 `position: relative`）。
顶栏虽然 sticky 住了，菜单是根的子节点，自然跟着根一起滚。

改法：把菜单挪进 **sticky 顶栏内部**。顶栏是 `position: sticky`（属于 positioned 元素），
绝对定位的子节点就以它为参照——顶栏不动，菜单也不动。定位改成 `right: 12; top: calc(100% - 2px)`。

### ② 记忆抽屉跟着滚

`position: sticky` 只在**父容器还有剩余空间**时才有意义。抽屉原本高度是内容高度，
父容器也没有确定高度——sticky 头无处可「粘」，整页滚的时候照样被带走。

改法：抽屉**自己定高**，并且 sticky 在顶部：

```
position: sticky; top: 0; align-self: flex-start
height: <实测的视口剩余高度>
```

有了确定高度，内部的 `paneBody` 才真正滚动，头部才留在原地。

### 测试

抽屉挂载方式变了（多行 + 实测高度），旧闸门从「必须匹配单行写法」
改成「必须含 V.drawer + 必须 sticky 定高」——旧的写法断言锁的是实现细节，不是行为。

`npm test`：960 tests / 955 pass / 5 skipped。

## 0.172.0 — ⋯ 菜单对齐设计图 + 顶栏改用 sticky

### ① ⋯ 菜单：完全按图

| 分组 | 项 | 图标 |
|---|---|---|
| 本轮讨论 | 开始新一轮讨论 | ▶ |
| | 重新生成本轮结论 | 📄 |
| 房间管理 | 成员能力与权限 | 👥 |
| | 复制房间 ID | ⧉ |
| ——— | 清理房间会话与记忆… （红） | 🗑 |

- 补了 4 个图标（play / users / copy / trash），都是内联 SVG，不引外部资源
- 菜单项改成「图标 + 文字」，宽度 232，分组标题加粗
- **删掉图里没有的**：会话与会话清理、查看/收起集体记忆、成员能做什么

### ② 顶栏常驻：换方案

上一版用 `pane(overflow:hidden) + paneBody` 让内部滚。**这个方案和 sticky 互斥**：
`overflow` 会让元素成为滚动容器，里面的 `position: sticky` 只对它生效，出不去。

而真正的情况是**整页在滚**——所以正确的做法是让顶栏 sticky 到「最近的那个滚动祖先」：

- 抽屉 `pane` **去掉** `overflow: hidden`
- 抽屉头 `paneFixed` → `position: sticky; top: 0`
- 聊天顶栏 `head` → `position: sticky; top: 0`

这样无论滚动发生在页面还是某个容器里，顶栏都留在原地。

同时 `useFillHeight` 改成**按父容器高度收口**：算得比容器高的话，滚动会落到容器上，sticky 白设。

### 测试

闸门从「pane 必须 overflow:hidden」改成「pane 不能 hidden + 两处必须 sticky」——
这条旧闸门正好锁死了一个错误方案，是它在新方案下报错的，属于闸门本身该更新。
新增「菜单与设计图一致」：图标、分组、且不许出现图里没有的项。

`npm test`：960 tests / 955 pass / 5 skipped。

## 0.171.0 — 修：顶部栏跟不住 / ⋯ 菜单没改

两条反馈都是真问题。

### ① 顶部栏常驻无效（根因）

宿主的挂载点**没有给确定高度**，所以 `height: 100%` 退化成 `auto`：整页在滚，
内部面板不滚——聊天顶栏、记忆抽屉的固定头都跟着滚走。

之前我只改了 `pane → paneFixed + paneBody` 的结构，但那一层能不能滚，
取决于上面每一层有没有确定高度。假设不成立，改了等于没改。

现在**直接量**：

```js
height = window.innerHeight - 元素的上边界
```

挂到根节点（`useFillHeight`），并按窗口 resize 重新量。有了确定高度，
`paneBody` 的 `overflowY: auto` 才真正生效，头部才留在原地。

### ② ⋯ 菜单按设计分组

| 之前（平铺） | 现在 |
|---|---|
| 重新开一场 | **本轮讨论** → 开始新一轮讨论 |
| 重新整理结论 | → 重新生成本轮结论 |
| 查看/收起集体记忆 | （删除：顶部已有按钮，重复） |
| 会话与会话清理 | **房间管理** → 成员能力与权限 / 会话与会话清理 / 复制房间 ID |
| 复制房间 ID | |
| 成员能做什么 | 分隔线 + **清理房间会话与记忆…**（红色） |

### 测试

新增 2 条闸门：根节点必须用实测高度、菜单必须分组且不重复「集体记忆」。
写第二条时踩了个坑：正则「查看.*集体记忆」误伤了顶部按钮的 `title`——
改成只扫菜单块本身。

`npm test`：959 tests / 954 pass / 5 skipped。

## 0.170.1 — 抽屉里显示客户端版本

改 `lib/client.js` 必须**重启 DSH** 才会重新加载，只刷新页面会继续用旧的 bundle。
之前反复出现「我改了但你看不到」，双方都只能猜。

现在抽屉副标题带上客户端版本：

```
本群讨论沉淀的关键观点、事实与结论 · v0.170.1
```

- 看得到版本号 = 浏览器已经是新的
- 看不到 / 还是旧号 = bundle 没换，需要重启 DSH

闸门：`client.js` 里的 `CLIENT_VERSION` 必须与 `package.json` 的 version 一致——
发版忘了同步会直接测试失败，而不是让界面显示一个错的版本。

`npm test`：957 tests / 952 pass / 5 skipped。



## 0.170.0 — 抽屉头部常驻 + 记忆页签卡片化

### 头部常驻（真问题）

之前整个抽屉一起滚：往下翻记忆，标题「集体记忆」和页签会被滚出视野，
不知道自己在哪一页。现在拆成**固定区 + 滚动区**：

```
pane  (overflow: hidden)
 ├ paneFixed  ← 标题 / 副标题 / 议题·记忆页签 / 搜索与筛选（不动）
 └ paneBody   ← 只有这里滚（overflowY: auto）
```

三个视图（议题列表 / 议题详情 / 记忆列表）都套这个结构。详情页的面包屑、标题、
子页签（概览 / 观点 / 证据）也留在固定区。

### 记忆页签卡片化

对照设计稿重排：

| 之前 | 现在 |
|---|---|
| 一行一条，靠按钮筛选 | **卡片**：类型徽章 + 标题 + 更多 + 引文 + 署名·时间·标签 + 查看来源 |
| 只有筛选按钮 | **搜索框** + **类型**下拉 + **状态**下拉 |
| 列表直接挂在 pane 上（会被头挡住） | 收进 `paneBody`，独立滚动 |

抽屉头右侧显示「共 N 条」。搜索覆盖 title / quote / content / claimedBy / tags。

### 测试

`memory-panel` 的 useState 垫片改成「没给预设就回落组件默认值」，
并在预设里补上 needle / view 两位——否则以后再加一个 useState 就会把旧用例全打挂。
断言从「关系 N 标记」改成「查看来源入口」。
新增 2 条闸门：抽屉头不许滚、记忆页签必须有搜索与两个下拉。

`npm test`：955 tests / 950 pass / 5 skipped。

## 0.169.0 — 记忆抽屉按参考图重排信息层级

### 抽屉结构

```
集体记忆                        ×
本群讨论沉淀
[议题 3] [记忆 12]
────────────────────────────
← 议题列表 / iss-1
[未决]
这个 demo-room 挂载点为空，没有架构可看，下一步该做什么
2 个方案 · 5 条证据
[概览] [观点] [证据]
────────────────────────────
方案      ● 先验证挂载类型再谈架构        提出：角色 1  ›
结论      ▏先验证挂载类型，再谈架构
关键事实  “demo-room 挂载指向远端目录”    角色 2 · 12-02 11:36
相关观点  1  挂载类型不挡下一步           角色 2
```

### 具体改动

| 项 | 之前 | 现在 |
|---|---|---|
| 抽屉头 | 「议题」+ 计数 chip | **集体记忆** + 副标题「本群讨论沉淀」 |
| 主切换 | 小号分段控件 | **顶部页签**，带计数（议题 N / 记忆 M） |
| 详情导航 | 「← 返回议题」 | **面包屑**「← 议题列表 / iss-1」 |
| 详情内容 | 一屏平铺（方案卡/冲突/结论/立场/证据/健康度） | **三个子页签**：概览 / 观点 / 证据 |
| 方案 | 卡片（identity + 强度条） | **行式**：圆点 + 标题 + 提出人 + › |
| 新增区块 | — | **关键事实**（fact 引文卡）、**相关观点**（编号引文列表） |

「记忆」页签的头部也统一成同一套（集体记忆 + 副标题 + 页签）。

### 顺手清理

删掉不再引用的样式：`planIdentity` / `planSupport` / `planPct` / `issueDot`。

**过程中的教训**：按行过滤删样式时，把多行箭头函数 `issueDot: (status) => ({` 的头一行删了、
函数体成了孤儿——语法直接坏掉。删代码要按**块**删，不能按行匹配。

### 测试

`issue-view-render` 整体重写（10 条）：抽屉头/页签/分组、空状态两种、概览三区块、
观点页不含事实、证据页的来源状态、三个子页签都在、未归属视图、找不到返回 null、页签高亮。
`npm test`：953 tests / 948 pass / 5 skipped。


## 0.168.1 — 撤掉「环境」抽屉：那块已经有插件在做

0.168.0 我加了「环境」按钮和工具抽屉（工作区 / 上下文 / 整理任务 / Token 统计）。
实际上 **环境与用量统计是另一个插件的能力**，我那个抽屉在界面上和它叠在一起、互相干扰。

撤掉：

- 头部「环境」按钮
- `ToolDrawer` 组件与 `tokenStatsOf`
- `toolsOpen` 状态、抽屉挂载、`V.tool*` 样式
- 对应的 3 条渲染测试与 1 条闸门

**保留** 0.168.0 的另外三条：群聊 70% / 记忆抽屉 30%、抽屉内改回列表 → 钻取、
输入框去掉模式选择。

`npm test`：951 tests / 946 pass / 5 skipped。


## 0.168.0 — 群聊回到主位：抽屉 30%、钻取详情、环境另开一抽屉

### 布局比例

| | 之前 | 现在 |
|---|---|---|
| 群聊 | ~54% | **~70%** |
| 记忆抽屉 | 46%（min 420 / max 760） | **30%**（min 340 / max 560） |

### 抽屉内部：两栏 → 钻取

30% 放不下「列表 + 详情」并排，改回列表 → 点击进详情 → 「← 返回议题」。
和记忆面板原来的「关系详情 → 返回」是同一套交互。

### 环境 / 上下文 / Token 收进独立工具抽屉

头部新增「环境」按钮（默认关闭，打开时自动关掉记忆抽屉，反之亦然）：

- **工作区**：路径、是否远程、房间 id
- **上下文**：成员数、议题/方案/记忆数、发言/段落数、每个成员的 provider/model
- **整理任务**：结论 / 记忆 / 关系 三个任务的状态
- **Token 统计**：从 `room.jobs.*.trace` 的 `outputTokens` / `reasoningTokens` **累加真实值**，
  按任务分列并给合计（不是估的）

### 输入框去掉模式选择

删掉「方式：自动 / 单答 / 多角度 / 点名 / 讨论」那一行和 `PLAN_MODES` 表。
`explicit` 恒为 `null`——路由完全交给 IntentRouter。

### 测试

`issue-view-render` 新增 3 条（Token 累加、空输入、抽屉四块），
`regression-guards` 新增 4 条（30% 上限、不许两栏、输入框无模式、工具抽屉挂载）。
`npm test`：955 tests / 950 pass / 5 skipped。


## 0.167.0 — 记忆面板从顶部内嵌改成右侧抽屉

顶部横条会把讨论挤成一条缝，而且放不下「列表 + 详情」两层信息。

### 布局

```
┌───────────────────────────┬──────────────────┐
│ 讨论（主列，flex 1）        │ 集体记忆（抽屉 46%）│
│                           │ ├ 左：议题列表      │
│                           │ └ 右：议题详情      │
└───────────────────────────┴──────────────────┘
```

- 外壳改成横向 `V.shell`：主列 `flex:1`，抽屉 `46%`（min 420 / max 760）
- 抽屉内部两栏：左列表 42%，右详情自适应
- 打开时**默认选中第一条议题**，不用先点一下才有内容
- 列表支持高亮当前项（`activeId`）
- 头部新增常驻「集体记忆」按钮（之前只能从 ⋯ 菜单里进），打开时高亮
- 面板容器从 `V.sessionPanel`（maxHeight 320）换成 `V.pane`（撑满抽屉）

### 测试

`issue-view-render` 新增「列表高亮当前选中的议题」，
`regression-guards` 新增「面板必须挂在右侧抽屉里，主列里不许再出现」。
`npm test`：948 tests / 943 pass / 5 skipped。


## 0.166.0 — 新建群聊回归「两条执行路径」

房间永远是普通群聊：**Response / Topic 由 IntentRouter 按每条消息决定**（0.146 起）。
但新建页还在让用户选「讨论风格 / 发言方式 / 讨论深度」——那是旧模型，早就不成立了。

### 改动

| 位置 | 之前 | 现在 |
|---|---|---|
| 第 1 步 | 「这次想聊什么」单个文本框 | **群聊名称**（必填）+ **讨论主题**（200 字计数） |
| 第 2 步左侧 | 成员配置 **+ 全局讨论策略三组** | 只有成员配置 |
| 第 3 步 | 汇总「讨论策略：自由讨论 · 协作讨论 · Standard」 | 汇总「执行方式：按每条消息的意图自动选择」 |
| 页脚 | 「讨论只存在插件里，不写入会话历史」 | 「创建后以普通讨论方式运行：系统按每条消息的意图自动选择一次性响应（Response）或协作讨论（Topic）」 |

- 服务端新增 `name` 字段（空则回落到 topic），并在议题面板顶部显示，用于在多个房间之间辨认
- 删除 `STRATEGY_GROUPS` 与 `strategySection`（两者已成死代码）
- 提交时仍发送默认 `mode/style/depth`（服务端兼容），但用户不再选择

### 测试

`setup-wizard.test.mjs` 三处断言按新契约改写：不再有策略组、确认页改说执行方式、
第 1 步是名称 + 主题。
`npm test`：946 tests / 941 pass / 5 skipped。


## 0.165.1 — 空状态区分「没整理过」和「整理了但没有议题」

真实使用第一分钟就撞上：一个只有闲聊（「兄弟们出来冒个泡」）的房间打开议题面板，
显示「还没有形成议题」——用户不知道是自己没点，还是本来就没有。

现在分两种：

| 情况 | 文案 |
|---|---|
| 三个整理任务都没跑过 | 还没有整理过这个房间。点右上角 ⋯ → 「整理结论」… |
| 跑过了但没有待决问题 | 这轮讨论整理过了，但没有形成待决问题。闲聊、寒暄不会产生议题。 |

判断依据是 `room.jobs` 里 conclusion / memory 的 status 是否为空。

`npm test`：945 tests / 940 pass / 5 skipped。


## 0.165.0 — 记忆面板改造为议题视图（U1）

讨论页签里的记忆面板以前是**按类型列记忆**（claim / fact / decision 平铺）。
用户看不到「我们在讨论几个问题、哪个还没定、哪两个方案在打架」。

### 以 Issue 为入口

新增「议题」视图并设为默认；原记忆列表保留为第二个页签（不删功能、不改交互）。

```
议题列表（有冲突 / 未决 / 已定 / 未归属）
  └ 点开 → Issue 详情
       方案（行式，含支持者与立场强度）
       冲突（原因 + 双方 + 是否消解）
       结论（decision 记忆引用块）
       立场变化（谁改了口、何时）
       证据（每条带来源核对状态）
       健康度（悬空 issueId / positionId）
```

### 两个刻意的取舍

1. **状态标注来源**：`已定` 是程序从 decision 记忆**推导**的，UI 写明「据决策记忆推导」，
   否则用户以为是自己确认的。
2. **立场强度没人表态时显示 `—` 而不是 0%**：「没人表过态」和「强烈反对」是两件事。

### 为什么是「列表 → 钻取」而不是两栏

这个面板嵌在讨论页签里（maxHeight 320），两栏会挤成两条窄缝。钻取和现有
「关系详情 → 返回」是同一套交互。

### 测试

新增两组测试，都从 `client.js` 里**抽取真实函数**求值，不复制实现：
- `issue-view.test.mjs`（7 条）：分组、状态推导、立场强度、立场变化归位
- `issue-view-render.test.mjs`（6 条）：用桩 `h` 把两个视图真的跑一遍，
  抓「V.xxx is not a function」这类过得了语法检查、只在浏览器里炸的错误
`npm test`：944 tests / 939 pass / 5 skipped。


## 0.164.2 — 验收暴露的两处缺口：运行时版本 + 补关联幂等

0.164.1 真机验收时发现两件事**无法按清单验证**：

### 1. 插件完全不暴露版本

磁盘上是 0.164.1，正在跑的到底是不是，没有任何接口能回答。
现在加载时从 `package.json` 读出版本，挂到 `GET /muse-chat/api/diagnostics` 的
`engineVersion` 上。

### 2. `linkClaimToIssue` 不幂等

每次调用都追加一条 `memory/linked-issue` 事件——重试会把事件日志灌满。
现在：已经挂在同一议题上直接返回 `{ ok: true, duplicate: true }`，不写事件。
HTTP 响应也带上 `duplicate`。

### 验收回放脚本

新增 `scripts/accept-1641.mjs`：用生产同一条链路（planIssues → 候选映射 →
normalizeItem → applyItem）回放 0.164 实测的错误输出，18 项断言全过。

`npm test`：931 tests / 926 pass / 5 skipped。


## 0.164.1 — Issue Same-Match Veto

针对模型偶发误判 `same_issue`，加一层程序侧**保守否决**：只挡合并，不挡新建。

### 判据：语义锚点充分性（不是全局重叠阈值）

```
新议题 → 剥掉指代词/名词化/疑问词/讨论动作词
   ├ 什么都不剩 → 不构成独立议题 → 不建 Issue，Claim 保持 unanchored
   └ 有锚点 → 与目标议题共享锚点？→ 有：放行 / 无：降级为 uncertain
```

不用「重叠 ≥ 0.15」：`rs10`「缓存选哪个」重叠只有 **0.045**，但「缓存」是明确锚点，
阈值会误拒；而误合并那两组重叠是 **0.000**——问题不是重叠低，是根本没有讨论对象。

### 三种结果

| 裁决 | 动作 |
|---|---|
| `allow` | 正常合并 |
| `drop` | 不建 Issue，声明名映射 `null`，Claim 落成 `issueLinkStatus: "unassigned"` |
| `downgrade` | 建独立节点，带 `mergeVetoed: { reason, anchors, shared, targetId, ... }` |

`mergeVetoed` 单独存放，**不写进模型的 `judgment`**——原始输出不许被程序污染。

### 四轮真实模型跑分

| 轮次 | Recall | Precision | 误合并 | 否决次数 |
|---|---|---|---|---|
| 1 | 100% | 100% | 0 | 0 |
| 2 | 95.8% | 100% | 0 | 0 |
| 3 | 100% | 100% | 0 | 0 |
| 4 | 100% | 100% | 0 | 0 |

对比否决前（0.164）：四轮误合并 0/0/0/**2**，第四轮 Precision 92%。

**但要诚实：否决四轮里一次都没触发。** 这四轮模型自己没在歧义例上判 same_issue，
通过主要来自模型这次没犯错；否决器能不能挡住那两个错误，由确定性测试证明。

### 测试

新增 `test/issue-veto.test.mjs`（12 条，覆盖规格 6 类）。
`npm test`：929 tests / 924 pass / 5 skipped。


## 0.164.0 — Issue 语义判定契约 + 真实模型跑分

### 判定契约

`same_issue` 必须**同时**满足：讨论对象相同、决策事项相同、适用范围基本相同。
核心判断：已有议题的答案能不能直接回答新议题。
四条不决定身份的约束写进 prompt：Position 数值 / 说话人 / 立场相反 / 标题措辞。

每个议题新增结构化判定依据：`subjectMatch` `decisionVariableMatch` `scopeMatch`
`distinguishingDifference` `evidence`，随注册表节点留档（事后能回答"当时为什么判成新议题"）。

### 测试集

`scripts/semantic/issue-resolution-corpus.mjs`：**40 组 / 10 类**（同义改写、语序变化、
关键词省略、决策相同表达不同、主题相同决策不同、相关议题、多候选、数值相同议题不同、
数值不同议题相同、信息不足）。

入口 `npm run eval:resolution`，指标：Recall / Precision / **错误合并率** / 碎片化率 /
Uncertain 比例。

### 四次跑分（真实模型）

| 轮次 | Recall | Precision | 误合并 |
|---|---|---|---|
| 1 | 95.8% | 100% | 0 |
| 2 | 95.8% | 100% | 0 |
| 3 | 95.8% | 100% | 0 |
| 4 | 95.8% | 92.0% | **2** |

**主类稳定，`insufficient` 类不稳定。** 第 4 轮两组误合并：
「这个问题怎么处理」「要不要现在就定」——都是指代不明的短句。

### 可测量的成因

误合并那两组与已有议题的字符重叠都是 **0.000**，而合法合并最低是 0.045（rs10），
多数在 0.36~0.62。**模型是凭上下文指代入的，句子里没有一个实词重合。**

### 建议（本轮未实施）

程序侧**否决**：模型判 `same_issue` 后，若与目标议题字符重叠 < 0.15，降级为 `new_issue`
并记 `mergeVetoed`。只挡合并不挡新建，保守方向。这是把"阈值不能触发合并"反过来用——
阈值不适合做正面判定，但适合做否决。

### 边界

ID 分配、Position Registry、`normalizeIssueName`、四种 relation 语义、
每条消息一次调用、`summarize` 主入口 —— **全部未动**。

`npm test`：917 tests / 912 pass / 5 skipped。


## 0.163.0 — 议题配对语料与层③之前的基线（纯测量，不改行为）

启用第③层语义匹配**之前**，先用真实语料把当前能力量出来。

### 语料

素材来自 20 个真实房间里的 **67 条真实议题问题**，配成 **34 组**：
`same` 10 / `related` 10 / `different` 8 / `uncertain` 6。
**只有 `same` 应该合并**，其余三类全部是"不该合并"——误合并会把两个不同问题的
立场/冲突/决议混在一起，且无法回退。

语料自身也有闸门：规模、四类分布、标注理由必填、原始事故对 `ip01` 不许删。

### 基线

```
TP 1 / FN 9 / FP 0 / TN 24
漏合并 90.0% · 误合并 0.0%
```

当前层①（字符归一后全等）只接住了"只差一个问号"那一组。

### 阈值方案被证伪

| 阈值 | 误合并 | 漏合并 |
|---|---|---|
| 0.50 | 3 | 2 |
| 0.55 | 0 | 5 |

看起来 0.55 就安全了，但把交错摆出来：

| 覆盖率 | 标注 | 配对 |
|---|---|---|
| 0.547 | related | row 的来历 ⟷ 是否应合并 |
| **0.529** | **same** | **事故对：业务条数上限 ⟷ 业务上限** |
| 0.528 | related | Collective Memory 缺口 |
| 0.526 | same | 日志 jsonl 二选一 ⟷ 是否 |

**应合并最低 0.286 / 不该合并最高 0.547 —— 区间重叠。**
想接住事故对就得压到 ≤0.529，但 0.547 那条 related 会跟着并进来。
字符级相似度**根本不可能**分开这两类。

### 入口

`npm run eval:issues`（纯确定性，不需要模型）。**出现误合并退出码为 1。**

### 层③的验收标准（下一步）

误合并**必须 0**；漏合并从 90% 降到 ≤20%；`uncertain` 一律不合并；
每轮 ≤1 次模型调用且只在层①未命中时触发。

`npm test`：908 tests / 903 pass / 5 skipped。


## 0.162.0 — 把已有能力接上：证据链体检 + 补关联路由

0.161 交付的 `auditEvidenceChain()` 与 `linkClaimToIssue()` **只有测试在用**——
和当初 `issueRegistryBrief` 零调用点让整套设计空转是同一类问题。

### 1. `GET /muse-chat/api/diagnostics` 新增 `evidenceChain`

```json
{ "rooms": 20, "unassignedClaims": 3, "legacyTopic": 0,
  "danglingIssue": 0, "danglingPosition": 0, "badRooms": [] }
```

`unassignedClaims` 高是合法的；`danglingIssue` / `danglingPosition` 非零才是问题。

### 2. `POST /muse-chat/api/rooms/:id/memories/:memoryId/link-issue`

给未归属的主张补关联真实议题。成功后落盘，能解析出 Position 时一并返回。

### 3. 防复发

闸门新增 3 条：新能力必须有生产调用点；diagnostics 必须报体检；补关联路由必须校验并落盘。

`npm test`：900 tests / 895 pass / 5 skipped。


## 0.161.0 — 取消 `topic:` 伪 Issue 锚点，支持 Unanchored Claim

**没有 Issue 锚点的 Claim 必须保留，不拒收**——但不再允许 `topic:<tag>` 充当 issueId。

### 数据结构变化

```diff
- "issueId": "topic:logging"    // 伪造，注册表里永远查不到
- "positionId": "pos-3"         // 挂在伪议题下的 Position
+ "issueId": null               // 未归属，合法
+ "issueLinkStatus": "unassigned"
+ "topicHint": "logging"        // 只是线索，不参与身份匹配
```

### 下游行为

| 环节 | 未归属 Claim |
|---|---|
| 落库 | **正常**，不拒收 |
| Position | **不产生**（没有"回答哪个问题"就没有候选答案） |
| StanceEvent | 天然跳过 |
| 冲突检测 | 天然跳过 |
| `positionUnresolved` | 不打（未归属不是"解析失败"） |

### 新增

- `linkClaimToIssue(room, memoryId, issueId)`：补关联真实议题，
  **原样保留** claimId / claimedBy / quote / 来源，补上之后才解析 Position
- `auditEvidenceChain(room)`：区分「未归属」（合法）/「历史 topic:」/「真悬空」

### 历史数据统计

扫 20 个房间文件：`iss-N` **1277** 处、空串 124 处、`topic:` **0 处**。
那条兜底虽然写在代码里，但从未真正产出过数据——和 issueKey 一样是死路径。

### 测试

新增 `test/unanchored-claim.test.mjs`（14 条，覆盖规格 10 项），2 条既有测试按新契约改写，
闸门 +2。`npm test`：897 tests / 892 pass / 5 skipped。


## 0.160.0 — 删除 issueKey 幽灵字段（P3）

系统里曾同时存在两套「这条记忆在回答哪个问题」的表示：

```
Issue Registry ← 权威（iss-N）
   ↑ issueId    ← 注册表分配
   ↑ issueKey   ← 提取时写下的自由文本，sameTopic 还优先判断它
```

**但 `issueKey` 从来没生效过**：schema 不问、白名单不放行、`normalizeItem` 读到永远是空——
读它的代码在，喂它的管道不在。纯死代码，还让读者以为有多一层机制。

### 删除范围

- `memory.js`：删字段 + 去掉 `issueId || raw.issueKey` 兜底
- `memory-guards.js`：`sameTopic` 只读 `issueId`
- `validate.js`：去掉 `|| row.issueKey` 兜底
- 测试 fixture 从 `issueKey` 迁到 `issueId`（语义不变）

### 顺带修正一处过期注释

`sameTopic` 的注释还写着「没有 issueKey 时退到『共享标签 + 标题相似度』」，
但那段逻辑 v1.9 就删了（实测会误连）。注释与代码脱节比死字段更误导。

### 测试

fixture 迁移后 43 条全过，另加「遗留数据带 issueKey 也不影响判定」；
闸门 +2：代码里不许再出现 issueKey；`issueId` 不许带兜底。
`npm test`：881 tests / 876 pass / 5 skipped。


## 0.159.0 — 记忆的证据链：精确来源（P2）

真机房间 `fa69c127` 里 9 条记忆 **0 条**有 `sourceMessageId`——内容无法回到原话。

```
原始消息 → Claim / Fact → Position → StanceEvent
   ↑           ↑            ↑           ↑
 已有        断在这里     派生自claim   已有
```

### 方案：只做确定性反查

`quoteSupported` 本来就在做"quote 是否出现在这批消息里"的匹配，只差**返回是哪一条**。
新增 `sourcesOf(scoped, item)` → `{ ids, via }`：

1. 归属过滤：有 `claimedBy` 时只在该成员的消息里找（不能让反驳者的话冒充）
2. `quote` 前 24 字逐字命中
3. 命中不到 → `content` 前 16 字
4. 都没命中 → 空数组，标记 `sourceUnresolved: true`

**不让模型给 id**：零 prompt 成本、零编造风险。模型补充（综合型记忆才需要）
等有真实样本再加。

### 字段

| 字段 | 粒度 | 用途 |
|---|---|---|
| `sourceRefs` | 批次 | 粗锚点（结构事件当 `provenance`） |
| `sourceMessageIds` | **精确到条** | 证据链 |

### 顺带收敛了一处重复

`quoteSupported` 与 `sourcesOf` 现在共用一份匹配逻辑，闸门禁止各写一套。

### 测试

`memory.test` +5，`finalize-jobs` +2 端到端，闸门 +2。
`npm test`：878 tests / 873 pass / 5 skipped。


## 0.158.1 — 真机验证抓到的两个 bug

0.158.0 重启后跑真机验证，P1 本身通过了（记忆任务 `succeeded`、9 条记忆落库、
没有悬空 issueId），但带出两个新问题：

### ① 议题记忆的标题变成 `iss-1`

`planIssues` 的 `bind()` 往 `mappings` 里 push 时**漏了 `question`**，
`finalize` 物化 issue 记忆时 `normalizeIssue({ id, question: undefined })`
回退到 id —— 于是「单次检索的业务上限定为多少条」变成了标题 `iss-1`。

### ② 孤儿 Position（pos-2 / pos-3）

`resolvePosition` 跑在**准入校验之前**：一条 claim 因为「没有 claimedBy」被丢弃，
它创建的 Position 已经进了注册表，变成**没有记忆引用的孤儿方案**。

顺序改成：准入校验 → quote 核对 → **Position 注册** → 落库。

两处都加了闸门：准入必须排在注册之前；映射必须带 question。
`npm test`：869 tests / 864 pass / 5 skipped。


## 0.158.0 — 议题关系错误不再丢弃整批记忆（P1）

真机房间 `02619cfb` 上，一条议题关系违约让整个记忆任务抛错，**一条记忆都没写进去**。
关系是"锦上添花"——用它否决一整轮提取，代价完全不成比例。

### 新的顺序

```
模型输出 → 内容校验 → 合法记忆保存 → Issue ID 分配 → 关系解析
                                              ├ 合法 → 建立关系
                                              └ 非法 → unresolved + warning
```

### 两阶段 `planIssues()`

必须先给本批所有议题分配稳定 id，再解析关系——否则 `B related→A` 里 A 排在后面时就对不上。

| 输入 | 结果 |
|---|---|
| 后向引用 `B related→A`（A 在后） | ✅ 正确建立关联 |
| 链式 `C same→B, B same→A` | 收敛成一个节点 |
| 环 | 各自建节点 + `relationUnresolved` |
| 非法/缺失关系 | 建节点 + `relationUnresolved: <原因>` |

### 两条硬要求

- **不产生悬空引用**：`planIssues` 返回 declaredId → 真实 issueId 的映射，候选改用它
- **不静默把 same_issue 改成 new_issue**：节点上一直挂着 `relationUnresolved` + `relationError`，
  同时 `room.issueRelationProblems` 保留 warning

### 失败边界

关系违约从「抛错 → 整轮丢失」改成「标记 + warning → job succeeded」。
`room.issueRelationRetries` 不再需要，已移除。

### 测试

`issue-registry` +4 两阶段用例，4 条旧用例改写成新契约；`finalize-jobs` +1 端到端；闸门 +2。
`npm test`：865 tests / 860 pass / 5 skipped。

### 没改

`resolveIssue` 保留为单议题 API（内部同样降级）；历史房间丢失的那一轮不会自动补。


## 0.157.0 — Position ID 单一所有权（P0）

架构审计里最明确的数据完整性 bug：**两个模块都认为自己有权创建 Position ID**。

```
positions.js  pos-${positionSeq}        ← Registry，权威
memory.js     pos-${issueId}-${key}     ← positionIdOf()，兜底
```

兜底造出的 id **不在 `positionRegistry` 里**——记忆带着一个查不到方案的 positionId，
属于悬空引用（`stanceSnapshot` / `positionRegistryBrief` / `positionSupport` 全按注册表查）。

### 规则

**Position ID 只能由 Registry 分配。** `resolvePosition()` 返回 null 时不生成 id：

| kind | 结果 |
|---|---|
| `fact` / `lesson` / `open` | 本来就不该有 —— 不分配、也不标记 |
| `claim` / `decision` 解析成功 | 用真实 id |
| `claim` / `decision` 解析失败 | **保留记忆内容**，标 `positionUnresolved: true` |

### 改动

- 删除 `positionIdOf()`
- `finalize` 移除兜底；顺手删掉未使用的 `findDuplicatePosition` 导入
- 测试 fixture 改用测试内的 `pid()`，不再暗示生产代码有第二条分配路径

### 影响面

`recordStanceChange` 本来就有「没有 positionId 就跳过」的保护，所以未解析的方案
不会产生立场事件；`client.js` 不读 `item.positionId`。历史记忆不迁移。

### 测试

`finalize-jobs` 新增 3 条端到端用例，闸门新增 2 条。
`npm test`：855 tests / 850 pass / 5 skipped。


## 0.156.0 — 修：同批声明内的议题引用被判非法，整轮记忆作废

0.155.0 真机验证时记忆任务直接失败：

```
议题关系不合法：matches-unknown:检索条数上限:from+size 窗口限制取什么值
```

模型一次声明了两个议题，第二个用 `related_issue` 指向**同批的第一个议题 id**
（注册表里还没有它，因为它也是这次才建的）。我的校验只认注册表 → 判非法 →
抛错 → **整轮记忆抽取作废**。

**太严的校验比没有校验更糟：本来只是少一层关系，结果一条记忆都没写进去。**

### 修复

- `checkIssueRelations()` 接受**同一份输出里**声明的议题 id 作为合法目标
- 自引用（`matches === 自己的 id`）仍然拒，新增 `matches-self`
- `recordMemories` 解析时把「同批 id」映射成已分配的稳定 issueId 再交给 `resolveIssue`

### 用真机失败的那份 payload 复验

```
修复前：matches-unknown:检索条数上限:from+size 窗口限制取什么值
修复后：[]  （校验通过）
  检索条数上限     → iss-1 (new_issue)
  from+size窗口取值 → iss-2 (related_issue)
  注册表：iss-1 / iss-2(relatedTo=iss-1)
```

### 测试

`issue-registry` 新增 3 条：同批引用合法、自引用被拒、跨批未知 id 仍被拒。
`npm test`：853 tests / 848 pass / 5 skipped。


## 0.155.0 — Position 准入门槛（P4.3）

真机房间 `44f67cc4` 里 6 个 Position 有 4 个是脏的。根因不是标题写得不好，
是**准入没有门槛**——`recordMemories` 对所有记忆都调 `resolvePosition`。

### 三道门槛

1. **kind 门槛**：只有 `claim` / `decision` 才可能是 Position。
   真机上一条 `fact`「max_result_window 默认值是 10000」被注册成了 pos-4——
   事实是世界的真相，不是候选方案，不该有"谁支持谁反对"。
2. **元陈述门槛**：`identity` 为空、且标题是"讨论里缺什么"（未定义/未确认/待定…）时拒绝，
   写入 `room.positionRejected` 留痕。**双条件**——带数值的陈述即使措辞含糊也放行。
3. **身份匹配容忍缺单位**：占位符单位（`-` `无` `n/a`）归成空；第①层用
   `identityCompatible()`，一边没单位就不构成区分（`5 分钟` vs `5 秒` 仍分开）。

### 效果

脏 Position 3 个消失：两个 `fact` 不再创建、一个元陈述被拒绝。

### 测试

`position-registry` 新增 6 条，闸门新增 2 条。
`npm test`：850 tests / 845 pass / 5 skipped。

### 没修

"举例说明但带数值"（pos-6）拦不住，属于语义判断；
issueId 为空的上游问题仍在；定性方案碎片化（第③层）未解决。


## 0.154.0 — 立场事件统一事实来源（P4.2）

P3.4 审查的三条结论，这一版全部修掉：

1. 两条链路各自直接写正式事件 → 现在都先过 **`arbitrateStance()`**
2. `beliefs` 在事件之前被改写 → 仲裁**搬到数值写入之前**
3. 结构事件丢失消息级溯源 → 补 `provenance`（取 **`sourceRefs`**，实测 `sourceMessageId` 是 0/9 空）

### 事实的键

`factKey = member::from->to`。Position 只属于一个 Issue，所以这个键隐含议题范围。

### 裁决规则（确定性，不猜）

| 条件 | 结果 |
|---|---|
| 同 `factKey` 已有事件 | 不新增，**合并来源** |
| 反方向已存在 | 两条都留，标 `contested` 并共享 `arbitrationGroup` |
| 无可回溯消息 | 接受，标 `evidenceLevel` |

**不自动裁决方向冲突**：结构说 A→B、语义说 B→A 时自动选一个等于用无依据的规则覆盖证据。

### 合并语义

- 结构先到、语义后到 → 事件保留，补 `delta`/`quote`/`sourceMessageId`，`sources` 变两者
- 语义先到、结构后到 → 事件保留，只补 `sources`

**数值只归语义链路**：即使合并，这次语义证据也要被采纳，否则结构先记的改口永远没有 log-odds。

### 测试

`stance-events` 新增 3 条，闸门新增 3 条（先仲裁、仲裁在数值前、溯源用 sourceRefs）。
`npm test`：842 tests / 837 pass / 5 skipped。

### 已知代价

同一对 A→B 后期第二次真实发生（A→B→A→B）会被当成重复。这个问题仲裁之前就存在，
要修需要「当前站在哪」的状态机。


## 0.153.0 — 立场记录两条链路：权威划分与合并读取（P4.1）

系统里并存两条立场记录链路，真机上同时看到 `stance/updated` 与 `stance/changed`。
本轮把关系定清楚（详见 `docs/specs/p4.1-stance-authority.md`）：

| | 立场裁判（语义） | 记忆位移（结构） |
|---|---|---|
| 触发 | 模型逐条读发言 | 程序比对 Position 位移 |
| 事件 | `stance/updated` / `stance/switch_support` | `stance/changed` |
| 带 log-odds | ✅ | ❌ |

### 权威划分

1. **`beliefs` 的数值只归语义链路**。结构链路没有强度信息，编一个默认强度就会与语义链路
   对同一次改口重复累计；而"换了个方案"不等于"说服力更强"。`stance/changed` 永不修改数值，
   `rebuildBeliefs()` 也显式跳过它。
2. **「他改过主意」归两条链路的并集**。只有结构 = 模型漏判但程序兜住了；只有语义 = 读懂了但
   没形成新 Position；两者都有 = 强证据。
3. **消费方只读 `stanceTimelineOf()`**：同一 member、同 from→to 的改口合并成一条，
   `sources` 列出谁报的；按时间正序；按方案过滤时 from 与 to 都命中。
   原始 `stanceHistoryOf()` 保留给排查。

### 新增字段（追加，向后兼容）

- `source`: `semantic` / `structural`（旧事件缺省按类型推断）
- `factKey`: `member::from->to`，两条链路算出同一个值，用于合并

### 为什么没有合并成一种事件

两者携带的信息不同（语义有 delta，结构只有标题）；保留 `sources` 本身就是指标
（模型有没有读懂）；且旧事件没有 source，合并会需要一次性迁移，与"不迁移历史数据"冲突。

### 测试

`test/stance-events.test.mjs` 新增 6 条，含「结构事件不影响 belief 数值、重建也不产生条目」。
`npm test`：840 tests / 835 pass / 5 skipped。


## 0.152.1 — 真机发现第三个事件类型 `stance/changed`

0.152.0 真机跑完发现 `room.stanceEvents` 里同时有 **三种** 事件：

```
stance/updated   ×4   信念裁判（beliefs.js，带 log-odds）
stance/changed   ×2   记忆位移（memory.js 的 recordStanceChange，带 from/to、不带 log-odds）
```

也就是说系统里有**两条并行的立场记录链路**：

| 链路 | 触发 | 事件类型 | 带 log-odds |
|---|---|---|---|
| 立场裁判（模型） | finalize 里逐条判断 support/oppose/switch | `stance/updated` / `stance/switch_support` | ✅ |
| 记忆位移（程序） | 同一成员在同一议题下的 Position 变了 | `stance/changed` | ❌ |

两条互补：模型漏判时记忆位移仍能留下改口痕迹。但我在 P3.1 里写的是「事件类型只有两种」——
那句话只对 `beliefs.js` 成立，**对整个系统是错的**；当时那条源码闸门也只扫了 beliefs.js，
所以给了假的安全感。

### 修复

- `STANCE_EVENT_TYPES` 补上 `CHANGED`，注释写清三条来源
- `memory.js` 改用常量，不再写裸字符串
- 闸门改成扫三个文件，且**只盯 `type: "stance/..."` 赋值**（doc 注释里的反引号不算）
- 测试断言枚举正好三种

### 这次真机验证的其余结果

| 项 | 结果 |
|---|---|
| IntentRouter（4 场景 + Topic 落地） | **12/12** |
| Issue Registry 端到端 | **4/4**：registry `1→1→1→2`，`iss-2` 带 `relatedTo=iss-1`，无「本场讨论」假节点 |
| Claim/Position 写入 | 9 条记忆里 4 条带 `claimId`、7 条带 `positionId`；**Position 标题全部不含说话人** |
| propose 等价校验 | `positionReuseLog` 命中 1 次（真的拦下了一个"其实已有方案"） |
| 冲突组 | 0 个——本次讨论里 `iss-1` 只有一条 claim，没有可对立的一对（数据稀疏，不是判定失败） |

`npm test`：834 tests / 829 pass / 5 skipped。


## 0.152.0 — 冲突检测与 Belief 一致性验收（P4）

行为未改，只加验收。要回答：**最终记忆可不可信？**

### 确定性层（15 条，全过）

冲突判定矩阵：同 Issue 数值不同 → `different-values`；同 Issue 数值相同 → 不冲突；
一方明确反对 → `opposing-stance`；跨 Issue / fact / lesson / open 都不算。
分组：对立两条连成同组并双双 challenged/open，一致的两条不连组。
Belief 一致性：支持不同方案的人立场相反；改口后领先方案会切换。
可信度：冲突标记不改写 `claimedBy` / `quote`。

### 真实模型层（3 条，全过）

| 用例 | 期望 | 实际 |
|---|---|---|
| 同一议题两人主张 200 / 20000 | 1 个冲突组 + 双方 challenged | ✅ |
| 两人都支持 200 | 不能有冲突组 | ✅ |
| 缓存与日志（不同议题） | 不能连成冲突组 | ✅ |

**准确率 100%，漏判 0，假阳性 0。** 每条 claim 都校验了 `claimedBy` + `quote`。

### 顺便纠正一个自己的误解

我原本断言「有 1 个问题」提取不到数字，实测是 `["1个"]`。规则其实是
**孤立的一位数不算约束（避免把序号当阈值），带单位的一位数算**。
测试改成反映真实规则，而不是改代码迎合我想当然。

### 已知边界

`linkConflict` 只连第一条命中的对立方——三个以上互斥方案时分组依赖处理顺序，没测没修。
纯定性对立（「用 Redis」vs「用本地 LRU」）没有数字也没有反对措辞时会判不出冲突，
这是有意保守，也是漏判风险。

新增 `test/conflict-detection.test.mjs`（15）+ `test/conflict-eval.test.mjs`（闸门）+ `npm run eval:conflict`。
`npm test`：833 tests / 828 pass / 5 skipped。


## 0.151.0 — propose 等价校验 + Belief 派生（P3.2 补丁 / P3.3）

### ① propose 先查等价方案（补 P3.2 的概率性误报）

P3.2 测出"其实已有方案"偶尔被判成 `propose`（8 条里偶发 2 条）。一旦照它新建，
Position 凭空多一个，"他改过主意"也跟着丢了。

新增 `equivalentPositionOf()`：新建之前先问注册表有没有等价方案。
**只服务 propose 这一条路径**——四层匹配优先级是 P2 冻结契约，一行不动。

规则保守且确定性：同名（对称剥离「改为/设为/定为」）/ 包含（≥4 字）/ 二元组覆盖 ≥0.8；
但**数字集合不同一律不等价**（`上限 200 条` 与 `上限 20000 条` 覆盖率很高却是互斥方案）、
跨 Issue 不等价、过短串不参与。复用记进 `room.positionReuseLog`，可观察真实误报率。

### ② Belief 明确为派生状态

| 能力 | 函数 | 说明 |
|---|---|---|
| 可重建 | `rebuildBeliefs()` | 取事件记录的 `logoddsAfter`，**不重算 delta**（重算会叠加） |
| 可审计 | `reconcileBeliefs()` | 比对增量状态与重放结果；不一致说明有人绕过事件改 beliefs |
| 历史 | `stanceHistoryOf()` | 改口同时按 from 与 to 命中，否则"他撤回了我"在对方历史里看不到 |

### ③ 两处一致性问题

- **原子性**：改口先全部校验（from/to 已登记、同 Issue、幂等）再一起提交；任一边没登记则两边都不动。
- **算术一致**：`applySwitch` 以前不应用锚定，`applyArgument` 应用 → 现在统一（默认 anchoring=0，行为不变）。

### 测试

+6 条等价校验、+12 条 `belief-derivation`、+2 条闸门。
`npm test`：817 tests / 813 pass / 4 skipped。

## 0.150.1 — 立场变化提取验集（P3.2）

行为有两处 prompt 收紧，其余只加验收。

### 重点指标

用户点名要查的错误模式：**「撤回 A、支持 B」被判成一个全新的 Position**（`kind: "propose"`）。
一旦发生，Position 凭空多一个，"他改过主意"从轨迹里消失。

### 语料 8 条

初次支持 / 重复支持 / 明确反对 / **纯撤回（无转向目标）** / **A→B** / **B→A** /
多人支持同一方案 / 同一成员跨 Issue 表态。

### 结果

| 指标 | 收紧前 | **收紧后（连续三轮）** |
|---|---|---|
| 用例通过 | 6/8 | **8/8 · 8/8 · 8/8** |
| 期望命中 | 84.6% | **100%** |
| 新方案误报 | 2 次 / 8（≈8%） | **0 次** |

### 修掉的两个 prompt 缺口

1. **纯撤回被判成"没发生"**：prompt 只写了「撤回 A、支持 B」，没说撤回但没有目标时怎么办 → 补「仍是对该方案 oppose」。
2. **一条消息跨两议题时两个表态归到第一个** → 补「每个方案各出 1 条，positionId 分别对应」。

### 修掉的第三个问题是我自己的

s08 一直报失败，打印原始输出才发现**模型是对的**（给了 pos-1 和 pos-3），
是我的评分器按 `messageId+member` 用 `.find()` 取第一条，导致"期望 pos-3"永远匹配到 pos-1。

改成按「messageId + member + kind + positionId/from/to」整体匹配。这已经是这个系列第三次
「评分口径的错被判成模型缺陷」——**先看 raw 再改代码**。

### 概率性说明

收紧 propose 边界前，误报是**概率性**的（s01 单独重复 6 次全是 support）。
三轮零误报只说明当前 prompt 下没再出现，不能证明根除。根治需要第③层语义匹配，
或给 `propose` 加一道"是否已有等价方案"的校验。

新增 `test/stance-eval.test.mjs`（闸门，默认跳过）+ `npm run eval:stance`。
`npm test`：797 tests / 793 pass / 4 skipped。

## 0.150.0 — StanceEvent 数据模型（P3.1）

立场是**可审计的事件流**，不是会被覆盖的当前值。本阶段只做数据模型与确定性规则。

### 事件类型

```ts
"stance/updated"         某人针对一个 Position 的一次表态
"stance/switch_support"  某人改口：from 撤回、to 增加（双引用，一次事件表达因果）
```

新增 `STANCE_EVENT_TYPES` 常量，源码闸门禁止再写字符串字面量。

### 补上的两个缺口

**① 重复事件幂等（新增）**

`finalize` 会重试（真机实测 attempts 到过 5）。同一条发言被重复应用，log-odds 就会双倍
累计——**立场变成"说过两次就更强"**，与"说得更重"无法区分。

现在用 `room.stanceAppliedKeys` 记录「谁 · 哪条发言 · 哪个方案 · 什么方向」。
三种"重复"被刻意分开处理：

| 情形 | 结果 |
|---|---|
| 同发言 + 同方案 + 同方向 | 吃掉（重放） |
| 同发言 + 不同方案 | 两条都要 |
| 不同发言 + 同方案 | 两条都要（第二次表态确实更强） |

**② 同 Issue 校验（新增）**

改口必须发生在同一议题内。跨议题的「A 撤回、B 支持」不是改口，是两个独立表态被模型拼在
一起；硬记成 switch 会把两条无关的立场轨迹串起来。现在拒收并记 `stanceRejections`
（`cross-issue-switch`）。任一边没挂议题时不拦——信息不足不猜。

### 测试

新增 `test/stance-events.test.mjs`（17 条），覆盖事件类型 / 双引用 / 追加不覆盖 /
同 Issue / 坏事件过滤 / 幂等。加 3 条源码闸门。

`test/beliefs.test.mjs` 里一条 fixture 用同一个 `sourceMessageId` 造两次表态，被新的幂等
正确吃掉 → 改成两个不同消息 id。这是契约变更，不是测试将就。

`npm test`：796 tests / 793 pass / 3 skipped。

## 0.149.0 — Claim / Position 写入层解耦（P2.1）

0.148.1 只是"摘人名"止血，还依赖 prompt 保证标题干净。这一版把解耦落到**写入层**。

### 数据模型

```ts
Position { positionId, issueId, title, subject?, value?, unit?, identity, proposedBy?, provisional? }
Claim    { claimId, positionId, claimedBy, stance, quote }   // 由 claim/decision 记忆投影
```

- `title` 只描述方案本身：不含说话人、不含理由、不含态度词
- `claimedBy` **只**在 Claim 上，绝不从 title 推断
- `proposedBy` 仅记录最初提出者，不参与身份判定
- `claimId`：新数据由程序分配，老数据用记忆 id 兜底

### 改了什么

- `memory.js`：`normalizeItem` 在写入层摘掉已知成员名（`ctx.speakerNames`）；新增 `claimId` 与 `claimOf()` 投影
- `finalize.js`：唯一的 `normalizeItem` 调用点传入说话人名单；Position 带上 `proposedBy`
- `prompts.js`：title 规则收紧——**不写理由、不写态度词**（这是本轮真正解决碎片化的一条）
- 新增 13 条确定性测试 + 2 条源码闸门

### 效果

| 指标 | 0.148.0 | **0.149.0** |
|---|---|---|
| Position 验集 | 4/4（含 1 个已知缺口） | **8/8** |
| 碎片化率 | 1.17 | **1.00** |
| 错误合并 | 0 | **0** |
| Claim 归属准确率 | 未测 | **100%** |
| P1 记忆基线 | 93.5% | **100%** |

中途 8 条只过 5 条，暴露两个真问题，都是**标题承载了方案之外的内容**：

- `日志用 jsonl` vs `日志用 jsonl 便于检索` —— 理由因人而异
- `日志用 jsonl` vs `倾向日志用 jsonl` —— 态度词

修完 p04 那个「定性方案缺身份属性」的已知缺口也顺带消失。

### 读取端兼容

没有一处从 title 推断 speaker：`positionRegistryBrief` 只喂立场裁判、`client.js` 直接渲染
`claimedBy`、历史记忆靠 `claimOf()` 兜底（`positionId` 留空、`stance` 为 `unknown`）。
**不迁移历史数据。**

`npm test`：775 tests / 772 pass / 3 skipped。

## 0.148.1 — Position 不再包含 Speaker（数据模型修正）

模型把说话人写进了方案标题：

```
pos-1「技术架构师主张上限 200 条」
pos-2「风险分析师主张上限 20000 条」
```

两个方案本来就不同，所以短期看不出问题。但**数据模型层级错了**：

> Position 是方案本身；「谁提出 / 谁支持」属于 Claim。

说话人进标题会污染第 ② 层（规范化名称匹配）。三组实测对照：

| 场景 | 结果 |
|---|---|
| 有约束，两人提同一方案 | ✅ 身份三元组命中 |
| **无约束，两人提同一方案** | ❌ **碎成两个 Position** |
| 同一人换说法 | ❌ 又建一个 |

第二行最严重：同一个方案只因为换了个人说就变成两个，此后「谁支持谁 / 谁改口」全部接不上。

### 改了什么

- `positions.js` 新增 `stripSpeakerNames()`：名称匹配前摘掉**已知成员名**（来自 `room.participants`，精确子串，不猜语义）
- 新增 `proposedBy` 字段：只记录最初提出者，**不参与身份判定**
- `memorySystem` 明确 title 只描述方案本身，给了反例与正例
- 加两条源码闸门：必须调 `stripSpeakerNames`；身份三元组里不许出现 speaker / proposedBy / claimedBy

### 效果

```
改前：pos-1「技术架构师主张上限 200 条」
改后：pos-1「上限 200 条」
```

- P2 验集：4/4，碎片化率 1.17（不变）
- **P1 记忆验集：93.5% → 96.0%**（position 维度 8/9 → 9/9），无回归

### 边界

`stripSpeakerNames` **只摘人名，不做语义归一**。所以「主张日志用 jsonl」和
「建议日志采用 jsonl 格式」摘完人名仍然不同 → 仍判两个方案。
谓语差异属于语义，留给未启用的第 ③ 层（模型辅助），见 position-baseline.md 第四节。

`npm test`：762 tests / 759 pass / 3 skipped。

## 0.148.0 — Position Registry 验集（P2）

行为未改，只加验收。要防的是**方案身份碎片化**：同一个方案换个说法就变成新 Position，
于是「谁支持谁」「谁改口了」永远接不上。

### 新增

| 文件 | 作用 |
|---|---|
| `test/position-registry.test.mjs` | 13 条确定性单测：四层优先级 / id 分配 / 跨 Issue 不合并 |
| `scripts/semantic/position-corpus.mjs` | 4 条多轮用例 |
| `scripts/semantic/position-runner.mjs` | 逐轮跑真实抽取并按 finalize 的顺序落库 |
| `scripts/position-eval.mjs` / `npm run eval:position` | 独立跑分 |
| `test/position-eval.test.mjs` | 闸门（默认跳过） |

指标：**碎片化率 = 实际 Position / 期望 Position**，门槛 1.35。
判据是集合层面的（涨没涨），不去猜"哪条对应哪条"——猜对应关系本身就是碎片来源。

### 基线：4/4 通过，碎片化率 1.17

| 用例 | 期望 | 实际 |
|---|---|---|
| 同一方案换说法（同数值） | 1 | 1 ✅ |
| 对立方案（200 vs 20000） | 2 | 2 ✅ |
| 跨议题同名 | 2 | 2 ✅ |
| 完全重复的陈述 | 1 | **2** ⚠ |

### 已知缺口（显式记录，不静默）

**定性方案没有身份属性**：`identity` 由 `subject|value|unit` 组成，
纯文字方案（如「日志用 jsonl」）identity 为空，只能退化到标题匹配；
模型每次重述都重新命名 → 每轮新建。

修法要启用第 ③ 层（模糊/模型辅助），但那需要一次模型调用，且必须先有
**过度合并**的反例语料——两个对立方案被合成一个比碎片更糟。
所以本轮只测不管，缺口写进用例的 `knownGap` 字段，闸门每次都会打印。

`npm test`：756 tests / 753 pass / 3 skipped（三条真实模型测试默认跳过）。

## 0.147.2 — 记忆抽取验集（P1）

行为未改，只加工具。0.147.1 之前我们只证明了「记忆规则到达了模型」，
**没有证明记忆记得对**——这一版补上客观基准。

### 新增

| 文件 | 作用 |
|---|---|
| `scripts/semantic/memory-corpus.mjs` | 5 条真实讨论 + 期望（议题/主张/数字/对立双方/元讨论） |
| `scripts/semantic/memory-runner.mjs` | 确定性评分器，8 个维度 |
| `scripts/memory-eval.mjs` | 独立跑分 CLI |
| `test/memory-eval.test.mjs` | 闸门测试（默认跳过，`MUSE_SEMANTIC=1` 才跑） |
| `npm run eval:memory` | 入口 |

评分**全部用确定性规则**，不用模型打分——否则"质量"会变成另一个模型的主观意见。

### 基线：平均 93.5%（5 条用例 / 24 项检查），门槛 85%

| 维度 | 结果 |
|---|---|
| issue / number / keepBoth / clean / relation / noFakeConflict | 全过 |
| position | 8/9 |
| **fact** | **0/1** |

### 基线暴露的两个真实缺口

1. **对立主张被记住，但关键数字没跟过来**：`20000` 出现在别人的记忆里，
   风险分析师自己那条没带数字 → 论据与主张脱钩。
2. **事实类漏记**：`search.max_open_scroll_context 默认 500` 没落成 `fact`（大概率写成了 claim）。
   这是分类问题，不是漏记。

两个缺口都记在 `docs/specs/memory-baseline.md`，暂不修——
先有基准，再谈改动。

`npm test`：742 tests / 740 pass / 2 skipped（两条真实模型测试默认跳过）。

## 0.147.1 — 真机回归：模型直引稳定 id 被当成新议题

0.147.0 接通 brief 之后，模型会直接把它看到的 `iss-1` 写进记忆的 `issueId`——**这是对的行为**，
但落库的兜底分支把"没在 issues 里声明过的名字"一律当新议题，于是注册表里冒出
`question: "iss-1"` 这种节点（真机实测：一次讨论后 registry 从 1 长到 4）。

修复：兜底前先看 `candidate.issueId` **是不是注册表里已存在的稳定 id**，是就直接复用并更新
`lastSeenAt`，不建节点。真正没声明的临时名仍然给稳定 id（否则记忆失去锚点），
但会写进 `room.issueRelationProblems`（`undeclared-issue:` 前缀），不再只留在返回值里丢掉。

### 真机实测（0.147.0，一次完整讨论 + 自动整理 + 手动 Finalize）

| 步骤 | 注册表 | 结论 |
|---|---|---|
| 第一次提取 | 1 | 正常建 iss-1 |
| **同一议题换个说法再提取** | **1（没增长）** | 核心 bug 已修：不再拆出 iss-2 |
| 配套但不同的问题 | 2 | 正常新建 |
| 手动 Finalize | **4（应当 2）** | ← 就是这个 bug，0.147.1 修 |

另外确认：`room.issueRelationProblems` 为空（没有契约降级）、注册表里**没有**「本场讨论」假节点。

### 测试

新增 2 条：稳定 id 直引用不建节点；未声明名字仍给锚点且降级可观测。
`npm test`：731 tests / 730 pass / 1 skipped。

## 0.147.0 — 接通 Issue Registry 语义解析链路（P0）

设计的四分支议题解析（`same_issue / related_issue / new_issue / uncertain`）**从来没有生效过**：

- `issueRegistryBrief()` 导出了但**零调用点**，模型从未见过已有议题；
- `memorySchema()` 里没有 `relation` / `matches` 字段，模型**没有渠道**表达判断；
- `memorySystem()` 没要求先对账；
- `resolveIssue()` 对缺失的 relation 默认 `new_issue`，于是"模型没按 schema 输出"和
  "模型明确说是新议题"在代码里无法区分。

实际生效的只有 `normalizeIssueName()` 的字符级全等去重。真机后果：同一议题被拆成
`iss-1` / `iss-2`（措辞多了一句「各自说清理由」），还凭空多出一个 `iss-3 本场讨论`。

### 修了什么

| 位置 | 改动 |
|---|---|
| `issues.js resolveIssue` | **禁止静默默认**：relation 缺失/非法、`matches` 缺失或指向不存在 → 返回 `ok:false`，不建节点 |
| `issues.js` | 新增 `checkIssueRelations()`：落库**之前**校验，保证重试不留半截注册表 |
| `issues.js issueRegistryBrief` | `slice(-12)` → 按与当前文本的字符重叠排序后截断，相关的老议题不再掉出视野；新增 `issueBriefText()` |
| `issues.js` | 别名只在**确认 same_issue 之后**写入，且去重 |
| `prompts.js memorySchema` | issues 增加必填 `relation` / `matches` |
| `prompts.js memorySystem` | 先对账再新建；`related_issue` 给出可操作判据（依赖/配套关系）；明确「讨论要求不是议题身份」；禁止自己编 `iss-N` |
| `prompts.js` | `summaryBody` / `memorySupplementBody` 支持 `issueGuide`，正文出现【已有议题】 |
| `finalize.js` | 主提取与**补充提取**都**现取** brief（不重用快照）；relation 违约先失败一次（不写库），第二次才显式降级并记录到 `room.issueRelationProblems` |
| `finalize.js` | `topic:` 兜底标记**分支处理**：直接跳过、绝不交给 `resolveIssue`（真机上 iss-3 的成因）；顺手删掉 425 行 `continue` 之后的 5 行死代码 |

自动整理与手动 Finalize 本来就共用 `summarize()`，只是 `shouldRun` 门槛不同 ——
现在两条路径共用同一份 schema/提示词/校验契约。

### 真实模型输出（`deepseek-flash`，预置 iss-1 / iss-2）

| 场景 | 期望 | 实测 |
|---|---|---|
| 同义 + 加了「各自说清理由」 | same_issue / iss-1 | `same_issue` `matches=iss-1` ✅ |
| 上限定了之后深翻页用 search_after 还是 scroll | related_issue / iss-1 | `related_issue` `matches=iss-1` ✅ |
| 发布窗口排周几 | new_issue / 空 | `new_issue` `matches=""` ✅ |
| 要不要顺带把索引重建也做了 | uncertain 或 new_issue | `new_issue`（保守新建，合格） |

`related_issue` 一开始判不出来（模型给了 new_issue）：原来的定义「主题相近」太主观。
改成可操作判据「**解决 A 之后自然会问 B**（实现方案/前置条件/监控手段/后续步骤）」后稳定命中。

### 测试

新增 `test/issue-registry.test.mjs`（16 条），覆盖需求里的 10 项：
标点不同全等命中 / 加讨论要求判 same_issue 并登记别名 / related / new / uncertain /
matches 指向不存在 / relation 缺失不静默新建 / 补充提取读到新注册表 / 两条路径同契约 /
超过 12 条时相关议题不丢。另含「topic: 不能污染注册表」的防回归。

`npm test`：729 tests / 728 pass / 1 skipped。

## 0.146.3 — 根因确认：推理开启时 system prompt 被改写成 `developer`，网关整段丢弃

0.146.2 里我判断「宿主不传 system 字段」。**那个结论是错的**，本轮用暗号法和控制变量实验推翻了自己：

`pi-ai` 决定指令角色的那一行（`dist/api/openai-completions.js:905`）：

```js
const instructionRole = model.reasoning && compat.supportsDeveloperRole ? "developer" : "system";
```

而 `supportsDeveloperRole` 对标准端点（非 OpenRouter）默认 **true**（`:1274`）。
所以只要是**推理模型**，system prompt 就会以 `developer` 角色发出去。

暗号实测（同一句话、同一模型，只改 role 和 reasoning_effort）：

| reasoning_effort | 指令长度 | role=`system` | role=`developer` |
|---|---|---|---|
| none | 短 | 遵守 ✅ | 遵守 ✅ |
| none | 长 | 遵守 ✅ | 遵守 ✅ |
| **low** | 短 | 遵守 ✅ | **忽略 ❌** |
| **low** | 长 | 遵守 ✅ | **忽略 ❌** |

**开了推理 + developer 角色 → gateway 网关把这段消息整段丢掉。** `system` 永远有效。

影响范围正好是「五条调用路径」：`callJson` 派生的记忆抽取、立场抽取、记忆补漏、关系抽取、结论生成，
以及 `verifyConclusion` 的两条流。它们都用 `lowestReasoningEffort`（gateway 上取到 `low`），
所以**这些提示词里的规则一直没生效**，而输出仍然是合法 JSON，从结果上看不出来。

### 修复（两层，都在公共位置，五个业务模块一行没改）

1. **适配器字段映射**（根因）：profile 里给 `gateway` / `gateway-staging` 加
   `compat: { supportsDeveloperRole: false }` → 始终用 `system` 角色。
2. **共享调用层兜底**：`util.withInlineSystem()` 把 `system` 同时内联进第一条 user 消息，
   `openStream` 统一应用。适配器以后无论改成什么角色，指令都不会丢。

### 新增回归测试

`test/system-passthrough.test.mjs`（7 条）：内联、幂等、纯函数、`openStream` 转发，
以及一条**源码级守卫**——`finalize.js` 里每个 `callJson` / `openStream` 调用点都必须传 `system`，
以后新增调用点忘记传会直接失败。

`npm test`：713 tests / 712 pass / 1 skipped。

## 0.146.2 — 判据没送到模型（**结论已于 0.146.3 更正**）

0.146.1 修完 provider/model 之后，真机上 `大家深入讨论一下这个架构` 已经能正确判成 topic 并真的
跑起 Topic，但 `深入分析一下这个架构` 变得**不稳定**：同一个房间连发 5 次，`topic` 4 次、`response` 1 次。

同一条句子用直连网关跑 5 次是 `response` 5/5，所以不是采样噪声。做了个 A/B：

| 同一句话、同一模型 | 结果 |
|---|---|
| 带判据 | `response` 3/3 |
| 不带判据（只有正文） | `topic` 3/3 |

生产的表现和不带判据那一组一致 → **`llm.stream` 的 `system` 字段并没有送到模型**。

这个 bug 特别难发现，因为 `intentBody` 自带输出结构，少了判据照样能吐出**合法 JSON**——
格式对、判断错，`degraded` 还是空的，看起来一切正常。

修复：判据同时放进 **user 消息正文**（唯一实测有效的通道），`system` 照旧传。
跑分工具也改成默认不发 system 消息，对齐真实宿主——否则测的是一条生产上不存在的路径。

> ⚠️ **同一个问题也存在于 `finalize.js`**：`callJson`、`verifyConclusion` 以及记忆/立场/关系
> 三个任务都把 `memorySystem()` / `stanceSystem()` 放在 `system` 字段里。如果宿主确实不送，
> 那些提示词里的规则（Issue-first、六条硬规矩、"不许 propose 已登记方案"）也都没生效。
> 本轮**没有**动它——那会影响记忆质量，需要先做同样的 A/B 再改。

离线复测（生产口径：不发 system、effort=low）：调参集 52/52、留出集 19/19、验收十句 10/10。

## 0.146.1 — 真机修复：L1 路由在真实宿主里是「静默死亡」的

0.146.0 的跑分全绿，但真机上一个 Topic 都开不起来。两个只有真机才暴露的问题：

### ① 不给 provider / model 时，宿主不报错、只返回空流

`judgeIntent` 只传了 system + messages，没传 provider / model。真实 `llm.stream`
**不抛错**，只是 `textChars=0 / reasoningChars=0`——和"模型没说话"完全无法区分。
结果每一次路由都静默降级成 `response`，`degraded: ["empty-output"]`。

修复：`resolveRoute` 显式解析模型（与记录员同一套 `pickRecorderModel`，
成员都没配就退回宿主目录第一个），并把 `provider`/`model` 一路传下去。
另外 `judgeIntent` 现在**缺模型就快速失败**（0 次调用，`reason: "no-model"`），
不再白烧两次调用、也不再让静默失败伪装成"模型判了 response"。

### ② 推理档选到了 `off`，那个值上游会 400

自己写了个"取声明里最靠前的档位"，gateway 适配器把 `off` 也声明成 effort，
于是会发 `reasoning_effort: "off"`。`finalize.js` 里早就记着这一点：
只能用 `none|low|high|xhigh|max`。改用现成的 `lowestReasoningEffort`。

### ③ 顺带调了预算

规格写 `max_tokens ≤ 200`，但真实适配器给的是 `low` 档推理，推理会先吃掉一批 token。
实测 200 必然空输出 → 每次都走"空 → 重试"的双倍延迟。改成首次 600、重试 1800。

### 验证状态

- 离线跑分不受影响：调参集 52/52、留出集 19/19、验收十句 10/10。
- 真机复验脚本 `verify-intent-router.ps1` 覆盖 4 个场景
  （`大家深入讨论一下这个架构` → L1/topic 且 Topic 真的跑起来；`@技术架构师 …` → L0 短路；
  `深入分析一下这个架构` → response 且不开 Topic；`继续交锋` → topic）。
- 0.146.0 在真机上**失败**（4 条 L1 全部 `empty-output`），0.146.1 的复验结果见
  `docs/specs/intent-router-l0-l1-v1.md` 第 11.6 节。

## 0.146.0 — IntentRouter 改成 L0 确定性 + L1 语义

### 改了什么

以前「该不该开 Topic」靠 `mode.js` 里的三张正则词表判断。词表的问题不是不全，
是**方向错了**：它判断"用户说了哪个词"，而真正要判断的是"用户希望 Agent 如何协作"。

现在分成两层：

| 层 | 做什么 | 模型调用 |
|---|---|---|
| L0 | `@成员` / `@all` / `/topic` / 显式 UI 字段 | **0 次** |
| L1 | `routing.judgeIntent` 一次判断「谁说话 + 说几轮」 | **1 次**（200 token） |
| 校验 | 枚举、成员、`topic` 参与者数、解析失败 | — |

- `TOPIC_SIGNALS` / `ALL_SIGNALS` / `RESPONSE_ONLY_SIGNALS` **整表删除**。
- L0 不再判断任何自然语言措辞——「大家深入讨论一下这个架构」以前判成全员响应，
  现在落到 L1，由模型判断。
- 路由在**分流之前**执行：以前只有 debate 房间才走 `runAfterInterject`，
  普通群里说「大家深入讨论一下」连判定都不会发生。
- `room.lastRoute` 新增 `layer`（`L0`/`L1`）、`degraded`、`trace`，能看出是判错了还是降级了。

### 实测（52 条语料 + 19 条留出集，`deepseek-flash`）

| 指标 | 结果 |
|---|---|
| 验收十句 | **10/10**（连跑三遍都通过） |
| 调参集 52 条 | 100% / 100% / 98.1%（三遍） |
| 留出集 19 条（未参与调参） | **19/19** |
| 误开 Topic | 0 |

### 一处与规格不同（有实测依据）

规格写的是「`topic` 但参与者不足 2 人 → 降级为 `response`」。
实测发现模型会给出「判对了 topic、却只点了一个人」这种自相矛盾的输出——
错的只是参与者字段，不是"要不要协作"这个昂贵判断。这种情况下**把范围提升为全员**
（`degraded: topic:promoted-all`），而不是掐掉整次 Topic。

### 新增

- `test/intent-judge.test.mjs`（第一层：固定模型输出，33 条）
- `test/intent-semantic.test.mjs`（第二层：真实模型，默认跳过）
- `scripts/intent-semantic.mjs` + `scripts/semantic/`（跑分：调参集 / 留出集 / 稳定性）
- `npm run eval:intent` / `eval:intent:heldout` / `eval:intent:stable`

## 0.145.0 — Topic / Response 隔离验收测试
### 场景（用户给的）
1. 「大家深入讨论一下这个架构」→ 创建 Topic
2. Topic 多轮协作运行中
3. 「顺便问一下，Python 怎么读取 JSON？」→ 无关新消息
4. 预期：普通 Response 正常执行，不被塞进 Topic
5. Topic 结束后群聊继续正常

### 新增两条测试（通过）
1. **Topic 运行中发来无关消息** → 不被 409 拒收、房间回到 done、无残留 `activeTopicRun`
2. **Topic 结束后群聊恢复** → `lastRoute.executionType === "response"`、`lastTopicRun` 存在

### 必须说明的局限
这条测试**没有真正验证并发隔离**：测试里 mock 模型是瞬时返回的，
Topic 很可能在无关消息到达之前就已经跑完，所以「不被塞进 Topic」是被**时间巧合**满足的，不是被设计保证的。

真实并发下的行为仍未验证。要真正测到，需要：
- 让 Topic 运行足够久（mock 加延迟），再在期间发消息
- 或者断言无关消息的 Response **不包含** Topic 的上下文

654 项测试全绿。
## 0.144.0 — 补上 Topic 分支的针对性测试
### 之前的状态
0.143.0 加了 Topic 最小实现，但只有"652 项不回归"这一层保障——
**没有任何测试断言 Topic 分支真的执行了**。这正是"参与过滤空转"那次踩过的坑。

### 新增两条测试（都通过）
1. **触发 Topic：追加第二轮协作，结束后清理临时记录**
   - `lastRoute.executionType === "topic"`
   - `lastTopicRun.rounds === 2`
   - `activeTopicRun === null`（收尾必须清干净）
   - 发言数必须比触发前多
2. **普通消息不触发 Topic 记录**
   - `lastRoute.executionType === "response"`
   - `lastTopicRun === undefined`

这次测试**一次通过**——说明 0.143.0 的 Topic 实现是真的生效的，不是空转。

654 项测试全绿。
## 0.143.0 — Topic 最小实现（第 3 项）
### 问题
`decideExecution` 早就把「让他们互相讨论」判成 `executionType: "topic"`，
但**判定出来之后什么都不做**——系统行为和一问一答完全一样。

### 实现（最小版）
- 追加一轮互相回应：成员看到彼此上一轮的说法再各自回应一次
- Topic 结束立刻清理，Room 回到普通群聊
- **不改 Room 生命周期、不写 Room 模式状态**
- 执行期间挂 `room.activeTopicRun`，结束后转成 `room.lastTopicRun`（含 trigger / rounds / endedAt）

### 明确没做的
- 没有独立的 Topic 编排器（轮次策略、点名、收敛判断仍走现有 runQueue）
- `room.style` 仍挂在 Room 上（第 3 项的完整形态需要把它下沉到执行实例，是大重构）
- 第 4 项（全员并行 + 共享上下文）、第 5 项（界面）未开始

652 项测试全绿。
## 0.142.0 — 修：房间第一条消息不经过路由
### 根因（真机定位）
房间以 `topic=""` 创建时状态是 `idle`，**不跑开场**。用户的第一条消息走 `runRoom`，
而我把路由和参与记账**只接在了 `runAfterInterject`** 上：

| 情况 | 是否经过路由 |
|---|---|
| 房间第一条消息（`runRoom`） | ❌ 完全不经过 |
| 之后的插话（`runAfterInterject`） | ✅ 经过 |

所以 `@风险分析师` 被无视，固定变成"主张者 + 一位对手"两人发言。

### 修复
`runRoom` 在构造开场队列后，也用 `decideExecution` 判一次：
- `mentioned` → 队列只留被点名的人
- `all` → 队列换成全员
- `auto` → 保持原有开场逻辑（主张者 + 对手）

同时补上 `noteUserMessage`，让第一条消息也建立参与记账。
路由记录带 `source: "runRoom"`，与插话路径可区分。

### 修正一个之前的错误结论
上一轮"场景 2 全员召集通过"是**巧合**——那个房间也是 `topic=""`，
而 `runRoom` 的默认开场本来就是两人各说一句，看起来像路由生效，其实没经过路由。

652 项测试全绿。
## 0.141.0 — 路由记录移到入口（排查空 lastRoute）
### 问题
真机验证场景 1（@一个人）时看到 `lastRoute` 为空，而房间里有两人发言——
分不清是"没走到路由"还是"那是首轮内容"。因为 `lastRoute` 写在 `activeRun` 守卫**之后**，
被挡住时完全不可观测。

### 修复
在 `runAfterInterject` **入口**就写 `room.lastRoute`，并带上：
- `entered: true`（确实进了这个函数）
- `skipped: "busy" | ""`（是否被 activeRun 挡掉）

这样一次运行就能区分三种情况：没进函数 / 进了但被挡 / 正常路由。
652 项测试全绿。
## 0.140.0 — 修：参与过滤是空操作（2c 测试抓到）
### 0.139.0 的问题
参与过滤写成了：
```js
if (name && item.member.messageId) noteSpeaker(room, name);
```
`messageId` 挂在**消息**上、不在参与者对象上——这个条件永远不成立。
于是 `exchange.speakers` 恒为空 → 过滤退化成"没有参与者" → **过滤器实际不起作用**。

纯函数测试全绿（规则算得对）、650 项不回归（没破坏既有行为），**都发现不了**。

### 修复
记账点移到**真正发言处**：
```js
turn.messageId = record.id;
turn.status = "spoken";
try { noteSpeaker(room, turn.speakerName); } catch { /* 忽略 */ }
```
并删掉原来那段永不生效的循环。

### 新增调度层回归测试
- 插话之后 `exchange.speakers` 必须非空，且每个名字都是真实房间成员
- auto 插话的接话者**必须在**本次交流的参与者名单里

这两条在修复前是红的——它们正是发现该 bug 的那组测试。

652 项测试全绿。
## 0.139.0 — 启用参与过滤（2b）
### 规则
auto 路径下，只让**已参与本次交流**的成员发言：

- 明确 @ / 全员召集 → 不经过过滤（直通）
- auto → 用 `eligibleSpeakers` 把候选收窄到本次交流的参与者
- **保守兜底**：过滤后一个人都不剩就退回原候选
  （宁可多问一句，也不要因为记账缺失让房间彻底沉默）
- 过滤结果写入 `room.lastParticipationFilter = { kept, reason }`，可观测

### 已知缺口
- 纯函数不变量有 9 项测试覆盖（「没参与的人不该自动加入」等）
- **但 scheduler 层没有正向回归测试**：现在只有"650 项不回归"这一层保障，
  即"过滤不会破坏既有行为"，而"过滤真的把不该发言的人挡住了"没有被断言

650 项测试全绿。
## 0.138.0 — Adaptive Participation（记账层）
### 交付
新增 `lib/runtime/participation.js`：
- `noteUserMessage(room, {text, at})`：**debounce 合并**——窗口内（默认 3000ms）的连续消息
  算同一次交流，参与名单保留；窗口外开启新交流，名单清空
- `noteSpeaker(room, name)`：记录谁真的参与了这次交流
- `eligibleSpeakers(room, {participants, mentioned, scope, fallback})`：
  - 明确 @ → 直通
  - 要求全员 → 全员
  - 其余 → **只有已参与本次交流的人**有资格
  - 单候选直接允许；多候选只做**一次**轻量判断（不逐个调模型）
  - 没候选 → 空数组（**允许沉默**）

### 已接入 scheduler
- 每次插话记 `room.exchange`（开始或并入当前交流）
- 每次发言后把发言人加进 `exchange.speakers`

### 尚未启用
`eligibleSpeakers` 的**过滤**还没有接进选人逻辑——本次只做了记账。
要启用它，需要再改 `runAfterInterject` 的候选构造，属于下一步。

9 项 participation 测试，共 650 项全绿。
## 0.137.0 — Lead Dispatcher 接入（收敛方案第 1 项落地）
### 只改「谁说话」，不改执行引擎
`runAfterInterject` 现在由 `decideExecution` 决定发言者：

| 判定 | 谁回答 |
|---|---|
| 明确 @成员 / @多人 | 指定成员分别响应 |
| 明确全员召集 | **全员各响应一次**（新增分支） |
| 其余 | 由既有逻辑选**一个**最合适的人，不抢答 |

- 三条路径**都不需要路由模型调用**（确定性正则）
- 每次判定写入 `room.lastRoute = { executionType, recipientScope, reason, text }`，可观测
- 全员响应不触发相互交接，也不启动 Topic Scheduler

### 与既定设计的关系
- Room 仍然没有 chat/review 状态
- Topic 相关逻辑完全没动（第 3 项才处理）
- Adaptive Participation 没动（第 2 项）

641 项测试全绿。
## 0.136.0 — 收敛方案第 1、2 步
### ① 回退 Room 状态语义，改为判定执行类型
v1.22 的 `mode.js` 把「用户说评审一下」实现成**改写 room.style**，
也就是"闲聊→深度讨论"的 Room 状态转换——按收敛方案这是明确不要的。

现在 `decideExecution(text)` 只产出「这一次怎么执行」，**不碰 Room 的持久状态**：
```js
{ executionType: "response" | "topic", recipientScope: "auto" | "mentioned" | "all", reason }
```
判定优先级（确定性正则）：
1. 明确 @ 成员 → response（不经过路由）
2. 明确要求持续协作 → **topic**（互相讨论 / 继续争论 / 组织辩论 / 最后给结论）
3. 明确全员召集 → response + all（大家都出来 / 兄弟们冒个泡 / @all）
4. 其余一律 response + auto —— **包括「评审一下」「你怎么看」**

关键：「大家互相讨论」优先判为 topic，不是全员响应。

### ② 记忆写入的价值门槛
以前**每次插话**都跑一次记忆任务（1–3 次模型调用 + 可能的补充提取），
一句「今天天气不错」也会启动整套结构化提取。

新增 `memoryWorthKeeping({ text, room })`，确定性规则：
| 条件 | 结论 |
|---|---|
| 房间已在 topic/协作执行中 | 记 |
| 房间已有议题或方案 | 记 |
| 含决策词（决定/就定/以后都/结论是/拍板） | 记 |
| 含数值约束（30 秒 / 200 条） | 记 |
| 含明确异议（反对/不同意/站不住） | 记 |
| ≥ 30 字 | 记 |
| 其余 | **跳过**，并记 `lastAutoSummarize.skipped = "low-value"` |

误判代价不对称：误判成"不记"只是少记一条，误判成"记"是白烧一次完整提取。

新增 9 项测试（mode）+ 8 项（价值门槛），共 641 项全绿。
## 0.135.0 — 模式判定模块（升级路径的判定层）
### 验证结论（先跑现状，再动代码）
三轮验证（闲聊 → 说「评审一下」→ 再闲聊）在**现有系统**上：
| 你的设计 | 现状 |
|---|---|
| Intent Router | ❌ 不存在，`style` 建房间时写死 |
| 轻量 chat 路径 | ❌ 闲聊也跑完整结构化提取（registry/beliefs/stanceEvents 全有） |
| chat → topic 升级 | ❌ 第二轮说「评审一下」行为完全没变 |

另外纠正一个我之前的错误结论：**chat 风格也会整理记忆**，上一轮说"不整理"是测量错误。

### 本次交付：`lib/runtime/mode.js`
- `detectMode(text)`：确定性正则识别升级信号（评审一下 / 复盘 / 深度讨论 / 帮我把握…）
  - 同时命中闲聊与评审词时**以升级为准**
- `upgradeToTopic(room)`：chat → topic，同步切 `style`，留 `modeHistory` 记录
- `isTopicRoom(room)`
- **升级是单向的**：进入 topic 后不因一句闲聊退回

用确定性正则而不是模型判断，理由是路由错了代价不对称：
误判成 topic 很贵（实测推理冲到 16K 字导致任务失败），误判成 chat 只是没记住。

### 未完成
把 `upgradeToTopic` 接进 scheduler 时 rooms 测试变红，已**回退接入**，只保留模块与 8 项测试。
632 项测试全绿。
## 0.134.0 — 提案与立场转移彻底分离（kind 三分支）
### 根因
旧 schema 允许「positionId 和 proposal 至少填一个」，等于让模型自由选择。
结果：明明是在撤回旧方案，却把整句话当成一个新方案——
真机里「我撤回 20000，支持 200」被登记成 `pos-7`，转移事件从未发生。

### 新 schema：由 kind 决定哪些字段合法
| kind | 含义 | 必填 | 禁止 |
|---|---|---|---|
| `support` / `oppose` | 对已登记方案表态 | `positionId` | `proposal` |
| `switch_support` | 放弃 A 转向 B | `from` + `to`（都须已登记） | `proposal` |
| `propose` | 提出名单里没有的新方案 | `proposal`（≤24 字短语） | `positionId` |

程序侧硬校验（`validateStancePayload`）：
- switch 的 from/to 缺失、未登记、或 from===to → 丢弃
- propose 的 proposal 含「撤回/改口/放弃/转而/改为支持」→ **挡回 switch_support**
- support/oppose 没有 positionId → 丢弃

### `applySwitch`：一条事件带双引用
```js
{ type: "stance/switch_support", member,
  from: { positionId, logoddsBefore, logoddsAfter, delta },
  to:   { positionId, logoddsBefore, logoddsAfter, delta },
  cause: { quote, sourceMessageId } }
```
Belief 投影：from 撤回一分证据、to 增加一分证据，两边都重算。

### 验收标准
风险分析师：`pos-20000 → pos-200`

624 项测试全绿。
## 0.133.0 — 立场判断改为逐条消息 + 元讨论不进注册表
### 问题①：元讨论混进 Position
真机出现 `pos-2 = 20000 与 10000 数字无法区分`、`pos-3 = 分歧处理方式`——
这些是**关于讨论本身**的话，不是方案。提示词现在明确区分：
| 类型 | 示例 | 进 Position？ |
|---|---|---|
| 方案主张 | 单次提交上限设 20000 | ✅ |
| 方案约束 | ES from+size 最大窗口 10000 | ✅ |
| 元讨论 | 20000 和 10000 无法区分 | ❌ |
| 讨论过程 | 双方应如何解决分歧 | ❌（除非形成具体方案） |

### 问题②：第一轮漏掉一方的立场
以前方案清单只从 `room.memories` 取，某轮记忆提取漏了，方案就没了。
现在：
- 方案清单来自 **Position 注册表**（独立于记忆）
- 论据裁决**逐条消息**判断，每条带 `messageId`，程序按 id 核对 quote
- 模型可以对**已登记方案**表态，也可以**提出新方案**（`proposal`）——
  由程序 `resolvePosition` 登记成暂定方案

这样风险分析师的 20000 会从他自己那条消息里出现，不再依赖记忆提取是否记得住。

617 项测试全绿。
## 0.132.0 — Position 匹配四层优先级修正
### 我实现错的两条
| 规则 | 我的实现 | 后果 |
|---|---|---|
| ① 匹配必须在**同一 Issue** 下 | 没带 issueId | 不同议题下同数值被错误合并 |
| ② 名称相同**且无身份属性冲突** | 只比名称 | 同名但数值不同会误合并 |

### 现在的四层
| 优先级 | 规则 | 处理 |
|---|---|---|
| ① | 同一 Issue 下 identity properties（subject+value+unit）**全部匹配** | 复用 ID |
| ② | 同一 Issue 下规范化名称完全相同，**且无身份属性冲突** | 复用 ID |
| ③ | 模糊匹配 / 模型辅助 | 暂不启用 |
| ④ | 无法确定 | **新建 Provisional Position** |

补充修正：
- 第②层也限定同一 Issue——Position 归属 Issue，跨议题同名不能合并
- 新建的条目带 `provisional: true`；被 identity 命中后自动清掉
- `positionId` 用房间级序号计数器生成（`pos-1/pos-2/...`），**删除不撞号**，
  且完全由程序分配——模型只能识别/匹配/提新方案

617 项测试全绿。
## 0.131.0 — Position Registry + 事件硬门槛
### 问题
真机上出现 `pos-iss2-风险分析师撤回20000改支持200`——模型把整句话写成标题，
`positionIdOf` 用标题兜底，于是每个新说法都是新 Position，跨轮的改口接不上。

### ① Position Registry（`lib/runtime/positions.js`）
**id 由程序注册分配，模型只负责识别/匹配/提出新方案。**
分层解析，参考 Zep Graphiti V4 Entity Resolution：
| 层 | 判据 |
|---|---|
| ① | **identity properties**：subject + value + unit（数值类方案主要靠这个） |
| ② | 规范化后的名称完全相同 |
| ③ | 模糊匹配 / 模型辅助（暂不启用） |
| ④ | **无法确定就新建**——宁可两个节点，也不错误合并 |

### ② 事件硬门槛（确定性校验，不交给模型）
| 条件 | 处理 |
|---|---|
| `positionId` 为空 | 丢弃 |
| actor 为空 | 丢弃 |
| `sourceMessageId` 不存在 | **拒绝入库**（无法审计的立场不该存在） |
| Position 不在 Registry | **暂存 `room.pendingStanceEvents` 待解析**，不生成正式事件 |
| `delta = 0` | 丢弃 |

### 测试
17 项信念/注册表测试，含「+1 回到 0 是真实的 delta=-1」与「uptake=0 才是不变」的区分。
总计 612 项全绿。
## 0.130.2 — autoSummarize 五个返回点全部可观测
### 背景
「第二次插话不刷新记忆」连续两次复现，而 `autoSummarize` 有 **5 个静默返回点**，
没有任何痕迹——只能靠猜（我猜错过一次：以为是守卫没清，其实 finally 里清得好好的）。

### 改动
每次调用都写 `room.lastAutoSummarize`，**包括每个提前返回分支**：
| `skipped` | 含义 |
|---|---|
| `busy` | 同一房间已有整理在跑 |
| `no-finalize` | 宿主没提供 summarize |
| `verdict` | `shouldAutoFinalize` 判定不需要整理 |
| `same-message` | 最后一条消息已经覆盖过 |
| `no-llm` | 拿不到 llm 服务 |
| `none` | **真的跑了**，并记下 forceMemory / memoryOnly / verdictShould / 消息数 / lastId |

一次重启就能区分「没被调用」和「被调用但跳过」，不用再猜。

607 项测试全绿。
## 0.130.1 — 修复：成员丢失 read/glob/grep（0.114 引入的回归）
### 现象
真机成员的可用工具只有 16 个：
```
advanced_search ... working_directory + 5 个 muse_*
【没有 read / glob / grep】
```
所以整场讨论都在说「我读不到任何相关材料」「工作区是空的」。

### 根因
0.114 把工具注册从**全局 ctx** 挪到**成员 agent.ctx** 时（修作用域问题），
只搬了记忆工具和对话工具，**漏了只读文件工具这一组**。
`registerReadOnlyTools` 从此再没被调用过。

### 修复
`bridge.attachMemberTools` 里补回 `registerReadOnlyTools(agent.ctx)`。
607 项测试全绿。
## 0.130.0 — 论据裁决接入 + 议题占位名归并
### ① 论据裁决（Belief Engine 第①步）
每轮记忆提取之后，追加一次**窄调用**：
```
system: 你是立场裁判。只判断「谁支持/反对哪个已登记的方案」。
输出:   {"arguments":[{member, positionId, polarity, strength, quote}]}
```
- **只对已登记方案判断**，不抽新方案、不总结、不分析
- `positionId` 必须在名单里，模型不许自己发明
- `quote` 必须逐字出现在**该成员自己**的发言里，程序逐条核对，编的丢掉
- 通过后交给 `applyArgument()` 更新 log-odds
- 裁决失败不影响记忆本身：只记 `room.stanceError`，不抛出

这就是「立场是状态」的落地——即使记忆抽取漏了什么，立场轨迹照常更新。

### ② `topic:` 占位名归并
校验层在模型没写 issueId 时会兜底出 `topic:<标签>`。真机看到它污染注册表
（`iss-6 = topic:20000条证据`）。现在：
- 占位名**不进注册表**
- 统一归到房间的默认议题「本场讨论」——既不让临时名污染，也不会把一场讨论拆成碎片

607 项测试全绿。
## 0.129.0 — Belief Engine 最小版（立场是状态，不是派生物）
### 参照
arXiv 2605.15343《Belief Engine: Making Agent Stance Auditable in LLM Deliberation》

**核心差异**：立场不是一个「从 claim 推导出来的副产品」，而是**独立的数值状态**，
用 log-odds 表示，每条论据对它做增量更新。

为什么值得换：现在靠「模型主动写出一条新 claim」才能判出立场变化。实测成员明明说了
「撤回 20000，支持 200」，模型却记成了「否认存在 ES 硬约束」——立场变化就永远丢失。
状态式建模不依赖模型每次愿意记。

### 本版交付（`lib/runtime/beliefs.js`）
```js
applyArgument(room, { member, positionId, polarity, strength, quote, sourceMessageId })
```
- 每个 (成员, Position) 一个 log-odds，默认 0（中立）
- 两个可调参数：`UPTAKE`（采纳率）、`ANCHORING`（锚定强度）
- 强度分档：weak 0.5 / medium 1 / strong 2
- **每次更新都留可审计事件**：谁、哪个方案、移动多少（`delta`）、因为什么（`cause.quote` / `sourceMessageId`）
- 读模型：`stanceSnapshot()` / `leadingPositionOf()` / `probabilityOf()`

### 尚未接入
论据提取（论文第 ① 步）还没接上——需要每轮一次**窄调用**：
只对已登记的 positionId 判断「这句话支持还是反对哪个方案」，不抽新方案。
本版只落地了引擎与可审计事件，12 项测试锁住数学行为（595 → 607）。
## 0.128.0 — Issue Registry + 两级去重
### 问题
每轮提取让模型自由生成 issueId，同一件事每轮换个名字。真机一场讨论切出 5 个议题，
「200 上限」和「200 与 20000 是分工」落在不同议题下，**同一成员的三次表态没有一次被判成立场变化**。
另有两个噪声：`[open] topic:上下文` 这类自动兜底锚点被当成真议题落库；跨轮重复提取导致记忆从 5 条涨到 11 条。

### ① Issue Registry（`lib/runtime/issues.js`）
```
读取已有 Registry → 模型提取议题并给判断 → 程序分配/复用稳定 issueId
```
模型只给判断，不给 id：
| relation | 程序行为 |
|---|---|
| `same_issue`（且 matches 存在） | 复用该 issueId，把当前问法加进别名 |
| `related_issue` | 新建 id，记 `relatedTo` |
| `new_issue` | 新建 id |
| `uncertain` | **新建 id**——宁可留两个节点，也不错误合并（Zep 原则） |

**确定性优先**：规范化后完全相同或命中别名，直接复用，不让模型插手。

- id 形如 `iss-N`，跨轮稳定
- 模型把 question 当 id 抄的旧问题，现在天然被归到同一个注册表节点
- 自动兜底的议题**只进注册表、不落成 open 记忆**，消除 `topic:` 噪声

### ② 两级去重
- **一级 Position**：同成员 + 同 Position + 同正文 → 不再重复入库
- **二级 StanceEvent 幂等**：`(议题, 成员, from, to)` 只记一次——插话会重跑提取，
  没有幂等键的话同一条「20000 → 200」会记成两条

- 新增 `lib/runtime/issues.js`，595 项测试全绿
## 0.127.0 — 修：插话后的发言从不进记忆
### 真机证据
拉一场两轮讨论，第二轮风险分析师明确说「改口，撤回 20000，支持上限 200」，但：
```
memory.runs = 1          ← 只在第一轮末尾跑过一次
stanceEvents = 0         ← 立场变化永远是 0
memories 里没有 200 那条  ← 改口这句话根本没进记忆
```

### 根因
插话往往只有**一个**成员接话，过不了 `shouldAutoFinalize` 的
「至少两人发言（MIN_SPEAKERS=2）」门槛 → 整轮跳过 → 记忆任务不跑。

**记忆提取不该依赖"讨论够不够热闹"。**

### 修复
- `autoSummarize(room, { forceMemory })`：不满足完整整理门槛时，仍**只跑记忆任务**
  （`finalize.summarize(..., { only: "memory" })`）
- 插话结束时传 `forceMemory: true`
- 加 `room.memoryLastMessageId`：已经覆盖到哪条消息。同一条消息不重复烧模型
- 595 项测试全绿
## 0.126.0 — interactions 并入统一读模型
### 以前两种「态度事件」各存各的
| 表 | 记什么 | 谁生成 |
|---|---|---|
| `stanceEvents` | A 对**某个方案**的态度变化 | 派生（确定性） |
| `interactions` | A 对**某个成员**的挑战/支持/补充 | 模型判断 |

形状不同、读法不同，但回答的是同一类问题：**谁在什么时候对什么表了什么态**。

### 统一后的入口
```js
normalizeInteraction(record)  // → { source:"interaction", actor, target:{type:"member"}, change }
normalizeStance(event)        // → { source:"stance", actor, target:{type:"position"}, change:"changed" }
activityTimeline(room, {issueId})  // 两种事件合并、按时间正序
positionSupport(room, issueId)     // 谁支持哪个 Position（按 positionId 归堆）
```

- `activityTimeline` 按议题过滤时**保留成员间事件**（它们本身没有议题字段）
- `positionSupport` 只看活跃主张：被取代的 Position 和它的支持者不再计入
- 新增 6 项测试（共 595）
## 0.125.0 — 三个实体：Issue / Position / StanceEvent
### 真机的洞
风险分析师第 1 轮主张 20000，第 2 轮改口「也主张 200，撤 20000」。
旧模型表示不出来：两条 claim 数值相同、判不出冲突，**也看不出他改过主意**。

### 三实体
| 实体 | 负责 | 保存历史 |
|---|---|---|
| **Issue** | 讨论的议题（`kind:"open"` + `issueId`） | 是 |
| **Position** | 具体方案/主张，**只增不改** | 是 |
| **StanceEvent** | 某成员对某方案的态度变化 | 是，只追加 |

### ① Position 身份（`positionIdOf`）
同一个 Issue 下「定 200」这个方案，**谁说的、哪一轮说的，身份都一样**：
```
positionId = "pos-<议题>-<规范化数值或标题>"
```
所以「架构师主张 200」和「风险分析师也主张 200」指向同一个 Position。

### ② StanceEvent 是**派生**的，不再让模型判一次
```
同一成员 + 同一议题 + Position 变了  →  追加一条 stance/changed
```
- **只在变化时追加**：每次发言都记会把日志淹掉
- 两个不同成员各说各的**不算**立场变化
- 事件里记 `from / to`，旧 Position 仍然保留，随时可追溯（Mem0 V3 / Zep 那条原则）

### ③ 读模型
- `currentStances(room, issueId)` —— 每位成员的**当前**立场
- `stanceTimeline(room, issueId)` —— 某议题的立场变化时间线

### 一处结构修正
冲突**不由立场事件推出**：冲突是同一个 Issue 下两个互斥 Position 的**静态关系**，
跟有没有人表态无关。StanceEvent 影响的是「谁站哪边」，进而影响 Resolution。

- 新增 7 项测试（共 589）
## 0.124.1 — 修两条覆盖误报（换说法 / 带单位）
- **真机**：`memoryCoverage = { points: 5, rejected: 0, missing: 2 }`，
  但那两条「缺口」对应的记忆其实已经存在：
  | keyPoint | 实际记忆 | 为什么没匹配上 |
  |---|---|---|
  | `size 是否受 max_result_window 限制` | `[fact] size 不受 max_result_window 管` | 换了说法，字符串比对失败 |
  | `20000 作为单次 size`（20000条） | `[open] 20000 作为单次 size 不可行` | 数值带单位，比字符串失败 |
- **修复**
  - `digitsOf()`：`20000条` 与 `20000` 去单位后相等
  - `hasNumber()`：按数字词边界匹配，避免 200 命中 20000
  - `subjectSimilar()`：拉丁词 + 中文二元组的重叠比 ≥ 0.6 视为同一件事
  - 有数值的要点：subject 像 **且** 记忆文本里真的出现这个数字
- 新增 5 项测试（共 582）
## 0.124.0 — 覆盖检查重构：模型判语义，程序核证据
### 旧设计的四条错（真机全部暴露）
1. 用正则把所有 2 位以上数字当重要——`上限 200 条` 和 `大约 200 条日志` 在代码眼里一样
2. 只检查「数字有没有出现在某条记忆里」——于是「ES 默认窗口 10000」被判成覆盖了「我们把上限定成 10000」
3. 补充提取把**整段讨论重发一遍**，等于让模型重新做全局分析（推理爆炸的成因）
4. 让代码保证「检查标准本身正确」——代码做不到

### 新的分工
| 谁 | 做什么 |
|---|---|
| **模型** | 列 `keyPoints`（事实/约束/观点/分歧/决策），每条带 subject/value/speaker/quote；记忆里带 `constraints` 槽位 |
| **程序** | 核证据：quote 逐字存在吗？发言人真是他吗？value 原文有吗？ |
| **程序** | 比覆盖：按 **subject + value** 比，不比字符串 |
| **模型（补充）** | **只发缺口清单 + 对应原话**，不发全文 |

### 数据模型
记忆新增约束槽位，把「数字管的是什么」单独存：
```js
constraints: [{ subject: "单次检索条数上限", value: "200", unit: "条",
                speaker: "技术架构师", quote: "上限就定 200", sourceMessageId: "..." }]
```

### 原则
> Coverage 的目标不是让记忆复刻 transcript，而是确保**重要事实、观点、分歧和决策**没有丢失。

- 新增 `room.memoryCoverage`：这轮模型列了几个要点、几个证据核不过、最后还缺几个
- 新增 7 项测试（共 577）
## 0.123.0 — 覆盖判据收窄 + 补充提取提示词重写
### 根因：覆盖要求本身无法满足
真机一次讨论报出 8 个未覆盖数字：
```
10000、15020、10、5000、10个、20000条、5000条、2147483647
```
而提取侧只允许 **3 条、每条 60 字**——要求「讨论里每个 2 位以上数字都进记忆」
在数学上就不可能满足，于是 `memoryIncomplete` 永远挂着。

### ① 只检查「带约束语义」的数字
- 约束句 = 含 `上限/阈值/超时/并发/容量/不超过/最多/至少/最大/最小/window/limit/max`，
  或含**紧邻单位的数字**（`200 条`、`30 秒`、`40MB`）
- 不能用裸的 `条|次` 判定：实测「**上次**那个问题」里的「次」会把普通叙述误判成约束句，
  又把 42 这种无关数字报成缺口
- 缺口最多报 5 个——报太多没人补得完，等于没报
- **反对意见不受收窄影响**：一律检查，漏掉分歧的代价比漏掉一个数字大得多

### ② 补充提取提示词重写
真机的补充输出把客观事实写成了 `claim`，还编了讨论里没有的数字（2147483647）。
新提示词写死三条硬规则（违反会被程序丢掉）：
1. 数字必须**逐字来自讨论记录**，没有的一律不许写
2. 客观事实用 `kind:"fact"` 且必须写 `evidence`，不要写成 claim
3. `quote` 必须是记录里**逐字存在**的原话片段

- 新增 5 项测试（共 570）
## 0.122.0 — 记忆提取首次真机跑通 + 议题 id 归一
### 真机验证（2026-12-01，改用 `off: none` 之后）
```
attempt1: 推理 6470 字 / 正文 0    / max-tokens   ← 老的失败模式
attempt2: 推理 0 字   / 正文 927 字 / stop         ← 降档到 off 生效
memory job = succeeded，落库 3 条
```
- 根因确认：`off: null` 在 pi-ai 里表示「不发该字段」，思考仍然开；
  改成 `off: none` 后适配器发 `reasoning_effort:"none"`，推理归零
- 配置改动（用户 profile，非插件）：`gateway` 下三个 deepseek 模型的 `off` 改为 `none`；
  **GLM 保持 null**（上游拒绝：该模型始终思考，不支持关闭）

### 议题 id 归一
- **现象**：两条对立主张的 `issueId` 不同，冲突判不出来
  ```
  议题 id           = "检索上限"
  主张 A 的 issueId = "检索上限"
  主张 B 的 issueId = "检索条数上限应设为 200 还是 20000"   ← 模型把 question 当 id 抄了
  ```
- **修复**：落库前做确定性归一——不在声明议题里的 issueId，按包含关系找回；
  只有一个议题时直接归它；原始拼写留在 `issueIdRepaired` 便于排查
- 新增 2 项测试（共 565）
## 0.121.1 — 降档必须按适配器声明的档位（真机新发现）
- **真机现象**：上一版的降档策略把 effort 降到 `none`，适配器直接拒绝
  ```
  UNSUPPORTED_REASONING_EFFORT: provider "gateway" model "deepseek-flash"
  does not support reasoning effort "none"
  ```
  - 讽刺的是：底层 API 接受 `none`（实测 1.3s vs low 4.0s），但**适配器的白名单里没有它**
  - 适配器声明的是 `["off","low","medium","max"]`
- **修复**
  - `lowerEffort(effort, declared)` 增加第二个参数：**只在适配器声明的档位里降**
    - 阶梯：`off < none < low < medium < high < xhigh < max`
    - 声明里没有的档位一律跳过（`medium` 往下降 = `low`，不是 `none`）
  - `callJson` 每次先取 `declaredEffortIds()`，降档不越界
  - **降无可降时快速失败**，不空烧一次重试：错误里写明推理字数和可用档位
- 新增 1 项测试（共 564）
## 0.121.0 — 重试策略改向 + 完整性标记（拆分第 1、2 步）
### 实验发现（2026-12-01）
- 同提示词跑两次，推理 **1788 字 vs 0 字**——推理量主要是**采样随机性**，不是提示词结构
- 删掉「输出前自检」没有降低推理（中位 2256 > 1788）——**自检不是元凶**
- 输入长度有影响：486 字 → 中位 0；949 字 → 中位 2541
- **最关键**：生产环境 budget 3000 → 推理 10902 字；budget 6000 → 推理 16120 字，
  两次都被截断。**预算翻倍是在喂它**

### ① 重试策略改向
- 回退记忆任务的 8000 起始预算（上一版方向错了）
- 被 max-tokens 截断时按「谁吃掉的预算」分流：
  - **推理明显多于正文** → 降一档推理档（`max`→`xhigh`→`high`→`low`→`none`），预算不变
  - 正文写满、推理不多（内容真的放不下）→ 才翻倍
- 新增 `lowerEffort()`；没指定档位时直接压到 `none`

### ② 完整性标记 `room.memoryIncomplete`
- 任务失败、或有覆盖缺口 → 挂 `{ at, reasons[] }`
- 完整成功 → 显式置 `null`
- **不把部分结果伪装成完整记忆**：以前跑完就算成功，读者看不出被拒收了几条、还缺什么
- 新增 5 项测试（共 563）
## 0.120.1 — 修复：模型输出里的裸换行让整批记忆失败
- **真机现象**：记忆任务 `输出不是 JSON（4620 字，finish=stop）`，一条都没落库
  - `finish=stop` 说明**不是截断**，是内容本身解析不了
- **根因（推断，已按最可能的情况修）**：模型在 `content` 里写了多行文本，
  JSON 字符串里的**真实换行是非法的**，`JSON.parse` 直接抛错
  - 提示词要求 content ≤80 字，但模型写了 90+ 字的长句，说明它会忽略长度约束
- **修复**：`parseJsonLoose` 增加第二次尝试
  - 新增 `escapeControlCharsInStrings()`：逐字符扫描，只转义**字符串内部**的裸 `\n` / `\r` / `\t`
  - 已合法的 JSON 与已转义的 `\\n` 不受影响
- **诊断改进**：`job.raw` 从「只留前 1200 字」改成**保留头尾**（1800 字，头 800 + 尾 1000）
  - JSON 通常是**结尾**断掉的，只留开头等于丢掉最有用的证据
  - 这次就是因为原始输出没存全，无法确认根因
- 新增 6 项测试（共 556）
## 0.120.0 — 架构转变：记忆不再统一按 Fact 管理（IBIS 五类）
- **核心判断**：DUEL 要同时管理**客观事实、个人主张、论据和决策**，而不是把它们都塞进 Fact 一个桶
- **① fact 成为独立类型**
  - 模型可以直接产出 `kind:"fact"`，但**必须带 evidence**（文件名/字段名/命令输出），否则丢弃
  - `promoteToFact` → **`attachEvidence`**：工具证据**只挂 evidenceRefs，不改语义类型**
  - 事故根源：以前 claim 会被工具证据改成 fact，导致 IBIS 里 Position 消失，
    两条对立主张永远判不出冲突
- **② Issue-first 提取**
  - 输出改成两段：`{"issues":[{id,question}],"memories":[...]}`
  - Position（claim/decision）**必须写 issueId**；没有就按标签或标题补一个粗锚点
  - 议题落成一条 `kind:"open"` 的记忆，Position 引用它——这是判「两条在打架」的唯一依据
  - 私有记忆与 lesson/fact 不建议题（它们不属于任何议题）
- **③ 冲突判定收紧为「同一个 issueId」**
  - 标签/标题相似度不再作为依据（实测把「检索工具硬上限」和「上限定 200」误连成一组）
  - 顺便把候选上限 4 → 8，避免第 5 条起被静默丢弃
- **④ 修了一个隐蔽 bug**：`validateMemoryPayload` 以前只放行 7 个字段，
  `issueKey` / `sourceMessageId` / `conflictGroup` / `claimStatus` / `resolutionStatus`
  **全被它丢掉了**——这才是 issueId 一直为空的真正原因
- **提示词**重写为 Issue-first 四步（列议题 → 五类分清 → 三条硬规则 → 决议状态）
- 新增 `test/memory-ibis.test.mjs`：按验收标准逐条断言（550 项测试全绿）
## 0.119.0 — 用 IBIS 重新定义「冲突」
- **问题**：真机那次 4 条记忆里 3 条被连进同一个 `conflictGroup`——
  一条 lesson（观察）和一条 open（待办）都被当成"在和决策打架"
- **根因**：判据是「同 tag + 数字不同」，太宽。数字不同不代表在回答同一个问题
- **按 IBIS 重定义角色**：
  | IBIS | 我们的 kind | 能否参与冲突 |
  |---|---|---|
  | Issue（问题） | `open` | ❌ 它是问题本身 |
  | Position（回答/候选） | `claim` / `decision` | ✅ **只有它能** |
  | Knowledge（观察/经验） | `lesson` | ❌ 不是回答 |
  - 反对/支持是 Argument，只让某个 Position 变成 `challenged`，**不构成"两条 Position 冲突"**
- **新判据一句话**：`conflictReason` 要求**双方都是 Position**，且**在回答同一个 Issue**，且（数值不同 或 立场相反）
- **新增 `issueKey`**：提取时写下"这条在回答哪个问题"，同一个 IssueKey 下的不同回答才是互斥候选
  - 有 issueKey → 直接比它
  - 没 issueKey → 退到「共享标签 **且** 标题相似度 ≥ 0.5」（宁可漏判，不误连）
- 新增 6 项测试（共 543）
## 0.118.0 — 状态兜底 + 覆盖闭环
- **① 状态兜底：有反对、没决议 → 不许 resolved**
  - 真机事故：讨论里有人说「200 不能当护栏用」，那条决定仍被标成 `resolved`，
    之后谁检索都会以为这事谈完了
  - 现在 `enforceResolution(scoped, item)` 在落库后兜底：
    - 原讨论里有**针对同一组数字**的反对意见
    - 且没有**正式决议证据**（用户本人拍板，或"经确认/最终决定"这类措辞）
    - → 强制 `resolutionStatus: open`，并把 claim/decision 标成 `challenged`（仍有效，不删）
  - 有决议证据时保持 resolved；反对意见说的不是同一组数字时不误伤
- **② 覆盖闭环：发现缺口自动补一次**
  - 落库 → 覆盖检查 → 有缺口 → **带着缺口清单**再提取一次 → 重新跑归因/冲突/覆盖
  - 补充提示词明确要求：**只补缺口、不重复已有记录**
  - **只补一次**（不循环）：反复补只会烧模型调用，缺口常常是同一批数字，
    补不进来就说明模型归不出人，再试没有信息增益
  - 补充结果写 `room.memorySupplement`，留痕可查
  - 补完仍缺的如实写进 `problems`：「来源覆盖（补过仍缺）：…」
- 新增 `memorySupplementSystem` / `memorySupplementBody` 两个提示词
- 新增 8 项测试（共 539）
## 0.117.0 — 记忆正确性：三道程序保障 + 状态拆分
- **起因**：真机出过两次归因事故
  - 把两个人不同的主张合并成一条，挂在一个人名下
  - 一条记忆只记了 4 个数字里的 2 个，另外两条反对意见整个丢掉
  - 判断：**正确性不能只交给 LLM**，所以加确定性校验
- **① Extraction Validation**
  - claim / decision 必须有 claimedBy（不知道就写 `unknown`），且必须有 quote 或 sourceMessageId
  - 缺一样就拒收（`missing-attribution` / `missing-evidence`），不许"先存着再说"
- **② Conflict Detection**（`linkConflict`）
  - 同题 + （数值不同 或 一方明确反对）→ **各自保留**，共用 `conflictGroup`，
    两条都标 `claimStatus: challenged` + `resolutionStatus: open`
  - **不合并、不判断谁对谁错**
- **③ Source Coverage**
  - 对照原始讨论，把没进记忆的关键数字与反对意见报出来，写进任务 `problems`
  - 只报告、不自动补写——补写要模型做，这里负责不让缺口悄悄消失
- **状态拆分**：把 `active` 拆成两个正交维度
  | 维度 | 取值 | 含义 |
  |---|---|---|
  | `claimStatus` | asserted / challenged / superseded | 主张在争论里的位置 |
  | `resolutionStatus` | open / resolved | 争议谈完了没有 |
  - 被反对 ≠ 从历史消失；已解决 ≠ 历史观点该删
  - 老数据由 `statusesOf()` 只读派生，不写回
- **提示词**换成六条提取规则（严格归因 / 原子化拆分 / 保留分歧 / 保留关键约束 / 区分主张与决策 / 输出前自检）
- 新增 `lib/runtime/memory-guards.js` 与 21 项测试（共 531）
## 0.116.0 — 修复：截断后没翻倍预算
- **真机现象**：记忆提取连续失败，两次都撞在同一处
  ```
  attempt1: output=3000(满) reasoning 6667字 textChars=93
  attempt2: output=3000(满) reasoning 8097字 textChars=0   ← 本该是 6000
  ```
- **根因**：翻倍条件写成 `textChars === 0`（只认"正文一个字都没有"）。
  第一次返回了 93 字残片，条件不成立 → 第二次仍用原预算
- **修复**：只要 finish 是 `max-tokens` 就翻倍——被截断本身就说明预算不够，
  不分有没有吐出残片
- 新增 1 项回归测试（共 510）
- 顺带确认 0.115 的两处改动在真机生效：
  `房间共有 0 条记忆，本次匹配 0 条。` / `房间共 5 条消息，本次匹配 3 条。`
## 0.115.0 — 工具能用之后的三个小修
- **`total` 现在总摆在第一行**
  - 真机反馈来自成员：「total 不是拿不到，limit 不小于命中数时工具不吐那行尾巴」——它说得对，
    `total` 一直在结构化输出里，但 render 从没打印过
  - 两个工具都改成首行「房间共 N 条…本次匹配 M 条」
- **私有记忆也能 Pull 了**
  - 以前工具只读 `room.memories`，而注入侧读「房间 + 私有」——
    个人经验推得进去、查不出来，两条通道视野不一致
  - 现在按调用者的 `member.profileId` 取私有库；隔离仍由 `privateStore.list()` 负责
- **修复工具注入链**：`privateStore` 经 `createBridge(getPrivateStore)` 传到工具注册处
- 新增 5 项测试（共 509）
- **至此 Memory Access 四层全部在真机验证通过**：
  成员报告 5 个 `muse_*` 工具齐全，且实际调用了 `muse_room_history` 拿到真实结果
## 0.114.0 — 修复：工具注册在插件作域，agent 继承不到
- **决定性证据**（新增的 restrictReport）
  ```
  插件作域：restrictableNames 59 个，含我们的 8 个
  agent 作域：restrictableNames 19 个，我们的 0 个
  ```
- **根因**：`tools.register()` 注册到**调用者 ctx 的作用域层**。插件 ctx 是 agent 作用域的**兄弟**，
  不是祖先——agent 只继承 root 全局 + 自己的作用域，所以看不到
- **修复**：改在**成员 agent 自己的 ctx** 上注册（`bridge.js` 的 `attachMemberTools`）
  - 宿主文档：「restrict 只遮全局工具，scoped registrations remain visible」
  - 所以成员预设的只读白名单也挡不到它们
- **同步调整白名单**：把本插件自己的 8 个工具从 `READ_ONLY_TOOLS` 移除
  - 它们是 scoped，本来就可见；写进 allow 反而会让 `restrict` 因「scope-local name」抛错
  - 白名单现在只列**别的插件**注册的全局只读工具
- 相关测试改为断言「这 8 个**不该**出现在全局白名单里」
- 504 项测试全绿
## 0.113.0 — 修复：inject 回调里注册到了派生作域
- **现象**：`restrictableMuse` 在插件侧显示 5 个工具齐全，成员侧依然是 0
- **根因**：`ctx.inject([...], (toolCtx) => ...)` 的 `toolCtx` 是**派生 ctx**。
  用它注册，工具落进派生作域，agent 作域看不到
- **修复**：inject 只负责「等 tools 就绪」，注册一律回到**插件原 ctx**
  ```js
  ctx.inject(["tools"], () => registerAllTools());   // 不传 toolCtx
  ```
- **新增 agent 侧实况诊断**：`member-restrict` 现在记录自己算出来的
  `knownCount / allowCount / knownOurTools / missingOurTools`，
  通过 `GET /muse-chat/api/diagnostics` 的 `restrictReport` 暴露
  - 这是唯一能区分「工具没注册」和「被白名单过滤」的证据
- 三种失败写法都记进注释：同步（服务未就绪）、setTimeout（作域丢失）、inject 派生 ctx（作域偏移）
- 504 项测试仍全绿
## 0.112.0 — 修复：工具注册到了错误的作域
- **现象**：0.111.0 让注册"成功"了（诊断显示 registered 三项齐全），但成员会话里**依然一个都看不到**
- **根因**：Cordis 的注册作域跟着调用栈走。用 `setTimeout` 重试时回调**丢了作域**，
  `tools.register()` 把工具注册到了错误的层——插件侧显示成功，成员侧不可见
- **修复**：改用 `ctx.inject(["tools"], (toolCtx) => ...)`
  - 依赖就绪时才执行回调
  - **回调仍在插件自己的作域里**，注册出来的工具才属于这个插件
  - 服务已就绪时走同步注册（作域天然正确）
- **诊断扩展**：`GET /muse-chat/api/diagnostics` 现在还会返回
  `restrictableMuse` / `restrictableRead` / `missingFromRestrictable`
  —— `restrictableNames` 正是 member-restrict 算白名单用的集合，
  它是「插件侧注册成功、成员侧看不到」的唯一分界线
- 两次失败模式都写进注释当反面教材：同步注册（服务可能没就绪）、setTimeout 重试（作域丢失）
- 504 项测试仍全绿
## 0.111.0 — 修复：重启后所有工具注册静默失败
- **现象**：DSH 重启后，成员会话的工具列表只剩 11 个（全是别的插件注册的），
  我们的 `read/glob/grep` 与 `muse_*` **一个都没有**
- **根因（两条叠加）**
  1. 本插件加载时 `ctx.get("tools")` 还没就绪 → 三个注册全部**静默跳过**
     （注册函数返回 `{registered: [], error: "拿不到 tools 服务"}`，但没人看）
  2. `member-restrict` 的白名单是「**此刻已注册**工具」与 `READ_ONLY_TOOLS` 的交集
     → 我们的工具没注册，就全部被过滤掉
- **修复**
  - 三个注册合并成 `registerAllTools()`，拿不到 tools 服务就**每 250ms 重试，最多 15 秒**
  - 新增诊断接口 `GET /muse-chat/api/diagnostics`：返回 tools 服务是否存在、
    三组注册的 registered / error、全局工具数与 `muse_*` 列表
- 教训：**注册失败必须可观测**。插件照常起（API 可用），成员那边只是静默少工具，
  光看插件是否加载根本查不出来
- 504 项测试仍全绿
## 0.110.0 — Message Store 的 Pull 侧：两个对话工具
- **`muse_room_history`**：检索本房间更早的发言
  - 按关键词 / 发言人过滤，返回 消息句柄 + 时间 + 预览（全文用下一个工具取）
  - 截断时如实说明「只给最近 N 条，不是全部」；查不到时提示换关键词
- **`muse_message_get`**：按 id 或句柄 `m12` 读完整原文（含引用）
- 补齐了一个真实缺口：`speechPrompt` 只推最近 24 条发言，**窗口外的对话原本谁都拿不回来**——
  长期记忆反而随时可查，这正好是反的
- 两个工具都进 `READ_ONLY_TOOLS` 白名单，随 bundle 发布；新增 15 项测试（共 504）
- **注意**：新增工具是插件启动时注册的，**需要重启 DSH 才能生效**。
  本次实测 disable→enable 返回 `restart-required`，成员会话里确实看不到 `muse_room_history`
## 0.109.0 — 记忆块：段间去重 + 推送带句柄
- **段间去重：一条记忆只出现一次**
  - 以前四段（相关/经验/决策/未解决）各取各的，同一条会被渲染 3–4 遍——
    实测 2 条记忆渲染出 4 段，大半预算花在重复上
  - 现在按「语义最强的段优先」分配：已定决策 → 还没解决的 → 相关记忆 → 你自己记下的
  - 真机验证：注入文本 251 字，句柄 #1/#4 各出现一次，无重复
- **推送摘要带上句柄与更新时间**（Push 与 Pull 之间的钥匙）
  - 以前：`- [decision] 缓存用 jsonl（架构师）` —— 没有 id，模型想细看只能先 search 碰运气
  - 现在：`- #1 [decision] 缓存用 jsonl（架构师 · 11-30）`
  - `muse_memory_get` / `get_source` 支持三种形态：完整 id / `#1` / `1`
  - `muse_memory_search` 结果也改成带句柄，与注入摘要写法一致
- **删掉 recent 段**：它算了、裁了，但 `memoryBlockText()` 从不渲染
  （最近对话由 speechPrompt 单独传）。留着它只会让 `total` 永远不触发裁剪
  - `BLOCK_BUDGET.total` 从 2200 降到 2000 = 各段上限之和，现在真正生效
- 更新 5 条旧契约测试（原本守「条目必须出现在某一段」）；新增 6 项句柄测试（共 489）
## 0.108.0 — 检索质量与诊断可信度
- **调用方的 limit 终于生效**
  - 以前 `Math.min(limit, SEMANTIC_MAX=4)` 把 limit 砍到 4：projection 传 8 只拿 4 条，
    记忆工具要 10 条也只给 4 条 —— **记忆一多，注入上限恒为 4**
  - 现在 `limit` 说了算，`SEMANTIC_MAX` 降级为默认值，新增 `SEMANTIC_HARD_MAX=20` 兜住失控
- **模糊召回不再写死 3 条**，跟着 limit 走
- **记忆工具会如实报告覆盖面**：`muse_memory_search` 输出新增 `total` 与 `hint`
  - 查不到 → 「房间里共有 N 条，但这条查询一条都没匹配上；换个说法再查」
  - 只查到少数 → 「只匹配到 X 条，不代表全部」
  - 查得全 → 不加提示
  - 实测有效：模型收到提示后**自己换了关键词重查**并找到目标
- **修复预算诊断说假话**：记忆/关系任务实际用 `max(budget, 3000)`，
  报错却用旧值 `min(budget, 1800)`，出现过「maxTokens=1800 截断（已用 6000 tokens）」
- **修复记忆提取总失败**：提示词没约束 content 长度（代码上限 300 字/条），
  三条就把 JSON 撑到 1300+ 字被截断 → 解析失败 → 一条记忆都落不了库。
  现在约束 title≤30 / content≤80 / quote≤40，条目数 0–3
- 检索评测无回归：13/15、精确率 77%、噪声 0.6；新增 6 项测试（共 483）
## 0.107.0 — Memory Access 第 ④ 层：记忆工具（按需检索）
- **三个只读工具**（全局注册，随 bundle 发布，无需额外安装）
  | 工具 | 作用 |
  |---|---|
  | `muse_memory_search` | 混合检索（有语义服务走语义+rerank，没有退回确定性召回），返回 id/类型/标题 |
  | `muse_memory_get` | 按 id 取完整内容（正文、标签、状态、来源） |
  | `muse_memory_get_source` | 查出处：谁说的、原话、原始消息 id |
  - 名称统一 `muse_` 前缀，避免发布后与别的插件撞名
  - **只读**：将来若加 `memory.forget` 这类写操作必须另立通道，成员只拿只读工具是安全边界
  - 三个名字都进了 `READ_ONLY_TOOLS` 白名单；并有测试保证「注册的工具 ⊆ 白名单」，
    防止发布后出现「装上却被 preset 静默挡掉」
- **真机验证（3 条记忆的房间）**
  - 技术架构师调用 1 次；风险分析师调用 3 次（2 次 search + 1 次 get）
  - 成功召回全部 3 条并按 id 取回详情
- **修复两个只有在真机才暴露的 bug**
  - ① `rooms` 是 `Map<id, room>` 而非数组，工具按数组处理 → 永远匹配不到成员，
    报错只说「不是成员会话」。现在兼容 Map/数组，且报错会带出「本次会话 id / 房间数 / 房间里的成员会话」
  - ② sessionId 的 `session-` 前缀形态不统一 → 匹配时两种都登记
- **成员自己发现的检索缺陷**（已记录，待修）：
  - 同一次查询换问法，召回从 1 条变 3 条 —— 检索面不全，不能拿一次结果当全集
  - `projection.js:279` 传 `limit: 8`，但 `retrieval.js:302` 的 `Math.min(limit, SEMANTIC_MAX=4)`
    把它砍到 4 —— 记忆一多，注入上限恒为 4 条
- 新增 `lib/member-memory-tools.js` 与 20 项测试（共 477）
## 0.106.0 — 群聊交流立场写进身份段（T2 措辞）
- 身份段新增两条（跨轮稳定，进系统提示词，不破坏缓存）：
  - 你是在群里说话，不是在提交评审文档：**优先回应其他成员还没解决的问题**，提出新发现或不同意见
  - 不要把每次发言都写成完整评审报告——需要报告时走交付物
- 依据：`bench/task-framing-experiment.mjs` 的对照（报告式 1/3 → 0/3，长度分布收窄）
- **真实房间验证（有工具）**
  | | 无 T2 | 加 T2 |
  |---|---|---|
  | 技术架构师 | 1774 字 | **1069 字** |
  | 风险分析师 | 1685 字 | **1382 字** |
  - 长度降 30–40%，但**架构师仍然写成了编号列表**（报告式 true）
  - 说明措辞能缓解形态，**不能决定形态**
- 共 457 项测试
## 0.105.0 — 自然表达原则（删除所有字数指标）
- **删干净**：`300–500 字`、`160/120/80/60 字`、`不超过 X 字` 在成员发言里**全部下线**
  - 提示词改为【自然表达原则】：一句话能说清就不展开；需要解释就自然展开；
    **不设置固定字数、句数或最低输出长度**，不刻意凑字数也不人为压缩
  - 长分析/技术方案/正式报告 → 走独立交付物，不塞进聊天气泡
- **删掉 `toChatLine()`**（util.js）：全库最后一处按字数截断的代码，已无人调用
- **删掉 `fullText` 死代码**（scheduler）：`said === full` 之后这个分支永远不成立
  （这条是群聊实测时被成员自己指出来的：「CHANGELOG 说不再需要，但 scheduler.js:244 还在写」）
- **实测发现：字数指标对模型几乎不起约束作用**
  | 提示词 | 技术架构师 | 风险分析师 |
  |---|---|---|
  | 「300–500 字」 | 1288 字 | 1426 字 |
  | 无任何字数指标 | **1774 字** | **1685 字** |
  说明真正的变量是**问题类型**（"评估完整性"本身就需要长篇），
  而不是我们给的目标数字；数字唯一的作用是诱发截断或有意压缩
- 共 457 项测试
## 0.104.0 — 不再为了聊天长度牺牲消息完整性
- **删掉服务端硬截断**：`toChatLine(full, 160)` → 原样保存
  - 实测影响：同一个问题下，成员回答从 **113 字** 变成 **1288 字**（另一位 1426 字）
  - `fullText` 不再需要（以前专门为了存被截掉的尾巴）
- **长度改成「期望值不是硬上限」**，按场景分档
  | 场景 | 目标长度 |
  |---|---|
  | 评审 Review | 300–500 字 |
  | 闲聊 Chat | 100–200 字 |
  | 主动插话 Chime | 40–80 字 |
  | 追问 Followup | 100–160 字 |
  - 提示词明写：**禁止为了贴近长度而删掉关键证据、前提条件或推理依据**
  - 需要完整方案/结构化分析时允许用 Markdown 并超出目标
- **展示密度交给客户端**：超过 320 字的气泡默认折叠成「查看完整回答（共 N 字）」，内容一个字节不丢
- 更新一条旧契约测试（原本守的是「气泡必须是截断预览」）
- 共 453 项测试
## 0.103.0 — 放开过程话（commentary 通道）
- **提示词不再一刀切禁止过程话**
  - 旧：`不要写「我先读一下文件」这类过程话`（结果模型把中间发现全塞进 reasoning，用户看不到）
  - 新：允许在**真的查到东西之后**先说一句过程，再给结论；但只说**发现**不报**进度**
  - 过程与结论必须分开：过程一句话（口语），结论单独一段
- **过程行展示**：commentary 挂在房间消息上，渲染为气泡**上方**的弱化可折叠行（`过程 N 条`），不占群聊气泡
- 新增 3 项提示词测试（共 453）
- **真机两次验证：commentary 仍为 0**
  - 成员会话里 9 条 assistant 消息，全部是「推理 + 工具调用」，只有最后一条有正文（256 字）
  - 模型在工具循环中不吐正文——这是模型习惯，不是提示词没生效
  - 因此该通道目前**保留但不依赖**：有则显示，没有也不影响
- **同轮暴露的真问题**：`toChatLine(full, 160)` 把 256 字的回答**截成 113 字**，
  其余只留在 `fullText`（展开全文）。这才是「回答显得薄」的直接原因
## 0.102.0 — commentary / final 分类
- **不再「只取最后一条 assistant 消息」**
  - 以前：`answers[answers.length - 1]`——中间写的分析会被最后一句短话顶掉
  - 现在：整轮压成时间线，逐条判定
    - `final`：本轮最后一条文本，且它之后没有工具事件
    - `commentary`：其余文本（通常出现在工具调用之前）
  - 依据 Meta Model API Responses 的 `phase` 语义（官方明确：不要只用"是不是数组最后一条"判断 final）
- **判不出 final 也不丢内容**：模型以工具调用收尾时退回最后一条文本
- `turn.messages` / `turn.commentary` 都会留存，供后续展示层使用
- 新增 `lib/runtime/message-timeline.js` 与 11 项测试（共 450）
- **真机发现（重要）**：当前提示词禁止过程话，模型把中间思考全放进 `reasoning` 块，
  `text` 只出现在最后一条——所以这个 bug 目前是**潜伏的**，等放开 commentary 才会真正起作用
## 0.101.0 — Memory Access 第 ① 层：身份走系统提示词
- **成员身份与行为约束不再进 user 消息**
  - 拆出 `speechIdentity()`：名字 / 立场 / 专业背景 / 边界 / 说话风格 / 本场职责 / 通用行为规矩
  - 由 bridge 注册成该成员 agent 的**系统提示词 section**（`muse:identity`，order 1000，`interpolate:false`）
  - `speechPrompt()` 只剩本轮内容：为什么开口 / 用户的问题 / 任务语义 / 最近对话 / 长度与工具策略
- **真机验证**：成员会话里那条 user 消息从 **827 字降到 174 字**，身份行与通用规矩均不再出现；
  成员行为未退化（架构师照旧评估、风险分析师照旧逐行挑错）
- **硬约束（写进测试）**：`speechIdentity()` 对同一成员必须**逐字稳定**——
  系统提示词一变就会触发宿主重写 head（consolidation），前缀缓存全失效，比不改更糟
- **优雅降级**：宿主没有 `systemPrompt.section` 时退回「身份拼进提示词」，
  记 `room.identitySectionWarning`；与记忆通道**各自独立降级**
- 四条路径都有测试：只有 context / 只有 section / 两者都有 / 两者都没有
- 新增 13 项测试（共 439）
## 0.100.0 — Memory Access 第 ② 层：记忆走运行时上下文
- **记忆块不再进消息历史**（这是本次的核心改动）
  - 之前：记忆被拼进 `speechPrompt()`，随 `agent.followup()` 变成**一条持久化 user 消息**。
    实测 3 轮讨论后成员会话有 6 条 user/message，每条都带着当时的记忆快照，轮数越多叠得越多
  - 现在：注册成 DSH 的**运行时上下文**
    `agent.ctx.systemPrompt.context({ name: muse:memory, order, required, text })`
  - 官方语义：运行时候选是 **replaced in place**（原地替换），会话里始终只有一份
- **真机验证**（成员会话日志）
  ```
  #8  kind=runtime-context  form=snapshot
      sections: …, muse:memory(431字)
      内容：【相关记忆】【你自己之前记下的】【还没解决的】
  ```
  - 记忆只出现一次，不随轮数累加
  - user 消息里不再包含记忆
- **优雅降级**：宿主没有 `systemPrompt.context` 时自动退回「拼进提示词」，
  并在 `room.memoryContextWarning` 里说明原因，功能不丢
- 约束记录：`text` 必须是**同步**函数，所以语义检索结果要在 followup 之前算好塞进 stash
  （异步补位仍走原路径，留待第 ② 层第二步）
- 新增 `lib/runtime/memory-context.js` 与 10 项测试（共 426）
## 0.99.3
- **`none` 加入推理档白名单**（实测上游接受且最快）
  - 完整枚举实测（直连网关）：`none` 1.3s < `low` 4.0s < `high` 6.1s < `xhigh` 7.4s < `max` 10.4s
  - `off` / `minimal` / `medium` 仍然 400
  - 官方报错文案没列 `none`，但它走另一个校验分支，能过
- **记录适配器声明的档位**（`room.recorderConfig.declaredEfforts`）
  - 实测宿主为该模型声明的是 `["off","low","medium","max"]`——**没有 `none`**
  - 所以插件目前取不到 `none`，实际生效仍是 `low`
  - 要真正用上 `none`：宿主要在模型元数据的 `reasoning.efforts` 里加上它，或开放自定义 body 透传
- 新增 `declaredEffortIds` 与 5 项测试（共 416）
## 0.99.2
- **修：记录员传的推理档是非法值**
  - 之前传 `effort: "off"`（取自模型 `efforts[0]`）。实测上游**直接 400**——
    `reasoning_effort` 只接受 `low|high|xhigh|max`（或 1–100 整数），`off/true/false/none` 都在枚举外
  - 现在只从 `VALID_EFFORTS` 白名单里挑，且按强度从低到高；模型只声明了非法档位时就**不发**（不发比发错强）
  - 顺带纠正认知：`reasoning_effort` 是**思考强度不是开关**，压到 low 只是变浅
- 真机验证：记录员 `{"model":"deepseek-flash","effort":"low","budget":3000}`
  - 结论/记忆/关系全部成功，推理字数从 4329–12187 降到 1770–3900
  - 产出「事实 4 / 共识 4 / 分歧 6」
- 对照实验记录（直连网关，同 prompt）：
  | 参数 | 耗时 | 推理 |
  |---|---|---|
  | 不传 | 18.4s | 0 |
  | `reasoning_effort: low` | 10.0s | 0 |
  | `reasoning_effort: off` | **HTTP 400** | — |
  | `chat_template_kwargs.thinking=false` | **2.0s** | 0 |
- **待办**：真正关掉推理要传 `chat_template_kwargs.thinking=false`（实测快 9 倍），
  但宿主 `llm.stream` 没有透传自定义 body 字段的口子
## 0.99.1
- **结论拆成两次调用（记录员专项优化）**
  - 起因：一次要 5 段 JSON 对推理型模型太重——实测推理写到 12187 字、正文 0 字，结论失败
  - 现在：`main`（最终建议 + 已确认的事实 + 达成的共识）与 `split`（尚存的分歧 + 待补充的证据）
    两次独立调用，每次 schema 更小
  - **分歧段失败不影响结论成立**：如实记一条问题，结论照常写入（允许部分成功）
- **记录员固定配置**：优先 flash 类模型 + 最低推理档 + 预算 3000
  - `pickRecorderModel` 优先 `flash|lite|mini|small|turbo|fast`，没有就退回第一个可用成员
  - `lowestReasoningEffort` 先解析模型声明的 efforts 再传（宿主会校验，传错直接抛错）
  - 配置记在 `room.recorderConfig`（provider/model/effort/budget），排查时一眼可见
  - 三个任务预算对齐到 3000：之前记忆按 0.6 折额，实测推理 12187 字时 3600 不够，白失败一次
- **顺带修**：`conclusionSchema` 之前漏了 `facts`，骨架和 system 描述对不上
- 真机验证（review 模式）：结论 succeeded（2 次尝试）、记忆与关系均 1 次成功，
  产出「事实 4 / 共识 4 / 分歧 2 / 待补 0」，两条分歧都带双方立场
## 0.99.0
- **讨论收敛后自动整理（不再需要手动点「整理结论」）**
  - 调度器在一轮对话结束后判断是否该整理：**跑完即收敛**（以前要等「重复」或「沉默」，
    而 brief 深度只有 2 轮，永远等不到，于是永远不整理）
  - 挡住寒暄：请求短于 10 字（hello / 大家都出来说个话）不生成结论卡，省三次模型调用
  - 同一轮只整理一次（按最后一条成员发言是否已被结论的 sourceRefs 覆盖判断）
  - 上次整理全失败时不再自动重试，等人工
- **结论卡改成五段结构**：已确认的事实 / 达成的共识 / 尚存的分歧 / 待补充的证据 / 最终建议
  - `facts` 是新字段，和共识一起送原话核对
  - **分歧和待补证据允许非空**——收敛不等于把分歧抹平（实测：漏项数 14 vs 13 的分歧被如实保留）
- **失败码体系（v1.4）**：多 Agent 平台不是单次问答，四类失败必须分开
  - `reasoning_budget_exhausted` / `output_truncated` / `reasoning_only` / `empty_output`
  - `invalid_json` / `tool_calls_only` / `provider_error` / `auth_failed` / `rate_limited`
  - `context_window_exceeded` / `quota_exhausted` / `aborted` / `no_response`
  - 错误码记在 `job.code`，重试策略按码判断（鉴权/额度/上下文/中断不重试）
- **推理预算自适应**：检测到「预算被推理吃光」时下一轮**预算翻倍**重试（上限 8000）
  - 实测触发场景：v4-pro 把 2400 token 全花在 6443 字推理上，正文 0 字
- **深度不再只管轮数**：Brief 低 / Standard 中 / Deep 高，也决定 finalize 的预算档
  （1200 / 3000 / 6000）；`pickReasoningEffort` 供宿主声明了 efforts 时选档
- **成员显示真实身份名**（Agent Profile），而不是「角色1/2/3」；新建房间没 Profile 时
  兜底成有意义的默认身份（技术架构师/风险分析师/验证工程师）
- **允许 Agent 在信息不全时先给有边界的判断**，不再用「等你说清我才能答」阻断讨论
- **修复「展开全文」不随状态切换**：展开后显示「收起全文」，全文区加左侧色条与气泡关联
- 新增 `test/finalize-trigger.test.mjs`（13）、diagnostics 扩到 31 项；共 396 项
## 0.98.2
- **DeepSeek 头像换成官方鲸鱼**（不再是我手绘的近似版）
  - 从 DSH 自己的 `resources/icon.png`（1024px）里把鲸鱼抠出来：按亮度反推 alpha，
    去掉浅灰底片与边缘阴影，输出 320px 透明 PNG
  - 内联成 data URI（约 29KB），客户端不依赖资源路径；320px 源图在 16–96px 显示尺寸下都清晰
  - 鲸鱼本身是深色的，所以底片用浅灰 `#f4f5f7`——和 DSH 官方图标一致，也和你给的参考图同思路
- 三个标记现在统一为「圆角底片 + 居中标记」：DeepSeek 浅底深鲸 · GLM 黑底白 Z · Kimi 黑底白 K + 蓝点
- 源图保留在 `bench/deepseek-whale.png`，便于重新生成
## 0.98.1
- **模型头像：按所选模型显示对应品牌标记**
  - 三个标记重画成**统一规格的矢量**（24×24 圆角底片 + 居中标记 + 品牌色），
    任何尺寸都清晰——原图只有几十像素，直接放大会糊
  - DeepSeek 白底蓝鲸 · GLM 黑底白 Z · Kimi 黑底白 K + 蓝点
  - 统一规则让三者并排时视觉重量一致；有底片的品牌不再叠一层 tinted 背景
  - 未识别模型仍用「首字母 + 哈希底色」兜底
  - 接入位置：成员卡片、成员详情头部、@ 提及列表（走同一个 `ModelAvatar`）
- 顺带：`modelBrand` 补上 Kimi / Moonshot 识别
- 渲染测试补 `ModelAvatar` 桩；顺带修正测试里的 `h` 垫片——它原来不执行函数组件，
  导致 `h(ModelAvatar, ...)` 变成一个空壳（这类断言会假通过）
## 0.98.0
- **新建群聊页面重做（三步向导 + 双栏）**
  - ① 话题设置 → ② 成员配置 → ③ 确认创建
  - 左栏：成员卡片（拖拽把手 / 头像 / 名字 / 擅长 / 本场分工徽章 / 模型 chip / 复制 / 移除）+ 全局讨论策略
  - 右栏：成员详情（本场分工、职责与行为指引、模型覆盖）与结构说明两个页签
  - **保留「身份与分工的区别」说明**：Agent Profile 是长期身份（能力、经验、记忆，跨房间复用），
    本场分工只是这次讨论里的任务，可按需变更
- **成员配置改为复用已有 Agent Profile**
  - 新增 `GET /muse-chat/api/profiles`：列出可复用的身份，并带上「被几个房间用过」
  - 建房时传 `profileId` 即沿用该身份，不再按名字新建
- **本场分工（role）正式变成房间级**
  - 修正 `sameIdentity`：**本场分工、房间级模型覆盖、由分工推导出的能力，都不再参与长期身份判定**
  - 这修的是一个真实缺陷：同名的两个人，只因为本场分工不同就被复制成第二个 Profile（实测 2→3）
- **新增职责与行为指引（`member.duty`，200 字上限，房间级）**
  - 不进 Profile；注入发言提示词（「本场职责：…」）
  - 每份分工有默认文案，最后一条都是「根据证据修正」——讨论能收敛的关键
- **模型配置：默认继承 Profile，可本房间覆盖**（不覆盖时下拉置灰，一眼看得见继承的是哪个）
- 全局讨论策略三组：自由讨论/方案评审 · 协作讨论/独立首答 · Brief/Standard/Deep
- 新增 `test/setup-wizard.test.mjs`（14 项渲染测试）、identity 补 6 项
- 工具：`bench/render-setup.mjs`（真实组件渲染成 HTML 供截图）
## 0.97.1
- **修复：raw 为空时分不清原因**（0.97.0 遗留的诊断盲点）
  - 以前超预算 / 被安全拦 / 流中断 / 模型真空响应，一律只报「输出不是 JSON 对象」
  - 现在从宿主的 `StreamChunk` 协议里收三样事实：`finish.reason.kind`、`failure.code`、`usage`
    （含 `reasoningTokens`）与 `reasoning-delta` 长度
  - 诊断结论直接写进任务错误文案，例如：
    - `输出被 maxTokens=1200 截断（已用 1200 tokens，其中推理 1100）`
    - `模型只产出了推理、没有正文（推理 800 tokens，预算 900 可能被推理吃光）`
    - `模型调用失败（AUTH）：…`
    - `模型返回空内容（finish=stop，输出 3 tokens）`
  - 每次调用的观测存进 `job.trace`（保留最近 4 次），界面与排查都能看到
- **顺带（同一处逻辑）**：鉴权 / 额度 / 上下文超限这类致命错误**不再浪费第二次调用**
- 新增 `lib/runtime/diagnostics.js` + `test/diagnostics.test.mjs`（17 项）
- 不含任何其他功能改动
## 0.97.0
- **JSON 遵守率实测修正**（三次真机失败后定位）
  - 模型把结论写成 markdown → JSON 约束移到**用户消息末尾**，并加反向指令
  - 模型自创键名（`{"decision":...}`）→ 末尾给出**确切的键名骨架**，要求一字不改
  - 三个任务都在复述结论 → 每个任务补「这一轮只做什么」的 intent 行
  - raw 完全为空 → 推理型模型吃掉了预算，预算提到 2400/1800/1200
  - 修后真实链路：`overall=complete`，结论 1 条、记忆 1 条
- 尚未解决：raw 为空时**分不清**是超预算、被拦还是流中断（见 spec 第九节）
- **Finalize 拆成三个独立任务（P0 修复：一次失败三样全丢）**
  - 起因：真机实测模型返回 markdown 而非 JSON → `unparsable` → **结论、记忆、关系一起丢**，
    界面只有一句「小结生成失败」，且无法单独重跑
  - 现在：Conclusion / Memory / Relation 三个独立任务，各自状态、各自持久化、各自可重试
  - **架构硬规则：任何单个任务失败，不得回滚其他已经成功的结果**（允许 partial）
- **四项恢复机制**
  - 原始输出留存：无论 JSON / markdown / 代码块 / 异常文本都存进 `job.raw`
  - schema 校验：不只判 JSON.parse 是否成功；结构不对→重试，局部坏数据→只丢那一条
  - 自动重试：第一次失败用**修正提示词**再试；再失败记 `retryable_failed` 等人工/队列
  - 幂等：任务键 = topicId + 结论版本 + 任务类型；写入按内容去重，重复执行不出重复条目
- **任务状态五态**：pending / running / succeeded / retryable_failed / permanent_failed
  - `attempts` 数「本次执行调了几次模型」，`runs` 数「被执行过几次」，两者分开
- **界面**：状态条分开显示三个任务（`JobBar`）
  - 失败项标「失败·可重试」并给**单独重试**按钮，只重跑那一个
  - 永久失败 / 次数用尽不给重试入口；失败原因直接露在条上
- **接口**：`POST /rooms/:id/retry` `{ job }`；`/finalize` 返回 `jobs` 状态
- 新增 `test/jobs.test.mjs`（27）、`test/finalize-jobs.test.mjs`（13）、`test/jobbar.test.mjs`（10）
- 文档：`docs/specs/finalize-jobs-v1.3.md`
## 0.96.0
- **Memory 关系浏览（按关系看，而不只是列清单）**
  - 列表视图：有关系标记的条目整行可点，显示「关系 N」；头部显示「可展开关系 M」
  - 详情视图：点进去看这一条的全部关系，每条都能继续点穿，带「← 返回集体记忆」
  - 关系分组按**站在当前条目视角**措辞：
    - 取代了这几条 / **被这条取代**（方向反了会让人读错）
    - 由这几条合并而成 / 被合并进这条
    - 相互关联（**关联天然双向，不分「关联/被关联」，否则同一条显示两遍**）
  - 非节点关系也一并展示：证据（tool→target）、升级来源、所属讨论段、出处发言、关于提出者的立场
  - 详情视图高度 560px（列表仍是 320px）——320 会把讨论段/出处/立场截掉
- 修正两个渲染缺陷：
  - `MEM_STATUS_LABEL.active` 是空串，用 `|| item.status` 兜底会漏出英文 `active` 徽章
  - `V.memDetailTitle + ` 把样式对象拼成了字符串，样式失效
- 测试：新增 `test/memory-graph.test.mjs`（9 项）+ `test/memory-panel.test.mjs`（14 项）
  - 从 `client.js` 源码抽取真实函数执行，测的是已发布代码
  - 渲染冒烟测试用最小 React 垫片跑真实组件，**抓出上面两个渲染缺陷**
- 工具：`bench/render-panel-views.mjs`（真实组件渲染成 HTML 供截图）、`bench/seed-relations.mjs`
## 0.95.0
- **Collective Memory v1.2 · 语义检索（Semantic Memory Retrieval）**
  - 新增 `runtime/semantic.js`：gateway-staging 的 embedding + reranker 客户端
    - embedding：**Qwen3-Embedding-4B**（查询加指令前缀，文档不加）
    - rerank：**bge-reranker-v2-m3**
    - 向量按 `模型:文本哈希` 缓存落盘；失败冷却 60 秒；单次 15 秒超时
    - 凭据走 `ctx.credentials.resolve("MUSE_SEMANTIC_API_KEY")`，退回环境变量
  - `retrieval.recallAsync`：语义召回 → reranker → **融合打分 0.6×cosine + 0.4×rerank** → 截断
    - **精确关键词命中钉在最前且不参与重排**（上语义最容易丢的就是精确召回）
    - 失败隔离：接口挂了/冷却/异常 → 安静退回 v1.1 确定性召回，发言永不中断
  - `projection.speakContextAsync`：语义路径；语义不可用时自动用同步版
  - 编排接入：`createScheduler` 与 `createIndex` 传递 semantic，未配置时行为与 v1.1 完全一致
- **检索评测基线**：`bench/retrieval-eval.mjs`（6 场景 15 用例，纯本地确定性）
  - v1.1 → v1.2：用例通过 13/15 → **15/15**，精确率 77% → **79%**，噪声 0.6 → 0.7，隔离始终 0
  - 两条「表外近义」用例（授权→权限、防止数据丢→备份恢复）转绿
- 模型选型用实测数据决定：Qwen3-Embedding-4B 是唯一「满分且精确率超过基线」的；
  发现 `text-embedding-3-small` 输出与 `bge-m3` 逐位相同（同后端别名）
- 新增 `test/semantic.test.mjs`（14 项，全离线打桩）
## 0.94.0
- **Collective Memory v1.1 · P1：记忆能力增强**
  - **Consolidation / Archive**
    - 合并：同 kind + 同标签签名 ≥3 条 → 一条 `insight`（`consolidates` 回指每条原文），原文全标 superseded 不删除
    - 不用相似度聚类：中文短标题上 bigram 不可靠（「采用方案 A / B」相似度 0.60 却是不同方案）
    - 归档：超过 60 天的 claim/lesson/insight 改 `archived`（还能取回）；**决策与事实不归档**
    - 顺带修正：投影里决策上限 5 → 12（老决策仍然有效，不该按「最近几条」截断）
  - **Interaction Relations（认知关系）**
    - 新增 `runtime/interactions.js`：`challenge` 反对 / `support` 支持 / `extend` 补充
    - **模型提出 + 确定性核验**：from/to 必须是真实成员、不能是自己、quote 必须逐字出自 from 的原话
    - 核验不过一律丢弃；未化解的反对/补充进「未解决」段，support 不进（只产生噪声）
  - **Hybrid Retrieval（混合检索）**
    - 新增受控同义词表（回滚↔恢复、崩溃↔宕机、并发↔多进程…）+ 字符二元组 Jaccard 模糊召回
    - **不上 embedding**：没有对应基础设施，是独立决策
    - 实测：「崩溃之后怎么恢复」现在能召回「jsonl 回滚需重写全量文件」（P1-3 之前是空的）
- 新增 `test/consolidation.test.mjs`（11）、`test/interactions.test.mjs`（13）
- 文档：`docs/specs/collective-memory-v1.1.md` 补 §六（P1 三项）
## 0.93.0
- **Collective Memory v1.1 · P0：Fact 路径 + Private Memory + 双向隔离**
  - **Fact 正式写入路径**：`Evidence → Fact`，判据确定性、不调模型
    - 发言时采集工具证据（`turn.toolEvidence`）：只采**成功**的调用，按 callId 配对
    - 升级条件：本人读过 + 断言（或它所在那轮的原话）提到该目标 → claim 变 fact，带 `evidenceRefs`
    - 读失败、别人转述、目标无关 —— 一律不升级
    - **Fact 的定义写死在 spec 里**：它验证的是「谁读了什么然后说了什么」，**不是「世界真的是这样」**
  - **Private Memory**：`~/.dsh/muse-chat-rooms/private-memory.jsonl`，按 **profileId** 归属（跨房间稳定）
    - 只有 `lesson` 可以私有；`claim`/`decision`/`open`/`fact` 一律留在房间
    - 实测发现模型会把项目事实误标 private（「架构师称 journal.js 会跳过坏行」），
      导致房间其他人看不到——所以收窄到个人经验
  - **双向隔离**：同房间看不到别人的私有；跨房间看不到房间记忆；私有跨房间跟着 profile 走
  - 修正 `ownMemories`：原来只扫 `room.memories`（漏私有库）、且拿 `member.id` 比 `owner`（而 owner 是 profileId）
- 新增 `test/fact-private.test.mjs`（22 项）
## 0.92.0
- **集体记忆浏览入口**：更多 →「查看集体记忆」
  - 顶部面板，沿用会话面板的结构，不引入新交互
  - 筛选：生效中 / 全部；按类型（决策 / 主张 / 经验 / 未解决）
  - 每条显示原话（「核对不过不入库」的承诺在界面上直接兑现）
  - **已被取代的划线显示、不隐藏**，并标出「→ 已被取代为」「← 取代了」——「为什么改」是最值钱的记忆
  - **有争议的明确标红**——观点冲突不等于失效，两条都在
  - 关联条目、提出者、标签、时间；头部显示「核对拦下 N」（没入库的候选）
  - 没有房间时菜单项置灰并提示，不打开空面板
- **journal：`memoryEvents` 回放时合并而不是覆盖**
  - 正常运行时 `write()` 每次落完整数组，不会丢；合并是一道防御性兜底
  - 防的是「外部脚本直接 append patch」或「将来新增的写入路径忘了带完整数组」
  - 同一条事件按 `type|memoryId|at` 去重；`conclusions` **不**合并（revision 原地改状态，合并会让旧版复活）
- 新增 4 项 journal 账本测试
## 0.91.0
- **Collective Memory v1.0 · M6：检索（三层召回，全部确定性）**
  - 新增 `runtime/retrieval.js`：tag 命中 → 关键词召回 → 关联扩展
  - **关键词召回**：用户此刻这句话里的词出现在记忆 title/content/tags 里即可召回，与 tag 无关
    - 修的是 M5 实测的缺口：记忆 tag 是「存储,jsonl,sqlite」，用户问「回滚」一条都召不回
    - 中文按 2 字窗、英文标识符按整词；短标识符（方案 A / 选 B / 版本 v1）只在引导词后面单独成词
  - **关联扩展**：沿 `relatedIds` / 同 `requestId` / Topic 的 `relatedTopics` 多走一跳，只走一跳
    - 召回决策时带出它的依据，成员不会只看到「已定用 B」却不知道为什么
  - 兜底补足改为**条件触发**：召回到了相关的就不再硬塞无关的通用记忆
  - `contextBlock` 的 relevant 段接入 `recall()`，把用户原话作为查询传入
- **已知边界（写进注释与测试）**：确定性匹配只认字面，不认同义——
  记忆写「回滚」、用户问「恢复」，召不回。同义召回要靠语义 Top-K（需要 embedding，明确不在本步）。
- 新增 `test/retrieval.test.mjs`（21 项，含 3 条边界测试）
## 0.90.0
- **Collective Memory v1.0 · M5：关系层（G-Memory 三图的第一版落地，不上图库）**
  - 新增 `runtime/relations.js`：全部确定性推导，不让模型填关系
  - **Message**：新增 `requestId`（归属到哪次用户请求）、`replyTo`（@了某人 → 指向他之前最近的一条）
    - `challenges[]` / `supports[]` 只留字段，第一版不从语义上猜
  - **Topic**：新增 `queryOf`（由哪条用户消息发起）、`relatedTopics[]`（按各段记忆 tag 重合关联）、`title`
  - **Memory**：新增 `requestId`——solo/panel 整理出的记忆也有归属了（以前只有 debate 才有 supportingTopics）
  - 顺带修复：`projection` 读的 `topic.title` 一直是 undefined，Thread Summary 实际在显示整段原话；现在开段时写入 title
  - 只加字段不改行为；关系字段只追加
- 新增 `test/relations.test.mjs`（15 项）
## 0.89.0
- **Collective Memory v1.0 · M4：Context Block 六段投影**
  - `projection.contextBlock()`：recent / threadSummary / relevant / experiences / decisions / unresolved
  - **Agent-aware**：`relevant` 按成员 `capabilities` 召回，补足时只拿无专业标签的通用记忆——
    架构师捞不到风险官的专业记忆，反之亦然
  - `experiences` 只取成员本人参与的记忆
  - **裁剪顺序固定 ①→⑥**：预算不够先砍 recent，决策与未解决最后才砍；每段各有上限
  - 有争议的记忆带「［有争议］」标记保留，不当作失效
  - 被取代（superseded）的记忆不进任何一段
  - Thread Summary 只取已结束/被中断的讨论段，进行中的不算「之前定过的」
  - 五段记忆拼进发言提示词；没有记忆时整块不出现
- 新增 `test/projection.test.mjs`（10 项）
## 0.88.0
- **Collective Memory v1.0 · M3：Memory Store 最小版**
  - 新增 `runtime/memory.js`：条目模型 + 只追加 + 生命周期事件 + 可重放重建
  - **Claim 与 Fact 分离**：提取模型只能产出 `claim/decision/lesson/open`，`fact` 一律拒收（它需要外部证据）
  - **观点冲突与事实失效分离**：`decision` 被新版取代（旧条 superseded + 定格 validUntil + 双向链接）；
    `claim/lesson/open` 永不取代，只建立关联（两条并存，不裁决谁对）
  - **核对准入**：claim/decision 必须带可核对的原话，对不上只留 `memory/rejected`、条目不进库
  - 记忆变化全部写进 `room.memoryEvents[]`（Event Store），`room.memories[]` 可由事件全量重放
  - 整理提示词顺带产出 `memories[]`，并把「已有记忆」段喂回去避免重复提取
  - `memoryBody` 输入含已有记忆，模型自己避开重复
- 新增 `test/memory.test.mjs`（11 项）+ 2 项集成测试
## 0.87.0
- **Collective Memory v1.0 · M2：结论版本化**
  - 结论不再每轮覆盖：写入 `room.conclusions[]`，旧版标 `superseded` 但保留
  - 每条 revision 带 `id` / `rev` / `status` / `reason` / `at` / `sourceRefs`
  - 双向链接：新版 `supersedes` 旧版，旧版 `supersededBy` 新版、`validUntil` 定格
  - `room.conclusion` 保留为「当前 active 的视图」，老读路径不用改（影子并存）
  - 老房间惰性迁移：只有单个 `conclusion` 的，加载时转成 `conclusions[0]`
  - 记录员提示词：有上一版时必须说明「为什么改」，没变就留空、不许编
  - 前端：卡片显示版本号，可展开「查看历史 N 版」（含每版理由）
- 新增 2 项测试：revision 递增与双向链接、老数据迁移
## 0.86.0
- **Agent Identity P1 第 3 步：模板迁移、dirty 重建、版本追溯**
  - `GET /rooms/:id/templates` 导出身份配置（`schemaVersion: 1`），**不含** sessionId / modelApplied / profileId / 凭据
  - `PATCH /rooms/:id/members/:memberId` 改身份配置：Profile 版本 +1，老字段同步
  - 改名不重建会话；改 role/identity/persona/capabilities/provider/model → `rebuild: true`，标 dirty，下一轮换会话
  - `markDirty` 同时写 `session.syncState` 与顶层 `dirty`（bridge 已有判断，不引入第二套语义）
  - 每个 turn 记录 `profileVersion`，可追溯「这句话是哪版身份说的」
  - 未注册能力在 PATCH 时同样被拒（`E_MUSE_CAPABILITY`）
## 0.85.0
- **Agent Identity P1 第 2 步：Agent Card 接线**
  - `capabilityOf` 改为读 Membership 快照的 `capabilities`（数组第一个为主能力），role 字符串推导降为兜底
  - 新增 `hasCapability(member, cap)`：多能力成员可匹配多个，选人不再只认主能力
  - 建房时校验能力：未注册的 ID 直接 400（`E_MUSE_CAPABILITY`），不允许自由文本进入路由
  - `identity` / `limits` 注入发言提示词；没有快照的老成员不会出现空占位
  - 实测：`role="主张"` 但声明 `capabilities=["risk"]` 的成员，在「有什么风险」的问题里被正确选中
## 0.84.0
- **Agent Identity P1 第 1 步：数据模型拆分（行为不变）**
  - 新增 `runtime/profiles.js`：全局 Agent Profile 存储（append-only JSONL，版本递增，白名单字段）
  - 新增 `runtime/identity.js`：老 participant → Membership（`profileId` + 快照 + 会话归属）的惰性迁移
  - `RoomMembership` 增加 `snapshot` / `session{state,syncState,modelApplied,dirtyReason}`
  - 建房时为每个成员创建 Profile；同名**同配置**复用，同名**不同配置**视为另一个人
  - 能力 ID 统一：`tester` → `testing`，新增 `code_review` / `research`，共 8 个内置能力
  - 第 1 步刻意不改行为：老字段全部保留，调度与路由继续读它们
- 新增 `test/identity.test.mjs`（12 项）：存储、迁移幂等、复用规则、dirty 标记
## 0.83.0
- **删除 ACK**：不再让模型生成「我先看下目录结构」式回执。改为轮次一开就写 `room.activity`，
  前端显示「某某 正在思考 / 正在用 read」的真实状态。
- **删除 Social**：不再有第二条执行路径。寒暄和任务走同一个 agent，Router 只解析结构信号。
  - 词表从 10 张降到 3 张（复数指代 / 讨论词 / 分析词）
  - `intent.js` 从 250 行降到约 110 行，删掉 `socialOf` / `taskIntentOf` / `speakByLlm` / `socialPrompt`
  - 「都说说自己是负责什么的」与「你们都是干什么的」不再分叉（原来一个 social 一个 panel）
  - 没有 `kind=social`、`smalltalk`、`stopReason=social`
- **Finalize 按需**：`solo` / `panel` / `mention` 不再自动出卡，面板直接展示聊天记录；
  新增 `POST /rooms/:id/finalize` 与「更多」菜单里的「整理结论」；`debate` 收束时仍自动生成。
- 实测：4 个模型收到「大家好哇」全部 0 次工具调用——寒暄不需要提示词约束，agent 自己会判断。
## 0.82.0
- **成员只读补齐本地读（P2-7b 完成）**：插件自己把 `read` / `glob` / `grep` 注册成**全局工具**，
  再由 `member-restrict` 的 allow 清单保留。原因是 `tools.restrict({ allow })` 对所有层生效，
  预设内 scoped 的读工具会被一起挡掉，而 `deny` 又挡不住 scoped 的写/执行工具。
- 预设里 `tool-fs` 改为 `read: false`，避免同名工具重复注册；普通会话仍用 tool-fs 的 scoped 版，行为不变。
- 工具定义手写，不依赖 `@deepseek-ai/dsh-tools`（插件以 `link:` 安装时 Node 解析不到宿主包）。
- 实测成员工具集 20 个：`read`/`glob`/`grep` + 远端读 + 网络读；`rw_write_file`/`rw_exec`/`ssh_exec` 等全部不可见。
## 0.81.0
- **群聊成员只读（P2-7b）**：新增预设插件 `member-restrict`，在 agent 作用域调用 `tools.restrict()`，
  全局工具只保留只读的那部分。`write` / `edit` / `pwsh` / `rw_write_file` / `rw_exec` / `rw_remove` /
  `rw_push` / `ssh_exec` 等一律拿不到；本地读、远端读、网络读保留。
- 采用**白名单驱动**（默认拒绝）：宿主以后新增的工具，成员默认没有，不会因为黑名单漏项而多出写权限。
- ⚠️ **需要重启 DSH 一次生效**：`member-restrict` 是预设里的独立插件入口，模块有进程级缓存，
  新增或修改它之后 `plugin_manager` 会报 `restart-required`。
## 0.80.0
- **成员真的用配置的模型**：会话建好后（以及复用时）调用 `sessionController.selectModel`，
  把成员自己的 provider/model 设进去。以前界面显示一个模型、实际跑宿主默认模型。
  已真机验证 `gateway` 与 `gateway-staging` 两个渠道的模型分别落在各自成员的会话里。
- 模型不可用时**回退默认并警告**：成员面板显示 `⚠ 原因`，系统消息提示一次，房间照常跑完。
- **全场发言计数统一**：`totalTurns` 移进 `speakOnce`，一次性 Plan（单答/多角度/点名）也计数，
  座次轮转和全场发言上限对它们生效。
- 状态文案：`awaiting_user` 时头部显示「等你回答」，不再同时显示「已结束」。
## 0.79.0
- **全文回归为业务事实源**：`fullText` 是 Agent 的真实发言，`text` 只是气泡预览。
  投影、总结、结论整理、原话核对、收敛判定、@点名检测统一走 `bodyOf(message)`
  （`fullText ?? text ?? ""`，用 `??` 不用 `||`）。
  修掉「模型引用了被气泡截掉的尾巴，却被判成编造」这类误判。
- 气泡预算与提示词对齐（120 / 160 / 80 / 60），不再出现「按提示词写也会被截断」；
  Social 明确 1-2 句、80 字。
- 读全文不等于无限塞：投影保留 6 条 × 160 字上限，总结新增 12000 字总预算，超出标注「后略」。
- 截断省略号去重：原文本身以 `…` 结尾时不再变成 `……`。
- 新增 `test/boundary.test.mjs`：静态禁止业务层直读 `message.text`，把「展示层与业务层分离」变成可执行约束。
## 0.78.0
- **发言提示词按 action 分支**：解释（讲清楚、举例，不滑向评审）和独立分析（先给结论再给依据）
  是两套任务语义，不再所有非 Social 请求共用一个模板；主动插话/追问/评审保留自己的任务。
- **删掉「必须 @你 问一句」这条硬要求**：模型不确定时只需要说明不确定和缺什么信息，
  不需要把整个群聊停下来等用户拍板。
- **不再扫描正文里的 `@你` 来暂停房间**：文本表达不等于调度状态。
  「一个成员提出非阻塞问题」不会再清空其他成员的发言队列；`awaiting_user`
  只能由结构化信号触发（工具接入后再启用），在此之前成员说完即结束，用户直接插话推进。
## 0.77.0
- **Social 不再分类型**：「都出来冒个泡」「都说说自己是负责什么的」「大家早上好」「大家辛苦了」
  在路由上完全一样（smalltalk + audience + one_shot），不再有 panel-roster 这种独立类型。
  分类器只判断「这是不是社交互动」，具体说了什么交给 Prompt 理解。
- Social Prompt 改为理解原话：要求介绍职责就一句话介绍自己，只是打招呼就应一声；
  不强制格式、不要求观点/证据/结论、不主动 @ 用户。
- `matched` 只表示命中的规则（social / panel-intent / debate-room …），不再是第二套业务分类；
  招呼/召集/寒暄的细分放到 `detail` 诊断字段，不参与路由。
- 修 bug：`panel-roster` 没被识别成 Social（`intentIsSocial` 按 `social-` 前缀判断），
  导致「都说说自己是负责什么的」实际走了 Panel 并生成成员要点卡。
## 0.76.0
- P0-1 一次解析：`parseMessageIntent` 一条消息只解析一遍，产出 action / audience / interaction；
  `socialResponders` 不再自己读文本，只读 `audience`。旧的 SOCIAL_MAX_REPLY / INTRO / ALL 三份重复词表合并进 AUDIENCE_ALL_PATTERN。
- 寒暄判定修正：「都出来冒个泡」「大家早上好，都吃了吗？」「你们都在吗」不再落到 Solo；复数指代 = 全员（寒暄不再有 2 人上限）。
  问号不再一票否决，改判任务意图。
- 「内容词」改为任务意图（任务动作 + 工作对象 / 任务请求结构）：`吃了吗`、`在干嘛` 里的动词不算任务；
  `都出来冒个泡，顺便检查下代码` 判 analyze + audience=all → Panel（不丢 audience）。
- 显式命令只压自己那一维（选「单答」不会把 action 也改掉）。
- 成员名不再撞词表：`@验收官` 不会被当成「验收」这个任务动作。
- `room.intent` 落库（source / matched / confidence），出问题时能看出这条是规则判的还是兜底。
## 0.75.0
- 结论卡按 Plan 分形状：Social 不出卡；Panel → **成员要点卡**（每人一条要点，不假装有共识）；
  Solo/Mention → **单答卡**（答案 + 依据）；Debate → **讨论结论卡**（共识 / 分歧 / 待核实 / 交付物）。
- 一次性请求的核对改成确定性的「引用是否出自本人发言」，不再让另一个模型去判；对不上的条目标「原话未核对上」。
- 修「单答卡答非所问」：Solo/Mention 里问「这个插件是做什么的」不再被判成 smalltalk（否则成员会自报家门），
  Mean 词表补 做什么/干什么/有什么 等；evidence 保留 quote 才能核对。

## 0.74.0
- 修 Panel/单答里 @ 别人时的崩溃（`item.round` 读到 null → 「发言失败」气泡）：一次性 Plan 改为真队列，
  被点名最多追补 2 轮；主动插话只在讨论里发生。
- 一次性请求的结论只整理「这一次」：同一个房间先后问两件事，不会把上一轮的招呼混进本次结论。

## 0.73.0
- Social 响应人数：「大家都出来说句话」这类明确全体意图 → 全员回应；空回复先重试、再退一句短应声，
  不再静默少一个人。

## 0.72.1
- 修寒暄收尾：Social 不再生成结论、空回复不再写「没给出内容」、结束原因改为 `social`（不再显示辩论的结束文案）。

## 0.72.0
- 会话清理面板：「更多」菜单进入，显示活跃/被替换/脏成员/已归档；预检（dryRun）→ 确认归档两段式，
  明确标注归档不释放存储。后端补充 `dirtyMembers` / `prunedSessions` / 成员旧会话明细。

## 0.71.0
- Artifact 导出到工作区：`docs/muse-artifacts/`，默认不覆盖（撞名 -2/-3）；远程工作区需
  `patches/dsh-remote-writefile` 补丁（重启生效），未启用时明确报错而不是写本地镜像。

## 0.70.0
- 产品文档：重写 README（能力表、安装、使用、结构、边界）、截图、发布检查清单与 `scripts/check-release.mjs`。

## 0.69.0
- Markdown Artifact：一段讨论生成独立、可追溯、版本化的快照；非收敛（预算耗尽/用户暂停/中断/停止）必须标注；
  证据按 Topic 过滤并带 `文件:行号`；路由可直接下载，界面原位预览 + 复制。

## 0.68.0
- 跨 Topic 历史切换：历史段只读查看，输入框替换为「正在看历史段 · 只读 / 回到当前段」；
  用户原话回填所属段，历史段自包含。

## 0.67.0
- Topic Origin 展示：原始诉求、状态、第 N 段/时间/轮数；历史段只读列表。

## 0.66.0
- Topic 作用域：一段活跃 Topic（origin/state/turnCount），消息与轮次带 topicId，界面只渲染当前段。

## 0.65.0
- 任务台账面板：状态/成员/意图/耗时/错误；暂停提示直接显示「N 条没跑完」。

## 0.64.0
- 换会话后的 Resume Context（主题/共识/未决/引用文件/未完成任务/工作区）；
- 会话生命周期统计与可控清理 API（dryRun 默认、幂等、只处理已结束房间；归档不释放存储）。

## 0.63.0
- 取消后的可靠续跑：成员标脏、记录 session/turn/request/时间；脏会话不复用（新建 + 归档旧会话）；
  迟到结果拒写；暂停收尾期间点继续不再 409。

## 0.62.0
- 真中断：暂停调用 `sessionController.cancel({sessionId})`，被取消的一轮标 interrupted，不显示「发言失败」；
- 工具活动带工具名；每次发言核对成员预设。

## 0.61.0
- 持久化改事件日志：每房间一个 jsonl，只追加增量；旧 `muse-chat-rooms.json` 一次性迁移并保留 `.bak`。

## 0.60.0
- Debate 收敛判定：一圈发言与之前 2-gram 相似度 ≥0.6 或全员 pass 即收束（确定性，不调模型）。

## 0.59.0
- kind 与 action 拆分（谁参与 / 这一轮做什么）；Review 改为房间级策略（问候例外）；
- 输入框 Plan 选择与头部显示；action 驱动提示词（报到/解释/独立分析）。

## 0.58.0
- 确定性路由：显式 > 寒暄 > 点名 > 讨论 > 多人 > 单答；职责匹配（固定映射）；不隐式升级；
- Social 响应人数按场景；persona 进入发言提示词。

## 0.57.0
- P0 契约 + P1 分层：`store/turns/bridge/projection/prompts/scheduler/finalize/workspace`；
  `index.js` 从 1827 行降到约 500 行，行为不变（26 测试全绿）。

## 0.56.0
- 寒暄不进 agent 会话（纯模型、无工具、无回执）；闲聊不再强制引用。

## 0.55.0
- 暂停/继续按钮；引用截断修复（中文文件名）；编号引用不再画成文件卡；回执整场去重；
  结论校验纯文本兜底。

## 0.54.0
- 讨论区按 Muse 重画：头像堆叠、立场胶囊、气泡内文件卡、结论块；
- 先建房间再说第一句（不再要求先填话题）。

## 0.53.0
- 任务化：先发短回执再后台执行；中断后按任务续跑。

## 0.50.0
- 结论整理 + 证据校验：无依据条目挪进「待确认」。

## 0.37.0
- 成员改为真实 agent 会话（只读预设 `muse-member`）。

## 0.4.0
- 客户端槽位版：`conversation.view`（讨论页签）、`conversation.composer`、`conversation.hero.options`。

## 0.3.0
- 首个可用版本：宿主侧 `/muse-chat` 独立页面与 API。
