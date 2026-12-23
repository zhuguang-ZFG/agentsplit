import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { writeFileAtomicSync } from './file-store.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const OMP_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function homeDir(env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function expandHome(value, env) {
  let text = String(value || '').trim();
  if (!text) return '';
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = path.join(homeDir(env), text.slice(1));
  }
  return path.isAbsolute(text) ? text : path.resolve(text);
}

function readTextCapped(file, maxBytes = 512 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJsonFile(file, maxBytes = 2 * 1024 * 1024) {
  const text = readTextCapped(file, maxBytes);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function countExtensionFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => {
      if (!entry.isFile()) return false;
      return /\.(?:[cm]?[jt]s)$/i.test(entry.name) && !/\.bak/i.test(entry.name);
    }).length;
  } catch {
    return 0;
  }
}

function extensionFileNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]s)$/i.test(entry.name) && !/\.bak/i.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function countDirectoryEntries(dir, predicate = () => true) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.') && predicate(entry)).length;
  } catch {
    return 0;
  }
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseYamlScalar(raw) {
  const text = stripYamlComment(String(raw || '')).trim();
  if (!text) return '';
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function parseInlineYamlList(raw) {
  const text = stripYamlComment(String(raw || '')).trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  const inner = text.slice(1, -1);
  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += inner[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      const value = parseYamlScalar(current);
      if (value) items.push(value);
      current = '';
      continue;
    }
    current += ch;
  }
  const last = parseYamlScalar(current);
  if (last) items.push(last);
  return items;
}

function topLevelMatch(lines, key) {
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i += 1) {
    const match = re.exec(lines[i]);
    if (match) return { index: i, rest: match[1] };
  }
  return null;
}

function indentedBlock(lines, startIndex) {
  const block = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      block.push(line);
      continue;
    }
    if (!/^[ \t]/.test(line)) break;
    block.push(line);
  }
  return block;
}

function parseYamlField(text, key) {
  const lines = String(text || '').split(/\r?\n/);
  const found = topLevelMatch(lines, key);
  if (!found || !found.rest.trim()) return '';
  return parseYamlScalar(found.rest);
}

function parseYamlMap(text, key) {
  const lines = String(text || '').split(/\r?\n/);
  const found = topLevelMatch(lines, key);
  if (!found) return {};
  const out = {};
  const inline = parseInlineYamlList(found.rest);
  if (inline) return out;
  if (found.rest.trim().startsWith('{') && found.rest.trim().endsWith('}')) {
    for (const part of found.rest.trim().slice(1, -1).split(',')) {
      const match = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(part);
      if (match) out[match[1]] = parseYamlScalar(match[2]);
    }
    return out;
  }
  let childIndent = null;
  for (const line of indentedBlock(lines, found.index)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (childIndent === null) childIndent = indent;
    if (indent !== childIndent) continue;
    const match = /^[ \t]+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    out[match[1]] = parseYamlScalar(match[2]);
  }
  return out;
}

function parseYamlList(text, key) {
  const lines = String(text || '').split(/\r?\n/);
  const found = topLevelMatch(lines, key);
  if (!found) return [];
  const rest = found.rest.trim();
  if (rest.startsWith('[')) return parseInlineYamlList(rest) || [];
  const items = [];
  for (const line of indentedBlock(lines, found.index)) {
    const match = /^[ \t]+-\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = parseYamlScalar(match[1]);
    if (value) items.push(value);
  }
  return items;
}

function parseOmpConfig(text) {
  const source = String(text || '');
  if (!source.trim()) {
    return {
      modelRoles: {},
      defaultModel: '',
      defaultThinkingLevel: '',
      themeName: '',
      providers: {},
      extensions: [],
      disabledExtensions: [],
    };
  }
  const modelRoles = parseYamlMap(source, 'modelRoles');
  const defaultModel = parseYamlField(source, 'defaultModel');
  const themeScalar = parseYamlField(source, 'theme');
  const themeMap = parseYamlMap(source, 'theme');
  return {
    modelRoles,
    defaultModel,
    defaultThinkingLevel: parseYamlField(source, 'defaultThinkingLevel'),
    themeName: themeScalar || themeMap.dark || themeMap.light || '',
    providers: parseYamlMap(source, 'providers'),
    extensions: parseYamlList(source, 'extensions'),
    disabledExtensions: parseYamlList(source, 'disabledExtensions'),
  };
}

function ompProfileName(env) {
  const raw = String(env.OMP_PROFILE || '').trim();
  return OMP_PROFILE_RE.test(raw) ? raw : '';
}

function configDirFor(agent, env) {
  if (agent === 'omp') {
    const profile = ompProfileName(env);
    if (profile) return path.join(homeDir(env), '.omp', 'profiles', profile, 'agent');
    const override = env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR, env) : '';
    if (override) return path.resolve(override);
    return path.join(homeDir(env), '.omp', 'agent');
  }
  const override = env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR, env) : '';
  if (override) return path.resolve(override);
  return path.join(homeDir(env), '.pi', 'agent');
}

function herdrExtensionDisabled(config, marker = 'herdr-omp-agent-state') {
  return (config.disabledExtensions || []).some((entry) => entry.toLowerCase().includes(marker));
}

/** True when the user already has the matching herdr state extension installed and enabled. */
export function hasHerdrExtension(agentId, env = process.env, projectPath = '') {
  const configDir = configDirFor(agentId, env);
  if (agentId === 'pi') {
    return fs.existsSync(path.join(configDir, 'extensions', 'herdr-agent-state.ts'));
  }
  if (agentId === 'omp') {
    const configText = readTextCapped(path.join(configDir, 'config.yml'), 512 * 1024) || '';
    const config = parseOmpConfig(configText);
    const projectConfigText = projectPath
      ? readTextCapped(path.join(path.resolve(projectPath), '.omp', 'config.yml'), 512 * 1024) || ''
      : '';
    const projectConfig = parseOmpConfig(projectConfigText);
    const local = extensionFileNames(path.join(configDir, 'extensions'));
    const candidates = [
      ...local,
      ...(config.extensions || []),
      ...(projectConfig.extensions || []),
    ].map((entry) => String(entry || '').replace(/\\/g, '/'));
    const active = candidates.some((entry) => entry.toLowerCase().includes('herdr-omp-agent-state'));
    if (!active) return false;
    return !herdrExtensionDisabled(config) && !herdrExtensionDisabled(projectConfig);
  }
  return false;
}

/** True when the AgentSplit state extension file exists in the agent config dir. */
export function hasAgentSplitExtension(agentId, env = process.env) {
  const configDir = configDirFor(agentId, env);
  return fs.existsSync(path.join(configDir, 'extensions', 'agentsplit-state-extension.ts'));
}

/**
 * Install the app's state extension into existing Pi/OMP extension directories
 * so agents started manually from a Shell pane also report status/session refs.
 * Only adds one standalone file; never edits settings/configs.
 */
export function installGlobalStateExtensions(env = process.env, logger = console) {
  if (env.AGENTSPLIT_INSTALL_EXTENSIONS === '0') return { installed: [] };
  let source;
  try {
    source = fs.readFileSync(path.join(MODULE_DIR, 'agentsplit-state-extension.js'), 'utf8');
  } catch {
    return { installed: [] };
  }
  const home = homeDir(env);
  const targets = [];
  const override = env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR, env) : '';
  if (override) {
    targets.push(path.resolve(override));
  } else {
    if (fs.existsSync(path.join(home, '.pi', 'agent'))) targets.push(path.join(home, '.pi', 'agent'));
    if (fs.existsSync(path.join(home, '.omp', 'agent'))) targets.push(path.join(home, '.omp', 'agent'));
  }
  const profile = ompProfileName(env);
  if (profile) {
    const profileDir = path.join(home, '.omp', 'profiles', profile, 'agent');
    if (fs.existsSync(profileDir)) targets.push(profileDir);
  }
  const installed = [];
  for (const dir of new Set(targets)) {
    try {
      const extDir = path.join(dir, 'extensions');
      fs.mkdirSync(extDir, { recursive: true });
      const target = path.join(extDir, 'agentsplit-state-extension.ts');
      let current = '';
      try {
        current = fs.readFileSync(target, 'utf8');
      } catch {
        // not installed yet
      }
      if (current !== source) writeFileAtomicSync(target, source, { encoding: 'utf8' });
      installed.push(target);
    } catch (err) {
      logger?.warn?.(`[agentsplit] cannot install state extension in ${dir}: ${err.message}`);
    }
  }
  return { installed };
}

/**
 * Materialize AgentSplit's own Pi/OMP extension outside app.asar so external
 * runtimes can load it via --extension even when no herdr extension is installed.
 */
export function ensureAgentSplitExtension(configDir) {
  try {
    const base = configDir || path.join(os.homedir(), '.agentsplit');
    const dir = path.join(base, 'extensions');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'agentsplit-state-extension.ts');
    const source = fs.readFileSync(path.join(MODULE_DIR, 'agentsplit-state-extension.js'), 'utf8');
    let current = '';
    try {
      current = fs.readFileSync(target, 'utf8');
    } catch {
      // not written yet
    }
    if (current !== source) writeFileAtomicSync(target, source, { encoding: 'utf8' });
    return target;
  } catch {
    return null;
  }
}

function sameDirectory(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function mcpServerCount(configDir, projectPath) {
  const servers = new Set();
  const disabled = new Set();
  for (const file of [path.join(configDir, 'mcp.json'), path.join(projectPath, '.omp', 'mcp.json')]) {
    const doc = readJsonFile(file);
    if (!doc || typeof doc !== 'object') continue;
    if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) {
      for (const name of Object.keys(doc.mcpServers)) servers.add(name);
    }
    if (Array.isArray(doc.disabledServers)) {
      for (const name of doc.disabledServers) {
        if (typeof name === 'string') disabled.add(name);
      }
    }
  }
  const active = [...servers].filter((name) => !disabled.has(name));
  return { total: servers.size, active: active.length, disabled: servers.size - active.length };
}

function lspServerCount(configDir) {
  const doc = readJsonFile(path.join(configDir, 'lsp.json'));
  if (!doc || typeof doc !== 'object') return 0;
  if (Array.isArray(doc.servers)) return doc.servers.length;
  if (doc.servers && typeof doc.servers === 'object') return Object.keys(doc.servers).length;
  return 0;
}

function ompProfileList(env) {
  try {
    return fs
      .readdirSync(path.join(homeDir(env), '.omp', 'profiles'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

const ompVersionCache = new Map();
const ompVersionAsyncCache = new Map();

function rememberOmpVersion(executable, key, version) {
  const prefix = `${executable}|`;
  for (const existing of Array.from(ompVersionCache.keys())) {
    if (existing !== key && existing.startsWith(prefix)) ompVersionCache.delete(existing);
  }
  ompVersionCache.set(key, version);
}

function ompVersionKey(executable) {
  try {
    const stat = fs.statSync(executable);
    return `${executable}|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return '';
  }
}

function detectOmpVersion(executable) {
  try {
    const key = ompVersionKey(executable);
    if (!key) return null;
    if (ompVersionCache.has(key)) return ompVersionCache.get(key);
    let version = null;
    // .exe on Windows and regular binaries elsewhere can be spawned directly.
    if (process.platform !== 'win32' || /\.exe$/i.test(executable)) {
      const output = execFileSync(executable, ['--version'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = String(output).match(/(\d+\.\d+\.\d+)/);
      version = match ? match[1] : null;
    }
    rememberOmpVersion(executable, key, version);
    return version;
  } catch {
    return null;
  }
}

function detectOmpVersionAsync(executable) {
  const key = ompVersionKey(executable);
  if (!key) return Promise.resolve(null);
  if (ompVersionCache.has(key)) return Promise.resolve(ompVersionCache.get(key));
  if (ompVersionAsyncCache.has(key)) return ompVersionAsyncCache.get(key);
  if (process.platform === 'win32' && !/\.exe$/i.test(executable)) {
    rememberOmpVersion(executable, key, null);
    return Promise.resolve(null);
  }
  const task = new Promise((resolve) => {
    execFile(
      executable,
      ['--version'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true },
      (err, stdout) => {
        let version = null;
        if (!err) {
          const match = String(stdout || '').match(/(\d+\.\d+\.\d+)/);
          version = match ? match[1] : null;
        }
        rememberOmpVersion(executable, key, version);
        ompVersionAsyncCache.delete(key);
        resolve(version);
      },
    );
  });
  ompVersionAsyncCache.set(key, task);
  return task;
}

/** Read-only Pi installation/model/extension readiness for the launch UI. */
export function describePi(executablePath, cwd, env = process.env) {
  const projectPath = path.resolve(cwd || '.');
  if (!executablePath) return { installed: false, id: 'pi', name: 'Pi', projectPath, herdrExtension: false };
  const executable = path.resolve(executablePath);
  const configDir = configDirFor('pi', env);
  const candidateAgentDirs = [configDir, path.dirname(path.dirname(executable))];
  let version = null;
  for (const dir of candidateAgentDirs) {
    const current = readTextCapped(path.join(dir, 'install', 'current-version'), 128);
    if (current && /^\d+\.\d+\.\d+/.test(current.trim())) {
      version = current.trim().split(/\s+/)[0];
      break;
    }
  }
  if (!version) {
    const pkg = readJsonFile(path.join(configDir, 'package.json'), 128 * 1024);
    version = typeof pkg?.version === 'string' ? pkg.version : null;
  }
  const settingsFile = path.join(configDir, 'settings.json');
  const settings = readJsonFile(settingsFile) || {};
  const auth = readJsonFile(path.join(configDir, 'auth.json')) || {};
  const provider = typeof settings.defaultProvider === 'string' ? settings.defaultProvider : null;
  const model = typeof settings.defaultModel === 'string' ? settings.defaultModel : null;
  const packages = Array.isArray(settings.packages) ? settings.packages.length : 0;
  const localExtensions = countExtensionFiles(path.join(configDir, 'extensions'));
  const credentialProviders = auth && typeof auth === 'object' ? Object.keys(auth).length : 0;
  const herdrExtension = hasHerdrExtension('pi', env);
  const mcp = mcpServerCount(configDir, projectPath);
  return {
    installed: true,
    id: 'pi',
    name: 'Pi',
    path: executable,
    version,
    projectPath,
    configDir,
    configExists: fs.existsSync(settingsFile),
    modelLabel: provider && model ? `${provider}/${model}` : model || provider || null,
    provider,
    model,
    credentialsPresent: credentialProviders > 0,
    credentialProviders,
    extensionCount: packages + localExtensions,
    extensionPackages: packages,
    localExtensions,
    herdrExtension,
    mcpServers: mcp.active,
    mcpTotal: mcp.total,
    isHomeDir: sameDirectory(projectPath, homeDir(env)),
  };
}

function configuredExtensionCount(configDir, configured) {
  const localNames = new Set(extensionFileNames(path.join(configDir, 'extensions')).map((name) => name.toLowerCase()));
  const seen = new Set();
  let extra = 0;
  for (const entry of configured || []) {
    const normalized = String(entry || '').trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const base = path.basename(normalized.replace(/\\/g, '/')).toLowerCase();
    if (!localNames.has(base)) extra += 1;
  }
  return extra;
}

// /api/omp/status uses the async wrapper so a cold version probe cannot block
// the server's event loop; describeOmp stays synchronous for existing callers.
export function describeOmp(executablePath, cwd, env = process.env) {
  const projectPath = path.resolve(cwd || '.');
  if (!executablePath) return { installed: false, id: 'omp', name: 'Oh My Pi', projectPath, herdrExtension: false };
  const executable = path.resolve(executablePath);
  return buildOmpDescription(executable, projectPath, env, detectOmpVersion(executable));
}

export async function describeOmpAsync(executablePath, cwd, env = process.env) {
  const projectPath = path.resolve(cwd || '.');
  if (!executablePath) return { installed: false, id: 'omp', name: 'Oh My Pi', projectPath, herdrExtension: false };
  const executable = path.resolve(executablePath);
  return buildOmpDescription(executable, projectPath, env, await detectOmpVersionAsync(executable));
}

function buildOmpDescription(executable, projectPath, env, version) {
  const configDir = configDirFor('omp', env);
  const configFile = path.join(configDir, 'config.yml');
  const globalText = readTextCapped(configFile, 512 * 1024) || '';
  const projectConfigFile = path.join(projectPath, '.omp', 'config.yml');
  const projectText = readTextCapped(projectConfigFile, 512 * 1024) || '';
  const globalConfig = parseOmpConfig(globalText);
  const projectConfig = parseOmpConfig(projectText);
  const modelRoles = { ...globalConfig.modelRoles, ...projectConfig.modelRoles };
  const modelLabel = modelRoles.default || projectConfig.defaultModel || globalConfig.defaultModel || null;
  const configuredExtensions = [...new Set([...globalConfig.extensions, ...projectConfig.extensions])];
  const disabledExtensions = [...new Set([...globalConfig.disabledExtensions, ...projectConfig.disabledExtensions])];
  const localExtensions = countExtensionFiles(path.join(configDir, 'extensions'));
  const configuredExtra = configuredExtensionCount(configDir, configuredExtensions);
  const herdrExtension = hasHerdrExtension('omp', env, projectPath);
  const mcp = mcpServerCount(configDir, projectPath);
  const modelsPresent =
    fs.existsSync(path.join(configDir, 'models.yml')) || fs.existsSync(path.join(configDir, 'models.json'));
  const profiles = ompProfileList(env);
  const profile = ompProfileName(env) || 'default';
  const profileSource = ompProfileName(env)
    ? 'OMP_PROFILE'
    : env.PI_CODING_AGENT_DIR
      ? 'PI_CODING_AGENT_DIR'
      : 'default';
  const projectConfigExists = fs.existsSync(projectConfigFile);
  return {
    installed: true,
    id: 'omp',
    name: 'Oh My Pi',
    path: executable,
    version,
    projectPath,
    configDir,
    configFile,
    configExists: fs.existsSync(configFile),
    profile,
    profileSource,
    profiles,
    projectConfigExists,
    projectConfigFile,
    modelLabel,
    modelRoles,
    modelRoleCount: Object.keys(modelRoles).length,
    defaultThinkingLevel: projectConfig.defaultThinkingLevel || globalConfig.defaultThinkingLevel || null,
    themeName: projectConfig.themeName || globalConfig.themeName || null,
    providersCount: new Set([...Object.keys(globalConfig.providers), ...Object.keys(projectConfig.providers)]).size,
    modelsPresent,
    extensionCount: localExtensions + configuredExtra,
    localExtensions,
    configuredExtensions,
    disabledExtensions,
    herdrExtension,
    agentSplitExtension: hasAgentSplitExtension('omp', env),
    stateChannelMode: herdrExtension ? 'bridge' : 'full',
    mcpServers: mcp.active,
    mcpTotal: mcp.total,
    mcpDisabled: mcp.disabled,
    lspServers: lspServerCount(configDir),
    skillsCount: countDirectoryEntries(path.join(configDir, 'skills')),
    agentsCount: countDirectoryEntries(path.join(configDir, 'agents'), (entry) => entry.isFile() && /\.md$/i.test(entry.name)),
    builtinAgentsCount: countDirectoryEntries(
      path.join(configDir, 'agents-builtin'),
      (entry) => entry.isFile() && /\.md$/i.test(entry.name),
    ),
    hooksCount: countDirectoryEntries(path.join(configDir, 'hooks'), (entry) => entry.isFile()),
    isHomeDir: sameDirectory(projectPath, homeDir(env)),
  };
}
