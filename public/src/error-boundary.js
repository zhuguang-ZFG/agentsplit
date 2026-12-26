const MAX_ERRORS = 20;
const errors = [];

function describeReason(reason) {
  if (reason instanceof Error) return reason.message || reason.name || 'Error';
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

/** Normalize one client-side error entry for the ring buffer/toast. */
export function normalizeClientError(kind, message, source = '') {
  const text = String(message ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return {
    at: Date.now(),
    kind: String(kind || 'error').slice(0, 40),
    message: (text || '未知错误').slice(0, 500),
    source: String(source || '').slice(0, 200),
  };
}

/**
 * Global error boundary: records window errors and unhandled promise
 * rejections into a bounded ring buffer and reports each distinct message at
 * most once per `dedupeMs` through `onError` (used for a toast). Never throws.
 */
export function installErrorBoundary({ target = globalThis, onError, dedupeMs = 5000, maxEntries = MAX_ERRORS } = {}) {
  if (!target || typeof target.addEventListener !== 'function') {
    return { uninstall() {}, errors: () => errors.slice() };
  }
  const recent = new Map();
  const limit = Math.max(1, Math.min(100, Number(maxEntries) || MAX_ERRORS));
  const record = (kind, message, source) => {
    const entry = normalizeClientError(kind, message, source);
    errors.push(entry);
    while (errors.length > limit) errors.shift();
    const key = `${entry.kind}:${entry.message}`;
    const now = Date.now();
    if (now - (recent.get(key) || 0) < dedupeMs) return;
    recent.set(key, now);
    if (recent.size > 100) {
      for (const [item, at] of recent) if (now - at >= dedupeMs) recent.delete(item);
    }
    try {
      onError?.(entry);
    } catch {
      // The boundary must never throw from its own handler.
    }
  };
  const onWindowError = (event) => {
    record('error', event?.error?.message || event?.message || '脚本错误', event?.filename || '');
  };
  const onRejection = (event) => {
    record('unhandledrejection', describeReason(event?.reason), '');
  };
  target.addEventListener('error', onWindowError);
  target.addEventListener('unhandledrejection', onRejection);
  return {
    uninstall() {
      target.removeEventListener?.('error', onWindowError);
      target.removeEventListener?.('unhandledrejection', onRejection);
    },
    errors: () => errors.slice(),
  };
}

/** Recent client-side errors captured by the boundary (newest last). */
export function recentClientErrors() {
  return errors.slice();
}
