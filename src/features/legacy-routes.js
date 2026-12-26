import { handleCheckpoints } from '../checkpoints.js';
import { handleTaskBoard } from '../task-board.js';
import { handleAgentComparison } from '../agent-comparison.js';
import { handleDelegationArchive } from '../delegation-archive.js';
import { handleRemoteWorkspaces } from '../remote-workspaces.js';
import { handleProjectBudgets } from '../project-budgets.js';
import { handleSessionHistory } from '../session-history.js';
import { handleWorktreeRisks } from '../worktree-risks.js';
import { handleGitApiRoute } from '../routes-git.js';

const LEGACY_WORKBENCH_ROUTES = [
  ['/api/checkpoints', handleCheckpoints],
  ['/api/tasks', handleTaskBoard],
  ['/api/agent-comparison', handleAgentComparison],
  ['/api/delegation-archive', handleDelegationArchive],
  ['/api/remote-workspaces', handleRemoteWorkspaces],
  ['/api/project-budgets', handleProjectBudgets],
  ['/api/session-history', handleSessionHistory],
  ['/api/worktree-risks', handleWorktreeRisks],
];

/**
 * Domain handlers still own their bodies and HTTP replies. Mounting them as
 * wildcard routes keeps the server's request pipeline entirely table-driven
 * while preserving their existing method handling and error payloads.
 */
export const routes = [
  ...LEGACY_WORKBENCH_ROUTES.map(([base, handler]) => ({
    method: '*',
    path: `${base}/*`,
    raw: true,
    handler: async (ctx) => {
      const handled = await handler({
        ...ctx,
        pathname: ctx.decodedPathname || ctx.pathname,
        onMutated: () => ctx.caches?.project?.clear?.(),
      });
      if (handled === false && !ctx.res.writableEnded) {
        ctx.sendJson(ctx.res, 404, { error: '接口不存在' });
      }
      return undefined;
    },
  })),
  {
    method: '*',
    path: '/api/git/*',
    raw: true,
    handler: async (ctx) => {
      const handled = await handleGitApiRoute({
        ...ctx,
        pathname: ctx.decodedPathname || ctx.pathname,
        onMutated: () => ctx.caches?.project?.clear?.(),
      });
      if (handled === false && !ctx.res.writableEnded) {
        ctx.sendJson(ctx.res, 404, { error: '接口不存在' });
      }
      return undefined;
    },
  },
];
