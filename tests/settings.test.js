import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_EMBIT_DEFAULT,
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  normalizeSettings,
  readSettings,
  writeSettings,
} from '../src/settings.js';

test('normalizeSettings fills defaults, clamps font size and coerces booleans', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  const normalized = normalizeSettings({
    notificationsEnabled: false,
    notifyOnlyWhenUnfocused: 0,
    notificationSound: 0,
    commandNotifyEnabled: 0,
    commandNotifyThresholdMs: 500,
    terminalFontSize: 99,
    terminalThemeFollowUi: false,
    magpieAutoStart: 0,
  });
  assert.deepEqual(normalized, {
    uiTheme: 'light',
    notificationsEnabled: false,
    notifyOnlyWhenUnfocused: false,
    notificationSound: false,
    commandNotifyEnabled: false,
    commandNotifyThresholdMs: 1000,
    webhookEnabled: false,
    webhookUrl: '',
    webhookFormat: 'auto',
    sshHosts: [],
    restorePaneHistory: false,
    terminalFontSize: 22,
    terminalFontFamily: '',
    terminalLineHeight: 1.2,
    terminalTheme: 'dark',
    terminalThemeFollowUi: false,
    terminalCustomTheme: null,
    terminalCursorStyle: 'bar',
    terminalCursorBlink: true,
    terminalScreenReaderMode: false,
    terminalBell: true,
    terminalBellNotify: false,
    terminalScrollback: 8000,
    confirmMultilinePaste: true,
    copyOnSelect: false,
    magpieAutoStart: false,
    shellAutoIntegration: false,
    autoRestartPanes: false,
    shortcuts: DEFAULT_SHORTCUTS,
    embitDefault: DEFAULT_EMBIT_DEFAULT,
  });
  const withEmbit = normalizeSettings({
    embitDefault: {
      model: ' deepseek-v4.1-flash ',
      baseUrl: 'http://127.0.0.1:3002/v1',
      providerType: 'anthropic',
      apiKeyEnv: 'CUSTOM_KEY',
      sourceProject: 'D:/Users/kimi',
    },
  });
  assert.deepEqual(withEmbit.embitDefault, {
    model: 'deepseek-v4.1-flash',
    baseUrl: 'http://127.0.0.1:3002/v1',
    providerType: 'anthropic',
    apiKeyEnv: 'CUSTOM_KEY',
    sourceProject: 'D:/Users/kimi',
  });
  const badEmbit = normalizeSettings({
    embitDefault: {
      model: 'bad model',
      baseUrl: 'ftp://user:pass@example.com',
      providerType: 'bogus',
      apiKeyEnv: 'bad-key',
      sourceProject: 123,
    },
  });
  assert.deepEqual(badEmbit.embitDefault, {
    model: '',
    baseUrl: '',
    providerType: 'openai',
    apiKeyEnv: 'EMBIT_API_KEY',
    sourceProject: '',
  });
  assert.equal(normalizeSettings(null).notificationSound, true);
  assert.equal(normalizeSettings(null).commandNotifyEnabled, true);
  assert.equal(normalizeSettings(null).commandNotifyThresholdMs, 10000);
  assert.equal(normalizeSettings({ commandNotifyThresholdMs: 99999999 }).commandNotifyThresholdMs, 3600000);
  assert.equal(normalizeSettings({ commandNotifyThresholdMs: 'bad' }).commandNotifyThresholdMs, 10000);
  assert.equal(normalizeSettings(null).restorePaneHistory, false);
  assert.equal(normalizeSettings({ restorePaneHistory: 1 }).restorePaneHistory, true);
  assert.equal(normalizeSettings({ restorePaneHistory: 0 }).restorePaneHistory, false);
  assert.equal(normalizeSettings({ terminalFontSize: 2 }).terminalFontSize, 10);
  assert.equal(normalizeSettings({ terminalFontSize: 'bad' }).terminalFontSize, 13);
  assert.equal(normalizeSettings({ terminalFontFamily: '  JetBrains Mono\n  ' }).terminalFontFamily, 'JetBrains Mono');
  assert.equal(normalizeSettings({ terminalFontFamily: 123 }).terminalFontFamily, '');
  assert.equal(normalizeSettings({ terminalLineHeight: 0.5 }).terminalLineHeight, 1);
  assert.equal(normalizeSettings({ terminalLineHeight: 9 }).terminalLineHeight, 2);
  assert.equal(normalizeSettings({ terminalLineHeight: 1.45 }).terminalLineHeight, 1.45);
  assert.equal(normalizeSettings({ terminalLineHeight: 'bad' }).terminalLineHeight, 1.2);
  assert.equal(normalizeSettings({ terminalTheme: 'solarized-dark' }).terminalTheme, 'solarized-dark');
  assert.equal(normalizeSettings({ terminalTheme: 'bogus' }).terminalTheme, 'dark');
  const customTheme = normalizeSettings({
    terminalTheme: 'custom',
    terminalCustomTheme: {
      label: ' My Theme ',
      colors: {
        background: '#ffffff',
        foreground: '#111111',
        red: 'javascript:alert(1)',
        unknown: '#000000',
        searchMatchBackground: '#ffee00',
      },
    },
  });
  assert.equal(customTheme.terminalTheme, 'custom');
  assert.deepEqual(customTheme.terminalCustomTheme, {
    label: 'My Theme',
    colors: { background: '#ffffff', foreground: '#111111', searchMatchBackground: '#ffee00' },
  });
  assert.equal(normalizeSettings({ terminalTheme: 'custom' }).terminalTheme, 'dark');
  assert.equal(
    normalizeSettings({ terminalTheme: 'custom', terminalCustomTheme: { colors: { red: 'not-a-color' } } }).terminalTheme,
    'dark',
  );
  assert.equal(normalizeSettings({ terminalCursorStyle: 'block' }).terminalCursorStyle, 'block');
  assert.equal(normalizeSettings({ terminalCursorStyle: 'bogus' }).terminalCursorStyle, 'bar');
  assert.equal(normalizeSettings({ terminalCursorBlink: 0 }).terminalCursorBlink, false);
  assert.equal(normalizeSettings({ terminalScrollback: 10 }).terminalScrollback, 1000);
  assert.equal(normalizeSettings({ terminalScrollback: 999999 }).terminalScrollback, 50000);
  assert.equal(normalizeSettings({ terminalScrollback: 'bad' }).terminalScrollback, 8000);
  assert.equal(normalizeSettings({ confirmMultilinePaste: 0 }).confirmMultilinePaste, false);
  assert.equal(normalizeSettings({ copyOnSelect: 1 }).copyOnSelect, true);
  assert.equal(normalizeSettings({ shellAutoIntegration: 1 }).shellAutoIntegration, true);
  assert.equal(normalizeSettings({ shellAutoIntegration: 0 }).shellAutoIntegration, false);
  assert.equal(normalizeSettings({ terminalScreenReaderMode: 1 }).terminalScreenReaderMode, true);
  assert.equal(normalizeSettings({ terminalScreenReaderMode: 0 }).terminalScreenReaderMode, false);
  assert.equal(normalizeSettings({ terminalBell: 0 }).terminalBell, false);
  assert.equal(normalizeSettings({ terminalBellNotify: 1 }).terminalBellNotify, true);
  const withShortcuts = normalizeSettings({
    shortcuts: { commandPalette: 'ctrl+alt+p', projectSearch: 'bad', extra: 'Ctrl+K' },
  });
  assert.equal(withShortcuts.shortcuts.commandPalette, 'Ctrl+Alt+P');
  assert.equal(withShortcuts.shortcuts.projectSearch, DEFAULT_SHORTCUTS.projectSearch);
  assert.equal(withShortcuts.shortcuts.extra, undefined);
  const withPaneShortcuts = normalizeSettings({
    shortcuts: {
      newShell: 'ctrl+alt+t',
      nextPane: 'Ctrl+Shift+ArrowRight',
      prevPane: 'bad',
      paneSearch: 'ctrl+shift+f',
      toggleBroadcast: 'Ctrl+Shift+U',
      closePane: 'Ctrl+Shift+X',
      restartPane: 'Ctrl+Shift+E',
      maximizePane: 'Ctrl+Shift+M',
    },
  });
  assert.equal(withPaneShortcuts.shortcuts.newShell, 'Ctrl+Alt+T');
  assert.equal(withPaneShortcuts.shortcuts.nextPane, 'Ctrl+Shift+ArrowRight');
  assert.equal(withPaneShortcuts.shortcuts.prevPane, DEFAULT_SHORTCUTS.prevPane);
  assert.equal(withPaneShortcuts.shortcuts.paneSearch, 'Ctrl+Shift+F');
  assert.equal(withPaneShortcuts.shortcuts.toggleBroadcast, 'Ctrl+Shift+U');
  assert.equal(withPaneShortcuts.shortcuts.closePane, 'Ctrl+Shift+X');
  assert.equal(withPaneShortcuts.shortcuts.restartPane, 'Ctrl+Shift+E');
  assert.equal(withPaneShortcuts.shortcuts.maximizePane, 'Ctrl+Shift+M');
});

test('readSettings and writeSettings merge patches atomically on disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-settings-'));
  const file = path.join(root, 'home', 'settings.json');
  try {
    assert.deepEqual(await readSettings(file), DEFAULT_SETTINGS);
    const saved = await writeSettings(file, { notificationsEnabled: false, terminalFontSize: 16 });
    assert.equal(saved.notificationsEnabled, false);
    assert.equal(saved.terminalFontSize, 16);
    assert.equal(saved.magpieAutoStart, true);
    assert.equal(saved.notificationSound, true);
    assert.deepEqual(await readSettings(file), saved);
    const patched = await writeSettings(file, { magpieAutoStart: false, notificationSound: false });
    assert.equal(patched.notificationsEnabled, false);
    assert.equal(patched.terminalFontSize, 16);
    assert.equal(patched.magpieAutoStart, false);
    assert.equal(patched.notificationSound, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), patched);
    const withShortcut = await writeSettings(file, { shortcuts: { commandPalette: 'Ctrl+Alt+P' } });
    assert.equal(withShortcut.shortcuts.commandPalette, 'Ctrl+Alt+P');
    assert.equal(withShortcut.shortcuts.projectSearch, DEFAULT_SHORTCUTS.projectSearch);
    assert.equal(withShortcut.terminalFontSize, 16);
    const withEmbit = await writeSettings(file, {
      embitDefault: {
        model: 'deepseek-v4.1-flash',
        baseUrl: 'http://127.0.0.1:3002/v1',
        providerType: 'openai',
        apiKeyEnv: 'EMBIT_API_KEY',
        sourceProject: 'D:/Users/kimi',
      },
    });
    assert.equal(withEmbit.embitDefault.model, 'deepseek-v4.1-flash');
    const patchedEmbit = await writeSettings(file, { embitDefault: { apiKeyEnv: 'CUSTOM_KEY' } });
    assert.equal(patchedEmbit.embitDefault.model, 'deepseek-v4.1-flash');
    assert.equal(patchedEmbit.embitDefault.apiKeyEnv, 'CUSTOM_KEY');
    assert.equal(patchedEmbit.embitDefault.sourceProject, 'D:/Users/kimi');

    fs.writeFileSync(file, 'not json');
    assert.deepEqual(await readSettings(file), DEFAULT_SETTINGS);
    assert.deepEqual((await readSettings(file)).embitDefault, DEFAULT_EMBIT_DEFAULT);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
