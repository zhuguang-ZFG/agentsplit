import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleTaskBoard } from '../src/task-board.js';
import { recallMemory, rememberMemory } from '../src/capabilities/memory-store.js';
import * as inbox from '../src/features/inbox-rules.js';
import { routes as rootGroupRoutes } from '../src/features/root-groups.js';
import { routes as teamSyncRoutes } from '../src/features/team-sync.js';
import {
  modelPolicyFile,
  readModelPolicy,
  readModelPolicySync,
  updateModelPolicy,
} from '../src/agents/model-policy.js';
import { createOrchestrator } from '../src/autonomy/orchestrator.js';

function tempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const isStoreCorrupt = (error) => error?.code === 'STORE_CORRUPT';

function route(routes, method, routePath) {
  const found = routes.find((item) => item.method === method && item.path === routePath);
  assert.ok(found, `missing route ${method} ${routePath}`);
  return found;
}

async function expectTopShapeRejected(file, malformedValues, check) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const value of malformedValues) {
    const raw = `${JSON.stringify(value)}\n`;
    fs.writeFileSync(file, raw);
    await check();
    assert.equal(fs.readFileSync(file, 'utf8'), raw, `${path.basename(file)} must not be rewritten`);
    const corrupt = fs.readdirSync(path.dirname(file))
      .filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));
    assert.deepEqual(corrupt, [], `${path.basename(file)} must not be quarantined`);
  }
}

test('task-board rejects malformed top-level tasks/templates without overwriting', async () => {
  const configDir = tempDir('agentsplit-task-shape-');
  const file = path.join(configDir, 'task-board.json');
  try {
    const request = async (method, body) => {
      let response;
      const url = new URL('http://localhost/api/tasks');
      const handled = await handleTaskBoard({
        pathname: url.pathname,
        method,
        url,
        req: {},
        res: {},
        configDir,
        readJsonBody: async () => body,
        sendJson: (_res, status, data) => { response = { status, data }; },
        run: async () => '',
      });
      assert.equal(handled, true);
      assert.ok(response);
      return response;
    };
    await expectTopShapeRejected(file, [
      { version: 1, revision: 0, tasks: {}, templates: [] },
      { version: 1, revision: 0, tasks: [], templates: {} },
    ], async () => {
      for (const [method, body] of [['GET'], ['POST', {}]]) {
        const response = await request(method, body);
        assert.equal(response.status, 500);
        assert.equal(response.data.code, 'STORE_CORRUPT');
      }
    });
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('memory store rejects malformed entries without overwriting', async () => {
  const configDir = tempDir('agentsplit-memory-shape-');
  const file = path.join(configDir, 'memory', 'global.json');
  try {
    await expectTopShapeRejected(file, [
      { version: 1, projectPath: '', entries: {} },
    ], async () => {
      await assert.rejects(recallMemory({ configDir }), isStoreCorrupt);
      await assert.rejects(
        rememberMemory({ configDir, scope: 'global', text: 'must not overwrite' }),
        isStoreCorrupt,
      );
    });
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('inbox-rules rejects malformed top-level rules/history without overwriting', async () => {
  const configDir = tempDir('agentsplit-inbox-shape-');
  const file = path.join(configDir, 'inbox-rules.json');
  const cleanup = await inbox.start({ configDir, logger: { warn() {} } });
  try {
    const readRoute = route(inbox.routes, 'GET', '/api/inbox/rules');
    const eventRoute = route(inbox.routes, 'POST', '/api/inbox/events');
    await expectTopShapeRejected(file, [
      { version: 1, rules: [], history: {} },
      { version: 1, rules: {}, history: [] },
    ], async () => {
      await assert.rejects(readRoute.handler({ configDir }), isStoreCorrupt);
      await assert.rejects(
        eventRoute.handler({ configDir, body: { key: 'shape-check', createdAt: 1 } }),
        isStoreCorrupt,
      );
    });
  } finally {
    cleanup();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('root-groups rejects malformed top-level groups without overwriting', async () => {
  const configDir = tempDir('agentsplit-roots-shape-');
  const file = path.join(configDir, 'root-groups.json');
  try {
    const readRoute = route(rootGroupRoutes, 'GET', '/api/root-groups');
    const createRoute = route(rootGroupRoutes, 'POST', '/api/root-groups');
    await expectTopShapeRejected(file, [
      { version: 1, groups: {} },
    ], async () => {
      await assert.rejects(readRoute.handler({ configDir }), isStoreCorrupt);
      await assert.rejects(
        createRoute.handler({ configDir, body: { name: 'shape-check', roots: [configDir] } }),
        isStoreCorrupt,
      );
    });
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('team-sync rejects malformed top-level trusted without overwriting', async () => {
  const configDir = tempDir('agentsplit-team-shape-');
  const file = path.join(configDir, 'team-sync-trust.json');
  try {
    const statusRoute = route(teamSyncRoutes, 'GET', '/api/team-sync/status');
    await expectTopShapeRejected(file, [
      { version: 1, trusted: {} },
    ], async () => {
      await assert.rejects(statusRoute.handler({ configDir }), isStoreCorrupt);
    });
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('model-policy rejects malformed top-level roles/fallback without overwriting', async () => {
  const configDir = tempDir('agentsplit-model-policy-shape-');
  const file = modelPolicyFile(configDir);
  try {
    await expectTopShapeRejected(file, [
      { version: 1, roles: [], fallback: { enabled: true, roles: [] } },
      { version: 1, roles: {}, fallback: [] },
    ], async () => {
      await assert.rejects(readModelPolicy(configDir), isStoreCorrupt);
      await assert.rejects(updateModelPolicy(configDir, { enabled: false }), isStoreCorrupt);
      assert.equal(readModelPolicySync(configDir).enabled, true);
    });
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('orchestrator rejects malformed top-level goals/runs/decisions without overwriting', async () => {
  const configDir = tempDir('agentsplit-orchestrator-shape-');
  const projectPath = tempDir('agentsplit-orchestrator-project-');
  const file = path.join(configDir, 'autonomy', 'state.json');
  const orchestrator = createOrchestrator({
    configDir,
    taskBoard: async () => { throw new Error('task board should not be called'); },
  });
  try {
    await expectTopShapeRejected(file, [
      { version: 1, goals: {}, runs: [], decisions: [] },
      { version: 1, goals: [], runs: {}, decisions: [] },
      { version: 1, goals: [], runs: [], decisions: {} },
    ], async () => {
      await assert.rejects(orchestrator.listGoals(), isStoreCorrupt);
      await assert.rejects(
        orchestrator.createGoal({ title: 'shape check', projectPath }),
        isStoreCorrupt,
      );
    });
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(projectPath, { recursive: true, force: true });
  }
});
