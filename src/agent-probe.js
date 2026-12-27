import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { claudeConfigDir, encodeClaudeProjectDir, readCodexHistory } from './agent-sessions.js';
import { readEmbitConfig } from './embit.js';
import { readOpenCodeSessionModel } from './opencode-usage.js';
import { hasAgentSplitExtension } from './omp-pi.js';
import { isAvailableAgent } from '../public/src/comparison-target.js';
import { adapterMcpInjection, adapterStatusSource, resumeSpecFor } from './agents/registry.js';

// Mirrors of the launch/session sets in pane-manager.js and the MCP tools.
// Kept explicit so a probe result explains exactly what each layer supports.
export const EXTENSION_AGENTS = Object.freeze(['pi', 'omp']);
export const RESUMABLE_SESSION_AGENTS = Object.freeze(['pi', 'omp', 'embit', 'claude', 'codex', 'opencode']);
export const SESSION_HISTORY_AGENTS = Object.freeze(['claude', 'codex', 'pi', 'omp']);
export const USAGE_AGENTS = Object.freeze(['claude', 'codex', 'pi', 'omp', 'opencode']);

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const TAIL_BYTES = 256 * 1024;
const MAX_MODEL_CHARS = 120;

function comparable(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
}

function samePath(a, b) {
  return Boolean(a && b) && comparable(a) === comparable(b);
}

function insidePath(parent, child) {
  if (!parent || !child) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readTailLines(file, maxBytes = TAIL_BYTES) {
  let handle = null;
  try {
    handle = await fsp.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return [];
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    // Drop a partial first line when the tail window cut through a record.
    if (stat.size > maxBytes) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    try {
      await handle?.close();
    } catch {
      // nothing to clean up
    }
  }
}

function scanJsonLinesReversed(lines, pick) {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const value = pick(row);
    if (value) return value;
  }
  return null;
}

function modelValue(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_MODEL_CHARS);
}

function piOmpRoots(env) {
  const home = path.resolve(env?.USERPROFILE || env?.HOME || os.homedir());
  const override = env?.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : '';
  const piDir = override || path.join(home, '.pi', 'agent');
  const profile = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(env?.OMP_PROFILE || '') ? env.OMP_PROFILE : '';
  const ompDir = override || (profile ? path.join(home, '.omp', 'profiles', profile, 'agent') : path.join(home, '.omp', 'agent'));
  return [
    { agentId: 'pi', root: path.join(piDir, 'sessions') },
    { agentId: 'omp', root: path.join(ompDir, 'sessions') },
  ];
}

async function existingFile(file) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return null;
  try {
    const stat = await fsp.stat(file);
    return stat.isFile() ? file : null;
  } catch {
    return null;
  }
}

async function locatePiOmpSessionFile(agentId, sessionId, env) {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const roots = piOmpRoots(env).filter((entry) => entry.agentId === agentId);
  for (const { root } of roots) {
    let realRoot;
    try {
      realRoot = await fsp.realpath(root);
    } catch {
      continue;
    }
    const candidates = [path.join(root, `${sessionId}.jsonl`)];
    try {
      const entries = await fsp.readdir(root, { withFileTypes: true });
      for (const entry of entries.slice(0, 200)) {
        if (entry.isDirectory()) candidates.push(path.join(root, entry.name, `${sessionId}.jsonl`));
      }
    } catch {
      // only the direct candidate remains
    }
    for (const candidate of candidates) {
      try {
        const real = await fsp.realpath(candidate);
        if (!insidePath(realRoot, real)) continue;
        const stat = await fsp.stat(real);
        if (stat.isFile()) return real;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

async function claudeSessionFile(pane, env) {
  const session = pane.agentSession || {};
  const direct = await existingFile(session.path);
  if (direct) return direct;
  const id = String(session.id || '');
  if (!SESSION_ID_RE.test(id) || !pane.cwd) return null;
  const candidate = path.join(claudeConfigDir(env), 'projects', encodeClaudeProjectDir(pane.cwd), `${id}.jsonl`);
  return existingFile(candidate);
}

async function mapLimit(items, limit, mapper) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length || 1)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await mapper(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function codexSessionFile(pane, env, cache = null) {
  const session = pane.agentSession || {};
  const direct = await existingFile(session.path);
  if (direct) return direct;
  const id = String(session.id || '');
  const cwd = pane.cwd || pane.projectPath;
  if (!SESSION_ID_RE.test(id) || !cwd) return null;
  try {
    // Several Codex panes often share one project; scan its history once per probe.
    const key = `${cwd}\u0000${env?.CODEX_HOME || ''}`;
    let pending = cache?.get(key);
    if (!pending) {
      pending = Promise.resolve().then(() => readCodexHistory(cwd, env, { limit: 50 })).catch(() => []);
      cache?.set(key, pending);
    }
    const sessions = await pending;
    const match = (Array.isArray(sessions) ? sessions : []).find((entry) => entry?.sessionId === id);
    return existingFile(match?.path);
  } catch {
    return null;
  }
}

/**
 * Detect the model currently attached to a live agent pane from its local
 * session data (or Embit's project config). Never throws; unknown sources
 * return `{ name: null, source: null }`.
 */
export async function detectPaneModel({ pane, env = process.env, adapter = null, cache = null } = {}) {
  const unknown = { name: null, source: null };
  if (!pane || !pane.agentSession && adapter?.id !== 'embit') return unknown;
  const agentId = adapter?.id || pane.agent?.id || pane.agentSession?.agent || '';
  try {
    if (agentId === 'claude') {
      const file = await claudeSessionFile(pane, env);
      if (!file) return unknown;
      const lines = await readTailLines(file);
      const found = scanJsonLinesReversed(lines, (row) => {
        const message = row && typeof row === 'object' && row.message && typeof row.message === 'object' ? row.message : null;
        if (!message || (message.role && message.role !== 'assistant')) return null;
        const name = modelValue(message.model);
        return name ? { name, source: 'claude-session' } : null;
      });
      return found || unknown;
    }
    if (agentId === 'codex') {
      const file = await codexSessionFile(pane, env, cache);
      if (!file) return unknown;
      const lines = await readTailLines(file);
      const found = scanJsonLinesReversed(lines, (row) => {
        if (!row || typeof row !== 'object') return null;
        let raw = '';
        if (row.type === 'turn_context') raw = row.payload?.model;
        else if (row.type === 'token_usage_record') raw = row.model;
        else if (row.type === 'session_meta') raw = row.payload?.model;
        const name = modelValue(raw);
        return name ? { name, source: 'codex-session' } : null;
      });
      return found || unknown;
    }
    if (agentId === 'pi' || agentId === 'omp') {
      const session = pane.agentSession || {};
      let file = await existingFile(session.path);
      if (!file) file = await locatePiOmpSessionFile(agentId, String(session.id || ''), env);
      if (!file) return unknown;
      const lines = await readTailLines(file);
      const source = agentId === 'pi' ? 'pi-session' : 'omp-session';
      const found = scanJsonLinesReversed(lines, (row) => {
        if (!row || typeof row !== 'object') return null;
        if (row.type === 'model_change') {
          const name = modelValue(row.model) || modelValue(row.modelId) || modelValue(row.payload?.model) || modelValue(row.payload?.modelId);
          if (name) return { name, source };
        }
        const message = row.message && typeof row.message === 'object' ? row.message : null;
        if (message?.role === 'assistant') {
          const name = modelValue(message.model) || modelValue(row.model);
          if (name) return { name, source };
        }
        return null;
      });
      return found || unknown;
    }
    if (agentId === 'opencode') {
      const sessionId = String(pane.agentSession?.id || '');
      if (!sessionId) return unknown;
      const found = await readOpenCodeSessionModel(sessionId, env);
      return found || unknown;
    }
    if (agentId === 'embit' && adapter?.executablePath && pane.cwd) {
      const config = readEmbitConfig(adapter.executablePath, pane.cwd, env);
      const name = modelValue(config?.model);
      return config?.initialized && name ? { name, source: 'embit-config' } : unknown;
    }
  } catch {
    return unknown;
  }
  return unknown;
}

/**
 * Static + runtime capability descriptor for one adapter. Explains how an
 * AgentSplit-launched pane can call tools, how idle can be detected, and
 * whether the agent can be an automatic delegate target.
 */
export function adapterCapabilities(adapter, { mcpConfig = null, extensionEnabled = false, env = process.env } = {}) {
  const id = String(adapter?.id || '');
  const installed = Boolean(adapter?.executablePath);
  const manifest = Boolean(adapter?.manifestDef);
  const extensionCapable = EXTENSION_AGENTS.includes(id);
  const extension = extensionCapable && (extensionEnabled || hasAgentSplitExtension(id, env));

  let mode = 'none';
  let detail = null;
  if (id === 'claude' && mcpConfig) {
    mode = 'mcp';
    detail = '--mcp-config claude.json';
  } else if (id === 'codex') {
    if (mcpConfig?.codexProfile) {
      mode = 'mcp';
      detail = '-p agentsplit-mcp (CODEX_HOME profile)';
    } else if (mcpConfig) {
      detail = 'CODEX_HOME directory missing: profile not generated';
    }
  } else if (id === 'opencode' && mcpConfig) {
    mode = 'mcp';
    detail = 'OPENCODE_CONFIG_CONTENT (mcp.servers.agentsplit) + --standalone';
  } else if (id === 'omp' && mcpConfig) {
    mode = 'cli-hint';
    detail = '--append-system-prompt tools-hint-<project>.md (agentsplit-mcp CLI wrapper)';
  } else if ((id === 'pi' || id === 'embit') && mcpConfig?.merge?.[id]?.active) {
    mode = 'merge';
    detail = `临时合并 ${mcpConfig.merge[id].file || 'mcp.json'}`;
  }

  const delegatable = manifest || extension;
  let delegationBlocker = null;
  if (!delegatable) delegationBlocker = extensionCapable ? 'extension-not-enabled' : 'no-status-detector';

  return {
    installed,
    executable: adapter?.executablePath || null,
    toolInjection: { mode, mcp: mode === 'mcp', cliHint: mode === 'cli-hint', merge: mode === 'merge', detail },
    mcpInjection: adapterMcpInjection(adapter, { mcpConfig }),
    statusSource: adapterStatusSource(adapter),
    launchArgs: Array.isArray(adapter?.launchArgs) ? adapter.launchArgs : [],
    resume: resumeSpecFor(adapter),
    canSelfReport: mode !== 'none',
    statusDetection: { manifest, extension, programStatus: true },
    delegatable,
    delegationBlocker,
    resumable: RESUMABLE_SESSION_AGENTS.includes(id),
    sessionHistory: SESSION_HISTORY_AGENTS.includes(id),
    usage: USAGE_AGENTS.includes(id),
    remote: false,
  };
}

/**
 * Explain whether one pane meta is an automatic delegate target (same rules
 * as `isAvailableAgent`), with a stable reason code when it is not.
 */
export function describePaneDelegation(pane, capabilities = null) {
  if (!pane) return { ready: false, reason: 'missing' };
  if (!pane.running) return { ready: false, reason: 'not-running' };
  if (pane.inputLocked) return { ready: false, reason: 'input-locked' };
  if (pane.delegatePending) return { ready: false, reason: 'delegate-pending' };
  if (!pane.agent?.id) return { ready: false, reason: 'not-an-agent' };
  const source = pane.agent.source || 'none';
  const programIdle = pane.programStatus?.state === 'idle' || pane.programStatus?.state === 'done';
  // Remote panes are only trusted when the remote agent explicitly reports
  // through the OSC 7501 pass-through protocol; title/process guesses stay blocked.
  if (pane.remote && !(source === 'program-status' && programIdle)) return { ready: false, reason: 'remote' };
  const trusted = source === 'process' || source === 'extension' || (source === 'program-status' && programIdle);
  if (!trusted) {
    return {
      ready: false,
      reason: source === 'signal' ? 'identity-signal-only' : `identity-${source}`,
    };
  }
  if (pane.status !== 'idle') {
    if (pane.status === 'unknown' && source !== 'program-status' && capabilities && !capabilities.delegatable) {
      return { ready: false, reason: `no-status-detector (${capabilities.delegationBlocker || 'manifest missing'})` };
    }
    return { ready: false, reason: `status-${pane.status}` };
  }
  return { ready: true, reason: null };
}

function paneInProject(meta, projectPath) {
  return samePath(meta.projectPath, projectPath) || insidePath(projectPath, meta.cwd);
}

/**
 * Probe live panes and installed adapters: model per pane, delegation
 * readiness with reason codes, and per-adapter capabilities.
 */
export async function probeAgents({ manager, env = process.env, projectPath = '', paneId = '' } = {}) {
  const adapters = Array.isArray(manager?.runtime?.catalog?.adapters) ? manager.runtime.catalog.adapters : [];
  const mcpConfig = typeof manager?._agentMcp === 'function' ? manager._agentMcp() : null;
  const extensionEnabled = Boolean(manager?.herdrBridge);
  const capsById = new Map();
  const adapterList = adapters.map((adapter) => {
    const capabilities = adapterCapabilities(adapter, { mcpConfig, extensionEnabled, env });
    capsById.set(adapter.id, capabilities);
    return {
      id: adapter.id,
      name: adapter.name || adapter.id,
      manifestVersion: adapter.manifestDef?.version || null,
      capabilities,
    };
  });
  adapterList.sort((a, b) => Number(b.capabilities.installed) - Number(a.capabilities.installed) || a.id.localeCompare(b.id));

  const filterProject = projectPath ? path.resolve(projectPath) : '';
  const metas = typeof manager?.listPanes === 'function' ? manager.listPanes() : [];
  const adapterById = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const cache = new Map();
  const selected = metas.filter((meta) => {
    if (paneId && meta.id !== paneId) return false;
    if (filterProject && !paneInProject(meta, filterProject)) return false;
    return true;
  });
  // Reading each pane's session tail is independent; probe them with bounded
  // concurrency instead of serializing file I/O across every pane.
  const panes = await mapLimit(selected, 6, async (meta) => {
    const adapter = meta.agent?.id ? adapterById.get(meta.agent.id) || null : null;
    const capabilities = meta.agent?.id ? capsById.get(meta.agent.id) || null : null;
    const model = meta.agent?.id
      ? await detectPaneModel({ pane: meta, env, adapter, cache })
      : { name: null, source: null };
    return {
      id: meta.id,
      title: meta.title,
      cwd: meta.cwd,
      projectPath: meta.projectPath || null,
      agentId: meta.agent?.id || null,
      agentName: meta.agent?.name || null,
      identitySource: meta.agent?.source || null,
      status: meta.status,
      statusSource: meta.statusSource || null,
      statusMessage: meta.statusMessage || null,
      running: Boolean(meta.running),
      remote: Boolean(meta.remote),
      inputLocked: meta.inputLocked === true,
      delegatePending: meta.delegatePending === true,
      stateChangedAt: meta.stateChangedAt || null,
      idleAgent: isAvailableAgent(meta),
      delegation: describePaneDelegation(meta, capabilities),
      session: meta.agentSession
        ? { agent: meta.agentSession.agent || null, id: meta.agentSession.id || null, path: meta.agentSession.path || null }
        : null,
      model,
      capabilities,
    };
  });

  return {
    probedAt: Date.now(),
    projectPath: filterProject || null,
    paneId: paneId || null,
    processScan: { enabled: Boolean(manager?.sampler?.enabled) },
    panes,
    adapters: adapterList,
  };
}
