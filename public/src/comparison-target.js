// Shared by the preview and the final write. A manual label or a match on
// terminal text alone must never turn a shell into an automatic Enter target.
export function isAvailableAgent(pane) {
  const programIdle = pane?.programStatus?.state === 'idle' || pane?.programStatus?.state === 'done';
  const remoteTrusted = !pane?.remote || (pane?.agent?.source === 'program-status' && programIdle);
  return Boolean(pane?.running && remoteTrusted && !pane.inputLocked && !pane.delegatePending && pane.agent?.id &&
    pane.status === 'idle' && (pane.agent.source === 'process' || pane.agent.source === 'extension' ||
      (pane.agent.source === 'program-status' && programIdle)));
}

export function comparisonTarget(pane) {
  return {
    id: pane.id, createdAt: pane.createdAt, restarts: pane.restarts,
    agentId: pane.agent.id, source: pane.agent.source, pid: pane.agent.process?.pid ?? null,
    sessionId: pane.agentSession?.id ?? null, sessionPath: pane.agentSession?.path ?? null,
    cwd: pane.cwd, projectPath: pane.projectPath ?? null,
  };
}

export function matchesTarget(pane, target) {
  if (!pane?.agent || !target) return false;
  const actual = comparisonTarget(pane);
  return Object.keys(actual).every((key) => {
    // Session discovery can land after a preview was taken; only enforce the
    // session when the previewed target already knew it.
    if ((key === 'sessionId' || key === 'sessionPath') && !target[key]) return true;
    return actual[key] === target[key];
  });
}

// A comparison remains tied to the same pane process when it discovers a new
// session after the first prompt. Unlike send/dispatch checks, watching output
// must not stop merely because sessionId/sessionPath was populated or replaced.
export function matchesComparisonPane(pane, target) {
  if (!pane?.agent || !target) return false;
  const actual = comparisonTarget(pane);
  return Object.keys(actual).every((key) =>
    key === 'sessionId' || key === 'sessionPath' || actual[key] === target[key]);
}
