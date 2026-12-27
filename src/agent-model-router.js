import crypto from 'node:crypto';
import path from 'node:path';
import { createProtocolError } from './protocol.js';
import { createJsonStore } from './store/json-store.js';
import { familyOf, readModelPolicy } from './agents/model-policy.js';
import { modelEnvFor, modelLaunchArgs, routeRoleModel } from './capabilities/router.js';

const MAX_OUTCOMES = 500;
const ROLES = new Set(['planner', 'executor', 'reviewer', 'summarizer']);

function outcomeFile(configDir) {
  return path.join(configDir, 'agents', 'model-outcomes.json');
}

function outcomeStore(configDir) {
  return createJsonStore({
    file: outcomeFile(configDir),
    version: 1,
    defaults: { version: 1, outcomes: [] },
    validate(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.outcomes)) {
        throw Object.assign(new Error('模型结果文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return {
        version: 1,
        outcomes: raw.outcomes.filter((item) => item && typeof item.model === 'string').slice(-MAX_OUTCOMES),
      };
    },
  });
}

async function readOutcomes(configDir) {
  const data = await outcomeStore(configDir).read();
  return data.outcomes;
}

export async function recordModelOutcome({ configDir, model, role = 'executor', taskType = 'general', ok, durationMs = 0, escalated = false } = {}) {
  if (!configDir) throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录');
  if (typeof ok !== 'boolean') throw createProtocolError('INVALID_ARGUMENTS', 'ok 必须是布尔值', 400);
  const id = String(model || '').trim().slice(0, 200);
  if (!id) throw createProtocolError('INVALID_ARGUMENTS', '缺少模型 model');
  const cleanRole = ROLES.has(role) ? role : 'executor';
  const record = {
    id: `mo_${crypto.randomBytes(6).toString('hex')}`,
    at: Date.now(),
    model: id,
    role: cleanRole,
    taskType: String(taskType || 'general').trim().slice(0, 80) || 'general',
    ok,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    escalated: escalated === true,
  };
  await outcomeStore(configDir).update((current) => {
    current.outcomes.push(record);
    current.outcomes = current.outcomes.slice(-MAX_OUTCOMES);
    return current;
  });
  return { ok: true, outcome: record };
}

function modelStats(outcomes) {
  const stats = new Map();
  for (const item of outcomes) {
    const key = `${item.role}\u0000${item.taskType}\u0000${item.model}`;
    const current = stats.get(key) || { attempts: 0, ok: 0, totalMs: 0 };
    current.attempts += 1;
    if (item.ok) current.ok += 1;
    current.totalMs += Number(item.durationMs) || 0;
    stats.set(key, current);
  }
  return stats;
}

/**
 * Adaptive model selection on top of the role policy: policy order provides
 * the candidate pool, historical outcomes re-rank candidates, and escalation
 * avoids the cheapest/first candidate when a prior attempt failed.
 */
export async function routeAdaptiveModel({
  configDir, env = process.env, role = 'executor', adapterId = null, executorModel = '',
  taskType = 'general', escalate = false, difficulty = 'auto', excludeModels = [], providers = null,
} = {}) {
  if (!configDir) throw createProtocolError('INVALID_ARGUMENTS', '未配置数据目录');
  const cleanRole = ROLES.has(role) ? role : 'executor';
  const base = await routeRoleModel({ configDir, env, role: cleanRole, adapterId, executorModel, providers });
  if (!base.enabled) return { ...base, adaptive: { enabled: false, reason: 'policy-disabled' } };
  const policy = await readModelPolicy(configDir);
  const outcomes = await readOutcomes(configDir);
  const stats = modelStats(outcomes);
  const excluded = new Set((Array.isArray(excludeModels) ? excludeModels : []).map((item) => String(item)));
  const candidates = [];
  const seen = new Set();
  for (const [index, candidate] of (base.candidates || []).entries()) {
    if (!candidate?.model || seen.has(candidate.model) || excluded.has(candidate.model)) continue;
    seen.add(candidate.model);
    const stat = stats.get(`${cleanRole}\u0000${taskType}\u0000${candidate.model}`) || { attempts: 0, ok: 0, totalMs: 0 };
    const successRate = stat.attempts ? stat.ok / stat.attempts : 0.5;
    const avgMs = stat.attempts ? stat.totalMs / stat.attempts : 0;
    let score = Math.max(0, 100 - index * 12) + successRate * 50;
    if (stat.attempts >= 2) score += (successRate - 0.5) * 30;
    if (avgMs > 120000) score -= 10;
    if (escalate && index === 0 && (base.candidates || []).length > 1) score -= 40;
    if (difficulty === 'high' && index > 0) score += 8;
    candidates.push({
      ...candidate,
      family: familyOf(candidate.model),
      attempts: stat.attempts,
      policyRank: index,
      successRate: stat.attempts ? Math.round(successRate * 1000) / 10 : null,
      avgMs: stat.attempts ? Math.round(avgMs) : null,
      score: Math.round(score * 10) / 10,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0] || null;
  const policyRole = policy.roles?.[cleanRole] || {};
  const launchArgs = modelLaunchArgs(adapterId, chosen?.model || '');
  const launchEnv = modelEnvFor(adapterId, chosen?.model || '');
  return {
    ...base,
    model: chosen?.model || null,
    provider: chosen?.provider || null,
    family: chosen ? familyOf(chosen.model) : null,
    source: chosen ? 'adaptive' : 'none',
    args: launchArgs,
    env: launchEnv,
    supported: Boolean(launchArgs.length || Object.keys(launchEnv).length),
    candidates,
    adaptive: {
      enabled: true,
      role: cleanRole,
      taskType,
      escalate: escalate === true,
      difficulty,
      policyDefault: policyRole.model || null,
      selectedScore: chosen?.score ?? null,
      excluded: [...excluded],
      reasons: chosen
        ? [`policyRank=${chosen.policyRank}`, `history=${chosen.attempts ? `${Math.round(chosen.successRate)}%/${chosen.attempts}` : 'none'}`, escalate ? 'escalation=true' : 'escalation=false']
        : ['no-candidates'],
    },
  };
}
