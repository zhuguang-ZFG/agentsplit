# AgentSplit 架构评审与目标架构设计

> 评审日期：2026-12-26
> 评审基线：`e16da58`（`feat(agent-tools): add probe_agents and call_agent for autonomous agent calls`）+ 当前工作区未提交改动（`src/agent-mcp*.js`、`src/git-changes.js`、`src/routes-git.js`、`src/task-board.js`、`README.md`、`tests/`）
> 评审范围：`src/`（72 个模块，约 3.99 万行）、`public/`（无构建前端，约 4.09 万行）、`electron/`、`bin/`、`manifests/`、`scripts/`、`tests/`（105 个测试文件）
> 方法：静态结构分析（模块规模、依赖、路由与状态分布、持久化与错误处理盘点）+ 对照 `README.md` 能力矩阵 + 既有代码/UI 评审结论复核

---

## 0. 结论摘要

AgentSplit 的产品完成度和工程纪律都明显高于同类早期项目：本地优先的安全模型、服务端 PTY + 序号回放、事件驱动长轮询、herdr 清单引擎、MCP 工具面、733 条测试，这些是真正的护城河。**问题不在"能不能做"，而在"继续加功能的边际成本"**：项目已经进入"功能线性增长、结构没有同步演进"的阶段。

| 维度 | 评分（5 分制） | 一句话判断 |
| --- | --- | --- |
| 产品功能完整度 | 4.5 | 分屏终端 + 29 种 Agent + GitHub/Git 工作流 + 任务调度 + 网关，几乎没有空白大块 |
| 运行时架构 | 3.5 | 服务端 PTY/回放/长轮询设计扎实；单进程内存态 + 文件持久化简单有效 |
| 模块化与边界 | 2.0 | `public/app.js` 2.16 万行、`src/server.js` 单函数 85 条路由、`github.js` 3.1k 行 |
| 可扩展性 | 2.5 | Agent 适配靠硬编码分支；第三方无法以插件方式接入 |
| 安全基线 | 4.0 | 回环 + token + Origin/Host + CSP + 沙箱齐全；缺分级令牌与审计 |
| 可观测性/可运维 | 2.5 | console 日志 + 两个日志文件，无结构化日志、无诊断包、无崩溃上报 |
| 测试与质量门禁 | 3.5 | 733 用例密度高；但集中在服务端集成，前端仅 CDP 冒烟、无类型检查 |
| **综合** | **3.2** | 方向正确，需在"继续加功能"之前完成一次结构收拢 |

**三句话结论：**

1. **架构评审**：核心运行模型（本地 Node 服务 + 回放缓冲 + 长轮询 + MCP 桥）是对的，应保留；需要收拢的是**三个单体**（前端 `app.js`、服务端请求处理器、若干领域大文件）和**一类缺失的基础设施**（统一 Store、协议契约、审计与诊断）。
2. **需要补充的功能**（当前完全没有）：自主目标编排（Goal → Plan → Run，§9）、Agent 能力增强层（工具配置 / 项目记忆 / 验证闭环 / 角色模型路由，§10）、审计日志与操作历史、分级令牌与 MCP 权限策略、崩溃恢复与一键诊断包、会话全文检索、任务 DAG 自动编排、通知中心持久化、冲突解决器、插件/适配器 SDK、国际化、远程能力增强、凭证保险箱。
3. **需要加强的功能**（已有但不够）：前端与路由结构、持久化一致性、测试金字塔、安全（令牌作用域/限流/审计）、Agent 识别（远程窗格与清单更新）、用量与预算（Embit 未计入、无预测）、Git/GitHub（无冲突解决、无 rebase/cherry-pick）、任务调度（不自动推进）、性能、可观测性、UI 令牌与可访问性、文档体系、发布工程。

---

## 1. 现状架构全景

### 1.1 进程与部署拓扑

```mermaid
flowchart TB
  subgraph Shell["Electron 桌面壳 (electron/main.js, 1770 行)"]
    M["主进程：窗口 / 托盘 / 自动更新 / 守护看门狗 / 剪贴板与目录 IPC"]
    P["preload.cjs：contextIsolation 沙箱桥"]
    R["渲染进程：无构建 ES Modules + xterm.js"]
    M --> P --> R
  end
  R <-->|"REST + WS (127.0.0.1:随机端口 + token)"| S
  M -->|"内置启动 / 看门狗拉起"| S
  subgraph Node["Node 服务 (src/, 约 3.99 万行)"]
    S["server.js 单 handler<br/>85 条 /api/* 路由 + WS 升级 + 静态资源"]
    PM["PaneManager (3718 行)<br/>PTY / 回放环 / headless 镜像 / 状态 / 恢复"]
    SV["领域服务<br/>github / git-changes / magpie / embit / task-board / checkpoints ..."]
    ST["20+ 个 JSON 文件<br/>~/.agentsplit/*.json"]
    S --> PM --> SV
    SV --> ST
  end
  PM <-->|"PTY"| A["Shell / 29 种 Agent CLI"]
  A <-->|"MCP stdio (agentsplit-mcp)"| MCP["agent-mcp.js (2692 行, 69 个工具)"]
  MCP -->|"REST"| S
  D["守护进程 bin/agentsplit-daemon.js"] -.->|"脱离窗口存活"| S
```

### 1.2 分层现状

| 层 | 载体 | 规模 | 评价 |
| --- | --- | --- | --- |
| 桌面壳 | `electron/main.js` + `preload.cjs` + `security.js` | 1,770 + 44 行 | 职责多但边界清楚，IPC 有可信来源校验 |
| HTTP/WS 接入 | `src/server.js` | 3,689 行 | 鉴权/Origin/Host 校验到位；路由是单个 `handler` 内的 85 条 `if` |
| 实时终端核心 | `src/pane-manager.js` | 3,718 行 | 回放环、背压、headless 镜像、状态防抖、多客户端 resize 所有权都在一个类里 |
| 领域逻辑 | `src/github.js`(3,128)、`embit.js`(1,872)、`magpie.js`(1,707)、`git-changes.js`(1,674)、`agent-management.js`(1,450)… | 约 45 个模块 | 纯函数居多、可测试性好；大文件承担了太多变更原因 |
| Agent 工具面 | `src/agent-mcp.js` + `agent-mcp-config.js` + `agent-probe.js` | 2,692 行 / 69 工具 | 工具表集中声明，但工具实现与 REST 桥接耦合 |
| 前端 | `public/app.js` + `public/src/*.js`(44 个) + 11 份 CSS | 21,642 + 9,813 行（styles.css） | 工具函数已拆出 44 个模块；页面编排、状态、DOM 仍集中在 `app.js` |
| 测试 | `tests/*.test.js` | 105 文件 / 约 733 用例 | 真实 PTY 集成测试是亮点；缺少前端单元与协议契约测试 |

### 1.3 关键数据流（值得保留的设计）

- **终端输出**：PTY → 回放环（256 KB / 2048 块）→ 16ms 合批 → WS `output`；`@xterm/headless` 镜像约 12ms 合并写入 → 状态规则判定；落后超过回放窗口时用 ANSI 屏幕快照恢复。这套设计经受住了多轮审查，是项目最扎实的部分。
- **状态等待**：`GET /api/panes/:id/wait` 与 `/api/state/wait` 事件驱动长轮询，只有状态相关字段变化才唤醒，避免轮询风暴。MCP 的 `delegate_prompt` / `wait_for_pane` 建立在其上。
- **Agent 识别**：进程树（穿透包装器）→ 标题 → 屏幕 → 手动；herdr 清单 23 份 / 152 条规则；"不猜测"原则（无命中显示兜底空闲）。
- **配置与恢复**：`<AGENTSPLIT_HOME>` 下 20+ 个 JSON；`panes.json` v2 + 锁文件 + 历史快照；损坏文件隔离。

---

## 2. 架构评审：问题清单

### 2.1 做得好的地方（保留，不要在重构中丢掉）

1. **本地优先的安全基线**：默认回环、非回环强制 token、REST 与 WS 均校验 Origin 与 Host、CSP、`contextIsolation + sandbox`、外部导航按完整 origin 拦截、静态资源白名单。
2. **回放与重连协议**：`seq` 去重、`attach` 前刷批、截断时屏幕快照、`serverId` 变化重建，边界考虑完整。
3. **不猜测的状态模型**：识别来源分级 + 600ms 防抖 + OSC 7501 自报 + 扩展通道，避免"假等待输入"。
4. **工程纪律**：原子写（54 处 `writeFileAtomic*`）、损坏文件隔离、串行写队列、乐观锁 `revision`、`409` 语义错误码、依赖审计 0 生产漏洞。
5. **测试密度与文档密度**：733 个用例覆盖真实 PTY 端到端；README 是罕见的完整能力说明书（这同时带来下文 A-11 的问题）。

### 2.2 问题清单

#### P0 — 结构性，直接抬高每次变更的成本

**A-1 渲染进程单体：`public/app.js` 21,642 行 / 395 个顶层函数 / 151 处 `fetch` 调用**

- 证据：`public/app.js` 行数 21,642；`grep -cE "^(async )?function "` = 395；`apiFetch|fetch(` = 151；模块级可变变量 20+（`socket`、`modalState`、`savePrefsTimer`、`githubNotificationsRequest`…）；全局 `state` 对象 + 30+ 个 `localStorage` 键；`window.onerror` / `unhandledrejection` 注册数为 **0**。
- 影响：每个 UI 功能（GitHub、任务看板、检查点、对比、设置、Embit、Magpie、远程终端）都改同一个文件；`state` 字段语义靠约定，跨功能读写难以追踪；任何未捕获异常直接让页面静默失效，没有兜底提示。
- 建议：见 §4.7 与 §6 S-01。不引入框架、不引入打包器，只做"按域拆分 + 显式 store + 错误边界"。

**A-2 服务端请求处理器单体：`src/server.js` 单 `handler` 内 85 条 `/api/*` 路由 `if` 链，三种注册方式并存**

- 证据：`handler` 定义于 `src/server.js:936`；`pathname === '/api/...'` 85 处；同时存在 `WORKBENCH_ROUTES` Map（`server.js:132`，8 条）、独立模块 `src/routes-git.js`（`handleGitApiRoute`，430 行）和内联 `if`。没有统一的路由表、参数校验 schema、方法校验（大量路由各自重复 `if (method !== ...) 405`）、统一错误映射。
- 影响：新增接口要改 3,689 行的文件并在 85 个分支里找到正确插入点；方法/参数/错误码风格靠复制粘贴保持一致；无法从一张表回答"系统到底暴露了哪些 API、各需要什么权限"。
- 建议：见 §4.4。先建路由表与 `route()` 注册，再分批把内联分支迁出，`/api/*` 行为保持不变。

**A-3 持久化没有统一 Store：20+ 个 JSON 各自 `readFile/writeFile`，无 schema 版本与迁移**

- 证据：`<AGENTSPLIT_HOME>` 下 20+ 个 JSON（`settings.json`、`panes.json`、`project-workspaces.json`、`task-board.json`、`project-budgets.json`、`webhook-outbox.json`、`agent-comparison.json`、`delegation-archive.json`、`snippets.json`、`templates.json`、`client-prefs.json`、`remote-workspaces.json`、`ccs-imports.json`…）；每个模块自行读写与校验；`panes.json` 有 v2 版本判断，其余多数没有版本字段；仍有 5 个文件使用直接 `writeFileSync`；损坏时各自实现"隔离/回退默认"。
- 影响：跨文件一致性（任务、预算、调度回执、对比归档）没有事务边界；字段演进只能靠"读到旧值就补默认"散落在各处；无法一次性回答"哪些文件在什么版本、升级时怎么迁移"。
- 建议：见 §4.5。引入 `createJsonStore`，统一版本字段、迁移链、校验、原子写、损坏隔离、写队列；已有文件通过 `version` 字段识别，旧文件走迁移。

#### P1 — 领域边界与契约缺失

**A-4 领域大文件承担多个变更原因**

- 证据：`pane-manager.js` 3,718 行（PTY 生命周期 + 回放环 + headless 镜像 + 身份/状态跟踪 + 输入锁 + resize 所有权 + 持久化恢复 + 远程规格 + 资源采集）；`github.js` 3,128 行（地址解析 + 克隆 + `gh` 调用 + GraphQL/REST 游标分页 + 30 秒缓存 + PR/Issue/Actions 写操作 + 通知 + 凭据清洗）；`agent-mcp.js` 2,692 行（工具声明 + JSON-RPC + REST 桥接 + 重试策略 + 委派占用）；`embit.js` 1,872 行。
- 影响：一个文件多个变更原因 → 合并冲突与回归面扩大；单测只能整模块加载；新人无法判断"改 X 该动哪里"。
- 建议：按"变更原因"切分（见 §4.3）：`pane-manager` 拆出 `pane-replay`、`pane-status`、`pane-persist`；`github` 拆出 `github-api`（GraphQL/REST 客户端 + 分页 + 缓存）、`github-repo`（克隆/发现）、`github-pr`、`github-issue`、`github-notify`；`agent-mcp` 拆出 `mcp-tools/*`（按域分组）与 `mcp-transport`。

**A-5 协议契约没有单一定义源，也没有版本**

- 证据：REST 响应形状、WS 事件（`hello/sync/presence/replay/output/pane/pane-removed/pane-reset/clipboard-*/error/input-rejected`）只写在 `README.md` 的表格与段落里；服务端与前端各自手写字段名；无 `/api/v1` 前缀或 `apiVersion` 握手；WS 无 `protocolVersion` 字段。
- 影响：前端/服务端/MCP/守护版本可能不一致（自动更新中途、浏览器缓存旧模块、MCP 脚本旧版本），只能靠"旧字段兼容"口口相传；README 与实现的漂移只能靠人发现。
- 建议：见 §4.6。新增 `src/protocol.js` 作为唯一事实源（REST 路径常量、WS 事件名、错误码、关键字段 JSDoc typedef），前后端共同 import；WS `hello` 增加 `protocolVersion`；REST 新增 `/api/v1/*` 别名（旧路径保留并标记 deprecated），配契约测试。

**A-6 扩展机制封闭：新增 Agent 适配必须改代码**

- 证据：29 个内置 Agent 定义在 `src/catalog.js`（727 行）；启动参数、会话恢复、MCP 注入、状态来源在 `shell.js` / `pane-manager.js` / `agent-mcp-config.js` / `agent-sessions.js` 中以 `adapterId` 条件分支实现；用户只能通过 `agents.json` 增加"识别身份"级别的条目，无法自定义启动参数注入、会话恢复、状态规则来源。
- 影响：每接入一个新 Agent（社区每月都有新 CLI）都要发版；`agents.json` 的表达力与内置能力不对等。
- 建议：见 §4.8。抽 `AgentAdapter` 注册表，内置适配器改为注册项；`agents.json` 支持 `launch.args`、`resume`、`statusSource`、`mcpInjection` 字段。

**A-7 单 token 全权 + 零审计**

- 证据：`authorized()` 仅比较 `Bearer` 与唯一 token（`server.js:823`）；WS 子协议同理；全仓 `audit` 关键词 0 命中；MCP 工具与 UI 共用同一 token；`AGENTSPLIT_TOKEN` 可由环境变量注入给任何子进程。
- 影响：任何能读到 `daemon.json` / `web-session.json` / 环境变量的本机进程都获得全部能力（写文件、执行脚本、git push、恢复检查点）；Agent 通过 MCP 发起的写操作与用户点击无法区分，事后无法追溯。
- 建议：见 §4.9。令牌分级（`ui` 全权 / `mcp` 可写 / `mcp:read` 只读）、按工程 scope、写操作审计事件、危险工具速率限制与二次确认策略。注意保持默认行为对现有用户零破坏（默认仍签发 `ui` 令牌，MCP 沿用现有 token 直到用户显式开启分级）。

**A-8 前端无类型护栏，样式系统多代叠加**

- 证据：无 `tsconfig.json` / `jsconfig.json`，仅 ESLint；`public/styles.css` 9,813 行 + `theme-dark.css`（既有 UI 评审记录 1,222 行 / 301 条组件覆盖、392/1230 个顶层选择器重复、令牌在第 9,629 行才定义、19 处 `!important`）。
- 影响：字段拼写错误只能运行期发现；样式改一处坏三处，主题一致性差（UI 评审 F-01/F-02/F-03/F-05）。
- 建议：加 `jsconfig.json` + `checkJs`（`tsc --noEmit` 作为可选门禁，不改变"无构建"运行方式），先覆盖 `public/src/*.js` 与 `src/protocol.js`；样式收拢合并到 UI 评审的修复计划。

**A-9 测试结构失衡**

- 证据：105 个测试文件 / 约 733 个 `test(`；绝大多数是服务端模块级与真实 PTY 集成测试；前端测试靠 `scripts/ui-smoke.mjs`（Electron/CDP 冒烟）与截图基线；没有"路由表 ↔ 实现"覆盖率测试、没有 WS 协议契约测试、没有前端纯函数之外的组件行为测试、没有性能基准。
- 影响：服务端回归抓得住，前端交互回归主要靠人工与截图；协议漂移无自动门禁。
- 建议：见 §4.11。补三类测试：契约测试（每个路由有方法/鉴权/错误码断言）、前端模块单测（`public/src/*.js` 已具备纯函数条件）、关键路径性能基准（首屏、大工程搜索、12 窗格输出吞吐）。

#### P2 — 可运维性与文档

**A-10 日志非结构化**

- 证据：`logger.warn/error` 与 `console.*` 混用（`server.js` 19 处 logger 调用）；`daemon.log` / `magpie.log` 为纯文本；无日志级别开关、无请求 ID、无慢请求记录、无轮转（仅 Magpie 日志有 1 MB 轮转）。
- 建议：`src/logger.js` 统一结构化行日志（JSON Lines + 文本双写）、级别、轮转、请求 ID；诊断包聚合。

**A-11 文档单体**

- 证据：`README.md` 754 行 / 147 KB，同时承担产品介绍、用户手册、REST 参考、配置参考、测试清单、已知限制六种角色。
- 建议：拆 `docs/guide/`（快速上手、终端、Agent、GitHub、工作台）、`docs/reference/`（REST、WS、配置、MCP 工具）、`docs/architecture/`（本文）；README 收敛为 1 页概览 + 链接。

**A-12 安全边界依赖"本机即信任"**

- 证据：`README` 明确"终端与 `/api/fs/list` 具备同等本机权限"；`/api/files/open`、`/api/git/*`、`run_script` 等写操作只要持 token 即可执行；MCP 的 `write_file` 已限制在工程根内（`normalizeProjectFile`），但 `run_script`、`git_push`、`restore_checkpoint` 无二次确认或速率限制。
- 建议：审计 + 令牌分级（A-7）之外，对 MCP 写工具加"每工程每分钟配额"与可选"危险操作需 UI 确认"开关（默认关，保持现有自动化体验）。

---

## 3. 评审结论：该动什么、不该动什么

| 决策 | 内容 |
| --- | --- |
| **保留** | 单进程 Node 服务 + 文件持久化；PTY/回放/长轮询模型；无构建前端；Electron 薄壳；MCP stdio 桥；herdr 清单引擎；安全基线 |
| **收拢** | 前端 `app.js` → 按域模块 + store + 错误边界；服务端 85 条 `if` → 路由表；持久化 → `JsonStore`；协议 → `protocol.js` |
| **补建** | 审计日志、诊断包、分级令牌、Agent Adapter Registry、i18n 骨架 |
| **不做** | 不引入前端框架/打包器（保持"改完刷新即生效"的贡献体验）；不做数据库（JSON + 原子写足够，避免部署复杂度）；不做大爆炸重写（按 Phase 渐进，每步可独立发布与回滚） |

---

## 4. 目标架构设计

### 4.1 设计原则

1. **边界优先于抽象**：先按"变更原因"划清模块边界与依赖方向，不追求设计模式。
2. **契约先行**：任何跨进程/跨模块的数据形状，先有唯一事实源（`protocol.js` / JSDoc typedef），再有实现。
3. **渐进演进**：每一步都能独立合并、独立发布、独立回滚；旧路径保留并标 deprecated。
4. **默认零破坏**：安全增强（分级令牌、审计）默认不改变现有用户体验与 MCP 自动化流程。
5. **可验证**：结构目标写成可度量的门禁（行数预算、路由表覆盖率、契约测试数）。

### 4.2 目标分层

```mermaid
flowchart TB
  subgraph Access["接入层（不变）"]
    E["Electron 壳"]; W["Web 浏览器"]; M["agentsplit-mcp / CLI"]; D["守护进程"]
  end
  subgraph Edge["协议层（新增收拢）"]
    RT["src/routes/*<br/>统一路由表 + 中间件（鉴权/Origin/方法/校验/错误映射）"]
    WS["src/ws/*<br/>事件契约 + 版本协商 + 连接/订阅管理"]
    PR["src/protocol.js<br/>路径/事件/错误码/typedef 唯一事实源"]
  end
  subgraph App["应用服务层（按域）"]
    PS["panes"]; WSVC["workspace"]; GS["git / github"]; AS["agents"]; TS["tasks"]; SS["sessions / usage"]; MS["settings / gateway"]
  end
  subgraph Domain["领域与基础设施"]
    PM["PTY / 回放 / 状态"]; ST["JsonStore<br/>版本+迁移+原子写+隔离"]; EX["exec / fs / net"]; LOG["logger / audit / diag"]; EV["EventBus"]
  end
  Access --> Edge --> App --> Domain
```

依赖规则（用 ESLint `no-restricted-imports` 或脚本门禁固化）：

- `routes/*` 只能依赖 `services/*` 与 `protocol.js`，禁止直接 `fs`/`child_process`。
- `services/*` 只能依赖领域模块与 `store/*`，禁止 import `routes/*`。
- `public/src/features/*` 只能通过 `core/api.js` / `core/socket.js` 访问服务端，禁止直接 `fetch`。
- `electron/` 不 import `src/` 内部实现，只通过子进程与 REST 交互。

### 4.3 目标目录与行数预算

```
src/
  protocol.js                  # 新增：REST 路径、WS 事件、错误码、JSDoc typedef（< 400 行）
  logger.js                    # 新增：结构化日志 + 轮转 + 请求 ID（< 250 行）
  audit.js                     # 新增：审计事件写入/查询（< 250 行）
  store/
    json-store.js              # 新增：createJsonStore（< 300 行）
    migrations/                # 新增：各文件版本迁移函数
  routes/
    index.js                   # 新增：路由表 + 分发 + 统一错误映射
    panes.js  workspace.js  git.js  github.js  settings.js  workbench.js  remote.js  gateway.js
  services/
    pane-service.js  github-service.js  git-service.js  task-service.js  usage-service.js  gateway-service.js
  panes/
    pty-session.js  replay-buffer.js  screen-mirror.js  status-tracker.js  persistence.js  resources.js
  github/
    repo.js  api-client.js  pr.js  issue.js  actions.js  notify.js  remote-url.js
  agents/
    registry.js  adapters/{claude,codex,opencode,pi,omp,embit,...}.js
  agent-mcp/
    transport.js  tools/{panes,tasks,git,project,sessions,workspace}.js
  （其余现有模块保持原路径，逐步迁移）
public/src/
  core/{api.js,socket.js,store.js,bus.js,dom.js,error-boundary.js}
  features/{terminal,layout,workspace,workbench,github,git,settings,palette,notifications,search,remote}/
    index.js  controller.js  view.js  state.js
```

行数预算（软门禁，ESLint 规则或 CI 脚本检查）：单文件 ≤ 1,200 行；单函数 ≤ 120 行；`public/app.js` 作为遗留入口只减不增（Phase 2 结束后 ≤ 1,500 行，仅保留启动与装配）。

### 4.4 服务端：统一路由表 + 中间件 + 错误模型

**路由表**

```js
// src/routes/index.js
import { ROUTES } from '../protocol.js';
import * as panes from './panes.js';
import * as git from './git.js';

/**
 * @typedef {Object} RouteDef
 * @property {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'} method
 * @property {string} path            // '/api/panes/:id/input'
 * @property {'ui'|'mcp'|'read'} auth // 最低权限（见 §4.9）
 * @property {boolean} mutating       // 是否写入类（触发审计/缓存失效）
 * @property {(ctx: import('../protocol.js').RouteContext) => Promise<unknown>} handler
 */
export const routes = [
  { method: 'GET',  path: ROUTES.state,       auth: 'read', mutating: false, handler: panes.getState },
  { method: 'POST', path: ROUTES.panes,       auth: 'ui',   mutating: true,  handler: panes.create },
  { method: 'POST', path: ROUTES.paneInput,   auth: 'ui',   mutating: true,  handler: panes.input },
  { method: 'GET',  path: ROUTES.gitChanges,  auth: 'read', mutating: false, handler: git.changes },
  // ...
];

export function matchRoute(method, pathname) {
  for (const route of routes) {
    const params = matchPath(route.path, pathname);
    if (params && route.method === method) return { route, params };
  }
  return null;
}
```

分发器只做五件事：同源/Host 校验 → 鉴权（按 `auth` 级别）→ 方法匹配（405 + `Allow`）→ 调用 handler → 统一捕获异常映射 `{ status, code, message }`。请求体校验用轻量手写 `validate(body, schema)`（不引依赖），错误码集中定义在 `protocol.js` 的 `ERROR_CODES`。

**统一响应与错误模型**（新接口 `/api/v1/*`；旧 `/api/*` 保持现有 `{ error, code }` 形状，由适配器转换）：

```json
{ "ok": true, "data": { } }
{ "ok": false, "error": { "code": "MAX_PANES", "message": "每个工程最多 6 个窗格", "details": { "limit": 6 } } }
```

**迁移方式**：`matchRoute` 未命中时回落到现有 `handler` 的内联 `if` 链（或 `routes-git.js` / `WORKBENCH_ROUTES`），因此可以逐条迁移、逐条加契约测试，直到内联链清空后删除回落分支。

### 4.5 持久化：`JsonStore` 抽象

```js
// src/store/json-store.js
/**
 * @template T
 * @param {Object} spec
 * @param {string} spec.file                 // 绝对路径
 * @param {number} spec.version              // 当前 schema 版本
 * @param {() => T} spec.defaults
 * @param {Record<number, (data:any)=>any>} [spec.migrations] // 版本 n -> n+1
 * @param {(data:any) => T} spec.validate    // 归一化 + 丢弃非法条目
 * @param {number} [spec.maxBytes]
 */
export function createJsonStore(spec) {
  // 读：文件缺失 -> defaults；JSON 损坏或校验失败 -> 隔离为 <file>.corrupt-<ts> 并回退 defaults；
  //     data.version < spec.version -> 顺序执行 migrations 后原子写回；
  // 写：串行队列 + 临时文件 + rename + 权限保留；写失败回滚内存快照并抛出可映射错误码。
  return { read, update, write, reset, file };
}
```

落地顺序：先迁 `settings.json`、`project-workspaces.json`、`task-board.json`、`project-budgets.json`、`webhook-outbox.json`（有跨模块一致性需求），再迁其余；每个文件补一个迁移测试（旧版本样例 → 新版本）。

`panes.json` 保留现有锁文件与 v2 语义，但改为通过 `JsonStore` 的 `read/write` 接口访问，不再自己拼 `writeFileSync`。

### 4.6 实时协议：契约与版本协商

- `src/protocol.js` 导出 `WS_PROTOCOL_VERSION = 2`、`SERVER_EVENTS`、`CLIENT_EVENTS`、`ERROR_CODES`、`ROUTES`；前后端共同 import（`public/src/core/protocol.js` 可 re-export 或由服务端在 `/src/protocol.js` 直接提供同一文件）。
- `hello` 帧增加 `protocolVersion` 与 `capabilities: string[]`；客户端连接时若主版本不兼容，提示"服务端已更新，请刷新页面"而不是静默错位。
- 每个事件在 `protocol.js` 中用 JSDoc `@typedef` 描述 payload，并生成 `docs/reference/ws.md`（脚本从 typedef 生成表格，避免 README 手写漂移）。
- 契约测试：`tests/protocol-contract.test.js` 断言"路由表中每条路由都有方法/鉴权/错误码用例""每个 `SERVER_EVENTS` 键在 WS 测试中被发出过"。

### 4.7 前端：按域拆分 + 显式状态 + 错误边界

**拆分原则**：`app.js` 只保留启动装配（初始化 token、创建 store、注册 features、挂载错误边界）。每个 feature 暴露统一形状：

```js
// public/src/features/github/controller.js
export function createGithubFeature({ api, store, bus, dom }) {
  return {
    init() {},            // 订阅 store / bus，绑定 DOM 事件
    async refresh() {},   // 拉取数据并写入 store
    destroy() {},         // 清理定时器与监听
  };
}
```

**状态管理**（< 120 行，无依赖）：

```js
// public/src/core/store.js
export function createStore(initial) {
  let state = initial; const subs = new Set();
  return {
    get: () => state,
    set(patch) { state = typeof patch === 'function' ? patch(state) : { ...state, ...patch }; subs.forEach((fn) => fn(state)); },
    select(selector, fn) { /* 仅当选择结果变化时回调，避免全量重渲染 */ },
  };
}
```

**错误边界**：`core/error-boundary.js` 统一监听 `window.onerror` / `unhandledrejection`，做三件事：Toast 提示（含"复制诊断信息"）、去重限频、写入内存环形缓冲供诊断包读取；feature 级 `try/catch` 只用于"局部失败不拖垮整页"。

**迁移顺序**（按耦合度从低到高）：palette → notifications → settings → search → github → git → workbench（任务/检查点/对比/用量）→ remote → terminal/layout（最后，风险最高，需保持 xterm 生命周期不变）。每个 feature 迁出时同步补该域的纯函数单测。

**样式**：与既有 UI 评审的修复合并执行——令牌唯一事实源（`tokens.css` 置顶）、删除 `theme-dark.css` 的组件级覆盖改为令牌驱动、统一字号/圆角/层级标尺。

### 4.8 Agent 适配层：Adapter Registry

```js
// src/agents/registry.js
/**
 * @typedef {Object} AgentAdapter
 * @property {string} id
 * @property {string} name
 * @property {string[]} commands
 * @property {string[]} [aliases]
 * @property {(ctx: LaunchContext) => LaunchSpec} buildLaunch   // 启动参数、MCP 注入、会话注入
 * @property {(ctx: ProbeContext) => Promise<SessionRef|null>} [detectSession]
 * @property {{ kind: 'manifest'|'extension'|'program-status'|'none', id?: string }} statusSource
 * @property {{ resumable?: boolean, usage?: boolean, remote?: boolean, delegatable?: boolean }} capabilities
 * @property {(ctx: UiContext) => Promise<UiModel>} [describe]  // 启动器状态面板
 */
export function registerAdapter(adapter) { /* 内置 + agents.json 自定义，id 相同覆盖 */ }
```

- 内置 29 个适配器改为 `src/agents/adapters/*.js` 注册项；`catalog.js` 只负责扫描可执行文件与提供展示元数据。
- `agents.json` 扩展字段：`launch.args`（数组/模板变量 `{{cwd}} {{sessionId}}`）、`resume`（`{ flag, sessionArg }`）、`statusSource`、`mcpInjection`（`mcp|cli-hint|none`）。用户自定义 Agent 可获得与内置对等的启动/恢复/状态能力。
- `agent-probe.js` 的 `probe_agents` 输出直接由适配器 `capabilities` 生成，消除两处维护。

### 4.9 安全设计：分级令牌 + 审计 + 写策略

**令牌分级**（保持向后兼容）：

| 令牌 | 签发对象 | 权限 | 说明 |
| --- | --- | --- | --- |
| `ui` | 桌面壳 / Web 会话 | 全部 `/api/*` | 默认行为不变；写入 `web-session.json` 时标注 `scope: "ui"` |
| `mcp` | `agentsplit-mcp` 子进程（由启动期注入） | 读 + 白名单写工具 | 默认仍使用现有 token；设置 `AGENTSPLIT_MCP_SCOPED_TOKEN=1` 后签发独立令牌 |
| `mcp:read` | 只读探测（`status`、`list_*`、`read_*`） | 仅 GET 与只读 MCP 工具 | 供第三方集成/看板使用 |

- 路由表 `auth` 字段声明最低级别；鉴权中间件比较令牌等级，不足返回 `403 INSUFFICIENT_SCOPE`（不泄露细节）。
- 令牌文件 `0600` 权限（Windows 用 ACL 尽力而为）；`/healthz` 保持公开。

**审计日志** `~/.agentsplit/audit.jsonl`（JSON Lines，单文件 5 MB 轮转，保留 3 份）：

```json
{"ts":"2026-12-26T08:00:00.000Z","actor":"mcp","tool":"dispatch_tasks","project":"D:/proj","target":"p-3","result":"ok","summary":"send=true items=2","reqId":"r-7f3a"}
```

- 记录范围：所有 `mutating: true` 路由与 MCP 写工具（`send_input`、`delegate_prompt`、`dispatch_tasks(send)`、`write_file`、`run_script`、`git_push`、`git_merge`、`restore_checkpoint`、`run_workbuddy`/`run_zcode`），字段只记摘要不记内容/密钥。
- 查询：`GET /api/audit?since=&project=&actor=&limit=`（`ui` 令牌）；UI 在设置中心"操作历史"展示最近 200 条；MCP 只读工具 `audit_log` 可选。

**MCP 写策略**（默认不阻断现有流程）：每工程每分钟写工具配额（默认 120 次，可配）；超限返回 `429 WRITE_RATE_LIMITED`；`AGENTSPLIT_MCP_REQUIRE_CONFIRM=1` 时危险工具（`run_script`、`restore_checkpoint`、`git_push`）改为返回 `202 PENDING_CONFIRMATION` 并在 UI 弹出确认，由用户在 60 秒内批准后执行。

### 4.10 可观测性：结构化日志 + 诊断包

- `src/logger.js`：级别（`error/warn/info/debug`，`AGENTSPLIT_LOG_LEVEL`）、JSON Lines 写 `<AGENTSPLIT_HOME>/logs/agentsplit.log`（5 MB × 3 轮转）+ 控制台人类可读格式；每请求生成 `reqId`，响应头 `X-Request-Id`；慢请求（> 1s）记 `warn`。
- 诊断包 `POST /api/diagnostics/bundle`：打包版本、平台、`settings`（脱敏）、`panes` 元数据（不含输出正文）、最近 500 行日志、`audit.jsonl` 尾部、`processScan` 健康、Magpie 状态、MCP 探测结果 → 单个 zip/JSON 下载；所有密钥/token/URL 查询串脱敏后写入。UI 入口：设置中心"帮助 → 导出诊断包"。

### 4.11 测试策略与门禁

| 层 | 现状 | 目标 |
| --- | --- | --- |
| 单元（纯函数） | 有，覆盖服务端模块 | 保持；新增 `public/src/*` 纯函数测试（node:test 直接 import ESM） |
| 契约 | 无 | 路由表覆盖率 100%（每条路由至少：成功 + 401 + 405 + 典型 4xx）；WS 事件契约；`protocol.js` 导出与 README 生成文档一致 |
| 集成（真实 PTY） | 强项，733 用例 | 保持；新增"迁移测试"（每个 JsonStore 旧版本样例） |
| UI 行为 | CDP 冒烟 | 增加 5–8 条关键路径（启动 Agent、分屏、Git 提交、任务派发、PR 评论、设置保存） |
| 性能基准 | 无 | `scripts/bench.mjs`：首屏可交互、10k 文件搜索、12 窗格 1MB 输出吞吐；回归 > 20% 失败 |

门禁：`npm run check`（ESLint + 语法 + 单测）→ 新增 `npm run check:arch`（行数预算 + 依赖方向 + 路由表覆盖率）。

### 4.12 迁移路线图

| 阶段 | 周期 | 范围 | 验收 | 回滚 |
| --- | --- | --- | --- | --- |
| **Phase 0 护栏** | 1 周 | 加 `protocol.js` 骨架、行数预算脚本、`check:arch`、错误边界与全局错误 Toast；冻结 `app.js` 增长（新代码只能进 `public/src/features/*`） | CI 通过；`app.js` 行数不再增加 | 纯新增，无行为变化 |
| **Phase 1 服务端收拢** | 2–3 周 | 路由表 + 分发器 + 回落；迁移 panes / settings / projects / github 路由；`JsonStore` 落地并迁 5 个核心文件；契约测试 | 路由表覆盖 ≥ 60%；`server.js` ≤ 2,500 行；旧接口 0 行为变化 | 回落分支保留；Store 可逐文件回退 |
| **Phase 2 前端拆分** | 3–4 周 | 按 §4.7 顺序拆 8 个 feature；core store/bus/error-boundary；样式令牌收拢（与 UI 评审合并） | `app.js` ≤ 1,500 行；每 feature 有单测；axe 0 违规、视觉基线通过 | feature 可单独回退为旧函数调用 |
| **Phase 3 能力建设** | 持续 | Adapter Registry、审计 + 分级令牌、结构化日志 + 诊断包、i18n 骨架、插件 SDK | 见 §5/§6 各项验收 | 每项带开关（env/设置项） |

### 4.13 风险与对策

| 风险 | 对策 |
| --- | --- |
| 拆分过程中引入行为回归 | 每步先补该域契约/单测再动代码；保留回落分支；按 feature 发布 |
| 前端拆分导致 xterm 生命周期错乱 | terminal/layout 放最后；拆分前后用同一套 CDP 冒烟 + 截图基线对比 |
| `JsonStore` 迁移损坏用户数据 | 迁移前自动备份 `<file>.bak`；迁移失败隔离原文件并回退默认；迁移测试用真实旧样例 |
| 分级令牌破坏现有 MCP 自动化 | 默认关闭（`AGENTSPLIT_MCP_SCOPED_TOKEN` 未设时沿用现行为）；设置项可回退 |
| 审计日志含敏感信息 | 只记摘要与目标 ID；统一走脱敏函数；单测断言不含 token/Key/文件内容 |
| 范围蔓延 | 每个 Phase 有明确"不做"清单；结构改动与功能新增不在同一 PR |

---

## 5. 功能补全清单（需要补充的能力）

优先级：**P0** = 影响安全/可追溯/数据完整性，或决定"能否自主完成任务"，建议 1 个季度内做；**P1** = 显著提升产品竞争力；**P2** = 锦上添花。规模：S（≤ 1 周）/ M（2–3 周）/ L（1 个月+）/ XL（1–2 个月，需分阶段交付）。

| 编号 | 功能 | 解决什么 | 设计要点 | 规模 | 优先级 |
| --- | --- | --- | --- | --- | --- |
| F-17 | **自主目标编排（Goal → Plan → Run）** | 现状是"人拆任务、人派发、人判定完成"；缺计划器、执行引擎、验证与升级协议，Agent 只能在单步内自主 | 目标 → 规划器产出 DAG 计划 → 自动校验/批准 → 调度器自动派发（Worktree/预算/空闲 Agent）→ 结构化回报 + 自动验证 → 修复循环/重规划 → 集成；人工只出现在计划审批、异常升级、合并门（详见 §9） | XL | P0 |
| F-18 | **Agent 能力增强层（Capability Layer）** | 已接上环境与同伴，但工具全量暴露（≈2.5 万 token 声明）、无项目记忆、无写后验证、无角色模型路由；仅 4 个适配器自动注入 | 能力配置（按角色裁剪工具）+ 项目记忆 `remember/recall` + 上下文引擎（repo map / handoff / 会话回忆）+ `apply_patch`/`verify`/`get_diagnostics` + 角色模型路由与跨家族评审 + 注入覆盖（详见 §10） | L | P0 |
| F-01 | **审计日志与操作历史** | 无法追溯"谁/哪个 Agent 何时执行了写操作" | `audit.jsonl` + 所有 mutating 路由与 MCP 写工具打点 + 设置中心"操作历史"页 + `GET /api/audit` | M | P0 |
| F-02 | **分级令牌与 MCP 权限策略** | 单 token 全权；MCP 与 UI 不可区分 | `ui/mcp/mcp:read` 三级 + 路由 `auth` 字段 + 可选危险工具确认 + 写配额 | M | P0 |
| F-03 | **崩溃恢复与一键诊断包** | 出问题只能靠用户口述；前端异常静默 | 全局错误边界 + 环形错误缓冲 + 诊断包导出（脱敏）+ 启动崩溃计数与安全模式（禁用扩展/自动重启） | M | P0 |
| F-04 | **多根工作区（Workspace）** | 当前只能有一个"当前工程"；前端+后端+文档多仓库协作要来回切 | 工作区 = 命名 + 多个工程根 + 布局/窗格归属；侧栏工程分组；`workspace.json`；任务/搜索/Git 按根路由 | L | P1 |
| F-05 | **会话与输出全文检索/归档** | 有会话历史与用量，但无法跨会话搜"上次那个报错怎么修的" | 索引本机会话（Claude/Codex/OpenCode/Pi/OMP）+ 窗格输出归档；按工程/时间/Agent/关键词检索；结果可跳转原会话或上下文桥 | L | P1 |
| F-06 | **任务 DAG 自动编排** | 任务依赖已有，但"前置完成不自动开工"；无重试/超时 | 任务增加 `autoStart`、`retryPolicy`、`timeoutMs`、`onFailure`；调度器事件驱动推进；DAG 视图；预算护栏沿用 | L | P1 |
| F-07 | **通知中心持久化与规则引擎** | 待处理记录仅窗口内 80 条；Webhook 只出不进 | 持久化 attention 事件（`attention-log.jsonl`）；规则（按 Agent/工程/关键字/状态路由到系统通知/Webhook/静音）；未读/已处理跨重启保留 | M | P1 |
| F-08 | **Git 冲突解决器** | merge 冲突只能 abort；rebase/cherry-pick 无入口 | 三方合并编辑器（ ours/theirs/both + 逐块选择）、冲突文件列表、`git rebase --continue`/`cherry-pick`、冲突解决后自动跑检查 | L | P1 |
| F-09 | **Agent 适配器 SDK 与清单在线更新** | 新 Agent 要发版；herdr 清单随 Agent 版本漂移 | Adapter Registry（§4.8）+ `agents.json` 扩展字段 + 清单仓库拉取/校验/一键更新（`~/.agentsplit/manifests/`）+ 清单贡献模板 | M | P1 |
| F-10 | **国际化（i18n）与英文界面** | 硬编码中文，开源项目海外用户无法用 | 轻量 `t(key, vars)` + `locales/zh-CN.json`、`en-US.json`；先抽主界面与错误码，再抽工作台；文档双语 | L | P1 |
| F-11 | **远程能力增强** | SSH 仅交互 Shell：无端口转发、无远程文件树/搜索、远程窗格内 Agent 不被识别 | 端口转发规则管理（`-L/-R/-D`）；SFTP/远端文件浏览与搜索（经 `ssh` 执行远端 `rg`/`ls`）；远端 Agent 识别（远端 `ps` 采样或 OSC 7501 经 SSH 透传） | L | P1 |
| F-12 | **凭证保险箱** | API Key 散落 settings / providers / CCS / Embit；仅 Embit 用 DPAPI | 统一 `secret-store`：OS keychain（Windows DPAPI / macOS Keychain / Linux libsecret）+ 加密文件回退；Provider/Webhook/SSH 口令迁移；导出永不包含 | M | P1 |
| F-13 | **标准录制导出（asciinema cast）** | 现有回放 HTML 不可跨工具复用 | 服务端按 `asciinema v2` 格式记录 PTY 输出（时间戳 + 数据帧），窗格菜单导出 `.cast`；可选自动录制最近 N 分钟 | S | P2 |
| F-14 | **定时/事件触发自动化** | Webhook 只出不进；无法"每天 9 点跑一次检查" | 自动化规则：cron 表达式 + 事件（任务完成/PR 更新/文件变更）；动作 = 创建任务/派发/运行脚本/发通知；与预算护栏和审计联动 | L | P2 |
| F-15 | **多窗口 / 弹出独立工作区** | 桌面端单窗口；多显示器只能移动同一窗口 | 第二窗口连接同一服务，独立布局与当前工程；窗口间共享 pane 列表与 presence | M | P2 |
| F-16 | **团队配置与模板共享** | 布局模板/协作模板/Provider 配置只能本机导出文件 | 可选的 Git 仓库/Gist 同步（用户自带远端），模板市场（社区贡献清单，带 schema 校验与签名） | M | P2 |

**重点说明**

- **F-17 自主目标编排**是用户诉求"减少人类干预"的直接答案，也是本清单里唯一需要新增一层架构的功能：不是再造一个调度器，而是在现有任务看板/Worktree/预算/审阅闭环之上加一个 **Goal → Plan → Run 的编排层**（§9）。它依赖 F-01 审计（谁批准了什么、引擎做了什么）与 F-02 分级令牌（引擎以 `orchestrator` 身份执行），所以三者应同批推进；MVP 只需"规划器 + 自动开工 + 验证 + 升级"，不必一次做到全自动合并。
- **F-01 审计日志**是投入产出比最高的一项：它是 F-02 分级令牌、F-06 自动编排、F-14 事件触发的前提，也是多 Agent 自动执行场景下用户敢于"放手"的信任基础。现有 `mutating` 语义在 README 里已明确（哪些工具会真实写入），把它变成结构化事实即可。
- **F-04 多根工作区**直击当前最高频的使用摩擦：真实项目常常是"前端仓库 + 后端仓库 + 基础设施仓库"并行，现在靠切换当前工程 + 窗格保活勉强可用，但布局、任务、搜索、Git 归属都按单工程建模。工作区模型需要早设计（涉及 `project-workspaces.json`、任务看板、预算的 key 从 `projectPath` 扩展到 `workspaceId`）。
- **F-06 任务 DAG 自动编排**是"多 Agent 调度中心"从"人工逐步确认"走向"可托管流水线"的关键；现有 `preview → confirm → dispatch → monitor → review` 闭环已经很完整，缺的是触发器与失败策略。

---

## 6. 需要加强的现有功能

| 编号 | 模块 | 现状缺口（证据） | 加强动作 | 优先级 |
| --- | --- | --- | --- | --- |
| S-01 | 前端架构 | `app.js` 21,642 行 / 395 函数 / 151 fetch；0 错误边界（A-1） | 按 §4.7 拆分；store/bus/error-boundary；新功能只进 features | P0 |
| S-02 | 服务端路由与契约 | 单 handler 85 条 if 链；无版本；无契约测试（A-2/A-5） | 路由表 + `protocol.js` + `/api/v1` 别名 + 契约测试（§4.4/§4.6） | P0 |
| S-03 | 持久化一致性 | 20+ JSON 各自读写；5 处非原子写；无统一迁移（A-3） | `JsonStore` + 迁移链 + 全部走原子写（§4.5） | P0 |
| S-04 | 安全：令牌与限流 | 单 token 全权；无审计；MCP 写无配额（A-7/A-12） | 分级令牌、审计、写配额、可选危险工具确认（§4.9） | P0 |
| S-05 | 测试与质量门禁 | 前端仅 CDP 冒烟；无契约/性能基准；无类型检查（A-8/A-9） | 契约测试、前端单测、性能基准、`checkJs`、`check:arch`（§4.11） | P0 |
| S-06 | 可观测性 | console + 2 个日志文件；无请求 ID/级别/轮转；无诊断包（A-10） | 结构化日志 + 诊断包（§4.10） | P1 |
| S-07 | Agent 识别 | 远程窗格内 Agent 不识别；清单更新靠手工；状态准确率无度量 | 远程识别（F-11）；清单在线更新（F-09）；"状态准确率"埋点：OSC 7501 自报 vs 屏幕判定一致率、兜底空闲占比 | P1 |
| S-08 | 用量与预算 | Embit 未计入；OpenCode 费用为估算；预算只有 80%/100% 阈值，无预测与按任务成本 | 接入 Embit 会话用量；预算趋势预测（按近 7 天速率外推当日/当月）；任务级成本归集；预算提醒可配多个阈值 | P1 |
| S-09 | Git / GitHub | 无冲突解决（只能 abort）；无 rebase/cherry-pick/cherry-pick 冲突续做；无批量操作；PR 列表无队列视图 | F-08 冲突解决器；`git rebase`/`cherry-pick` 带冲突状态机；PR 批量标记已读/批量审查；多仓库工作区概览 | P1 |
| S-10 | 任务调度 | "前置完成不自动开工"；无失败重试、超时、取消正在运行的 Agent；调度回执只覆盖写入确认 | F-06 的自动推进 + 重试/超时/取消；派发前静态检查（文件冲突预警已有，可接入调度门禁） | P1 |
| S-11 | 性能 | 首屏依赖大量初始化请求；大工程搜索/树懒加载已有但无基准；12 窗格高吞吐无回归门禁；Windows 进程扫描 2.5s | 建立基准（F-05 配套）；首屏并行化与关键路径懒加载；进程快照增量更新（仅扫描变化 PID 子树）；`AGENTSPLIT_PROCESS_INTERVAL_MS` 自适应 | P1 |
| S-12 | 多客户端协作 | 有 presence/输入锁/resize 所有权，但所有客户端权限相同；无"只读观察者"角色 | 与分级令牌合并：观察者令牌（只读 + 可发消息但不可输入/写文件）；窗格级权限；协作冲突提示（两人同时输入同一窗格） | P2 |
| S-13 | UI 令牌与可访问性 | 既有 UI 评审 F-01/F-02/F-03/F-05/F-06：令牌分裂、13,655 行样式、字号失控、浅色 3 个状态色对比度 < 4.5 | 按 UI 评审计划执行：令牌置顶唯一来源、删组件级主题覆盖、字号/圆角/层级标尺、状态色对比度修正 | P1 |
| S-14 | 文档体系 | README 754 行六合一（A-11） | 拆 `docs/guide`、`docs/reference`（REST/WS 由 `protocol.js` 生成）、`docs/architecture`；README 收敛 | P1 |
| S-15 | 发布工程 | macOS/Linux 自动更新未在真实安装环境验证；Windows 默认未签名；macOS 未签名无法更新 | 发布前签名/公证检查清单；macOS 实机更新链路验证；增量更新与回滚说明；`latest-*.yml` 校验纳入 `check:release` | P1 |
| S-16 | 日志与错误文案 | 错误提示中英混杂、错误码未集中；MCP 错误与 UI 错误两套描述 | 错误码统一在 `protocol.js`，每个码配 zh/en 文案与建议动作；MCP 错误直接复用 | P2 |

---

## 7. 优先级路线图

```mermaid
gantt
  title AgentSplit 演进路线（示意，按依赖排序）
  dateFormat  YYYY-MM-DD
  axisFormat  %m/%d
  section 结构收拢
  Phase 0 护栏与契约骨架        :p0, 2026-12-29, 7d
  Phase 1 路由表 + JsonStore     :p1, after p0, 21d
  Phase 2 前端按域拆分 + 样式令牌 :p2, after p1, 28d
  section 信任与安全
  审计日志 F-01                 :f01, 2026-12-29, 14d
  分级令牌与写策略 F-02         :f02, after f01, 14d
  诊断包与崩溃恢复 F-03         :f03, after f01, 14d
  section 能力扩展
  多根工作区 F-04               :f04, after p1, 30d
  DAG 自动编排 F-06             :f06, after f02, 30d
  适配器 SDK 与清单更新 F-09     :f09, after p1, 21d
  Git 冲突解决 F-08             :f08, after p2, 28d
  会话检索 F-05 / i18n F-10     :f05, after p2, 35d
  section 自主编排
  A0 计划器 + 自动开工（L1）     :a0, 2027-01-05, 21d
  A1 验证闭环 + 升级协议（L2）   :a1, after a0, 28d
  A2 自动集成 + 重规划（L3）     :a2, after a1, 35d
```

**Now（0–1 个月）**：Phase 0 + F-01 审计 + F-02 分级令牌 + F-03 诊断包 + S-05 契约测试骨架；同时启动 **A0 计划器 MVP**（Goal → Plan → 审批 → 自动开工，见 §9.11）。理由：审计与令牌是自主编排的信任前提，计划器 MVP 只依赖现有任务看板/派发/Worktree，不依赖前端大拆分，可立即把"人拆任务、人点派发"降为"人批一次计划"。

**Next（1–3 个月）**：Phase 1（路由表 + JsonStore）→ Phase 2（前端拆分 + 样式令牌）→ **A1 验证闭环**（结构化回报 + 自动验证 + 修复循环 + 升级协议）→ **C0–C2 能力增强层**（工具配置、`apply_patch`/`verify`、项目记忆与上下文）→ F-04 多根工作区 → F-09 适配器 SDK → F-06 与 A1 合并为统一调度器。理由：验证闭环决定自主能否被信任，必须先于自动合并；能力增强层与 A1 共享 `verify` 实现；多根工作区与自主编排共享"工作区/任务归属"模型，应一起设计。

**Later（3–6 个月）**：**A2 自动集成与重规划（L3）**、F-05 会话检索、F-08 冲突解决、F-10 i18n、F-11 远程增强、F-12 凭证保险箱、F-13/F-14/F-15/F-16，以及 S-07~S-16 的持续项。

---

## 8. 验收指标（可度量）

| 指标 | 现状 | 目标（Phase 2 结束） |
| --- | --- | --- |
| `public/app.js` 行数 | 21,642 | ≤ 1,500 |
| `src/server.js` 行数 | 3,689 | ≤ 2,500（Phase 1 后），最终 ≤ 1,200 |
| 单文件行数 > 1,200 的模块数 | 10（src 8 个 + app.js + styles.css） | ≤ 2（`pane-manager` 拆分后保留的编排层） |
| 路由表覆盖率 | 0% | ≥ 60%（Phase 1）/ 100%（Phase 3） |
| 契约测试覆盖的路由/事件 | 0 | 100% 路由表项 + 100% `SERVER_EVENTS` |
| 走 `JsonStore` 的持久化文件 | 0 / 20+ | 核心 5 个（Phase 1）→ 全部（Phase 3） |
| 写操作审计覆盖率 | 0% | 100% mutating 路由与 MCP 写工具 |
| 前端未捕获异常可见率 | 0（静默） | 100%（Toast + 诊断缓冲） |
| 关键路径性能基准 | 无 | 首屏、搜索、12 窗格吞吐三项有基线且回归 > 20% 报警 |
| axe-core 严重/致命违规 | 0（5 个状态） | 保持 0，并覆盖 Agent 运行态 3 个新状态 |
| 每目标人工介入次数（不含计划审批） | 不适用（全人工） | L2 ≤ 1；L3 目标均值 ≤ 0.3 |
| 步骤一次通过率 / 自报完成但验证失败率 | 无度量 | 一次通过率 ≥ 70%；误报完成率 < 5% |
| 无人值守完成率 / 升级率 | 0 | L2 目标 ≥ 60% 无升级完成；L3 ≥ 80% |

---

## 9. 自主规划与执行架构（Autonomy Layer）

> 目标：用户给一个**目标**，系统自己拆解、派发、验收、修复、集成，人只在"需要判断"的地方出现，而不是在每个步骤上点确认。

### 9.1 现状：积木齐全，缺"编排层"

| 已有积木 | 现有能力 | 对自主编排的意义 | 缺口 |
| --- | --- | --- | --- |
| 任务看板（`src/task-board.js`） | `todo/in_progress/blocked/done`、优先级、DAG 依赖（含环检测）、`acceptance`、Worktree 分配、活动记录 | 天然的执行账本：每个计划步骤 = 一个任务 | 任务由人或 Agent 逐条创建；依赖满足只提醒不推进 |
| 任务派发 | `preview_dispatch` / `dispatch_tasks`：只接受 `todo` 且前置已完成、1–6 项、工作区不重叠、空闲 Agent、预算 80%/100% 门禁、预览后目标变化即 409、回执不确定不重发 | 安全边界已经写好，编排器直接复用 | 一次性人工触发；没有超时、重试、换人策略 |
| 委派 / 对比 / 无头调用 | `delegate_prompt` / `delegate_batch` / `call_agent`（WorkBuddy、ZCode 无头）/ `probe_agents` | 编排器可以用无头 Agent 做规划与评审，不占用窗格 | 无"角色"概念（规划者/执行者/评审者） |
| 隔离与回滚 | Worktree、检查点、`merge_preflight`、`worktree_risks` | 并行步骤的沙箱与合并前检查 | 无自动合并、无冲突处理 |
| 审阅闭环 | `record_task_review` → 修复任务 → 复审；问题 P0–P3 可追踪 | 现成的"发现问题 → 派修复"数据通道 | 审阅结论仍需人或 Agent 显式提交；不驱动下一步 |
| 预算与通知 | 工程日/月预算、Webhook outbox、待处理中心 | 升级与门禁的触达通道 | 无目标级预算、无"默认动作 + 超时"的决策协议 |
| 会话与效能 | 会话用量、Agent 效能统计（完成率、首轮通过率、耗时） | 调度器选人的依据 | 只统计不参与决策 |
| Agent 主动协作 | 启动期注入 MCP + 提示词鼓励委派 | Agent 在**单步内**可以自主 | 跨步骤、跨会话没有连续性；README 明确"不会自动派发" |

**结论**：不需要重写调度器。需要新增一个**目标驱动的编排层**，把上述积木按 `Goal → Plan → Run` 串起来，并把"人确认"从 N 次压缩到 0–2 次。

### 9.2 核心模型：Goal → Plan → Run → Attempt

```mermaid
flowchart LR
  G["Goal<br/>目标 + 验收 + 约束"] --> P["Plan<br/>DAG 步骤 + 验收命令"]
  P --> V{"计划校验<br/>+ 风险分级"}
  V -->|"低风险/已授权"| R["Run<br/>编排器"]
  V -->|"高风险/有疑问"| H1["人工：批准计划"]
  H1 --> R
  R --> S["调度器<br/>就绪步骤 + 空闲 Agent + Worktree + 预算"]
  S --> E["执行<br/>派发提示词 → Agent"]
  E --> C["完成判定<br/>结构化回报 + 自动验证"]
  C -->|"通过"| I["集成<br/>合并 / PR"]
  C -->|"不通过"| F["修复 / 重试 / 换人 / 重规划"]
  F --> S
  F -->|"超过上限或需要判断"| H2["人工：升级决策"]
  H2 --> S
  I --> D{"目标验收"}
  D -->|"通过"| OK["完成"]
  D -->|"不通过"| F
```

四个对象，全部持久化、可恢复、可审计：

| 对象 | 关键字段 | 说明 |
| --- | --- | --- |
| **Goal** | `id, projectPath, title, brief, acceptance, constraints{ paths, forbiddenPaths, budgetUsd, deadline, riskTier, protectedBranches }, policy, status` | 用户只写这一层。"做什么、做到什么算完、不许碰什么、最多花多少" |
| **Plan** | `id, goalId, revision, planner{agentId,model}, steps[], openQuestions[], budgetEstimateUsd, hash` | 规划器产出，带版本；可被修订（replan），每次修订留痕 |
| **Run** | `id, goalId, planId, planRevision, status, policySnapshot, stepStates{}, attempts[], escalations[], budgetSpentUsd, startedAt, endedAt` | 一次执行实例；策略快照冻结，运行中改策略需显式 `steer` |
| **Attempt** | `id, stepId, taskId, target, worktree, checkpointId, promptDigest, batchId, startedAt, endedAt, outcome, verification{ checks[], verdict, evidence }` | 一次"派给某个 Agent"的尝试；步骤可多次尝试 |

**Step（计划步骤）**：

```json
{
  "id": "s2",
  "title": "实现任务依赖的自动开工",
  "spec": "在 task-board 增加 autoStart 策略；依赖全部 done 时由编排器调用 dispatchTasks；不得改动 public/app.js。",
  "deps": ["s1"],
  "scope": { "paths": ["src/task-board.js", "tests/task-board.test.js"], "forbidden": ["public/app.js"] },
  "acceptance": {
    "commands": ["npm test -- tests/task-board.test.js", "npm run lint"],
    "review": "independent",
    "manualGate": false
  },
  "isolation": "worktree",
  "risk": "low",
  "estimateUsd": 0.8
}
```

`acceptance` 是自主的基石：**每一步必须至少有一条机器可判定的验收**（命令退出码 + 输出断言），否则只能标为 `manualGate: true` 并必然产生一次人工介入——这迫使规划器把"完成"定义清楚。

### 9.3 状态机

**Run 级**：`draft → planning → awaiting_plan_approval → running ⇄ paused → integrating → verifying_goal → completed | failed | cancelled`，任一时刻可进入 `blocked`（存在未回答的升级/决策）。

**Step 级**：

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> ready: 前置全部 verified
  ready --> dispatching: 调度器选中
  dispatching --> running: 写入确认
  running --> awaiting_report: 窗格空闲/退出 或 收到回报
  awaiting_report --> verifying: 结构化回报
  awaiting_report --> escalated: 超时/卡死/回执不确定
  verifying --> passed: 命令通过 + 范围合规 + 评审通过
  verifying --> fixing: 失败且未超重试上限
  fixing --> ready: 修复任务创建/换人/重规划
  verifying --> escalated: 超限/需要判断
  escalated --> ready: 人工给出决定
  passed --> integrating
  integrating --> done: 合并/PR 完成
  integrating --> fixing: 合并冲突/集成检查失败
  done --> [*]
```

不变量（沿用并强化现有派发校验）：

1. **不盲重发**：`dispatch` 回执为"未确认"时，编排器只能先核对（读窗格屏幕/会话记录/文件差异），确认未执行才允许重发；否则进入升级。这是现有设计里最正确的一条，自主化绝不能破坏它。
2. **单写者**：`scope.paths` 有交集的步骤不得并行（除非同一 worktree 串行）；运行前用文件归属表检查。
3. **作用域**：步骤只能写 `scope.paths` 内文件，`forbidden` 与策略里的 `protectedBranches` 不可触碰；`write_file` MCP 与合并前 diff 双重校验。
4. **预算硬门**：每次派发前检查目标级 + 工程级预算；预估超限即停止并升级，不静默超支。
5. **幂等**：编排器所有副作用带幂等键（`runId:stepId:attemptNo:action`）；崩溃恢复后先对账再行动。

### 9.4 编排器（Orchestrator）

**定位**：`src/autonomy/orchestrator.js` 是一个纯状态机 + 对账循环，不直接碰 PTY。它通过应用服务层调用现有能力：任务看板、派发、窗格状态事件、`run_script`（跑验收命令）、检查点、Worktree、`merge_preflight`、预算、通知、审计。

```js
// 每收到事件（窗格状态变化 / 任务变更 / 定时器 / 人工决定）或恢复后调用
export async function reconcile(runId) {
  const run = await runStore.read(runId);
  const desired = planFor(run);                       // 计划期望状态
  const actual = await observe(run);                  // 任务、窗格、回执、验证结果
  const actions = diff(desired, actual, run.policy);  // 纯函数：得出待执行动作

  for (const action of actions) {
    if (!policyAllows(action, run)) {
      await escalate(run, action, 'policy_denied');
      continue;
    }
    if (await alreadyApplied(action)) continue;       // 幂等
    await audit.record(action);                       // 先记审计再执行
    await execute(action);                            // dispatch / verify / merge / replan / notify
  }
  await runStore.write(run);
  if (actions.length) scheduleNextTick(runId);        // 直到收敛，避免忙等
}
```

**事件驱动而非轮询**：订阅现有窗格状态事件、任务看板变更、`/api/panes/:id/wait` 与 `/api/state/wait` 的等待者、以及超时定时器（等待输入超时、无输出超时、命令超时）。没有事件时编排器完全休眠，崩溃后由 `reconcile` 从持久化状态恢复。

**调度策略**（就绪步骤 → 派给谁）：

1. 就绪条件：`deps` 全部 `verified` 且未 `done`；按优先级 + 关键路径（最长下游链）排序。
2. 容量：`min(policy.maxParallel, 可用空闲 Agent 数, 非重叠 Worktree 数, 剩余预算允许数)`。
3. 选人打分：现有 `recommendInWorkspace` 兼容性 + Agent 效能统计（同类任务首轮通过率、平均耗时）+ 模型匹配（`step.preferredAgent` / `policy.agentAllowlist`）+ 负载（同 Agent 未完成步骤数）。
4. 隔离：`isolation: 'worktree'` 自动分配 `agentsplit/<runId>-<stepId>` 分支；同工程并行步骤必须独立 Worktree；`shared` 仅用于只读/探索类步骤。
5. 每次派发前打检查点（`create_checkpoint`），失败可 `restore_checkpoint` 回到步骤开始。

### 9.5 规划器（Planner）与计划校验

**规划器是角色，不是新模型**：优先用 `call_agent` 调无头 WorkBuddy / ZCode（不占窗格、可指定模型），或复用空闲窗格里的强模型 Agent。输入：

- Goal 全文 + 约束（路径、预算、期限、风险等级）；
- 仓库地图：目录结构、`package.json` 脚本、测试入口、`README` 摘要（复用 `search_project` / `list_project_files` / 项目脚本发现）；
- 可用 Agent 能力（`probe_agents` + 效能统计）；
- 历史上下文：同工程最近会话摘要、上一次同类 run 的教训（可选）。

输出必须是**受 schema 约束的 Plan JSON**（不解析自由文本）：`steps[]`、`deps`、`scope`、`acceptance`、`isolation`、`risk`、`estimateUsd`、`openQuestions[]`。

**计划校验器**（`plan-validator.js`，纯函数 + 少量 git 查询）逐项拒绝：

| 校验 | 规则 | 不通过的处理 |
| --- | --- | --- |
| DAG | 无环、`deps` 指向存在步骤、至少一个根步骤 | 退回规划器重写（最多 2 次） |
| 可验证 | 每步至少一条命令验收，或显式 `manualGate` 且说明原因 | 退回规划器补验收 |
| 路径 | `scope.paths` 为工程内相对路径；与 `forbidden`、策略冲突检查；并行步骤路径不交 | 退回或自动串行化 |
| 粒度 | 单步预计改动 ≤ 一个可评审交付（建议 ≤ 400 行 diff / ≤ 5 文件）；过大则要求拆分 | 退回拆分 |
| 预算 | `sum(estimateUsd) × 1.5 ≤ constraints.budgetUsd` | 标记超预算，交人工决定 |
| 禁止项 | 计划中出现 `git push --force`、删除数据目录、改 CI 密钥等 | 直接拒绝并要求改写 |
| 疑问 | `openQuestions` 非空且影响方案 | 作为决策项一次性问人（合并为一条，不逐个打扰） |

**批准策略**：`riskTier` 为低且所有步骤 `risk: low`、预算内、无 `openQuestions` → 按策略自动批准（L2/L3）；否则进入"决策收件箱"等待一次批准。批准后计划冻结为 `planHash`，运行中任何修订生成 `revision + 1` 并记录差异，是否自动接受由策略决定。

### 9.6 执行、完成判定与验证（不信任自报）

**提示词契约**：每次派发的 prompt 由模板生成，固定包含五段——步骤目标与范围、上下文摘要（§9.7）、验收命令（原样给出，要求自测）、回报格式（要求调用 `report_step_result`）、禁止事项。这样"完成"有结构化信号，而不是靠解析终端散文。

**完成信号三通道**：

| 通道 | 内容 | 作用 |
| --- | --- | --- |
| 主：`report_step_result`（新 MCP 工具） | `{ stepId, status: 'done'|'blocked'|'failed', summary, filesChanged, commandsRun[], evidence, questions[] }` | 结构化回报；`blocked/questions` 直接转升级 |
| 辅：窗格状态 / 退出码 | 空闲、等待输入、进程退出 | 触发"去要回报"或卡死判定；**不单独判定成功** |
| 裁决：验证流水线 | 见下 | 唯一能让步骤进入 `passed` 的依据 |

**验证流水线**（`verifier.js`，在步骤 Worktree 内执行）：

1. **确定性检查**：按顺序跑 `acceptance.commands`（复用 `run_script` / 工程脚本执行器，带超时与输出截断）；记录退出码与关键输出摘要。
2. **变更范围检查**：`git diff --name-only` 对比 `scope.paths` / `forbidden`；越界即失败（即使测试通过）。
3. **独立评审**（`acceptance.review: "independent"`）：换一个**不同 Agent 或不同模型**做只读评审，输出沿用 P0–P3 问题格式并写入 `record_task_review`；P0/P1 未关闭即不通过。
4. **人工门**（仅 `manualGate: true` 或策略要求）：在决策收件箱出现"验收确认"，附证据包（命令结果 + diff 摘要 + 评审结论）。

**失败处理（修复循环）**：

| 情形 | 动作 | 上限 |
| --- | --- | --- |
| 命令失败 / 评审 P0–P1 | 复用 `create_task_fix` 生成修复任务（带问题清单与证据），默认派回同一 Agent；连续 2 次同类失败则换 Agent 或换模型 | 每步 3 次尝试 |
| 范围越界 / 擅改禁改文件 | 不自动重试，直接升级（可能是计划范围错了） | — |
| 回报 `blocked` 或带 `questions` | 生成升级决策（附选项与推荐默认），Run 进入 `blocked` | 等待人工或超时默认 |
| 卡死：等待输入 > 10 分钟、无输出 > 15 分钟、输出循环 | 先读屏确认是否真卡住；确认后暂停该窗格、升级 | — |
| 同一问题在多轮修复后复现 | 判定计划有误 → 调用规划器 `replan`（带失败证据），生成修订计划 | 每目标 2 次重规划 |
| 回执不确定（写入未知） | 核对屏幕/会话/文件，确认未执行才重发，否则升级 | 不自动重发 |

### 9.7 上下文与记忆（Run Context / 黑板）

自主执行最大的浪费是"每个子 Agent 从零开始"。新增 `RunContext`（`runs/<runId>/context.json`，append-only 事件 + 物化摘要）：

- **内容**：目标摘要、已确认的决策（含人工回答）、已发现的事实（接口位置、测试命令、坑）、文件归属表（哪个步骤改了哪些文件）、未决问题、每个已完成步骤的一句话结论。
- **读写**：Agent 通过 `get_run_context` 读取摘要（注入提示词时裁剪到 token 预算，如 ≤ 2k tokens），通过 `append_run_context` 追加事实/决策；编排器在步骤通过时自动写入"步骤结论 + 改动文件"。
- **隔离**：只对同一 Run 可见；不写入用户仓库（存在 `<AGENTSPLIT_HOME>/autonomy/`），不污染 `git status`。
- **沉淀**：Run 结束后生成 `run-summary.json`（耗时、成本、介入次数、失败原因、有效提示词片段），供后续规划器与效能统计使用；这是"越用越顺手"的来源。

### 9.8 自主等级与人工介入面

| 等级 | 自动做什么 | 人做什么 | 前提 |
| --- | --- | --- | --- |
| **L0 建议** | 规划器产出计划 + 校验；不派发 | 审计划、手动派发（现状增强） | 无 |
| **L1 半自动** | 计划批准后自动开工、依赖满足自动推进、自动分配 Worktree | 批准计划；完成后人工确认 | 现有任务看板 + 派发；审计开启 |
| **L2 自主闭环** | L1 + 结构化回报 + 自动验证 + 修复循环 + 卡死/超时处理；合并前停下 | 批准计划（低风险可自动）；处理升级；确认合并/PR | L1 + 审计、令牌分级、目标预算、验证器 |
| **L3 全自主** | L2 + 自动合并到集成分支/开 PR + 冲突处理 + 重规划；异常才打扰 | 处理升级；抽查结果 | L2 + 路径白名单 + 保护分支 + 回滚演练 + 连续 N 个 L2 目标达标 |

**决策收件箱（Decision Inbox）**：把所有人机交互收敛为一种对象 `Decision`：

```json
{
  "id": "d-12", "runId": "r-3", "kind": "escalation",
  "title": "步骤 s2 连续两次验收失败：测试期望与计划不一致",
  "context": "证据摘要 + 两个可选方案",
  "options": [
    { "id": "a", "label": "放宽断言以匹配新行为", "effect": "更新 s2 验收命令并重试" },
    { "id": "b", "label": "按原计划修实现", "effect": "换 Agent 重试 s2" }
  ],
  "recommended": "b",
  "defaultAction": "b", "timeoutMs": 1800000, "onTimeout": "apply_default | pause",
  "status": "open"
}
```

- 类型只有四种：`plan_approval`、`escalation`、`merge_gate`、`budget_override`；全部出现在待处理中心 + 系统通知 + Webhook。
- **降噪**：支持"此类自动按推荐项处理"（写入策略）、批量批准；超时默认动作按策略（低风险 `apply_default`，高风险 `pause`）。目标是正常情况下每个目标只打扰人 0–1 次。
- **控制面**：Run 时间线（每步状态、尝试、验证证据、花费）、暂停/继续/终止、`steer`（改计划步骤、加约束、调优先级、换 Agent）、`takeover`（直接打开对应窗格接管输入）。所有人工动作写审计。

### 9.9 安全与护栏

自主化的风险不在"模型会不会犯错"，而在"犯错后影响面多大、能否追溯与回滚"：

| 护栏 | 设计 |
| --- | --- |
| 隔离 | 每个写步骤独立 Worktree；合并前 `merge_preflight`；关键步骤前打检查点，失败可回滚 |
| 权限 | 编排器使用独立 `orchestrator` 令牌（F-02），只能操作本 Run 关联的工程与 Worktree；MCP 写工具按 `runId` 绑定作用域；`protectedBranches` 禁止直推 |
| 范围 | `scope.paths` 白名单 + `forbidden` 黑名单；验证阶段 diff 检查；越界即升级 |
| 预算 | 目标级 `budgetUsd` + 工程级预算双重检查；80% 提醒、100% 停止；编排器不能 `overrideBudget` |
| 危险动作 | 合并/推送/删除类动作默认需 `merge_gate`；`git push --force`、删除目录、改 CI/密钥配置直接拒绝 |
| 可追溯 | 每次状态转移、派发、验证、批准、升级、合并入 `audit.jsonl`（F-01），带 `runId/stepId/attempt/actor` |
| 急停 | 全局"暂停所有 Run"（托盘/设置/快捷键）；暂停时不再派发新步骤，已运行 Agent 不被强杀但不再获得新指令 |
| 不盲重发 | 继承现有回执语义；不确定即核对或升级 |
| 失败安全 | 编排器自身崩溃后 `reconcile` 恢复；连续异常触发熔断（暂停 Run 并通知），不进入重试风暴 |

### 9.10 接口、工具与代码落点

**REST（`src/routes/autonomy.js`，全部进路由表）**：

| 方法与路径 | 用途 |
| --- | --- |
| `POST /api/goals` / `GET /api/goals` / `GET /api/goals/:id` | 创建/列出/查看目标（含计划与运行摘要） |
| `POST /api/goals/:id/plan` | 触发规划器生成/修订计划（返回 `revision` + 校验报告） |
| `POST /api/goals/:id/plan/approve` | 批准计划并创建 Run（可带策略覆盖） |
| `POST /api/goals/:id/runs` | 以当前批准计划启动 Run |
| `GET /api/runs/:id` / `GET /api/runs/:id/events` | 状态快照 / 时间线（游标分页） |
| `POST /api/runs/:id/pause` / `resume` / `cancel` / `steer` | 控制面 |
| `GET /api/decisions?status=open` / `POST /api/decisions/:id/answer` | 决策收件箱 |

**MCP 工具（`src/agent-mcp/tools/autonomy.js`）**：

- 编排侧：`create_goal`、`plan_goal`、`start_run`、`run_status`、`pause_run`、`resume_run`、`cancel_run`、`list_decisions`。
- Agent 侧：`report_step_result`、`ask_orchestrator`（升级/提问）、`get_run_context`、`append_run_context`。
- 权限：`answer_decision` 仅 `ui` 令牌可用（Agent 不能自己批准自己的升级）；`report_step_result` 只能回报自己正在执行的 `stepId`。

**持久化**（全部走 `JsonStore`，不新增数据库）：`goals.json`、`autonomy/runs/<runId>.json`、`autonomy/runs/<runId>/events.jsonl`、`autonomy/runs/<runId>/context.json`、`decisions.json`。

**代码结构**：

```
src/autonomy/
  goal-store.js        plan-schema.js       plan-validator.js
  planner.js           orchestrator.js      scheduler.js
  verifier.js          escalation.js        policy.js
  run-context.js       run-store.js         run-summary.js
src/routes/autonomy.js
public/src/features/autonomy/
  goal-dialog.js  plan-review.js  run-timeline.js  decision-inbox.js  policy-editor.js
```

**与既有模块的关系**：`task-board.js` 增加 `goalId/stepId/attempt` 字段与"由编排器推进"标记；`dispatchTasks` 抽成可被编排器调用的服务函数（保持现有校验）；`project-budgets.js` 增加目标级预算账户；`attention.js` 增加 `Decision` 类型；`agent-mcp-config.js` 的提示词补充"收到编排器任务时先 `get_run_context`，完成必须 `report_step_result`"。

### 9.11 落地阶段与验收

| 阶段 | 范围 | 验收（可演示） |
| --- | --- | --- |
| **A0 计划器 MVP（L0/L1）** | Goal/Plan/Plan 校验/审批界面；计划步骤批量落到任务看板（带依赖与验收）；"自动开工"：依赖满足自动调 `dispatch_tasks`（仅 assign/send 已批准步骤）；不自动判定完成 | 输入"给任务依赖加自动开工并补测试"，产出 3–5 步 DAG 计划与验收命令；人点一次批准后自动开工，依赖完成自动推进下一步；全程审计可查 |
| **A1 验证闭环（L2）** | `report_step_result`、验证流水线、修复循环、卡死检测、Decision Inbox、目标预算、独立评审、提示词契约与 Run Context | 一个目标内人工介入 ≤ 1 次（不含计划批准）；步骤一次通过率、误报完成率、升级率有数据；越界改动被拦截；预算超限自动停 |
| **A2 自动集成（L3）** | 自动合并/PR、冲突处理（F-08）、重规划、L3 策略与保护分支、回滚演练、Run 总结沉淀 | 连续 10 个低风险目标中 ≥ 8 个无人值守完成（含合并），失败的可一键回滚；审计覆盖 100% 动作 |

**度量**（与 §8 对应）：每目标人工介入次数、无人值守完成率、升级率、步骤一次通过率、自报完成但验证失败率、平均步骤耗时、预算偏差、回滚率。

### 9.12 主要风险与对策

| 风险 | 对策 |
| --- | --- |
| 规划质量不稳定（拆解过粗/漏依赖/验收写空） | schema 约束 + 校验器硬拒绝 + 重写上限 2 次；验收必须可执行；先只对低风险目标开放 L2 |
| 子 Agent 自报完成但实际没做完 | 三通道判定，验证流水线是唯一通过依据；误报率作为上线门槛 |
| 多个 Agent 改同一文件互相覆盖 | 路径归属表 + 并行步骤必须独立 Worktree + 合并前 preflight |
| 自主执行成本失控 | 目标级预算 + 预估 × 1.5 校验 + 派发前检查 + 100% 硬停 + 成本趋势展示 |
| 编排器崩溃/重启导致状态错乱 | 持久化状态机 + 幂等键 + `reconcile` 对账 + 不确定回执不重发 |
| 用户不敢放手 | 分级策略（默认 L1/L2）、决策收件箱降噪、每步证据可查、一键暂停与回滚、先影子运行（只规划不执行）观察计划质量 |

---

## 10. Agent 能力增强层（Capability Layer）

> 问题：这个项目能不能增强 Agent（Claude Code / Codex / OpenCode / OMP / Pi / Embit…）的能力？
> 结论：**能，而且这是 AgentSplit 最高杠杆的方向**。它已经掌握了 Agent 的启动参数、系统提示、MCP 通道、会话文件、模型网关、PTY 与工作区——位置决定了它可以从"给 Agent 一个终端"升级为"给 Agent 加装能力"。

### 10.1 现状：已经注入了什么

| 通道 | 现状 | 证据 | 限制 |
| --- | --- | --- | --- |
| MCP 工具 | 70 个工具（`list_panes`…`git_merge`、`worktree_*`、`audit_log`、`diagnostics_bundle`），经 `agentsplit-mcp` stdio 暴露 | `src/agent-mcp.js` `MCP_TOOLS`；`bin/agentsplit-mcp.js` | 仅 **4 个适配器自动注入**（`claude` / `codex` / `omp` / `opencode`，见 `pane-manager.js` `_agentMcpLaunchArgs`）；其余 25 个适配器无自动接入 |
| 行为提示 | `SERVER_INSTRUCTIONS` + `toolHintText()`：主动协作、何时委派、验收证据、安全边界 | `src/agent-mcp-config.js:95` | 所有 Agent 共用一份通用提示；未按适配器/角色/项目定制 |
| 工具选择成本 | `MCP_TOOLS` 声明文本约 **101 KB（粗估 ≈ 2.5 万 token）** | `agent-mcp.js` 统计 | 客户端若全量加载工具定义，会显著挤占上下文并降低工具选择准确率；**没有工具集裁剪/按需披露** |
| 能力探测 | `probe_agents` 返回每窗格检测模型、委派就绪度、per-adapter capabilities（tool injection / status / resume / history / usage） | `agent-mcp.js` `probe_agents`；`src/agent-probe.js` | 只"报告"能力，不据此组合注入策略 |
| 会话能力 | Claude/Codex/OpenCode/Pi/OMP/Embit 会话恢复；外部会话继续/分叉 | `src/agent-sessions.js`、`pane-manager.js` | 会话只用于"恢复"，不用于"回忆"（无跨会话检索工具） |
| 模型能力 | Magpie 网关（OpenAI/Anthropic/Gemini 兼容）、Provider/Profile、启动器切换模型 | `src/magpie.js`、README | 模型选择是"人切换"；没有按角色（规划/执行/评审）自动路由 |
| 工作区能力 | Worktree、检查点、合并预检、预算、审阅闭环、任务看板 | `src/worktrees.js`、`checkpoints.js`、`task-board.js` | 缺"验证工具"：Agent 改完代码不能一键得到结构化检查结论 |

**一句话**：现在已经把 Agent 接上了"环境"和"同伴"，但还没有系统性地让它**知道更多（上下文/记忆）、做得更准（工具质量/路由）、做得更对（验证/护栏）、越用越强（评估/沉淀）**。

### 10.2 七个可增强维度

| 维度 | 增强内容 | 通过哪个通道 | 代表能力 | 规模 | 优先级 |
| --- | --- | --- | --- | --- | --- |
| **A 工具面** | 按角色裁剪工具集；补齐高价值工具；提升工具结果质量 | MCP `tools/list` 过滤 + `tools/call` 校验；`SERVER_INSTRUCTIONS` 按 profile 生成 | `core`（~12 工具）/ `executor` / `planner` / `reviewer` / `full`；`apply_patch`、`verify`、`get_diagnostics`、`remember/recall`、`recall_sessions`、`review_diff`、`escalate` | M | **P0** |
| **B 上下文** | 仓库地图、符号/脚本/测试入口摘要、变更与失败状态、交接摘要 | 启动期提示词注入 + 工具按需读取 | `repo-map` 增量生成并缓存；`handoff` 结构（目标/已完成/改动文件/未决/下一步）；`delegate_prompt` 自动附带交接摘要 | M | **P0** |
| **C 记忆** | 项目级长期记忆（约定、坑、有效命令、决策、失败尝试） | 启动期注入 digest + `remember` / `recall` 工具 | `memory.jsonl`（工程/全局作用域、来源、时间、可编辑、可衰减、禁止存密钥）；`recall_sessions(query)` 复用 F-05 索引 | M | **P0** |
| **D 协作** | 角色化委派（规划/执行/评审/测试）、跨 Agent 共享上下文、独立评审 | MCP `delegate_*` / `call_agent` / 任务看板 / §9 RunContext | `spawn_agent(role)`；评审者强制换 Agent/模型；高风险改动双方案对比（复用 `agent_comparison`）；共享黑板 | M–L | P1 |
| **E 模型路由** | 按角色/任务类型/预算自动选模型与降级 | Magpie Profile + 启动参数 / 环境变量 | 规划→强推理；执行→快/省；评审→**不同家族**模型；摘要→本地/小模型；失败自动降级 | S–M | **P1** |
| **F 护栏与验证** | 写前检查、写后验证、可回滚；外部内容防注入 | MCP 工具 + 编排器 + 适配器 hooks（CLI 支持时） | `verify({paths, commands})` 结构化结论；`apply_patch` 预览/回滚；写后自动 lint/typecheck/相关测试并回传诊断；路径白名单/保护分支/危险命令拦截；外部文本 provenance 标记 | M–L | **P0** |
| **G 学习与评估** | 轨迹采集、场景回放、提示词/工具 A/B、效能沉淀 | 服务端 trace + 既有效能统计 | 记录工具调用序列/耗时/失败；"修复 CI / 加端点 / 修 bug" playbook 库；任务类型 × 模型的效果数据回灌路由 | L | P2 |

### 10.3 关键设计

#### 10.3.1 能力配置（Capability Profile）——先解决"70 个工具全量暴露"

```js
// src/capabilities/profiles.js
export const PROFILES = {
  core:      { tools: ['list_panes', 'read_pane', 'send_input', 'wait_for_pane', 'search_project', 'read_file', 'write_file', 'run_script', 'git_status', 'git_diff', 'git_commit', 'verify'] },
  executor:  { extends: 'core', tools: ['apply_patch', 'get_diagnostics', 'remember', 'recall', 'escalate', 'task_monitor'], model: 'role:executor' },
  planner:   { extends: 'core', tools: ['list_tasks', 'create_task', 'update_task', 'preview_dispatch', 'dispatch_tasks', 'list_project_sessions', 'recall_sessions', 'probe_agents'], model: 'role:planner' },
  reviewer:  { extends: 'core', tools: ['git_diff', 'read_file', 'search_project', 'review_diff', 'record_task_review', 'create_task_fix', 'verify'], model: 'role:reviewer', readOnly: true },
  full:      { tools: 'all' },
};
```

- MCP 服务端按会话启动参数/环境变量（由 `_agentMcpLaunchArgs` 传入 `AGENTSPLIT_MCP_PROFILE`）在 `tools/list` 过滤，并在 `tools/call` 做服务端校验（纵深防御，不依赖客户端自律）。
- `toolHintText()` 按 profile 生成"关键工具 + 何时用"，不再把 70 个工具名一次塞给模型；保留 `agentsplit` 聚合入口做按需发现（渐进披露）。
- 度量：profile 后单会话工具声明 token 降幅、工具选择错误率、任务一次通过率。

#### 10.3.2 项目记忆：`remember` / `recall`

- 存储：`<AGENTSPLIT_HOME>/memory/<projectHash>.jsonl` + 物化 `MEMORY.md`（用户可读可改）；每条 `{id, scope: 'project'|'global', kind: 'convention'|'pitfall'|'command'|'decision'|'failed-attempt', text, source: {paneId, sessionId, agentId}, ts, confidence, ttl}`。
- 写入：Agent 通过 `remember` 主动写；编排器/审阅闭环在步骤通过、复审退回时自动写"有效/无效做法"；**拒绝写入疑似密钥**（复用脱敏/secret 检测）。
- 读取：启动期注入 ≤ 800 token 的 digest（按 kind 分组、按时间/置信度排序、只取当前工程 + 全局）；运行中 `recall({query})` 按关键词/类型检索。
- 价值：这是"越用越强"的核心——新开的 Claude/Codex 窗格不用从零理解这个仓库的约定与坑。

#### 10.3.3 上下文引擎：repo map + 会话回忆 + 交接

- `repo-map.js`：扫描文件树（复用 `project-files` 的 `.gitignore` 感知）、`package.json` 脚本、测试入口、入口文件、最近改动文件；用轻量正则/符号提取（不引重依赖）生成 ≤ 1.5k token 摘要，按文件 mtime 增量更新；启动 Agent 时作为提示词附件或 `get_project_map` 工具返回。
- `recall_sessions(query)`：F-05 的索引能力以 MCP 工具暴露，返回"相关历史会话片段 + 会话 ID + 可继续入口"，解决"上次那个报错怎么修的"。
- `handoff`：`delegate_prompt` / `call_agent` / 编排器派发时自动生成结构化交接（目标、已完成、改动文件、未决问题、验收命令、禁止事项），替代现在靠调用方手写一段 prompt。

#### 10.3.4 验证闭环：让 Agent 拿到"结构化结论"而不是自己猜

- `verify({ paths, commands? })`：在指定工作区运行"相关检查"（由工程脚本/语言自动推断：`tsc --noEmit`、`eslint`、受影响的测试文件），返回 `{ ok, checks: [{ name, cmd, exitCode, summary, diagnostics[] }], durationMs }`；失败时给可定位到文件:行:规则的摘要。
- `apply_patch`：hunk 级编辑（上下文匹配 + 预览 + 冲突即拒绝），比整文件 `write_file` 更安全、diff 更小；写入前自动检查路径白名单与 `expectedHash`（已有乐观锁语义），失败可回滚（检查点）。
- 写后诊断（可开关）：`write_file` / `apply_patch` 成功后，若开启"编辑后检查"，把该文件的 lint/类型错误作为工具结果附带回传，Agent 下一轮即可自修——把"改完—跑测试—发现错—再改"的循环压缩到一次工具调用内。
- 对编排器：`verify` 就是 §9.6 验证流水线的同一实现，避免两套逻辑。

#### 10.3.5 角色模型路由：用 Magpie 做"规划强、执行快、评审换家族"

- 配置：`settings.modelPolicy = { planner: { profile/model }, executor: {...}, reviewer: { differentFamily: true }, summarizer: {...} }`；启动期由适配器解析为具体模型参数（Claude `--model`、Codex `-m`、OMP `--model`、OpenCode 环境变量等，按适配器支持度降级）。
- 路由：`router.js` 读策略 + 预算 + 可用 Provider（Magpie 面板已有 Provider/配额/用量）→ 选模型；失败/限流/超预算 → 降级链。
- 评审换家族：同一模型自评容易"自己批自己"；强制 reviewer 与 executor 不同模型家族（如 Claude 写、Codex/GPT 审），显著提高发现率。效果用效能统计验证（首轮通过率、退回率）。

#### 10.3.6 新工具清单（只列高价值的）

| 工具 | 作用 | 为什么值得做 |
| --- | --- | --- |
| `apply_patch` | 结构化 hunk 编辑（预览/回滚/冲突拒绝） | 比整文件覆盖更安全，diff 更小，配合乐观锁 |
| `verify` | 跑相关检查并返回结构化结论 | 把"验收"变成 Agent 可调用的确定性能力 |
| `get_diagnostics` | 聚合 lint/类型/测试诊断（文件级） | 省去 Agent 反复跑命令与解析文本 |
| `remember` / `recall` | 项目记忆读写 | 跨会话、跨 Agent 的经验复用 |
| `recall_sessions` | 历史会话检索 | 直接复用 F-05，解决"上次怎么修的" |
| `review_diff` | 请求另一个（不同家族）Agent 做只读评审 | 把"独立评审"变成一次工具调用 |
| `escalate` / `ask_user` | 结构化升级/提问（选项 + 推荐 + 默认动作） | 与 §9 Decision Inbox 对接，替代在终端里等人 |
| `report_step_result` | 编排任务的步骤回报 | §9 完成判定主通道 |
| `get_project_map` | 仓库地图摘要 | 新窗格冷启动少走弯路 |

工具结果统一约定：JSON 结构化 + 大输出截断并落盘返回句柄（`outputRef`）+ 幂等键 + 写操作支持 `dryRun`。

#### 10.3.7 护栏：增强能力的同时不放大风险

- **Prompt injection 边界**：来自仓库文件、网页、GitHub Issue/PR 评论、终端输出的文本一律视为"不可信内容"，工具返回时带 provenance；策略可要求"不可信内容触发的写工具"二次确认（复用 F-02 确认机制）。
- **写操作作用域**：`write_file` / `apply_patch` / `run_script` 绑定工程根与路径白名单（现有 `normalizeProjectFile` 已限制在工程根内）；保护分支与危险命令（`push --force`、删除目录、改 CI/密钥配置）在工具层拒绝并记审计。
- **可回滚**：写前检查点（`create_checkpoint`），失败可 `restore_checkpoint`。
- **配额与审计**：沿用正在落地的 MCP 写限流（`429 WRITE_RATE_LIMITED`）、只读令牌（`403 INSUFFICIENT_SCOPE`）与 `audit.jsonl`。

#### 10.3.8 评估：先有基线，再谈"变强"

- Trace：记录每次 Agent 会话的工具调用序列（工具名、参数摘要、耗时、结果码、是否重试），落 `<AGENTSPLIT_HOME>/traces/`，与 `session-usage` 关联。
- 场景集：挑选 10–20 个本仓库真实任务（修一个 bug、加一个 API、补测试、修 CI），固定初始 commit，重复运行得到成功率/耗时/成本基线。
- 回放：新 profile、新工具、新提示词先在场景集上对比，再默认开启；避免"感觉变强"。

### 10.4 每个 Agent 能拿到什么（覆盖矩阵）

| Agent | MCP 工具（现状） | 提示词注入 | 会话恢复 | 用量 | 备注 |
| --- | --- | --- | --- | --- | --- |
| Claude Code | 自动（`--mcp-config`） | 工具提示随 MCP instructions | ✓（`--resume` / 分叉） | ✓ | hooks 等原生机制可按需接入 |
| Codex | 自动（`-p agentsplit-mcp`） | profile | ✓（rollout 认领） | ✓ | 不改用户 `config.toml` |
| OpenCode | 自动（`OPENCODE_CONFIG_CONTENT` + `--standalone`） | 合并注入 | ✓（`--session`） | ✓ | 私有 standalone 服务 |
| OMP | 通过系统提示 + CLI wrapper | `--append-system-prompt` | ✓ | ✓ | 提示词里给出调用方式 |
| Pi | **无自动注入** | 无 | ✓ | ✓ | 缺口：可评估扩展/配置注入 |
| Embit | **无自动注入**（工程已有 `mcp.json` / `config.toml`） | 无 | ✓ | **未计入** | 缺口：合并注入 + 用量接入 |
| 其余 20+ 适配器 | 无（手动接入） | 无 | 视 CLI | 视 CLI | 通过适配器注册表（§4.8）统一能力声明 |

**优先补齐**：Embit（工程级 `mcp.json` 已有 `mcpServers`，可做"临时合并 + 备份 + 还原"或用户显式开启的持久合并）、Pi（先确认其扩展/配置注入点），目标让 **≥ 8 个主流适配器**默认具备工具能力。

### 10.5 落地顺序与验收

| 步骤 | 内容 | 验收 |
| --- | --- | --- |
| **C0 工具配置（1 周）** | `profiles.js` + `tools/list` 过滤 + `tools/call` 校验 + `toolHintText` 按 profile 生成；默认 `core`，`full` 保留 | 单会话工具声明 token 明显下降；现有测试与 MCP 集成测试全绿；`probe_agents` 显示 profile |
| **C1 验证与补丁工具（2 周）** | `apply_patch`、`verify`、`get_diagnostics`；写后检查开关 | 在场景集上：改完即发现类型/lint 错误的比例可度量；补丁冲突被正确拒绝 |
| **C2 记忆与上下文（2–3 周）** | `remember/recall`、`repo-map`、`handoff`、`recall_sessions`（依赖 F-05 索引，可先做简化版） | 新窗格冷启动首个任务耗时/轮次下降；记忆命中可追溯来源 |
| **C3 角色路由与评审（2 周）** | `modelPolicy` + `router.js`；`review_diff`；评审换家族 | 评审发现率、首轮通过率对比基线提升；超预算自动降级 |
| **C4 覆盖与评估（持续）** | Embit/Pi 注入；trace 与场景集；playbook 库 | ≥ 8 适配器默认可用；每次默认开启变更都有场景集数据支撑 |

### 10.6 风险与边界

| 风险 | 对策 |
| --- | --- |
| 不同 CLI 能力差异与版本漂移 | 能力以 `probe_agents` 实测为准；适配器注册表声明 `capabilities`；不支持时降级为 PTY 提示，不假装已注入 |
| 上下文膨胀反而变笨 | profile 裁剪 + digest token 预算（记忆 ≤ 800、repo map ≤ 1.5k、交接 ≤ 600）；按需工具替代全量注入 |
| 工具越多越难选对 | 先精简再新增；每个新工具必须有"何时用/何时不用"提示与场景集验证 |
| 外部内容诱导 Agent 执行危险操作 | provenance 标记 + 写工具策略 + 路径/分支护栏 + 审计 + 检查点回滚 |
| 与 Agent 原生能力重复（skills/MCP/plan mode） | 只补 Agent 普遍缺的：跨会话记忆、跨 Agent 协作、确定性验证、按角色路由；原生已有的（如 Claude 的 plan mode）不重复造 |
| "变强"不可证伪 | 先建场景集与 trace，再改默认；指标：一次通过率、工具错误率、每任务 token/成本、人工介入次数 |

---

## 11. 附录：证据索引

| 结论 | 证据位置 |
| --- | --- |
| 前端单体规模 | `public/app.js` 21,642 行；395 个顶层函数；151 处 `apiFetch\|fetch(`；`window.onerror`/`unhandledrejection` 0 处 |
| 服务端路由单体 | `src/server.js:936` 单 `handler`；`pathname === '/api/...'` 85 处；`src/server.js:132` `WORKBENCH_ROUTES`；`src/routes-git.js` 430 行 |
| 领域大文件 | `src/pane-manager.js` 3,718；`src/github.js` 3,128；`src/agent-mcp.js` 2,692；`src/embit.js` 1,872；`src/magpie.js` 1,707；`src/git-changes.js` 1,674 |
| 持久化分散 | `src/*.js` 中 `<AGENTSPLIT_HOME>` 下 20+ 个 JSON；`writeFileSync(` 仍出现在 5 个源文件；`writeFileAtomic*` 54 处 |
| 单 token 鉴权 | `src/server.js:823`（`Bearer` 比较）；`:3547`（WS 子协议 token）；全仓 `audit` 0 命中 |
| MCP 工具面 | `src/agent-mcp.js:402` `MCP_TOOLS`；69 个工具名；`src/agent-mcp.js:2403` `TOOL_BY_NAME` |
| 测试规模 | `tests/*.test.js` 105 个；约 733 个 `test(`；`scripts/ui-smoke.mjs` / `ui-a11y.mjs` / `ui-contrast.mjs` |
| 样式规模 | `public/styles.css` 9,813 行；`docs/ui-design-review-2026-12-24.md`（令牌/重复选择器/字号/对比度结论） |
| 文档单体 | `README.md` 754 行 / 147 KB |
| 进程拓扑 | `electron/main.js` 1,770 行；`src/daemon.js`；`src/agent-discovery.js`；`src/agent-mcp.js` |
| 协议现状 | `README.md` REST 表与 WS 段；`src/server.js` WS 升级 `:3517` |
| MCP 工具规模与注入覆盖 | `src/agent-mcp.js` `MCP_TOOLS` 70 个工具、声明文本约 101 KB（粗估 ≈ 2.5 万 token）；`src/pane-manager.js` `_agentMcpLaunchArgs` 仅 `claude`/`codex`/`omp`/`opencode` 四个适配器自动注入；`src/agent-mcp-config.js:95` `toolHintText` 通用提示 |
| 能力探测与模型网关 | `src/agent-mcp.js` `probe_agents`；`src/agent-probe.js`；`src/magpie.js`（Provider/Profile/模型切换） |
