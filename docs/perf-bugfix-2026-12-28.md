# 性能瓶颈与潜在缺陷修复记录（2026-12-28）

基线：`d94dc96`（工作区干净）。本轮聚焦运行时热路径、会话/项目扫描、代码索引、远程同步与自动化轮询，确认并修复以下问题。

## 性能瓶颈

| # | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | `src/identity.js` `commandLineMatchesHint` / `matchByPackageHint` | 进程识别热路径每次匹配都对每条 package hint 重新规范化命令并 `new RegExp`；进程采样每 2.5 秒对每个进程/窗格执行，非 Agent 进程会遍历全部 hint，产生大量重复正则编译。 | 缓存规范化 needle 与边界正则；命令先规范化一次，先用 `includes(needle)` 预过滤再执行正则。微基准 20k 次 `identifyProcess`：1944ms → 194ms（约 10×）。 |
| 2 | `src/session-history.js` / `src/agent-sessions.js` | `projectSessions` 同步调用 `readClaudeSessions`（最多 500 个文件 × 256KB 同步读取），阻塞事件循环；Codex/Pi/OMP 文件逐个串行 `stat/realpath/读头部`，历史量大时请求延迟高。 | 新增 `readClaudeSessionsAsync`（有界并发 8/32），三类 provider 并行扫描；Codex 元数据读取并发 16；Pi/OMP 候选校验并发 16、头部按批并发读取并保持“最新优先 + 每项目 80 条”语义。 |
| 3 | `src/project-files.js` `collectTextFiles` / `listProjectTree` | 对目录内每个文件串行 `lstat`，大目录/Node 搜索回退时延迟高。 | 以并发 32 批量 stat，并保持原有排序与 `MAX_FILES` 截断语义。 |
| 4 | `src/capabilities/code-index.js` | 导入解析对每个候选路径同步 `lstat`；`findReferences`/`searchCode` 每次调用重新拆分整份文件文本；`computeImpact` 在符号无定义时重复扫描引用；`extractJsImportSpecs` 用数组 `includes` 去重。 | 利用目录遍历得到的已知文件集合 + 探测结果缓存跳过绝大多数 `lstat`；索引条目惰性缓存行数组；引用只扫描一次（200 条结果截取 80 条输出）；导入去重改为 `Set`。 |
| 5 | `src/capabilities/code-index.js` 构建预算 | 二进制文件（含 NUL）在 `totalBytes += stat.size` 之前被 `continue` 跳过，不计入 32MB 读取预算，纯二进制目录可能被持续读入远超预算。 | 所有已读文件字节（含二进制）统一计入预算，超限即停止扫描。 |
| 6 | `src/capabilities/knowledge-base.js` | 搜索知识库时串行读取并解析最多 500 个 Markdown 文件。 | 有界并发（8）读取解析，结果顺序保持不变。 |
| 7 | `src/capabilities/repo-map.js` | `walkProject` 对扫描到的每个文件同步 `statSync`（最多 2 万次），且目录队列使用 `queue.shift()`。 | 移除无用的全量 stat（`collectSymbols` 读取前已自行 stat 校验大小）；队列改为索引游标。 |
| 8 | `src/remote-sync.js` | worktree 增量同步每次都同步读取并哈希全部 ≤2MB 文件（最多 4000 个）；回退完整同步时会重复执行 `collectManifest`；`fetchRemoteArtifact` 使用 `writeFileSync`/`cpSync` 同步写入和复制最多 256MB。 | 缓存文件 `mode:size:mtime` 指纹，未变化文件复用上次哈希；完整同步不重复扫描；fetch 改为异步 `writeFile`/`cp`，解压校验改为异步遍历。 |
| 9 | `src/automation.js` `pollTaskBoard` | 启用任务完成事件规则后每 2 秒读取并 `JSON.parse` 整个 `task-board.json`。 | 使用 `size:mtimeMs:ctimeMs:ino` 指纹跳过未变化文件的读取与解析。 |
| 10 | `src/identity.js`、`src/sessions.js`、`src/ports.js` | 进程树/子孙遍历使用 `queue.shift()`，在大进程树上为 O(n²)。 | 改为数组索引游标遍历。 |

## 潜在 Bug

| # | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | `src/remote-sync.js` `syncRemoteWorkspace` | 增量同步因变更/删除超限回退完整同步时，仍把超限的 `pendingDeletes` 带入脚本，随后触发 `REMOTE_SYNC_DELETE_LIMIT`，与错误提示“使用完整同步”矛盾，导致完整同步失败。 | 仅保留不超过删除上限的 `pendingDeletes`，超限时完整同步不再携带删除列表。 |
| 2 | `src/remote-jobs.js` `writeJobFile` | 直接写临时文件后 `renameSync`，Windows 下目标被短暂占用（EPERM/EBUSY）会失败。 | 改用 `writeFileAtomicSync`（临时文件 + 重试重命名）。 |
| 3 | `src/remote-jobs.js` `hydrateJob` | 服务重启后遗留的 `cancelling` 状态不会被识别为中断，长期停留过渡态。 | `running`/`cancelling` 且无活跃子进程时统一标记 `interrupted`。 |
| 4 | `src/features/remote-files.js` | 目录/文件数量恰好等于 500/1000 时 `truncated` 被误报为 `true`。 | 在截断前判断原始条目数是否超过上限。 |
| 5 | `src/usage-index.js` `isUsageCacheReusable` | 截断缓存仅当 `limit >= entry.size` 才拒绝复用；若新预算大于已读窗口但仍小于文件大小（`bytesRead < limit < size`），会错误复用更窄的截断结果。 | 改为截断条目在 `limit > entry.bytesRead` 时一律不复用。 |

## 回归测试

新增 `tests/perf-bugfix-regressions.test.js`，覆盖：

- `readClaudeSessionsAsync` 与同步读取结果完全一致（含排序、`limit`、`sinceMs`、畸形文件、缺失目录）。
- 代码索引在扫描优化后 `searchSymbols` / `findReferences` / `computeImpact` / `searchCode` 结果正确，二进制文件不进入索引。
- 截断 usage 缓存窗口边界。
- 遗留 `cancelling` 远程作业恢复为 `interrupted`。

## 验证结果

- `npm run check`：通过；ESLint、语法检查、架构预算通过；833 测（830 pass / 3 skipped / 0 fail）。
- `node --test tests/integration.test.js`：9/9 通过。
- 进程识别微基准（400 进程 × 50 轮，共 20k 次 `identifyProcess`）：优化前 1944ms，优化后 194ms。
