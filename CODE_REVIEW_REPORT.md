# 深度代码审查报告（历史归档）

> **归档说明（2026-12-24）**：本文件记录的是提交 `1b00e1e` 时期的历史审查结论，仅作归档参考，不代表当前代码状态。此后项目已按审查结论完成多轮修复与功能增强（包括以 `85586b5` 为基线的第四轮修复：`.gitignore` 感知的搜索与分页、文件写入回滚、GitHub GraphQL / Actions REST 游标分页、Git fetch / pull / 分支删除、通知应用内跳转、上下文桥、Worktree 并行窗格、Webhook 推送、SSH / Docker 远程终端、配置导入导出、窗格输入锁与多客户端 resize 协调、Claude 会话分叉、macOS arm64 打包与 ESLint `no-undef` / `no-unused-vars` 加固等）。当前功能与接口请以 `README.md` 与测试套件为准；本报告中的问题清单不再逐项维护。

**审查对象：** 提交 `1b00e1e feat: add security module and various fixes`（已推送到 origin/main）
**审查日期：** 2026-12-22
**说明：** 本报告取代之前那份不准确的审查结论。本次逐文件核对了 `1b00e1e` 的全部源码 diff（41 个源码/测试文件，2464 行）以及被误提交的 `tmp/`。

> **后续处理状态（2026-12-23）**
> - 已通过 `d41ff86`、`22f17e0`、`d889982` 关闭：`tmp/` 跟踪（当前历史已移除并忽略）、窗格锁原子刷新与非法锁宽限、`maxBuffer` UTF-8 字节计数与截断边界、413 分块上传连接重置、daemon `onFatal` 退出码、串口缓存键与 TTL、Magpie panel origin 清理、进程识别、二进制检测及遗留标记。
> - 本轮继续修复：过期锁接管改为先隔离并核对 token 再重试创建；超限上传的排空阶段增加 2 秒上限；前台与 daemon 入口启用不可恢复 `uncaughtException` 的 `failFast` 关机策略。
> - **仍需人工确认：** 曾泄露的 API Key 必须已在服务端吊销/轮换；GitHub 远程旧对象/缓存不在仓库内可验证范围。确认后可按需清理本地不可达旧对象：`git reflog expire --expire=now --all && git gc --prune=now`。

---

## P0 — 阻断级：凭据泄露与仓库污染（必须立即处理）

### 1. 明文 API Key 已经提交并推送到 GitHub
- 文件：`tmp/omp-models.before.yml:1197`（`apiKey: sk-pJb…`，此处不复述完整值）
- 位于提交 `1b00e1e`，已推送到 `origin/main`（`zhuguang-ZFG/agentsplit`）。
- **动作：** 立即吊销/轮换该 key（视为已泄露）；随后从仓库与历史中删除该文件。

### 2. 上一提交误纳入 169 个 `tmp/` 文件（16007 行、2.0 GB 工作目录）
- `tmp/localquant-import-stage/.venv/**`（第三方 site-packages、.pyc）
- `tmp/task-verification-policy.before.json`（本机其他项目根的路径与检查命令）
- `tmp/linux-baselines-contact.png`（114 KB 二进制）等探针脚本
- 原因：提交前执行了 `git add -A`，而 `.gitignore` 没有 `/tmp/` 条目。
- **建议修复：**
  ```bash
  git rm -r --cached tmp
  printf '\n# Local scratch\n/tmp/\n' >> .gitignore
  git add .gitignore && git commit -m "chore: untrack tmp scratch directory" && git push
  ```
  如需从历史彻底清除（公开仓库应做）：
  `git filter-repo --path tmp --invert-paths`（或 BFG），然后 force-push，并通知协作者重新克隆。

---

## P1 — 逻辑缺陷（真实可触发）

### 3. 窗格状态锁互斥不完整（`src/pane-manager.js`）
1. **锁刷新不是原子写**：`_writePaneStateLock('w')` 直接截断重写 `panes.json.lock`（`src/pane-manager.js:281-283, 325`）。并发实例读到空/半截 JSON 时 `_readPaneStateLock` 返回 `{ invalid: true }`（`:292`），`_paneStateLockIsStale` 将其直接判为 stale（`:297`），于是删除仍在续期的锁并接管。
2. **持有后永不复核**：`_ownsPaneState()` 第一行 `if (this.paneStateLockHeld) return true;`（`:310`）。锁被接管（休眠/挂起 > 120s、其他实例接管）后，原进程仍继续写 `panes.json` 和 `pane-history/`，互斥失效。
- **建议：** 刷新改用临时文件 + rename 原子替换；`invalid` 不要立即判 stale（要求 mtime 超过宽限期）；`_ownsPaneState` 在已持有时定期/每次校验 token，不匹配则降级为只读。

### 4. `runCommandCapture` 的 maxBuffer 以 UTF-16 字符数而非字节计（`src/command-launch.js:158`）
- `stdout.length` 是字符数，调用方按字节传 `maxBuffer`（如 GitHub diff/log 的 `maxBytes`）；多字节内容下实际允许的字节数可达上限的 3–4 倍。与 Node `execFile` 的字节语义不一致。
- 连带：`truncateUtf8`（`src/github.js:128`）按字节切片后直接 `toString('utf8')`，切在多字节字符中间会产生 U+FFFD。
- **建议：** 用 `Buffer.byteLength` / `Buffer.concat` 计数；`truncateUtf8` 回退到完整字符边界。

### 5. 413 处理可能在响应写完前销毁 socket（`src/server.js:724-725, 137-138`）
- `res.on('finish', () => req.socket?.destroy())` 在请求体尚未被客户端发完时立刻 destroy，常见结果是客户端收到 ECONNRESET 而非 413 响应体。已设置 `Connection: close` 时 Node 会自行优雅关闭，额外 destroy 反而可能截断响应。
- 现有测试（`tests/features-api.test.js:98`）只覆盖单一 fetch 场景，不足以证明所有 HTTP 客户端都能收到 413。
- **建议：** 移除显式 `destroy()`（或延后到 socket 的 `'close'`/空闲后），让 `Connection: close` 生效；补一个带大请求体、分块发送的回归测试。

### 6. 崩溃/异常可观测性与容错策略
- `installProcessErrorGuards`（`src/server.js:346-382`）默认吞掉非可恢复的 `uncaughtException` 并继续运行（60 秒内 5 次才触发 `onFatal`）。在未重建状态的情况下继续服务有状态损坏风险，属于需要明确记录的设计取舍。
- `bin/agentsplit-daemon.js:61` 的 `onFatal` 调 `shutdown()`，最终 `process.exit(0)`：异常致命退出被报告为成功退出码，掩盖故障。

### 7. 其他低风险点
- `serialPortCache`（`src/embit.js:1167-1206`）：缓存键只有 powershell 路径、不含 `env`；TTL 从命令开始计时，慢命令完成后已过期。
- `magpiePanelOrigin`（`electron/main.js:1344`）是永不清理的模块级变量：Magpie 面板关闭后，该 origin 仍保留 `clipboard-sanitized-write` 权限，直到应用重启。
- `isLikelyDaemonProcess`（`src/daemon.js`）在 Windows 只比对映像名；PID 被同名的其他 Electron 开发进程复用时仍可能误杀（已通过 `excludePids` 排除自身 Electron 进程，风险大幅降低但未消除）。
- `tests/server-fixes-b.test.js:203` 残留断点标记 `// @@CONTINUE@@`（无功能影响，建议删除）。
- `looksBinary` 对 0xFF 只扫描前 8 KB，对 NUL 全量扫描，口径不一致（不影响正确性，非 UTF-8 仍会因 `isValidUtf8` 判为只读）。

---

## 已核实为正确的修复（抽样确认）

- `electron/security.js` 三函数逻辑正确；`normalizeUpdateFeedUrl` 拒绝带凭据/非 https（除回环）URL。
- IPC 信任校验：`preload.cjs` 的 24 个通道与 `handleTrustedIpc` 注册集合一致；默认拒绝。
- xterm 6 的 `ILinkHandler.activate(event, text, range)` 第二参经核对确为 OSC 8 URI；`readTerminalRangeText` 的 1-based/0-based 换算是正确的。
- `parseFileUri` 拒绝远程主机与 UNC；`isWindowsNetworkPath` 拦截 `\\server`、`//server`、`\\?\UNC`、`\\.\pipe`。
- 批处理参数引号（`%VAR%`、`^`、`!`、`&`、`|`、引号与尾部反斜杠）有真实 `.cmd` shim 往返测试。
- Embit DPAPI 改异步后，全部调用点均已 `await`（`src/embit.js` 内与 `src/server.js` 的 2110/2154/2177/2186/2190/2195/2218 行）。
- 损坏存储文件保护（snippets/workspaces/templates/ccs history/profile bindings/agent sources）语义一致：只有 ENOENT 视为空，其余抛错不覆盖。
- 既有测试改动（daemon / identity / embit-config / terminal-input / worktrees / integration）均为契约变更后的合理更新，没有削弱断言。

---

## 结论

提交中的安全修复本身质量较高、测试覆盖充分（`npm test`：403 tests，400 pass / 3 skip / 0 fail），但 **P0 的凭据泄露与 tmp/ 误提交必须先处理**；P1 中的锁互斥缺陷与 maxBuffer 计数不一致建议在下一提交修复并补测试。
