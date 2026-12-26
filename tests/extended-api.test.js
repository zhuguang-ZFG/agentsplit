import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { createMcpServer, callTool, MCP_TOOLS } from '../src/agent-mcp.js';

function req(baseUrl, pathname, { method = 'GET', body, token = 'full-token', client = '' } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (client) headers['X-AgentSplit-Client'] = client;
  return fetch(`${baseUrl}${pathname}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
    .then(async (response) => ({ status: response.status, data: await response.json().catch(() => ({})) }));
}

test('extended HTTP routes enforce scopes, expose goals/memory/patch/verify and protect decision answers', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ext-api-'));
  const configDir = path.join(root, 'config');
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.txt'), 'one\ntwo\n');
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1', port: 0, initialPane: false, processScan: false,
      configDir, token: 'full-token', readToken: 'read-token',
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
      autonomyIntervalMs: 600000,
    });
    const baseUrl = handle.baseUrl;

    // Read-only token cannot write memory.
    const denied = await req(baseUrl, '/api/memory', { method: 'POST', token: 'read-token', body: { projectPath: project, text: '用 npm test 跑测试' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'INSUFFICIENT_SCOPE');

    const saved = await req(baseUrl, '/api/memory', { method: 'POST', body: { projectPath: project, kind: 'command', text: '用 npm test 跑测试' } });
    assert.equal(saved.status, 200);
    const recalled = await req(baseUrl, `/api/memory?q=${encodeURIComponent('npm test')}&projectPath=${encodeURIComponent(project)}`);
    assert.equal(recalled.data.entries.length, 1);

    // Apply patch and verify over HTTP.
    const patched = await req(baseUrl, '/api/apply-patch', { method: 'POST', body: { path: project, diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n' } });
    assert.equal(patched.status, 200);
    assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'one\nthree\n');

    const verified = await req(baseUrl, '/api/verify', { method: 'POST', body: { path: project, commands: ['node -e "process.exit(0)"'] } });
    assert.equal(verified.status, 200);
    assert.equal(verified.data.ok, true);

    // Full goal lifecycle; steps created on real task board on approval.
    const goal = await req(baseUrl, '/api/goals', { method: 'POST', body: { title: '集成目标', projectPath: project } });
    assert.equal(goal.status, 200);
    const goalId = goal.data.id;
    const plan = await req(baseUrl, `/api/goals/${goalId}/plan`, {
      method: 'POST',
      body: { plan: { steps: [{ id: 's1', title: '步骤一', acceptance: { commands: ['node --version'] } }] } },
    });
    assert.equal(plan.status, 200);
    const approved = await req(baseUrl, `/api/goals/${goalId}/plan/approve`, { method: 'POST', body: {} });
    assert.equal(approved.status, 200);
    const tasks = await req(baseUrl, '/api/tasks');
    assert.equal(tasks.data.tasks.length, 1);

    const started = await req(baseUrl, `/api/goals/${goalId}/runs`, { method: 'POST', body: {} });
    assert.equal(started.status, 200);
    assert.equal(started.data.status, 'running');

    const escalated = await req(baseUrl, `/api/runs/${started.data.id}/escalate`, { method: 'POST', body: { question: '选方案 A 还是 B？' } });
    assert.equal(escalated.data.status, 'blocked');
    const decisions = await req(baseUrl, '/api/decisions?status=open');
    assert.equal(decisions.data.decisions.length, 1);
    const decisionId = decisions.data.decisions[0].id;

    // Agents (MCP header) must not answer decisions themselves.
    const mcpAnswer = await req(baseUrl, `/api/decisions/${decisionId}/answer`, { method: 'POST', client: 'mcp', body: { optionId: 'retry' } });
    assert.equal(mcpAnswer.status, 403);

    const uiAnswer = await req(baseUrl, `/api/decisions/${decisionId}/answer`, { method: 'POST', client: 'ui', body: { optionId: 'cancel' } });
    assert.equal(uiAnswer.status, 200);
    assert.equal(uiAnswer.data.status, 'answered');

    // Replan endpoint is routed to the orchestrator; a cancelled run is rejected before any LLM call.
    const replanCancelled = await req(baseUrl, `/api/runs/${started.data.id}/replan`, { method: 'POST', body: { reason: '重试', mode: 'propose' } });
    assert.equal(replanCancelled.status, 409);
    assert.equal(replanCancelled.data.code, 'RUN_CONFLICT');

    // Repository map route summarizes the project within a character budget.
    const repoMap = await req(baseUrl, `/api/repo-map?path=${encodeURIComponent(project)}&maxChars=800`);
    assert.equal(repoMap.status, 200);
    assert.ok(repoMap.data.summary.length > 0 && repoMap.data.summary.length <= 800);
    assert.ok(repoMap.data.fileCount >= 1);
  } finally {
    if (handle) await handle.close();
  }
});

test('MCP server filters tools by profile and enforces tool calls at call time', async () => {
  const coreEnv = { ...process.env, AGENTSPLIT_MCP_PROFILE: 'core' };
  const server = createMcpServer({ env: coreEnv, configDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mcp-prof-')) });
  const list = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('verify') && names.includes('remember') && names.includes('apply_patch') && names.includes('repo_map'));
  assert.ok(!names.includes('create_goal') && !names.includes('list_tasks') && !names.includes('replan_run'));

  const denied = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_goal', arguments: { title: 'x', projectPath: os.tmpdir() } } });
  assert.equal(denied.result.isError, true);
  assert.equal(JSON.parse(denied.result.content[0].text).code, 'TOOL_NOT_IN_PROFILE');

  const fullEnv = { ...process.env, AGENTSPLIT_MCP_PROFILE: 'full' };
  const fullServer = createMcpServer({ env: fullEnv, configDir: os.tmpdir() });
  const fullList = await fullServer.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.ok(fullList.result.tools.length > MCP_TOOLS.length - 10);
  assert.ok(fullList.result.tools.some((tool) => tool.name === 'plan_goal'));
  assert.ok(fullList.result.tools.some((tool) => tool.name === 'repo_map'));
  assert.ok(fullList.result.tools.some((tool) => tool.name === 'replan_run'));

  // callTool also rejects disallowed tools even when invoked directly.
  await assert.rejects(
    callTool('create_goal', { title: 'x', projectPath: os.tmpdir() }, { env: coreEnv }),
    (err) => err.code === 'TOOL_NOT_IN_PROFILE',
  );
});
