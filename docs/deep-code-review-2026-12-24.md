# 深度代码审查：2026-12-24

基线：`b71d7b2`（`feat: add CLion and VS Code support and refine workbench UI`），开始时工作区干净。本轮继续检查核心生命周期、终端输出缓冲、前后端状态与集成模块；确认 2 项新问题，均已修复并补充回归测试。

## 结论摘要

| # | 严重度 | 问题 | 位置 |
| --- | --- | --- | --- |
| 1 | P2 | 长时间运行的窗格在重启持续失败时，旧的 `startedAt` 会反复清零重试计数，导致自动重启不再停止 | `src/pane-manager.js:2240-2251,2353-2385` |
| 2 | P3 | 挂起窗格的超大单块输出在尾部截断时可能拆开 UTF-16 代理对，恢复后显示 U+FFFD | `public/src/pending-output.js:23-36` |

## 1. [P2] 自动重启重试计数会被旧的启动时间清零

位置：`src/pane-manager.js` 的 `PaneManager.restart` 与 `_scheduleAutoRestart`。

触发：开启 `autoRestartPanes`，某个窗格已经运行超过 30 秒后异常退出；自动重启时 `_startPaneProcess` 持续同步失败（例如启动时因环境或可执行文件错误抛出）。

原因：
- `_scheduleAutoRestart` 用 `if (pane.startedAt && Date.now() - pane.startedAt > 30000) pane.autoRestartAttempts = 0;` 在新一次重启前重置“健康运行”的重试预算。
- `restart` 在终止旧进程、准备启动新进程前没有清空 `pane.startedAt` / `pane.rootPid`。同步启动失败不会执行 `_startPaneProcess` 成功路径中的 `startedAt = Date.now()`，因此失败重调度时仍看到旧窗格超过 30 秒的 `startedAt`。
- 结果：每次失败后 `autoRestartAttempts` 被重置为 0，重试永不超过 3 次，违背“连续 3 次失败后停止”的承诺；旧 `rootPid` 也会残留在退出状态中。

修复：先完成旧进程清理，再将 `pane.rootPid` 置空、`pane.startedAt` 置 0，之后才开始新进程启动；这样 `_scheduleAutoRestart` 不会把失败的新尝试误认为“长期健康运行”。保留旧进程清理时对启动时间和 PID 的归属校验。

回归测试：`tests/auto-restart.test.js` 新增 `failed restart does not reuse the previous run start time to reset retries`，验证失败重启后 `startedAt/rootPid` 清空且重试计数不被重置。

## 2. [P3] 挂起输出的尾截断可能拆开代理对

位置：`public/src/pending-output.js:23-36`（`PendingOutputStore.append`）。

触发：窗格视图挂起时收到单块超过 `maxChars` 的输出，且尾部截断边界落在 supplementary code point（如 emoji）的高/低代理项之间，例如 `maxChars=2`、输出 `AB😀C`。

原因：`only.slice(-this.maxChars)` 按 UTF-16 code unit 截断，可能留下孤立的低代理项；恢复窗格时该字符串被直接写入终端，显示为替换字符。

修复：截断前检查边界两侧 code unit；若前一个是高代理项且当前是低代理项，则跳过边界处的低代理项保留完整码点尾部；若限制过小无法容纳完整码点，则丢弃该码点而不是产生非法字符串。

回归测试：`tests/pending-output.test.js` 新增 `PendingOutputStore trims without splitting surrogate pairs`，覆盖完整保留、跳过被切断代理项和单字符上限三种边界。

## 已验证与审查边界

- 相关既有测试与新增回归测试：`node --test tests/pending-output.test.js tests/auto-restart.test.js` 8 项全部通过，0 失败。
- `npm.cmd run check`：160 个文件语法检查通过；514 项测试，511 通过、3 跳过、0 失败。
- `task_verify` 在新增测试审阅前按策略保持 `unverified`。
- 并行审查覆盖：`src/pane-manager.js`、`src/server.js`、`src/daemon.js`、`src/processes.js`、`src/identity.js`、`public/app.js`、`public/src/*.js`、`src/magpie.js`、`src/embit.js`、`src/ccs.js`、`src/agent-management.js`、`src/github.js`、`src/git-changes.js`、`src/project-files.js`、`src/file-store.js`，其余候选未达到可复现缺陷标准，未列为问题。
- 审查基于当前源码；GitNexus 索引停留在 `0edcdec`，仅作辅助上下文，所有结论均回到源码核对。
