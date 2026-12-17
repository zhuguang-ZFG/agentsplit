import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, DEFAULT_SHORTCUTS, normalizeSettings, readSettings, writeSettings } from '../src/settings.js';

test('normalizeSettings fills defaults, clamps font size and coerces booleans', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  const normalized = normalizeSettings({
    notificationsEnabled: false,
    notifyOnlyWhenUnfocused: 0,
    notificationSound: 0,
    terminalFontSize: 99,
    magpieAutoStart: 0,
  });
  assert.deepEqual(normalized, {
    notificationsEnabled: false,
    notifyOnlyWhenUnfocused: false,
    notificationSound: false,
    terminalFontSize: 22,
    magpieAutoStart: false,
    shortcuts: DEFAULT_SHORTCUTS,
  });
  assert.equal(normalizeSettings(null).notificationSound, true);
  assert.equal(normalizeSettings({ terminalFontSize: 2 }).terminalFontSize, 10);
  assert.equal(normalizeSettings({ terminalFontSize: 'bad' }).terminalFontSize, 13);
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

    fs.writeFileSync(file, 'not json');
    assert.deepEqual(await readSettings(file), DEFAULT_SETTINGS);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
