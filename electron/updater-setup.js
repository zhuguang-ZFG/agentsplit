import { normalizeUpdateFeedUrl } from './security.js';

/** Configure feed override and non-error updater events on an electron-updater instance. */
export function setupAutoUpdater(autoUpdater, {
  app, setUpdateState, updateState, Notification, showMainWindow, isPortableUnpacked, notificationState,
}) {
  autoUpdater.autoDownload = false;
  // Never install on an ordinary app quit (for example "exit UI only" keeps
  // the background daemon running); installs go through the guarded
  // installUpdate() path that stops the daemon first.
  autoUpdater.autoInstallOnAppQuit = false;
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
    if (version && notificationState.lastVersion !== version) {
      notificationState.lastVersion = version;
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
}
