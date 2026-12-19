import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentVersionService } from '../src/agent-versions.js';

test('self update checks parse non-zero exit output', async () => {
  const runtime = {
    publicAdapters: [{ id: 'omp', name: 'OMP', glyph: 'O', color: '#fff', command: 'omp', installed: true, path: '/mock/omp' }],
    catalog: { byId: new Map([['omp', { id: 'omp', name: 'OMP', update: { kind: 'self', checkArgs: ['update', '--check'] } }]]) },
  };
  const run = async (_command, args) => {
    if (args[0] === '--version') return { stdout: 'omp/1.0.0', stderr: '' };
    const error = new Error('exit 1');
    error.stdout = 'Current version: 1.0.0\nNew version available: 1.1.0';
    error.stderr = '';
    throw error;
  };
  const result = await createAgentVersionService({ runtime, run, configDir: null }).checkUpdates({ refresh: true });
  const agent = result.agents[0];
  assert.equal(agent.update.latestVersion, '1.1.0');
  assert.equal(agent.update.updateAvailable, true);
  assert.equal(agent.update.error, null);
});
