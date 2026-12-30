# v0.1.35 数据夹具

基线提交：`83d9b94`（AgentSplit 0.1.35）。

这些文件是**合成并脱敏**的旧数据样本，用于 R1–R5 的兼容性与迁移测试；不包含真实用户的路径、主机、令牌、会话或内容。字段形状来自 v0.1.35 的持久化校验逻辑与当前运行目录的文件结构。

| 文件 | 对应持久化文件 | 说明 |
|---|---|---|
| `settings.json` | `<AGENTSPLIT_HOME>/settings.json` | 默认设置与快捷键结构 |
| `client-prefs.json` | `<AGENTSPLIT_HOME>/client-prefs.json` | 当前工程与最近工程 |
| `panes.json` | `<AGENTSPLIT_HOME>/panes.json` | v2 pane 会话恢复结构 |
| `project-workspaces.json` | `<AGENTSPLIT_HOME>/project-workspaces.json` | v2 工作区布局与窗格 |
| `task-board.json` | `<AGENTSPLIT_HOME>/task-board.json` | v2 任务与活动日志 |
| `workbench.json` | `<AGENTSPLIT_HOME>/workbench.json` | 今日重点、跨日重点与偏好 |
| `workbench-notes.json` | `<AGENTSPLIT_HOME>/workbench-notes.json` | 工程便笺 |
| `memory-project.json` | `<AGENTSPLIT_HOME>/memory/<project-hash>.json` | 项目记忆与验收元数据 |
| `automation.json` | `<AGENTSPLIT_HOME>/automation.json` | 自动化规则/运行/投递 |
| `remote-workspaces.json` | `<AGENTSPLIT_HOME>/remote-workspaces.json` | 远程工作区与角色 |
| `knowledge/example.md` | `<AGENTSPLIT_HOME>/knowledge/example.md` | 用户 Markdown 文档 |
| `knowledge/learned/82fbba42f9eaf7fe/3f461100e2356e4fe995e7e0.md` | 自动验收笔记 | `D:/example/project` + `npm test` 的确定性路径 |

未放入夹具的敏感/运行时文件：`daemon.json`、`web-session.json`、`agent-updates.json`、`audit.jsonl`、`daemon.log`、`magpie.log`、锁文件与 `*.bak`。它们的格式在 `../storage-inventory.md` 中登记；需要测试时在隔离目录生成，不复制真实文件。
