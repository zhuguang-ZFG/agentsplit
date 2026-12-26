// F-05: cross-session recall over the automatic local transcript index.

async function openSessionRecall(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast, projectPath } = context;
  openModal({
    html: `${modalHeader('跨会话回忆', '搜索当前工程历史会话中做过的修复、命令与决定；索引自动建立并只保存脱敏片段')}
      <div class="modal-body">
        <div class="form-error" id="sr-error" hidden></div>
        <div class="au-form-grid">
          <label class="au-field is-wide">关键词（多个词用空格分隔，所有词都需命中）<input class="text-input" id="sr-query" maxlength="300" placeholder="例如：测试 超时" /></label>
          <label class="au-field">来源<select class="text-input" id="sr-tool"><option value="">全部（Claude/Codex/Pi/OMP）</option><option value="Claude">Claude</option><option value="Codex">Codex</option><option value="Pi">Pi</option><option value="OMP">OMP</option></select></label>
          <label class="au-field">会话数上限<input class="text-input" id="sr-limit" type="number" min="1" max="20" value="8" /></label>
        </div>
        <div class="au-actions"><button class="btn btn-primary" id="sr-search" type="button">搜索历史会话</button><span class="au-muted" id="sr-project"></span></div>
        <div id="sr-results" class="au-muted">输入关键词后搜索。</div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#sr-error');
      const setError = (msg = '') => { error.textContent = msg; error.hidden = !msg; };
      $('#sr-project').textContent = projectPath ? `工程：${projectPath}` : '';
      let searchSeq = 0;
      const search = async () => {
        const seq = ++searchSeq;
        setError('');
        const q = $('#sr-query').value.trim();
        if (!q) {
          $('#sr-results').textContent = '';
          return setError('请输入搜索关键词');
        }
        $('#sr-results').textContent = '搜索中…';
        try {
          const params = new URLSearchParams({ q, limit: $('#sr-limit').value || '8' });
          if ($('#sr-tool').value) params.set('tool', $('#sr-tool').value);
          if (projectPath) params.set('path', projectPath);
          const data = await apiFetch(`/api/session-history/recall?${params.toString()}`);
          if (seq !== searchSeq || !modal.isConnected) return;
          $('#sr-results').innerHTML = data.sessions?.length
            ? `${(data.limitations || []).length ? `<p class="au-muted">${esc((data.limitations || []).map((item) => item.reason || item.tool).join('；'))}</p>` : ''}
              ${data.sessions.map((session) => `<article class="au-goal-card">
                <div class="au-goal-card-title">${esc(session.tool)} · ${esc(session.title || session.id)}</div>
                <div class="au-muted">${esc(new Date(session.updatedAt || session.createdAt || Date.now()).toLocaleString())} · 匹配分数 ${esc(session.score ?? '')} · ${esc(session.id)}</div>
                ${(session.snippets || []).map((snippet) => `<blockquote class="au-muted"><strong>${esc(snippet.role)}：</strong>${esc(snippet.text)}</blockquote>`).join('')}
                <div class="au-actions"><button class="btn btn-ghost" type="button" data-sr-copy="${esc(session.id)}">复制会话标识</button></div>
              </article>`).join('')}`
            : '<p class="au-muted">没有匹配的已索引会话。可先在「会话历史与交接」中打开过该工程的会话以自动建立索引。</p>';
          modal.querySelectorAll('[data-sr-copy]').forEach((button) => {
            button.onclick = async () => {
              try { await navigator.clipboard?.writeText(button.dataset.srCopy); showToast?.({ tone: 'success', title: '已复制会话标识' }); }
              catch { setError('复制失败'); }
            };
          });
        } catch (err) {
          if (seq !== searchSeq || !modal.isConnected) return;
          $('#sr-results').textContent = '';
          setError(err?.message || '搜索历史会话失败');
        }
      };
      $('#sr-search').onclick = search;
      $('#sr-query').onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); search(); } };
      $('#sr-query').focus?.();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'session-recall',
      group: 'insight',
      title: '跨会话回忆…',
      keywords: 'recall sessions history search transcript 跨会话 搜索 历史 回忆 归档',
      hint: '在 Claude/Codex/Pi/OMP 历史会话索引中搜索做过什么、如何修复',
      run: () => openSessionRecall(context()),
    },
  ];
}
