/** Bounded per-pane terminal input queue used when the WebSocket is offline. */

export const DEFAULT_MAX_PENDING_INPUT_CHARS = 512 * 1024;
export const DEFAULT_INPUT_CHUNK_CHARS = 128 * 1024;

function inputChunkEnd(text, offset, size) {
  let end = Math.min(text.length, offset + size);
  const high = text.charCodeAt(end - 1);
  const low = text.charCodeAt(end);
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
    // A one-unit limit must still make progress through a two-unit code point.
    end += end - offset === 1 ? 1 : -1;
  }
  return end;
}

export function splitTerminalInput(data, maxChunkChars = DEFAULT_INPUT_CHUNK_CHARS) {
  const text = typeof data === 'string' ? data : '';
  if (!text) return [];
  const size = Math.max(1, Math.trunc(Number(maxChunkChars) || DEFAULT_INPUT_CHUNK_CHARS));
  if (text.length <= size) return [text];
  const chunks = [];
  for (let offset = 0; offset < text.length;) {
    const end = inputChunkEnd(text, offset, size);
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export class TerminalInputQueue {
  constructor({
    maxChars = DEFAULT_MAX_PENDING_INPUT_CHARS,
    maxChunkChars = DEFAULT_INPUT_CHUNK_CHARS,
  } = {}) {
    this.maxChars = Math.max(1, Math.trunc(Number(maxChars) || DEFAULT_MAX_PENDING_INPUT_CHARS));
    this.maxChunkChars = Math.max(1, Math.trunc(Number(maxChunkChars) || DEFAULT_INPUT_CHUNK_CHARS));
    this.panes = new Map();
    this.chars = 0;
    this.owners = new Map();
  }

  pending(paneId) {
    return this.panes.get(paneId)?.length || 0;
  }

  paneIds() {
    return Array.from(this.panes.keys());
  }

  enqueue(paneId, data, owner = '') {
    const text = typeof data === 'string' ? data : '';
    if (!paneId || !text) return { queued: 0, dropped: 0, pending: this.pending(paneId) };
    const current = this.panes.get(paneId) || '';
    if (current.length + text.length > this.maxChars || (current && this.owners.get(paneId) !== owner)) {
      this.delete(paneId);
      return { queued: 0, dropped: current.length + text.length, pending: 0 };
    }
    this.owners.set(paneId, owner);
    const combined = current + text;
    this.chars += combined.length - current.length;
    this.panes.set(paneId, combined);
    return { queued: text.length, dropped: 0, pending: combined.length };
  }

  /** Send queued chunks in order; stop at the first chunk the transport rejects. */
  drain(paneId, sendChunk) {
    const pending = this.panes.get(paneId) || '';
    if (!pending || typeof sendChunk !== 'function') {
      return { sent: 0, remaining: pending.length, failed: false };
    }
    let offset = 0;
    while (offset < pending.length) {
      const chunk = pending.slice(offset, inputChunkEnd(pending, offset, this.maxChunkChars));
      let ok = true;
      try {
        ok = sendChunk(chunk) !== false;
      } catch {
        ok = false;
      }
      if (!ok) break;
      offset += chunk.length;
    }
    const rest = pending.slice(offset);
    if (rest) this.panes.set(paneId, rest);
    else { this.panes.delete(paneId); this.owners.delete(paneId); }
    this.chars = Math.max(0, this.chars - offset);
    return { sent: offset, remaining: rest.length, failed: rest.length > 0 };
  }

  delete(paneId) {
    const current = this.panes.get(paneId);
    if (current === undefined) return false;
    this.panes.delete(paneId);
    this.owners.delete(paneId);
    this.chars = Math.max(0, this.chars - current.length);
    return true;
  }

  clear() {
    this.panes.clear();
    this.owners.clear();
    this.chars = 0;
  }
}
