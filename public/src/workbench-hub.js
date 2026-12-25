import { esc } from './format-utils.js';
import { filterCommandPalette } from './command-palette.js';

export const WORKBENCH_GROUPS = [
  { id: 'tasks', title: '任务与调度', hint: '拆分任务、派发并跟踪执行' },
  { id: 'review', title: '诊断与审阅', hint: '处理等待与异常，审阅候选变更' },
  { id: 'insight', title: '会话与度量', hint: '交接上下文，查看用量与效能' },
  { id: 'git', title: '工作区与检查点', hint: '快照、冲突预警与合并预检' },
];

const RECENT_KEY = 'agentsplit.workbench.recent.v1';
const RECENT_LIMIT = 4;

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

  const html = `${ctx.modalHeader('Agent 工作台', '按任务阶段归类的工作台工具；先选类别或直接搜索，打开后再确认具体操作。')}
    <div class="modal-body wb-body">
      <div class="wb-search-row">
        <label class="wb-search-wrap" for="wb-search">
          <span class="wb-search-icon" aria-hidden="true">⌕</span>
          <input class="text-input" id="wb-search" type="search" placeholder="搜索工具，例如：调度、审阅、检查点…" autocomplete="off" spellcheck="false" aria-label="搜索工作台工具" autofocus />
        </label>
        <span class="wb-summary" id="wb-summary" role="status"></span>
      </div>
      <div class="wb-results" id="wb-results"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">Enter 打开首个匹配 · Tab 切换工具 · Esc 关闭</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;

  ctx.openModal({
    html,
    onMount(modal) {
      const input = modal.querySelector('#wb-search');
      const summary = modal.querySelector('#wb-summary');
      const results = modal.querySelector('#wb-results');

      const badge = (id) => (id === 'attention' && attentionCount > 0
        ? `<span class="wb-badge">待处理 ${attentionLabel}</span>`
        : '');

      const card = (tool) => `<li>
        <button class="wb-tool" type="button" data-wb-tool="${esc(tool.id)}">
          <span class="wb-tool-head">
            <strong class="wb-tool-title">${esc(displayTitle(tool))}</strong>
            ${badge(tool.id)}
          </span>
          <span class="wb-tool-hint">${esc(tool.hint || '')}</span>
        </button>
      </li>`;

      const section = (id, title, hint, items) => {
        if (!items.length) return '';
        const headingId = `wb-title-${id}`;
        return `<section class="wb-section${id === 'recent' ? ' wb-section-recent' : ''}" aria-labelledby="${headingId}">
          <div class="wb-section-head">
            <h3 class="wb-section-title" id="${headingId}">${esc(title)}</h3>
            <span class="wb-section-hint">${esc(hint)}</span>
            <span class="wb-section-count">${items.length}</span>
          </div>
          <ul class="wb-grid">${items.map(card).join('')}</ul>
        </section>`;
      };

      const render = () => {
        const query = input.value.trim();
        if (query) {
          const matched = filterCommandPalette(tools, query, 20);
          summary.textContent = matched.length ? `找到 ${matched.length} 个工具` : '没有匹配';
          results.innerHTML = matched.length
            ? section('results', '搜索结果', `匹配「${query}」`, matched)
            : '<div class="wb-empty" role="status">没有匹配的工具。试试「调度」「审阅」「检查点」或「会话」。</div>';
          return;
        }
        const recent = readRecentTools().map((id) => byId.get(id)).filter(Boolean).slice(0, RECENT_LIMIT);
        const groupCount = WORKBENCH_GROUPS.filter((group) => tools.some((tool) => tool.group === group.id)).length;
        summary.textContent = `共 ${tools.length} 个工具 · ${groupCount} 个分类`;
        results.innerHTML = section('recent', '最近使用', '本机记录，最多 4 个', recent) +
          WORKBENCH_GROUPS.map((group) => section(group.id, group.title, group.hint, tools.filter((tool) => tool.group === group.id))).join('');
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

      results.addEventListener('click', (event) => {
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

      render();
      input.focus();
    },
  });
}
