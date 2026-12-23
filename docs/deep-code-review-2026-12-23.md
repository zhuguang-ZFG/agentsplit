# 深度代码审查：2026-12-23

基线：`b3cd0b6`，开始时工作区干净。本轮继续审查 Git 写操作、终端快照重放、文件读写边界、窗格生命周期和异步 UI；不重复上一轮已经关闭的五个问题。

## 已发现并修复的问题

### 1. [P1] Stash 按可变序号操作，可能删除错误条目

位置：`src/git-changes.js` 的 `stashAction`、`src/routes-git.js` 和 `public/app.js` 的 Stash 按钮处理。

复现：列表显示 A 为 `stash@{0}`，另一个终端创建 B，B 占据序号 0。仍点击旧列表中 A 的删除按钮，原实现删除 B，A 保留。应用和弹出操作同样使用旧序号。已在独立真实 Git 仓库复现，未操作本项目的 Stash。

修复：前端提交所选条目的完整哈希；缺少哈希、条目消失或不一致时返回 `409 STASH_CHANGED`，前端刷新列表。应用始终使用固定对象 ID。弹出及删除在持有 Git 自身的 `refs/stash.lock` 时重新校验目标、读取并更新 reflog；弹出在同一锁期间按对象 ID 应用，冲突时不移除条目。删除最后一个条目同时锁定并清理 packed refs，避免旧引用复活；写入失败在锁内回滚，清理时只移除本次成功取得的锁。linked worktree 使用 Git 返回的共享目录。Stash Diff 也绑定所选对象，避免预览另一条目。

新增真实 Git 回归验证：apply/pop/drop 过期请求无副作用、校验后序号变化、持锁时外部 Git 写入被阻止、冲突保留条目、最后一个 packed Stash 删除、linked worktree、中间条目删除后的 reflog 完整性、写入失败回滚及锁释放。同步 HTTP 集成测试。

支持边界：安全删除适用于 Git files 引用后端。对于 reftable 等其他引用后端，应用和预览仍按对象 ID 工作；弹出/删除返回明确错误并保留原条目，不冒险直接修改未知存储格式。进程在多文件写入过程中被强制终止或机器断电的恢复，仍遵循 Git 锁文件及存储本身的恢复边界。

### 2. [P1] Diff 截断后，“暂存此块”会处理未显示的内容

位置：`public/app.js` 的 `openChangeDiff`、`src/git-changes.js` 的 `getProjectFileDiff` 和 `applyFileHunk`。

复现：构造超过默认 512 KiB 预览上限的单个变更块，预览末尾不包含 `HIDDEN-END-MARKER`。原实现仍渲染该块的操作按钮，并根据完整 Diff 摘要应用完整变更块，暂存内容包含未显示的标记。

修复：截断预览不返回可操作的摘要，不渲染按块操作按钮；服务端也拒绝超出预览上限的 Diff，防止绕过 UI 后操作隐藏部分。整文件暂存及取消暂存仍可使用。真实 Git 回归确认索引保持不变；Electron DOM 回归确认截断时没有 hunk 按钮，完整预览仍有按钮。

### 3. [P2] 快照丢弃视口末尾空白行，重连后输出覆盖旧文本

位置：`src/terminal-snapshot.js` 的 `serializeTerminalSnapshotWithInfo`。

复现：4 行视口输出 8 行并换行，原视口为 `line-5 / line-6 / line-7 / 空行`，重放后变为 `line-4 / line-5 / line-6 / line-7`。继续写入 `NEXT`，原终端显示独立的 `NEXT`，重放终端把最后一行覆盖为 `NEXT-7`。这影响回放缓冲耗尽后的快照恢复，不要求终端进程重启。

修复：保留维持滚动视口和光标位置必需的尾部空白行。使用真实 xterm headless 实例序列化、重放并继续输入验证结果。

### 4. [P2] 快照未恢复输入模式，重连后按键和粘贴行为改变

位置：`src/terminal-snapshot.js`。

复现：源终端开启 application cursor keys 和 bracketed paste 后产生文本；重放快照的新终端两项模式均为 false。Shell 和 TUI 原本等待的方向键序列、粘贴包裹序列因而改变。

修复：在绘制快照后恢复公开模式 API 中的方向键、小键盘、bracketed paste、插入、换行、焦点和鼠标跟踪等状态，再定位光标。回归验证 bracketed paste、方向键、小键盘、焦点和鼠标拖动模式；空白 alternate screen 也保留屏幕及模式状态。未把瞬态 synchronized output 强行恢复到新渲染器。

## 验证与审查边界

- 修复前复现记录位于忽略目录 `tmp/deep-review-b3cd0b6/repro.mjs`，该脚本断言原始错误行为，不能作为修复后的通过测试。
- 新增正式回归文件 `tests/deep-review-regressions.test.js`，扩展终端快照测试及 Electron UI smoke；UI 中的 Git 写请求被替身接管，不修改本项目的索引或 Stash。
- 最终 `npm.cmd test`：455 项，452 通过、3 跳过、0 失败。`npm.cmd run check`：154 个文件语法检查通过，446 项非集成测试中 443 通过、3 跳过、0 失败。Electron UI smoke 通过，覆盖截断 Diff 按钮、Stash 版本请求、既有工作区/编辑器和重连流程，无页面异常。最后收紧 packed refs 匹配后，再次运行 packed Stash、中间条目、故障回滚及空白备用屏幕四项针对性测试，全部通过。`git diff --check` 通过。
- 已检查但未列为问题：已暂存新文件丢弃未暂存改动、上一轮工程恢复和文件保存修复。
- 本轮没有执行外部 GitHub 写操作、依赖升级、提交推送或更新本机快捷方式；变更留在工作区待审阅。不宣称已完成所有平台及全部交互组合的穷尽审计。
