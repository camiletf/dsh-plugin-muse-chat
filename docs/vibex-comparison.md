# 对照：Vibex / Trellis Channel vs 我们的群聊

> 读的是公开源码（`vibex-ai/vibex`，AGPL-3.0）。**只看设计与契约，不抄代码**——
> 我们的插件要开源发布，AGPL 会传染，所以这里的结论都是“自己重新实现”。

## 一、Vibex 的群聊不是“圆桌会议”，是“互相打电话”

从 `crates/core/src/vibex_use.rs` / `team.rs` / `delegation.rs` 看到的模型：

1. **用户消息带结构化 mention**（chips），不是从正文里解析 `@`。
   mention 会被渲染成一段 `route_note` 附加在 prompt 后面：

   > “The user addressed these collaborators and conversations in the request above.
   > Use the Vibex-use session tools (vibex_discover, vibex_delegate, vibex_send_message,
   > vibex_wait, vibex_get_tasks, vibex_read_session) to act on them;
   > **the references below are the identity to pass, not an authorization**.”

2. **由 agent 自己决定要不要找别人**：
   `vibex_delegate` / `vibex_send_message` / `vibex_wait` / `vibex_get_tasks` /
   `vibex_read_session` / `vibex_interrupt` / `vibex_cancel_task`。
   截图里“Claude 让 Codex 改首页”，是 Claude 调了一次 `vibex_send_message`。

3. **没有宿主侧的轮转调度器**。没有“第 N 轮、按顺序每人说一句”这种东西。

4. **结果是“任务 + 收件箱”，不是“对话流”**：
   `AgentDelegation { idempotency_key, task_summary, phase, completion_policy, ownership_kind }`，
   结果进 `TeamInbox`（`unacknowledged_for_root` + cursor 分页），人可以稍后看。

## 二、四条可以照搬的原则（都是我们踩过的坑）

| 原则 | Vibex 的原文 | 我们现在的做法 | 后果 |
|---|---|---|---|
| **身份先于协议** | 任务/执行/操作 id 是产品自有的，provider session id 永不做路由键 | 直接用 sessionId 当成员身份 | 会话换绑就乱 |
| **事实要分开** | 消息提交、provider turn、任务受理是三个不同事实 | `pass` 同时表示“没话说/失败/结束” | 241ms 的失败被当成 pass |
| **呈现不等于执行** | 群成员/分屏从不授予控制权 | 从正文解析 `@名字` 决定谁发言 | 谁写 `@` 谁就能驱动全场 |
| **预算改的是“入场”，不是“杀在场”** | “They affect new admissions; changing them never kills existing work” | `maxTurns` 到点直接掐断整场 | 讨论半途而废 |

## 三、状态机该长什么样（Vibex 的 delegation phase）

```
Queued → Starting → Active → AwaitingReview → Completed
                          ↘ Cancelling → Cancelled / Failed
```

对比我们的 `turns`：`queued / speaking / spoken / passed / failed`。
差别在 **`AwaitingReview`**：一次 turn 结束只代表“等 owner 复核”，不代表任务完成。
配合 `DelegationCompletionPolicy { SingleTurnLegacy, OwnerReview }` —— 这正是我们
“pass 到底算不算结束”的正确答案：**结束是策略，不是模型的心情**。

## 四、预算的具体数值（可直接借用）

```rust
// Balanced
max_depth: 2                     // 嵌套深度
root_execution_limit: 8          // 一个根会话最多同时持有 8 个执行
per_agent_execution_limit: 8     // 单 agent 上限
task_timeout_ms: 60 * 60 * 1000  // 单任务 1 小时
idle_worker_retention_ms: 5 分钟  // 空闲 worker 保留
warm_worker_limit: 2             // 预热 worker 数
max_reported_tokens: Option<u64> // 用“上报的 token”而不是估算价
```

## 五、Trellis channel（Vibex 文档里附带的另一套）

如果要做“多人讨论可回放”，它的形态值得抄：

- `~/.trellis/channels/<project>/<channel>/events.jsonl` —— 追加写、序号锁、可回放；
- `.seq` 旁挂文件分配序号；`<channel>.lock` 写锁；`<worker>.spawnlock` 防 OOM；
- 角色卡是 `.trellis/agents/<name>.md`，平台无关；
- worker guard：`idle_timeout: 5m`、`max_live_workers: 6`；
- 明确写了“**能用一次调用解决的，不要开 channel**”。

## 六、对我们最有价值的三条结论

1. **把调度权还给 agent**：用户 @ 谁、谁接；agent 想找别人就派活（我们已有 `@` 解析，
   但要改成“只用于派活、不用于授权”，并加执行预算）。
2. **上下文改成 pull，不再 push**：现在是“每人塞最近 12 条”，导致群思与附和；
   Vibex 是 agent 主动 `vibex_read_session`。
3. **结束策略显式化**：`pass` 只是“本轮没有新内容”这个事实，不是终止信号；
   终止由预算、超时、或 owner 复核决定。

## 七、修订后的改造清单（替代之前 A~F）

| 优先级 | 改动 | 依据 |
|---|---|---|
| P0 | 取消“每轮全员必须发言”，只在有人被点名/首轮开场时驱动 | 消除跑题与电梯对呛 |
| P0 | `pass` 拆成 `no_new_info` / `failed` 两个事实；241ms 的空返回记为 failed | “事实要分开” |
| P0 | 提示词禁止在正文里讨论指令（消灭 “避免同意X不过句式——没有。”） | 实测泄漏 |
| P1 | 正文 `@` 只作为“派活意图”，路由以 UI 显式 mention 为准 | “呈现不等于执行” |
| P1 | 上下文 pull：给成员一个“读对话”的手段，而不是塞 12 条 | 消除附和 |
| P1 | 预算改为“执行次数”，超预算只挡新的、不掐进行中的 | “改的是入场” |
| P2 | 结束策略可选：`single_turn` / `owner_review` | `DelegationCompletionPolicy` |
| P2 | 房间事件日志改成追加写 + 序号（可回放） | Trellis events.jsonl |

## 八、0.37 与 Vibex 逐项对照

| 维度 | 我们 0.37 | Vibex |
|---|---|---|
| 核心对象 | `Room { messages[], participants[], turns[] }` | `TeamSnapshot { tasks[], executions[], inbox, tree, groups[] }` |
| 界面形态 | 一条聊天流（气泡、@、思考折叠） | 任务看板 + 会话树 + 收件箱（成员各自一个 pane） |
| 谁决定下一位发言 | 宿主：开场 + 对手接话，之后 @点名驱动 | Agent 自己：调 `vibex_delegate` / `vibex_send_message` |
| 成员能力 | 每条成员一条 DSH 会话，**只读预设**（read/grep，无写无 shell） | 每个成员一个真实 harness（Codex / Claude Code / …），权限各自独立，审批走人类 |
| 输出长度 | 发言截断 800 字 | 不截断，按 agent 自己的输出 |
| 结束条件 | 队列空 / 预算 / 墙钟 / 无新内容 | 任务 `phase` 到终态；`completion_policy` 决定一轮结束算不算完成 |
| 结果去哪 | 房间消息流 + 末尾一条小结 | `TeamInbox`（未读事件 + cursor），人稍后读 |
| 会话留存 | 讨论结束归档成员会话 | 会话树保留，可随时点进去接管 |
| 异构 harness | 不支持（全 DSH） | 支持（ACP） |

**结论：我们不是 Vibex 那种形态。** Vibex 是「编排台」——成员是独立 Agent，靠工具互相派活，
结果进任务板；我们是「圆桌聊天室」——一个房间、一条时间线、宿主点名。二者的共同点只有
「每个成员背后是一个真实 Agent」和「有预算 / 相位」这一层。

从产品参照看，我们更接近 **Muse**（iMessage 式群聊、成员是 Agent）；
Vibex 的截图看起来像群聊，但它的数据模型是任务与分屏，而不是对话轮次。

### 若要对齐 Vibex 还缺什么

1. **成员间派活工具**：给成员会话挂 `delegate(target, task)` / `wait(task)` / `read_session(id)`，
   宿主不再决定谁说话（现在的 @解析只是把文本当意图）；
2. **任务对象**：`Task { id, parent, owner, phase, result }` + 相位机（Queued→Active→AwaitingReview→…）；
3. **收件箱**：事件 + cursor 分页，而不是把结果直接塞进聊天流；
4. **会话树与分屏**：成员会话可导航，而不是结束后归档掉；
5. **异构 harness**：接 ACP，才能让成员真的“不是一个模子”。

### 若要对齐 Muse 还缺什么

1. 群聊里的成员可被用户用芯片 @（现在靠正文 `@名字`）；
2. 成员主动插话（现在只有被点名才说话）；
3. 富消息（图片、文件、diff 卡片）。
