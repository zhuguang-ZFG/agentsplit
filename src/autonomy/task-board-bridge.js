import { handleTaskBoard } from '../task-board.js';

/**
 * Adapts the existing task-board HTTP handler to an in-process service call so
 * the orchestrator reuses its exact validation, worktree, budget and dispatch
 * semantics without performing loopback HTTP or duplicating code.
 */
export function createTaskBoardBridge({ configDir, manager, env = process.env, run, onMutated } = {}) {
  return async function callTaskBoard(method, pathname, body, query = {}) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
    }
    const suffix = search.toString() ? `?${search.toString()}` : '';
    const url = new URL(`http://127.0.0.1${pathname}${suffix}`);
    let statusCode = 0;
    let payload = null;
    const res = { writableEnded: false };
    const sendJson = (_res, status, data) => {
      statusCode = status;
      payload = data;
      res.writableEnded = true;
    };
    await handleTaskBoard({
      pathname,
      method,
      url,
      req: {},
      res,
      configDir,
      manager,
      env,
      run,
      readJsonBody: async () => body ?? {},
      sendJson,
      onMutated,
    });
    if (statusCode >= 400) {
      throw Object.assign(new Error(payload?.error || `任务看板调用失败（${statusCode}）`), {
        status: statusCode,
        code: payload?.code || 'TASK_BOARD_ERROR',
        details: payload,
      });
    }
    return payload;
  };
}
