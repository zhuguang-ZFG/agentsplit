/** Pure sanitizer for renderer -> main system notification payloads. */
export function normalizeNotificationPayload(payload = {}) {
  const title = String(payload?.title || 'AgentSplit').slice(0, 120);
  const body = String(payload?.body || '').slice(0, 500);
  const paneId = typeof payload?.paneId === 'string' && /^p\d{1,6}$/.test(payload.paneId) ? payload.paneId : '';
  const silent = payload?.silent === true;
  return { title, body, paneId, silent };
}
