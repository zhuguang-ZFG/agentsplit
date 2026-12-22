export function formatCommandDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  const secondsText = (value / 1000).toFixed(value < 10000 ? 2 : 1);
  if (Number(secondsText) < 60) return `${secondsText} s`;
  const totalSeconds = Math.round(value / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

export function currentTerminalBufferLine(view) {
  try {
    const buffer = view?.term?.buffer?.active;
    return buffer ? buffer.baseY + buffer.cursorY : -1;
  } catch {
    return -1;
  }
}

export function markerLineFor(entry, markerKey, fallbackKey) {
  const marker = entry?.[markerKey];
  if (marker) {
    const line = Number(marker.line);
    return Number.isFinite(line) && line >= 0 ? line : -1;
  }
  const fallback = Number(entry?.[fallbackKey]);
  return Number.isFinite(fallback) && fallback >= 0 ? fallback : -1;
}

export function commandMarkLine(entry) {
  const commandLine = markerLineFor(entry, 'commandMarker', 'commandFallbackLine');
  if (commandLine >= 0) return commandLine;
  return markerLineFor(entry, 'promptMarker', 'promptFallbackLine');
}

export function commandMarkEndLine(entry) {
  return markerLineFor(entry, 'endMarker', 'endFallbackLine');
}

export function commandMarkStatusLabel(entry) {
  if (!entry) return '';
  if (entry.running) return '运行中';
  if (entry.exitCode === 0) return '成功';
  if (Number.isFinite(entry.exitCode)) return `失败 · 退出码 ${entry.exitCode}`;
  return '已完成';
}

export function commandMarkStatusClass(entry) {
  if (entry?.running) return 'is-running';
  if (entry?.exitCode === 0) return 'is-ok';
  if (Number.isFinite(entry?.exitCode)) return 'is-fail';
  return 'is-neutral';
}

export function commandMarkTooltip(entry) {
  if (!entry) return '';
  return [
    `最近命令：${commandMarkStatusLabel(entry)}`,
    entry.durationMs != null ? `耗时：${formatCommandDuration(entry.durationMs)}` : '',
    entry.command ? `命令：${entry.command}` : '',
    '点击查看命令记录',
  ]
    .filter(Boolean)
    .join('\n');
}

export function commandMarkCurrentDuration(entry) {
  if (!entry) return null;
  if (entry.running && entry.startedAt > 0) return Math.max(0, Date.now() - entry.startedAt);
  return entry.durationMs;
}

/**
 * Decide whether a completed shell command deserves a system notification.
 * Failed commands notify regardless of duration; successful commands only when
 * they ran at least the configured threshold.
 */
export function commandCompletionDecision(entry, settings = {}) {
  if (!entry || entry.running || entry.done !== true) return null;
  if (settings.commandNotifyEnabled === false) return null;
  const startedAt = Number(entry.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  const exitCode = Number.isInteger(entry.exitCode) ? entry.exitCode : null;
  const failed = exitCode !== null && exitCode !== 0;
  const rawThreshold = Number(settings.commandNotifyThresholdMs);
  const threshold = Number.isFinite(rawThreshold) ? Math.max(0, rawThreshold) : 10000;
  const durationMs = Number.isFinite(Number(entry.durationMs)) ? Math.max(0, Number(entry.durationMs)) : null;
  const long = durationMs !== null && durationMs >= threshold;
  if (!failed && !long) return null;
  return {
    reason: failed ? 'failed' : 'long',
    failed,
    exitCode,
    durationMs,
  };
}
