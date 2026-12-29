import { esc } from './format-utils.js';
import { STATUS_LABEL, PRIORITIES, PRIORITY_LABEL } from './task-board.js';
import { t } from './features/locale.js';

const typeOrder = ['blocked', 'in_progress', 'todo', 'done'];
const priorityOrder = PRIORITIES.map((item) => item.id);

function rankTasks(a, b) {
  return typeOrder.indexOf(a.status) - typeOrder.indexOf(b.status) ||
    priorityOrder.indexOf(a.priority) - priorityOrder.indexOf(b.priority) ||
    String(b.updatedAt || '').localeCompare(a.updatedAt || '');
}

// Focus is a daily list of task IDs, never a second copy of task state.
function mountFocus(root, options, dashboard) {
  const section = root.querySelector('[data-focus-list]').closest('section');
  const list = section.querySelector('[data-focus-list]');
  const toggle = section.querySelector('[data-focus-toggle]');
  const picker = section.querySelector('[data-focus-picker]');
  const search = picker.querySelector('input');
  const choices = picker.querySelector('[data-choices]');
  let board;
  let ids;
  let busy;

  function taskLabel(task) {
    const path = task.worktreePath || task.projectPath;
    return `<strong data-no-i18n title="${esc(task.title)}">${esc(task.title)}</strong>
      ${path ? `<span data-no-i18n title="${esc(path)}">${esc(options.projectNameOf(path))}</span>` : ''}`;
  }
  function renderChoices() {
    if (picker.hidden) return;
    const query = search.value.trim().toLowerCase();
    const found = [];
    for (const task of board) {
      if (task.status === 'done' || ids.includes(task.id)) continue;
      if (query && ![task.title, task.projectPath, task.worktreePath].some((value) => value?.toLowerCase().includes(query))) continue;
      found.push(`<button type="button" class="wb-line wb-choice" data-focus-add="${esc(task.id)}" ${busy ? 'disabled' : ''}>${taskLabel(task)}</button>`);
      if (found.length === 6) break;
    }
    choices.innerHTML = found.join('') || '<p class="wb-quiet">没有匹配的未完成任务</p>';
  }
  function render() {
    if (!board || !ids) return;
    section.querySelector('b').textContent = ids.length + ' / 3';
    toggle.disabled = busy || ids.length === 3;
    if (ids.length === 3) picker.hidden = true;
    toggle.setAttribute('aria-expanded', String(!picker.hidden));
    list.innerHTML = ids.map((id) => {
      const task = board.find((item) => item.id === id);
      return `<div class="wb-focus-item">
        ${task ? `<button type="button" class="wb-line wb-choice" data-task="${esc(id)}" data-state="${esc(task.status)}">
          <span class="wb-state">${esc(STATUS_LABEL[task.status])}</span>${taskLabel(task)}</button>` : '<span class="wb-quiet">任务已删除</span>'}
        <button type="button" class="link-btn" data-focus-remove="${esc(id)}" ${busy ? 'disabled' : ''}>移除</button>
      </div>`;
    }).join('') || '<p class="wb-quiet">从所有工程选出今天最重要的三件事。</p>';
    renderChoices();
  }
  toggle.onclick = () => {
    picker.hidden = !picker.hidden;
    toggle.setAttribute('aria-expanded', String(!picker.hidden));
    if (!picker.hidden) {
      search.value = '';
      renderChoices();
      search.focus();
    }
  };
  search.oninput = renderChoices;
  section.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const { focusAdd, focusRemove } = button.dataset;
    if (focusAdd || focusRemove) dashboard.onFocusChange(focusAdd || focusRemove, Boolean(focusAdd));
  };
  dashboard.setFocus = (prefs, writing) => {
    if (ids === prefs?.focus && busy === writing) return;
    ids = prefs?.focus;
    busy = writing;
    render();
  };
  return (tasks) => { board = tasks; render(); };
}

function mountTasks(root, ctx, signal, dashboard, updateFocus) {
  const form = root.querySelector('form');
  const title = form.elements.title;
  const add = form.querySelector('button');
  const refresh = root.querySelector('[data-refresh]');
  const message = root.querySelector('[data-task-message]');
  const filters = root.querySelector('[data-statuses]');
  const list = root.querySelector('[data-task-list]');
  let revision;
  let tasks = [];
  let filter = 'open';
  let saving = false;

  function render() {
    const counts = { open: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 };
    const shown = [];
    for (const task of tasks) {
      counts[task.status]++;
      if (task.status !== 'done') counts.open++;
      if (shown.length < 6 && (filter === 'open' ? task.status !== 'done' : task.status === filter)) shown.push(task);
    }
    for (const button of filters.children) {
      const key = button.dataset.status;
      button.setAttribute('aria-pressed', String(filter === key));
      button.querySelector('b').textContent = counts[key];
    }
    list.innerHTML = shown.map((task) => `
      <button class="wb-line wb-task" type="button" data-task="${esc(task.id)}" data-state="${esc(task.status)}">
        <span class="wb-state">${esc(STATUS_LABEL[task.status])}</span>
        <strong data-no-i18n title="${esc(task.title)}">${esc(task.title)}</strong>
        <span class="wb-priority" data-priority="${esc(task.priority)}">${esc(PRIORITY_LABEL[task.priority])}</span>
      </button>`).join('') || `<p class="wb-quiet">${tasks.length ? '此状态下没有任务' : '还没有工程任务，写下第一件要做的事。'}</p>`;
    if (counts[filter] > shown.length) list.insertAdjacentHTML('beforeend',
      '<button class="link-btn" type="button" data-home-tool="tasks">更多任务请查看任务看板</button>');
  }

  function accept(board) {
    revision = board.revision;
    updateFocus(board.tasks);
    tasks = board.tasks.filter((task) => ctx.sameProject(task.projectPath) ||
      (task.worktreePath && ctx.sameProject(task.worktreePath))).sort(rankTasks);
    filters.hidden = false;
    render();
  }

  function syncForm() {
    add.disabled = saving || refresh.disabled || revision === undefined || !title.value.trim();
    title.readOnly = saving;
  }

  async function load(conflict = false) {
    refresh.disabled = true;
    syncForm();
    message.textContent = '加载中…';
    try {
      const board = await ctx.apiFetch('/api/tasks', { signal, timeoutMs: 12000 });
      if (signal.aborted) return;
      accept(board);
      message.textContent = conflict ? '看板已更新，待办未提交。请核对后再添加。' : '';
    } catch (error) {
      revision = undefined;
      message.textContent = error.message;
    } finally {
      refresh.disabled = false;
      syncForm();
    }
  }

  refresh.onclick = () => {
    dashboard.onRefresh();
    void load();
  };
  filters.onclick = (event) => {
    const button = event.target.closest('[data-status]');
    if (!button) return;
    filter = button.dataset.status;
    render();
  };
  title.oninput = syncForm;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (add.disabled || !title.value.trim()) return;
    if (!ctx.isCurrentProject()) {
      message.textContent = '工程已切换，请重新打开。';
      return;
    }
    saving = true;
    refresh.disabled = true;
    syncForm();
    message.textContent = '正在保存…';
    try {
      const board = await ctx.apiFetch('/api/tasks', {
        method: 'POST', body: { revision, projectPath: ctx.projectPath, title: title.value.trim(), status: 'todo' },
      });
      if (signal.aborted) return;
      filter = 'todo';
      accept(board);
      title.value = '';
      message.textContent = '已加入任务看板';
      if (!root.hidden) title.focus();
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'TASK_REVISION') await load(true);
      else message.textContent = error.message;
    } finally {
      saving = false;
      refresh.disabled = false;
      syncForm();
    }
  };
  void load();
  return { saving: () => saving, dirty: () => Boolean(title.value.trim()) };
}

function mountNote(root, ctx, signal) {
  const note = root.querySelector('textarea');
  const status = root.querySelector('[data-note-status]');
  const reload = root.querySelector('[data-note-load]');
  const save = root.querySelector('[data-note-save]');
  const path = ctx.projectPath;
  let previous = '';
  let saving = false;
  const dirty = () => previous !== note.value;
  const sync = () => { save.disabled = note.disabled || saving || !dirty(); };
  async function load() {
    if (dirty() && !window.confirm(t('重新载入会替换未保存的便笺，继续吗？'))) return;
    reload.disabled = note.disabled = true;
    sync();
    status.textContent = '加载中…';
    try {
      const data = await ctx.apiFetch('/api/workbench/note?path=' + encodeURIComponent(path), { signal, timeoutMs: 12000 });
      if (signal.aborted) return;
      note.value = data.text;
      previous = note.value;
      status.textContent = '仅保存在本机';
    } catch (error) {
      status.textContent = error.message;
      if (!dirty()) return;
    } finally {
      reload.disabled = false;
    }
    note.disabled = false;
    sync();
  }
  reload.onclick = load;
  note.oninput = () => {
    sync();
    status.textContent = dirty() ? '尚未保存' : '仅保存在本机';
  };
  note.onkeydown = (event) => {
    if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      event.stopPropagation();
      save.click();
    }
  };
  save.onclick = async () => {
    saving = reload.disabled = true;
    sync();
    status.textContent = '正在保存…';
    try {
      const data = await ctx.apiFetch('/api/workbench/note', { method: 'PUT', body: { path, previous, text: note.value } });
      previous = data.text;
      status.textContent = dirty() ? '尚未保存' : '已保存到本机';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      saving = reload.disabled = false;
      sync();
    }
  };
  void load();
  return { dirty, saving: () => saving };
}

function mountPlaces(root, ctx, options, close, signal, dashboard) {
  const count = root.querySelector('[data-attention]');
  const panes = root.querySelector('[data-panes]');
  const recent = root.querySelector('[data-projects]');
  const paths = [];
  for (const path of options.recentProjects) {
    if (!ctx.sameProject(path) && !paths.some((other) => ctx.samePath(path, other))) paths.push(path);
    if (paths.length === 3) break;
  }
  recent.hidden = paths.length === 0;
  recent.innerHTML = paths.map((path, i) => `<button class="wb-line wb-project" type="button" data-project="${i}" data-no-i18n title="${esc(path)}">
    <strong>${esc(options.projectNameOf(path))}</strong><span>${esc(path)}</span></button>`).join('');
  recent.onclick = (event) => {
    const button = event.target.closest('[data-project]');
    if (button && close({ restoreFocus: false })) ctx.openProject(paths[button.dataset.project]);
  };
  let last = '';
  let day = new Date().toDateString();
  function refresh() {
    if (root.hidden || document.hidden) return;
    const today = new Date().toDateString();
    if (today !== day) {
      day = today;
      dashboard.onRefresh();
      dashboard.showDate();
    }
    const pending = options.getAttentionCount();
    if (count.textContent !== String(pending)) {
      count.textContent = String(pending);
      count.classList.toggle('wb-badge', pending > 0);
    }
    const html = ctx.getProjectPanes().map((pane) => `<button class="wb-line" type="button" data-pane="${esc(pane.id)}" data-created="${esc(pane.createdAt)}">
      <strong data-no-i18n>${esc(pane.title || pane.agent?.name || pane.id)}</strong>
      <span>${pane.running ? '运行中' : '已退出'}</span></button>`).join('') || '<p class="wb-quiet">当前工程暂无窗格</p>';
    if (last !== html) {
      panes.innerHTML = html;
      last = html;
    }
  }
  panes.onclick = (event) => {
    const button = event.target.closest('[data-pane]');
    if (!button) return;
    const match = ctx.getProjectPanes().find((p) => p.id === button.dataset.pane && String(p.createdAt ?? '') === button.dataset.created);
    if (!match || !ctx.isCurrentProject()) return refresh();
    if (close({ restoreFocus: false })) ctx.focusPane(match.id);
  };
  refresh();
  const timer = setInterval(refresh, 3000);
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
}

// Keep the home DOM mounted while searching so filtering never destroys a draft.
export function mountWorkbenchHome(root, ctx, options, close, openTool, signal) {
  root.innerHTML = `
    <div class="wb-banner">
      <div class="wb-current" data-no-i18n><strong>${esc(options.projectNameOf(ctx.projectPath))}</strong>
        <span title="${esc(ctx.projectPath)}">${esc(ctx.projectPath)}</span></div>
      <button class="btn btn-mini" type="button" data-switch>切换工程…</button>
      <button class="btn btn-mini" type="button" data-home-tool="attention">待处理中心 <b data-attention></b></button>
    </div>
    <div class="wb-columns">
      <div class="wb-column">
        <section class="wb-panel">
          <div class="wb-head"><h3>工程任务</h3><button class="link-btn" type="button" data-refresh>刷新</button>
            <button class="link-btn" type="button" data-home-tool="tasks">任务看板</button></div>
          <form class="wb-capture">
            <input class="text-input" type="text" name="title" maxlength="300" autocomplete="off" aria-label="新待办" placeholder="记下一件要做的事…" required />
            <button class="btn btn-primary" type="submit" disabled>添加待办</button>
          </form>
          <div class="wb-statuses" role="group" aria-label="按任务状态筛选" data-statuses hidden>${['open', 'todo', 'in_progress', 'blocked', 'done'].map((id) =>
            `<button type="button" data-status="${id}">${STATUS_LABEL[id] || '未完成'} <b></b></button>`).join('')}</div>
          <div class="wb-message" data-task-message role="status"></div>
          <div data-task-list></div>
        </section>
        <section class="wb-panel">
          <div class="wb-head"><h3>工程便笺</h3><button type="button" class="link-btn" data-note-load>重新载入</button></div>
          <textarea class="text-input" data-no-i18n rows="4" maxlength="10000" aria-label="${t('工程便笺')}" placeholder="${t('记下思路、链接或下次要继续的地方…')}" disabled></textarea>
          <div class="wb-note-foot"><span role="status" data-note-status></span><button class="btn btn-mini" type="button" data-note-save disabled>保存便笺</button></div>
        </section>
      </div>
      <div class="wb-column">
        <section class="wb-panel">
          <div class="wb-head"><h3>今日重点</h3><b class="wb-quiet">0 / 3</b>
            <button type="button" class="link-btn" data-focus-toggle aria-expanded="false" disabled>选择任务</button></div>
          <div data-focus-list></div>
          <div data-focus-picker hidden>
            <input class="text-input" type="search" aria-label="搜索所有工程的未完成任务" placeholder="搜索任务或工程…" />
            <div data-choices></div>
          </div>
        </section>
        <section class="wb-panel">
          <div class="wb-head"><h3>继续工作</h3><button type="button" class="link-btn" data-home-tool="session-history">会话历史与交接</button></div>
          <div data-panes></div>
          <div class="wb-projects" data-projects aria-label="最近工程"></div>
        </section>
        <section class="wb-panel">
          <div class="wb-head"><h3 data-quick-title>常用工具</h3><button type="button" class="link-btn" data-browse>全部工具</button></div>
          <div class="wb-shortcuts" data-quick-tools></div>
          <p class="wb-quiet">在工具列表点星号，固定到这里。</p>
        </section>
      </div>
    </div>`;
  root.querySelector('[data-switch]').onclick = () => { if (close({ restoreFocus: false })) options.pickProject(); };
  root.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (button?.dataset.homeTool) openTool(button.dataset.homeTool);
    else if (button?.dataset.task) ctx.openTasks({ detailId: button.dataset.task });
  });
  const dashboard = {};
  const updateFocus = mountFocus(root, options, dashboard);
  const tasks = mountTasks(root, ctx, signal, dashboard, updateFocus);
  const note = mountNote(root, ctx, signal);
  mountPlaces(root, ctx, options, close, signal, dashboard);
  dashboard.canLeave = () => {
    if (note.saving() || tasks.saving()) {
      ctx.showToast({ tone: 'info', title: t('保存中，请稍候') });
      return false;
    }
    return !(tasks.dirty() || note.dirty()) || window.confirm(t('待办或便笺尚未保存，确认放弃草稿？'));
  };
  return dashboard;
}
