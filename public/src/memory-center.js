import { esc as defaultEsc } from './format-utils.js';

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
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-copy">复制路径</button>
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-open">打开目录</button>
            <button class="btn btn-ghost btn-mini" type="button" id="mc-kb-refresh">刷新</button>
          </div>
        </div>
        <p class="mc-kb-note">将 Markdown 文件放入该目录，支持 frontmatter（title、tags、scope）。Agent 仅可通过 knowledge_search 只读检索；界面可新建、编辑和删除文档。</p>
        <div class="mc-kb-toolbar">
          <div class="mc-search-wrap">
            <span class="mc-search-icon" aria-hidden="true">${ICONS.search}</span>
            <input class="text-input" id="mc-kb-query" type="search" placeholder="搜索标题、标签或正文…" aria-label="搜索个人知识库" autocomplete="off" maxlength="300" />
          </div>
          <span class="mc-count" id="mc-kb-count">0 / 0</span>
        </div>
        <div class="mc-kb-split">
          <div class="mc-kb-results" id="mc-kb-results" aria-live="polite"></div>
          <article class="mc-kb-doc" id="mc-kb-doc" aria-live="polite"></article>
        </div>
      </section>
    </div>
    <div class="modal-foot">
      <span class="window-hint">项目记忆会自动注入 Agent 启动提示；个人知识库对 Agent 只读</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;

  openModal({
    html,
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
      const kbResultsEl = $('#mc-kb-results');
      const kbDocEl = $('#mc-kb-doc');
      const kbNewEl = $('#mc-kb-new');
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
      let kbBusy = false;
      let kbSeq = 0;
      let kbDocSeq = 0;
      let kbEditor = null;
      let kbState = {
        knowledgeDir: '',
        exists: false,
        total: 0,
        matched: 0,
        docs: [],
        truncated: false,
        selectedPath: '',
        doc: null,
        docLoading: false,
      };

      function renderProjectPath() {
        // Project path stays visible across both tabs for scope clarity.
        projectPathEl.classList.toggle('is-empty', !projectDir);
      }
      renderProjectPath();

      function renderKnowledgeDoc() {
        if (kbEditor) {
          const isEdit = kbEditor.mode === 'edit';
          kbDocEl.innerHTML = `<form class="mc-doc-editor" id="mc-doc-form" novalidate>
            <div class="mc-doc-editor-head">
              <h3>${isEdit ? '编辑文档' : '新建文档'}</h3>
              <span class="mc-muted">${isEdit ? '保存时会校验文档版本' : '支持 frontmatter：title、tags、scope'}</span>
            </div>
            <label class="mc-field" for="mc-doc-path">
              <span>文档路径</span>
              <input class="text-input" id="mc-doc-path" type="text" maxlength="500" value="${esc(kbEditor.path || '')}" placeholder="例如 notes/terminal.md" autocomplete="off" spellcheck="false"${isEdit ? ' readonly' : ''} />
            </label>
            <label class="mc-field mc-field-grow" for="mc-doc-editor">
              <span>文档内容</span>
              <textarea class="text-input mc-doc-textarea" id="mc-doc-editor" rows="14" placeholder="支持 Markdown 与 frontmatter（title、tags、scope）" spellcheck="false"></textarea>
            </label>
            <div class="mc-doc-editor-actions">
              <button class="btn btn-primary" type="submit" data-mc-save-doc${kbBusy ? ' disabled' : ''}>保存</button>
              <button class="btn btn-ghost" type="button" data-mc-cancel-doc>取消</button>
            </div>
          </form>`;
          const area = kbDocEl.querySelector('#mc-doc-editor');
          if (area) area.value = kbEditor.content ?? '';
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
            <span class="mc-empty-text">预览模式；Agent 只能通过 knowledge_search 只读检索。</span>
          </div>`;
          return;
        }
        if (!kbState.doc) {
          kbDocEl.innerHTML = `<div class="mc-empty mc-empty-compact"><span class="mc-empty-icon" aria-hidden="true">${ICONS.doc}</span><strong>文档未选中</strong></div>`;
          return;
        }
        const doc = kbState.doc;
        const tags = (doc.tags || []).map((tag) => `<span class="mc-tag">${esc(tag)}</span>`).join('');
        kbDocEl.innerHTML = `<header class="mc-doc-head">
            <div class="mc-doc-title-row">
              <h3 class="mc-doc-title">${esc(doc.title)}</h3>
              <div class="mc-doc-actions">
                <button class="btn btn-ghost btn-mini" type="button" data-mc-edit-doc${doc.truncated ? ' disabled title="文档过长，无法在界面内编辑"' : ''}>编辑</button>
                <button class="btn btn-ghost btn-mini mc-danger" type="button" data-mc-delete-doc>删除</button>
              </div>
            </div>
            <div class="mc-doc-meta">
              <code>${esc(doc.path)}</code>
              ${doc.scope ? `<span class="mc-scope-pill" data-scope="personal">${esc(doc.scope)}</span>` : ''}
              ${doc.updatedAt ? `<time datetime="${esc(doc.updatedAt)}">${esc(formatTime(doc.updatedAt))}</time>` : ''}
            </div>
            ${tags ? `<div class="mc-doc-tags">${tags}</div>` : ''}
          </header>
          <pre class="mc-doc-content">${esc(doc.content)}</pre>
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
          const hasQuery = Boolean(kbQueryEl.value.trim());
          kbResultsEl.innerHTML = `<div class="mc-empty">
            <span class="mc-empty-icon" aria-hidden="true">${ICONS.book}</span>
            <strong>${hasQuery ? '没有匹配的知识文档' : '知识库为空'}</strong>
            <span class="mc-empty-text">${hasQuery ? '尝试更短的关键词，或清空搜索查看全部文档。' : '点击「新建文档」创建第一篇文档，或把 Markdown 文件放入该目录后点击刷新。'}</span>
          </div>`;
          return;
        }
        kbResultsEl.innerHTML = kbState.docs.map((doc) => {
          const selected = doc.path === kbState.selectedPath;
          const tags = (doc.tags || []).slice(0, 4).map((tag) => `<span class="mc-tag">${esc(tag)}</span>`).join('');
          return `<button class="mc-kb-item${selected ? ' is-selected' : ''}" type="button" data-mc-doc="${esc(doc.path)}" aria-pressed="${selected}">
            <span class="mc-kb-item-head">
              <strong>${esc(doc.title)}</strong>
              ${doc.scope ? `<span class="mc-scope-pill" data-scope="personal">${esc(doc.scope)}</span>` : ''}
            </span>
            <span class="mc-kb-item-meta"><code>${esc(doc.path)}</code>${doc.updatedAt ? `<time datetime="${esc(doc.updatedAt)}">${esc(formatTime(doc.updatedAt))}</time>` : ''}</span>
            ${tags ? `<span class="mc-kb-item-tags">${tags}</span>` : ''}
            <span class="mc-kb-item-snippet">${esc(doc.snippet || doc.summary || '')}</span>
          </button>`;
        }).join('');
        if (kbState.truncated) {
          kbResultsEl.insertAdjacentHTML('beforeend', '<p class="mc-kb-truncated">结果较多，仅显示前一部分；可使用关键词缩小范围。</p>');
        }
      }

      async function loadKnowledge() {
        const seq = ++kbSeq;
        kbLoading = true;
        setError('');
        renderKnowledge();
        try {
          const params = new URLSearchParams({ limit: '200' });
          const query = kbQueryEl.value.trim();
          if (query) params.set('q', query);
          const data = await apiFetch(`/api/knowledge?${params.toString()}`, { timeoutMs: 15000 });
          if (seq !== kbSeq || !modal.isConnected) return;
          kbState.knowledgeDir = String(data?.knowledgeDir || '');
          kbState.exists = Boolean(data?.exists);
          kbState.total = Number(data?.total) || 0;
          kbState.matched = Number(data?.matched) || 0;
          kbState.docs = Array.isArray(data?.documents) ? data.documents : [];
          kbState.truncated = Boolean(data?.truncated);
          kbLoading = false;
          if (kbState.selectedPath && !kbState.docs.some((doc) => doc.path === kbState.selectedPath)) {
            kbState.selectedPath = '';
            kbState.doc = null;
          }
          renderKnowledge();
          if (!kbEditor) renderKnowledgeDoc();
        } catch (error) {
          if (seq !== kbSeq || !modal.isConnected) return;
          kbLoading = false;
          renderKnowledge();
          setError(error?.message || '读取知识库失败');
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
        const pathInput = kbDocEl.querySelector('#mc-doc-path');
        const contentInput = kbDocEl.querySelector('#mc-doc-editor');
        const relPath = kbEditor.mode === 'edit' ? kbEditor.path : String(pathInput?.value || '').trim();
        const content = String(contentInput?.value ?? '');
        kbEditor.content = content;
        if (!relPath) {
          setError('请输入文档路径');
          pathInput?.focus();
          return;
        }
        const saveButton = kbDocEl.querySelector('[data-mc-save-doc]');
        kbBusy = true;
        if (saveButton) saveButton.disabled = true;
        setError('');
        try {
          if (kbEditor.mode === 'create') {
            await apiFetch('/api/knowledge/doc', { method: 'POST', body: { path: relPath, content }, timeoutMs: 15000 });
          } else {
            await apiFetch('/api/knowledge/doc', {
              method: 'PUT',
              body: { path: relPath, content, expectedHash: kbEditor.hash },
              timeoutMs: 15000,
            });
          }
          if (!modal.isConnected) return;
          kbEditor = null;
          clearTimeout(kbSearchTimer);
          kbQueryEl.value = '';
          kbState.selectedPath = relPath;
          kbState.doc = null;
          showToast?.({ tone: 'success', title: '知识文档已保存' });
          await loadKnowledge();
          if (modal.isConnected) await openKnowledgeDoc(relPath);
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '保存知识文档失败');
        } finally {
          kbBusy = false;
          const button = kbDocEl.querySelector('[data-mc-save-doc]');
          if (button?.isConnected) button.disabled = false;
        }
      }

      async function deleteKnowledgeDocumentUi() {
        if (kbBusy || !kbState.doc) return;
        const doc = kbState.doc;
        if (!window.confirm(`删除知识文档？\n\n${doc.path}`)) return;
        kbBusy = true;
        setError('');
        try {
          await apiFetch(`/api/knowledge/doc?path=${encodeURIComponent(doc.path)}`, { method: 'DELETE', timeoutMs: 15000 });
          if (!modal.isConnected) return;
          kbState.selectedPath = '';
          kbState.doc = null;
          kbEditor = null;
          showToast?.({ tone: 'success', title: '已删除知识文档' });
          await loadKnowledge();
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '删除知识文档失败');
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
          if (kbState.doc.truncated) {
            setError('文档过长，无法在界面内编辑');
            return;
          }
          kbEditor = { mode: 'edit', path: kbState.doc.path, content: kbState.doc.content || '', hash: kbState.doc.hash || '' };
          setError('');
          renderKnowledgeDoc();
          kbDocEl.querySelector('#mc-doc-editor')?.focus();
          return;
        }
        const remove = target.closest('[data-mc-delete-doc]');
        if (remove) {
          deleteKnowledgeDocumentUi();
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
      if (activeTab === 'knowledge') loadKnowledge();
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
