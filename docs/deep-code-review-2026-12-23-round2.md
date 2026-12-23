# 深度代码审查（续）：2026-12-23 第二轮

基线：`028b264`，开始时工作区干净。AgentSplit `0.1.35`。本轮用八个并行只读审查切片覆盖此前几轮未深入或近期改动过的模块，并逐条回到源码复核；不重复已修复的问题。

审查切片：服务端/守护进程/Electron 信任边界；进程与 Shell 基础设施；窗格/会话/工作区状态与锁；Agent 集成；Git/GitHub/OSC/Kitty/命令标记；凭据/Magpie/工程文件/杂项存储；`public/src` 全部模块；`public/app.js` 的终端、窗格、布局、WebSocket 与启动区域。

基线测试：`npm.cmd test` 502 项，499 通过、3 跳过、0 失败（日志 `tmp/continue-review-test.log`）。

审查阶段未修改代码；随后按“完全修复”指令已修复全部 11 项并补充回归测试（见文末《修复记录》）。下面每条都已由主审对源码核实；未达到证据标准的候选已剔除（见文末）。

## 结论摘要

| # | 严重度 | 问题 | 位置 |
| --- | --- | --- | --- |
| 1 | P1 | 锁续期与接管之间存在 TOCTOU，可能产生两个持久化写入者 | `src/pane-manager.js:286-301,406-417` |
| 2 | P2 | 旧 PowerShell worker 的缓冲输出可能满足新请求 | `src/processes.js:675,729-790` |
| 3 | P2 | Kitty 直接传输 PNG 绕过像素上限 | `src/kitty.js:102,335-339` |
| 4 | P2 | 指定智能体的迟到响应会把界面切回旧工程并抢焦点 | `public/app.js:7142-7160,4619-4630` |
| 5 | P2 | 损坏的 `settings.json` 在下一次写入时被默认值覆盖 | `src/settings.js:327-338,347-369` |
| 6 | P2 | PR 行内评论、标签与审阅线程固定 100 条上限，无分页 | `src/github.js:895,906-916` |
| 7 | P3 | `revealFileLocation` 在异步启动失败时仍报告成功 | `src/open-file.js:250-260` |
| 8 | P3 | POSIX 根目录 `/` 作为工程路径时包含关系判断恒为 false | `public/src/workspace-model.js:34-44` |
| 9 | P3 | 调用方主动中止被包装成 `NETWORK` 错误 | `public/src/api.js:79-87` |
| 10 | P3 | 命令标记退出码未做范围校验 | `src/command-marks.js:21-26` |
| 11 | P3 | GitHub API 失败被折叠为空结果，不区分限流 | `src/github.js:903-936,1484-1498` |

---

## 1. [P1] 窗格状态锁续期可能覆盖新持有者的锁

位置：`src/pane-manager.js:286-301`（`_refreshPaneStateLock`）、`src/pane-manager.js:406-417`（续期定时器）；常量 `:87-88`（续期 30s、失效 120s）。

触发：实例 A 持有锁后被挂起（笔记本休眠、调试暂停）超过 120s；实例 B 启动并判定 A 的锁失效，将其隔离后创建自己的锁；A 恰好在 B 完成接管前读取到自己的旧 token，随后才执行改名写入。

原因：定时器先读锁校验 token，再调用 `_refreshPaneStateLock`，后者写临时文件并**无条件** `renameSync` 到规范锁路径。校验与替换之间没有原子性；一旦 B 的锁已就位，A 的续期会把它整体替换掉。

影响：A 与 B 同时认为自己拥有 `panes.json` 与 `pane-history/` 的写权限，各自原子写入完整快照，后写者覆盖先写者，可能丢失窗格与历史。窗口很窄（读与改名之间只有两次同步文件操作），但后果是持久化数据丢失。

证据：`_ownsPaneState` 的持锁分支只做读取校验（`:386-393`），续期路径（`:412`）在 `:293` 直接改名；没有任何“仍是我的锁”的条件替换。

建议：让续期在替换点具备所有权条件，例如先 `link` 临时文件到锁路径（已存在则失败）并在失败时降级，或引入带代次/租约目录的原子交换；接管方在隔离后创建锁时也要能发现被抢回的锁。回归可注入可控文件系统操作，在读取与改名之间完成接管。

## 2. [P2] 旧 PowerShell worker 的输出可能满足新请求

位置：`src/processes.js:675`（stdout 监听）、`:729-750`（`_killWorker`）、`:758-790`（`_onWorkerStdout`）、`:833`（设置 `pendingRequest`）。

触发：一次 worker 请求超时或被输出超限终止，`_killWorker` 杀掉旧进程；队列中的下一个请求随即启动新 worker 并设置 `pendingRequest`；旧进程管道中已缓冲的数据此时才被读出。

原因：`child.stdout.on('data', (chunk) => this._onWorkerStdout(chunk))` 不携带子进程身份；`_killWorker` 只把 `this.worker` 置空并杀进程，不移除旧监听；`_onWorkerStdout` 对任何收到的行都与**当前** `pendingRequest` 的 `prefix` 匹配。

影响：旧 worker 的 `@@SNAP@@`/`@@USAGE@@`/`@@CWDS@@` 行可能被当成新请求的应答，导致一次进程快照/端口归属使用旧数据。下一次轮询会自愈，但采样器状态与依赖该次结果的窗格归属会短暂错误。

建议：stdout 处理绑定子进程实例或代次（`if (this.worker === child)`），并在 `_killWorker` 中移除旧监听、清空旧缓冲；回归用一个假 worker 在重启后注入旧行。

## 3. [P2] Kitty 直接传输 PNG 绕过像素上限

位置：`src/kitty.js:102`（`isPng` 仅查签名）、`:335-339`（format 100 分支）；对照 `:341-345`（RGB/RGBA 分支强制 `maxPixels`）。

触发：agent 输出 `f=100` 的 Kitty 直接传输，PNG 合法但 IHDR 声明极大尺寸（如 100000×100000），压缩数据很小。

原因：PNG 分支只校验签名和压缩后字节数（`maxPngBytes`），从不解析 IHDR，也不检查宽×高。RGB/RGBA 路径则有 `width * height > this.maxPixels` 的拒绝。该模块的目标本身就是给没有 Kitty 支持的 xterm 做桥接，PNG 会被原样转发给渲染端的 image addon 解码。

影响：服务端内存有界（不 inflate），但渲染进程要解码声明巨大的图像，可能耗尽内存/CPU。相对模块自己声明的图像边界（`MAX_PIXELS = 4M`）是明显缺口。

建议：对 PNG 解析 IHDR（宽、高、位深、颜色类型），先拒绝超出 `maxPixels` 或非法块结构的输入，再存储/转发；保留现有压缩尺寸上限。

## 4. [P2] 指定智能体的迟到响应会切回旧工程并抢焦点

位置：`public/app.js:7142-7160`（`chooseAgentOverride`）、`:4619-4630`（`setFocus` 内的 `setProjectPath`）。

触发：在“指定窗格智能体”弹窗中选择后（请求在途），点击弹窗外部关闭，随后切换工程；PATCH 响应返回。

原因：响应处理只检查 `state.panes.has(paneId)`，随后无条件 `setFocus(paneId, { focusTerminal: true })`；`setFocus` 发现窗格属于另一个工程时会 `setProjectPath(targetProject, { silent: true })`。同类问题在 `restartPane` 中已用请求令牌 + 视图校验 + 工程比较修复，此处没有对应防护。

影响：用户主动切换到的工程被静默切回，焦点被抢走；同时用 HTTP 响应覆盖了可能更新的 WebSocket 窗格状态。

建议：请求开始时记录工程上下文与窗格对象，响应到达时若工程已变化或窗格已被删除则丢弃；合并 `agentOverride` 字段而不是整体替换窗格元数据。

## 5. [P2] 损坏的 settings.json 在下一次写入时被默认值覆盖

位置：`src/settings.js:327-338`（`loadSettings`）、`:347-369`（`writeSettings`）。

触发：`settings.json` 含无效 JSON（手动编辑出错、外部工具写坏），随后通过界面修改任一设置触发 `writeSettings`。

原因：`loadSettings` 对 **JSON 解析错误** 无论 `tolerateReadErrors` 取值都返回 `defaultSettings()`；只有读取错误（非 ENOENT）会在严格模式下抛出。`writeSettings` 的注释承诺“瞬时读取失败不得把补丁变成默认值+补丁”，但没有覆盖解析失败，于是默认值加补丁被原子写回，原文件内容丢失。

影响：用户所有自定义设置被静默重置，且无法从界面察觉。

建议：严格模式下区分“文件不存在”和“内容损坏”：解析失败应抛出明确错误（如 `SETTINGS_CORRUPT`），拒绝写入并提示用户；只读路径可继续回退默认值。

## 6. [P2] PR 行内评论、标签与审阅线程固定 100 条上限

位置：`src/github.js:895`（GraphQL `reviewThreads(first:100)`）、`:906-916`（REST `comments?per_page=100`、`labels?per_page=100`）。

触发：大型 PR 的行内评论、仓库标签或审阅线程超过 100 条。

原因：单页请求，无 `--paginate`、无 GraphQL 游标；行内评论解析后还再次 `.slice(0, 100)`。

影响：后续评论/线程/标签被静默丢弃，评论面板与线程解决状态不完整，可用的标签列表也可能缺项。

建议：REST 使用 `--paginate` 或显式翻页聚合；GraphQL 按 `pageInfo.hasNextPage/endCursor` 循环；若出于性能保留上限，应明确告知截断。

## 7. [P3] revealFileLocation 在异步启动失败时仍报告成功

位置：`src/open-file.js:250-260`；对照 `:59-75`（`waitForLaunch`）与 `:169-186` 的 `openFileLocation`。

触发：Linux 上没有 `xdg-open`，或 macOS 上 `open` 不可用。

原因：`spawn` 后立即挂空的 `error` 监听并 `unref`，不等待 `spawn`/`error` 事件，直接返回 `{ ok: true }`。`openFileLocation` 则等待启动结果。

影响：API 报告成功但没有任何窗口出现；用户与调用方都无法得知失败。

建议：与 `openFileLocation` 一致，完成 `waitForLaunch(child)` 后再返回成功，失败时返回明确错误。

## 8. [P3] POSIX 根目录作为工程路径时包含关系恒为 false

位置：`public/src/workspace-model.js:34-44`。

触发：工程路径为 `/`（容器、根目录打开的少见场景）。

原因：`String('/').replace(/\/+$/, '')` 得到空串，`!parent` 直接返回 false。Windows 盘根（`C:\` → `c:` 后以 `c:\` 前缀匹配）不受影响。

影响：`paneBelongsToProject` 认为根工程下的窗格都不属于该工程，窗格可能被错误过滤。属边缘场景。

建议：归一化时保留 POSIX 根为 `/`，并把它视为包含所有绝对路径。

## 9. [P3] 调用方主动中止被包装成 NETWORK 错误

位置：`public/src/api.js:79-87`。

触发：调用方通过 `signal` 主动取消 `apiFetch`。

原因：catch 只区分超时，其余一律包装为“无法连接到本地服务”（`code: 'NETWORK'`）。

影响：取消与连接故障无法区分，调用方可能弹出误导性错误提示。当前 `public/app.js` 尚未传入 `signal`，属潜在 API 契约问题。

建议：若取消来自调用方 signal，保留 `AbortError` 语义（或 `code: 'ABORTED'`）；仅内部超时映射为 `TIMEOUT`。

## 10. [P3] 命令标记退出码未做范围校验

位置：`src/command-marks.js:21-26`；消费方 `src/pane-manager.js:2506`、`public/src/terminal-command-marks.js:44-52`。

触发：shell 或恶意输出发送超长的 `OSC 133;D;<n>` 数字。

原因：`/^-?\d+$/` 通过后直接 `Number()`：超长数字串会得到 `Infinity` 或失真的大整数。`Number.isInteger(Infinity)` 为 false，窗格记录为 `null`，界面显示“已完成”而非失败；有限大整数则显示科学计数法。

影响：仅影响命令标记的显示与状态，不影响进程本身。

建议：限制为安全整数且合理范围（如 `0..255`，或至少 `Number.isSafeInteger`），超出时记为 `null` 并显式显示“未知”。

## 11. [P3] GitHub API 失败被折叠为空结果

位置：`src/github.js:903-936`（PR 详情的 `safeCall`）、`:1484-1498`（通知）。

触发：GitHub 配额耗尽（403）或网络失败。

原因：错误只转成通用字符串或被忽略，标签/线程/通知变成空数组，没有状态码、`Retry-After` 或重置时间。

影响：界面显示为空或泛化失败，用户无法知道是限流，可能重复触发请求。

建议：识别 403/429 与限流头，返回带重置时间的明确错误；部分失败在 UI 上标注而不是静默为空。

---

## 已复核为正常或证据不足而剔除

- **Magpie 日志行 64 Ki 上限与 UTF-8 解码**（`src/magpie.js:52-100`）：分块用 `StringDecoder`，按行组装后再脱敏；超长行整行丢弃，避免只保留密钥后缀。逻辑正确。
- **`028b264` Codex MCP 更新保护**：`existingForPreserve` 为对象而非数组，`validateMcpInput` 在未提供 env 时会复用现有值并重新写入 `--env`；“留空保留已有”成立；移除失败会重新确认条目是否仍在；添加失败会尝试恢复旧配置。未发现回归。
- **`5cfd3c5` Magpie 启动恢复**：`finishStart` 在返回前重新确认进程状态；`pendingRestartReason` 在启动完成后补发且去重。未发现回归。
- **剪贴板图片先解码后限长**（`src/clipboard-image.js:61`）：`/api/clipboard/image` 的请求体上限为 12 MiB（`src/server.js:1864`），解码后最多约 9 MiB，分配有界且短暂；不构成实际问题。
- **Magpie `webUrl` 在脱敏前捕获**（`src/magpie.js:1265-1266,1315`）：权威结论是刻意取舍而非缺陷——UI 需要用完整 URL 打开 Magpie 面板，若脱敏该 URL 将不可用；日志本身仍已脱敏。仅提示：若 Magpie 未来把令牌放进该 URL，会经状态接口暴露给所有本地客户端。
- **服务端/守护进程/Electron 信任边界**：独立安全审查逐文件覆盖 `src/server.js`、`src/daemon.js`、`bin/*`、`electron/main.js`、`electron/preload.cjs`、`electron/security.js`，未发现新的高置信问题。Host/Origin 校验、静态文件白名单、请求体上限、WS 鉴权、IPC 信任与更新源校验均有对应实现。
- **Agent 集成模块**（`agent-management`、`agent-sessions`、`agent-versions`、`omp-pi`、`catalog`、`manifest`、`ccs`、`herdr-channel`、`agentsplit-state-extension`）：未发现新的高置信问题。

## 验证与审查边界

- 每条保留的问题都由主审回到源码确认；子审查给出的行号与描述有出入时已更正或剔除。
- 只运行了测试基线（502 项，全绿），没有为候选问题构造可执行复现；严重度依据代码路径与影响判断，触发条件已逐条写明。
- 未做跨平台实机验证（审查环境 Windows），审查阶段未运行 UI smoke、未执行外部 GitHub 写操作。
- 审查阶段未提交修复；后续修复留在工作区待审阅。

## 修复记录（完全修复）

11 项均已按上述建议修复，并新增 `tests/deep-review-round2-regressions.test.js` 覆盖：

| # | 修复要点 | 位置 |
| --- | --- | --- |
| 1 | 锁续期改为核对 token 后仅刷新 mtime，不再覆盖规范锁文件；持锁写入前按需续租；接管隔离锁后重新校验新鲜度，刚续期的锁会恢复而非被丢弃 | `src/pane-manager.js` |
| 2 | worker stdout 监听绑定子进程身份，`_onWorkerStdout` 拒绝非当前 worker 的数据；终止 worker 时清空 stdout 缓冲 | `src/processes.js` |
| 3 | 新增 PNG 签名/IHDR/块边界解析，校验位深、颜色类型、压缩与交错字段，并在存储/转发前执行 `maxPixels` 限制 | `src/kitty.js` |
| 4 | 指定智能体响应到达时合并后续窗格状态；若请求期间工程已切换或窗格不属于当前工程，不再调用 `setFocus` 抢焦点/切工程 | `public/app.js` |
| 5 | 严格读取模式下 JSON 解析失败抛出 `SETTINGS_CORRUPT`（500），拒绝以默认值覆盖损坏设置；只读路径仍回退默认值 | `src/settings.js` |
| 6 | REST 行内评论/仓库标签按 `per_page=100` 逐页拉取；GraphQL `reviewThreads` 按 `pageInfo` 游标分页；超页上限返回截断标记 | `src/github.js` |
| 7 | `revealFileLocation` 等待 `waitForLaunch` 的 `spawn`/`error` 结果，失败返回 `REVEAL_FAILED` | `src/open-file.js` |
| 8 | 保留 POSIX 根 `/` 的归一化值，根工程包含所有绝对子路径 | `public/src/workspace-model.js` |
| 9 | 调用方 signal 中止保留为 `AbortError`/`ABORTED`，内部超时仍为 `TIMEOUT`，连接失败仍为 `NETWORK` | `public/src/api.js` |
| 10 | 退出码仅接受有符号 32 位安全整数，超长、溢出或非法文本记为 `null` | `src/command-marks.js` |
| 11 | 识别限流错误并返回 `rateLimited`/`RATE_LIMITED`/带有重置时间的错误文本；必要时通过 `gh api rate_limit` 补齐重置时间；PR 子请求失败记录 `apiErrors` 并在 PR 界面显示部分失败提示，分页截断也提示 | `src/github.js`、`public/app.js` |

修复后验证：

- `node --test --test-concurrency=1 tests/deep-review-round2-regressions.test.js`：11 项全部通过。
- 相关既有测试（`review-fixes-e`、`review-fixes`、`terminal-fixes-a`、`kitty`、`files`、`settings`、`workspace-model`、`command-marks`、`github`、`github-enhancements`、`pr-review-enhancements`）：99 项全部通过。
- `npm.cmd run check`：504 项，501 通过、3 跳过、0 失败。
- `npm.cmd test`（含集成测试）：513 项，510 通过、3 跳过、0 失败。
- `npm.cmd run test:ui`：Electron UI smoke 通过，无页面异常。
- `git diff --check`：通过。
- `task_verify run`：新增回归测试审阅并由下一轮基线接管后返回 `not-required`（无待执行配置检查）。
