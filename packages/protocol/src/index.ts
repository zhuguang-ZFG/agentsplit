import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const WS_PROTOCOL_VERSION = 2;

export const SERVER_EVENTS = [
  'hello',
  'sync',
  'presence',
  'replay',
  'output',
  'pane',
  'pane-removed',
  'pane-reset',
  'clipboard-write',
  'clipboard-read',
  'error',
  'input-rejected',
] as const;

export const CLIENT_EVENTS = ['attach', 'input', 'resize', 'ping', 'hello'] as const;

export type ServerEvent = (typeof SERVER_EVENTS)[number];
export type ClientEvent = (typeof CLIENT_EVENTS)[number];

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
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export const ROUTES = {
  health: '/healthz',
  state: '/api/v1/state',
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
} as const;

export const errorResponseSchema = z.object({
  error: z.string().min(1),
  code: z.string().min(1).optional(),
  details: z.unknown().optional(),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.literal('agentsplit'),
  protocolVersion: z.number().int().positive(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const stateSnapshotSchema = z.object({
  stateVersion: z.number().int().nonnegative(),
  attentionVersion: z.number().int().nonnegative(),
  protocolVersion: z.number().int().positive(),
});
export type StateSnapshot = z.infer<typeof stateSnapshotSchema>;

export const wsHelloSchema = z.object({
  type: z.literal('hello'),
  wsProtocolVersion: z.number().int().positive(),
  capabilities: z.array(z.string().min(1)).default([]),
});
export type WsHello = z.infer<typeof wsHelloSchema>;
