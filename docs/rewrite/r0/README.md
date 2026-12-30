# 重写计划 R0：基线与护栏

状态：**已完成**　基线：`83d9b94`（AgentSplit 0.1.35）　日期：2026-12-29

上级方案：`../../rewrite-plan-2026-12-29.md`

## 产物索引

| 文档/目录 | 内容 |
|---|---|
| `baseline-report.md` | 测试、UI smoke、a11y/对比度、打包校验和性能基线结果 |
| `behavior-matrix.md` | 12 个功能域的行为、现有实现、测试资产与重写后对等验收 |
| `api-inventory.md` | 239 条 REST 路由、WS 事件、鉴权与协议化验收要求 |
| `api-routes.json` | 机器可读路由快照（239 条，含来源和 flags） |
| `ws-protocol.json` | 机器可读协议版本、事件名、错误码与路由常量 |
| `storage-inventory.md` | `<AGENTSPLIT_HOME>` 及外部数据源清单、版本与迁移原则 |
| `fixtures/v0.1.35/` | 合成脱敏旧数据夹具（设置、窗格、工作区、任务、便签、知识库等） |
| `performance-baseline.json` | 可重复测量的性能基线（服务启动、RSS、10k 搜索、回放、PTY） |
| `acceptance-criteria.md` | 冻结的 R1–R5 功能、协议、数据、测试、安全、性能与发布门禁 |
| `release-and-rollback.md` | 打包、更新、快捷方式和回滚流程基线 |

## 可重复执行的 R0 命令

```bash
node scripts/rewrite-inventory.mjs
node scripts/rewrite-bench.mjs
node scripts/ui-smoke.mjs
node scripts/ui-a11y.mjs
node scripts/ui-contrast.mjs
node scripts/verify-local-build.mjs release/win-unpacked-0.1.35-83d9b94
node --test --test-concurrency=1 tests/integration.test.js
task_verify run
```

## 退出检查

- [x] 行为矩阵与对等验收冻结
- [x] REST / WS 清单冻结为机器可读快照
- [x] 用户数据格式清单与脱敏夹具归档
- [x] 性能基线实测并归档
- [x] 现有测试、UI smoke、a11y/对比度、打包校验归档
- [x] 发布与回滚流程记录
- [x] 新架构验收标准冻结

后续从 R1（npm workspaces、TypeScript、`packages/protocol` 与 `packages/persistence` 骨架）开始；R0 不修改现有运行行为。
