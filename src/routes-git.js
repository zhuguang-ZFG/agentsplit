import {
  listProjectChanges,
  getProjectFileDiff,
  listBranches,
  createBranch,
  switchBranch,
  fetchGitRemote,
  pullChanges,
  deleteBranch,
  stageFile,
  unstageFile,
  discardFile,
  stageAllFiles,
  commitChanges,
  amendCommit,
  pushChanges,
  mergeRef,
  listCommits,
  getCommitDetails,
  listStashes,
  stashChanges,
  stashAction,
  getStashDiff,
  applyFileHunk,
} from './git-changes.js';
import { resolveWorkingDirectory } from './shell.js';
import { addWorktree, listWorktrees, pruneWorktrees, removeWorktree } from './worktrees.js';

export async function handleGitApiRoute({
  pathname,
  method,
  url,
  req,
  res,
  env,
  defaultCwd,
  run,
  readJsonBody,
  sendJson,
  onMutated,
}) {
  if (!pathname.startsWith('/api/git/')) return false;

  if (pathname === '/api/git/changes') {
    if (method !== 'GET') {
      sendJson(res, 405, { error: '不支持的请求方法' });
      return true;
    }
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await listProjectChanges(target, { env, run });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, {
        error: err?.message || '无法读取 Git 变更',
        code: err?.code,
      });
    }
    return true;
  }

  if (pathname === '/api/git/diff') {
    if (method !== 'GET') {
      sendJson(res, 405, { error: '不支持的请求方法' });
      return true;
    }
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const file = url.searchParams.get('file') || '';
      const stagedValue = url.searchParams.get('staged');
      const data = await getProjectFileDiff(target, file, {
        staged: stagedValue === '1' || stagedValue === 'true',
        env,
        run,
      });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, {
        error: err?.message || '无法读取文件 Diff',
        code: err?.code,
      });
    }
    return true;
  }

  if (pathname === '/api/git/branches') {
    if (method !== 'GET') {
      sendJson(res, 405, { error: '不支持的请求方法' });
      return true;
    }
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await listBranches(target, { env, run });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || '无法读取分支', code: err?.code });
    }
    return true;
  }

  if (
    (pathname === '/api/git/branch' ||
      pathname === '/api/git/switch' ||
      pathname === '/api/git/stage' ||
      pathname === '/api/git/unstage' ||
      pathname === '/api/git/stage-all' ||
      pathname === '/api/git/discard') &&
    method === 'POST'
  ) {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      if (pathname === '/api/git/branch') {
        const data = await createBranch(target, body.name, { env, run });
        onMutated?.();
        sendJson(res, 200, data);
      } else if (pathname === '/api/git/switch') {
        const data = await switchBranch(target, body.name, { env, run });
        onMutated?.();
        sendJson(res, 200, data);
      } else if (pathname === '/api/git/stage') {
        const changes = await stageFile(target, body.file, { env, run });
        onMutated?.();
        sendJson(res, 200, { ok: true, changes });
      } else if (pathname === '/api/git/unstage') {
        const changes = await unstageFile(target, body.file, { env, run });
        onMutated?.();
        sendJson(res, 200, { ok: true, changes });
      } else if (pathname === '/api/git/stage-all') {
        const changes = await stageAllFiles(target, { env, run });
        onMutated?.();
        sendJson(res, 200, { ok: true, changes });
      } else {
        const changes = await discardFile(target, body.file, { env, run });
        onMutated?.();
        sendJson(res, 200, { ok: true, changes });
      }
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Git 操作失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/commit' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      const data = await commitChanges(target, body.message, { env, run });
      onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Git 提交失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/push' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      const data = await pushChanges(target, { env, run });
      onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Git 推送失败', code: err?.code });
    }
    return true;
  }
  if (pathname === '/api/git/merge' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      const data = await mergeRef(target, body.source, {
        env,
        run,
        noFf: body.noFf === true,
        message: body.message,
        expectedHead: body.expectedHead,
        abortOnConflict: body.abortOnConflict !== false,
      });
      onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      const payload = { error: err?.message || 'Git 合并失败', code: err?.code };
      if (Array.isArray(err?.conflicts)) payload.conflicts = err.conflicts;
      if (typeof err?.aborted === 'boolean') payload.aborted = err.aborted;
      if (err?.mergeCompleted) { payload.mergeCompleted = true; payload.head = err.head; }
      sendJson(res, Number(err?.status) || 400, payload);
    }
    return true;
  }

  if (
    (pathname === '/api/git/fetch' ||
      pathname === '/api/git/pull' ||
      pathname === '/api/git/branch/delete') &&
    method === 'POST'
  ) {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      if (pathname === '/api/git/fetch') {
        const data = await fetchGitRemote(target, {
          remote: body.remote || '',
          prune: body.prune !== false,
          env,
          run,
        });
        onMutated?.();
        sendJson(res, 200, data);
      } else if (pathname === '/api/git/pull') {
        const data = await pullChanges(target, {
          rebase: body.rebase === true,
          ffOnly: body.ffOnly !== false,
          env,
          run,
        });
        onMutated?.();
        sendJson(res, 200, data);
      } else {
        const data = await deleteBranch(target, body.name, {
          force: body.force === true,
          env,
          run,
        });
        onMutated?.();
        sendJson(res, 200, data);
      }
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Git 操作失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/amend' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      const data = await amendCommit(target, body.message, { env, run });
      onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Amend 失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/commits' && method === 'GET') {
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await listCommits(target, {
        file: url.searchParams.get('file') || '',
        limit: url.searchParams.get('limit') || 20,
        offset: url.searchParams.get('offset') || 0,
        search: url.searchParams.get('search') || '',
        author: url.searchParams.get('author') || '',
        since: url.searchParams.get('since') || '',
        until: url.searchParams.get('until') || '',
        branch: url.searchParams.get('branch') || '',
        env,
        run,
      });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取提交历史失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/commit' && method === 'GET') {
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await getCommitDetails(target, url.searchParams.get('hash') || '', { env, run });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取提交详情失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/stash/diff' && method === 'GET') {
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await getStashDiff(target, url.searchParams.get('index') || 0, {
        expectedHash: url.searchParams.get('expectedHash') || undefined, env, run,
      });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取 Stash Diff 失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/hunk' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      const data = await applyFileHunk(target, body.file, body.hunkIndex, {
        reverse: body.reverse === true,
        expectedDiffHash: body.expectedDiffHash,
        env,
        run,
      });
      onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || '应用 Change Hunk 失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/stashes' && method === 'GET') {
    try {
      const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await listStashes(target, { env, run });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取 Stash 列表失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/stash' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
      const action = String(body.action || 'push').trim();
      const data =
        action === 'push'
          ? await stashChanges(
              target,
              {
                message: body.message,
                includeUntracked: body.includeUntracked !== false,
                keepIndex: Boolean(body.keepIndex),
              },
              { env, run },
            )
          : await stashAction(target, action, body.index, { expectedHash: body.expectedHash, env, run });
      onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Stash 操作失败', code: err?.code });
    }
    return true;
  }

  if (pathname === '/api/git/worktrees/prune' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = resolveWorkingDirectory(body.path || url.searchParams.get('path') || defaultCwd, defaultCwd);
      const data = await pruneWorktrees(
        target,
        { dryRun: body.dryRun === true || url.searchParams.get('dryRun') === '1' },
        { env, run },
      );
      if (!data.dryRun) onMutated?.();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, Number(err?.status) || 400, {
        error: err?.message || '清理 Worktree 记录失败',
        code: err?.code,
      });
    }
    return true;
  }

  if (pathname === '/api/git/worktrees') {
    if (method === 'GET') {
      try {
        const target = resolveWorkingDirectory(url.searchParams.get('path') || defaultCwd, defaultCwd);
        const data = await listWorktrees(target, { env, run });
        sendJson(res, 200, data);
      } catch (err) {
        sendJson(res, Number(err?.status) || 400, {
          error: err?.message || '读取 Worktree 列表失败',
          code: err?.code,
        });
      }
      return true;
    }
    if (method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const target = resolveWorkingDirectory(body.path || defaultCwd, defaultCwd);
        const data = await addWorktree(
          target,
          { branch: body.branch, base: body.base, targetPath: body.targetPath },
          { env, run },
        );
        onMutated?.();
        sendJson(res, 201, data);
      } catch (err) {
        sendJson(res, Number(err?.status) || 400, {
          error: err?.message || '创建 Worktree 失败',
          code: err?.code,
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const body = await readJsonBody(req);
        const target = resolveWorkingDirectory(
          body.path || url.searchParams.get('path') || defaultCwd,
          defaultCwd,
        );
        const data = await removeWorktree(
          target,
          {
            path: body.worktreePath || url.searchParams.get('worktreePath'),
            force: body.force === true || url.searchParams.get('force') === '1',
          },
          { env, run },
        );
        onMutated?.();
        sendJson(res, 200, data);
      } catch (err) {
        sendJson(res, Number(err?.status) || 400, {
          error: err?.message || '移除 Worktree 失败',
          code: err?.code,
        });
      }
      return true;
    }
    sendJson(res, 405, { error: '不支持的请求方法' });
    return true;
  }

  return false;
}
