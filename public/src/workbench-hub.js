import { esc } from './format-utils.js';
import { filterCommandPalette } from './command-palette.js';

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

// One entry point for the workbench tools. Each card delegates to the same
// command object used by the command palette, so behavior cannot drift.
export function openWorkbenchHub(ctx, commands, options = {}) {
  const tools = Array.isArray(commands) ? commands.filter((command) => command?.id && typeof command.run === 'function') : [];
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  const attentionCount = Math.max(0, Number(options.attentionCount) || 0);
  const attentionLabel = attentionCount > 99 ? '99+' : String(attentionCount);
  const filterGroups = WORKBENCH_GROUPS
    .map((group) => ({ ...group, count: tools.filter((tool) => tool.group === group.id).length }))
    .filter((group) => group.count > 0);
  let activeGroup = 'all';

  const html = `${ctx.modalHeader('Agent 工作台', '按任务阶段归类的工作台工具；先选类别或直接搜索，打开后再确认具体操作。')}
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
      <div class="wb-results" id="wb-results"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">Enter 打开首个匹配 · ↑↓ 切换工具 · Tab 顺移焦点 · Esc 关闭</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;

  ctx.openModal({
    html,
    onMount(modal) {
      const input = modal.querySelector('#wb-search');
      const clearButton = modal.querySelector('#wb-clear');
      const summary = modal.querySelector('#wb-summary');
      const filters = modal.querySelector('#wb-filters');
      const results = modal.querySelector('#wb-results');

      const chip = (id, label, count) => `<button class="wb-chip" type="button" data-wb-filter="${esc(id)}" aria-pressed="${id === activeGroup ? 'true' : 'false'}">
        <span class="wb-chip-label">${esc(label)}</span><span class="wb-chip-count">${count}</span>
      </button>`;
      filters.innerHTML = chip('all', '全部', tools.length) +
        filterGroups.map((group) => chip(group.id, group.title, group.count)).join('');

      const badge = (id) => (id === 'attention' && attentionCount > 0
        ? `<span class="wb-badge">待处理 ${attentionLabel}</span>`
        : '');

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

      const syncFilters = () => {
        for (const button of filters.querySelectorAll('[data-wb-filter]')) {
          button.setAttribute('aria-pressed', button.dataset.wbFilter === activeGroup ? 'true' : 'false');
        }
      };

      const render = () => {
        clearButton.hidden = !input.value;
        syncFilters();
        const query = input.value.trim();
        if (query) {
          const pool = activeGroup === 'all' ? tools : tools.filter((tool) => tool.group === activeGroup);
          const matched = filterCommandPalette(pool, query, Math.max(1, pool.length));
          summary.textContent = matched.length ? `找到 ${matched.length} 个工具` : '没有匹配';
          results.innerHTML = matched.length
            ? section('results', '搜索结果', `匹配「${query}」`, matched, { showGroup: activeGroup === 'all' })
            : emptyState();
          return;
        }
        if (activeGroup !== 'all') {
          const group = filterGroups.find((item) => item.id === activeGroup);
          const items = tools.filter((tool) => tool.group === group.id);
          summary.textContent = `共 ${items.length} 个工具`;
          results.innerHTML = section(group.id, group.title, group.hint, items);
          return;
        }
        const recent = readRecentTools().map((id) => byId.get(id)).filter(Boolean).slice(0, RECENT_LIMIT);
        summary.textContent = `共 ${tools.length} 个工具 · ${filterGroups.length} 个分类`;
        results.innerHTML = section('recent', '最近使用', '本机记录，最多 4 个', recent, { recent: true }) +
          filterGroups.map((group) => section(group.id, group.title, group.hint, tools.filter((tool) => tool.group === group.id))).join('');
      };

      const openTool = (id) => {
        const tool = byId.get(id);
        if (!tool) return;
        rememberTool(id);
        Promise.resolve()
          .then(() => tool.run())
          .catch((err) => ctx.showToast?.({ tone: 'error', title: '打开工具失败', text: err?.message || '未知错误' }));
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
        if (!next || next === activeGroup) return;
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
        if (event.key !== '/' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        const target = event.target;
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable) return;
        event.preventDefault();
        input.focus();
      });

      render();
      input.focus();
    },
  });
}
