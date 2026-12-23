# 深度代码审查（续）：2026-12-24 第二轮

基线：`9353b72`（`fix: harden auto-restart retries and pending output trimming`），开始时工作区干净。本轮继续检查 UI 弹窗/设置状态、终端搜索、Git/GitHub 集成、Agent 资源持久化与扩展写入；确认 5 项问题，均已修复。

## 结论摘要

| # | 严重度 | 问题 | 位置 |
| --- | --- | --- | --- |
| 1 | P2 | Embit 设置测试/诊断/凭据操作重建表单，静默丢弃未保存的模型与凭据草稿 | `public/app.js:14281`、`14495-14670` |
| 2 | P2 | 全窗格搜索在扫描过程中遇到实时输出时记录的行号可能失效，点击跳到错误行 | `public/app.js:3658`、`3768-3830`、`3880-3915` |
| 3 | P2 | GitHub 工程概览的 `remoteUrl` 未清理 URL query/fragment，可能泄露 token | `src/github.js:587-602` |
| 4 | P3 | Pi/OMP 状态扩展文件使用直接 `writeFileSync`，并发/中断时可能留下截断文件 | `src/omp-pi.js:302-365` |
| 5 | P4 | 快速打开/文件预览通过 `silent` 关闭时跳过 `onClose`，遗留定时器清理 | `public/app.js:6370`、`6477` |

## 1. Embit 设置表单草稿丢失

`renderEmbitSettings` 根据服务器 `embitStatus` 重建整个 Embit 表单。测试模型连接、运行本地诊断、加密/保存/清除凭据以及清除默认配置都会触发该重建；已有未保存的模型 ID、Base URL、Provider、API Key 环境变量名和 API Key 输入被旧服务器状态覆盖。

修复：新增 `preserveDraft` 选项，重建前读取当前表单草稿，重建时恢复全部字段；`saveKey` 成功后清空 API Key 输入（避免回显已保存密钥），其余操作保留草稿。

验证：通过临时 Electron/CDP 脚本拦截 Embit API，模拟已初始化工程，修改 5 个字段后分别点击“测试模型连接”和“运行本地诊断”，确认字段值保持不变（脚本已清理）。

## 2. 全窗格搜索实时输出导致行号错位

原搜索在分块之间 `await setTimeout(0)`，同时直接读取实时 xterm buffer；输出到来会追加或滚动/修剪回滚缓冲区，导致后续记录的行号与内容错配，点击结果时 `scrollToLine` 定位到错误行。

修复：
- 每个窗格搜索前同步快照 buffer 文本，再在快照上分块匹配，避免扫描期间混用不同版本的行号。
- 结果按钮携带结果索引，保存完整 `lineText`；点击时通过 `findTerminalBufferLine` 检查目标行文本，若输出导致行号移动则就近查找同文本行，找不到则提示重新搜索，不跳转到错误行。

回归测试：`tests/review-workspace-regressions.test.js` 新增 `terminal buffer line lookup finds shifted search result content`。

## 3. GitHub remote URL 泄露 query/fragment 凭据

`sanitizeRemoteUrl` 仅在 URL 带 username/password 时重建 URL；无 userinfo 但带 `?access_token=...` 或 `#fragment` 的 origin 会原样返回给 API/UI。现在统一移除 userinfo、query、fragment，并对 SCP 风格 `user@host:path` 也截去 `?`/`#` 后内容。

回归测试：`tests/github.test.js` 新增 `describeProjectGithub strips query and fragment secrets from remoteUrl`。

## 4. Pi/OMP 状态扩展非原子写入

`installGlobalStateExtensions` 与 `ensureAgentSplitExtension` 在检测内容变化后直接写目标文件；并发启动或中途退出可能留下截断的 `agentsplit-state-extension.ts`。改为使用 `writeFileAtomicSync`（临时文件 + 重试重命名 + 权限保留）。

既有 `tests/herdr.test.js` 的扩展安装/读取测试通过。

## 5. silent 关闭跳过定时器清理

`openQuickOpenModal` 的 `onClose` 负责清理搜索防抖 timer，但选择文件后使用 `close({ silent: true })` 跳过清理；`openFilePreviewModal` 的 `onClose` 负责清理放弃草稿确认 timer，跳转外部编辑器时同样跳过。现在在两处关闭前显式清理 timer（并清空预览的 `discardTimer`）。

## 验证结果

- 定向测试：`node --test tests/review-workspace-regressions.test.js tests/github.test.js tests/herdr.test.js tests/agent-management-codex-mcp.test.js tests/agent-management-skills.test.js`：60 pass，0 fail。
- `npm.cmd run check`：160 个文件语法检查通过；516 tests，513 pass、3 skip、0 fail。
- `npm.cmd run test:ui`：通过（无页面异常）。
- `node scripts/ui-a11y.mjs`：axe 0 violations；截图基线因动态侧栏内容与既有基线漂移未通过（workspace-1365 0.255%、settings 0.083%），本处未修改视觉基线。
- `task_verify` 因测试文件新增/修改按策略保持 `unverified`，待审阅。
- 审查基于当前源码；GitNexus 索引停留在 `0edcdec`，仅作辅助上下文。
