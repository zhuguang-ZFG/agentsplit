export const CUSTOM_THEME_COLOR_KEYS = [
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

export const CUSTOM_THEME_SEARCH_MAP = {
  searchMatchBackground: 'matchBackground',
  searchMatchBorder: 'matchBorder',
  searchOverviewRuler: 'matchOverviewRuler',
  searchActiveBackground: 'activeMatchBackground',
  searchActiveBorder: 'activeMatchBorder',
  searchActiveColorOverviewRuler: 'activeMatchColorOverviewRuler',
};

const THEME_COLOR_RE =
  /^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;

export function normalizeCustomTerminalThemeClient(raw) {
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

export function parseThemeColorRgb(value) {
  const text = String(value || '').trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      return [
        parseInt(digits[0] + digits[0], 16),
        parseInt(digits[1] + digits[1], 16),
        parseInt(digits[2] + digits[2], 16),
      ];
    }
    if (digits.length === 6 || digits.length === 8) {
      return [
        parseInt(digits.slice(0, 2), 16),
        parseInt(digits.slice(2, 4), 16),
        parseInt(digits.slice(4, 6), 16),
      ];
    }
    return null;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(text);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

export function isLightColor(value) {
  const rgb = parseThemeColorRgb(value);
  if (!rgb) return false;
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] > 150;
}

export function parseCustomThemeJson(text) {
  try {
    return normalizeCustomTerminalThemeClient(JSON.parse(String(text ?? '').trim()));
  } catch {
    return null;
  }
}

export function themeConfigToJson(config) {
  const colors = {};
  for (const key of CUSTOM_THEME_COLOR_KEYS) {
    const searchKey = CUSTOM_THEME_SEARCH_MAP[key];
    if (searchKey) {
      if (config.search?.[searchKey]) colors[key] = config.search[searchKey];
    } else if (config.theme?.[key] !== undefined) {
      colors[key] = config.theme[key];
    }
  }
  return JSON.stringify({ label: config.label || '自定义', colors }, null, 2);
}

export function normalizeTerminalFontFamily(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 240);
}

export function clampTerminalLineHeight(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(1, Math.min(2, Math.round(n * 100) / 100)) : 1.2;
}
