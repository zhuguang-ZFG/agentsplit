import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog, findExecutable, publicAdapter, SHELL_ADAPTER } from './catalog.js';
import { createManifestStore } from './manifest.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_MANIFEST_DIR = path.resolve(MODULE_DIR, '../manifests/herdr');

export function resolveConfigDir(env = process.env) {
  return env.AGENTSPLIT_HOME ? path.resolve(env.AGENTSPLIT_HOME) : path.join(os.homedir(), '.agentsplit');
}

export function loadCustomAgents(configDir, logger = console) {
  const file = path.join(configDir, 'agents.json');
  if (!fs.existsSync(file)) return { agents: [], errors: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.agents) ? parsed.agents : null;
    if (!list) throw new Error('expected an array or { "agents": [...] }');
    return { agents: list, errors: [] };
  } catch (err) {
    const message = `cannot load ${file}: ${err.message}`;
    logger.warn?.(`[agentsplit] ${message}`);
    return { agents: [], errors: [message] };
  }
}

function executableOfAdapter(adapter) {
  if (!adapter) return '';
  if (adapter.command) return adapter.command;
  const launch = String(adapter.launch || '').trim();
  if (!launch) return '';
  const first = launch.split(/\s+/)[0].replace(/^["']|["']$/g, '');
  return first;
}

function envLookup(env, name) {
  if (!name) return undefined;
  if (env[name] != null) return env[name];
  if (env[name.toLowerCase()] != null) return env[name.toLowerCase()];
  if (env[name.toUpperCase()] != null) return env[name.toUpperCase()];
  return undefined;
}

function expandCandidatePath(value, env) {
  let text = String(value || '').trim().replace(/^["']|["']$/g, '');
  if (!text) return '';
  text = text.replace(/%([^%]+)%/g, (match, name) => {
    const found = envLookup(env, name);
    return found == null ? match : String(found);
  });
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    const home = envLookup(env, 'USERPROFILE') || envLookup(env, 'HOME') || os.homedir();
    text = path.join(home, text.slice(1));
  }
  return path.isAbsolute(text) ? text : path.resolve(text);
}

function isFilePath(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveAdapterExecutable(adapter, env) {
  if (adapter.commandEnv) {
    const override = envLookup(env, adapter.commandEnv);
    if (override) {
      const raw = String(override).trim().replace(/^["']|["']$/g, '');
      if (raw && !/[\\/]/.test(raw) && !raw.startsWith('~') && !/%[^%]+%/.test(raw)) {
        const found = findExecutable(raw, { env });
        if (found) return found;
      }
      const expanded = expandCandidatePath(raw, env);
      const found = expanded ? findExecutable(expanded, { env }) : null;
      if (found) return found;
    }
  }
  const executable = executableOfAdapter(adapter);
  if (executable) {
    const found = findExecutable(executable, { env });
    if (found) return found;
  }
  for (const candidate of adapter.searchPaths || []) {
    const expanded = expandCandidatePath(candidate, env);
    if (expanded && isFilePath(expanded)) return expanded;
  }
  return null;
}

/**
 * Load catalog + manifests, attach installation info from PATH, and return
 * serializable adapter summaries.
 */
export function loadRuntime(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;
  const configDir = options.configDir || resolveConfigDir(env);
  const loaded = options.customAgents
    ? { agents: options.customAgents, errors: [] }
    : loadCustomAgents(configDir, logger);
  const catalog = buildCatalog({ customAgents: loaded.agents });
  const manifestStore = createManifestStore({
    bundledDir: options.bundledManifestDir || BUNDLED_MANIFEST_DIR,
    overrideDir: path.join(configDir, 'manifests'),
    adapters: catalog.adapters,
    logger,
  });
  const errors = [...loaded.errors, ...catalog.errors, ...manifestStore.errors];

  const installed = new Map();
  for (const adapter of catalog.adapters) {
    const resolved = resolveAdapterExecutable(adapter, env);
    const launchTemplate = String(adapter.launch || '').includes('{executable}') ? String(adapter.launch).trim() : null;
    adapter.executablePath = resolved || null;
    adapter.launchTemplate = launchTemplate;
    if (launchTemplate) {
      const displayExecutable = resolved || executableOfAdapter(adapter);
      adapter.launch = displayExecutable
        ? launchTemplate.replaceAll('{executable}', displayExecutable)
        : launchTemplate.replaceAll('{executable}', '').trim();
    }
    installed.set(adapter.id, { installed: Boolean(resolved), path: resolved || null });
  }

  const publicAdapters = catalog.adapters.map((adapter) =>
    publicAdapter(adapter, {
      installed: installed.get(adapter.id).installed,
      path: installed.get(adapter.id).path,
      manifestVersion: adapter.manifestDef?.version || null,
    }),
  );

  return {
    env,
    configDir,
    catalog,
    manifestStore,
    adapters: catalog.adapters,
    publicAdapters,
    shellAdapter: publicAdapter(SHELL_ADAPTER, { installed: true, path: null }),
    errors,
    isInstalled(id) {
      return Boolean(installed.get(id)?.installed);
    },
  };
}
