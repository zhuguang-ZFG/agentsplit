import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampTerminalLineHeight,
  isLightColor,
  normalizeCustomTerminalThemeClient,
  normalizeTerminalFontFamily,
  parseCustomThemeJson,
  parseThemeColorRgb,
  themeConfigToJson,
} from '../public/src/terminal-preferences.js';
import { clampCommandNotifyThresholdMs } from '../public/src/settings-client.js';

test('normalizeCustomTerminalThemeClient filters colors and labels', () => {
  assert.equal(normalizeCustomTerminalThemeClient(null), null);
  const theme = normalizeCustomTerminalThemeClient({
    label: '  Custom  ',
    colors: {
      background: '#fff',
      foreground: '#111111',
      red: 'javascript:alert(1)',
      searchMatchBackground: 'rgba(10, 20, 30, 0.5)',
      unknown: '#abcdef',
    },
  });
  assert.deepEqual(theme, {
    label: 'Custom',
    colors: { background: '#fff', foreground: '#111111', searchMatchBackground: 'rgba(10, 20, 30, 0.5)' },
  });
  assert.equal(parseCustomThemeJson('{bad json'), null);
  assert.deepEqual(parseCustomThemeJson('{"colors":{"red":"#f00"}}'), {
    label: '自定义',
    colors: { red: '#f00' },
  });
});

test('theme color and preference helpers normalize safely', () => {
  assert.deepEqual(parseThemeColorRgb('#abc'), [170, 187, 204]);
  assert.deepEqual(parseThemeColorRgb('#112233'), [17, 34, 51]);
  assert.deepEqual(parseThemeColorRgb('rgba(1, 2, 3, 0.4)'), [1, 2, 3]);
  assert.equal(parseThemeColorRgb('invalid'), null);
  assert.equal(isLightColor('#ffffff'), true);
  assert.equal(isLightColor('#000000'), false);
  assert.equal(normalizeTerminalFontFamily('  JetBrains Mono\n  '), 'JetBrains Mono');
  assert.equal(normalizeTerminalFontFamily(123), '');
  assert.equal(clampTerminalLineHeight(0.5), 1);
  assert.equal(clampTerminalLineHeight(9), 2);
  assert.equal(clampTerminalLineHeight('bad'), 1.2);
  assert.equal(clampTerminalLineHeight(1.45), 1.45);
  assert.equal(clampCommandNotifyThresholdMs(500), 1000);
  assert.equal(clampCommandNotifyThresholdMs(99999999), 3600000);
  assert.equal(clampCommandNotifyThresholdMs('bad'), 10000);
  assert.equal(clampCommandNotifyThresholdMs(12345.6), 12346);
});

test('themeConfigToJson round-trips search and color keys', () => {
  const config = {
    label: 'Custom',
    theme: { background: '#000000', foreground: '#ffffff', red: '#ff0000' },
    search: {
      matchBackground: '#111111',
      matchBorder: '#222222',
      activeMatchBackground: '#333333',
      activeMatchBorder: '#444444',
    },
  };
  const parsed = JSON.parse(themeConfigToJson(config));
  assert.equal(parsed.label, 'Custom');
  assert.equal(parsed.colors.background, '#000000');
  assert.equal(parsed.colors.searchMatchBackground, '#111111');
  assert.equal(parsed.colors.searchActiveBorder, '#444444');
});
