function compactText(value, max = 600) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Build the structured handoff prompt for one dispatched orchestrator step. */
export function buildStepPrompt(goal, step, runId, runRecord = null) {
  const scope = step.scope?.paths?.length ? step.scope.paths.join(', ') : '当前工程目录';
  const acceptance = step.acceptance || { commands: [] };
  const checks = acceptance.commands?.length ? acceptance.commands.join(' && ') : (acceptance.manualGate ? '人工验收' : '项目测试');
  const humanNote = runRecord?.steps?.[step.id]?.humanNote || '';
  const forbidden = Array.isArray(goal.constraints?.forbiddenPaths) ? goal.constraints.forbiddenPaths.filter(Boolean) : [];
  const protectedBranches = Array.isArray(goal.constraints?.protectedBranches) ? goal.constraints.protectedBranches.filter(Boolean) : [];
  const completed = Object.values(runRecord?.steps || {})
    .filter((state) => state && state.status === 'done' && state.id !== step.id)
    .slice(-4)
    .map((state) => `${state.title || state.id}${state.summary ? `（${compactText(state.summary, 120)}）` : ''}`);
  const notes = (runRecord?.context || [])
    .slice(-5)
    .map((note) => compactText(note?.text || '', 160))
    .filter(Boolean);
  const remoteNote = step.remoteRole || step.remoteWorkspaceId
    ? `远程验收节点：${step.remoteWorkspaceId || `role=${step.remoteRole}`}${step.remotePath ? `，远端目录 ${step.remotePath}` : ''}。`
    : '';
  const handoff = [
    `目标：${goal.title}。当前步骤：${step.title}。要求：${step.spec}。修改范围：${scope}。验收标准：${checks}。${remoteNote}`,
    goal.brief ? `目标说明：${compactText(goal.brief, 300)}。` : '',
    forbidden.length ? `禁止修改：${forbidden.join('、')}。` : '',
    protectedBranches.length ? `保护分支（禁止直接修改）：${protectedBranches.join('、')}。` : '',
    completed.length ? `已完成步骤：${completed.join('；')}。` : '',
    notes.length ? `运行上下文（已确认事实/决定）：${notes.join('；')}。` : '',
    humanNote ? `人工决策/补充要求（务必遵守）：${humanNote}。` : '',
    `完成后请调用 MCP 工具 report_step_result 汇报结果（runId=${runId}，stepId=${step.id}，status=done 或 blocked），或确保测试通过后结束本步骤。summary 中简述关键决策、遇到的问题和解决办法，不要包含密钥或原始日志。`,
  ].filter(Boolean).join(' ');
  return compactText(handoff, 5500);
}
