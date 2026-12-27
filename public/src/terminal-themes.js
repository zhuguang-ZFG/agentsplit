import {
  CUSTOM_THEME_SEARCH_MAP,
  isLightColor,
  normalizeCustomTerminalThemeClient,
} from './terminal-preferences.js';

export const TERMINAL_THEMES = {
  dark: {
    label: '深色（默认）',
    background: '#090e1a',
    theme: {
      background: '#090e1a',
      foreground: '#e9effb',
      cursor: '#86b7ff',
      cursorAccent: '#090e1a',
      selectionBackground: 'rgba(108, 146, 255, 0.34)',
      selectionInactiveBackground: 'rgba(166, 184, 224, 0.16)',
      scrollbarSliderBackground: 'rgba(134, 183, 255, 0.22)',
      scrollbarSliderHoverBackground: 'rgba(134, 183, 255, 0.40)',
      scrollbarSliderActiveBackground: 'rgba(134, 183, 255, 0.58)',
      // xterm draws a 1px ruler edge in this colour; the default is opaque.
      overviewRulerBorder: 'rgba(0, 0, 0, 0)',
      black: '#2f3950',
      red: '#ff7e8f',
      green: '#7fe0a4',
      yellow: '#f4c97e',
      blue: '#84b2ff',
      magenta: '#cba4ff',
      cyan: '#7fe1f5',
      white: '#c5d3eb',
      brightBlack: '#677592',
      brightRed: '#ff9aa7',
      brightGreen: '#9defbb',
      brightYellow: '#ffdfa3',
      brightBlue: '#a9c7ff',
      brightMagenta: '#dfc1ff',
      brightCyan: '#b1efff',
      brightWhite: '#f7f9ff',
    },
    search: {
      matchBackground: '#273453',
      matchBorder: '#5c7cf0',
      matchOverviewRuler: '#5c7cf0',
      activeMatchBackground: '#7d5300',
      activeMatchBorder: '#ffcf6b',
      activeMatchColorOverviewRuler: '#ffcf6b',
    },
  },
  midnight: {
    label: '午夜蓝',
    background: '#080b12',
    theme: {
      background: '#080b12',
      foreground: '#dbe7f3',
      cursor: '#7aa2f7',
      cursorAccent: '#080b12',
      selectionBackground: 'rgba(122, 162, 247, 0.3)',
      selectionInactiveBackground: 'rgba(122, 162, 247, 0.16)',
      scrollbarSliderBackground: 'rgba(122, 162, 247, 0.22)',
      scrollbarSliderHoverBackground: 'rgba(122, 162, 247, 0.4)',
      scrollbarSliderActiveBackground: 'rgba(122, 162, 247, 0.58)',
      overviewRulerBorder: 'rgba(0, 0, 0, 0)',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#414868',
      brightRed: '#ff899d',
      brightGreen: '#b4ec85',
      brightYellow: '#f2c67f',
      brightBlue: '#9ab8ff',
      brightMagenta: '#d2b2ff',
      brightCyan: '#a3e4ff',
      brightWhite: '#e6edf3',
    },
    search: {
      matchBackground: '#2a3550',
      matchBorder: '#4c5f87',
      matchOverviewRuler: '#4c5f87',
      activeMatchBackground: '#8a5a00',
      activeMatchBorder: '#ffcc66',
      activeMatchColorOverviewRuler: '#ffcc66',
    },
  },
  'solarized-dark': {
    label: 'Solarized Dark',
    background: '#002b36',
    theme: {
      background: '#002b36',
      foreground: '#93a1a1',
      cursor: '#b58900',
      cursorAccent: '#002b36',
      selectionBackground: 'rgba(147, 161, 161, 0.28)',
      selectionInactiveBackground: 'rgba(147, 161, 161, 0.16)',
      scrollbarSliderBackground: 'rgba(147, 161, 161, 0.24)',
      scrollbarSliderHoverBackground: 'rgba(147, 161, 161, 0.42)',
      scrollbarSliderActiveBackground: 'rgba(147, 161, 161, 0.6)',
      overviewRulerBorder: 'rgba(0, 0, 0, 0)',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#586e75',
      brightRed: '#ff6b68',
      brightGreen: '#b5d54d',
      brightYellow: '#f0c44a',
      brightBlue: '#5bb1ee',
      brightMagenta: '#f06fa8',
      brightCyan: '#5bc9bf',
      brightWhite: '#fdf6e3',
    },
    search: {
      matchBackground: '#0a4a57',
      matchBorder: '#3f8f99',
      matchOverviewRuler: '#3f8f99',
      activeMatchBackground: '#8f6a00',
      activeMatchBorder: '#ffd75f',
      activeMatchColorOverviewRuler: '#ffd75f',
    },
  },
  light: {
    label: '浅色',
    background: '#fbfaf7',
    theme: {
      background: '#fbfaf7',
      foreground: '#1f1d1a',
      cursor: '#1d4f91',
      cursorAccent: '#fbfaf7',
      selectionBackground: 'rgba(9, 105, 218, 0.2)',
      selectionInactiveBackground: 'rgba(9, 105, 218, 0.11)',
      scrollbarSliderBackground: 'rgba(31, 29, 26, 0.2)',
      scrollbarSliderHoverBackground: 'rgba(31, 29, 26, 0.34)',
      scrollbarSliderActiveBackground: 'rgba(31, 29, 26, 0.48)',
      overviewRulerBorder: 'rgba(0, 0, 0, 0)',
      black: '#24292f',
      red: '#cf222e',
      green: '#116329',
      yellow: '#9a6700',
      blue: '#0969da',
      magenta: '#8250df',
      cyan: '#1b7c83',
      white: '#6e7781',
      brightBlack: '#57606a',
      brightRed: '#a40e26',
      brightGreen: '#1a7f37',
      brightYellow: '#7d4e00',
      brightBlue: '#218bff',
      brightMagenta: '#a475f9',
      brightCyan: '#3192aa',
      brightWhite: '#8c959f',
    },
    search: {
      matchBackground: '#ffe58a',
      matchBorder: '#c99a00',
      matchOverviewRuler: '#c99a00',
      activeMatchBackground: '#ffb347',
      activeMatchBorder: '#b45309',
      activeMatchColorOverviewRuler: '#b45309',
    },
  },
  'high-contrast': {
    label: '高对比度',
    background: '#000000',
    theme: {
      background: '#000000',
      foreground: '#ffffff',
      cursor: '#ffd400',
      cursorAccent: '#000000',
      selectionBackground: 'rgba(0, 170, 255, 0.38)',
      selectionInactiveBackground: 'rgba(0, 170, 255, 0.22)',
      scrollbarSliderBackground: 'rgba(255, 255, 255, 0.28)',
      scrollbarSliderHoverBackground: 'rgba(255, 255, 255, 0.48)',
      scrollbarSliderActiveBackground: 'rgba(255, 255, 255, 0.68)',
      overviewRulerBorder: 'rgba(0, 0, 0, 0)',
      black: '#000000',
      red: '#ff5f5f',
      green: '#00ff7f',
      yellow: '#ffff00',
      blue: '#4da6ff',
      magenta: '#ff66ff',
      cyan: '#00ffff',
      white: '#ffffff',
      brightBlack: '#8a8a8a',
      brightRed: '#ff9a9a',
      brightGreen: '#7dffb0',
      brightYellow: '#ffff80',
      brightBlue: '#8cc8ff',
      brightMagenta: '#ffb3ff',
      brightCyan: '#80ffff',
      brightWhite: '#ffffff',
    },
    search: {
      matchBackground: '#1e4e8c',
      matchBorder: '#7cc4ff',
      matchOverviewRuler: '#7cc4ff',
      activeMatchBackground: '#8f6a00',
      activeMatchBorder: '#ffff00',
      activeMatchColorOverviewRuler: '#ffff00',
    },
  },
};

export function normalizeTerminalTheme(value) {
  return value === 'custom' || Object.prototype.hasOwnProperty.call(TERMINAL_THEMES, value) ? value : 'dark';
}

export function resolveTerminalThemeConfig(themeId, rawCustomTheme) {
  const id = normalizeTerminalTheme(themeId);
  if (id === 'custom') {
    const custom = normalizeCustomTerminalThemeClient(rawCustomTheme);
    if (custom) {
      const colors = custom.colors;
      const background = colors.background || TERMINAL_THEMES.dark.background;
      const light = isLightColor(background);
      const base = light ? TERMINAL_THEMES.light : TERMINAL_THEMES.dark;
      const theme = { ...base.theme, ...colors };
      for (const key of Object.keys(CUSTOM_THEME_SEARCH_MAP)) delete theme[key];
      const search = { ...base.search };
      for (const [customKey, searchKey] of Object.entries(CUSTOM_THEME_SEARCH_MAP)) {
        if (colors[customKey]) search[searchKey] = colors[customKey];
      }
      return {
        id: 'custom',
        label: custom.label || '自定义',
        background,
        theme,
        search,
        isLight: light,
      };
    }
    const fallback = TERMINAL_THEMES.dark;
    return { ...fallback, id: 'dark', isLight: false };
  }
  const key = Object.prototype.hasOwnProperty.call(TERMINAL_THEMES, id) ? id : 'dark';
  const config = TERMINAL_THEMES[key];
  return { ...config, id: key, isLight: isLightColor(config.background) };
}
