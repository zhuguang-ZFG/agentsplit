import os from 'node:os';
import {
  listGithubRepos,
  searchGithubRepos,
  cloneGithubRepo,
  GITHUB_PROJECT_LIST_MAX_LIMIT,
  GITHUB_PAGED_LIST_MAX_PAGE,
  GITHUB_PAGED_LIST_SCAN_MAX,
  describeProjectGithub,
  listProjectGithubItems,
  normalizeGithubRunStatus,
  getPullRequestDetails,
  createPullRequest,
  submitPullRequestReview,
  getIssueDetails,
  getWorkflowRunDetails,
  listGithubNotifications,
  mergePullRequest,
  checkoutPullRequest,
  createIssue,
  addIssueComment,
  setIssueState,
  editIssue,
  markGithubNotificationsRead,
  rerunWorkflowRun,
  cancelWorkflowRun,
  setPullRequestDraft,
  setPullRequestState,
  editPullRequest,
  addPullRequestLineComment,
  replyPullRequestComment,
  setPullRequestThreadResolved,
} from '../github.js';
import { resolveWorkingDirectory } from '../shell.js';

const PROJECT_CACHE_MAX_ENTRIES = 24;
const REPOS_CACHE_TTL_MS = 60000;
const NOTIFICATIONS_CACHE_TTL_MS = 30000;
const PROJECT_CACHE_TTL_MS = 30000;

export const routes = [
  {
    method: 'GET', path: '/api/github/repos',
    handler: async ({ query, env, options, caches }) => {
      const searchQuery = String(query.get('q') || '').trim();
      if (searchQuery) {
        return searchGithubRepos({
          query: searchQuery,
          limit: query.get('limit') || 30,
          sort: query.get('sort') || '',
          env,
          run: options.githubRun,
        });
      }
      const refresh = query.get('refresh') === '1';
      if (!refresh && caches.repos && Date.now() - caches.repos.at < REPOS_CACHE_TTL_MS) {
        return caches.repos.data;
      }
      const data = await listGithubRepos({ env, run: options.githubRun });
      caches.repos = { at: Date.now(), data };
      return data;
    },
  },
  {
    method: 'POST', path: '/api/github/clone',
    handler: async ({ body, env, options, caches }) => {
      try {
        const result = await cloneGithubRepo(
          { repo: body.repo, dir: body.dir, name: body.name },
          { env, run: options.githubRun, home: os.homedir() },
        );
        caches.resetProjects?.();
        caches.project.clear();
        return {
          status: 201,
          data: {
            project: { name: result.name, path: result.path, isGit: true },
            repo: result.repo,
            method: result.method,
          },
        };
      } catch (err) {
        const details = err?.details && typeof err.details === 'object' && !Array.isArray(err.details) ? err.details : {};
        return {
          status: Number(err?.status) || 500,
          data: { error: err?.message || '服务器错误', code: err?.code, ...details },
        };
      }
    },
  },
  {
    method: 'GET', path: '/api/github/list',
    handler: async ({ query, env, manager, options, caches }) => {
      try {
        const kind = query.get('kind') || 'prs';
        if (!['prs', 'issues', 'runs'].includes(kind)) {
          return { status: 400, data: { error: '列表类型不合法', code: 'INVALID_LIST_KIND' } };
        }
        const target = resolveWorkingDirectory(
          query.get('path') || manager.defaultCwd,
          manager.defaultCwd,
        );
        const requestedLimit = Number(query.get('limit'));
        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.max(1, Math.min(GITHUB_PAGED_LIST_MAX_PAGE, Math.floor(requestedLimit)))
          : 20;
        const requestedOffset = Number(query.get('offset'));
        const offset = Number.isFinite(requestedOffset) && requestedOffset > 0
          ? Math.min(GITHUB_PAGED_LIST_SCAN_MAX, Math.floor(requestedOffset))
          : 0;
        const cursor = query.get('cursor') || '';
        if (cursor.length > 4096) {
          return { status: 400, data: { error: '分页游标不合法', code: 'INVALID_CURSOR' } };
        }
        const requestedState = query.get('state');
        const listState = requestedState === 'closed' || requestedState === 'all' ? requestedState : 'open';
        const actionStatus = normalizeGithubRunStatus(query.get('runStatus'));
        const search = query.get('search') || '';
        const filter = query.get('filter') || 'all';
        const refresh = query.get('refresh') === '1';
        const cacheKey = `list|${JSON.stringify([
          process.platform === 'win32' ? target.toLowerCase() : target,
          kind,
          limit,
          offset,
          cursor,
          listState,
          actionStatus,
          search.trim(),
          filter,
        ])}`;
        const cached = caches.project.get(cacheKey);
        if (!refresh && cached && Date.now() - cached.at < PROJECT_CACHE_TTL_MS) {
          return cached.data;
        }
        const data = await listProjectGithubItems(kind, target, {
          env,
          run: options.githubRun,
          limit,
          offset,
          cursor,
          state: listState,
          runStatus: actionStatus,
          search,
          filter,
        });
        if (caches.project.size > PROJECT_CACHE_MAX_ENTRIES) caches.project.clear();
        caches.project.set(cacheKey, { at: Date.now(), data });
        return data;
      } catch (err) {
        return {
          status: Number(err?.status) || 400,
          data: {
            error: err?.message || '无法读取 GitHub 列表',
            code: err?.code,
          },
        };
      }
    },
  },
  {
    method: 'GET', path: '/api/github/project',
    handler: async ({ query, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(
          query.get('path') || manager.defaultCwd,
          manager.defaultCwd,
        );
        const refresh = query.get('refresh') === '1';
        const requestedLimit = Number(query.get('limit'));
        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.max(1, Math.min(GITHUB_PROJECT_LIST_MAX_LIMIT, Math.floor(requestedLimit)))
          : 5;
        const requestedState = query.get('state');
        const listState = requestedState === 'closed' || requestedState === 'all' ? requestedState : 'open';
        const actionStatus = normalizeGithubRunStatus(query.get('runStatus'));
        const probeMore = query.get('probe') === '1';
        const cacheKey = `${process.platform === 'win32' ? target.toLowerCase() : target}|${limit}|${listState}|${actionStatus}|${probeMore ? 'probe' : 'plain'}`;
        const cached = caches.project.get(cacheKey);
        if (!refresh && cached && Date.now() - cached.at < PROJECT_CACHE_TTL_MS) {
          return cached.data;
        }
        const data = await describeProjectGithub(target, { env, run: options.githubRun, limit, state: listState, runStatus: actionStatus, probeMore });
        if (caches.project.size > PROJECT_CACHE_MAX_ENTRIES) caches.project.clear();
        caches.project.set(cacheKey, { at: Date.now(), data });
        return data;
      } catch (err) {
        return {
          status: Number(err?.status) || 400,
          data: {
            error: err?.message || '无法读取 GitHub 工程信息',
            code: err?.code,
          },
        };
      }
    },
  },
  {
    method: 'GET', path: '/api/github/notifications',
    handler: async ({ query, env, options, caches }) => {
      try {
        const refresh = query.get('refresh') === '1';
        if (!refresh && caches.notifications && Date.now() - caches.notifications.at < NOTIFICATIONS_CACHE_TTL_MS) {
          return caches.notifications.data;
        }
        const data = await listGithubNotifications({
          env,
          run: options.githubRun,
          limit: query.get('limit') || 20,
        });
        caches.notifications = { at: Date.now(), data };
        return data;
      } catch (err) {
        return {
          status: Number(err?.status) || 400,
          data: {
            error: err?.message || '读取 GitHub 通知失败',
            code: err?.code,
          },
        };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/notifications/read',
    handler: async ({ body, env, options, caches }) => {
      try {
        const data = await markGithubNotificationsRead({ id: body.id }, { env, run: options.githubRun });
        caches.notifications = null;
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '标记通知已读失败', code: err?.code } };
      }
    },
  },
  {
    method: 'GET', path: '/api/github/issue',
    handler: async ({ query, env, manager, options }) => {
      try {
        const target = resolveWorkingDirectory(
          query.get('path') || manager.defaultCwd,
          manager.defaultCwd,
        );
        return await getIssueDetails(target, query.get('number'), {
          env,
          run: options.githubRun,
        });
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '读取 Issue 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/run/cancel',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await cancelWorkflowRun(
          target,
          body.id,
          { force: body.force === true },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '取消 Actions 运行失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/run/rerun',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await rerunWorkflowRun(
          target,
          body.id,
          { failedOnly: body.failedOnly },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '重新运行 Actions 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'GET', path: '/api/github/run',
    handler: async ({ query, env, manager, options }) => {
      try {
        const target = resolveWorkingDirectory(
          query.get('path') || manager.defaultCwd,
          manager.defaultCwd,
        );
        return await getWorkflowRunDetails(target, query.get('id'), {
          env,
          run: options.githubRun,
        });
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '读取 Actions 运行失败', code: err?.code } };
      }
    },
  },
  {
    method: 'GET', path: '/api/github/pr',
    handler: async ({ query, env, manager, options }) => {
      try {
        const target = resolveWorkingDirectory(
          query.get('path') || manager.defaultCwd,
          manager.defaultCwd,
        );
        return await getPullRequestDetails(target, query.get('number'), {
          env,
          run: options.githubRun,
        });
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '读取 PR 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/issue/create',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await createIssue(target, { title: body.title, body: body.body }, { env, run: options.githubRun });
        caches.project.clear();
        return { status: 201, data };
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '创建 Issue 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/issue/comment',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await addIssueComment(target, body.number, body.body, { env, run: options.githubRun });
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '评论 Issue 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/issue/state',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await setIssueState(
          target,
          body.number,
          { state: body.state, comment: body.comment },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '更新 Issue 状态失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/issue/edit',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await editIssue(
          target,
          body.number,
          {
            title: body.title,
            body: body.body,
            addLabels: body.addLabels,
            removeLabels: body.removeLabels,
            addAssignees: body.addAssignees,
            removeAssignees: body.removeAssignees,
          },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '更新 Issue 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/merge',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await mergePullRequest(
          target,
          body.number,
          { method: body.method, deleteBranch: body.deleteBranch },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '合并 PR 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/checkout',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await checkoutPullRequest(target, body.number, { env, run: options.githubRun });
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || 'Checkout PR 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/create',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await createPullRequest(
          target,
          { title: body.title, body: body.body, base: body.base, draft: body.draft },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return { status: 201, data };
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '创建 PR 失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/review',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await submitPullRequestReview(
          target,
          body.number,
          {
            action: body.action,
            body: body.body,
            comments: body.comments,
            commitId: body.commitId,
          },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '提交 PR 审查失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/comment',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await addPullRequestLineComment(
          target,
          body.number,
          {
            body: body.body,
            path: body.file,
            line: body.line,
            side: body.side,
            startLine: body.startLine,
            startSide: body.startSide,
            commitId: body.commitId,
          },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return { status: 201, data };
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '添加行内评论失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/comment/reply',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await replyPullRequestComment(
          target,
          body.number,
          { commentId: body.commentId, body: body.body },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return { status: 201, data };
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '回复行内评论失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/thread/resolve',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await setPullRequestThreadResolved(
          target,
          { threadId: body.threadId, resolved: body.resolved },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '更新审查线程状态失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/draft',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await setPullRequestDraft(
          target,
          body.number,
          body.draft,
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '切换 PR 草稿状态失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/state',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await setPullRequestState(
          target,
          body.number,
          { state: body.state, deleteBranch: body.deleteBranch },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '更新 PR 状态失败', code: err?.code } };
      }
    },
  },
  {
    method: 'POST', path: '/api/github/pr/edit',
    handler: async ({ body, env, manager, options, caches }) => {
      try {
        const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
        const data = await editPullRequest(
          target,
          body.number,
          {
            addLabels: body.addLabels,
            removeLabels: body.removeLabels,
            addReviewers: body.addReviewers,
            removeReviewers: body.removeReviewers,
          },
          { env, run: options.githubRun },
        );
        caches.project.clear();
        return data;
      } catch (err) {
        return { status: Number(err?.status) || 400, data: { error: err?.message || '更新 PR 失败', code: err?.code } };
      }
    },
  },
];
