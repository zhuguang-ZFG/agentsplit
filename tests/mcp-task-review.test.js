import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_TOOLS } from '../src/agent-mcp.js';
import { handleTaskBoard } from '../src/task-board.js';

// Drive the MCP handlers against the real task-board store in a temp config
// dir, with no network: the fake api mirrors createApi's contract.
function makeBoard(configDir) {
  const calls = [];
  async function request(requestPath, method = 'GET', body) {
    const url = new URL(`http://localhost${requestPath}`);
    let response;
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
    assert.ok(response, `${method} ${requestPath} returned no response`);
    return response;
  }
  const defaultApi = async (method, pathname, { query, body } = {}) => {
    const url = new URL(`http://localhost${pathname}`);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    calls.push({ method, path: pathname, body });
    const response = await request(`${url.pathname}${url.search}`, method, body);
    if (response.status >= 300) {
      throw Object.assign(new Error(response.data?.error || `HTTP ${response.status}`), {
        status: response.status,
        code: response.data?.code,
        details: response.data,
      });
    }
    return response.data;
  };
  const tools = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
  async function call(name, args, api = defaultApi) {
    const tool = tools.get(name);
    assert.ok(tool, `missing MCP tool ${name}`);
    return tool.handler(args, { api });
  }
  return { api: defaultApi, call, calls, request };
}

async function withBoard(fn) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mcp-review-'));
  try {
    return await fn(makeBoard(configDir), configDir);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

async function createTask(board, overrides = {}) {
  const response = await board.request('/api/tasks', 'POST', { title: 'Review target', projectPath: 'C:/repo', ...overrides });
  assert.equal(response.status, 201);
  return { task: response.data.task, revision: response.data.revision };
}

async function setStatus(board, id, revision, status) {
  const response = await board.request(`/api/tasks/${id}`, 'PATCH', { revision, status });
  assert.equal(response.status, 200);
  return response.data.revision;
}

test('record_task_review fetches the revision and records the review round', async () => {
  await withBoard(async (board) => {
    const { task, revision } = await createTask(board);
    const result = await board.call('record_task_review', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'Two issues found.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P1', text: 'Missing test' }, { severity: 'P2', text: 'Naming' }],
      autoCreateFixTasks: false,
    });
    assert.equal(result.review.round, 1);
    assert.equal(result.review.verdict, 'changes_requested');
    assert.equal(result.reviewId, result.review.id);
    assert.deepEqual(result.findings.map((finding) => finding.fixTaskId), ['', '']);
    assert.deepEqual(result.fixTasks, []);
    assert.deepEqual(result.errors, []);
    assert.equal(result.revision, revision + 1);
    assert.equal(result.task.reviews.length, 1);
    assert.deepEqual(board.calls.map((entry) => `${entry.method} ${entry.path}`), [
      'GET /api/tasks',
      `PATCH /api/tasks/${task.id}`,
    ]);
  });
});

test('record_task_review creates a linked fix task for each new finding by default', async () => {
  await withBoard(async (board) => {
    const { task } = await createTask(board, { status: 'done' });
    const result = await board.call('record_task_review', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'Blocking issues.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P0', text: 'Crash on start' }, { severity: 'P2', text: 'Typo' }],
    });
    assert.equal(result.fixTasks.length, 2);
    assert.deepEqual(result.errors, []);
    for (const [index, fix] of result.fixTasks.entries()) {
      const finding = result.review.findings[index];
      assert.equal(fix.findingId, finding.id);
      assert.equal(fix.taskId, finding.fixTaskId);
      assert.equal(fix.task.reviewSource.findingId, finding.id);
      assert.deepEqual(fix.task.dependencies, [task.id]);
    }
    assert.ok(result.findings.every((finding) => finding.fixTaskId));
    const state = await board.api('GET', '/api/tasks');
    assert.equal(state.tasks.length, 3);
    assert.equal(state.revision, result.revision);
  });
});

test('record_task_review reports fix-task failures without swallowing them', async () => {
  await withBoard(async (board) => {
    const { task, revision } = await createTask(board);
    let fixes = 0;
    const failing = async (method, pathname, options) => {
      if (method === 'PATCH' && options?.body?.reviewAction?.action === 'createFix') {
        fixes += 1;
        throw Object.assign(new Error('board write failed'), { status: 500, code: 'WRITE_FAILED' });
      }
      return board.api(method, pathname, options);
    };
    const result = await board.call('record_task_review', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'Two issues.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P1', text: 'First' }, { severity: 'P1', text: 'Second' }],
    }, failing);
    assert.equal(fixes, 1);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].findingId, result.review.findings[0].id);
    assert.equal(result.errors[0].code, 'WRITE_FAILED');
    assert.equal(result.revision, revision + 1);
    assert.equal(result.task.reviews.length, 1);
    assert.deepEqual(result.findings.map((finding) => finding.fixTaskId), ['', '']);
  });
});

test('create_task_fix links the fix task and rejects duplicates', async () => {
  await withBoard(async (board) => {
    const { task } = await createTask(board, { status: 'done' });
    const recorded = await board.call('record_task_review', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'One issue.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P1', text: 'Needs a guard' }],
      autoCreateFixTasks: false,
    });
    const findingId = recorded.findings[0].id;
    const created = await board.call('create_task_fix', {
      taskId: task.id,
      revision: recorded.revision,
      reviewId: recorded.reviewId,
      findingId,
    });
    assert.ok(created.fixTask);
    assert.equal(created.fixTask.reviewSource.findingId, findingId);
    assert.equal(created.revision, recorded.revision + 1);
    await assert.rejects(
      board.call('create_task_fix', { taskId: task.id, revision: created.revision, reviewId: recorded.reviewId, findingId }),
      (error) => error.status === 409 && /修复任务/.test(error.message),
    );
  });
});

test('recheck_task_findings computes verdicts, returns open findings and reopens returned fixes', async () => {
  await withBoard(async (board) => {
    const { task } = await createTask(board, { status: 'done' });
    const recorded = await board.call('record_task_review', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'Two issues.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P1', text: 'First' }, { severity: 'P2', text: 'Second' }],
    });
    const [first, second] = recorded.findings;
    let revision = recorded.revision;
    revision = await setStatus(board, first.fixTaskId, revision, 'done');
    revision = await setStatus(board, second.fixTaskId, revision, 'done');

    const partial = await board.call('recheck_task_findings', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'One fixed, one still open.',
      decisions: [
        { findingId: first.id, verdict: 'approved' },
        { findingId: second.id, verdict: 'returned', summary: 'Still wrong' },
      ],
    });
    assert.equal(partial.verdict, 'changes_requested');
    assert.deepEqual(partial.openFindings.map((row) => row.findingId), [second.id]);
    const reopened = partial.task.reviews[0].findings.find((finding) => finding.id === second.id);
    assert.equal(reopened.resolvedAt, '');
    assert.equal(partial.task.reviews[0].findings[0].resolvedAt !== '', true);
    const boardState = await board.api('GET', '/api/tasks');
    const fix = boardState.tasks.find((entry) => entry.id === second.fixTaskId);
    assert.equal(fix.status, 'todo');
    assert.equal(fix.reviewFeedback, 'Still wrong');

    revision = partial.revision;
    revision = await setStatus(board, second.fixTaskId, revision, 'in_progress');
    revision = await setStatus(board, second.fixTaskId, revision, 'done');
    const approved = await board.call('recheck_task_findings', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'All fixed.',
      decisions: [{ findingId: second.id, verdict: 'approved' }],
      revision,
    });
    assert.equal(approved.verdict, 'approved');
    assert.deepEqual(approved.openFindings, []);
    assert.ok(approved.task.reviews[0].findings.every((finding) => finding.resolvedAt));

    const newRound = await board.call('recheck_task_findings', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'Found one more issue.',
      decisions: [],
      findings: [{ severity: 'P3', text: 'Docs' }],
    });
    assert.equal(newRound.verdict, 'changes_requested');
    assert.equal(newRound.openFindings.length, 1);
    assert.equal(newRound.openFindings[0].text, 'Docs');
  });
});

test('list_task_findings filters open, resolved and all findings', async () => {
  await withBoard(async (board) => {
    const source = await createTask(board, { title: 'Source', projectPath: 'C:/repo/a', status: 'done' });
    const recorded = await board.call('record_task_review', {
      taskId: source.task.id,
      reviewer: 'Reviewer',
      summary: 'One issue.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P1', text: 'Resolved issue' }],
    });
    let revision = await setStatus(board, recorded.findings[0].fixTaskId, recorded.revision, 'done');
    const closed = await board.call('recheck_task_findings', {
      taskId: source.task.id,
      reviewer: 'Reviewer',
      summary: 'Fixed.',
      decisions: [{ findingId: recorded.findings[0].id, verdict: 'approved' }],
      revision,
    });
    assert.equal(closed.verdict, 'approved');

    const other = await createTask(board, { title: 'Other', projectPath: 'C:/repo/b' });
    await board.call('record_task_review', {
      taskId: other.task.id,
      reviewer: 'Reviewer',
      summary: 'Open issue.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P2', text: 'Open issue' }],
      autoCreateFixTasks: false,
    });

    const open = await board.call('list_task_findings', {});
    assert.equal(open.status, 'open');
    assert.equal(open.pending, 1);
    assert.deepEqual(open.findings.map((row) => row.text), ['Open issue']);
    assert.equal(open.findings[0].taskTitle, 'Other');

    const resolved = await board.call('list_task_findings', { status: 'resolved' });
    assert.equal(resolved.pending, 1);
    assert.deepEqual(resolved.findings.map((row) => row.text), ['Resolved issue']);
    assert.ok(resolved.findings[0].resolvedAt);
    assert.equal(resolved.findings[0].fixStatus, 'done');
    assert.deepEqual(resolved.findings[0].checks.map((check) => check.verdict), ['approved']);

    const all = await board.call('list_task_findings', { status: 'all' });
    assert.equal(all.findings.length, 2);

    const scoped = await board.call('list_task_findings', { projectPath: 'C:/repo/a', status: 'all' });
    assert.deepEqual(scoped.findings.map((row) => row.taskTitle), ['Source']);
    assert.equal(scoped.pending, 0);

    const byTask = await board.call('list_task_findings', { taskId: other.task.id });
    assert.equal(byTask.findings.length, 1);
    assert.equal(byTask.findings[0].taskId, other.task.id);
  });
});

test('record_task_review defers fix tasks until the source task is done', async () => {
  await withBoard(async (board) => {
    const { task } = await createTask(board, { status: 'in_progress' });
    const recorded = await board.call('record_task_review', {
      taskId: task.id,
      reviewer: 'Reviewer',
      summary: 'Found early.',
      verdict: 'changes_requested',
      findings: [{ severity: 'P2', text: 'Fix later' }],
    });
    assert.equal(recorded.review.findings.length, 1);
    assert.equal(recorded.review.findings[0].fixTaskId, '');
    assert.equal(recorded.fixTasks.length, 1);
    assert.equal(recorded.errors.length, 1);
    assert.equal(recorded.errors[0].code, 'SOURCE_NOT_DONE');
    assert.equal(recorded.errors[0].status, 409);
    const state = await board.api('GET', '/api/tasks');
    assert.equal(state.tasks.length, 1);
  });
});

test('review tools reject malformed arguments before writing', async () => {
  await withBoard(async (board) => {
    const base = { reviewer: 'Reviewer', summary: 'Summary', verdict: 'approved', findings: [] };
    await assert.rejects(board.call('record_task_review', { ...base }), (error) => error.code === 'INVALID_ARGUMENTS');
    await assert.rejects(
      board.call('record_task_review', { ...base, taskId: 't1', verdict: 'maybe' }),
      (error) => error.code === 'INVALID_ARGUMENTS' && /verdict/.test(error.message),
    );
    await assert.rejects(
      board.call('record_task_review', { ...base, taskId: 't1', findings: [{ severity: 'P9', text: 'x' }] }),
      (error) => /severity/.test(error.message),
    );
    await assert.rejects(
      board.call('record_task_review', { ...base, taskId: 't1', findings: 'nope' }),
      (error) => /findings/.test(error.message),
    );
    await assert.rejects(
      board.call('record_task_review', { ...base, taskId: 't1', findings: [{ severity: 'P1', text: ' ' }] }),
      (error) => /text/.test(error.message),
    );
    await assert.rejects(
      board.call('record_task_review', {
        ...base,
        taskId: 't1',
        recheckDecisions: [{ findingId: 'f1', verdict: 'approved' }, { findingId: 'f1', verdict: 'approved' }],
      }),
      (error) => /重复/.test(error.message),
    );
    await assert.rejects(
      board.call('recheck_task_findings', { taskId: 't1', reviewer: 'R', summary: 'S' }),
      (error) => error.code === 'INVALID_ARGUMENTS' && /decisions/.test(error.message),
    );
    await assert.rejects(
      board.call('recheck_task_findings', {
        taskId: 't1',
        reviewer: 'R',
        summary: 'S',
        decisions: [{ findingId: 'f1', verdict: 'maybe' }],
      }),
      (error) => /approved 或 returned/.test(error.message),
    );
    await assert.rejects(
      board.call('list_task_findings', { status: 'weird' }),
      (error) => error.code === 'INVALID_ARGUMENTS' && /status/.test(error.message),
    );
    assert.deepEqual(board.calls, []);
  });
});

test('stale revisions and unknown tasks surface as errors', async () => {
  await withBoard(async (board) => {
    const { task, revision } = await createTask(board);
    await assert.rejects(
      board.call('record_task_review', {
        taskId: task.id,
        reviewer: 'Reviewer',
        summary: 'Stale.',
        verdict: 'approved',
        findings: [],
        revision: revision + 1,
      }),
      (error) => error.status === 409 && error.code === 'TASK_REVISION',
    );
    await assert.rejects(
      board.call('record_task_review', {
        taskId: 'missing-task',
        reviewer: 'Reviewer',
        summary: 'Unknown.',
        verdict: 'approved',
        findings: [],
      }),
      (error) => error.status === 404 && error.code === 'TASK_NOT_FOUND',
    );
    await assert.rejects(
      board.call('recheck_task_findings', {
        taskId: task.id,
        reviewer: 'Reviewer',
        summary: 'Wrong revision.',
        decisions: [],
        revision: revision + 1,
      }),
      (error) => error.status === 409 && error.code === 'TASK_REVISION',
    );
    await assert.rejects(
      board.call('record_task_review', {
        taskId: task.id,
        reviewer: 'Reviewer',
        summary: 'Verdict mismatch.',
        verdict: 'approved',
        findings: [{ severity: 'P1', text: 'Still open' }],
      }),
      (error) => error.status === 400 && /审阅结论/.test(error.message),
    );
    const state = await board.api('GET', '/api/tasks');
    assert.equal(state.tasks[0].reviews, undefined);
    assert.equal(state.revision, revision);
  });
});
