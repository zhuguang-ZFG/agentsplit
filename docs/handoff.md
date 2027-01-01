# AgentSplit 交接文档

> 最后更新：2027-01-01  
> 分支：`main` · 检查基线：`65e88ee` 加未提交工作树。旧构建不代表当前源码。  
> 本轮保留仓库级 `rust-toolchain.toml`（Rust `1.95`），未修改用户全局 rustup 配置、runner、超时或 `task-verification-policy.json`；新增的旧数据回归测试已纳入门禁。
> 产品说明见 `README.md`；架构评审见 `docs/architecture-review-2026-12-26.md`；实现记录见 `docs/implementation-2026-12-26.md`；Rust 迁移记录见 `docs/rewrite/native-migration.md`。

## 1. 当前状态

**0.1.35：配置门禁通过，但迁移验收未通过。不要切换默认入口或发布。** 详见[原生对等修复与验收状态](rewrite/native-migration.md#2027-01-01-对等修复与验收状态)。本轮修复了三个 MCP 发布阻断（`create_checkpoint`、`agent_comparison`、`run_workbuddy`/`run_zcode` 审计）并重建了签名 NSIS 预览包；本地证书的签名安装、同版本重装、卸载和文本/PNG 剪贴板已实测。全量 106 工具成功矩阵、真实外部服务、通知展示/点击、物理多屏、跨版本升级、公共 CA 签名与跨平台 CI 仍未验收。

### 2027-01-01 检查记录

| 状态 | 范围 | 结果 |
|---|---|---|
| passed | `task_verify run` | fingerprint `6912541f0c23a4d89c9ea0416f2638f3c7e8104f4ccff53416499b499b70d834`：`agentsplit-rust-check` 通过，exit 0，74,755 ms。使用同一 `D:\cargo-target` 缓存预热后原样运行；未修改 runner、policy 或超时。仅更新本两份验收文档后再次运行返回 `not-required`、`checks:[]`，未执行检查，不作为新的通过结果。 |
| passed（独立） | `cargo test --workspace --locked` | 最终源码在 Rust `1.95.0` 通过：34 suites，324 passed，0 failed（含打包后补入的 3 条旧数据回归）。`cargo fmt --all -- --check` 通过。 |
| passed（独立） | `cargo clippy -p agentsplit-server --all-targets --locked -- -D warnings` | 通过（18.93 s）。 |
| passed（独立） | `node scripts/check.mjs` | 最终源码通过：926 tests，923 pass，3 skipped，0 fail（`tmp/js-check-final.log`）。 |
| passed（修复项，签名 NSIS 解包版） | MCP/CLI | `create_checkpoint` 的 `path`+`label` 创建在解包版 CLI/stdio 与旧 JS 均成功且 `list_checkpoints` 可见；`agent_comparison` 的 `PANE_NOT_FOUND` 文案与旧 JS 一致；`run_workbuddy`/`run_zcode` 无效 `cwd` 的 CLI/stdio 审计行（CLI 2 条、stdio 4 条）与旧 JS 一致。假 CLI 成功路径的审计已在同源码调试构建验证。 |
| passed（本地签名安装） | NSIS `/S` 安装、同版本重装、卸载 | 签名有效（`CN=AgentSplit Local Code Signing`）；安装、重装、`uninstall.exe /S` 均 exit 0；`%LOCALAPPDATA%\AgentSplit` 与卸载项已移除；快捷方式已恢复。安装后的 exe 为 `NotSigned`。 |
| unverified | 发布 / 剩余矩阵 | 13 个工具无有效成功样本；通知展示/点击、物理双屏、跨版本升级、公共 CA 签名、真实 GitHub/SSH/Docker、真实用户数据、跨平台 CI 未验收。 |
| passed（定向，代码审查修复） | 五项审查缺陷（已提交 `b2d79b5`） | 最终源码 `cargo test --workspace --locked --offline` 333 passed / 34 suites（71.57 s）；`copy_dir_all` 1/1、`agentsplit-terminal` lib 25/25、真实 PTY 4/4、server `websocket` 3/3、`read_agent_name` 2/2、`node --test tests/review-fixes.test.js` 12/12、`cargo fmt --all -- --check` 与 `cargo clippy -p agentsplit-server --all-targets --locked --offline -- -D warnings` 均通过。 |
| unverified | `task_verify run` | 返回 `not-required`、`checks: []`，未执行配置检查，不作为通过证据；新增/修改的回归测试仍需 review 建立基线。 |
| passed（第二轮改进，已提交 `92c044d`） | `run_workbuddy` / `run_zcode` 对等 | 最终源码 `cargo test --workspace --locked --offline` 334 passed / 34 suites（65.71 s）；新增 `standalone_external_agents_match_legacy_workbuddy_and_zcode_contract` 通过；`cargo fmt --all -- --check` 与 `cargo clippy -p agentsplit-server --all-targets --locked --offline -- -D warnings` 通过。 |
| unverified | 第二轮 `task_verify run` | 返回 `verification-inputs-changed-review-required`：`crates/server/tests/mcp.rs` 为 `verification-input-modified`，未执行配置检查；新增回归测试待审阅建立基线。 |

代码审查五项修复与当前迁移工作树已提交并推送到 `origin/main`：`b2d79b5`（`feat(native): complete Rust native migration and harden review findings`）；提交后工作树干净。第二轮 `run_workbuddy` / `run_zcode` 对等改动已提交并推送到 `origin/main`：`92c044d`（`fix(native): align standalone WorkBuddy and ZCode MCP contract`）。

### 本轮对等进展

- **2027-01-01 第二轮改进：`run_workbuddy` / `run_zcode` 对等（已提交 `92c044d`）**：`crates/server/src/mcp/external.rs` 在独立 MCP 工具执行前按旧版 `prepareAgentMcpConfig(...).claudeFile` 生成 `<AGENTSPLIT_HOME>/agent-mcp/claude.json` 并通过 `--mcp-config` 传给 WorkBuddy；成功结果不再输出 `cancelled:false`、`error:null`、`hint:null`，只在取消/提示时输出对应字段；`cwd` 不再 canonicalize 为 `\\?\`，ZCode `--cwd` 与 WorkBuddy `--plugin-dir` 均使用与旧 JS `path.resolve` 一致的文本；prompt 长度改为 UTF-16 code units 校验。新增 `crates/server/tests/mcp.rs::standalone_external_agents_match_legacy_workbuddy_and_zcode_contract` 覆盖成功可选字段、MCP 配置注入、ZCode `--cwd`、专家插件参数和认证失败提示；完整 106 工具矩阵与签名包仍未重跑。
- **2027-01-01 代码审查五项修复（已提交 `b2d79b5`）**：对照 `docs/code-review-2027-01-01.md` 修复：1) `remote_fetch.rs::copy_dir_all` 拒绝目标路径链接/重解析点，硬链接文件通过临时文件替换且不截断外部目标，并补 junction / 文件链接 / 硬链接测试（同时修正测试 helper 的 Windows `mklink` 参数与 clippy）；2) `queries.rs` / `session.rs` 解析任意分块 OSC 7 更新本地 pane `cwd`、保留既有 `projectPath` 语义并跳过远程窗格，补真实 PowerShell PTY 测试；3) `mcp/external.rs::read_agent_name` 改为有界按行读取并按 UTF-8 安全处理，补跨越旧 4096 字节边界的中文用例；4) `session.rs` / `websocket.rs` 接入 `client_id`，最近输入客户端持有 PTY 尺寸归属、其他客户端 resize 被忽略、断连释放归属，补两 WebSocket 客户端测试；5) `src/shell-integration.js` 的 Clink 目录报告改用独立 `ESC ]7;`，不再误发为 OSC 133 子命令。未修改默认入口或发布配置；剩余 QA 矩阵与原生迁移验收仍未放行。

- **旧工程工作区与回滚**：11 条旧夹具 GET 在旧 JS / Rust `/api/` / `/api/v1/` 一致（`workbench.json` 因跨日回滚在两端都更新，其余夹具读取不改字节）；10 个可变夹具经原生 API/CLI 写入、重启并与旧 JS 交叉读取一致，独立快照恢复后回到原值。上一 NSIS 预览包验证（不含本轮 MCP 修复）20 路并发首写保留（22 工程、2 备份）、实例锁拒绝第二实例、40 工程容量淘汰、8 组损坏/错误输入、备份冲突 409、超限写入 413（原字节保留）、v1 只读不改字节；恢复备份后旧 Node 服务与原生重启均读到原窗格。v2 `panes.json` 缺 Codex 环境只恢复可用 shell `p1`，关停落盘并保留 `.bak`，重启一致。**已知差异**：损坏文件原生读取不隔离（旧 JS 隔离 `.corrupt-*`），500 写桶后原生 429（旧 JS 404）；真实用户目录、跨旧版 Electron 桌面回滚、多个独立进程同时写同一工作区未验证。
- **HTTP**：9 个代表路径的旧 JS / Rust `/api/` / Rust `/api/v1/` 鉴权矩阵一致；Git/Session History/checkpoint/worktree-risks 的无效路径错误码与旧 JS 对齐；12 条并发 MCP 写审计按 `project` 筛选命中 12/12，无标题/令牌泄漏；带令牌 `OPTIONS /api/settings` 为 405。
- **MCP / CLI**：旧 NSIS 预览包（不含本轮修复）的 `initialize`/discover 指令 8,642 字符、106 工具 schema、旧 JS CLI 读取原生任务、远程工作区 HTTP 与 15 个非法组合、31 个 SSH/Docker 输入、19 条路径/模板用例保持此前结果；新包未重跑这套完整基础矩阵。隔离原生服务此前 90/106 工具至少有一个成功 `tools/call` 样本；本轮对 `create_checkpoint`、`run_workbuddy`、`run_zcode` 补做定点有效调用，完整 106 工具矩阵未重跑。其余 13 个尚无有效成功样本：`delegate_prompt`、`delegate_batch`、`call_agent`、`agent_comparison`、`preview_dispatch`、`dispatch_tasks`、`review_diff`、`replan_run`、`report_step_result`、`remote_exec`、`remote_probe`、`remote_sync`、`remote_fetch`。此前 full 档 106 工具单样本矩阵的 85/85 错误载荷对齐、未知档 106/106 `TOOL_NOT_IN_PROFILE`、stdio JSON-RPC 与 CLI 基本参数对齐仍有效。
- **本轮已修复 MCP 阻断**：`create_checkpoint` 的参数校验按公开 schema 改为 `path`+`label`（`crates/server/src/mcp.rs`），原生 CLI/stdio 创建和 `list_checkpoints` 在调试构建与签名包解包版均通过；`agent_comparison` 的 `PANE_NOT_FOUND` 文案已包含 pane id（`crates/server/src/mcp/operations.rs`）并与旧 JS 输出一致；`run_workbuddy`/`run_zcode` 经 `run_standalone` 与 `record_standalone_audit` 在所有校验/执行路径写入 best-effort `method:"TOOL"` 行（`crates/server/src/mcp.rs`、`crates/server/src/mcp/external.rs`），调试构建的 CLI/stdio 无效 `cwd` 与假 CLI 成功记录、以及签名包解包版的 CLI/stdio 无效 `cwd` 失败记录均与旧 JS 对齐。**仍存在的已观察差异**：`run_workbuddy`/`run_zcode` 成功返回的可选字段、WorkBuddy `--mcp-config` 注入与 ZCode `--cwd` 文本尚未对齐，完整成功矩阵仍不通过；另外保留请求后立即 EOF 的 1,200 ms 收尾窗口差异。
- **打包预览与桌面**：当前签名 NSIS `AgentSplit_0.1.35_x64-setup.exe` 58,102,912 字节，SHA-256 `71dfd3f51b1f0fd06688e93c2e615c16bb8de00806be6a73ce7648b1fedf60d0`，Authenticode `Valid`（`CN=AgentSplit Local Code Signing`，本地用户信任证书，非公共 CA）；安装后的 `agentsplit-desktop.exe` 仍为 `NotSigned`。7-Zip 解出 115 个文件。`native-smoke.mjs` 的新包 server/desktop 均通过启动、鉴权 API、随包资源、Magpie、打包 MCP、graceful exit（`visualAcceptance:not-tested`）。签名包 `/S` 安装、同版本 `/S` 重装均成功，`uninstall.exe /S` 返回 0，安装目录与卸载注册项已移除，桌面/开始菜单快捷方式已恢复原目标。**剪贴板**：新包解包版 `writeClipboard`/`readClipboard` 文本往返、宿主 PowerShell 读取、9×6 PNG 图像读取与像素校验（`FF6E505A`/`FF0A141E`）通过；测试前保存的用户剪贴板文本（15 字节）已恢复并校验一致。**通知**：解包版与安装版 `notify` RPC 成功，但在 `ToastEnabled=0` 与临时设为 1 时均未捕获 Shell 通知窗口/点击回调（`invoked:false, seen:0, callback:false`），设置已恢复 0。旧预览包 `5bac…` 的托盘 `desktop-tray-action` 七项、隐藏/显示、退出清理、第二窗口、主副窗口 OLE `CF_HDROP`、5 个快捷键 8 次状态切换仍保留为此前桌面交互证据；新包未重跑整套托盘/拖放/热键。**未测/阻塞**：物理双屏（当前仅 1 个 `DISPLAY1`）、跨版本升级、公共 CA 正式签名、自动更新签名、真实 GitHub/SSH/Docker、真实用户数据、Linux/macOS CI。仓库 `main`/`start` 仍为 Electron。

### 下一轮验收顺序

1. 补全其余 13 个工具的有效参数副作用；复核 MCP stdio 请求后立即 EOF 的 1,200 ms 收尾窗口差异；继续覆盖 239 路由成功分支与真实 GitHub/SSH/Docker。
2. 补新签名包上的托盘/拖放/快捷键整套桌面回归（当前交互证据来自旧预览包 `5bac…`）；补真实旧数据、跨旧版 Electron 桌面回滚、物理双屏、跨版本升级、公共 CA 正式签名、自动更新签名及 Linux/macOS CI。
3. 继续定位通知展示/点击（`ToastEnabled=0` 与临时设为 1 均未捕获 Shell 通知窗口/回调）后再评估默认入口切换。

### 历史批次（以下状态不代表当前工作树）

- **2026-12-31 Rust 迁移交接（基线 `e0c7be2`）**：
  - **本轮增量（工作树未提交）**：`crates/desktop/src/main.rs` 将文件拖放处理移到实际触发的 Tauri `WindowEvent::DragDrop`，并沿用既有的 `desktop-file-drop` 窗口过滤与载荷协议。Windows Forms OLE `CF_HDROP` 在解包 NSIS 程序与真实 PTY 闭环通过：主窗 drop 的目标窗格恰好插入一次；副窗目标的事件标签正确，副窗 path map 收到路径、主窗 path map 为空。两个窗口渲染共享 pane `p1`，不是两份独立 terminal 状态。已重跑 metadata / fmt / workspace 与 desktop 严格 Clippy、desktop 锁定测试 4/4、workspace locked tests 313/313；`tests/native-desktop-bridge.test.js` 3/3。`task_verify run` 在本轮仅文档变化下实际返回 `not-required`、`checks=[]`；它没有替代上述 Cargo 验证，也不对更早的 Rust 验证输入审核状态作 `passed` 结论。测试、runner 输入和策略未改。
  - **诊断 bundle 客户端错误（未提交）**：同源 POST 与 20 条脱敏内存环已接入。该批 `npm run native:check` 与前端语法 / ESLint / error-boundary 测试通过；使用 `target/release` 桌面而非 NSIS，隔离 WebView2 验证 22 条裁剪至 20 条、Bearer / `token=` 脱敏、非对象返回 400 与受控 `ErrorEvent` 上报。当时 `agentsplit-check` 通过、`agentsplit-rust-check` 超时，门禁失败。
  - **Settings 数值兼容（未提交）**：`settings.rs::to_number` 保持 JavaScript `Number()` 对 radix 字符串、数组、布尔、null / object 的归一化；`validate_settings` 不再提前拒绝 4 个有下界的负数设置，统一由既有归一化器 clamp，匹配旧 JS。`tests/http.rs::settings_clamp_negative_numeric_values_like_legacy_js` 覆盖字体、scrollback、行高和通知阈值，负值分别落到 `10 / 1000 / 1 / 1000`。修改后定向 HTTP 测试 1/1、`cargo test --workspace --locked` 309/309（34 suites）、`cargo fmt --all -- --check`、server all-targets 严格 Clippy 均通过。`task_verify` 先前的 workspace 检查超时 120.358 s；本次改动后返回 `unverified` / `verification-inputs-changed-review-required`（`crates/server/tests/http.rs`），不是通过；精确 Cargo 全量命令已独立通过。未改 runner 或策略。
  - **MCP 参数 schema 对等（未提交）**：旧 JS 字符长度按 `String.length`（UTF-16 code units），整数参数按 `Number.isInteger`；Rust validator 原按 Unicode scalar 计数且只接受 serde_json 整数变体。`crates/server/src/mcp.rs::validate` 现在按 UTF-16 code units 检查 `minLength` / `maxLength`，并接受有限、无小数部分的 JSON 浮点整数。直接比较旧 JS `tools/list` 与 Rust `data/mcp.json`：106 个工具的 description 和 inputSchema 全部一致，core / executor / planner / reviewer / full 工具集合逐项一致（35 / 43 / 53 / 20 / 106）。两个 schema 边界测试 2/2、workspace locked tests 311/311（34 suites）、fmt 和 server all-targets 严格 Clippy 均通过。
  - **MCP JSON-RPC envelope 与错误载荷（未提交）**：native 现在给 `tools/list` / `server/discover` 发送 `resultType=complete`、`ttlMs=0`、`cacheScope=private`，给 `server/discover` 补充版本清单；成功 / 工具失败 `tools/call` 带 `resultType`，未知 tool 返回 JSON-RPC `-32602`。工具级错误文本沿用旧 JS wrapper 的 `error` / `code` 字段，不为本地 `INVALID_ARGUMENTS` 添加 status；HTTP API 错误保留 status（包括 API 返回的 `INVALID_ARGUMENTS`），不把内部 `details` 写入工具文本。真实 stdio 集成测试 2/2（含 `PANE_NOT_FOUND` 404 与远程工作区 `INVALID_REMOTE` 400）、`mcp_extended` 1/1、workspace locked tests 311/311、fmt 与 server all-targets strict Clippy 通过。`task_verify run` 仍为 `unverified` / `verification-inputs-changed-review-required`（`crates/server/tests/mcp.rs`），未运行配置检查。
  - **remote_workspaces MCP 对等（未提交）**：`crates/server/src/mcp/operations.rs` 现在按旧 JS 校验可选字符串（UTF-16 长度）、拒绝对象外 remote、saved body 只转发白名单字段、`open` 校验 `projectPath` 2048 上限，并把缺失工作区错误恢复为 `远程工作区不存在：{id}` / `WORKSPACE_NOT_FOUND`。`mcp_extended` 集成测试通过；未改变远程工作区 HTTP 存储语义。
  - **extra MCP 工具参数映射（未提交）**：`comparison_archive` / `delegation_history` 现在校验 `projectPath` / `action` / `limit` 并按 legacy 发送 GET query 或 DELETE query；`preview_dispatch` 校验 1–6 个非空 `taskIds`；`dispatch_tasks` 校验 revision / items / prompts，只转发白名单 plan 字段和显式 prompt；`checkpoint_diff` / `restore_checkpoint` 校验长度、文件数组、confirmRemove 和 hunk 并重建 preview；`webhook_outbox` 按 action 发送 GET/最小 POST body 并要求 retry id；`remote_job` 默认 action 改为 status，按 legacy `str` 截断语义处理并发送最小 query/body。`mcp_extended` 参数测试 2/2、workspace locked tests 312/312（34 suites）、fmt 和 server strict Clippy 通过。`task_verify run` 因 `crates/server/tests/mcp.rs`、`crates/server/tests/mcp_extended.rs` 均为修改过的验证输入而返回 `unverified` / `verification-inputs-changed-review-required`，未执行配置检查。
  - **远程 MCP 工具请求映射（未提交）**：`crates/server/src/mcp/operations.rs` 对齐 `remote_exec`、`remote_probe`、`remote_sync`、`remote_worker`、`remote_fetch` 与 `review_diff` 的 legacy 参数校验、UTF-16 截断、字段白名单和请求超时；`remote_exec` 同步 600 秒 / 后台 3600 秒上限及 selector / 空命令错误已锁定。新增 mock HTTP 测试断言 GET/POST 路径、query 和 body；`mcp` 2/2、`mcp_extended` 3/3、`cargo test --workspace --locked` 313 passed / 34 suites、fmt、server all-targets strict Clippy 通过。`task_verify run` 返回 `unverified` / `verification-inputs-changed-review-required`（`crates/server/tests/mcp_extended.rs`），配置检查未执行；未改 runner 或策略。
  - **MCP CLI 对等（未提交）**：`crates/server/src/mcp.rs::cli` 支持 `serve`，`list` / `status` / `call` 输出与旧版一致的 pretty JSON；`status` 返回 `{baseUrl, source, version, panes, externalAgents}`，`Client::discover` 记录来源，`mcp_main` 透传退出码。`call` 将空参数视为 `{}`，支持 `@file` 与 `-`，参数读取 / JSON 解析 / 未知命令返回 2，工具错误向 stderr 输出 `{error, status, code}` 并返回 1。`crates/server/src/agent_status.rs::describe_external_agents` 暴露给 CLI。新增 `cli_matches_legacy_commands_and_status_shape` 测试；`mcp` 3/3、`mcp_extended` 3/3、`cargo test --workspace --locked` 314 passed / 34 suites、fmt、server all-targets strict Clippy 通过。`task_verify run` 返回 `unverified` / `verification-inputs-changed-review-required`（`crates/server/tests/mcp.rs`、`crates/server/tests/mcp_extended.rs`），配置检查未执行。
  - **MCP 字符串截断兼容（未提交）**：`mcp.rs::clipped` 与自定义工具内 `clipped` 统一为旧 JS `str(value, max)` 语义：先 trim，再按 UTF-16 code units 截断，避免 emoji 越过 legacy 上限；新增 `clipped_uses_legacy_utf16_units_after_trim` 单元测试。`cargo test --workspace --locked` 315 passed / 34 suites，fmt 与 server strict Clippy 通过。`task_verify run` 仍为 `unverified`，输入为 `crates/server/tests/mcp.rs`、`crates/server/tests/mcp_extended.rs`，配置检查未执行。
  - **MCP query / model_route 兼容（未提交）**：`api_with_timeout` 对 GET/DELETE query 跳过空字符串，匹配旧 JS `api`；`code_intelligence diagnose` 显式使用 60 秒超时；`model_route` route 始终带 `executorModel` 字段并使用 60 秒超时，outcome 接受整数值 JSON 浮点并归一为整数；`agent_collab` 透传原始 `replyTo`，ack 缺 id 返回旧版 `缺少必填参数 id`。mock HTTP 测试新增 `code_intelligence` 空 query、`model_route` 默认 body 和 `durationMs: 1.0` 断言；`mcp` 3/3、`mcp_extended` 3/3、workspace 315 passed / 34 suites、fmt 与 server strict Clippy 通过。`task_verify run` 仍为 `unverified`，输入为 `crates/server/tests/mcp.rs`、`crates/server/tests/mcp_extended.rs`，配置检查未执行。
  - **MCP 工具全量参数/返回差分（未提交）**：MCP API 默认超时恢复旧版 30 秒，`apply_patch` / `verify` / `knowledge_search` / `knowledge_read` / `get_diagnostics` 显式超时对齐；`search_project` / `git_diff` / `refresh` 布尔转 `1` 且 false 省略，`list_tasks` 仅在本地筛选并保留 activity；`list_panes` 恢复固定字段和旧字段顺序的 `paneSummary`；`create_task` / `update_task` 恢复 `readyTasks` 默认空数组和任务字段白名单。goal/run 工具使用旧 `缺少必填参数` 错误、`plan_goal` 超时公式、report/ask 保留 `runId`、append/review 保留原文；`review_decisions` / `review_findings` 使用 UTF-16 长度并保留 `findingId` / `summary` 原文，review path 使用旧版 `%20` URI component 编码；共享的 `encode_uri_component` 已从 panes 抽到 `lib.rs` 并复用于 MCP。`wait_for_pane` 首次快照固定 `timeoutMs=0`，委托 `optional_string` / `optional_integer` 与 `opt_u64` 对齐 JS UTF-16 / 整数值语义。
  - 验证：36 个 extra MCP 工具请求差分、15 个 CLI 请求/过滤用例、7 个 goal/run 用例、4 个任务复审用例（`record_task_review` / `create_task_fix` / `recheck_task_findings` / `list_task_findings`）与 8 个 pane/task 最终 JSON 对比已实际运行；自身对比中 `list_panes` / `recheck_task_findings` 的夹具差异经单进程复验确认（或已修复）；`node scripts/native.mjs check` 通过（metadata / fmt / workspace 严格 Clippy / 全 workspace 测试，含 server lib 197 项与全部集成和 terminal / persistence / projects / protocol 测试）；`mcp` 3/3、`mcp_extended` 3/3。
  - **Windows NSIS 预览构建**：`target/release/bundle/nsis/AgentSplit_0.1.35_x64-setup.exe`，57,984,678 字节，SHA-256 `7a24cbbff37b2b1b56a03b6658b0c3c76a57a43fdf951a684aa3273ae4408b2e`；115 文件解包正常。主程序只差 Tauri bundle marker `UNK` → `NSS`，native / MCP sidecar 字节一致；server / desktop / bundle smoke 的启动、鉴权、资源、随包 Magpie、MCP 和 graceful exit 均通过。这是未签名预览包，未执行安装器、升级、卸载、正式发布或快捷方式切换。
  - **Windows WebView2 页面验收**：workspace、settings、command palette 的 axe-core 4.14.1 检查分别为 0 violations（规则通过 37 / 43 / 41；incomplete 2 / 4 / 3）；界面深浅主题与设置持久化、125% / 100% 缩放、全屏状态、单屏 `1 / 1`、命令面板、隔离文件保存 1,048,601 字节及保存 / 目录选择取消、文件拖放均已实际检查。另有前台隔离进程的真实系统按键记录：`Ctrl+Alt+↑ / ↓ / 0 / F / T` 五组热键均触发预期行为，冲突回滚 / 重新启用与停用状态回读通过。独立静音 toast 的发送 RPC 返回 true；Win+N 通知中心可打开，但唯一 QA 内容仍未在 UIA 中找到，未执行 toast 点击；QA 托盘图标也未在限定的任务栏 UIA 树中暴露，未触发菜单操作。未访问或覆盖已有系统剪贴板。截图 / Electron UI 自动冒烟不是这里的 WebView2 验收；OS toast 点击、所有托盘动作、物理双屏仍未验收。
  - **默认入口决定**：本轮没有改 `package.json`，`main` / `start` 仍启动 Electron，`native:*` 仍为独立路径。完整功能对等、239 路由及所有行为矩阵、遗留真实数据差分、真实 GitHub / SSH / Docker、安装后启动及跨平台验收不足以放行默认切换。
  - **图谱覆盖**：已用 `npx gitnexus analyze --index-only` 将 `agentsplit` 索引刷新到 HEAD `65e88ee`。`validate_settings` 的 upstream impact 为 LOW（lower-bound，未解析 receiver 汇总被截断；实际影响可能更高），已从当前源码确认直接调用是 `settings`；`api_impact` 仍未识别 `/api/settings` 路由，故 API 边界由 Rust handler 与 HTTP 测试源码核实。图完整性标记为 unverified，不据此宣称全图完整。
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

## 4. 历史验证与冒烟记录（旧版）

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
