import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleTaskBoard } from '../src/task-board.js';

function makeTaskBoard(configDir) {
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
      readJsonBody: async () => body,
      sendJson: (_res, status, data) => { response = { status, data }; },
      run: async () => '',
    });
    assert.equal(handled, true);
    assert.ok(response, `${method} ${requestPath} returned no response`);
    return response;
  };
}

test('task review findings create linked fix tasks and close only after re-review approval', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-task-review-'));
  try {
    const request = makeTaskBoard(configDir);
    let response = await request('/api/tasks', 'POST', {
      title: 'Review source task',
      projectPath: process.cwd(),
      status: 'done',
      acceptance: 'Verify the reported issue',
    });
    assert.equal(response.status, 201);
    const sourceId = response.data.task.id;
    assert.ok(response.data.task.finishedAt);

    let revision = response.data.revision;
    response = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: {
        action: 'record',
        reviewer: 'Reviewer',
        summary: 'Boundary validation is missing.',
        verdict: 'changes_requested',
        findings: [{ severity: 'P1', text: 'The lower boundary is not checked.' }],
      },
    });
    assert.equal(response.status, 200);
    let source = response.data.task;
    assert.equal(source.reviews.length, 1);
    assert.equal(source.reviews[0].round, 1);
    assert.equal(source.reviews[0].findings[0].fixTaskId, '');
    assert.equal(source.reviews[0].findings[0].resolvedAt, '');
    assert.deepEqual(source.reviews[0].findings[0].checks, []);
    const findingId = source.reviews[0].findings[0].id;
    const reviewId = source.reviews[0].id;
    revision = response.data.revision;

    const stale = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision: revision - 1,
      reviewAction: { action: 'createFix', reviewId, findingId },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'TASK_REVISION');

    response = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: { action: 'createFix', reviewId, findingId },
    });
    assert.equal(response.status, 200);
    source = response.data.task;
    let fix = response.data.tasks.find((task) => task.reviewSource?.findingId === findingId);
    assert.ok(fix);
    assert.deepEqual(fix.dependencies, [sourceId]);
    assert.equal(fix.priority, 'high');
    assert.match(fix.title, /修复 \[P1\]/);
    assert.equal(source.reviews[0].findings[0].fixTaskId, fix.id);
    revision = response.data.revision;

    const duplicate = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: { action: 'createFix', reviewId, findingId },
    });
    assert.equal(duplicate.status, 409);

    const prematureApproval = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: {
        action: 'record',
        reviewer: 'Reviewer',
        summary: 'This cannot pass before the fix is complete.',
        verdict: 'approved',
        findings: [],
        recheckDecisions: [{ findingId, verdict: 'approved' }],
      },
    });
    assert.equal(prematureApproval.status, 409);

    response = await request(`/api/tasks/${fix.id}`, 'PATCH', { revision, status: 'done' });
    assert.equal(response.status, 200);
    revision = response.data.revision;
    fix = response.data.tasks.find((task) => task.id === fix.id);
    assert.equal(fix.status, 'done');

    response = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: {
        action: 'record',
        reviewer: 'Reviewer',
        summary: 'The boundary is still not covered by the fix.',
        verdict: 'changes_requested',
        findings: [],
        recheckDecisions: [{ findingId, verdict: 'returned' }],
      },
    });
    assert.equal(response.status, 200);
    source = response.data.task;
    revision = response.data.revision;
    fix = response.data.tasks.find((task) => task.id === fix.id);
    assert.equal(fix.status, 'todo');
    assert.equal(fix.startedAt, '');
    assert.equal(fix.finishedAt, '');
    assert.equal(fix.elapsedMs, 0);
    assert.equal(fix.reviewFeedback, 'The boundary is still not covered by the fix.');
    assert.equal(source.reviews[0].findings[0].resolvedAt, '');
    assert.equal(source.reviews[0].findings[0].checks.at(-1).verdict, 'returned');

    response = await request(`/api/tasks/${fix.id}`, 'PATCH', { revision, status: 'in_progress' });
    assert.equal(response.status, 200);
    revision = response.data.revision;
    response = await request(`/api/tasks/${fix.id}`, 'PATCH', { revision, status: 'done' });
    assert.equal(response.status, 200);
    revision = response.data.revision;

    response = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: {
        action: 'record',
        reviewer: 'Reviewer',
        summary: 'Verified the boundary case after the second fix.',
        verdict: 'approved',
        findings: [],
        recheckDecisions: [{ findingId, verdict: 'approved' }],
      },
    });
    assert.equal(response.status, 200);
    source = response.data.task;
    assert.equal(source.reviews.at(-1).round, 3);
    assert.equal(source.reviews.at(-1).verdict, 'approved');
    assert.ok(source.reviews[0].findings[0].resolvedAt);
    assert.deepEqual(source.reviews[0].findings[0].checks.map((check) => check.verdict), ['returned', 'approved']);

    revision = response.data.revision;
    const protectedDelete = await request(`/api/tasks/${sourceId}?revision=${revision}`, 'DELETE');
    assert.equal(protectedDelete.status, 409);

    response = await request(`/api/tasks/${fix.id}?revision=${revision}`, 'DELETE');
    assert.equal(response.status, 200);
    revision = response.data.revision;
    source = response.data.tasks.find((task) => task.id === sourceId);
    assert.equal(source.reviews[0].findings[0].fixTaskId, '');

    response = await request(`/api/tasks/${sourceId}?revision=${revision}`, 'DELETE');
    assert.equal(response.status, 200);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('task review rejects malformed findings without persisting a partial review', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-task-review-invalid-'));
  try {
    const request = makeTaskBoard(configDir);
    let response = await request('/api/tasks', 'POST', { title: 'Review input validation' });
    assert.equal(response.status, 201);
    const taskId = response.data.task.id;
    const revision = response.data.revision;

    response = await request(`/api/tasks/${taskId}`, 'PATCH', {
      revision,
      reviewAction: {
        action: 'record',
        reviewer: 'Reviewer',
        summary: 'Malformed issue input.',
        verdict: 'changes_requested',
        findings: [null],
      },
    });
    assert.equal(response.status, 400);
    assert.equal(response.data.revision, undefined);

    response = await request('/api/tasks');
    assert.equal(response.data.revision, revision);
    const task = response.data.tasks.find((item) => item.id === taskId);
    assert.equal(task.reviews, undefined);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('fix tasks can only be created after the source task is done', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-task-review-fix-'));
  try {
    const request = makeTaskBoard(configDir);
    let response = await request('/api/tasks', 'POST', {
      title: 'In-progress source task', projectPath: process.cwd(), status: 'in_progress', acceptance: 'Verify the fix',
    });
    assert.equal(response.status, 201);
    const sourceId = response.data.task.id;
    let revision = response.data.revision;
    response = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: {
        action: 'record',
        reviewer: 'Reviewer',
        summary: 'Found one issue before completion.',
        verdict: 'changes_requested',
        findings: [{ severity: 'P2', text: 'Needs a follow-up fix.' }],
      },
    });
    assert.equal(response.status, 200);
    const review = response.data.task.reviews.at(-1);
    const findingId = review.findings[0].id;
    revision = response.data.revision;

    const early = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: { action: 'createFix', reviewId: review.id, findingId },
    });
    assert.equal(early.status, 409);
    assert.equal(early.data.code, 'SOURCE_NOT_DONE');
    const boardBefore = await request('/api/tasks');
    assert.equal(boardBefore.data.revision, revision, 'rejected fix creation must not bump the revision');
    assert.equal(boardBefore.data.tasks.some((task) => task.reviewSource?.taskId === sourceId), false);

    response = await request(`/api/tasks/${sourceId}`, 'PATCH', { revision, status: 'done' });
    assert.equal(response.status, 200);
    revision = response.data.revision;
    response = await request(`/api/tasks/${sourceId}`, 'PATCH', {
      revision,
      reviewAction: { action: 'createFix', reviewId: review.id, findingId },
    });
    assert.equal(response.status, 200);
    const fix = response.data.tasks.find((task) => task.reviewSource?.findingId === findingId);
    assert.ok(fix);
    assert.deepEqual(fix.dependencies, [sourceId]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
