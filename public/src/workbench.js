import { claimedConflicts } from './agent-hints.js';
import { openProjectCenter } from './project-center.js';
import { openTaskBoard } from './task-board.js';
import { openTaskDispatch } from './task-dispatch.js';
import { openTaskMonitor } from './task-monitor.js';
import { openTaskReview } from './task-review.js';
import { openAgentComparison } from './agent-comparison.js';
import { openSessionHistory } from './session-history.js';
import { openSessionUsage } from './session-usage.js';
import { openErrorDiagnosis } from './error-diagnosis.js';
import { openCheckpoints } from './checkpoints.js';
import { openWorktreeRisks } from './worktree-risks.js';
import { openMergePreflight } from './merge-preflight.js';
import { openAgentEffectiveness } from './agent-effectiveness.js';
import { openCollaborationTemplates } from './collaboration-templates.js';
import { getToken } from './api.js';
import { commands as adapterCommands } from './features/adapters.js';
import { commands as scheduleCommands } from './features/schedules.js';
import { commands as inboxCommands } from './features/inbox-rules.js';
import { commands as rootGroupCommands } from './features/root-groups.js';
import { commands as mergeDeskCommands } from './features/merge-desk.js';
import { commands as remoteFileCommands, openRemoteFiles } from './features/remote-files.js';
import { commands as remoteNodeCommands } from './remote-nodes.js';
import { commands as teamSyncCommands } from './features/team-sync.js';
import { commands as localeCommands } from './features/locale.js';
import { commands as sessionRecallCommands } from './features/session-recall.js';
import { commands as memoryCenterCommands } from './memory-center.js';
import { commands as secretCommands } from './features/secrets.js';

async function exportPaneCast(ctx) {
  const c = typeof ctx === 'function' ? ctx() : ctx;
  const paneId = c?.focusedPaneId || c?.getProjectPanes?.()?.[0]?.id || '';
  if (!paneId) {
    c?.showToast?.({ tone: 'warning', title: '没有可导出的窗格', text: '请先聚焦一个终端窗格。' });
    return;
  }
  const pane = c?.getPanes?.()?.find((item) => item?.id === paneId) || null;
  const headers = { Accept: 'application/x-asciicast,application/json;q=0.9' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(`/api/panes/${encodeURIComponent(paneId)}/export-cast`, {
      method: 'GET',
      headers,
      cache: 'no-store',
    });
  } catch (err) {
    c?.showToast?.({ tone: 'error', title: '导出 asciinema 失败', text: err?.message || '无法连接到本地服务' });
    return;
  }
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    try {
      const data = await response.json();
      if (data?.error) message = data.error;
    } catch {
      // ignore
    }
    c?.showToast?.({ tone: 'error', title: '导出 asciinema 失败', text: message });
    return;
  }
  const blob = await response.blob();
  const disposition = String(response.headers.get('content-disposition') || '');
  const match = disposition.match(/filename\*=UTF-8''([^;]+)|filename="([^"]+)"/i);
  const filename = decodeURIComponent(match?.[1] || match?.[2] || `${pane?.title || paneId}.cast`);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  const truncated = response.headers.get('x-agentsplit-cast-truncated') === '1';
  const frames = Number(response.headers.get('x-agentsplit-cast-frames') || 0);
  c?.showToast?.({
    tone: truncated ? 'warning' : 'success',
    title: truncated ? '已导出 asciinema 录制（已截断旧帧）' : '已导出 asciinema 录制',
    text: `${filename} · ${frames} 帧${truncated ? ' · 超出上限时已丢弃最早帧' : ''}`,
    timeout: 4200,
  });
}

// Shared by the workbench hub and the command palette. Group metadata keeps
// the launcher categories and its single source of tools in sync.
// Resolve the project and focused pane on invocation, not at module load.
export function workbenchCommands(context, attention) {
  const commands = [
    {
      id: 'project-center', group: 'insight', title: '工程概览与续作…', keywords: 'overview resume summary 监控 续作 交接 时间线 依赖',
      hint: '查看任务依赖、资源、节点和用量，整理交接草稿', run: () => openProjectCenter(context(), commands),
    },
    {
      id: 'tasks', group: 'tasks', title: '任务看板…', keywords: 'task board kanban 任务 分工 依赖 验收',
      hint: '分配任务、关联窗格并跟踪验收', run: () => openTaskBoard(context()),
    },
    {
      id: 'autonomy-goals', group: 'tasks', title: '自主目标与决策收件箱…', keywords: 'goal plan orchestrator autonomy decision 目标 自主 规划 决策 收件箱 无人值守',
      hint: 'AI 无头规划目标、审批 DAG 计划并处理运行中的人工升级', run: () => window.AgentSplitAutonomy?.open(),
    },
    {
      id: 'collaboration-templates', group: 'tasks', title: '工程协作模板…', keywords: 'workflow template 工程级协作模板 分工 依赖 批量任务',
      hint: '预览并为当前工程创建一组相互依赖的任务', run: () => openCollaborationTemplates(context()),
    },
    {
      id: 'task-dispatch', group: 'tasks', title: '多 Agent 任务调度中心…', keywords: 'dispatch schedule 调度 分配 批量 开工 派发 空闲',
      hint: '匹配独立工作区的空闲 Agent，核对后批量关联或发送任务', run: () => openTaskDispatch(context()),
    },
    {
      id: 'task-monitor', group: 'tasks', title: '调度执行监控…', keywords: 'monitor dispatch 调度 运行 批次 进度 异常 耗时',
      hint: '按调度批次或工程查看任务和窗格状态，定位等待与异常', run: () => openTaskMonitor(context()),
    },
    {
      id: 'attention', group: 'review', title: '待处理中心…', keywords: 'inbox 全局 等待输入 审批 失败 提问',
      hint: '查看所有工程中需要你处理的窗格', run: () => attention.open(context()),
    },
    {
      id: 'error-diagnosis', group: 'review', title: '终端错误诊断…', keywords: 'error debug traceback log 失败 报错 排查 日志',
      hint: '提取当前工程窗格中的错误，核对后交给 Agent', run: () => openErrorDiagnosis(context()),
    },
    {
      id: 'task-review', group: 'review', title: '工作区变更审阅…', keywords: 'review diff git 审查 审阅 交叉检查',
      hint: '选择工作区或暂存区差异，预览后交给 Agent 审阅', run: () => openTaskReview(context()),
    },
    {
      id: 'agent-comparison', group: 'review', title: '并行 Agent 对比…', keywords: 'compare model 并行 对比 多模型',
      hint: '向多个空闲 Agent 发送同一提示，比较输出、耗时和会话用量', run: () => openAgentComparison(context()),
    },
    {
      id: 'session-history', group: 'insight', title: '会话历史与交接…', keywords: 'history agent handoff 恢复 对话 交接',
      hint: '搜索对话，预览上下文后交给其他 Agent', run: () => openSessionHistory(context()),
    },
    {
      id: 'session-usage', group: 'insight', title: '工程用量统计…', keywords: 'usage tokens cost budget 模型 费用 缓存 消耗 预算 提醒',
      hint: '按日期、工具、模型或会话查看 Token 与费用记录', run: () => openSessionUsage(context()),
    },
    {
      id: 'agent-effectiveness', group: 'insight', title: 'Agent 效能统计…', keywords: 'agent performance 效率 耗时 完成率 返工 复审',
      hint: '按 Agent 对比任务进度、完成耗时和审阅结果', run: () => openAgentEffectiveness(context()),
    },
    {
      id: 'checkpoints', group: 'git', title: '开发检查点…', keywords: 'git checkpoint 快照 还原 回滚 比较',
      hint: '保存当前工作区，对比或恢复文件', run: () => openCheckpoints(context()),
    },
    {
      id: 'worktree-risks', group: 'git', title: '文件冲突预警…', keywords: 'git worktree overlap 重叠',
      hint: '检查并行工作区是否改到了相同的文件', run: () => openWorktreeRisks(context()),
    },
    {
      id: 'merge-preflight', group: 'git', title: 'Worktree 合并预检…', keywords: 'git worktree merge preflight 分支 合并预检 冲突',
      hint: '选择来源与目标工作区，预演已提交变更的合并结果', run: () => openMergePreflight(context()),
    },
    {
      id: 'export-cast', group: 'insight', title: '导出当前窗格 asciinema 录制 (.cast)…', keywords: 'asciinema cast 录制 导出 v2 terminal replay 终端',
      hint: '导出当前窗格的标准 asciinema v2 录制，可用 asciinema play/上传回放', run: () => exportPaneCast(context),
    },
    ...adapterCommands(context),
    ...scheduleCommands(context),
    ...inboxCommands(context),
    ...rootGroupCommands(context),
    ...mergeDeskCommands(context),
    ...remoteFileCommands(context),
    ...remoteNodeCommands(context),
    ...teamSyncCommands(context),
    ...localeCommands(context),
    ...sessionRecallCommands(context),
    ...memoryCenterCommands(context),
    ...secretCommands(context),
    {
      id: 'new-window',
      group: 'insight',
      title: '新建窗口',
      keywords: 'window new multi desktop 窗口 新窗口 多窗口',
      hint: '在桌面应用中打开一个共享同一本地服务的独立窗口',
      run: async () => {
        const ctx = context();
        const open = window.agentsplitDesktop?.openNewWindow;
        if (typeof open !== 'function') {
          ctx.showToast?.({ tone: 'warning', title: '当前环境不支持多窗口', text: '请在 AgentSplit 桌面应用中使用窗口菜单或 Ctrl/Cmd+Shift+N' });
          return;
        }
        try { await open(); }
        catch (err) { ctx.showToast?.({ tone: 'error', title: '新建窗口失败', text: err?.message || '未知错误' }); }
      },
    },
  ];
  return commands;
}

export function workbenchContext(options) {
  const ctx = {
    ...options,
    openTasks: (prefill) => openTaskBoard(ctx, prefill),
    openDispatch: () => openTaskDispatch(ctx),
    openMonitor: (view) => openTaskMonitor(ctx, view),
    openTemplates: () => openCollaborationTemplates(ctx),
    openEffectiveness: (returnView) => openAgentEffectiveness(ctx, returnView),
    openMergePreflight: () => openMergePreflight(ctx),
    openReview: (task) => openTaskReview(ctx, task),
    openComparison: (brief) => openAgentComparison(ctx, brief),
    openCheckpoints: (id, projectPath = ctx.projectPath) => openCheckpoints({ ...ctx, projectPath }, id),
    openUsage: () => openSessionUsage(ctx),
    openRemoteFiles: (options) => openRemoteFiles(ctx, options),
  };
  return ctx;
}

// Called by the existing visible-window resource poll. Never scan single-agent
// projects or overlap Git probes, even when pane updates arrive in a burst.
export function createRiskMonitor({ apiFetch, showToast, context, getProject }) {
  let pending = false;
  let previous = '';
  let claimed = '';
  let checkedAt = 0;
  let project = '';
  return async function check(panes) {
    const path = getProject();
    const parallel = path && panes.filter((p) => p.running && p.agent && !p.remote).length > 1;
    if (!parallel || project !== path) {
      project = path;
      previous = '';
      checkedAt = 0;
    }
    const overlap = parallel ? claimedConflicts(panes) : [];
    const signature = JSON.stringify(overlap);
    if (overlap.length && signature !== claimed) showToast({
      tone: 'warning', title: '多个 Agent 可能正在编辑同一文件',
      text: overlap.slice(0, 3).map((item) => item.file).join('、') + ' · 根据终端显示或窗格上报，建议使用独立 Worktree',
      actionLabel: '查看预警', onAction: () => openWorktreeRisks({ ...context(), projectPath: path }),
    });
    claimed = signature;
    if (!parallel || pending || Date.now() - checkedAt < 30000) return;
    checkedAt = Date.now();
    pending = true;
    try {
      const data = await apiFetch(`/api/worktree-risks?active=1&path=${encodeURIComponent(path)}`);
      if (path !== getProject() || project !== path || !checkedAt) return;
      const files = [...new Set(data.risks.map((risk) => risk.path))].sort();
      const key = JSON.stringify(files);
      if (files.length && previous !== key) {
        showToast({
          tone: 'warning', title: `并行工作区有 ${files.length} 个文件重叠`,
          text: files.slice(0, 3).join('、'), actionLabel: '查看预警',
          onAction: () => openWorktreeRisks({ ...context(), projectPath: path }),
        });
      }
      previous = key;
    } catch {
      // A non-Git directory is a valid workspace. Manual inspection surfaces errors.
    } finally {
      pending = false;
    }
  };
}
