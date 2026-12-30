# R0 行为矩阵与重写对照验收表

基线：`83d9b94`　目的：在 R1 之前明确“什么不能被重写丢掉”。

状态说明：`基线已存在` 表示当前版本已有实现与测试；R3/R4 的新实现必须逐项达到“对等验收”，不能用新实现自行缩小范围。

| 域 | 现有能力 | 当前主要实现 | 当前验证资产 | 重写后对等验收 |
|---|---|---|---|---|
| 终端与窗格 | 6 窗格上限、分屏/拖动/最大化/关闭、PTY 输入输出、回放、断线重连、粘贴、搜索、链接、Kitty 图片、WebGL 降级、Shell 集成 | `src/pane-manager.js`、`src/server.js`、`public/app.js`、`src/command-marks.js` | `pane-replay`、`pane-headless`、`pane-history`、`pane-resources`、`command-marks`、`terminal-*`、`tests/integration.test.js`、`scripts/ui-smoke.mjs` | 真实 PTY + WS 回放逐字节/快照对等；6 窗格并发输入、重启、恢复、后台退出、WebGL 降级无回归 |
| Agent 适配 | 29 种内置 Agent、启动参数、MCP 注入、会话恢复、状态识别、程序状态扩展、外部会话恢复、版本与用量 | `src/catalog.js`、`src/shell.js`、`src/agent-*.js`、`src/agents/*` | `agent-probe`、`agent-sessions`、`agent-tools`、`agent-versions`、`herdr`、`identity`、`external-session-resume`、`opencode-*` | 适配器清单与启动/恢复/探测结果一致；新增 custom agent 能力不弱于 `agents.json` 现有字段；状态判定保持“不猜测” |
| 工程文件与搜索 | 侧栏树、懒加载、文件预览/编辑、冲突保护、ripgrep/Node 回退搜索、忽略规则、脚本运行、端口检测、快速打开 | `src/project-files.js`、`src/project-scripts.js`、`src/project-workspaces.js`、`src/ports.js` | `project-files`、`project-fixes-c`、`project-scripts*`、`files`、`ports`、`repo-map` | 10k 文件搜索基准不退化 >10%；路径逃逸/符号链接/BOM/冲突/截断行为逐项对等 |
| 任务与检查点 | 任务 DAG、状态、依赖、验收、审阅/修复任务、任务活动、检查点创建/差异/恢复、Worktree 分配 | `src/task-board.js`、`src/checkpoints.js`、`src/worktrees.js` | `task-review-loop`、`mcp-task-review`、`worktree-autonomy`、`worktrees`、`test/review-fixes-*` 中任务相关用例 | 任务/审阅/依赖/恢复/Worktree 串联测试与真实 Git 测试全通过；旧 task-board v2 数据可读 |
| Git、GitHub 与工程交接 | Git 状态/差异/暂存/提交/Stash/合并冲突/预检；GitHub PR/Issue/Actions 分页、评论、审阅、通知；项目摘要与交接 | `src/git-changes.js`、`src/github.js`、`src/features/github-routes.js`、`public/src/github-*.js` | `git-changes`、`github*`、`pr-review-enhancements`、`merge-desk`、`review-git-regressions`、`integration.test.js` | 真实本地 remote 与 GitHub CLI/HTTP 注入测试对等；游标分页、截断、失败回退与写入权限不丢 |
| 个人工作台与知识库 | 今日重点/跨日/今日完成、任务与便笺、快捷工具/固定、工程记忆、Markdown 知识库读写/历史/搜索、验收笔记自动写入 | `src/workbench-store.js`、`src/workbench-focus.js`、`public/src/workbench-*`、`src/capabilities/experience.js`、`knowledge-base.js`、`memory-store.js` | `workbench` 相关 UI smoke、`task-learning`、`memory-center-knowledge`、`delegate-claim-route` | 重点跨日/冲突/撤销、便笺冲突、知识库读写与自动笔记路径/去重/不覆盖行为对等 |
| 自动化与自主运行 | 自动化规则/事件/投递、Goal→Plan→Run、审批决策、重规划、步骤验收、预算与人工升级 | `src/automation.js`、`src/autonomy/*`、`src/project-budgets.js` | `automation*` 相关用例、`orchestrator*`、`replan*`、`plan-validator`、`llm-planner`、`project-budgets` | 状态机、并发锁、失败重试、人工介入、预算与验收失败路径对等；旧运行数据可恢复 |
| Magpie、NewAPI、CCS、Embit | 内置 Magpie 网关、Provider/Profile、模型路由策略、NewAPI 渠道/模型/测试、CCS 导入、Embit 配置/凭据/会话/检查 | `src/magpie.js`、`src/newapi.js`、`src/ccs.js`、`src/embit.js`、`src/features/magpie-routes.js` | `magpie*`、`ccs`、`embit-*`、`features-api`、`round4-*` | 所有现有 HTTP 行为、密钥脱敏、回滚/导入/测试超时预算对等；不得泄露 token/key |
| 远程工作区 | 远程 SSH/Docker 配置、角色/并发、队列、健康探测、文件同步、远程作业、MCP 远程工具 | `src/remote-*.js`、`src/features/remote-*.js`、`src/agents/delegation-handoff.js` | `remote-fleet`、`remote-workspaces`、`remote-terminals`、`review-reliability`、`round4-collab-remote-webhook` | 队列/并发/超时/失败切换/路径校验对等；脱敏与远程命令安全检查不可弱化 |
| MCP、CLI 与协议 | `agentsplit` CLI、`agentsplit-mcp` stdio、REST 桥、工具 profile 过滤、写限流、只读知识库、长轮询等待 | `src/agent-mcp.js`、`src/mcp-extra-tools.js`、`src/capabilities/profiles.js`、`src/daemon.js`、`bin/*` | `agent-tools`、`capability-profiles-memory`、`mcp-integration-tools`、`ws-batch`、`daemon`、`delegate-claim-route` | 工具清单和参数/错误返回对等；MCP 只读边界、profile 过滤、写限流、stdio 并发/取消不回归 |
| 桌面壳与更新 | Electron 窗口/多窗口、托盘、全局快捷键、更新状态、守护进程看门狗、便携版打包、本机快捷方式 | `electron/*`、`bin/agentsplit-daemon.js`、`scripts/release.mjs`、`scripts/update-local.ps1` | `electron-multi-window`、`electron-fixes-d`、`full-review-desktop-ui`、`server-observability`、`scripts/verify-local-build.mjs` | Windows 免安装/NSIS 安装、自动更新、守护恢复、快捷方式路径对等；`buildId`/版本信息正确 |
| 设置、国际化、可访问性 | 设置持久化/导入导出、双语词条、主题与终端主题、快捷键、通知、片段/模板 | `src/settings.js`、`public/src/features/locale.js`、`public/src/locales/*`、`public/src/shortcuts.js` | `settings`、`shortcuts`、`snippets`、`templates`、`notification`、`ui-a11y`、`ui-contrast` | 设置默认值/迁移/导入回滚对等；英文中文切换完整；axe 0 严重违规、颜色对比度 ≥4.5:1 |
| 安全与运维 | 回环默认、token/只读范围、Host/Origin/CSP、沙箱、审计 JSONL、诊断包、敏感信息脱敏 | `src/server.js`、`src/audit.js`、`src/diagnostics.js`、`electron/security.js`、`src/secret-store.js` | `audit`、`diagnostics`、`server-observability`、`protect-*`/相关 review 回归用例、`integration.test.js` | 安全测试全通过；审计不记录正文/密钥；诊断包脱敏；非回环无 token 必须拒绝 |

## 跨域不可退让约束

1. 本地回环与 token 鉴权默认不变；MCP 工具不得绕过服务端权限。
2. 终端输出、回放、快照与重连协议不能丢 seq/截断语义。
3. 用户数据（`<AGENTSPLIT_HOME>`、Markdown 知识库、项目配置、Magpie/CCS）不得被迁移过程静默破坏。
4. 所有“写入用户文件/启动外部进程/恢复检查点/推送 Git”操作保持审计与确认边界。
5. 现有 922 项单元/回归检查与 9 项 `integration.test.js` 作为迁移对照；断言只允许随已评审的行为等价变化更新。

## R0 状态

- [x] 行为域与源码/测试映射完成
- [x] 路由与 WS 清单已生成
- [x] 数据与夹具清单已生成
- [x] 性能基线已测量并写入 `performance-baseline.json`
- [x] 发布/回滚流程记录完成
- [x] 测试、UI smoke、a11y/对比度、打包校验记录完成（见 `baseline-report.md`）
