const TOKEN_KEY = 'agentsplit.token';

export function initToken() {
  const url = new URL(window.location.href);
  const queryToken = url.searchParams.get('token');
  if (queryToken) {
    sessionStorage.setItem(TOKEN_KEY, queryToken);
    url.searchParams.delete('token');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
}

export function getToken() {
  return sessionStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token) {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export function desktopBridge() {
  return window.agentsplitDesktop || null;
}

export async function apiFetch(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      cache: 'no-store',
    });
  } catch (err) {
    const wrapped = new Error('无法连接到本地服务');
    wrapped.code = 'NETWORK';
    wrapped.cause = err;
    throw wrapped;
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!response.ok) {
    const err = new Error(data?.error || `请求失败 (${response.status})`);
    err.status = response.status;
    err.code = data?.code;
    throw err;
  }
  return data;
}

export async function readClipboard() {
  const desktop = desktopBridge();
  if (desktop?.readClipboard) {
    try {
      return String((await desktop.readClipboard()) ?? '');
    } catch {
      return '';
    }
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return '';
  }
}

export async function writeClipboard(text) {
  const value = String(text ?? '');
  const desktop = desktopBridge();
  if (desktop?.writeClipboard) {
    try {
      await desktop.writeClipboard(value);
      return true;
    } catch {
      // fall through
    }
  }
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function openExternal(url) {
  const desktop = desktopBridge();
  if (desktop?.openExternal) {
    desktop.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** WebSocket client with automatic reconnect (exponential backoff). */
export class SocketClient {
  constructor({ onMessage, onOpen, onClose, onStateChange }) {
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onStateChange = onStateChange;
    this.ws = null;
    this.closed = false;
    this.attempt = 0;
    this.retryTimer = null;
    this.state = 'idle';
  }

  get readyState() {
    return this.ws ? this.ws.readyState : WebSocket.CLOSED;
  }

  connect() {
    this.closed = false;
    this._open();
  }

  _setState(state) {
    if (this.state !== state) {
      this.state = state;
      this.onStateChange?.(state);
    }
  }

  _open() {
    clearTimeout(this.retryTimer);
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this._setState('connecting');
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getToken();
    const url = `${proto}//${window.location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this._setState('open');
      this.onOpen?.();
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      this.onMessage?.(message);
    };
    ws.onclose = () => {
      // Ignore late close events from a socket that has already been replaced
      // by reconnectNow()/close(); otherwise a reconnect can be marked closed.
      if (this.ws !== ws) return;
      this.ws = null;
      this._setState('closed');
      this.onClose?.();
      if (!this.closed) this._scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }

  _scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(5000, 700 * Math.pow(1.7, this.attempt));
    this.attempt = Math.min(this.attempt + 1, 8);
    this.retryTimer = setTimeout(() => this._open(), delay);
  }

  reconnectNow() {
    this.attempt = 0;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this._open();
  }

  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this._setState('closed');
  }
}
