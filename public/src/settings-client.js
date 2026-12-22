export function normalizeTerminalCursorStyle(value) {
  return ['bar', 'block', 'underline'].includes(value) ? value : 'bar';
}

export function clampTerminalScrollback(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(1000, Math.min(50000, Math.round(n))) : 8000;
}

export function clampCommandNotifyThresholdMs(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(1000, Math.min(3600000, Math.round(n))) : 10000;
}

export function normalizeEmbitDefaultClient(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawModel = typeof input.model === 'string' ? input.model.trim() : '';
  const model = /^[A-Za-z0-9_.@+:/[\]-]{1,200}$/.test(rawModel) ? rawModel : '';
  let baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) baseUrl = '';
    } catch {
      baseUrl = '';
    }
  }
  const providerType = ['openai', 'openai_responses', 'kimi', 'anthropic'].includes(input.providerType)
    ? input.providerType
    : 'openai';
  const rawKeyEnv = typeof input.apiKeyEnv === 'string' ? input.apiKeyEnv.trim() : '';
  const apiKeyEnv = /^[A-Z_][A-Z0-9_]{1,60}$/.test(rawKeyEnv) ? rawKeyEnv : 'EMBIT_API_KEY';
  const sourceProject = typeof input.sourceProject === 'string' ? input.sourceProject.trim().slice(0, 1024) : '';
  return { model, baseUrl, providerType, apiKeyEnv, sourceProject };
}
