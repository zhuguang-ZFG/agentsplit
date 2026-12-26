import { listMagpieProviders } from '../magpie.js';
import { MODEL_ROLES, familyOf, readModelPolicy, readModelPolicySync } from '../agents/model-policy.js';

// Adapters whose CLI accepts an explicit model flag. Other adapters degrade to
// "no model injection" instead of pretending the model was applied.
export const ROLE_MODEL_FLAGS = Object.freeze({
  claude: '--model',
  codex: '-m',
  omp: '--model',
});

const MODEL_ENV = Object.freeze({ opencode: 'OPENCODE_MODEL', embit: 'EMBIT_MODEL' });

export function modelLaunchArgs(adapterId, model) {
  const flag = ROLE_MODEL_FLAGS[adapterId];
  const id = String(model || '').trim();
  return flag && id ? [flag, id] : [];
}

export function modelEnvFor(adapterId, model) {
  const key = MODEL_ENV[adapterId];
  const id = String(model || '').trim();
  return key && id ? { [key]: id } : {};
}

function inferProvider(model, providers) {
  const text = String(model || '');
  const slash = text.indexOf('/');
  if (slash > 0) return text.slice(0, slash);
  for (const provider of providers || []) {
    if (Array.isArray(provider.models) && provider.models.includes(text)) return provider.id;
  }
  return '';
}

function candidateList(policyRole, providers) {
  const candidates = [];
  const push = (model, provider, source) => {
    const id = String(model || '').trim();
    if (!id) return;
    if (candidates.some((item) => item.model === id)) return;
    candidates.push({ model: id, provider: String(provider || ''), source });
  };
  if (policyRole.model) push(policyRole.model, policyRole.provider || inferProvider(policyRole.model, providers), 'policy');
  const scoped = policyRole.provider
    ? (providers || []).filter((provider) => provider.id === policyRole.provider)
    : providers || [];
  for (const provider of scoped) {
    for (const model of Array.isArray(provider.models) ? provider.models : []) {
      push(model, provider.id, 'provider');
    }
  }
  return candidates;
}

/**
 * Resolve the model for one role. Reviewer routing enforces a different model
 * family from the executor when policy asks for it; when no different-family
 * candidate exists it falls back to the best available candidate and reports a
 * warning instead of silently self-reviewing.
 */
export async function routeRoleModel({
  configDir,
  env = process.env,
  role,
  adapterId = null,
  executorModel = '',
  providers = null,
} = {}) {
  const cleanRole = MODEL_ROLES.includes(role) ? role : 'executor';
  const policy = await readModelPolicy(configDir);
  const rolePolicy = policy.roles?.[cleanRole] || { model: '', provider: '', profile: '', differentFamily: false };
  if (!policy.enabled) {
    return {
      enabled: false, role: cleanRole, adapterId: adapterId || null, model: null, provider: null,
      family: null, supported: false, args: [], env: {}, candidates: [], warnings: ['model-policy-disabled'],
      differentFamily: false, profile: rolePolicy.profile || '',
    };
  }
  const providerList = Array.isArray(providers) ? providers : listMagpieProviders({ env }).providers;
  let candidates = candidateList(rolePolicy, providerList);
  const warnings = [];
  const executorFamily = cleanRole === 'reviewer' && rolePolicy.differentFamily && executorModel
    ? familyOf(executorModel)
    : '';
  if (executorFamily) {
    const filtered = candidates.filter((candidate) => {
      const family = familyOf(candidate.model);
      return family === 'unknown' || family !== executorFamily;
    });
    if (filtered.length) candidates = filtered;
    else if (candidates.length) warnings.push(`没有与执行模型（${executorModel} / ${executorFamily}）不同家族的候选，退回同家族模型`);
    else warnings.push('没有可用的评审模型候选');
  }
  const chosen = candidates[0] || null;
  const args = modelLaunchArgs(adapterId, chosen?.model || '');
  const envOverrides = modelEnvFor(adapterId, chosen?.model || '');
  return {
    enabled: true,
    role: cleanRole,
    adapterId: adapterId || null,
    model: chosen?.model || null,
    provider: chosen?.provider || null,
    family: chosen ? familyOf(chosen.model) : null,
    source: chosen?.source || 'none',
    supported: Boolean(args.length || Object.keys(envOverrides).length),
    args,
    env: envOverrides,
    profile: rolePolicy.profile || '',
    differentFamily: Boolean(rolePolicy.differentFamily),
    executorFamily: executorFamily || null,
    candidates: candidates.slice(0, 20),
    warnings,
  };
}

/**
 * Synchronous best-effort route used when spawning a pane. It never blocks on
 * Magpie and only returns a concrete model that the adapter can actually
 * receive via flag/env; policy files with no model are a no-op.
 */
export function routeRoleModelSync({ configDir, env = process.env, role, adapterId = null, executorModel = '' } = {}) {
  const cleanRole = MODEL_ROLES.includes(role) ? role : 'executor';
  const policy = readModelPolicySync(configDir);
  if (!policy.enabled) return null;
  const rolePolicy = policy.roles?.[cleanRole] || { model: '', provider: '' };
  if (!rolePolicy.model && !rolePolicy.provider) return null;
  let providers = [];
  try {
    const listed = listMagpieProviders({ env });
    providers = Array.isArray(listed?.providers) ? listed.providers : [];
  } catch {
    providers = [];
  }
  let candidates = candidateList(rolePolicy, providers);
  if (cleanRole === 'reviewer' && rolePolicy.differentFamily && executorModel) {
    const executorFamily = familyOf(executorModel);
    if (executorFamily && executorFamily !== 'unknown') {
      const different = candidates.filter((candidate) => {
        const family = familyOf(candidate.model);
        return family === 'unknown' || family !== executorFamily;
      });
      if (!different.length) return null;
      candidates = different;
    }
  }
  const chosen = candidates.find((candidate) => {
    if (!adapterId) return true;
    return modelLaunchArgs(adapterId, candidate.model).length > 0 || Object.keys(modelEnvFor(adapterId, candidate.model)).length > 0;
  }) || null;
  if (!chosen) return null;
  return {
    role: cleanRole,
    model: chosen.model,
    provider: chosen.provider,
    source: 'role-policy',
    differentFamily: Boolean(rolePolicy.differentFamily),
  };
}

/** Policy + Magpie inventory for the router UI. */
export async function routerStatus({ configDir, env = process.env } = {}) {
  const policy = await readModelPolicy(configDir);
  const providers = listMagpieProviders({ env });
  return {
    policy,
    providers: providers.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      modelCount: provider.modelCount,
      models: provider.models.slice(0, 40),
    })),
    providerError: providers.error || null,
    supportedAdapters: Object.keys(ROLE_MODEL_FLAGS),
    envAdapters: Object.keys(MODEL_ENV),
  };
}
