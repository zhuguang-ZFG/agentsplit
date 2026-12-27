import fs from 'node:fs';
import path from 'node:path';
import { createJsonStore } from '../store/json-store.js';

export const MODEL_ROLES = Object.freeze(['planner', 'executor', 'reviewer', 'summarizer']);
const MODEL_ID_RE = /^[A-Za-z0-9_.@+:/[\]-]{1,200}$/;
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
const PROFILE_NAME_RE = /^[^\-/\\\r\n][^/\\\r\n]{0,59}$/;

const FAMILY_TOKENS = [
  ['claude', 'anthropic'], ['opus', 'anthropic'], ['sonnet', 'anthropic'], ['haiku', 'anthropic'],
  ['gpt', 'openai'], ['o1', 'openai'], ['o3', 'openai'], ['o4', 'openai'], ['codex', 'openai'],
  ['gemini', 'google'], ['gemma', 'google'], ['palm', 'google'],
  ['qwen', 'alibaba'], ['kimi', 'moonshot'], ['deepseek', 'deepseek'], ['glm', 'zhipu'],
  ['llama', 'meta'], ['mistral', 'mistral'], ['mixtral', 'mistral'], ['grok', 'xai'],
  ['command', 'cohere'], ['phi', 'microsoft'],
];

/** Coarse model family used to keep reviewer and executor from self-reviewing. */
export function familyOf(model) {
  const text = String(model || '').trim().toLowerCase();
  if (!text) return 'unknown';
  const slash = text.indexOf('/');
  if (slash > 0) {
    const prefix = text.slice(0, slash);
    for (const [token, family] of FAMILY_TOKENS) {
      if (prefix.includes(token)) return family;
    }
    if (PROVIDER_ID_RE.test(prefix)) return prefix;
  }
  for (const [token, family] of FAMILY_TOKENS) {
    if (text.includes(token)) return family;
  }
  return 'unknown';
}

function roleDefaults(role) {
  return { model: '', provider: '', profile: '', differentFamily: role === 'reviewer' };
}

function defaults() {
  return {
    enabled: true,
    roles: Object.fromEntries(MODEL_ROLES.map((role) => [role, roleDefaults(role)])),
    fallback: { enabled: true, roles: ['planner', 'reviewer'] },
  };
}

function cleanModel(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (!MODEL_ID_RE.test(text)) throw Object.assign(new Error(`模型 ID 不合法：${text.slice(0, 80)}`), { status: 400, code: 'INVALID_MODEL' });
  return text;
}

function cleanProvider(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (!PROVIDER_ID_RE.test(text)) throw Object.assign(new Error('Provider ID 不合法'), { status: 400, code: 'INVALID_PROVIDER' });
  return text;
}

function cleanProfile(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (!PROFILE_NAME_RE.test(text)) throw Object.assign(new Error('Profile 名称不合法'), { status: 400, code: 'INVALID_PROFILE' });
  return text;
}

function normalizeRole(raw, role) {
  const base = roleDefaults(role);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  return {
    model: cleanModel(raw.model),
    provider: cleanProvider(raw.provider),
    profile: cleanProfile(raw.profile),
    differentFamily: role === 'reviewer' ? raw.differentFamily !== false : false,
  };
}

function normalizePolicy(raw) {
  const base = defaults();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      !raw.roles || typeof raw.roles !== 'object' || Array.isArray(raw.roles) ||
      !raw.fallback || typeof raw.fallback !== 'object' || Array.isArray(raw.fallback)) {
    throw Object.assign(new Error('模型策略文件结构不合法'), { code: 'STORE_CORRUPT' });
  }
  const roles = raw.roles;
  return {
    version: raw.version,
    enabled: raw.enabled !== false,
    roles: Object.fromEntries(MODEL_ROLES.map((role) => [role, normalizeRole(roles[role], role)])),
    fallback: {
      enabled: raw.fallback?.enabled !== false,
      roles: Array.isArray(raw.fallback?.roles)
        ? raw.fallback.roles.filter((role) => MODEL_ROLES.includes(role)).slice(0, MODEL_ROLES.length)
        : base.fallback.roles,
    },
  };
}

export function modelPolicyFile(configDir) {
  return path.join(configDir, 'agents', 'model-policy.json');
}

function storeFor(configDir) {
  return createJsonStore({
    file: modelPolicyFile(configDir),
    version: 1,
    defaults: defaults(),
    validate: normalizePolicy,
  });
}

export async function readModelPolicy(configDir) {
  const data = await storeFor(configDir).read();
  return normalizePolicy(data);
}

/** Synchronous policy read for the spawn hot path; corrupt/missing files use safe defaults. */
export function readModelPolicySync(configDir) {
  if (!configDir) return defaults();
  try {
    return normalizePolicy(JSON.parse(fs.readFileSync(modelPolicyFile(configDir), 'utf8')));
  } catch {
    return defaults();
  }
}

export async function updateModelPolicy(configDir, patch) {
  const store = storeFor(configDir);
  return store.update((current) => {
    const base = normalizePolicy(current);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Object.assign(new Error('modelPolicy 必须是对象'), { status: 400, code: 'INVALID_MODEL_POLICY' });
    }
    const next = { ...base, roles: { ...base.roles }, fallback: { ...base.fallback } };
    if (patch.enabled !== undefined) next.enabled = patch.enabled !== false;
    if (patch.roles && typeof patch.roles === 'object' && !Array.isArray(patch.roles)) {
      for (const role of MODEL_ROLES) {
        if (!(role in patch.roles)) continue;
        next.roles[role] = normalizeRole({ ...base.roles[role], ...patch.roles[role] }, role);
      }
    }
    if (patch.fallback && typeof patch.fallback === 'object' && !Array.isArray(patch.fallback)) {
      if (patch.fallback.enabled !== undefined) next.fallback.enabled = patch.fallback.enabled !== false;
      if (Array.isArray(patch.fallback.roles)) {
        next.fallback.roles = patch.fallback.roles.filter((role) => MODEL_ROLES.includes(role));
      }
    }
    return next;
  });
}

export async function resetModelPolicy(configDir) {
  const store = storeFor(configDir);
  return store.update(() => defaults());
}
