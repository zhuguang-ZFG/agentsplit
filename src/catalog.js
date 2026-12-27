import fs from 'node:fs';
import path from 'node:path';

export const SHELL_ID = 'shell';

const rawCatalog = [
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    aliases: ['claude-code'],
    packageHints: ['@anthropic-ai/claude-code'],
    manifest: 'claude.toml',
    glyph: '✳',
    color: '#d97757',
    tagline: 'Anthropic 终端编程 agent',
    titlePatterns: ['\\bclaude\\s+code\\b', '(?:^|\\s)[✳✻✽✶✢·•*⠁-⣿]\\s*claude\\b'],
    outputPatterns: ['Welcome to Claude Code', 'Claude Code v\\d', 'claude\\.ai/code'],
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    aliases: [],
    packageHints: ['@openai/codex'],
    manifest: 'codex.toml',
    glyph: '◆',
    color: '#10a37f',
    tagline: 'OpenAI Codex CLI',
    titlePatterns: ['\\bcodex\\b'],
    outputPatterns: ['OpenAI Codex', 'codex-cli\\s+\\d', 'Welcome to Codex'],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    aliases: [],
    packageHints: ['@google/gemini-cli'],
    manifest: 'gemini.toml',
    glyph: '✦',
    color: '#4e8cff',
    tagline: 'Google Gemini 终端 agent',
    titlePatterns: ['\\bgemini(?:\\s+cli)?\\b'],
    outputPatterns: ['Gemini CLI', 'Welcome to Gemini'],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    aliases: ['open-code'],
    packageHints: ['opencode-ai'],
    manifest: 'opencode.toml',
    glyph: '◈',
    color: '#9aa7b8',
    tagline: '开源终端编码 agent',
    titlePatterns: ['\\bopencode\\b'],
    outputPatterns: ['opencode\\s+v?\\d', 'Welcome to OpenCode'],
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    command: 'cursor-agent',
    aliases: ['cursor'],
    packageHints: ['cursor-agent'],
    manifest: 'cursor.toml',
    glyph: '▲',
    color: '#a78bfa',
    tagline: 'Cursor Agent CLI',
    titlePatterns: ['cursor[\\s-]agent'],
    outputPatterns: ['Cursor Agent', 'cursor-agent\\s+v?\\d'],
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    command: 'copilot',
    aliases: ['github-copilot', 'ghcs'],
    packageHints: ['@github/copilot'],
    manifest: 'github-copilot.toml',
    glyph: '◉',
    color: '#8b5cf6',
    tagline: 'GitHub Copilot 终端 agent',
    titlePatterns: ['github\\s+copilot', 'copilot\\s+cli'],
    outputPatterns: ['GitHub Copilot CLI', 'Welcome to GitHub Copilot'],
  },
  {
    id: 'amp',
    name: 'Amp',
    command: 'amp',
    aliases: ['amp-local'],
    packageHints: ['@sourcegraph/amp'],
    manifest: 'amp.toml',
    glyph: '⚡',
    color: '#f59e0b',
    tagline: 'Sourcegraph Amp',
    titlePatterns: ['\\bamp\\b'],
    outputPatterns: ['Sourcegraph Amp', 'Amp CLI'],
  },
  {
    id: 'cline',
    name: 'Cline',
    command: 'cline',
    aliases: [],
    packageHints: ['cline'],
    manifest: 'cline.toml',
    glyph: '⌁',
    color: '#60a5fa',
    tagline: 'Cline CLI',
    titlePatterns: ['\\bcline\\b'],
    outputPatterns: ['Cline v\\d', 'Welcome to Cline'],
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    command: 'qwen',
    aliases: ['qwen-code'],
    packageHints: ['@qwen-code/'],
    manifest: 'qwen.toml',
    glyph: 'Q',
    color: '#7c3aed',
    tagline: '通义千问 Qwen Code',
    titlePatterns: ['\\bqwen(?:\\s+code)?\\b'],
    outputPatterns: ['Qwen Code', 'Welcome to Qwen'],
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    command: 'kimi',
    aliases: ['kimi-code'],
    packageHints: ['kimi-cli', 'kimi-code'],
    manifest: 'kimi.toml',
    glyph: 'K',
    color: '#6366f1',
    tagline: 'Moonshot Kimi Code CLI',
    titlePatterns: ['\\bkimi(?:\\s+code)?\\b'],
    outputPatterns: ['Kimi Code', 'Kimi CLI'],
  },
  {
    id: 'embit',
    name: 'Embit',
    command: 'embit-agent',
    launch: '{executable} chat',
    commandEnv: 'EMBIT_AGENT_CMD',
    searchPaths: [
      '~/embedded-agent/embit-agent.cmd',
    ],
    aliases: ['embit-agent', 'embedded-agent'],
    packageHints: ['embedded-agent/runtime/kimi-code', 'runtime/embit', 'agents/embedded.md', 'embit-agent'],
    manifest: 'embit.toml',
    glyph: 'E',
    color: '#5eead4',
    tagline: '嵌入式开发 Agent（基于 Kimi Code）',
    titlePatterns: ['\\bembit(?:[\\s-]+agent)?\\b'],
    outputPatterns: ['Welcome to Embit', 'Embit Embedded Development Agent', 'Embit\\s+\\d+\\.\\d+'],
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    command: 'kilo',
    aliases: ['kilo-code', 'kilocode'],
    packageHints: ['@kilocode/'],
    manifest: 'kilo.toml',
    glyph: 'K',
    color: '#22c55e',
    tagline: 'Kilo Code CLI',
    titlePatterns: ['\\bkilo(?:\\s+code)?\\b'],
    outputPatterns: ['Kilo Code', 'Welcome to Kilo'],
  },
  {
    id: 'aider',
    name: 'Aider',
    command: 'aider',
    aliases: ['aider-chat'],
    packageHints: ['aider-chat'],
    manifest: null,
    glyph: '⌘',
    color: '#f472b6',
    tagline: 'AI pair programming in your terminal',
    titlePatterns: ['\\baider\\b'],
    outputPatterns: ['Aider v\\d', 'aider\\.chat', 'Welcome to aider'],
  },
  {
    id: 'goose',
    name: 'Goose',
    command: 'goose',
    aliases: [],
    packageHints: ['block/goose'],
    manifest: null,
    glyph: 'G',
    color: '#fbbf24',
    tagline: 'Block Goose CLI',
    titlePatterns: ['\\bgoose\\b'],
    outputPatterns: ['Welcome to Goose', 'block/goose'],
  },
  {
    id: 'crush',
    name: 'Crush',
    command: 'crush',
    aliases: [],
    packageHints: ['charmbracelet/crush', 'charmland/crush'],
    manifest: null,
    glyph: 'C',
    color: '#f43f5e',
    tagline: 'Charmbracelet Crush',
    titlePatterns: ['\\bcrush\\b'],
    outputPatterns: ['Welcome to Crush', 'charmbracelet/crush'],
  },
  {
    id: 'omp',
    name: 'Oh My Pi',
    command: 'omp',
    aliases: ['oh-my-pi'],
    packageHints: ['@oh-my-pi/'],
    manifest: null,
    glyph: 'Ω',
    color: '#fb7185',
    tagline: 'Oh My Pi coding agent',
    titlePatterns: ['oh\\s+my\\s+pi', '^\\s*omp(?:\\s|$)', '^\\s*π\\s*>'],
    outputPatterns: ['Oh My Pi', 'Welcome to Oh My Pi'],
  },
  {
    id: 'pi',
    name: 'Pi',
    command: 'pi',
    aliases: [],
    packageHints: ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent'],
    manifest: 'pi.toml',
    glyph: 'π',
    color: '#f59e0b',
    tagline: 'Pi coding agent',
    titlePatterns: ['^\\s*π\\s*-', '^\\s*pi(?:\\s*-|$)', '\\bpi\\s+coding\\b'],
    outputPatterns: ['pi coding agent', 'Pi v\\d'],
  },
  {
    id: 'droid',
    name: 'Droid',
    command: 'droid',
    aliases: [],
    packageHints: ['factory-ai/droid'],
    manifest: 'droid.toml',
    glyph: 'D',
    color: '#a3e635',
    tagline: 'Factory Droid CLI',
    titlePatterns: ['\\bdroid\\b'],
    outputPatterns: ['Factory Droid', 'Welcome to Droid'],
  },
  {
    id: 'devin',
    name: 'Devin CLI',
    command: 'devin',
    aliases: ['devin-cli'],
    packageHints: ['devin-cli'],
    manifest: 'devin.toml',
    glyph: 'D',
    color: '#38bdf8',
    tagline: 'Devin CLI',
    titlePatterns: ['\\bdevin(?:\\s+cli)?\\b'],
    outputPatterns: ['Devin CLI', 'Welcome to Devin'],
  },
  {
    id: 'grok',
    name: 'Grok CLI',
    command: 'grok',
    aliases: ['grok-build'],
    packageHints: ['grok-cli', 'grok-build'],
    manifest: 'grok.toml',
    glyph: 'G',
    color: '#e5e7eb',
    tagline: 'xAI Grok CLI',
    titlePatterns: ['\\bgrok(?:\\s+build)?\\b'],
    outputPatterns: ['Grok CLI', 'Welcome to Grok'],
  },
  {
    id: 'hermes',
    name: 'Hermes Agent',
    command: 'hermes',
    aliases: ['hermes-agent'],
    packageHints: ['hermes-agent'],
    manifest: 'hermes.toml',
    glyph: 'H',
    color: '#facc15',
    tagline: 'Hermes Agent',
    titlePatterns: ['\\bhermes(?:\\s+agent)?\\b'],
    outputPatterns: ['Hermes Agent', 'Welcome to Hermes'],
  },
  {
    id: 'kiro',
    name: 'Kiro CLI',
    command: 'kiro-cli',
    aliases: ['kiro'],
    packageHints: ['kiro-cli'],
    manifest: 'kiro.toml',
    glyph: 'K',
    color: '#c084fc',
    tagline: 'Kiro CLI',
    titlePatterns: ['\\bkiro\\b'],
    outputPatterns: ['Kiro CLI', 'Welcome to Kiro'],
  },
  {
    id: 'letta',
    name: 'Letta Code',
    command: 'letta',
    aliases: ['letta-code'],
    packageHints: ['@letta-ai/letta-code'],
    manifest: 'letta.toml',
    glyph: 'L',
    color: '#2dd4bf',
    tagline: 'Letta Code',
    titlePatterns: ['\\bletta(?:\\s+code)?\\b'],
    outputPatterns: ['Letta Code', 'Welcome to Letta'],
  },
  {
    id: 'maki',
    name: 'Maki',
    command: 'maki',
    aliases: [],
    packageHints: ['maki-cli'],
    manifest: 'maki.toml',
    glyph: 'M',
    color: '#fda4af',
    tagline: 'Maki coding agent',
    titlePatterns: ['\\bmaki\\b'],
    outputPatterns: ['Welcome to Maki', 'Maki v\\d'],
  },
  {
    id: 'muse',
    name: 'Muse',
    command: 'muse',
    aliases: ['muse-code', 'muse-cli'],
    packageHints: ['muse-code'],
    manifest: 'muse.toml',
    glyph: 'M',
    color: '#e879f9',
    tagline: 'Muse Code CLI',
    titlePatterns: ['\\bmuse(?:\\s+code)?\\b'],
    outputPatterns: ['Muse Code', 'Welcome to Muse'],
  },
  {
    id: 'qodercli',
    name: 'Qoder CLI',
    command: 'qodercli',
    aliases: ['qoder', 'qoderclicn', 'qodercn'],
    packageHints: ['qodercli', 'qoder-cli'],
    manifest: 'qodercli.toml',
    glyph: 'Q',
    color: '#34d399',
    tagline: 'Qoder CLI',
    titlePatterns: ['\\bqoder(?:cli)?\\b'],
    outputPatterns: ['Qoder CLI', 'Welcome to Qoder'],
  },
  {
    id: 'antigravity',
    name: 'Antigravity CLI',
    command: 'agy',
    aliases: ['antigravity', 'antigravity-cli'],
    packageHints: ['antigravity-cli'],
    manifest: 'antigravity.toml',
    glyph: 'A',
    color: '#818cf8',
    tagline: 'Google Antigravity CLI',
    titlePatterns: ['\\bantigravity\\b'],
    outputPatterns: ['Antigravity CLI', 'Welcome to Antigravity'],
  },
  {
    id: 'truss',
    name: 'Truss',
    command: 'truss-tui',
    aliases: ['truss', 'truss-cli'],
    packageHints: ['@truss-harness/'],
    manifest: null,
    glyph: 'T',
    color: '#f97316',
    tagline: 'Truss agent harness',
    titlePatterns: ['\\btruss\\b'],
    outputPatterns: ['Welcome to Truss', 'Truss v\\d'],
  },
  {
    id: 'continue',
    name: 'Continue CLI',
    command: 'cn',
    aliases: ['continue-cli'],
    packageHints: ['@continuedev/cli'],
    manifest: null,
    glyph: '∞',
    color: '#22d3ee',
    tagline: 'Continue CLI',
    titlePatterns: ['\\bcontinue\\s+cli\\b'],
    outputPatterns: ['Continue CLI', 'Welcome to Continue'],
  },
];

// Explicit update metadata for built-in adapters. Only wire checks we can
// verify: npm registry lookups and the agent's own read-only check command.
const BUILTIN_UPDATE_META = Object.freeze({
  claude: { kind: 'npm', package: '@anthropic-ai/claude-code' },
  codex: { kind: 'npm', package: '@openai/codex' },
  gemini: { kind: 'npm', package: '@google/gemini-cli' },
  opencode: { kind: 'npm', package: 'opencode-ai' },
  cursor: { kind: 'self' },
  copilot: { kind: 'npm', package: '@github/copilot' },
  amp: { kind: 'npm', package: '@sourcegraph/amp' },
  cline: { kind: 'npm', package: 'cline' },
  qwen: { kind: 'npm', package: '@qwen-code/qwen-code' },
  kilo: { kind: 'npm', package: '@kilocode/cli' },
  omp: { kind: 'self', checkArgs: ['update', '--check'] },
  pi: { kind: 'self' },
  letta: { kind: 'npm', package: '@letta-ai/letta-code' },
  qodercli: { kind: 'self', checkArgs: ['update', '--check'] },
  antigravity: { kind: 'self' },
  continue: { kind: 'npm', package: '@continuedev/cli' },
});

function normalizeUpdateMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind === 'npm') {
    const pkg = typeof raw.package === 'string' ? raw.package.trim() : '';
    if (!pkg || pkg.length > 100 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkg)) return null;
    return { kind: 'npm', package: pkg };
  }
  if (raw.kind === 'self') {
    const checkArgs = toStringArray(raw.checkArgs ?? raw.check_args).filter(
      (arg) => arg.length <= 80 && /^-{0,2}[A-Za-z0-9][A-Za-z0-9._:=\/-]*$/.test(arg),
    );
    return { kind: 'self', checkArgs };
  }
  return null;
}

const STATUS_SOURCE_VALUES = new Set(['manifest', 'extension', 'program-status', 'none']);
const MCP_INJECTION_VALUES = new Set(['mcp', 'cli-hint', 'merge', 'none']);
const BUILTIN_MCP_MODE = Object.freeze({
  claude: 'mcp',
  codex: 'mcp',
  opencode: 'mcp',
  omp: 'cli-hint',
  pi: 'merge',
  embit: 'merge',
});
const BUILTIN_STATUS_SOURCE = Object.freeze({ pi: 'extension', omp: 'extension' });

function cleanFlagToken(value, max = 120) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max || /[\r\n]/.test(text)) return '';
  return /^-{0,2}[A-Za-z0-9]/.test(text) ? text : '';
}

/** agents.json `resume: { subcommand, idFlag, pathFlag, forkFlag }`. */
function normalizeResumeSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const spec = {
    subcommand: cleanFlagToken(raw.subcommand),
    idFlag: cleanFlagToken(raw.idFlag ?? raw.id_flag),
    pathFlag: cleanFlagToken(raw.pathFlag ?? raw.path_flag),
    forkFlag: cleanFlagToken(raw.forkFlag ?? raw.fork_flag),
  };
  return spec.subcommand || spec.idFlag || spec.pathFlag ? spec : null;
}

function normalizeLaunchSpec(raw, command) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      launch: String(raw.command || command || '').trim(),
      launchArgs: toStringArray(raw.args ?? raw.arguments)
        .filter((arg) => arg.length <= 200 && !/[\r\n]/.test(arg))
        .slice(0, 20),
    };
  }
  return { launch: String(raw || command || '').trim(), launchArgs: [] };
}

export const SHELL_ADAPTER = Object.freeze({
  id: SHELL_ID,
  name: 'Shell',
  command: null,
  aliases: [],
  packageHints: [],
  update: null,
  manifest: null,
  glyph: '❯',
  color: '#94a3b8',
  tagline: '系统 Shell',
  titlePatterns: [],
  outputPatterns: [],
  builtin: true,
});

function normalizeAdapter(raw, { builtin = false } = {}) {
  const id = String(raw.id || '').trim();
  const name = String(raw.name || id).trim();
  const command = raw.command === null ? null : String(raw.command || id).trim();
  const aliases = toStringArray(raw.aliases);
  const packageHints = toStringArray(raw.packageHints);
  const titlePatterns = toStringArray(raw.titlePatterns);
  const outputPatterns = toStringArray(raw.outputPatterns);
  const { launch, launchArgs } = normalizeLaunchSpec(raw.launch, command);
  const declaredArgs = toStringArray(raw.launchArgs ?? raw.launch_args)
    .filter((arg) => arg.length <= 200 && !/[\r\n]/.test(arg))
    .slice(0, 20);
  const commandEnv = raw.commandEnv || raw.command_env ? String(raw.commandEnv || raw.command_env).trim() : null;
  const searchPaths = toStringArray(raw.searchPaths ?? raw.search_paths);
  const manifest = raw.manifest ? String(raw.manifest) : null;
  const resume = normalizeResumeSpec(raw.resume);
  const rawStatus = raw.statusSource ?? raw.status_source;
  const statusSource = STATUS_SOURCE_VALUES.has(rawStatus)
    ? rawStatus
    : BUILTIN_STATUS_SOURCE[id] || (manifest ? 'manifest' : 'program-status');
  const rawInjection = raw.mcpInjection ?? raw.mcp_injection;
  const mcpInjection = MCP_INJECTION_VALUES.has(rawInjection) ? rawInjection : BUILTIN_MCP_MODE[id] || 'none';
  const updateSource = raw.update ?? (builtin ? BUILTIN_UPDATE_META[id] : null);
  const update = normalizeUpdateMeta(updateSource);
  return {
    id,
    name,
    command,
    aliases,
    packageHints,
    manifest,
    manifestDef: null,
    launch,
    launchArgs: launchArgs.length ? launchArgs : declaredArgs,
    resume,
    statusSource,
    mcpInjection,
    glyph: String(raw.glyph || name.slice(0, 1) || '?').slice(0, 4),
    color: /^#[0-9a-fA-F]{3,8}$/.test(String(raw.color || '')) ? String(raw.color) : '#60a5fa',
    tagline: String(raw.tagline || raw.description || ''),
    titlePatterns,
    outputPatterns,
    commandEnv,
    searchPaths,
    update,
    builtin,
  };
}

function toStringArray(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  return [String(value)].filter(Boolean);
}

export function compilePatterns(sources, flags = 'iu') {
  const compiled = [];
  const errors = [];
  for (const source of sources || []) {
    try {
      compiled.push(new RegExp(source, flags));
    } catch (err) {
      errors.push(`invalid pattern ${JSON.stringify(source)}: ${err.message}`);
    }
  }
  return { compiled, errors };
}

export function executableKey(value) {
  let base = String(value || '').trim();
  base = base.replace(/^["']|["']$/g, '');
  const parts = base.split(/[\\/]/);
  base = parts[parts.length - 1] || base;
  base = base.toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, '');
}

/**
 * Build the runtime catalog: built-ins, custom overrides/additions, compiled
 * patterns and lookup indexes for identity matching.
 */
export function buildCatalog({ customAgents = [] } = {}) {
  const errors = [];
  const adapters = rawCatalog.map((a) => normalizeAdapter(a, { builtin: true }));
  const byId = new Map(adapters.map((a) => [a.id, a]));

  for (const raw of customAgents) {
    if (!raw || typeof raw !== 'object') {
      errors.push('custom agent entry must be an object');
      continue;
    }
    const id = String(raw.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
      errors.push(`custom agent has invalid id ${JSON.stringify(raw.id)}`);
      continue;
    }
    if (id === SHELL_ID) {
      errors.push('custom agent id "shell" is reserved');
      continue;
    }
    const normalized = normalizeAdapter({ ...raw, id }, { builtin: false });
    if (byId.has(id)) {
      // Replace built-in in place to preserve launcher ordering.
      const index = adapters.findIndex((a) => a.id === id);
      adapters[index] = normalized;
    } else {
      adapters.push(normalized);
    }
    byId.set(id, normalized);
  }

  const byExecutable = new Map();
  const hints = [];
  for (const adapter of adapters) {
    const executable = compilePatterns(adapter.titlePatterns);
    const output = compilePatterns(adapter.outputPatterns);
    errors.push(...executable.errors.map((e) => `${adapter.id} title: ${e}`));
    errors.push(...output.errors.map((e) => `${adapter.id} output: ${e}`));
    adapter.titleRegexes = executable.compiled;
    adapter.outputRegexes = output.compiled;

    if (adapter.command) {
      for (const name of [adapter.command, ...adapter.aliases]) {
        const key = executableKey(name);
        if (!key) continue;
        if (!byExecutable.has(key)) byExecutable.set(key, adapter.id);
      }
    }
    for (const hint of adapter.packageHints) {
      const normalizedHint = hint.toLowerCase().replace(/\\/g, '/');
      if (normalizedHint) hints.push({ hint: normalizedHint, agentId: adapter.id });
    }
  }
  // Longer hints first so more specific paths win.
  hints.sort((a, b) => b.hint.length - a.hint.length);

  return {
    adapters,
    byId,
    shell: SHELL_ADAPTER,
    index: { byExecutable, hints, byId },
    errors,
  };
}

export function publicAdapter(adapter, extra = {}) {
  return {
    id: adapter.id,
    name: adapter.name,
    command: adapter.command,
    launch: adapter.launch,
    launchArgs: Array.isArray(adapter.launchArgs) ? adapter.launchArgs : [],
    resume: adapter.resume || null,
    statusSource: adapter.statusSource || null,
    mcpInjection: adapter.mcpInjection || null,
    aliases: adapter.aliases,
    manifest: adapter.manifest,
    glyph: adapter.glyph,
    color: adapter.color,
    tagline: adapter.tagline,
    builtin: adapter.builtin,
    hasManifest: Boolean(adapter.manifest),
    ...extra,
  };
}

function defaultEnv() {
  return process.env;
}

/** Resolve a bare PTY executable name to an absolute path; node-pty on Windows cannot search PATH itself. */
export function resolveSpawnExecutable(command, env = process.env) {
  const raw = String(command || '').trim();
  if (!raw || /[\\/]/.test(raw)) return raw;
  return findExecutable(raw, { env }) || raw;
}

/**
 * Locate an executable on PATH without spawning a subprocess.
 * Returns the absolute path or null.
 */
export function findExecutable(command, options = {}) {
  const env = options.env || defaultEnv();
  const platform = options.platform || process.platform;
  const fsImpl = options.fs || fs;
  const pathImpl = options.path || path;
  if (!command) return null;
  const pathValue = env.PATH ?? env.Path ?? '';
  const raw = String(command).trim().replace(/^["']|["']$/g, '');
  if (!raw) return null;

  const isAbs = pathImpl.isAbsolute ? pathImpl.isAbsolute(raw) : /^([a-zA-Z]:[\\/]|[\\/])/.test(raw);
  if (isAbs || /[\\/]/.test(raw)) {
    return isFile(fsImpl, raw) ? raw : null;
  }

  const dirs = pathValue.split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const isWin = platform === 'win32';
  const pathextText = isWin ? env.PATHEXT || '.COM;.EXE;.BAT;.CMD' : '';
  const cache =
    options.cache && typeof options.cache === 'object' && typeof fsImpl.readdirSync === 'function'
      ? options.cache
      : null;
  let cacheKey = '';
  if (cache) {
    if (!cache.results) cache.results = new Map();
    if (!cache.indexes) cache.indexes = new Map();
    cacheKey = JSON.stringify([platform, raw, pathValue, pathextText]);
    if (cache.results.has(cacheKey)) return cache.results.get(cacheKey);
  }
  const finish = (found) => {
    if (cache) cache.results.set(cacheKey, found);
    return found;
  };
  // Readdir avoids stat-ing every PATH candidate at startup. Matching is
  // case-folded only as a prefilter; the candidate is always verified with
  // stat/access so case-sensitive POSIX filesystems keep exact semantics.
  const namesInDir = (dir) => {
    if (!cache) return null;
    const key = platform + '|' + dir;
    if (cache.indexes.has(key)) return cache.indexes.get(key);
    let names = null;
    try {
      names = new Set();
      // Plain names are enough: candidates are still verified with isFile/
      // access below, and skipping Dirent objects saves Windows readdir time.
      for (const entry of fsImpl.readdirSync(dir)) {
        const name = typeof entry === 'string' ? entry : entry?.name;
        if (typeof name !== 'string') continue;
        names.add(name.toLowerCase());
      }
    } catch (err) {
      // A missing PATH entry cannot contain a candidate; confirm with stat so
      // unusual filesystem shims still get the regular candidate scan.
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        let dirExists = true;
        try {
          fsImpl.statSync(dir);
        } catch {
          dirExists = false;
        }
        names = dirExists ? null : new Set();
      } else {
        names = null;
      }
    }
    cache.indexes.set(key, names);
    return names;
  };

  if (isWin) {
    // .ps1 is never a candidate: CreateProcess cannot run it and the launch
    // path only wraps .cmd/.bat, so resolving to it yields an unspawnable agent.
    const pathext = pathextText
      .split(';')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e && e !== '.ps1');
    const extra = ['.exe', '.cmd', '.bat', '.com'].filter((e) => !pathext.includes(e));
    const exts = [...pathext, ...extra];
    const hasExt = /\.[a-z0-9]+$/i.test(raw);
    for (const dir of dirs) {
      const cleanDir = dir.trim().replace(/^"|"$/g, '');
      if (!cleanDir) continue;
      const names = namesInDir(cleanDir);
      const possible = (name) => !names || names.has(name.toLowerCase());
      if (hasExt && possible(raw)) {
        const direct = pathImpl.join(cleanDir, raw);
        if (isFile(fsImpl, direct)) return finish(direct);
      }
      for (const ext of exts) {
        const name = raw + ext;
        if (!possible(name)) continue;
        const candidate = pathImpl.join(cleanDir, name);
        if (isFile(fsImpl, candidate)) return finish(candidate);
      }
      if (!hasExt && possible(raw)) {
        const bare = pathImpl.join(cleanDir, raw);
        if (isFile(fsImpl, bare)) return finish(bare);
      }
    }
    return finish(null);
  }

  const canExecute = (p) => {
    try {
      if (!fsImpl.statSync(p).isFile()) return false;
      fsImpl.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  for (const dir of dirs) {
    const cleanDir = dir.replace(/^"|"$/g, '');
    if (!cleanDir) continue;
    const names = namesInDir(cleanDir);
    if (names && !names.has(raw.toLowerCase())) continue;
    const candidate = pathImpl.join(cleanDir, raw);
    if (canExecute(candidate)) return finish(candidate);
  }
  return finish(null);
}

function isFile(fsImpl, filePath) {
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
