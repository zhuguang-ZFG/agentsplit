const TOKEN_KEY = 'agentsplit.token';

export function initToken() {
  const url = new URL(window.location.href);
  const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
  const hashParams = new URLSearchParams(hash);
  const hashToken = hashParams.get('token');
  if (hashToken) {
    sessionStorage.setItem(TOKEN_KEY, hashToken);
    hashParams.delete('token');
    const remaining = hashParams.toString();
    url.hash = remaining ? `#${remaining}` : '';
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

export async function apiFetch(path, { method = 'GET', body, signal, timeoutMs = 60000 } = {}) {
  const headers = { Accept: 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const timeout = Number(timeoutMs);
  const timeoutEnabled = Number.isFinite(timeout) && timeout > 0 && typeof AbortController === 'function';
  const controller = typeof AbortController === 'function' && (timeoutEnabled || signal) ? new AbortController() : null;
  const requestSignal = controller?.signal || signal;
  let timer = null;
  let timedOut = false;
  let callerAborted = false;
  let removeAbortListener = null;
  if (controller) {
    if (signal) {
      if (signal.aborted) {
        callerAborted = true;
        controller.abort();
      } else {
        const abort = () => {
          callerAborted = true;
          controller.abort();
        };
        signal.addEventListener('abort', abort, { once: true });
        removeAbortListener = () => signal.removeEventListener('abort', abort);
      }
    }
    if (timeoutEnabled) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.max(1, Math.min(10 * 60 * 1000, Math.trunc(timeout))));
    }
  }
  let response;
  let data = null;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: requestSignal,
      cache: 'no-store',
    });
    const text = await response.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
  } catch (err) {
    if (callerAborted || (signal?.aborted && !timedOut)) {
      const wrapped = new Error('请求已取消');
      wrapped.name = 'AbortError';
      wrapped.code = 'ABORTED';
      wrapped.cause = err;
      throw wrapped;
    }
    if (timedOut) {
      const wrapped = new Error('本地服务请求超时，请稍后重试');
      wrapped.code = 'TIMEOUT';
      wrapped.cause = err;
      throw wrapped;
    }
    const wrapped = new Error('无法连接到本地服务');
    wrapped.code = 'NETWORK';
    wrapped.cause = err;
    throw wrapped;
  } finally {
    clearTimeout(timer);
    removeAbortListener?.();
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

function encodeWsTokenProtocol(token) {
  if (!token) return '';
  try {
    const bytes = new TextEncoder().encode(String(token));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const base64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `agentsplit.token.${base64}`;
  } catch {
    return '';
  }
}

/** WebSocket client with automatic reconnect (exponential backoff). */
export class SocketClient {
  constructor({ onMessage, onOpen, onClose, onStateChange, heartbeatIntervalMs = 15000, heartbeatTimeoutMs = 45000 }) {
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onStateChange = onStateChange;
    this.ws = null;
    this.closed = false;
    this.attempt = 0;
    this.retryTimer = null;
    this.state = 'idle';
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.heartbeatTimer = null;
    this.lastPongAt = 0;
  }

  _stopHeartbeat() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.lastPongAt = Date.now();
    if (typeof setInterval !== 'function' || !(this.heartbeatIntervalMs > 0)) return;
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.heartbeatTimeoutMs > 0 && Date.now() - this.lastPongAt > this.heartbeatTimeoutMs) {
        // Half-open connection (sleep/proxy drop): force onclose to trigger reconnect.
        this._stopHeartbeat();
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      // Browser WebSockets do not expose server ping/pong; use an app-level ping.
      this.send({ type: 'ping', t: Date.now() });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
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
    const url = `${proto}//${window.location.host}/ws`;
    const protocols = ['agentsplit'];
    const tokenProtocol = encodeWsTokenProtocol(token);
    if (tokenProtocol) protocols.push(tokenProtocol);
    let ws;
    try {
      ws = new WebSocket(url, protocols);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this._startHeartbeat();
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
      if (message && message.type === 'pong') {
        this.lastPongAt = Date.now();
        return;
      }
      this.onMessage?.(message);
    };
    ws.onclose = () => {
      // Ignore late close events from a socket that has already been replaced
      // by reconnectNow()/close(); otherwise a reconnect can be marked closed.
      if (this.ws !== ws) return;
      this._stopHeartbeat();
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
    this._stopHeartbeat();
    const old = this.ws;
    this.ws = null;
    if (old) {
      try {
        old.close();
      } catch {
        // ignore
      }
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
    this._stopHeartbeat();
    const old = this.ws;
    this.ws = null;
    if (old) {
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    this._setState('closed');
  }
}
