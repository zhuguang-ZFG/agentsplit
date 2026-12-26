import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  budgetExceededMessage,
  checkProjectBudget,
  evaluateBudgetStatus,
  handleProjectBudgets,
  saveProjectBudget,
} from '../src/project-budgets.js';
import { handleTaskBoard } from '../src/task-board.js';
import { handleAgentComparison } from '../src/agent-comparison.js';

function makeBase() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-budgets-')));
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const configDir = path.join(base, 'config');
  const piDir = path.join(base, 'pi');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(piDir, 'sessions'), { recursive: true });
  return { base, home, project, configDir, piDir, env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: piDir } };
}

function dayOf(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function writePiCost(piDir, project, costUsd) {
  const at = new Date().toISOString();
  const file = path.join(piDir, 'sessions', 'budget-session.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ cwd: project }),
    JSON.stringify({
      type: 'message',
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'budget-test-model',
        timestamp: at,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: costUsd, totalFromProvider: true },
        },
      },
    }),
  ].join('\n') + '\n');
}

function makeHandler(base, env) {
  return async function request(requestPath, method = 'GET', body) {
    const url = new URL(`http://localhost${requestPath}`);
    let response;
    const handled = await handleProjectBudgets({
      pathname: url.pathname,
      method,
      url,
      req: {},
      res: {},
      env,
      configDir: path.join(base, 'config'),
      readJsonBody: async () => body,
      sendJson: (_res, status, data) => { response = { status, data }; },
      log: { warn() {} },
    });
    assert.equal(handled, true);
    assert.ok(response);
    return response;
  };
}

function pane(project, overrides = {}) {
  return {
    id: 'p1',
    createdAt: 1,
    restarts: 0,
    pid: 123,
    title: 'Claude',
    cwd: project,
    projectPath: project,
    agent: { id: 'claude', name: 'Claude', source: 'process', via: 'process', process: { pid: 123 } },
    status: 'idle',
    statusSource: 'process',
    statusMessage: null,
    programStatus: null,
    running: true,
    exitCode: null,
    inputLocked: false,
    remote: null,
    agentSession: null,
    stateChangedAt: 1,
    ...overrides,
  };
}

function taskRequest(configDir, manager, env) {
  return async function request(requestPath, method = 'GET', body) {
    const url = new URL(`http://localhost${requestPath}`);
    let response;
    const handled = await handleTaskBoard({
      pathname: url.pathname,
      method,
      url,
      req: {},
      res: {},
      configDir,
      manager,
      env,
      readJsonBody: async () => body,
      sendJson: (_res, status, data) => { response = { status, data }; },
      run: async () => '',
    });
    assert.equal(handled, true);
    return response;
  };
}

test('evaluateBudgetStatus reports warning at 80% and exceeded at 100%', () => {
  const usage = {
    today: '2026-02-03',
    rows: [
      { day: '2026-02-03', reportedUsd: 3, estimatedUsd: 1 },
      { day: '2026-02-02', reportedUsd: 4, estimatedUsd: 0 },
      { day: '2026-01-20', reportedUsd: 10, estimatedUsd: 0 },
    ],
  };
  const warning = evaluateBudgetStatus({ dayLimitUsd: 5, monthLimitUsd: 100 }, usage);
  assert.equal(warning.enabled, true);
  assert.equal(warning.exceeded, false);
  assert.equal(warning.warning, true);
  assert.equal(warning.level, 80);
  assert.equal(warning.periods[0].spent, 4);
  assert.equal(warning.periods[1].spent, 8);

  const over = evaluateBudgetStatus({ dayLimitUsd: 4, monthLimitUsd: 8 }, usage);
  assert.equal(over.exceeded, true);
  assert.equal(over.level, 100);
  assert.match(budgetExceededMessage(over), /工程预算已达上限/);
  assert.equal(evaluateBudgetStatus({ dayLimitUsd: null, monthLimitUsd: null }, usage).enabled, false);
});

test('server budget API saves, migrates, checks usage and clears budgets', async () => {
  const { base, project, configDir, piDir, env } = makeBase();
  try {
    writePiCost(piDir, project, 5.5);
    const request = makeHandler(base, env);
    const initial = await request(`/api/project-budgets/check?path=${encodeURIComponent(project)}`);
    assert.equal(initial.status, 200);
    assert.equal(initial.data.enabled, false);
    assert.equal(initial.data.exceeded, false);

    const saved = await request('/api/project-budgets', 'PUT', { projectPath: project, dayLimitUsd: 5, monthLimitUsd: 20 });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.budget.dayLimitUsd, 5);
    assert.equal(saved.data.budget.monthLimitUsd, 20);
    assert.equal(fs.statSync(path.join(configDir, 'project-budgets.json')).isFile(), true);

    const checked = await request(`/api/project-budgets/check?path=${encodeURIComponent(project)}`);
    assert.equal(checked.data.enabled, true);
    assert.equal(checked.data.exceeded, true);
    assert.equal(checked.data.periods[0].spent, 5.5);
    assert.equal(checked.data.periods[0].label, '今日');
    assert.equal(checked.data.periods[1].exceeded, false);

    const status = await checkProjectBudget({ configDir, projectPath: project, env });
    assert.equal(status.exceeded, true);
    assert.equal(status.today, dayOf(Date.now()));

    const relaxed = await saveProjectBudget({ configDir, projectPath: project, dayLimitUsd: 10, monthLimitUsd: null });
    assert.equal(relaxed.budget.dayLimitUsd, 10);
    assert.equal(relaxed.budget.monthLimitUsd, null);
    const afterRelax = await checkProjectBudget({ configDir, projectPath: project, env });
    assert.equal(afterRelax.exceeded, false);
    assert.equal(afterRelax.warning, false);

    const cleared = await request(`/api/project-budgets?path=${encodeURIComponent(project)}`, 'DELETE');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.cleared, true);
    const bad = await request('/api/project-budgets', 'PUT', { projectPath: project, dayLimitUsd: -1 });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.code, 'INVALID_BUDGET');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('task dispatch preview reports budget and assign blocks unless overrideBudget is given', async () => {
  const { base, project, configDir, piDir, env } = makeBase();
  try {
    writePiCost(piDir, project, 5.5);
    await saveProjectBudget({ configDir, projectPath: project, dayLimitUsd: 5, monthLimitUsd: null });
    const p = pane(project);
    const manager = {
      listPanes: () => [p],
      getMeta: (id) => (id === p.id ? p : null),
      write: () => true,
    };
    const request = taskRequest(configDir, manager, env);
    const created = await request('/api/tasks', 'POST', { title: 'Budget task', projectPath: project });
    assert.equal(created.status, 201);
    const taskId = created.data.task.id;
    let revision = created.data.revision;

    const preview = await request('/api/tasks/dispatch', 'POST', { action: 'preview', revision, items: [{ id: taskId }] });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.plan.length, 1);
    assert.equal(preview.data.budget.exceeded, true);
    assert.equal(preview.data.budget.projects[0].periods[0].spent, 5.5);

    const blocked = await request('/api/tasks/dispatch', 'POST', { action: 'assign', revision, items: [preview.data.plan[0]] });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'BUDGET_EXCEEDED');

    const stillTodo = await request('/api/tasks');
    assert.equal(stillTodo.data.revision, revision);
    assert.equal(stillTodo.data.tasks[0].status, 'todo');

    const forbidden = await request('/api/tasks/dispatch', 'POST', {
      action: 'assign', revision, items: [preview.data.plan[0]], overrideBudget: true,
    });
    assert.equal(forbidden.status, 409);
    assert.equal(forbidden.data.code, 'BUDGET_OVERRIDE_FORBIDDEN');
    assert.equal((await request('/api/tasks')).data.tasks[0].status, 'todo');

    const overrideEnv = { ...env, AGENTSPLIT_ALLOW_BUDGET_OVERRIDE: '1' };
    const overrideRequest = taskRequest(configDir, manager, overrideEnv);
    const overridden = await overrideRequest('/api/tasks/dispatch', 'POST', {
      action: 'assign', revision, items: [preview.data.plan[0]], overrideBudget: true,
    });
    assert.equal(overridden.status, 200);
    assert.equal(overridden.data.deliveries[taskId], 'assigned');
    assert.equal((await request('/api/tasks')).data.tasks[0].status, 'in_progress');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('parallel comparison blocks over-budget projects and honors explicit override', async () => {
  const { base, project, configDir, piDir, env } = makeBase();
  try {
    writePiCost(piDir, project, 5.5);
    await saveProjectBudget({ configDir, projectPath: project, dayLimitUsd: 5, monthLimitUsd: null });
    const p1 = pane(project, { id: 'p1', createdAt: 1, stateChangedAt: 1 });
    const p2 = pane(project, { id: 'p2', createdAt: 2, stateChangedAt: 2 });
    const panes = new Map([[p1.id, p1], [p2.id, p2]]);
    let writes = 0;
    const manager = {
      getMeta: (id) => panes.get(id) || null,
      write: () => { writes += 1; return true; },
    };
    async function request(body, requestEnv = env) {
      const url = new URL('http://localhost/api/agent-comparison');
      let response;
      const handled = await handleAgentComparison({
        pathname: '/api/agent-comparison', method: 'POST', url, req: {}, res: {}, configDir, env: requestEnv, manager,
        readJsonBody: async () => body,
        sendJson: (_res, status, data) => { response = { status, data }; },
        log: { warn() {} },
      });
      assert.equal(handled, true);
      return response;
    }
    const payload = {
      projectPath: project,
      prompt: 'same task',
      targets: [{
        id: 'p1', createdAt: 1, restarts: 0, agentId: 'claude', source: 'process', pid: 123,
        sessionId: null, sessionPath: null, cwd: project, projectPath: project,
      }, {
        id: 'p2', createdAt: 2, restarts: 0, agentId: 'claude', source: 'process', pid: 123,
        sessionId: null, sessionPath: null, cwd: project, projectPath: project,
      }],
    };
    const blocked = await request(payload);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'BUDGET_EXCEEDED');
    assert.equal(writes, 0);

    const forbidden = await request({ ...payload, overrideBudget: true });
    assert.equal(forbidden.status, 409);
    assert.equal(forbidden.data.code, 'BUDGET_OVERRIDE_FORBIDDEN');
    assert.equal(writes, 0);

    const allowed = await request({ ...payload, overrideBudget: true }, { ...env, AGENTSPLIT_ALLOW_BUDGET_OVERRIDE: '1' });
    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.data.sent, ['p1', 'p2']);
    assert.equal(allowed.data.budget.exceeded, true);
    assert.equal(writes, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
