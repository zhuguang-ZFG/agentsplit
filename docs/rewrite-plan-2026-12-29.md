# AgentSplit 架构重写方案

- 状态：Rust 全量迁移进行中；用户已确认覆盖整个项目
- 基线：`83d9b94`（2026-12-29）
- 关联评审：`docs/architecture-review-2026-12-26.md`
- 目标：重写架构与技术栈，同时保留现有产品行为、用户数据、安全基线和测试资产

## 当前生效决策：Tauri + Rust

用户确认“都重构”后，目标调整为 Tauri 桌面端、Rust 原生服务和领域模块。本文下方的 Electron / TypeScript 技术选型保留为历史记录，不再作为实施目标。R0 行为矩阵、路由清单、存储夹具和性能基线继续生效。

- Rust workspace 按协议、持久化、终端、工程文件、应用服务和桌面宿主拆分；HTTP / WebSocket 保持兼容。
- PTY 使用原生实现，桌面宿主和服务不依赖 Node 运行时；迁移阶段复用现有 WebView 渲染资产和 xterm。
- 逐域建立契约测试，最后才切换默认启动、安装包、自动更新与 CLI / MCP 入口。
- 所有旧功能和数据通过对等验证之前保留旧实现与原启动命令，不把缺失路由、空数据或占位成功计作迁移完成。

实施状态与运行命令见 [Rust 迁移记录](rewrite/native-migration.md)。

## 0. 原 TypeScript 方案摘要（历史）

推荐方案不是一次性推倒重写，而是**新架构并行实现、按域切换、旧系统保留回滚窗口**的渐进式重写：

1. **保留底座**：Electron + Node 本地服务、PTY/回放/长轮询模型、xterm 终端、JSON/Markdown 用户数据格式、MCP stdio 桥。
2. **重写工程结构**：迁移到 npm workspaces + TypeScript，后端使用 Fastify + 协议包，前端使用 React + Vite；服务端和前端分别按领域拆包。
3. **保留已有成果**：2026-12-26 评审后的路由表、`src/features/*`、`JsonStore`、`protocol.js`、审计、诊断包、只读令牌和 922 项测试不重做，只迁移/扩展。
4. **先合同后实现**：先建立行为矩阵、协议契约、基准数据和验收门禁，再开始替换模块。
5. **最后一个切换终端**：终端窗格与 xterm/回放路径风险最高，放最后迁移，并用现有 UI smoke 与真实 PTY 测试做对照。

## 1. 当前基线

| 指标 | 当前值 |
|---|---|
| 受控文件 | 519 |
| JS/CSS/HTML 代码量 | 约 165,000 行 |
| 单元/集成测试运行结果 | 922 项中 919 通过、3 跳过、0 失败 |
| 超大文件预算跟踪 | 11 个 |

主要单体文件：

| 文件 | 行数 | 主要问题 |
|---|---:|---|
| `public/app.js` | 21,634 | 页面编排、状态、DOM、终端交互集中在一个入口 |
| `public/styles.css` | 9,611 | 全局样式与多代界面叠加（其他 CSS 仍有数千行） |
| `src/pane-manager.js` | 3,688 | PTY、回放、headless 镜像、状态、恢复、资源采集混合 |
| `src/github.js` | 3,128 | API 客户端、分页、缓存、PR/Issue/Actions 写操作混合 |
| `src/agent-mcp.js` | 2,747 | 工具声明、JSON-RPC、REST 桥接、委派策略混合 |
| `src/embit.js` | 1,869 | 配置、凭据、探测、会话、检查混合 |
| `electron/main.js` | 1,737 | 窗口、托盘、更新、守护与 IPC 职责较多 |
| `src/magpie.js` | 1,707 | 网关、Provider、Profile、日志与管理 API 混合 |
| `src/git-changes.js` | 1,671 | Git 变更、暂存、Stash、合并冲突逻辑混合 |
| `src/server.js` | 1,607 | 服务装配、鉴权、静态资源、WS、长轮询仍在入口文件 |

已有的基础不能丢，也不应重复建设：

- `src/route-table.js` 与 `src/features/*` 已建立路由表与功能路由模块；
- `src/store/json-store.js` 已提供版本化、串行写、原子写和损坏隔离；
- `src/protocol.js` 已有协议版本、WS 事件名、错误码骨架；
- `src/audit.js`、`src/diagnostics.js`、只读令牌与 MCP 写限流已落地；
- `scripts/check-arch.mjs` 与架构基线已经存在；
- 真实 PTY 测试、`scripts/ui-smoke.mjs`、`scripts/verify-local-build.mjs` 已能验证核心路径。

## 2. 原 TypeScript 目标技术栈（已替代）

| 层 | 目标 | 选择与理由 |
|---|---|---|
| 运行时 | Node.js 22+ ESM、Electron 45 | 保留 node-pty、xterm、Electron 更新与现有发布链路；不迁移到 Tauri/Rust，避免重做成熟的原生与打包能力 |
| 语言 | TypeScript（严格模式） | 统一前后端/协议/适配器类型；旧 JS 通过边界类型逐步迁移 |
| 仓库 | npm workspaces 单仓库 | 与现有 `package-lock.json` 一致；共享协议、持久化、测试工具 |
| 后端 | Fastify + `ws` + Zod 协议校验 | 明确插件/路由/中间件边界；保留 `/api/*` 兼容和现有 WS 回放语义 |
| 前端 | React + Vite + TypeScript | 解决 21k 行 `app.js` 的状态与视图耦合；终端 xterm 仍作为命令式运行时封装 |
| 前端状态 | TanStack Query（REST 缓存）+ 轻量本地 store | 服务端状态与纯本地 UI 状态分离；避免把所有状态塞进一个全局对象 |
| 样式 | 现有设计令牌 + CSS Modules | 保留 `tokens.css` 视觉资产，移除跨页面全局覆盖与重复选择器 |
| 持久化 | 保留 JSON / Markdown 文件 + 类型化 Repository | 不在第一轮引入数据库；继续使用 `JsonStore` 和 Markdown 知识库，先统一仓储接口与迁移 |
| 日志 | 结构化日志（pino 或同等级）+ 现有审计 JSONL | Fastify 生态兼容；日志带请求 ID、轮转、敏感字段脱敏 |
| 测试 | Vitest（单元/契约）+ Playwright Electron（关键 UI）+ 保留现有 PTY/集成套件 | 旧测试先作为对照门禁，按 1:1 映射迁移；不删除、不降低断言覆盖 |
| 打包 | Vite（渲染进程）+ tsup/esbuild（主进程/服务端）+ electron-builder | 保持 NSIS、免安装目录、自动更新和本机快捷方式流程 |

**明确不做**：

- 不更换 Electron 为 Tauri/Flutter/Web 外壳；
- 不在重写过程中新增产品功能；
- 不重写 Markdown 知识库格式和用户可读文档；
- 不将权限、安全校验下放到渲染进程；
- 不做一次性大爆炸切换。

## 3. 目标仓库结构

```text
apps/
  desktop/                 # Electron main / preload / 更新 / 托盘 / 窗口
  server/                  # 本地守护服务与 Fastify 组合根
    src/
      app.ts               # 服务装配、插件、生命周期
      config/              # 环境、路径、迁移入口
      routes/              # HTTP / WS 边缘层，只做鉴权、校验、映射
      services/            # 领域服务：panes / tasks / github / gateway / knowledge / remote
      workers/             # 自动运行、同步、后台任务
  web/                     # React 渲染进程
    src/
      app/                 # 启动、路由、错误边界
      features/            # terminal / workspace / workbench / github / settings ...
      terminal/            # xterm、WebGL、回放、输入、粘贴的隔离运行时
      shared/              # UI 基础组件、hooks、格式化
packages/
  protocol/                # 路由/事件/错误码/请求响应 Zod schema、生成的 API 客户端
  persistence/             # JsonStore、Repository、迁移、Markdown 存储
  agent-adapters/          # 29 种 Agent 的启动、恢复、探测、状态与能力接口
  test-kit/                # 夹具、临时目录、PTY/服务器/浏览器测试工具
```

依赖方向固定：

```text
apps/web  -> packages/protocol
apps/server -> packages/protocol + packages/persistence + packages/agent-adapters
packages/* 不得反向 import apps/*
routes/* 不得直接 import fs / child_process / net
services/* 不得 import routes/*
```

新的边界用 ESLint 或架构脚本强制执行；旧路径保留到对应域切换完成。

## 4. 服务端重写边界

### 4.1 进程与装配

- `apps/desktop` 只负责窗口、托盘、更新、权限和 IPC；不 import 服务端内部业务模块。
- `apps/server` 作为独立守护进程启动，同时服务 Web、Electron 和 MCP 桥接。
- `apps/server/src/app.ts` 只做插件注册、依赖注入和优雅关闭；禁止继续长成新的巨型入口。

### 4.2 领域拆分

优先按“变更原因”拆分：

| 新模块 | 从现有代码迁出 |
|---|---|
| `pty/session`、`pty/replay-buffer`、`pty/screen-mirror`、`pty/status-tracker`、`pty/persistence` | `pane-manager.js` |
| `agents/registry` + `agent-adapters/*` | `catalog.js`、会话恢复分支、MCP 注入分支、状态来源分支 |
| `github/api-client`、`github/gh-cli`、`github/pagination`、`github/pr`、`github/issue`、`github/actions` | `github.js` |
| `git/changes`、`git/stash`、`git/merge`、`git/worktree` | `git-changes.js`、`worktrees.js`、`features/merge-desk.js` |
| `mcp/transport`、`mcp/tools/*`、`mcp/delegation` | `agent-mcp.js`、`agent-mcp-config.js`、委派相关模块 |
| `gateway/*` | `magpie.js`、`features/magpie-routes.js`、`newapi.js`、`ccs.js` |
| `knowledge/*`、`memory/*` | `capabilities/knowledge-base.js`、`memory-store.js`、`experience.js` |
| `tasks/*`、`automation/*`、`autonomy/*` | `task-board.js`、`automation*.js`、`autonomy/*` |

### 4.3 契约与安全

- 所有 REST 路由先在 `packages/protocol` 声明 method/path/输入/输出/错误码/鉴权级别，再由服务端和客户端共同消费；
- WS 保留现有回放/输入/状态事件，增加协议版本和 capabilities 协商；
- 保留现有安全基线：仅回环默认、Host/Origin 校验、CSP、`contextIsolation`、MCP 只读知识库、令牌分级、敏感信息脱敏、路径越界防护；
- 新接口 `/api/v1/*` 与旧 `/api/*` 并行一段时间，旧路径由兼容层代理，确认外部 MCP/CLI 兼容后再移除；
- 写操作统一进入审计事件，日志只记摘要和目标，不记内容与密钥。

### 4.4 持久化

- 继续支持 `settings.json`、工作区、任务、自动化、远程、工作台、知识库 Markdown 等现有文件；
- `packages/persistence` 提供：版本号、迁移链、校验、串行写、原子写、损坏隔离、备份、回滚；
- 为每个持久化文件建立旧版本样例和迁移测试；
- 不强制把全部状态替换成数据库；只有在性能或多进程一致性测量证明需要时，再单独立项评估 SQLite。

## 5. 前端重写边界

### 5.1 分层

- `terminal/` 是唯一允许直接创建 xterm、绑定 WebGL、处理 PTY 输入输出和回放的模块；
- `features/*` 只通过类型化 API/WS 客户端读写服务端状态；
- 页面级错误边界统一处理异常、显示可复制诊断信息并限频；
- 所有网络请求走生成的 API 客户端，禁止在组件中散落原生 `fetch`；
- 与终端强相关的布局、焦点、粘贴、快捷键保持命令式适配层，不强行组件化。

### 5.2 迁移顺序

1. 设置、语言、主题、通知与命令面板；
2. 工作台、知识库、记忆、任务看板、检查点；
3. Git、GitHub、Magpie/NewAPI/CCS、远程节点；
4. 会话历史、用量、自动化与自主运行面板；
5. 最后迁移终端窗格、布局和 WebGL/回放运行时。

每一步保留旧入口作为回退，完成行为矩阵对照后再删除旧实现。

### 5.3 样式与可访问性

- 以 `public/tokens.css` 的令牌为唯一颜色/字号/间距来源；
- 清理 `styles.css`、`redesign.css`、`visual-impact.css` 的跨页覆盖和重复选择器；
- 关键弹窗、工作台、任务、GitHub、终端工具栏纳入键盘焦点、aria 与 axe 检查；
- 英文/中文词条集中到类型化消息目录，不再在组件中散落运行时字符串表。

## 6. 分阶段路线

| 阶段 | 交付物 | 退出条件 |
|---|---|---|
| **R0 基线与护栏** | 行为矩阵、路由/WS/数据结构清单、旧数据夹具、性能基准、回滚与发布流程记录 | 现有测试、UI smoke、构建和用户数据样本全部归档；新架构验收标准冻结 |
| **R1 工程骨架** | npm workspaces、TypeScript 配置、`protocol`/`persistence` 包、Fastify 空壳、Vite 前端空壳、CI 构建 | 新工程可独立构建/测试；旧系统仍可发布；无用户可见行为变化 |
| **R2 协议与持久化** | 全量路由/WS schema、生成客户端、Repository 接口、JsonStore 迁移与回滚测试 | 契约测试覆盖全部路由与事件；旧文件读写往返不丢字段；旧 API/WS 兼容层通过 |
| **R3 服务端重写** | PTY/回放拆分、Agent 适配器注册表、MCP 桥接、Git/GitHub/任务/自动化/网关/知识库/远程领域实现 | 服务端行为矩阵通过；真实 PTY、断线恢复、并发写、审计、限流测试全部通过 |
| **R4 前端重写** | React/Vite 应用、终端运行时、各功能域、设计令牌、错误边界 | 关键路径 UI 测试、视觉基线、axe/对比度、键盘操作、Electron 打包验证通过 |
| **R5 切换与清理** | 默认入口切换到新实现、旧数据迁移、兼容层与自动更新验证、旧代码删除 | 旧实现删除前连续版本无回归；可回退旧版本；构建体积与启动性能不超标 |

重写期间保持旧应用可发布；R1–R4 的新实现并行开发。R5 才切换默认入口，避免用户长期失去可用版本。

## 7. 验收清单

### 功能对等

- [ ] 终端窗格：创建、分屏、拖动、最大化、关闭、重启、输入锁、粘贴、链接、搜索、回放、断线恢复、WebGL 降级
- [ ] Agent：29 种内置适配器、启动参数、会话恢复、状态识别、MCP 注入、用量与版本探测
- [ ] 工程：切换、文件树、搜索、编辑器、脚本运行、端口检测、工作区与 Worktree
- [ ] 任务与自动化：任务看板、依赖、修复任务、检查点、自动化规则、自主运行与人工决策
- [ ] Git/GitHub：变更、暂存、Stash、合并冲突、PR/Issue/Actions 分页与写操作
- [ ] 网关：Magpie、NewAPI、CCS 导入、Provider/Profile、模型策略
- [ ] 个人工作台：今日重点、跨日、任务、便笺、知识库、记忆、远程节点
- [ ] 协议：REST、WS、MCP 工具与只读范围、CLI/守护进程连接

### 测试与质量门禁

- [ ] 现有 922 项单元/集成测试按 1:1 映射；不得以重写为由删除断言
- [ ] 真实 PTY 集成测试、断线重连、并发写、迁移、打包后 UI smoke 全通过
- [ ] 每个协议路由/WS 事件有 schema、成功、鉴权失败和典型错误契约测试
- [ ] 关键 UI 路径有 Electron/Playwright 行为测试；axe 与对比度通过
- [ ] 所有新增/迁移文件 TypeScript 严格检查通过；协议包禁止 `any` 泄漏
- [ ] 单文件不超过 1,200 行（新文件目标 800 行）；`public/app.js` 最终删除
- [ ] 依赖方向门禁通过；路由层无直接文件/进程访问；循环依赖为 0
- [ ] `scripts/check.mjs` 等价门禁、架构门禁、构建门禁均通过

### 数据、安全与性能

- [ ] 使用 v0.1.35 真实数据夹具验证设置、工作区、任务、记忆、知识库、工作台、自动化和网关数据无损迁移
- [ ] 升级失败或新版本异常时可回退旧版本，原数据仍可读取
- [ ] 令牌分级、MCP 只读知识库、Host/Origin/CSP、路径校验、密钥脱敏、审计日志测试保持通过
- [ ] R0 记录冷启动、空闲内存、首屏可交互、PTY 回显延迟、回放吞吐、10k 文件搜索；重写后不得无解释退化超过 10%
- [ ] Windows 免安装包、安装包、自动更新、本机快捷方式验证通过；macOS/Linux CI 构建保持可用

## 8. 主要风险与对策

| 风险 | 对策 |
|---|---|
| 重写期间新旧行为漂移 | R0 冻结行为矩阵与夹具；按域切换；旧实现保留到对应验收通过 |
| node-pty/xterm/Electron 原生能力回归 | 保留 Electron 与 Node；PTY 运行时最后迁移；持续跑真实 PTY 与打包后 UI smoke |
| 测试迁移导致覆盖下降 | 旧测试套件作为对照，断言 1:1 迁移；测试改动单列并复核 |
| 用户数据损坏 | 迁移前备份、版本化迁移、旧数据夹具、回退包与双读验证 |
| 协议破坏 MCP/CLI 客户端 | `/api/v1` 与旧路径并存；WS 版本协商；兼容层在 R5 后再移除 |
| 范围蔓延 | 本阶段只做对等重写，不新增功能；新增功能另开需求 |

## 9. 开始 R1 前需要确认的决策

1. 是否采用 **React + Vite + TypeScript + Fastify** 作为目标栈；
2. 是否接受 **npm workspaces 单仓库**与“旧实现并行、按域切换”的路线；
3. 是否保持 **JSON/Markdown 文件存储**，不把数据库迁移纳入本轮重写；
4. 切换前必须支持的目标平台与发布渠道（建议 Windows 优先，保持 mac/Linux 构建可用）。

确认后从 R0 的行为矩阵、数据夹具和性能基线开始，不直接改运行代码。
