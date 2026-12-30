# R0 基线报告

- 日期：2026-12-29
- 基线提交：`83d9b94d19304219f7b5813a28bed69c2a5e6083`
- 主环境：Windows 10.0.26300 x64，16 核，15,557 MiB 内存，Node `v24.14.0`，Electron `45.8.2`

## 1. 自动化检查归档

| 检查 | 结果 | 证据 |
|---|---|---|
| `task_verify run` | `agentsplit-check` **passed**，退出码 0，耗时 80.25 s；`task_verify` 状态 `unverified`（`uncovered` 为 R0 新增的文档/JSON 夹具，非代码检查失败） | task_verify 输出 |
| `tests/integration.test.js` | **9 通过 / 0 失败 / 0 跳过**，15.31 s | 手工运行输出 |
| `scripts/ui-smoke.mjs` | **通过**，启动到可见终端 2153 ms，覆盖 boot、modal guard、knowledge、project handoff、Quick Open、Magpie、GitHub、WebSocket 重连、无页面异常 | 手工运行输出 |
| `scripts/ui-a11y.mjs` | **通过**，axe 报告 0 违规、0 严重/关键违规；4 组视口截图差异 0% | 手工运行输出 |
| `scripts/ui-contrast.mjs` | **通过**，light + dark 全部 ink/status ≥ 4.5:1 | 手工运行输出 |
| `scripts/verify-local-build.mjs release/win-unpacked-0.1.35-83d9b94` | **通过**，289 个 app 文件、3 个额外资源匹配 `83d9b94` | 打包校验输出 |
| 夹具校验 | **通过**：全部 JSON 可解析；`normalizeSettings`、`readProjectWorkspaces`（1 个工作区）、`readTaskBoardTasks`（1 个任务）读取成功 | 本次本地验证 |
| 新增脚本静态检查 | **通过**：`eslint`、`node --check` 覆盖 `scripts/rewrite-inventory.mjs` 与 `scripts/rewrite-bench.mjs` | 本次本地验证 |

说明：`task_verify` 把非代码的 R0 JSON/Markdown 产物列为 `uncovered`，因此整体状态为 `unverified`；配置化的 `agentsplit-check` 本身退出码 0。测试与现有断言未修改。

## 2. 性能基线（`performance-baseline.json`）

测量方式：`node scripts/rewrite-bench.mjs`；服务启动为独立子进程冷启动 3 次取中位数，项目树/搜索为临时目录 10,000 个文件 3 次取中位数，回放为 8 MiB `PaneManager._onData` 吞吐，PTY 为 node-pty 子进程 5 次往返取中位数。

| 指标 | 样本 | 中位数 / 结果 |
|---|---|---:|
| 服务端冷启动 | 333.46, 359.37, 356.30 ms | **356.30 ms** |
| 服务端启动后 RSS | 79.60, 80.10, 80.05 MiB | **80.05 MiB** |
| 10k 文件项目树 | 17.52, 3.01, 1.74 ms | **3.01 ms** |
| 10k 文件搜索（Node 引擎，rg 不可用） | 4802.75, 4472.38, 4460.90 ms | **4472.38 ms** |
| 回放吞吐（8 MiB） | 5.54 ms | **1443.34 MiB/s** |
| PTY echo 往返 | 19.11, 16.07, 15.32, 15.27, 16.00 ms | **16.00 ms** |
| Electron 可见终端（UI smoke） | 1 次 | **2153 ms** |

基线局限：
- 仅在本机 Windows 与当前 Node 版本下测量；macOS/Linux 需要在 CI 补测；
- 10k 文件搜索使用 Node 引擎（本机该进程未找到 ripgrep 可执行文件），重写对比时保持同一引擎；
- Electron 首屏为单次 UI smoke 观测值，R1 起应增加到多次采样；
- 回放吞吐是 `_onData` 内存管线指标，不包含真实 PTY 输出产生速度。

## 3. 锁定的 R0 交付物

- [x] 行为矩阵：`behavior-matrix.md`
- [x] 路由与 WS 协议清单：`api-routes.json`、`ws-protocol.json`、`api-inventory.md`
- [x] 持久化与数据结构清单：`storage-inventory.md`
- [x] 脱敏 v0.1.35 夹具：`fixtures/v0.1.35/`
- [x] 性能基线：`performance-baseline.json`（脚本 `scripts/rewrite-bench.mjs`）
- [x] 发布/升级/回滚基线：`release-and-rollback.md`
- [x] 冻结验收标准：`acceptance-criteria.md`
- [x] 现有测试、UI smoke、a11y/对比度、打包与数据夹具验证记录

## 4. R0 退出结论

R0 已完成，可进入 R1（workspaces + TypeScript + `protocol`/`persistence` 骨架）。在 R1 开始前不修改现有运行代码与发布链路。
