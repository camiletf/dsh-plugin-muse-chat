# 发布检查清单

每次发版按这个顺序走；`node scripts/check-release.mjs` 会自动检查前 6 项并打印手工项。

## 自动检查（脚本）

1. `package.json` 版本是合法 semver，且 `files` 包含 `lib`、`cordis.patch.yml`、`CHANGELOG.md`、`docs`、`locale/*.json`、`icon.svg`；
2. 必需文件存在：`lib/index.js`、`lib/client.js`、`lib/runtime/*.js`、`cordis.patch.yml`、`README.md`、`CHANGELOG.md`；
3. 所有 `lib/**/*.js` 通过 `node --check`；
4. `cordis.patch.yml` 里插件行与 `preset-muse-member` 都在，且预设没有注册服务提供者
   （`subprocess-local` / `dsh-working-directory` 一旦出现会让宿主报 "has been registered"）；
5. 展示资源：两个 locale 的 `meta.title` / `meta.description` / `meta.detail` 齐全，
   `meta.detail` 指向真实存在的「一行图片」详情页，详情图存在；
   `exports` 里有 `./locale/*.json` 与 `./icon`；`dsh.client.immediately` 为 `true`；
6. `icon.svg` 是 36×36、≤ 256 KiB、不含脚本/事件/文字。

```bash
node scripts/check-release.mjs          # 自动项
node scripts/check-release.mjs --full   # 自动项 + npm test
```

## 手工检查

7. **测试**：`npm test` 全绿（Windows / Node 24.21.0 实测 1139 条：1132 通过 / 7 跳过）；
8. **界面**：重新加载插件后刷新 Web GUI，确认
   - 会话里出现「讨论」页签，能发起讨论；
   - 输入框上方有「自动 / 单答 / 多角度 / 讨论」；
   - 讨论中显示暂停按钮，暂停后变「继续」；
   - 头部任务台账能打出状态；
   - 跑完能「生成快照」并下载 `.md`；
9. **展示**：在插件管理器里中英文各看一次——标题、描述、图标、详情页和详情图都要对上
   （重点看图标在浅色/深色主题下是否可辨）；
10. **打包**：`npm pack --dry-run`，确认清单里没有 `test/`、`bench/`、旧 `.tgz`，
    且包含 `locale/*.json`、`icon.svg`、`docs/DETAIL*.md`、`docs/preview.svg`；
11. **迁移**：如果机器上还有旧的 `~/.dsh/muse-chat-rooms.json`，启动后应自动迁移成
    `~/.dsh/muse-chat-rooms/<roomId>.jsonl`，旧文件改名 `.bak`；抽查一个房间的消息数/结论没变；
12. **回滚预案**：降级到 0.61 之前的版本前，必须把 `muse-chat-rooms.json.bak` 改回原名，
    否则旧版本会以为没有任何房间；
13. **提交**：`git commit` 带版本号，`CHANGELOG.md` 有对应条目；
14. **演示**：截图更新到 `docs/screenshots/overview.png`（从界面实际渲染，不用手绘）。
