import { esc, formatLocalTimestamp } from './format-utils.js';
import { paneState, STATUS_LABEL, taskPane } from './task-board.js';
import { formatCommandDuration } from './terminal-command-marks.js';

function signal(task, pane, online) {
  if (task.status === 'done') return { tone: 'done', label: '看板已完成' };
  if (!task.paneId) return { tone: 'missing', label: '未关联窗格' };
  if (!online) return { tone: 'unknown', label: '实时连接已断开' };
  const state = paneState(pane);
  if (pane?.inputLocked) state.label += ' · 输入已锁定';
  return state;
}

function duration(task, now) {
  const start = Date.parse(task.dispatch?.at || task.startedAt);
  const end = task.status === 'done' ? Date.parse(task.finishedAt) : now;
  return formatCommandDuration(Math.floor((end - start) / 1000) * 1000);
}

export function openTaskMonitor(ctx, view = {}) {
  let timer;
  const controller = new AbortController();
  ctx.openModal({
    html: `${ctx.modalHeader('调度执行监控', '窗格信号不等于验收结果。耗时从本次调度或任务开工起算，包含等待时间。')}
      <div class="modal-body tm-body">
        <div class="form-error" id="tm-error" role="alert" hidden></div>
        <div class="tm-controls">
          <select class="text-input" id="tm-scope" aria-label="监控范围"></select>
          <select class="text-input" id="tm-filter" aria-label="执行状态">
            <option value="all">全部状态</option><option value="attention">需处理</option>
            <option value="waiting">等待输入</option><option value="running">运行中</option>
            <option value="idle">空闲 / 待核对</option><option value="done">看板已完成</option>
          </select>
          <input class="text-input" id="tm-search" type="search" aria-label="筛选任务" placeholder="任务、Agent、窗格或目录" />
          <button type="button" class="btn" id="tm-refresh">刷新</button>
        </div>
        <div id="tm-summary" role="status">正在读取任务…</div>
        <div id="tm-list"></div>
      </div>
      <div class="modal-foot"><button type="button" class="btn btn-ghost" data-modal-close>关闭</button>
        <span class="foot-spacer"></span><span class="window-hint" id="tm-sync"></span>
        <button type="button" class="btn" id="tm-dispatch">任务调度…</button></div>`,
    onClose() {
      clearInterval(timer);
      controller.abort();
    },
    onMount(modal, close) {
      const $ = (id) => modal.querySelector(`#tm-${id}`);
      const scope = $('scope');
      const filter = $('filter');
      const search = $('search');
      const list = $('list');
      const refresh = $('refresh');
      const error = $('error');
      filter.value = view.filter || 'all';
      search.value = view.search || '';
      let revision;
      let tasks = [];
      let panes = new Map();
      let online;
      let nextLoad = 0;
      let stale = false;

      function updateScopes() {
        const selected = scope.value || view.scope || 'active';
        const batches = new Map();
        for (const { dispatch } of tasks) if (dispatch) batches.set(dispatch.batchId, dispatch.at);
        const options = [...batches].sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]));
        scope.innerHTML = '<option value="active">全部工程 · 在办</option><option value="project">当前工程 · 在办</option>' +
          options.map(([id, at]) => `<option value="${esc(id)}">批次 ${esc(formatLocalTimestamp(Date.parse(at)))} · ${esc(id.slice(0, 6))}</option>`).join('');
        if (selected !== 'active' && selected !== 'project' && !batches.has(selected)) {
          scope.insertAdjacentHTML('beforeend', `<option value="${esc(selected)}">原批次已无关联任务</option>`);
        }
        scope.value = selected;
      }

      function render() {
        if (revision === undefined) return;
        const now = Date.now();
        const query = search.value.trim().toLowerCase();
        const focus = list.contains(document.activeElement) ? document.activeElement : null;
        const selected = scope.value;
        const rows = [];
        let total = 0, attention = 0, completed = 0;
        for (const [index, task] of tasks.entries()) {
          if (selected === 'active' || selected === 'project') {
            if (task.status === 'done') continue;
            if (selected === 'project' && !ctx.sameProject(task.projectPath) && !ctx.sameProject(task.worktreePath)) continue;
          } else if (task.dispatch?.batchId !== selected) continue;
          const done = task.status === 'done';
          const pane = online && !done ? taskPane(task, panes.get(task.paneId), ctx) : null;
          const { tone, label } = signal(task, pane, online);
          const needsAction = !done && (task.status === 'blocked' || pane?.inputLocked || !['running', 'idle'].includes(tone));
          total++;
          if (done) completed++;
          if (needsAction) attention++;
          if (filter.value === 'attention' ? !needsAction : filter.value !== 'all' && tone !== filter.value) continue;
          if (query && ![task.title, task.agentId, task.paneId, task.projectPath, task.worktreePath, pane?.title].some((s) => s?.toLowerCase().includes(query))) continue;
          const progress = pane?.statusSource === 'program-status' && pane.running ? pane.programStatus?.progress : null;
          const message = pane?.running && pane.statusMessage;
          rows.push(`<article class="tm-row" data-tone="${tone}">
            <div class="tm-heading"><strong>${esc(task.title)}</strong><span>${esc(STATUS_LABEL[task.status])}</span>
              <span data-time="${index}">${duration(task, now)}</span></div>
            <div class="tm-meta">${esc(task.agentId || '未分配')} · ${esc(task.paneId || '无窗格')} · ${esc(task.worktreePath || task.projectPath || '未指定工程')}</div>
            <div class="tm-line"><b>${esc(label)}</b>${Number.isInteger(progress) ? `<progress max="100" value="${progress}" aria-label="程序上报进度"></progress>${progress}%` : ''}</div>
            ${message ? `<div class="tm-message">${esc(message)}</div>` : ''}
            <div class="tm-line">
              <button type="button" class="btn btn-mini" data-task-open="${esc(task.id)}">打开任务</button>
              ${pane && !stale ? `<button type="button" class="btn btn-mini" data-task-jump="${esc(task.id)}">跳转窗格</button>` : ''}
            </div></article>`);
        }
        const summary = `共 ${total} 项 · 需处理 ${attention} · 看板已完成 ${completed} · 当前显示 ${rows.length}`;
        if ($('summary').textContent !== summary) $('summary').textContent = summary;
        list.innerHTML = rows.join('') || '<div class="project-empty">没有匹配的任务，请切换监控范围或筛选条件。</div>';
        if (focus) {
          const attr = focus.hasAttribute('data-task-jump') ? 'data-task-jump' : 'data-task-open';
          const id = CSS.escape(focus.getAttribute(attr));
          (list.querySelector(`[${attr}="${id}"]`) || list.querySelector(`[data-task-open="${id}"]`) || filter).focus({ preventScroll: true });
        }
      }

      function sample(force = false) {
        const current = ctx.getPanes();
        const connected = ctx.isConnected();
        if (force || connected !== online || current.length !== panes.size || current.some((p) => panes.get(p.id) !== p)) {
          panes = new Map(current.map((p) => [p.id, p]));
          online = connected;
          render();
        } else {
          const now = Date.now();
          for (const el of list.querySelectorAll('[data-time]')) {
            const value = duration(tasks[el.dataset.time], now);
            if (el.textContent !== value) el.textContent = value;
          }
        }
      }

      async function load(force = false) {
        if (refresh.disabled) return;
        refresh.disabled = true;
        try {
          const query = force || revision === undefined ? '' : `?revision=${revision}`;
          const result = await ctx.apiFetch(`/api/tasks/monitor${query}`, { signal: controller.signal, timeoutMs: 10000 });
          if (!modal.isConnected) return;
          const redraw = stale || Boolean(result.tasks);
          stale = false;
          error.hidden = true;
          if (result.tasks) {
            tasks = result.tasks;
            revision = result.revision;
            updateScopes();
          }
          sample(redraw);
          $('sync').textContent = `看板同步于 ${formatLocalTimestamp(Date.now())}`;
        } catch (err) {
          if (!modal.isConnected) return;
          stale = true;
          error.hidden = false;
          error.textContent = `看板同步失败：${err.message}${revision === undefined ? '' : '。仍显示上次数据，已暂停窗格跳转。'}`;
          if (revision === undefined) $('summary').textContent = '未读取到任务，请刷新重试。';
          render();
        } finally {
          nextLoad = Date.now() + 10000;
          refresh.disabled = false;
        }
      }

      list.onclick = (event) => {
        const button = event.target.closest('button');
        if (!button) return;
        const { taskOpen, taskJump } = button.dataset;
        if (taskOpen) {
          ctx.openTasks({ detailId: taskOpen, monitor: { scope: scope.value, filter: filter.value, search: search.value } });
          return;
        }
        const task = tasks.find((item) => item.id === taskJump);
        const pane = task && ctx.getPanes().find((item) => item.id === task.paneId);
        if (stale || !ctx.isConnected() || !pane || !taskPane(task, pane, ctx) || panes.get(pane.id)?.restarts !== pane.restarts) {
          sample(true);
          ctx.showToast({ title: '窗格状态已变化，请重新核对任务' });
          return;
        }
        if (close({ restoreFocus: false })) ctx.focusPane(pane.id);
      };
      $('dispatch').onclick = ctx.openDispatch;
      refresh.onclick = () => load(true);
      scope.onchange = filter.onchange = search.oninput = render;
      function tick() {
        if (document.hidden || !modal.isConnected) return;
        sample();
        if (Date.now() >= nextLoad) load();
      }
      document.addEventListener('visibilitychange', tick, { signal: controller.signal });
      timer = setInterval(tick, 2000);
      load();
    },
  });
}
