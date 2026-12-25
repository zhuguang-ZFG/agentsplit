#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/agent-mcp.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.resolve(MODULE_DIR, '../package.json'), 'utf8')).version;

const HELP = `AgentSplit MCP / CLI — 把工作台工具提供给 Agent 使用

用法:
  agentsplit-mcp                     以 MCP stdio 服务器运行（供 Claude Code / Codex / OMP 等接入）
  agentsplit-mcp list                列出可用工具与参数
  agentsplit-mcp call <tool> [json]  调用一次工具并输出 JSON（支持 @file 与 - 从 stdin 读取）
  agentsplit-mcp status              显示当前连接的 AgentSplit 服务（不输出 token）
  agentsplit-mcp --version           显示版本

连接发现顺序（取第一个可访问 /api/state 的实例）:
  1. 环境变量 AGENTSPLIT_URL（或 AGENTSPLIT_BASE_URL）+ AGENTSPLIT_TOKEN
  2. <AGENTSPLIT_HOME>/daemon.json（桌面守护）
  3. <AGENTSPLIT_HOME>/web-session.json（Web CLI / 桌面内置服务）
  AGENTSPLIT_HOME 默认 ~/.agentsplit

MCP 接入示例:
  Claude Code:  claude mcp add agentsplit -- node "<repo>/bin/agentsplit-mcp.js"
  通用 JSON:    { "mcpServers": { "agentsplit": { "command": "node", "args": ["<repo>/bin/agentsplit-mcp.js"] } } }
  Codex:        [mcp_servers.agentsplit]  command = "node"  args = ["<repo>/bin/agentsplit-mcp.js"]

CLI 调用示例（任何有终端权限的 Agent 都可直接执行）:
  agentsplit-mcp call list_panes '{"projectPath":"D:/work/app"}'
  agentsplit-mcp call delegate_prompt '{"paneId":"p2","prompt":"请修复登录测试并运行相关测试","timeoutMs":120000}'
  agentsplit-mcp call send_input '{"paneId":"p2","data":"请修复登录测试","submit":true}'
  agentsplit-mcp call wait_for_pane '{"paneId":"p2","until":"idle","requireChange":true,"timeoutMs":120000}'
`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

runCli(argv).then((code) => {
  if (code) process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
