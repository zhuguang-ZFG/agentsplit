// Single source of truth for cross-process protocol identifiers and error codes.
// Both the Node server and MCP bridge import from here. Keep this file dependency-free
// so it can also be served to browser clients if needed.

export const PROTOCOL_VERSION = 1;
export const WS_PROTOCOL_VERSION = 2;

export const ROUTES = {
  verify: '/api/verify',
  applyPatch: '/api/apply-patch',
  goals: '/api/goals',
  goal: '/api/goals/:id',
  goalPlan: '/api/goals/:id/plan',
  goalPlanApprove: '/api/goals/:id/plan/approve',
  goalRuns: '/api/goals/:id/runs',
  runs: '/api/runs',
  run: '/api/runs/:id',
  runAction: '/api/runs/:id/:action',
  runEvents: '/api/runs/:id/events',
  decisions: '/api/decisions',
  decisionAnswer: '/api/decisions/:id/answer',
};

export const SERVER_EVENTS = [
  'hello', 'sync', 'presence', 'replay', 'output', 'pane',
  'pane-removed', 'pane-reset', 'clipboard-write', 'clipboard-read', 'error', 'input-rejected',
];

export const CLIENT_EVENTS = ['attach', 'input', 'resize', 'ping', 'hello'];

export const ERROR_CODES = {
  INVALID_ARGUMENTS: { status: 400, message: '参数无效' },
  NOT_FOUND: { status: 404, message: '资源不存在' },
  METHOD_NOT_ALLOWED: { status: 405, message: '不支持的请求方法' },
  INSUFFICIENT_SCOPE: { status: 403, message: '令牌权限不足' },
  PATCH_CONFLICT: { status: 409, message: '补丁上下文不匹配，无法安全应用' },
  VERIFY_COMMAND_FORBIDDEN: { status: 400, message: '验证命令包含不允许的操作' },
  PLAN_SCHEMA: { status: 400, message: '计划格式无效' },
  PLAN_INVALID: { status: 422, message: '计划未通过校验' },
  PLAN_NOT_APPROVED: { status: 409, message: '计划尚未批准' },
  GOAL_NOT_FOUND: { status: 404, message: '目标不存在' },
  RUN_NOT_FOUND: { status: 404, message: '运行实例不存在' },
  RUN_CONFLICT: { status: 409, message: '运行状态不允许该操作' },
  DECISION_NOT_FOUND: { status: 404, message: '决策不存在' },
  DECISION_CLOSED: { status: 409, message: '决策已处理' },
  MEMORY_SECRET: { status: 400, message: '记忆内容疑似包含密钥或凭据，已拒绝' },
  STORE_VERSION: { status: 409, message: '数据版本不兼容' },
};

export function createProtocolError(code, message, status, details) {
  const preset = ERROR_CODES[code] || {};
  return Object.assign(new Error(message || preset.message || code), {
    status: status || preset.status || 400,
    code,
    details,
  });
}
