import { createProtocolError } from '../protocol.js';
import { recordOutcomeExperience } from '../capabilities/experience.js';
import { sendAgentMessage, listAgentMessages, ackAgentMessage, clearAckedMessages } from '../agent-collab.js';
import { buildAgentMetrics, saveEvalSnapshot, listEvalSnapshots, compareEvalSnapshots } from '../agent-metrics.js';
import { routeAdaptiveModel, recordModelOutcome } from '../agent-model-router.js';

function optionalString(value, max = 200) {
  if (value === undefined || value === null || value === '') return '';
  return String(value).trim().slice(0, max);
}

function limitOf(value, fallback, max = 200) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(1, Math.min(max, parsed)) : fallback;
}

export const routes = [
  {
    method: 'POST', path: '/api/experience',
    handler: ({ body, configDir }) => recordOutcomeExperience({
      configDir,
      projectPath: body?.projectPath || body?.path || '',
      text: body?.text || body?.summary || '',
      kind: optionalString(body?.kind, 40) || 'fact',
      confidence: body?.confidence,
      ttlMs: body?.ttlMs,
      source: optionalString(body?.source, 80) || 'agent',
    }),
  },
  {
    method: 'POST', path: '/api/agent-collab/messages',
    handler: ({ body, configDir, res }) => {
      return sendAgentMessage(configDir, body || {}).then((result) => ({ status: 201, data: result }));
    },
  },
  {
    method: 'GET', path: '/api/agent-collab/messages',
    handler: ({ query, configDir }) => listAgentMessages(configDir, {
      to: query.get('to') || '',
      from: query.get('from') || '',
      status: query.get('status') || '',
      limit: limitOf(query.get('limit'), 50),
    }),
  },
  {
    method: 'POST', path: '/api/agent-collab/messages/:id/ack',
    handler: ({ params, configDir }) => ackAgentMessage(configDir, params.id),
  },
  {
    method: 'DELETE', path: '/api/agent-collab/messages',
    handler: ({ query, configDir }) => clearAckedMessages(configDir, { to: query.get('to') || '' }),
  },
  {
    method: 'GET', path: '/api/agent-metrics',
    handler: ({ query, configDir }) => buildAgentMetrics({
      configDir,
      projectPath: query.get('path') || query.get('projectPath') || '',
      limit: limitOf(query.get('limit'), 500, 1000),
    }),
  },
  {
    method: 'POST', path: '/api/agent-metrics/snapshots',
    handler: ({ body, configDir }) => saveEvalSnapshot({
      configDir,
      name: body?.name || '',
      projectPath: body?.path || body?.projectPath || '',
      pretty: body?.pretty === true,
    }),
  },
  {
    method: 'GET', path: '/api/agent-metrics/snapshots',
    handler: ({ query, configDir }) => listEvalSnapshots({
      configDir,
      limit: limitOf(query.get('limit'), 20, 50),
    }),
  },
  {
    method: 'GET', path: '/api/agent-metrics/compare',
    handler: ({ query, configDir }) => {
      const baseId = optionalString(query.get('a') || query.get('base'), 80);
      const targetId = optionalString(query.get('b') || query.get('target'), 80);
      if (!baseId || !targetId) throw createProtocolError('INVALID_ARGUMENTS', '需要 a 与 b 两个快照 ID');
      return compareEvalSnapshots({ configDir, baseId, targetId });
    },
  },
  {
    method: 'POST', path: '/api/model-route',
    handler: ({ body, configDir, env }) => routeAdaptiveModel({
      configDir,
      env,
      role: body?.role || 'executor',
      adapterId: body?.adapterId || null,
      executorModel: body?.executorModel || '',
      taskType: body?.taskType || 'general',
      escalate: body?.escalate === true,
      difficulty: body?.difficulty || 'auto',
      excludeModels: Array.isArray(body?.excludeModels) ? body.excludeModels : [],
    }),
  },
  {
    method: 'POST', path: '/api/model-outcome',
    handler: ({ body, configDir }) => recordModelOutcome({
      configDir,
      model: body?.model,
      role: body?.role || 'executor',
      taskType: body?.taskType || 'general',
      ok: body?.ok,
      durationMs: body?.durationMs,
      escalated: body?.escalated === true || body?.escalate === true,
    }),
  },
];

export function start() {
  return () => {};
}
