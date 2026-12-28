import { esc as defaultEsc } from './format-utils.js';
import { candidateHtml, reviewCandidate } from './memory-review.js';

if (typeof document !== 'undefined' && !document.getElementById('memory-center-stylesheet')) {
  const stylesheet = document.createElement('link');
  stylesheet.id = 'memory-center-stylesheet';
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '/memory-center.css';
  document.head?.appendChild(stylesheet);
}

// Memory Center: manage project/global memories and browse/edit the user's
// Markdown personal knowledge base. Agents remain read-only through MCP.

const KIND_OPTIONS = [
  { id: 'convention', label: '约定' },
  { id: 'pitfall', label: '坑' },
  { id: 'command', label: '有效命令' },
  { id: 'decision', label: '决策' },
  { id: 'failed-attempt', label: '无效尝试' },
  { id: 'fact', label: '事实' },
];
const KIND_LABEL = Object.fromEntries(KIND_OPTIONS.map((item) => [item.id, item.label]));

const ICONS = {
  memory: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 4.5a3 3 0 0 0-3 3 3 3 0 0 0-2 5.2 3 3 0 0 0 2 5.3 3 3 0 0 0 6 1V4.5a3 3 0 0 0-3 0Z"></path><path d="M14.5 4.5a3 3 0 0 1 3 3 3 3 0 0 1 2 5.2 3 3 0 0 1-2 5.3 3 3 0 0 1-6 1"></path></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5v-15Z"></path><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H20v3H6.5A2.5 2.5 0 0 1 4 20.5Z"></path><path d="M8 7h8M8 10.5h6"></path></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6V3Z"></path><path d="M14 3v4h4M9 12h6M9 15.5h6"></path></svg>',
};

function formatTime(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return value ? String(value) : '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(value);
  }
}

function renderInlineMarkdown(value, esc) {
  const codeSpans = [];
  let out = esc(String(value || '')).replace(/`([^`]+)`/g, (_, code) => {
    const token = `\u0000${codeSpans.length}\u0000`;
    codeSpans.push(`<code>${code}</code>`);
    return token;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    if (!/^(?:https?:\/\/|\/(?!\/)|#|mailto:)/i.test(url)) return label;
    return `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>`;
  });
  return out.replace(/\u0000(\d+)\u0000/g, (_, index) => codeSpans[Number(index)] || '');
}

export function renderMarkdownDocument(source, esc = defaultEsc) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  const isBlockStart = (line) => /^(#{1,6})\s+/.test(line)
    || /^\s*(```|~~~)/.test(line)
    || /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)
    || /^\s*>/.test(line)
    || /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const code = [];
      index += 1;
      const close = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (index < lines.length && !close.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      html.push(`<pre class="mc-md-code"><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level} class="mc-md-h${level}">${renderInlineMarkdown(heading[2], esc)}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      html.push('<hr>');
      index += 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      html.push(`<blockquote>${renderInlineMarkdown(quote.join(' '), esc)}</blockquote>`);
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items = [];
      while (index < lines.length) {
        const item = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/.exec(lines[index]);
        if (!item) break;
        items.push(`<li>${renderInlineMarkdown(item[1], esc)}</li>`);
        index += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }
    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (!paragraph.length) {
      paragraph.push(lines[index]);
      index += 1;
    }
    html.push(`<p>${renderInlineMarkdown(paragraph.join('\n'), esc).replace(/\n/g, '<br>')}</p>`);
  }
  return html.join('');
}

function knowledgeMarkdownText(doc) {
  if (!doc || typeof doc !== 'object') return '';
  return typeof doc.markdown === 'string' ? doc.markdown : String(doc.content || '');
}

function knowledgeImportName(name) {
  const base = String(name || '').split(/[\\/]/).pop() || 'note.md';
  let clean = base.replace(/[<>:"|?*\u0000-\u001f]/g, '-').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!/\.(md|markdown)$/i.test(clean)) clean += '.md';
  return clean || 'note.md';
}

function kindOptionsHtml(includeAll = false) {
  const all = includeAll ? '<option value="all">全部类型</option>' : '';
  return `${all}${KIND_OPTIONS.map((item) => `<option value="${item.id}">${item.label}</option>`).join('')}`;
}

export function openMemoryCenter(ctx, options = {}) {
  const openModal = ctx.openModal;
  const modalHeader = ctx.modalHeader;
  const esc = ctx.esc || defaultEsc;
  const apiFetch = ctx.apiFetch;
  const showToast = ctx.showToast;
  const projectDir = String(ctx.projectPath || '').trim();
  let activeTab = options.tab === 'knowledge' ? 'knowledge' : 'memory';
  let kbSearchTimer = null;
  let canDiscard = () => true;

  const html = `
    ${modalHeader('记忆与知识库', '管理项目/全局记忆，并浏览或编辑 Markdown 个人知识库（Agent 只读检索）')}
    <div class="modal-body mc-body">
      <div class="mc-tabs" role="tablist" aria-label="记忆与知识库视图">
        <button class="mc-tab${activeTab === 'memory' ? ' is-active' : ''}" id="mc-tab-memory" type="button" role="tab" tabindex="${activeTab === 'memory' ? '0' : '-1'}" aria-selected="${activeTab === 'memory'}" aria-controls="mc-panel-memory" data-mc-tab="memory">项目记忆</button>
        <button class="mc-tab${activeTab === 'knowledge' ? ' is-active' : ''}" id="mc-tab-knowledge" type="button" role="tab" tabindex="${activeTab === 'knowledge' ? '0' : '-1'}" aria-selected="${activeTab === 'knowledge'}" aria-controls="mc-panel-knowledge" data-mc-tab="knowledge">个人知识库</button>
        <span class="mc-tabs-spacer"></span>
        <span class="mc-project-path" id="mc-project-path"></span>
      </div>
      <div class="form-error mc-error" id="mc-error" hidden></div>

      <section class="mc-panel" id="mc-panel-memory" data-mc-panel="memory" role="tabpanel" aria-labelledby="mc-tab-memory"${activeTab === 'memory' ? '' : ' hidden'}>
        <form class="mc-add-form" id="mc-add-form" novalidate>
          <label class="mc-field mc-field-grow" for="mc-memory-text">
            <span>记忆内容</span>
            <textarea class="text-input" id="mc-memory-text" rows="2" maxlength="2000" placeholder="记录约定、坑点、有效命令或决策（不要写入密钥）" required></textarea>
          </label>
          <label class="mc-field" for="mc-memory-scope">
            <span>范围</span>
            <select class="text-input" id="mc-memory-scope">
              <option value="project"${projectDir ? ' selected' : ''}>当前工程</option>
              <option value="global"${projectDir ? '' : ' selected'}>全局</option>
            </select>
          </label>
          <label class="mc-field" for="mc-memory-kind">
            <span>类型</span>
            <select class="text-input" id="mc-memory-kind">${kindOptionsHtml(false)}</select>
          </label>
          <button class="btn btn-primary mc-add-submit" type="submit" id="mc-memory-submit">记住</button>
        </form>
        <div class="mc-toolbar">
          <div class="mc-search-wrap">
            <span class="mc-search-icon" aria-hidden="true">${ICONS.search}</span>
            <input class="text-input" id="mc-memory-filter" type="search" placeholder="筛选记忆内容…" aria-label="筛选记忆内容" autocomplete="off" />
          </div>
          <select class="text-input mc-filter" id="mc-memory-scope-filter" aria-label="按记忆范围筛选">
            <option value="all">全部范围</option>
            <option value="project">当前工程</option>
            <option value="global">全局</option>
          </select>
          <select class="text-input mc-filter" id="mc-memory-kind-filter" aria-label="按记忆类型筛选">${kindOptionsHtml(true)}</select>
          <button class="btn btn-ghost mc-refresh" type="button" id="mc-memory-refresh">刷新</button>
        </div>
        <div class="mc-summary">
          <span class="mc-count" id="mc-memory-count">0 / 0</span>
          <span class="mc-hint">启动 Agent 时自动注入当前工程与全局记忆摘要</span>
        </div>
        <div class="mc-list" id="mc-memory-list" aria-live="polite"></div>
      </section>

      <section class="mc-panel" id="mc-panel-knowledge" data-mc-panel="knowledge" role="tabpanel" aria-labelledby="mc-tab-knowledge"${activeTab === 'knowledge' ? '' : ' hidden'}>
        <div class="mc-kb-head">
          <div class="mc-kb-dir">
            <span class="mc-kb-dir-label">知识库目录</span>
            <code id="mc-kb-dir">—</code>
            <span class="mc-readonly-pill">Agent 只读</span>
          </div>
          <div class="mc-kb-actions">
            <button class="btn btn-primary btn-mini" type="button" id="mc-kb-new">新建文档</button>
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-import">导入 Markdown</button>
            <input id="mc-kb-import-input" type="file" accept=".md,.markdown,text/markdown" multiple hidden />
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-copy">复制路径</button>
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-open">打开目录</button>
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-refresh">刷新</button>
          </div>
        </div>
        <p class="mc-kb-note">将 Markdown 文件放入该目录，支持 frontmatter（title、tags、scope、summary）。Agent 可通过 knowledge_search 搜索并用 knowledge_read 阅读全文（只读）；界面可新建、编辑、移动、导入和删除文档。</p>
        <div class="mc-kb-toolbar">
          <div class="mc-search-wrap">
            <span class="mc-search-icon" aria-hidden="true">${ICONS.search}</span>
            <input class="text-input" id="mc-kb-query" type="search" placeholder="搜索标题、标签、目录或正文…" aria-label="搜索个人知识库" autocomplete="off" maxlength="300" />
          </div>
          <select class="text-input mc-filter" id="mc-kb-scope" aria-label="按知识范围筛选">
            <option value="">全部范围</option>
          </select>
          <select class="text-input mc-filter" id="mc-kb-tag" aria-label="按知识标签筛选">
            <option value="">全部标签</option>
          </select>
          <select class="text-input mc-filter" id="mc-kb-folder" aria-label="按知识目录筛选">
            <option value="">全部目录</option>
          </select>
          <select class="text-input mc-filter" id="mc-kb-sort" aria-label="知识排序方式">
            <option value="auto">智能排序</option>
            <option value="updated">最近更新</option>
            <option value="title">标题</option>
            <option value="path">路径</option>
          </select>
          <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-clear">清空筛选</button>
          <span class="mc-count" id="mc-kb-count">0 / 0</span>
        </div>
        <div class="mc-kb-split">
          <div class="mc-kb-results" id="mc-kb-results" aria-live="polite"></div>
          <article class="mc-kb-doc" id="mc-kb-doc" aria-live="polite"></article>
        </div>
      </section>
    </div>
    <div class="modal-foot">
      <span class="window-hint">项目记忆与知识库索引会自动注入 Agent 启动提示；Agent 只读检索知识库</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;

  openModal({
    html,
    onBeforeClose: () => canDiscard(),
    onMount(modal) {
      const $ = (selector) => modal.querySelector(selector);
      const errorEl = $('#mc-error');
      const memoryListEl = $('#mc-memory-list');
      const memoryCountEl = $('#mc-memory-count');
      const memoryFilterEl = $('#mc-memory-filter');
      const memoryScopeFilterEl = $('#mc-memory-scope-filter');
      const memoryKindFilterEl = $('#mc-memory-kind-filter');
      const memoryForm = $('#mc-add-form');
      const memoryTextEl = $('#mc-memory-text');
      const memoryScopeEl = $('#mc-memory-scope');
      const memoryKindEl = $('#mc-memory-kind');
      const memorySubmitEl = $('#mc-memory-submit');
      const kbDirEl = $('#mc-kb-dir');
      const kbCountEl = $('#mc-kb-count');
      const kbQueryEl = $('#mc-kb-query');
      const kbScopeEl = $('#mc-kb-scope');
      const kbTagEl = $('#mc-kb-tag');
      const kbFolderEl = $('#mc-kb-folder');
      const kbSortEl = $('#mc-kb-sort');
      const kbClearEl = $('#mc-kb-clear');
      const kbResultsEl = $('#mc-kb-results');
      const kbDocEl = $('#mc-kb-doc');
      const kbNewEl = $('#mc-kb-new');
      const kbImportEl = $('#mc-kb-import');
      const kbImportInputEl = $('#mc-kb-import-input');
      const kbCopyEl = $('#mc-kb-copy');
      const kbOpenEl = $('#mc-kb-open');
      const kbRefreshEl = $('#mc-kb-refresh');
      const projectPathEl = $('#mc-project-path');
      const tabs = Array.from(modal.querySelectorAll('[data-mc-tab]'));
      const panels = Array.from(modal.querySelectorAll('[data-mc-panel]'));

      projectPathEl.innerHTML = projectDir
        ? `<span>当前工程</span><code title="${esc(projectDir)}">${esc(projectDir)}</code>`
        : '<span>未选择工程</span>';
      if (!projectDir) {
        const projectOption = memoryScopeEl.querySelector('option[value="project"]');
        if (projectOption) projectOption.disabled = true;
        memoryScopeEl.value = 'global';
      }

      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
        if (message) errorEl.scrollIntoView({ block: 'nearest' });
      };

      // ------------------------------------------------------------ tabs
      function switchTab(nextTab) {
        activeTab = nextTab === 'knowledge' ? 'knowledge' : 'memory';
        for (const tab of tabs) {
          const selected = tab.dataset.mcTab === activeTab;
          tab.classList.toggle('is-active', selected);
          tab.setAttribute('aria-selected', String(selected));
          tab.tabIndex = selected ? 0 : -1;
        }
        for (const panel of panels) panel.hidden = panel.dataset.mcPanel !== activeTab;
        setError('');
        if (activeTab === 'memory') loadMemories();
        else loadKnowledge();
      }

      for (const tab of tabs) {
        tab.addEventListener('click', () => switchTab(tab.dataset.mcTab));
        tab.addEventListener('keydown', (event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const index = tabs.indexOf(tab);
          const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
          next.focus();
          switchTab(next.dataset.mcTab);
        });
      }

      // ------------------------------------------------------------ memory tab
      let memoryEntries = [];
      let memoryLoading = false;
      let memoryBusy = false;
      let memorySeq = 0;

      function visibleMemories() {
        const text = memoryFilterEl.value.trim().toLowerCase();
        const scope = memoryScopeFilterEl.value;
        const kind = memoryKindFilterEl.value;
        return memoryEntries.filter((entry) => {
          if (scope !== 'all' && entry.scope !== scope) return false;
          if (kind !== 'all' && entry.kind !== kind) return false;
          if (text && !String(entry.text || '').toLowerCase().includes(text)) return false;
          return true;
        });
      }

      function memoryCard(entry) {
        const sourceAgent = entry.source?.agentId ? `<span>${esc('来源')} ${esc(entry.source.agentId)}</span>` : '';
        const confidenceText = entry.confidence !== undefined && Number(entry.confidence) < 1
          ? `<span>${Math.round(Number(entry.confidence) * 100)}%</span>`
          : '';
        return `<article class="mc-entry">
          <div class="mc-entry-head">
            <span class="mc-kind" data-kind="${esc(entry.kind || 'fact')}">${esc(KIND_LABEL[entry.kind] || entry.kind || '事实')}</span>
            <span class="mc-scope-pill" data-scope="${entry.scope === 'global' ? 'global' : 'project'}">${entry.scope === 'global' ? '全局' : '当前工程'}</span>
            <time class="mc-time" datetime="${esc(entry.updatedAt || entry.createdAt || '')}">${esc(formatTime(entry.updatedAt || entry.createdAt))}</time>
            <button class="link-btn mc-delete" type="button" data-mc-delete="${esc(entry.id)}" data-scope="${esc(entry.scope)}">删除</button>
          </div>
          <p class="mc-entry-text">${esc(entry.text)}</p>
          ${candidateHtml(entry, esc)}
          ${(sourceAgent || confidenceText) ? `<div class="mc-entry-foot">${sourceAgent}${confidenceText}</div>` : ''}
        </article>`;
      }

      function renderMemories() {
        if (memoryLoading && !memoryEntries.length) {
          memoryCountEl.textContent = '0 / 0';
          memoryListEl.innerHTML = `<div class="mc-empty"><span class="mc-empty-icon" aria-hidden="true">${ICONS.memory}</span><strong>读取记忆中…</strong></div>`;
          return;
        }
        const visible = visibleMemories();
        memoryCountEl.textContent = `${visible.length} / ${memoryEntries.length}`;
        if (!visible.length) {
          const hasEntries = memoryEntries.length > 0;
          memoryListEl.innerHTML = `<div class="mc-empty">
            <span class="mc-empty-icon" aria-hidden="true">${ICONS.memory}</span>
            <strong>${hasEntries ? '没有匹配的记忆' : '还没有保存的记忆'}</strong>
            <span class="mc-empty-text">${hasEntries ? '调整筛选条件或清空搜索。' : '在上方填写约定、坑点或有效命令，保存后会注入后续 Agent 启动提示。'}</span>
          </div>`;
          return;
        }
        memoryListEl.innerHTML = visible.map(memoryCard).join('');
      }

      async function loadMemories() {
        const seq = ++memorySeq;
        memoryLoading = true;
        setError('');
        renderMemories();
        try {
          const params = new URLSearchParams();
          if (projectDir) params.set('projectPath', projectDir);
          const query = params.toString();
          const data = await apiFetch(`/api/memory/entries${query ? `?${query}` : ''}`, { timeoutMs: 15000 });
          if (seq !== memorySeq || !modal.isConnected) return;
          memoryEntries = Array.isArray(data?.entries) ? data.entries : [];
          memoryLoading = false;
          renderMemories();
        } catch (error) {
          if (seq !== memorySeq || !modal.isConnected) return;
          memoryLoading = false;
          renderMemories();
          setError(error?.message || '读取记忆失败');
        }
      }

      memoryFilterEl.addEventListener('input', renderMemories);
      memoryScopeFilterEl.addEventListener('change', renderMemories);
      memoryKindFilterEl.addEventListener('change', renderMemories);
      $('#mc-memory-refresh').addEventListener('click', () => loadMemories());

      memoryForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (memoryBusy) return;
        const text = memoryTextEl.value.trim();
        if (!text) {
          setError('请输入记忆内容');
          memoryTextEl.focus();
          return;
        }
        const scope = memoryScopeEl.value === 'global' ? 'global' : 'project';
        if (scope === 'project' && !projectDir) {
          setError('当前没有工程，无法保存项目记忆');
          return;
        }
        memoryBusy = true;
        memorySubmitEl.disabled = true;
        setError('');
        try {
          await apiFetch('/api/memory', {
            method: 'POST',
            body: { projectPath: projectDir, scope, kind: memoryKindEl.value || 'fact', text },
            timeoutMs: 15000,
          });
          if (!modal.isConnected) return;
          memoryTextEl.value = '';
          showToast?.({ tone: 'success', title: '已保存记忆' });
          await loadMemories();
          memoryTextEl.focus();
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '保存记忆失败');
        } finally {
          memoryBusy = false;
          if (memorySubmitEl.isConnected) memorySubmitEl.disabled = false;
        }
      });

      memoryListEl.addEventListener('click', async (event) => {
        const review = event.target.closest('[data-mc-review]');
        if (review && !memoryBusy) {
          memoryBusy = true;
          try {
            await reviewCandidate(review, memoryEntries, projectDir, {
              apiFetch, showToast, setError, loadMemories, modal,
            });
          } finally {
            memoryBusy = false;
          }
          return;
        }
        const button = event.target.closest('[data-mc-delete]');
        if (!button || memoryBusy) return;
        const entry = memoryEntries.find((item) => item.id === button.dataset.mcDelete && item.scope === button.dataset.scope);
        if (!entry) return;
        if (!window.confirm(`删除这条记忆？\n\n${entry.text}`)) return;
        memoryBusy = true;
        button.disabled = true;
        setError('');
        try {
          const params = new URLSearchParams({ scope: entry.scope });
          if (projectDir) params.set('projectPath', projectDir);
          const result = await apiFetch(`/api/memory/entries/${encodeURIComponent(entry.id)}?${params.toString()}`, { method: 'DELETE', timeoutMs: 15000 });
          if (!modal.isConnected) return;
          if (!result?.deleted) {
            setError('记忆不存在或已被删除');
            await loadMemories();
            return;
          }
          memoryEntries = memoryEntries.filter((item) => !(item.id === entry.id && item.scope === entry.scope));
          renderMemories();
          showToast?.({ tone: 'success', title: '已删除记忆' });
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '删除记忆失败');
        } finally {
          memoryBusy = false;
          if (button.isConnected) button.disabled = false;
        }
      });

      // ------------------------------------------------------------ knowledge tab
      let kbLoading = false;
      let kbLoadingMore = false;
      let kbBusy = false;
      let kbSeq = 0;
      let kbDocSeq = 0;
      let kbEditor = null;
      canDiscard = () => {
        if (!kbEditor) return true;
        if (kbBusy) {
          setError('知识库正在写入，请稍后再试');
          return false;
        }
        const { mode, path, content } = kbEditor;
        const changed = mode === 'move'
          ? $('#mc-doc-new-path').value !== path
          : $('#mc-doc-path').value !== path || $('#mc-doc-editor').value !== content.replace(/\r\n?/g, '\n');
        return !changed || window.confirm('知识库有未保存的修改，确定放弃？');
      };
      let kbState = {
        knowledgeDir: '',
        exists: false,
        total: 0,
        matched: 0,
        docs: [],
        facets: { tags: [], folders: [], scopes: [] },
        truncated: false,
        hasMore: false,
        nextOffset: null,
        selectedPath: '',
        doc: null,
        docLoading: false,
      };

      function renderProjectPath() {
        // Project path stays visible across both tabs for scope clarity.
        projectPathEl.classList.toggle('is-empty', !projectDir);
      }
      renderProjectPath();

      function fillFacetSelect(select, items, allLabel, current, { skipRoot = false } = {}) {
        if (!select) return;
        const normalized = (Array.isArray(items) ? items : [])
          .filter((item) => item && item.name && !(skipRoot && item.name === '(root)'))
          .map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }));
        if (current && !normalized.some((item) => item.value === current)) {
          normalized.unshift({ value: current, label: current });
        }
        select.innerHTML = [
          `<option value="">${esc(allLabel)}</option>`,
          ...normalized.map((item) => `<option value="${esc(item.value)}">${esc(item.label)}</option>`),
        ].join('');
        select.value = current || '';
        select.disabled = normalized.length === 0;
      }

      function syncKnowledgeFilters() {
        const facets = kbState.facets || {};
        fillFacetSelect(kbScopeEl, facets.scopes, '全部范围', kbScopeEl.value);
        fillFacetSelect(kbTagEl, facets.tags, '全部标签', kbTagEl.value);
        fillFacetSelect(kbFolderEl, facets.folders, '全部目录', kbFolderEl.value, { skipRoot: true });
      }

      function renderOutline(doc) {
        const headings = (Array.isArray(doc?.headings) ? doc.headings : [])
          .filter((item) => item && item.text)
          .slice(0, 60);
        if (!headings.length) return '';
        return `<details class="mc-doc-outline">
          <summary>文档大纲（${headings.length}）</summary>
          <div class="mc-doc-outline-list">${headings.map((item) => {
            const level = Math.min(6, Math.max(1, Number(item.level) || 1));
            return `<span class="mc-doc-outline-item mc-doc-outline-l${level}">${esc(item.text)}</span>`;
          }).join('')}</div>
        </details>`;
      }

      function renderKnowledgeDoc() {
        if (kbEditor) {
          const mode = kbEditor.mode;
          const isMove = mode === 'move';
          const isEdit = mode === 'edit';
          const titleText = isMove ? '移动 / 重命名文档' : isEdit ? '编辑文档' : '新建文档';
          const hintText = isMove
            ? '内容与元数据保持不变，仅修改文档路径'
            : isEdit ? '编辑原始 Markdown；保存时会校验版本并保留 frontmatter' : '支持 frontmatter：title、tags、scope、summary';
          const pathForm = isMove
            ? `<label class="mc-field" for="mc-doc-path">
              <span>当前路径</span>
              <input class="text-input" id="mc-doc-path" type="text" value="${esc(kbEditor.path || '')}" readonly />
            </label>
            <label class="mc-field" for="mc-doc-new-path">
              <span>新路径</span>
              <input class="text-input" id="mc-doc-new-path" type="text" maxlength="500" value="${esc(kbEditor.newPath || kbEditor.path || '')}" placeholder="例如 guides/deploy.md" autocomplete="off" spellcheck="false" />
            </label>`
            : `<label class="mc-field" for="mc-doc-path">
              <span>文档路径</span>
              <input class="text-input" id="mc-doc-path" type="text" maxlength="500" value="${esc(kbEditor.path || '')}" placeholder="例如 notes/terminal.md" autocomplete="off" spellcheck="false"${isEdit ? ' readonly' : ''} />
            </label>`;
          const bodyField = isMove
            ? '<p class="mc-muted">移动不会修改 Markdown 内容；目标路径必须位于知识库目录内且不能覆盖已有文档。</p>'
            : `<label class="mc-field mc-field-grow" for="mc-doc-editor">
              <span>Markdown 内容</span>
              <textarea class="text-input mc-doc-textarea" id="mc-doc-editor" rows="14" placeholder="支持 Markdown 与 frontmatter（title、tags、scope、summary）" spellcheck="false"></textarea>
            </label>`;
          kbDocEl.innerHTML = `<form class="mc-doc-editor" id="mc-doc-form" novalidate>
            <div class="mc-doc-editor-head">
              <h3>${titleText}</h3>
              <span class="mc-muted">${hintText}</span>
            </div>
            ${pathForm}
            ${bodyField}
            ${isEdit ? '<label><input type="checkbox" data-history> 保存前备份到本机（按路径保留 5 版，移动或删除文档后仍保留）</label><div><button type="button" class="link-btn" data-versions>查看历史版本</button><div data-version-list></div></div>' : ''}
            <div class="mc-doc-editor-actions">
              <button class="btn btn-primary" type="submit" data-mc-save-doc${kbBusy ? ' disabled' : ''}>${isMove ? '移动' : '保存'}</button>
              <button class="btn btn-ghost" type="button" data-mc-cancel-doc>取消</button>
            </div>
          </form>`;
          const area = kbDocEl.querySelector('#mc-doc-editor');
          if (area && !isMove) area.value = kbEditor.content ?? '';
          const versionsButton = kbDocEl.querySelector('[data-versions]');
          if (versionsButton) versionsButton.onclick = async () => {
            const list = kbDocEl.querySelector('[data-version-list]');
            const request = (clear) => apiFetch('/api/knowledge/history', { method: 'POST', body: { path: kbEditor.path, clear } });
            versionsButton.disabled = true;
            try {
              const { versions } = await request(false);
              if (!list.isConnected) return;
              list.replaceChildren();
              if (!versions.length) list.textContent = '暂无历史版本';
              const action = (label, run) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-ghost';
                button.textContent = label;
                button.onclick = run;
                list.append(button);
              };
              for (const version of versions) action('载入 ' + formatTime(version.at), () => {
                if (kbBusy || !window.confirm('覆盖编辑区草稿？保存后才会修改文档。')) return;
                area.value = version.markdown;
                area.dispatchEvent(new Event('input', { bubbles: true }));
              });
              if (versions.length) action('清空历史', async () => {
                if (!window.confirm('永久清空此路径的历史版本？')) return;
                try { await request(true); list.replaceChildren(); } catch (error) { setError(error.message); }
              });
            } catch (error) { setError(error.message); }
            finally { versionsButton.disabled = false; }
          };
          return;
        }
        if (kbState.docLoading) {
          kbDocEl.innerHTML = `<div class="mc-empty mc-empty-compact"><span class="mc-empty-icon" aria-hidden="true">${ICONS.doc}</span><strong>读取文档中…</strong></div>`;
          return;
        }
        if (!kbState.selectedPath) {
          kbDocEl.innerHTML = `<div class="mc-empty mc-empty-compact">
            <span class="mc-empty-icon" aria-hidden="true">${ICONS.doc}</span>
            <strong>选择左侧文档预览</strong>
            <span class="mc-empty-text">预览模式；Agent 可通过 knowledge_search 搜索、knowledge_read 读取全文。</span>
          </div>`;
          return;
        }
        if (!kbState.doc) {
          kbDocEl.innerHTML = `<div class="mc-empty mc-empty-compact"><span class="mc-empty-icon" aria-hidden="true">${ICONS.doc}</span><strong>文档未选中</strong></div>`;
          return;
        }
        const doc = kbState.doc;
        const tags = (doc.tags || []).map((tag) => `<span class="mc-tag">${esc(tag)}</span>`).join('');
        const canEdit = !doc.truncated && typeof doc.markdown === 'string';
        const metaBits = [];
        if (doc.folder) metaBits.push(`<span>目录：${esc(doc.folder)}</span>`);
        if (Number.isFinite(Number(doc.wordCount))) metaBits.push(`<span>${Number(doc.wordCount)} 词</span>`);
        if (Number.isFinite(Number(doc.charCount))) metaBits.push(`<span>${Number(doc.charCount)} 字符</span>`);
        kbDocEl.innerHTML = `<header class="mc-doc-head">
            <div class="mc-doc-title-row">
              <h3 class="mc-doc-title">${esc(doc.title)}</h3>
              <div class="mc-doc-actions">
                <button class="btn btn-ghost btn-mini" type="button" data-mc-edit-doc${canEdit ? '' : ' disabled title="文档过长，无法在界面内编辑"'}>编辑</button>
                <button class="btn btn-ghost btn-mini" type="button" data-mc-move-doc>重命名</button>
                <button class="btn btn-ghost btn-mini" type="button" data-mc-copy-doc>复制正文</button>
                <button class="btn btn-ghost btn-mini" type="button" data-mc-export-doc>导出</button>
                <button class="btn btn-ghost btn-mini mc-danger" type="button" data-mc-delete-doc>删除</button>
              </div>
            </div>
            <div class="mc-doc-meta">
              <code>${esc(doc.path)}</code>
              ${doc.scope ? `<span class="mc-scope-pill" data-scope="personal">${esc(doc.scope)}</span>` : ''}
              ${doc.updatedAt ? `<time datetime="${esc(doc.updatedAt)}">${esc(formatTime(doc.updatedAt))}</time>` : ''}
              ${metaBits.join('')}
            </div>
            ${tags ? `<div class="mc-doc-tags">${tags}</div>` : ''}
          </header>
          ${doc.summaryExplicit && doc.summary ? `<p class="mc-doc-summary">${esc(doc.summary)}</p>` : ''}
          ${renderOutline(doc)}
          <div class="mc-doc-content mc-markdown">${renderMarkdownDocument(doc.content, esc)}</div>
          ${doc.truncated ? '<p class="mc-doc-truncated">文档较长，仅显示前一部分内容。</p>' : ''}`;
      }

      function renderKnowledge() {
        kbDirEl.textContent = kbState.knowledgeDir || '—';
        kbDirEl.title = kbState.knowledgeDir || '';
        kbCopyEl.disabled = !kbState.knowledgeDir;
        kbOpenEl.disabled = !kbState.knowledgeDir || !kbState.exists;
        kbCountEl.textContent = `${kbState.matched} / ${kbState.total}`;

        if (kbLoading && !kbState.docs.length) {
          kbResultsEl.innerHTML = `<div class="mc-empty mc-empty-compact"><span class="mc-empty-icon" aria-hidden="true">${ICONS.book}</span><strong>搜索知识库中…</strong></div>`;
          return;
        }
        if (!kbState.exists) {
          kbResultsEl.innerHTML = `<div class="mc-empty">
            <span class="mc-empty-icon" aria-hidden="true">${ICONS.book}</span>
            <strong>知识库目录不存在</strong>
            <span class="mc-empty-text">点击「新建文档」即可创建目录并写入第一篇文档。</span>
          </div>`;
          return;
        }
        if (!kbState.docs.length) {
          const hasFilters = Boolean(kbQueryEl.value.trim() || kbScopeEl.value || kbTagEl.value || kbFolderEl.value);
          kbResultsEl.innerHTML = `<div class="mc-empty">
            <span class="mc-empty-icon" aria-hidden="true">${ICONS.book}</span>
            <strong>${hasFilters ? '没有匹配的知识文档' : '知识库为空'}</strong>
            <span class="mc-empty-text">${hasFilters ? '尝试更短的关键词，或清空筛选查看全部文档。' : '点击「新建文档」创建第一篇文档，或把 Markdown 文件放入该目录后点击刷新。'}</span>
          </div>`;
          return;
        }
        const counts = new Map();
        const key = (doc) => doc.title.trim().toLowerCase();
        for (const doc of kbState.docs) counts.set(key(doc), (counts.get(key(doc)) || 0) + 1);
        kbResultsEl.innerHTML = kbState.docs.map((doc) => {
          const hints = [counts.get(key(doc)) > 1 ? '同名，建议对比' : '',
            Date.now() - Date.parse(doc.updatedAt) > 180 * 86400000 ? '半年未更新' : ''].filter(Boolean);
          const selected = doc.path === kbState.selectedPath;
          const tags = (doc.tags || []).slice(0, 4).map((tag) => `<span class="mc-tag">${esc(tag)}</span>`).join('');
          return `<button class="mc-kb-item${selected ? ' is-selected' : ''}" type="button" data-mc-doc="${esc(doc.path)}" aria-pressed="${selected}">
            <span class="mc-kb-item-head">
              <strong>${esc(doc.title)}</strong>${hints.length ? `<small>${hints.join(' · ')}</small>` : ''}
              ${doc.scope ? `<span class="mc-scope-pill" data-scope="personal">${esc(doc.scope)}</span>` : ''}
            </span>
            <span class="mc-kb-item-meta"><code>${esc(doc.path)}</code>${doc.updatedAt ? `<time datetime="${esc(doc.updatedAt)}">${esc(formatTime(doc.updatedAt))}</time>` : ''}</span>
            ${tags ? `<span class="mc-kb-item-tags">${tags}</span>` : ''}
            <span class="mc-kb-item-snippet">${esc(doc.snippet || doc.summary || '')}</span>
          </button>`;
        }).join('');
        if (kbState.hasMore) {
          kbResultsEl.insertAdjacentHTML('beforeend', `<button class="btn btn-ghost btn-mini mc-kb-more" type="button" data-mc-more${kbLoadingMore ? ' disabled' : ''}>${kbLoadingMore ? '加载中…' : '加载更多'}</button>`);
        }
        if (kbState.truncated) {
          kbResultsEl.insertAdjacentHTML('beforeend', `<p class="mc-kb-truncated">${kbState.hasMore ? '还有更多匹配文档；可加载更多或缩小筛选范围。' : '结果较多，仅显示前一部分；可使用关键词缩小范围。'}</p>`);
        }
      }

      function clearKnowledgeSelection() {
        // Ignore late responses for a document removed from the current results.
        kbDocSeq += 1;
        kbState.selectedPath = '';
        kbState.doc = null;
        kbState.docLoading = false;
      }

      async function loadKnowledge({ append = false } = {}) {
        if (append && (kbLoading || kbLoadingMore || !kbState.hasMore)) return;
        const seq = ++kbSeq;
        const offset = append ? Number(kbState.nextOffset ?? kbState.docs.length) : 0;
        if (append) kbLoadingMore = true;
        else {
          kbLoading = true;
          kbLoadingMore = false;
        }
        setError('');
        renderKnowledge();
        try {
          const params = new URLSearchParams({ limit: '100', offset: String(offset) });
          const query = kbQueryEl.value.trim();
          if (query) params.set('q', query);
          if (kbScopeEl.value) params.set('scope', kbScopeEl.value);
          if (kbTagEl.value) params.set('tag', kbTagEl.value);
          if (kbFolderEl.value) params.set('folder', kbFolderEl.value);
          if (kbSortEl.value && kbSortEl.value !== 'auto') params.set('sort', kbSortEl.value);
          const data = await apiFetch(`/api/knowledge?${params.toString()}`, { timeoutMs: 15000 });
          if (seq !== kbSeq || !modal.isConnected) return;
          const docs = Array.isArray(data?.documents) ? data.documents : [];
          kbState.knowledgeDir = String(data?.knowledgeDir || '');
          kbState.exists = Boolean(data?.exists);
          kbState.total = Number(data?.total) || 0;
          kbState.matched = Number(data?.matched) || 0;
          kbState.facets = data?.facets && typeof data.facets === 'object'
            ? data.facets
            : { tags: [], folders: [], scopes: [] };
          kbState.truncated = Boolean(data?.truncated);
          kbState.hasMore = Boolean(data?.hasMore);
          kbState.nextOffset = data?.nextOffset ?? null;
          if (append) {
            const seen = new Set(kbState.docs.map((doc) => doc.path));
            kbState.docs = [...kbState.docs, ...docs.filter((doc) => doc && doc.path && !seen.has(doc.path))];
          } else {
            kbState.docs = docs;
          }
          syncKnowledgeFilters();
          if (kbState.selectedPath && !kbState.docs.some((doc) => doc.path === kbState.selectedPath)) {
            clearKnowledgeSelection();
          }
        } catch (error) {
          if (seq !== kbSeq || !modal.isConnected) return;
          if (!append) {
            kbState.docs = [];
            kbState.matched = 0;
            kbState.hasMore = false;
            kbState.nextOffset = null;
          }
          setError(error?.message || '读取知识库失败');
        } finally {
          if (seq === kbSeq) {
            kbLoading = false;
            kbLoadingMore = false;
            if (modal.isConnected) {
              renderKnowledge();
              if (!kbEditor) renderKnowledgeDoc();
            }
          }
        }
      }

      async function openKnowledgeDoc(relPath) {
        if (!relPath) return;
        kbState.selectedPath = relPath;
        kbState.doc = null;
        kbState.docLoading = true;
        const seq = ++kbDocSeq;
        setError('');
        renderKnowledge();
        renderKnowledgeDoc();
        try {
          const data = await apiFetch(`/api/knowledge/doc?path=${encodeURIComponent(relPath)}`, { timeoutMs: 15000 });
          if (seq !== kbDocSeq || !modal.isConnected) return;
          kbState.doc = data;
          kbState.docLoading = false;
          renderKnowledgeDoc();
          kbDocEl.scrollTop = 0;
        } catch (error) {
          if (seq !== kbDocSeq || !modal.isConnected) return;
          kbState.docLoading = false;
          kbState.doc = null;
          renderKnowledgeDoc();
          setError(error?.message || '读取知识文档失败');
        }
      }

      async function saveKnowledgeEditor(event) {
        event?.preventDefault();
        if (kbBusy || !kbEditor) return;
        const { mode, path, hash } = kbEditor;
        const moving = mode === 'move';
        const pathInput = $(moving ? '#mc-doc-new-path' : '#mc-doc-path');
        const relPath = pathInput.value.trim();
        const area = $('#mc-doc-editor');
        const content = area?.value;
        if (!relPath || (moving && relPath === path)) {
          setError(!relPath ? (moving ? '请输入新路径' : '请输入文档路径') : '新路径与原路径相同');
          pathInput.focus();
          return;
        }
        kbBusy = true;
        pathInput.readOnly = true;
        $('[data-mc-save-doc]').disabled = true;
        $('[data-mc-cancel-doc]').disabled = true;
        setError('');
        try {
          const saved = await apiFetch(moving ? '/api/knowledge/doc/move' : '/api/knowledge/doc', {
            method: mode === 'edit' ? 'PUT' : 'POST',
            body: moving ? { path, newPath: relPath, expectedHash: hash }
              : mode === 'create' ? { path: relPath, content }
                : { path, content, expectedHash: hash, keepHistory: $('[data-history]')?.checked },
            timeoutMs: 15000,
          });
          if (!modal.isConnected) return;
          kbState.selectedPath = saved.path;
          kbState.doc = saved;
          // Only the submitted snapshot was saved. Subsequent edits use its new hash.
          if (area && area.value !== content) {
            kbEditor = { mode: 'edit', path: saved.path, hash: saved.hash, content };
            if (mode === 'create') {
              const { value, selectionStart, selectionEnd } = area;
              renderKnowledgeDoc();
              const next = $('#mc-doc-editor');
              next.value = value;
              next.focus();
              next.setSelectionRange(selectionStart, selectionEnd);
            }
            showToast?.({ tone: 'success', title: '已保存提交的版本，后续修改仍需保存' });
            void loadKnowledge();
            return;
          }
          kbEditor = null;
          renderKnowledgeDoc();
          clearTimeout(kbSearchTimer);
          kbQueryEl.value = kbScopeEl.value = kbTagEl.value = kbFolderEl.value = '';
          kbSortEl.value = 'auto';
          showToast?.({ tone: 'success', title: moving ? '知识文档已移动' : '知识文档已保存' });
          await loadKnowledge();
          if (modal.isConnected && !kbState.selectedPath) await openKnowledgeDoc(saved.path);
        } catch (error) {
          if (modal.isConnected) setError(error?.message || (moving ? '移动知识文档失败' : '保存知识文档失败'));
        } finally {
          kbBusy = false;
          pathInput.readOnly = mode === 'edit';
          for (const button of kbDocEl.querySelectorAll('[data-mc-save-doc], [data-mc-cancel-doc]')) button.disabled = false;
        }
      }

      async function deleteKnowledgeDocumentUi() {
        if (kbBusy || !kbState.doc) return;
        const doc = kbState.doc;
        if (!window.confirm(`删除知识文档？\n\n${doc.path}`)) return;
        kbBusy = true;
        setError('');
        try {
          const params = new URLSearchParams({ path: doc.path });
          if (doc.hash) params.set('expectedHash', doc.hash);
          await apiFetch(`/api/knowledge/doc?${params.toString()}`, { method: 'DELETE', timeoutMs: 15000 });
          if (!modal.isConnected) return;
          if (kbState.selectedPath === doc.path) {
            clearKnowledgeSelection();
            renderKnowledgeDoc();
          }
          showToast?.({ tone: 'success', title: '已删除知识文档' });
          await loadKnowledge();
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '删除知识文档失败');
        } finally {
          kbBusy = false;
        }
      }

      async function importKnowledgeFiles(fileList) {
        const files = Array.from(fileList || []).filter((file) => file && /\.(md|markdown)$/i.test(file.name || ''));
        if (!files.length || kbBusy) return;
        kbBusy = true;
        setError('');
        let imported = 0;
        let failed = 0;
        let lastError = '';
        try {
          for (const file of files) {
            if (file.size > 256 * 1024) {
              failed += 1;
              lastError = lastError || `文件超过 256KB：${file.name}`;
              continue;
            }
            let content;
            try {
              content = await file.text();
            } catch {
              failed += 1;
              lastError = lastError || `无法读取文件：${file.name}`;
              continue;
            }
            const baseName = knowledgeImportName(file.name);
            let saved = false;
            for (let attempt = 0; attempt < 20 && !saved; attempt += 1) {
              const candidate = attempt === 0
                ? baseName
                : `${baseName.replace(/(\.(?:md|markdown))$/i, '')}-${attempt + 1}$1`;
              try {
                await apiFetch('/api/knowledge/doc', {
                  method: 'POST',
                  body: { path: candidate, content },
                  timeoutMs: 15000,
                });
                saved = true;
                imported += 1;
              } catch (error) {
                if (error?.code === 'KNOWLEDGE_EXISTS' || error?.status === 409) continue;
                failed += 1;
                lastError = error?.message || '导入知识文档失败';
                break;
              }
            }
            if (!saved && !lastError) {
              failed += 1;
              lastError = `无法为 ${file.name} 找到可用路径`;
            }
          }
          if (!modal.isConnected) return;
          if (imported) showToast?.({ tone: 'success', title: `已导入 ${imported} 篇文档` });
          if (failed) setError(lastError || `有 ${failed} 篇文档未能导入`);
          if (imported) {
            clearTimeout(kbSearchTimer);
            kbQueryEl.value = '';
            kbScopeEl.value = '';
            kbTagEl.value = '';
            kbFolderEl.value = '';
            await loadKnowledge();
          }
        } finally {
          kbBusy = false;
        }
      }

      kbQueryEl.addEventListener('input', () => {
        clearTimeout(kbSearchTimer);
        kbSearchTimer = setTimeout(() => {
          if (modal.isConnected) loadKnowledge();
        }, 240);
      });
      for (const select of [kbScopeEl, kbTagEl, kbFolderEl, kbSortEl]) {
        select?.addEventListener('change', () => {
          if (!modal.isConnected) return;
          loadKnowledge();
        });
      }
      kbClearEl?.addEventListener('click', () => {
        clearTimeout(kbSearchTimer);
        kbQueryEl.value = '';
        kbScopeEl.value = '';
        kbTagEl.value = '';
        kbFolderEl.value = '';
        kbSortEl.value = 'auto';
        if (modal.isConnected) loadKnowledge();
      });
      kbImportEl?.addEventListener('click', () => {
        if (!kbBusy) kbImportInputEl?.click();
      });
      kbImportInputEl?.addEventListener('change', () => {
        const files = Array.from(kbImportInputEl.files || []);
        kbImportInputEl.value = '';
        importKnowledgeFiles(files);
      });
      kbRefreshEl.addEventListener('click', () => loadKnowledge());
      kbNewEl.addEventListener('click', () => {
        if (kbBusy || kbEditor) return;
        kbDocSeq += 1;
        const previous = { selectedPath: kbState.selectedPath, doc: kbState.doc };
        kbState.selectedPath = '';
        kbState.doc = null;
        kbState.docLoading = false;
        kbEditor = { mode: 'create', path: '', content: '', hash: '', previous };
        setError('');
        renderKnowledge();
        renderKnowledgeDoc();
        kbDocEl.querySelector('#mc-doc-path')?.focus();
      });
      kbResultsEl.addEventListener('click', (event) => {
        const more = event.target.closest?.('[data-mc-more]');
        if (more) {
          loadKnowledge({ append: true });
          return;
        }
        const button = event.target.closest?.('[data-mc-doc]');
        if (!button) return;
        if (kbEditor) {
          setError('请先保存或取消当前文档编辑');
          return;
        }
        openKnowledgeDoc(button.dataset.mcDoc);
      });
      kbDocEl.addEventListener('click', (event) => {
        const target = event.target;
        if (!target?.closest) return;
        const cancel = target.closest('[data-mc-cancel-doc]');
        if (cancel) {
          if (!canDiscard()) return;
          if (kbEditor?.mode === 'create' && kbEditor.previous) {
            kbState.selectedPath = kbEditor.previous.selectedPath || '';
            kbState.doc = kbEditor.previous.doc || null;
          }
          kbEditor = null;
          setError('');
          renderKnowledge();
          renderKnowledgeDoc();
          return;
        }
        const edit = target.closest('[data-mc-edit-doc]');
        if (edit) {
          if (kbBusy || !kbState.doc) return;
          if (kbState.doc.truncated || typeof kbState.doc.markdown !== 'string') {
            setError('文档过长，无法在界面内编辑');
            return;
          }
          kbEditor = {
            mode: 'edit',
            path: kbState.doc.path,
            content: knowledgeMarkdownText(kbState.doc),
            hash: kbState.doc.hash || '',
          };
          setError('');
          renderKnowledgeDoc();
          kbDocEl.querySelector('#mc-doc-editor')?.focus();
          return;
        }
        const move = target.closest('[data-mc-move-doc]');
        if (move) {
          if (kbBusy || !kbState.doc) return;
          kbEditor = {
            mode: 'move',
            path: kbState.doc.path,
            newPath: kbState.doc.path,
            hash: kbState.doc.hash || '',
          };
          setError('');
          renderKnowledgeDoc();
          kbDocEl.querySelector('#mc-doc-new-path')?.focus();
          return;
        }
        const copyDoc = target.closest('[data-mc-copy-doc]');
        if (copyDoc) {
          if (!kbState.doc) return;
          navigator.clipboard.writeText(knowledgeMarkdownText(kbState.doc))
            .then(() => showToast?.({ tone: 'success', title: '已复制知识文档 Markdown' }))
            .catch(() => setError('复制文档失败'));
          return;
        }
        const exportDoc = target.closest('[data-mc-export-doc]');
        if (exportDoc) {
          if (!kbState.doc) return;
          try {
            const blob = new Blob([knowledgeMarkdownText(kbState.doc)], { type: 'text/markdown;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = kbState.doc.path.split('/').pop() || 'note.md';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          } catch {
            setError('导出知识文档失败');
          }
          return;
        }
        const remove = target.closest('[data-mc-delete-doc]');
        if (remove) {
          deleteKnowledgeDocumentUi();
        }
      });
      kbDocEl.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && kbEditor) {
          event.preventDefault();
          saveKnowledgeEditor(event);
        }
      });
      kbDocEl.addEventListener('submit', (event) => {
        if (event.target?.id === 'mc-doc-form') saveKnowledgeEditor(event);
      });
      kbCopyEl.addEventListener('click', async () => {
        if (!kbState.knowledgeDir) return;
        try {
          await navigator.clipboard.writeText(kbState.knowledgeDir);
          showToast?.({ tone: 'success', title: '已复制知识库路径' });
        } catch {
          setError('复制路径失败，请手动复制。');
        }
      });
      kbOpenEl.addEventListener('click', async () => {
        if (!kbState.knowledgeDir || !kbState.exists) return;
        setError('');
        try {
          await apiFetch('/api/files/reveal', { method: 'POST', body: { path: kbState.knowledgeDir, mode: 'openDir' }, timeoutMs: 15000 });
        } catch (error) {
          setError(error?.message || '无法打开知识库目录');
        }
      });

      renderKnowledgeDoc();
      if (activeTab === 'knowledge' && options.draft) {
        kbNewEl.click();
        const area = kbDocEl.querySelector('#mc-doc-editor');
        if (area) { area.value = options.draft; area.dispatchEvent(new Event('input', { bubbles: true })); }
      } else if (activeTab === 'knowledge') {
        if (options.query) kbQueryEl.value = options.query;
        loadKnowledge();
      }
      else loadMemories();
    },
    onClose() {
      clearTimeout(kbSearchTimer);
      kbSearchTimer = null;
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'memory-center',
      group: 'insight',
      title: '记忆与知识库…',
      keywords: 'memory knowledge notes wiki markdown personal remember recall 记忆 知识库 笔记 项目记忆 个人知识',
      hint: '管理项目/全局记忆，并浏览或编辑 Markdown 个人知识库',
      run: () => openMemoryCenter(context()),
    },
  ];
}
