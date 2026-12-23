# 深度代码审查（续）：2026-12-23 第三轮

基线：`3ddd8e7`（`fix: close second-round deep review findings`），开始时工作区干净。审查聚焦上一轮修复后仍未覆盖的交互路径：项目选择/搜索弹窗、GitHub 详情弹窗并发刷新、工程文件搜索与读写边界、Git diff 截断，以及 Issue 标签分页等。

审查阶段未修改产品代码；随后按“完全修复”指令已修复全部 7 项并补充回归测试（见文末《修复记录》）。下列 7 项均已回到源码核实；其中第 3、6 项有可执行复现。未达到证据标准的候选放在文末说明。

## 结论摘要

| # | 严重度 | 问题 | 位置 |
| --- | --- | --- | --- |
| 1 | P2 | 工程选择确认响应迟到时会关闭其他弹窗并按已取消的选择切换工程 | `public/app.js:17389-17404` |
| 2 | P2 | GitHub 仓库搜索在耗时期间丢失新查询，旧结果覆盖当前输入 | `public/app.js:17171-17204` |
| 3 | P2 | `rg` 按文件硬限制 20 条匹配，导致搜索结果静默缺失且 `truncated:false` | `src/project-files.js:724-741,551-600` |
| 4 | P2 | 工程文件读取/搜索/保存校验与使用路径之间存在 symlink TOCTOU，写入回退会跟随 symlink | `src/project-files.js:203-208,376-379,426-438,489-527` |
| 5 | P2 | PR / Issue / Actions 详情弹窗的异步刷新无请求序号，旧响应可覆盖新状态 | `public/app.js:12111-12125,12218-12223,12490-12496,12587,12622` |
| 6 | P3 | Git Diff / Commit / Stash 截断会切断 UTF-8 字符并产生 U+FFFD | `src/git-changes.js:405-411,414-433,518,963,1178` |
| 7 | P3 | Issue 详情仍只读取前 100 个仓库标签，未复用分页逻辑 | `src/github.js:1536-1563` |

---

## 1. [P2] 工程选择确认响应迟到时关闭其他弹窗并按已取消选择切换工程

位置：`public/app.js:17389-17404`（`openProjectPicker` 的 `confirmSelection`）；同一问题存在于原生选择器回调 `:17409-17419`。

触发：在工程选择器输入有效目录并点击确认后，`/api/fs/list` 请求尚未返回时按 Esc/取消关闭弹窗；或者在响应返回前打开了另一个弹窗。

原因：`openProjectPicker` 的 `onMount(modal)` 没有接收 `openModal` 提供的实例绑定 `closeSelf`（`openModal` 在 `public/app.js:7654-7657` 明确为迟到的异步回调提供了该绑定，并注释了防止关闭其他弹窗的意图）。`confirmSelection` 的 `await` 返回后直接调用全局 `closeModal(...)` 和无条件 `onSelect?.(data.path)`，既不检查当前弹窗是否仍是本实例，也不检查是否已被取消。

影响：用户取消选择后仍会被切换到该工程；如果取消后已打开其他弹窗，迟到的响应会把新弹窗关掉，再切换工程。原生目录选择回调同样缺少实例校验。

证据代码：

```js
const confirmSelection = async () => {
  ...
  const data = await apiFetch(`/api/fs/list?path=${encodeURIComponent(target)}`);
  closeModal({ restoreFocus: false, silent: true });
  onSelect?.(data.path);
```

建议：`onMount(modal, closeSelf)`，在 `await` 之后先检查 `modal.isConnected` 与当前弹窗实例一致，再调用 `closeSelf` 与 `onSelect`；取消/替换弹窗后丢弃迟到结果。原生选择器回调也做同样检查。

## 2. [P2] GitHub 仓库搜索在耗时期间丢失新查询，旧结果覆盖当前输入

位置：`public/app.js:17171-17204`。

触发：在 GitHub 仓库搜索框发起一次搜索（请求尚在等待），马上修改关键词或排序/快捷筛选并再次按 Enter/点击搜索；或者点击一个快捷筛选时前一次搜索仍在进行。

原因：`searchGithubRepos` 开头有 `if (ghSearchLoading) return;`，第二次搜索被直接丢弃，但输入框和排序/筛选值已经被用户修改；第一次请求返回后无条件把结果写入 `ghSearchResults` 并按当前输入重绘，不校验查询或请求代次。

影响：界面显示的是旧关键词/旧排序的结果，输入框却是新关键词；用户可能据此选择错误仓库。快捷筛选（`ghRecommendRow`）在加载中同样会静默失败。

建议：不要用单一加载标志直接丢弃新搜索；为每次搜索分配递增序号（或 AbortController），允许新搜索抢占，只有序号仍为最新时才写入结果和重绘；按钮状态按最新请求维护。与现有 `navigateTo` 的 `loadSeq` 模式保持一致。

## 3. [P2] `rg` 按文件硬限制 20 条匹配，搜索结果静默缺失且 `truncated:false`

位置：`src/project-files.js:736-737`（`--max-count` / `'20'`）、`:551-600`（`filterRgOutput` 只在结果数量达到全局 `maxResults` 时置 `truncated`）。

触发：一个文件中有超过 20 行匹配，或请求的 `limit` 大于 20（API 默认 100，最大 200）。

原因：ripgrep 内容搜索固定传入 `--max-count 20`，ripgrep 每个文件只输出前 20 条匹配。`filterRgOutput` 只看到这 20 条，无法知道后面还有匹配，因此 `truncated` 仍为 `false`。Node 回退路径没有这个按文件上限。

复现：在临时工程写入一个包含 50 行 `needle` 的文件，调用 `searchProjectFiles(root, 'needle', { limit: 100, useRg: true })`，实际返回：

```json
{"engine":"rg","count":20,"truncated":false,"last":20}
```

影响：搜索结果不完整，界面不显示“已截断”；用户会误以为文件中只有 20 处匹配。依赖搜索的应用内查找/跳转也会漏掉后 30 行。

建议：移除固定的 `--max-count 20`，或至少设为大于当前请求上限的值，并在截断时可靠传播 `truncated`（可让 `filterRgOutput` 在多文件/单文件达到上限时标记，或让 rg 多输出一条哨兵匹配以检测截断）；同步测试 Node/rg 两条路径的截断语义。

## 4. [P2] 工程文件读取/搜索/保存校验与使用路径之间存在 symlink TOCTOU

位置：`src/project-files.js:203-208`（`collectTextFiles` 的 `lstat` 后记录路径）、`:376-379`（Node 搜索 `fsp.readFile(file.absolute)`）、`:423-438`（`readProjectFile` 校验收尾后 `fsp.open(abs, 'r')`）、`:489-527`（`writeProjectFileUnlocked` 校验和 `currentBuffer = await fsp.readFile(abs)`，以及 `rename` 失败时 `fsp.writeFile(abs, nextBuffer)` 回退）。

触发：在工程目录内运行的本地进程（例如被启动的 agent 或恶意脚本）在校验与实际读/写之间把目标文件替换为指向工程外部的 symlink。

原因：校验阶段使用 `lstat`/`realpath` 确认目标是普通文件且在工程根内，但随后按路径名重新 `open`、`readFile` 或 `writeFile`；这些调用会跟随刚替换的 symlink。读取路径会把外部文件内容返回给 UI；搜索路径也会读取外部文件；写入回退路径（Windows 上 `rename` 遇到 EPIPE/EPERM/EBUSY/EACCES 等常见错误时）会沿 symlink 写到工程外部。`collectTextFiles` 递归时目录项也可能在 `readdir` 后被替换成目录 symlink，导致继续遍历工程外部目录。

影响：突破工程目录边界保护，泄露或覆盖工程外文件。前提是同一用户权限下已有进程能在工程目录制造并发替换，因此风险低于普通路径穿越，但这是已声明边界上的真实绕过。

建议：读取/写入都尽量在已校验的句柄上完成：POSIX 使用 `O_NOFOLLOW`（或对打开后的句柄做 `fstat` 与之前 `lstat` 的 inode/dev 比对，并重新核对 realpath）；Windows 下打开后核对句柄元数据与路径解析结果，避免在校验后用路径名重新打开。移除 `writeProjectFileUnlocked` 中跟随 symlink 的直接写入回退，无法安全原子替换时返回明确的失败；递归搜索也尽量使用 no-follow 打开目录或在每层重新核对真实路径。

## 5. [P2] PR / Issue / Actions 详情弹窗的异步刷新无请求序号，旧响应可覆盖新状态

位置：`public/app.js:12111-12125`（PR 详情 `load()`）、`:12218-12223`（Issue 详情 `load()`）、`:12490-12496`（Actions 运行 `load()`）；相关触发点：PR 标签/审查人/草稿/状态操作 `:11500-11545`，Issue 编辑/评论/状态操作 `:12325-12345,12420-12453`，Actions 重新运行/取消后各自延迟 1200ms 的刷新 `:12587,12622`。

触发：在详情弹窗中快速连续执行两个操作（例如添加标签后立即关闭 Issue、或 PR 的「转为草稿」和「关闭 PR」、Actions 的重新运行和取消在 1.2 秒内先后提交）。每个操作各自 `await apiFetch(...)` 后再 `await load()`；`load()` 没有请求序号或取消保护。

原因：两个 `load()` 各自发出 GET，响应返回顺序不保证；先发出的 GET 可能后返回，并把较旧的 `data` 重新渲染到 `bodyEl`。Issue/PR 的 `load()` 在请求开始时清空 `bodyEl`，但在 POST 待完成期间旧按钮仍可点击；Actions 则是两个独立的 `setTimeout` 各触发一次 `load()`。

影响：界面显示过期的标签、审查人、状态、评论/Diff 或 Actions 状态；随后基于旧 UI 的操作会针对过期状态（例如把已关闭的 Issue 再次显示为 OPEN），造成困惑或错误请求。

建议：为每个弹窗维护 `loadSeq`（或 AbortController），只接受最新请求的响应；写操作串行化或共享 busy 锁，并在新请求开始时使旧请求失效；Actions 的延迟刷新合并为单次定时器且在提交新操作时取消旧定时器。

## 6. [P3] Git Diff / Commit / Stash 截断会切断 UTF-8 字符并产生 U+FFFD

位置：`src/git-changes.js:405-411`（`truncateUtf8`）；使用点 `:518`、`:963`、`:1178`；未跟踪文件预览 `:414-433,502-503`。

触发：带有多字节 UTF-8 字符的 Diff/Commit/Stash 输出超过截断上限，且截断位置落在多字节字符中间（或者未跟踪文件超过 `synthMaxBytes` 时读取的前缀字节落在字符中间）。

原因：`buf.subarray(0, maxBytes).toString('utf8')` 直接解码被切断的字节序列，产生替换字符 U+FFFD；若 `lastNewline` 不在后半段则不会去掉该字符。`synthesizeUntrackedDiff` 同样把 `readFilePrefix` 截出的 Buffer 直接 `toString('utf8')`。`github.js` 上一轮已经修正了同类问题，但 `git-changes.js` 仍是旧实现。

复现：调用 `getProjectFileDiff`，mock 的 `git diff` 返回含 100 个 `中` 的文本，`maxBytes: 200` 时输出末尾包含 `U+FFFD`；`maxBytes: 202` 时不包含。未跟踪文件写入约 100 KB 的中文文本，默认 `synthMaxBytes` 预览也会出现 `U+FFFD`。

影响：截断预览显示损坏字符，复制/保存 Diff 时把替换字符带入结果，用户看到误导性的文件内容（不影响磁盘原文件）。

建议：与 `src/github.js` 的 `truncateUtf8` 一致，回退到完整 UTF-8 字符边界再解码；`readFilePrefix`/未跟踪 Diff 也按字符边界修正或清晰标记截断。补充多字节、换行和刚好边界测试。

## 7. [P3] Issue 详情仍只读取前 100 个仓库标签，未复用分页逻辑

位置：`src/github.js:1536-1563`。

触发：仓库标签超过 100 个，打开 Issue 详情并在标签输入框的 datalist 中选择标签。

原因：上一轮为 PR 详情的 `repos/.../labels` 加入了 `fetchGithubRestList` 分页，但 `getIssueDetails` 仍使用单次 `gh api repos/<repo>/labels?per_page=100`，并且解析后 `.slice(0, 200)`；第 101 个标签之后不会返回，也无截断提示。

影响：Issue 标签自动补全不完整，用户无法从列表选择后面的标签。

建议：复用 `fetchGithubRestList` 获取标签列表并传播截断状态；Issue 与 PR 使用一致的分页上限与错误/限流元数据。

---

## 已复核但不列为问题

- **Magpie 工程 Profile 绑定并发写入**：子审查候选认为 `src/magpie.js:1076-1091` 的同步读改写存在竞争；核实 `setProjectProfileBinding`、`renameProjectProfileBindings` 在同一个 Node 进程内没有 `await` 间断，事件循环不会让同进程请求在读写之间交错；多进程场景存在一般性的配置文件跨进程限制，本轮不作为高置信缺陷。`renameProjectProfileBindings` 在外部 CLI `await` 之后重新读取最新存储，也能保留其间完成的绑定。
- **`server.js` `/api/project/tree`、`/api/project/ports`、`/api/project/scripts` 方法校验**：子审查候选称缺少 405；源码 `src/server.js:1081-1085,1138-1142,1179-1183` 已有 `method !== 'GET'` 检查，已剔除。
- **`scripts/release.mjs`**：版本参数经过语义化版本白名单，`--notes` 作为 `gh` 参数数组传入而非 shell 拼接，未发现新的高置信问题。
- **`public/src` 纯模块**：`terminal-input`、`terminal-export`、`terminal-capture`、`layout`、`workspace-layout`、`settings-client`、`format-utils` 复核未发现新问题（重点检查了路径引用解析、HTML 转义和布局重排）。
- 上一轮 11 项修复及此前的锁、Git、快照等修复不在本轮重复报告范围。

## 验证与审查边界

- 本轮只审查，没有修改产品代码，未运行完整测试套件；代码状态仍为提交 `3ddd8e7`。
- 复现 3：真实 `rg 15.1.0`，临时工程，50 行匹配，`limit:100` 返回 `count:20, truncated:false`。
- 复现 6：真实 `getProjectFileDiff`，mock git 输出多字节文本，`maxBytes:200` 的 diff 包含 `U+FFFD`，`maxBytes:202` 不含；未跟踪文件预览也验证到 `U+FFFD`。
- 前端第 1、2、5 项为源码路径与异步时序核实，未构造真实 Electron 交互复现；第 4 项为文件竞态源码核实，未在 Windows 上稳定触发 symlink 替换。
- 未做跨平台实机验证，未执行 GitHub 外部写操作。

## 修复记录（完全修复）

7 项均已修复：

| # | 修复要点 | 位置 |
| --- | --- | --- |
| 1 | 工程选择器使用 `openModal` 的实例级 `closeSelf`，确认与原生选择回调在 `await` 后检查 `modal.isConnected`，取消/替换弹窗后丢弃迟到结果 | `public/app.js` |
| 2 | `searchGithubRepos` 使用递增请求序号与 `AbortController`，新搜索抢占旧搜索；失效响应不写入结果，`返回我的仓库` 也会取消在途搜索 | `public/app.js` |
| 3 | `rg` 的 `--max-count` 从固定 20 改为 `maxResults + 1`，保留全局上限同时让过滤层可靠设置 `truncated` | `src/project-files.js` |
| 4 | 新增 `openVerifiedRegularFile`：`O_NOFOLLOW`（支持平台）+ 句柄/路径 `dev,ino` 比对 + 真实路径边界校验；读取、Node 搜索、写入回退均改用已验证句柄，目录遍历逐层核对，移除按路径直接写入的 symlink 回退 | `src/project-files.js` |
| 5 | PR / Issue / Actions 弹窗增加 `loadSeq`，只应用最新刷新响应；弹窗已关闭时不发请求/不渲染 | `public/app.js` |
| 6 | `git-changes.js` 新增完整 UTF-8 尾部清理，Diff/Commit/Stash 截断与未跟踪文件预览不再产生 `U+FFFD` | `src/git-changes.js` |
| 7 | Issue 详情仓库标签改用 `fetchGithubRestList` 分页并返回 `repoLabelsTruncated` | `src/github.js` |

新增 `tests/deep-review-round3-regressions.test.js`（5 项），并更新 `tests/github.test.js` 中 Issue 标签 API mock 的期望 URL 以匹配分页请求（未削弱断言）：

- `node --test --test-concurrency=1 tests/deep-review-round3-regressions.test.js`：5 项全部通过（含真实 `rg` 50 条匹配、UTF-8 截断、symlink 读/写竞态、Issue 标签分页）。
- 相关既有测试：80 项通过、1 项按平台跳过、0 失败。
- `npm.cmd run check`：509 项，506 通过、3 跳过、0 失败。
- `npm.cmd test`：518 项，515 通过、3 跳过、0 失败。
- `npm.cmd run test:ui`：Electron UI smoke 通过，无页面异常。
- `task_verify run`：新增/更新测试经审阅并由下一轮基线接管后返回 `not-required`（无待执行配置检查）。
