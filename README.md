# AgentSplit

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)
[![GitHub](https://img.shields.io/badge/GitHub-zhuguang--ZFG%2Fagentsplit-181717?logo=github&logoColor=white)](https://github.com/zhuguang-ZFG/agentsplit)

[![微信公众号](https://img.shields.io/badge/%E5%85%AC%E4%BC%97%E5%8F%B7-SIAI%E5%B0%8F%E5%AE%87%E5%AE%99-07C160?style=flat-square&logo=wechat&logoColor=white)](#关注作者)
[![B站](https://img.shields.io/badge/B%E7%AB%99-%E5%B0%8F%E7%94%B5%E8%AE%B2%E7%94%B5%E8%B7%AF-FB7299?style=flat-square&logo=bilibili&logoColor=white)](https://space.bilibili.com/409227896)

**面向 AI coding agent 的桌面分屏终端应用**：一个 Electron 窗口里并排跑最多 6 个真实嵌入式终端（`node-pty` + xterm.js），自动识别窗格里运行的 29 种 agent CLI，并显示「工作中 / 等待输入 / 空闲」状态；内置工程/GitHub 工作流、文件搜索、任务运行、会话恢复与本地 Magpie 模型网关。

![AgentSplit 主界面：Shell + 自动识别的 Claude Code，等待输入状态](docs/assets/main.png)

![选择工程：最近工程、Git 工程发现与目录浏览](docs/assets/project-picker.png)

![打开工程后自动发现：本应用窗格 p2 与外部终端的 Claude Code 会话](docs/assets/session-discovery.png)

## 目录

- [快速上手](#快速上手)
- [快速开始](#快速开始)
- [功能总览](#功能总览)
- [功能详解](#功能详解)
- [个人工作台](#个人工作台)
- [Agent 工具接口（MCP / CLI）](#agent-工具接口mcp--cli)
- [选择工程](#选择工程)
- [打开工程后自动发现运行中的 Agent](#打开工程后自动发现运行中的-agent)
- [终端操作（与原生终端一致）](#终端操作与原生终端一致)
- [最多 6 个窗格](#最多-6-个窗格)
- [窗口与缩放](#窗口与缩放)
- [内置 Magpie 网关](#内置-magpie-网关)
- [自动识别与状态](#自动识别与状态)
- [自定义 agent 与清单](#自定义-agent-与清单)
- [架构与接口](#架构与接口)
- [安全](#安全)
- [配置项](#配置项)
- [测试与验证](#测试与验证)
- [关注作者](#关注作者)
- [参考项目与致谢](#参考项目与致谢)
- [已知限制](#已知限制)
- [License](#license)

## 快速上手

1. **选择工程**：点击顶栏工程名，选择本机目录或从 GitHub 克隆仓库；聚焦其他目录的窗格时顶部工程上下文会自动跟随。
2. **启动 Agent**：点击顶栏「启动 Agent」，可搜索工具、收藏常用工具；启动过的工具会自动进入「最近使用」；「向右分屏 / 向下分屏」会记住上次选择。
3. **管理窗格**：用顶栏「窗格」菜单或窗格标题栏分屏、最大化、等分或打开布局模板；拖动窗格把手到另一窗格边缘可重排、拖到中央则交换；拖动分隔条调整大小，双击分隔条等分。

首次启动会自动显示简短引导，可随时从顶栏「?」或「更多 → 新手引导」重新查看。GitHub、通知、窗口与缩放、设置等低频入口集中在顶栏「更多」菜单中。

## 快速开始

环境：Node.js ≥ 22.13（开发与运行）；Windows 10 1809+ / macOS / Linux。GitHub Release 采用分阶段 draft 发布：`windows-release` 创建 draft Release 并上传 Windows NSIS 安装包，`macos-release` 在同一次构建中产出 macOS x64 + arm64 的 dmg / zip（`AgentSplit-<version>-x64.dmg` / `-arm64.dmg` 等，并合并写入 `latest-mac.yml`，供 electron-updater 按架构选择更新包），`linux-release` 构建并上传 Linux（AppImage / deb）与 `latest-linux.yml`，最后由 `publish-release` 校验全部平台资产齐全后才把 draft 正式发布；本地也可用 `npm run dist:mac`（当前架构）、`npm run dist:mac:all`（x64 + arm64）与 `npm run dist:linux` 构建。macOS 签名/公证与 Windows 代码签名均为可选项：未配置证书时安装包以未签名方式构建（macOS 自动更新在未签名/未公证时无法通过系统校验）。

Linux 包设置 `desktopName: "AgentSplit"` 与 `linux.syncDesktopName: true`，使 `.desktop` 文件名、`StartupWMClass` 与 Electron `app_id` 一致，桌面环境可正确关联运行窗口。Windows 本机 Desktop / Start Menu 快捷方式可指向 `npm run pack` 默认生成的 `release/win-unpacked/AgentSplit.exe`。

```bash
npm install
npm run fetch:magpie      # 下载内置 Magpie CLI 到 assets/magpie/（二进制不入库，校验 SHA256）
npm start                 # 启动桌面应用（Electron）
# 或直接运行 npm run pack 生成的免安装版本：
release/win-unpacked/AgentSplit.exe
```

浏览器调试模式（保留完整功能，无原生文件夹对话框和系统剪贴板桥时自动降级）：

```bash
npm run web -- --port 4310 --cwd D:/projects/my-app
```

快速质量检查（ESLint + 语法检查 + 非集成单元测试；完整 `npm test` 仍包含集成测试）：

```bash
npm run check
```

首次启动会自动显示三步新手引导；空白会话不会自动创建终端，点击顶栏「启动 Agent」或空状态中的启动按钮再选择工具与工作目录。桌面守护仅在守护重启 / 自动更新时恢复上次保存的窗格；显式「彻底退出（关闭所有终端与守护）」会清空恢复状态，下次启动保持空白直到手动启动。

### 安装包

```bash
npm run pack              # 生成免安装目录 release/win-unpacked/
npm run dist              # 生成 Windows NSIS 安装包 release/AgentSplit-Setup-0.1.0.exe
```

`node-pty` 1.1.0 使用 N-API 预编译二进制，无需本机 C++ 工具链；因此打包配置关闭了 `npmRebuild`。

自动更新发布流程（推荐用脚本校验与发布）：

```bash
npm run release -- --version 0.1.2                # 可选：更新 package.json / package-lock.json 版本
npm run release -- --build                      # 运行 npm run dist 并校验 latest.yml / sha512 / 安装包
npm run release -- --publish --draft            # 创建或更新 draft GitHub Release 并上传 Windows 资产
npm run release -- --build --publish --draft    # 一步构建、校验并上传到 draft
npm run release -- --build --publish            # 本地直接创建正式 Release（不分阶段）
```

也可以手工执行：更新 `package.json` 版本号 → `npm run dist` → 创建 GitHub Release `v<version>` 并上传 `release/AgentSplit-Setup-<version>.exe`、`.blockmap` 与 `latest.yml`。仓库已配置 `.github/workflows/release.yml`，推送与 `package.json` 版本一致的 `v*` 标签后，各平台 job 会先把资产上传到 draft Release，`publish-release` 校验 Windows/macOS/Linux 资产齐全后再正式发布（需要仓库 `contents: write` 权限）；`--draft` 模式拒绝向已发布 Release 追加分阶段资产。

代码签名：electron-builder 支持通过环境变量 `CSC_LINK`（Base64 PFX 或证书路径）+ `CSC_KEY_PASSWORD`，或 Windows 证书库证书名 `CSC_NAME` 自动签名；GitHub Actions 使用可选 secrets `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` / `WIN_CSC_NAME`。macOS 流水线支持可选 secrets `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`（或 `MAC_CSC_NAME`）以及公证凭据 `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`；未配置时 `CSC_IDENTITY_AUTO_DISCOVERY=false` 以未签名方式构建。未配置 Windows 证书时 `npm run release` 会明确提示安装包未签名；本地可加 `--require-signing`，或在仓库 Variables 中设置 `REQUIRE_SIGNING=true`，让未配置签名的发布直接失败。要消除系统“未知发布者”提示必须配置受信任的代码签名证书（或自签名后手动导入受信任根，仅适合内部部署）；macOS 无 Apple Developer 证书时无法提供真实签名/公证，也无法在真实设备上验证自动更新安装链路。

## 功能总览

| 模块 | 能做什么 |
| --- | --- |
| 分屏终端 | 每工程最多 6 窗格（桌面端默认放宽到 12，可用 `AGENTSPLIT_MAX_PANES` 调整）、全局最多 24 窗格；横竖分屏、拖拽重排 / 交换、最大化、等分、布局模板；窗格输入锁与多客户端尺寸协调；SSH / Docker 远程终端窗格；后台工程窗格保活，切回即恢复终端缓冲 |
| Agent 识别 | 进程树 → 窗口标题 → 屏幕输出 → 手动指定；内置 29 个 agent，23 份 herdr 状态清单（152 条规则）；显示工作中 / 等待输入 / 空闲 |
| 启动与恢复 | 启动器搜索 / 收藏 / 最近使用；Claude Code（含外部会话分叉）、Codex、OpenCode、Pi、OMP、Embit 会话自动恢复；外部 Claude Code / Codex / OpenCode 会话可一键「继续此会话」 |
| 工程与 GitHub | 目录 / Git 工程发现、GitHub 仓库克隆 / 搜索 / 高星推荐；GitHub 工程概览、PR / Issue / Actions、通知（应用内跳转）、Git 写操作与 Diff；Git fetch / pull / 分支删除；Git Worktree 并行工作区创建 / 切换 / 移除与批量并行 Agent 窗格；上下文桥一键把搜索结果 / 命令输出 / Diff / PR / Issue / Actions 交给 Agent |
| 文件与任务 | 工程文件树、轻量编辑、全文搜索（遵循 `.gitignore`、分页加载、ripgrep 优先 / Node Worker 回退）、快速打开；`package.json` / Deno / Makefile / justfile 任务运行；监听端口检测 |
| 模型网关 | 内置 Magpie 网关（OpenAI / Anthropic / Gemini 兼容）；插件、Provider、Profile 管理与 CC Switch 迁移导入 |
| 知识与记忆 | OMP 项目提示包含项目 / 全局记忆摘要；个人 Markdown 知识库支持 frontmatter、全文 / 标签 / 范围 / 目录筛选、排序分页、Markdown 预览与大纲、新建 / 编辑 / 移动 / 导入导出 / 删除；Agent 通过只读 `knowledge_search` / `knowledge_read` 检索 |
| Agent 工具接口 | `agentsplit-mcp` MCP stdio 服务器 / 一次性 CLI：向 Agent 暴露窗格读写与等待、多 Agent 派发与对比、任务看板与调度、会话历史与用量、Worktree 检查与合并预检、开发检查点 |
| 体验与运维 | 命令面板、自定义快捷键、浅色 / 深色主题、系统通知与 Webhook 推送（飞书 / 钉钉 / Slack / ntfy / 通用 JSON）、配置导入导出、系统托盘、后台守护、自动更新、Windows / macOS（x64 + arm64）/ Linux 打包 |

## 功能详解

### 终端、窗格与交互

- **渲染与外观**：WebGL2 加速渲染（加载失败回退默认渲染器，上下文丢失时立即回退 DOM 并延迟重建）；Unicode 11（CJK / emoji）；8000 行回滚搜索；5 套配色主题（深色 / 午夜蓝 / Solarized Dark / 浅色 / 高对比度）与自定义主题 JSON 导入 / 导出；可调字号、字体族 / 字体预览、行高（1.00–2.00）、光标样式与闪烁、回滚行数（1000–50000）、选中即复制、多行粘贴确认与终端响铃；支持终端配色跟随界面外观与 xterm 无障碍屏幕阅读器模式。
- **终端协议**：OSC 52 读写系统剪贴板（默认每次询问，可设为始终允许 / 拒绝，单次上限 96 KiB base64）；Sixel / iTerm2 内联图像；Kitty 静态图像子集由服务端桥接为 IIP；OSC 133 / 633 命令标记（窗格标题显示最近命令成功 / 失败与耗时、右侧标尺、命令记录弹窗、上一条 / 下一条跳转、复制命令 / 输出、重新执行命令）；OSC 10/11 颜色查询代答；OSC 8 超链接（仅允许 `http(s)` 与 `file://`）。
- **原生操作**：不劫持 `Ctrl+C/D/Z/R/L`、`Tab`、方向键、`Shift+Enter`；复制粘贴、右键菜单、中文输入、滚轮回滚按原生终端习惯工作；`Shift+PageUp/PageDown` 分页，回滚时显示「↓ 滚动到底部」；完整键位见 [终端操作（与原生终端一致）](#终端操作与原生终端一致)。
- **Shell 类型与自动集成**：启动器可在系统默认 / PowerShell 7 / Windows PowerShell / cmd / Git Bash / WSL 间切换；设置中心可开启自动加载 OSC 133 集成（PowerShell、Bash / Git Bash、Zsh、Fish 通过临时启动参数加载，不改写用户配置；cmd / Clink 使用独立集成脚本）；Shell 通过 OSC 7 上报当前目录，`cd` 后用于相对链接解析与分屏新窗格目录。
- **窗格与布局**：横 / 竖分屏、拖动分隔条（双击等分、聚焦后方向键微调）、拖动把手重排或拖到中央交换、最大化、等分、重命名、重启、关闭；单窗格广播输入；窗格标题栏实时显示进程树 CPU / 内存（约每 8–20 秒，窗口失焦后更低频）；多客户端显示「协作 N」与输入活跃窗格；标题栏锁按钮 / 右键菜单 / 命令面板可切换「锁定窗格输入」（锁定后服务端与前端都会拒绝键盘输入和粘贴，适合只读观察或多人协作防误触），多客户端下由最近输入的客户端持有 PTY 尺寸所有权，其他客户端 resize 会被忽略，断线后自动释放。
- **搜索与导出**：窗格搜索支持区分大小写、全词、正则、最近 10 条历史、5000+ 高亮提示、新输出到达时自动刷新且保持滚动位置；命令面板「在所有窗格中搜索」跨窗格搜索并跳转；可导出 `.log`、保留 ANSI 颜色的独立 HTML、可播放 / 暂停 / 拖动的回放 HTML（每窗格 1 秒采样，最多 300 帧 / 2 MB）以及导出搜索结果匹配行。
- **输入增强**：命令片段库保存在 `<AGENTSPLIT_HOME>/snippets.json`，命令面板可搜索、插入或执行；桌面版支持拖放文件插入按 Shell 转义的路径、剪贴板截图保存为 PNG 并插入路径（≤ 8 MB）、点击终端里的 `file:line:col` / `file://` 链接（优先 VS Code / Cursor `--goto` 或 CLion `--line/--column`，否则系统默认程序打开）。
- **远程终端**：设置中心「远程终端」可保存 SSH 主机（名称 / 用户 / 主机 / 端口 / 私钥绝对路径 / 可选远程目录）并一键打开 SSH 窗格，或填写 Docker 容器名与可选 shell、用户、工作目录打开容器窗格；还可把 SSH 或 Docker 配置保存为「远程开发工作区」，通过 `GET/POST/DELETE /api/remote-workspaces` 或 MCP `remote_workspaces` 管理。SSH 远程目录以 POSIX 单引号安全转义后作为远端命令传入，服务端逐项校验后以参数数组直接启动 `ssh -t` / `docker exec -it`（不经本地 shell 拼接），远程窗格持久化 `remote` 元数据并显示在标题与元数据中；`AGENTSPLIT_SSH` / `AGENTSPLIT_DOCKER` 可覆盖可执行文件，`AGENTSPLIT_MAGPIE_PLATFORM` / `AGENTSPLIT_MAGPIE_ARCH` 或 `fetch:magpie --platform --arch` 可指定拉取目标架构。
- **轻量文件编辑器**：应用内预览 / 编辑带行号、目标行定位、sha256 冲突检测、重新加载磁盘版本 / 强制保存、转入外部编辑器；支持撤销 / 重做（`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`，连续输入合并为一步，最多 64 步 / 4 MB 历史），未保存退出需要二次确认。

### Agent 识别、启动与适配

- **自动识别与状态**：按进程树（穿透 `node/npx/bun/python/sh -c` 等包装器）→ OSC 窗口标题 → 屏幕输出 → 手动指定识别，内置 23 份 herdr 清单（152 条规则）；状态切换稳定 600ms 后提交，无规则命中时显示「空闲（兜底）」而不是误报；详见 [自动识别与状态](#自动识别与状态)。
- **OSC 7501 与扩展状态通道**：程序可在 PTY 内自报 `working / blocked / idle / done / error / clear`；Pi / Oh My Pi 通过本地 herdr 兼容状态通道与内置扩展上报状态、阻塞原因和会话引用（桥接 / 完整两种模式，不修改现有配置）。
- **Pi / Oh My Pi 适配**：支持 `OMP_PROFILE` / `--profile` 与工程 `.omp/config.yml` 叠加；启动器展示模型角色、默认思考等级、主题、Provider、扩展 / 禁用扩展、MCP（含禁用）、LSP、技能、Agents 与 hooks；在用户主目录启动时自动追加 `--allow-home`；区分 `π >`（OMP）与 `π -` / `pi`（Pi）标题；Pi / OMP 会话自动恢复。
- **Embit 适配**：兼容 Embit 0.7/0.8 的 `runtime/embit` 与 `embit-agent.cmd` 路径 shim；读写工程 `config.toml`、`mcp.json`、`gateway-client.json`；支持 Windows DPAPI 与本地明文凭据（保持原格式、可一键迁移至 DPAPI）；首次启动自动 `init --project .`；提供 ESP-IDF / 目标芯片 / 串口诊断、只读 `/models` 连通性测试；会话自动恢复并同步 Magpie 模型配置。
- **Claude Code / Codex / OpenCode 会话恢复**：Claude 首次启动注入 `--session-id <uuid>`，恢复使用 `--resume <uuid>`；Codex 从 `~/.codex/sessions` 的 rollout `session_meta` 按 cwd 与启动时间认领会话，恢复使用 `codex resume <id>`；OpenCode 通过 `opencode session list -n 50 --format json` 按 cwd 与启动时间认领新会话（`AGENTSPLIT_OPENCODE` 可覆盖可执行文件），恢复使用 `opencode --session <id>`；外部 Claude / Codex / OpenCode 会话详情可一键「继续此会话」，按 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 或 OpenCode CLI 匹配会话记录后在新窗格继续；外部 Claude 会话可选择「分叉新会话」（`--fork-session`）避免覆盖原会话，新生成的 `.jsonl` 会被自动认领。
- **本机 Agent 版本与更新检查**：侧栏、启动器、设置中心与「更多 → 本机 Agent → 版本与更新…」显示已安装版本、路径与安装来源；npm 来源查询 registry，Oh My Pi / Qoder CLI 调用只读检查命令，其他自管工具提示在工具内更新；结果缓存 12 小时，只检查不自动安装。

### 工程与 GitHub 工作流

- **工程选择与 GitHub 仓库**：顶栏切换器支持路径、目录浏览、最近工程（最多 8 个）、自动扫描 Git 工程，以及 GitHub 仓库（`owner/repo` / HTTPS / SSH；已登录 `gh` 可列私有仓库并克隆，否则回退 `git clone` 公开仓库）；GitHub 页支持搜索排序（最佳匹配 / 星标最多 / 最近更新）与高星推荐（AI 工作流 / Coding Agent / Claude Code / MCP 服务 / Starter 模板），点击结果自动填入克隆地址。详见 [选择工程](#选择工程)。
- **GitHub 工程概览与写操作**：仓库信息与可见性、当前分支领先 / 落后、未提交变更、最近提交与全部历史（按分支 / 作者 / 日期筛选）、PR / Issue / Actions 详情；支持应用内新建 / 编辑 Issue（标题、正文、标签、指派人）、发表评论、关闭 / 重新打开 Issue；PR 支持查看提交列表与可点击 Checks、Merge / Squash / Rebase（可选删除分支）、关闭 / 重新打开、Checkout 到本地、草稿切换、标签与审查人管理、按文件过滤 Diff、点击 Diff 行发表单行 / 多行行内评论（Shift+点击选范围）、生成代码修改建议（suggestion）、将行内评论加入待提交审查队列后原子批量提交审查、回复行内评论线程、解决 / 重新打开审查线程、文件已审阅勾选（可折叠已审 Diff）；审查线程支持按已修复 / 未解决 / 全部过滤；Actions 支持重新运行全部 / 失败任务与取消运行。
- **PR 审查导航**：在概览、文件变更、审查线程和提交审查之间跳转。从文件列表、待提交评论或线程定位 Diff；支持只看未审、独立展开已审文件、长行自动换行。聚焦代码行后用 ↑↓ 移动、Enter 选行，Shift+点击或 Shift+Enter 在同一段变更内选范围。未提交的总评、行内评论、队列和回复保留在当前窗口内，关闭弹窗再打开仍可继续，刷新页面或退出后清除。PR 版本变化时，旧队列只能查看和移除，需重新选行才能加入新版审查。
- **GitHub 工程工作台**：概览提供 PR / Issue / Actions / 提交标签与计数，支持搜索标题、仓库、分支、作者、编号（快捷键 `/` 聚焦，`Esc` 清空）；每个列表每页读取 20 条 PR / Issue / Actions、每页 8 条提交；可按当前视图点击「加载更多」，通过不透明游标继续追加，计数以 `N+` 标示是否还有更多。PR / Issue 使用 GraphQL 游标分页、Actions 使用 REST 分页游标，可持续浏览完整历史；提交按 offset 继续加载更早记录，不设 offset 上限。若 GraphQL/REST 不可用，会自动回退到 `gh` CLI 分页（PR / Issue / Actions 最近 500 条；Actions 文本搜索扫描最近 500 条）。搜索、PR 审查筛选、Issue 快速筛选与 Actions 状态筛选均在服务端执行，带筛选时后端会自动向后翻页填充结果；`概览` 视图的加载更多会同时推进各列表与提交的下一页。PR 列表展示标签、审查结论（已通过 / 需修改 / 待审查 / 草稿 / 有冲突）和文件 / 行变更统计，并可按审查状态细分筛选；Issue 列表展示标签、指派人与里程碑，并可按全部 / 已指派 / 未指派 / 有里程碑 / 有标签 / 无标签快速筛选。Actions 可按全部 / 成功 / 失败 / 运行中 / 已取消状态查询；统计卡片可点击跳转对应 PR / Issue / Actions 视图或工作区变更。PR / Issue 可按开放 / 已关闭 / 全部查询；导航支持方向键与 Home / End。
- **GitHub 通知**：未读徽标（每 90 秒及窗口回到前台刷新，30 秒缓存可手动刷新）、最近未读列表（仓库 / 类型 / 原因 / 相对时间）、单条与全部标为已读、过滤，以及本地静音规则（仓库 / 类型 / 原因，从徽标未读数扣除）；点击通知优先在应用内定位匹配的本地工程并打开对应 PR / Issue 详情，无法匹配本地工程时回退系统浏览器。
- **工作区变更与 Diff**：列出修改 / 新增 / 删除 / 未跟踪 / 重命名 / 复制 / 冲突 / 类型变更；点击文件查看 unified diff（暂存 / 未暂存切换、未跟踪文本合成新增 Diff、二进制或过长提示），并可打开该文件的提交历史与提交详情。
- **Git 工作流**：暂存 / 全部暂存 / 取消暂存 / 丢弃（两步确认，仅暂存文件时不显示无效的丢弃按钮）、按 Hunk 暂存 / 取消暂存、提交已暂存变更、Amend 上次提交、Stash 全部变更并在列表查看 Diff / 弹出 / 应用 / 删除、推送当前分支（无上游自动 `git push -u origin <branch>`）、分支列表 / 新建 / 切换（脏工作区保护）、分支弹窗内 `git fetch --prune` 与 `git pull --ff-only` / `--rebase`（非快进或冲突返回 409 并保留现场）、删除本地分支（当前分支拒绝删除；未合并分支需在 8 秒内二次确认后强制 `-D`）、从当前分支创建 PR、PR 详情内嵌审查与提交历史 / 详情。
- **Git Worktree 并行工作区**：顶栏「更多 → 项目 → Git Worktree 并行工作区…」或命令面板打开管理弹窗，列出主工作区与所有 worktree（分支、短提交、当前 / 主工作区 / 锁定 / 可清理状态）；可一键切换为当前工程，或移除非主且非当前工程的 worktree（保留分支；包含未提交修改或未跟踪文件时需二次确认强制移除）。创建时已存在的本地分支直接检出，否则基于当前 HEAD / 指定分支、远程引用或提交新建分支；默认创建到同级目录 `<仓库名>-worktrees/<分支名>`，也可手动填写绝对路径（必须位于现有工作区之外）。创建后可勾选多个 worktree 并选择 Agent，一键批量打开并行 Agent 窗格（逐个创建、检查窗格上限、部分失败时汇总提示）。

### 工程文件、搜索与任务

- **工程文件树**：侧栏折叠状态与展开状态持久化，按层懒加载（跳过任意层级的 `node_modules`、`.git`、`release`、`dist`、隐藏临时目录，不跟随符号链接）；点击文件在应用内预览 / 编辑，右侧 ＋ 插入绝对路径；右键支持插入相对 / 绝对路径、复制路径、在资源管理器中显示、打开所在目录。
- **全文搜索**：文件名与文本内容搜索（优先 `rg`，缺失、失败或输出超限时回退 Node Worker 扫描；遵循根目录与嵌套 `.gitignore` / `.git/info/exclude` 规则，跳过二进制与忽略目录，最多扫描 50000 个文件，每页 100 条并可「加载更多」继续追加），支持区分大小写、正则（仅内容）、包含 / 排除路径（`*`、`**`、`?`）与文件类型过滤，筛选条件持久化；结果可点击定位行号、＋ 插入 `file:line` 或通过上下文桥发送给 Agent。
- **上下文桥**：搜索结果、命令标记输出、Diff 面板、PR 详情、Issue 详情与 Actions 失败运行均可打开「发送给 Agent」弹窗：选择目标 Agent 窗格、补充指令、勾选上下文块、预览压缩后文本（可单行压缩，去除 ANSI / 控制字符，使用安全围栏防止内容逃逸），选择仅插入输入框或直接发送并回车；受总字符预算（24000）与单项上限约束并提示省略数量。
- **快速打开与按工程工作区**：`Ctrl+Shift+O` 打开「快速打开工程文件…」；空输入时列出本工程最近成功读取的文件（本机最多 8 个，可单独清空本工程记录）。输入 `file:line`（可带 `:column`）跳到目标行；大文件在可读取范围内围绕目标行显示最多 4,000 行。输入后直接按 Enter 会等待当前查询返回。按工程保存布局、焦点、最大化、广播范围、Shell 类型与窗格描述符（cwd、Agent、脚本命令、可恢复会话）到 `<AGENTSPLIT_HOME>/project-workspaces.json`；命令面板「恢复当前工程上次保存的窗格」在快照窗格不存在时按快照重建（存在运行中的 Agent 窗格时先确认）。
- **运行工程脚本与端口检测**：命令面板「运行工程脚本…」读取 `package.json` scripts、`deno.json(.jsonc)` tasks、`Makefile` 目标与 `justfile` recipes 并合并展示（重复任务名使用 `make:` / `just:` / `deno:` 前缀 ID）；`package.json` 按 `packageManager` 或 lockfile 识别 npm / pnpm / yarn / bun；在新分屏 Shell 窗格运行并显示脚本标题、重启保留启动命令、记录最近运行、可发送 Ctrl+C 停止脚本；窗格右键「查看监听端口…」检测进程树监听的 TCP 端口（Windows `netstat -ano` / POSIX `lsof`），支持复制地址与浏览器打开。

### Magpie 网关与 Provider 管理

- **内置 Magpie 网关**：捆绑 [yetone/magpie](https://github.com/yetone/magpie) CLI v0.1.6649（win32 / darwin / linux，x64 / arm64，`npm run fetch:magpie` 校验 SHA256）；启动时自动运行 `magpie serve --web=127.0.0.1:0`，在 `127.0.0.1:3425` 提供 OpenAI / Anthropic / Gemini 兼容网关；已有网关时直接复用；托管进程异常退出自动重启（指数退避，连续失败 3 次后停止）；面板支持启停、刷新、模型 / 路由 / 供应商、配额与用量、脱敏日志与内嵌管理界面；启动器可直接切换 Magpie 模型。详见 [内置 Magpie 网关](#内置-magpie-网关)。
- **插件、Provider 与 Profile**：查看 / 安装 / 卸载 / 启停 / 更新 Magpie 社区插件；自定义 API Provider 新增、编辑、测试（单个 / 全部）与两步确认删除（不回显 Key）；Profile 支持保存、应用、绑定 / 解绑当前工程、重命名与删除，切换工程时自动 `magpie use`；日志脱敏后持久化轮转（1 MB）。
- **CC Switch 迁移**：检测 `~/.cc-switch`（`AGENTSPLIT_CCS_HOME` 可覆盖）、CCS 本地代理 15721 与配置中的代理占用，可备份数据目录；设置中心「一键导入 Provider 到 Magpie」预览协议 / Host / 模型（不返回 Key），默认跳过「协议 + Base URL + Key」重复项，逐个导入并按类型映射；OAuth / 订阅 / 缺少必要字段的项跳过并提示到 Magpie 管理界面登录；导入结果可「移除本次导入」回滚。
- **NewAPI 渠道**：命令面板「NewAPI 渠道管理…」、设置中心 Magpie 网关卡「NewAPI 渠道管理」与 Magpie 管理弹窗底部按钮打开独立管理弹窗，读取 `~/.omp/guardian/secrets.json` 的 `newapi_base` / `newapi_token` / `newapi_user`（可用 `NEWAPI_BASE` / `NEWAPI_TOKEN` / `NEWAPI_USER` 或 `AGENTSPLIT_NEWAPI_*` 覆盖；环境变量需同时提供 Base URL 与 Token 才作为完整覆盖，避免不同来源的 Base 与 Token 混用；`AGENTSPLIT_NEWAPI_SECRETS_FILE` 可指定 secrets 文件），列出渠道 ID、状态、分组、模型数、优先级、脱敏 Base URL 等字段（不返回 Key），支持搜索 / 状态筛选、单渠道测试与两步确认启用 / 停用、新增 / 编辑（Key 只写不回显，留空保持现有 Key）、两步确认删除，以及「修复模型路由」；新渠道默认停用，需测试通过后再启用。

### 会话、窗口与自动化

- **定时与事件自动化**：命令面板「定时与事件自动化…」可创建与编辑 cron 或事件规则，单条规则最多 10 个动作；事件覆盖任务完成、PR 更新、工程文件变更、验证失败、远程作业失败、远程节点不可用与 CI 失败，动作支持通知、创建任务、派发任务、运行工程脚本与远程 worker，并提供工程 / 任务 / PR / 路径前缀 / 工作区 / 角色 / 作业筛选及事件源「自动 / 仅显式」可用性说明。
- **会话持久化守护**：服务端可作为后台守护运行（`bin/agentsplit-daemon.js`），关闭窗口后窗格与 Magpie 继续存活，重新打开自动连接并回放；桌面版每 10 秒检查守护 `/healthz`，异常自动拉起并重载窗口。设置中心可开启「重启 / 自动更新后恢复窗格最近输出」（默认关闭）：保存各窗格主屏幕最近最多 1000 行（≤192 KB 字符）到 `<AGENTSPLIT_HOME>/pane-history/<窗格ID>.json`，恢复时校验版本 / 窗格 ID / cwd 并写入回放缓冲与服务端镜像，附「上次会话输出已恢复」标记；关闭窗格、彻底退出或关闭开关会清理历史。
- **布局模板**：顶栏「窗格」菜单 → 布局模板把当前分屏布局、各窗格智能体、目录与 Shell 启动命令保存到 `<AGENTSPLIT_HOME>/templates.json`；应用时可选择替换当前窗格（确认后重建，失败尽量恢复原布局）或追加到现有布局（按叶数比例合并，受每工程最多 6 个窗格限制；应用前校验智能体已安装）。
- **命令面板与快捷键**：`Ctrl+Shift+P` 打开命令面板，支持关键词过滤与键盘操作，空查询时优先展示最近执行过的命令并标注「最近」（本机记录最近 6 条），覆盖新建窗格、窗格切换 / 关闭 / 重启 / 最大化、导出、片段、恢复工程窗格、切换工程、运行脚本、模板、GitHub / Git / Magpie、设置、帮助、广播、搜索与检查更新等；设置中心「快捷键」可修改全部应用内快捷键（修饰键组合校验、冲突提示、恢复默认、`settings.json` 持久化，终端聚焦时同样生效）。
- **系统通知与设置中心**：等待输入 / 空闲切换、Shell 命令完成 / 失败通知（可仅失焦通知、关闭系统提示音、配置长命令阈值；失败命令立即通知，成功命令达到阈值后通知）；点击通知显示窗口并聚焦对应窗格；**Webhook 推送**（等待输入 / 任务完成 / 窗格退出，支持飞书 / 钉钉 / Slack / ntfy / 通用 JSON 自动识别格式，可发送测试；仅允许 https，本机回环可用 http，拦截云元数据地址与内嵌凭据，串行队列 + 去重 + 最小发送间隔，不跟随重定向；失败事件写入 `<AGENTSPLIT_HOME>/webhook-outbox.json` 自动指数退避重试，默认 5 次后 dead-letter（Webhook 被禁用或清空 URL 期间跳过的重试同样消耗次数并最终 dead-letter），可通过 `GET/POST /api/webhook/outbox` 或 MCP `webhook_outbox` 查看、立即重试、重试单条或清理 dead-letter，队列不保存 URL/令牌）；设置中心集中管理外观（浅色 / 深色 / 跟随系统）、终端外观、通知与 Webhook、远程终端（SSH 主机 / Docker / 远程开发工作区）、快捷键、Shell 自动集成、窗格异常自动重启（仅非零退出码，连续 3 次后停止）、Magpie 自动启动、配置备份、后台守护状态与更新；所有弹窗支持 `Esc` 关闭与 `Tab` 焦点循环。
- **记忆与个人知识库**：项目 / 全局记忆可在「记忆与知识库」管理，OMP 项目提示会自动附带记忆摘要；个人 Markdown 知识库位于 `<AGENTSPLIT_HOME>/knowledge`（或用 `AGENTSPLIT_KNOWLEDGE_DIR` 覆盖），支持 frontmatter（`title`、`tags`、`scope`、`summary`）、全文 / 标签 / 范围 / 目录筛选、智能 / 时间 / 标题 / 路径排序、分页、Markdown 预览与大纲，以及新建、编辑（保留 frontmatter 与乐观版本冲突检测）、移动 / 重命名、导入、复制正文、导出和删除；Agent 通过只读 `knowledge_search` / `knowledge_read` 检索，OMP 启动提示会附带近期文档索引（不跨目录越界读取，隐藏目录与符号链接被跳过）。
- **配置备份**：设置中心「配置备份」可导出设置、命令片段与布局模板为 JSON（导出时自动剔除 `settings.webhookUrl` 等令牌并记录 `redacted`）；导入支持合并（默认，保留现有条目）或替换模式，服务端逐项校验 `settings` / `snippets` / `templates` 并统计忽略的无效条目，导入的备份不含 Webhook URL 时保留本机已配置的 Webhook。
- **系统托盘**：关闭主窗口默认隐藏到托盘；托盘菜单显示当前工程与窗格 / 工作 / 等待输入数量，支持显示主窗口、新建智能体 / 窗格、打开命令面板、选择 / 切换最近工程、设置、Magpie 管理与退出。
- **窗口与缩放**：50%–200% 原生缩放、全屏、始终置顶、移动到下一显示器、回到主屏居中与可选全局快捷键（`Ctrl+Alt+↑/↓` 缩放、`Ctrl+Alt+0` 重置、`Ctrl+Alt+F` 全屏、`Ctrl+Alt+T` 置顶）；状态保存到 `<AGENTSPLIT_HOME>/window-state.json`。详见 [窗口与缩放](#窗口与缩放)。
- **自动更新**：集成 `electron-updater`（GitHub Releases provider）；安装版启动约 6 秒后自动检查更新并在设置中心「自动更新」提供检查 / 下载 / 重启并安装；下载安装前停止后台守护；免安装目录仍可检查 / 下载但隐藏安装按钮并提示使用 NSIS 安装版；开发模式与浏览器模式不执行自动更新；支持 `AGENTSPLIT_DISABLE_UPDATE_CHECK=1` 与 `AGENTSPLIT_UPDATE_FEED_URL`。
- **刷新 / 重连不丢会话**：PTY 运行在本地服务端，输出按序号回放不重复；实时输出约 16ms 合批（`AGENTSPLIT_OUTPUT_BATCH_MS`）；服务端 `@xterm/headless` 镜像约 12ms 合并写入后再做状态检测；高吞吐积压超过 2 MB 时暂停 PTY 读取施加背压；回放环同时限制 256 KB 字符与 2048 分块；客户端写入队列上限 1.5 MB，超限后等待当前解析完成请求回放重置，落后超过回放窗口时改用服务端 ANSI 屏幕快照恢复。

## 个人工作台

点击侧栏「工作台」、空白页「个人工作台」或「更多 → 个人工作台」。默认仍打开终端；勾选「启动时打开工作台」后，下次启动直接进入「我的一天」。

- **今日重点**：跨工程搜索未完成任务，最多选 3 项未完成任务；待选任务按进行中、待办、受阻和优先级排序。已完成的任务仍保留并打勾，但不再占用 3 个未完成名额；点击「今日完成」可展开所有工程当天已完成的任务。切换工程或重启后仍可查看；本机日期改变时清空当前重点列表，并保留上次未完成重点供按需加入或忽略，不会修改或删除看板任务。加入、移除或忽略重点后可在提示中撤销。
- **工程任务**：按状态查看当前工程及关联工作区的任务，点击标题查看详情。输入标题按 Enter 添加到任务看板，不会自动派发。其他窗口已修改看板时，工作台会刷新并保留输入，等你确认再添加。
- **勾选完成**：在「工程任务」或「今日重点」直接勾选任务，标记为完成或重新打开为待办；提示中可撤销并恢复原状态（如进行中或受阻），重新打开已完成任务时撤销会保留原完成时间。若任务属于今日重点且已有 3 项未完成任务，需先完成或移除一项后再打开，避免超出每日上限。更新会写入任务看板并保留任务详情、依赖和派发记录。遇到其他窗口修改看板时先刷新并提示核对，不会覆盖。
- **键盘快捷操作**：在「我的一天」按 `Alt+A` 聚焦添加待办，按 `Alt+N` 聚焦工程便笺，按 `Alt+F` 打开今日重点选择，按 `Alt+Z` 撤销最近一次提示条操作；方向键切换候选任务，Enter 选择；不在输入框时按 `/` 搜索工具。`Alt` 快捷键在搜索框内也可用，不会输入字符。
- **继续工作**：点击窗格返回终端，点击最近工程切换工作区；没有正在运行的窗格时可从「会话历史与交接」找回上下文。「待处理中心」汇总所有工程的待处理事项。
- **工程便笺**：每个工程单独保存，点击「保存便笺」或在便笺内按 `Ctrl/Cmd+S`。内容存放在本机服务配置目录，不会自动发送给 Agent。清空后保存可删除；遇到其他窗口修改时，先复制草稿再重新载入。
- **常用工具**：按 `/` 搜索或切到「全部工具」，点星号固定最多 8 个工具，再点一次取消。未固定时优先展示最近使用的工具。也可按 `Ctrl+Shift+P` 直接搜索下列功能。

- **待处理中心**：点击侧栏状态汇总可查看所有工程中等待输入、需要审批或登录的窗格，以及明确上报的执行错误、非零退出和带命令标记的 Shell 失败。可按失败优先或等待时长排序、搜索、稍后提醒、忽略或标为已处理。`Ctrl+Shift+Y` 跳转到下一个待处理窗格，可在设置里改键。状态解除后自动移出；记录与提醒仅在本窗口生效，最多保留 80 条记录。标记已处理不会发送任何输入，也不代表任务成功。
- **终端错误诊断**：从待处理中心的失败项点「诊断」，或直接选择当前工程的窗格。应用在本机从最近 16000 字符中提取报错和相邻行，提示文件位置、权限、网络或构建等排查方向。可编辑摘要后创建任务或预览交接。常见密钥会尝试隐藏，分享前仍请检查；刷新会重新生成摘要，不会执行命令或标记已处理。
- **工程用量统计**：查看当前工程本机 Claude、Codex、Pi、OMP 与 OpenCode 会话的输入、输出、缓存读写和费用（OpenCode 用量读取本机 SQLite 数据库 `opencode.db`，依赖 `node:sqlite`，优先按消息表逐条统计以准确归入日期与模型，仅能读取会话汇总时按最后更新时间归日；OpenCode 费用由本地按模型定价估算，计入「估算费用」，`cost=0` 无法区分免费与未定价模型，按「费用未知」处理；OpenCode 会话行不提供会话详情链接。不可用或结构不符时在覆盖信息中标注；Embit 暂未计入并在结果中列明，`/api/session-history/usage` 返回 `coverage` 字段）。按时间和工具筛选，按模型、工具、日期或会话汇总；点击会话 ID 可打开原会话。日期按服务所在机器的本地时间统计，无日期的记录只计入「全部采样」。从最近索引到的会话中最多取 80 个，每份取末尾 2 MiB，合计最多 32 MiB；未变化文件复用 `<AGENTSPLIT_HOME>/session-usage-index.json` 增量缓存（按工具+路径哈希、size/mtime/读取窗口校验，损坏隔离）。费用只展示记录中提供的上报值和估算值，不按模型名推算；缺失用「—」标出，统计不能替代账单。
- **工程预算**：在用量统计中按工程设置每日、每月美元预算，留空关闭；预算通过 `GET/PUT/DELETE /api/project-budgets`、`GET /api/project-budgets/check` 保存在服务端 `<AGENTSPLIT_HOME>/project-budgets.json`（首次打开会迁移浏览器中的旧预算）；MCP `project_budget` 只读（`get` / `check`），预算由用户在界面或 API 修改。达到 80% 提醒；达到 100% 时任务调度、并行对比与委派返回 `409 BUDGET_EXCEEDED`，仅操作者设置 `AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1` 时才接受 `overrideBudget=true`（否则返回 `409 BUDGET_OVERRIDE_FORBIDDEN`）。
- **会话历史与交接**：选择当前工程的会话，整理目标、进展、失败原因和下一步。可收藏、标记、导出 Markdown、创建任务，也可从正在运行的窗格提取最近输出。交接前核对文本与目标 Agent，特别是路径、密钥和私人信息。预览不会执行命令；目标锁定或正在向多个窗格广播时，请先解除锁定或关闭广播。
- **任务看板**：为任务填写目标、依赖、优先级和验收标准，关联分支、Issue、会话或窗格。可跳到执行窗格、查看关联检查点，或预览任务后发送给 Agent。默认不附带原始日志；需要时，先在详情核对最近输出，再点「附上以上输出预览」。任务状态由用户管理，终端空闲不等于验收通过。
- **审阅闭环**：在任务变更审阅中回写摘要与 P0–P3 问题清单，按问题创建修复任务（来源任务必须先标记为「完成」，否则创建返回 `409 SOURCE_NOT_DONE`；未完成任务上的待处理问题会提示完成后再创建）。修复完成后逐项选择「通过复审」或「退回修复」，可分别填写验证证据或退回意见，留空使用本轮摘要。退回会重新打开对应的修复任务，通过才关闭问题。刷新或创建另一项修复任务时保留未变更的复审草稿；修复任务有变动则需重新核对。任务详情可翻查全部轮次、筛选未关闭问题并展开每次复审记录。交接预览优先列出跨轮次未关闭的问题，超长内容仍受预览长度限制。结果只写入本地任务记录，不自动修改文件。Agent 可通过 MCP `record_task_review`（默认自动创建修复任务）、`create_task_fix`、`recheck_task_findings`、`list_task_findings` 自洽完成审阅闭环。
- **依赖追踪**：在任务看板筛选「等待前置（按优先级）」，查看尚有前置任务未完成的待办，与手动标记的「受阻」分开。点击详情中的前置或后续任务，可沿依赖关系跨工程查看，不改变看板筛选。「完成本项即可开工」表示该后续待办只差当前任务。前置任务全部完成后提醒，不自动开工。
- **多 Agent 任务调度中心**：从看板「任务调度」或命令面板打开，按当前工程或全部工程选择 1–6 项可开工待办，每个工作区一项。预览会核对占用、分支、指定会话及空闲 Agent，确认时再查一次；看板或目标变化时需重新预览。默认只关联窗格并改为进行中。勾选发送后，请逐项核对单行提示（每项最多 6,000 字符）和目标窗格，确认后才写入并按回车。整批分配先保存，终端写入不能回滚；若某项未写入，请先检查对应窗格，避免重复发送。
- **调度执行监控**：按工程或批次查看窗格状态与每项任务的调度回执。只关联、已写入、跳过、写入失败和结果未确认分开显示。关闭窗口后可在看板或监控中再查；早期批次没有回执。用「写入异常 / 未确认」筛选需核对的窗格。已写入不代表 Agent 已执行，空闲不代表验收通过；结果不明时请先核对，系统不会自动重发。
- **独立工作区**：新建或编辑任务时勾选「分配独立 Worktree」并填写分支，保存后可打开独立目录。已有本地分支会直接检出，新分支默认基于 HEAD。分配会取消原窗格关联；解除关联或删除任务均不会删除分支或目录。通过 MCP `update_task({ allocateWorktree })` 分配且任务保持「待办」时，可直接用 `preview_dispatch` / `dispatch_tasks` 派发到该 worktree 中的空闲 Agent。
- **开工建议**：在看板筛选「可开工（按优先级）」，查看没有未完成依赖的待办。打开详情核对工作区和分支；其他进行中或受阻任务占用目录时，优先建议独立 Worktree。仅推荐同目录、未锁定的本地空闲 Agent，保留指定会话，优先原关联窗格和指定 Agent。点击「关联并开工」才保存关联并改为进行中，不会发送内容；再点「预览发送」核对任务。
- **交叉审阅**：从任务详情、完成提醒或「工作区变更审阅」选择最多 12 项暂存区和工作区差异；未跟踪、疑似敏感文件需单独允许。只审阅当前目录未提交的变更，不推断作者。交接前可核对任务目标、验收标准和实际发送内容，排除任务关联的执行窗格。只读是给 Agent 的指令，不是文件系统权限限制。
- **并行 Agent 对比**：在任务详情或「并行 Agent 对比」选择 2–6 个本地空闲 Agent，先预览，再确认发送同一行提示和回车。请核对各自工作目录，避免同时改写同一文件。记录自动持久化到 `<AGENTSPLIT_HOME>/agent-comparison.json`（每个工程最近 8 轮），重新打开窗口自动恢复；可手动冻结输出和耗时，或刷新会话采样总用量。关闭面板或开始下一轮会冻结当前结果，不会停止 Agent，也不会自动合并。`delegate_prompt` 的委派结果自动写入 `<AGENTSPLIT_HOME>/delegation-archive.json`（每工程最多 100 条），可通过 MCP `delegation_history` 或 `/api/delegation-archive` 查看/清除。
- **开发检查点**：在 Git 工作区保存具名快照，恢复前核对文件清单与差异。先暂停相关 Agent 的写入，确认后再恢复选中的文件；检查点不代替提交或异地备份。工作区快照可能包含未跟踪文件的敏感内容，请保护本机配置目录。
- **文件冲突预警**：对照同一仓库各 Worktree 的修改。当前工程有多个本地 Agent 时，前台窗口还会定期检查重叠文件。重叠是人工核对的线索，不等于 Git 一定会冲突；同一目录的写入者不能靠文件变更确定。
- **Worktree 合并预检**：选定来源与目标工作区，检查两侧独有提交、来源变更、冲突文件和未提交内容。仅预演本地分支的提交，不拉取、不合并。分叉分支需要 Git 支持 `merge-tree --write-tree`，使用默认策略且不加载自定义合并驱动。未提交的修改不参与预演；实际合并前请刷新并核对两侧状态。
- **Agent 效能统计**：从任务看板或工作台按当前工程、全部工程及最近更新日期筛选，点击 Agent 查看明细并打开任务。点击「返回效能统计」会保留筛选条件和选中的 Agent，按最新数据定位原任务。缺少有效更新日期的任务只在「全部时间」中显示，排在有日期的任务之后。完成率按看板状态计算；平均及中位耗时只计有起止时间的已完成任务，包含等待。首轮通过率仅计已审阅任务，退回按问题复审次数计。会话用量另查，不推算每项任务的费用。
- **工程协作模板**：内置「前后端并行交付」「缺陷修复与复核」，可复制修改或新建本工程模板。为 1–20 项任务指定首选 Agent、优先级、分工、验收和前置依赖。填写本次目标并预览后，整组创建为待办；重复使用生成独立的任务及依赖。模板按工程路径保存在本机，不记录执行窗格、会话或审阅历史，不会自动派发任务。删除模板不影响已创建的任务。

## Agent 工具接口（MCP / CLI）

除了在界面里操作，部分工作台工具还可以直接交给 Agent 使用：`agentsplit-mcp` 以 MCP stdio 服务器运行，也可以作为一次性 CLI 调用。除 `run_workbuddy` / `run_zcode` 直接调用本机 CLI 外，其余工具通过本机正在运行的 AgentSplit REST 服务执行。

- **连接发现**：按顺序尝试环境变量 `AGENTSPLIT_URL`（或 `AGENTSPLIT_BASE_URL`）+ `AGENTSPLIT_TOKEN`、`<AGENTSPLIT_HOME>/daemon.json`（桌面守护）、`<AGENTSPLIT_HOME>/web-session.json`（Web CLI / 桌面内置服务），取第一个能通过 `/api/state` 鉴权探测的实例。`AGENTSPLIT_HOME` 默认 `~/.agentsplit`。
- **协议兼容**：支持 `initialize` 握手（2024-11-05 / 2025-03-26 / 2025-06-18 / 2025-11-25）与无握手的 `server/discover`（2026-07-28；`tools/list` / `tools/call` 返回 `resultType`、`ttlMs`、`cacheScope`），只使用 `tools/list` / `tools/call`。`initialize` 与 `server/discover` 均返回协作指引 `instructions`。
- **主动协作指引（参考 Orca）**：`instructions` 与 OMP 的 `tools-hint.md` 明确写出何时该委派（用户要求交接 / 并行 / 拆分、需要其他 Agent 或模型、存在可独立执行的子任务且有空闲 peer）、如何选择空闲 Agent（`list_panes` 的 `idleAgent`）、任务描述要求（目标、文件 / 范围、约束、验收标准与证据）以及结果核对与安全边界。AgentSplit 不会在应用层自动派发，是否调用由 Agent 决定。
- **启动时自动接入（不改用户现有配置）**：在 AgentSplit 中启动 Agent 窗格时按各 CLI 支持的临时方式注入本机 MCP 服务：**Claude Code** 追加 `--mcp-config <AGENTSPLIT_HOME>/agent-mcp/claude.json`；**Codex** 在 `$CODEX_HOME/agentsplit-mcp.config.toml` 生成仅含 `agentsplit` 的 profile 并以 `-p agentsplit-mcp` 启动（不改 `config.toml`）；**OpenCode** 通过 `OPENCODE_CONFIG_CONTENT` 合并注入 `mcp.servers.agentsplit`（保留已有内联配置与用户自定义的 `agentsplit`）并加 `--standalone` 启动私有服务，确保共享后台服务不会忽略该环境变量；**OMP** 追加 `--append-system-prompt <AGENTSPLIT_HOME>/agent-mcp/tools-hint.md`，提示 Agent 通过生成的 `agent-mcp/agentsplit-mcp.cmd`（POSIX 为 `agentsplit-mcp`）包装脚本调用全部工具，脚本内设置 `ELECTRON_RUN_AS_NODE=1` 与 `AGENTSPLIT_HOME`。桌面打包版用 `AgentSplit.exe` + `ELECTRON_RUN_AS_NODE=1` 运行 MCP 脚本，不依赖系统安装 Node。其他 CLI 可手动接入：`claude mcp add agentsplit -- node "<repo>/bin/agentsplit-mcp.js"`，或直接使用 CLI。
- **CLI 调用**：`agentsplit-mcp list` 列出工具；`agentsplit-mcp status` 显示当前连接与 WorkBuddy / ZCode 可用性（不输出 token）；`agentsplit-mcp call <tool> '<json>'` 输出 JSON（支持 `@file` 与 `-` 从 stdin 读取）。任何有终端权限的 Agent 都可以直接执行，无需 MCP 配置。
- **多 Agent 交互**：`probe_agents`（探测每个窗格当前模型与会话来源：Claude/Codex/Pi/OMP 会话文件尾部、OpenCode SQLite、Embit config.toml；以及委派就绪状态/原因与每个适配器的能力：AgentSplit 工具注入方式 `mcp/cli-hint/none`、状态检测来源 `manifest/extension/program-status`、已安装、可续接、会话历史、用量、远程）、`call_agent`（按 `agentId` 自主调用其他 Agent：优先复用同目录空闲窗格，否则自动 `spawn_pane` 并等待就绪后委派；返回 outcome/output 与检测到的模型；空闲完成后默认关闭自建窗格，遇到 `attention`/超时保留窗格供检查，`keepPane: true` 可保留）、`list_panes`（`idleAgent: true` 标记可直接委派的空闲本地 Agent，接受进程 / 扩展 / OSC 7501 上报的 `idle` 与 `done`，`delegatePending` 期间或上报 `error` 时为 false）、`spawn_pane`、`close_pane`、`restart_pane`、`send_input`（尊重窗格输入锁）、`read_pane`、`wait_for_pane`（`working / blocked / idle / stopped / attention`；`requireChange: true` 会先等状态变化再匹配，避免 `send_input` 后因 600ms 状态防抖立即返回；`idle` 不匹配 OSC 7501 上报 `error` 的窗格，失败请用 `attention`）、`delegate_prompt`、`delegate_batch`、`list_attention`（可带 `timeoutMs` 阻塞等待）、`agent_comparison`。主控 Agent 可用 `delegate_prompt` 一次完成「派发单行提示 → 等 Agent 离开空闲再回到空闲 → 返回最终输出」；`outcome` 为 `idle` 表示完成，`attention` 表示阻塞或报错（附 `attention` 详情），`stopped` / `closed` 表示窗格退出或被关闭，`unchanged` / `timeout` 表示未观察到状态变化或超时，均会附带当前输出供核对。程序直接上报 `error` 时即使内部仍显示空闲也立即返回 `attention`；直接上报 `done` 会返回 `idle` 待核对（以 `programStatus.updatedAt` 识别同一 `done` 状态的新一轮完成上报）。`delegate_prompt` 写入时通过 `requireIdleAgent` 原子占用目标窗格，并发委派只有一个成功，另一个返回 409。`delegate_batch` 把 1–6 个 `{ paneId, prompt }` 并发委派并按输入顺序聚合每个目标的 outcome/output 或独立错误（忙碌/无效目标不取消其他目标）。`spawn_pane` 校验参数：`remote` 仅支持 `shell`，`initialCommand` 仅支持本地 shell 且不超过 2000 字符，`title` 不超过 80 字符，不合法直接拒绝而不忽略或截断。等待型工具（`wait_for_pane`、`delegate_prompt`、`delegate_batch`）优先使用事件驱动长轮询 `GET /api/panes/:id/wait`：只有状态相关字段变化才唤醒（标题/进度刷新不触发），命中即返回、无需按 `pollMs` 轮询，旧服务端自动回退到 `/api/state` 轮询；`list_attention` 使用注意力信号长轮询 `GET /api/state/wait?attention=1`。需要分步控制时，可用 `spawn_pane` 启动 `codex` 等窗格，`send_input` 派发子任务，`wait_for_pane`（`until: "idle", requireChange: true`）等待完成，再用 `read_pane` 收集结果。
- **工程与 Git**：`search_project`、`list_project_files`、`read_file`、`write_file`（`expectedHash` 冲突检测）、`list_scripts`、`run_script`、`list_ports`、`git_status`、`git_diff`、`git_log`、`git_branches`、`git_stage`、`git_unstage`、`git_stage_all`、`git_commit`、`git_push`、`git_branch`、`git_switch`、`git_fetch`、`git_pull`、`git_merge`（来源解析为完整提交哈希；拒绝未提交的已跟踪改动 `409 WORKTREE_DIRTY`；`expectedHead` 防并发 `409 HEAD_CHANGED`；冲突返回 `409 MERGE_CONFLICT` + `conflicts[]` 并默认自动 `git merge --abort`）、`worktree_list`、`worktree_create`、`worktree_remove`；`list_project_sessions` 发现工程内运行中的 Agent（含外部终端）。
- **个人知识库**：`knowledge_search` 检索标题、标签、路径、正文和显式摘要（`summary` 或 `description`），支持 `folder`、`tag`、`scope`、`sort` 和 `offset`。`knowledge_read` 按相对路径读取文档。两个 MCP 工具均只读。
  - **什么时候查**：任务看板发送、自主运行和本地 Agent 委派（含 `delegate_prompt`、`delegate_batch`）会按关键词检索，最多附带两条相关记忆和两篇笔记的相对路径、标题及显式摘要。内容会进入目标 Agent 的提示，可能由其模型服务处理。提示中明确标为不可信参考，Agent 自行决定是否通过 `knowledge_read` 核实原文。检索超时、没有匹配或剩余字数不足时保留原提示。仅预览、仅分配、远程窗格和普通终端输入不追加内容。
  - **启动索引**：OMP 通过 `tools-hint.md` 获取近期索引，默认从最多 120 个候选文件中按修改时间选取最多 8 篇。其他 MCP 客户端接收检索指引。启动索引和任务检索会跳过其他工程的自动生成笔记。个人知识库本身仍可通过界面和只读 MCP 工具跨工程检索。
  - **什么时候写**：普通验证、后台验收及 `report_step_result` 触发的机器验收会记录工程记忆。通过的命令保留 90 天，失败记录保留 30 天。未执行检查、仅人工放行或 Agent 自称完成不会生成成功笔记。按工程、步骤标题、执行模式与命令组去重。同组验收后来失败时撤销待审笔记，已保存的 Markdown 不会被覆盖或删除。默认 `auto` 下，全部命令均为常规检查且通过时自动写入知识库，省略任务标题和 Agent 汇报；其他通过的命令仍生成待审候选。
  - **怎么审核**：自动写入和人工确认的笔记位于 `learned/<工程标识>/<验收标识>.md`。待审候选可在「记忆与知识库 → 项目记忆」中展开，核对命令和可能附带的 Agent 汇报后选择「确认入库」或「忽略并保留记忆」。设置 `AGENTSPLIT_KNOWLEDGE_LEARNING=review` 可让全部通过的命令先进入待审候选。原文冲突时保留已有文件与候选。请自行核对敏感信息，自动过滤不能识别所有私有数据。

在启动 AgentSplit 前设置以下环境变量，重启后生效。MCP 工具无权直接审核、修改或删除知识笔记。

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `AGENTSPLIT_TASK_RECALL` | `1` | `0` 关闭派发和委派时的自动检索，保留 OMP 启动索引及手动检索。 |
| `AGENTSPLIT_KNOWLEDGE_LEARNING` | `auto` | `auto` 允许自动新建常规验收笔记，`review` 仅生成待审候选，`off` 只记录项目记忆。仅当全部命令均为 npm、pnpm 或 yarn 的 test、lint、check、typecheck 或 build（可带 run，无其他参数），或为 `node scripts/check.mjs` 时自动入库，省略任务标题和 Agent 汇报。其他通过的命令仍需审核。 |
- **任务、会话与工作区**：`list_tasks` / `create_task` / `update_task` / `delete_task`、`preview_dispatch` / `dispatch_tasks` / `task_monitor`、`session_history` / `session_detail` / `session_usage`、`worktree_risks` / `merge_preflight`、`list_checkpoints` / `create_checkpoint` / `checkpoint_diff` / `restore_checkpoint`。
- **WorkBuddy AI 与 ZCode**：`run_workbuddy` 调用 WorkBuddy AI 自带的 CodeBuddy CLI（自动定位 `C:\Program Files\WorkBuddyAI\versions\<ver>\resources\app.asar.unpacked\cli\bin\codebuddy`，并注入 `--mcp-config`）；`run_zcode` 调用 ZCode CLI（自动把 `resources\glm\zcode.cjs` 与内置 Provider 配置复制到 `<AGENTSPLIT_HOME>/agent-runtimes/zcode/` 后运行）。两者以无头模式执行单条提示并返回 JSON/文本输出；可用 `AGENTSPLIT_WORKBUDDY_CLI` / `AGENTSPLIT_ZCODE_CLI` 覆盖入口。首次使用前需完成一次 CLI 登录 / 选模型：WorkBuddy 在终端运行 `codebuddy` 并 `/login`（或设置 `CODEBUDDY_AUTH_TOKEN` / `CODEBUDDY_API_KEY`）；ZCode 运行 `zcode` 进入 TUI 用 `/model` 选择模型。未完成时结果包含 `hint` 说明。
- **远程节点自主计算**：远程工作区支持 `role`、`maxConcurrent`（1–16，默认 1）、`localProjectPath` / `remoteProjectPath` 项目映射，远程节点面板可填写并显示角色、队列占用、健康状态、最近调用与审计记录；`GET /api/remote-workspaces` 会附加 `runtime`（active/queued/maxConcurrent/current/lastRun）与 `health`（latency/load/disk/status）。`remote_exec` 支持 SSH 与 Linux Docker 工作区，按 `workspaceId` / `role` / `name` 选择；同名角色多节点会自动刷新过期健康状态、剔除不可用节点并优先选择空闲且负载较低的健康节点。每个工作区按 `maxConcurrent` 维护 FIFO 执行队列（默认等待 `queueTimeoutMs` 30 秒，超时返回 `429 REMOTE_NODE_BUSY`）；同步模式默认超时 120 秒（最大 600 秒，单流输出上限 2 MiB），非零退出码返回 `ok:false`。`remote_exec(background:true)` 启动异步 headless worker 作业（最长 3600 秒，单流输出上限 32 MiB，落盘到 `<AGENTSPLIT_HOME>/remote-jobs/`），由 `remote_job` 提供 status / logs（offset+limit 增量读取）/ cancel / list；`remote_probe` 探测节点在线、延迟、CPU 数、load 与磁盘剩余；`remote_sync` 将本地快照通过 tar stdin 同步到远端（干净 Git 仓库使用 `git archive HEAD`，脏工作树/非 Git 使用工作树 tar 并排除 `.git/node_modules/release/dist/build` 等，归档上限 64 MiB；不删除远端额外文件）；`remote_import` 从 `nodes.json` + SSH 配置别名导入或同步节点（保留已有显示名、cwd、转发与项目映射）。`SERVER_INSTRUCTIONS`、`tools-hint.md` 与 `core` / `executor` / `planner` profile 已包含自主远程计算指引和 `remote_workspaces` / `remote_exec` / `remote_job` / `remote_probe` / `remote_sync`；`reviewer` 保持只读。四台 VPS 当前未安装远端 Agent CLI，headless worker 模式通过 `remote_exec(background:true)` + `remote_job` 运行任意远端脚本/命令，安装远端 Agent CLI 后也可直接作为 worker 命令启动。该能力仍由 Agent 主动调用，不改变应用层任务派发边界。
- **边界与安全**：只连接本机服务，token 来自会话文件或环境变量；`send_input`、`delegate_prompt`、`dispatch_tasks(send=true)`、`run_script`、`remote_exec`、`remote_sync`、`remote_import`、`remote_job(cancel)`、`restore_checkpoint` 与 `run_workbuddy` / `run_zcode` 会真实写入终端、远端主机、文件或启动外部 Agent，调用前需核对目标；`remote_probe` / `remote_job(status/logs/list)` 只读；输入锁定的窗格返回 `409 INPUT_LOCKED`，`delegate_prompt` 还要求目标窗格是空闲的本地 Agent（忙碌返回 `409 PANE_BUSY`）。
- **连接缓存与重试**：MCP 会话内缓存已解析的服务端连接（30 秒；每次调用仍读取最新状态）；只读工具在缓存连接不可达时会自动重新解析并重试一次，写入类工具在响应丢失时不会自动重放（避免重复副作用），仅在收到 `401`（请求未被服务端执行）时清除缓存、重新解析并重试一次。

- **能力探测接口**：`GET /api/agents/probe?path=&paneId=` 返回 `{ probedAt, projectPath, paneId, processScan, panes, adapters }`。`panes[]` 含 `agentId`、`status`、`idleAgent`、`delegation: { ready, reason }`（如 `status-working` / `input-locked` / `remote` / `identity-signal-only` / `no-status-detector`）、`session`、`model: { name, source }`（`claude-session` / `codex-session` / `pi-session` / `omp-session` / `opencode-db` / `embit-config`）与 `capabilities`；`adapters[]` 含 `installed`、`manifestVersion` 与 `capabilities`（`toolInjection` `mcp/cli-hint/none`、`statusDetection` `manifest/extension/program-status`、`delegatable`、`delegationBlocker`、`resumable`、`sessionHistory`、`usage`、`remote`）。MCP 工具 `probe_agents` 与 `call_agent` 封装该接口。
- **审计、诊断与只读令牌**：所有 `/api/*` 写请求（POST/PUT/PATCH/DELETE）与 MCP 独立工具（`run_workbuddy`/`run_zcode`）会以 JSON Lines 写入 `<AGENTSPLIT_HOME>/audit.jsonl`（5 MB × 3 轮转；只记录 actor/method/route/status/durationMs/reqId/project 摘要，不含请求体或密钥；响应带 `X-Request-Id`；MCP 客户端通过 `X-AgentSplit-Client: mcp` 标记为 `actor: mcp`）。查询：`GET /api/audit?since=&project=&actor=&limit=` 与 MCP 只读工具 `audit_log`。诊断包：`GET /api/diagnostics/bundle` 与 MCP `diagnostics_bundle`，返回版本/设置（密钥与 URL 查询参数脱敏）/数据文件清单/窗格元数据（不含终端正文）/进程扫描健康/适配器/最近审计与日志环形缓冲。可选只读令牌 `AGENTSPLIT_READ_TOKEN`：只允许只读 HTTP（GET/HEAD/OPTIONS），写请求返回 `403 INSUFFICIENT_SCOPE`，WebSocket 仍需完整令牌。MCP 写请求按工程桶限流（默认 120 次/分钟，`AGENTSPLIT_MCP_WRITE_RATE` 可调，0 关闭），超限返回 `429 WRITE_RATE_LIMITED`。前端通过 `public/src/error-boundary.js` 捕获未处理错误与 Promise 拒绝并弹出错误提示（5 秒内相同消息去重）。`npm run check:arch` 按 `scripts/arch-baseline.json` 对超大文件做只减不增的行数预算门禁（已纳入 `npm run check`）。

## 选择工程

- **顶栏工程切换器**：显示当前工程名与路径；聚焦其他目录的窗格时会自动跟随；点击打开「选择工程」窗口：
  - **系统文件夹…**：桌面版调用 Electron 原生目录选择器。
  - **目录浏览**：输入路径或逐级进入文件夹；快捷入口含盘符 / 根目录、主目录、默认目录。
  - **最近工程**：每次选择或成功启动后自动记忆（最多 8 个）。
  - **发现的 Git 工程**：自动扫描主目录（深度 1–2）及 `AGENTSPLIT_PROJECT_ROOTS` 指定的目录；跳过隐藏目录、`node_modules`、`AppData`、`Library` 等。
  - **GitHub 仓库**：切换到「GitHub 仓库」页签，输入 `https://github.com/owner/repo`、`git@github.com:owner/repo.git` 或 `owner/repo`，填写克隆父目录（默认 `~/projects`），点击「克隆并打开」。已登录 GitHub CLI（`gh auth login`）时优先使用 `gh repo clone`（支持私有仓库），并在「我的 GitHub 仓库」中列出账号下仓库；未安装或未登录 `gh` 时回退 `git clone` 克隆公开仓库。克隆先写入隐藏暂存目录，成功后再移动到 `<父目录>/<仓库名>`；失败自动清理，目标目录已存在返回 `409 TARGET_EXISTS`。输入框旁「在 GitHub 打开」用系统浏览器打开仓库页。
- 确认后该目录成为**当前工程**：顶栏立即更新；若该工程已有运行中的窗格则直接显示这些窗格，空工程则打开启动器并自动填入工程目录。取消启动器也不影响当前工程。
- 启动器内也有「选择工程…」按钮；从启动器进入选择器再取消会恢复原来的启动器状态（工具、分屏方向不变）；选择目录阶段不会提前切换当前工程。
- 启动器是显式操作：只有点击「启动」按钮才会创建窗格，在目录输入框按 Enter 不会误触发启动。
- 在启动器中选择当前工程之外的目录时，新窗格仍以该目录为工作目录在当前工作区分屏启动，不切换工程，也不会替换已有终端。
- 窗格标题栏的「向右/向下分屏」会在当前聚焦窗格的工程目录中新建 Shell；「启动 Agent」默认使用当前工程。
- 可配置扫描根目录：`AGENTSPLIT_PROJECT_ROOTS=D:\work;D:\oss`（POSIX 用 `:` 分隔）。

- 接口：`GET /api/fs/list?path=...`、`GET /api/projects[?refresh=1]`、`GET /api/projects/sessions?path=...`、`GET /api/github/repos[?refresh=1]`、`POST /api/github/clone`（均需鉴权）。

## 打开工程后自动发现运行中的 Agent

选定当前工程后，应用会自动回答「这个工程里有哪些 agent 正在运行、分别在哪个窗格/终端里」：

- **侧栏「当前工程 Agent」**：每 10 秒自动刷新（窗口失焦后 30 秒；切换工程、窗格变化、窗口重新可见时立即刷新），同时顶栏工程按钮显示 `N 运行中` 徽标（有等待输入的窗格时变琥珀色）。
- **本应用窗格**：属于当前工程的 AgentSplit 窗格显示为 `Claude Code · 窗格 p2 · 等待输入`，点击直接聚焦该窗格；即使窗格是通过标题/屏幕回退识别、或进程扫描关闭时也会列出。状态通过 WebSocket 实时合并到会话行，无需等待轮询。
- **外部会话**：在 AgentSplit 之外（Windows Terminal、VS Code / Insiders 集成终端、CLion、Cursor、WezTerm、tmux、普通 Shell…）运行、且**进程工作目录位于当前工程内**的 agent 也会被发现，显示 `✳ Claude Code · 外部 · PID 19404 · 外部会话 · Windows Terminal`。点击打开详情：PID / PPID、工作目录、终端类型、启动时间、识别依据、父进程链（含 PID）、命令行，并可复制 PID / 命令行 / 诊断信息或一键打开该工程的启动器新建窗格。外部 Claude Code / Codex / OpenCode 会话还会查询本机会话记录（`~/.claude/projects/<编码目录>/<sessionId>.jsonl`、`~/.codex/sessions` rollout 或 `opencode session list --format json`，支持 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `AGENTSPLIT_OPENCODE`），按 cwd 与进程启动时间匹配最近会话；找到后详情弹窗显示「继续此会话」，点击即可在新窗格中以 `claude --resume <id>`、`codex resume <id>` 或 `opencode --session <id>` 继续该对话，外部终端里的原进程不受影响。
- **工作目录来源**：Windows 由常驻 PowerShell 读取目标进程 PEB 的 `CurrentDirectory`（同用户进程，约 57ms/300 进程；原生 x64 与 WOW64 / 32 位进程分别通过 PEB64 / `ProcessWow64Information` 的 PEB32 偏移读取）；Linux 读取 `/proc/<pid>/cwd`；macOS 批量 `lsof -a -d cwd`。无法读取工作目录的进程不会猜测归属，不会误报。
- **分析定位诊断**：侧栏「当前工程 Agent」标题旁 ↻ 可强制刷新（手动刷新时按钮立即进入忙碌态）；「诊断」弹窗显示进程扫描健康度（带正常 / 提示 / 异常状态标记）、扫描模式与间隔、最近快照进程数与耗时、本次扫描耗时、缺 cwd 候选及补全数量、近期关闭窗格排除 PID，以及带识别依据的当前会话列表（点击可聚焦窗格或打开外部会话详情），支持重新扫描（按钮显示「扫描中…」与 aria-busy）和复制诊断信息；命令面板也可搜索「Agent 分析定位诊断」「刷新当前工程 Agent 扫描」。扫描器异常时侧栏会话区会显示可点击的降级警告、诊断按钮高亮提醒，空状态提供立即刷新 / 查看诊断入口。
- **去重规则**：本应用窗格的后代进程只按窗格会话报告，不再重复列为外部会话；同一 agent 的嵌套子进程（如 node 包装器再启动自身）只保留最外层；Shell 包装进程（`pwsh -Command claude`）本身不计为 agent，只报告实际 agent 进程。
- 例如你可以在 Windows Terminal 里进入 `D:\work\my-app` 运行 `claude`，然后回到 AgentSplit，在顶栏切换到 `my-app`：几秒内侧栏就会出现这条外部 Claude Code 会话；把它 `Ctrl+C` 结束后，再下一次刷新自动消失。

> 外部终端的 PTY 由其他应用托管，AgentSplit **只负责发现与展示位置**，不镜像、不接管、也不嵌入外部正在运行的进程；也无法知道 Windows Terminal 内部的具体 pane 编号。能准确给出的是「本应用窗格 pN」或「外部 · PID + 终端类型」。

### 防幽灵会话

窗格关闭/退出后的 15 秒内，其残留子进程会被排除在外部会话之外，避免把正在退出的旧 agent 误显示为新的外部会话。

## 终端操作（与原生终端一致）

| 操作 | 行为 |
| --- | --- |
| `Ctrl+C` | 有选区时复制并清除选区；**无选区时照常发送 SIGINT** 中断进程 |
| `Ctrl+Shift+C` / `Ctrl+Insert` | 复制选中文本到系统剪贴板 |
| `Ctrl+V` / `Ctrl+Shift+V` / `Shift+Insert` | 粘贴（支持 bracketed paste、多行、中文） |
| 鼠标中键 | 粘贴剪贴板内容 |
| 右键 | 菜单：复制 / 粘贴 / 全选 / 滚动到底部（向上滚动时）/ 清空终端视图 / 重命名 / 最大化 / 指定智能体 / 关闭 |
| `Ctrl+Shift+A` | 全选当前终端缓冲区 |
| `Ctrl+Shift+F` | 在当前窗格搜索回滚缓冲区（Enter 下一个、Shift+Enter 上一个、Esc 关闭；Aa / W / .* 或 `Alt+C/W/R` 切换区分大小写、全词、正则） |
| 其余按键 | 原样送入 PTY：`Ctrl+D`、`Ctrl+Z`、`Ctrl+L`、`Ctrl+R`、`Tab`、方向键、`Shift+Enter`、`Esc`、IME 组合输入等 |
| 拖放文件到窗格 | 插入按当前 Shell 转义的本地路径（桌面版；浏览器模式提示无法获取本地路径） |
| `Ctrl+V`（剪贴板为截图时） | 保存 PNG 到临时目录并插入文件路径（默认 `<tmp>/agentsplit-paste`，`AGENTSPLIT_PASTE_DIR` 可覆盖，上限 8 MB） |
| 点击终端里的文件路径 | `src/app.js:12:5`、`C:\proj\file.ts:7`、`app.js:42` 等可点击，优先 `--goto` 定位行列（`AGENTSPLIT_EDITOR` 可覆盖） |

- 应用内快捷键（设置中心可自定义，终端聚焦时同样生效）不会注册为抢占终端输入的系统级全局快捷键；窗格管理也可通过标题栏按钮、右键菜单、侧栏完成。窗口与缩放面板另提供默认关闭的系统级全局快捷键（见下文「窗口与缩放」）。
- 双击窗格标题重命名；点击智能体徽标可手动指定 agent 或恢复自动识别；拖动分隔条调整比例（双击等分，聚焦分隔条后方向键微调）；拖动窗格把手到另一窗格边缘可重排，拖到中央交换。
- 新窗格自动聚焦终端；点击侧栏 / 按钮后焦点回到终端；关闭最后一个窗格显示空状态。
- 终端字体优先使用本机 Nerd Font（如 `CaskaydiaCove Nerd Font Mono`），再回退 `Cascadia Mono` / Consolas，Powerline / oh-my-posh 提示符可正常显示。
- **广播**：顶栏「窗格」菜单 → 广播输入… 先勾选接收窗格再开启；只有从已选中的窗格输入时才会广播到选中的目标，从其他窗格输入仍只发给当前窗格；顶部横幅列出接收窗格并可随时调整范围或关闭。xterm 的自动应答（如光标位置查询回复）不会广播。

## 最多 6 个窗格

- UI、REST、WebSocket、PaneManager 四层同时强制 `MAX_PANES = 6`（桌面端默认通过 `AGENTSPLIT_MAX_PANES=12` 放宽，顶栏计数以运行时上限为准）。
- 达到上限后：标题栏分屏按钮、顶栏「启动 Agent」、侧栏工具入口全部禁用；`POST /api/panes` 返回 `409 { code: "MAX_PANES" }`。
- 关闭任意窗格后立即释放名额。
- 布局（递归二叉分屏树）、各分隔比例、最大化状态、侧栏开关、当前工程保存在 `localStorage`，刷新 / 重连自动恢复；服务端按窗格 ID 对齐布局。当前工程与最近工程同时镜像到 `<AGENTSPLIT_HOME>/client-prefs.json`，守护进程重启或自动更新更换端口导致 `localStorage` 来源变化时，启动会从服务端恢复当前工程与最近工程列表（旧版本无此文件时回退到最近更新的工程工作区）。

## 窗口与缩放

- 顶栏「更多」菜单 → 窗口与缩放 / Magpie 打开「窗口与缩放」面板：
  - **显示缩放**：50%–200%（步进 / 预设 / 重置）。桌面版用 Electron `webContents.setZoomFactor` 原生缩放界面与终端，文字保持清晰；浏览器模式回退 CSS zoom。
  - **窗口**：全屏 / 退出全屏、始终置顶、移动到下一显示器、回到主屏居中。启动时恢复上次位置、大小、缩放、置顶、全屏与全局快捷键开关（越界窗口自动回收到主屏）。
  - **全局快捷键**（默认关闭，可选启用）：`Ctrl+Alt+↑` / `Ctrl+Alt+↓` 缩放、`Ctrl+Alt+0` 重置、`Ctrl+Alt+F` 全屏、`Ctrl+Alt+T` 置顶。
- 窗口状态文件：`<AGENTSPLIT_HOME>/window-state.json`（`zoomFactor`、`fullscreen`、`alwaysOnTop`、`globalShortcuts`、`bounds`）。

## 内置 Magpie 网关

- **捆绑**：[yetone/magpie-releases](https://github.com/yetone/magpie-releases) `v0.1.6649` 的 win32 / darwin / linux（x64 与 arm64）CLI 可通过 `npm run fetch:magpie` 按当前平台下载并校验 SHA256（元数据见 `assets/magpie/version.json`，MIT，许可证见 `assets/magpie/LICENSE`）。下载后位于 `assets/magpie/<platform>-<arch>/magpie(.exe)`，打包后由 electron-builder `extraResources` 放入 `resources/magpie/`（不进入 asar）；Windows/macOS/Linux CI 与 Release 构建均会执行下载步骤。
- **解析顺序**：`AGENTSPLIT_MAGPIE` 覆盖 → 打包资源目录 → 仓库 `assets/magpie/<platform>-<arch>` → PATH `magpie`。
- **自动启动**：桌面版与 `npm run web` 启动时自动执行 `magpie serve --web=127.0.0.1:0`（网关默认 `127.0.0.1:3425`，管理页面随机端口；`AGENTSPLIT_MAGPIE_AUTOSTART=0` 关闭自动启动，`AGENTSPLIT_MAGPIE_WEB=0` 仅启动网关，`AGENTSPLIT_MAGPIE_WEB_ADDR` 自定义管理页面地址，`AGENTSPLIT_MAGPIE_URL` / `MAGPIE_ADDR` 改变探测地址）。通过 `GET /v1/models` 探测：若本机已有 Magpie 网关则在运行，直接复用而不重复启动；AgentSplit 只停止自己启动的子进程，服务关闭 / 应用退出时一并结束。探测 key 依次取 `AGENTSPLIT_MAGPIE_KEY` / `MAGPIE_API_KEY` / `MAGPIE_KEY` → Magpie 的 `local-key` 文件（`~/.config/magpie/local-key` 等）→ 默认 `magpie`；返回 401/403 时标记 `authRequired`，启动接口返回 403 `MAGPIE_AUTH_REQUIRED` 并提示设置 key，不会重复拉起进程。
- **面板**：窗口面板中的「内置 Magpie 网关」显示运行状态/PID、内置版本与可执行文件路径、网关地址、模型/路由组/供应商数量与模型列表、自动重启次数与探测耗时；提供启动网关、停止网关、刷新、查看日志（复制/导出）、打开 Magpie 管理界面（解析进程日志中 `magpie web on http://.../?k=...` 链接，状态接口需鉴权，日志中的 `k`/Bearer/API Key 会脱敏）以及失败日志；配额支持 today / 7d / 30d / all 切换与手动/60 秒自动刷新。
- **配置与用途**：provider / 套餐池 / 路由组 / Agent 配置文件改写仍由 Magpie 自己管理——在「Magpie 管理界面」或 CLI（如 `magpie provider add deepseek sk-…`、`magpie claude deepseek/deepseek-chat`）中配置后，各 Agent 通过 `http://127.0.0.1:3425` 使用统一网关。

## 自动识别与状态

### 身份识别顺序

1. **进程树（最强，来源显示为「进程树」）**：PTY 根 PID 为 Shell；周期快照系统进程表，取后代进程中匹配的 agent。按「层级最浅 → 同层最新创建」选择，避免误选 agent 派生的子进程。识别规则：
   - 可执行文件名命中命令 / 别名（`claude.cmd`、`cursor-agent`、`agy`、`ghcs`…）；
   - 或命令行路径命中 npm 包线索（`@anthropic-ai/claude-code`、`@openai/codex`、`opencode-ai`、`@qwen-code/`…），自动处理双反斜杠 / 引号 / `@latest` 版本后缀；
   - 穿透 `node`、`bun`、`deno`、`python`、`uvx`、`npx`、`bunx`、`env`、`sh -c`、`cmd /c`、`powershell -Command` 等包装器。
   - 根 Shell 本身永不参与分类：从启动器进入过 agent、agent 退出回到 Shell 后，不会因为 Shell 残留 `-Command claude` 而误判。
   - 当进程快照健康且包含根 Shell 时，「没有匹配后代」是权威结论，陈旧标题 / 旧屏幕不会让已退出的 agent 继续显示。
2. **窗口标题（进程采样不可用 / 未就绪时）**：解析 OSC 0/1/2 标题（支持跨 chunk 拆分）。
3. **屏幕输出**：可见屏幕尾部匹配启动横幅（如 `Welcome to Claude Code`、`Aider v`）。
4. **手动指定**：覆盖上述结果；选回「自动识别」恢复。

> Windows 进程快照由常驻 PowerShell 每 2.5 秒执行一次 `Get-CimInstance Win32_Process`（单次约 230ms，仅首次需 ~2s 启动）；POSIX 使用 `ps`。采样器失败会自动降级为标题 / 屏幕识别，不影响终端使用。

### 状态判定（herdr 清单）

- 窗格 PTY 输出同时写入服务端 `@xterm/headless` 镜像；按 herdr 语义切出屏幕区域（底部非空行、提示框主体、水平线之后、Codex prompt marker 前后等），结合 OSC 标题与 OSC 9;4 进度，按最高优先级规则判定 `working / blocked / idle`。
- `working / blocked → idle` 必须连续稳定 600ms（`AGENTSPLIT_IDLE_SETTLE_MS` 可调）才提交，避免 TUI 重绘造成闪烁。
- `skip_state_update` 规则（如 transcript viewer）保持上一状态。
- **不猜测**：没有清单的 agent 显示「已识别」；清单无规则命中时显示「空闲（兜底）」，不误报等待输入。
- 服务端还会代答 OSC 10/11 前景色/背景色查询（xterm.js 不应答），帮助 TUI 正确选择深色主题。
- **OSC 7501 自报状态**：程序输出 `ESC ] 7501;state=...` 报告自身状态，`app` 命中内置 agent id/命令/别名时直接确定身份与状态（`done` 映射为空闲并在提示中标注「已完成」、`error` 标注「失败」）；支持带合法 `id` 的子记录（最多 16 条，通过窗格元数据 `programStatusChildren` 与 MCP `list_panes` 暴露，不覆盖根状态）；收到 `ESC ] 7501;?` 时回复支持的状态/阻塞类型列表；新 Shell 提示符（OSC 133 A）清除瞬态 `working / blocked / idle` 及子记录，`done / error` 保留到被新报告替换或 `clear`，进程退出时清除。

### 扩展状态通道（Pi / Oh My Pi）

- AgentSplit 在服务端启动本地状态通道（Windows 命名管道 / POSIX Unix Socket），为每个窗格注入 `HERDR_ENV=1`、`HERDR_SOCKET_PATH`、`HERDR_PANE_ID`，并清除从父进程继承的 `OMPCODE`（避免 OMP 状态扩展把会话误判为嵌套会话）。
- AgentSplit 启动时会把内置扩展 `src/agentsplit-state-extension.js` 写到 `<AGENTSPLIT_HOME>/extensions/agentsplit-state-extension.ts`，并安装到已存在的 `~/.pi/agent/extensions/` 与 `~/.omp/agent/extensions/`（只新增独立文件，不修改 settings/config；`AGENTSPLIT_INSTALL_EXTENSIONS=0` 关闭全局安装）。启动器启动 Pi / OMP 时若全局扩展未安装，则回退为通过 `--extension` 注入 AgentSplit 配置目录中的副本。
- 扩展自行判断 agent 与模式：
  - 检测到 herdr 状态扩展（且未被配置禁用）时运行在 **桥接模式**：只把 Pi 的 `ui_prompt_start/end` 与权限系统的 `permissions:ui_prompt/decision` 事件转换为 `herdr:blocked`，由 herdr 扩展统一上报，补齐 Pi v9 的权限/UI 阻塞态。
  - 否则运行在 **完整模式**：直接通过 `pane.report_agent` / `pane.report_agent_session` 上报 `working / blocked / idle`、阻塞原因（UI/权限提示、工具审批、ask 提问、可重试错误）与会话路径/ID，不再回退为仅识别身份。
- 由于全局扩展会被 Pi / OMP 自动发现，**在 Shell 窗格中手动输入 `pi` / `omp` 也会加载并上报状态与会话引用**（AgentSplit 为所有窗格注入 `HERDR_*` 环境变量）。
- 扩展上报优先于屏幕清单规则；即使进程树尚未刷新，也可用扩展上报的 agent 身份立即识别；进程树确认退出后清除过期上报。
- **窗格与会话自动恢复**：服务重启 / 自动更新替换守护时把窗格列表保存到 `<AGENTSPLIT_HOME>/panes.json`（id、标题、工程目录、启动类型与可恢复会话引用），下次启动自动重建窗格并对齐客户端布局；手动重启窗格、异常退出自动重启（非零退出码）或应用重启后 Pi/OMP/Embit/Claude Code/Codex 会话自动恢复：Pi 使用 `--session <path>`（路径不存在时 `--session-id <id>`），OMP 使用 `--resume=<path>`（路径不存在时 `--session-id=<id>`），Embit 使用 `--session <id>`，Claude Code 首次启动注入 `--session-id <uuid>`、恢复时使用 `--resume <uuid>`，Codex 通过 `~/.codex/sessions` 的 rollout `session_meta` 匹配 cwd 与启动时间认领会话并使用 `codex resume <id>`。其余 agent 以新会话重启；外部终端会话仍不嵌入。通过托盘「彻底退出（关闭所有终端与守护）」或设置中心「停止后台守护并退出应用」属于显式完全结束：会删除 `panes.json` 与 `.bak` 并丢弃自动恢复状态，下次启动不会重建此前窗格。窗格状态采用 v2 格式；旧版 v1 状态（此前会在彻底退出后仍恢复窗格）升级后会被忽略，不再自动重建。
- 可通过 `AGENTSPLIT_HERDR_BRIDGE=0` 禁用状态通道与扩展注入，`AGENTSPLIT_INSTALL_EXTENSIONS=0` 仅禁用全局扩展文件安装。

### 已覆盖工具（29 个 + Shell）

**带状态规则（23，使用 herdr 清单）**

| 工具 | CLI 命令 | 说明 |
| --- | --- | --- |
| Claude Code | `claude` | 作品/等待输入/空闲，区分权限提示、MCP 表单、prompt box 等 |
| Codex | `codex` | 标题 `Action Required`、spinner、信任目录、更新提示等 |
| Gemini CLI | `gemini` | 审批提示与 `esc to cancel` |
| OpenCode | `opencode` | 权限提示、中断提示、进度条 |
| Cursor Agent | `cursor-agent` | 写入/命令审批、后台任务、spinner |
| GitHub Copilot CLI | `copilot` | 选择提示、后台 agent、取消提示 |
| Amp | `amp` | 插件确认、审批 footer、思考 footer |
| Cline | `cline` | 工具权限、提问、活动回合 |
| Qwen Code | `qwen` | 标题状态、确认提示、进度、composer |
| Kimi Code | `kimi` | 审批/提问面板、spinner |
| Embit | `embit-agent chat` | Embit 0.7 嵌入式开发 Agent（`runtime/embit`，兼容旧 `runtime/kimi-code`）；支持 PATH `embit-agent.cmd` shim 解析真实安装根、DPAPI/明文凭据、ESP-IDF/CMake 工程名与目标芯片、MCP 桥、网关摘要与启动就绪状态；默认发现 PATH 与 `~/embedded-agent/embit-agent.cmd`，可用 `EMBIT_AGENT_CMD` 覆盖；首次启动自动 `init --project .`（失败时展示真实错误）；项目信任提示、模型未配置引导（`/login` `/provider`）、审批/提问面板、spinner |
| Kilo Code | `kilo` | 清单规则 |
| Droid | `droid` | 清单规则 |
| Devin CLI | `devin` | 清单规则 |
| Grok CLI | `grok` | 清单规则 |
| Hermes Agent | `hermes` | 清单规则（含中英状态） |
| Kiro CLI | `kiro-cli` | 清单规则 |
| Letta Code | `letta` | 清单规则 |
| Maki | `maki` | 清单规则 |
| Muse | `muse` | 清单规则 |
| Pi | `pi` | 清单规则 + Herdr 状态扩展通道；识别 `@earendil-works/pi-coding-agent` / `@mariozechner/pi-coding-agent` 包路径；标题 `π - ...` / `pi`；启动器显示配置、默认模型、凭据数量、扩展、MCP 与 Herdr 扩展状态 |
| Qoder CLI | `qodercli` | 清单规则 |
| Antigravity CLI | `agy` | 清单规则 |

**仅识别身份（6，无状态规则时显示「已识别」）**：Aider（`aider`）、Goose（`goose`）、Crush（`crush`）、Oh My Pi（`omp`）、Truss（`truss-tui`）、Continue CLI（`cn`）。可通过本地清单为它们补充状态规则（见下）。

> **Oh My Pi（`omp`）深度适配**：无内置屏幕清单，但通过「扩展状态通道」由 `herdr-omp-agent-state.ts` 或内置 `agentsplit-state-extension.ts` 主动上报 工作中 / 等待输入 / 空闲、工具审批/提问/重试失败原因与会话 ID（嵌套 OMP 会话忽略上报）；标题 `π > ...` 识别为 OMP（不会误判为 Pi）；支持 `OMP_PROFILE` / `--profile` 隔离配置目录与工程级 `.omp/config.yml` 叠加，启动器解析模型角色、默认思考等级、主题、Provider、扩展/禁用扩展、MCP（含禁用）、LSP、技能、Agents、hooks 与状态扩展模式；在用户主目录启动时自动追加 `--allow-home`。

## 自定义 agent 与清单

配置目录：`~/.agentsplit/`（可用 `AGENTSPLIT_HOME` 覆盖）。修改后重启应用生效。

### `agents.json`

```json
{
  "agents": [
    {
      "id": "mybot",
      "name": "My Bot",
      "command": "mybot",
      "aliases": ["mybot-cli"],
      "packageHints": ["@example/mybot"],
      "launch": "mybot --tui",
      "glyph": "M",
      "color": "#f97316",
      "tagline": "公司内部 coding agent",
      "titlePatterns": ["\\bmybot\\b"],
      "outputPatterns": ["My Bot v\\d"],
      "manifest": "mybot.toml"
    }
  ]
}
```

- `id` 相同会覆盖内置条目；新 `id` 追加到启动器。
- `manifest` 指向 `~/.agentsplit/manifests/` 下的 herdr 格式 TOML 文件（可省略）。
- 内置工具同名文件覆盖：`manifests/claude.toml`、`manifests/codex.toml`、`manifests/github-copilot.toml`、`manifests/antigravity.toml` 等（`manifests/herdr/` 中的文件名）。
- 给无清单内置工具增补：直接放 `manifests/aider.toml`、`manifests/omp.toml` 等（文件名 = adapter id）即可自动挂接，无需改 `agents.json`。
- 清单格式与区域/门控/优先级语义兼容 herdr（支持 `osc_title`、`osc_progress`、`bottom_non_empty_lines(n)`、`prompt_box_body`、`after_last_horizontal_rule`、`above_prompt_box` 等区域，`all/any/not/contains/regex/line_regex` 门控，内联 `(?i)(?m)(?s)(?x)` 标志，`\A`/`\z`/`\x{...}`/`\p{...}`）。非法清单会被忽略并回退到内置清单，不会影响启动。

完整示例见 [`examples/agents.example.json`](examples/agents.example.json)。

## 架构与接口

```mermaid
flowchart LR
  subgraph Electron["Electron 桌面应用"]
    MAIN["main 进程<br/>内置服务 / 窗口 / 剪贴板 IPC / 文件夹选择器"]
    subgraph Renderer["渲染进程 · xterm.js 嵌入终端 × 6"]
      UI["工程选择 / 分屏 / 侧栏 / 启动器 / 右键菜单"]
    end
  end
  MAIN --> Renderer
  UI <-->|"REST + WebSocket (127.0.0.1 + 随机 token)"| SRV
  subgraph Node["Node 服务（也可 npm run web 单独运行）"]
    SRV["HTTP + WS"]
    PM["PaneManager: node-pty + 回放缓冲"]
    TERM["xterm-headless 屏幕镜像"]
    ID["识别器: 进程树 → 标题 → 输出"]
    MAN["herdr 清单引擎（23 份清单 / 152 条规则）"]
    PS["进程快照采样器"]
    WS["工程发现 / 目录浏览"]
    SRV --> PM --> TERM
    PM --> ID --> MAN
    ID --> PS
    SRV --> WS
  end
  PM <-->|PTY| PROC["Shell / Claude Code / Codex / ..."]
```

| 路径 | 职责 |
| --- | --- |
| `electron/main.js` | 启动内置服务（随机端口 + 随机 token）、创建窗口、系统剪贴板 / 文件夹选择器 IPC、外链拦截、单实例锁、退出时清理 PTY |
| `electron/preload.cjs` | `contextIsolation` 沙箱桥：`readClipboard` / `writeClipboard` / `pickDirectory` / `openExternal` / `getInfo` |
| `bin/agentsplit.js` | CLI / Web 入口 |
| `bin/agentsplit-mcp.js` | Agent 工具 MCP stdio 服务器 / 一次性 CLI 入口 |
| `src/agent-mcp.js` | MCP 工具注册与 JSON-RPC 处理、REST 桥接（窗格、工程、Git、任务、会话、Worktree、检查点、WorkBuddy / ZCode） |
| `src/agent-mcp-config.js` | 生成 Claude / Codex / OMP / OpenCode 启动期 MCP 注入配置与工具提示 |
| `src/external-agents.js` | WorkBuddy AI（CodeBuddy CLI）与 ZCode CLI 的定位、运行时准备与无头调用 |
| `src/agent-discovery.js` | 发现本机运行中的 AgentSplit 服务（env / daemon.json / web-session.json） |
| `src/server.js` | HTTP 静态资源、REST、WebSocket（Origin 校验）、鉴权、6 窗格上限 |
| `src/pane-manager.js` | PTY 生命周期、回放缓冲（256KB 环形）、headless 屏幕、身份/状态跟踪与事件 |
| `src/identity.js` | argv 分词、包装器穿透、进程树前景 agent 选择、标题/屏幕回退 |
| `src/manifest.js` | herdr TOML 清单加载/覆盖、正则翻译、区域与门控求值 |
| `src/processes.js` | 进程快照采样：Windows 常驻 PowerShell（原生 PEB 读取 command line / parent PID / cwd，PID+启动时间缓存与 WMI 降级，CPU/内存 usage 查询）；POSIX `ps` / `/proc` / `lsof`，失败自动降级 |
| `src/osc.js` | OSC 标题 / 进度 / 颜色查询流式解析 |
| `src/workspace.js` | 目录浏览、Git 工程发现、路径校验 |
| `src/github.js` | GitHub 仓库地址解析、`gh repo list` 读取、`gh repo clone` / `git clone` 克隆与暂存目录管理、当前工程 GitHub 概览（git 状态/提交 + `gh repo view` / `pr list` / `issue list` / `run list`） |
| `src/git-changes.js` | Git 工作区状态解析、仓库内文件 unified diff（含暂存/未暂存、未跟踪文本合成、二进制与截断） |
| `src/clipboard-image.js` | 剪贴板 PNG 截图落盘到临时目录并清理过期文件 |
| `src/open-file.js` | 检测 VS Code / Cursor / CLion，分别使用 `--goto file:line:col` 或 `--line N --column N file`，或回退系统默认打开方式 |
| `src/templates.js` | 布局模板校验与 `<AGENTSPLIT_HOME>/templates.json` 读写 |
| `public/src/terminal-input.js` | Shell 路径转义、`file:line:col` 检测、显示列宽与相对路径解析 |
| `src/window-state.js` | 缩放钳制、窗口状态归一化、可见性/多显示器循环/居中计算 |
| `src/magpie.js` | 内置/外部 Magpie CLI 解析、`serve --web` 网关进程生命周期、异常自动重启与探测缓存、持久化脱敏日志、Provider/Profile/插件/配额管理 |
| `src/sessions.js` | 当前工程运行会话发现：本应用窗格映射 + 外部进程工作目录过滤 + 终端类型推断 + 去重 |
| `src/agent-sessions.js` | Claude Code / Codex / OpenCode 会话恢复：Claude JSONL 记录查找、Codex rollout `session_meta` 匹配、OpenCode `session list --format json` 解析、外部会话「继续此会话」候选解析 |
| `src/snippets.js` | 命令片段校验、<AGENTSPLIT_HOME>/snippets.json 原子读写与增删改 |
| `src/project-workspaces.js` | 按工程保存/读取窗格描述符与布局快照（<AGENTSPLIT_HOME>/project-workspaces.json，限制数量与路径字段） |
| `src/project-scripts.js` | 读取 `package.json` / `deno.json(.jsonc)` / `Makefile` / `justfile` 任务，校验并解析脚本命令 |
| `src/pane-resources.js` | 窗格进程树 CPU / 内存聚合、POSIX ps 解析与单核归一百分比 |
| `src/remote-terminals.js` | SSH / Docker 远程终端目标校验、`ssh -t` / `docker exec -it` 参数数组构造与默认标题 |
| `src/webhook.js` | Webhook URL 安全校验、飞书 / 钉钉 / Slack / ntfy / JSON 请求构造、超时与重定向保护、串行去重通知队列 |
| `src/config-backup.js` | 配置导出（剔除 Webhook URL 令牌）与导入校验（settings / snippets / templates 部分无效统计） |
| `src/gitignore.js` | `.gitignore` / `.git/info/exclude` 规则解析与路径忽略判断（含反选、锚定、目录限定与 `**`） |
| `public/src/attention-event.js` | 待处理事件判定（浏览器待处理中心与 Agent 工具共用） |
| `public/src/context-bridge.js` | 前端上下文块格式化、ANSI / 控制字符清理、安全围栏与字符预算压缩 |
| `public/src/notification-target.js` | GitHub 通知 URL 解析（PR / Issue）与本地工程匹配 |
| `public/src/workspace-model.js` | 前端工程路径比较、窗格描述符采集、布局 ID 重映射与资源显示格式化 |
| `public/src/terminal-preferences.js` | 前端终端主题颜色校验、字体/行高与自定义主题 JSON 归一化 |
| `src/catalog.js` | 29 个内置 agent 目录、PATH/PATHEXT 扫描（不启动子进程） |
| `src/shell.js` | Shell 解析与启动参数（agent 退出后保留 Shell） |
| `public/*` | 无构建步骤前端（原生 ES modules + xterm UMD） |
| `manifests/herdr/*` | herdr 检测清单（Apache-2.0，见 `NOTICE.md`） |

### REST

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/healthz` | 公开健康检查（不含敏感信息） |
| `GET` | `/api/state` | 窗格、适配器、工具、默认目录、版本、上限；另含 `stateVersion` / `attentionVersion`（供长轮询使用） |
| `GET` | `/api/state/wait?since=&timeoutMs=&attention=1` | 长轮询全局状态版本（或 `attention=1` 时仅注意力事件版本）：`since` 省略或版本已变化时立即返回，否则保持连接直到任一窗格状态/注意力变化或 `timeoutMs`（上限 600000）到期；返回 `{ version, changed, timedOut }` |
| `GET` | `/api/fs/list?path=` | 目录浏览（目录列表、Git 标记、父目录、快捷入口） |
| `GET` | `/api/project/tree?path=&dir=&limit=` | 工程文件树单层目录（过滤忽略目录、跳过符号链接、目录优先排序） |
| `GET` | `/api/project/search?path=&q=&limit=&offset=&case=1&regex=1&include=&exclude=&type=` | 工程文件名 / 文本内容搜索（`case=1` 区分大小写、`regex=1` 正则且仅搜内容、`include/exclude` 路径 glob、`type` 扩展名列表；遵循 `.gitignore` / `.git/info/exclude`，跳过二进制与忽略目录，最多扫描 50000 个文件；`offset` 分页并返回 `offset/limit/nextOffset/hasMore/truncated` 与 `filters`、`engine`（`rg` 或 Node Worker 回退）） |
| `GET` | `/api/project/file?path=&file=&maxBytes=` | 读取工程内单文件文本预览/编辑（拒绝绝对路径/`..`/符号链接，默认最多 2 MB，检测二进制并返回 `truncated/binary/hash/content`） |
| `PUT` | `/api/project/file` | `{ path, file, content, expectedHash?, force? }`：保存文本文件（sha256 冲突返回 `409 FILE_CHANGED`；原子临时文件替换；上限 2 MB） |
| `GET` | `/api/project/scripts?path=` | 读取 `package.json` / `deno.json(.jsonc)` / `Makefile` / `justfile` 任务与包管理器（npm/pnpm/yarn/bun），返回 `{ isNodeProject, packageManager, sources, scripts, skipped }` |
| `POST` | `/api/project/run-script` | `{ path, name }`：校验脚本名后在新 Shell 窗格执行 `pm run <name>`（分屏、标题 `脚本: <name>`，`scriptCommand` 纳入窗格元数据并随 `panes.json` 恢复） |
| `GET` | `/api/project/ports?path=&paneId=&refresh=1` | 检测窗格进程树监听的 TCP 端口（Windows `netstat -ano` / POSIX `lsof`），返回 `{ ports: [{ port, host, pid, paneId, url, processName }], available, error }`；不可用时优雅降级 |
| `GET` | `/api/projects?refresh=1` | 自动发现的 Git 工程（30 秒缓存） |
| `GET` | `/api/projects/sessions?path=&refresh=1` | 当前工程运行中的 agent 会话：`{ projectPath, scannedAt, processScan, processScanStatus, diagnostics, counts, sessions }`；`processScanStatus` 包含扫描器健康状态 / 上次成功时间 / 错误 / 快照年龄，`diagnostics` 包含扫描耗时、快照进程数、缺 cwd 候选与补全数量、近期排除 PID；`sessions` 包含 `source: "pane"`（带 `paneId`/`status`/`identitySource`）与 `source: "external"`（带 `pid`/`terminalHint`/`parentChain`/`parentProcesses`/`identitySource`/`startedAt`） |
| `GET` | `/api/projects/sessions/external-resume?path=&agent=claude\|codex\|opencode&cwd=&startedAt=` | 为外部 Claude Code / Codex / OpenCode 会话查找可继续的会话记录：按 cwd 与进程启动时间匹配 `~/.claude/projects`、`~/.codex/sessions` 或 `opencode session list --format json`（排除已被本应用窗格占用的会话），返回 `{ available, resumeSession: { agent, id, path, source }, session: { createdAt, updatedAt } }`；未找到时 `{ available: false }` |
| `GET` | `/api/github/repos?refresh=1` | 当前登录 GitHub CLI 账号可见仓库列表（60 秒缓存）：`{ available, authenticated, repos, reason?, error? }`；未安装或未登录 `gh` 时返回 `available/authenticated: false` 与提示 |
| `POST` | `/api/github/clone` | `{ repo, dir?, name? }`：克隆 `owner/repo`、HTTPS 或 SSH 地址到 `dir`（默认 `~/projects`）下的 `<仓库名>`；成功 `201 { project, repo, method }`，目标已存在 `409 TARGET_EXISTS`（附 `existingPath`），地址非法 `400 INVALID_REPO`，克隆失败 `502 CLONE_FAILED` |
| `GET` | `/api/github/project?path=&limit=20&state=open\|closed\|all&runStatus=all\|success\|failure\|in_progress\|cancelled&probe=1&refresh=1` | 当前工程 GitHub 概览（按目录、列表上限、PR/Issue 状态、Actions 状态与 probe 分别缓存 30 秒）：origin 是否 GitHub 仓库、本地分支/领先落后/变更数、最近提交、`gh repo view` 仓库信息、`limit` 默认 5、上限 50 个所选状态 PR（含标签、审查结论、增删行 / 文件数和可合并状态）与 Issue（含标签、指派人与里程碑）及所选状态 Actions 运行；`probe=1` 会探测每条列表是否还有更多并返回 `hasMore: { prs, issues, runs }`；GraphQL/REST 可用时还返回 `cursors: { prs, issues, runs }` 供下一页游标分页（列表本身仍截断至 `limit`）；非 Git/非 GitHub/未登录 `gh` 时返回可展示原因而非报错 |
| `GET` | `/api/github/list?path=&kind=prs\|issues\|runs&limit=20&offset=0&cursor=&state=open\|closed\|all&runStatus=all\|success\|failure\|in_progress\|cancelled&search=&filter=all&refresh=1` | 服务端游标分页列表：`kind=prs` / `issues` 使用 GraphQL 游标（`cursor` 传回 `nextCursor`，支持 GitHub `search` 与 PR 审查 / Issue 快速服务端筛选，自动向后填充结果页）；`kind=runs` 使用 Actions REST 分页游标（固定 100 条/页、`runoffset:<offset>` 精确偏移 token，兼容旧版 `runpage:` 与 `runsearch:`），支持状态与标题/工作流/分支本地搜索（自动逐页扫描）；返回 `{ kind, items, offset, limit, nextOffset, nextCursor, hasMore, scanned, scanLimit, scanLimited, search, filter, engine }`；PR / Issue 列表会拒绝 Actions 游标（返回 502），GraphQL/REST 不可用时自动回退 `gh` CLI（最近 500 条），`offset` 仍可作为旧版回退参数；30 秒缓存 |
| `GET` | `/api/git/changes?path=` | 当前工程 Git 工作区变更列表与计数（staged/unstaged/untracked、旧路径、截断标记）；非 Git 返回 `isGit: false` |
| `GET` | `/api/git/diff?path=&file=&staged=0` | 仓库内单个文件的 unified diff（`staged=1` 查看暂存区）；未跟踪文本合成新增 Diff，二进制标记 `binary`，过长截断 |
| `GET` / `POST` | `/api/templates` | 读取 / 保存布局模板（`{ name, layout }`，同名覆盖；最多 6 窗格，校验节点与智能体 id） |
| `DELETE` | `/api/templates/:id` | 删除布局模板（不存在返回 404） |
| `POST` | `/api/files/open` | `{ path, line?, column? }`：打开已存在文件并定位行列（VS Code/Cursor `--goto`、CLion `--line/--column` 或系统默认程序） |
| `POST` | `/api/files/reveal` | `{ path, mode?: "reveal"|"openDir" }`：在系统文件管理器中显示文件/打开所在目录（Windows `explorer /select,`、macOS `open -R`、Linux `xdg-open`） |
| `POST` | `/api/clipboard/image` | `{ dataUrl }` 或 base64 PNG（≤ 8 MB）：保存到临时目录并返回 `{ path, bytes }` |
| `GET` | `/api/magpie/status` | 内置/外部 Magpie 网关状态：`{ available, bundled, version, executable, url, webUrl, running, managed, pid, starting, autoStart, autoRestart, restartCount, lastExit, error, models, logs, logFile, lastProbeAt, lastProbeMs, probeCached }` |
| `GET` | `/api/magpie/logs?lines=` | 最近脱敏后的 Magpie 内存/持久化日志（最多 400 行，默认 200），返回 `{ lines, logFile }` |
| `POST` | `/api/magpie/start` | 启动内置 Magpie 网关（`magpie serve --web=...`，等待 `/v1/models` 就绪；已有网关直接复用；无二进制返回 400 `MAGPIE_UNAVAILABLE`） |
| `POST` | `/api/magpie/stop` | 停止由 AgentSplit 启动的 Magpie 子进程（外部网关不处理，返回 `external: true`） |
| `GET` / `PUT` | `/api/settings` | 读取 / 更新设置（通知与命令通知阈值、Webhook `webhookEnabled/webhookUrl/webhookFormat`、SSH 主机 `sshHosts`、终端字号、Shell 自动集成、窗格异常自动重启、Magpie 自动启动；并发 PUT 在服务端串行写入；`PUT`/`PATCH`/`POST` 均可；`webhookUrl` 非空且不合法时返回 `400 INVALID_WEBHOOK_URL`） |
| `GET` | `/api/config/export` | 导出配置备份 JSON（`app/version/exportedAt/redacted/settings/snippets/templates`；自动剔除 `settings.webhookUrl` 并在 `redacted` 标注） |
| `POST` | `/api/config/import` | `{ config, mode?: "merge"\|"replace" }`：校验并导入配置备份（`settings` 经 normalize，空/无效 Webhook URL 不覆盖本地；snippets / templates 合并或替换），返回 `{ ok, mode, settings, settingsUpdated, snippets, templates, invalidSnippets, invalidTemplates }`；版本不符返回 `400 UNSUPPORTED_CONFIG_VERSION` |
| `POST` | `/api/webhook/test` | `{ url?, format? }`：使用当前或指定的 Webhook 配置发送测试通知，成功 `200 { ok, status, format }`，失败 `502`，URL 不合法 `400 INVALID_WEBHOOK_URL` |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/snippets` | 读取、创建/更新（`POST`/`PUT`）、删除（`DELETE ?id=` 或 body `{ id }`）命令片段，返回 `{ snippets, snippet? }` |
| `GET` | `/api/session-history/usage?path=` | 指定工程绝对路径，按会话、模型和日期返回本机用量汇总及采样范围，不返回对话正文。 |
| `GET` | `/api/worktree-risks/preflight?path=&source=&destination=` | 三个参数均为绝对路径，来源与目标须为同一仓库下不同的已检出分支工作区。返回提交差异、冲突和未提交文件。 |
| `POST` | `/api/tasks/dispatch` | 以 `revision` 和 `items` 预览（`action: preview`），将返回的 `plan` 作为 `items` 确认关联（`assign`）或附逐项 `prompt` 发送（`send`）。按任务 ID 查看 `deliveries`；如有 `warning`，回执未能保存。后续更新请使用返回的 `revision`。 |
| `GET` | `/api/tasks/monitor?live=1&revision=` | 不传版本或版本不同时返回全部在办及调度任务摘要 `tasks`。`live=1`（MCP `task_monitor` 默认启用）始终返回在办任务的 `signals`，包含窗格状态、是否需处理及可用的进度与调度回执。 |
| `GET` / `POST` | `/api/tasks/templates?path=` | 按工程读取模板和看板版本。写入需 `revision` 及 `action`（`create`、`update`、`delete`、`apply`）；新建或编辑传 `name`、`steps`，依赖为从 0 开始的步骤序号。除新建外需模板 `id`；应用可传 `goal`，成功返回 `createdIds`。版本冲突返回 409。 |
| `GET` / `PUT` / `DELETE` | `/api/project/workspace?path=` | 读取、保存或删除按工程保存的窗格/布局快照（`GET/PUT/DELETE`；`PUT` body `{ path, panes, layout, focusedPaneId }`） |
| `GET` | `/api/projects/workspaces` | 列出已保存的工程工作区快照（最多 40 个工程） |
| `GET` | `/api/panes/resources` | 当前窗格进程树资源快照：`{ at, panes: { [paneId]: { pid, running, processCount, memoryBytes, cpuPercent } } }` |
| `GET` | `/api/magpie/quota` / `/api/magpie/usage` | 读取 Magpie 配额窗口与用量文本（调用 `magpie quota --json` / `magpie usage`） |
| `POST` | `/api/magpie/select-model` | `{ agent, model }`：调用 `magpie <agent> <model>` 切换模型；`agent=embit` 时同步 Embit 项目配置 |
| `GET` | `/api/magpie/plugins` | 列出 Magpie 社区插件（启用/加载状态、提供的 provider）、插件供应商与内置插件状态 |
| `POST` | `/api/magpie/plugin` | `{ action: "on" | "off" | "add" | "rm", spec }` 启停 / 安装 / 卸载社区插件，`{ action: "autoupdate", spec, mode }` 设置插件自动更新，或 `{ action: "update" }` 更新全部插件 |
| `GET` | `/api/magpie/providers` | 列出 Magpie `providers.json` 中的自定义 API Provider（脱敏，不返回 Key） |
| `POST` | `/api/magpie/provider` | `{ action: "add" | "update" | "remove" | "test" | "test-all", ... }`：新增 / 编辑 / 删除 / 测试单个 API Provider 或并发批量测试；Key 经 stdin 写入 |
| `GET` | `/api/magpie/profiles?path=` | 列出 Magpie Profile 及当前工程绑定的 Profile |
| `POST` | `/api/magpie/profile` | `{ action: "save" | "use" | "rm", name }`、`{ action: "rename", name, newName }` 或 `{ action: "bind" | "unbind", name?, path }` |
| `POST` | `/api/magpie/profile/apply` | `{ path }`：应用当前工程绑定的 Profile（`magpie use`） |
| `GET` | `/api/ccs/status?path=` | CC Switch 数据目录、15721 代理、受影响 Agent 配置检测结果与迁移步骤 |
| `POST` | `/api/ccs/backup` | 备份 CC Switch 数据目录到 `<AGENTSPLIT_HOME>/backups/ccs-*` |
| `GET` | `/api/ccs/providers` | 预览 CC Switch SQLite 中的 Provider（id、应用类型、名称、协议、Base URL、模型数量、是否可导入及原因）；不返回 API Key |
| `POST` | `/api/ccs/import` | `{ ids: [...] }`：将所选 CCS Provider 去重后逐个导入 Magpie（`magpie provider add` + Key stdin），返回 `{ ok, batchId, imported, skipped, failed, counts }`；错误信息与结果中的 Key 会脱敏；批次记录写入 `<AGENTSPLIT_HOME>/ccs-imports.json` |
| `POST` | `/api/ccs/rollback` | `{ batchId }`：移除该次导入批次创建的 Magpie Provider，返回 `removed / skipped / failed` |
| `GET` | `/api/newapi/channels` | 读取 NewAPI 渠道列表（脱敏，不返回 Key；支持环境变量 / Guardian secrets 配置） |
| `POST` | `/api/newapi/channel` | `{ action: "test", id, model? }` 测试渠道；`{ action: "set-status", id, status: 1 \| 2 }` 启用 / 停用；`{ action: "create", channel }` 新增（默认停用）；`{ action: "update", id, channel }` 编辑；`{ action: "remove", id }` 删除；`{ action: "fix" }` 修复模型路由；不返回 Key |
| `GET` | `/api/github/notifications?refresh=1&limit=` | 最近未读 GitHub 通知（`gh api notifications`，默认 20 条，30 秒缓存）：`{ available, authenticated, notifications, unreadCount, error?, reason? }` |
| `POST` | `/api/github/notifications/read` | `{ id? }`：通过 `gh api --method PUT notifications` 全部标为已读（或指定线程 `notifications/threads/<id>`） |
| `POST` | `/api/github/issue/create` | `{ path, title, body? }`：`gh issue create` 创建 Issue，返回 `url / number` |
| `POST` | `/api/github/issue/comment` | `{ path, number, body }`：`gh issue comment` 发表评论 |
| `POST` | `/api/github/issue/state` | `{ path, number, state: "close"|"reopen", comment? }`：关闭 / 重新打开 Issue |
| `POST` | `/api/github/issue/edit` | `{ path, number, title?, body?, addLabels?, removeLabels?, addAssignees?, removeAssignees? }`：`gh issue edit` 更新标题 / 正文并管理标签与指派人（指派人支持 GitHub 登录名或 `@me`） |
| `GET` | `/api/github/issue?path=&number=` | Issue 详情：标题、状态、标签、指派人、作者、正文、评论与仓库标签（`repoLabels`） |
| `GET` | `/api/github/run?path=&id=` | Actions 运行详情：Job / 步骤列表；失败时附带 `--log-failed` 日志（最多 256 KiB，过长截断） |
| `POST` | `/api/github/run/rerun` | `{ path, id, failedOnly? }`：`gh run rerun` 重新运行全部或失败任务 |
| `GET` | `/api/git/branches?path=` | 本地/远端分支与当前分支、领先落后、脏工作区标记 |
| `POST` | `/api/git/branch` / `/api/git/switch` | `{ path, name }`：新建并切换分支 / 切换分支（脏工作区保护） |
| `POST` | `/api/git/fetch` | `{ path, remote?, prune? }`：`git fetch --prune [remote]`（校验 remote 名称，超时 120 秒），返回更新后的分支列表与输出 |
| `POST` | `/api/git/pull` | `{ path, rebase?, ffOnly? }`：`git pull --rebase` 或 `--ff-only`；游离 HEAD 返回 `400 DETACHED_HEAD`，非快进/冲突返回 `409 PULL_NOT_FAST_FORWARD` |
| `POST` | `/api/git/branch/delete` | `{ path, name, force? }`：删除本地分支；当前分支返回 `400 BRANCH_IS_CURRENT`，未合并返回 `409 BRANCH_NOT_MERGED`（`force: true` 使用 `-D`） |
| `GET` | `/api/git/worktrees?path=` | 当前仓库的 Git Worktree 列表：`{ isGit, gitRoot, projectPath, worktrees: [{ path, branch, head, headShort, detached, bare, locked, prunable, exists, isMain, isCurrent }] }` |
| `POST` | `/api/git/worktrees` | `{ path, branch, base?, targetPath? }`：创建 worktree（分支已存在则检出，否则从 `base` 或 HEAD 新建；默认同级 `<仓库名>-worktrees/<分支名>`），返回 `201 { projectPath, branch, createdBranch, worktree, worktrees }`；非法分支 / 基准 / 目标目录返回 `400`，目标已存在或分支已被检出返回 `409` |
| `DELETE` | `/api/git/worktrees` | `{ path, worktreePath, force? }`：移除非主、非当前工程的 worktree（分支保留；脏 worktree 返回 `409 WORKTREE_DIRTY`，`force: true` 强制移除） |
| `POST` | `/api/github/pr/create` | `{ path, title, body?, base?, draft? }`：为当前分支创建 PR |
| `GET` | `/api/github/pr?path=&number=` | PR 详情：正文、评论、审查、行内评论（`inlineComments`，含 `startLine`/`startSide`/`outdated`/`diffHunk`）、审查线程（`reviewThreads`，含 GraphQL `threadId`/`isResolved`）、提交列表（`commits`）、仓库标签（`repoLabels`）、`headSha`、文件与统一 Diff |
| `POST` | `/api/github/pr/review` | `{ path, number, action, body?, comments?, commitId? }`：提交 comment / approve / request-changes 审查；提供 `comments` 时通过 `gh api --input -` 以单次 reviews 请求原子提交总评和多条行内评论 |
| `POST` | `/api/github/pr/comment` | `{ path, number, file, line, side?, startLine?, startSide?, body, commitId? }`：通过 `gh api` 在 Diff 行或行范围发表行内审查评论 |
| `POST` | `/api/github/pr/comment/reply` | `{ path, number, commentId, body }`：回复指定行内审查评论线程 |
| `POST` | `/api/github/pr/thread/resolve` | `{ path, threadId, resolved }`：通过 GraphQL `resolveReviewThread` / `unresolveReviewThread` 标记审查线程已解决 / 重新打开 |
| `POST` | `/api/github/pr/merge` | `{ path, number, method: "merge"|"squash"|"rebase", deleteBranch? }`：合并 PR |
| `POST` | `/api/github/pr/checkout` | `{ path, number }`：Checkout PR 分支到本地 |
| `POST` | `/api/github/pr/draft` | `{ path, number, draft }`：`gh pr ready [--undo]` 转换为草稿或标记为可审查 |
| `POST` | `/api/github/pr/edit` | `{ path, number, addLabels?, removeLabels?, addReviewers?, removeReviewers? }`：`gh pr edit` 管理标签与审查人 |
| `POST` | `/api/github/pr/state` | `{ path, number, state: "close"|"reopen", deleteBranch? }`：`gh pr close [--delete-branch]` 关闭或 `gh pr reopen` 重新打开 PR |
| `POST` | `/api/git/stage` / `/api/git/unstage` / `/api/git/discard` | 暂存 / 取消暂存 / 丢弃单个文件的未暂存变更（仅有已暂存改动时丢弃返回 `409 NOTHING_TO_DISCARD`） |
| `POST` | `/api/git/stage-all` | `{ path }`：`git add -A` 暂存全部变更并返回更新后的变更列表 |
| `POST` | `/api/git/commit` | `{ path, message }`：提交已暂存变更（`GIT_TERMINAL_PROMPT=0`；空消息 `400`、无可提交内容 `409`），返回 `hash` 与更新后的变更列表 |
| `POST` | `/api/git/push` | `{ path }`：推送当前分支（`GIT_TERMINAL_PROMPT=0`；没有上游分支时自动执行 `git push -u origin <branch>` 并返回 `upstreamSet: true`） |
| `POST` | `/api/git/merge` | `{ path, source, expectedHead?, noFf?, message?, abortOnConflict? }`：把分支 / 提交 / worktree 合并进当前检出（`git merge --no-edit`，先解析为完整提交哈希）；未提交的已跟踪改动返回 `409 WORKTREE_DIRTY`，`expectedHead` 不匹配返回 `409 HEAD_CHANGED`，冲突返回 `409 MERGE_CONFLICT`（含 `conflicts` 与 `aborted`，默认自动中止合并） |
| `POST` | `/api/git/amend` | `{ path, message? }`：Amend 上次提交（消息为空时 `--no-edit`） |
| `GET` | `/api/git/commits?path=&limit=&offset=&search=&file=&author=&since=&until=&branch=` | 提交列表；`offset` 无上限分页、`search` 按提交说明字面量大小写不敏感搜索；`file` 返回文件历史，`author/since/until/branch` 筛选提交；返回 `offset`、`limit`、`nextOffset`、`hasMore` |
| `GET` | `/api/git/commit?path=&hash=` | 提交详情：作者/提交者/时间/refs/说明、变更文件统计与 unified Diff |
| `GET` | `/api/git/stashes?path=` | Stash 列表（`stash@{n}`、hash、时间、说明） |
| `GET` | `/api/git/stash/diff?path=&index=` | 查看指定 Stash 的 unified Diff（优先 `--include-untracked`，过长截断） |
| `POST` | `/api/git/hunk` | `{ path, file, hunkIndex, reverse? }`：仅暂存/取消暂存一个 Change Hunk（`git apply --cached [--reverse]` 经 stdin） |
| `POST` | `/api/git/stash` | `{ path, action: "push"|"pop"|"apply"|"drop", message?, includeUntracked?, keepIndex?, index? }`：创建或操作 Stash（无变更 `409 NOTHING_TO_STASH`、冲突 `409 STASH_CONFLICT`） |
| `POST` | `/api/daemon/shutdown[?clearPanes=1]` | 停止后台守护（仅供守护自身进程处理；`clearPanes=1` 时同步删除 `panes.json`/`.bak` 不再自动恢复，Electron 彻底退出时使用；更新/重启替换默认保留） |
| `POST` | `/api/embit/configure` | `{ path, model, baseUrl?, providerType?, apiKeyEnv?, credentialStore? }`：改写 Embit 项目 `.embit/config.toml` 的默认模型与 provider |
| `POST` | `/api/embit/credential` | `{ path, action: "save"|"clear"|"secure", apiKeyEnv?, apiKey? }`：保存/清除本地凭据或把明文凭据迁移为 Windows DPAPI（不返回 Key） |
| `POST` | `/api/embit/doctor` | `{ path }`：本地只读诊断：运行时/配置/MCP/网关检查、模型与凭据状态、ESP-IDF 工具链与 esptool/OpenOCD/GDB/串口摘要及修复建议（不访问 VPS、不打开串口设备） |
| `POST` | `/api/embit/test` | `{ path }`：按 Embit `model test` 语义对已配置端点执行只读 `/models` 检查（禁止重定向、1 MiB 响应上限、超时与 Key 脱敏） |
| `GET` | `/api/embit/status?path=` | Embit 专项就绪检查：解析 shim 后的安装根、版本/引擎与运行时布局（`runtime/embit` / `runtime/kimi-code`）、工程配置/初始化、模型完整性与 `launchReady`、凭据来源（环境变量/Windows DPAPI/本地明文）、ESP-IDF/CMake 工程名与目标芯片、MCP 桥、网关摘要、`EMBIT_MODEL`/`EMBIT_BASE_URL` 配对与配置目录 |
| `GET` | `/api/omp/status?path=` / `/api/pi/status?path=` | Oh My Pi / Pi 就绪检查：版本、配置目录/Profile、工程配置、模型角色/默认思考等级/主题、Provider、扩展/MCP/LSP/技能/Agents/hooks、状态通道模式、Herdr/AgentSplit 扩展、凭据数量（Pi）、是否主目录 |
| `GET` / `POST` / `DELETE` | `/api/remote-workspaces` | 远程开发工作区：`GET` 列表（含 `runtime` 队列状态与 `health` 缓存）；`POST` `{ name?, role?, maxConcurrent?, localProjectPath?, remoteProjectPath?, remote: { kind: "ssh", host, user?, port?, identityFile?, cwd? } | { kind: "docker", container, shell?, user?, workdir? } }` 保存/更新（`role` 可选 1–40 位；`maxConcurrent` 1–16；省略字段保留原值，空字符串清除）；`DELETE ?id=` 或 `/api/remote-workspaces/:id` 删除；保存在 `<AGENTSPLIT_HOME>/remote-workspaces.json` |
| `POST` | `/api/remote-exec` | 在已保存 SSH / Linux Docker 工作区执行命令：`{ workspaceId?, role?, name?, command, cwd?, timeoutMs?, queueTimeoutMs?, background? }`；多节点自动健康选路与故障转移；按 `maxConcurrent` 排队（超时 `429 REMOTE_NODE_BUSY`）。同步返回 `{ ok, workspace, command, cwd, exitCode, stdout, stderr, timedOut, truncated, durationMs, queueWaitMs, selectedBy }`（默认超时 120s，最大 600s，2 MiB/流）；`background:true` 返回 `{ ok, jobId, status:"running", workspace, cwd, startedAt, queueWaitMs }`（最大 3600s） |
| `GET` | `/api/remote-probe` | 探测节点健康与负载：`?workspaceId=&role=&name=&timeoutMs=&refresh=0`；无选择器时探测全部 SSH/Docker 工作区，返回 `{ ok, probedAt, results:[{ workspaceId, name, role, health:{ status, latencyMs, hostname, cpus, load1/5/15, diskFreePct, error } }] }` |
| `POST` | `/api/remote-sync` | 将本地项目快照同步到远端工作区：`{ workspaceId?, role?, name?, localPath?, remotePath?, source?: "auto"|"git"|"worktree", queueTimeoutMs? }`；`localPath` 默认取 `workspace.localProjectPath`，`remotePath` 默认取 `workspace.remoteProjectPath`（未映射时需显式传入）；干净仓库使用 `git archive HEAD`，否则工作树 tar（排除 `.git/node_modules/release/dist/build` 等，64 MiB / 60s 上限），通过 SSH/Docker stdin 解压到远端目录（不删除额外文件） |
| `GET` | `/api/remote-jobs` / `/api/remote-jobs/:id` / `/api/remote-jobs/:id/logs` | 列出或查询后台远程作业；`logs?stream=both\|stdout\|stderr&offset=&limit=` 增量读取输出（每次最多 64 KiB）并返回 `nextOffset/eof/totalBytes` |
| `POST` | `/api/remote-jobs/:id/cancel` | 取消/终止后台远程作业（Windows 使用进程树终止，POSIX 杀进程组），返回 `cancelRequested` 与当前状态 |
| `POST` | `/api/remote-import` | 从 `{ filePath, sshConfigPath? }` 读取 `nodes.json` 与 SSH 配置别名，导入/更新工作区 `role`、`maxConcurrent` 与 SSH 目标；保留已有显示名、cwd、转发和项目映射，返回 `{ imported, updated, unchanged, skipped, workspaces }` |
| `GET` / `PUT` / `DELETE` | `/api/project-budgets`，`GET /api/project-budgets/check?path=` | 工程每日/每月 USD 预算：`GET` 读取，`PUT` `{ projectPath, dayLimitUsd, monthLimitUsd }` 保存（0 或空关闭），`DELETE ?path=` 清除，`check` 返回当前用量是否达到 80% / 100% 或超出；调度、对比、委派在 100% 时返回 `409 BUDGET_EXCEEDED`，仅操作者设置 `AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1` 时 `overrideBudget: true` 才被接受（否则 `409 BUDGET_OVERRIDE_FORBIDDEN`） |
| `GET` / `PUT` / `DELETE` | `/api/agent-comparison/archive?projectPath=` | 并行 Agent 对比轮次持久化（每工程最近 8 轮，单条 ≤128 KiB，输出上限 20k，损坏文件自动隔离）；`PUT/POST` 可带 `revision` 乐观锁，并发写入过期时返回 `409 ARCHIVE_REVISION` 与当前 `revision`，界面会自动重载合并并重试一次 |
| `GET` / `POST` / `DELETE` | `/api/delegation-archive?projectPath=` | `delegate_prompt` 结果自动归档（每工程 ≤100 条、全局 ≤500 条，输出上限 20k，损坏隔离） |
| `GET` / `POST` | `/api/webhook/outbox` | Webhook 持久化重试队列：`GET` 查看；`POST { action: "drain" | "retry" | "purge-dead", id? }` 立即重试、复活单条或清理 dead-letter；队列不保存 URL/令牌 |
| `POST` | `/api/git/worktrees/prune` | `{ path, dryRun? }`：清理目标目录已不存在的 Git worktree 管理记录；保留现有 worktree、分支与锁定项 |
| `POST` | `/api/panes` | `{ adapterId?, cwd?, projectPath?, cols?, rows?, title?, shellProfileId?, initialCommand?, resumeSession?, remote? }`；`remote` 为 `{ kind: "ssh", host, user?, port?, identityFile?, cwd? }` 或 `{ kind: "docker", container, shell?, user?, workdir? }`（仅 Shell 窗格，参数逐项校验，非法返回 `400 INVALID_REMOTE`）；非 shell 适配器携带 `remote` 返回 `400 REMOTE_REQUIRES_SHELL`；`initialCommand` 仅支持本地 shell 窗格且不超过 2000 字符，不合法返回 `400 INITIAL_COMMAND_UNSUPPORTED` / `INITIAL_COMMAND_TOO_LONG`（不再静默忽略或截断）；每个 `projectPath` 最多 6 个窗格、全局最多 24 个，超过返回 409 `MAX_PANES`；未提供 `projectPath` 时保持旧版全局 6 窗格限制 |
| `GET` | `/api/panes/:id/screen?lines=` | 从最后一行非空输出往前读窗格镜像（回滚 + 可见行，`lines` 默认 120、上限 2000，正文内空行计数）。返回 `{ paneId, text, totalLines, truncated, pane }`；`totalLines` 是原缓冲区行数，末尾空行不占读取额度。 |
| `POST` | `/api/panes/:id/input` | `{ data, submit?, requireIdleAgent?, claimTtlMs? }`：向窗格 PTY 写入原始输入（1–100000 字符；`submit: true` 追加回车 `\r`），输入锁定返回 `409 INPUT_LOCKED`、已停止返回 `409 PANE_NOT_RUNNING`；`requireIdleAgent: true` 时在写入前原子校验窗格是可用空闲 Agent 并占用委派（`delegatePending` 在 `idleAgent` 判定中视为不可用，状态离开 `idle` 或 `claimTtlMs` 到期自动释放），不满足返回 `409 PANE_NOT_READY`、已被其他委派占用返回 `409 PANE_BUSY`；返回 `{ ok, paneId, bytes }` |
| `GET` | `/api/panes/:id/wait?since=&timeoutMs=` | 单窗格事件驱动长轮询：省略 `since` 返回当前快照与版本；提供 `since` 时只在状态相关字段（运行/退出码/状态/来源/规则/消息/状态变更时间、OSC 7501 根状态、命令失败）变化时版本递增并立即唤醒（标题、进度等噪声不会唤醒），超时返回 `timedOut: true`；返回 `{ paneId, exists, version, pane, changed, timedOut }` |
| `POST` | `/api/panes/:id/release-claim` | 立即释放 `requireIdleAgent` 获得的委派占用（占用也会在状态离开 `idle`、输入锁定、重启/退出或 `claimTtlMs` 到期时自动释放）；返回 `{ ok, paneId, released }` |
| `POST` | `/api/panes/:id/restart` | 重启窗格（同一 ID，重置终端） |
| `POST` | `/api/panes/:id/input-lock` | `{ locked }`：锁定 / 解锁窗格输入（返回 `{ pane }`；锁定后 WS `input` 被拒绝并返回 `input-rejected { locked: true }`） |
| `PATCH` | `/api/panes/:id` | `{ title?, agentOverride?, inputLocked? }`（`agentOverride` 为 `null`/`auto` 恢复自动） |
| `DELETE` | `/api/panes/:id` | 终止并删除窗格 |

### WebSocket `/ws`

- 服务端 → 客户端：`hello {serverId, clientId, ...}`、`sync`、`presence {clients, activeInputs}`、`replay {paneId, data, seq, reset, truncated, snapshot?}`、`output {paneId, data, seq}`、`pane`、`pane-removed`、`pane-reset`、`clipboard-write {paneId, selection, text}`、`clipboard-read {paneId, selection}`、`error`、`input-rejected { paneId, locked? }`。`presence` 在客户端 attach/断开或输入后广播已连接客户端列表与 6 秒内活跃输入窗格。
- 客户端 → 服务端：`attach {seqs}`、`input {paneId, data}`、`resize {paneId, cols, rows}`、`clipboard-reply {paneId, selection?, text}`、`ping`。`input` 与 `resize` 会携带连接级 `clientId`：输入锁定时服务端拒绝写入并回复 `input-rejected`；PTY 尺寸由最近输入该窗格的客户端持有，其他客户端的 `resize` 被忽略，连接关闭/出错时释放所有权。
- 实时 `output` 帧由服务端按约 16ms（`AGENTSPLIT_OUTPUT_BATCH_MS`）合批发送到已 attach 的客户端：同一窗格按顺序拼接 `data`，`seq` 取本批最后一块；其他事件广播前会先刷新待发批次，`attach` 前先向既有客户端刷新批次，再向新客户端发送回放，避免与回放重复。
- 重连时客户端提交每个窗格的最后序号；服务端仅补发缺失输出，不重复回放；若客户端落后超过回放缓冲窗口，则 `reset: true, truncated: true` 并优先发送 `snapshot: true` 的 ANSI 屏幕快照（来自服务端 `@xterm/headless` 缓冲区的颜色、备用屏幕与光标位置），没有可用终端时回退为重放仍保留的原始输出。服务实例变化（`serverId` 改变）时重建终端并全量回放。
- 只有完成 `attach` 的连接才接收实时事件；`attach` 时先回放再同步窗格元数据，保证顺序一致。

## 安全

- 默认只监听 `127.0.0.1`；绑定非回环地址必须提供 `--token` / `AGENTSPLIT_TOKEN`，否则拒绝启动。
- 桌面版每次启动生成随机端口 + 192-bit token；token 通过 URL 片段 `#token=` 引导并存入 `sessionStorage`，随即从地址栏移除；REST 用 `Authorization: Bearer`，WS 用 `Sec-WebSocket-Protocol` 子协议携带 token（不进入 URL）。
- REST 与 WebSocket 升级都校验 `Origin` 与 `Host` 同源（浏览器跨站请求返回 `403 CROSS_ORIGIN`），防止恶意网页跨站读取/写入本地接口或连接本地终端；绑定回环地址时还要求请求 `Host` 为 `127.0.0.1` / `localhost` / `::1`（否则返回 `403 INVALID_HOST`，防 DNS rebinding）；`/healthz` 之外所有 `/api/*` 均需鉴权。
- 浏览器启用 CSP（`script-src 'self' 'wasm-unsafe-eval'`，后者仅用于 `@xterm/addon-image` 的 WebAssembly 解码器；其余脚本仍限同源）、`X-Content-Type-Options`、`Referrer-Policy`；Electron 窗口 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`，外部导航与新窗口按完整 URL origin 校验后拦截（不会把 `http://127.0.0.1:<port>@evil.example` 之类前缀误判为同源）。
- OSC 52 支持读写系统剪贴板（仅 clipboard selection `c`）；默认每次询问，用户可在帮助弹窗中设为始终允许/始终拒绝；单次数据上限 96 KiB base64（约 72 KiB 文本）；拒绝读取时返回空剪贴板响应，读取内容不显示在界面。
- 静态资源与 `/src/*` 路径做白名单与目录穿越校验。
- GitHub 克隆通过 `execFile` 参数数组调用 `gh` / `git`（不经 shell），仓库名与目标路径做白名单校验并限制在选定父目录内；克隆使用隐藏暂存目录，失败清理。
- GitHub 工程概览只读调用 `git` / `gh`，不修改仓库状态；Git 写操作（暂存/提交/推送/合并/评论等）仅在用户明确点击后执行，并清理服务端 30 秒概览缓存；返回的 `remoteUrl` 会剥离 URL 中可能存在的用户名/令牌等凭据。
- Git Diff 仅接受仓库内相对路径（拒绝绝对路径与 `..`）；`/api/files/open` 只打开已存在的普通文件，编辑器以参数数组启动（不经 shell），Windows 默认打开回退通过环境变量把路径交给 PowerShell `Start-Process`（避免 `cmd` 元字符注入）；拖放 / 截图插入路径按 Shell 白名单转义；剪贴板图片仅接受 ≤ 8 MB 的 PNG 并只写入指定临时目录；布局模板校验最多 6 个窗格、深度与智能体白名单；Magpie 管理链接的 `?k=` 在状态日志中脱敏。
- 远程终端（SSH / Docker）对主机、用户、端口、容器名、shell、工作目录与私钥绝对路径逐项校验后，以参数数组直接传给 `ssh` / `docker`（不经 shell 拼接）；Webhook 仅允许 https（本机回环可用 http），拒绝内嵌凭据、空白/控制字符与云元数据/链路本地地址，发送时禁止跟随重定向并限制超时；配置导出会剔除 `settings.webhookUrl`，导入时逐项校验并统计忽略的无效条目。
- 终端与 `/api/fs/list` 具备同等本机权限；**不要**把 Web 模式暴露到公网。

## 配置项

| 环境变量 / 参数 | 说明 |
| --- | --- |
| `--port` / `--host` / `--cwd` / `--token` | CLI / Web 模式选项 |
| `--no-open` / `--no-initial-pane` / `--no-process-scan` | 不自动开浏览器 / 不建初始窗格 / 关闭进程树识别 |
| `AGENTSPLIT_HOME` | 配置目录（默认 `~/.agentsplit`） |
| `AGENTSPLIT_PROJECT_ROOTS` | 额外工程扫描根目录（路径分隔符分隔） |
| `AGENTSPLIT_GH` / `AGENTSPLIT_GIT` | 覆盖 `gh` / `git` 可执行文件名或路径（默认 `gh` / `git`） |
| `AGENTSPLIT_OPENCODE` | 覆盖 OpenCode 会话列表探测使用的可执行文件（默认使用已检测到的 `opencode` 路径或 PATH 中的 `opencode`） |
| `AGENTSPLIT_EDITOR` | 文件链接打开使用的编辑器可执行文件（默认自动检测 VS Code / Cursor / CLion；VS Code 兼容编辑器使用 `--goto file:line:col`，名称为 `clion*` 的 CLion 启动器使用 `--line N --column N file`） |
| `AGENTSPLIT_PASTE_DIR` | 剪贴板截图临时目录（默认 `<tmp>/agentsplit-paste`） |
| `AGENTSPLIT_MAGPIE` | 覆盖 Magpie 可执行文件路径（默认依次检查打包资源、仓库内置 `assets/magpie/`、PATH `magpie`） |
| `AGENTSPLIT_MAGPIE_PLATFORM` / `AGENTSPLIT_MAGPIE_ARCH` | `npm run fetch:magpie` 的目标平台 / 架构（默认当前平台架构；也可用 `-- --platform darwin --arch arm64`，支持 `win32/darwin/linux` × `x64/arm64`） |
| `AGENTSPLIT_SSH` / `AGENTSPLIT_DOCKER` | 覆盖远程终端启动使用的 `ssh` / `docker` 可执行文件（默认 `ssh` / `docker`） |
| `AGENTSPLIT_MAGPIE_AUTOSTART=0` | 禁用应用启动时自动启动内置 Magpie 网关 |
| `AGENTSPLIT_MAGPIE_URL` | 覆盖探测的 Magpie 网关地址（默认由 `MAGPIE_ADDR` 或 `http://127.0.0.1:3425` 决定） |
| `AGENTSPLIT_MAGPIE_WEB=0` | 启动网关时不带 `--web`（不启用 Magpie 管理页面） |
| `AGENTSPLIT_MAGPIE_WEB_ADDR` | Magpie 管理页面监听地址（默认 `127.0.0.1:0` 随机端口） |
| `AGENTSPLIT_MAGPIE_KEY` | 覆盖 Magpie 探测 key（默认依次 `MAGPIE_API_KEY` / `MAGPIE_KEY` → `local-key` 文件 → `magpie`） |
| `AGENTSPLIT_DISABLE_UPDATE_CHECK=1` | 禁用安装版启动时的自动更新检查（仍可在设置中手动检查） |
| `AGENTSPLIT_AGENT_UPDATE_CHECK=0` | 禁用本机 Agent 版本的最新版本检查（仍显示本地版本与路径，不访问 npm registry 也不调用工具自带的检查命令） |
| `AGENTSPLIT_UPDATE_FEED_URL` | 覆盖自动更新源为 generic URL（默认使用 GitHub Releases 仓库 `zhuguang-ZFG/agentsplit`） |
| `AGENTSPLIT_PROCESS_SCAN=0` | 禁用进程树识别，仅标题/屏幕 |
| `AGENTSPLIT_READ_TOKEN` | 可选只读令牌：只允许 GET/HEAD/OPTIONS 的 `/api/*` 调用，写请求返回 `403 INSUFFICIENT_SCOPE`（WebSocket 仍需完整令牌） |
| `AGENTSPLIT_MCP_WRITE_RATE` | `X-AgentSplit-Client: mcp` 写请求的每分钟上限（默认 120，按工程桶；0 关闭；超限 `429 WRITE_RATE_LIMITED`） |
| `AGENTSPLIT_PROCESS_INTERVAL_MS` | 进程采样间隔（默认 2500ms Windows / 1500ms POSIX） |
| `AGENTSPLIT_IDLE_SETTLE_MS` | `working/blocked → idle` 稳定确认时间（默认 600ms） |
| `AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1` | 允许 Agent 在工程预算达到 100% 时通过 `overrideBudget=true` 继续调度 / 对比 / 委派（默认关闭，仅操作者设置） |
| `AGENTSPLIT_OUTPUT_BATCH_MS` | WebSocket 终端输出合批间隔（毫秒，默认 16；`0` 关闭合批） |
| 设置中心「外观」 | 界面浅色 / 深色 / 跟随系统（立即生效并持久化；命令面板同步提供「界面外观」命令）；保存在 `<AGENTSPLIT_HOME>/settings.json` |
| 设置中心「终端」 | 字号、字体族、行高（1.00–2.00）、配色主题（5 套内置 + 自定义 JSON）、终端配色默认跟随界面外观（可关闭并单独选择）、光标样式/闪烁、回滚行数（1000–50000）、选中即复制、多行粘贴确认；保存在 `<AGENTSPLIT_HOME>/settings.json` |
| 设置中心「通知」 | 系统通知开关、Webhook 推送（URL / 格式 / 发送测试）与命令通知阈值；保存在 `<AGENTSPLIT_HOME>/settings.json` |
| 设置中心「远程终端」/「配置备份」 | SSH 主机列表与 Docker 容器窗格启动；配置 JSON 导出 / 导入（合并或替换） |
| `EMBIT_AGENT_CMD` | 覆盖 Embit 的 `embit-agent.cmd` 路径（默认依次检查 `~/embedded-agent/embit-agent.cmd` 和 PATH；`.cmd` shim 会解析到真实安装目录） |
| `EMBIT_HOME` | Embit 状态目录（默认 `<embit 安装目录>\.embit`，自动 init、凭据与网关检查均遵循该变量） |
| `OMP_PROFILE` | Oh My Pi 配置档名称：使用 `~/.omp/profiles/<name>/agent`，优先级高于 `PI_CODING_AGENT_DIR`（与 OMP 一致） |
| `PI_CODING_AGENT_DIR` | Pi/OMP 配置目录覆盖（OMP 未设置 `OMP_PROFILE` 时生效） |
| `AGENTSPLIT_SHELL` | 覆盖 Shell 可执行文件 |
| `AGENTSPLIT_HERDR_BRIDGE=0` | 禁用 Pi / Oh My Pi 的本地 herdr 兼容状态通道与扩展注入（默认启用） |
| `AGENTSPLIT_INSTALL_EXTENSIONS=0` | 禁用把 `agentsplit-state-extension.ts` 安装到已有 Pi / OMP 全局扩展目录（默认安装，用于 Shell 中手动运行场景） |
| `AGENTSPLIT_SHELL_NO_PROFILE=1` | Shell 窗格加 `-NoProfile`（测试用） |

## 测试与验证

```bash
npm test                  # 单元 + 真实 PTY 端到端 + 会话发现 + 终端协议 + OMP/Pi/Embit 适配 + GitHub/分支/PR/Issue/Actions/通知/写操作/行内评论 + 工程文件树/搜索过滤/预览编辑 + 工程脚本/端口 + Worktree + 快捷键 + 变更/Diff/Hunk/提交/推送/Amend/Stash/提交历史筛选/模板/窗口/Magpie（插件/Provider/Profile）/设置/CCS（导入/去重/回滚）/守护 + 鉴权/安全
npm run test:ui           # Electron/CDP 冒烟：启动、弹窗保护、Quick Open、客户端模块、工作区持久化、设置持久化、Magpie 日志、命令片段、跨工程窗格后台存活与布局恢复、文件编辑器放弃保护、多行粘贴确认、断线重连输入队列补发（CDP 离线/WebSocket 帧校验）
npm run test:a11y         # Electron 截图基线（1365/860/680/520；tests/ui-baselines/<平台>/）对比 + axe-core WCAG 2 A/AA 无障碍检查（严重/致命违规失败；加 -- --update 更新基线）
```

<details>
<summary>详细测试覆盖清单（点击展开）</summary>

- 清单引擎：23 份 herdr 清单全部编译（152 条规则），Claude/Codex/Gemini/OpenCode/Embit 状态 fixture，本地覆盖/非法覆盖回退，正则翻译。
- 识别：包装器穿透、包路径边界、进程树深度/新旧选择、根 Shell 不误判、标题/屏幕回退；Embit 通过 `embit-agent`、`agents/embedded.md`、`runtime/embit` 与旧 `embedded-agent/runtime/kimi-code` 路径优先识别，不误判为 Kimi Code；POSIX 进程快照仅对候选进程读取 `/proc/<pid>/cwd`，避免每轮轮询对系统全部进程执行同步 readlink。
- Embit 状态：Kimi TUI 规则 + 项目信任提示 `project_trust_prompt` + 模型未配置引导 `model_login_required`（`/login` 或 `/provider`）；状态提示映射为中文说明。
- Embit 配置与自动初始化：`EMBIT_AGENT_CMD` 路径覆盖与 `.cmd` shim 解析、`runtime/embit` 新布局与 `runtime/kimi-code` 兼容、`embitNeedsInit` 与 Embit 项目配置哈希一致；未初始化的工程首次启动时自动经真实安装根执行 `init --project .` 再启动 `chat`，初始化失败时不启动 `chat` 并展示 Embit 的真实错误；模型配置规范化为 `embit-default` 并保留自定义模型块；DPAPI/明文本地凭据的读取、保存、复制、清除、DPAPI 迁移与格式保持、拒绝不安全凭据文件；`testEmbitModel` 覆盖环境/local 凭据、只读 `/models`、Anthropic 鉴权路径、重定向禁止、响应大小上限与 Key 脱敏；`inspectEmbitDoctor` 覆盖运行时/配置/MCP/网关/模型检查、ESP-IDF 工具链与 esptool/OpenOCD/GDB/串口及修复建议且不泄露密钥；`readEmbitSessions` 与 PaneManager 跟踪 `session_index.jsonl` 新会话、处理多窗格歧义并通过 `--session` 恢复；`describeEmbit` 与 `/api/embit/status` 检查版本、引擎、工程初始化、模型完整性、凭据来源、工程 profile/目标芯片、MCP 桥、网关摘要与 `launchReady`；启动器显示 Embit 专项状态面板。
- Pi / Oh My Pi：本地 herdr 兼容状态通道收发 `pane.report_agent` / `pane.report_agent_session`；PaneManager 应用扩展上报的工作/等待/空闲、阻塞原因、会话路径，忽略过期 seq 与未知 pane；`describeOmp` / `describePi` 检查版本、默认模型、OMP Profile 与工程配置叠加、模型角色/思考等级/主题/Provider、扩展与禁用扩展、MCP（含禁用）、LSP、技能、Agents、hooks、Herdr/AgentSplit 扩展与凭据（不泄露密钥）；OMP 嵌套会话忽略规则与配置档内 herdr 检测；OMP `π >` 与 Pi `π -` / `pi` 标题消歧；`/api/omp/status`、`/api/pi/status` 鉴权与状态测试。
- 内置状态扩展：完整模式覆盖 session/agent start/end、UI prompt、工具审批、ask、permissions:ui_prompt/decision、可重试错误与会话路径/ID；桥接模式转发 `herdr:blocked`；启动命令注入/全局安装两种路径，验证 Pi `--session` / `--session-id` 与 OMP `--resume` / `--session-id` 恢复参数。
- 应用重启恢复：`panes.json` 写入与读取、窗格 ID/标题/目录/会话引用恢复、服务重启后自动重建 Shell 窗格（集成测试）；全局扩展仅写入已存在的 Pi/OMP 扩展目录、不修改配置，禁用开关生效。
- OscScanner：OSC 52 写入/读取的 BEL/ST 终止、分块拼接、base64/Unicode、超过 8 KiB 的大负载，以及其他 selection、空/非法/超限负载忽略；WebSocket `clipboard-read` 广播与 `clipboard-reply` 写回协议集成测试。
- OSC 7501 程序状态：root report 与子记录解析（state/app/kind/progress/base64 title+msg/id）、clear、feature-detection 回复、非法/超限 id 丢弃、bidi 控制符清理、跨 chunk 扫描，以及 PaneManager 状态覆盖/通知消息/Shell 提示符与 clear 清理、子记录隔离与元数据暴露。
- Kitty 图形桥接：直接 PNG/RGB/RGBA、zlib 压缩、分块与跨 chunk 的 ESC/ST、存储/放置/查询/删除、错误与静默模式、非 Kitty APC 透传，以及 `PaneManager` 输出管线将 APC 转换为 IIP 并写入回放缓冲。
- 终端插件资源：`xterm.js` 与 6 个 `@xterm/addon-*` 脚本（fit/webgl/search/web-links/unicode11/image）均通过 `/vendor/` 正确提供。
- 布局：1–6 窗格默认布局、分屏/删除折叠、新增窗格与拖动重排时的路径比例均衡、损坏 prefs 恢复、比例钳制。
- 工程：目录浏览、Git 标记、深度 2 发现、忽略目录、`~` 展开、自定义扫描根。
- GitHub 仓库：地址解析（HTTPS / SSH / `owner/repo`、拒绝非 GitHub 与子路径）、`gh repo list` 映射与未登录/缺少 `gh` 提示、已登录优先 `gh repo clone`、否则回退 `git clone`、暂存目录与失败清理、目标已存在 409、命令缺失/超时错误、API 鉴权与端到端克隆；高星推荐预设校验、搜索 `--sort stars/updated --order desc` 参数与非法排序拒绝。
- GitHub 工程概览：非 Git 工程与缺失路径、Git 状态/领先落后/脏文件解析、最近提交、`gh repo view`/`pr list`/`issue list`/`run list` 归一化（含 Issue 标签）、非 GitHub origin 不调用 `gh`、无 origin/游离 HEAD、未登录 `gh` 保留本地信息并剥离 remote 凭据、`gh` 部分失败保留本地信息、API 鉴权/405/端到端读取。
- 工作区变更与 Diff：`git status --porcelain=v1 -z` 解析（暂存/未暂存/未跟踪/重命名/冲突/截断/失败降级）、unified diff（staged 参数、未跟踪文本/二进制合成、二进制识别、截断、路径穿越与仓库外拒绝、未跟踪符号链接不跟随读取目标）；全部暂存、提交（校验消息/无暂存变更/输出 hash）、Amend（`--no-edit` / 新消息）、推送（无上游自动 `push -u origin <branch>`）、Stash 列表/创建/弹出/应用/删除/冲突与无变更错误、提交历史/文件历史/提交详情（文件统计与 Diff 截断）与仅暂存文件丢弃保护；仅暂存文件不显示丢弃按钮。
- 工程搜索过滤：区分大小写、正则（校验非法正则）、包含/排除路径 glob、文件类型过滤，ripgrep 与 Node 回退路径结果一致；只匹配路径/内容过滤与非法过滤模式错误；筛选条件写入界面偏好并在刷新后恢复。
- 工程文件预览与脚本：文本预览、2 MB 截断、二进制检测、路径穿越/符号链接拒绝；sha256 保存与 `409 FILE_CHANGED` 冲突/强制保存；`package.json` scripts、`deno.json(.jsonc)` tasks（注释/尾逗号/数组/对象命令）、`Makefile` 目标与 `justfile` recipes 读取与合并、重复任务作用域 ID、packageManager/lockfile 探测、非法脚本名跳过、脚本命令解析、API 鉴权与真实 PTY 窗格创建（标题/启动命令）。
- Hunk / Stash / 历史筛选：`applyFileHunk` 单 Hunk `--cached [--reverse]` stdin 补丁与无 Hunk/冲突错误；Stash unidiff、截断与元数据；提交历史 `author/since/until/branch` 过滤参数与非法分支拒绝。
- 端口与导出增强：`netstat -ano` / `lsof` 解析、进程树过滤、端口排除、URL 规范化与命令缺失降级；ANSI 调色板、带样式转义的 HTML 日志导出、含 `</script>` 安全转义的回放 HTML 导出。
- GitHub PR 行内协作：PR 详情解析 `headRefOid`/行内评论/仓库标签；`addPullRequestLineComment` 校验与 `gh api` 参数；集成测试覆盖 PR 评论、文件保存冲突与端口 API。
- 交互与导出：窗格拖动交换（`swapPaneIds` 保持分叉比例与树结构）、可配置快捷键（命令面板、项目搜索、新建窗格、新建 Shell、上下窗格、窗格搜索、广播、关闭 / 重启 / 最大化、切换侧栏、上一条 / 下一条命令）规范化；终端日志与搜索结果导出格式（头部信息、大小写不敏感匹配、行号、非法文件名字符清理）；文件管理器 `reveal/openDir` 跨平台参数。
- 重连与录制优化：回放缓冲落后时 `getReplay` 返回 `reset: true, truncated: true` 并重放保留窗口，避免把尾部输出追加到过期屏幕；`SocketClient` 忽略被 `reconnectNow()` 替换的旧套接字迟到的 `close` 事件，不误报断开或触发多余重连；终端录制改由 xterm 写入回调标记脏数据、每秒仅对发生输出的窗格抓取帧，达到帧数/字节上限后停止采样，销毁窗格时清理初始化定时器与终端引用；侧栏会话列表内容未变化时不重建 DOM；回环绑定拒绝非回环 `Host`，Electron 导航按完整 origin 校验。
- 全量功能增强：WebSocket 输出 16ms 合批与顺序/attach 去重（`ws-batch` 单测）、截断回放 ANSI 屏幕快照（普通/备用屏幕、颜色、最大行数/字符数、光标位置与 `getReplay` 回退，见 `terminal-snapshot`/`pane-replay` 单测）、窗格搜索区分大小写/全词/正则及导出文件头记录选项（`terminal-export` 单测）、编辑历史合并连续输入/撤销重做/上限裁剪（`edit-history` 单测）、系统通知负载清洗与 `paneId` 校验（`notification` 单测）及设置 `notificationSound` 持久化。
- GitHub 协作：通知全部已读与单线程已读、PR 草稿切换与标签/审查人增删、Actions 重新运行（`--failed`）及参数校验；PR 详情解析标签与请求审查人。
- 终端输入：Shell 路径转义（PowerShell/CMD/POSIX）、拖放路径拼接、`file:line:col` 检测（绝对/相对/裸文件名、忽略 URL 与版本号）、CJK 显示列宽、Windows/POSIX 路径解析。
- 剪贴板图片与文件打开：PNG 校验/落盘/过期清理/超限、`--goto file:line:col` 编辑器优先与系统默认打开回退（Windows 经环境变量传路径）、路径校验与行列钳制。
- 布局模板：节点校验、比例钳制、6 窗格上限、智能体白名单、Shell 启动命令（长度上限、控制字符清理、仅 Shell 保留）、同名更新、持久化读写与删除、追加合并时的叶数权重；API 端到端保存/读取/删除、鉴权、剪贴板图片与文件打开接口。
- 命令完成通知：失败命令与长命令阈值判定、禁用/缺失开始时间/运行中忽略、阈值上下限与设置持久化。
- Agent 会话恢复：Claude 首次 `--session-id` 注入与 `--resume` 使用、Codex rollout `session_meta` 解析（cwd 匹配、时间窗口过滤、单窗格认领不重复）、OpenCode `session list --format json` 解析 / 新会话认领 / `--session` 恢复与外部会话探测、启动参数与 `panes.json` 恢复字段。
- 窗格输出恢复：默认关闭时不写历史；开启后关闭保存最近输出到 `pane-history/p1.json`，恢复时校验版本/窗格 ID/cwd、写入 seq=1 回放块与 headless 镜像、恢复后消费历史文件、Alt 屏幕内容强制按主屏幕保存；彻底退出/关闭窗格/关闭开关清理历史。
- 窗口与 Magpie：缩放钳制/状态清洗/越界回收/多显示器循环/居中重置；Magpie 解析顺序（覆盖/打包资源/仓库/ PATH）、URL 推导、`MAGPIE_API_KEY`/`local-key` 探测 key、401/403 `authRequired` 与 `MAGPIE_AUTH_REQUIRED`、`/v1/models` 模型分类与错误、网关管理器启动/复用外部网关/停止/早退/超时/自动启动开关/关闭中断、日志中 `k` 脱敏；API 鉴权/405/状态/启动/停止；打包版 Electron 实测原生缩放 125%、全屏、始终置顶、回到主屏、全局快捷键启用/停用、`window-state.json` 持久化、内置 Magpie 自动启动（v0.1.6649）、模型/管理链接/启停与退出清理；浏览器模式实测 CSS zoom 回退与桌面专属按钮禁用。
- 会话发现：Windows 大小写不敏感路径包含判断、工程内/外过滤、本应用窗格优先映射、外部进程与终端类型推断、嵌套同 agent 去重、无 cwd 覆盖、标题回退窗格、已关闭窗格 PID 排除。
- 外部会话继续：Claude Code JSONL 会话目录编码与 `cwd` 校验、按活动时间过滤与已占用会话排除、Codex rollout 旧会话续写（mtime 活跃）匹配、按进程启动时间选择最近会话、`PaneManager` 工程范围/不支持类型处理与 `/api/projects/sessions/external-resume` 鉴权接口。
- Git Worktree：`git worktree list --porcelain` 解析（普通 / 锁定 / 游离 HEAD / 可清理）、真实 Git 仓库中的新建分支 / 复用已有分支 / 切换工程 / 移除 worktree、分支已被检出 / 非法分支 / 非法基准 / 仓库内目标 / 目标已存在拒绝、脏 worktree 二次确认强制移除且保留分支、API 列表 / 创建 / 移除端到端。
- 端到端（真实 PTY + 假 Claude TUI）：从 Shell 内手动启动 `node .../@anthropic-ai/claude-code/cli.js` → 进程树识别 Claude → `working → blocked → idle` → 退出后回到 Shell；`/api/projects/sessions` 先报告本应用窗格 `p1`（`blocked`），再从外部启动同工程进程并用 PEB cwd 发现为 `external` 会话；6 窗格上限与关闭释放名额；重命名/手动覆盖；目录/工程接口；token 鉴权、跨站 REST 返回 `403 CROSS_ORIGIN`、跨站 WS 拒绝、非回环地址强制 token。
- 功能增强与协作回归：上下文桥格式化 / 安全围栏 / 预算压缩（`context-bridge`）、GitHub 通知 URL 解析与本地工程匹配（`notification-target`）、`.gitignore` 规则与 Node Worker 搜索分页不重叠、真实本地仓库 fetch / pull（ff-only / rebase）/ 分支删除、GitHub GraphQL 与 Actions REST 非对齐 offset 游标衔接、Claude `--fork-session` 启动与 `.jsonl` 认领、SSH / Docker 远程终端校验与参数数组、Webhook URL 安全校验 / 各格式负载 / 超时 / 重定向 / 去重队列、配置备份导出脱敏与导入校验、片段与模板批量导入、`PaneManager` 输入锁 / resize 所有权 / 远程 spawn spec，以及 HTTP API 的配置导入导出 / Webhook 测试 / 输入锁 / 远程参数校验。
- 打包：免安装版 `release/win-unpacked/AgentSplit.exe` 实测启动、Embit 自动初始化与状态识别；Linux AppImage / deb 在 Ubuntu 24.04 构建，`desktopName` / `StartupWMClass` 一致，AppImage 与 deb 均实测启动；NSIS 安装包静默安装到临时目录、启动已安装程序、静默卸载均通过（退出码 0，安装目录与快捷方式清理干净）。

</details>

## 关注作者

- **微信公众号**：`SIAI小宇宙`（微信搜索公众号名称关注）
- **B 站**：[小电讲电路](https://space.bilibili.com/409227896)
- **GitHub**：[zhuguang-ZFG/agentsplit](https://github.com/zhuguang-ZFG/agentsplit)

## 参考项目与致谢

- [herdrdev/herdr](https://github.com/herdrdev/herdr)：agent 状态清单与规则引擎模型；`manifests/herdr/*.toml` 原样取自其 `distribution/agent-detection/`（commit `47171967debcccb0d1997e645df6247261b3cbaa`，Apache-2.0，见 `manifests/herdr/NOTICE.md` 与 `LICENSE-APACHE`）。
- [JRH89/hive](https://github.com/JRH89/hive)：ADR-0016 的进程 argv 包装器识别、idle 稳定确认、不猜测原则。
- [asheshgoplani/agent-deck](https://github.com/asheshgoplani/agent-deck)：多 harness 目录与屏幕/hook 状态思路。
- [flashclub/agent-deck](https://github.com/flashclub/agent-deck)：浏览器 node-pty + xterm.js 架构、PATH 工具发现、回放缓冲、广播、OSC 10/11 颜色查询代答。
- [daveowenatl/amux](https://github.com/daveowenatl/amux)：侧栏注意力模型、拖拽分屏与「哪个窗格需要我」。
- [yetone/magpie](https://github.com/yetone/magpie)：内置的本地 AI 网关与管理 CLI（v0.1.6649，MIT，许可证见 `assets/magpie/LICENSE`）。
- [xterm.js](https://github.com/xtermjs/xterm.js)（含 `@xterm/headless`、`@xterm/addon-fit`、`@xterm/addon-webgl`、`@xterm/addon-search`、`@xterm/addon-web-links`、`@xterm/addon-unicode11`、`@xterm/addon-image`）与 [node-pty](https://github.com/microsoft/node-pty)。

除 `manifests/herdr/` 下的 TOML 清单与许可证外，本仓库代码为原创实现（MIT）。

## 已知限制

- 识别依赖进程快照 + 屏幕规则：同一窗格同时运行多个 agent，或通过 VM / 容器完全隐藏子进程时，按「最浅层 + 最新创建」近似；Windows 上最多有约 2.5 秒识别延迟（可通过 `AGENTSPLIT_PROCESS_INTERVAL_MS` 调整）。
- 状态规则随 agent 版本演进；若屏幕改版导致规则未命中，会显示「空闲（兜底）」而不是乱猜；可更新 `~/.agentsplit/manifests/` 下的清单。
- 应用退出会结束由应用直接启动的窗格进程；桌面版关闭主窗口默认隐藏到系统托盘，需从托盘菜单或设置中心的「停止后台守护并退出应用」真正退出；启用后台守护进程后，守护与其窗格在窗口关闭后继续运行，重新打开应用会自动连接；显式「彻底退出（关闭所有终端与守护）」会清空 `panes.json`/`.bak`，下次启动不再重建旧窗格；守护状态保存在 `<AGENTSPLIT_HOME>/daemon.json`。
- 自动更新依赖 GitHub Release 中的 `latest.yml` / `latest-mac.yml` / `latest-linux.yml`、安装包与 `.blockmap` 资产；Windows NSIS 安装包默认未签名（配置 `CSC_LINK` / `CSC_KEY_PASSWORD` 可启用签名），macOS 构建同时产出 x64 与 arm64 的 dmg / zip 并合并写入 `latest-mac.yml`（electron-updater 按文件名中的 `arm64` / `x64` 选择更新包），macOS 签名/公证需配置 `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`（或 `MAC_CSC_NAME`）与 `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`，Linux 签名需另行配置证书；未签名时更新安装可能出现系统未知发布者/安全提示，macOS 未签名/未公证时自动更新无法通过系统校验。Windows 自动更新已验证，macOS（含 arm64）/Linux 更新链路随跨平台构建产物发布但尚未在真实已安装的 macOS/Linux 桌面上完成升级验证。
- 跨平台 CI 在 Ubuntu 24.04 / macOS / Windows 上运行生产依赖审计（`npm audit --omit=dev`）、ESLint、完整 `npm test` 与 Electron UI smoke（Linux 使用 xvfb），Linux/macOS 构建 AppImage / deb / dmg / zip，Windows 构建免安装目录；独立的 accessibility job 运行 axe 检查（视觉基线按平台维护，当前提供 linux / win32）。Windows 专属行为（ConPTY、PEB、Clink AutoRun 等）由 Windows runner 的测试与 smoke 覆盖，NSIS 静默安装/卸载仍主要由发布流程与本地验证；zsh/fish 运行时脚本测试在缺少对应可执行文件时跳过。
- 跨平台安装包通过 `npm run fetch:magpie` 下载并校验对应平台的 Magpie CLI（win32/darwin/linux 的 x64 与 arm64）；离线环境或下载失败时仍可设置 `AGENTSPLIT_MAGPIE` 指向外部可执行文件。Magpie 自动重启仅在托管进程曾经健康启动后触发，外部已有网关仍只复用、不接管停止。
- 每个工程最多 6 个窗格，应用全局最多同时保留 24 个后台/前台窗格；不同工程窗格切换时保持存活，但服务端进程重启后仅按 `panes.json` 重建窗格（Shell 进程重启，Pi/OMP/Embit/Claude Code/Codex 通过会话引用恢复），不保留旧进程内存。开启「重启 / 自动更新后恢复窗格最近输出」后会额外恢复各窗格最近最多 1000 行的主屏幕输出快照（默认关闭；只保存服务端镜像能表示的内容，不保存隐藏的 Alt 屏幕历史与图像像素，也不保存命令历史以外的客户端本地状态）；未开启时或异常崩溃未触发关闭保存时不保留滚动历史。按快照「恢复工程窗格」属于重建缺失窗格，不会恢复已退出进程的实时状态（Pi/OMP/Embit/Claude Code/Codex 仍通过会话参数继续会话）。
- 外部会话发现依赖进程工作目录：以其他用户 / 管理员身份运行、无法读取 PEB 或 `/proc` 的进程会被跳过（不猜测归属）；Windows 上已区分原生 x64 与 WOW64 / 32 位目标（PEB64 / PEB32 偏移），但未来系统结构变化仍可能影响读取（失败时仅退化为 `cwd` 为空，可在「诊断」中查看缺 cwd 候选数量）。
- 内置状态扩展默认安装到已存在的 Pi/OMP 全局扩展目录，手动在 Shell 中运行也会生效；若设置 `AGENTSPLIT_INSTALL_EXTENSIONS=0`、启动时对应 agent 配置目录尚不存在，或用户以 `--no-extensions` 启动 agent，则回退到已有 herdr 扩展/屏幕规则（Oh My Pi 无内置屏幕清单时仅识别身份）。真实 Pi TUI 的 UI 提示阻塞态已用临时提示扩展验证（无需付费模型）；权限系统/工具审批链路由本地 socket 事件模拟与桥接单测覆盖，未使用付费模型触发完整模型工具调用。
- 外部会话仅做发现与位置展示，不接管或镜像已有 PTY，也不嵌入外部进程；终端类型（Windows Terminal、VS Code / Insiders、CLion 等）由父进程链推断，未知时显示「外部终端」，Windows Terminal 内部的具体 pane 编号无法获取。外部会话的「继续此会话」只会在新窗格中按匹配到的会话 ID 恢复对话（当前支持 Claude Code / Codex / OpenCode；找不到会话记录或同一目录存在多个同时运行的会话时可能无法匹配或匹配到最近活跃的会话），不会向原外部进程发送输入或改变其状态。OpenCode 会话探测依赖 `opencode session list --format json`，首次调用可能需要启动 OpenCode 后台服务而较慢（冷启动可达十余秒），后续调用通常很快。
- 回放缓冲溢出后的屏幕快照取自服务端 `@xterm/headless` 镜像（保留 1000 行回滚 + 当前屏幕，快照最多输出 1000 行），因此客户端更早的完整回滚历史（默认 8000 行）在该场景下无法完全恢复；快照恢复后继续接收实时输出。
- OSC 7501 支持 root record 与最多 16 条带 `id` 子记录；子记录仅进入 `programStatusChildren` 元数据，不覆盖根状态，`done / error` 仍映射为空闲并在提示/通知中保留原始状态文字，不新增独立状态筛选。Windows ConPTY 若过滤 OSC 7501 序列，则程序无法通过该协议上报，仍回退到进程/标题/屏幕/扩展识别。
- 远程终端仅支持调用本机 `ssh` / `docker` 可执行文件启动交互式 SSH / Docker 窗格（不提供 SFTP、端口转发、跳板机配置管理或内嵌 SSH 客户端；需本机已配置好 ssh 密钥 / ssh-agent 或 Docker 权限）；SSH 远程目录会作为远端登录命令执行 `cd -- <POSIX 单引号转义路径> && exec "$SHELL" -l`。Webhook 失败事件持久化重试（默认 5 次后 dead-letter，队列不保存 URL/令牌；导出配置不包含 Webhook URL，导入备份时不会覆盖本机已配置的 Webhook）；Agent 间编排需由 Agent 通过 MCP / CLI 工具（`delegate_prompt`、`send_input`、`wait_for_pane`、任务看板、审阅闭环、`remote_workspaces` 等）主动发起，应用本身不会自动合并或验收 Agent 的改动；预算在 100% 时作为调度护栏阻止任务调度/对比/委派，需显式 `overrideBudget=true` 例外。Git Worktree 仅管理本机仓库的 worktree（不支持远程仓库）；不能移除主工作区或当前工程所在的 worktree，移除 worktree 不会删除对应分支；创建的目标目录必须位于所有现有工作区之外且不能已存在。
- OSC 52 读写默认每次询问，可在帮助中设为始终允许/拒绝，单次数据上限 96 KiB base64（约 72 KiB 文本）。Kitty 图形协议仅支持常用静态图像子集：直接传输 `t=d`、PNG/RGB/RGBA、`o=z`、分块 `m=1/0`、动作 `a=t/T/p/d/q`、`c/r` 单元尺寸与 `C=1` 光标保持；不支持文件/共享内存传输、动画、源裁剪/偏移、placement id、z-index 与 Unicode 占位符，删除或覆盖操作不会擦除已渲染像素。图像由 `@xterm/addon-image` 渲染（Sixel 为 beta、iTerm2 IIP 为 alpha），限制单图 4M 像素、单张 PNG 8 MB（base64 载荷上限 12 MB）、每窗格图像存储 32 MB。Windows ConPTY 实测会过滤 DCS（Sixel）、APC（Kitty）与 OSC 52 查询序列，因此这些协议在 Windows 上能否到达应用取决于 ConPTY（OSC 52 写入与 iTerm2 IIP 可正常穿过）；WebGL 渲染在驱动/GPU 不可用或 WebGL 上下文丢失时会回退到 xterm 默认渲染器（性能较低但功能不受影响）。
- 极窄窗格中若用户 PowerShell 开启了 PSReadLine 预测式 IntelliSense，PowerShell 会打印窗口过小的提示（原生终端在同样尺寸下行为一致）。
- Web 模式受浏览器安全策略限制（剪贴板权限、部分快捷键可能被浏览器占用、无原生文件夹对话框）；桌面版不受这些限制。

## License

MIT（见 `LICENSE`）。`manifests/herdr/` 下的清单文件按 Apache-2.0 授权。
