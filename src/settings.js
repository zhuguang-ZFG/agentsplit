import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_SHORTCUTS = Object.freeze({
  commandPalette: 'Ctrl+Shift+P',
  projectSearch: 'Ctrl+Shift+S',
  newPane: 'Ctrl+Shift+N',
  newShell: 'Ctrl+Shift+T',
  nextPane: 'Ctrl+Shift+ArrowRight',
  prevPane: 'Ctrl+Shift+ArrowLeft',
  paneSearch: 'Ctrl+Shift+F',
  toggleBroadcast: 'Ctrl+Shift+U',
  closePane: 'Ctrl+Shift+X',
  restartPane: 'Ctrl+Shift+E',
  maximizePane: 'Ctrl+Shift+M',
  toggleSidebar: 'Ctrl+Shift+B',
});

const SHORTCUT_ACTIONS = [
  'commandPalette',
  'projectSearch',
  'newPane',
  'newShell',
  'nextPane',
  'prevPane',
  'paneSearch',
  'toggleBroadcast',
  'closePane',
  'restartPane',
  'maximizePane',
  'toggleSidebar',
];
const SHORTCUT_RE =
  /^(?:(?:Ctrl|Alt|Shift|Meta)\+){1,4}(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab|Space|Backspace|Delete|Insert)$/;

export function normalizeShortcutValue(value, fallback) {
  const text = String(value || '').trim();
  if (!text) return fallback;
  const rawParts = text.split('+').map((part) => part.trim());
  if (rawParts.some((part) => !part)) return fallback;
  const parts = rawParts;
  if (parts.length < 2) return fallback;
  const key = parts.pop();
  const modifiers = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    const mapped =
      lower === 'ctrl' || lower === 'control'
        ? 'Ctrl'
        : lower === 'alt' || lower === 'option'
          ? 'Alt'
          : lower === 'shift'
            ? 'Shift'
            : lower === 'meta' || lower === 'cmd' || lower === 'command'
              ? 'Meta'
              : '';
    if (!mapped) return fallback;
    if (!modifiers.includes(mapped)) modifiers.push(mapped);
  }
  const ordered = ['Ctrl', 'Alt', 'Shift', 'Meta'].filter((item) => modifiers.includes(item));
  const keyText = key.length === 1 ? key.toUpperCase() : key === 'Esc' ? 'Escape' : key === 'Space' ? 'Space' : key;
  const normalized = [...ordered, keyText].join('+');
  if (!SHORTCUT_RE.test(normalized)) return fallback;
  return normalized;
}

export function normalizeShortcuts(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const result = {};
  for (const action of SHORTCUT_ACTIONS) {
    result[action] = normalizeShortcutValue(input[action], DEFAULT_SHORTCUTS[action]);
  }
  return result;
}

export const DEFAULT_EMBIT_DEFAULT = Object.freeze({
  model: '',
  baseUrl: '',
  providerType: 'openai',
  apiKeyEnv: 'EMBIT_API_KEY',
  sourceProject: '',
});

const EMBIT_MODEL_RE = /^[A-Za-z0-9_.@+:/[\]-]{1,200}$/;
const EMBIT_PROVIDERS = new Set(['openai', 'openai_responses', 'kimi', 'anthropic']);
const EMBIT_KEY_ENV_RE = /^[A-Z_][A-Z0-9_]{1,60}$/;

export function normalizeEmbitDefault(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawModel = typeof input.model === 'string' ? input.model.trim() : '';
  const model = EMBIT_MODEL_RE.test(rawModel) ? rawModel : '';
  let baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) baseUrl = '';
    } catch {
      baseUrl = '';
    }
  }
  const providerType = EMBIT_PROVIDERS.has(input.providerType) ? input.providerType : 'openai';
  const rawKeyEnv = typeof input.apiKeyEnv === 'string' ? input.apiKeyEnv.trim() : '';
  const apiKeyEnv = EMBIT_KEY_ENV_RE.test(rawKeyEnv) ? rawKeyEnv : 'EMBIT_API_KEY';
  const sourceProject =
    typeof input.sourceProject === 'string' ? input.sourceProject.trim().slice(0, 1024) : '';
  return { model, baseUrl, providerType, apiKeyEnv, sourceProject };
}

const TERMINAL_CURSOR_STYLES = new Set(['bar', 'block', 'underline']);

export const DEFAULT_SETTINGS = Object.freeze({
  notificationsEnabled: true,
  notifyOnlyWhenUnfocused: true,
  notificationSound: true,
  terminalFontSize: 13,
  terminalCursorStyle: 'bar',
  terminalCursorBlink: true,
  terminalScrollback: 8000,
  confirmMultilinePaste: true,
  copyOnSelect: false,
  magpieAutoStart: true,
  shortcuts: DEFAULT_SHORTCUTS,
  embitDefault: DEFAULT_EMBIT_DEFAULT,
});

export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fontSize = Number(input.terminalFontSize);
  const scrollback = Number(input.terminalScrollback);
  return {
    notificationsEnabled:
      input.notificationsEnabled === undefined ? DEFAULT_SETTINGS.notificationsEnabled : Boolean(input.notificationsEnabled),
    notifyOnlyWhenUnfocused:
      input.notifyOnlyWhenUnfocused === undefined
        ? DEFAULT_SETTINGS.notifyOnlyWhenUnfocused
        : Boolean(input.notifyOnlyWhenUnfocused),
    notificationSound:
      input.notificationSound === undefined
        ? DEFAULT_SETTINGS.notificationSound
        : Boolean(input.notificationSound),
    terminalFontSize: Number.isFinite(fontSize)
      ? Math.max(10, Math.min(22, Math.round(fontSize)))
      : DEFAULT_SETTINGS.terminalFontSize,
    terminalCursorStyle: TERMINAL_CURSOR_STYLES.has(input.terminalCursorStyle)
      ? input.terminalCursorStyle
      : DEFAULT_SETTINGS.terminalCursorStyle,
    terminalCursorBlink:
      input.terminalCursorBlink === undefined
        ? DEFAULT_SETTINGS.terminalCursorBlink
        : Boolean(input.terminalCursorBlink),
    terminalScrollback: Number.isFinite(scrollback)
      ? Math.max(1000, Math.min(50000, Math.round(scrollback)))
      : DEFAULT_SETTINGS.terminalScrollback,
    confirmMultilinePaste:
      input.confirmMultilinePaste === undefined
        ? DEFAULT_SETTINGS.confirmMultilinePaste
        : Boolean(input.confirmMultilinePaste),
    copyOnSelect:
      input.copyOnSelect === undefined ? DEFAULT_SETTINGS.copyOnSelect : Boolean(input.copyOnSelect),
    magpieAutoStart:
      input.magpieAutoStart === undefined ? DEFAULT_SETTINGS.magpieAutoStart : Boolean(input.magpieAutoStart),
    shortcuts: normalizeShortcuts(input.shortcuts),
    embitDefault: normalizeEmbitDefault(input.embitDefault),
  };
}

export async function readSettings(filePath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    return normalizeSettings(parsed);
  } catch {
    return {
      ...DEFAULT_SETTINGS,
      shortcuts: { ...DEFAULT_SHORTCUTS },
      embitDefault: { ...DEFAULT_EMBIT_DEFAULT },
    };
  }
}

export async function writeSettings(filePath, patch = {}) {
  const current = await readSettings(filePath);
  const cleanPatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const mergedShortcuts =
    cleanPatch.shortcuts && typeof cleanPatch.shortcuts === 'object' && !Array.isArray(cleanPatch.shortcuts)
      ? { ...(current.shortcuts || DEFAULT_SHORTCUTS), ...cleanPatch.shortcuts }
      : current.shortcuts;
  const mergedEmbitDefault =
    cleanPatch.embitDefault && typeof cleanPatch.embitDefault === 'object' && !Array.isArray(cleanPatch.embitDefault)
      ? { ...(current.embitDefault || DEFAULT_EMBIT_DEFAULT), ...cleanPatch.embitDefault }
      : current.embitDefault;
  const next = normalizeSettings({
    ...current,
    ...cleanPatch,
    shortcuts: mergedShortcuts,
    embitDefault: mergedEmbitDefault,
  });
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, filePath);
  return next;
}
