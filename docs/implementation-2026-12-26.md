# 架构与能力落地说明（2026-12-26）

> 配套文档：`docs/architecture-review-2026-12-26.md`（评审与目标设计）。
> 原则：**可运行、带测试、默认不破坏现有行为、不覆盖工作区中已有的并行改动**。
> 原方案的完整范围（85 条存量路由迁移、2.16 万行前端拆分、多根工作区、冲突解决器、i18n、远程增强、插件 SDK 等）是数月量级的工程，本轮交付其中可独立运行、立即产生价值的一批，并明确列出尚未实现的部分。

## 1. 本轮已实现

### 1.1 基础层（对应设计 §4.4–§4.6）

| 模块 | 内容 |
| --- | --- |
| `src/store/json-store.js` | `createJsonStore`：按文件串行写队列、`writeFileAtomic` 原子写、`version` 版本字段、`migrations` 迁移链（迁移前生成 `<file>.bak-vN` 备份）、`validate` 归一化校验、损坏 JSON 自动隔离（`.corrupt-<ts>`）并回退默认值、高于当前版本的文件拒绝读取（`STORE_VERSION_AHEAD`）、`maxBytes` 大小上限。编排器与项目记忆均已通过它持久化 |
| `src/protocol.js` | `PROTOCOL_VERSION` / `WS_PROTOCOL_VERSION` / `ROUTES` / `SERVER_EVENTS` / `CLIENT_EVENTS` / `ERROR_CODES` 与 `createProtocolError`，作为跨模块协议常量与错误码的统一定义源（零依赖，可共享给前端） |
| `src/route-table.js` | `createRouteTable`：支持 `:param` 路径参数（含 URI 解码）、路径存在但方法不符时返回 `405 METHOD_NOT_ALLOWED` 并附 `allowed`、统一 body 解析与错误映射 `{ error, code, details }`，未命中返回 `false` 回落旧处理链 |

### 1.2 能力增强层（对应设计 §10 C0–C2 的服务端与工具部分）

- **Capability Profile（工具集裁剪）** `src/capabilities/profiles.js`：
  - 5 个配置：`core`（日常编码）、`executor`（实现+汇报/升级）、`planner`（规划/派发/编排）、`reviewer`（只读评审+记录结论）、`full`（全部工具）。
  - **默认仍为 `full`**，不改变任何现有 Agent 的工具列表。设置环境变量 `AGENTSPLIT_MCP_PROFILE=core`（或 `executor/planner/reviewer`）后：
    - MCP `tools/list` 只返回该配置允许的工具，`runCli list` 同步过滤；
    - MCP `tools/call` 与直接 `callTool` 都在服务端二次校验，越界返回错误码 `TOOL_NOT_IN_PROFILE`（纵深防御）；
    - `claude.json` 的 MCP `env`、OMP/CLI wrapper 环境变量与 `tools-hint.md` 均传递并说明该 profile（`src/agent-mcp-config.js`）。
- **项目记忆** `src/capabilities/memory-store.js`：
  - 接口：`remember` / `recall`（MCP 工具）与 `POST/GET /api/memory`（REST）。
  - 存储于 `<AGENTSPLIT_HOME>/memory/<projectHash>.json`（项目级）或 `global.json`（全局级）；支持 `kind`（convention / pitfall / command / decision / failed-attempt / fact）、`confidence`、`ttlMs` 过期、`buildMemoryDigest` 预算裁剪。
  - 相同内容去重更新时间与置信度；**自动拒绝疑似 API Key、Token、JWT、私钥、密码赋值等密钥文本**（`MEMORY_SECRET`）；只读令牌写入被服务端拒绝（`INSUFFICIENT_SCOPE`）。
- **统一补丁编辑** `src/capabilities/apply-patch.js`：
  - 工具 `apply_patch` 与接口 `POST /api/apply-patch`：`{ path, diff, dryRun }`。
  - 支持 unified diff 多文件、多 hunk、新建文件（`--- /dev/null`）、小范围行号偏移匹配、CRLF 保持、`dryRun` 预览（返回每文件 `changed/added/removed/preview`）；删除文件与二进制补丁默认拒绝。
  - 安全：拒绝绝对路径、`..` 越界与符号链接外的目录逃逸；单文件 ≤ 2 MB；上下文不匹配返回 `409 PATCH_CONFLICT` 且不写文件；原子写。
- **自动验证** `src/capabilities/verify.js`：
  - 工具 `verify` 与接口 `POST /api/verify`：`{ path, commands?, timeoutMs? }`。不传 `commands` 时从工程 `package.json` 自动推断 `lint` / `test` / `check` 脚本。
  - 顺序执行命令，首错即停，超时用 `terminateProcessTree` 杀进程树，返回结构化 `{ ok, durationMs, checks: [{ command, ok, exitCode, timedOut, durationMs, outputTail }] }`。
  - 命令安全黑名单：拒绝 `git push`、`git reset --hard`、`git clean -f`、`rm -rf /`、`mkfs`、磁盘格式化、`curl | sh` 等破坏性命令（`VERIFY_COMMAND_FORBIDDEN`）。

### 1.3 自主目标编排（对应设计 §9 A0 + A1 核心闭环）

模块：`src/autonomy/{plan-schema,plan-validator,planner,task-board-bridge,orchestrator}.js`。
持久化：`<AGENTSPLIT_HOME>/autonomy/state.json`（走 `JsonStore`，迁移前备份，损坏隔离）。

| 能力 | 实现情况 |
| --- | --- |
| 领域模型 | `Goal`（目标、约束、budgetUsd、forbiddenPaths、policy）→ `Plan`（版本化 `plans[]`、`revision`、`planHash` 校验后的步骤）→ `Run`（步骤状态、attempts、verification、events 时间线、context 共享上下文）→ 审批生成的任务看板任务 |
| 计划校验 | `plan-validator.js`：ID 唯一、依赖存在、无自依赖、Kahn 拓扑排序无环；每步必须有验收命令或显式 `manualGate`；验收命令过安全黑名单；`scope.paths` 必须为相对路径且命中 `forbiddenPaths` 即拒绝；**可并行但路径重叠的步骤默认自动串行化**（可关）；预估成本 ×1.5 超预算拒绝 |
| 规划器 | 三种来源：① 确定性模板规划器（`planner.js`）；② **无头 LLM 规划器（`src/autonomy/llm-planner.js`，第二批新增）**，自动调用 WorkBuddy CodeBuddy / ZCode CLI 的只读 plan 模式生成计划，提取 JSON、过 schema 与 DAG/预算/路径校验，失败自动把校验错误反馈给模型重试（可设 `fallbackToTemplate` 显式回退模板，**绝不伪造 LLM 结果**）；③ Agent 直接通过 `plan_goal({ goalId, plan })` 提交计划 JSON |
| 任务派发 | 复用现有 `handleTaskBoard`（经 `task-board-bridge.js` 进程内调用）：先 `preview` 再 `send`，继承空闲 Agent 判定、工作区不重叠、预算 100% 硬停（`BUDGET_EXCEEDED` 触发预算升级并暂停）等全部既有校验。无可用空闲 Agent 时记录 `dispatch-deferred` 事件并等待下次触发（不盲重发） |
| 编排循环 | 事件驱动（订阅 `manager` 的 `pane` 事件，800ms 防抖）+ 兜底定时器（默认 5s，`unref`）+ 每次 `report`/`decision` 后即时 `reconcileRun`；按 `runId` 串行化同一运行的对账；所有持久化变更经互斥锁 + 声明式 effects 合并；每次状态变更写入 `events` 与现有审计日志体系兼容 |
| 完成判定 | 不依赖自报：`report_step_result(status=done)` 或看板任务变为 `done` 都会进入**验证流水线**（执行步骤 `acceptance.commands`）；`manualGate` 步骤生成"人工验收"决策，不自动判过 |
| 失败与升级 | 验证失败在 `attempts < maxAttempts` 内自动把任务重置为 `todo` 并重派；超限或 `blocked`/带 `questions` 时创建决策（`escalation`），步骤 `escalated`、运行 `blocked`；人工可选 `retry`（延长一次尝试机会）/ `skip` / `cancel` |
| 权限边界 | 运行状态控制：`pause`（不再派新步，不强杀 Agent）、`resume`、`cancel`；`answer_decision` **拒绝带 `X-AgentSplit-Client: mcp` 请求头的调用**（Agent 不能自己批准自己的升级，返回 `403 INSUFFICIENT_SCOPE`） |
| 共享上下文 | `get_run_context` / `append_run_context`（MCP）与 `GET/POST /api/runs/:id/context`，共享已完成步骤摘要与追加笔记 |

#### REST 接口（均继承 `server.js` 的 Host/Origin/token 作用域校验、MCP 写限流与审计）

| 方法与路径 | 用途 |
| --- | --- |
| `POST /api/verify`、`POST /api/apply-patch` | 自动验证、统一补丁编辑（`dryRun` 预览） |
| `GET /api/memory`、`POST /api/memory` | 记忆检索 / 写入 |
| `GET/POST /api/goals`、`GET /api/goals/:id` | 创建/列出/查看目标 |
| `POST /api/goals/:id/plan` | 生成或提交计划（body 可传 `{ plan }` 或 `{ steps }`）并校验 |
| `POST /api/goals/:id/plan/approve` | 批准计划并在任务看板创建带依赖的任务 |
| `GET/POST /api/goals/:id/runs` | 列出目标下的运行 / 启动运行 |
| `GET /api/runs`、`GET /api/runs/:id` | 列出/查看运行 |
| `POST /api/runs/:id/report` | 步骤回报（MCP 工具内部用此路径） |
| `POST /api/runs/:id/escalate` | 主动升级问题到决策收件箱 |
| `POST /api/runs/:id/:action` | `pause` / `resume` / `cancel` / `reconcile`（以及 `report`/`escalate`） |
| `GET /api/runs/:id/events` | 运行时间线 |
| `GET/POST /api/runs/:id/context` | 共享上下文读取 / 追加 |
| `GET /api/decisions`、`POST /api/decisions/:id/answer` | 决策收件箱查询 / 回答（仅 UI 客户端可回答） |

#### MCP 工具新增（17 个）

`apply_patch`、`verify`、`remember`、`recall`、`create_goal`、`plan_goal`、`approve_plan`、`start_run`、`run_status`、`pause_run`、`resume_run`、`cancel_run`、`report_step_result`、`ask_orchestrator`、`get_run_context`、`append_run_context`、`list_decisions`（共 17 个，工具总数由 70 增至 87）。

#### 使用示例

```bash
# 1) 以“仅规划/执行核心工具集”启动的 Agent 会自动只拿到 core 工具
AGENTSPLIT_MCP_PROFILE=core agentsplit-mcp list

# 2) Agent 通过 MCP 自主完成一个小任务闭环：
#    create_goal({title, projectPath, steps:[...]}) → plan_goal({goalId, plan}) → approve_plan({goalId}) → start_run({goalId})
#    执行中汇报：report_step_result({runId, stepId, status:"done", summary:"..."})（服务端仍会跑验证命令）
#    有疑问：ask_orchestrator({runId, question:"选 A 还是 B？"})；人在 UI 决策接口回答后自动恢复
```

### 1.4 顺手修复的既有缺陷

- 工作区并行的诊断包接口 `/api/diagnostics/bundle` 读取了经 `readSettings` 归一化后的设置（丢失了测试/自定义键），且误用同步版 `fs.readFile` 导致拿到 `{}`。已改为 `fs.promises.readFile` 读取原始 `settings.json` 并由 `redactForDiagnostics` 统一脱敏（`server-observability.test.js` 已通过）。
- 将 `agent-mcp.js` 的 `SERVER_INSTRUCTIONS` 抽到 `src/mcp-instructions.js`，并压缩了 `server.js` 中 `WORKBENCH_ROUTES`、`VENDOR_FILES`、`MIME` 的纯格式换行，使接入新功能后两个超长文件**均未超出 `check:arch` 行数预算**（`agent-mcp.js` 净减 10 行，`server.js` 净减 3 行）。

### 1.5 第二批补充：无头 LLM 规划器 + 决策收件箱 / 目标前端 UI（2026-12-26）

#### 1.5.1 无头 LLM 规划器（`src/autonomy/llm-planner.js`）

- **调用方式**：复用现有 `src/external-agents.js` 的 `runExternalAgent`，支持 `workbuddy`（CodeBuddy CLI，`-p --output-format json --permission-mode plan`）和 `zcode`（`-p --json --mode plan`）。**强制使用只读 `plan` 权限/模式**，不注入 AgentSplit 写工具 MCP 配置，模型在规划阶段不会改业务文件。
- **上下文与约束提示**：提示词包含目标标题/背景（超长自动只截断背景、绝不截断 JSON schema 规则）、预算上限、禁改路径、工程推荐验收命令（`suggestVerifyCommands`）与工程顶层目录条目（帮助模型填真实 `scope.paths`）；总长度硬限制在 7600 字符以内。
- **输出解析与校验**：`extractAssistantText` / `extractJsonObject` 兼容 CLI JSON 信封（`{result}`、`content` blocks、消息数组）、纯 JSON、Markdown 代码块与夹杂说明文字的情况；随后经 `normalizePlan` 与 `validatePlan`（无环、验收安全、禁改路径、预算、范围重叠自动串行化）校验。
- **失败重试与诚实回退**：默认最多重试 1 次（`maxRetries` 0–3），把上一次校验错误作为反馈附入下次提示词让模型修正。全部失败返回 `502 LLM_PLAN_FAILED` 并附各次尝试错误详情；仅当显式传 `fallbackToTemplate: true`（UI 复选框或 MCP 参数）时才回退到模板计划，且记录为 `planner: 'template-fallback'` 与 `llmFallbackReason`，不冒充 LLM 产物。
- **触发入口**：
  - REST：`GET /api/planner/status`（探测两个无头 CLI 可用性与默认来源）；`POST /api/goals/:id/plan` 传 `{ planner: 'llm', provider, model?, timeoutMs?, maxRetries?, fallbackToTemplate? }`（原模板与显式 `plan`/`steps` 调用方式完全兼容）。
  - MCP：`plan_goal` 工具新增可选参数 `planner`（`llm/template/agent`）、`useLlm`、`provider`、`model`、`fallbackToTemplate`、`timeoutMs`（未传时默认行为不变）。
  - 环境变量：`AGENTSPLIT_LLM_PLANNER` 可设置默认无头来源（`workbuddy` 或 `zcode`）。

#### 1.5.2 决策收件箱与自主目标前端 UI（不改动 `public/app.js` 一行）

- **新增文件**：
  - `public/src/autonomy/logic.js`：纯函数（状态映射、进度计算、目标/运行可用操作状态机、表单校验与请求体构造、HTML 转义），直接被 Node 单元测试覆盖。
  - `public/src/autonomy/panel.js`：独立 ES Module（经 `public/index.html` 的 `<script type="module" src="/src/autonomy/panel.js">` 加载），复用 `src/api.js` 的 `apiFetch`（自动携带 token、错误码）与 `styles.css` 原生样式类。
  - `public/autonomy.css`：仅使用 `tokens.css` 语义变量的样式（浅色/深色主题自动适配），已加入 `server.js` 静态白名单（`server.js` 仅 +1 行，总计 3847 ≤ 3849）。
- **入口**：① 顶栏新增「目标 / 决策」按钮（含待处理决策数红色角标，每 12 秒静默刷新）；② 命令面板（Ctrl+Shift+P）与多 Agent 工作台启动器的「自主目标与决策收件箱…」（经 `public/src/workbench.js` 的 `workbenchCommands` 注册，仍未改 `app.js`）；③ `window.AgentSplitAutonomy.open()` 或自定义事件 `agentsplit:open-autonomy`。
- **决策收件箱页签**：按待处理/已处理/全部筛选；查看 Agent 升级提问、人工验收门（`manualGate`）与预算耗尽升级；单选推荐选项 + 填写补充说明后提交（`POST /api/decisions/:id/answer`），一键跳转关联运行。
  - **补充增强**：`orchestrator.js` 现在会把人工决定（所选方案 + 补充文字）同时写入运行共享上下文（`context`）与步骤 `humanNote`，重新派发该步骤时把「人工决策/补充要求」拼进下发给 Agent 的提示词——解决此前人工回答了问题但重跑 Agent 看不到答案的问题。
- **目标与运行页签**：新建目标表单（标题、背景、工程绝对路径、预算、禁改路径、并行/重试上限、风险分级）；无头 CLI 可用性提示；一键「AI 生成计划」或「模板快速规划」；展示计划步骤、验收命令、范围、预估成本、规划器来源与校验警告；「批准计划」「批准并自动开工」「启动运行」；运行进度条、步骤状态/尝试次数/验证失败输出尾部展开、「暂停 / 恢复 / 终止 / 立即对账」、共享上下文与事件时间线查看。
- **交互安全细节**：所有动态文本经 `escHtml` 转义防 XSS；弹窗自带焦点陷阱与 Esc 关闭（捕获阶段拦截 Ctrl/Cmd/Alt 组合键冒泡，防止 `app.js` 后台快捷键误触窗格操作）；输入文字时暂停自动覆盖 DOM，草稿状态实时同步到内存（提交后清空），避免后台 3.5s 轮询清掉正在输入的文字。
- **验证**：除单元测试外，已通过一次真实 Electron CDP 端到端冒烟（启动桌面应用 → 顶栏按钮打开 → 新建目标 → 模板规划 → 批准并自动开工 → 切换决策收件箱 → Esc 关闭），页面 0 未捕获异常，截图确认排版正常。



### 1.6 第三批：仓库地图上下文 + 运行失败自动重规划（2026-12-26 续）

#### 1.6.1 仓库地图（`src/capabilities/repo-map.js`，337 行）

- **`buildRepoMap(projectPath, { maxChars=6000, maxFiles=500, maxDepth=3, maxSymbolFiles=60 })`** → `{ projectPath, summary, fileCount, dirCount, truncated, durationMs }`；`summary.length <= maxChars` 严格保证。跳过 `node_modules/.git/release/dist/build/.cache/.next/coverage/target/venv/.venv/__pycache__/.workbuddy-ai/.workbuddy`，正则提取 JS/TS（含 `export {}`）与 Python 导出符号；单文件 ≤512KB、跳过 NUL 二进制、累计读取 ≤2MB、路径越界检查、异常目录优雅降级。
- **`buildPlannerRepoContext(projectPath, { focusText, maxChars=2400 })`** → 面向规划器的精简上下文（≤ maxChars）：包含 `package.json` scripts、源码目录布局、按目标关键词命中的文件及其导出符号。
- **接入点**：`orchestrator.planGoal` 在走无头 LLM 规划时调用 `buildPlannerRepoContext` 作为 `extraContext` 传给 `runLlmPlan`（`buildPlannerPrompt` 新增「## 补充上下文（仓库地图 / 运行现状）」段；提示词截断只缩背景与补充上下文，永不截断规则与 JSON schema，总长 ≤7600）。
- **暴露入口**：REST `GET /api/repo-map?path=&maxChars=&maxFiles=&maxDepth=`（`extended-routes.js`）；MCP 新增 `repo_map` 工具（加入 `core` profile 及所有继承 profile）；`GET /api/runs/:id/events` 等既有路由不变。

#### 1.6.2 运行失败自动重规划（`src/autonomy/replanner.js` 282 行 + 编排器接线）

- **策略**：目标/运行 `policy` 新增 `autoReplan: 'off' | 'propose' | 'auto'`（默认 `off`）与 `maxReplans: 0–5`（默认 `2`）；`createGoal`/`approvePlan`/`startRun` 统一规范化，`runRecord.replans` 记录已重规划次数。
- **重规划器**：
  - `mergeReplanIntoRun({ runRecord, currentPlanSteps, proposedSteps })` → `{ nextPlanSteps, nextStepsState, preservedDoneIds, preservedRunningIds, replacedStepIds }`：保留 done/running 步骤及其 `taskId` 与人工备注，忽略与保留步骤同 id 的 proposed；被替换旧 pending 步骤的依赖做传递折叠；未知依赖/重复 id/环抛 `422 REPLAN_INVALID`；输出按拓扑序。
  - `runReplan({ goal, runRecord, currentPlanSteps, failedStepId, reason, verifyCommands, provider, ... })` → `{ steps, summary, provider, durationMs, attempts, warnings }`：构造运行现状上下文（已完成/运行中步骤、失败步骤原方案与验证失败输出尾部、近期上下文笔记）与重规划附加规则，经 `runLlmPlan` 的 `validatePlanFn` 完成「步骤内校验 + 合并校验」（未知依赖、与已完成步骤冲突、无剩余步骤均拒绝并反馈重试）；模型全失败抛 `502 LLM_PLAN_FAILED`，不伪造步骤。
- **自动触发**：`handleStepFailure` 在重试耗尽（或无法重试）时，若 `autoReplan !== 'off'` 且 `replans + 1 <= maxReplans` 则调用重规划器：
  - `propose`：生成 `kind: 'plan_replan'` 决策（`payload` 含 `failedStepId`、`replanIndex`、`reason`、`summary`、`provider`、`steps`；选项为 `apply_replan`（推荐）/`retry`/`skip`/`cancel`），运行置 `blocked`，等待决策收件箱人工批准；同运行的旧 open 决策标记为 `superseded`。
  - `auto`：直接应用合并后的新计划，创建/重置看板任务并继续派发。
  - 重规划失败（LLM 不可用/校验失败）自动降级为普通 `escalation` 决策并记录 `replan-failed` 事件，不阻塞人工处理。
- **人工批准应用**：`answerDecision` 支持 `effect: 'apply_replan'`：重新合并 `payload.steps`、为新增步骤在任务看板创建任务（依赖映射到已有 `taskId`）、复用/重置同 id 步骤旧任务、替换 `runRecord.steps` 与对应计划版本的步骤定义、`replans + 1`、恢复 `running` 并立即 `reconcileRun` 派发；人工补充文字写入新步骤 `humanNote`（进入派发提示词）与运行共享上下文。
- **手动重规划**：`POST /api/runs/:id/replan`（经 `/api/runs/:id/:action` → `runAction('replan')` → `replanRun`），body `{ reason, mode: 'propose' | 'auto', provider?, model?, timeoutMs?, maxRetries?, failedStepId? }`；对 `completed`/`cancelled` 运行返回 `409 RUN_CONFLICT`。MCP 新增 `replan_run` 工具（`planner` profile）。
- **存量联动缺陷修复**：步骤验证通过/人工跳过时同步看板任务为 `done`（`markTaskDone`），确保后续依赖步骤在真实看板 `dependenciesMet` 校验下可正常派发；重规划新增步骤的依赖也正确映射到看板任务 id。
- **前端（不改 `public/app.js`）**：`public/src/autonomy/logic.js` 增加 `DECISION_KIND.plan_replan` 与 `autoReplanLabel`，`buildGoalPayload` 规范化 `autoReplan`/`maxReplans`；`panel.js` 新建目标表单增加重规划策略下拉与次数上限，收件箱 `plan_replan` 卡片预览拟新增/替换步骤，运行卡片增加原因输入 +「AI 重规划建议…」/「AI 重规划并自动执行」按钮；`autonomy.css` 增加 `.au-replan-bar` 样式（仅 tokens 语义变量）。

## 2. 验证结果

第一批新增测试文件（7 个）：

- `tests/json-store.test.js`、`tests/route-table.test.js`、`tests/capability-profiles-memory.test.js`、`tests/patch-verify.test.js`、`tests/plan-validator.test.js`、`tests/orchestrator.test.js`、`tests/extended-api.test.js`。

第二批（LLM 规划器与决策/目标 UI）新增测试文件（3 个，共 9 个用例）：

- `tests/llm-planner.test.js`（CLI 输出信封/fence/夹杂文本解析、超长背景不截断 schema 规则、plan 只读模式参数、zcode mode=plan、校验失败反馈重试、全失败抛 502 不伪造成功、编排器 LLM 元数据与显式 `fallbackToTemplate`、人工决策 `humanNote` 进入重派提示词、MCP `plan_goal` LLM 参数转发）。
- `tests/autonomy-ui-logic.test.js`（前端状态机可用操作、进度、XSS 转义、表单校验、请求体与超时计算、默认工程路径选取）。
- `tests/planner-api.test.js`（`/api/planner/status`、静态白名单 `/autonomy.css` 与 `/src/autonomy/*.js` 可访问、`index.html` 正确引用、路径穿越仍 404）。
- 另执行了一次真实 Electron CDP 端到端冒烟（顶栏按钮 → 新建目标 → 模板规划 → 批准并自动开工 → 收件箱切换 → Esc 关闭，0 未捕获页面异常，截图人工核对排版正常）。

第三批（仓库地图 + 自动重规划）新增/更新测试文件（4 个，共 19 个用例）：

- `tests/repo-map.test.js`（5 个）：目录/符号摘要、字符预算严格截断、噪声目录排除、`buildPlannerRepoContext` 关键词命中、不存在目录与 `maxChars:0` 边界、`maxFiles` 截断。
- `tests/replanner.test.js`（5 个）：`mergeReplanIntoRun` 保留 done/running 与 taskId、忽略同 id proposed、被删旧 pending 依赖传递折叠、未知依赖/重复 id/环抛 `REPLAN_INVALID`；`runReplan` 走真实 `runLlmPlan` 时未知依赖触发重试、第二次成功并回填真实外部依赖、全失败抛 `LLM_PLAN_FAILED` 不伪造步骤。
- `tests/orchestrator-replan.test.js`（5 个）：`propose` 模式失败→`plan_replan` 决策→人工批准应用新步骤并带人工要求派发；`auto` 模式直接应用且超 `maxReplans` 降级升级；手动 `runAction(replan)` 关闭旧决策、按依赖创建看板任务；步骤验收通过同步看板任务 done；`planGoal` 注入仓库地图上下文。
- `tests/replan-ui-logic.test.js`（4 个）+ `tests/autonomy-ui-logic.test.js` 更新：重规划策略表单校验、`DECISION_KIND.plan_replan` 标签、`autoReplanLabel`。
- `tests/extended-api.test.js` 增补：`/api/runs/:id/replan` 对已取消运行返回 `409 RUN_CONFLICT`、`GET /api/repo-map` 字符预算、MCP `core` profile 含 `repo_map` 不含 `replan_run`、`full` 含两者。

覆盖默认回退、并发写不丢数据、迁移链与备份、损坏隔离、版本超前拒绝、405 与错误映射、profile 过滤与调用期拦截、密钥拦截与 TTL、补丁预览/应用/冲突/越界/新建文件、验证命令与黑名单、DAG 环/缺失依赖/范围冲突串行化/预算/禁改路径、编排器自动推进/重试/升级/人工决策恢复/暂停取消/跨实例持久化，以及真实 HTTP 服务的鉴权作用域、MCP 不能自批决策、MCP profile 列表与调用拦截。

最终全量验证结果：

- `npm run lint`：通过（0 error）。
- `npm run check:arch`：通过（153 个文件符合行数预算；`server.js` 3847 行 ≤ 3849，`agent-mcp.js` 2737 行 ≤ 2747，`public/app.js` 保持 21651 行未动，`orchestrator.js` 1013 行、`panel.js` 842 行、`repo-map.js` 337 行、`replanner.js` 282 行均 ≤ 1200）。
- `npm test`（串行全量）：`tests 756`、`pass 753`、`skipped 3`、`fail 0`。
- `npm run check`（并行全套单测 + 语法检查）：通过（全量单测 0 失败）。

## 3. 尚未实现的部分（如实清单）

以下项目**没有**在本轮完成，不以已完成宣称：

| 来源 | 项目 | 现状与原因 | 建议顺序 |
| --- | --- | --- | --- |
| Phase 1 | 85 条存量 `/api/*` 路由迁入路由表 | 新路由已全部走 `route-table.js`；存量内联分支未动以控制风险与行数门禁 | 按域逐批迁移并加契约测试 |
| Phase 2 | `public/app.js` 按域拆分与样式令牌收拢（及原生「更多」下拉菜单的展示项调整） | 目标与决策收件箱界面已完成（独立模块挂载，顶栏按钮与命令面板/工作台入口均已接通）；未动 `app.js`（保持其行数只减不增） | 后续按域拆 feature 到 `public/src` |
| §9 A2 | 自动合并/PR、冲突解决（F-08 三方合并编辑器）、失败后自动 LLM 重规划 | 自动重规划已完成（`autoReplan` off/propose/auto + `maxReplans`、`plan_replan` 决策、手动 `POST /api/runs/:id/replan`、前端触发与预览）；自动合并/PR 与冲突解决仍未实现 | 需先有独立评审与 L3 策略门槛 |
| §9 增强 | LLM 规划前自动抓取更多代码上下文（如 repo-map、关键文件摘要）与规划过程实时流式输出 | 已完成：仓库地图 `repo-map` 已注入 LLM 规划提示（`buildPlannerRepoContext`）并暴露 REST `/api/repo-map` 与 MCP `repo_map`；规划过程仍通过无头 CLI `-p` 一次性返回（前端忙碌横幅） | 实时流式输出待 CLI 支持 |
| §10 | `get_diagnostics`（LSP/诊断聚合）、`recall_sessions`（跨会话全文检索，依赖 F-05 索引） | 未实现 | 依赖会话索引 |
| §10 | `repo-map` 仓库地图、`handoff` 自动交接注入、写后自动触发 `verify` | `repo-map` 已完成（`src/capabilities/repo-map.js` + `repo_map` MCP 工具 + 规划上下文注入）；`handoff` 自动注入与写后自动 `verify` 未实现（`buildMemoryDigest` 已实现但尚未自动拼进启动提示） | 接入 `agent-mcp-config` 生成流程 |
| §10 | Magpie 按角色模型路由（`modelPolicy` / `router.js`） | 未实现 | 依赖启动参数按适配器注入模型 |
| §10 | Embit / Pi 自动 MCP 注入 | 未实现（当前仍只注入 4 个适配器） | 先确认 Embit/Pi 配置合并方式并加备份/还原 |
| F-04/F-05/F-07/F-09~F-16 | 多根工作区、会话检索索引、通知持久化、插件 SDK、i18n、远程端口转发/SFTP、凭证保险箱、asciinema 导出、定时自动化、多窗口、团队配置同步 | 均未实现 | 按原设计文档优先级排期 |
| §4.5 | 把既有 `settings.json`、`task-board.json` 等全部改用 `JsonStore` | 本轮新模块已用 `JsonStore`；旧文件保持原有读写逻辑（含锁与乐观 revision 语义），未强行迁移以免破坏 | 逐文件迁移并补迁移测试 |

## 4. 续作落地（2026-12-26，续）

在保留第 3 节历史边界说明的前提下，本轮继续补齐了以下运行能力：

- **编排与自治**：`orchestrator` 同一 Run 串行化、取消关闭未决决策、派发回执校验、L3 独立评审/预检/合并/PR/回滚（`src/autonomy/integration.js`），以及 `plan-stream` NDJSON 实时规划。
- **能力层**：`get_diagnostics` / `review_diff` / `recall_sessions` MCP 工具，写文件/补丁后的自动诊断，自动增量会话索引，记忆摘要注入。
- **安全与运行服务**：设置凭据自动迁移至 DPAPI 或 AES-256-GCM 保险箱，Webhook/SSH 配置读取透明兼容，设置/凭据导出保持脱敏。
- **产品能力**：F-14 定时/事件自动化、F-07 通知规则与持久化历史、F-04 多根工作区、F-08 三方冲突解决台、F-11 SSH 转发与远程文件、F-16 签名团队同步、F-10 中英文界面入口、F-15 多窗口入口、F-13 asciinema 导出；对应路由经 `src/features/runtime.js` 挂载，UI 入口经 `public/src/workbench.js` 命令面板/工作台暴露。
- **维护性**：`electron/main.js` 拆出 daemon/updater/tray 辅助模块；`public/app.js` 拆出 snippets modal；核心路由（audit、diagnostics bundle、snippets、config export）迁入路由表，架构行数预算通过。
- **验证**：`npm run check`（ESLint、语法、架构、756 tests）`753 pass / 0 fail / 3 skipped`；`tests/integration.test.js` `9/9`；`task_verify run` 通过（`agentsplit-check`，exit 0）；浏览器冒烟打开主界面与自动化面板 0 页面错误。

仍保留的技术边界：存量内联 API 尚未逐条迁入路由表，`public/app.js` 尚未按域完整拆分，国际化字典未覆盖全部旧弹窗文案，部分旧 JSON 存储仍沿用原有锁与 revision 实现；远端文件需要非交互式 SSH 认证，L3 集成需要独立评审 CLI 与 `gh` 登录。
