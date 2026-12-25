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

export const SHORTCUT_DEFS = [
  { id: 'commandPalette', label: '命令面板', hint: '打开命令面板' },
  { id: 'projectSearch', label: '项目搜索', hint: '聚焦侧栏工程文件搜索' },
  { id: 'quickOpen', label: '快速打开文件', hint: '在当前工程中按文件名快速打开文件' },
  { id: 'newPane', label: '新建窗格', hint: '打开智能体 / 终端启动器' },
  { id: 'newShell', label: '新建 Shell', hint: '直接分屏打开系统 Shell' },
  { id: 'nextPane', label: '下一个窗格', hint: '聚焦下一个窗格' },
  { id: 'nextAttention', label: '下一个待处理窗格', hint: '跨工程跳转到下一个待处理窗格' },
  { id: 'prevPane', label: '上一个窗格', hint: '聚焦上一个窗格' },
  { id: 'paneSearch', label: '窗格搜索', hint: '搜索当前终端回滚缓冲区' },
  { id: 'toggleBroadcast', label: '广播输入', hint: '开启 / 关闭广播输入' },
  { id: 'closePane', label: '关闭窗格', hint: '关闭当前聚焦窗格' },
  { id: 'restartPane', label: '重启窗格', hint: '重启当前聚焦窗格' },
  { id: 'maximizePane', label: '最大化窗格', hint: '最大化 / 还原当前窗格' },
  { id: 'toggleSidebar', label: '切换侧栏', hint: '显示 / 隐藏侧栏' },
  { id: 'prevCommand', label: '上一条命令', hint: '按 OSC 133 命令标记定位上一条命令' },
  { id: 'nextCommand', label: '下一条命令', hint: '按 OSC 133 命令标记定位下一条命令' },
];

const MODIFIER_ALIASES = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
};

const KEY_ALIASES = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  return: 'Enter',
  space: 'Space',
  ' ': 'Space',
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

// Keep this allowlist in sync with SHORTCUT_RE in src/settings.js so the
// renderer never reports success for a shortcut the server will reject.
const ALLOWED_SHORTCUT_KEY_RE =
  /^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab|Space|Backspace|Delete|Insert)$/;

function normalizeKey(rawKey) {
  const raw = String(rawKey ?? '');
  const key = raw === ' ' ? ' ' : raw.trim();
  if (!key) return '';
  const lower = key.toLowerCase();
  let candidate = KEY_ALIASES[lower] || '';
  if (!candidate && /^f(?:[1-9]|1[0-2])$/i.test(key)) candidate = key.toUpperCase();
  if (!candidate && /^[a-z0-9]$/i.test(key)) candidate = key.toUpperCase();
  return ALLOWED_SHORTCUT_KEY_RE.test(candidate) ? candidate : '';
}

/** Normalize a shortcut string like "ctrl+shift+p" to "Ctrl+Shift+P"; returns fallback or "" if invalid. */
export function normalizeShortcut(value, fallback = '') {
  const text = String(value || '').trim();
  if (!text) return fallback;
  const rawParts = text.split('+').map((part) => part.trim());
  if (rawParts.some((part) => !part)) return fallback;
  const parts = rawParts;
  if (!parts.length) return fallback;
  const key = parts.pop();
  const modifiers = new Set();
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()];
    if (!modifier) return fallback;
    modifiers.add(modifier);
  }
  if (!modifiers.size) return fallback;
  const normalizedKey = normalizeKey(key);
  if (!normalizedKey) return fallback;
  const ordered = ['Ctrl', 'Alt', 'Shift', 'Meta'].filter((name) => modifiers.has(name));
  return [...ordered, normalizedKey].join('+');
}

/**
 * Prefer the layout's visible key label so non-QWERTY layouts keep matching
 * their printed letters. Fall back to `event.code` only when `event.key` is a
 * shifted/Alt symbol (Shift+1 => "!", Option+P => "π") or otherwise unusable.
 */
function normalizeEventKey(event) {
  const fromKey = normalizeKey(event?.key);
  if (fromKey) return fromKey;
  const code = String(event?.code || '');
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return digit[1];
  if (/^F(?:[1-9]|1[0-2])$/.test(code)) return code;
  if (ALLOWED_SHORTCUT_KEY_RE.test(code)) return code;
  return '';
}

/** Convert a KeyboardEvent-like object to a normalized shortcut (empty when only modifier or unmodified). */
export function eventToShortcut(event) {
  if (!event || event.isComposing || event.keyCode === 229) return '';
  const key = String(event.key || '');
  if (!key || ['Control', 'Alt', 'Shift', 'Meta', 'OS'].includes(key)) return '';
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('Ctrl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (event.metaKey) modifiers.push('Meta');
  if (!modifiers.length) return '';
  const normalizedKey = normalizeEventKey(event);
  if (!normalizedKey) return '';
  return [...modifiers, normalizedKey].join('+');
}

export function formatShortcutLabel(shortcut, platform = '') {
  const parts = String(shortcut || '')
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return '';
  if (!/darwin|mac/i.test(String(platform || ''))) return parts.join('+');
  const key = parts.pop();
  const symbols = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  return [...parts.map((part) => symbols[part] || part), key].join('');
}

export function matchesShortcut(event, shortcut) {
  const spec = normalizeShortcut(shortcut);
  if (!spec) return false;
  return eventToShortcut(event) === spec;
}

export function normalizeShortcutMap(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const result = {};
  for (const [action, fallback] of Object.entries(DEFAULT_SHORTCUTS)) {
    result[action] = normalizeShortcut(input[action], fallback) || fallback;
  }
  return result;
}
