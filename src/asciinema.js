/**
 * Asciinema v2 cast recorder (newline-delimited JSON).
 * Header: {"version":2,...}
 * Events: [seconds, "o", "data"]
 *
 * Storage is bounded by maxBytes (serialized output payload bytes) and maxFrames.
 * Truncation drops oldest complete frames; remaining frames keep valid timestamps.
 */

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 200000;

function clampPositiveInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function safeString(value, maxLen = 512) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeDims(cols, rows, fallbackCols = 80, fallbackRows = 24) {
  const width = clampPositiveInt(cols, fallbackCols, { min: 2, max: 1000 });
  const height = clampPositiveInt(rows, fallbackRows, { min: 2, max: 500 });
  return { width, height };
}

export function createAsciinemaRecorder(options = {}) {
  const maxBytes = clampPositiveInt(options.maxBytes, DEFAULT_MAX_BYTES, { min: 1024, max: 64 * 1024 * 1024 });
  const maxFrames = clampPositiveInt(options.maxFrames, DEFAULT_MAX_FRAMES, { min: 1, max: 2_000_000 });
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const startedAtMs = Number.isFinite(Number(options.startedAtMs)) ? Number(options.startedAtMs) : now();
  const initialDims = normalizeDims(options.cols, options.rows);

  const state = {
    startedAtMs,
    width: initialDims.width,
    height: initialDims.height,
    command: safeString(options.command, 1024),
    title: safeString(options.title, 1024),
    frames: [],
    bytes: 0,
    truncated: false,
    closed: false,
  };

  function frameBytes(data) {
    // Approximate serialized event size; JSON escaping can grow it slightly.
    // Use Buffer byte length of data plus small envelope overhead.
    return Buffer.byteLength(String(data || ''), 'utf8') + 32;
  }

  function trimToBounds() {
    while (state.frames.length > 0 && (state.bytes > maxBytes || state.frames.length > maxFrames)) {
      const dropped = state.frames.shift();
      state.bytes -= dropped.bytes;
      state.truncated = true;
    }
    if (state.bytes < 0) state.bytes = 0;
  }

  function recordOutput(data, atMs = now()) {
    if (state.closed) return false;
    if (typeof data !== 'string' || data.length === 0) return false;
    const t = Math.max(0, (Number(atMs) - state.startedAtMs) / 1000);
    const bytes = frameBytes(data);
    // If a single frame is larger than the whole budget, keep recorder valid but mark truncated.
    if (bytes > maxBytes) {
      state.truncated = true;
      state.frames = [];
      state.bytes = 0;
      return false;
    }
    state.frames.push({ t, data, bytes });
    state.bytes += bytes;
    trimToBounds();
    return true;
  }

  function resize(cols, rows) {
    if (state.closed) return;
    const dims = normalizeDims(cols, rows, state.width, state.height);
    state.width = dims.width;
    state.height = dims.height;
  }

  function setMeta({ command, title } = {}) {
    if (state.closed) return;
    if (typeof command === 'string' && command.trim()) state.command = safeString(command, 1024);
    if (typeof title === 'string' && title.trim()) state.title = safeString(title, 1024);
  }

  function close(atMs = now()) {
    if (state.closed) return;
    state.closed = true;
    state.closedAtMs = Number.isFinite(Number(atMs)) ? Number(atMs) : now();
  }

  function snapshot() {
    return {
      startedAtMs: state.startedAtMs,
      width: state.width,
      height: state.height,
      command: state.command,
      title: state.title,
      frames: state.frames.map((frame) => ({ t: frame.t, data: frame.data })),
      bytes: state.bytes,
      truncated: state.truncated,
      closed: state.closed,
    };
  }

  function stats() {
    return {
      frames: state.frames.length,
      bytes: state.bytes,
      truncated: state.truncated,
      closed: state.closed,
      startedAtMs: state.startedAtMs,
    };
  }

  return {
    recordOutput,
    resize,
    setMeta,
    close,
    snapshot,
    stats,
    get maxBytes() {
      return maxBytes;
    },
    get maxFrames() {
      return maxFrames;
    },
  };
}

export function buildAsciicastV2(recording = {}, options = {}) {
  const dims = normalizeDims(recording.width ?? recording.cols, recording.height ?? recording.rows);
  const startedAtMs = Number.isFinite(Number(recording.startedAtMs)) ? Number(recording.startedAtMs) : Date.now();
  const header = {
    version: 2,
    width: dims.width,
    height: dims.height,
    timestamp: Math.floor(startedAtMs / 1000),
  };
  const title = safeString(recording.title || options.title, 1024);
  const command = safeString(recording.command || options.command, 1024);
  if (title) header.title = title;
  if (command) header.command = command;
  // Keep env minimal and non-secret; do not copy process env.
  header.env = { TERM: 'xterm-256color' };

  const frames = Array.isArray(recording.frames) ? recording.frames : [];
  const lines = [JSON.stringify(header)];
  for (const frame of frames) {
    const data = typeof frame?.data === 'string' ? frame.data : '';
    if (!data) continue;
    const t = Number(frame?.t);
    const time = Number.isFinite(t) && t >= 0 ? t : 0;
    lines.push(JSON.stringify([time, 'o', data]));
  }
  return `${lines.join('\n')}\n`;
}

export function asciicastFilename({ title, paneId, exportedAt = new Date() } = {}) {
  const stamp = exportedAt instanceof Date && !Number.isNaN(exportedAt.getTime())
    ? exportedAt.toISOString().replace(/[:.]/g, '-')
    : new Date().toISOString().replace(/[:.]/g, '-');
  const baseRaw = safeString(title || paneId || 'terminal', 80) || 'terminal';
  const base = baseRaw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'terminal';
  return `${base}-${stamp}.cast`;
}
