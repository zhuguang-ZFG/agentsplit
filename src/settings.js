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

export const DEFAULT_SETTINGS = Object.freeze({
  notificationsEnabled: true,
  notifyOnlyWhenUnfocused: true,
  notificationSound: true,
  terminalFontSize: 13,
  magpieAutoStart: true,
  shortcuts: DEFAULT_SHORTCUTS,
});

export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fontSize = Number(input.terminalFontSize);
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
    magpieAutoStart:
      input.magpieAutoStart === undefined ? DEFAULT_SETTINGS.magpieAutoStart : Boolean(input.magpieAutoStart),
    shortcuts: normalizeShortcuts(input.shortcuts),
  };
}

export async function readSettings(filePath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    return normalizeSettings(parsed);
  } catch {
    return { ...DEFAULT_SETTINGS, shortcuts: { ...DEFAULT_SHORTCUTS } };
  }
}

export async function writeSettings(filePath, patch = {}) {
  const current = await readSettings(filePath);
  const cleanPatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const mergedShortcuts =
    cleanPatch.shortcuts && typeof cleanPatch.shortcuts === 'object' && !Array.isArray(cleanPatch.shortcuts)
      ? { ...(current.shortcuts || DEFAULT_SHORTCUTS), ...cleanPatch.shortcuts }
      : current.shortcuts;
  const next = normalizeSettings({ ...current, ...cleanPatch, shortcuts: mergedShortcuts });
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, filePath);
  return next;
}
