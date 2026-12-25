export const ATTENTION_KINDS = {
  error: '执行失败',
  auth: '需要登录',
  permission: '等待审批',
  question: '等待回答',
  blocked: '等待输入',
};

function blockedKind(pane) {
  const kind = pane.statusSource === 'program-status' && pane.programStatus?.kind;
  if (kind && Object.hasOwn(ATTENTION_KINDS, kind)) return kind;
  const reason = `${pane.statusRule || ''} ${pane.statusMessage || ''}`;
  if (/login|sign.in|authenticat|登录|令牌失效/i.test(reason)) return 'auth';
  if (/approval|permission|trust_prompt|审批|权限/i.test(reason)) return 'permission';
  if (/question|\bask\b|提问/i.test(reason)) return 'question';
  if (/error|failed|retry|rate.limit|失败|错误|超时/i.test(reason)) return 'error';
  return 'blocked';
}

// One outstanding decision per pane. Use server timestamps, not the time of
// the most recent reconnect, and never infer task success from an idle pane.
// Shared by the browser attention center and the agent MCP tools.
export function attentionEvent(pane) {
  let kind;
  let detail = pane.statusMessage || '';
  let since = pane.stateChangedAt;
  if (!pane.running) {
    if (!Number.isInteger(pane.exitCode) || pane.exitCode === 0) return null;
    kind = 'error';
    detail = `窗格已退出 · 退出码 ${pane.exitCode}`;
  } else if (pane.status === 'blocked') {
    kind = blockedKind(pane);
  } else if (pane.statusSource === 'program-status' && pane.programStatus?.state === 'error') {
    kind = 'error';
  } else if (!pane.agent && pane.commandFailure) {
    kind = 'error';
    since = pane.commandFailure.endedAt;
    detail = `Shell 命令失败 · 退出码 ${pane.commandFailure.exitCode}`;
  } else {
    return null;
  }
  return {
    paneId: pane.id, createdAt: pane.createdAt, restarts: pane.restarts, since, kind, detail,
    agent: pane.agent?.name || pane.title || pane.id, project: pane.projectPath || pane.cwd || '',
  };
}
