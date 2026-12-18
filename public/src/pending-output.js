/** Bounded per-pane pending output store with O(1) size accounting per append. */

export const DEFAULT_MAX_PENDING_OUTPUT_CHARS = 1024 * 1024;

export class PendingOutputStore {
  constructor({ maxChars = DEFAULT_MAX_PENDING_OUTPUT_CHARS } = {}) {
    this.maxChars = Math.max(1, Math.trunc(Number(maxChars) || DEFAULT_MAX_PENDING_OUTPUT_CHARS));
    this.panes = new Map();
  }

  append(paneId, data) {
    if (!paneId || typeof data !== 'string' || !data) return;
    let entry = this.panes.get(paneId);
    if (!entry) {
      entry = { chunks: [], chars: 0 };
      this.panes.set(paneId, entry);
    }
    entry.chunks.push(data);
    entry.chars += data.length;
    while (entry.chars > this.maxChars && entry.chunks.length > 1) {
      entry.chars -= entry.chunks.shift().length;
    }
    if (entry.chars > this.maxChars && entry.chunks.length === 1) {
      const only = entry.chunks[0];
      entry.chunks[0] = only.slice(-this.maxChars);
      entry.chars = entry.chunks[0].length;
    }
  }

  takeChunks(paneId) {
    const entry = this.panes.get(paneId);
    if (!entry || !entry.chunks.length) return [];
    this.panes.delete(paneId);
    return entry.chunks.slice();
  }

  delete(paneId) {
    return this.panes.delete(paneId);
  }

  clear() {
    this.panes.clear();
  }

  get size() {
    return this.panes.size;
  }
}
