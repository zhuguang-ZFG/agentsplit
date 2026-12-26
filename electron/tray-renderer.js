import path from 'node:path';

/** Render the tray context menu and tooltip from the current tray snapshot. */
export function rebuildTrayMenuImpl({
  tray, trayState, appUrl, usedDaemon, app, Menu,
  showMainWindow, sendTrayAction, openNewAppWindow, stopDaemonProcess,
  onQuit, clearWatchdog,
}) {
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
    { label: '新建窗口', enabled: Boolean(appUrl), click: () => openNewAppWindow() },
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
          { label: '仅退出界面（保留后台终端）', click: () => { onQuit(); app.quit(); } },
          {
            label: '彻底退出（关闭所有终端与守护）',
            click: () => { onQuit(); clearWatchdog(); stopDaemonProcess().finally(() => app.quit()); },
          },
        ]
      : [
          { label: '退出 AgentSplit（关闭所有终端）', click: () => { onQuit(); app.quit(); } },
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
