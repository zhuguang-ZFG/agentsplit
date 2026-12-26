import { isAvailableAgent } from '../public/src/comparison-target.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait for a newly spawned agent pane to be idle with its TUI actually painted.
 * Several TUIs report OSC 7501 idle before their prompt input is ready; sending
 * too early makes the prompt disappear during startup. Requiring two consecutive
 * polls with non-empty screen text avoids that startup race.
 */
export async function waitForSpawnedAgentReady({ api, paneId, watcher, waitLimit, pollMs, signal }) {
  const started = Date.now();
  const remaining = () => Math.max(0, waitLimit - (Date.now() - started));
  const bounded = (ms) => Math.max(25, Math.min(30000, Math.ceil(ms)));
  const cancelled = (error) => signal?.aborted || error?.code === 'CANCELLED';
  let current = null;
  try {
    current = await watcher.initial(bounded(remaining()));
  } catch (error) {
    if (cancelled(error)) throw error;
    return { ready: false, waitOutcome: 'timeout', current: null, elapsedMs: Date.now() - started };
  }
  let screenReadyPolls = 0;
  let waitOutcome = 'timeout';
  for (;;) {
    if (!current) { waitOutcome = 'closed'; break; }
    if (!current.running) { waitOutcome = 'stopped'; break; }
    if (current.status === 'blocked') { waitOutcome = 'attention'; break; }
    if (current.statusSource === 'program-status' && current.programStatus?.state === 'error') { waitOutcome = 'attention'; break; }
    if (isAvailableAgent(current)) {
      let hasScreen = false;
      const screenBudget = remaining();
      if (screenBudget > 0) {
        try {
          const screen = await api('GET', `/api/panes/${encodeURIComponent(paneId)}/screen`, {
            query: { lines: 80 }, timeoutMs: bounded(screenBudget),
          });
          hasScreen = Boolean(String(screen?.text || '').trim());
        } catch {
          hasScreen = false;
        }
      }
      screenReadyPolls = hasScreen ? screenReadyPolls + 1 : 0;
      if (screenReadyPolls >= 2) {
        return { ready: true, waitOutcome: 'ready', current, elapsedMs: Date.now() - started };
      }
      const left = remaining();
      if (left <= 0) { waitOutcome = 'timeout'; break; }
      await sleep(Math.min(Math.max(100, Number(pollMs) || 500), left));
      if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { code: 'CANCELLED' });
      if (remaining() <= 0) { waitOutcome = 'timeout'; break; }
      try {
        const state = await api('GET', '/api/state', { timeoutMs: bounded(remaining()) });
        current = (state.panes || []).find((pane) => pane.id === paneId) || null;
      } catch (error) {
        if (cancelled(error)) throw error;
        waitOutcome = 'timeout';
        break;
      }
      continue;
    }
    screenReadyPolls = 0;
    if (remaining() <= 0) { waitOutcome = 'timeout'; break; }
    try {
      const step = await watcher.next(Math.max(1, remaining()), signal);
      current = step.pane;
    } catch (error) {
      if (cancelled(error)) throw error;
      waitOutcome = 'timeout';
      break;
    }
  }
  return { ready: false, waitOutcome, current, elapsedMs: Date.now() - started };
}
