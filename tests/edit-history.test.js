import test from 'node:test';
import assert from 'node:assert/strict';
import { TextEditHistory, editInputGroup } from '../public/src/edit-history.js';

test('TextEditHistory coalesces typing and supports undo/redo', () => {
  const history = new TextEditHistory('const a = 1;');
  assert.equal(history.canUndo, false);
  assert.equal(history.canRedo, false);
  assert.equal(
    history.record({
      value: 'const a = 12;',
      group: 'type',
      timestamp: 1000,
      selectionStart: 13,
      selectionEnd: 13,
    }),
    true,
  );
  assert.equal(
    history.record({
      value: 'const a = 123;',
      group: 'type',
      timestamp: 1200,
      selectionStart: 14,
      selectionEnd: 14,
    }),
    true,
  );
  // Consecutive typing within the coalesce window is one undo step.
  assert.equal(history.undo().value, 'const a = 1;');
  assert.equal(history.canRedo, true);
  assert.equal(history.redo().value, 'const a = 123;');
  history.undo();
  history.undo();
  assert.equal(history.value, 'const a = 1;');
  history.record({ value: 'const a = 9;', group: 'paste', timestamp: 2000 });
  assert.equal(history.canRedo, false);
  assert.equal(history.undo().value, 'const a = 1;');
});

test('TextEditHistory separates non-typing edits and enforces limits', () => {
  const history = new TextEditHistory('', { limit: 5, maxChars: 2000, coalesceMs: 500 });
  history.record({ value: 'a', group: 'type', timestamp: 100 });
  history.record({ value: 'a\n', group: '', timestamp: 150 });
  history.record({ value: 'a\nbb', group: 'paste', timestamp: 200 });
  assert.equal(history.undo().value, 'a\n');
  assert.equal(history.undo().value, 'a');
  assert.equal(history.undo().value, '');
  assert.equal(history.undo(), null);

  const limited = new TextEditHistory('', { limit: 3 });
  for (let i = 0; i < 5; i++) {
    limited.record({ value: 'x'.repeat(i + 1), group: 'paste', timestamp: i * 1000 });
  }
  assert.equal(limited.undo().value, 'xxxx');
  assert.equal(limited.undo().value, 'xxx');
  assert.equal(limited.undo(), null);

  const capped = new TextEditHistory('', { limit: 10, maxChars: 1024 });
  capped.record({ value: 'a'.repeat(600), group: 'paste', timestamp: 1000 });
  capped.record({ value: 'b'.repeat(600), group: 'paste', timestamp: 2000 });
  assert.equal(capped.value, 'b'.repeat(600));
  assert.equal(capped.undo(), null);
});

test('editInputGroup groups single typing/backspace and breaks on newlines or multi-char edits', () => {
  assert.equal(editInputGroup({ inputType: 'insertText' }, 'ab', 'abc'), 'type');
  assert.equal(editInputGroup({}, 'ab', 'abc'), 'type');
  assert.equal(editInputGroup({ inputType: 'insertText' }, 'ab', 'ab\n'), '');
  assert.equal(editInputGroup({ inputType: 'insertText' }, 'ab', 'abXY'), '');
  assert.equal(editInputGroup({ inputType: 'deleteContentBackward' }, 'abc', 'ab'), 'backspace');
  assert.equal(editInputGroup({ inputType: 'deleteContentForward' }, 'abc', 'ac'), 'delete');
  assert.equal(editInputGroup({ inputType: 'deleteContentBackward' }, 'abc', 'a'), '');
  assert.equal(editInputGroup({ inputType: 'insertFromPaste' }, 'ab', 'abXY'), '');
});
