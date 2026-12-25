import test from 'node:test';
import assert from 'node:assert/strict';
import { MCP_TOOLS } from '../src/agent-mcp.js';

const tools = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

function recorder() {
  const calls = [];
  const api = async (method, pathname, options = {}) => {
    calls.push({ method, pathname, query: options.query, body: options.body });
    return { ok: true };
  };
  return { calls, api };
}

test('comparison_archive, agent catalog and resources MCP tools map to their REST endpoints', async () => {
  const { calls, api } = recorder();
  const comparison = tools.get('comparison_archive');
  const delegation = tools.get('delegation_history');
  const catalog = tools.get('agent_catalog');
  const resources = tools.get('agent_resources');
  assert.ok(comparison && delegation && catalog && resources);

  await comparison.handler({ projectPath: '/repo', limit: 5 }, { api });
  await comparison.handler({ projectPath: '/repo', action: 'clear' }, { api });
  await assert.rejects(comparison.handler({ projectPath: '/repo', action: 'save' }, { api }), /action 必须是 list 或 clear/);
  await delegation.handler({ projectPath: '/repo', limit: 10 }, { api });
  await delegation.handler({ projectPath: '/repo', action: 'clear' }, { api });
  await catalog.handler({}, { api });
  await resources.handler({ agentId: 'claude' }, { api });
  await assert.rejects(resources.handler({}, { api }), /agentId 必须是非空字符串/);

  assert.deepEqual(calls, [
    { method: 'GET', pathname: '/api/agent-comparison/archive', query: { projectPath: '/repo', limit: 5 }, body: undefined },
    { method: 'DELETE', pathname: '/api/agent-comparison/archive', query: { projectPath: '/repo' }, body: undefined },
    { method: 'GET', pathname: '/api/delegation-archive', query: { projectPath: '/repo', limit: 10 }, body: undefined },
    { method: 'DELETE', pathname: '/api/delegation-archive', query: { projectPath: '/repo' }, body: undefined },
    { method: 'GET', pathname: '/api/agents/catalog', query: undefined, body: undefined },
    { method: 'GET', pathname: '/api/agents/resources', query: { agentId: 'claude' }, body: undefined },
  ]);
});

test('worktree_prune and webhook_outbox MCP tools validate arguments and map actions', async () => {
  const { calls, api } = recorder();
  const prune = tools.get('worktree_prune');
  const outbox = tools.get('webhook_outbox');
  assert.ok(prune && outbox);

  await prune.handler({ path: '/repo' }, { api });
  await prune.handler({ path: '/repo', dryRun: true }, { api });
  await outbox.handler({}, { api });
  await outbox.handler({ action: 'drain' }, { api });
  await outbox.handler({ action: 'retry', id: 'whk_1' }, { api });
  await outbox.handler({ action: 'purge-dead' }, { api });
  await assert.rejects(outbox.handler({ action: 'retry' }, { api }), /id 必须是非空字符串/);
  await assert.rejects(outbox.handler({ action: 'send' }, { api }), /action 必须是 list/);

  assert.deepEqual(calls, [
    { method: 'POST', pathname: '/api/git/worktrees/prune', query: undefined, body: { path: '/repo', dryRun: false } },
    { method: 'POST', pathname: '/api/git/worktrees/prune', query: undefined, body: { path: '/repo', dryRun: true } },
    { method: 'GET', pathname: '/api/webhook/outbox', query: undefined, body: undefined },
    { method: 'POST', pathname: '/api/webhook/outbox', query: undefined, body: { action: 'drain' } },
    { method: 'POST', pathname: '/api/webhook/outbox', query: undefined, body: { action: 'retry', id: 'whk_1' } },
    { method: 'POST', pathname: '/api/webhook/outbox', query: undefined, body: { action: 'purge-dead' } },
  ]);
});

test('spawn_pane forwards remote targets and remote_workspaces maps save/remove/open', async () => {
  const calls = [];
  const api = async (method, pathname, options = {}) => {
    calls.push({ method, pathname, query: options.query, body: options.body });
    if (pathname === '/api/remote-workspaces' && method === 'GET') {
      return { workspaces: [{ id: 'rw_1', name: 'Backend', remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' } }] };
    }
    if (pathname === '/api/panes' && method === 'POST') return { pane: { id: 'p9', remote: options.body.remote } };
    return { ok: true };
  };
  const spawn = tools.get('spawn_pane');
  const workspaces = tools.get('remote_workspaces');
  assert.ok(spawn && workspaces);

  await spawn.handler({ adapterId: 'shell', remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' } }, { api });
  await workspaces.handler({ action: 'save', name: 'Backend', remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' } }, { api });
  await workspaces.handler({ action: 'list' }, { api });
  await workspaces.handler({ action: 'open', id: 'rw_1', projectPath: '/repo' }, { api });
  await workspaces.handler({ action: 'remove', id: 'rw_1' }, { api });
  await assert.rejects(workspaces.handler({ action: 'open', id: 'rw_missing' }, { api }), /远程工作区不存在/);

  assert.deepEqual(calls[0], {
    method: 'POST',
    pathname: '/api/panes',
    query: undefined,
    body: { adapterId: 'shell', remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' } },
  });
  assert.equal(calls[1].pathname, '/api/remote-workspaces');
  assert.equal(calls[1].body.name, 'Backend');
  assert.deepEqual(calls[3], {
    method: 'GET',
    pathname: '/api/remote-workspaces',
    query: undefined,
    body: undefined,
  });
  assert.deepEqual(calls[4], {
    method: 'POST',
    pathname: '/api/panes',
    query: undefined,
    body: {
      adapterId: 'shell',
      title: 'Backend',
      remote: { kind: 'ssh', host: 'example.com', cwd: '/srv/app' },
      projectPath: '/repo',
      cwd: '/repo',
    },
  });
  assert.deepEqual(calls[5], {
    method: 'DELETE',
    pathname: '/api/remote-workspaces',
    query: { id: 'rw_1' },
    body: undefined,
  });
});

test('project_budget MCP tool maps get, check, set and clear actions', async () => {
  const { calls, api } = recorder();
  const tool = tools.get('project_budget');
  assert.ok(tool);
  await tool.handler({ path: '/repo' }, { api });
  await tool.handler({ path: '/repo', action: 'check' }, { api });
  await tool.handler({ path: '/repo', action: 'set', dayLimitUsd: 5, monthLimitUsd: 20 }, { api });
  await tool.handler({ path: '/repo', action: 'set', dayLimitUsd: 0 }, { api });
  await tool.handler({ path: '/repo', action: 'clear' }, { api });
  await assert.rejects(tool.handler({ path: '/repo', action: 'set', dayLimitUsd: -1 }, { api }), /dayLimitUsd/);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.pathname}`), [
    'GET /api/project-budgets',
    'GET /api/project-budgets/check',
    'PUT /api/project-budgets',
    'PUT /api/project-budgets',
    'DELETE /api/project-budgets',
  ]);
  assert.deepEqual(calls[2].body, { projectPath: '/repo', dayLimitUsd: 5, monthLimitUsd: 20 });
  assert.deepEqual(calls[3].body, { projectPath: '/repo', dayLimitUsd: 0, monthLimitUsd: null });
});

test('list_panes exposes OSC 7501 child records from pane state', async () => {
  const { api } = recorder();
  const tool = tools.get('list_panes');
  assert.ok(tool);
  const result = await tool.handler({}, {
    server: {
      state: {
        version: 'test',
        platform: 'test',
        panes: [{
          id: 'p1',
          running: true,
          inputLocked: false,
          programStatus: { state: 'working', app: 'claude', kind: null, progress: 10, title: null, message: null },
          programStatusChildren: [{ id: 'child', state: 'blocked', app: 'claude', kind: 'permission', progress: null, title: null, message: 'Approve?' }],
        }],
      },
    },
    api,
  });
  assert.deepEqual(result.panes[0].programStatusChildren, [{
    id: 'child', state: 'blocked', app: 'claude', kind: 'permission', progress: null, title: null, message: 'Approve?',
  }]);
});
