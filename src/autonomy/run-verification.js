import { listRemoteWorkspaces } from '../remote-workspaces.js';
import { selectRemoteWorkspace } from '../remote-workspace-select.js';
import { syncRemoteWorkspace } from '../remote-sync.js';
import { prepareRemoteExecution } from '../remote-command.js';
import { runRemoteInvocation } from '../remote-ssh.js';
import {
  acquireRemoteSlot,
  beginRemoteActivity,
  finishRemoteActivity,
} from '../remote-node-runtime.js';
import { parseFailureLocations } from '../capabilities/test-impact.js';

function tail(value, max = 3000) {
  const text = String(value || '').trim();
  return text.length > max ? `…${text.slice(-max)}` : text;
}

const destinationLocks = new Map();

async function withDestinationLock(key, task) {
  const previous = destinationLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tailPromise = previous.then(() => gate);
  destinationLocks.set(key, tailPromise);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (destinationLocks.get(key) === tailPromise) destinationLocks.delete(key);
  }
}

async function verifyRemoteStep({ goal, stepDef, stepState, runRecord, env, configDir, timeoutMs }) {
  if (!configDir) return { ok: false, mode: 'remote', checks: [], error: '未配置数据目录，无法加载远程节点' };
  const commands = stepDef?.acceptance?.commands || [];
  const workspaces = (await listRemoteWorkspaces(`${configDir}/remote-workspaces.json`)).workspaces;
  const selector = stepDef.remoteWorkspaceId
    ? { workspaceId: stepDef.remoteWorkspaceId }
    : { role: stepDef.remoteRole };
  const selection = await selectRemoteWorkspace(workspaces, selector, { env, autoProbe: true });
  const workspace = selection.workspace;
  const remotePath = stepDef.remotePath || workspace.remoteProjectPath || `/tmp/agentsplit-runs/${runRecord.id}/${stepState.id}`;
  const destinationKey = [
    workspace.remote?.kind || '', workspace.remote?.host || workspace.remote?.container || '',
    workspace.remote?.user || '', remotePath,
  ].join('\u0000');
  return withDestinationLock(destinationKey, async () => {
  const started = Date.now();
  const sync = await syncRemoteWorkspace({
    configDir, env, workspace, localPath: goal.projectPath, remotePath,
    source: stepDef.remoteSource || 'auto', incremental: true,
  });
  if (!sync.ok) {
    return {
      ok: false, mode: 'remote', workspace: { id: workspace.id, name: workspace.name, role: workspace.role || null },
      remotePath, sync: { ok: false, error: sync.error || 'remote sync failed' }, checks: [],
      durationMs: Date.now() - started,
    };
  }
  const checks = [];
  for (const command of commands) {
    const checkStarted = Date.now();
    const lease = await acquireRemoteSlot(workspace.id, workspace.maxConcurrent || 1, { queueTimeoutMs: 30000 });
    const activity = beginRemoteActivity(workspace.id, { kind: 'verify', role: workspace.role });
    try {
      const prepared = prepareRemoteExecution(workspace, { command, cwd: remotePath, env });
      const result = await runRemoteInvocation(prepared.invocation, { env, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
      const combined = result.ok ? result.stdout : `${result.stdout || ''}\n${result.stderr || ''}`;
      const parsed = parseFailureLocations(combined, { root: '' });
      const check = {
        command,
        ok: Boolean(result.ok),
        exitCode: result.ok ? 0 : result.code,
        timedOut: Boolean(result.timedOut),
        durationMs: Date.now() - checkStarted,
        outputTail: tail(combined),
        diagnostics: parsed.locations,
        ...(result.ok ? {} : { error: tail(result.stderr || result.message || 'remote command failed', 300), failureKind: result.failureKind }),
      };
      checks.push(check);
      finishRemoteActivity(workspace.id, activity.id, { ok: check.ok, exitCode: check.exitCode, timedOut: check.timedOut, error: check.error });
      if (!check.ok) break;
    } catch (error) {
      finishRemoteActivity(workspace.id, activity.id, { ok: false, exitCode: null, error: error?.message || String(error) });
      checks.push({ command, ok: false, exitCode: null, timedOut: false, durationMs: Date.now() - checkStarted, outputTail: tail(error?.message || error) });
      break;
    } finally {
      lease.release();
    }
  }
  return {
    ok: checks.length === commands.length && checks.every((check) => check.ok),
    mode: 'remote',
    workspace: { id: workspace.id, name: workspace.name, role: workspace.role || null },
    remotePath,
    sync: { ok: true, skipped: sync.skipped === true, incremental: sync.incremental === true, source: sync.source, commit: sync.commit || null },
    durationMs: Date.now() - started,
    checks,
  };
  });
}

/** Resolve and run machine verification for one autonomous run step. */
export async function verifyRunStep({ runRecord, goal, stepDef, stepState, bridge, verify, env, makeDecision, iso, configDir }) {
  const acceptance = stepDef?.acceptance || { commands: [] };
  const commands = acceptance.commands || [];
  if (!commands.length) {
    if (acceptance.manualGate) {
      const decision = makeDecision({
        runId: runRecord.id, stepId: stepState.id, kind: 'escalation',
        title: `步骤「${stepState.title}」需要人工验收`,
        detail: '该步骤未配置机器验收命令，请确认结果或选择跳过。',
        options: [{ id: 'skip', label: '验收通过', effect: 'skip' }, { id: 'retry', label: '退回重做', effect: 'retry' }, { id: 'cancel', label: '终止运行', effect: 'cancel' }],
      });
      return {
        passed: false,
        effects: [
          { kind: 'decision', decision },
          { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } },
        ],
      };
    }
    return { passed: true, effects: [{ kind: 'step', stepId: stepState.id, patch: { status: 'done', verification: { ok: true, mode: 'no-commands', at: iso() } } }] };
  }
  let cwd = goal.projectPath;
  if (stepDef?.isolation === 'worktree') {
    const board = await bridge('GET', '/api/tasks');
    const task = board.tasks.find((item) => item.id === stepState.taskId);
    if (!task?.worktreePath || typeof task.worktreePath !== 'string' || !task.worktreePath.trim()) {
      const decision = makeDecision({
        runId: runRecord.id, stepId: stepState.id, kind: 'escalation',
        title: `步骤「${stepState.title}」缺少独立 Worktree`,
        detail: '该步骤要求 Worktree 隔离，但关联任务没有有效的工作区路径，拒绝在主工程执行验收。',
        options: [{ id: 'retry', label: '重试该步骤', effect: 'retry' }, { id: 'skip', label: '跳过（视为完成）', effect: 'skip' }, { id: 'cancel', label: '终止本次运行', effect: 'cancel' }],
      });
      return {
        passed: false,
        effects: [
          { kind: 'decision', decision },
          { kind: 'step', stepId: stepState.id, patch: { status: 'escalated' } },
        ],
      };
    }
    cwd = task.worktreePath;
  }
  if (stepDef?.remoteRole || stepDef?.remoteWorkspaceId) {
    try {
      const result = await verifyRemoteStep({ goal: { ...goal, projectPath: cwd }, stepDef, stepState, runRecord, env, configDir, timeoutMs: stepDef.verifyTimeoutMs || 120000 });
      return { passed: result.ok, result };
    } catch (error) {
      return {
        passed: false,
        result: { ok: false, mode: 'remote', checks: [], error: String(error?.message || error).slice(0, 500), code: error?.code || 'REMOTE_VERIFY_FAILED' },
      };
    }
  }
  const result = await verify({ cwd, commands, timeoutMs: stepDef.verifyTimeoutMs || 120000, env });
  return { passed: result.ok, result };
}
