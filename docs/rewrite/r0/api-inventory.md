# R0 协议与路由清单

基线：`83d9b94`　生成时间：2026-12-29

## 机器可读快照

- `api-routes.json`：239 条路由的 method、path、声明来源、flags（`manual`/`raw`/`bodyLimit` 等）。
- `ws-protocol.json`：`PROTOCOL_VERSION`、`WS_PROTOCOL_VERSION`、WS 事件名、错误码和协议路由常量。

重新生成：

```bash
node scripts/rewrite-inventory.mjs
```

脚本校验 `createFeatureRouteTable()` 的 204 条 feature 路由全部能在源模块中找到，缺失即失败。

## HTTP 路由概览

| 项 | 数量 |
|---|---:|
| 路由总数 | 239 |
| 扩展路由（`src/extended-routes.js`） | 35 |
| 功能路由（`src/features/*`） | 204 |
| GET | 96 |
| POST | 108 |
| PUT | 10 |
| DELETE | 10 |
| PATCH | 6 |
| 通配 method（`*`） | 9 |
| 带额外 flags 的路由 | 15 |
| manual 路由 | 2 |
| raw 路由 | 9 |

路由来源：

| 模块 | 数量 |
|---|---:|
| `src/extended-routes.js` | 35 |
| `src/features/magpie-routes.js` | 28 |
| `src/features/github-routes.js` | 25 |
| `src/features/ops-routes.js` | 20 |
| `src/features/panes-routes.js` | 15 |
| `src/features/core-routes.js` | 14 |
| `src/features/project-routes.js` | 12 |
| `src/features/agent-capabilities.js` | 11 |
| `src/features/adapters.js` | 10 |
| `src/features/remote-exec.js` | 10 |
| `src/features/schedules.js` | 9 |
| `src/features/legacy-routes.js` | 9 |
| `src/features/code-intelligence.js` | 8 |
| `src/features/inbox-rules.js` | 8 |
| `src/features/settings-routes.js` | 8 |
| `src/features/root-groups.js` | 5 |
| `src/features/merge-desk.js` | 4 |
| `src/features/remote-files.js` | 4 |
| `src/features/team-sync.js` | 4 |

另有 `/healthz` 在 `src/server.js` 内直接处理并绕过 API token；静态资源由服务端文件路由处理，不计入上表。

## 鉴权与边界（当前行为）

- `/api/*` 需要访问令牌；支持全权令牌与只读令牌（`AGENTSPLIT_READ_TOKEN`）。
- 只读令牌访问任何非 GET/HEAD/OPTIONS 请求返回 `403 INSUFFICIENT_SCOPE`。
- `X-AgentSplit-Client: mcp` 的写请求进入 MCP 写限流轨道，超限返回 `429 WRITE_RATE_LIMITED`。
- 回环监听、Host/Origin 校验、CSP 与安全响应头由 `src/server.js` 统一处理。
- 当前路由对象没有统一的输入/输出 schema 与 `auth` 声明；R2 必须把清单中的每条路由映射到 `packages/protocol` 的 method/path/input/output/error/auth 声明，并保留旧 `/api/*` 兼容层。

## WebSocket 协议（当前行为）

| 项 | 值 |
|---|---|
| REST 协议版本 | `1` |
| WS 协议版本 | `2` |
| 服务端事件 | `hello`, `sync`, `presence`, `replay`, `output`, `pane`, `pane-removed`, `pane-reset`, `clipboard-write`, `clipboard-read`, `error`, `input-rejected` |
| 客户端事件 | `attach`, `input`, `resize`, `ping`, `hello` |
| 错误码表 | 16 项，详见 `ws-protocol.json` |

现有 WS 事件定义来自 `src/protocol.js`，服务端实际发送逻辑仍有一部分在 `src/server.js`。R2 需要为每个事件补齐 payload schema、`hello` 能力协商与旧客户端兼容测试。

## R2 契约化验收要求

1. 239 条路由全部在 `packages/protocol` 有 method/path/鉴权/输入/输出/错误声明；
2. 每条路由至少有成功、未鉴权、方法不允许和典型 4xx 的契约测试；
3. 12 个服务端事件和 5 个客户端事件有 schema 与版本协商测试；
4. 旧 `/api/*` 与新 `/api/v1/*` 在兼容窗口内返回一致语义；
5. 清单生成脚本在 CI 中运行，路由数量或声明发生漂移时失败并提示更新文档。
