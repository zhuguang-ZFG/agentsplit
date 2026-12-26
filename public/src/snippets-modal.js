// Extracted from app.js: command snippet management modal.

export function openSnippetsModal({
  openModal, modalHeader, esc, state, apiFetch, loadSnippets, showToast, insertSnippetIntoPane,
}) {
  const html = `
    ${modalHeader('命令片段库', '保存常用命令；在命令面板直接搜索片段即可插入当前窗格')}
    <div class="modal-body">
      <div class="snippet-form">
        <input class="text-input" id="snippet-title" type="text" maxlength="80" placeholder="片段标题，例如：启动开发服务器" autocomplete="off" />
        <input class="text-input" id="snippet-description" type="text" maxlength="300" placeholder="说明（可选）" autocomplete="off" />
        <textarea class="text-input" id="snippet-command" maxlength="4000" placeholder="命令内容，例如：npm run dev" spellcheck="false"></textarea>
        <div class="form-error" id="snippet-error" hidden></div>
        <div class="config-actions">
          <button class="btn btn-primary btn-mini" type="button" id="snippet-save">保存片段</button>
          <button class="btn btn-mini" type="button" id="snippet-cancel-edit" hidden>取消编辑</button>
          <span class="window-hint" id="snippet-hint">插入不会自动回车；执行会发送回车。</span>
        </div>
      </div>
      <div class="snippet-list" id="snippet-list"></div>
    </div>
    <div class="modal-foot">
      <span class="window-hint">片段保存在本机 AgentSplit 配置中，不上传网络。</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const titleEl = modal.querySelector('#snippet-title');
      const descEl = modal.querySelector('#snippet-description');
      const cmdEl = modal.querySelector('#snippet-command');
      const errorEl = modal.querySelector('#snippet-error');
      const listEl = modal.querySelector('#snippet-list');
      const saveBtn = modal.querySelector('#snippet-save');
      const cancelEditBtn = modal.querySelector('#snippet-cancel-edit');
      const hintEl = modal.querySelector('#snippet-hint');
      const baseHint = hintEl.textContent;
      let editingId = null;

      const resetForm = () => {
        editingId = null;
        titleEl.value = '';
        descEl.value = '';
        cmdEl.value = '';
        errorEl.hidden = true;
        cancelEditBtn.hidden = true;
        saveBtn.textContent = '保存片段';
        hintEl.textContent = baseHint;
      };
      const renderList = () => {
        if (!state.snippets.length) {
          listEl.innerHTML = '<div class="command-empty">还没有保存片段。填写上方表单即可创建第一条。</div>';
          return;
        }
        listEl.innerHTML = state.snippets
          .map(
            (snippet) => `
          <div class="snippet-item" data-snippet-id="${esc(snippet.id)}">
            <div class="snippet-item-head">
              <span class="snippet-item-title">${esc(snippet.title)}</span>
              ${snippet.description ? `<span class="window-hint">${esc(snippet.description)}</span>` : ''}
            </div>
            <pre class="snippet-item-command">${esc(snippet.command)}</pre>
            <div class="snippet-item-actions">
              <button class="btn btn-primary btn-mini" type="button" data-snippet-action="insert">插入</button>
              <button class="btn btn-mini" type="button" data-snippet-action="run">执行</button>
              <button class="btn btn-mini" type="button" data-snippet-action="edit">编辑</button>
              <button class="btn btn-danger btn-mini" type="button" data-snippet-action="delete">删除</button>
            </div>
          </div>`,
          )
          .join('');
      };
      renderList();
      cancelEditBtn.addEventListener('click', resetForm);
      saveBtn.addEventListener('click', async () => {
        const title = titleEl.value.trim();
        const command = cmdEl.value.trim();
        if (!title) {
          errorEl.textContent = '请填写片段标题。';
          errorEl.hidden = false;
          titleEl.focus();
          return;
        }
        if (!command) {
          errorEl.textContent = '请填写命令内容。';
          errorEl.hidden = false;
          cmdEl.focus();
          return;
        }
        errorEl.hidden = true;
        saveBtn.disabled = true;
        try {
          const body = { title, description: descEl.value.trim(), command };
          if (editingId) body.id = editingId;
          const wasEditing = Boolean(editingId);
          const result = await apiFetch('/api/snippets', { method: wasEditing ? 'PUT' : 'POST', body });
          state.snippets = Array.isArray(result?.snippets) ? result.snippets : await loadSnippets();
          resetForm();
          renderList();
          showToast({ tone: 'success', title: wasEditing ? '片段已更新' : '片段已保存', timeout: 1800 });
        } catch (err) {
          errorEl.textContent = err?.message || '保存片段失败';
          errorEl.hidden = false;
        } finally {
          saveBtn.disabled = false;
        }
      });
      listEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-snippet-action]');
        const itemEl = button?.closest('[data-snippet-id]');
        if (!button || !itemEl) return;
        const snippet = state.snippets.find((entry) => entry.id === itemEl.dataset.snippetId);
        if (!snippet) return;
        const action = button.dataset.snippetAction;
        if (action === 'insert' || action === 'run') {
          insertSnippetIntoPane(snippet.command, { execute: action === 'run' });
          return;
        }
        if (action === 'edit') {
          editingId = snippet.id;
          titleEl.value = snippet.title || '';
          descEl.value = snippet.description || '';
          cmdEl.value = snippet.command || '';
          cancelEditBtn.hidden = false;
          saveBtn.textContent = '更新片段';
          hintEl.textContent = '正在编辑已有片段。';
          errorEl.hidden = true;
          titleEl.focus();
          return;
        }
        if (action === 'delete') {
          if (!window.confirm(`删除命令片段「${snippet.title}」？`)) return;
          try {
            const result = await apiFetch(`/api/snippets?id=${encodeURIComponent(snippet.id)}`, { method: 'DELETE' });
            state.snippets = Array.isArray(result?.snippets) ? result.snippets : await loadSnippets();
            if (editingId === snippet.id) resetForm();
            renderList();
            showToast({ tone: 'success', title: '片段已删除', timeout: 1800 });
          } catch (err) {
            showToast({ tone: 'error', title: '删除片段失败', text: err?.message || '未知错误' });
          }
        }
      });
      titleEl.focus();
    },
  });
}
