export function formatRelativeTime(iso) {
  const time = Date.parse(String(iso || ''));
  if (!Number.isFinite(time)) return '';
  const diff = Date.now() - time;
  if (diff < 0) {
    const future = Math.abs(diff);
    if (future < 3600000) return `${Math.max(1, Math.floor(future / 60000))} 分钟后`;
    if (future < 86400000) return `${Math.floor(future / 3600000)} 小时后`;
    return `${Math.floor(future / 86400000)} 天后`;
  }
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 86400000 * 30) return `${Math.floor(diff / 86400000)} 天前`;
  return new Date(time).toLocaleDateString();
}
