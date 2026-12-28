import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicSync } from '../file-store.js';
import { embitProjectHome } from '../embit.js';
import { createProtocolError } from '../protocol.js';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_RECORDS = 100;
// Several panes (or repeated launches) can share one target config file. Keep
// the injected config until the last owner releases it.
const activeInjectionRefs = new Map();

function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

function hashText(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

export function piAgentConfigDir(env = process.env) {
  const home = path.resolve(env.USERPROFILE || env.HOME || process.env.USERPROFILE || process.env.HOME || '.');
  const override = String(env.PI_CODING_AGENT_DIR || '').trim();
  if (override) return path.resolve(override.replace(/^~(?=$|[\\/])/, home));
  return path.join(home, '.pi', 'agent');
}

/** Where AgentSplit temporarily merges its MCP server for Pi / Embit. */
export function injectionTargetFor(agentId, { adapter = null, cwd = '', env = process.env } = {}) {
  if (agentId === 'pi') {
    return { agentId, file: path.join(piAgentConfigDir(env), 'mcp.json'), scope: 'pi' };
  }
  if (agentId === 'embit') {
    if (!adapter?.executablePath) return null;
    return { agentId, file: path.join(embitProjectHome(adapter.executablePath, cwd || '.', env), 'mcp.json'), scope: 'embit' };
  }
  return null;
}

function readTextCapped(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return { exists: false, text: null, tooLarge: stat.size > MAX_CONFIG_BYTES };
    return { exists: true, text: fs.readFileSync(file, 'utf8') };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, text: null, tooLarge: false };
    throw createProtocolError('MCP_INJECTION_UNREADABLE', `无法读取 ${file}：${err?.message || err}`, 500);
  }
}

function parseObject(text, file) {
  if (text === null || text === undefined) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw createProtocolError('MCP_INJECTION_INVALID_JSON', `${file} 不是合法 JSON，未写入以免破坏用户配置`, 409);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createProtocolError('MCP_INJECTION_INVALID_JSON', `${file} 不是 JSON 对象，未写入以免破坏用户配置`, 409);
  }
  return parsed;
}

function recordDir(configDir) {
  return path.join(path.resolve(String(configDir)), 'agent-mcp', 'injections');
}

function recordFileFor(configDir, targetFile) {
  return path.join(recordDir(configDir), `${sha1(targetFile)}.json`);
}

function cleanRecordFile(recordFile, configDir = '') {
  if (typeof recordFile !== 'string' || !recordFile.trim()) {
    throw createProtocolError('INVALID_ARGUMENTS', '缺少 MCP 注入记录路径', 400);
  }
  const resolved = path.resolve(recordFile.trim());
  if (!/^[0-9a-f]{40}\.json$/i.test(path.basename(resolved))) {
    throw createProtocolError('INVALID_ARGUMENTS', 'MCP 注入记录路径不合法', 400);
  }
  if (configDir) {
    const dir = recordDir(configDir);
    const rel = path.relative(dir, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw createProtocolError('INVALID_ARGUMENTS', 'MCP 注入记录不在配置目录内', 400);
    }
    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw createProtocolError('INVALID_ARGUMENTS', 'MCP 注入记录不是普通文件', 400);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return resolved;
}

function readRecord(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function removeRecord(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // best effort
  }
}

/**
 * Merge `server` into the target's mcpServers for this agent session.
 * The original file text (or its absence) is recorded first so restore can put
 * the user's configuration back byte-for-byte.
 */
export function applyMcpInjection({
  agentId,
  adapter = null,
  cwd = '',
  projectPath = '',
  env = process.env,
  configDir,
  server,
} = {}) {
  if (!configDir) throw createProtocolError('MCP_INJECTION_CONFIG', '缺少 AgentSplit 配置目录', 500);
  if (!server || typeof server.command !== 'string' || !server.command) {
    throw createProtocolError('MCP_INJECTION_SERVER', '缺少 AgentSplit MCP 启动命令', 500);
  }
  const target = injectionTargetFor(agentId, { adapter, cwd: cwd || projectPath, env });
  if (!target) return { active: false, skipped: true, reason: 'target-unavailable', agentId };
  target.file = path.resolve(target.file);
  const existing = readTextCapped(target.file);
  if (existing.tooLarge) {
    return { active: false, skipped: true, reason: 'config-too-large', agentId, file: target.file };
  }
  const doc = parseObject(existing.text, target.file);
  const currentServers = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
    ? { ...doc.mcpServers }
    : {};
  const desired = {
    command: server.command,
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    env: server.env && typeof server.env === 'object' ? { ...server.env } : {},
  };
  const already = JSON.stringify(currentServers.agentsplit) === JSON.stringify(desired);
  const recordFile = recordFileFor(configDir, target.file);
  const record = readRecord(recordFile);
  if (!already) {
    if (!record) {
      fs.mkdirSync(recordDir(configDir), { recursive: true });
      const createdAt = Date.now();
      writeFileAtomicSync(
        recordFile,
        `${JSON.stringify({
          version: 1,
          agentId,
          file: target.file,
          originalExists: existing.exists,
          originalText: existing.exists ? existing.text : null,
          createdAt,
          projectPath: projectPath || cwd || '',
        }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
    }
    currentServers.agentsplit = desired;
    doc.mcpServers = currentServers;
    if (Array.isArray(doc.disabledServers)) {
      doc.disabledServers = doc.disabledServers.filter((name) => name !== 'agentsplit');
    }
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    fs.mkdirSync(path.dirname(target.file), { recursive: true });
    writeFileAtomicSync(target.file, text, { encoding: 'utf8' });
    const writtenHash = hashText(text);
    const latest = readRecord(recordFile);
    if (latest && latest.writtenHash !== writtenHash) {
      writeFileAtomicSync(recordFile, `${JSON.stringify({ ...latest, writtenHash }, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
  }
  if (record || !already) activeInjectionRefs.set(recordFile, (activeInjectionRefs.get(recordFile) || 0) + 1);
  return { active: true, changed: !already, already, agentId, file: target.file, recordFile };
}

function restoreRecordFile(file, { force = false } = {}) {
  activeInjectionRefs.delete(file);
  const record = readRecord(file);
  if (!record || typeof record.file !== 'string') {
    removeRecord(file);
    return { restored: [], conflicts: [] };
  }
  const targetFile = record.file;
  if (
    !path.isAbsolute(targetFile)
    || /[\x00-\x1f\x7f]/.test(targetFile)
    || path.basename(file) !== `${sha1(targetFile)}.json`
  ) {
    throw createProtocolError('INVALID_ARGUMENTS', 'MCP 注入记录目标不合法', 400);
  }
  const current = readTextCapped(targetFile);
  if (!force && record.writtenHash && current.exists && hashText(current.text) !== record.writtenHash) {
    return { restored: [], conflicts: [{ file: record.file, reason: 'config-changed' }] };
  }
  try {
    if (record.originalExists) writeFileAtomicSync(targetFile, String(record.originalText ?? ''), { encoding: 'utf8' });
    else fs.rmSync(targetFile, { force: true });
  } catch (err) {
    throw createProtocolError('MCP_INJECTION_RESTORE_FAILED', `还原 ${record.file} 失败：${err?.message || err}`, 500);
  }
  removeRecord(file);
  return { restored: [{ file: record.file, agentId: record.agentId || null }], conflicts: [] };
}

/**
 * Restore a recorded injection. If the user edited the config while the agent
 * ran, the restore is skipped (conflict) instead of clobbering their changes.
 * When multiple panes share the same target, only the last release restores.
 */
export function restoreMcpInjection({ recordFile, configDir, force = false } = {}) {
  if (!recordFile && configDir) {
    // Explicit restore-all from the API/UI overrides per-pane ownership.
    return restoreStaleInjections({ configDir, force, ignoreRefs: true });
  }
  if (!recordFile) return { restored: [], conflicts: [] };
  const file = cleanRecordFile(recordFile, configDir);
  if (!force) {
    const count = activeInjectionRefs.get(file) || 0;
    if (count > 1) {
      activeInjectionRefs.set(file, count - 1);
      return { restored: [], conflicts: [], retained: true, remaining: count - 1 };
    }
  }
  return restoreRecordFile(file, { force });
}

/** Restore records left behind by a crashed/closed AgentSplit session. */
export function restoreStaleInjections({ configDir, force = false, ignoreRefs = false } = {}) {
  const dir = recordDir(configDir);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).slice(0, MAX_RECORDS);
  } catch {
    return { restored: [], conflicts: [] };
  }
  const restored = [];
  const conflicts = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const refs = activeInjectionRefs.get(file) || 0;
      if (!ignoreRefs && !force && refs > 1) {
        activeInjectionRefs.set(file, refs - 1);
        continue;
      }
      const result = restoreRecordFile(file, { force });
      restored.push(...result.restored);
      conflicts.push(...result.conflicts);
    } catch {
      // Keep the record for a later manual retry.
    }
  }
  return { restored, conflicts };
}

/** Active injection state for the UI. */
export function injectionStatus({ configDir } = {}) {
  const dir = recordDir(configDir);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return { records: [] };
  }
  const records = [];
  for (const name of names.slice(0, MAX_RECORDS)) {
    const record = readRecord(path.join(dir, name));
    if (!record) continue;
    records.push({
      agentId: record.agentId || null,
      file: record.file || null,
      projectPath: record.projectPath || null,
      createdAt: record.createdAt || null,
      originalExists: record.originalExists === true,
    });
  }
  return { records };
}
