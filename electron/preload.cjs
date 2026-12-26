const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('agentsplitDesktop', {
  isDesktop: true,
  platform: process.platform,
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  readClipboardImage: () => ipcRenderer.invoke('clipboard:readImage'),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write', text),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  getInfo: () => ipcRenderer.invoke('app:info'),
  setUiTheme: (payload) => ipcRenderer.invoke('app:setUiTheme', payload || {}),
  pickDirectory: (options) => ipcRenderer.invoke('dialog:pickDirectory', options || {}),
  saveTextFile: (options) => ipcRenderer.invoke('dialog:saveTextFile', options || {}),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  getWindowState: () => ipcRenderer.invoke('window:getState'),
  setWindowZoom: (value) => ipcRenderer.invoke('window:setZoom', value),
  stepWindowZoom: (delta) => ipcRenderer.invoke('window:stepZoom', delta),
  setWindowFullscreen: (enabled) => ipcRenderer.invoke('window:setFullscreen', enabled),
  setWindowAlwaysOnTop: (enabled) => ipcRenderer.invoke('window:setAlwaysOnTop', enabled),
  moveWindowToNextDisplay: () => ipcRenderer.invoke('window:moveToNextDisplay'),
  resetWindowPosition: () => ipcRenderer.invoke('window:resetPosition'),
  setGlobalShortcuts: (enabled) => ipcRenderer.invoke('window:setGlobalShortcuts', enabled),
  openNewWindow: () => ipcRenderer.invoke('window:openNew'),
  onWindowStateChanged: (callback) => {
    ipcRenderer.on('window:state-changed', (_event, state) => {
      try {
        callback(state);
      } catch {
        // ignore
      }
    });
  },
  notify: (payload) => ipcRenderer.invoke('app:notify', payload || {}),
  onNotificationClick: (callback) => {
    ipcRenderer.on('notification:clicked', (_event, payload) => {
      try {
        callback(payload || {});
      } catch {
        // ignore
      }
    });
  },
  updateTray: (payload) => ipcRenderer.invoke('tray:update', payload || {}),
  onTrayAction: (callback) => {
    ipcRenderer.on('tray:action', (_event, action, payload) => {
      try {
        callback(action, payload || {});
      } catch {
        // ignore
      }
    });
  },
  openMagpiePanel: (url) => ipcRenderer.invoke('magpie:openPanel', url),
  stopDaemon: () => ipcRenderer.invoke('daemon:stop'),
  getUpdateStatus: () => ipcRenderer.invoke('update:getStatus'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateStatus: (callback) => {
    ipcRenderer.on('update:status', (_event, status) => {
      try {
        callback(status || {});
      } catch {
        // ignore
      }
    });
  },
});
