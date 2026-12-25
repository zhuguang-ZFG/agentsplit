import { PRIORITY_LABEL, STATUS_LABEL } from './task-board.js';
import { esc, formatLocalTimestamp } from './format-utils.js';

function periodStart(period, today) {
  if (period === 'all') return null;
  const from = new Date(today);
  if (period === 'month') from.setDate(1);
  else if (period !== 'today') from.setDate(from.getDate() - Number(period) + 1);
  return from.getTime();
}

function duration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 60000) return ms < 1000 ? '不足 1 秒' : `${Math.floor(ms / 1000)} 秒`;
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function rate(value, samples) {
  return samples ? `${Math.round(100 * value / samples)}%（${value}/${samples}）` : '—';
}

function median(times) {
  if (!times.length) return NaN;
  times.sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
}

function measure(task) {
  const start = Date.parse(task.startedAt);
  const finish = Date.parse(task.finishedAt);
  const elapsed = task.status === 'done' && finish >= start ? finish - start : NaN;
  const updated = Date.parse(task.updatedAt);
  const reviews = task.reviews || [];
  const first = reviews[0];
  const passed = first?.verdict === 'approved' && !first.findings.length;
  let open = 0;
  let returned = 0;
  for (const review of reviews) {
    for (const issue of review.findings) {
      if (!issue.resolvedAt) open++;
      for (const check of issue.checks || []) if (check.verdict === 'returned') returned++;
    }
  }
  return { task, elapsed, updated, reviewed: Boolean(first), passed, open, returned };
}

function totals() {
  return { count: 0, done: 0, working: 0, blocked: 0, timed: 0, elapsed: 0, reviewed: 0, passed: 0, open: 0, returned: 0 };
}

function count(stats, row) {
  stats.count++;
  if (row.task.status === 'done') stats.done++;
  if (row.task.status === 'in_progress') stats.working++;
  if (row.task.status === 'blocked') stats.blocked++;
  if (Number.isFinite(row.elapsed)) {
    stats.timed++;
    stats.elapsed += row.elapsed;
  }
  if (row.reviewed) stats.reviewed++;
  if (row.passed) stats.passed++;
  stats.open += row.open;
  stats.returned += row.returned;
}

function summarize(tasks, ctx, projectOnly, period, includeUnassigned) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const from = periodStart(period, today);
  const until = today.setDate(today.getDate() + 1);
  const groups = new Map();
  const total = totals();
  let missingDate = 0;
  const projectIds = new Set();
  if (projectOnly) {
    for (const task of tasks) {
      if ((task.projectPath && ctx.sameProject(task.projectPath)) || (task.worktreePath && ctx.sameProject(task.worktreePath))) projectIds.add(task.id);
    }
  }
  for (const task of tasks) {
    if (projectOnly && !projectIds.has(task.id) && !projectIds.has(task.reviewSource?.taskId)) continue;
    const agent = task.agentId || '';
    if (!agent && !includeUnassigned) continue;
    const row = measure(task);
    if (from !== null) {
      if (!Number.isFinite(row.updated)) { missingDate++; continue; }
      if (row.updated < from || row.updated >= until) continue;
    }
    let group = groups.get(agent);
    if (!group) {
      group = { ...totals(), agent, rows: [], times: [] };
      groups.set(agent, group);
    }
    group.rows.push(row);
    if (Number.isFinite(row.elapsed)) group.times.push(row.elapsed);
    count(group, row);
    count(total, row);
  }
  const list = [...groups.values()].sort((a, b) => Number(!a.agent) - Number(!b.agent) || b.count - a.count || a.agent.localeCompare(b.agent));
  return { list, total, missingDate };
}

function summaryCards(total) {
  const cards = [
    ['任务完成率', rate(total.done, total.count), `进行中 ${total.working} · 受阻 ${total.blocked}`],
    ['平均完成耗时', duration(total.elapsed / total.timed), `有效 ${total.timed} 项 · 缺少耗时 ${total.done - total.timed} 项`],
    ['首轮通过率', rate(total.passed, total.reviewed), `未审阅 ${total.count - total.reviewed} 项`],
    ['未关闭问题', `${total.open} 个`, `复审退回 ${total.returned} 次`],
  ];
  return cards.map(([label, value, note]) => `<div class="ae-card"><div class="ae-card-k">${label}</div><strong class="ae-card-v">${value}</strong><div class="ae-card-hint">${note}</div></div>`).join('');
}

function renderGroup(group, index) {
  return `<tr class="ae-row" data-ae-group="${index}">
    <th scope="row"><button class="link-btn ae-agent" type="button" aria-pressed="false">${esc(group.agent || '未分配')}</button></th>
    <td>${group.count}</td><td>${rate(group.done, group.count)}</td><td>${group.working} / ${group.blocked}</td>
    <td>${duration(group.elapsed / group.timed)}<small>样本 ${group.timed} 项</small></td>
    <td>${duration(median(group.times))}</td><td>${rate(group.passed, group.reviewed)}</td>
    <td>${group.open} / ${group.returned}</td></tr>`;
}

function taskDetail({ task, elapsed, updated, reviewed, passed, open, returned }) {
  const review = reviewed ? `${passed ? '首轮通过' : '首轮未通过'} · 未关闭 ${open} · 退回 ${returned} 次` : '未审阅';
  return `<article class="ae-task">
    <div class="ae-task-main">
      <div class="ae-task-title"><strong>${esc(task.title)}</strong>${task.reviewSource ? '（修复任务）' : ''}</div>
      <div class="ae-sub">${esc(STATUS_LABEL[task.status])} · ${esc(PRIORITY_LABEL[task.priority])}优先级 · ${review}</div>
      <div class="ae-sub">${esc(task.worktreePath || task.projectPath || '未指定工程')} · 更新 ${esc(formatLocalTimestamp(updated) || '—')}</div>
      ${task.status === 'done' ? `<div class="ae-sub">完成耗时 ${duration(elapsed)}</div>` : ''}
      ${task.sessionId ? `<div class="ae-sub">关联会话 ${esc(task.sessionId)}</div>` : ''}
    </div>
    <button class="link-btn" type="button" data-ae-open="${esc(task.id)}">打开任务</button></article>`;
}

export function openAgentEffectiveness(ctx, returnView) {
  ctx.openModal({
    html: `${ctx.modalHeader('Agent 效能统计', '按看板记录的 Agent 分组。完成由用户确认，不根据终端状态推断。')}
      <div class="modal-body ae-body">
        <div class="form-error" id="ae-error" role="alert" hidden></div>
        <div class="sh-controls ae-controls">
          <label class="ae-label">统计范围<select class="text-input" id="ae-scope"><option value="project">当前工程</option><option value="all">全部工程</option></select></label>
          <label class="ae-label">最近更新<select class="text-input" id="ae-period"><option value="today">今天</option><option value="7">近 7 天</option><option value="30" selected>近 30 天</option><option value="month">本月</option><option value="all">全部时间</option></select></label>
          <label class="settings-check ae-check"><input type="checkbox" id="ae-unassigned" checked>包含未分配任务</label>
          <span class="foot-spacer"></span><button class="btn" type="button" id="ae-refresh">刷新</button>
        </div>
        <div class="ae-def" id="ae-def"></div>
        <div class="ae-summary" id="ae-summary" aria-live="polite"></div>
        <div class="su-scroll ae-table-wrap" tabindex="0" role="region" aria-label="Agent 效能表">
          <table class="ae-table"><thead><tr>
            <th scope="col">Agent</th><th scope="col">任务数</th><th scope="col">完成率</th><th scope="col">进行中 / 受阻</th>
            <th scope="col">平均耗时</th><th scope="col">中位耗时</th><th scope="col">首轮通过率</th><th scope="col">未关闭 / 退回</th>
          </tr></thead><tbody id="ae-tbody"></tbody></table>
        </div>
        <p class="window-hint ae-footnote">按本地更新日期筛选，包含关联修复任务。仅已完成且有开始、完成时间的任务计入耗时（含等待）；首轮通过率只统计已审阅任务。退回按问题复审次数计，不代表 Agent 自身错误率。</p>
        <div class="form-label" id="ae-detail-hint" role="status"></div>
        <div class="ae-detail" id="ae-detail" hidden></div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button><span class="foot-spacer"></span>
        <button class="btn" type="button" id="ae-usage" title="会话用量不按任务归因">当前工程用量…</button></div>`,
    onMount(modal) {
      const $ = (id) => modal.querySelector(`#ae-${id}`);
      const tbody = $('tbody');
      const detail = $('detail');
      const refresh = $('refresh');
      let tasks;
      let groups;
      let selected = returnView?.agent ?? null;
      let selectedRow;
      if (returnView) {
        $('scope').value = returnView.scope;
        $('period').value = returnView.period;
        $('unassigned').checked = returnView.includeUnassigned;
      }

      function select(row) {
        selectedRow?.classList.remove('is-selected');
        selectedRow?.querySelector('button').setAttribute('aria-pressed', 'false');
        selectedRow = row;
        const group = row && groups[row.dataset.aeGroup];
        detail.hidden = !group;
        detail.scrollTop = 0;
        if (!group) {
          selected = null;
          $('detail-hint').textContent = groups.length ? '选择 Agent 查看任务明细' : '';
          detail.replaceChildren();
          return;
        }
        selected = group.agent;
        row.classList.add('is-selected');
        row.querySelector('button').setAttribute('aria-pressed', 'true');
        $('detail-hint').textContent = `${group.agent || '未分配'} · ${group.count} 项任务`;
        group.rows.sort((a, b) => {
          const aValid = Number.isFinite(a.updated);
          const bValid = Number.isFinite(b.updated);
          if (aValid && bValid) return b.updated - a.updated;
          if (aValid) return -1;
          if (bValid) return 1;
          return 0;
        });
        detail.innerHTML = group.rows.map(taskDetail).join('');
      }

      function render() {
        if (!tasks) return;
        const projectOnly = $('scope').value === 'project';
        const { list, total, missingDate } = summarize(tasks, ctx, projectOnly, $('period').value, $('unassigned').checked);
        groups = list;
        $('def').textContent = `${projectOnly ? ctx.projectPath : '全部工程'} · ${total.count} 项任务${missingDate ? ` · 排除 ${missingDate} 项更新日期缺失的任务` : ''}`;
        $('summary').innerHTML = summaryCards(total);
        tbody.innerHTML = list.map(renderGroup).join('') || '<tr><td colspan="8" class="ae-empty">当前筛选下没有任务。请切换范围或时间。</td></tr>';
        select(tbody.rows[list.findIndex((group) => group.agent === selected)]);
      }

      async function load() {
        if (refresh.disabled) return;
        refresh.disabled = true;
        refresh.textContent = '读取中…';
        $('error').hidden = true;
        try {
          const next = await ctx.apiFetch('/api/tasks');
          if (!modal.isConnected) return;
          const returning = returnView && !tasks;
          tasks = next.tasks;
          render();
          if (returning) {
            const button = detail.querySelector(`[data-ae-open="${CSS.escape(returnView.taskId)}"]`);
            // Let the modal's initial focus run before restoring the task button.
            if (button) setTimeout(() => button.focus(), 0);
            else $('detail-hint').textContent = `原任务已不在当前筛选结果中。${$('detail-hint').textContent}`;
          }
        } catch (error) {
          $('error').hidden = false;
          $('error').textContent = `${error.message}${tasks ? '（仍显示上次读取的数据）' : ''}`;
        } finally {
          refresh.disabled = false;
          refresh.textContent = '刷新';
        }
      }
      for (const id of ['scope', 'period', 'unassigned']) $(id).onchange = render;
      refresh.onclick = load;
      $('usage').onclick = () => {
        if (ctx.isCurrentProject()) ctx.openUsage();
        else ctx.showToast({ title: '工程已切换，请重新打开效能统计' });
      };
      tbody.onclick = (event) => {
        const row = event.target.closest('[data-ae-group]');
        if (row) select(row);
      };
      detail.onclick = (event) => {
        const button = event.target.closest('[data-ae-open]');
        if (!button) return;
        const taskId = button.dataset.aeOpen;
        ctx.openTasks({
          detailId: taskId,
          effectiveness: {
            taskId, agent: selected, scope: $('scope').value,
            period: $('period').value, includeUnassigned: $('unassigned').checked,
          },
        });
      };
      load();
    },
  });
}
