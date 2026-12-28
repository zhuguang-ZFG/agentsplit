# 第三轮代码审查：性能瓶颈与潜在缺陷修复（2026-12-28）

基线：`70a22c4`。本轮覆盖补丁应用、计划自动串行化、进程树遍历、Embit 会话索引、Webhook/SSRF、前端定时与渲染、Electron daemon watchdog 等前两轮未深入审查的模块，确认并修复下列问题。

## 性能瓶颈

| # | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | `src/capabilities/apply-patch.js` `findHunkPosition` | 对每个候选位置收集全部匹配到 `matches` 数组，再 `Math.min(...matches.map(...))` 展开；在 2MB 高重复文件上既产生大数组与 O(N·M) 扫描，又存在参数数量过多触发 `RangeError` 的风险。 | 改为单遍扫描，仅记录最近候选并在出现等距并列时立即返回冲突；用首尾行快速预筛，保留“最近且唯一”语义，不分配匹配数组。 |
| 2 | `src/autonomy/plan-validator.js` `validatePlan` `autoSerialize` | 对每对范围重叠的并行步骤都新增一条依赖，24 个共享范围步骤生成 276 条依赖、40 步生成 780 条，既放大计划图，又可能在再次 `normalizePlan` 时超出每步 30 条依赖上限。 | 按拓扑序目标步骤逆序处理，维护祖先/后代传递闭包；新增依赖时传播祖先，跳过已由祖先关系串行化的步骤。24 步仅 23 条依赖、40 步仅 39 条。 |
| 3 | `src/pane-manager.js` `_collectPaneProcessTreePids` | 进程树 BFS 使用 `queue.shift()`，在大进程快照上为 O(n²)。 | 改为索引游标遍历。 |
| 4 | `src/embit.js` `readEmbitSessionsAsync` | 每个会话目录串行 `fsp.stat`，上限 200 次顺序 IO。 | 有界并发 8 统计目录 `mtimeMs`，保持结果顺序与数值不变；实现压缩后文件行数较基线净减少以满足架构预算。 |

## 潜在 Bug

| # | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | `src/capabilities/apply-patch.js` `findHunkPosition` | 高重复文件上的大量匹配会令 `Math.min(...matches)` 抛出 `RangeError`，打断补丁流程而非返回 `PATCH_CONFLICT`。 | 单遍候选选择与并列提前返回，消除大数组展开。 |
| 2 | `src/capabilities/apply-patch.js` `readPatchTarget` | 仅对补丁结果检查 2MB 单文件上限，目标文件本身可能远超 2MB 却被完整读入内存后才失败。 | 在读取前依据 `lstat` 大小拒绝超过 2MB 的目标文件。 |

## 复核未发现问题的模块

- `src/webhook.js`：URL 校验、DNS 解析后地址固定到 `lookup`（防 DNS rebinding）、内网/回环拦截、串行发送与 outbox 重试逻辑完整。
- `src/remote-node-runtime.js`：并发槽位 FIFO、超时/取消与释放幂等性正确。
- `src/capabilities/command-policy.js`、`src/project-budgets.js`、`src/agent-discovery.js`：正则与预算边界未见可复现缺陷。
- `public/src/autonomy/panel.js`、`public/src/task-dispatch.js`、`public/app.js`：轮询有 generation 防乱序、模板插值有转义、Modal 定时器在关闭时清理。
- `electron/main.js` daemon watchdog：健康超时保留活进程与窗格，避免误杀。

## 回归测试

新增 `tests/perf-bugfix-round3.test.js`（5 个测试），并更新 `tests/perf-bugfix-round2.test.js` 中自动串行化依赖数断言：

- 20 万行高重复文件上的歧义 hunk 返回 `PATCH_CONFLICT`、唯一锚点正确应用。
- 超过 2MB 的补丁目标在读取前被拒绝。
- `autoSerialize` 在非传递重叠图与 40 步共享范围图上生成最小依赖，并以真实图可达性校验“无重叠并行对残留”。
- 3000 节点进程快照的 BFS 遍历与 PID 复用防护。
- 12 个 Embit 会话目录并发统计结果与同步版一致（顺序与 `updatedAt`）。

## 验证结果

- `npm run check`：通过；ESLint、语法检查、架构预算通过；843 测（840 pass / 3 skipped / 0 fail）。
- `node --test tests/integration.test.js`：9/9 通过。
- `npm run test:ui`：通过。
