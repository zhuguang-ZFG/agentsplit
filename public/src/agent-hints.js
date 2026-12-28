// Program status is advisory. Do not extend a report across a restart or
// let stale resource pressure affect assignments indefinitely.
export function agentHints(pane, now = Date.now()) {
  const status = pane.programStatus;
  const age = now - status?.updatedAt;
  if (!pane.running) return {};
  const inferred = {};
  for (const key of ['quota', 'file']) {
    const hint = pane.screenHints?.[key];
    const elapsed = now - hint?.updatedAt;
    if (!pane.remote && elapsed >= 0 && elapsed < 120000) inferred[key] = hint.value;
  }
  return age >= 0 && age < 120000 ? { ...inferred, ...status.hints } : inferred;
}

export function claimedConflicts(panes, now = Date.now()) {
  const claims = new Map();
  for (const pane of panes) {
    if (!pane.agent || pane.remote || pane.status !== 'working') continue;
    const { file } = agentHints(pane, now);
    if (!file || !pane.cwd) continue;
    const key = JSON.stringify([pane.cwd, file]);
    const item = claims.get(key) || { file, cwd: pane.cwd, panes: [] };
    item.panes.push(pane.id);
    claims.set(key, item);
  }
  return [...claims.values()].filter((item) => item.panes.length > 1);
}
