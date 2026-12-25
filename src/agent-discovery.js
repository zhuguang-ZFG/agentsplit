import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicSync } from './file-store.js';
import { readDaemonInfo, resolveDaemonConfigDir } from './daemon.js';

const LOOPBACK_URL = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/;

/** Read the private session file written by the web CLI / desktop in-process server. */
export function readWebSession(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.replace(/\/+$/, '') : '';
    const token = typeof raw.token === 'string' ? raw.token : '';
    if (!LOOPBACK_URL.test(baseUrl)) return null;
    const result = { baseUrl, token, source: 'web-session.json' };
    if (Number.isInteger(raw.pid) && raw.pid > 0) result.pid = raw.pid;
    if (Number.isFinite(raw.startedAt)) result.startedAt = raw.startedAt;
    return result;
  } catch {
    return null;
  }
}

export function writeWebSession(file, info) {
  writeFileAtomicSync(file, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function clearWebSession(file, pid) {
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (pid !== undefined && current?.pid !== pid) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

function normalizeUrl(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(text)) return '';
  try {
    return new URL(text).toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** Candidates in priority order: explicit env, daemon.json, web-session.json. */
export function listAgentServerCandidates({ env = process.env, configDir } = {}) {
  const dir = configDir || resolveDaemonConfigDir({ env });
  const candidates = [];
  const envUrl = normalizeUrl(env.AGENTSPLIT_URL || env.AGENTSPLIT_BASE_URL || '');
  if (envUrl) {
    candidates.push({ baseUrl: envUrl, token: String(env.AGENTSPLIT_TOKEN || ''), source: 'env' });
  }
  const daemon = readDaemonInfo(path.join(dir, 'daemon.json'));
  if (daemon) candidates.push({ baseUrl: daemon.baseUrl, token: daemon.token, source: 'daemon.json', pid: daemon.pid });
  const web = readWebSession(path.join(dir, 'web-session.json'));
  if (web) candidates.push(web);
  return candidates;
}

/**
 * Find a reachable AgentSplit server. Stale session files are skipped by
 * probing /api/state with each candidate's token.
 */
export async function resolveAgentServer({ env = process.env, configDir, fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  const candidates = listAgentServerCandidates({ env, configDir });
  if (!candidates.length) {
    throw new Error('未找到运行中的 AgentSplit 服务：请先启动 AgentSplit，或设置 AGENTSPLIT_URL / AGENTSPLIT_TOKEN');
  }
  const errors = [];
  for (const candidate of candidates) {
    try {
      const response = await fetchImpl(`${candidate.baseUrl}/api/state`, {
        headers: candidate.token ? { Authorization: `Bearer ${candidate.token}` } : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        return {
          baseUrl: candidate.baseUrl,
          token: candidate.token,
          source: candidate.source,
          state: await response.json().catch(() => null),
        };
      }
      errors.push(`${candidate.source}: HTTP ${response.status}`);
    } catch (error) {
      errors.push(`${candidate.source}: ${error?.message || 'unreachable'}`);
    }
  }
  throw new Error(`无法连接 AgentSplit 服务（${errors.join('；')}）`);
}
