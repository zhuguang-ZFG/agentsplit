import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SHORTCUTS,
  eventToShortcut,
  matchesShortcut,
  normalizeShortcut,
  normalizeShortcutMap,
} from '../public/src/shortcuts.js';

test('normalizeShortcut canonicalizes modifiers and validates format', () => {
  assert.equal(normalizeShortcut('ctrl+shift+p'), 'Ctrl+Shift+P');
  assert.equal(normalizeShortcut('shift+control+alt+p'), 'Ctrl+Alt+Shift+P');
  assert.equal(normalizeShortcut('cmd+option+k'), 'Alt+Meta+K');
  assert.equal(normalizeShortcut('ctrl+esc'), 'Ctrl+Escape');
  assert.equal(normalizeShortcut('p', 'Fallback'), 'Fallback');
  assert.equal(normalizeShortcut('Ctrl+Shift+', 'Fallback'), 'Fallback');
  assert.equal(normalizeShortcut('Hyper+P', 'Fallback'), 'Fallback');
  assert.equal(normalizeShortcutMap({ commandPalette: 'ctrl+alt+p', bad: 'x' }).projectSearch, DEFAULT_SHORTCUTS.projectSearch);
});

test('eventToShortcut and matchesShortcut match only modified keys', () => {
  const event = { key: 'P', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false };
  assert.equal(eventToShortcut(event), 'Ctrl+Shift+P');
  assert.equal(matchesShortcut(event, 'Ctrl+Shift+P'), true);
  assert.equal(matchesShortcut(event, 'Ctrl+Alt+P'), false);
  assert.equal(eventToShortcut({ key: 'p', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }), '');
  assert.equal(eventToShortcut({ key: 'Shift', shiftKey: true }), '');
  assert.equal(eventToShortcut({ key: 'v', ctrlKey: true, isComposing: true }), '');
  assert.equal(
    matchesShortcut({ key: 'ArrowUp', ctrlKey: true, altKey: true }, 'Ctrl+Alt+ArrowUp'),
    true,
  );
});

test('default shortcuts cover quick shell and pane navigation', () => {
  assert.equal(DEFAULT_SHORTCUTS.newShell, 'Ctrl+Shift+T');
  assert.equal(DEFAULT_SHORTCUTS.nextPane, 'Ctrl+Shift+ArrowRight');
  assert.equal(DEFAULT_SHORTCUTS.prevPane, 'Ctrl+Shift+ArrowLeft');
  assert.equal(
    matchesShortcut({ key: 'ArrowRight', ctrlKey: true, shiftKey: true }, DEFAULT_SHORTCUTS.nextPane),
    true,
  );
  const normalized = normalizeShortcutMap({
    newShell: 'ctrl+alt+t',
    nextPane: 'Ctrl+Shift+Right',
    prevPane: 'Ctrl+Shift+Left',
  });
  assert.equal(normalized.newShell, 'Ctrl+Alt+T');
  assert.equal(normalized.nextPane, 'Ctrl+Shift+ArrowRight');
  assert.equal(DEFAULT_SHORTCUTS.paneSearch, 'Ctrl+Shift+F');
  assert.equal(DEFAULT_SHORTCUTS.toggleBroadcast, 'Ctrl+Shift+U');
  assert.equal(DEFAULT_SHORTCUTS.closePane, 'Ctrl+Shift+X');
  assert.equal(DEFAULT_SHORTCUTS.restartPane, 'Ctrl+Shift+E');
  assert.equal(DEFAULT_SHORTCUTS.maximizePane, 'Ctrl+Shift+M');
  assert.equal(DEFAULT_SHORTCUTS.prevCommand, 'Ctrl+Shift+ArrowUp');
  assert.equal(DEFAULT_SHORTCUTS.nextCommand, 'Ctrl+Shift+ArrowDown');
  assert.equal(
    matchesShortcut({ key: 'ArrowUp', ctrlKey: true, shiftKey: true }, DEFAULT_SHORTCUTS.prevCommand),
    true,
  );
  assert.equal(
    matchesShortcut({ key: 'ArrowDown', ctrlKey: true, shiftKey: true }, DEFAULT_SHORTCUTS.nextCommand),
    true,
  );
  assert.equal(
    matchesShortcut({ key: 'M', ctrlKey: true, shiftKey: true }, DEFAULT_SHORTCUTS.maximizePane),
    true,
  );
});

test('eventToShortcut handles shifted digits, Alt characters and non-QWERTY key labels', () => {
  assert.equal(
    matchesShortcut(
      { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true },
      'Ctrl+Shift+1',
    ),
    true,
  );
  assert.equal(
    matchesShortcut(
      { key: 'π', code: 'KeyP', altKey: true, metaKey: true },
      'Alt+Meta+P',
    ),
    true,
  );
  assert.equal(
    matchesShortcut(
      { key: '1', code: 'Numpad1', ctrlKey: true, shiftKey: true },
      'Ctrl+Shift+1',
    ),
    true,
  );
  assert.equal(
    matchesShortcut(
      { key: 'P', ctrlKey: true, shiftKey: true },
      'Ctrl+Shift+P',
    ),
    true,
  );
  // A non-QWERTY layout's printed key label wins over the physical code.
  assert.equal(
    matchesShortcut(
      { key: 'p', code: 'KeyK', ctrlKey: true, shiftKey: true },
      'Ctrl+Shift+P',
    ),
    true,
  );
  assert.equal(
    matchesShortcut(
      { key: 'p', code: 'KeyK', ctrlKey: true, shiftKey: true },
      'Ctrl+Shift+K',
    ),
    false,
  );
});
