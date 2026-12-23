# 深度代码审查（续）：2026-12-24 第三轮

基线：`39617c0`（`fix(ci): restore node-gyp-compatible tar and harden stash test paths`），开始时工作区干净。本轮复查最近变更与高风险运行路径，包括渲染器交互、服务端/窗格生命周期、Git/GitHub/Agent 集成及 Electron 守护进程；确认 3 项问题，均已修复并补充回归测试。

## 结论摘要

| # | 严重度 | 问题 | 位置 |
| --- | --- | --- | --- |
| 1 | P2 | 无法解析的 HTTPS remote 在回退清理时仍保留 `user:password@` | `src/github.js:599-603` |
| 2 | P2 | 快捷键匹配优先使用物理 `event.code`，非 QWERTY 键盘上按可见字母会触发错误快捷键 | `public/src/shortcuts.js:113-123` |
| 3 | P2 | “停止后台守护并退出应用”未等待进行中的守护恢复，可能遗留刚拉起的守护进程/终端 | `electron/main.js:1083-1098` |

## 1. 畸形 remote URL 泄露内嵌凭据

位置：`src/github.js` 的 `sanitizeRemoteUrl`。

触发：工程的 `origin` 是无 userinfo 但端口非法的 URL，例如 `https://alice:secret@example.com:bad/repo.git`。`new URL()` 抛出异常后，`catch` 只截去 `?`/`#`，原样保留 `alice:secret@`；`describeProjectGithub` 会把该值作为 `remoteUrl` 返回给渲染端。

修复：异常分支同样按 scheme 去除 authority 中的 userinfo（`^([a-z][a-z0-9+.-]*:\/\/)[^/]*@`），并保留原有 query/fragment 清理。

验证：`tests/github.test.js` 新增 `describeProjectGithub strips credentials from malformed remote URLs`，断言返回值与序列化结果均不含用户名、密码、query token 与 fragment。

## 2. 非 QWERTY 键盘快捷键回归

位置：`public/src/shortcuts.js` 的 `normalizeEventKey`。

触发：上一轮为修复 `Shift+数字` / Option 字符问题改为始终优先 `event.code`。在 Dvorak 等键盘布局上，按可见的 `P` 键产生的物理 code 可能是 `KeyK`，导致配置的 `Ctrl+Shift+P` 被解析成 `Ctrl+Shift+K` 而不触发。

修复：优先用 `normalizeKey(event.key)`（保留键盘布局的可见字母/数字/功能键）；仅当 `event.key` 不可用（如 `Shift+1 => "!"`、Option 字符 `π`）时回退到 `event.code`。

验证：`tests/shortcuts.test.js` 保留 `Shift+数字`、Option 字符与 Numpad 回归断言，新增非 QWERTY 标签/物理 code 不一致的匹配与不匹配断言。

## 3. 停止守护与恢复任务竞态

位置：`electron/main.js` 的 `stopDaemonProcess`。

触发：`startDaemonWatchdog` 的恢复任务正在 `ensureDaemonServer()` 中拉起新守护时，用户点击“停止后台守护并退出应用”。旧实现先从 `daemon.json` 读取 PID 再执行停止，可能读到旧/空信息；稍后恢复任务拉起的守护进程不会被停止，导致退出后遗留后台守护与终端进程。

修复：停止前先等待 `daemonRecoveryInFlight` 落定，再读取最终的 `daemon.json` 并停止对应 PID；如果恢复失败且没有守护信息，仍返回原有的 `{ ok: false }`。

验证：`tests/full-review-desktop-ui.test.js` 新增 `stopping the daemon waits for an in-flight recovery and shuts down the final PID`，验证停止操作等待恢复完成后关闭最终 PID。

## 其他审查记录

- 并行审查覆盖渲染器（`public/app.js`、`public/src/*.js`）、服务端与运行时（`src/server.js`、`src/pane-manager.js`、`src/processes.js`、`src/daemon.js`、`src/kitty.js`、`src/osc.js`、`src/shell*.js`、存储模块）以及 Git/GitHub/Agent/Electron 集成模块，其余候选未达到可复现缺陷标准，未列为问题。
- 候选 `refreshGithubNotifications` 全局请求去重可能影响通知弹窗手动刷新，复核发现通知弹窗使用独立的 `apiFetch('/api/github/notifications?refresh=1')`，全局函数仅有后台/初始化/可见性调用，不存在该用户路径竞态，已排除。
- Kitty 增量 APC 解析器相对上一版做了随机分块差分对比（普通文本、多 APC、分块 transfer、非 G 的 APC、超大未终止载荷等），输出与回复一致。
- Codex/Embit 异步会话读取器与同步版本做了临时目录差分验证（缺失目录、重复/畸形条目、其他工程过滤、大文件尾部与 symlink），结果一致。
- 依赖审计：`npm audit --omit=dev --audit-level=moderate` 为 0；完整 `npm audit` 仍有 1 个 dev-only `tar` high 告警，受上游 `node-gyp` 兼容性约束（已撤回不兼容的 `tar@8` override），CI 门禁明确只覆盖生产依赖。

## 验证结果

- 定向测试：`node --test tests/github.test.js tests/shortcuts.test.js tests/full-review-desktop-ui.test.js` 全部通过。
- `npm run lint`：通过。
- `npm run check`：525 tests，522 pass、3 skip、0 fail（ESLint + 语法检查通过）。
- `npm test`：534 tests，531 pass、3 skip、0 fail。
- `task_verify`：本轮变更修改了测试验证输入（`tests/github.test.js`、`tests/shortcuts.test.js`、`tests/full-review-desktop-ui.test.js`），按策略保持 `unverified`，待审阅后由下一轮基线接管。
