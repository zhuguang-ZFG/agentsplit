/**
 * Agent adapter registry / SDK.
 *
 * The catalog owns executable discovery and display metadata; this module owns
 * the launch contract every adapter shares: extra launch arguments, resume
 * arguments, status source and MCP injection metadata. Built-in adapters keep
 * their historical behaviour; agents.json custom adapters can now declare the
 * same fields instead of relying on id-specific branches in PaneManager.
 */

export const STATUS_SOURCES = Object.freeze(['manifest', 'extension', 'program-status', 'none']);
export const MCP_INJECTION_MODES = Object.freeze(['mcp', 'cli-hint', 'merge', 'none']);

const BUILTIN_MCP_MODE = Object.freeze({
  claude: 'mcp',
  codex: 'mcp',
  opencode: 'mcp',
  omp: 'cli-hint',
  pi: 'merge',
  embit: 'merge',
});

const BUILTIN_STATUS_SOURCE = Object.freeze({ pi: 'extension', omp: 'extension' });

const BUILTIN_RESUME = Object.freeze({
  pi: { pathFlag: '--session', idFlag: '--session-id' },
  omp: { pathFlag: '--resume=', idFlag: '--session-id=' },
  embit: { idFlag: '--session' },
  claude: { idFlag: '--resume', forkFlag: '--fork-session' },
  codex: { subcommand: 'resume' },
  opencode: { idFlag: '--session' },
});

const MCP_CONFIG_ADAPTERS = Object.freeze(['claude', 'codex', 'omp', 'opencode', 'pi', 'embit']);

export function adapterStatusSource(adapter) {
  if (!adapter) return 'none';
  if (adapter.statusSource && STATUS_SOURCES.includes(adapter.statusSource)) return adapter.statusSource;
  const id = String(adapter.id || '');
  if (BUILTIN_STATUS_SOURCE[id]) return BUILTIN_STATUS_SOURCE[id];
  return adapter.manifest ? 'manifest' : 'program-status';
}

export function adapterMcpInjection(adapter, { mcpConfig = null } = {}) {
  if (!adapter) return { mode: 'none', active: false, detail: null };
  const id = String(adapter.id || '');
  const mode = MCP_INJECTION_MODES.includes(adapter.mcpInjection)
    ? adapter.mcpInjection
    : BUILTIN_MCP_MODE[id] || 'none';
  const merge = mode === 'merge' ? mcpConfig?.merge?.[id] || null : null;
  let detail = null;
  let active = false;
  if (mode === 'mcp') {
    active = Boolean(mcpConfig);
    detail = id === 'claude' ? '--mcp-config claude.json'
      : id === 'codex' ? '-p agentsplit-mcp (CODEX_HOME profile)'
        : id === 'opencode' ? 'OPENCODE_CONFIG_CONTENT (mcp.servers.agentsplit) + --standalone'
          : 'MCP config injected';
  } else if (mode === 'cli-hint') {
    active = Boolean(mcpConfig);
    detail = '--append-system-prompt tools-hint-<project>.md (agentsplit-mcp CLI wrapper)';
  } else if (mode === 'merge') {
    active = Boolean(merge?.active);
    detail = merge?.file ? `临时合并 ${merge.file}` : '启动时临时合并 mcp.json（备份/还原）';
  }
  return { mode, active, detail, file: merge?.file || null, restoredAt: merge?.restoredAt || null };
}

export function resumeSpecFor(adapter) {
  if (!adapter) return null;
  if (adapter.resume && typeof adapter.resume === 'object') return { ...adapter.resume };
  return BUILTIN_RESUME[adapter.id] ? { ...BUILTIN_RESUME[adapter.id] } : null;
}

function expandToken(token, vars) {
  return String(token)
    .replaceAll('{{cwd}}', vars.cwd || '')
    .replaceAll('{{projectPath}}', vars.projectPath || vars.cwd || '')
    .replaceAll('{{sessionId}}', vars.sessionId || '')
    .replaceAll('{{model}}', vars.model || '');
}

/** Extra launch arguments declared by the adapter (`launch.args`). */
export function launchArgsFor(adapter, vars = {}) {
  const args = Array.isArray(adapter?.launchArgs) ? adapter.launchArgs : [];
  return args.map((arg) => expandToken(arg, vars)).filter((arg) => arg !== '');
}

/**
 * CLI flags that expose AgentSplit tools to supported agents for this run.
 * `quote` receives a single argument and returns the shell-quoted form.
 */
export function mcpLaunchArgs(adapterId, config, quote = (value) => String(value), { projectPath = '' } = {}) {
  if (!config || !MCP_CONFIG_ADAPTERS.includes(adapterId)) return '';
  if (adapterId === 'claude') return `--mcp-config ${quote(config.claudeFile)}`;
  if (adapterId === 'codex') return config.codexProfile ? `-p ${config.codexProfileName || 'agentsplit-mcp'}` : '';
  if (adapterId === 'omp') {
    const hint = typeof config.projectHint === 'function' ? config.projectHint(projectPath) : config.hintFile;
    return `--append-system-prompt ${quote(hint || config.hintFile)}`;
  }
  // OpenCode's default CLI connects to a shared background service that does
  // not inherit the pane's OPENCODE_CONFIG_CONTENT env, so injected MCP
  // servers would be invisible. A private standalone server reads the pane
  // environment and connects the AgentSplit MCP server.
  if (adapterId === 'opencode') return '--standalone';
  return '';
}

/** Warning shown on pane metadata when MCP tools could not be injected. */
export function mcpInjectionWarning(adapterId, config, error) {
  if (!MCP_CONFIG_ADAPTERS.includes(adapterId)) return null;
  if (!config) return `AgentSplit MCP 配置生成失败${error ? `：${error}` : ''}，此窗格未注入 MCP 工具`;
  if (adapterId === 'codex' && !config.codexProfile) {
    return '未找到 CODEX_HOME 目录，Codex 窗格未注入 AgentSplit MCP 配置';
  }
  if ((adapterId === 'pi' || adapterId === 'embit') && config.mergeErrors?.[adapterId]) {
    return `${adapterId} MCP 注入失败：${config.mergeErrors[adapterId]}`;
  }
  return null;
}

/** Serializable adapter descriptor for the registry UI and probe output. */
export function describeAdapter(adapter, { mcpConfig = null } = {}) {
  if (!adapter) return null;
  return {
    id: adapter.id,
    name: adapter.name,
    command: adapter.command,
    installed: Boolean(adapter.executablePath),
    executable: adapter.executablePath || null,
    launch: adapter.launch,
    launchArgs: Array.isArray(adapter.launchArgs) ? adapter.launchArgs : [],
    resume: resumeSpecFor(adapter),
    statusSource: adapterStatusSource(adapter),
    mcpInjection: adapterMcpInjection(adapter, { mcpConfig }),
    manifest: adapter.manifest || null,
    manifestVersion: adapter.manifestDef?.version || null,
    builtin: Boolean(adapter.builtin),
    capabilities: {
      resumable: Boolean(adapter.resume || BUILTIN_RESUME[adapter.id]),
      usage: ['claude', 'codex', 'pi', 'omp', 'opencode'].includes(adapter.id),
      remote: false,
      delegatable: Boolean(adapter.manifestDef || adapter.statusSource === 'extension'),
    },
  };
}

/**
 * In-memory registry over catalog adapters. `registerAdapter` mirrors
 * agents.json semantics: a same-id entry replaces the built-in in place.
 */
export function createAdapterRegistry({ adapters = [] } = {}) {
  const byId = new Map();
  for (const adapter of adapters) {
    if (adapter?.id) byId.set(String(adapter.id), adapter);
  }
  const list = () => [...byId.values()];
  return {
    list,
    get: (id) => byId.get(String(id)) || null,
    register(adapter) {
      return registerAdapter(byId, adapter);
    },
    describeAll: (options) => list().map((adapter) => describeAdapter(adapter, options)),
  };
}

export function registerAdapter(byId, adapter) {
  if (!adapter || typeof adapter !== 'object') throw new Error('adapter 必须是对象');
  const id = String(adapter.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`adapter id 不合法：${id}`);
  if (id === 'shell') throw new Error('adapter id "shell" 是保留值');
  const entry = { ...adapter, id };
  byId.set(id, entry);
  return entry;
}
