import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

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

function configDirFor(agent, env) {
  const override = env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR, env) : '';
  if (override) return path.resolve(override);
  return path.join(homeDir(env), agent === 'pi' ? '.pi' : '.omp', 'agent');
}

/** True when the user already has the matching herdr state extension installed and enabled. */
export function hasHerdrExtension(agentId, env = process.env) {
  const configDir = configDirFor(agentId, env);
  if (agentId === 'pi') {
    return fs.existsSync(path.join(configDir, 'extensions', 'herdr-agent-state.ts'));
  }
  if (agentId === 'omp') {
    const file = path.join(configDir, 'extensions', 'herdr-omp-agent-state.ts');
    if (!fs.existsSync(file)) return false;
    const config = readTextCapped(path.join(configDir, 'config.yml'), 512 * 1024) || '';
    const disabled = config.match(/^disabledExtensions:\s*\[([^\]]*)\]/m)?.[1] || '';
    return !disabled.includes('herdr-omp-agent-state');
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
      if (current !== source) fs.writeFileSync(target, source);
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
    if (current !== source) fs.writeFileSync(target, source);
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

function mcpServerCount(configDir) {
  const mcp = readJsonFile(path.join(configDir, 'mcp.json'));
  return mcp?.mcpServers && typeof mcp.mcpServers === 'object' ? Object.keys(mcp.mcpServers).length : 0;
}

const ompVersionCache = new Map();

function detectOmpVersion(executable) {
  try {
    const stat = fs.statSync(executable);
    const key = `${executable}|${stat.mtimeMs}|${stat.size}`;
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
    ompVersionCache.set(key, version);
    return version;
  } catch {
    return null;
  }
}

/** Read-only Pi installation/model/extension readiness for the launch UI. */
export function describePi(executablePath, cwd, env = process.env) {
  const projectPath = path.resolve(cwd || '.');
  if (!executablePath) return { installed: false, id: 'pi', name: 'Pi', projectPath };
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
    mcpServers: mcpServerCount(configDir),
    isHomeDir: sameDirectory(projectPath, homeDir(env)),
  };
}

/** Read-only Oh My Pi installation/model/extension readiness for the launch UI. */
export function describeOmp(executablePath, cwd, env = process.env) {
  const projectPath = path.resolve(cwd || '.');
  if (!executablePath) return { installed: false, id: 'omp', name: 'Oh My Pi', projectPath };
  const executable = path.resolve(executablePath);
  const configDir = configDirFor('omp', env);
  const configFile = path.join(configDir, 'config.yml');
  const configText = readTextCapped(configFile, 512 * 1024) || '';
  let modelLabel = null;
  const rolesBlock = configText.match(/^modelRoles:\s*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m);
  if (rolesBlock) {
    const defaultRole = rolesBlock[1].match(/^[ \t]+default:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m);
    if (defaultRole) modelLabel = defaultRole[1].trim();
  }
  if (!modelLabel) {
    const fallback = configText.match(/^defaultModel:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m);
    if (fallback) modelLabel = fallback[1].trim();
  }
  const localExtensions = countExtensionFiles(path.join(configDir, 'extensions'));
  const herdrExtension = hasHerdrExtension('omp', env);
  const modelsPresent =
    fs.existsSync(path.join(configDir, 'models.yml')) || fs.existsSync(path.join(configDir, 'models.json'));
  return {
    installed: true,
    id: 'omp',
    name: 'Oh My Pi',
    path: executable,
    version: detectOmpVersion(executable),
    projectPath,
    configDir,
    configExists: fs.existsSync(configFile),
    modelLabel,
    modelsPresent,
    extensionCount: localExtensions,
    localExtensions,
    herdrExtension,
    mcpServers: mcpServerCount(configDir),
    isHomeDir: sameDirectory(projectPath, homeDir(env)),
  };
}
