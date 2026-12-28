const status = { done: '已完成', blocked: '受阻', in_progress: '进行中', todo: '待办' };
const time = (value) => Date.parse(value) || 0;

export function projectBrief(tasks, changes, panes, now = Date.now()) {
  const sorted = [...tasks].sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const live = new Map(panes.map((pane) => [pane.id, pane]));
  const rows = sorted.map((task) => {
    const waiting = (task.dependencies || []).filter((id) => byId.get(id)?.status !== 'done')
      .map((id) => byId.get(id)?.title || '跨工程或缺失的依赖');
    const alerts = [];
    const pane = live.get(task.paneId);
    if (task.status === 'in_progress') {
      if (task.paneId && (!pane?.running || (task.paneCreatedAt && String(pane.createdAt) !== task.paneCreatedAt))) alerts.push('需核对窗格');
      if (time(task.startedAt) && now - time(task.startedAt) >= 3600000) alerts.push('已运行超过一小时');
    }
    const findings = (task.reviews || []).flatMap((r) => r.findings || []).filter((f) => !f.resolvedAt);
    if (findings.length) alerts.push('待复审 ' + findings.length);
    if (task.status === 'done' && !task.reviews?.length) alerts.push('未审阅');
    const label = [status[task.status] || task.status, task.title, ...alerts].join(' · ');
    return { task, waiting, alerts, label, findings };
  });
  const open = rows.filter((r) => r.task.status !== 'done' || r.findings.length);
  const lines = open.slice(0, 20).map((r) => '- ' + r.label + (r.waiting.length ? ' ← ' + r.waiting.join('、') : ''));
  const recent = rows.filter((r) => r.task.status === 'done').slice(0, 5);
  const summary = ['## 待继续（共 ' + open.length + ' 项，最多显示 20 项）', ...lines,
    '## 最近完成', ...recent.map(({ task }) => '- ' + task.title + ' · ' + (task.reviews?.at(-1)?.summary || '暂无审阅摘要')),
    '## 工作区变更（最多 20 个）', ...(changes ? changes.slice(0, 20).map((f) => '- ' + f.path) : ['未能读取'])].join('\n');
  return { rows, summary, recent };
}

export function knowledgeDraft(task) {
  return ['# ' + task.title, '', '## 任务背景', task.description || '', '', '## 审阅与验证',
    ...(task.reviews || []).flatMap((r) => [r.summary, ...(r.findings || []).map((f) => '- ' + (f.resolvedAt ? '已解决' : '待核对') + ' · ' + f.text)]),
    '', '## 可复用经验', ''].join('\n');
}
