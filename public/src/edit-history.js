/** Snapshot-based undo/redo history for the in-app text editor. */

export function editInputGroup(event, previousValue, nextValue) {
  const prev = String(previousValue ?? '');
  const next = String(nextValue ?? '');
  if (prev === next) return '';
  const type = String(event?.inputType || '');
  const allowed = new Set(['', 'insertText', 'deleteContentBackward', 'deleteContentForward']);
  if (!allowed.has(type)) return '';
  if (type === 'insertText' || type === '') {
    if (next.length !== prev.length + 1) return '';
    const newlineCount = (text) => (text.match(/\n/g) || []).length;
    if (newlineCount(next) !== newlineCount(prev)) return '';
    return 'type';
  }
  if (next.length !== prev.length - 1) return '';
  return type === 'deleteContentBackward' ? 'backspace' : 'delete';
}

export class TextEditHistory {
  constructor(initialValue = '', { limit = 64, maxChars = 4 * 1024 * 1024, coalesceMs = 500 } = {}) {
    this.limit = Math.max(2, Math.trunc(Number(limit) || 64));
    this.maxChars = Math.max(1024, Math.trunc(Number(maxChars) || 4 * 1024 * 1024));
    this.coalesceMs = Math.max(0, Number(coalesceMs) || 500);
    this.entries = [];
    this.index = -1;
    this.totalChars = 0;
    this.lastInputAt = 0;
    this.lastGroup = '';
    this.reset(initialValue);
  }

  reset(value = '') {
    const text = String(value ?? '');
    this.entries = [{ value: text, selectionStart: 0, selectionEnd: 0 }];
    this.index = 0;
    this.totalChars = text.length;
    this.lastInputAt = 0;
    this.lastGroup = '';
  }

  get current() {
    return this.entries[this.index] || null;
  }

  get value() {
    return this.current?.value ?? '';
  }

  get canUndo() {
    return this.index > 0;
  }

  get canRedo() {
    return this.index < this.entries.length - 1;
  }

  record({ value, selectionStart = 0, selectionEnd = 0, group = '', timestamp = Date.now() } = {}) {
    const text = String(value ?? '');
    const previous = this.current?.value ?? '';
    if (text === previous) return false;
    const canCoalesce =
      Boolean(group) &&
      group === this.lastGroup &&
      this.index === this.entries.length - 1 &&
      timestamp - this.lastInputAt <= this.coalesceMs;
    if (canCoalesce) {
      this.totalChars += text.length - previous.length;
      this.entries[this.index] = { value: text, selectionStart, selectionEnd };
    } else {
      if (this.index < this.entries.length - 1) {
        for (let i = this.index + 1; i < this.entries.length; i++) {
          this.totalChars -= this.entries[i].value.length;
        }
        this.entries.length = this.index + 1;
      }
      this.entries.push({ value: text, selectionStart, selectionEnd });
      this.totalChars += text.length;
      this.index = this.entries.length - 1;
    }
    this.lastInputAt = timestamp;
    this.lastGroup = group;
    this._trim();
    return true;
  }

  _trim() {
    while (this.entries.length > this.limit || (this.totalChars > this.maxChars && this.index > 0)) {
      if (this.index > 0) {
        const removed = this.entries.shift();
        this.totalChars -= removed.value.length;
        this.index -= 1;
      } else if (this.entries.length > 1) {
        const removed = this.entries.pop();
        this.totalChars -= removed.value.length;
      } else {
        break;
      }
    }
  }

  undo() {
    if (!this.canUndo) return null;
    this.index -= 1;
    this.lastInputAt = 0;
    this.lastGroup = '';
    return { ...this.current };
  }

  redo() {
    if (!this.canRedo) return null;
    this.index += 1;
    this.lastInputAt = 0;
    this.lastGroup = '';
    return { ...this.current };
  }
}
