import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForSpawnedAgentReady } from '../src/agent-pane-readiness.js';

test('waitForSpawnedAgentReady bounds screen/state requests by the configured waitLimit', { timeout: 3000 }, async () => {
  const readyPane = {
    id: 'p9', running: true, status: 'idle', statusSource: 'manifest',
    agent: { id: 'codex', source: 'process' }, idleAgent: true,
  };
  const calls = [];
  const api = async (method, pathname, options = {}) => {
    calls.push({ pathname, timeoutMs: options.timeoutMs });
    const hasBudget = Number(options.timeoutMs) > 0;
    if (pathname === '/api/panes/p9/screen') {
      if (!hasBudget) return new Promise(() => {}); // unbounded request would hang the wait
      return new Promise((_, reject) => setTimeout(() => reject(new Error('aborted')), Math.min(options.timeoutMs, 40)));
    }
    if (pathname === '/api/state') {
      if (!hasBudget) return new Promise(() => {});
      return { panes: [readyPane] };
    }
    throw new Error(`unexpected ${pathname}`);
  };
  const watcher = { initial: async () => readyPane, next: async () => ({ pane: readyPane }) };
  const started = Date.now();
  const result = await waitForSpawnedAgentReady({ api, paneId: 'p9', watcher, waitLimit: 160, pollMs: 40 });
  assert.equal(result.ready, false);
  assert.equal(result.waitOutcome, 'timeout');
  assert.ok(Date.now() - started < 1500, 'wait must settle near waitLimit');
  const screenCalls = calls.filter((call) => call.pathname === '/api/panes/p9/screen');
  assert.ok(screenCalls.length >= 1);
  assert.ok(screenCalls.every((call) => call.timeoutMs > 0 && call.timeoutMs <= 160));
});
