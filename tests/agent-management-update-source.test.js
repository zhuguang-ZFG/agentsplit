import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentManagementService } from '../src/agent-management.js';

function managementFor({ id = 'claude', sourcePath = '/home/user/.local/bin/claude' } = {}) {
  const adapter = { id, name: id, command: id, update: { kind: 'npm', package: '@example/agent' } };
  const runtime = {
    configDir: '.',
    catalog: { adapters: [adapter], byId: new Map([[id, adapter]]) },
    publicAdapters: [{ id, name: id, command: id, installed: true, path: sourcePath }],
  };
  const calls = [];
  const service = createAgentManagementService({
    runtime,
    platform: 'linux',
    env: { PATH: '' },
    run: async (command, args) => { calls.push({ command, args }); return { stdout: '', stderr: '' }; },
    configDir: '.',
  });
  return { service, calls };
}

test('npm-managed Agent actions are hidden for vendor installs and do not mutate another installation', async () => {
  const { service, calls } = managementFor();
  const [agent] = service.listManagedAgents();
  assert.equal(agent.source, 'vendor');
  assert.equal(agent.capabilities.update, false);
  assert.equal(agent.capabilities.uninstall, false);
  await assert.rejects(service.runAgentAction({ agentId: 'claude', action: 'update' }), (err) => err.code === 'ACTION_UNSUPPORTED');
  await assert.rejects(service.runAgentAction({ agentId: 'claude', action: 'uninstall' }), (err) => err.code === 'ACTION_UNSUPPORTED');
  assert.deepEqual(calls, []);
});

test('non-npm installs retain their own supported update and uninstall commands', () => {
  const { service } = managementFor({ id: 'opencode', sourcePath: '/home/user/.local/bin/opencode' });
  const [agent] = service.listManagedAgents();
  assert.equal(agent.capabilities.update, true);
  assert.equal(agent.capabilities.uninstall, true);
  assert.equal(agent.canUpdateBySelf, true);
});
