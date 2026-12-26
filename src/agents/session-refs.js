import crypto from 'node:crypto';
import path from 'node:path';
import { readClaudeSessions, findOpenCodeSessionResume } from '../agent-sessions.js';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

export function cleanResumeId(resume) {
  return resume && typeof resume.id === 'string' && SESSION_ID_RE.test(resume.id) ? resume.id : '';
}

export function embitResumeId(resume) {
  if (!resume || typeof resume !== 'object') return '';
  if (typeof resume.id === 'string' && SESSION_ID_RE.test(resume.id)) return resume.id;
  if (typeof resume.path === 'string' && resume.path) {
    const base = path.basename(resume.path.replace(/[\\/]+$/, ''));
    if (/^session_[A-Za-z0-9-]+$/i.test(base)) return base;
  }
  return '';
}

/**
 * Raw (unquoted) CLI arguments that resume `resume` for `adapter`.
 * Built-in adapters keep their historical flag layout; custom adapters declare
 * `resume: { subcommand, idFlag, pathFlag, forkFlag }` in agents.json.
 */
export function buildResumeArgs(adapter, resume, pane = null, { pathExists = false } = {}) {
  if (!adapter || !resume || typeof resume !== 'object') return [];
  const resumeAgent = resume.agent || pane?.identity?.agentId || adapter.id;
  const id = cleanResumeId(resume);
  const custom = adapter.resume && typeof adapter.resume === 'object' ? adapter.resume : null;
  if (custom) {
    if (resumeAgent !== adapter.id && !(adapter.id === 'embit' && pane?.requestedAdapterId === 'embit')) return [];
    if (custom.subcommand) return id ? [custom.subcommand, id] : [];
    if (pathExists && custom.pathFlag && typeof resume.path === 'string' && resume.path) return [custom.pathFlag, resume.path];
    if (id && custom.idFlag) {
      const args = [custom.idFlag, id];
      if (custom.forkFlag && resume.fork === true) args.push(custom.forkFlag);
      return args;
    }
    return [];
  }
  if (adapter.id === 'pi' && resumeAgent === 'pi') {
    if (pathExists) return ['--session', String(resume.path)];
    return id ? ['--session-id', id] : [];
  }
  if (adapter.id === 'omp' && resumeAgent === 'omp') {
    if (pathExists) return [`--resume=${resume.path}`];
    return id ? [`--session-id=${id}`] : [];
  }
  if (adapter.id === 'embit' && (resumeAgent === 'embit' || pane?.requestedAdapterId === 'embit')) {
    const sessionId = embitResumeId(resume);
    return sessionId ? ['--session', sessionId] : [];
  }
  if (adapter.id === 'claude' && resumeAgent === 'claude') {
    if (id) return resume.fork === true ? ['--resume', id, '--fork-session'] : ['--resume', id];
    return pane?.claudeSessionId ? ['--session-id', pane.claudeSessionId] : [];
  }
  if (adapter.id === 'codex' && resumeAgent === 'codex') {
    return id ? ['resume', id] : [];
  }
  if (adapter.id === 'opencode' && resumeAgent === 'opencode') {
    return id ? ['--session', id] : [];
  }
  return [];
}

/** Create the initial agent-session reference for a Claude/Codex/OpenCode pane. */
export function prepareAgentSession(pane, adapter) {
  if (adapter?.id === 'claude') {
    const resume = pane.resumeSession?.agent === 'claude' ? pane.resumeSession : null;
    const resumeId = cleanResumeId(resume);
    if (resumeId && resume.fork) {
      // --fork-session makes Claude create a brand-new session file. Do not
      // adopt the old ID; claim the new .jsonl via _maybeTrackClaudeForkSession.
      pane.forkClaudeBaseId = resumeId;
      pane.claudeSessionId = '';
      pane.agentSession = { agent: 'claude', id: null, path: null, source: 'claude:fork-pending', updatedAt: Date.now() };
      pane.lastClaudeForkCheck = 0;
      pane.claudeForkAttempts = 0;
      return;
    }
    pane.forkClaudeBaseId = '';
    const sessionId = resumeId || crypto.randomUUID();
    pane.claudeSessionId = sessionId;
    pane.agentSession = {
      agent: 'claude',
      id: sessionId,
      path: resumeId ? resume.path || null : null,
      source: resumeId ? resume.source || 'claude:resume' : 'claude:session-id',
      updatedAt: Date.now(),
    };
    return;
  }
  if (adapter?.id === 'codex') {
    const resume = pane.resumeSession?.agent === 'codex' ? pane.resumeSession : null;
    const resumeId = cleanResumeId(resume);
    if (resumeId) {
      pane.agentSession = {
        agent: 'codex',
        id: resumeId,
        path: resume.path || null,
        source: resume.source || 'codex:resume',
        updatedAt: Date.now(),
      };
    }
    pane.lastCodexSessionCheck = 0;
    pane.codexSessionAttempts = 0;
    pane.codexSessionCheckInFlight = false;
    return;
  }
  if (adapter?.id === 'opencode') {
    const resume = pane.resumeSession?.agent === 'opencode' ? pane.resumeSession : null;
    const resumeId = cleanResumeId(resume);
    if (resumeId) {
      pane.agentSession = {
        agent: 'opencode',
        id: resumeId,
        path: null,
        source: resume.source || 'opencode:resume',
        updatedAt: Date.now(),
      };
    }
    pane.lastOpenCodeSessionCheck = 0;
    pane.openCodeSessionAttempts = 0;
    pane.openCodeLastStatus = null;
    pane.openCodeSessionCheckInFlight = false;
  }
}

/** Poll for the OpenCode session a freshly started pane adopted. */
export function maybeTrackOpenCodeSession(manager, pane) {
  if (!pane || pane.deleted || !pane.running) return;
  if (pane.requestedAdapterId !== 'opencode') return;
  if (pane.agentSession?.agent === 'opencode' && cleanResumeId(pane.agentSession)) return;
  if (pane.openCodeSessionCheckInFlight) return;
  const startedAt = Number(pane.startedAt) || 0;
  if (!startedAt) return;
  const now = Date.now();
  if (pane.status !== pane.openCodeLastStatus) {
    pane.openCodeLastStatus = pane.status;
    if (pane.status === 'working' || pane.status === 'blocked') {
      pane.lastOpenCodeSessionCheck = 0;
      pane.openCodeSessionAttempts = 0;
    }
  }
  const activeStatus = pane.status === 'working' || pane.status === 'blocked';
  const interval = activeStatus ? 1500 : 3000;
  if (now - (Number(pane.lastOpenCodeSessionCheck) || 0) < interval) return;
  const attempts = Number(pane.openCodeSessionAttempts) || 0;
  if (attempts >= 80) return;
  pane.lastOpenCodeSessionCheck = now;
  pane.openCodeSessionAttempts = attempts + 1;
  pane.openCodeSessionCheckInFlight = true;
  const adapter = manager.runtime.catalog?.byId?.get?.('opencode');
  const executable = manager.env.AGENTSPLIT_OPENCODE || adapter?.executablePath || adapter?.command || 'opencode';
  findOpenCodeSessionResume({
    cwd: pane.cwd,
    startedAt,
    env: manager.env,
    claimedSessionIds: manager.claimedSessionIds(),
    executable,
    timeout: 8000,
    run: manager.opencodeRun,
  })
    .then((found) => {
      if (manager.closed || pane.deleted || !pane.running) return;
      if (Number(pane.startedAt) !== startedAt) return;
      if (pane.agentSession?.agent === 'opencode' && cleanResumeId(pane.agentSession)) return;
      const id = cleanResumeId(found?.resumeSession);
      if (!id || manager.claimedSessionIds().has(id)) return;
      pane.agentSession = {
        agent: 'opencode',
        id,
        path: null,
        source: 'opencode:session-list',
        updatedAt: Date.now(),
      };
      pane.resumeSession = null;
      manager._schedulePersist();
      manager._emitPane(pane);
    })
    .catch(() => {})
    .finally(() => {
      pane.openCodeSessionCheckInFlight = false;
    });
}

/** Claim a Claude fork's new session file after `--fork-session` starts. */
export function maybeTrackClaudeForkSession(manager, pane, { maxAttempts = 80, delay = () => 3000 } = {}) {
  if (!pane || pane.deleted || !pane.running) return;
  if (pane.requestedAdapterId !== 'claude' && pane.identity?.agentId !== 'claude') return;
  const baseId = String(pane.forkClaudeBaseId || '');
  if (!baseId || cleanResumeId(pane.agentSession)) return;
  const startedAt = Number(pane.startedAt) || 0;
  if (!startedAt) return;
  const now = Date.now();
  const attempts = Number(pane.claudeForkAttempts) || 0;
  if (attempts >= maxAttempts) return;
  if (now - (Number(pane.lastClaudeForkCheck) || 0) < delay(attempts)) return;
  pane.lastClaudeForkCheck = now;
  pane.claudeForkAttempts = attempts + 1;
  try {
    const claimed = new Set();
    for (const other of manager.panes.values()) {
      if (other === pane || other.deleted) continue;
      const id = cleanResumeId(other.agentSession);
      if (id) claimed.add(id);
    }
    const sessions = readClaudeSessions(pane.cwd, manager.env, { limit: 30, sinceMs: startedAt - 15000 })
      .filter((session) => session.sessionId !== baseId && !claimed.has(session.sessionId))
      .filter((session) => Number(session.createdAt) >= startedAt - 15000);
    if (!sessions.length) return;
    sessions.sort(
      (a, b) =>
        Math.abs((Number(a.createdAt) || Number(a.updatedAt) || 0) - startedAt) -
        Math.abs((Number(b.createdAt) || Number(b.updatedAt) || 0) - startedAt),
    );
    const candidate = sessions[0];
    const id = cleanResumeId({ id: candidate.sessionId });
    if (!id) return;
    pane.claudeSessionId = id;
    pane.agentSession = {
      agent: 'claude',
      id,
      path: candidate.path || null,
      source: 'claude:fork',
      updatedAt: now,
    };
    pane.resumeSession = {
      agent: 'claude',
      id,
      path: candidate.path || null,
      source: 'claude:fork',
      fork: false,
      updatedAt: now,
    };
    pane.forkClaudeBaseId = '';
    manager._schedulePersist();
    manager._emitPane(pane);
  } catch {
    // Retry on a later evaluation tick.
  }
}
