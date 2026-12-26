import electron from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobalStateExtensions } from '../src/omp-pi.js';
import {
  checkDaemonHealth,
  clearDaemonInfo,
  computeAppBuildId,
  isProcessAlive,
  readDaemonInfo,
} from '../src/daemon.js';
import { isRendererPermissionAllowed, isTrustedAppOrigin } from './security.js';
import { createDaemonManager } from './daemon-manager.js';
import { setupAutoUpdater } from './updater-setup.js';
import { rebuildTrayMenuImpl } from './tray-renderer.js';
import { writeFileAtomicSync } from '../src/file-store.js';
import { writeWebSession, clearWebSession } from '../src/agent-discovery.js';
import {
  clampZoom,
  normalizeWindowState,
  initialBounds,
  nextDisplayBounds,
  resetBounds,
} from '../src/window-state.js';
import { normalizeNotificationPayload } from '../src/notification.js';

const {
  app,
  BrowserWindow,
  ipcMain,
  clipboard,
  shell,
  Menu,
  dialog,
  nativeImage,
  nativeTheme,
  screen,
  globalShortcut,
  Notification,
  Tray,
  session,
} = electron;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ICON_PATH = path.join(ROOT, 'assets', 'icon.png');
let cachedAppBuildId = '';
function appBuildId() {
  if (!cachedAppBuildId) cachedAppBuildId = computeAppBuildId(ROOT);
  return cachedAppBuildId;
}
const STARTUP_SPLASH_URL = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentSplit</title>
<style>
html,body{margin:0;height:100%;}
body{display:flex;align-items:center;justify-content:center;background:#f3f2ee;color:#201f1c;font-family:"Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
.card{display:flex;flex-direction:column;align-items:center;gap:8px;padding:0;}
.spinner{width:22px;height:22px;border-radius:50%;border:2px solid rgba(32,31,28,.16);border-top-color:#2457a7;animation:spin .9s linear infinite;}
.title{font-size:13px;font-weight:600;}
.message{font-size:11px;color:#645f56;}
@keyframes spin{to{transform:rotate(360deg);}}
@media (prefers-color-scheme:dark){body{background:#141413;color:#ece9e2;}.spinner{border-color:rgba(236,233,226,.16);border-top-color:#7ea5de;}.message{color:#9c968a;}}
@media (prefers-reduced-motion:reduce){.spinner{animation:none;}}
</style>
</head>
<body><div class="card" role="status" aria-live="polite"><div class="spinner" aria-hidden="true"></div><div class="title">正在启动 AgentSplit</div><div class="message">准备本地终端服务…</div></div></body>
</html>`)}`;

if (!process.env.AGENTSPLIT_MAX_PANES) {
  process.env.AGENTSPLIT_MAX_PANES = '12';
}
process.env.AGENTSPLIT_DESKTOP = '1';

let mainWindow = null;
const appWindows = new Map();
const MAX_APP_WINDOWS = 4;
let serverHandle = null;
let quitting = false;
let serverShutdownStarted = false;
let usedDaemon = false;
let daemonWatchdogTimer = null;
let daemonRecoveryInFlight = null;
let daemonMaintenance = null;
let tray = null;
let trayState = {
  projectPath: '',
  projectName: '',
  recentProjects: [],
  paneCount: 0,
  blockedCount: 0,
  workingCount: 0,
};
let updateState = {
  status: 'idle',
  version: null,
  releaseName: null,
  releaseDate: null,
  percent: null,
  message: '',
  error: null,
  checkedAt: null,
};
let autoUpdater = null;
let updaterLoadPromise = null;
let updaterInitPromise = null;
let updateCheckInFlight = false;
let updateCheckTimer = null;
const updaterNotification = { lastVersion: null };
let appUrl = null;
let appBaseUrl = null;
let magpiePanelWindow = null;
let magpiePanelOrigin = '';
let windowState = normalizeWindowState(null);
let windowStateFile = null;
let windowStateSaveTimer = null;
let shortcutsEnabled = false;

const GLOBAL_SHORTCUTS = [
  { accelerator: 'CommandOrControl+Alt+Up', action: () => stepZoom(0.1, activeWindowRecord()) },
  { accelerator: 'CommandOrControl+Alt+Down', action: () => stepZoom(-0.1, activeWindowRecord()) },
  { accelerator: 'CommandOrControl+Alt+0', action: () => applyZoom(1, activeWindowRecord()) },
  { accelerator: 'CommandOrControl+Alt+F', action: () => toggleFullscreen(activeWindowRecord()) },
  { accelerator: 'CommandOrControl+Alt+T', action: () => toggleAlwaysOnTop(activeWindowRecord()) },
];

app.setName('AgentSplit');
if (process.platform === 'win32') app.setAppUserModelId('com.agentsplit.app');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

function windowStatePath() {
  const configDir = process.env.AGENTSPLIT_HOME
    ? path.resolve(process.env.AGENTSPLIT_HOME)
    : path.join(os.homedir(), '.agentsplit');
  return path.join(configDir, 'window-state.json');
}

function loadWindowState() {
  windowStateFile = windowStatePath();
  try {
    windowState = normalizeWindowState(JSON.parse(fs.readFileSync(windowStateFile, 'utf8')));
  } catch {
    windowState = normalizeWindowState(null);
  }
  return windowState;
}

function saveWindowStateNow() {
  if (!windowStateFile) return;
  try {
    writeFileAtomicSync(windowStateFile, `${JSON.stringify(windowState, null, 2)}\n`, { encoding: 'utf8' });
  } catch {
    // Persisting window state is best-effort.
  }
}

function scheduleSaveWindowState() {
  clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(saveWindowStateNow, 250);
  windowStateSaveTimer.unref?.();
}

function isSameOrigin(target, base) {
  try {
    return new URL(target).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

function windowRecordFor(win) {
  if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return null;
  const id = win.webContents && typeof win.webContents.id === 'number' ? win.webContents.id : null;
  return id === null ? null : appWindows.get(id) || null;
}

function windowRecordForSender(sender) {
  if (!sender || typeof sender.id !== 'number') return null;
  const record = appWindows.get(sender.id) || null;
  if (!record || !record.win || record.win.isDestroyed()) return null;
  return record;
}

function liveAppWindows() {
  const list = [];
  for (const record of appWindows.values()) {
    if (record.win && !record.win.isDestroyed()) list.push(record);
  }
  return list;
}

function primaryWindowRecord() {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  return win ? windowRecordFor(win) : null;
}

function anyAppWindowRecord() {
  const live = liveAppWindows();
  return live[live.length - 1] || null;
}

function resolveWindowRecord(target) {
  if (target) return target.state && target.win ? target : windowRecordFor(target);
  return primaryWindowRecord() || anyAppWindowRecord();
}

function activeWindowRecord() {
  try {
    const focused = BrowserWindow.getFocusedWindow();
    const record = focused ? windowRecordFor(focused) : null;
    if (record) return record;
  } catch {
    // Fall back to the primary window when focus is unavailable.
  }
  return resolveWindowRecord(null);
}

function focusWindowRecord(record) {
  const win = record?.win;
  if (!win || win.isDestroyed()) return false;
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } catch {
    return false;
  }
  return true;
}

/**
 * Place an additional window relative to `baseBounds` with a cascade offset,
 * clamped inside the nearest display work area so it can never open off-screen.
 */
function cascadeWindowBounds(baseBounds, displays, step = 36) {
  const validBase =
    baseBounds && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(Number(baseBounds[key])));
  const base = validBase ? baseBounds : initialBounds(null, displays);
  const offset = Math.max(0, Math.round(Number(step) || 0));
  const next = {
    x: Math.round(Number(base.x)) + offset,
    y: Math.round(Number(base.y)) + offset,
    width: Math.round(Number(base.width)),
    height: Math.round(Number(base.height)),
  };
  const areas = (Array.isArray(displays) ? displays : [])
    .map((display) => display?.workArea || display?.bounds)
    .filter(
      (area) => area && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(Number(area[key]))),
    );
  if (!areas.length) return next;
  let area = areas[0];
  let best = Infinity;
  for (const candidate of areas) {
    const dx =
      next.x < candidate.x
        ? candidate.x - next.x
        : next.x > candidate.x + candidate.width
          ? next.x - (candidate.x + candidate.width)
          : 0;
    const dy =
      next.y < candidate.y
        ? candidate.y - next.y
        : next.y > candidate.y + candidate.height
          ? next.y - (candidate.y + candidate.height)
          : 0;
    const distance = dx * dx + dy * dy;
    if (distance < best) {
      best = distance;
      area = candidate;
    }
  }
  next.x = Math.max(area.x, Math.min(next.x, area.x + area.width - Math.min(next.width, area.width)));
  next.y = Math.max(area.y, Math.min(next.y, area.y + area.height - Math.min(next.height, area.height)));
  return next;
}

function displayList() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((display) => ({
    id: display.id,
    label: display.label || `显示器 ${display.id}`,
    bounds: display.bounds,
    workArea: display.workArea,
    scaleFactor: display.scaleFactor,
    primary: display.id === primaryId,
  }));
}

function windowStateSnapshot(target = null) {
  const record = resolveWindowRecord(target);
  const win = record && record.win && !record.win.isDestroyed() ? record.win : null;
  const displays = displayList();
  const bounds = win ? win.getNormalBounds() : record ? record.state.bounds : windowState.bounds;
  let currentDisplayId = null;
  if (win && displays.length) {
    try {
      currentDisplayId = screen.getDisplayMatching(win.getBounds()).id;
    } catch {
      currentDisplayId = null;
    }
  }
  return {
    zoomFactor: record ? record.state.zoomFactor : windowState.zoomFactor,
    fullscreen: win ? win.isFullScreen() : record ? record.state.fullscreen : windowState.fullscreen,
    maximized: win ? win.isMaximized() : false,
    alwaysOnTop: win ? win.isAlwaysOnTop() : record ? record.state.alwaysOnTop : windowState.alwaysOnTop,
    globalShortcuts: shortcutsEnabled,
    bounds: bounds || null,
    displays,
    currentDisplayId,
    configFile: windowStateFile,
  };
}

function showMainWindow() {
  const record = primaryWindowRecord() || anyAppWindowRecord();
  if (record) focusWindowRecord(record);
}

function sendTrayAction(action, payload = {}) {
  showMainWindow();
  const record = primaryWindowRecord() || anyAppWindowRecord();
  if (record) {
    try {
      record.win.webContents.send('tray:action', action, payload);
    } catch {
      // ignore
    }
  }
}

function rebuildTrayMenu() {
  rebuildTrayMenuImpl({
    tray, trayState, appUrl, usedDaemon, app, Menu, showMainWindow, sendTrayAction, openNewAppWindow,
    stopDaemonProcess,
    onQuit: () => { quitting = true; },
    clearWatchdog: () => { clearInterval(daemonWatchdogTimer); daemonWatchdogTimer = null; },
  });
}

function updateTrayState(payload = {}) {
  const clean = (value) => (typeof value === 'string' ? value.trim().slice(0, 600) : '');
  const recentProjects = Array.isArray(payload.recentProjects)
    ? payload.recentProjects.map(clean).filter(Boolean).slice(0, 10)
    : [];
  trayState = {
    projectPath: clean(payload.projectPath),
    projectName: clean(payload.projectName).slice(0, 80),
    recentProjects,
    paneCount: Math.max(0, Math.min(99, Number(payload.paneCount) || 0)),
    blockedCount: Math.max(0, Math.min(99, Number(payload.blockedCount) || 0)),
    workingCount: Math.max(0, Math.min(99, Number(payload.workingCount) || 0)),
  };
  rebuildTrayMenu();
  return Boolean(tray);
}

function createTray() {
  if (tray) return;
  try {
    let source = nativeImage.createEmpty();
    if (fs.existsSync(ICON_PATH)) {
      try {
        source = nativeImage.createFromBuffer(fs.readFileSync(ICON_PATH));
      } catch {
        source = nativeImage.createFromPath(ICON_PATH);
      }
    }
    const image = source.isEmpty() ? source : source.resize({ width: 16, height: 16 });
    if (image.isEmpty()) throw new Error('托盘图标为空');
    tray = new Tray(image);
    tray.setToolTip('AgentSplit');
    tray.on('click', () => {
      const record = primaryWindowRecord() || anyAppWindowRecord();
      if (record) {
        const win = record.win;
        if (win.isVisible() && win.isFocused()) win.hide();
        else focusWindowRecord(record);
      } else if (appUrl) {
        createWindow(appUrl, appBaseUrl);
      }
    });
    tray.on('double-click', () => showMainWindow());
    rebuildTrayMenu();
  } catch (err) {
    console.error('[agentsplit] 创建系统托盘失败：', err?.message || err);
    tray = null;
  }
}

function updateSupported() {
  return Boolean(app.isPackaged);
}

function isPortableUnpacked() {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  try {
    const executable = path.resolve(process.execPath);
    const execDir = path.dirname(executable);
    const dir = execDir.toLowerCase();
    const base = path.basename(dir);
    if (
      base === 'win-unpacked' ||
      base.startsWith('win-unpacked-') ||
      /[\\/]release[\\/]win-unpacked(?:-[^\\/]+)?([\\/]|$)/.test(dir)
    ) {
      return true;
    }
    return !fs.existsSync(path.join(execDir, 'Uninstall AgentSplit.exe'));
  } catch {
    return false;
  }
}

function updateSnapshot() {
  const portable = isPortableUnpacked();
  return {
    ...updateState,
    supported: updateSupported(),
    portable,
    installSupported: updateSupported() && !portable,
    currentVersion: app.getVersion(),
    autoCheck: process.env.AGENTSPLIT_DISABLE_UPDATE_CHECK !== '1',
  };
}

function broadcastUpdateStatus() {
  const snapshot = updateSnapshot();
  for (const record of liveAppWindows()) {
    try {
      record.win.webContents.send('update:status', snapshot);
    } catch {
      // ignore windows that are tearing down
    }
  }
}

function setUpdateState(patch) {
  updateState = { ...updateState, ...patch };
  broadcastUpdateStatus();
  return updateSnapshot();
}

function loadAutoUpdater() {
  if (autoUpdater) return Promise.resolve(autoUpdater);
  if (!updaterLoadPromise) {
    updaterLoadPromise = import('electron-updater')
      .then((mod) => {
        autoUpdater = mod?.autoUpdater || mod?.default?.autoUpdater || mod?.default || mod;
        return autoUpdater;
      })
      .catch((err) => {
        updaterLoadPromise = null;
        throw err;
      });
  }
  return updaterLoadPromise;
}

function initializeAutoUpdater() {
  if (!updaterInitPromise) {
    updaterInitPromise = initAutoUpdater().then(
      (result) => {
        if (!result) updaterInitPromise = null;
        return result;
      },
      (err) => {
        updaterInitPromise = null;
        throw err;
      },
    );
  }
  return updaterInitPromise;
}

function updateYamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const text = String(value);
  if (/^[A-Za-z0-9_.\/-]+$/.test(text)) return text;
  return JSON.stringify(text);
}

function publishConfigFromPackage() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
    const raw = pkg?.build?.publish;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const publish = list.find(
      (item) => item && typeof item === 'object' && typeof item.provider === 'string' && item.provider,
    );
    if (publish) {
      if (publish.publishAutoUpdate === false) return null;
      const config = { ...publish };
      delete config.publishAutoUpdate;
      config.updaterCacheDirName =
        config.updaterCacheDirName ||
        `${String(pkg.name || 'app').toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}-updater`;
      return config;
    }
    // electron-builder strips `build` from the packaged package.json. Fall
    // back to repository metadata, matching electron-builder's own automatic
    // GitHub publish detection.
    const repository =
      (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url) || pkg.homepage || '';
    const match = /github\.com[:/]([^/\s]+)\/([^/\s#?]+)/i.exec(String(repository));
    if (!match) return null;
    const repo = match[2].replace(/\.git$/i, '');
    if (!repo) return null;
    const updaterCacheDirName = `${String(pkg.name || 'app')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')}-updater`;
    return { provider: 'github', owner: match[1], repo, updaterCacheDirName };
  } catch {
    return null;
  }
}

function ensureAppUpdateConfig() {
  const configPath = path.join(process.resourcesPath, 'app-update.yml');
  try {
    if (fs.statSync(configPath).isFile()) return true;
  } catch {
    // electron-builder --dir unpacked builds do not generate app-update.yml.
  }
  const config = publishConfigFromPackage();
  if (!config) return false;
  const lines = Object.entries(config)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}: ${updateYamlScalar(value)}`);
  if (!lines.length) return false;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        return fs.statSync(configPath).isFile();
      } catch {
        return false;
      }
    }
    return false;
  }
}

async function initAutoUpdater() {
  updateState.currentVersion = app.getVersion();
  if (!app.isPackaged) {
    setUpdateState({ status: 'disabled', message: '开发模式不执行自动更新（请使用安装包版本）' });
    return null;
  }
  if (!ensureAppUpdateConfig()) {
    setUpdateState({
      status: 'disabled',
      message: '当前版本缺少自动更新配置（app-update.yml），已跳过自动更新检查',
      error: null,
    });
    return null;
  }
  try {
    autoUpdater = await loadAutoUpdater();
  } catch (err) {
    setUpdateState({
      status: 'error',
      message: '自动更新初始化失败',
      error: String(err?.message || err || '未知错误').slice(0, 400),
      checkedAt: Date.now(),
    });
    return null;
  }
  setupAutoUpdater(autoUpdater, {
    app, setUpdateState, updateState, Notification, showMainWindow, isPortableUnpacked,
    notificationState: updaterNotification,
  });
  autoUpdater.on('error', (err) => {
    if (daemonMaintenance === 'installing') daemonMaintenance = null;
    setUpdateState({
      status: 'error',
      message: '自动更新失败',
      error: String(err?.message || err || '未知错误').slice(0, 400),
      checkedAt: Date.now(),
    });
  });
  return autoUpdater;
}

async function checkForUpdates({ manual = false } = {}) {
  if (!updateSupported()) {
    return setUpdateState({ status: 'disabled', message: '当前版本不支持自动更新（请使用安装包版本）', error: null });
  }
  await initializeAutoUpdater();
  if (!autoUpdater) return updateSnapshot();
  if (updateCheckInFlight) return updateSnapshot();
  updateCheckInFlight = true;
  setUpdateState({ status: 'checking', message: '正在检查更新…', error: null, percent: null });
  try {
    await autoUpdater.checkForUpdates();
    if (updateState.status === 'checking' && manual) {
      setUpdateState({ message: '检查完成', checkedAt: Date.now() });
    }
  } catch (err) {
    if (updateState.status !== 'error') {
      setUpdateState({
        status: 'error',
        message: '检查更新失败',
        error: String(err?.message || err || '未知错误').slice(0, 400),
        checkedAt: Date.now(),
      });
    }
  } finally {
    updateCheckInFlight = false;
  }
  return updateSnapshot();
}

async function downloadUpdate() {
  if (!updateSupported()) {
    return setUpdateState({ status: 'disabled', message: '当前版本不支持自动更新', error: null });
  }
  await initializeAutoUpdater();
  if (!autoUpdater) return updateSnapshot();
  if (updateState.status !== 'available' && updateState.status !== 'downloading') {
    return setUpdateState({ error: updateState.error || '当前没有可下载的更新', message: '请先检查更新' });
  }
  setUpdateState({ status: 'downloading', percent: 0, message: '准备下载更新…', error: null });
  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    if (updateState.status !== 'error') {
      setUpdateState({
        status: 'error',
        message: '下载更新失败',
        error: String(err?.message || err || '未知错误').slice(0, 400),
        checkedAt: Date.now(),
      });
    }
  }
  return updateSnapshot();
}

async function installUpdate() {
  if (daemonMaintenance) return updateSnapshot();
  if (!updateSupported()) {
    return setUpdateState({ status: 'disabled', message: '当前版本不支持自动更新', error: null });
  }
  if (updateState.status !== 'downloaded') {
    return setUpdateState({ error: '更新尚未下载完成', message: '请先下载更新' });
  }
  if (isPortableUnpacked()) {
    return setUpdateState({
      status: 'downloaded',
      message: '当前为免安装版（win-unpacked），无法自动替换安装；请使用 NSIS 安装版更新',
      error: null,
    });
  }
  daemonMaintenance = 'stopping';
  let installationScheduled = false;
  try {
    setUpdateState({ status: 'installing', message: '正在停止后台守护并重启安装更新…', error: null });
    try {
      // A recovery may already be spawning a replacement. Wait for its final PID
      // before reading the info file and shutting the daemon down.
      await daemonRecoveryInFlight;
      const { infoFile } = daemonContext();
      const info = readDaemonInfo(infoFile);
      if (info) {
        await requestDaemonShutdown(info);
        const waitForExit = async (timeoutMs) => {
          const deadline = Date.now() + timeoutMs;
          while (isProcessAlive(info.pid) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return !isProcessAlive(info.pid);
        };
        if (!(await waitForExit(3000)) && (await terminateDaemonPid(info.pid))) {
          await waitForExit(2000);
        }
        if (await daemonPidIsOurs(info.pid)) {
          return setUpdateState({
            status: 'downloaded',
            message: '\u540e\u53f0\u670d\u52a1\u6ca1\u6709\u5173\u95ed\uff0c\u5c1a\u672a\u542f\u52a8\u66f4\u65b0\u5b89\u88c5',
            error: '\u540e\u53f0\u5b88\u62a4\u8fdb\u7a0b\u4ecd\u5728\u8fd0\u884c\uff0c\u8bf7\u5148\u9000\u51fa\u6216\u91cd\u542f AgentSplit \u540e\u91cd\u8bd5',
          });
        }
        clearDaemonInfo(infoFile, info.pid);
      }
    } catch (err) {
      return setUpdateState({
        status: 'downloaded',
        message: '\u66f4\u65b0\u5b89\u88c5\u672a\u542f\u52a8',
        error: String(err?.message || err || '\u5173\u95ed\u540e\u53f0\u670d\u52a1\u5931\u8d25').slice(0, 400),
      });
    }
    const updater = autoUpdater || (await loadAutoUpdater().catch(() => null));
    if (!updater) {
      return setUpdateState({
        status: 'error',
        message: '启动更新安装失败',
        error: '更新组件未初始化',
      });
    }
    daemonMaintenance = 'scheduled';
    setTimeout(() => {
      if (updateState.status !== 'installing') {
        daemonMaintenance = null;
        return;
      }
      daemonMaintenance = 'installing';
      try {
        updater.quitAndInstall(false, true);
      } catch (err) {
        daemonMaintenance = null;
        setUpdateState({
          status: 'error',
          message: '启动更新安装失败',
          error: String(err?.message || err || '未知错误').slice(0, 400),
        });
      }
    }, 500);
    installationScheduled = true;
    return updateSnapshot();
  } finally {
    if (!installationScheduled) daemonMaintenance = null;
  }
}

function broadcastWindowState() {
  return broadcastWindowStateFor(resolveWindowRecord(null));
}

function broadcastWindowStateFor(target = null) {
  const record = resolveWindowRecord(target);
  const snapshot = windowStateSnapshot(record);
  const win = record?.win;
  if (win && !win.isDestroyed()) {
    try {
      win.webContents.send('window:state-changed', snapshot);
    } catch {
      // ignore
    }
  }
  return snapshot;
}

function broadcastWindowStateToAll() {
  const live = liveAppWindows();
  if (!live.length) return broadcastWindowState();
  let snapshot = windowStateSnapshot();
  for (const record of live) snapshot = broadcastWindowStateFor(record);
  return snapshot;
}

function applyZoom(value, target = null) {
  const record = resolveWindowRecord(target);
  const next = clampZoom(value, 1);
  if (record) {
    record.state.zoomFactor = next;
    if (record.win && !record.win.isDestroyed()) {
      try {
        record.win.webContents.setZoomFactor(next);
      } catch {
        // ignore
      }
    }
    if (record.primary) {
      windowState.zoomFactor = next;
      scheduleSaveWindowState();
    }
  } else {
    windowState.zoomFactor = next;
    scheduleSaveWindowState();
  }
  return broadcastWindowStateFor(record);
}

function stepZoom(delta, target = null) {
  const record = resolveWindowRecord(target);
  const current = record ? record.state.zoomFactor : windowState.zoomFactor;
  return applyZoom(Math.round((current + Number(delta || 0)) * 100) / 100, record);
}

function setFullscreen(enabled, target = null) {
  const record = resolveWindowRecord(target);
  const value = Boolean(enabled);
  if (record) {
    record.state.fullscreen = value;
    if (record.win && !record.win.isDestroyed()) {
      try {
        record.win.setFullScreen(value);
      } catch {
        // ignore
      }
    }
    if (record.primary) {
      windowState.fullscreen = value;
      scheduleSaveWindowState();
    }
  } else {
    windowState.fullscreen = value;
    scheduleSaveWindowState();
  }
  return broadcastWindowStateFor(record);
}

function toggleFullscreen(target = null) {
  const record = resolveWindowRecord(target);
  const win = record?.win;
  const current = win && !win.isDestroyed() ? win.isFullScreen() : windowState.fullscreen;
  return setFullscreen(!current, record);
}

function setAlwaysOnTop(enabled, target = null) {
  const record = resolveWindowRecord(target);
  const value = Boolean(enabled);
  if (record) {
    record.state.alwaysOnTop = value;
    if (record.win && !record.win.isDestroyed()) {
      try {
        record.win.setAlwaysOnTop(value);
      } catch {
        // ignore
      }
    }
    if (record.primary) {
      windowState.alwaysOnTop = value;
      scheduleSaveWindowState();
    }
  } else {
    windowState.alwaysOnTop = value;
    scheduleSaveWindowState();
  }
  return broadcastWindowStateFor(record);
}

function toggleAlwaysOnTop(target = null) {
  const record = resolveWindowRecord(target);
  const win = record?.win;
  const current = win && !win.isDestroyed() ? win.isAlwaysOnTop() : windowState.alwaysOnTop;
  return setAlwaysOnTop(!current, record);
}

function moveToNextDisplay(target = null) {
  const record = resolveWindowRecord(target);
  const win = record?.win;
  if (!win || win.isDestroyed()) return windowStateSnapshot(record);
  const next = nextDisplayBounds(win.getNormalBounds(), displayList());
  if (next) {
    try {
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isMaximized()) win.unmaximize();
      win.setBounds(next);
      record.state.bounds = next;
      record.state.fullscreen = false;
      if (record.primary) {
        windowState.bounds = next;
        windowState.fullscreen = false;
        scheduleSaveWindowState();
      }
    } catch {
      // ignore
    }
  }
  return broadcastWindowStateFor(record);
}

function resetWindowPosition(target = null) {
  const record = resolveWindowRecord(target);
  const win = record?.win;
  if (!win || win.isDestroyed()) return windowStateSnapshot(record);
  const next = resetBounds(displayList());
  try {
    if (win.isFullScreen()) win.setFullScreen(false);
    if (win.isMaximized()) win.unmaximize();
    win.setBounds(next);
    record.state.bounds = next;
    record.state.fullscreen = false;
    if (record.primary) {
      windowState.bounds = next;
      windowState.fullscreen = false;
      scheduleSaveWindowState();
    }
  } catch {
    // ignore
  }
  return broadcastWindowStateFor(record);
}

function startDaemonWatchdog() {
  if (daemonWatchdogTimer || !usedDaemon) return;
  let consecutiveHealthFailures = 0;
  daemonWatchdogTimer = setInterval(() => {
    if (quitting || daemonMaintenance || daemonRecoveryInFlight) return;
    const task = (async () => {
      try {
        const { infoFile } = daemonContext();
        const info = readDaemonInfo(infoFile);
        if (info && (await checkDaemonHealth(info, { timeoutMs: 4000 }))) {
          consecutiveHealthFailures = 0;
          return;
        }
        if (info && (await daemonPidIsOurs(info.pid))) {
          consecutiveHealthFailures += 1;
          // Never replace a live daemon solely because health probes timed out:
          // a busy multi-pane daemon can miss probes while its PTYs keep
          // running, and shutting it down would exit every terminal pane.
          if (consecutiveHealthFailures === 3) {
            console.warn('[agentsplit] daemon health probe timed out; keeping daemon and panes alive');
          }
          return;
        }
        consecutiveHealthFailures = 0;
        // Installation can begin while a health/PID probe is awaiting a result.
        if (quitting || daemonMaintenance) return;
        const recovered = await ensureDaemonServer();
        if (!recovered) return;
        usedDaemon = true;
        rebuildTrayMenu();
        const previousUrl = appUrl;
        appUrl = recovered.url;
        appBaseUrl = recovered.baseUrl;
        if (previousUrl !== recovered.url) {
          // Reload every app window against the recovered daemon URL so a
          // token change does not leave secondary windows on a stale URL.
          const targets = [];
          if (mainWindow && !mainWindow.isDestroyed()) targets.push(mainWindow);
          if (typeof BrowserWindow !== 'undefined' && typeof BrowserWindow.getAllWindows === 'function') {
            for (const win of BrowserWindow.getAllWindows()) {
              if (win && win.__agentsplitAppWindow && !targets.includes(win) && !win.isDestroyed()) targets.push(win);
            }
          }
          for (const win of targets) {
            try {
              await win.loadURL(recovered.url);
            } catch {
              // The renderer retry path will handle transient load failures.
            }
          }
        }
      } catch {
        // Retry on the next interval.
      }
    })();
    daemonRecoveryInFlight = task;
    return task.finally(() => {
      if (daemonRecoveryInFlight === task) daemonRecoveryInFlight = null;
    });
  }, 10000);
  daemonWatchdogTimer.unref?.();
}

async function stopDaemonProcess() {
  const { configDir, infoFile } = daemonContext();
  // A watchdog recovery may already be spawning a replacement daemon. Let it
  // settle before reading daemon.json so an explicit stop cannot leave the
  // freshly spawned daemon running as an orphan.
  if (daemonRecoveryInFlight) {
    try {
      await Promise.resolve(daemonRecoveryInFlight);
    } catch {
      // Recovery failures are already logged by the watchdog task.
    }
  }
  quitting = true;
  clearInterval(daemonWatchdogTimer);
  daemonWatchdogTimer = null;
  const info = readDaemonInfo(infoFile);
  if (!info) {
    // The button contract is "stop daemon and quit": even if daemon.json was
    // already removed (daemon exited or crashed earlier), the app must quit.
    setTimeout(() => app.quit(), 100);
    return { ok: true, alreadyStopped: true };
  }
  const stopped = await requestDaemonShutdown(info, { clearPanes: true });
  if (!stopped) {
    if (isProcessAlive(info.pid) && (await terminateDaemonPid(info.pid))) {
      // Wait for the daemon process itself to exit: a graceful SIGTERM handler
      // saves pane state during close, and unlinking before it finishes would
      // let the just-stopped daemon recreate panes.json.
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && isProcessAlive(info.pid)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    // The HTTP shutdown path handles clearPanes itself; when that failed,
    // clear the persisted pane state here so the next launch does not
    // resurrect terminals from an explicit full exit.
    for (const name of ['panes.json', 'panes.json.bak']) {
      try {
        fs.rmSync(path.join(configDir, name), { force: true });
      } catch {
        // best-effort cleanup during full exit
      }
    }
  }
  clearDaemonInfo(infoFile, info.pid);
  setTimeout(() => app.quit(), 350);
  return { ok: true };
}

function applyGlobalShortcuts(enabled) {
  const want = Boolean(enabled);
  if (want === shortcutsEnabled) return windowStateSnapshot();
  if (!want) {
    globalShortcut.unregisterAll();
    shortcutsEnabled = false;
    windowState.globalShortcuts = false;
    scheduleSaveWindowState();
    return broadcastWindowStateToAll();
  }
  const registered = [];
  const failed = [];
  for (const entry of GLOBAL_SHORTCUTS) {
    try {
      const ok = globalShortcut.register(entry.accelerator, entry.action);
      if (ok) registered.push(entry.accelerator);
      else failed.push(entry.accelerator);
    } catch {
      failed.push(entry.accelerator);
    }
  }
  if (failed.length) {
    for (const accelerator of registered) {
      try {
        globalShortcut.unregister(accelerator);
      } catch {
        // ignore
      }
    }
    shortcutsEnabled = false;
    windowState.globalShortcuts = false;
    const err = new Error(`无法注册全局快捷键：${failed.join('、')}`);
    err.status = 409;
    err.code = 'SHORTCUT_UNAVAILABLE';
    throw err;
  }
  shortcutsEnabled = true;
  windowState.globalShortcuts = true;
  scheduleSaveWindowState();
  return broadcastWindowStateToAll();
}

function resolveStartupCwd() {
  const argCwd = process.argv.find((arg) => arg.startsWith('--cwd='));
  if (argCwd) return path.resolve(argCwd.slice('--cwd='.length));
  if (process.env.AGENTSPLIT_CWD) return path.resolve(process.env.AGENTSPLIT_CWD);
  if (app.isPackaged) return os.homedir();
  return process.cwd();
}

function daemonContext() {
  return daemonContextImpl();
}

const {
  daemonContext: daemonContextImpl, daemonPidIsOurs,
  terminateDaemonPid, requestDaemonShutdown, ensureDaemonServer,
} = createDaemonManager({ ROOT, appBuildId, resolveStartupCwd });

function isTrustedIpcSender(event) {
  if (!event || !event.sender) return false;
  if (!windowRecordForSender(event.sender)) return false;
  try {
    const frame = event.senderFrame;
    if (!frame || frame.parent) return false;
    return isTrustedAppOrigin(frame.url, appBaseUrl);
  } catch {
    return false;
  }
}

function handleTrustedIpc(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedIpcSender(event)) {
      console.warn(`[agentsplit] rejected IPC "${channel}" from untrusted sender`);
      throw new Error('IPC sender is not trusted');
    }
    return listener(event, ...args);
  });
}

function installPermissionHandlers() {
  const ses = session.defaultSession;
  const requestingUrlOf = (webContents, url) => {
    if (url) return url;
    try {
      return webContents?.getURL() || '';
    } catch {
      return '';
    }
  };
  const allowed = (webContents, permission, url) =>
    isRendererPermissionAllowed(permission, requestingUrlOf(webContents, url), appBaseUrl, {
      panelOrigin: magpiePanelOrigin,
    });
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(allowed(webContents, permission, details?.requestingUrl));
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) =>
    allowed(webContents, permission, requestingOrigin),
  );
}

function registerIpc() {
  handleTrustedIpc('clipboard:read', () => clipboard.readText());
  handleTrustedIpc('clipboard:readImage', async () => {
    try {
      const items = await clipboard.read();
      for (const item of items || []) {
        const types = Array.isArray(item?.types) ? item.types : [];
        const type =
          types.find((entry) => entry === 'image/png') || types.find((entry) => /^image\//.test(entry));
        if (!type) continue;
        const payload = await item.getType(type);
        if (!payload) continue;
        let buffer;
        if (typeof payload === 'string') buffer = Buffer.from(payload, 'base64');
        else if (typeof payload.arrayBuffer === 'function') buffer = Buffer.from(await payload.arrayBuffer());
        else if (Buffer.isBuffer(payload)) buffer = payload;
        else continue;
        if (!buffer.length) continue;
        if (type !== 'image/png') {
          const image = nativeImage.createFromBuffer(buffer);
          if (!image || image.isEmpty()) continue;
          buffer = image.toPNG();
        }
        if (!buffer || !buffer.length) continue;
        if (buffer.length > 8 * 1024 * 1024) return { tooLarge: true };
        return { pngBase64: buffer.toString('base64') };
      }
      return null;
    } catch {
      return null;
    }
  });
  handleTrustedIpc('clipboard:write', async (_event, text) => {
    await clipboard.writeText(String(text ?? ''));
    return true;
  });
  handleTrustedIpc('app:openExternal', async (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });
  handleTrustedIpc('app:info', () => ({
    isDesktop: true,
    platform: process.platform,
    version: app.getVersion(),
    electron: process.versions.electron,
  }));
  handleTrustedIpc('app:setUiTheme', (_event, payload = {}) => {
    const preference = ['light', 'dark', 'system'].includes(payload?.preference) ? payload.preference : 'system';
    const resolved = payload?.resolved === 'dark' ? 'dark' : 'light';
    try {
      nativeTheme.themeSource = preference;
    } catch {
      // ignore nativeTheme failures on unsupported platforms
    }
    const backgroundColor = resolved === 'dark' ? '#141413' : '#f3f2ee';
    for (const record of liveAppWindows()) {
      try {
        record.win.setBackgroundColor(backgroundColor);
      } catch {
        // ignore
      }
    }
    return {
      ok: true,
      preference,
      resolved,
      themeSource: nativeTheme.themeSource,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    };
  });
  handleTrustedIpc('dialog:pickDirectory', async (event, options = {}) => {
    const owner = windowRecordForSender(event.sender)?.win || BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showOpenDialog(owner || undefined, {
      title: typeof options.title === 'string' ? options.title : '选择工程文件夹',
      defaultPath: typeof options.defaultPath === 'string' && options.defaultPath ? options.defaultPath : undefined,
      buttonLabel: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths?.length) return null;
    return result.filePaths[0];
  });
  handleTrustedIpc('dialog:saveTextFile', async (event, options = {}) => {
    try {
      const content = String(options?.content ?? '');
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > 10 * 1024 * 1024) return { ok: false, error: '导出内容超过 10 MB' };
      const rawName = String(options?.defaultName || 'agentsplit-export.log')
        .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
        .replace(/^[.\s-]+|[.\s-]+$/g, '')
        .slice(0, 120) || 'agentsplit-export.log';
      const owner = windowRecordForSender(event.sender)?.win || BrowserWindow.getFocusedWindow() || mainWindow;
      const saveOptions = {
        title: typeof options?.title === 'string' ? options.title.slice(0, 120) : '导出文本文件',
        defaultPath: path.join(app.getPath('documents'), rawName),
        filters: [
          { name: '日志 / 文本', extensions: ['log', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      };
      const result = owner ? await dialog.showSaveDialog(owner, saveOptions) : await dialog.showSaveDialog(saveOptions);
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      await fs.promises.writeFile(result.filePath, content, 'utf8');
      return { ok: true, path: result.filePath, bytes };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
  handleTrustedIpc('window:getState', (event) => windowStateSnapshot(windowRecordForSender(event.sender)));
  handleTrustedIpc('window:setZoom', (event, value) => applyZoom(value, windowRecordForSender(event.sender)));
  handleTrustedIpc('window:stepZoom', (event, delta) => stepZoom(delta, windowRecordForSender(event.sender)));
  handleTrustedIpc('window:setFullscreen', (event, enabled) =>
    setFullscreen(enabled, windowRecordForSender(event.sender)),
  );
  handleTrustedIpc('window:setAlwaysOnTop', (event, enabled) =>
    setAlwaysOnTop(enabled, windowRecordForSender(event.sender)),
  );
  handleTrustedIpc('window:moveToNextDisplay', (event) => moveToNextDisplay(windowRecordForSender(event.sender)));
  handleTrustedIpc('window:resetPosition', (event) => resetWindowPosition(windowRecordForSender(event.sender)));
  handleTrustedIpc('window:setGlobalShortcuts', (event, enabled) => {
    const record = windowRecordForSender(event.sender);
    try {
      const state = applyGlobalShortcuts(enabled);
      return { ok: true, state: record ? windowStateSnapshot(record) : state };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || '无法注册全局快捷键',
        state: record ? windowStateSnapshot(record) : windowStateSnapshot(),
      };
    }
  });
  handleTrustedIpc('window:openNew', () => openNewAppWindow());
  handleTrustedIpc('app:notify', (event, payload = {}) => {
    const source = windowRecordForSender(event.sender);
    try {
      if (!Notification.isSupported()) return false;
      const { title, body, paneId, silent } = normalizeNotificationPayload(payload);
      const options = { title, body };
      if (silent) options.silent = true;
      const notification = new Notification(options);
      notification.on('click', () => {
        const record = source && !source.win.isDestroyed() ? source : null;
        if (record) focusWindowRecord(record);
        else showMainWindow();
        if (paneId && record) {
          try {
            record.win.webContents.send('notification:clicked', { paneId });
          } catch {
            // renderer may be reloading
          }
        }
      });
      notification.show();
      return true;
    } catch {
      return false;
    }
  });
  handleTrustedIpc('magpie:openPanel', async (_event, targetUrl) => {
    let parsed;
    try {
      parsed = new URL(String(targetUrl || ''));
    } catch {
      return { ok: false, error: '管理页面地址不合法' };
    }
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
      return { ok: false, error: '只允许打开本机 Magpie 管理页面' };
    }
    magpiePanelOrigin = parsed.origin;
    if (magpiePanelWindow && !magpiePanelWindow.isDestroyed()) {
      magpiePanelWindow.loadURL(parsed.toString());
      if (magpiePanelWindow.isMinimized()) magpiePanelWindow.restore();
      magpiePanelWindow.show();
      magpiePanelWindow.focus();
      return { ok: true };
    }
    magpiePanelWindow = new BrowserWindow({
      width: 1320,
      height: 880,
      minWidth: 900,
      minHeight: 600,
      parent: mainWindow || undefined,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#141413' : '#f3f2ee',
      title: 'Magpie 管理',
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    magpiePanelWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });
    magpiePanelWindow.webContents.on('will-navigate', (event, target) => {
      if (!isSameOrigin(target, magpiePanelOrigin)) {
        event.preventDefault();
        if (/^https?:\/\//i.test(target)) shell.openExternal(target).catch(() => {});
      }
    });
    magpiePanelWindow.webContents.on('render-process-gone', (_event, details) => {
      const reason = details?.reason || 'unknown';
      if (reason === 'clean-exit') return;
      console.warn(`[agentsplit] Magpie panel renderer gone (${reason})`);
      if (magpiePanelWindow && !magpiePanelWindow.isDestroyed()) {
        try {
          magpiePanelWindow.close();
        } catch {
          // ignore
        }
      }
    });
    magpiePanelWindow.on('closed', () => {
      magpiePanelWindow = null;
      magpiePanelOrigin = '';
    });
    magpiePanelWindow.loadURL(parsed.toString());
    return { ok: true };
  });
  handleTrustedIpc('daemon:stop', () => stopDaemonProcess());
  handleTrustedIpc('tray:update', (_event, payload = {}) => updateTrayState(payload || {}));
  handleTrustedIpc('update:getStatus', () => updateSnapshot());
  handleTrustedIpc('update:check', () => checkForUpdates({ manual: true }));
  handleTrustedIpc('update:download', () => downloadUpdate());
  handleTrustedIpc('update:install', () => installUpdate());
}

function createWindow(url, origin, options = {}) {
  const icon = fs.existsSync(ICON_PATH) ? ICON_PATH : undefined;
  const secondary = options.secondary === true;
  const primaryRecord = primaryWindowRecord();
  const primary = !secondary || !primaryRecord;
  const displays = displayList();
  const bounds =
    options.bounds || initialBounds(primary ? windowState.bounds : primaryRecord?.state.bounds, displays);
  const record = {
    win: null,
    primary,
    state: {
      bounds,
      zoomFactor: primary ? windowState.zoomFactor : clampZoom(primaryRecord?.state.zoomFactor, windowState.zoomFactor),
      fullscreen: primary ? windowState.fullscreen : false,
      alwaysOnTop: primary ? windowState.alwaysOnTop : Boolean(primaryRecord?.state.alwaysOnTop),
    },
  };
  if (primary) windowState.bounds = bounds;
  let loadFailures = 0;
  let loadRetryTimer = null;
  let rendererReloads = 0;
  let rendererReloadTimer = null;
  let rendererReloadResetTimer = null;
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 980,
    minHeight: 640,
    show: false,
    alwaysOnTop: record.state.alwaysOnTop,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141413' : '#f3f2ee',
    title: 'AgentSplit',
    icon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  win.__agentsplitAppWindow = true;
  record.win = win;
  if (primary) mainWindow = win;
  const windowId = win.webContents.id;
  appWindows.set(windowId, record);
  // Explicit, setup-free user action: Ctrl/Cmd+Shift+N opens another window.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (String(input.key || '').toLowerCase() !== 'n') return;
    if (!(input.control || input.meta) || !input.shift || input.alt) return;
    event.preventDefault();
    openNewAppWindow();
  });
  const applySavedZoom = () => {
    if (win.isDestroyed()) return;
    try {
      win.webContents.setZoomFactor(record.state.zoomFactor);
    } catch {
      // ignore
    }
  };
  applySavedZoom();
  win.webContents.on('did-finish-load', () => {
    applySavedZoom();
    let loadedUrl = '';
    try {
      loadedUrl = win.webContents.getURL();
    } catch {
      loadedUrl = '';
    }
    // Chromium's internal error page is not a successful app load; keep the
    // failed-load counter intact so retries remain bounded.
    if (loadedUrl && !/^https?:/i.test(loadedUrl)) return;
    loadFailures = 0;
    clearTimeout(rendererReloadResetTimer);
    rendererReloadResetTimer = setTimeout(() => {
      rendererReloadResetTimer = null;
      rendererReloads = 0;
    }, 30000);
    rendererReloadResetTimer.unref?.();
    try {
      win.webContents.send('update:status', updateSnapshot());
    } catch {
      // ignore
    }
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
    // -3 is ERR_ABORTED (normal for rapid navigation/reloads).
    const retryUrl = appUrl || url;
    if (!isMainFrame || errorCode === -3 || quitting || !/^https?:\/\//i.test(String(retryUrl || ''))) return;
    if (loadFailures >= 3) {
      console.warn(`[agentsplit] window load failed (${errorCode} ${errorDescription || ''}); giving up after retries`);
      return;
    }
    loadFailures += 1;
    clearTimeout(loadRetryTimer);
    loadRetryTimer = setTimeout(() => {
      loadRetryTimer = null;
      if (quitting || win.isDestroyed()) return;
      Promise.resolve(win.loadURL(retryUrl)).catch(() => {});
    }, 800 * loadFailures);
    loadRetryTimer.unref?.();
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || win.isDestroyed()) return;
    const reason = details?.reason || 'unknown';
    if (reason === 'clean-exit') return;
    rendererReloads += 1;
    console.warn(`[agentsplit] renderer gone (${reason}); reload attempt ${rendererReloads}`);
    if (rendererReloads > 3) {
      dialog.showErrorBox(
        'AgentSplit 界面反复退出',
        `渲染进程已退出（${reason}）。请重启应用；后台守护进程与终端窗格仍保留。`,
      );
      return;
    }
    clearTimeout(rendererReloadTimer);
    rendererReloadTimer = setTimeout(() => {
      rendererReloadTimer = null;
      if (quitting || win.isDestroyed()) return;
      try {
        win.reload();
      } catch {
        // ignore reload failures
      }
    }, 600);
    rendererReloadTimer.unref?.();
  });

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (record.state.fullscreen) {
      try {
        win.setFullScreen(true);
      } catch {
        // ignore
      }
    }
    win.show();
    broadcastWindowStateFor(record);
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target) && !isSameOrigin(target, appBaseUrl || origin)) {
      shell.openExternal(target).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, target) => {
    if (!isSameOrigin(target, appBaseUrl || origin)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(target)) shell.openExternal(target).catch(() => {});
    }
  });

  const rememberBounds = () => {
    if (win.isDestroyed()) return;
    try {
      record.state.bounds = win.getNormalBounds();
    } catch {
      // ignore
    }
    if (record.primary) {
      windowState.bounds = record.state.bounds;
      scheduleSaveWindowState();
    }
  };
  win.on('resize', rememberBounds);
  win.on('move', rememberBounds);
  win.on('maximize', () => {
    rememberBounds();
    broadcastWindowStateFor(record);
  });
  win.on('unmaximize', () => {
    rememberBounds();
    broadcastWindowStateFor(record);
  });
  win.on('enter-full-screen', () => {
    record.state.fullscreen = true;
    if (record.primary) {
      windowState.fullscreen = true;
      scheduleSaveWindowState();
    }
    broadcastWindowStateFor(record);
  });
  win.on('leave-full-screen', () => {
    record.state.fullscreen = false;
    if (record.primary) {
      windowState.fullscreen = false;
      scheduleSaveWindowState();
    }
    broadcastWindowStateFor(record);
  });
  win.on('close', (event) => {
    // Closing the primary window keeps the tray/server alive, matching the
    // single-window behaviour. Secondary windows close and destroy cleanly;
    // the shared local server keeps running until the last window closes.
    if (record.primary && !quitting && tray) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    clearTimeout(loadRetryTimer);
    clearTimeout(rendererReloadTimer);
    clearTimeout(rendererReloadResetTimer);
    appWindows.delete(windowId);
    if (record.primary) {
      clearTimeout(windowStateSaveTimer);
      saveWindowStateNow();
      if (mainWindow === win) mainWindow = null;
    }
  });

  if (url) Promise.resolve(win.loadURL(url)).catch(() => {});
  return record;
}

function openAppWindow(url, origin) {
  appUrl = url;
  appBaseUrl = origin;
  const record = primaryWindowRecord() || anyAppWindowRecord();
  if (!record) {
    createWindow(url, origin);
    return;
  }
  Promise.resolve(record.win.loadURL(url)).catch(() => {});
}

/**
 * Open another app window against the same running local server. No URL is
 * accepted from the renderer: both windows always load the trusted app URL.
 */
function openNewAppWindow() {
  if (!appUrl || !appBaseUrl) return { ok: false, error: '本地服务尚未就绪' };
  const existing = liveAppWindows().filter((record) => !record.primary);
  if (existing.length >= MAX_APP_WINDOWS - 1) {
    const record = existing[existing.length - 1];
    if (focusWindowRecord(record)) return { ok: true, reused: true, windowId: record.win.id };
    return { ok: false, error: '没有可用的窗口' };
  }
  const primary = primaryWindowRecord();
  let base = null;
  if (primary) {
    try {
      base = primary.win.getNormalBounds();
    } catch {
      base = null;
    }
  }
  if (!base) base = windowState.bounds || null;
  const bounds = cascadeWindowBounds(base, displayList(), 36 * (existing.length + 1));
  let record = null;
  try {
    record = createWindow(appUrl, appBaseUrl, { secondary: true, bounds });
  } catch (err) {
    return { ok: false, error: String(err?.message || err || '无法创建窗口') };
  }
  if (!record || !record.win) return { ok: false, error: '无法创建窗口' };
  return { ok: true, windowId: record.win.id };
}

async function shutdownServer() {
  if (!serverHandle) return;
  const handle = serverHandle;
  serverHandle = null;
  try {
    clearWebSession(path.join(handle.runtime.configDir, 'web-session.json'), process.pid);
  } catch {
    // ignore
  }
  try {
    await handle.close();
  } catch {
    // Best-effort cleanup on quit.
  }
}

if (gotLock) {
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    loadWindowState();
    installPermissionHandlers();
    registerIpc();
    try {
      try {
        installGlobalStateExtensions(process.env, console);
      } catch {
        // Extension installation is best-effort.
      }
      createWindow(STARTUP_SPLASH_URL, '');
      const daemon = await ensureDaemonServer();
      if (daemon) {
        usedDaemon = true;
        openAppWindow(daemon.url, daemon.baseUrl);
        startDaemonWatchdog();
      } else {
        const { startServer } = await import('../src/server.js');
        serverHandle = await startServer({
          host: '127.0.0.1',
          port: 0,
          token: crypto.randomBytes(24).toString('hex'),
          cwd: resolveStartupCwd(),
          initialPane: true,
          restorePanes: true,
          magpieAutoStart: true,
          env: process.env,
        });
        openAppWindow(serverHandle.url, serverHandle.baseUrl);
        try {
          writeWebSession(path.join(serverHandle.runtime.configDir, 'web-session.json'), {
            pid: process.pid,
            baseUrl: serverHandle.baseUrl,
            url: serverHandle.url,
            token: serverHandle.token,
            startedAt: Date.now(),
          });
        } catch {
          // Agent discovery is best-effort; the app still works without it.
        }
      }
      createTray();
      initializeAutoUpdater().catch(() => {});
      if (app.isPackaged && process.env.AGENTSPLIT_DISABLE_UPDATE_CHECK !== '1') {
        updateCheckTimer = setTimeout(() => {
          checkForUpdates({ manual: false }).catch(() => {});
        }, 6000);
        updateCheckTimer.unref?.();
      }
      if (windowState.globalShortcuts) {
        try {
          applyGlobalShortcuts(true);
        } catch {
          windowState.globalShortcuts = false;
          saveWindowStateNow();
        }
      }
    } catch (err) {
      dialog.showErrorBox('AgentSplit 启动失败', String(err?.stack || err));
      app.quit();
    }
  });

  app.on('will-quit', () => {
    clearTimeout(windowStateSaveTimer);
    clearTimeout(updateCheckTimer);
    clearInterval(daemonWatchdogTimer);
    daemonWatchdogTimer = null;
    try {
      globalShortcut.unregisterAll();
    } catch {
      // ignore
    }
    if (tray) {
      try {
        tray.destroy();
      } catch {
        // ignore
      }
      tray = null;
    }
    saveWindowStateNow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (serverHandle && !serverShutdownStarted) {
      event.preventDefault();
      serverShutdownStarted = true;
      shutdownServer().finally(() => app.quit());
    }
  });

  app.on('activate', () => {
    const record = primaryWindowRecord() || anyAppWindowRecord();
    if (record) {
      focusWindowRecord(record);
      return;
    }
    if (appUrl) {
      createWindow(appUrl, appBaseUrl);
    }
  });

  app.on('child-process-gone', (_event, details) => {
    if (quitting) return;
    const kind = details?.type || 'unknown';
    const reason = details?.reason || 'unknown';
    if (reason === 'clean-exit') return;
    console.warn(`[agentsplit] child process gone (type=${kind}, reason=${reason}, exitCode=${details?.exitCode ?? 'unknown'})`);
  });
}
