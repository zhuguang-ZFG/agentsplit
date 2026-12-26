import test from 'node:test';
import assert from 'node:assert/strict';
import {
  comparisonTarget,
  isAvailableAgent,
  matchesComparisonPane,
  matchesTarget,
} from '../public/src/comparison-target.js';

function pane(overrides = {}) {
  return {
    id: 'p1',
    running: true,
    remote: false,
    inputLocked: false,
    status: 'idle',
    stateChangedAt: 1,
    agent: { id: 'claude', name: 'Claude', source: 'process' },
    agentSession: null,
    createdAt: 1,
    restarts: 0,
    cwd: 'C:/repo',
    projectPath: 'C:/repo',
    ...overrides,
  };
}

test('isAvailableAgent accepts program-status done panes and rejects errors or pending claims', () => {
  const program = (state, overrides = {}) => pane({
    agent: { id: 'claude', name: 'Claude', source: 'program-status', via: 'osc7501' },
    programStatus: { state },
    ...overrides,
  });
  assert.equal(isAvailableAgent(program('idle')), true);
  assert.equal(isAvailableAgent(program('done')), true);
  assert.equal(isAvailableAgent(program('error')), false);
  assert.equal(isAvailableAgent(program('working')), false);
  assert.equal(isAvailableAgent(pane()), true);
  assert.equal(isAvailableAgent(pane({ delegatePending: true })), false);
  assert.equal(isAvailableAgent(pane({ delegatePending: false })), true);
  assert.equal(isAvailableAgent(pane({ inputLocked: true })), false);
  assert.equal(isAvailableAgent(pane({ agent: { id: 'claude', name: 'Claude', source: 'manual' } })), false);
});

test('matchesTarget ignores sessions discovered after a preview but still enforces previewed sessions', () => {
  const before = pane();
  const previewed = comparisonTarget(before);
  const after = pane({ agentSession: { id: 'sess-new', path: 'C:/repo/sess-new.jsonl' } });
  assert.equal(matchesTarget(after, previewed), true);
  assert.equal(matchesComparisonPane(after, previewed), true);

  const known = comparisonTarget(after);
  assert.equal(matchesTarget(after, known), true);
  assert.equal(matchesTarget(pane({ agentSession: { id: 'sess-other', path: 'C:/repo/sess-other.jsonl' } }), known), false);
  assert.equal(matchesTarget(pane({ agentSession: null }), known), false);
  assert.equal(matchesTarget(pane({ restarts: 1 }), known), false);
  assert.equal(matchesTarget(pane({ cwd: 'C:/other' }), known), false);
});
