import { esc } from './format-utils.js';
import { filterCommandPalette } from './command-palette.js';
import { getLocale, t } from './features/locale.js';
import { mountWorkbenchHome } from './workbench-home.js';

export const WORKBENCH_GROUPS = [
  { id: 'tasks', title: '任务与调度', hint: '拆分任务、派发并跟踪执行' },
  { id: 'review', title: '诊断与审阅', hint: '处理等待与异常，审阅候选变更' },
  { id: 'insight', title: '会话与度量', hint: '交接上下文，查看用量与效能' },
  { id: 'remote', title: '远程节点', hint: '管理 SSH VPS 与远程工作区' },
  { id: 'git', title: '工作区与检查点', hint: '快照、冲突预警与合并预检' },
];

const RECENT_KEY = 'agentsplit.workbench.recent.v1';
const RECENT_LIMIT = 4;

const SEARCH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>';
const CLEAR_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"></path></svg>';
const EMPTY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2M8 11h6"></path></svg>';

const GROUP_ICONS = new Map([
  ['tasks', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"></path><path d="m3.5 6 1.4 1.4 2.6-2.6M3.5 12l1.4 1.4 2.6-2.6M3.5 18l1.4 1.4 2.6-2.6"></path></svg>'],
  ['review', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4.5 5.8v5.7c0 4.2 3.1 7.2 7.5 8.5 4.4-1.3 7.5-4.3 7.5-8.5V5.8L12 3Z"></path><path d="m8.8 11.8 2.2 2.2 4.3-4.3"></path></svg>'],
  ['insight', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 20h18"></path><path d="M6 20V12M12 20V5M18 20v-8"></path></svg>'],
  ['remote', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4" width="17" height="6" rx="1.6"></rect><rect x="3.5" y="14" width="17" height="6" rx="1.6"></rect><path d="M7 7h.01M7 17h.01M11 7h5M11 17h5"></path></svg>'],
  ['git', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2.4"></circle><circle cx="6" cy="19" r="2.4"></circle><circle cx="18" cy="7" r="2.4"></circle><path d="M6 7.4v9.2M18 9.4c0 3.8-3.2 5.6-7 5.6H6"></path></svg>'],
  ['default', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1.5"></rect><rect x="14" y="4" width="6" height="6" rx="1.5"></rect><rect x="4" y="14" width="6" height="6" rx="1.5"></rect><rect x="14" y="14" width="6" height="6" rx="1.5"></rect></svg>'],
]);

function readRecentTools() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id) : [];
  } catch {
    return [];
  }
}

function rememberTool(id) {
  try {
    const previous = readRecentTools();
    localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...previous.filter((item) => item !== id)].slice(0, RECENT_LIMIT)));
  } catch {
    // Recent tools are best-effort; storage can be unavailable.
  }
}

function displayTitle(command) {
  return String(command?.title || '').replace(/…$/, '');
}

function mountPreferences(modal, ctx, byId, signal, home) {
  const pinList = modal.querySelector('[data-quick-tools]');
  const startup = modal.querySelector('#wb-start');
  let prefs;
  let writing = false;

  function syncButtons() {
    startup.disabled = writing || !prefs;
    startup.checked = Boolean(prefs?.openOnStart);
    home.setFocus(prefs, writing);
    for (const button of modal.querySelectorAll('[data-pin]')) {
      const pinned = Boolean(prefs?.pins.includes(button.dataset.pin));
      button.disabled = writing || !prefs;
      button.setAttribute('aria-pressed', String(pinned));
      const action = t(pinned ? '取消固定' : '固定到工作台');
      button.title = action;
      button.setAttribute('aria-label', action + ' · ' + displayTitle(byId.get(button.dataset.pin)));
    }
  }

  function renderShortcuts() {
    const pinned = (prefs?.pins || []).filter((id) => byId.has(id));
    const ids = pinned.length ? pinned : [...new Set([...readRecentTools(), 'project-center', 'memory-center', 'automation-schedules', 'task-monitor'])]
      .filter((id) => byId.has(id)).slice(0, RECENT_LIMIT);
    modal.querySelector('[data-quick-title]').textContent = pinned.length ? '已固定工具' : '常用工具';
    pinList.innerHTML = ids.map((id) => {
      const tool = byId.get(id);
      return `<button type="button" data-home-tool="${esc(id)}" title="${esc(tool.hint)}">
        ${GROUP_ICONS.get(tool.group) || GROUP_ICONS.get('default')}<span>${esc(displayTitle(tool))}</span></button>`;
    }).join('');
  }

  async function save(change) {
    if (writing || !prefs) return false;
    const body = change?.baseRevision === undefined ? { ...change, baseRevision: prefs.revision } : change;
    epoch++;
    writing = true;
    syncButtons();
    try {
      prefs = await ctx.apiFetch('/api/workbench', { method: 'PUT', body, timeoutMs: 12000 });
      if (!signal.aborted) renderShortcuts();
      return true;
    } catch (error) {
      ctx.showToast({ tone: 'error', title: t('工作台偏好保存失败'), text: t(error?.message || '') });
      if (!signal.aborted) await reload({ ignoreWriting: true });
      return false;
    } finally {
      writing = false;
      syncButtons();
    }
  }
  function showUndo(title, change, focusTarget = 'list') {
    const toast = ctx.showToast({
      tone: 'info',
      title,
      actionLabel: t('撤销'),
      onAction: () => {
        if (signal.aborted) return;
        home.requestFocus?.(focusTarget);
        const apply = (attempt = 0) => {
          if (signal.aborted || !prefs) return;
          if (writing) {
            if (attempt < 20) setTimeout(() => apply(attempt + 1), 50);
            else ctx.showToast?.({ tone: 'warning', title: t('撤销未执行，请重试') });
            return;
          }
          void save(change);
        };
        apply();
      },
    });
    if (toast) home.setUndo?.(toast);
  }
  startup.onchange = () => { void save({ openOnStart: startup.checked }); };
  home.onFocusChange = async (taskId, focused) => {
    if (!prefs) return;
    const before = prefs;
    const fromPrevious = (before.previousFocus || []).includes(taskId);
    const ok = await save({ day: before.day, taskId, focused });
    if (!ok || signal.aborted) return;
    const expected = {
      baseRevision: prefs?.revision,
      expectedFocus: [...(prefs?.focus || [])],
      expectedPreviousFocus: [...(prefs?.previousFocus || [])],
    };
    if (focused) {
      showUndo(t('已加入今日重点'), fromPrevious
        ? { day: before.day, taskId, focused: false, returnToPrevious: true, ...expected }
        : { day: before.day, taskId, focused: false, ...expected }, fromPrevious ? 'previous' : 'list');
    } else {
      showUndo(t('已移除今日重点'), { day: before.day, taskId, focused: true, ...expected });
    }
  };
  home.onClearPrevious = async () => {
    if (!prefs) return;
    const before = prefs;
    const previousFocus = (before.previousFocus || []).slice(0, 3);
    if (!previousFocus.length) return;
    const ok = await save({ day: before.day, clearPreviousFocus: true });
    if (!ok || signal.aborted) return;
    showUndo(t('已忽略上次未完成重点'), {
      day: before.day,
      baseRevision: prefs?.revision,
      restorePreviousFocus: previousFocus,
      expectedFocus: [...(prefs?.focus || [])],
      expectedPreviousFocus: [...(prefs?.previousFocus || [])],
    }, 'previous');
  };
  modal.querySelector('#wb-results').addEventListener('click', (event) => {
    const button = event.target.closest('[data-pin]');
    if (!button || button.disabled) return;
    const toolId = button.dataset.pin;
    void save({ toolId, pinned: !prefs.pins.includes(toolId) });
  });
  renderShortcuts();
  let epoch = 0;
  async function reload({ ignoreWriting = false } = {}) {
    if (writing && !ignoreWriting) return false;
    const ticket = ++epoch;
    try {
      const data = await ctx.apiFetch('/api/workbench', { signal, timeoutMs: 12000 });
      if (signal.aborted || epoch !== ticket) return false;
      prefs = data;
      renderShortcuts();
      if (!writing) syncButtons();
      return true;
    } catch (error) {
      if (!signal.aborted) ctx.showToast({ tone: 'warning', title: t('工作台偏好读取失败'), text: t(error?.message || '') });
      return false;
    }
  }
  home.onRefresh = reload;
  void reload();
  return syncButtons;
}

// One entry point for the workbench tools. Each card delegates to the same
// command object used by the command palette, so behavior cannot drift.
export function openWorkbenchHub(ctx, commands, options = {}) {
  const tools = [];
  const english = getLocale() === 'en-US';
  for (const command of Array.isArray(commands) ? commands : []) {
    if (!command?.id || typeof command.run !== 'function') continue;
    // Translate the full menu key (including …) before displayTitle shortens it.
    // Keep the source text searchable without changing the shared palette commands.
    tools.push(english ? {
      ...command,
      title: t(command.title || ''),
      hint: t(command.hint || ''),
      keywords: [command.keywords, command.title, command.hint].join(' '),
    } : command);
  }
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  const controller = new AbortController();
  let canLeave;
  const filterGroups = WORKBENCH_GROUPS
    .map((group) => ({ ...group, count: tools.filter((tool) => tool.group === group.id).length }))
    .filter((group) => group.count > 0);
  let activeGroup = 'home';

  const html = `${ctx.modalHeader('个人工作台')}
    <div class="modal-body wb-body">
      <div class="wb-toolbar">
        <div class="wb-search-row">
          <div class="wb-search-wrap">
            <span class="wb-search-icon" aria-hidden="true">${SEARCH_ICON}</span>
            <input class="text-input" id="wb-search" type="search" placeholder="搜索工具，例如：调度、审阅、检查点…" autocomplete="off" spellcheck="false" aria-label="搜索工作台工具" autofocus />
            <button class="wb-clear" id="wb-clear" type="button" aria-label="清空搜索" hidden>${CLEAR_ICON}</button>
          </div>
          <span class="wb-summary" id="wb-summary" role="status"></span>
        </div>
        <div class="wb-filters" id="wb-filters" role="group" aria-label="按类别筛选"></div>
      </div>
      <div id="wb-home"></div>
      <div class="wb-results" id="wb-results" hidden></div>
    </div>
    <div class="modal-foot">
      <label class="wb-start"><input type="checkbox" id="wb-start" disabled /> 启动时打开工作台</label>
      <span class="window-hint" id="wb-keys">Alt+A 记待办 · Alt+N 写便笺 · Alt+F 今日重点 · Alt+Z 撤销 · / 搜索工具 · Esc 关闭</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;

  ctx.openModal({
    html,
    onBeforeClose: () => canLeave?.() !== false,
    onClose: () => controller.abort(),
    onMount(modal, close) {
      const home = modal.querySelector('#wb-home');
      const keys = modal.querySelector('#wb-keys');
      const input = modal.querySelector('#wb-search');
      const clearButton = modal.querySelector('#wb-clear');
      const summary = modal.querySelector('#wb-summary');
      const filters = modal.querySelector('#wb-filters');
      const results = modal.querySelector('#wb-results');
      const bodyEl = modal.querySelector('.wb-body');
      const toolbarEl = modal.querySelector('.wb-toolbar');
      const updateToolbarOffset = () => {
        if (!modal.isConnected || !bodyEl || !toolbarEl) return;
        const sticky = getComputedStyle(toolbarEl).position === 'sticky';
        const offset = sticky ? Math.ceil(toolbarEl.getBoundingClientRect().height) + 8 : 0;
        bodyEl.style.scrollPaddingTop = `${offset}px`;
      };
      updateToolbarOffset();
      const toolbarObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(updateToolbarOffset) : null;
      toolbarObserver?.observe(toolbarEl);
      const onWindowResize = () => updateToolbarOffset();
      window.addEventListener('resize', onWindowResize);
      controller.signal.addEventListener('abort', () => {
        toolbarObserver?.disconnect();
        window.removeEventListener('resize', onWindowResize);
      }, { once: true });

      const chip = (id, label, count) => `<button class="wb-chip" type="button" data-wb-filter="${esc(id)}" aria-pressed="${id === activeGroup ? 'true' : 'false'}">
        <span class="wb-chip-label">${esc(label)}</span><span class="wb-chip-count">${count}</span>
      </button>`;
      filters.innerHTML = '<button class="wb-chip" type="button" data-wb-filter="home">我的一天</button>' +
        chip('all', '全部工具', tools.length) + filterGroups.map((group) => chip(group.id, group.title, group.count)).join('');

      const badge = (id) => {
        const count = options.getAttentionCount();
        return id === 'attention' && count > 0 ? `<span class="wb-badge">待处理 ${count > 99 ? '99+' : count}</span>` : '';
      };

      const card = (tool, showGroup = false) => {
        const group = WORKBENCH_GROUPS.find((item) => item.id === tool.group);
        const icon = GROUP_ICONS.get(tool.group) || GROUP_ICONS.get('default');
        const meta = showGroup && group
          ? `<span class="wb-tool-group">${esc(group.title)}</span>`
          : '';
        return `<li>
          <button class="wb-tool" type="button" data-wb-tool="${esc(tool.id)}" data-wb-group="${esc(tool.group || '')}">
            <span class="wb-tool-icon" aria-hidden="true">${icon}</span>
            <span class="wb-tool-body">
              <span class="wb-tool-head">
                <strong class="wb-tool-title">${esc(displayTitle(tool))}</strong>
                ${badge(tool.id)}
              </span>
              <span class="wb-tool-hint">${esc(tool.hint || '')}</span>
              ${meta}
            </span>
          </button>
          <button class="wb-pin" type="button" data-pin="${esc(tool.id)}" disabled>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="m12 2.8 2.85 5.9 6.5.9-4.7 4.6 1.1 6.45L12 17.6l-5.75 3.05 1.1-6.45-4.7-4.6 6.5-.9Z"/></svg>
          </button>
        </li>`;
      };

      const section = (id, title, hint, items, { recent = false, showGroup = false } = {}) => {
        if (!items.length) return '';
        const headingId = `wb-title-${id}`;
        return `<section class="wb-section${recent ? ' wb-section-recent' : ''}" aria-labelledby="${headingId}">
          <div class="wb-section-head">
            <h3 class="wb-section-title" id="${headingId}">${esc(title)}</h3>
            <span class="wb-section-hint">${esc(hint)}</span>
            <span class="wb-section-count">${items.length}</span>
          </div>
          <ul class="wb-grid">${items.map((tool) => card(tool, showGroup)).join('')}</ul>
        </section>`;
      };

      const emptyState = () => `<div class="wb-empty" role="status">
        <span class="wb-empty-icon" aria-hidden="true">${EMPTY_ICON}</span>
        <p class="wb-empty-title">没有匹配的工具</p>
        <p class="wb-empty-hint">试试「调度」「审阅」「检查点」或「会话」。</p>
        <button class="wb-chip wb-empty-clear" type="button" data-wb-reset>清空搜索和筛选</button>
      </div>`;

      const showDate = () => {
        summary.textContent = new Date().toLocaleDateString(getLocale(), { weekday: 'long', month: 'long', day: 'numeric' });
      };
      const render = () => {
        clearButton.hidden = !input.value;
        const query = input.value.trim();
        const scope = query && activeGroup === 'home' ? 'all' : activeGroup;
        const today = scope === 'home';
        home.hidden = !today;
        results.hidden = today;
        for (const button of filters.querySelectorAll('[data-wb-filter]')) {
          button.setAttribute('aria-pressed', String(button.dataset.wbFilter === scope));
        }
        modal.querySelector('.wb-body').scrollTop = 0;
        keys.textContent = today ? 'Alt+A 记待办 · Alt+N 写便笺 · Alt+F 今日重点 · Alt+Z 撤销 · / 搜索工具 · Esc 关闭' : 'Enter 打开首个匹配 · ↑↓ 切换工具 · Tab 顺移焦点 · Esc 关闭';
        if (today) {
          showDate();
          results.replaceChildren();
          return;
        }
        if (query) {
          const pool = scope === 'all' ? tools : tools.filter((tool) => tool.group === scope);
          const matched = filterCommandPalette(pool, query, Math.max(1, pool.length));
          summary.textContent = matched.length ? `找到 ${matched.length} 个工具` : '没有匹配';
          results.innerHTML = matched.length
            ? section('results', '搜索结果', `匹配「${query}」`, matched, { showGroup: scope === 'all' })
            : emptyState();
        } else if (activeGroup !== 'all') {
          const group = filterGroups.find((item) => item.id === activeGroup);
          const items = tools.filter((tool) => tool.group === group.id);
          summary.textContent = `共 ${items.length} 个工具`;
          results.innerHTML = section(group.id, group.title, group.hint, items);
        } else {
          const recent = readRecentTools().map((id) => byId.get(id)).filter(Boolean).slice(0, RECENT_LIMIT);
          summary.textContent = `共 ${tools.length} 个工具 · ${filterGroups.length} 个分类`;
          results.innerHTML = section('recent', '最近使用', '本机记录，最多 4 个', recent, { recent: true }) +
            filterGroups.map((group) => section(group.id, group.title, group.hint, tools.filter((tool) => tool.group === group.id))).join('');
        }
        syncPins();
      };

      const openTool = (id) => {
        const tool = byId.get(id);
        if (!tool) return;
        rememberTool(id);
        Promise.resolve()
          .then(() => tool.run())
          .catch((err) => ctx.showToast?.({ tone: 'error', title: '打开工具失败', text: err?.message || '未知错误' }));
      };

      const dashboard = mountWorkbenchHome(home, ctx, options, close, openTool, controller.signal);
      dashboard.showDate = showDate;
      canLeave = dashboard.canLeave;
      const syncPins = mountPreferences(modal, ctx, byId, controller.signal, dashboard);
      home.querySelector('[data-browse]').onclick = () => {
        activeGroup = 'all';
        render();
        input.focus();
      };

      input.addEventListener('input', render);
      input.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Escape' && input.value) {
          event.preventDefault();
          event.stopPropagation();
          input.value = '';
          render();
          return;
        }
        const first = results.querySelector('[data-wb-tool]');
        if (!first) return;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          first.focus();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          first.click();
        }
      });

      clearButton.addEventListener('click', () => {
        input.value = '';
        render();
        input.focus();
      });

      filters.addEventListener('click', (event) => {
        const button = event.target.closest('[data-wb-filter]');
        if (!button) return;
        const next = button.dataset.wbFilter;
        if (!next || (next === activeGroup && !input.value)) return;
        if (next === 'home') input.value = '';
        activeGroup = next;
        render();
      });

      filters.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const buttons = Array.from(filters.querySelectorAll('[data-wb-filter]'));
        const index = buttons.indexOf(document.activeElement);
        if (index < 0) return;
        let next = index;
        if (event.key === 'ArrowLeft') next = (index - 1 + buttons.length) % buttons.length;
        else if (event.key === 'ArrowRight') next = (index + 1) % buttons.length;
        else if (event.key === 'Home') next = 0;
        else next = buttons.length - 1;
        event.preventDefault();
        buttons[next]?.focus();
      });

      results.addEventListener('click', (event) => {
        if (event.target.closest('[data-wb-reset]')) {
          input.value = '';
          activeGroup = 'all';
          render();
          input.focus();
          return;
        }
        const button = event.target.closest('[data-wb-tool]');
        if (button) openTool(button.dataset.wbTool);
      });

      results.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        const button = event.target.closest('[data-wb-tool]');
        if (!button) return;
        const buttons = Array.from(results.querySelectorAll('[data-wb-tool]'));
        const index = buttons.indexOf(button);
        if (index < 0) return;
        let next = -1;
        if (event.key === 'ArrowDown') next = Math.min(buttons.length - 1, index + 1);
        else if (event.key === 'ArrowUp') next = index === 0 ? -2 : index - 1;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = buttons.length - 1;
        if (next === -1) return;
        event.preventDefault();
        if (next === -2) input.focus();
        else buttons[next]?.focus();
      });

      modal.addEventListener('keydown', (event) => {
        if (event.isComposing || event.ctrlKey || event.metaKey) return;
        const target = event.target;
        const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement || target?.isContentEditable;
        if (!event.altKey && !typing && event.key === '/') {
          event.preventDefault();
          input.focus();
          return;
        }
        if (home.hidden || !event.altKey || event.shiftKey) return;
        // Alt-modified shortcuts remain safe inside the auto-focused search box.
        if (event.code === 'KeyA') {
          event.preventDefault();
          home.querySelector('[data-capture-input]')?.focus();
        } else if (event.code === 'KeyN') {
          event.preventDefault();
          home.querySelector('[data-note-input]')?.focus();
        } else if (event.code === 'KeyF') {
          if (typing) return;
          event.preventDefault();
          const toggle = home.querySelector('[data-focus-toggle]');
          const picker = home.querySelector('[data-focus-picker]');
          if (picker?.hidden) {
            if (toggle && !toggle.disabled) toggle.click();
          } else {
            picker.querySelector('input')?.focus();
          }
        } else if (event.code === 'KeyZ') {
          if (typing) return;
          if (!dashboard.runUndo?.()) return;
          event.preventDefault();
        }
      });

      render();
      updateToolbarOffset();
      input.focus();
    },
  });
}
