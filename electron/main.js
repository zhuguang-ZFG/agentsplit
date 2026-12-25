import electron from 'electron';
import { spawn } from 'node:child_process';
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
  daemonMatchesApp,
  daemonPaths,
  isLikelyDaemonProcess,
  isProcessAlive,
  readDaemonInfo,
  resolveDaemonConfigDir,
} from '../src/daemon.js';
import { isRendererPermissionAllowed, isTrustedAppOrigin, normalizeUpdateFeedUrl } from './security.js';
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

let mainWindow = null;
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
let lastUpdateNotifiedVersion = null;
let appUrl = null;
let appBaseUrl = null;
let magpiePanelWindow = null;
let magpiePanelOrigin = '';
let windowState = normalizeWindowState(null);
let windowStateFile = null;
let windowStateSaveTimer = null;
let shortcutsEnabled = false;

const GLOBAL_SHORTCUTS = [
  { accelerator: 'CommandOrControl+Alt+Up', action: () => stepZoom(0.1) },
  { accelerator: 'CommandOrControl+Alt+Down', action: () => stepZoom(-0.1) },
  { accelerator: 'CommandOrControl+Alt+0', action: () => applyZoom(1) },
  { accelerator: 'CommandOrControl+Alt+F', action: () => setFullscreen(!windowState.fullscreen) },
  { accelerator: 'CommandOrControl+Alt+T', action: () => setAlwaysOnTop(!windowState.alwaysOnTop) },
];

app.setName('AgentSplit');
if (process.platform === 'win32') app.setAppUserModelId('com.agentsplit.app');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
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

function windowStateSnapshot() {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const displays = displayList();
  const bounds = win ? win.getNormalBounds() : windowState.bounds;
  let currentDisplayId = null;
  if (win && displays.length) {
    try {
      currentDisplayId = screen.getDisplayMatching(win.getBounds()).id;
    } catch {
      currentDisplayId = null;
    }
  }
  return {
    zoomFactor: windowState.zoomFactor,
    fullscreen: win ? win.isFullScreen() : windowState.fullscreen,
    maximized: win ? win.isMaximized() : false,
    alwaysOnTop: win ? win.isAlwaysOnTop() : windowState.alwaysOnTop,
    globalShortcuts: shortcutsEnabled,
    bounds: bounds || null,
    displays,
    currentDisplayId,
    configFile: windowStateFile,
  };
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function sendTrayAction(action, payload = {}) {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('tray:action', action, payload);
    } catch {
      // ignore
    }
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const recent = Array.isArray(trayState.recentProjects) ? trayState.recentProjects : [];
  const statusParts = [];
  if (trayState.paneCount > 0) statusParts.push(`${trayState.paneCount} 个窗格`);
  if (trayState.workingCount > 0) statusParts.push(`${trayState.workingCount} 个工作`);
  if (trayState.blockedCount > 0) statusParts.push(`${trayState.blockedCount} 个等待输入`);
  const template = [
    { label: trayState.projectName ? `当前工程：${trayState.projectName}` : 'AgentSplit', enabled: false },
    { label: statusParts.length ? statusParts.join(' · ') : '无运行窗格', enabled: false },
    { type: 'separator' },
    { label: '显示主窗口', click: () => showMainWindow() },
    { label: '新建智能体 / 窗格…', click: () => sendTrayAction('new-pane') },
    { label: '命令面板…', click: () => sendTrayAction('command-palette') },
    { label: '选择工程…', click: () => sendTrayAction('pick-project') },
    {
      label: '快速切换工程',
      enabled: recent.length > 0,
      submenu: recent.length
        ? recent.map((projectPath) => ({
            label: `${path.basename(projectPath) || projectPath} — ${projectPath}`,
            click: () => sendTrayAction('switch-project', { path: projectPath }),
          }))
        : [{ label: '暂无最近工程', enabled: false }],
    },
    { type: 'separator' },
    { label: '设置…', click: () => sendTrayAction('settings') },
    { label: '检查更新…', click: () => sendTrayAction('settings-update') },
    { label: 'Magpie 管理…', click: () => sendTrayAction('magpie-manage') },
    { type: 'separator' },
    ...(usedDaemon
      ? [
          {
            label: '仅退出界面（保留后台终端）',
            click: () => {
              quitting = true;
              app.quit();
            },
          },
          {
            label: '彻底退出（关闭所有终端与守护）',
            click: () => {
              quitting = true;
              clearInterval(daemonWatchdogTimer);
              daemonWatchdogTimer = null;
              stopDaemonProcess().finally(() => app.quit());
            },
          },
        ]
      : [
          {
            label: '退出 AgentSplit（关闭所有终端）',
            click: () => {
              quitting = true;
              app.quit();
            },
          },
        ]),
  ];
  try {
    tray.setContextMenu(Menu.buildFromTemplate(template));
    const tooltipParts = ['AgentSplit'];
    if (trayState.projectName) tooltipParts.push(trayState.projectName);
    if (trayState.blockedCount) tooltipParts.push(`${trayState.blockedCount} 个等待输入`);
    tray.setToolTip(tooltipParts.join(' · '));
  } catch {
    // ignore tray menu errors
  }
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
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isVisible() && mainWindow.isFocused()) mainWindow.hide();
        else showMainWindow();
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
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('update:status', updateSnapshot());
  } catch {
    // ignore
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
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = {
    info: (...args) => console.log('[updater]', ...args),
    warn: (...args) => console.warn('[updater]', ...args),
    error: (...args) => console.error('[updater]', ...args),
    debug: () => {},
  };
  const feedOverrideRaw = String(process.env.AGENTSPLIT_UPDATE_FEED_URL || '').trim();
  if (feedOverrideRaw) {
    const feedOverride = normalizeUpdateFeedUrl(feedOverrideRaw);
    if (!feedOverride) {
      console.warn('[updater] 自定义更新源必须使用 https（http 仅允许本机地址），已忽略：', feedOverrideRaw);
    } else {
      try {
        autoUpdater.setFeedURL({ provider: 'generic', url: feedOverride });
      } catch (err) {
        console.warn('[updater] 自定义更新源无效：', err?.message || err);
      }
    }
  }
  autoUpdater.on('checking-for-update', () => {
    setUpdateState({ status: 'checking', message: '正在检查更新…', error: null, percent: null });
  });
  autoUpdater.on('update-available', (info) => {
    const version = info?.version ? String(info.version) : null;
    setUpdateState({
      status: 'available',
      version,
      releaseName: info?.releaseName || null,
      releaseDate: info?.releaseDate || null,
      percent: null,
      message: `发现新版本 v${version || ''}`,
      error: null,
      checkedAt: Date.now(),
    });
    if (version && lastUpdateNotifiedVersion !== version) {
      lastUpdateNotifiedVersion = version;
      try {
        if (Notification.isSupported()) {
          const portable = isPortableUnpacked();
          const notification = new Notification({
            title: 'AgentSplit 有新版本',
            body: portable
              ? `v${version} 已发布；免安装版可检查/下载，安装请使用 NSIS 安装版`
              : `v${version} 已发布，可在设置中下载并安装更新`,
          });
          notification.on('click', () => showMainWindow());
          notification.show();
        }
      } catch {
        // Notification is best-effort.
      }
    }
  });
  autoUpdater.on('update-not-available', (info) => {
    setUpdateState({
      status: 'not-available',
      version: info?.version ? String(info.version) : null,
      percent: null,
      message: `当前已是最新版本 v${app.getVersion()}`,
      error: null,
      checkedAt: Date.now(),
    });
  });
  autoUpdater.on('download-progress', (progress) => {
    const percent = Math.max(0, Math.min(100, Math.round(Number(progress?.percent) || 0)));
    setUpdateState({
      status: 'downloading',
      percent,
      message: `正在下载更新 ${percent}%`,
      error: null,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    const version = info?.version ? String(info.version) : updateState.version;
    const portable = isPortableUnpacked();
    setUpdateState({
      status: 'downloaded',
      version,
      percent: 100,
      message: portable
        ? `新版本 v${version || ''} 已下载；当前为免安装版（win-unpacked），无法自动替换安装，请使用 NSIS 安装版`
        : `新版本 v${version || ''} 已下载，重启后安装`,
      error: null,
      checkedAt: Date.now(),
    });
    try {
      if (Notification.isSupported()) {
        const notification = new Notification({
          title: 'AgentSplit 更新已下载',
          body: portable
            ? `v${version || ''} 已下载；当前为免安装版，请使用 NSIS 安装版更新`
            : `v${version || ''} 已就绪，点击设置中的“重启并安装”完成更新`,
        });
        notification.on('click', () => showMainWindow());
        notification.show();
      }
    } catch {
      // ignore
    }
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
  const snapshot = windowStateSnapshot();
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:state-changed', snapshot);
    }
  } catch {
    // ignore
  }
  return snapshot;
}

function applyZoom(value) {
  const next = clampZoom(value, 1);
  windowState.zoomFactor = next;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.setZoomFactor(next);
    } catch {
      // ignore
    }
  }
  scheduleSaveWindowState();
  return broadcastWindowState();
}

function stepZoom(delta) {
  return applyZoom(Math.round((windowState.zoomFactor + Number(delta || 0)) * 100) / 100);
}

function setFullscreen(enabled) {
  windowState.fullscreen = Boolean(enabled);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setFullScreen(windowState.fullscreen);
    } catch {
      // ignore
    }
  }
  scheduleSaveWindowState();
  return broadcastWindowState();
}

function setAlwaysOnTop(enabled) {
  windowState.alwaysOnTop = Boolean(enabled);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setAlwaysOnTop(windowState.alwaysOnTop);
    } catch {
      // ignore
    }
  }
  scheduleSaveWindowState();
  return broadcastWindowState();
}

function moveToNextDisplay() {
  if (!mainWindow || mainWindow.isDestroyed()) return windowStateSnapshot();
  const target = nextDisplayBounds(mainWindow.getNormalBounds(), displayList());
  if (target) {
    try {
      if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      mainWindow.setBounds(target);
      windowState.bounds = target;
      windowState.fullscreen = false;
    } catch {
      // ignore
    }
  }
  scheduleSaveWindowState();
  return broadcastWindowState();
}

function resetWindowPosition() {
  if (!mainWindow || mainWindow.isDestroyed()) return windowStateSnapshot();
  const target = resetBounds(displayList());
  try {
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    mainWindow.setBounds(target);
    windowState.bounds = target;
    windowState.fullscreen = false;
  } catch {
    // ignore
  }
  scheduleSaveWindowState();
  return broadcastWindowState();
}

function daemonContext() {
  const configDir = resolveDaemonConfigDir({ env: process.env });
  return { configDir, ...daemonPaths(configDir) };
}

function ownElectronPids() {
  try {
    return app.getAppMetrics().map((metric) => metric.pid);
  } catch {
    return [];
  }
}

function daemonPidIsOurs(pid) {
  return isLikelyDaemonProcess(pid, { execPath: process.execPath, excludePids: ownElectronPids() });
}

async function terminateDaemonPid(pid) {
  if (!(await daemonPidIsOurs(pid))) {
    console.warn(`[agentsplit] PID ${pid} is not an AgentSplit daemon (PID reused?); not signalling it`);
    return false;
  }
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    // The process may have exited between the check and the signal.
    return false;
  }
}

async function requestDaemonShutdown(info, { clearPanes = false } = {}) {
  if (!info?.baseUrl || !info?.token) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      await fetch(`${info.baseUrl}/api/daemon/shutdown${clearPanes ? '?clearPanes=1' : ''}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.token}` },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const deadline = Date.now() + 3500;
    while (Date.now() < deadline) {
      if (!(await checkDaemonHealth(info, { timeoutMs: 400 }))) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return !(await checkDaemonHealth(info, { timeoutMs: 400 }));
  } catch {
    return false;
  }
}

async function ensureDaemonServer() {
  if (process.env.AGENTSPLIT_NO_DAEMON === '1') return null;
  const { configDir, infoFile, logFile } = daemonContext();
  const existing = readDaemonInfo(infoFile);
  const baseApp = { version: app.getVersion(), appPath: ROOT };
  const expectedApp = {
    ...baseApp,
    buildId: existing && daemonMatchesApp(existing, baseApp) ? appBuildId() : '',
  };
  if (existing) {
    if (daemonMatchesApp(existing, expectedApp)) {
      // A live daemon can briefly miss a health probe while under heavy
      // multi-pane load. Retry with a grace period before shutting it down,
      // otherwise every transient probe failure kills all active PTYs.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await checkDaemonHealth(existing, { timeoutMs: 3000 })) return existing;
        if (!isProcessAlive(existing.pid) || attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (await daemonPidIsOurs(existing.pid)) {
        // Keep a live, matching-version daemon even when the health probe timed
        // out. Under heavy multi-pane output the event loop can stall long
        // enough to miss probes while PTYs are still healthy; killing the
        // daemon here would terminate every active terminal.
        console.warn('[agentsplit] daemon health probe timed out; keeping live daemon and panes');
        return existing;
      }
    }
    if (isProcessAlive(existing.pid)) {
      const stopped = await requestDaemonShutdown(existing);
      if (!stopped && isProcessAlive(existing.pid) && (await terminateDaemonPid(existing.pid))) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }
    clearDaemonInfo(infoFile);
  }
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
      fs.rmSync(logFile, { force: true });
    }
  } catch {
    // ignore log rotation errors
  }
  fs.mkdirSync(configDir, { recursive: true });
  let logFd = null;
  let child = null;
  try {
    logFd = fs.openSync(logFile, 'a');
    const daemonScript = path.join(ROOT, 'bin', 'agentsplit-daemon.js');
    child = spawn(process.execPath, [daemonScript], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGENTSPLIT_DAEMON_CHILD: '1',
        AGENTSPLIT_DAEMON_CWD: resolveStartupCwd(),
        AGENTSPLIT_HOME: configDir,
      },
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
  } catch {
    return null;
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
    }
  }
  const deadline = Date.now() + 12000;
  const spawnedAt = Date.now();
  while (Date.now() < deadline) {
    const elapsed = Date.now() - spawnedAt;
    await new Promise((resolve) => setTimeout(resolve, elapsed < 2000 ? 35 : 150));
    const info = readDaemonInfo(infoFile);
    if (info && daemonMatchesApp(info, expectedApp) && (await checkDaemonHealth(info, { timeoutMs: 800 }))) {
      return info;
    }
    if (child && child.exitCode !== null && child.exitCode !== undefined) break;
  }
  const bad = readDaemonInfo(infoFile);
  if (bad && !(await checkDaemonHealth(bad, { timeoutMs: 500 }))) {
    if (isProcessAlive(bad.pid)) await terminateDaemonPid(bad.pid);
    clearDaemonInfo(infoFile);
  }
  return null;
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
        if (mainWindow && !mainWindow.isDestroyed() && previousUrl !== recovered.url) {
          try {
            await mainWindow.loadURL(recovered.url);
          } catch {
            // The renderer retry path will handle transient load failures.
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
    return broadcastWindowState();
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
  return broadcastWindowState();
}

function resolveStartupCwd() {
  const argCwd = process.argv.find((arg) => arg.startsWith('--cwd='));
  if (argCwd) return path.resolve(argCwd.slice('--cwd='.length));
  if (process.env.AGENTSPLIT_CWD) return path.resolve(process.env.AGENTSPLIT_CWD);
  if (app.isPackaged) return os.homedir();
  return process.cwd();
}

function isTrustedIpcSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!event || event.sender !== mainWindow.webContents) return false;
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
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setBackgroundColor(backgroundColor);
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
  handleTrustedIpc('dialog:pickDirectory', async (_event, options = {}) => {
    const owner = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showOpenDialog(owner || undefined, {
      title: typeof options.title === 'string' ? options.title : '选择工程文件夹',
      defaultPath: typeof options.defaultPath === 'string' && options.defaultPath ? options.defaultPath : undefined,
      buttonLabel: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths?.length) return null;
    return result.filePaths[0];
  });
  handleTrustedIpc('dialog:saveTextFile', async (_event, options = {}) => {
    try {
      const content = String(options?.content ?? '');
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > 10 * 1024 * 1024) return { ok: false, error: '导出内容超过 10 MB' };
      const rawName = String(options?.defaultName || 'agentsplit-export.log')
        .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
        .replace(/^[.\s-]+|[.\s-]+$/g, '')
        .slice(0, 120) || 'agentsplit-export.log';
      const owner = BrowserWindow.getFocusedWindow() || mainWindow;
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
  handleTrustedIpc('window:getState', () => windowStateSnapshot());
  handleTrustedIpc('window:setZoom', (_event, value) => applyZoom(value));
  handleTrustedIpc('window:stepZoom', (_event, delta) => stepZoom(delta));
  handleTrustedIpc('window:setFullscreen', (_event, enabled) => setFullscreen(enabled));
  handleTrustedIpc('window:setAlwaysOnTop', (_event, enabled) => setAlwaysOnTop(enabled));
  handleTrustedIpc('window:moveToNextDisplay', () => moveToNextDisplay());
  handleTrustedIpc('window:resetPosition', () => resetWindowPosition());
  handleTrustedIpc('window:setGlobalShortcuts', (_event, enabled) => {
    try {
      return { ok: true, state: applyGlobalShortcuts(enabled) };
    } catch (err) {
      return { ok: false, error: err?.message || '无法注册全局快捷键', state: windowStateSnapshot() };
    }
  });
  handleTrustedIpc('app:notify', (_event, payload = {}) => {
    try {
      if (!Notification.isSupported()) return false;
      const { title, body, paneId, silent } = normalizeNotificationPayload(payload);
      const options = { title, body };
      if (silent) options.silent = true;
      const notification = new Notification(options);
      notification.on('click', () => {
        showMainWindow();
        if (paneId && mainWindow && !mainWindow.isDestroyed()) {
          try {
            mainWindow.webContents.send('notification:clicked', { paneId });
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

function createWindow(url, origin) {
  const icon = fs.existsSync(ICON_PATH) ? ICON_PATH : undefined;
  const bounds = initialBounds(windowState.bounds, displayList());
  windowState.bounds = bounds;
  let loadFailures = 0;
  let loadRetryTimer = null;
  let rendererReloads = 0;
  let rendererReloadTimer = null;
  let rendererReloadResetTimer = null;
  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 980,
    minHeight: 640,
    show: false,
    alwaysOnTop: windowState.alwaysOnTop,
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
  const applySavedZoom = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.setZoomFactor(windowState.zoomFactor);
    } catch {
      // ignore
    }
  };
  applySavedZoom();
  mainWindow.webContents.on('did-finish-load', () => {
    applySavedZoom();
    let loadedUrl = '';
    try {
      loadedUrl = mainWindow.webContents.getURL();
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
      mainWindow.webContents.send('update:status', updateSnapshot());
    } catch {
      // ignore
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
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
      if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
      Promise.resolve(mainWindow.loadURL(retryUrl)).catch(() => {});
    }, 800 * loadFailures);
    loadRetryTimer.unref?.();
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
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
      if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
      try {
        mainWindow.reload();
      } catch {
        // ignore reload failures
      }
    }, 600);
    rendererReloadTimer.unref?.();
  });

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    if (windowState.fullscreen) {
      try {
        mainWindow.setFullScreen(true);
      } catch {
        // ignore
      }
    }
    mainWindow.show();
    broadcastWindowState();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target) && !isSameOrigin(target, appBaseUrl || origin)) {
      shell.openExternal(target).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!isSameOrigin(target, appBaseUrl || origin)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(target)) shell.openExternal(target).catch(() => {});
    }
  });

  const rememberBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      windowState.bounds = mainWindow.getNormalBounds();
    } catch {
      // ignore
    }
    scheduleSaveWindowState();
  };
  mainWindow.on('resize', rememberBounds);
  mainWindow.on('move', rememberBounds);
  mainWindow.on('maximize', () => {
    rememberBounds();
    broadcastWindowState();
  });
  mainWindow.on('unmaximize', () => {
    rememberBounds();
    broadcastWindowState();
  });
  mainWindow.on('enter-full-screen', () => {
    windowState.fullscreen = true;
    scheduleSaveWindowState();
    broadcastWindowState();
  });
  mainWindow.on('leave-full-screen', () => {
    windowState.fullscreen = false;
    scheduleSaveWindowState();
    broadcastWindowState();
  });
  mainWindow.on('close', (event) => {
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    clearTimeout(windowStateSaveTimer);
    clearTimeout(loadRetryTimer);
    clearTimeout(rendererReloadTimer);
    clearTimeout(rendererReloadResetTimer);
    saveWindowStateNow();
    mainWindow = null;
  });

  if (url) Promise.resolve(mainWindow.loadURL(url)).catch(() => {});
}

function openAppWindow(url, origin) {
  appUrl = url;
  appBaseUrl = origin;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(url, origin);
    return;
  }
  Promise.resolve(mainWindow.loadURL(url)).catch(() => {});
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
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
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
