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
  let current = await watcher.initial();
  let screenReadyPolls = 0;
  let waitOutcome = 'timeout';
  for (;;) {
    if (!current) { waitOutcome = 'closed'; break; }
    if (!current.running) { waitOutcome = 'stopped'; break; }
    if (current.status === 'blocked') { waitOutcome = 'attention'; break; }
    if (current.statusSource === 'program-status' && current.programStatus?.state === 'error') { waitOutcome = 'attention'; break; }
    if (isAvailableAgent(current)) {
      let hasScreen = false;
      try {
        const screen = await api('GET', `/api/panes/${encodeURIComponent(paneId)}/screen`, { query: { lines: 80 } });
        hasScreen = Boolean(String(screen?.text || '').trim());
      } catch {
        hasScreen = false;
      }
      screenReadyPolls = hasScreen ? screenReadyPolls + 1 : 0;
      if (screenReadyPolls >= 2) {
        return { ready: true, waitOutcome: 'ready', current, elapsedMs: Date.now() - started };
      }
      const remaining = waitLimit - (Date.now() - started);
      if (remaining <= 0) { waitOutcome = 'timeout'; break; }
      await sleep(Math.min(Math.max(100, Number(pollMs) || 500), remaining));
      if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { code: 'CANCELLED' });
      const state = await api('GET', '/api/state');
      current = (state.panes || []).find((pane) => pane.id === paneId) || null;
      continue;
    }
    screenReadyPolls = 0;
    const elapsed = Date.now() - started;
    if (elapsed >= waitLimit) { waitOutcome = 'timeout'; break; }
    const step = await watcher.next(waitLimit - elapsed, signal);
    current = step.pane;
  }
  return { ready: false, waitOutcome, current, elapsedMs: Date.now() - started };
}
