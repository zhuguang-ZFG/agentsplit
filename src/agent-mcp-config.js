import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const MCP_SCRIPT_PATH = path.resolve(MODULE_DIR, '../bin/agentsplit-mcp.js');

export function resolveAgentConfigDir({ env = process.env, configDir } = {}) {
  if (configDir) return configDir;
  if (env.AGENTSPLIT_HOME) return path.resolve(env.AGENTSPLIT_HOME);
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return path.join(home, '.agentsplit');
}

/** Command line used by agent CLIs to start the AgentSplit MCP stdio server. */
export function mcpLaunchSpec({
  env = process.env,
  configDir,
  execPath = process.execPath,
  isElectron = Boolean(process.versions.electron),
} = {}) {
  const envVars = { AGENTSPLIT_HOME: resolveAgentConfigDir({ env, configDir }) };
  // A packaged AgentSplit runs this script through its Electron binary as Node.
  if (isElectron) envVars.ELECTRON_RUN_AS_NODE = '1';
  return { command: execPath, args: [MCP_SCRIPT_PATH], env: envVars };
}

function writeIfChanged(file, content) {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch {
    // Missing file: write below.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
}

export function toolHintText(spec) {
  const command = `"${spec.command}" "${spec.args[0]}"`;
  return [
    '## AgentSplit workspace tools',
    'AgentSplit is running on this machine and exposes multi-agent workspace tools through a CLI:',
    `- List tools: ${command} list`,
    `- Call a tool: ${command} call <tool> '<json>' (or pipe JSON on stdin: ... call <tool> -)`,
    'Key tools: list_panes, read_pane, delegate_prompt, send_input, wait_for_pane, list_attention, spawn_pane, list_tasks, create_task, preview_dispatch, dispatch_tasks, search_project, read_file, write_file, git_status, git_diff, run_workbuddy, run_zcode.',
    'Use them to coordinate with other agents and panes.',
    '',
  ].join('\n');
}

/**
 * Materialize per-user MCP config files under <configDir>/agent-mcp/.
 * Agent CLIs receive these paths on their launch command line, so the user's
 * global configuration is never rewritten.
 */
export const CODEX_MCP_PROFILE = 'agentsplit-mcp';

function tomlString(value) {
  // Forward slashes avoid TOML backslash escaping and work on Windows paths.
  return `"${String(value).replace(/\\/g, '/').replace(/"/g, '\\"')}"`;
}

/** Codex layers $CODEX_HOME/<profile>.config.toml with `-p <profile>`; this profile adds only our MCP server. */
export function codexProfileToml(spec) {
  const envEntries = Object.entries(spec.env || {}).map(([key, value]) => `${key} = ${tomlString(value)}`);
  return [
    '[mcp_servers.agentsplit]',
    `command = ${tomlString(spec.command)}`,
    `args = [${spec.args.map(tomlString).join(', ')}]`,
    ...(envEntries.length ? [`env = { ${envEntries.join(', ')} }`] : []),
    '',
  ].join('\n');
}

/**
 * Materialize per-user MCP config files under <configDir>/agent-mcp/ (and a
 * Codex profile in CODEX_HOME when that directory exists). Agent CLIs receive
 * these paths/flags on their launch command line, so existing user config is
 * never rewritten.
 */
export function prepareAgentMcpConfig({ env = process.env, configDir, codexHome, execPath, isElectron } = {}) {
  const dir = path.join(resolveAgentConfigDir({ env, configDir }), 'agent-mcp');
  const spec = mcpLaunchSpec({ env, configDir, execPath, isElectron });
  const claudeFile = path.join(dir, 'claude.json');
  const mcpServers = { agentsplit: { command: spec.command, args: spec.args, env: spec.env } };
  writeIfChanged(claudeFile, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
  const hintFile = path.join(dir, 'tools-hint.md');
  writeIfChanged(hintFile, toolHintText(spec));
  let codexProfile = null;
  if (codexHome && fs.existsSync(codexHome)) {
    try {
      codexProfile = path.join(codexHome, `${CODEX_MCP_PROFILE}.config.toml`);
      writeIfChanged(codexProfile, codexProfileToml(spec));
    } catch {
      codexProfile = null;
    }
  }
  return { dir, claudeFile, hintFile, codexProfile, spec };
}

/** Return both the injected env and a user-facing warning when injection is skipped. */
export function describeOpenCodeInjection(spec, existing) {
  if (typeof existing === 'string' && existing.trim()) {
    let parsed;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return { env: null, warning: '现有 OPENCODE_CLI_CONFIG_CONTENT 不是合法 JSON，未注入 AgentSplit MCP 配置' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { env: null, warning: '现有 OPENCODE_CLI_CONFIG_CONTENT 不是 JSON 对象，未注入 AgentSplit MCP 配置' };
    }
  }
  const env = openCodeConfigEnv(spec, existing);
  return { env, warning: env ? null : '未能生成 OpenCode MCP 配置，未注入 AgentSplit MCP' };
}

/**
 * OpenCode merges OPENCODE_CLI_CONFIG_CONTENT over its global/project config.
 * Preserve any existing inline config and a user-defined agentsplit server.
 */
export function openCodeConfigEnv(spec, existing) {
  let base = {};
  if (typeof existing === 'string' && existing.trim()) {
    try {
      const parsed = JSON.parse(existing);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      base = parsed;
    } catch {
      return null;
    }
  }
  const mcp = base.mcp && typeof base.mcp === 'object' && !Array.isArray(base.mcp) ? { ...base.mcp } : {};
  if (mcp.agentsplit) return { OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify(base) };
  const servers = mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers) ? { ...mcp.servers } : {};
  if (servers.agentsplit) return { OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify(base) };
  servers.agentsplit = {
    type: 'local',
    command: [spec.command, ...spec.args],
    environment: { ...spec.env },
  };
  base.mcp = { ...mcp, servers };
  return { OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify(base) };
}
