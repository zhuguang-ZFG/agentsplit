import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeRef } from '../src/git-changes.js';
import { handleTaskBoard } from '../src/task-board.js';

function makeTempDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-wt-autonomy-')));
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'AgentSplit Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', 'base.txt']);
  git(repo, ['commit', '-m', 'initial']);
  return repo;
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
    });
    assert.equal(handled, true);
    return response;
  };
}

test('mergeRef merges branches, guards dirty trees/expectedHead and aborts on conflicts', async (t) => {
  const root = makeTempDir();
  let repo;
  try {
    try {
      repo = createRepo(root);
    } catch (err) {
      t.skip(`git unavailable: ${err.message}`);
      return;
    }
    git(repo, ['checkout', '-b', 'feat']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
    git(repo, ['add', 'feature.txt']);
    git(repo, ['commit', '-m', 'feature']);
    git(repo, ['checkout', 'main']);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).trim();

    await assert.rejects(
      mergeRef(repo, '--no-ff'),
      (err) => err.status === 400 && err.code === 'INVALID_SOURCE',
    );
    await assert.rejects(
      mergeRef(repo, 'missing-ref'),
      (err) => err.status === 400 && err.code === 'INVALID_SOURCE',
    );
    await assert.rejects(
      mergeRef(repo, 'feat', { expectedHead: 'deadbeef' }),
      (err) => err.status === 409 && err.code === 'HEAD_CHANGED',
    );
    fs.writeFileSync(path.join(repo, 'base.txt'), 'dirty\n');
    await assert.rejects(
      mergeRef(repo, 'feat'),
      (err) => err.status === 409 && err.code === 'WORKTREE_DIRTY',
    );
    git(repo, ['checkout', '--', 'base.txt']);

    const merged = await mergeRef(repo, 'feat', { expectedHead: headBefore.slice(0, 8) });
    assert.equal(merged.ok, true);
    assert.equal(merged.alreadyUpToDate, false);
    assert.notEqual(merged.head, headBefore);
    assert.equal(fs.existsSync(path.join(repo, 'feature.txt')), true);
    const again = await mergeRef(repo, 'feat');
    assert.equal(again.ok, true);
    assert.equal(again.alreadyUpToDate, true);

    // Conflicting changes: abort by default and keep the working tree clean.
    git(repo, ['checkout', '-b', 'side-a']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'from-a\n');
    git(repo, ['add', 'base.txt']);
    git(repo, ['commit', '-m', 'side a']);
    git(repo, ['checkout', 'main']);
    git(repo, ['checkout', '-b', 'side-b']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'from-b\n');
    git(repo, ['add', 'base.txt']);
    git(repo, ['commit', '-m', 'side b']);
    git(repo, ['checkout', 'side-a']);
    await assert.rejects(
      mergeRef(repo, 'side-b'),
      (err) => err.status === 409 && err.code === 'MERGE_CONFLICT' &&
        err.aborted === true && Array.isArray(err.conflicts) && err.conflicts.includes('base.txt'),
    );
    assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
    assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'from-a\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const action of ['assign', 'send']) test('allocated worktree dispatch through preview/' + action, async (t) => {
  const root = makeTempDir();
  try {
    let repo;
    try {
      repo = createRepo(root);
    } catch (err) {
      t.skip(`git unavailable: ${err.message}`);
      return;
    }
    const configDir = path.join(root, 'config');
    const env = { ...process.env, AGENTSPLIT_KNOWLEDGE_DIR: path.join(root, 'knowledge'), AGENTSPLIT_TASK_RECALL: '1' };
    fs.mkdirSync(env.AGENTSPLIT_KNOWLEDGE_DIR);
    fs.writeFileSync(path.join(env.AGENTSPLIT_KNOWLEDGE_DIR, 'workflow.md'), '# Worktree notes');
    const writes = [];
    const panes = [];
    const manager = {
      listPanes: () => panes,
      getMeta: (id) => panes.find((pane) => pane.id === id) || null,
      write: (id, text) => writes.push({ id, text }),
    };
    const request = taskRequest(configDir, manager, env);

    const created = await request('/api/tasks', 'POST', { title: 'Worktree task', projectPath: repo });
    assert.equal(created.status, 201);
    const taskId = created.data.task.id;
    let revision = created.data.revision;
    assert.equal(created.data.task.status, 'todo');

    const allocated = await request(`/api/tasks/${taskId}`, 'PATCH', {
      revision,
      allocateWorktree: { branch: 'feat/wt-autonomy' },
    });
    assert.equal(allocated.status, 200);
    revision = allocated.data.revision;
    assert.equal(allocated.data.task.status, 'todo', 'allocating a worktree must keep todo tasks dispatchable');
    assert.equal(allocated.data.task.branch, 'feat/wt-autonomy');
    const worktreePath = allocated.data.task.worktreePath;
    assert.ok(worktreePath && fs.existsSync(path.join(worktreePath, 'base.txt')));

    panes.push({
      id: 'p1',
      createdAt: 1,
      restarts: 0,
      pid: 123,
      title: 'Claude',
      cwd: worktreePath,
      projectPath: worktreePath,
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
    });

    const preview = await request('/api/tasks/dispatch', 'POST', {
      action: 'preview',
      revision,
      items: [{ id: taskId }],
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.plan.length, 1);
    assert.equal(preview.data.plan[0].target.id, 'p1');
    assert.equal(preview.data.plan[0].branch, 'feat/wt-autonomy');

    const assigned = await request('/api/tasks/dispatch', 'POST', {
      action,
      revision,
      items: [{ ...preview.data.plan[0], prompt: 'Inspect Worktree' }],
    });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.data.deliveries[taskId], action === 'send' ? 'written' : 'assigned');
    assert.equal(writes.length, action === 'send' ? 1 : 0);
    if (action === 'send') assert.match(writes[0].text, /^Inspect Worktree .*workflow\.md.*\r$/);
    assert.doesNotMatch(fs.readFileSync(path.join(configDir, 'task-board.json'), 'utf8'), /workflow\.md/);
    const board = await request('/api/tasks');
    const task = board.data.tasks.find((item) => item.id === taskId);
    assert.equal(task.status, 'in_progress');
    assert.equal(task.paneId, 'p1');
    assert.equal(task.worktreePath, worktreePath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
