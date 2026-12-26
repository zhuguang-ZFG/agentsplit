import path from 'node:path';
import { createJsonStore } from './store/json-store.js';
import { normalizeWebhookFormat, validateWebhookUrl } from './webhook.js';
import { normalizeRemoteTarget } from './remote-terminals.js';
import { storeSecret, resolveSecret, deleteSecret } from './secret-store.js';

export const DEFAULT_SHORTCUTS = Object.freeze({
  commandPalette: 'Ctrl+Shift+P',
  projectSearch: 'Ctrl+Shift+S',
  quickOpen: 'Ctrl+Shift+O',
  newPane: 'Ctrl+Shift+N',
  newShell: 'Ctrl+Shift+T',
  nextPane: 'Ctrl+Shift+ArrowRight',
  nextAttention: 'Ctrl+Shift+Y',
  prevPane: 'Ctrl+Shift+ArrowLeft',
  paneSearch: 'Ctrl+Shift+F',
  toggleBroadcast: 'Ctrl+Shift+U',
  closePane: 'Ctrl+Shift+X',
  restartPane: 'Ctrl+Shift+E',
  maximizePane: 'Ctrl+Shift+M',
  toggleSidebar: 'Ctrl+Shift+B',
  prevCommand: 'Ctrl+Shift+ArrowUp',
  nextCommand: 'Ctrl+Shift+ArrowDown',
});

const SHORTCUT_ACTIONS = [
  'commandPalette',
  'projectSearch',
  'quickOpen',
  'newPane',
  'newShell',
  'nextPane',
  'nextAttention',
  'prevPane',
  'paneSearch',
  'toggleBroadcast',
  'closePane',
  'restartPane',
  'maximizePane',
  'toggleSidebar',
  'prevCommand',
  'nextCommand',
];
const SHORTCUT_RE =
  /^(?:(?:Ctrl|Alt|Shift|Meta)\+){1,4}(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab|Space|Backspace|Delete|Insert)$/;
const SHORTCUT_KEY_ALIASES = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  return: 'Enter',
  space: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
};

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
  const lowerKey = key.toLowerCase();
  const keyText =
    SHORTCUT_KEY_ALIASES[lowerKey] ||
    (/^f(?:[1-9]|1[0-2])$/i.test(key) ? key.toUpperCase() : /^[a-z0-9]$/i.test(key) ? key.toUpperCase() : key);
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
const TERMINAL_THEMES = new Set(['dark', 'midnight', 'solarized-dark', 'light', 'high-contrast', 'custom']);
const UI_THEMES = new Set(['light', 'dark', 'system']);
const CUSTOM_THEME_COLOR_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'selectionInactiveBackground',
  'scrollbarSliderBackground',
  'scrollbarSliderHoverBackground',
  'scrollbarSliderActiveBackground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
  'searchMatchBackground',
  'searchMatchBorder',
  'searchOverviewRuler',
  'searchActiveBackground',
  'searchActiveBorder',
  'searchActiveColorOverviewRuler',
];
const THEME_COLOR_RE =
  /^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;

export function normalizeCustomTerminalTheme(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 60) || '自定义' : '自定义';
  const source = raw.colors && typeof raw.colors === 'object' && !Array.isArray(raw.colors) ? raw.colors : raw;
  const colors = {};
  for (const key of CUSTOM_THEME_COLOR_KEYS) {
    const value = source[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (THEME_COLOR_RE.test(trimmed)) colors[key] = trimmed;
  }
  if (!Object.keys(colors).length) return null;
  return { label, colors };
}

function normalizeTerminalFontFamily(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 240);
}

function normalizeTerminalLineHeight(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(1, Math.min(2, Math.round(n * 100) / 100)) : 1.2;
}

function normalizeCommandNotifyThresholdMs(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(1000, Math.min(3600000, Math.round(n))) : 10000;
}

export const MAX_SSH_HOSTS = 30;

function normalizeSshHosts(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const result = [];
  const seen = new Set();
  for (const item of list.slice(0, MAX_SSH_HOSTS * 2)) {
    if (result.length >= MAX_SSH_HOSTS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let target;
    try {
      target = normalizeRemoteTarget({
        kind: 'ssh',
        host: item.host,
        user: item.user,
        port: item.port,
        identityFile: item.identityFile,
        cwd: item.cwd,
      });
    } catch {
      continue;
    }
    const id = `${target.user ? `${target.user}@` : ''}${target.host}${target.port ? `:${target.port}` : ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof item.name === 'string'
        ? item.name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 60)
        : '';
    result.push({
      id,
      name: name || id,
      host: target.host,
      user: target.user,
      port: target.port,
      identityFile: target.identityFile,
      ...(target.cwd ? { cwd: target.cwd } : {}),
    });
  }
  return result;
}

export const DEFAULT_SETTINGS = Object.freeze({
  uiTheme: 'light',
  notificationsEnabled: true,
  notifyOnlyWhenUnfocused: true,
  notificationSound: true,
  commandNotifyEnabled: true,
  commandNotifyThresholdMs: 10000,
  webhookEnabled: false,
  webhookUrl: '',
  webhookFormat: 'auto',
  restorePaneHistory: false,
  terminalFontSize: 13,
  terminalFontFamily: '',
  terminalLineHeight: 1.2,
  terminalTheme: 'dark',
  terminalThemeFollowUi: true,
  terminalCustomTheme: null,
  terminalCursorStyle: 'bar',
  terminalCursorBlink: true,
  terminalScreenReaderMode: false,
  terminalBell: true,
  terminalBellNotify: false,
  terminalScrollback: 8000,
  confirmMultilinePaste: true,
  copyOnSelect: false,
  magpieAutoStart: true,
  shellAutoIntegration: false,
  autoRestartPanes: false,
  shortcuts: DEFAULT_SHORTCUTS,
  embitDefault: DEFAULT_EMBIT_DEFAULT,
  sshHosts: [],
});

export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fontSize = Number(input.terminalFontSize);
  const scrollback = Number(input.terminalScrollback);
  const customTheme = normalizeCustomTerminalTheme(input.terminalCustomTheme);
  const themeInput = TERMINAL_THEMES.has(input.terminalTheme) ? input.terminalTheme : DEFAULT_SETTINGS.terminalTheme;
  const terminalTheme = themeInput === 'custom' && !customTheme ? DEFAULT_SETTINGS.terminalTheme : themeInput;
  const webhookCheck = validateWebhookUrl(input.webhookUrl);
  return {
    uiTheme: UI_THEMES.has(input.uiTheme) ? input.uiTheme : DEFAULT_SETTINGS.uiTheme,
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
    commandNotifyEnabled:
      input.commandNotifyEnabled === undefined
        ? DEFAULT_SETTINGS.commandNotifyEnabled
        : Boolean(input.commandNotifyEnabled),
    commandNotifyThresholdMs: normalizeCommandNotifyThresholdMs(input.commandNotifyThresholdMs),
    webhookEnabled:
      input.webhookEnabled === undefined ? DEFAULT_SETTINGS.webhookEnabled : Boolean(input.webhookEnabled),
    webhookUrl: webhookCheck.ok ? webhookCheck.url : '',
    webhookFormat: normalizeWebhookFormat(input.webhookFormat),
    sshHosts: normalizeSshHosts(input.sshHosts),
    restorePaneHistory:
      input.restorePaneHistory === undefined
        ? DEFAULT_SETTINGS.restorePaneHistory
        : Boolean(input.restorePaneHistory),
    terminalFontSize: Number.isFinite(fontSize)
      ? Math.max(10, Math.min(22, Math.round(fontSize)))
      : DEFAULT_SETTINGS.terminalFontSize,
    terminalFontFamily: normalizeTerminalFontFamily(input.terminalFontFamily),
    terminalLineHeight: normalizeTerminalLineHeight(input.terminalLineHeight),
    terminalTheme,
    terminalThemeFollowUi:
      input.terminalThemeFollowUi === undefined
        ? DEFAULT_SETTINGS.terminalThemeFollowUi
        : Boolean(input.terminalThemeFollowUi),
    terminalCustomTheme: customTheme,
    terminalCursorStyle: TERMINAL_CURSOR_STYLES.has(input.terminalCursorStyle)
      ? input.terminalCursorStyle
      : DEFAULT_SETTINGS.terminalCursorStyle,
    terminalCursorBlink:
      input.terminalCursorBlink === undefined
        ? DEFAULT_SETTINGS.terminalCursorBlink
        : Boolean(input.terminalCursorBlink),
    terminalScreenReaderMode:
      input.terminalScreenReaderMode === undefined
        ? DEFAULT_SETTINGS.terminalScreenReaderMode
        : Boolean(input.terminalScreenReaderMode),
    terminalBell:
      input.terminalBell === undefined ? DEFAULT_SETTINGS.terminalBell : Boolean(input.terminalBell),
    terminalBellNotify:
      input.terminalBellNotify === undefined
        ? DEFAULT_SETTINGS.terminalBellNotify
        : Boolean(input.terminalBellNotify),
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
    shellAutoIntegration:
      input.shellAutoIntegration === undefined
        ? DEFAULT_SETTINGS.shellAutoIntegration
        : Boolean(input.shellAutoIntegration),
    autoRestartPanes:
      input.autoRestartPanes === undefined
        ? DEFAULT_SETTINGS.autoRestartPanes
        : Boolean(input.autoRestartPanes),
    shortcuts: normalizeShortcuts(input.shortcuts),
    embitDefault: normalizeEmbitDefault(input.embitDefault),
  };
}

function defaultSettings() {
  return {
    ...DEFAULT_SETTINGS,
    shortcuts: { ...DEFAULT_SHORTCUTS },
    embitDefault: { ...DEFAULT_EMBIT_DEFAULT },
    sshHosts: [],
  };
}

function settingsStore(filePath) {
  // Unversioned on purpose: settings.json keeps its historical shape (no `version` field).
  return createJsonStore({
    file: path.resolve(String(filePath)),
    defaults: defaultSettings,
    quarantine: false,
    validate: (value) => value,
  });
}

function settingsCorruptError(filePath) {
  const err = new Error(`设置文件已损坏，请修复或移走后重试：${filePath}`);
  err.status = 500;
  err.code = 'SETTINGS_CORRUPT';
  return err;
}

function mapSettingsStoreError(err, filePath) {
  if (err?.code === 'STORE_CORRUPT' || err?.code === 'STORE_TOO_LARGE') return settingsCorruptError(filePath);
  return err;
}

/** Resolve a vault-backed webhook URL before normalisation drops the reference. */
async function resolveSettingsInput(filePath, parsed, { tolerateReadErrors = true } = {}) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
  if (typeof parsed.webhookUrlRef !== 'string' || !parsed.webhookUrlRef) return parsed;
  try {
    const resolved = await resolveSecret(path.dirname(path.resolve(filePath)), parsed.webhookUrlRef);
    return { ...parsed, webhookUrl: resolved };
  } catch (err) {
    if (!tolerateReadErrors) {
      err.status = Number(err.status) || 500;
      throw err;
    }
    return { ...parsed, webhookUrl: '' };
  }
}

async function loadSettings(filePath, { tolerateReadErrors = true } = {}) {
  let parsed;
  try {
    parsed = await settingsStore(filePath).read();
  } catch (err) {
    // Read-only paths may fall back to defaults so the UI remains usable.
    if (tolerateReadErrors) return defaultSettings();
    throw mapSettingsStoreError(err, filePath);
  }
  return normalizeSettings(await resolveSettingsInput(filePath, parsed, { tolerateReadErrors }));
}

export async function readSettings(filePath) {
  return loadSettings(filePath, { tolerateReadErrors: true });
}

/** Strict read for read-modify-write flows: corrupt or unreadable settings throw instead of falling back to defaults. */
export async function readSettingsStrict(filePath) {
  return loadSettings(filePath, { tolerateReadErrors: false });
}

export async function writeSettings(filePath, patch = {}, options = {}) {
  const store = settingsStore(filePath);
  let next;
  try {
    const persisted = await store.update(async (parsed) => {
      // A transient read failure must not turn a patch into defaults + patch
      // and clobber the existing settings file. Only ENOENT means "start fresh".
      const current = normalizeSettings(await resolveSettingsInput(filePath, parsed, { tolerateReadErrors: false }));
      const cleanPatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
      const mergedShortcuts =
        cleanPatch.shortcuts && typeof cleanPatch.shortcuts === 'object' && !Array.isArray(cleanPatch.shortcuts)
          ? { ...(current.shortcuts || DEFAULT_SHORTCUTS), ...cleanPatch.shortcuts }
          : current.shortcuts;
      const mergedEmbitDefault =
        cleanPatch.embitDefault && typeof cleanPatch.embitDefault === 'object' && !Array.isArray(cleanPatch.embitDefault)
          ? { ...(current.embitDefault || DEFAULT_EMBIT_DEFAULT), ...cleanPatch.embitDefault }
          : current.embitDefault;
      next = normalizeSettings({
        ...current,
        ...cleanPatch,
        shortcuts: mergedShortcuts,
        embitDefault: mergedEmbitDefault,
      });
      const configDir = path.dirname(path.resolve(filePath));
      let diskValue = next;
      if (next.webhookUrl) {
        const ref = await storeSecret(configDir, 'settings.webhookUrl', next.webhookUrl);
        diskValue = { ...next, webhookUrl: '', webhookUrlRef: ref };
      } else {
        await deleteSecret(configDir, 'settings.webhookUrl').catch(() => {});
      }
      return diskValue;
    });
    options?.onPersisted?.(persisted);
  } catch (err) {
    throw mapSettingsStoreError(err, filePath);
  }
  return next;
}

/** Migrate legacy plaintext settings secrets into the protected vault on startup. */
export async function migrateSettingsSecrets(filePath) {
  const store = settingsStore(filePath);
  const configDir = path.dirname(path.resolve(filePath));
  try {
    const raw = await store.read();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { migrated: false };
    if (!(typeof raw.webhookUrl === 'string' && raw.webhookUrl.trim() && !raw.webhookUrlRef)) return { migrated: false };
    let migrated = false;
    await store.update(async (current) => {
      if (!current || typeof current !== 'object' || Array.isArray(current)) return current;
      if (!(typeof current.webhookUrl === 'string' && current.webhookUrl.trim() && !current.webhookUrlRef)) return current;
      const ref = await storeSecret(configDir, 'settings.webhookUrl', current.webhookUrl);
      migrated = true;
      return { ...current, webhookUrl: '', webhookUrlRef: ref };
    });
    return migrated ? { migrated: true, fields: ['settings.webhookUrl'] } : { migrated: false };
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  return { migrated: false };
}
