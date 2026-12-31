# AgentSplit 交接文档

> 最后更新：2026-12-31  
> 分支：`main` · 当前运行时代码基线：`567700e`（remote / automation / OSC 7501 / Embit 会话索引迁移收口）
> 产品说明见 `README.md`；架构评审见 `docs/architecture-review-2026-12-26.md`；实现记录见 `docs/implementation-2026-12-26.md`；Rust 迁移记录见 `docs/rewrite/native-migration.md`。

## 1. 当前状态

- 应用版本：`0.1.35`。
- **2026-12-31 Rust 迁移交接（基线 `e0c7be2`）**：
  - 2026-12-31 收口 `9bdf948`：remote / automation / OSC 7501 / Embit 会话索引与窗格身份跟踪已提交并推送；`npm run native:check` 全量通过（fmt / 严格 Clippy / 工作区测试，含真实 PTY、HTTP/WS、自动化路由、Embit 会话读取与 pane baseline 测试）；release server / desktop 已重建，`scripts/native-smoke.mjs` 的 server 与 desktop（启动、鉴权 API、随包资源、MCP、gracefulExit）均通过；桌面与开始菜单快捷方式已回读并指向 `D:\Users\cmd\target\release\agentsplit-desktop.exe`，更新前备份在 `tmp/local-shortcuts/20261231-095300-634-9bdf948/`。`task_verify run` 对改动 Rust 文件返回 `unverified`（项目检查仅覆盖 JS 路径），新增测试基线待审阅后由下一轮接管；视觉与真实交互仍未验收。
  - 2026-12-31 评审修复 `567700e`：Windows 通过 `fsutil hardlink list` 拒绝硬链接会话索引；小索引改为有损 UTF-8 解码；pane 会话写入使用进程 generation/createdAt 原子复核（`update_runtime_if_process`），避免重启竞态；新增 2 项测试。重跑 `npm run native:check` 通过（中途 `session_history::tests::index_sessions_reuses_unchanged_files_and_recall_finds_terms` 偶发失败一次，单独运行与整轮重跑均通过）；release server / desktop 已重建并通过 server / desktop smoke；快捷方式回读仍指向 `D:\Users\cmd\target\release\agentsplit-desktop.exe`，更新前备份在 `tmp/local-shortcuts/20261231-100850-635-567700e/`。`task_verify run` 仍对改动 Rust 文件返回 `unverified`（项目检查仅覆盖 JS 路径）；视觉与真实交互仍未验收。
  - `npm run native:build` 与 `npm run native:desktop:build` 通过；`target/release/agentsplit-native.exe`、`target/release/agentsplit-desktop.exe`、`target/release/agentsplit-mcp-native.exe` 与 `target/release/native-assets/` 已由当前代码重建。
  - `scripts/native-smoke.mjs` 的 release server / desktop 启动、鉴权 API、随包资源、MCP 发现与桌面 graceful exit 通过；desktop smoke 清理临时目录时曾出现一次 `EBUSY`，已清理。视觉、拖放、托盘、通知点击与真实远端 SSH/Docker 主机未验收。
  - remote-sync / remote-fetch / remote-worker 收尾：修复 JS truthy 路径回退、`..` 越界删除、本地路径词法规范化、Git diff 顺序、增量归档回退、marker 脚本与 sync 活动 `timedOut`；`cargo test -p agentsplit-server remote_` 48 passed，`cargo clippy -p agentsplit-server --all-targets -- -D warnings` 与 `cargo check -p agentsplit-server --all-targets` 通过；隔离 HTTP smoke（fake SSH）验证 worker list/capabilities/run/status 与 remote-sync worktree 同步。`task_verify` 当前项目未配置检查，状态为 `unverified`（新增 inline 测试待 review 后建立基线）。
  - 本机快捷方式已更新并回读：桌面 `D:\Desktop\AgentSplit.lnk` 与开始菜单 `C:\Users\zhugu\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\AgentSplit.lnk` 均指向 `D:\Users\cmd\target\release\agentsplit-desktop.exe`，工作目录 `D:\Users\cmd\target\release`，图标 `D:\Users\cmd\target\release\agentsplit-desktop.exe,0`。旧 Electron 快捷方式备份在 `tmp/local-shortcuts/20261231-080606-820-e0c7be2/`；`powershell -File scripts/update-local.ps1 -Rollback` 可恢复最近备份。
  - 内存采样（单次、非同负载）：现有 Electron 进程树 7 进程约 809.3 MB Working Set / 1272.1 MB Private；Rust 无头服务约 13.6 MB / 4.3 MB；Rust 桌面主进程 + WebView2 子进程约 811.4 MB / 587.7 MB。结论：后端低内存已实现，桌面端整体尚未实现低内存，仍主要受 WebView2 内存占用影响。
  - 2026-12-31 修复浏览器 / WebView 主 SocketClient 通过 `Sec-WebSocket-Protocol: agentsplit.token.<base64url>` 传令牌时 Rust 鉴权只接受 Header / query 导致界面显示「已断开」、终端 Agent 无法打开的问题：`security.rs` 解析并校验令牌子协议，`websocket.rs` 协商 `agentsplit` 子协议；新增协议令牌 WebSocket 回归测试。release server / desktop 已重建并通过 native smoke；从快捷方式重新启动后界面回读为「已连接」。
  - 当前旧 Electron `AgentSplit.exe` 实例仍在运行（7 个进程，指向旧 `release/win-unpacked-0.1.35-83d9b94`）；保存工作并完全退出后从新快捷方式启动。
- `origin/main` 已与本地同步；最近提交链：
  - `91bfa6f`、`b7e7fdc`：远程自主执行、队列、同步、健康探测与后台作业。
  - `591d3b3`：修复远程 PTY SSH 路径并加固远程执行。
  - `0d6ffa9`：新增 remote worker/fetch、代码智能、团队协作、指标与模型路由。
  - `0a2c72e`：远程同步安全修复、自动化可靠性修复、代码索引优化与 Remote UI 加固。
  - `2939a8f`：新增本交接文档，并完成 2026-12-28 全量回归基线记录。
  - `d94dc96`：记录 2026-12-28 回归基线与流程建议。
  - `70a22c4`：两轮性能瓶颈与潜在 Bug 修复、回归测试与审查文档。
  - `de8e490`：交接文档更新，记录 `70a22c4` 构建与快捷方式。
  - `2382bee`：第三轮性能/Bug 修复、回归测试与审查文档，已推送 `origin/main` 并同步本机新构建。
  - `7dd1f00`：第四轮深度代码审查修复（MCP 注入路径校验、Merge Desk 路径逃逸与冲突上限、验收命令过滤、只读令牌脱敏、增量同步内容指纹、计划依赖/空 scope 校验、补丁尾换行、代码索引截断标记、共享远程 destination 锁、知识库更新串行化），已推送 `origin/main` 并同步本机新构建。
  - `7e54edb`：个人知识库与 Agent 检索增强（检索 facets / 目录 / 排序 / 分页、raw Markdown 与 frontmatter 保留编辑、移动重命名、导入导出、Markdown 预览与大纲、`knowledge_read` MCP 工具、启动提示知识库索引），已推送 `origin/main` 并同步本机新构建。
  - `bb707ba`：修复自动化和自主运行竞态、知识库解析、冲突处理与审计写入。
  - `373aa46`：Git 和工作树同步分批删除，中断后可重试。人工决策确认看板任务已删除后，重试会重建任务，跳过会清理引用。长投递键使用摘要并兼容旧记录。知识库移动按顺序锁定源和目标，回滚时保留外部修改。合并面板在异步保存期间保留其他文件的选择和草稿。
  - `ce4d896`：记录上一轮构建与快捷方式。
  - `6e71938`：知识库移动时保留外部修改和原路径的新文件。合并面板只锁定正在保存的编辑器，刷新失败后可重试。同步在清单缺失或上传中断后可恢复。队列读取规则失败时最多尝试三次，任务重试会恢复下游依赖并保留其他依赖。
  - `6c36849`：工程交接摘要、知识库历史、远端导入预览与作业恢复、窗格任务推荐和同文件编辑提醒。后续提交修正打包版 UI 测试参数并记录交接，运行时代码不变。
  - `e0c7be2`：Rust 全量迁移代码提交（native server / desktop / MCP、crates 工作区、remote-sync / remote-fetch / remote-worker 收口与迁移验证记录）。
- 本地 Agent 窗格从终端画面末尾 32 行识别剩余额度和近期编辑路径。支持明确的百分比和 Editing、Edited、Update、Write、Edit 等格式。OSC 7501 上报按字段优先，提示两分钟过期。仅对同目录、正在工作的本地 Agent 提示同文件冲突。未显示且未上报时数据未知，提示不能证明实际文件锁或账户余额。
- 已确认上轮 `tmp/r8all.log` 885 通过、3 跳过、0 失败，集成 9/9。补充自动识别后，独立配置下 `npm run check` 886 通过、3 跳过、0 失败（两项 POSIX、缺少 zsh/fish），集成 9/9。日志见 `tmp/close-check.log` 和 `tmp/close-int.log`。
- 历史（2026-12-28）：本机未签名构建 `release/win-unpacked-0.1.35-6c36849/AgentSplit.exe`。构建元数据及 251 个运行时文件核对通过。首次快速打开测试因工作目录参数错误失败，改为 `--cwd=<仓库路径>` 后隔离 UI 冒烟通过，含工程交接、知识库草稿、快速打开和断线重连。测试脚本单独通过 ESLint 和语法检查。
- 历史（2026-12-28）：桌面与开始菜单快捷方式已回读核对目标、工作目录和图标。旧目标 `6e71938` 的两个快捷方式备份在 `tmp/local-shortcuts/20261228-191401-741-6c36849/`。`scripts/update-local.ps1 -Rollback` 恢复最近一次备份。旧实例 `7e54edb` 仍在运行，保存工作并完全退出后从新快捷方式启动。

### 历史验证（`6e71938`）

- 当时使用未签名构建 `release/win-unpacked-0.1.35-6e71938/AgentSplit.exe`。已核对 `app.asar` 中本轮改动的 5 个运行时文件及 `electron/main.js`、`public/app.js`，均与 `6e71938` 一致。
- 桌面和开始菜单快捷方式的目标、工作目录和图标已更新并回读核对。原 `373aa46` 快捷方式分别备份为 `tmp/shortcut-backup-6e71938/0-AgentSplit.lnk` 和同目录的 `1-AgentSplit.lnk`。旧实例 `7e54edb` 仍在运行，保存工作并完全退出后从新快捷方式启动。
- 本轮在独立 `AGENTSPLIT_HOME` 下复跑 `recovery-boundaries` 和 `orchestrator-boundaries`，25/25 通过。已有 `tmp/round7-final-check.log` 记录 877 通过、3 跳过、0 失败，`tmp/round7-final-integration.log` 记录 9/9 通过。

### 上一轮验证（`373aa46`）

- 本轮使用独立 `AGENTSPLIT_HOME`。`npm run check` 通过（含 ESLint、语法和架构检查，865 通过、3 跳过、0 失败），`node --test tests/integration.test.js` 9/9。远端中断通过模拟执行器验证，未连接真实 VPS。
- `app.asar` 内自 `7e54edb` 以来改动的 13 个运行时文件和两个入口均与 `373aa46` 一致。打包版默认打开用户主目录，运行 UI smoke 时通过 `--cwd` 指定本仓库以便搜索 `package.json`。隔离启动返回 `0.1.35` 和临时配置目录，界面流程通过，无页面异常。

### 2026-12-28 回归基线

- `npm run check`：**passed**。ESLint、语法检查、架构预算全部通过；单测 `829` 个，`826 pass / 3 skipped / 0 fail`。
- `node --test tests/integration.test.js`：**passed**，`9/9`（真实 PTY、鉴权、GitHub、服务重启恢复、OSC 52、Magpie 等端到端用例）。
- `npm run test:ui`：**passed**（Electron CDP UI smoke，无页面异常）。
- `task_verify run`：本轮无源码改动，状态 `not-required`；代码基线仍由上述全量检查覆盖。
- GitNexus 索引已刷新到当前基线 `2939a8f`（435 files / 18156 nodes / 56266 edges），后续 `impact`/`detect_changes` 可直接使用。

### 2026-12-28 性能与缺陷修复

- 修复进程识别 hint 正则重复编译（微基准 20k 次 `identifyProcess`：1944ms → 194ms）、会话历史同步阻塞与串行扫描、项目搜索/代码索引/知识库/repo-map 重复 IO、远程同步重复哈希与同步大文件复制、自动化任务板轮询重复解析。
- 修复远程同步回退完整同步时的删除上限误失败、远程作业元数据非重试写入与遗留 `cancelling` 状态、远程文件列表截断误报、截断 usage 缓存复用窗口判断。
- 新增 `tests/perf-bugfix-regressions.test.js`；`npm run check` 833 测（830 pass / 3 skipped / 0 fail）与 `tests/integration.test.js` 9/9 通过。详见 `docs/perf-bugfix-2026-12-28.md`。

### 2026-12-28 第二轮代码审查与修复

- 合并冲突台改为有界并发 + 流式读取/哈希冲突阶段，暴露真实冲突总数与截断标记，修复删除回退与多字节 UTF-8 截断边界；检查点与 Agent 探针并发化并共享 Codex 历史扫描。
- 自主编排优化：工作区列表复用、`topologicalOrder` 邻接表 O(V+E) 与重复依赖去重、计划校验映射查找、replan 任务板快照复用、PR 轮询并发化、任务分派单任务错误隔离。
- 新增 `tests/perf-bugfix-round2.test.js`（5 个回归测试）；`npm run check` 838 测（835 pass / 3 skipped / 0 fail）与 `tests/integration.test.js` 9/9 通过。详见 `docs/perf-bugfix-2026-12-28-round2.md`。

### 2026-12-28 第三轮代码审查与修复

- `apply-patch.js` 单遍 hunk 定位（消除高重复文件 `Math.min(...matches)` 崩溃与大数组）并在读取前拒绝 >2MB 目标文件；`plan-validator.js` 自动串行化维护祖先/后代传递闭包，避免 40 步计划产生 780 条冗余依赖；`pane-manager.js` 进程树 BFS 改游标；`embit.js` 异步会话目录 stat 有界并发 8。
- 新增 `tests/perf-bugfix-round3.test.js`（5 个回归测试）；`npm run check` 843 测（840 pass / 3 skipped / 0 fail）、`tests/integration.test.js` 9/9、`npm run test:ui` 通过。详见 `docs/perf-bugfix-2026-12-28-round3.md`。

### 2026-12-28 第四轮深度代码审查与修复

- 安全边界：MCP 注入恢复记录限制在配置注入目录并校验目标哈希绑定；Merge Desk 解决冲突拒绝 symlink/junction 父目录、强制 `expectedHash` 并支持超过 80 条冲突的定向解决；验收/自动化命令过滤拦截多行、命令替换、包装器与内联破坏性命令；只读令牌读取 `/api/settings` 时脱敏 Webhook URL。
- 正确性与并发：增量同步改用完整 stat 身份 + 稳定性窗口 + 流式 SHA-256，避免毫秒时间戳碰撞漏传；计划校验强制执行单步依赖上限 30 并将空 scope 视为 `.` 参与重叠/禁改校验；`apply_patch` 保留末尾上下文行的无换行标记；代码索引超限/读取失败正确标记 `truncated`；远程同步/worker/验收共享 destination 锁；知识库更新在文件锁内完成 compare-and-swap。
- 验证：`task_verify run` passed（`d53a33a61e2436c18f52d48db44825f366c47d9c187f0e50f3494d4d5519ca5d`）；`tests/integration.test.js` 9/9；定向回归批次全部通过；未修改测试或策略文件。

### 2026-12-28 个人知识库与 Agent 检索增强

- 后端：知识库检索返回标签 / 范围 / 目录 facets，支持 `folder` 筛选、智能 / 相关性 / 更新时间 / 标题 / 路径排序与 `offset` 分页；文档增加目录、标题大纲、字数 / 字符数与显式摘要标记；读取返回原始 Markdown 以保留 frontmatter；新增移动 / 重命名和删除乐观哈希校验，更新 / 删除使用文件锁串行化。
- 界面：知识库标签页增加范围 / 标签 / 目录筛选、排序、分页加载、清空筛选、Markdown 预览与大纲、复制正文、导出、批量导入 Markdown；修复编辑文档时丢失 frontmatter 的问题；新增 `Ctrl/Cmd+S` 保存、空状态与英文翻译。
- Agent：新增只读 MCP 工具 `knowledge_read`，增强 `knowledge_search` 描述与参数，加入 `core` / `executor` / `planner` / `reviewer` profile 与只读重试列表；`SERVER_INSTRUCTIONS`、`tools-hint.md` 和项目提示注入最近知识库索引并提示 Agent 在陌生任务或引用个人笔记前先搜索、再读取命中项；保持知识库写入仅限桌面 UI。
- 验证：`task_verify run` passed（`agentsplit-check` exit 0，fingerprint `e32501d539dc6ca4ca717e7ad56cbf4a88032218c451958806674bef71050f4b`）；`npm run test:ui` 通过；定向知识库 API 测试与 Electron 知识库 UI 冒烟通过；未修改既有测试或验证策略。

## 2. 已完成能力

### 远程节点与 VPS 面板

- `public/src/remote-nodes.js` / `public/remote-nodes.css`：Remote Nodes / VPS 面板，支持添加/删除 SSH 工作区、角色、最大并发、项目路径映射、健康探测、远程终端、远程文件、复制 SSH 命令，以及从 `nodes.json` + SSH config 导入。
- 远程节点面板显示 `runtime`（active/queued/maxConcurrent/current/lastRun）和 `health`（在线延迟、load、磁盘、能力列表、最近失败）。
- 本机 `~/.agentsplit/remote-workspaces.json` 已保存四台 VPS 工作区，角色分别为 `build`、`review`、`test`、`knowledge`。实际 IP、用户名、私钥路径属于本机私密配置，不写入仓库。
- `src/remote-node-import.js` 支持按 `id`/`sshAlias`/目标匹配更新已有工作区并保留名称、cwd、forwards 与项目映射。

### 远程执行、同步与 worker

- `src/remote-ssh.js` / `src/remote-command.js`：SSH / Linux Docker 非交互执行、POSIX shell 启动、超时与输出上限、失败分类。
- `src/remote-probe.js`：探测 hostname/kernel/CPU/load/disk 与工具链能力；缺失可选工具不会让节点误判离线。
- `src/remote-jobs.js`：后台远程作业、增量日志、超时/取消、并发租约、终态元数据持久化与失败事件。
- `src/remote-sync.js`：
  - Git 干净仓库使用 `git archive`；dirty / 非 Git 使用工作树 tar。
  - 增量同步使用 manifest、远端 generation marker 与目标锁；支持符号链接目标、权限位变化检测。
  - 增量删除先于解包执行，使用 `ag_safe_rm` 防止经符号链接父目录越界删除；文件与目录互相替换场景会清理空父目录。
  - `fetchRemoteArtifact` 先校验归档类型并解压到 staging，限制展开大小/文件数，再发布到本地目录。
- `src/remote-worker.js`：`capabilities/run/status/logs/cancel/list` 结构化 worker 协议；同步与后台作业之间持有 destination lock，避免快照互相覆盖。
- `src/features/remote-exec.js`：`/api/remote-exec`、`/api/remote-sync`、`/api/remote-fetch`、`/api/remote-jobs*`、`/api/remote-worker`、`/api/remote-import`、`/api/remote-probe` 路由。
- `src/capabilities/command-policy.js`：高危远程命令拦截、受保护远端路径校验（含 `..`、反斜杠与系统关键目录）。
- `src/features/remote-files.js`：SSH 文件列表/读取/写入/搜索、端口转发表单校验；写入支持 `expectedRemote` 目标指纹校验，workspace 被改指向后拒绝旧草稿写入。

### 自动化、编排与团队能力

- `src/automation.js` / `src/automation-store.js`：事件触发、`remote_worker` 动作、`ci.failed` / `remote.job.failed` / `remote.node.unhealthy` / `verify.failed` 事件、`causationDepth` 补救链上限。
- `src/proactive-events.js`：主机主动事件统一入口；`verify.failed` 使用 opaque UUID，命令和输出先脱敏。
- `src/autonomy/run-verification.js`：自主步骤可配置 `remoteRole`/`remoteWorkspaceId`/`remotePath` 在 VPS 上同步并执行验收命令；按目标 destination 串行化验证。
- `src/autonomy/orchestrator.js`：验证失败诊断增强为 best-effort，避免项目路径不可用时阻断重试/升级；自动对账和显式 done 回报失败都会发出 `verify.failed`。
- `src/agent-collab.js`：agent 间结构化交接消息 mailbox。
- `src/agent-metrics.js`：审计/委托/远程作业指标、评测快照保存/列表/对比。
- `src/agent-model-router.js`：按角色策略 + 历史 outcome 自适应选模，重算启动参数与 `supported`，要求 outcome `ok` 为布尔值。
- `src/capabilities/experience.js` / `memory-store.js`：验证结果与显式经验写入项目记忆，保留零置信度与更新 TTL。

### 代码智能与测试影响

- `src/capabilities/code-index.js`：受目录项数量/耗时上限约束的同步索引、文件读取 `O_NOFOLLOW`/大小限制、TTL + LRU（8 项 / 64 MiB）缓存、线性 import 解析、`depth:0` 正确语义。
- `src/capabilities/test-impact.js`：`git -z` 变更检测（支持 unborn HEAD）、Node ESM/file URL/空格路径堆栈解析、工程外帧过滤、目录 import 解析、扩展名不计入名称匹配。
- `src/features/code-intelligence.js` / `agent-capabilities.js`：REST 路由与 MCP 工具 `code_intelligence`、`reflect`、`agent_collab`、`agent_metrics`、`model_route`。

### Remote Nodes / Remote Files UI 修复

- 复制 SSH 命令修复端口重复并安全引用私钥路径。
- 节点/主机刷新使用请求序号，成功变更会使旧刷新失效。
- Probe All 请求超时覆盖服务端批处理时间（180s）。
- `nodes.json` 导入失败后刷新界面，显示已部分提交的结果。
- 远程调用记录区分 HTTP 成功与操作失败（摘要含 `ok=false` 显示失败）。

## 3. 关键文件索引

| 范围 | 文件 |
| --- | --- |
| Remote 面板 | `public/src/remote-nodes.js`、`public/remote-nodes.css`、`public/src/features/remote-files.js` |
| Remote 服务端 | `src/features/remote-exec.js`、`src/features/remote-files.js`、`src/remote-*.js` |
| 自动化与主动事件 | `src/automation.js`、`src/automation-store.js`、`src/proactive-events.js`、`src/features/schedules.js` |
| 自主编排 | `src/autonomy/*.js` |
| 能力层 | `src/capabilities/code-index.js`、`test-impact.js`、`command-policy.js`、`experience.js`、`memory-store.js`、`src/features/code-intelligence.js`、`src/features/agent-capabilities.js` |
| 团队与路由 | `src/agent-collab.js`、`src/agent-metrics.js`、`src/agent-model-router.js` |
| 远程验证事件 | `src/autonomy/verify-failure-event.js` |

## 4. 验证与冒烟记录

- 全量：`npm run check` / `task_verify run` 通过（ESLint、语法、架构预算、全部单测）。
- 2026-12-28 补充回归：`npm run check` 829 测（826 pass / 3 skipped / 0 fail）；`tests/integration.test.js` 9/9；`npm run test:ui` 通过。
- 定向测试：远程 fleet/workspaces、patch/verify、能力与记忆、orchestrator、可靠性回归、agent wiring、extended API 等 45 项通过。
- 真实 Lima SSH 验证：
  - 干净 Git 仓库完整同步、未变更跳过、增量修改与删除同步。
  - 删除远端目标目录后再次同步自动回退完整同步并恢复。
  - `--checkpoint=1` 等选项形文件名正常传输。
  - staged fetch、remote probe、`verifyRunStep` 远程验收命令通过。
  - 符号链接父目录删除由 `ag_safe_rm` 拒绝（本地 bash 验证）。
- 新构建 `release/win-unpacked-0.1.35-0a2c72e` 已用隔离配置启动 smoke test，daemon 正常启动且 `/api/state` 返回版本 `0.1.35`；临时目录与测试进程已清理。
- 2026-12-28 两轮修复打包后：`release/win-unpacked-0.1.35-70a22c4` 的 `app.asar` 模块哈希与工作区一致，隔离 `AGENTSPLIT_HOME` + `--user-data-dir` smoke 启动 `/api/state` 返回版本 `0.1.35`，临时目录与进程已清理。
- 第三轮修复 `2382bee`：`release/win-unpacked-0.1.35-2382bee` 的 `app.asar` 模块哈希与工作区一致，隔离 smoke 启动 `/api/state` 返回版本 `0.1.35`；`npm run check` 843 测（840 pass / 3 skipped / 0 fail）、`tests/integration.test.js` 9/9、`npm run test:ui` 通过；桌面与开始菜单快捷方式均已指向新构建，临时目录与进程已清理。
- 第四轮修复 `7dd1f00`：`release/win-unpacked-0.1.35-7dd1f00` 的 `app.asar` 抽查 17 个核心模块与 HEAD 一致；隔离 smoke 启动 `/api/state` 返回版本 `0.1.35` 且 `configDir` 指向临时目录；`task_verify run` passed、`tests/integration.test.js` 9/9；桌面与开始菜单快捷方式已指向新构建（旧备份在 `tmp/shortcut-backup-7dd1f00/`，归档副本在 `release/shortcuts-backup-2026-12-28/`）；临时目录与进程已清理。
- 知识库增强 `7e54edb`：`release/win-unpacked-0.1.35-7e54edb` 的 `app.asar` 抽查 13 个核心 / 改动模块与 HEAD 一致（打包 `package.json` 版本 `0.1.35`）；隔离配置 smoke 启动 `/api/state` 返回版本 `0.1.35` 且 `configDir` 指向临时目录；`task_verify run` passed（fingerprint `e32501d539dc6ca4ca717e7ad56cbf4a88032218c451958806674bef71050f4b`）；桌面与开始菜单快捷方式已指向新构建（更新前备份在 `tmp/shortcut-backup-7e54edb/`，归档副本在 `release/shortcuts-backup-2026-12-28/`）；临时目录与测试进程已清理。
- 新增 `tests/perf-bugfix-regressions.test.js` 与 `tests/perf-bugfix-round2.test.js` 回归测试；未修改 runner 输入或策略文件；未触碰 `.workbuddy-ai/` 项目数据（工作区记忆日志按惯例追加）。

## 5. 已知限制与建议下一步

1. **GitNexus 索引维护**：本轮已刷新索引。默认跳过超过 512 KB 的 `public/app.js`，调用图存在截断，跨模块修改需结合源码和回归测试复核。
2. **同步 marker 边界**：远端 `/tmp` marker 与目录存在性已校验，但若远端项目目录被清空重建而 `/tmp` marker 仍保留，仍可能误判无变化。可考虑目录内哨兵或远端内容摘要校验。
3. **完整同步语义**：完整同步不删除远端多余未跟踪文件；如需镜像式同步需显式设计删除契约。
4. **Remote Files OSC 52 交接**：从 Remote Nodes 切换到 Remote Files 时，队列中的 OSC 52 询问可能被快速关闭/替换；尚未处理。
5. **`nodes.json` 导入事务**：导入目前逐节点写入，失败时可能留下部分已提交记录；UI 会刷新显示，但服务端尚未提供整体回滚/预校验事务。
6. **作业终态持久化**：终态 metadata 写失败会重试一次并跳过失败事件；如需强保证可增加持久化 outbox。
7. **测试政策**：测试、runner 输入和策略文件按本轮基线固定；新增/修改测试需 review，不得为通过而弱化断言、跳过测试或改策略。
8. **本机运行注意**：当前用户可能有旧构建 AgentSplit 进程仍在运行，快捷方式已指向新构建，重启后生效；运行配置与 VPS 私钥路径只保存在本机用户目录，不得复制到仓库。

## 6. 开发过程优化建议

1. **开工前**：确认 `git status` 干净、查看 `docs/handoff.md` 与最近提交；运行 `gitnexus status`，确认索引与当前 HEAD 一致后再用 `impact`/`context`。
2. **修改中**：先用 `rg`/源码和 GitNexus 图结果交叉确认调用链；不修改测试、runner 输入、策略文件；每批修改完成后再跑检查，不在编辑中途反复跑全量测试。
3. **提交前**：运行 `task_verify run`（或在无源码改动时确认前一次通过 fingerprint 未变）；有代码改动时同时跑相关定向测试；不弱化断言、不跳过失败测试。
4. **里程碑回归**：`npm run check` → `node --test tests/integration.test.js` → `npm run test:ui`；验证 VPS/远程链路时优先使用隔离的 `/tmp/...` 路径与临时 `AGENTSPLIT_HOME`，结束后清理远端和本地临时目录。
5. **本机打包**：提交运行时代码后执行 `scripts/update-local.ps1`，自动写入构建信息、校验归档、隔离启动并备份和切换快捷方式。加 `-BuildOnly` 可跳过快捷方式切换。
6. **收尾**：更新 `docs/handoff.md`，记录基线提交、验证 fingerprint、构建位置与剩余风险；提交并推送（若 GitHub 直连超时，可使用可达 GitHub IP 的临时 `http.curloptResolve` + `schannel` 参数，不改全局 Git 配置）。
