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

const focusStatusOrder = ['in_progress', 'todo', 'blocked'];
function rankFocusTasks(a, b) {
  return focusStatusOrder.indexOf(a.status) - focusStatusOrder.indexOf(b.status) ||
    priorityOrder.indexOf(a.priority) - priorityOrder.indexOf(b.priority) ||
    String(b.updatedAt || '').localeCompare(a.updatedAt || '');
}

function focusVisible(target) {
  if (!target || typeof target.focus !== 'function') return;
  target.focus({ preventScroll: true });
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

function taskCheck(task, locked) {
  const done = task.status === 'done';
  const action = t(done ? '标记为未完成' : '标记为完成');
  return `<button type="button" class="wb-check" role="checkbox" data-complete="${esc(task.id)}" aria-checked="${done}" aria-label="${esc(action)} · ${esc(task.title)}" title="${esc(action)}" ${locked ? 'disabled' : ''}></button>`;
}

// Focus is a daily list of task IDs, never a second copy of task state.
function mountFocus(root, options, dashboard) {
  const section = root.querySelector('[data-focus-list]').closest('section');
  const list = section.querySelector('[data-focus-list]');
  const toggle = section.querySelector('[data-focus-toggle]');
  const picker = section.querySelector('[data-focus-picker]');
  const search = picker.querySelector('input');
  const choices = picker.querySelector('[data-choices]');
  const doneLabel = section.querySelector('[data-focus-done]');
  const doneList = section.querySelector('[data-focus-done-list]');
  const countLabel = section.querySelector('b');
  const previous = section.querySelector('[data-focus-previous]');
  let board;
  let ids;
  let previousIds = [];
  let busy;
  let taskBusy = false;
  let boardLocked = false;
  let pendingComplete = '';
  let ordered = [];
  let byId = new Map();
  let doneToday = 0;
  let doneDay = '';
  let doneOpen = false;
  let todayDone = [];
  let focusRequest = '';
  let deferredFocus = null;

  function collectDone(tasks, day) {
    return tasks
      .filter((task) => task.status === 'done' && task.finishedAt && new Date(task.finishedAt).toDateString() === day)
      .sort((a, b) => String(b.finishedAt || '').localeCompare(String(a.finishedAt || '')));
  }

  function taskLabel(task) {
    const path = task.worktreePath || task.projectPath;
    return `<strong data-no-i18n title="${esc(task.title)}">${esc(task.title)}</strong>
      ${path ? `<span data-no-i18n title="${esc(path)}">${esc(options.projectNameOf(path))}</span>` : ''}`;
  }
  function renderChoices() {
    if (picker.hidden) return;
    const query = search.value.trim().toLowerCase();
    const found = [];
    for (const task of ordered) {
      if (ids.includes(task.id)) continue;
      if (query) {
        const project = task.worktreePath || task.projectPath;
        const status = STATUS_LABEL[task.status] || '';
        const priority = PRIORITY_LABEL[task.priority] || '';
        const haystack = [
          task.title, task.projectPath, task.worktreePath, task.status, task.priority,
          project ? options.projectNameOf(project) : '', status, t(status), priority, t(priority),
        ];
        if (!haystack.some((value) => value?.toLowerCase().includes(query))) continue;
      }
      found.push(`<button type="button" class="wb-line wb-choice" data-focus-add="${esc(task.id)}" ${busy || taskBusy || boardLocked ? 'disabled' : ''}>${taskLabel(task)}</button>`);
      if (found.length === 6) break;
    }
    choices.innerHTML = found.join('') || '<p class="wb-quiet">没有匹配的未完成任务</p>';
  }
  function updateBoard(tasks) {
    board = tasks;
    doneDay = new Date().toDateString();
    todayDone = collectDone(tasks, doneDay);
    doneToday = todayDone.length;
    ordered = [];
    byId = new Map();
    for (const task of tasks) {
      byId.set(task.id, task);
      if (task.status !== 'done') ordered.push(task);
    }
    ordered.sort(rankFocusTasks);
    render();
  }
  function captureRenderedFocus() {
    const active = document.activeElement;
    if (!active || active === document.body) return null;
    const containers = [[list, 'list'], [doneList, 'done'], [previous, 'previous'], [choices, 'choices']];
    for (const [container, kind] of containers) {
      if (!container || !container.contains(active)) continue;
      for (const attr of ['complete', 'focusRemove', 'focusRestore', 'focusAdd', 'task']) {
        if (active.dataset && Object.prototype.hasOwnProperty.call(active.dataset, attr)) {
          return { container, kind, attr, value: active.dataset[attr], state: active.dataset.state || '' };
        }
      }
      if (active.hasAttribute?.('data-focus-clear-previous')) {
        return { container, kind, attr: 'focusClearPrevious', value: '', state: '' };
      }
      return { container, kind, attr: '', value: '', state: '' };
    }
    return null;
  }
  function findRenderedFocus(descriptor) {
    if (!descriptor?.container || !descriptor.attr) return null;
    const candidates = Array.from(descriptor.container.querySelectorAll('button, [tabindex]'));
    return candidates.find((element) => {
      if (descriptor.attr === 'focusClearPrevious') return element.hasAttribute('data-focus-clear-previous');
      if (!element.dataset || element.dataset[descriptor.attr] !== descriptor.value) return false;
      return !descriptor.state || element.dataset.state === descriptor.state;
    }) || null;
  }
  function render() {
    if (!board || !ids) return;
    const activeBefore = document.activeElement;
    const doneWasFocused = activeBefore === doneLabel;
    const toggleWasFocused = activeBefore === toggle;
    const capturedFocus = captureRenderedFocus();
    if (capturedFocus) deferredFocus = capturedFocus;
    else if (activeBefore && activeBefore !== document.body && activeBefore.isConnected) deferredFocus = null;
    const focusWasInPicker = picker.contains(document.activeElement);
    const today = new Date().toDateString();
    if (today !== doneDay) {
      doneDay = today;
      todayDone = collectDone(board, today);
      doneToday = todayDone.length;
    }
    const locked = busy || taskBusy || boardLocked;
    const focusOpen = ids.filter((id) => {
      const task = byId.get(id);
      return task && task.status !== 'done';
    }).length;
    const focusRows = ids.map((id) => ({ id, task: byId.get(id) }))
      .sort((a, b) => Number(a.task?.status === 'done') - Number(b.task?.status === 'done'));
    doneLabel.textContent = `${t('今日完成')} ${doneToday}`;
    doneLabel.disabled = doneToday === 0;
    if (!doneToday) doneOpen = false;
    doneLabel.setAttribute('aria-expanded', String(doneOpen));
    doneList.hidden = !doneOpen || !doneToday;
    doneList.innerHTML = doneList.hidden ? '' : todayDone.map((task) => `<div class="wb-focus-item wb-done-item">
        ${taskCheck(task, locked)}
        <button type="button" class="wb-line wb-choice" data-task="${esc(task.id)}" data-state="done">
          <span class="wb-state">${esc(STATUS_LABEL.done)}</span>${taskLabel(task)}
        </button>
      </div>`).join('');
    countLabel.textContent = focusOpen + ' / 3';
    toggle.disabled = locked || focusOpen >= 3;
    if (focusOpen >= 3) picker.hidden = true;
    toggle.setAttribute('aria-expanded', String(!picker.hidden));
    list.innerHTML = focusRows.map(({ id, task }) => `<div class="wb-focus-item">
        ${task ? taskCheck(task, locked) : ''}
        ${task ? `<button type="button" class="wb-line wb-choice" data-task="${esc(id)}" data-state="${esc(task.status)}">
          <span class="wb-state">${esc(STATUS_LABEL[task.status])}</span>${taskLabel(task)}</button>` : '<span class="wb-quiet">任务已删除</span>'}
        <button type="button" class="link-btn" data-focus-remove="${esc(id)}" aria-label="${esc(task ? `${t('移除')} · ${task.title}` : t('移除'))}" ${locked ? 'disabled' : ''}>${esc(t('移除'))}</button>
      </div>`).join('') || `<p class="wb-quiet">${t('从所有工程选出今天最重要的三件事。')}</p>`;
    const previousTasks = previousIds
      .map((id) => byId.get(id))
      .filter((task) => task && task.status !== 'done' && !ids.includes(task.id));
    previous.hidden = !previousTasks.length;
    previous.innerHTML = previous.hidden ? '' : `<div class="wb-focus-previous-head">
        <span class="wb-quiet">${t('上次未完成重点')}</span>
        <button type="button" class="link-btn" data-focus-clear-previous aria-label="${esc(t('忽略上次未完成重点'))}" ${locked ? 'disabled' : ''}>${t('忽略')}</button>
      </div>` + (focusOpen >= 3 ? '' : previousTasks.map((task) => `<button type="button" class="wb-line wb-choice wb-previous-item" data-focus-restore="${esc(task.id)}" title="${esc(t('加入今日重点'))}" aria-label="${esc(t('加入今日重点'))} · ${esc(task.title)}" ${locked ? 'disabled' : ''}>${taskLabel(task)}</button>`).join(''));
    if (pendingComplete) {
      const target = Array.from(section.querySelectorAll('[data-complete]')).find((button) => button.dataset.complete === pendingComplete);
      if (target && !target.disabled) {
        focusVisible(target);
        pendingComplete = '';
      } else if (!target && !locked) {
        pendingComplete = '';
        const fallback = !doneLabel.disabled ? doneLabel : (!toggle.disabled ? toggle : (list.querySelector('[data-task]:not(:disabled)') || previous.querySelector('button:not(:disabled)')));
        focusVisible(fallback);
      }
    }
    renderChoices();
    if (focusRequest && !locked) {
      const request = focusRequest;
      focusRequest = '';
      let target = null;
      if (request === 'picker' && !picker.hidden) target = search;
      else if (request === 'previous') {
        target = previous.querySelector('[data-focus-restore]:not(:disabled)');
      }
      if (!target) target = list.querySelector('[data-focus-remove]:not(:disabled)') || list.querySelector('[data-task]:not(:disabled)');
      if (!target && !toggle.disabled) target = toggle;
      focusVisible(target);
    } else if (picker.hidden && focusWasInPicker && !locked) {
      const fallback = list.querySelector('[data-focus-remove]:not(:disabled)') || (!toggle.disabled ? toggle : null);
      focusVisible(fallback);
    }
    if (!locked && deferredFocus) {
      const active = document.activeElement;
      const focusPlaced = active && active !== document.body && active.isConnected && section.contains(active);
      if (!focusPlaced) {
        const restored = findRenderedFocus(deferredFocus);
        if (restored && !restored.disabled && restored.getClientRects().length) {
          focusVisible(restored);
        } else if (deferredFocus.kind === 'choices' && !picker.hidden) {
          focusVisible(search);
        } else {
          focusVisible(list.querySelector('[data-focus-remove]:not(:disabled)') || list.querySelector('[data-task]:not(:disabled)') || (!toggle.disabled ? toggle : null));
        }
      }
      deferredFocus = null;
    }
    if ((doneWasFocused && doneLabel.disabled) || (toggleWasFocused && toggle.disabled)) {
      if (!locked) {
        focusVisible(list.querySelector('[data-focus-remove]:not(:disabled)') || list.querySelector('[data-task]:not(:disabled)') || (!toggle.disabled ? toggle : null) || previous.querySelector('button:not(:disabled)'));
      } else {
        focusRequest = 'list';
      }
    }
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
  search.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      const first = choices.querySelector('[data-focus-add]:not(:disabled)');
      if (!first) return;
      event.preventDefault();
      first.click();
      return;
    }
    if (event.key !== 'ArrowDown') return;
    const first = choices.querySelector('[data-focus-add]:not(:disabled)');
    if (!first) return;
    event.preventDefault();
    first.focus();
  };
  choices.addEventListener('keydown', (event) => {
    if (event.isComposing || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(choices.querySelectorAll('[data-focus-add]:not(:disabled)'));
    const index = buttons.indexOf(event.target.closest('[data-focus-add]'));
    if (index < 0) return;
    let next = index;
    if (event.key === 'ArrowDown') next = Math.min(buttons.length - 1, index + 1);
    else if (event.key === 'ArrowUp') next = index === 0 ? -1 : index - 1;
    else if (event.key === 'Home') next = 0;
    else next = buttons.length - 1;
    event.preventDefault();
    if (next === -1) search.focus();
    else buttons[next]?.focus();
  });
  section.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const { complete, focusAdd, focusRemove, focusRestore } = button.dataset;
    if (complete) {
      pendingComplete = complete;
      void dashboard.onComplete?.(complete);
      return;
    }
    if (button.hasAttribute('data-focus-done')) {
      if (!doneToday) return;
      doneOpen = !doneOpen;
      render();
      return;
    }
    if (button.hasAttribute('data-focus-clear-previous')) {
      focusRequest = 'previous';
      void dashboard.onClearPrevious?.();
      return;
    }
    if (focusRestore) {
      focusRequest = 'previous';
      dashboard.onFocusChange?.(focusRestore, true);
      return;
    }
    if (focusAdd) {
      focusRequest = 'picker';
      dashboard.onFocusChange?.(focusAdd, true);
    } else if (focusRemove) {
      focusRequest = 'list';
      dashboard.onFocusChange?.(focusRemove, false);
    }
  };
  dashboard.requestFocus = (target = 'list') => {
    focusRequest = target;
  };
  dashboard.setFocus = (prefs, writing) => {
    const nextPrevious = Array.isArray(prefs?.previousFocus) ? prefs.previousFocus : [];
    if (ids === prefs?.focus && previousIds === nextPrevious && busy === writing) return;
    ids = prefs?.focus;
    previousIds = nextPrevious;
    busy = writing;
    render();
  };
  dashboard.setTaskBusy = (value) => {
    if (taskBusy === value) return;
    taskBusy = value;
    render();
  };
  dashboard.setBoardLocked = (value) => {
    if (boardLocked === value) return;
    boardLocked = value;
    render();
  };
  return updateBoard;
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
  let allTasks = [];
  let tasks = [];
  let filter = 'open';
  let saving = false;
  let mutating = false;
  let loading = false;
  let loadSeq = 0;
  let pendingComplete = '';

  function render() {
    const locked = mutating || loading || revision === undefined;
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
      <div class="wb-task-row">
        ${taskCheck(task, locked)}
        <button class="wb-line wb-task" type="button" data-task="${esc(task.id)}" data-state="${esc(task.status)}">
          <span class="wb-state">${esc(STATUS_LABEL[task.status])}</span>
          <strong data-no-i18n title="${esc(task.title)}">${esc(task.title)}</strong>
          <span class="wb-priority" data-priority="${esc(task.priority)}">${esc(PRIORITY_LABEL[task.priority])}</span>
        </button>
      </div>`).join('') || `<p class="wb-quiet">${tasks.length ? '此状态下没有任务' : '还没有工程任务，写下第一件要做的事。'}</p>`;
    if (counts[filter] > shown.length) list.insertAdjacentHTML('beforeend',
      '<button class="link-btn" type="button" data-home-tool="tasks">更多任务请查看任务看板</button>');
    if (pendingComplete) {
      const target = Array.from(list.querySelectorAll('[data-complete]')).find((button) => button.dataset.complete === pendingComplete);
      if (target && !target.disabled) {
        focusVisible(target);
        pendingComplete = '';
      } else if (!target && !locked) {
        pendingComplete = '';
        if (!signal.aborted) focusVisible(filters.querySelector(`[data-status="${filter}"]`));
      }
    }
  }

  function accept(board) {
    revision = board.revision;
    allTasks = board.tasks;
    updateFocus(allTasks);
    tasks = allTasks.filter((task) => ctx.sameProject(task.projectPath) ||
      (task.worktreePath && ctx.sameProject(task.worktreePath))).sort(rankTasks);
    filters.hidden = false;
    render();
  }

  function syncForm() {
    add.disabled = saving || mutating || loading || refresh.disabled || revision === undefined || !title.value.trim();
    title.readOnly = saving || mutating;
  }

  async function load(messageText = '') {
    const seq = ++loadSeq;
    loading = true;
    refresh.disabled = true;
    syncForm();
    render();
    dashboard.setBoardLocked?.(true);
    message.textContent = '加载中…';
    try {
      const board = await ctx.apiFetch('/api/tasks', { signal, timeoutMs: 12000 });
      if (signal.aborted || seq !== loadSeq) return;
      accept(board);
      message.textContent = messageText;
    } catch (error) {
      if (signal.aborted || seq !== loadSeq) return;
      revision = undefined;
      message.textContent = t(error?.message || '');
    } finally {
      if (seq === loadSeq) {
        loading = false;
        dashboard.setBoardLocked?.(false);
        refresh.disabled = false;
        syncForm();
        render();
      }
    }
  }

  function undoTaskStatus(taskId, status, options, attempt = 0) {
    if (signal.aborted) return;
    if (saving || mutating || loading || revision === undefined) {
      if (attempt < 20) setTimeout(() => undoTaskStatus(taskId, status, options, attempt + 1), 50);
      else ctx.showToast?.({ tone: 'warning', title: t('撤销未执行，请重试') });
      return;
    }
    void changeTaskStatus(taskId, status, { ...options, notify: false });
  }

  async function changeTaskStatus(taskId, status, { fromProjectList = false, notify = true, expectedStatus, expectedUpdatedAt, restoreFinishedAt = false } = {}) {
    if (saving || mutating || loading || revision === undefined || signal.aborted) return false;
    const old = allTasks.find((task) => task.id === taskId);
    if (!old || old.status === status) return false;
    if (expectedStatus !== undefined && old.status !== expectedStatus) {
      ctx.showToast?.({ tone: 'info', title: t('任务状态已变化，未撤销') });
      return false;
    }
    if (expectedUpdatedAt && old.updatedAt !== expectedUpdatedAt) {
      ctx.showToast?.({ tone: 'info', title: t('任务状态已变化，未撤销') });
      return false;
    }
    if (fromProjectList || !notify) pendingComplete = taskId;
    mutating = true;
    refresh.disabled = true;
    syncForm();
    render();
    dashboard.setTaskBusy?.(true);
    message.textContent = t('正在保存…');
    try {
      const body = { revision, status };
      if (restoreFinishedAt) body.restoreFinishedAt = true;
      const next = await ctx.apiFetch('/api/tasks/' + encodeURIComponent(taskId), {
        method: 'PATCH', body, timeoutMs: 12000,
      });
      if (signal.aborted) return false;
      accept(next);
      message.textContent = t(status === 'done' ? '已完成任务' : '已重新打开任务');
      if (notify) {
        const stamp = next.tasks?.find((task) => task.id === taskId)?.updatedAt;
        const restoreFinishedAt = status !== 'done' && old.status === 'done' && Boolean(old.finishedAt);
        const toast = ctx.showToast?.({
          tone: status === 'done' ? 'success' : 'info',
          title: t(status === 'done' ? '已完成任务' : '已重新打开任务'),
          actionLabel: t('撤销'),
          onAction: () => undoTaskStatus(taskId, old.status, {
            expectedStatus: status,
            expectedUpdatedAt: stamp,
            restoreFinishedAt,
          }),
          timeout: status === 'done' ? 6500 : 5200,
        });
        if (toast) dashboard.setUndo?.(toast);
        if (status === 'done' && Array.isArray(next.readyTasks) && next.readyTasks.length) {
          ctx.showToast?.({
            tone: 'info',
            title: t('前置依赖已完成'),
            text: next.readyTasks.slice(0, 3).map((item) => item.title).join('、'),
            actionLabel: t('查看任务'),
            onAction: () => ctx.openTasks({ detailId: next.readyTasks[0].id }),
          });
        }
      }
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      let failureToastShown = false;
      if (error.code === 'TASK_REVISION') await load(t('看板已更新，请核对任务状态后重试。'));
      else if (error.code === 'WORKBENCH_FOCUS_LIMIT') {
        message.textContent = t(error?.message || '');
        ctx.showToast?.({ tone: 'warning', title: t('无法重新打开任务'), text: t(error?.message || '') });
        failureToastShown = true;
      } else message.textContent = t(error?.message || '');
      if (!notify && !failureToastShown) {
        ctx.showToast?.({ tone: 'warning', title: t('撤销未执行，请重试'), text: t(error?.message || '') });
      }
      return false;
    } finally {
      mutating = false;
      refresh.disabled = false;
      syncForm();
      dashboard.setTaskBusy?.(false);
      render();
    }
  }

  async function toggleTask(taskId, fromProjectList = false) {
    const old = allTasks.find((task) => task.id === taskId);
    if (!old) return;
    await changeTaskStatus(taskId, old.status === 'done' ? 'todo' : 'done', { fromProjectList });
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
      if (error.code === 'TASK_REVISION') await load(t('看板已更新，待办未提交。请核对后再添加。'));
      else message.textContent = t(error?.message || '');
    } finally {
      saving = false;
      refresh.disabled = false;
      syncForm();
    }
  };
  list.addEventListener('click', (event) => {
    const check = event.target.closest('[data-complete]');
    if (!check || check.disabled) return;
    event.preventDefault();
    void dashboard.onComplete?.(check.dataset.complete, true);
  });
  void load();
  return { saving: () => saving || mutating, dirty: () => Boolean(title.value.trim()), toggleTask };
}

function mountNote(root, ctx, signal) {
  const note = root.querySelector('textarea');
  const status = root.querySelector('[data-note-status]');
  const reload = root.querySelector('[data-note-load]');
  const save = root.querySelector('[data-note-save]');
  const path = ctx.projectPath;
  let previous = '';
  let baseline = '';
  let saving = false;
  const dirty = () => baseline !== note.value;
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
      baseline = note.value;
      previous = data.text;
      status.textContent = '仅保存在本机';
    } catch (error) {
      status.textContent = t(error?.message || '');
    } finally {
      reload.disabled = false;
      note.disabled = false;
      sync();
    }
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
    const submitted = note.value;
    saving = reload.disabled = true;
    sync();
    status.textContent = '正在保存…';
    try {
      const data = await ctx.apiFetch('/api/workbench/note', { method: 'PUT', body: { path, previous, text: submitted } });
      previous = data.text;
      baseline = submitted;
      status.textContent = dirty() ? '尚未保存' : '已保存到本机';
    } catch (error) {
      status.textContent = t(error?.message || '');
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
  let rolloverPending = false;
  function refresh() {
    if (root.hidden || document.hidden) return;
    const today = new Date().toDateString();
    if (today !== day && !rolloverPending) {
      rolloverPending = true;
      const targetDay = today;
      Promise.resolve().then(() => dashboard.onRefresh?.()).then((ok) => {
        rolloverPending = false;
        if (ok) {
          day = targetDay;
          dashboard.showDate?.();
        }
      }, () => {
        rolloverPending = false;
      });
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
            <input class="text-input" type="text" name="title" maxlength="300" autocomplete="off" aria-label="新待办" placeholder="记下一件要做的事…" data-capture-input required />
            <button class="btn btn-primary" type="submit" disabled>添加待办</button>
          </form>
          <div class="wb-statuses" role="group" aria-label="按任务状态筛选" data-statuses hidden>${['open', 'todo', 'in_progress', 'blocked', 'done'].map((id) =>
            `<button type="button" data-status="${id}">${STATUS_LABEL[id] || '未完成'} <b></b></button>`).join('')}</div>
          <div class="wb-message" data-task-message role="status"></div>
          <div data-task-list></div>
        </section>
        <section class="wb-panel">
          <div class="wb-head"><h3>工程便笺</h3><button type="button" class="link-btn" data-note-load>重新载入</button></div>
          <textarea class="text-input" data-no-i18n data-note-input rows="4" maxlength="10000" aria-label="${t('工程便笺')}" placeholder="${t('记下思路、链接或下次要继续的地方…')}" disabled></textarea>
          <div class="wb-note-foot"><span role="status" data-note-status></span><button class="btn btn-mini" type="button" data-note-save disabled>保存便笺</button></div>
        </section>
      </div>
      <div class="wb-column">
        <section class="wb-panel">
          <div class="wb-head"><h3>今日重点</h3><button type="button" class="link-btn wb-done-today" data-focus-done aria-expanded="false" disabled></button><b class="wb-quiet">0 / 3</b>
            <button type="button" class="link-btn" data-focus-toggle aria-expanded="false" disabled>选择任务</button></div>
          <div data-focus-list></div>
          <div class="wb-done-list" data-focus-done-list hidden></div>
          <div class="wb-focus-previous" data-focus-previous hidden></div>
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
  let undoCandidate = null;
  dashboard.setUndo = (toast) => {
    if (toast?.isConnected) undoCandidate = toast;
  };
  dashboard.runUndo = () => {
    if (!undoCandidate?.isConnected) {
      undoCandidate = null;
      return false;
    }
    const toast = undoCandidate;
    undoCandidate = null;
    toast.querySelector('.toast-action')?.click();
    return true;
  };
  const updateFocus = mountFocus(root, options, dashboard);
  const tasks = mountTasks(root, ctx, signal, dashboard, updateFocus);
  dashboard.onComplete = tasks.toggleTask;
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
