# 第二轮代码审查：性能瓶颈与潜在缺陷修复（2026-12-28）

基线：`d94dc96` + 第一轮修复。本轮重点审查自主编排与计划校验、合并冲突台、检查点、Agent 探针、定时任务、任务板与 PR 轮询，确认并修复下列瓶颈与缺陷。

## 性能瓶颈

| # | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | `src/features/merge-desk.js` `buildStatus` | 每个冲突文件串行执行 3 次 `git show` + 读工作区，最多 80 个冲突文件时串行 320+ 次进程/文件操作；`readStage`/`readWorking` 对大文件先完整读入内存再截断。 | 冲突文件按有界并发 8 处理；`readStage` 改为流式读取 256KB 上限并带超时，达到上限即终止子进程；`readWorking` 通过 `openVerifiedRegularFile` 流式读取/哈希，避免整文件读入；返回真实总数 `conflictCount` 与 `conflictsTruncated`。 |
| 2 | `src/checkpoints.js` `listCheckpoints` / `diffCheckpoint` | 清单读取与文件对比串行执行；对比阶段每个文件多次顺序读取。 | 清单并发读取；对比按 8 个文件一批并发处理，保持 `MAX_COMPARE_FILES` 与 `truncated` 边界语义。 |
| 3 | `src/agent-probe.js` `probeAgents` / `codexSessionFile` | 所有窗格的会话尾部读取串行；同项目多个 Codex 窗格重复扫描同一份会话历史。 | 窗格探测有界并发 6；每次探测按 `cwd + CODEX_HOME` 共享 Codex 历史扫描 Promise，并缓存 adapter 查找表。 |
| 4 | `src/autonomy/integration.js` `integrateRun` | 每个计划步骤都重新执行 `git worktree list`，且后段查找集成分支工作区时再次执行。 | 在校验阶段前统一列出一次工作区拓扑并复用（期间不会创建/修改工作区）。 |
| 5 | `src/autonomy/plan-schema.js` `topologicalOrder` | 依赖图使用 `queue.shift()` 且每弹出一个节点遍历全部步骤，O(V·E)；重复 dep 会抬高入度导致误判环。 | 建立 `dependents` 邻接表 + 索引游标队列，O(V+E)，并对每个步骤的 `deps` 去重。 |
| 6 | `src/autonomy/plan-validator.js` `validatePlan` | 循环中 `steps.find` 与 `order.indexOf` 造成额外线性查找。 | 建立 `stepById` 与 `orderRank` 映射。 |
| 7 | `src/autonomy/replan-tasks.js` | `cleanupReplanTasks`、`releaseRunTasks`、`stageReplanTasks` 回滚对每个任务都重新 `GET /api/tasks` 读取整个任务板。 | 批处理内复用单份任务板快照并随成功变更推进 `revision`，遇到版本冲突或失败时失效重读。 |
| 8 | `src/features/schedules.js` `listPullRequests` | PR 轮询串行执行最多 12 个项目的 `gh` CLI 调用。 | 并发 4 路执行，按项目索引汇总保持结果顺序。 |
| 9 | `src/task-board.js` `dispatchTasks` | 并发 `Promise.all` 中若某个工作区 `realpath` 失败，会放弃整个分派结果。 | 单个工作区失败只抛出定位到该任务的 409 错误。 |

## 潜在 Bug

| # | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | `src/features/merge-desk.js` `listConflictFiles` | 冲突数量超过 `MAX_CONFLICTS=80` 时 `conflictCount` 仍等于展示数量，前端无法知道还有未展示冲突；`continue` 也只检查前 80 个。 | 返回 `{ files, total }`，暴露 `conflictCount` 与 `conflictsTruncated`；`continue` 按真实总数拦截。 |
| 2 | `src/features/merge-desk.js` `resolve` 删除分支 | `git rm -f` 失败后回退 `git rm --cached` 的失败被忽略，可能返回“解决成功”但冲突仍存在。 | 回退命令也校验结果，失败时抛出 `GIT_FAILED`。 |
| 3 | `src/features/merge-desk.js` `readStage` | 超长阶段文件截断时可能切在多字节 UTF-8 字符中间；`readWorking` 跟随符号链接且对超大文件全量读取。 | 截断边界回退不完整 UTF-8 尾字节；工作区文件使用 `openVerifiedRegularFile` 拒绝符号链接/越界路径，大文件流式哈希。 |
| 4 | `src/checkpoints.js` `diffCheckpoint` | 对比模式下只处理 `changed` 条目，但 `entry.kind` 仍计算 `'same'`；达到上限时的 `truncated` 判断不一致。 | 移除不可达的 `'same'` 分支；批次处理统一按 `MAX_COMPARE_FILES` 设置 `truncated`。 |

## 回归测试

新增 `tests/perf-bugfix-round2.test.js`（5 个测试）：

- `topologicalOrder` 重复依赖去重、环检测与 400 步长链线性表现。
- `validatePlan` 24 个并行重叠范围步骤的自动串行化结果合法且与拓扑序一致。
- 真实 Git 冲突仓库下的 merge-desk `status`/`resolve`：>256KB 阶段流式截断、`conflictCount`、`expectedHash` 冲突保护与逐步解决。
- 多个 Codex 窗格共享项目时探测模型与结果顺序正确。
- `cleanupReplanTasks` / `releaseRunTasks` 批处理只读取一次任务板快照且 `revision` 正确递进。

## 验证结果

- `npm run check`：通过；ESLint、语法检查、架构预算通过；838 测（835 pass / 3 skipped / 0 fail）。
- `node --test tests/integration.test.js`：9/9 通过。
