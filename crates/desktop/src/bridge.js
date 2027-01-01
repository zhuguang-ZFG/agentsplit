/* global window, __ACCESS_TOKEN__ */
(() => {
  const token = __ACCESS_TOKEN__;
  const callbacks = new Map();
  const paths = new Map();
  const call = async (action, payload = {}) => {
    const response = await window.fetch('/api/desktop/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ ...payload, windowLabel: '__WINDOW_LABEL__' }),
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error || 'Desktop request failed'), { code: value.code });
    return value;
  };
  const listen = (event, callback) => {
    if (typeof callback !== 'function') return () => {};
    if (!callbacks.has(event)) callbacks.set(event, new Set());
    callbacks.get(event).add(callback);
    return () => callbacks.get(event)?.delete(callback);
  };
  const bridge = {
    isDesktop: true, platform: '__PLATFORM__',
    readClipboard: () => call('readClipboard'),
    readClipboardImage: () => call('readClipboardImage'),
    writeClipboard: (text) => call('writeClipboard', { text }),
    openExternal: (url) => call('openExternal', { url }),
    getInfo: () => call('getInfo'),
    setUiTheme: (payload) => call('setUiTheme', payload || {}),
    pickDirectory: (options) => call('pickDirectory', options || {}),
    saveTextFile: (options) => call('saveTextFile', options || {}),
    getPathForFile: (file) => paths.get(file?.name) || '',
    getWindowState: () => call('getWindowState'),
    setWindowZoom: (value) => call('setWindowZoom', { value }),
    stepWindowZoom: (delta) => call('stepWindowZoom', { delta }),
    setWindowFullscreen: (enabled) => call('setWindowFullscreen', { enabled }),
    setWindowAlwaysOnTop: (enabled) => call('setWindowAlwaysOnTop', { enabled }),
    moveWindowToNextDisplay: () => call('moveWindowToNextDisplay'),
    resetWindowPosition: () => call('resetWindowPosition'),
    setGlobalShortcuts: (enabled) => call('setGlobalShortcuts', { enabled }),
    openNewWindow: () => call('openNewWindow'),
    onWindowStateChanged: (callback) => listen('window-state', callback),
    onFileDrop: (callback) => listen('file-drop', callback),
    notify: (payload) => call('notify', payload || {}),
    onNotificationClick: (callback) => listen('notification-click', callback),
    updateTray: (payload) => call('updateTray', payload || {}),
    onTrayAction: (callback) => listen('tray-action', callback),
    openMagpiePanel: (url) => call('openMagpiePanel', { url }),
    stopDaemon: () => call('stopDaemon'),
    getUpdateStatus: () => call('getUpdateStatus'),
    checkForUpdates: () => call('checkForUpdates'),
    downloadUpdate: () => call('downloadUpdate'),
    installUpdate: () => call('installUpdate'),
    onUpdateStatus: (callback) => listen('update-status', callback),
  };
  Object.defineProperty(window, 'agentsplitDesktop', { value: Object.freeze(bridge) });
  let closed = false;
  let socket = null;
  let timer = null;
  const connect = () => {
    if (closed) return;
    const url = new window.URL('/ws', window.location.href);
    url.protocol = 'ws:';
    url.searchParams.set('token', token);
    socket = new window.WebSocket(url);
    socket.addEventListener('message', ({ data }) => {
      let event;
      try { event = JSON.parse(data); } catch { return; }
      if (event.windowLabel && event.windowLabel !== '__WINDOW_LABEL__') return;
      if (event.type === 'desktop-file-drop') {
        paths.clear();
        for (const path of event.paths || []) paths.set(path.split(/[\/\\]/).pop(), path);
      }
      const kind = String(event.type || '').replace(/^desktop-/, '');
      for (const callback of callbacks.get(kind) || []) {
        try {
          if (kind === 'tray-action') {
            const p = event.payload || {};
            callback(typeof p === 'string' ? p : p.action, p.data || p.payload || {});
          } else {
            callback(event.payload || {});
          }
        } catch { /* Isolate application callbacks. */ }
      }
    });
    socket.addEventListener('close', () => { if (!closed) timer = window.setTimeout(connect, 1500); });
  };
  window.addEventListener('beforeunload', () => { closed = true; window.clearTimeout(timer); socket?.close(); });
  connect();
})();
