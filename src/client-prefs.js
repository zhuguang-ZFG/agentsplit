import { createJsonStore } from './store/json-store.js';

export const MAX_RECENT_PROJECTS = 8;
const MAX_PATH_CHARS = 1024;

function cleanPath(value) {
  return typeof value === 'string'
    ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, MAX_PATH_CHARS)
    : '';
}

export function normalizeClientPrefs(raw, { platform = process.platform } = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const seen = new Set();
  const recentCwds = [];
  for (const item of Array.isArray(input.recentCwds) ? input.recentCwds : []) {
    const value = cleanPath(item);
    if (!value) continue;
    const key = platform === 'win32' ? value.toLowerCase() : value;
    if (seen.has(key)) continue;
    seen.add(key);
    recentCwds.push(value);
    if (recentCwds.length >= MAX_RECENT_PROJECTS) break;
  }
  return { projectPath: cleanPath(input.projectPath), recentCwds };
}

function clientPrefsStore(filePath, options) {
  return createJsonStore({
    file: filePath,
    version: 1,
    defaults: () => ({}),
    // Reads are tolerant: a corrupt file is left untouched (never quarantined)
    // so the next write cannot silently replace data the user may want to fix.
    quarantine: false,
    validate: (value) => ({
      version: Number.isInteger(value?.version) ? value.version : 1,
      ...normalizeClientPrefs(value, options),
    }),
  });
}

export async function readClientPrefs(filePath, options = {}) {
  try {
    return normalizeClientPrefs(await clientPrefsStore(filePath, options).read(), options);
  } catch {
    return normalizeClientPrefs(null, options);
  }
}

export async function writeClientPrefs(filePath, input, options = {}) {
  const prefs = normalizeClientPrefs(input, options);
  await clientPrefsStore(filePath, options).write(prefs);
  return prefs;
}
