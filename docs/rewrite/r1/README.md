# 重写计划 R1：工程骨架

状态：**已完成（待验证输入复核）**　基线：`83d9b94`　日期：2026-12-29

上级方案：`../../rewrite-plan-2026-12-29.md`　前置：`../r0/README.md`

## 已落地结构

```text
tsconfig.base.json              # 共享严格 TypeScript 配置
package.json                    # npm workspaces + rewrite:* 脚本
packages/
  protocol/                     # @agentsplit/protocol
    src/index.ts                # 版本/事件/错误码/路由常量 + Zod 核心 schema
    test/protocol.test.ts
  persistence/                  # @agentsplit/persistence
    src/index.ts                # 类型化 JsonStore：版本迁移、串行写、原子写、损坏隔离
    test/persistence.test.ts
apps/
  server/                       # @agentsplit/server
    src/app.ts                  # Fastify 空壳：/healthz、/api/v1/state
    src/index.ts                # 独立启动入口
    test/app.test.ts
  web/                          # @agentsplit/web
    index.html
    src/main.tsx                # React + Vite 空壳（不替换旧界面）
    vite.config.ts
.github/workflows/rewrite.yml   # 新工程 CI：npm ci + npm run rewrite:check
```

## 根脚本

| 脚本 | 作用 |
|---|---|
| `npm run rewrite:typecheck` | 四个 workspace 全部 `tsc --noEmit` |
| `npm run rewrite:test` | protocol / persistence / server 的 Vitest 测试 |
| `npm run rewrite:build` | protocol/persistence tsc 构建 + server tsup + web Vite 构建 |
| `npm run rewrite:check` | 顺序执行 typecheck → test → build |

旧系统脚本保持原样：`npm run check`、`npm run test`、`npm run pack`、`npm run test:ui` 等不依赖新 workspace 产物。

## 验证记录

- 通过：`npm run rewrite:typecheck`（4 个 workspace）。
- 通过：`npm run rewrite:test`——protocol 4、persistence 6、server 3，共 13 项通过。
- 通过：`npm run rewrite:build`——protocol/persistence `tsc`、server `tsup`、web `vite build`。
- 通过：独立运行 `apps/server/dist/index.js` 后 `GET /healthz` 返回 200 与 `{ ok: true, service: "agentsplit", protocolVersion: 1 }`。
- 通过：旧系统 `npm run check`——ESLint、语法、架构门禁与 922 项测试（919 通过 / 3 跳过 / 0 失败）。
- 通过：旧系统 `node scripts/ui-smoke.mjs`——boot 2012 ms，无页面异常。
- 通过：旧系统 `npm run pack`（离线 `electronDist`）+ `verify-local-build.mjs`——289 个应用文件、3 个额外资源匹配；打包产物未包含新 workspace 运行依赖（481 MB）。
- `task_verify run`：**unverified**，原因 `verification-inputs-changed-review-required`：新增 workspace 的 `package.json`、`tsconfig.json`、`vitest.config.ts`、测试文件、根 `package.json`/`package-lock.json` 以及 `eslint.config.js` 的构建产物忽略项改变了验证输入；请先复核这些输入与新增测试，再以新基线重跑。

## 边界与约束

- `@agentsplit/protocol` 不依赖服务端代码；`@agentsplit/persistence` 同样独立。
- `apps/server` 通过 Fastify 插件/路由组合根承载；当前只提供空壳健康与状态路由，不接入旧数据目录或旧端口，避免影响运行中的 AgentSplit。
- `apps/web` 是独立构建产物（`apps/web/dist/`），不替换 `public/`，也不被旧 Electron 打包引用。
- 新 workspace 代码使用严格 TypeScript；旧 JS 文件不强制迁移。
- 新增测试仅位于新 workspace（`packages/*/test`、`apps/server/test`），未修改既有 `tests/`、`scripts/check.mjs` 或运行策略。

## 下一阶段（R2）

1. 在 `packages/protocol` 落地 239 条路由与 17 个 WS 事件的完整 schema、鉴权声明和兼容层；
2. 在 `packages/persistence` 增加 Repository 接口与旧数据迁移测试；
3. 逐域把旧 `src/features/*` 路由迁到 `apps/server`，旧 `/api/*` 与 `/api/v1/*` 并行。
