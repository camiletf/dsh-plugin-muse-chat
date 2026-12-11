# @camiletf/dsh-plugin-muse-chat

> Muse 群聊：在 DeepSeek Harness 的**一个普通会话**里，让 2–5 个 Agent 就一个话题独立回答或协作讨论，
> 最后整理出一份**只整理、不裁决**的结论，并可导出 Markdown 快照。

![群聊讨论页签](https://raw.githubusercontent.com/camiletf/dsh-plugin-muse-chat/main/docs/screenshots/overview.png)

## 它是什么

不是独立应用，也不是弹窗：群聊占用会话里的第二个页签「讨论」。会话本身仍然是 DSH 的会话，
**讨论内容不写入会话日志**——房间对象只存在插件里。

成员是**真实的 DSH agent 会话**（只读预设 `muse-member`：可读文件、可搜索，不能写、不能跑命令）。
只读由**工具层强制**（预设不注册写工具 + allow 白名单兜底）；Profile 的 `limits` 只是提示词层面的行为约束，**不改变任何工具的可见性**。
讨论跑在后台，你可以随时暂停、继续、插话、@ 某位成员。

## 能做什么

| 能力 | 说明 |
|---|---|
| 确定性路由 | 显式选择 > 寒暄 > 点名 > 讨论 > 多人 > 单答；不应答整个群，也不会偷偷升级成讨论 |
| 单答 / 多角度 / 讨论 / 寒暄 | 输入框上方可显式选择，发完自动复位；不复用「带问号就全员」这类猜测 |
| 暂停与继续 | 暂停会真的取消当前成员这一轮（`sessionController.cancel`）；继续会换新会话并用 Room 历史重建上下文 |
| 任务台账 | 每条发言的状态/成员/意图/耗时/错误都可见；暂停时直接显示「N 条没跑完」 |
| Topic 分段 | 讨论有作用域：原始诉求、第 N 段、本段轮数；历史段只读回看 |
| 结论卡按形状分 | 单答卡（答案+依据）· 成员要点卡（每人一条，不假装有共识）· 讨论结论卡（共识/分歧/待核实/交付物）；寒暄不出卡 |
| 结论 + 校验 | 记录员只整理不裁决；讨论由另一模型逐条核对原句，找不到的移出共识；一次性请求用确定性「引用是否出自本人」核对 |
| 引用可核对 | 气泡里的文件卡按行展开原文，本地或 SSH 远程工作区都能读 |
| Markdown 快照 | 一段讨论 → 独立、可追溯、版本化的 Markdown；非收敛（预算耗尽/用户暂停）明确标注 |
| 导出到工作区 | 点一下写入 `docs/muse-artifacts/`，默认不覆盖（撞名 -2）；远程工作区需要宿主侧的写入能力，拿不到时明确返回 `REMOTE_WRITE_UNAVAILABLE`，不会退回写本地镜像 |
| 事件日志 | 每房间一个 jsonl，只追加增量；旧单文件启动时一次性迁移并保留 `.bak` |
| 会话清理 | 「更多」里查看活跃/被替换/脏会话，预检（dryRun）后确认归档；归档不释放存储 |
| 记忆整理（Dreaming） | 后台读最近讨论的记忆，产出合并/替换/归档/提升/新建建议；默认只出 diff，人确认后才写回，不自动改记忆 |
| 共享记忆 | 工作区级共享库；房间里的 lesson/claim 可提升到 `shared`，所有房间的成员上下文/检索都能召回 |

### 界面预览

![记忆整理：待审阅建议，默认不勾选](https://raw.githubusercontent.com/camiletf/dsh-plugin-muse-chat/main/docs/screenshots/dreaming.png)

![共享记忆：工作区级经验库](https://raw.githubusercontent.com/camiletf/dsh-plugin-muse-chat/main/docs/screenshots/shared.png)

## 安装

要求 DSH `>=0.2.2-alpha.0 <0.3.0`、Node `>=22.19.0`。

**从 npm 安装（推荐）**：

```text
dsh plugin --profile <profile> add @camiletf/dsh-plugin-muse-chat
```

或在 DSH 的插件页里按包名安装：

```text
@camiletf/dsh-plugin-muse-chat
```

npm 包页：https://www.npmjs.com/package/@camiletf/dsh-plugin-muse-chat

**本地开发**：把目录或打包后的 tgz 交给插件管理器：

```text
plugin_manager
 action: install_bundle
 target: /path/to/dsh-plugin-muse-chat
```

```bash
pnpm pack
# 然后把生成的 tgz 路径传给 install_bundle
```

网络访问不了 npm 时，也可以从 GitHub Release 的 tgz 安装：

```text
https://github.com/camiletf/dsh-plugin-muse-chat/releases/download/v0.196.1/camiletf-dsh-plugin-muse-chat-0.196.1.tgz
```

安装后刷新 Web GUI：会话里多一个「讨论」页签；在页签的空状态里点「新建群聊」就能建房间。
`cordis.patch.yml` 会顺带注册只读预设 `muse-member` 与执行者预设 `muse-executor`。
插件管理器里的标题、描述、图标和详情图来自 `locale/*.json`、`icon.svg`、`docs/DETAIL*.md`。

## 使用

1. 打开一个会话 → 「讨论」页签 → 选择 2–5 位成员（provider/model 从 DSH 已配置目录里选）；
2. 直接说第一句：它就是这段讨论的原始诉求（不需要先填话题）；
3. 想快：输入框上方选「单答」；想多视角：选「多角度」；想开会：选「讨论」；
4. 中途可暂停（真正中断当前成员）、继续、@ 某人点名；
5. 跑完点「生成快照」→ 复制或下载 Markdown。

成员发言与结论整理走宿主已配置的 `llm`；可选的语义检索（embedding + rerank）走单独的
OpenAI 兼容网关，凭据取宿主 credentials 的 `MUSE_SEMANTIC_API_KEY` 或环境变量，插件本身不落盘任何密钥。

### 记忆整理（Dreaming）

打开「集体记忆」抽屉 → **整理** 页签：

1. 点「整理本房间」，或选一位成员后点「整理该 Profile」（私有记忆）；
2. Dream 在后台读一份记忆快照，产出一份**建议列表**（合并 / 替换 / 归档 / 提升 / 新建）；
3. 默认不自动应用，建议也**默认不勾选**；逐条勾选后点「应用选中」，或「全部拒绝」。含归档/替换/提升的操作会二次确认；运行中可以「取消」，应用之后可以整轮「撤销」或「撤销这条」，失败/中断可以「重试」；
4. 顶部可切换「本房间 / 全部 / 共享」，默认只看待审阅；`自动` 打开后只生成建议，不会自动应用；
5. 房间整理可以把 lesson/claim 提升到 `shared`；「共享」范围能查看共享库并单独整理共享记忆；
6. 自动整理有每日 token 预算（默认 200k，可设不限/100k/500k/2M），超了自动跳过；手动整理不受限；
7. 应用前会重算记忆版本；如果整理期间记忆变了，会提示 `stale`，重新整理即可。

共享记忆会并入所有房间的成员上下文和检索；私有记忆仍然按 profileId 隔离。
Profile 整理的证据片段只来自该成员私有记忆的 `sourceRefs`，不会把整段房间记忆带进 prompt。

整理不会在 finalize 里同步调用，也不改检索排序；应用后才会写 `memoryEvents` / 私有库 / 共享库。

## 结构

```
lib/index.js      宿主半：路由 / 生命周期（inject: webServer）
lib/client.js     浏览器半：conversation.view 注册「讨论」页签
lib/member-*.js   成员侧只读工具（read/glob/grep、记忆、房间历史、muse_propose）
lib/runtime/      44 个模块，按职责分：
  store / journal / turns        房间、消息与任务账本；每房间一个 jsonl，只追加增量
  bridge / projection / prompts  与宿主交互、上下文投影、提示词（纯字符串）
  scheduler / finalize / topics  选人、预算、停止/恢复；结论 + 校验；Topic 分段
  memory / positions / beliefs   集体记忆、议题、立场与冲突
  retrieval / semantic           确定性召回与可选语义检索（embedding + rerank）
  proposals / executor / exec    成员提议 → 批准 → 执行者/受限命令，结果回灌记忆
  mode / routing / intent        模式判定、确定性路由、意图解析
```

依赖只能从上往下：`prompts` 不知道房间，`projection` 不知道模型，`scheduler` 不直接碰 `sessionController`。
契约与状态机见 [`docs/architecture.md`](docs/architecture.md)。

## 开发

```bash
npm test          # node --test test/*.test.mjs
node --check lib/client.js
```

发布前检查清单见 [`docs/RELEASE.md`](docs/RELEASE.md)，可用 `node scripts/check-release.mjs` 自动跑一遍。

## 已知边界

- 成员只读：讨论不会改代码、不会跑测试（工具层强制：预设不注册写工具 + allow 白名单兜底）；`limits` 只是提示，不是权限开关；
- 受限命令执行默认关闭（`MUSE_EXEC=1` 才开）；成员想改文件只能走 `muse_propose`，批准后才交给执行者会话；
- 讨论内容会发给所选成员模型与结论记录员；启用语义检索后，记忆条目与查询会发往配置的 OpenAI 兼容网关；
- 一次只有一个活跃 Topic（历史段只读回看）；
- 暂停会让被取消的成员换一个新会话（旧会话归档）；上下文由 Room 历史重建，不是原会话记忆；
- 会话「归档」不等于释放存储：真正删除旧会话仍需在 DSH 会话管理里操作；
- 结论是整理，不是裁决：分歧会保留在「待确认」，不强行合并共识。

## 文档

- [`docs/architecture.md`](docs/architecture.md)：分层与不变量
- [`docs/muse-comparison.md`](docs/muse-comparison.md)：与 Muse 的逐项对照与版本记录
- [`CHANGELOG.md`](CHANGELOG.md)：版本变更

## License

MIT
