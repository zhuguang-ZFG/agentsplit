# R0 发布、升级与回滚基线

基线：`83d9b94`（AgentSplit `0.1.35`）　日期：2026-12-29

## 当前发布链路

| 命令 / 文件 | 作用 | 备注 |
|---|---|---|
| `npm run pack` | `electron-builder --dir` 生成免安装目录 `release/win-unpacked/` | 可用 `--config.directories.output=...` 指定输出目录 |
| `npm run dist` | 生成 Windows NSIS 安装包 | 依赖本机 Electron/NSIS/winCodeSign 缓存 |
| `npm run release -- --build` | 运行 `scripts/release.mjs`，校验版本、产物与 `latest.yml` | 与 GitHub Release 版本标签配合 |
| GitHub Actions release | 标签 `v<version>` 触发各平台构建并汇总发布 | Windows / macOS / Linux 分阶段发布 |
| `scripts/update-local.ps1` | 本地打包、校验构建、运行 UI smoke、更新桌面/开始菜单快捷方式 | 打包前要求运行时路径无未提交改动；备份旧快捷方式到 `tmp/local-shortcuts/` |
| `scripts/verify-local-build.mjs` | 校验打包后的 `app.asar` 与额外资源匹配当前源码 | 这是“打包产物未漂移”的强校验 |
| `scripts/ui-smoke.mjs` | Electron/CDP 关键路径冒烟 | 当前包含终端启动、模态防护、知识库、Git/GitHub、重连等 |

离线/网络受限时的打包备注（2026-12-29 实测）：

- `electron-builder` 默认会尝试连接 GitHub 获取 Electron 运行时；本机已有 `node_modules/electron/dist`（Electron 45.8.2）时，可使用
  `--config.electronDist=node_modules/electron/dist` 离线打包；
- 但 `scripts/update-local.ps1` 默认不接受额外参数，R1/R5 应把离线运行时选项正式纳入脚本参数，避免依赖网络。

## 当前基线产物

- 已构建并校验的免安装目录：`release/win-unpacked-0.1.35-83d9b94/`
- 校验结果：289 个 app 文件 + 3 个额外资源匹配 `83d9b94d19304219f7b5813a28bed69c2a5e6083`
- 本机快捷方式当时指向该目录；备份：`tmp/local-shortcuts/20261229-171905-196-83d9b94/`
- 打包后 UI smoke：通过（boot 2153 ms，详见 `baseline-report.md`）

## 用户数据与升级边界

1. 当前数据根：`<AGENTSPLIT_HOME>`（默认 `~/.agentsplit`）；另有外部 Magpie、CCS、Embit、Git 与 Agent 会话数据。
2. 便携版 `win-unpacked-*` 目录不会自动替换自身进程；更新逻辑会提示使用 NSIS 安装版或手动替换。新架构不得改变用户的显式更新预期。
3. `daemon.json`、`web-session.json`、`panes.json.lock` 是运行时状态，不属于可迁移数据；升级/回滚时由进程安全重建。
4. 旧版本写入的 JSON/Markdown 必须由新版本兼容读取；迁移前自动创建备份，迁移失败不得覆盖原文件。

## 回滚策略

### 当前版本（R0 记录）

- 快捷方式回滚：`powershell -File scripts/update-local.ps1 -Rollback`，从 `tmp/local-shortcuts/<timestamp>-<short>/` 恢复桌面与开始菜单链接。
- 二进制回滚：保留上一个 `release/win-unpacked-0.1.35-<short>/` 目录与对应快捷方式备份；不删除旧目录，直到新构建连续验证通过。
- 安装版回滚：通过上一个 GitHub Release 安装包或本机保留的安装包重装；不要依赖便携版自动替换。

### 重写切换（R5）必须满足的回滚条件

- 新版本使用独立配置/数据版本兼容层；切换前输出一份 `<AGENTSPLIT_HOME>` 备份清单（不含 token 明文）。
- 保留旧版可执行文件与旧快捷方式备份；新版本至少连续一个发布周期无阻断回归才删除旧构建。
- 若新版本启动失败或数据校验失败，回退旧构建后旧数据仍可读；禁止对用户 Markdown 知识库做不可逆批量重写。
- 自动更新通道在切换前保留旧版本元数据；灰度/分批更新与回滚演练记录归档到本目录。

## R0 冻结项

- 版本号仍为 `0.1.35`；不在 R0/R1 变更版本与发布渠道。
- `scripts/verify-local-build.mjs` 与 `scripts/ui-smoke.mjs` 是 R5 之前的构建/UI 对照门禁；重写期间不得降低校验范围。
- 任何发布脚本改动都必须单独列出并与运行时重写分开评审。
