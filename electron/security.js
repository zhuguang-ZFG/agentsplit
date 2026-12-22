const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const RENDERER_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);

function parseUrl(value) {
  try {
    return new URL(String(value || ''));
  } catch {
    return null;
  }
}

/** True when `target` belongs to the local AgentSplit server currently loaded at `appBaseUrl`. */
export function isTrustedAppOrigin(target, appBaseUrl) {
  const base = parseUrl(appBaseUrl);
  const url = parseUrl(target);
  if (!base || !url) return false;
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1') return false;
  return url.origin === base.origin;
}

export function isRendererPermissionAllowed(permission, requestingUrl, appBaseUrl, { panelOrigin = '' } = {}) {
  const name = String(permission || '');
  if (!RENDERER_PERMISSIONS.has(name)) return false;
  if (isTrustedAppOrigin(requestingUrl, appBaseUrl)) return true;
  // The Magpie panel is a separate local origin; let its copy buttons work.
  return name === 'clipboard-sanitized-write' && Boolean(panelOrigin) && isTrustedAppOrigin(requestingUrl, panelOrigin);
}

/**
 * Normalize an update feed override. HTTPS is required except for loopback
 * hosts, which are only useful for local release testing.
 */
export function normalizeUpdateFeedUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const url = parseUrl(text);
  if (!url || url.username || url.password) return null;
  if (url.protocol === 'https:') return text.replace(/\/+$/, '');
  if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) {
    return text.replace(/\/+$/, '');
  }
  return null;
}
