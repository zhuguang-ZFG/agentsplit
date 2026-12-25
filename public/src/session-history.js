export function openSessionHistory(ctx, initial = null) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = ctx;
  const html = `${modalHeader('统一会话历史', '仅浏览当前工程中本机 Claude Code / Codex / Pi / OMP 历史；展示内容经过裁剪和清理')}
    <div class="modal-body sh-body">
      <div class="sh-controls"><input class="text-input" id="sh-query" placeholder="搜索标题、标签、会话 ID 或对话内容" aria-label="搜索会话"><select class="text-input" id="sh-tool"><option value="">所有工具</option><option>Claude</option><option>Codex</option><option>Pi</option><option>OMP</option></select><label class="settings-check"><input type="checkbox" id="sh-archived">显示归档</label></div>
      <div class="sh-layout"><div class="sh-list" id="sh-list" aria-live="polite">正在读取…</div><section class="sh-detail"><div class="sh-empty">选择一个历史会话，或从活动窗格整理交接。</div></section></div>
    </div><div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button><span class="foot-spacer"></span><button class="btn" id="sh-usage" type="button">工程用量统计</button><button class="btn" id="sh-active" type="button">交接活动窗格</button></div>`;
  let searchTimer, search, selection;
  openModal({ html, onClose() {
    clearTimeout(searchTimer);
    search?.abort();
    selection?.abort();
  }, onMount(modal) {
    const list = modal.querySelector('#sh-list'), detail = modal.querySelector('.sh-detail');
    let sessions = [], selected = null, records = [];
    const url = (suffix = '') => `/api/session-history${suffix}?path=${encodeURIComponent(ctx.projectPath)}`;
    modal.querySelector('#sh-usage').onclick = ctx.openUsage;
    if (initial) modal.querySelector('#sh-archived').checked = true;
    const renderList = () => {
      const q = modal.querySelector('#sh-query').value.trim().toLocaleLowerCase(), tool = modal.querySelector('#sh-tool').value, archived = modal.querySelector('#sh-archived').checked;
      const rows = sessions.filter((s) => (!tool || s.tool === tool) && (archived || !s.archived) && (!q || `${s.title || ''} ${s.id} ${(s.tags || []).join(' ')} ${s.preview || ''}`.toLocaleLowerCase().includes(q)));
      list.innerHTML = rows.length ? rows.map((s) => `<button class="sh-row${selected?.id === s.id && selected?.tool === s.tool ? ' is-selected' : ''}" data-id="${esc(s.id)}" data-tool="${esc(s.tool)}"><span><b>${esc(s.title || s.tool + ' · ' + s.id.slice(0, 12))}</b><small>${esc(s.tool)} · ${esc(new Date(s.updatedAt || s.createdAt || 0).toLocaleString())}</small></span><span>${s.favorite ? '★' : ''}${s.archived ? ' · 已归档' : ''}</span></button>`).join('') : '<div class="sh-empty">没有匹配的会话。支持 Claude Code、Codex、Pi、OMP 的本机 JSONL；其他格式暂不展示。</div>';
    };
    const refresh = async () => {
      const query = modal.querySelector('#sh-query').value.trim();
      search?.abort();
      const request = search = new AbortController();
      try {
        const data = await apiFetch(`${url()}&q=${encodeURIComponent(query)}`, { signal: request.signal });
        if (request.signal.aborted) return;
        sessions = data.sessions;
        renderList();
        if (initial) {
          const entry = sessions.find((s) => s.id === initial.id && s.tool === initial.tool);
          initial = null;
          if (entry) selectSession(entry);
          else detail.textContent = '该会话已不在当前工程的最近记录中。';
        }
      } catch (error) { if (!request.signal.aborted) list.textContent = `读取失败：${error.message}`; }
    };
    const exportMarkdown = (s, rows) => `# ${s.title || `${s.tool} 会话 ${s.id}`}\n\n- 工具：${s.tool}\n- 工程：${ctx.projectPath}\n- 会话 ID：${s.id}\n\n${rows.map((r) => `## ${r.role === 'user' ? '用户' : 'Agent'}\n\n${r.text}`).join('\n\n---\n\n')}`;
    const drawDetail = () => {
      if (!selected) return;
      detail.innerHTML = `<div class="sh-detail-head"><div><h3>${esc(selected.title || selected.tool + ' 会话')}</h3><small>${esc(selected.tool)} · ${esc(selected.id)}</small></div></div><label class="form-label">标题</label><input class="text-input" id="sh-title" value="${esc(selected.title || '')}" maxlength="120"><label class="form-label">标签（逗号分隔）</label><input class="text-input" id="sh-tags" value="${esc((selected.tags || []).join(', '))}"><div class="sh-actions"><button class="btn" id="sh-save">保存标记</button><button class="btn" id="sh-fav">${selected.favorite ? '取消收藏' : '收藏'}</button><button class="btn" id="sh-archive">${selected.archived ? '取消归档' : '归档'}</button><button class="btn" id="sh-export">导出 Markdown</button><button class="btn" id="sh-task">创建任务</button><button class="btn" id="sh-resume">恢复会话</button></div><label class="form-label">可编辑交接文本</label><textarea class="text-input sh-handoff" id="sh-handoff" rows="8"></textarea><div class="sh-actions"><button class="btn btn-primary" id="sh-bridge">交给另一个 Agent…</button></div><div class="sh-transcript" id="sh-transcript"></div>`;
      const handoff = detail.querySelector('#sh-handoff');
      handoff.value = `## 会话交接\n\n- 工程：${ctx.projectPath}\n- 来源：${selected.tool} / ${selected.id}\n- 目标：\n- 进展：\n- 失败/阻塞：\n- 下一步：\n\n## 最近对话\n${records.slice(-12).map((r) => `**${r.role === 'user' ? '用户' : 'Agent'}**：${r.text}`).join('\n\n').slice(0, 12000)}`;
      detail.querySelector('#sh-transcript').innerHTML = records.length ? records.slice(-50).map((r) => `<article class="sh-message"><b>${r.role === 'user' ? '用户' : 'Agent'}</b><p>${esc(r.text)}</p></article>`).join('') : '<div class="sh-empty">暂无可解析对话内容。</div>';
      const save = async (patch) => {
        const entry = selected;
        const body = { id: entry.id, tool: entry.tool, title: detail.querySelector('#sh-title').value,
          tags: detail.querySelector('#sh-tags').value.split(',').map((t) => t.trim()).filter(Boolean), ...patch };
        try {
          const saved = await apiFetch(url('/metadata'), { method: 'POST', body });
          const row = sessions.find((s) => s.id === entry.id && s.tool === entry.tool);
          if (row) Object.assign(row, saved);
          renderList();
          if (selected !== entry || !modal.isConnected) return;
          Object.assign(entry, saved);
          detail.querySelector('h3').textContent = entry.title || `${entry.tool} 会话`;
          detail.querySelector('#sh-fav').textContent = entry.favorite ? '取消收藏' : '收藏';
          detail.querySelector('#sh-archive').textContent = entry.archived ? '取消归档' : '归档';
          showToast({ title: '已保存会话标记' });
        } catch (e) { showToast({ tone: 'error', title: e.message || '保存失败' }); }
      };
      detail.querySelector('#sh-save').onclick = () => save({});
      detail.querySelector('#sh-fav').onclick = () => save({ favorite: !selected.favorite });
      detail.querySelector('#sh-archive').onclick = () => save({ archived: !selected.archived });
      detail.querySelector('#sh-export').onclick = () => { const blob = new Blob([exportMarkdown(selected, records)], { type: 'text/markdown;charset=utf-8' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${selected.tool}-${selected.id}.md`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
      detail.querySelector('#sh-task').onclick = () => ctx.openTasks({ title: selected.title || `${selected.tool} 会话后续`, description: handoff.value, agentId: selected.tool, sessionId: selected.id });
      detail.querySelector('#sh-bridge').onclick = () => ctx.openContextBridgeModal([{ kind: 'session-history', title: selected.title || `${selected.tool} 会话交接`, content: handoff.value }], { title: '预览会话交接' });
      detail.querySelector('#sh-resume').onclick = async () => {
        if (selected.tool !== 'Claude' && selected.tool !== 'Codex') { showToast({ tone: 'warning', title: `${selected.tool} 会话暂不支持恢复` }); return; }
        if (typeof ctx.resumeSession !== 'function') { showToast({ tone: 'warning', title: '当前版本不支持恢复会话', text: '可复制交接文本继续。' }); return; }
        try { await ctx.resumeSession({ agent: { id: selected.tool.toLowerCase(), name: selected.tool }, cwd: ctx.projectPath }, { id: selected.id }); }
        catch (e) { showToast({ tone: 'error', title: e.message || '恢复失败' }); }
      };
    };
    async function selectSession(entry) {
      initial = null;
      selection?.abort();
      const request = selection = new AbortController();
      selected = entry;
      records = [];
      renderList();
      list.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
      detail.textContent = '正在读取会话…';
      try {
        const data = await apiFetch(`${url('/detail')}&tool=${encodeURIComponent(entry.tool)}&id=${encodeURIComponent(entry.id)}`, { signal: request.signal });
        if (request.signal.aborted) return;
        records = data.records;
        drawDetail();
      } catch (e) { if (!request.signal.aborted) detail.textContent = e.message || '读取会话失败'; }
    }
    list.addEventListener('click', (event) => {
      const row = event.target.closest('[data-id]');
      if (!row) return;
      const entry = sessions.find((s) => s.id === row.dataset.id && s.tool === row.dataset.tool);
      if (entry) selectSession(entry);
    });
    modal.querySelector('#sh-query').addEventListener('input', () => {
      initial = null;
      search?.abort();
      renderList();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refresh, 350);
    });
    modal.querySelector('#sh-tool').addEventListener('change', renderList);
    modal.querySelector('#sh-archived').addEventListener('change', renderList);
    modal.querySelector('#sh-active').onclick = () => {
      const panes = ctx.getProjectPanes().filter((p) => p.running && ctx.paneBelongsToProject(p, ctx.projectPath));
      if (!panes.length) { showToast({ tone: 'info', title: '当前工程没有活动窗格' }); return; }
      initial = selected = null;
      selection?.abort();
      renderList();
      const pane = panes.find((p) => p.id === ctx.focusedPaneId) || panes[0], output = ctx.getOutput?.(pane.id) || '';
      detail.innerHTML = `<label class="form-label">活动窗格交接文本（可编辑）</label><textarea class="text-input sh-handoff" id="sh-active-text" rows="14"></textarea><button class="btn btn-primary" id="sh-active-bridge">交给另一个 Agent…</button>`;
      detail.querySelector('#sh-active-text').value = `## 活动窗格交接\n\n- 工程：${ctx.projectPath}\n- 窗格：${pane.title || pane.id}${pane.agent ? `（${pane.agent.name || pane.agent.id}）` : ''}\n- 目标：\n- 进展：\n- 失败/阻塞：\n- 下一步：\n\n## 最近输出（最多 16000 字符）\n${output.slice(-16000)}`;
      detail.querySelector('#sh-active-bridge').onclick = () => ctx.openContextBridgeModal([{ kind: 'pane-output', title: `活动窗格 ${pane.title || pane.id} 交接`, content: detail.querySelector('#sh-active-text').value }], { title: '预览活动窗格交接', excludePaneId: pane.id });
    };
    refresh();
  } });
}
