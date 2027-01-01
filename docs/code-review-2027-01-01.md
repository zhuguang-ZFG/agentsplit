# AgentSplit 综合代码审查（2027-01-01）

审查基线：main，HEAD 为 65e88ee，加审查开始时的未提交与未跟踪源码。审查对象是当前文件内容，未将历史 CODE_REVIEW_REPORT.md 的问题直接沿用。本轮没有修改业务代码，也没有提交或发布。

结论：确认 5 项缺陷，2 项 P1、3 项 P2。问题集中在 Rust 迁移的行为兼容与文件系统边界；其中 Clink 缺陷也影响当前 Electron/Node 默认入口。建议修复两项 P1 后再推进原生版验收。这里只列有明确代码证据的问题，不表示其他模块已经完整审计。

1. **[P1] 远端回传沿本地目录链接写出目标范围。**

   位置：crates/server/src/remote_fetch.rs:319–329，调用点 :445。copy_dir_all 只检查源条目的类型，直接对 target.join(name) 调用 create_dir_all、递归和 fs::copy，没有检查目标路径上的符号链接、Windows junction 或既存文件的硬链接。

   触发：localPath/nested 已经是指向另一目录的 junction，远端普通归档包含 nested/file.txt。归档本身没有链接且能通过 validate_extracted_tree，但回传会覆盖另一个目录中的 file.txt。即使远端内容可信，用户复用带链接的构建输出目录也会误写。

   验证：在 tmp 下建立独立 stage、dest、outside 三个目录，将 dest/nested 指向 outside；直接提取当前 copy_dir_all 原函数编译执行，outside/file.txt 从 original 变成 incoming。没有访问测试目录之外的文件。这是函数级复现，没有连接真实 SSH/Docker。

   建议：在最终复制阶段检查目标根及每级目标组件的链接/重解析点；对既存文件也避免跟随链接直接截断。必要时通过临时文件与受控替换写入，并在落盘时再次核对路径约束。加入目标目录 junction、目标文件链接及目标普通文件的回归用例。

2. **[P1] 原生终端忽略 OSC 7，cd 后元数据仍指向启动目录。**

   位置：crates/terminal/src/session.rs:165–236；crates/terminal/src/queries.rs:1–39。

   Session::output 处理程序状态、命令标记与窗口标题，但没有 OSC 7 目录事件处理；Callbacks 同样没有目录更新。前端 registerCommandMarkHandlers 只注册 133/633，因此不能补齐这个缺口。旧实现 src/osc.js::parseOsc7Cwd 与 src/pane-manager.js::_updatePaneCwd 则会更新 cwd。

   触发：在原生 Shell 中 cd 到另一目录。pane.cwd 保留启动值，随后依赖它的相对文件链接、分屏目录和持久化恢复使用错误上下文。该问题也会影响按 cwd 搜索 Agent 会话的逻辑。

   验证：链接本轮编译的 agentsplit-terminal 库，运行真实 PowerShell PTY，在子目录执行 Set-Location 并发送正确 OSC 7 与 REVIEW_READY。镜像屏幕已收到 REVIEW_READY，但 manager.get(id).cwd 仍是父目录。测试未依赖旧 exe。

   建议：在服务端增加支持任意分块的 OSC 7 解析和目录更新，沿用旧版的本地目录校验及远程窗格边界，并触发元数据/持久化更新；保持所属 projectPath 的现有语义。

3. **[P2] WorkBuddy 专家描述按字节截断，可因中文字符触发 panic。**

   位置：crates/server/src/mcp/external.rs:528–537。

   read_agent_name 对超过 4096 字节的 String 执行 &text[..4096]。当第 4096 字节位于 UTF-8 字符内部时，Rust 字符串切片直接 panic，代码还没进入 front matter 的容错逻辑。

   触发：已安装专家的 Markdown 文件超过 4 KB，并且截断位置经过中文或 emoji。该函数通过 list_workbuddy_experts 被专家枚举和 expert 参数解析使用，因此单个文件会破坏相关调用。

   验证：直接提取当前 read_agent_name 原函数，输入包含合法 name front matter 的 Markdown，在第 4095 字节后放置“汉”；catch_unwind 返回 true。没有调用外部模型。

   建议：按字符边界裁剪，或只按行读取 front matter 并设置安全的读取上限。增加中文/emoji 跨越 4096 边界的测试，检查既不 panic，也能正确得到 name。

4. **[P2] 多个客户端可互相覆盖原生 PTY 尺寸。**

   位置：crates/server/src/websocket.rs:72；crates/terminal/src/session.rs:703–731。

   WebSocket 虽然生成 client_id，但输入和 resize 都没有将客户端身份传给 PaneManager。每个已 attach 的客户端都能直接调整同一 PTY。旧版 src/pane-manager.js:2429–2464 则由最近输入的客户端持有尺寸归属，并在断开时释放。

   触发：主窗口与第二窗口打开同一窗格，两个窗口大小不同。后台窗口的 resize 会改变前台 TUI 的行列数，造成换行、重绘和光标布局跳动。原生桌面已经提供 openNewWindow，因此这是正常产品路径。

   验证级别：代码路径确认并与旧实现逐项比较；本轮未运行两个真实桌面窗口的交互复现。

   建议：将 client_id 接入输入与 resize，恢复尺寸归属规则，处理断连释放；增加两个 WebSocket 客户端、不同尺寸和归属切换测试。

5. **[P2] Clink 将 OSC 7 错发为 OSC 133 的子命令。**

   位置：src/shell-integration.js:21、39。

   Lua helper osc(payload) 固定添加 ESC ]133;，目录报告却调用 osc('7;' .. cwd)，实际字节为 ESC ]133;7;file:///... BEL。目录扫描器只识别 ESC ]7;... BEL，因此 cmd/Clink 的自动目录跟踪无效。

   验证：将该拼接产生的序列送入项目现有 OscScanner，cwd 为 null；同一路径改为正确 OSC 7 后得到 D:/review。这里验证的是生成序列与消费解析器，未启动真实 Clink。

   建议：单独生成 OSC 7，OSC 133 helper 继续用于 A/B/C/D。补生成的 Lua 目录序列与 OscScanner 的衔接测试，不能只检查脚本中出现了字符串 7。

**综合维护问题**

- Electron/Node 默认入口、TypeScript rewrite 和 Rust native 三套实现同时存在。两处目录跟踪缺陷和尺寸归属差异说明，接口/schema 对齐不能替代状态变化及副作用对齐。应将同一场景的“输入—事件—元数据—重启后结果”用于双实现契约验证。
- 跨模块大文件仍是审查成本来源，包括 public/app.js、src/pane-manager.js、crates/server/src/mcp.rs、automation.rs 与 checkpoints.rs。现有 scripts/check-arch.mjs 的 SOURCE_DIRS 和扩展名只覆盖 JavaScript 范围，不约束 Rust 文件。建议优先沿文件操作、外部命令、会话状态和协议路由这些边界拆分；文件长度本身不单独判定为功能缺陷。
- 测试门禁覆盖了大量正常路径，但缺少最终目标路径链接、UTF-8 截断、完整 OSC 消费和多客户端归属这些边界。优先把本次缺陷转为回归场景，比单纯增加测试数量更有价值。

**本轮验证与限制**

- node scripts/check.mjs：exit 0；ESLint、语法和架构预算检查通过；926 tests，923 pass，3 skipped，0 fail。
- cargo test -p agentsplit-terminal --locked --target-dir target：显式捕获 cargo_exit=0；22 个单元测试与 2 个真实 PTY 集成测试通过。本轮未运行全 Rust workspace、桌面 GUI 或真实外部服务验收。
- 隔离复现脚本：tmp/review-probes-20270101.mjs。它直接提取当前两个私有函数编译测试，并链接本轮构建的终端库；属于局部验证，不等价于 HTTP/安装包端到端验收。
- 原始输出：tmp/review-check-20270101.log、tmp/review-terminal-tests-20270101.log、tmp/review-probes-20270101.log。tmp 按仓库规则忽略；本报告不修改历史审查报告。
- 安全、存储、桌面和远程模块做了重点抽查；未穷尽所有路由、全部 106 个 MCP 工具、所有平台和错误分支。没有根据历史文档认定旧凭据仍有效，也没有读取或验证真实密钥。

建议处理顺序：目标路径链接保护 → 原生目录跟踪 → UTF-8 panic → 多客户端尺寸归属 → Clink 序列。修复后补定向回归，再重跑相应门禁与原生迁移验收。
