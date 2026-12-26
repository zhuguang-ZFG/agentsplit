import fsp from 'node:fs/promises';
import path from 'node:path';
import { readAuditLog, sanitizeAuditText } from './audit.js';

const SECRET_KEY_RE = /(token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key|session[_-]?key)/i;
const MAX_DEPTH = 6;
const MAX_STRING = 500;
const MAX_ARRAY = 100;
const KNOWN_DATA_FILES = [
  'settings.json',
  'panes.json',
  'task-board.json',
  'project-budgets.json',
  'webhook-outbox.json',
  'agent-comparison.json',
  'delegation-archive.json',
  'client-prefs.json',
  'remote-workspaces.json',
  'snippets.json',
  'templates.json',
  'session-history.json',
  'audit.jsonl',
];

function redactUrlLike(value) {
  const text = String(value);
  try {
    const url = new URL(text);
    let changed = false;
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      changed = true;
    }
    for (const key of [...url.searchParams.keys()]) {
      if (/(token|key|secret|password|sig|signature|auth)/i.test(key)) {
        url.searchParams.set(key, '[redacted]');
        changed = true;
      }
    }
    return changed ? url.toString() : text;
  } catch {
    return text;
  }
}

/**
 * Recursively redact secret-looking keys/values for a diagnostics bundle.
 * Best-effort, bounded depth/width; never used for data that must round-trip.
 */
export function redactForDiagnostics(value, depth = 0) {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => redactForDiagnostics(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) {
        out[key] = typeof item === 'boolean' || item === null ? item : item === undefined ? undefined : '[redacted]';
        continue;
      }
      out[key] = redactForDiagnostics(item, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return redactUrlLike(value).slice(0, MAX_STRING);
    return sanitizeAuditText(value, MAX_STRING);
  }
  return value;
}

function summarizePane(pane) {
  return {
    id: pane.id,
    title: typeof pane.title === 'string' ? pane.title.slice(0, 120) : '',
    cwd: pane.cwd || null,
    projectPath: pane.projectPath || null,
    agentId: pane.agent?.id || null,
    identitySource: pane.agent?.source || null,
    status: pane.status || null,
    statusSource: pane.statusSource || null,
    running: Boolean(pane.running),
    exitCode: Number.isInteger(pane.exitCode) ? pane.exitCode : null,
    inputLocked: pane.inputLocked === true,
    delegatePending: pane.delegatePending === true,
    remote: pane.remote ? { kind: pane.remote.kind || 'remote' } : null,
    stateChangedAt: pane.stateChangedAt || null,
    mcpWarning: pane.mcpWarning || null,
  };
}

async function listDataFiles(configDir) {
  if (!configDir) return [];
  const files = [];
  for (const name of KNOWN_DATA_FILES) {
    const file = path.join(configDir, name);
    try {
      const stat = await fsp.stat(file);
      files.push({ name, exists: true, size: stat.size, updatedAt: stat.mtime.toISOString() });
    } catch {
      files.push({ name, exists: false });
    }
  }
  return files;
}

/**
 * Assemble a redacted diagnostics bundle: versions, settings, file inventory,
 * pane metadata (no terminal output), process-scan health, recent audit entries
 * and recent log lines. Safe to hand to support; still contains local paths.
 */
export async function buildDiagnosticsBundle({
  version = 'unknown',
  configDir = '',
  env = process.env,
  manager = null,
  settings = null,
  logs = [],
  errors = [],
  adapters = [],
} = {}) {
  let panes = [];
  try {
    panes = (manager?.listPanes?.() || []).map(summarizePane);
  } catch {
    panes = [];
  }
  let processScan = null;
  try {
    const sampler = manager?.sampler;
    if (sampler && typeof sampler.getStatus === 'function') processScan = sampler.getStatus();
    else if (sampler) processScan = { enabled: Boolean(sampler.enabled) };
  } catch {
    processScan = null;
  }
  let audit = [];
  try {
    audit = configDir ? await readAuditLog(configDir, { limit: 100 }) : [];
  } catch {
    audit = [];
  }
  const bundle = {
    generatedAt: new Date().toISOString(),
    app: {
      version,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      electron: process.versions?.electron || null,
    },
    configDir: configDir || null,
    env: {
      processScanDisabled: env?.AGENTSPLIT_PROCESS_SCAN === '0',
      herdrBridgeDisabled: env?.AGENTSPLIT_HERDR_BRIDGE === '0',
      logLevel: env?.AGENTSPLIT_LOG_LEVEL || null,
    },
    settings: settings || null,
    files: await listDataFiles(configDir),
    processScan,
    panes,
    adapters,
    audit,
    logs: (Array.isArray(logs) ? logs : []).slice(-500),
    clientErrors: (Array.isArray(errors) ? errors : []).slice(-100),
  };
  return redactForDiagnostics(bundle);
}
