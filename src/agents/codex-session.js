import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MAX_TOTAL_PANES } from '../constants.js';
import { readCodexSessionsAsync } from '../agent-sessions.js';
import { cleanResumeId } from './session-refs.js';

const CODEX_LAUNCH_GROUP_MS = 5000;

export function codexSessionRef(pane) {
  if (pane.requestedAdapterId !== 'codex') return null;
  return [pane.agentSession, pane.resumeSession, pane.exitedSession].find(
    (ref) => ref?.agent === 'codex' && cleanResumeId(ref),
  ) || null;
}

// Tracking reads rollouts oldest first. Reserve one per unresolved earlier
// launch in the same batch, using pane insertion order to break time ties.
function selectCodexRollout(pane, panes, sessions, platform, maxAttempts) {
  const claimed = new Set();
  const pending = [];
  let cutoff = Infinity;
  for (const other of panes) {
    if (other.deleted) continue;
    for (const ref of [other.agentSession, other.resumeSession, other.exitedSession]) {
      if (ref?.agent === 'codex' && cleanResumeId(ref)) claimed.add(ref.id);
    }
    if (other.requestedAdapterId !== 'codex' || !samePaneDirectory(platform, other.cwd, pane.cwd)) continue;
    const offset = other.startedAt - pane.startedAt;
    // An idle pane can poll for minutes. A later batch owns its own files.
    if (offset > CODEX_LAUNCH_GROUP_MS) cutoff = Math.min(cutoff, other.startedAt);
    if (offset < -CODEX_LAUNCH_GROUP_MS || offset > 0 || !other.running || codexSessionRef(other)) continue;
    if (other.codexSessionAttempts >= maxAttempts && !other.codexSessionCheckInFlight) continue;
    pending.push(other);
  }
  pending.sort((a, b) => a.startedAt - b.startedAt);
  let owner = 0;
  for (const session of sessions) {
    if (session.createdAt >= cutoff || !pending[owner]) break;
    if (claimed.has(session.sessionId) || session.createdAt < pending[owner].startedAt) continue;
    if (pending[owner] === pane) return session;
    owner++;
  }
  return null;
}

export function samePaneDirectory(platform, left, right) {
  const normalize = (value) => {
    const text = path.resolve(String(value || '')).replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? text.toLowerCase() : text;
  };
  return normalize(left) === normalize(right);
}

export function maybeTrackCodexSession(manager, pane, maxAttempts, sessionTrackDelay) {
  if (!pane || pane.deleted || !pane.running) return;
  if (pane.requestedAdapterId !== 'codex') return;
  if (codexSessionRef(pane)) return;
  if (pane.codexSessionCheckInFlight) return;
  const startedAt = Number(pane.startedAt) || 0;
  if (!startedAt) return;
  const now = Date.now();
  const attempts = Number(pane.codexSessionAttempts) || 0;
  if (attempts >= maxAttempts) return;
  if (now - (Number(pane.lastCodexSessionCheck) || 0) < sessionTrackDelay(attempts)) return;
  const token = {};
  pane.lastCodexSessionCheck = now;
  pane.codexSessionAttempts = attempts + 1;
  pane.codexSessionCheckInFlight = token;
  const cwd = pane.cwd;
  let sinceMs = startedAt;
  for (const other of manager.panes.values()) {
    if (!other.running || other.deleted || other.requestedAdapterId !== 'codex' || codexSessionRef(other)) continue;
    if (other.startedAt < startedAt - CODEX_LAUNCH_GROUP_MS || other.startedAt >= sinceMs) continue;
    if (samePaneDirectory(manager.platform, cwd, other.cwd)) sinceMs = other.startedAt;
  }
  return readCodexSessionsAsync(cwd, manager.env, {
    limit: MAX_TOTAL_PANES * 2,
    sinceMs,
    paneTracking: true,
    now,
  })
    .then((sessions) => {
      if (manager.closed || pane.deleted || !pane.running) return;
      if (Number(pane.startedAt) !== startedAt || pane.codexSessionCheckInFlight !== token) return;
      if (codexSessionRef(pane) || !samePaneDirectory(manager.platform, cwd, pane.cwd)) return;
      const candidate = selectCodexRollout(pane, manager.panes.values(), sessions, manager.platform, maxAttempts);
      if (!candidate) return;
      const id = cleanResumeId({ id: candidate.sessionId });
      if (!id) return;
      pane.agentSession = {
        agent: 'codex',
        id,
        path: candidate.path || null,
        source: 'codex:rollout',
        updatedAt: now,
      };
      pane.resumeSession = null;
      manager._schedulePersist();
      manager._emitPane(pane);
    })
    .catch(() => {})
    .finally(() => {
      if (pane.codexSessionCheckInFlight === token) pane.codexSessionCheckInFlight = false;
    });
}

// The Windows Herdr SessionStart hook invokes HERDR_BIN_PATH. Route its
// session reports directly to our local pipe without the Herdr daemon handshake.
export function attachCodexReporter(env, pane, configDir, logger) {
  pane.codexReporterId = null;
  pane.codexReportSeq = null;
  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || '', '.codex');
  if (!fs.existsSync(path.join(home, 'herdr-agent-state.ps1'))) return;
  try {
    const script = fs.readFileSync(new URL('./codex-report.ps1', import.meta.url));
    const dir = path.join(configDir, 'agent-runtimes');
    const file = path.join(dir, 'codex-report.ps1');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(file) || !fs.readFileSync(file).equals(script)) fs.writeFileSync(file, script);
    pane.codexReporterId = crypto.randomUUID();
    env.AGENTSPLIT_CODEX_REPORTER = pane.codexReporterId;
    env.HERDR_BIN_PATH = file;
  } catch (error) {
    logger?.warn?.(`[agentsplit] Codex reporter unavailable: ${error.message}`);
  }
}
