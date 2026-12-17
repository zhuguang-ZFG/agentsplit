# AgentSplit 规划

> 面向 AI coding agent 的桌面分屏终端应用：嵌入式真实终端、最多 6 窗格、自动识别窗格里运行的 agent 工具，并给出「工作中 / 等待输入 / 空闲」状态。

> 2026-12-17 需求更新：做成桌面 App 应用（Electron），使用嵌入式终端，最多 6 个窗格；终端内操作与非嵌入式终端（Windows Terminal / 原生终端）保持一致。

## 1. 参考项目与取舍

调研时间：2026-12-17。

| 项目 | 形态 | 关键做法 | 本项目借鉴 | 不照搬的部分 |
| --- | --- | --- | --- | --- |
| [herdrdev/herdr](https://github.com/herdrdev/herdr) | Rust TUI 多路复用器 | 真实终端窗格；`working / blocked / idle` 状态；OSC 标题/进度 + 屏幕底部区域规则；22 个 agent 的 TOML 检测清单，严格判定 blocked，宁可不猜 | 直接引入 herdr 的 22 份 agent 检测清单（Apache-2.0，已附 LICENSE/NOTICE）；复用其「区域 + 优先级 + gate」规则模型；状态命名 | 不实现远程机器、守护进程断线重连、插件市场 |
| [JRH89/hive](https://github.com/JRH89/hive) | Rust 终端复用器 | ADR-0016：从进程 argv（穿透 node/npx/bun/uvx/sh -c/env 等包装器）识别 agent + herdr 清单判状态；idle 需稳定确认避免闪烁；无规则 agent 不猜测 | 进程命令行识别 + 包装器穿透；idle 去抖；未识别状态显式展示 | Windows 上其状态依赖 agent 主动上报；本项目用服务端 xterm 模拟器读屏，Windows 同样可用 |
| [asheshgoplani/agent-deck](https://github.com/asheshgoplani/agent-deck) | Go + tmux + Web UI | 多 harness 会话管理；hooks 优先、屏幕兜底；20+ agent 目录 | agent 目录（命令、别名、npm 包名线索）；状态与工具分栏展示 | 不依赖 tmux（Windows 原生无 tmux），不做 worktree / conductor |
| [flashclub/agent-deck](https://github.com/flashclub/agent-deck) | Node + node-pty + xterm.js 浏览器终端 | 浏览器真实终端；PATH 自动发现已安装 agent；服务端 PTY + 输出回放，刷新不丢会话；广播输入 caster；代答 OSC 10/11 颜色查询 | 浏览器 PTY 技术路线；PATH 工具发现；回放缓冲；广播输入；OSC 颜色查询代答 | 固定 2×2 网格不够用，改为递归二叉分屏；仅支持 macOS/Linux，本项目补 Windows |
| [daveowenatl/amux](https://github.com/daveowenatl/amux) | Rust GUI 多路复用器 | 侧栏「哪个窗格需要我」；横竖分屏；按 argv[0] 识别并注入 hook wrapper | 侧栏注意力模型：blocked 置顶、状态汇总、点击跳转 | 不注入 hook wrapper（零侵入，不修改用户 agent 配置） |

## 2. 产品目标

**必须做到**

1. **桌面应用**：Electron 窗口（`npm start`）内嵌本地服务与终端界面；保留 `npm run web` 浏览器调试模式。
2. **嵌入式真实终端**：每个窗格是 `node-pty` 真实 PTY + xterm.js 嵌入终端；TUI、ANSI/256/真彩色、鼠标上报、备用屏幕、IME、窗口缩放全部可用。
3. **操作与非嵌入式终端一致**：
   - 原始按键逐字节送入 PTY；不劫持 `Ctrl+C`、`Ctrl+D`、`Ctrl+Z`、`Ctrl+R`、`Ctrl+L`、`Tab`、方向键、`Shift+Enter` 等终端按键。
   - 复制/粘贴：有选区时 `Ctrl+C` 复制（无选区时仍发送 SIGINT）；`Ctrl+Shift+C` 复制、`Ctrl+V` / `Ctrl+Shift+V` 粘贴；右键菜单（复制/粘贴/全选/清屏）；复制走系统剪贴板。
   - 选中文本、双击选词、三击选行、滚轮回滚、bracketed paste、IME 组合输入不被应用快捷键打断。
   - 不注册会抢占终端按键的应用级快捷键；窗格操作通过标题栏按钮、右键菜单、侧栏完成；仅保留原生复制粘贴快捷键（Ctrl+C 有选区复制/无选区 SIGINT、Ctrl+Shift+C、Ctrl+V、Ctrl+Shift+V、Insert 系列、Ctrl+Shift+A）。
   - 新窗格自动聚焦终端；侧栏/按钮操作后焦点回到终端；关闭最后一个窗格显示空状态。
4. **最多 6 个窗格**：UI、API、WS、PaneManager 四层同时强制 `MAX_PANES = 6`；达到上限禁用分屏/启动按钮并提示；关闭窗格后释放名额。
5. 任意窗格可继续横向/纵向分屏，分隔条可拖拽，可最大化、重命名、重启、关闭。
6. 窗口内刷新/重连后进程仍存活，终端输出从回放缓冲恢复（同服务实例按序号续传，不重复）。
7. 在任意窗格里手动输入 `claude`、`codex`、`opencode` 等命令，自动识别 agent 身份，不要求从启动器打开。
8. 展示 agent 实时状态：`工作中`、`等待输入`、`空闲`、`已识别`（无状态规则）或 `已退出`。
9. 自动发现本机 PATH 中已安装的 agent CLI，提供启动器；支持 shell 窗格。
10. 支持自定义 agent（`~/.agentsplit/agents.json`）及 herdr 格式状态清单覆盖（`~/.agentsplit/manifests/<id>.toml`）。
11. **工程选择**：顶栏工程切换器 + 启动器内「选择工程…」；支持路径输入、目录浏览、最近工程、自动发现 Git 工程（主目录 + `AGENTSPLIT_PROJECT_ROOTS`），Electron 版提供系统文件夹选择器；选中的工程设为当前工程并带入启动器。
12. **打开工程后自动发现运行中的 Agent**：切换/选中工程后每 3 秒自动扫描该工程内的 agent——本应用窗格映射为「窗格 pN」（点击聚焦），外部终端（Windows Terminal / VS Code 等）中工作目录位于工程内的进程显示为「外部 · PID + 终端类型」，可查看详情或一键打开启动器；无法读取 cwd 的外部进程不猜测。

**可选项（本轮实现）**

- 广播输入（同一段输入发送到所有运行中的窗格，最多 6 个）。
- 侧栏 agent 列表（等待输入置顶）+ 窗口标题未读提示 + 应用内通知。
- 手动指定窗格 agent（覆盖自动识别）。
- 可选的访问 token（仅绑定非回环地址时强制）。

**本轮不做**

- 守护进程跨应用重启恢复进程；SSH/远程机器；git worktree 隔离；agent 间消息编排；移动端原生壳。

## 3. 架构

```mermaid
flowchart LR
  subgraph App["Electron 桌面应用"]
    MAIN[main 进程: 启动内置服务 / 窗口 / 剪贴板 IPC]
    subgraph Renderer["渲染进程 (xterm.js 嵌入终端)"]
      UI[分屏布局 / 侧栏 / 启动器]
      XT[xterm.js 实例 × 最多 6]
    end
  end
  MAIN --> Renderer
  UI <-->|REST + WebSocket (127.0.0.1 + token)| SRV
  subgraph Node["Node 服务 (agentsplit)"]
    SRV[HTTP + WS 服务]
    PM[PaneManager: PTY + 回放缓冲]
    TERM[xterm-headless 屏幕镜像]
    ID[识别器: 进程树 → 标题 → 输出]
    MAN[herdr 清单引擎]
    PS[进程快照采样器]
    CAT[Agent 目录 + PATH 扫描]
    SRV --> PM --> TERM
    PM --> ID
    ID --> TERM
    ID --> PS
    ID --> MAN
    ID --> CAT
  end
  PM <-->|node-pty| PTY["pwsh / bash / agent CLI"]
```

### 3.1 关键模块

| 文件 | 职责 |
| --- | --- |
| `electron/main.js` | Electron 主进程：启动内置服务、创建窗口、剪贴板 IPC、外部链接、退出清理 |
| `electron/preload.js` | contextIsolation 下暴露最小 API：剪贴板读写、打开外部链接、平台信息 |
| `bin/agentsplit.js` | CLI / Web 入口：参数解析、启动服务、打开浏览器、优雅退出 |
| `src/server.js` | HTTP 静态资源 / REST / WebSocket；鉴权；静态资源白名单；窗格上限 |
| `src/config.js` | 配置目录、默认 cwd、自定义 agents.json、manifest 覆盖加载 |
| `src/catalog.js` | 内置 agent 目录、PATH/PATHEXT 查找（不启动子进程） |
| `src/manifest.js` | herdr 清单解析与规则引擎（正则转换、region、gate、优先级） |
| `src/processes.js` | 跨平台进程快照：Windows 常驻 PowerShell 采样器；POSIX `ps`；降级为空 |
| `src/identity.js` | argv → agent 识别（含 node/npx/bun/uvx/sh -c/env 包装器穿透）、进程树选前景 agent |
| `src/osc.js` | 从原始 PTY 流中提取 OSC 0/1/2 标题、OSC 9;4 进度、响应对 10/11 颜色查询 |
| `src/pane-manager.js` | 窗格生命周期、PTY 输出、回放缓冲、headless 屏幕、状态跟踪与广播 |
| `public/*` | 无构建步骤的前端（原生 ES modules + xterm UMD 资源） |

### 3.2 自动识别策略

按证据强度依次尝试，UI 明确标注来源：

1. **进程（最强）**：每个窗格记录 PTY 根 PID；从周期进程快照中取出所有后代进程，按 `depth` 最小优先、同层最新创建优先选择运行中的 agent。识别规则：
   - 可执行文件 basename（去 `.exe/.cmd/.bat/.ps1`）命中 agent 命令/别名；
   - 或完整命令行命中 npm 包名线索（如 `@anthropic-ai/claude-code`、`@openai/codex`、`opencode-ai`）；
   - 自动穿透 `node/nodejs/bun/deno/python/uv/npx/bunx/env/sh/bash/pwsh -c/cmd /c` 等包装器。
2. **OSC 标题**：无进程证据（例如进程采样器不可用）时，用标题模式（如 `Claude Code`、`Codex`、`Gemini CLI`）。
3. **屏幕输出**：标题也不匹配时，用各 agent 的启动特征（如 `Welcome to Claude Code`、`OpenAI Codex`、`Aider v`）。
4. **手动指定**：用户可在窗格上指定 agent 或恢复自动。

**状态判定**：识别到 agent 且有对应 herdr 清单时，使用清单规则读屏。状态按优先级取命中规则；`skip_state_update` 规则保持上一状态；无命中视为 `idle`（fallback）。`working/blocked → idle` 需连续 600ms 才提交，避免重绘闪烁。`idle` 规则需有正向证据（`visible_*`），否则 UI 显示为非正向兜底。没有清单的 agent 显示 `已识别（无状态规则）`，不猜测。

### 3.3 已覆盖的 agent

内置 29 个条目，其中 23 个带 herdr 状态清单：

- **带状态规则（23）**：Claude Code、Codex、Gemini CLI、OpenCode、Cursor Agent、GitHub Copilot CLI、Amp、Cline、Qwen Code、Kimi Code、Embit、Kilo Code、Droid、Devin CLI、Grok CLI、Hermes Agent、Kiro CLI、Letta Code、Maki、Muse、Pi、Qoder CLI、Antigravity CLI。
- **仅识别身份（6）**：Aider、Goose、Crush、Oh My Pi（omp）、Truss、Continue CLI。
- 另有 Shell 条目。

## 4. 协议

### REST

- `GET /api/state` → `{ panes, adapters, tools, defaultCwd, platform, version }`
- `GET /api/fs/list?path=` → `{ path, parent, shortcuts, directories }`
- `GET /api/projects[?refresh=1]` → `{ projects, roots, scannedAt }`
- `GET /api/projects/sessions?path=&refresh=1` → `{ projectPath, scannedAt, processScan, counts, sessions }`
- `POST /api/panes` `{ adapterId?, cwd?, cols?, rows? }` → `{ pane }`（上限 6，超出 409 `MAX_PANES`）
- `POST /api/panes/:id/restart` → `{ pane }`
- `PATCH /api/panes/:id` `{ title?, agentOverride? }` → `{ pane }`
- `DELETE /api/panes/:id` → `{ ok: true }`
- `GET /healthz` → `{ ok: true }`

### WebSocket `/ws`

- 客户端 → 服务端：`hello {paneIds}`、`input {paneId, data}`、`resize {paneId, cols, rows}`、`ping`
- 服务端 → 客户端：`state {panes}`、`pane {pane}`、`pane-removed {paneId}`、`output {paneId, data}`、`pong`

### 鉴权

- 默认只监听 `127.0.0.1`。
- 绑定非回环地址时必须提供 `--token` 或 `AGENTSPLIT_TOKEN`。
- 设置 token 后，REST 需 `Authorization: Bearer <token>`（或 `?token=`），WS 需 `?token=`；静态页面本身可加载，但无 token 无法调用 API。

## 5. 界面

- **顶栏**：品牌、工程切换器（当前工程名 + 路径）、状态汇总（工作中 / 等待输入 / 空闲）、窗格计数 `N/6`、新建按钮、广播开关、侧栏开关、帮助、连接状态。
- **侧栏**：窗格列表（等待输入置顶、状态点、名称、来源、cwd/title），点击聚焦；有 `已退出` 的窗格也列出；下方列出已安装可用工具。
- **工作区**：递归分屏（最多 6 个 leaf）；窗格头（标题、识别 badge、状态 pill、分屏/最大化/关闭）；终端区域；右键菜单（复制/粘贴/全选/重命名/最大化/指定智能体/关闭）。
- **新建弹窗**：已安装工具卡片（含 Shell，未安装折叠展示）、工程目录输入 + 「选择工程…」按钮 + 最近目录、分屏方向（右/下）；达到 6 窗格时禁止新建。
- **工程选择弹窗**：路径输入 + 系统文件夹选择器（桌面版）、快捷入口（盘符/根目录/主目录/默认目录）、最近工程、自动发现的 Git 工程、目录浏览器。
- **终端操作**：不劫持终端按键；仅保留原生复制粘贴快捷键与右键菜单；窗格管理走按钮/右键/侧栏。
- 视觉：深色桌面应用界面，等宽字体（优先 Nerd Font 以兼容 Powerline/oh-my-posh 提示符），状态色区分（working 蓝/青，blocked 琥珀，idle 绿，unknown 灰，exited 红），窄窗格用容器查询压缩标题栏。

## 6. 实施步骤

1. 骨架与依赖：package、Electron、配置、PATH 扫描。
2. 检测核心：herdr 清单引擎 + 全量清单编译测试；argv/进程树识别；OSC 解析。
3. PTY 层：PaneManager + headless xterm + 状态跟踪 + 回放 + 6 窗格上限；进程采样器。
4. 服务层：REST/WS、静态资源、鉴权、优雅关闭。
5. Electron 壳：主进程内置服务、窗口、preload 剪贴板 API、单实例、外部链接拦截。
6. 前端：布局树、xterm 嵌入终端（剪贴板/右键/IME/焦点/缩放）、侧栏、顶栏、弹窗、工程选择、广播、持久化。
7. 测试：单元（清单/识别/OSC/布局/工程）+ 集成（真实 PTY + 假 Claude 脚本触发 工作中→等待输入→空闲 + 6 窗格上限 + 鉴权）+ Electron 实测（真实 Claude/Codex CLI、原生文件夹对话框、剪贴板桥）。
8. 打包与文档：electron-builder 免安装目录 + NSIS 安装包、README（用法、工程选择、终端操作、支持列表、自定义、安全、限制）+ 检查记录。

## 7. 风险与约束

- **Windows 进程快照**：PowerShell CIM 单次约 200–300ms，采用常驻 PowerShell 每 2.5s 采样一次并缓存；不可用时自动退化为标题/输出识别。
- **无前景进程组 API**：Windows、macOS 上无法精确拿前台进程组；同一窗格并发运行多个 agent 时按「最浅层 + 最新创建」近似。Linux 可在后续用 `tpgid` 精确化。
- **屏幕规则随 agent 版本变化**：引入 herdr 清单并允许本地覆盖；规则不命中时显示空闲兜底，不猜测 blocked。
- **多用户/公网**：这是本地工具；非回环绑定强制 token。
- **node-pty 安装**：依赖官方 prebuild；Windows 需要 ConPTY（Win10 1809+）。若当前 shell 注入了自定义 `NODE_OPTIONS` 预加载脚本，测试/运行时可能需要清空该变量。
- **Electron 体积**：Electron 运行时约 250MB；作为桌面应用可接受。打包 NSIS 安装包需要下载额外工具，若网络受限则至少保证免安装目录（`win-unpacked`）可运行。
- **嵌入终端与原生终端差异**：OSC 52 剪贴板、系统级终端集成（如 Terminal 图像协议）不保证；通过 xterm.js 的 VT 解析器覆盖常规 TUI 行为，并由 xterm 自身处理 bracketed paste、鼠标上报、IME。

## 8. 实施结果（2026-12-17）

- 桌面 App、Web 兼容模式、真实 PTY、6 窗格上限、布局持久化、广播、自动识别、23 份 herdr 清单、工程选择（含系统文件夹选择器与 Git 工程发现）、自定义 agent/清单覆盖均已实现。
- 与原计划的偏差：删除应用级快捷键（Alt+Shift 等）以避免与 Windows 输入法切换及终端按键冲突，全部窗格操作改为按钮/右键/侧栏；新增工程选择与自动发现；Windows 打包关闭 `npmRebuild`（node-pty N-API 预编译可直接用于 Electron）。
- 验证：`npm test` 42 项通过；Electron 开发版与 `release/win-unpacked/AgentSplit.exe` 实测启动、真实 PTY、工程选择器、原生文件夹对话框打开/取消、系统剪贴板复制粘贴；浏览器实测 Claude Code 进程树识别 + `live_blocked_form`、Codex 进程树识别、6 窗格上限、最大化、分隔条拖拽、广播、刷新恢复。
- 增补（同日）：打开工程后自动发现运行中的 agent。进程快照新增 cwd（Windows 通过常驻 PowerShell PEB 读取，约 57ms/300 进程；Linux `/proc/<pid>/cwd`；macOS `lsof`）；`src/sessions.js` 负责本应用窗格映射、外部进程过滤/去重与终端类型推断；侧栏「当前工程 Agent」+ 顶栏 `N 运行中` 徽标每 3 秒刷新；外部会话详情弹窗可查看 PID / 工作目录 / 终端类型 / 父进程链 / 命令行并打开启动器。`npm test` 增至 48 项全部通过（新增会话发现单测与外部进程端到端发现）。
- 需求收敛（同日）：不做自动/手动嵌入，仅展示当前工程内运行中的 agent 所在窗格（本应用 `窗格 pN`，或外部 `PID` + 终端类型 + 工作目录）。已移除恢复/分叉嵌入相关代码、API、测试与文档；保留关闭窗格 15 秒内残留 PID 排除，避免幽灵外部会话。
- 增补（同日）：识别 `D:\Users\kimi\embedded-agent` 的 Embit Agent（基于 Kimi Code 2.10.1 的独立品牌运行时）。新增内置 `embit` 适配器（匹配 `embit-agent`、`embedded-agent/runtime/kimi-code`、`agents/embedded.md` 进程路径，避免被误判为 Kimi Code）与 `manifests/herdr/embit.toml` 状态清单（含项目信任提示 `project_trust_prompt`）；桌面创建 `AgentSplit.lnk` 快捷方式。
- 后续改进（同日）：Embit 路径不再硬编码执行路径——依次检查 `EMBIT_AGENT_CMD`、PATH、`D:\Users\kimi\embedded-agent\embit-agent.cmd`、`~/embedded-agent/embit-agent.cmd`，并支持 `{executable}` 启动模板；新工程首次启动 Embit 时自动执行 `init --project .` 再运行 `chat`（遵循 `EMBIT_HOME`）。侧栏「当前工程 Agent」中的本应用窗格行合并实时窗格状态，状态切换无需等待 3 秒轮询。NSIS 安装包静默安装到临时目录、启动已安装 exe、静默卸载的流程验证通过（桌面与开始菜单快捷方式由安装器管理，验证后恢复桌面快捷方式指向免安装版）。
- 终端体验升级（同日）：接入 `@xterm/addon-webgl`（WebGL2 渲染，加载失败/上下文丢失自动回退默认渲染器）、`@xterm/addon-search`（Ctrl+Shift+F 窗格内搜索、高亮全部匹配与结果计数）、`@xterm/addon-web-links`（仅 `http(s)` 链接交给系统浏览器打开）、`@xterm/addon-unicode11`（激活 Unicode 11 宽度）。新增 vendor 资源路由与集成测试。
- 终端协议增补（同日）：`OscScanner` 解析 OSC 52 读写（base64，BEL/ST、分块与 96 KiB 上限），忽略非 clipboard selection；通过 `clipboard-write` / `clipboard-read` WebSocket 事件与 `clipboard-reply` 回写，按「询问/允许/拒绝」策略读写系统剪贴板（默认询问，帮助弹窗可改）；接入 `@xterm/addon-image` 支持 Sixel 与 iTerm2 IIP 图像（单图 4M 像素、存储 24 MB/窗格、单序列 8 MB），CSP 增加 `'wasm-unsafe-eval'` 以允许其 WebAssembly 解码器。
- Kitty 图形协议增补（同日）：新增 `src/kitty.js` 服务端桥接，将 APC `ESC_G...ESC\` 直接传输的常用静态图像（PNG/RGB/RGBA、`o=z`、分块）转换为 iTerm2 IIP 交给 addon-image 渲染，支持 `a=t/T/p/d/q`、`c/r`、`C=1` 与查询应答，经 `PaneManager` 输出/回放管线生效；不实现文件/共享内存传输、动画、裁剪偏移、z-index 与 Unicode 占位符。Windows ConPTY 实测过滤 DCS/APC 与 OSC 52 查询，相关能力在 Windows 上取决于 ConPTY 透传。
- Embit 专项优化（同日）：新增 `describeEmbit` 与 `GET /api/embit/status`，启动器在选择 Embit 时展示真实版本/引擎、工程初始化、模型配置、`EMBIT_API_KEY` 与 `EMBIT_MODEL`/`EMBIT_BASE_URL` 配对状态；`manifests/herdr/embit.toml` 增加 `model_login_required`（未配置模型进入 `/login`/`/provider` 引导 → 等待输入）；自动 `init` 失败时不再静默继续 `chat`，而是打印真实错误；状态提示映射中文规则说明（项目信任、模型配置、审批、提问、生成中）。`npm test` 增至 61 项。
- Pi / Oh My Pi 深度适配（同日）：新增 `src/herdr-channel.js`（Windows 命名管道 / POSIX Unix Socket）与 PaneManager 集成，为每个窗格注入 `HERDR_ENV` / `HERDR_SOCKET_PATH` / `HERDR_PANE_ID` 并清除继承的 `OMPCODE`；接收 herdr 状态扩展的 `pane.report_agent` / `pane.report_agent_session`，将 working/blocked/idle、阻塞原因、会话 ID/路径写入窗格元数据并优先于屏幕规则；新增 `src/omp-pi.js` 与 `/api/omp/status`、`/api/pi/status`，启动器显示版本、默认模型、扩展、MCP、Herdr 扩展状态与凭据数量（不暴露密钥）；OMP 主目录自动 `--allow-home`；修正 Pi 新包名 `@earendil-works/pi-coding-agent` 与 `π >` / `π -` / `pi` 标题消歧；侧栏提示显示扩展上报的会话引用。`npm test` 增至 65 项。
- 限制收敛（同日）：新增 AgentSplit 自带 Pi/OMP 扩展并在启动时通过 `--extension` 注入：无用户 herdr 扩展时为完整模式直接上报 工作中/等待输入/空闲、UI/权限/审批/提问/重试失败原因与会话路径+ID；已安装 herdr 扩展时为桥接模式，把 `ui_prompt_start/end` 与 `permissions:ui_prompt/decision` 转为 `herdr:blocked`（补齐 Pi v9 阻塞态）；实现重启窗格自动恢复会话（Pi `--session`/`--session-id`，OMP `--resume`/`--session-id`）；真实 Pi 1.10.0 / OMP 19.7.0 沙盒配置验证完整模式上报，真实重启验证路径恢复成功。`npm test` 增至 68 项。
- 剩余限制处理（同日）：应用启动时把 `agentsplit-state-extension.ts` 安装到已存在的 `~/.pi/agent/extensions` 与 `~/.omp/agent/extensions`（只新增独立文件，不修改配置，`AGENTSPLIT_INSTALL_EXTENSIONS=0` 可关闭）；扩展自行判断 agent 与模式（有 herdr 扩展走桥接，否则完整上报），Shell 窗格手动运行 Pi/OMP 同样生效；新增 `<AGENTSPLIT_HOME>/panes.json` 保存窗格列表/标题/目录/Pi-OMP 会话引用，应用重启恢复窗格并自动恢复 Pi/OMP 会话；真实 Pi TUI 通过临时提示扩展（无付费模型）验证 UI prompt → 等待输入 → 空闲；`npm test` 增至 71 项。
- GitHub 仓库工程（同日）：新增 `src/github.js` 与 `GET /api/github/repos`、`POST /api/github/clone`；工程选择器新增「本机目录 / GitHub 仓库」页签，支持 HTTPS/SSH/`owner/repo` 输入、账号仓库列表（`gh repo list`，60 秒缓存）、在浏览器打开、克隆到指定父目录（默认 `~/projects`）后自动切换为当前工程并打开启动器；已登录 `gh` 时走 `gh repo clone`（支持私有仓库），否则回退 `git clone`（公开仓库）；克隆先写入隐藏暂存目录再移动到目标，失败清理，目标已存在返回 `409 TARGET_EXISTS`；克隆命令用 `execFile` 参数数组执行；`npm test` 增至 82 项。
- GitHub 仓库工程验证（同日）：`NODE_OPTIONS= npm test` 82 项全部通过（含 GitHub 单测与 API 集成）；真实 `gh` 账号读取 60 个仓库；浏览器与 `release/win-unpacked/AgentSplit.exe` 实测「GitHub 仓库」页签加载、仓库选择、克隆 `octocat/Hello-World` 后自动切换当前工程并打开启动器、目标已存在返回 409 且界面提示、在浏览器打开仓库页；实测发现并修复克隆成功后误读 `result.path`（应为 `result.project.path`）导致未切换工程的缺陷。
- GitHub 工程概览（同日）：`src/github.js` 新增 `describeProjectGithub`（只读 `git remote/status/log` + `gh repo view`/`pr list`/`run list`，remote URL 剥离凭据，`gh` 缺失/未登录/部分失败均保留本地 Git 信息），新增 `GET /api/github/project?path=&refresh=1`（30 秒缓存）；顶栏工程切换器旁新增 GitHub 按钮，弹窗展示仓库信息/可见性、分支领先落后、未提交变更、最近提交、打开的 PR 与最近 Actions 运行，可刷新、在系统浏览器打开仓库或点击 PR/Actions 行；帮助弹窗同步说明。`npm test` 增至 88 项。
- GitHub 工程概览验证（同日）：`NODE_OPTIONS= npm test` 88 项全部通过（新增 6 项 GitHub 工程概览单测与 API 集成断言）；浏览器实测真实远端 `cli/cli` 仓库信息 + 5 个 PR + 5 条 Actions（含结论/分支/相对时间）、「在 GitHub 打开」与 PR 行外链、刷新按钮、非 Git 工程提示；打包版 `release/win-unpacked/AgentSplit.exe` 实测同一工程概览弹窗加载真实 `cli/cli` 数据且无控制台错误；已重建 `win-unpacked` 与 NSIS 安装包。已知遗留（非本次引入，已在后续轮次修复）：关闭启动器弹窗时 `onClose` 引用 onMount 内局部 `agentStatusTimer` 会报 `ReferenceError`（关闭动作本身已生效）。
- GitHub Issue 与启动器弹窗修复（同日）：工程概览新增 `gh issue list` 打开的 Issue（编号、标题、作者、标签、相对时间）与「新建 Issue」直达链接；修复启动器弹窗关闭时 `onClose` 引用局部 `agentStatusTimer` 导致的 `ReferenceError`（将 `agentStatusSeq` / `agentStatusTimer` 提升到 `openLaunchModal` 外层作用域）。`npm test` 88 项继续通过（扩展 GitHub 工程概览单测与 API 集成断言）。
- GitHub Issue 与弹窗修复验证（同日）：浏览器与打包版 `release/win-unpacked/AgentSplit.exe` 实测 `cli/cli` 概览显示 5 条打开 Issue（含标签/作者/相对时间）与「新建 Issue」（`.../issues/new`）、启动器弹窗关闭无控制台错误；已重建 `win-unpacked` 与 NSIS 安装包。
- 工作区变更 / Diff、终端输入增强、布局模板（同日）：新增 `src/git-changes.js`（`GET /api/git/changes`、`GET /api/git/diff`）并在 GitHub 概览弹窗顶部展示工作区变更与 unified diff（暂存/未暂存切换、未跟踪文本合成、二进制/截断提示）；新增 `public/src/terminal-input.js`、`src/clipboard-image.js`（`POST /api/clipboard/image`）、`src/open-file.js`（`POST /api/files/open`），支持桌面版文件拖放（`webUtils.getPathForFile`）、剪贴板截图保存临时 PNG 并插入路径、终端 `file:line:col` 点击用 VS Code/Cursor `--goto` 或系统默认程序打开、相对/Windows/`~` 路径解析；新增 `src/templates.js` 与 `/api/templates`（GET/POST/DELETE）、顶栏「模板」弹窗，保存当前布局（分屏树 + 每格 adapterId/cwd/title）到 `<AGENTSPLIT_HOME>/templates.json`，应用时确认后关闭当前窗格并按模板重建多 Agent 布局（最多 6 格）。`npm test` 增至 110 项（新增 git-changes/terminal-input/files/templates 单测与 API 集成）。
- 三功能验证（同日）：`NODE_OPTIONS= npm test` 110 项通过；浏览器实测工作区变更 4 项（` M`、`MM`、`M `、`??`）与 README/未跟踪/MM 暂存切换 Diff、拖放浏览器降级提示、模板保存/替换应用/删除与布局标题恢复；`/api/files/open` 实际调用 `AGENTSPLIT_EDITOR=node` 返回 `opener: editor`、缺失文件 404；打包版 `release/win-unpacked/AgentSplit.exe` 实测 Diff 面板、模板保存到 `templates.json`、桌面桥 `readClipboardImage`/`getPathForFile` 存在；实测发现 Electron 45 已改为异步 Clipboard API（`clipboard.read()` 返回 `ClipboardItem[]`，不再有 `readImage()`），据此重写 `clipboard:readImage` IPC（PNG/其他图片转 PNG、8 MB 上限）并复测：原生 CF_DIB 剪贴板截图 → `Ctrl+V` → `POST /api/clipboard/image` 201 保存 113 字节 PNG、toast 显示路径、无控制台错误；已重建 `win-unpacked` 与 NSIS 安装包。
- 窗口与缩放（同日）：新增 `src/window-state.js`（缩放钳制、窗口状态归一化、越界可见性检查、多显示器循环/居中/重置）；Electron 主进程实现窗口状态持久化 `<AGENTSPLIT_HOME>/window-state.json`（bounds/zoom/fullscreen/alwaysOnTop/globalShortcuts）、`webContents.setZoomFactor` 原生缩放、全屏、始终置顶、移动到下一显示器、回到主屏居中、可选全局快捷键（Ctrl+Alt+↑/↓/0/F/T）与 `window:state-changed` 状态广播；preload 暴露 window API；顶栏新增放大镜「窗口与缩放」面板，浏览器模式回退 CSS zoom / Fullscreen API。`npm test` 增至 118 项。
- 窗口与缩放验证（同日）：`NODE_OPTIONS= npm test` 118 项通过；打包版 Electron 实测 125% 原生缩放（`zoomFactor` 1.25、DPR 变化）、全屏/退出、始终置顶/取消、回到主屏居中、全局快捷键启用/停用、`window-state.json` 持久化、无控制台错误；浏览器模式实测 CSS zoom 125% 与 localStorage 持久化、桌面专属按钮禁用；已重建 `win-unpacked` 与 NSIS 安装包。
- 内置 Magpie 网关（同日修正）：确认目标为 yetone/magpie（本地 AI 网关/套餐池管理 CLI，MIT），而非同名窗口放大工具；下载官方 `magpie-cli-windows-amd64.exe` v0.1.6649（SHA256 `5d2f287f1db6a3b60437fcfcfff52d075d29804b0bfeff9644c481234c784c96` 校验通过，附 `assets/magpie/LICENSE` 与 `version.json`）到 `assets/magpie/win32-x64/magpie.exe`，electron-builder 通过 `extraResources` 打包到 `resources/magpie/` 并从 asar 排除；重写 `src/magpie.js` 为网关管理器：解析顺序 `AGENTSPLIT_MAGPIE` → 打包资源 → 仓库 assets → PATH，自动启动 `magpie serve --web=127.0.0.1:0`（日志解析 `magpie web on http://.../?k=...` 生成管理链接，日志中 `k` 脱敏），`GET /v1/models` 探测并归类模型/路由组/供应商，检测到外部网关直接复用不重复启动，`stop/dispose` 仅结束自建子进程并清理；`GET /api/magpie/status`、`POST /api/magpie/start`、`POST /api/magpie/stop` 上线并移除旧 `/api/magpie/launch`；Electron 主进程与 CLI 启动时默认自动启动（`AGENTSPLIT_MAGPIE_AUTOSTART=0` 关闭），服务关闭/应用退出时结束子进程；窗口面板改为「内置 Magpie 网关」卡片（状态/PID/内置版本/路径/网关地址/模型列表、启动/停止/刷新/打开 Magpie 管理界面/失败日志与脱敏日志）。`npm test` 增至 123 项。
- 内置 Magpie 验证（同日）：`NODE_OPTIONS= npm test` 123 项通过；打包版 `release/win-unpacked/AgentSplit.exe` 实测自动启动内置 `resources/magpie/win32-x64/magpie.exe` v0.1.6649（PID 管理、网关 `http://127.0.0.1:3425` 可达、管理页面 `?k=...` 链接可访问并返回 303/HTML、面板显示运行中/内置版本/路径/模型 0 个、无控制台错误），面板停止网关后端口关闭且状态无错误文本，再次启动成功，退出应用后 Magpie 子进程与 3425 端口一并清理；`node bin/agentsplit.js` Web 模式实测自动启动仓库内 `assets/magpie/win32-x64/magpie.exe` 并在服务退出后清理；已重建 `win-unpacked` 与 NSIS 安装包（安装包约 163 MB，含 Magpie CLI）。
- Code review 修复（同日）：① `/api/files/open` Windows 默认打开不再经 `cmd.exe /c start` 拼接路径（避免终端输出构造含 `&`/`%`/引号文件名导致命令注入），改为 `powershell.exe -Command Start-Process -FilePath $env:AGENTSPLIT_OPEN_FILE`，路径仅通过环境变量传递；② `quoteShellPath` Windows 白名单收紧为仅字母数字与 `_./\-`（驱动器盘符除外），`&`、`,`、`%`、`@`、`=` 等一律加引号，避免 PowerShell 数组/变量解析或 cmd 元字符问题；③ Magpie 管理器新增 `disposed` 状态，服务关闭后禁止延迟启动子进程（`MAGPIE_DISPOSED`），`AGENTSPLIT_MAGPIE_URL` 自动补全 `http://`；Web 管理链接日志中的 `?k=` 脱敏；④ Electron 主进程在 `did-finish-load` 重新应用已保存缩放，修复重启后缩放可能未恢复的问题（实测重启后 DPR 1.5625 / 125% 生效）；⑤ 渲染层 Magpie 状态加载加序号防竞态，`/api/magpie/stop` 遇到外部网关时提示未停止外部进程而非误报已停止。
- Code review 验证（同日）：`NODE_OPTIONS= npm test` 123 项通过（新增 Magpie disposed/URL 规范化断言与 shell 路径引号/Windows 打开器断言）；重新打包后在打包版 Electron 上实测：首次设置 125% → `window-state.json` 保存 `zoomFactor: 1.25` → 退出重启后 DPR 1.5625、面板显示 125%、Magpie 自动启动 v0.1.6649，无控制台错误；退出后 3425 端口与 Magpie 子进程清理干净；已重建 `win-unpacked` 与 NSIS 安装包。
- 二次 Code review 修复（同日）：① 布局模板应用前校验模板内智能体是否已安装（未安装/未知直接报错且不关闭现有窗格），并在中途启动失败时关闭已创建窗格并尽力恢复应用前的布局；② `/api/git/diff` 对未跟踪文件改用 `lstat`，符号链接不再跟随读取仓库外文件内容（返回 `Symbolic link ...` 二进制提示）；③ `AGENTSPLIT_EDITOR` 覆盖路径/命令不存在时不再静默失败，自动回退检测或系统默认打开；④ Magpie 网关探测到 `/v1/models` 就绪后短暂等待 `magpie web on ...` 日志解析出 `webUrl`，避免首次启动偶发缺少管理链接。`npm test` 增至 124 项（新增未跟踪符号链接测试）。
- 二次审查验证（同日）：定向测试 21 项、完整 `NODE_OPTIONS= npm test` 124 项通过；打包版 Electron 实测模板引用未安装智能体（Gemini CLI）时提示“模板中的 Gemini CLI 当前未安装，无法应用模板”，现有窗格 p1 保持不变且无控制台错误；退出后 Magpie 子进程/3425 端口清理干净；已重建 `win-unpacked` 与 NSIS 安装包。
- 三次 Code review 修复（同日）：① Magpie 探测支持本机强制 key 场景：新增 `resolveMagpieApiKey`（`AGENTSPLIT_MAGPIE_KEY` / `MAGPIE_API_KEY` / `MAGPIE_KEY` → `MAGPIE_CONFIG_DIR` / `XDG_CONFIG_HOME` / `~/.config/magpie/local-key` / `%APPDATA%\magpie\local-key` → 默认 `magpie`），探测返回 `authRequired`；遇到 401/403 时 `POST /api/magpie/start` 返回 403 `MAGPIE_AUTH_REQUIRED` 并提示设置 key，避免误判不可达而重复拉起进程；② 服务关闭期间取消进行中的启动返回 503 `MAGPIE_DISPOSED` 而非误导性超时；③ 窗口模态 `applySnapshot` 在模态断开时清理全局 `windowModalSync` 引用。`npm test` 增至 125 项（新增 key 解析与 401/403 场景单测）。
- 三次审查验证（同日）：`NODE_OPTIONS= npm test` 125 项通过；`node bin/agentsplit.js` Web 模式实测内置 Magpie 自动启动仍正常（`available/bundled true`、`v0.1.6649`、`running/managed true`、`authRequired false`、有 `webUrl`），服务退出后 3425 端口关闭；已重建 `win-unpacked` 与 NSIS 安装包。
- GitHub Issue / Actions 详情（同日）：新增 `getIssueDetails` / `getWorkflowRunDetails` 与 `GET /api/github/issue`、`GET /api/github/run`（只读 `gh issue view` / `gh run view`；失败的 Actions 运行附带 `gh run view --log-failed` 日志，最多 256 KiB 截断）；GitHub 概览中 Issue 与 Actions 行改为点击打开应用内详情弹窗（Issue 正文/标签/评论；Actions Jobs/步骤列表/失败日志，附「在 GitHub 打开」）。修正 README API 列表与实现不一致的路径。`npm test` 增至 146 项。
- GitHub Issue / Actions 详情验证（同日）：`NODE_OPTIONS= npm test` 146 项通过（新增 Issue/Actions 解析、日志截断、失败日志回退、路径参数校验与 API 集成断言）；浏览器实测真实 `cli/cli` Issue #15374（正文 1254 字符、标签、1 条评论）与 Actions 运行 #50018508981（1 个 Job、6 个步骤）详情弹窗，无控制台错误；真实失败运行验证 `logError` 容错（`failed to get run log: log not found` 不抛出异常）；已重建 `win-unpacked` 与 NSIS 安装包。
- GitHub 通知（同日）：新增 `listGithubNotifications` 与 `GET /api/github/notifications`（`gh api notifications?all=false&per_page=...`，30 秒缓存，未登录/失败优雅返回）；顶栏新增铃铛按钮与未读徽标（每 90 秒、窗口回到前台时刷新），弹窗列出最近未读通知（仓库/类型/原因中文标签/相对时间）并可打开对应 PR/Issue/Commit 或 GitHub 通知页。`npm test` 增至 147 项。
- GitHub 通知验证（同日）：`NODE_OPTIONS= npm test` 147 项通过（新增通知归一化、API 失败与未登录回退、接口鉴权/集成断言）；浏览器实测真实 `gh` 账号未读徽标显示 20 条未读，弹窗列出 20 条通知且链接映射正确（如 `affaan-m/ECC/pull/4333`），无控制台错误；已重建 `win-unpacked` 与 NSIS 安装包。
- Magpie 插件与 UI 优化（同日）：新增 `magpiePluginsList` / `setMagpiePluginState` / `updateMagpiePlugins` 与 `GET /api/magpie/plugins`、`POST /api/magpie/plugin`（`plugin list/dump --json` + `plugin on/off/update`；社区插件启停与内置插件状态；安装/登录仍通过内嵌 Magpie 管理界面）；窗口与缩放面板 Magpie 卡片新增可折叠「Magpie 插件」区，展示社区插件（启用/加载/提供 provider/安装时间）、插件供应商与内置插件，可启停与一键更新。UI 优化：新增 GitHub 通知铃铛/弹窗与未读徽标、GH 行/链接/标签页焦点环、面板折叠过渡、窄屏顶栏隐藏模板/广播文字与更紧凑的模态间距、modal-body overscroll 限制。`npm test` 增至 148 项。
- CCS Provider 一键导入（同日）：新增 `listCcsProviders` / `importCcsProviders` 与 `GET /api/ccs/providers`、`POST /api/ccs/import`；只读 `cc-switch.db` SQLite（`node:sqlite`），解析 Claude env、Codex TOML（`model_providers` / `wire_api`）、Grok Build TOML（`api_backend`）、Pi/DSH/ZCode/OpenClaw/Kimi 等常见结构，映射协议到 Magpie `provider add` 的 `anthropic=` / `responses=` / `gemini=` / `url=`，生成确定性 `ccs-*` Provider ID，跳过 OAuth/订阅/缺少 Key 或 Base URL 的项；预览接口不返回 API Key，导入错误与结果中的 Key 统一脱敏。设置中心 → CCS 迁移助手新增「一键导入 Provider 到 Magpie…」弹窗（全选可导入 / 全不选 / 刷新 / 备份 / 逐项勾选 / 结果明细与失败列表）。`npm test` 增至 150 项。
- CCS Provider 导入 Code Review 加固（同日）：API Key 不再出现在 Magpie CLI 参数中——`provider add` 使用占位 Key，随后通过 `provider key <id> -` 从 stdin 写入真实 Key；导入前 `provider show <id>` 预检查避免重复导入或生成 `-2` 后缀 Provider，异常后缀自动 `provider rm` 清理；Key 写入失败时自动清理占位 Provider；错误输出同时脱敏真实 Key 与 `key=...` 模式；`cc-switch.db` Provider 查询兼容缺少 `sort_index/created_at` 的旧表结构；补齐 `.toast-warning` 强调色。验证：`npm test` 150 项通过；隔离 XDG 下真实 CLI 首次导入成功、二次导入跳过且 Provider 数量仍为 1、Key 非占位；重建安装包与新 unpacked 目录（因用户正在运行的旧版占用 `release/win-unpacked`，新免安装版放在 `release/win-unpacked-next`，安装包已更新到 `release/AgentSplit-Setup-0.1.0.exe`）。
- Magpie Provider / Profile 内嵌管理与 CCS 导入去重 / 回滚（同日）：新增 `listMagpieProviders` / `addMagpieProvider` / `updateMagpieProvider` / `deleteMagpieProvider` / `testMagpieProvider`（读取 `providers.json` 脱敏列表，API Key 经占位 + stdin 写入，不进入 CLI 参数与返回值）及 `GET/POST /api/magpie/providers`、`POST /api/magpie/provider`；新增 `listMagpieProfiles` / `magpieProfileAction` / 工程绑定 `getProjectProfileBinding` / `setProjectProfileBinding` / `applyProjectProfileBinding` 与 `GET/POST /api/magpie/profiles`、`POST /api/magpie/profile`、`POST /api/magpie/profile/apply`（`project-profiles.json`，切换工程自动 `magpie use` 绑定 Profile）。窗口面板新增「Provider / Profile 管理」内嵌弹窗（Provider 新增/编辑/测试/两步删除；Profile 保存/应用/删除/绑定工程/解绑/应用绑定）。CCS 导入新增同协议+URL+Key 去重标记（默认不勾选、后端强制跳过重复）、导入批次记录 `<AGENTSPLIT_HOME>/ccs-imports.json` 与 `POST /api/ccs/rollback` 回滚、结果面板「移除本次导入」两步确认；README/API/测试数量更新。`npm test` 增至 153 项。
- Provider / Profile / CCS 去重回滚验证（同日）：`NODE_OPTIONS= npm test` 153 项通过（新增 provider CRUD/测试/Key 失败清理、profile 列表与绑定应用、CCS 重复检测与批次回滚单测及 API 集成断言）；浏览器实测 Magpie 管理弹窗 Provider 新增/编辑/两步删除、Profile 绑定/应用/解绑、CCS 重复项默认跳过与导入 2 → 回滚移除 2；打包版 Electron 实测 Provider 新增/编辑/删除、Profile 绑定/解绑、CCS 导入 1（重复项跳过）→ 回滚移除 1，无控制台错误；`release/win-unpacked/` 与 NSIS 安装包已重建（旧运行中的 app 关闭后正常替换）。
- 系统托盘快捷切换与命令面板（同日）：Electron 主进程新增 `Tray`（显示主窗口、新建窗格、命令面板、选择工程、快速切换最近工程、设置、Magpie 管理、退出）；关闭主窗口隐藏到托盘而不退出，托盘操作通过 `tray:action` IPC 触发前端动作，渲染进程通过 `updateTray` 同步工程、最近工程、窗格/工作/等待数量；托盘图标从 asar 内 `assets/icon.png` 读取 buffer 创建，兼容打包环境。新增命令面板（顶栏终端按钮 / `Ctrl+Shift+P`，终端聚焦时同样生效）：关键词过滤、↑↓/Enter/Esc 键盘操作，支持新建智能体、切换工程 / 最近工程、布局模板、GitHub 工程信息 / 通知、Magpie 管理、窗口 / 缩放、设置、帮助、侧栏、广播、最大化与终端搜索；修复 openModal 默认聚焦 close 按钮导致输入框未聚焦的问题（autofocus）。README / 帮助弹窗同步；`npm test` 153 项通过。
- 托盘与命令面板验证（同日）：浏览器实测命令面板过滤 / 回车 / Esc / 侧栏切换；Electron 开发版与打包版实测 `updateTray` 返回 true、`Ctrl+Shift+P` 打开面板且输入框聚焦、过滤与方向键正常；通过 `CloseMainWindow` 模拟点击关闭按钮后进程保持存活且主窗口隐藏（CDP 渲染页仍存活），确认关闭到托盘生效；已重建 `release/win-unpacked/` 与 NSIS 安装包。
- 仓库发布与自动更新（同日）：创建公开仓库 https://github.com/zhuguang-ZFG/agentsplit 并推送初始实现（Magpie 二进制通过 `.gitignore` 排除并由 `npm run fetch:magpie` 从上游校验 SHA256 下载）；集成 `electron-updater` GitHub Releases provider（`package.json build.publish` 指向 `zhuguang-ZFG/agentsplit`，版本升至 0.1.1），主进程启动 6 秒后自动检查更新、发送系统通知，并通过 `update:getStatus/check/download/install` IPC 与设置中心「自动更新」区支持手动检查 / 下载 / 重启安装（安装前停止后台守护以避免 app.asar 被占用）；支持 `AGENTSPLIT_DISABLE_UPDATE_CHECK=1` 与 `AGENTSPLIT_UPDATE_FEED_URL`。`npm run dist` 生成 `AgentSplit-Setup-0.1.1.exe`、`.blockmap`、`latest.yml` 与 `resources/app-update.yml` 并发布 GitHub Release v0.1.1。
- 自动更新验证（同日）：`NODE_OPTIONS= npm test` 153 项通过；打包版 `release/win-unpacked/AgentSplit.exe` 对真实 GitHub Release v0.1.1 手动检查返回 `not-available`（当前已是最新版本 v0.1.1）；使用本地 mock generic feed（v0.1.2）验证启动自动检查触发 `available` 状态、设置中心显示「发现新版本 v0.1.2」与下载按钮、点击下载完成并进入 `downloaded` 状态（显示「重启并安装」按钮）；未点击安装以避免执行 mock 安装包；`task_verify` 环境无 git 基线（unverified）。
- 发布流程与注意事项处理（同日）：新增 `scripts/release.mjs`（可选 `--version` 更新版本、`--build` 调用 `npm run dist`、校验安装包/blockmap/latest.yml/sha512/size 与 `resources/app-update.yml` 的 GitHub provider 配置、`--publish` 创建或更新 GitHub Release 并上传资产；未检测到 `CSC_LINK`/`CSC_KEY_PASSWORD` 时明确警告安装包未签名）与 `npm run release` 脚本；新增 `.github/workflows/release.yml`（推送 `v*` 标签触发 Windows runner：npm ci → fetch:magpie → npm test → release.mjs --build --publish；支持可选 secrets `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` 自动签名）。自动更新检测到从 `release/win-unpacked` 免安装目录运行时返回 `portable: true / installSupported: false`：仍可检查/下载，但隐藏「重启并安装」按钮并提示使用 NSIS 安装版；`installUpdate` 主进程再次拒绝免安装版安装。版本升至 0.1.2，README 补充签名环境变量、Release 工作流与发布命令；`.gitignore` 排除 Magpie 二进制并提供 `npm run fetch:magpie`。`npm test` 153 项通过。
- 发布流程验证（同日）：`node scripts/release.mjs --build` 构建 0.1.2 并校验 `latest.yml`（version/size/sha512 与安装包一致）；`node scripts/release.mjs --publish` 创建 GitHub Release v0.1.2（`AgentSplit-Setup-0.1.2.exe`、`.blockmap`、`latest.yml`）；保留的 v0.1.1 打包版对真实 GitHub Release v0.1.1→v0.1.2 检查更新得到 `available`，点击下载完成并进入 `downloaded`（真实 163 MB 安装包，未点击安装）；v0.1.2 `release/win-unpacked` 使用 mock feed v0.1.3 验证 `portable: true`、`installSupported: false`，下载完成后隐藏安装按钮并显示“当前为免安装版（win-unpacked）…请使用 NSIS 安装版”警告提示；未配置签名证书时脚本输出未签名警告（消除未知发布者提示需配置受信任证书）。
- 自动更新体验修复与发布 0.1.3/0.1.4（同日）：修复设置中心更新提示在多次状态渲染时被末尾 `setHint('')` 清空的问题；更新可用/已下载系统通知区分免安装版提示；命令面板与托盘菜单新增「检查更新…」快捷入口（打开设置并自动触发检查）；修复该入口引用局部 `desktop` 变量导致的 ReferenceError（提升为 `desktopUpdate`）。通过 `scripts/release.mjs --build --publish` 发布 v0.1.3 与 v0.1.4；打包版 v0.1.4 实测命令面板过滤「检查更新」→ 打开设置并自动检查 GitHub Release → `not-available`（当前已是最新版本 v0.1.4），`portable: true / installSupported: false`，无控制台错误。
- 文件树/项目搜索、自定义快捷键与 GitHub 写操作（同日）：新增 `src/project-files.js` 与 `GET /api/project/tree`、`GET /api/project/search`（懒加载单层目录、过滤 node_modules/.git/release/dist/.tmp*、跳过符号链接与二进制、最多 5000 文件 / 2MB / 100 结果）；侧栏新增「工程文件」区：展开目录、点击文件插入绝对路径、双击编辑器打开、文件名/内容搜索并点击定位行号。新增 `public/src/shortcuts.js` 与设置项 `shortcuts`（commandPalette/projectSearch/newPane/toggleSidebar 默认 Ctrl+Shift+P/S/N/B），支持规范化、冲突检测、恢复默认并持久化，终端与全局键盘统一分发；命令面板新增搜索工程文件、新建 GitHub Issue、检查更新等命令。GitHub 后端新增 `mergePullRequest` / `checkoutPullRequest` / `createIssue` / `addIssueComment` / `setIssueState` 与对应 5 个 API；Issue 详情支持发表评论、关闭/重新打开，概览「新建 Issue」改为应用内表单，PR 详情支持 Merge/Squash/Rebase（两步确认、可选删除分支）与 Checkout。`npm test` 增至 159 项；发布 v0.1.5 与修复输入框聚焦时命令面板快捷键的 v0.1.6（`scripts/release.mjs --build --publish`）。
- 新功能验证（同日）：`NODE_OPTIONS= npm test` 159 项通过（新增 project-files 2、shortcuts 2、github write 2 项及集成断言）；浏览器 mock 后端实测文件树展开/搜索/打开文件、快捷键改为 Ctrl+Alt+N 并生效、命令面板搜索工程文件、GitHub 新建 Issue/评论/关闭与 PR Checkout/两步合并全部通过且无控制台错误；打包版 v0.1.6 实测文件树与搜索、输入框聚焦时 Ctrl+Shift+P 打开命令面板、新命令齐全、设置中心快捷键默认值正确，无控制台错误。
- 代码与 UI 审查修复（同日，v0.1.6/v0.1.7）：修复命令面板快捷键在输入框聚焦时被屏蔽（保留 commandPalette 可用，其它快捷键仍跳过表单控件）；修复快捷键校验接受尾随 `+`（前后端统一拒绝空片段）；修复 PR Checkout 路由误传 `res`、Checkout 缺少 `ghOptions`（禁止 gh 交互提示）；工程文件树路径包含判断改用 `..${path.sep}` 防止误拒 `..foo` 子目录；树/搜索改用 `lstat` 避免符号链接竞态；子目录读取失败改为内联错误并允许重新展开重试，目录截断显示提示，补充 `aria-expanded`，清理 `updateTopbar` 重复托盘同步与设置弹窗标题说明。UI 截图审查确认侧栏（工程文件/搜索/窗格/工具）可滚动、设置中心自动更新与快捷键表单布局正常。`npm test` 159 项通过；发布 v0.1.6 与 v0.1.7（`scripts/release.mjs --build --publish`）。
- 侧栏与搜索优化（同日，v0.1.8）：工程文件区默认折叠，展开状态持久化到本地偏好（`projectFilesOpen`），项目搜索/「搜索工程文件」命令自动展开并聚焦；文件树与搜索结果统一为「点击打开编辑器 + 右侧 ＋ 按钮插入绝对路径」，移除双击歧义；项目搜索优先使用 ripgrep（`rg --files --iglob` + `rg --line-number --fixed-strings --ignore-case`，显式传路径避免 stdin 挂起，`--max-filesize 2M`、排除目录、缺失/失败回退 Node 扫描），rg 路径在 Windows 反斜杠前缀 `./` 归一化；代码审查修复子目录加载失败可重新展开重试、目录截断/错误内联显示、`lstat` 防符号链接竞态、PR Checkout 使用 `ghOptions`、发布脚本支持 `CSC_NAME` 证书库与 `--require-signing` 强制签名校验（GitHub Actions 透传 `WIN_CSC_NAME`）。`npm test` 159 项通过；`--require-signing` 在无证书时按预期失败；发布 v0.1.8（因用户运行中的旧版占用 `release/win-unpacked`，新免安装版放在 `release/win-unpacked-next`，安装包已更新到 `release/AgentSplit-Setup-0.1.8.exe` 并发布 GitHub Release）。
- Git 提交/推送与快捷工作流（同日，v0.1.9）：`src/git-changes.js` 新增 `stageAllFiles` / `commitChanges` / `pushChanges`（提交信息校验 400、无暂存内容 409 `NOTHING_TO_COMMIT`、无上游 400 `NO_UPSTREAM`，git 读写统一设置 `GIT_TERMINAL_PROMPT=0` 防止交互挂起），`src/server.js` 新增 `/api/git/stage-all`、`/api/git/commit`、`/api/git/push` 并在 Git 写操作与 GitHub 写操作后清理 30 秒概览缓存；GitHub 工程弹窗工作区变更区新增「全部暂存」、提交信息输入（Enter 提交）、「提交已暂存」「推送」按钮与分支领先提示。新增默认快捷键 `newShell`（`Ctrl+Shift+T`）、`nextPane`（`Ctrl+Shift+ArrowRight`）、`prevPane`（`Ctrl+Shift+ArrowLeft`），命令面板新增直接新建 Shell、聚焦上下窗格与 Git 分支管理；搜索结果 `＋` 插入路径时附带行号（`file:line`）。
- Code review 修复（同日，v0.1.9）：仅暂存文件执行丢弃会静默成功——`discardFile` 现拒绝并返回 409 `NOTHING_TO_DISCARD`，Diff 面板不再显示无效丢弃按钮（同时存在未暂存改动时按钮明确为「丢弃未暂存改动」）；REST `/api/*` 增加 `Origin` 与 `Host` 同源校验（跨站返回 `403 CROSS_ORIGIN`，补齐与 WebSocket 一致的保护）；项目搜索 ripgrep 排除规则改为 `!**/<dir>/**`，修复嵌套 `node_modules`/`release` 等目录未被过滤；搜索结果 `＋` 附带行号；默认方向快捷键规范化为 `ArrowRight/ArrowLeft` 以通过前后端校验。
- v0.1.9 验证（同日）：`NODE_OPTIONS= npm test` 161 项全部通过（新增 stage-all/commit/push 校验与无上游/无暂存内容错误、仅暂存丢弃保护、嵌套忽略目录、快捷键/设置规范化、跨站 REST 403 与 Git 提交/推送 API 集成断言）；浏览器实测项目搜索插入 `.../needle.txt:2`（CDP WebSocket 帧确认）、`Ctrl+Shift+T` 新建 Shell 窗格与 `Ctrl+Shift+ArrowLeft/ArrowRight` 切换焦点、命令面板/设置中心 7 个快捷键、真实临时 Git 仓库的仅暂存文件 Diff（无丢弃按钮）、全部暂存（3 项）、Enter 提交（`6e8d75d`）与推送（远端 `refs/heads/main` 收到提交），无控制台错误；关闭占用中的旧版 v0.1.7 应用与守护进程后，将 `release/win-unpacked-next` 替换为 `release/win-unpacked`。
- Git 历史/Stash 与搜索/布局/文件树/终端导出/协作增强（同日，v0.1.10）：`src/git-changes.js` 新增 `listCommits`、`getCommitDetails`、`amendCommit`、`listStashes`、`stashChanges`、`stashAction`，推送无上游时自动 `git push -u origin <branch>`；`src/server.js` 新增 `/api/git/commits`、`GET /api/git/commit`、`/api/git/amend`、`/api/git/stashes`、`/api/git/stash`。GitHub 概览新增最近提交/全部历史/文件级历史/提交详情（文件统计与 Diff）、Amend（两步确认）、Stash 列表（弹出/应用/删除）；项目搜索新增区分大小写、正则（仅内容）、包含/排除 glob、文件类型过滤（ripgrep 正向后置过滤 + Node 回退一致）；窗格标题栏新增拖动把手交换位置（`swapPaneIds`），新增可配置快捷键 `paneSearch` / `toggleBroadcast` / `closePane` / `restartPane` / `maximizePane`（默认 Ctrl+Shift+F/U/X/E/M）与命令面板项；文件树右键菜单支持插入相对/绝对路径、复制相对/绝对路径、在资源管理器中显示/打开所在目录（`POST /api/files/reveal` + `revealFileLocation`）；GitHub 通知弹窗支持标题/仓库/原因过滤与全部标为已读，Actions 详情支持重新运行（含仅失败任务），PR 详情支持草稿切换与标签/审查人增删；新增终端回滚日志与搜索结果导出（`public/src/terminal-export.js`、Electron `dialog:saveTextFile` IPC 10 MB 上限、浏览器 Blob 下载回退）。
- v0.1.10 验证（同日）：`NODE_OPTIONS= npm test` 173 项全部通过（新增 Git 历史/Amend/Stash/自动上游、搜索过滤、窗格交换、文件管理器 reveal、通知已读/PR 编辑/Actions rerun、终端导出格式与集成 API 断言）；浏览器 mock 后端实测搜索过滤/非法正则、拖动窗格交换、广播/最大化/窗格搜索/重启/关闭快捷键、文件树右键复制/相对路径插入（CDP WS 帧）/reveal/openDir（记录 `explorer.exe /select,` 与目录参数）、终端完整日志与 2 条搜索结果导出、提交详情/文件历史、真实 Git Stash 弹出、全部暂存与 Amend、通知过滤与全部已读、Actions `--failed` 重新运行、PR 标签/审查人增删与草稿切换，无控制台错误；打包版 v0.1.10 实测 `saveTextFile` IPC（超限返回错误）、拖动交换窗格、搜索过滤（`include=src/** + type=js` 单结果）、文件右键菜单、真实 Git 文件历史/Stash/Amend、12 个快捷键设置，无控制台错误；`node scripts/release.mjs --verify-only` 通过（未签名警告）；重新打包 `release/win-unpacked` 与 `release/AgentSplit-Setup-0.1.10.exe` 并发布 GitHub Release。
- 文件预览、工程脚本运行与持久化优化（同日，v0.1.11）：`src/project-files.js` 新增 `readProjectFile`（拒绝绝对路径/`..`/符号链接与仓库外 realpath，默认最多 512 KB、二进制检测、截断标记）与 `GET /api/project/file`；文件树/搜索结果右键新增「预览文件」，应用内预览带行号、高亮并滚动到目标行、可转入编辑器。新增 `src/project-scripts.js`（读取 `package.json`、`packageManager` 字段/ lockfile 识别 npm/pnpm/yarn/bun、校验脚本名）与 `GET /api/project/scripts`、`POST /api/project/run-script`；`PaneManager` 支持 shell 初始启动命令并持久化到 `panes.json`；命令面板新增「运行工程脚本…」弹窗，选择脚本后分屏启动 `<pm> run <name>` 并显示 `脚本: <name>` 窗格标题。项目搜索过滤条件持久化到 `localStorage` 并在刷新后恢复；Electron 保存对话框根据窗口存在性选择重载，Stash 删除失败时恢复按钮状态。
- v0.1.11 验证（同日）：`NODE_OPTIONS= npm test` 176 项全部通过（新增预览读取/截断/二进制/穿越/符号链接、脚本发现/包管理器/非法名称/解析与集成 API、run-script 真实窗格创建断言）；浏览器实测过滤持久化（刷新后 case/regex/include/exclude/type 恢复）、搜索结果右键预览（行号高亮第 2 行）、命令面板「运行工程脚本…」列出 `npm run hello` 并启动 `脚本: hello` 窗格且输出 `SCRIPT_OK`、无控制台错误；打包版 v0.1.11 实测过滤持久化、文件预览、脚本弹窗与 `脚本: hello` 输出 `PACKAGED_OK`、无控制台错误；`node scripts/release.mjs --verify-only` 通过（未签名警告）；重新打包 `release/win-unpacked` 与 `release/AgentSplit-Setup-0.1.11.exe` 并发布 GitHub Release v0.1.11。
- 轻编辑器 / 脚本端口 / Hunk / PR 行内评论 / HTML 回放 / 通知增强（同日，v0.1.12）：`readProjectFile` 返回 sha256/mtime，新增 `writeProjectFile` + `PUT /api/project/file`（拒绝二进制/符号链接/越界，2 MB 上限，sha256 冲突返回 `409 FILE_CHANGED`，原子替换在 Windows 遇 `EPERM/EBUSY` 时回退直接写入）；文件预览弹窗升级为可编辑保存（Ctrl+S、Esc 取消、冲突时重新加载/强制保存）。工程脚本记录最近运行（弹窗/命令面板）、脚本窗格元数据暴露 `scriptCommand` 并持久化启动命令；新增 `src/ports.js` 与 `GET /api/project/ports`（Windows `netstat -ano` / POSIX `lsof` 解析、按窗格进程树过滤、排除自身服务端口），脚本窗格右键支持 Ctrl+C 停止脚本（`SocketClient.readyState` getter）与「查看监听端口」浏览器打开。Git 新增 `applyFileHunk`（`git apply --cached [--reverse]` 经 stdin，`runWithInput` 支持）与 `GET /api/git/stash/diff`，Diff 面板按 Hunk 暂存/取消暂存、Stash 列表可查看 Diff，提交历史可按分支/作者/起止日期筛选。GitHub PR 详情新增 `headRefOid`、行内评论（`gh api repos/.../pulls/.../comments`）、仓库标签，新增 `POST /api/github/pr/comment`；PR 弹窗按文件过滤 Diff、点击 Diff 行发表行内评论并显示行内评论列表，标签输入使用仓库标签 datalist 自动补全。终端新增 ANSI 颜色 HTML 导出（xterm 单元格颜色/粗斜体/下划线/反色/256 色调色板）与会话回放 HTML 导出（每窗格 1 秒录制屏幕帧，最多 300 帧 / 2 MB，支持播放/暂停/拖动进度）；通知弹窗新增单条标为已读、类型过滤与本地静音规则（仓库/类型/原因，持久化并调整未读徽标）。
- v0.1.12 验证（同日）：`NODE_OPTIONS= npm test` 182 项全部通过（新增保存冲突/强制保存、Hunk 补丁输入与反向、Stash Diff、提交历史筛选、端口解析/进程树过滤、PR 行内评论参数、HTML/回放导出与集成 API 断言）；浏览器 mock 后端实测：编辑器保存与外部修改冲突→重新加载→保存、两 Hunk 分块暂存/取消暂存、Stash 查看 Diff/弹出、提交历史作者/分支筛选、PR 两文件 Diff 过滤与点击行发表行内评论及标记显示、通知类型过滤/单条已读/静音规则隐藏与恢复、脚本 `serve` 启动并检测窗格进程树端口 `45679`→浏览器打开 URL→Ctrl+C 停止后端口消失、最近运行脚本、终端 HTML（含样式）与 3 帧回放 HTML 导出，无控制台错误；打包版 v0.1.12 实测编辑器保存（发现并修复 Windows `rename EPERM`，增加直接写入回退后复测保存成功）、Hunk 暂存、Stash Diff，无控制台错误；`node scripts/release.mjs --verify-only` 通过（未签名警告）；重新打包 `release/win-unpacked` 与 `release/AgentSplit-Setup-0.1.12.exe` 并发布 GitHub Release v0.1.12。
- 代码审查与安全/性能优化（同日，v0.1.12 之后）：`src/server.js` 在绑定回环地址时校验 `Host` 头必须为 `127.0.0.1` / `localhost` / `::1`，非回环 `Host` 的 HTTP 请求（含 `/healthz`）与 WebSocket 升级返回 `403 INVALID_HOST`，防止 DNS rebinding 绕过同源校验；`electron/main.js` 将窗口导航与新窗口拦截从 URL 前缀比较改为 `new URL().origin` 完整比较（覆盖 `user@host` 前缀绕过），Magpie 管理窗口同样限制在本机管理页 origin；`PaneManager.getReplay` 在客户端序号落后于回放缓冲时返回 `reset: true, truncated: true` 并重放完整保留窗口，避免把尾部输出追加到过期终端状态；`public/src/api.js` 的 `SocketClient` 忽略被替换旧套接字迟到的 `close` 事件；终端录制改为在 xterm 写入回调中标记脏数据、1 秒采样仅在脏时快照，达到上限停止采样，销毁窗格时清理初始化定时器并置空终端引用；侧栏「当前工程 Agent」列表内容未变化时不重建 DOM。
- 优化验证（同日）：`NODE_OPTIONS= npm test` 184 项全部通过（新增 `getReplay` 截断重置与 `SocketClient` 迟到 close 单测、回环绑定非回环 `Host` 集成断言）；浏览器实测回放导出（脏标记录制）帧包含 `REC_OK_123`、无控制台错误，live 服务对 `Host: evil.example:4397` 的 `/api/state` 与 `/healthz` 均返回 `403 INVALID_HOST`、`Host: localhost:4397` 返回 200；隔离用户目录启动 Electron 源码版验证窗口加载、桌面桥存在（`agentsplitDesktop.isDesktop === true`）且无控制台错误。未改版本号，未重建安装包。
- 搜索 / 编辑 / 通知 / 传输增强（同日）：`src/server.js` 将终端输出按约 16ms 合批发送（`AGENTSPLIT_OUTPUT_BATCH_MS` 可配置，0 关闭；同一窗格拼接并取最后 seq；`pane/reset/removed/clipboard` 事件前先 flush；`attach` 前向既有客户端 flush 再回放，避免重复），并在无 attached 客户端时跳过队列；`src/terminal-snapshot.js` 新增 xterm headless 缓冲 ANSI 快照序列化（普通/备用屏幕、16/256/RGB 颜色、粗斜体/下划线/反显/暗显/隐藏、尾部空行裁剪、最大行数/字符数限制与省略提示、光标位置恢复），`PaneManager.getReplay` 在截断时优先返回 `snapshot: true` 快照，无终端时回退保留窗口重放；窗格搜索新增区分大小写 / 全词 / 正则按钮与 `Alt+C/W/R` 快捷键（选项写入本地偏好并在刷新后恢复；切换选项时清空 SearchAddon 缓存强制重算高亮与计数；非法正则显示「正则无效」及错误详情），导出搜索结果按当前选项匹配并在文件头记录 `# 搜索选项`；`public/src/edit-history.js` 新增文本编辑历史（连续输入 500ms 合并、撤销/重做、取消分支、64 步 / 4 MB 上限裁剪），轻编辑器加入撤销/重做按钮与 `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`、未保存修改的二次确认放弃（Esc/取消防误触）；系统通知新增点击通知显示窗口并聚焦对应窗格（Electron 主进程发送 `notification:clicked`、preload 暴露 `onNotificationClick`、浏览器 `Notification.onclick`），设置新增 `notificationSound`（默认开启）与 Electron `silent` 控制；`src/notification.js` 清洗通知标题/正文/`paneId` 白名单并供主进程复用。
- 全量增强验证（同日）：`NODE_OPTIONS= npm test` 195 项全部通过（新增 `edit-history` 3、`terminal-snapshot` 4、`ws-batch` 1、`notification` 1、`pane-replay` 快照 1、`terminal-export` 搜索选项 1 项及设置 `notificationSound` 断言）；浏览器实测窗格搜索计数随选项正确变化（1/8 → 1/6 → 1/4，非法正则显示「正则无效」）、导出文件头含搜索选项且匹配 2 行、刷新后恢复选项偏好；轻编辑器实测撤销/重做按钮与 `Ctrl+Z`/`Ctrl+Y`、撤销后输入清除重做分支、未保存修改 Esc 二次确认、`Ctrl+S` 保存后磁盘内容更新；设置中关闭提示音写入 `/api/settings` 且重开设置保持关闭，测试通知提示更新；无控制台错误；隔离用户目录启动 Electron 源码版验证窗口加载、`agentsplitDesktop.isDesktop === true`、`onNotificationClick` 已暴露、`notify` IPC 返回 true 且无控制台错误。未改版本号，未重建安装包。
- v0.1.13 打包发布验证（同日）：`node scripts/release.mjs --version 0.1.13` 更新 `package.json` / `package-lock.json`；为避免影响正在运行的 v0.1.12 实例，使用 `npm run dist -- --config.directories.output=.tmp-dist-0.1.13` 独立目录构建（未签名警告），产物 `AgentSplit-Setup-0.1.13.exe`（163,531,877 bytes）+ `.blockmap` + `latest.yml`，`latest.yml` 版本与 sha512/size 校验一致；复制安装包、blockmap、`latest.yml` 到 `release/`，新免安装版放在 `release/win-unpacked-0.1.13/`（asar 版本 0.1.13，含合批/快照/编辑历史/通知模块；exe ProductVersion 0.1.13.0）；隔离用户目录启动打包版实测窗口加载、`getInfo().version === 0.1.13`、桌面桥、`onNotificationClick`、3 个搜索切换按钮与设置提示音开关均存在、无控制台错误；`node scripts/release.mjs --verify-only` 通过；提交 `cb188652d4` 推送 `origin/main`，发布 GitHub Release `v0.1.13`（tag 指向 `cb188652d4`，安装包/blockmap/latest.yml 均已上传）；桌面与开始菜单快捷方式已指向 `release/win-unpacked-0.1.13\AgentSplit.exe`（工作目录、图标与描述同步更新）。旧 v0.1.12 实例仍从 `release/win-unpacked` 运行并承载当前会话，退出旧实例后通过快捷方式启动即为 v0.1.13。
- Embit 凭据状态修复（同日，v0.1.13 之后）：`describeEmbit` 重新按配置的 `api_key_env`（非法时回退 `EMBIT_API_KEY`）检查环境变量，并安全读取对应工程目录 `credentials.json`（拒绝符号链接/非普通文件/超过 64 KB），返回 `apiKeyPresent` 与 `apiKeySource: environment | local-file | missing`；启动器状态芯片与设置中心提示显示实际环境变量名与「本地凭据已保存」，修复使用 Embit 本地凭据（如本地 NewAPI client token）时界面误报 `EMBIT_API_KEY 未设置` 的问题。`NODE_OPTIONS= npm test` 196 项全部通过（新增 `describeEmbit` 环境变量/本地凭据/缺失三种来源断言）。未改版本号与打包产物。
