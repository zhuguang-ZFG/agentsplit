import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentManagementService } from '../src/agent-management.js';

function setup({ failRestore = false, initialEntry = null } = {}) {
  const adapter = { id: 'codex', name: 'Codex', command: 'codex' };
  let entry = initialEntry || {
    name: 'existing',
    enabled: true,
    transport: { type: 'stdio', command: 'old-server', args: ['--keep'], env: { TOKEN: 'old-secret' } },
  };
  const calls = [];
  const service = createAgentManagementService({
    runtime: {
      catalog: { adapters: [adapter], byId: new Map([['codex', adapter]]) },
      publicAdapters: [{ id: 'codex', installed: true, path: 'codex' }],
    },
    env: { PATH: '', HOME: '/isolated', USERPROFILE: '/isolated' },
    run: async (_command, args) => {
      calls.push(args);
      if (args[1] === 'list') return { stdout: JSON.stringify(entry ? [entry] : []), stderr: '', code: 0 };
      if (args[1] === 'remove') {
        entry = null;
        return { stdout: 'removed', stderr: '', code: 0 };
      }
      if (args[1] === 'add' && args.includes('new-server')) throw new Error('simulated replacement failure');
      if (args[1] === 'add' && failRestore) throw new Error('simulated restore failure');
      if (args[1] === 'add') {
        const separator = args.indexOf('--');
        entry = {
          name: args[2],
          enabled: true,
          transport: {
            type: 'stdio',
            command: args[separator + 1],
            args: args.slice(separator + 2),
            env: Object.fromEntries(args.slice(3, separator).flatMap((arg, index, all) => arg === '--env' ? [all[index + 1].split('=')] : [])),
          },
        };
        return { stdout: 'added', stderr: '', code: 0 };
      }
      throw new Error('unexpected command');
    },
  });
  return { service, calls, getEntry: () => entry };
}

const replacement = {
  agentId: 'codex',
  kind: 'mcp',
  action: 'save',
  name: 'existing',
  transport: 'stdio',
  command: 'new-server',
  args: [],
};

test('failed Codex MCP replacement restores the complete previous stdio entry', async () => {
  const ctx = setup();
  await assert.rejects(ctx.service.runResourceAction(replacement), (error) => error.code === 'COMMAND_FAILED');
  assert.deepEqual(ctx.getEntry(), {
    name: 'existing',
    enabled: true,
    transport: { type: 'stdio', command: 'old-server', args: ['--keep'], env: { TOKEN: 'old-secret' } },
  });
  assert.deepEqual(ctx.calls.map((args) => args[1]), ['list', 'remove', 'add', 'add']);
  assert.deepEqual(ctx.calls[3], ['mcp', 'add', 'existing', '--env', 'TOKEN=old-secret', '--', 'old-server', '--keep']);
});

test('Codex MCP replacement reports when rollback also fails', async () => {
  const ctx = setup({ failRestore: true });
  await assert.rejects(ctx.service.runResourceAction(replacement), (error) => error.code === 'MCP_RESTORE_FAILED');
  assert.equal(ctx.getEntry(), null);
});

test('Codex MCP updates refuse to mutate entries with settings the CLI add path cannot preserve', async () => {
  const original = {
    name: 'existing',
    enabled: true,
    startup_timeout_sec: 45,
    transport: { type: 'stdio', command: 'old-server', args: [], env: {} },
  };
  const ctx = setup({ initialEntry: original });
  await assert.rejects(ctx.service.runResourceAction(replacement), (error) => error.code === 'MCP_ADVANCED_UPDATE_UNSUPPORTED');
  assert.deepEqual(ctx.getEntry(), original);
  assert.deepEqual(ctx.calls.map((args) => args[1]), ['list']);
});
