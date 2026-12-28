import { refreshSessionIndex } from '../session-history.js';

function projectKey(value) {
  const resolved = String(value || '').trim();
  if (!resolved) return '';
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Periodically refresh the local session recall index for the default project
 * and projects with open panes. Runs in the background with unref timers so it
 * never keeps the process alive; on-demand `/api/session-history` indexing
 * remains the source of truth for immediate requests.
 */
export function start({
  manager,
  defaultCwd,
  env = process.env,
  configDir,
  logger = console,
  initialDelayMs = 60000,
  intervalMs = 300000,
} = {}) {
  if (!configDir) return () => {};
  let stopped = false;
  let running = false;
  let initialTimer = null;
  let intervalTimer = null;

  let offset = 0;
  const projects = () => {
    const values = [defaultCwd, manager?.defaultCwd];
    for (const pane of manager?.listPanes?.() || []) {
      if (pane?.projectPath) values.push(pane.projectPath);
      if (pane?.cwd) values.push(pane.cwd);
    }
    const seen = new Set();
    const list = [];
    for (const value of values) {
      const key = projectKey(value);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push(value);
    }
    if (list.length <= 6) return list;
    offset %= list.length;
    const batch = list.concat(list).slice(offset, offset + 6);
    offset = (offset + 6) % list.length;
    return batch;
  };

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      for (const project of projects()) {
        if (stopped) break;
        try {
          await refreshSessionIndex(project, env, { configDir });
        } catch (error) {
          logger?.warn?.(`[agentsplit] session index refresh failed for ${project}: ${error?.message || error}`);
        }
      }
    } finally {
      running = false;
    }
  };

  const schedule = () => {
    if (stopped) return;
    intervalTimer = setInterval(() => { void tick(); }, Math.max(30000, Number(intervalMs) || 300000));
    intervalTimer.unref?.();
  };

  initialTimer = setTimeout(() => {
    initialTimer = null;
    void tick();
    schedule();
  }, Math.max(0, Number(initialDelayMs) || 0));
  initialTimer.unref?.();

  return () => {
    stopped = true;
    clearTimeout(initialTimer);
    clearInterval(intervalTimer);
    initialTimer = null;
    intervalTimer = null;
  };
}
