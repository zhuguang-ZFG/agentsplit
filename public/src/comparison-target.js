// Shared by the preview and the final write. A manual label or a match on
// terminal text alone must never turn a shell into an automatic Enter target.
export function isAvailableAgent(pane) {
  return Boolean(pane?.running && !pane.remote && !pane.inputLocked && pane.agent?.id &&
    pane.status === 'idle' && (pane.agent.source === 'process' || pane.agent.source === 'extension' ||
      (pane.agent.source === 'program-status' && pane.programStatus?.state === 'idle')));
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
  return Object.keys(actual).every((key) => actual[key] === target[key]);
}
