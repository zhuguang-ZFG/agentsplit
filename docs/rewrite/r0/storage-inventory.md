# R0 持久化与数据结构清单

基线：`83d9b94`　数据根目录：`<AGENTSPLIT_HOME>`（默认 `~/.agentsplit`）。

## 核心持久化文件

| 文件 / 目录 | 版本 | 归属模块 | 说明 / 迁移风险 |
|---|---|---|---|
| `settings.json` | 无显式 version，归一化兼容 | `src/settings.js` | 设置、快捷键、Webhook、SSH 主机；旧文件缺字段按默认补齐 |
| `client-prefs.json` | 1 | `src/client-prefs.js` | 当前工程与最近工程；路径规范化 |
| `panes.json` + `panes.json.lock` + `*.bak` | 2 | `src/pane-manager.js` | 窗格、会话恢复、布局来源；含锁与恢复快照 |
| `project-workspaces.json` | 2 | `src/project-workspaces.js` | 工作区布局与窗格；已有 1→2 迁移 |
| `task-board.json` | 2 | `src/task-board.js` | 任务、活动、审阅、依赖、模板；已有 1→2 迁移 |
| `workbench.json` | 1 | `src/workbench-store.js` | 今日重点、跨日重点、固定工具 |
| `workbench-notes.json` | 1 | `src/workbench-store.js` | 工程便笺，按工程 key 存储 |
| `memory/<hash>.json` | 1 | `src/capabilities/memory-store.js` | 项目记忆与验收元数据（`verification.key/startedAt`） |
| `memory/global.json` | 1 | `src/capabilities/memory-store.js` | 全局记忆 |
| `knowledge/`（Markdown） | 无版本（文件格式） | `src/capabilities/knowledge-base.js` | 用户编辑的知识文档与 `learned/<工程hash>/<key>.md` 自动验收笔记 |
| `knowledge-history/` | 内部 JSON | `src/capabilities/knowledge-base.js` | 知识库编辑历史 |
| `automation.json` | 1 | `src/automation-store.js` | 自动化规则、运行、投递记录 |
| `inbox-rules.json` | 1 | `src/features/inbox-rules.js` | 通知规则与历史 |
| `root-groups.json` | 1 | `src/features/root-groups.js` | 工程根目录分组 |
| `project-budgets.json` | 1 | `src/project-budgets.js` | 项目预算与用量覆盖 |
| `team-sync-trust.json` | 1 | `src/features/team-sync.js` | 团队同步信任状态 |
| `remote-workspaces.json` | 1 | `src/remote-workspaces.js` | 远程工作区、角色、并发 |
| `remote-sync-cache.json` | 1 | `src/remote-sync.js` | 远程同步缓存 |
| `remote-jobs/` | 内部文件 | `src/remote-jobs.js` | 远程作业记录 |
| `comparison-archive.json` | 内部 JSON | `src/comparison-archive.js` | 并行对比归档 |
| `delegation-archive.json` | 内部 JSON | `src/delegation-archive.js` | 委派归档 |
| `agent-collab.json` | 内部 JSON | `src/agent-collab.js` | 多 Agent 协作记录 |
| `session-history.json` | 内部 JSON | `src/session-history.js` | 会话历史 |
| `eval-snapshots.json` | 内部 JSON | 诊断/评估快照 | 快照记录 |
| `webhook-outbox.json` | 版本化存储 | `src/webhook-outbox.js` | Webhook 重试队列 |
| `snippets.json` | 内部 JSON | `src/snippets.js` | 代码片段 |
| `templates.json` | 内部 JSON | `src/templates.js` | 布局模板 |
| `model-policy.json` | 1 | `src/agents/model-policy.js` | 角色模型策略 |
| `project-profiles.json` | 内部 JSON | `src/features/magpie-routes.js` | 工程 Profile 映射 |
| `ccs-imports.json` | 内部 JSON | `src/features/magpie-routes.js` | CC Switch 导入记录 |
| `agent-updates.json` | 内部 JSON | `src/agent-versions.js` | Agent 版本/更新缓存 |
| `window-state.json` | 内部 JSON | `electron/main.js` | 窗口位置与缩放 |
| `daemon.json`、`web-session.json` | 运行时状态 | `src/daemon.js` / `src/server.js` | 端口、PID、token（**不得复制到夹具**） |
| `audit.jsonl` | JSON Lines | `src/audit.js` | 写操作审计，含 `reqId`、actor、摘要 |
| `daemon.log`、`magpie.log` | 文本日志 | 守护/网关 | 运行日志 |
| `agent-mcp/` | 提示与配置 | `src/agent-mcp-config.js` | MCP 启动提示、注入文件 |
| `agent-runtimes/` | 运行时文件 | `src/agents/*` | 启动器生成脚本与配置 |

外部数据源（不归 `<AGENTSPLIT_HOME>` 所有，但客户端会读写）：

- Magpie：`~/.config/magpie/providers.json`、`profiles.json`；
- CC Switch：`~/.cc-switch/` 及 `ccs-imports.json` 关联记录；
- Embit：项目 `.embit` 配置与凭据文件；
- 各 Agent CLI 的会话文件与用户配置目录；
- Git 仓库与其 `.git` 目录（不写入配置根目录的存储）。

## 迁移与兼容原则

1. 保留现有文件名、版本号与公开字段，优先做兼容读取，不在第一轮切换文件格式。
2. 知识库 Markdown 是用户资产：迁移工具只校验与备份，不自动重写正文或 frontmatter。
3. `JsonStore` 继续承担原子写、串行写、版本迁移、损坏隔离与写失败回滚；新 `packages/persistence` 必须保持这些语义。
4. 所有迁移都要有旧样例、幂等性、失败回滚与“旧版本仍可读”测试。
5. `panes.json.lock` 与 `daemon.json`、`web-session.json` 属于运行时状态，不进入数据迁移夹具。

## 夹具

测试用旧数据样本位于 `docs/rewrite/r0/fixtures/v0.1.35/`，为合成脱敏数据；夹具说明见该目录 `README.md`。
