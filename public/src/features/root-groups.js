// F-04: named multi-root workspace groups with cross-root search and task overview.

async function openRootGroups(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast, openProject, projectPath } = context;
  openModal({
    html: `${modalHeader('多根工作区', '把多个工程目录组成一个命名工作区；可快速切换到各根目录，并在同一界面跨根搜索与查看任务')}
      <div class="modal-body">
        <div class="form-error" id="rg-error" hidden></div>
        <div class="au-section">
          <div class="au-section-head"><h3>新建多根工作区</h3><span class="au-muted">每行一个绝对目录路径</span></div>
          <div class="au-form-grid">
            <label class="au-field">名称<input class="text-input" id="rg-name" maxlength="80" placeholder="例如：后端与前端" /></label>
            <label class="au-field is-wide">根目录列表<textarea class="text-input" id="rg-roots" rows="4" placeholder="${esc(projectPath || '/path/to/project')}"></textarea></label>
          </div>
          <div class="au-actions"><button class="btn btn-primary" id="rg-create" type="button">保存多根工作区</button></div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>已保存的多根工作区</h3></div>
          <div id="rg-list">加载中…</div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>跨根搜索 / 任务</h3><span class="au-muted" id="rg-selected"></span></div>
          <div class="au-actions">
            <input class="text-input" id="rg-query" placeholder="搜索代码关键词（当前选中的多根工作区）" />
            <button class="btn" id="rg-search" type="button">搜索</button>
            <button class="btn btn-ghost" id="rg-tasks" type="button">查看看板任务</button>
          </div>
          <div id="rg-results" class="au-muted">选择一个多根工作区后搜索。</div>
        </div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#rg-error');
      const setError = (msg = '') => { error.textContent = msg; error.hidden = !msg; };
      let groups = [];
      let selectedId = '';
      const selected = () => groups.find((group) => group.id === selectedId) || null;
      const render = () => {
        $('#rg-selected').textContent = selected() ? `当前：${selected().name}` : '';
        $('#rg-list').innerHTML = groups.length
          ? `<table class="data-table"><thead><tr><th>名称</th><th>根目录</th><th></th></tr></thead><tbody>${groups.map((group) => `
            <tr>
              <td><strong>${esc(group.name)}</strong></td>
              <td>${group.roots.map((root) => `<div><code>${esc(root)}</code> <button class="btn btn-ghost btn-mini" type="button" data-rg-open="${esc(root)}">打开</button></div>`).join('')}</td>
              <td><div class="au-actions">
                <button class="btn btn-ghost" type="button" data-rg-select="${esc(group.id)}">${group.id === selectedId ? '已选中' : '选择'}</button>
                <button class="btn btn-ghost" type="button" data-rg-delete="${esc(group.id)}">删除</button>
              </div></td>
            </tr>`).join('')}</tbody></table>`
          : '<p class="au-muted">还没有多根工作区。</p>';
        modal.querySelectorAll('[data-rg-open]').forEach((button) => {
          button.onclick = () => {
            if (typeof openProject === 'function') {
              openProject(button.dataset.rgOpen);
              showToast?.({ tone: 'success', title: '已切换工程', text: button.dataset.rgOpen });
            } else setError('当前界面没有工程切换入口');
          };
        });
        modal.querySelectorAll('[data-rg-select]').forEach((button) => {
          button.onclick = () => { selectedId = button.dataset.rgSelect; $('#rg-results').textContent = '已选择，可以搜索或查看任务。'; render(); };
        });
        modal.querySelectorAll('[data-rg-delete]').forEach((button) => {
          button.onclick = async () => {
            if (!globalThis.confirm?.('删除这个多根工作区？不会删除任何目录。')) return;
            try {
              await apiFetch(`/api/root-groups/${encodeURIComponent(button.dataset.rgDelete)}`, { method: 'DELETE' });
              if (selectedId === button.dataset.rgDelete) selectedId = '';
              await load();
            } catch (err) { setError(err?.message || '删除失败'); }
          };
        });
      };
      const load = async () => {
        setError('');
        try {
          const data = await apiFetch('/api/root-groups');
          groups = data.groups || [];
          if (!selectedId && groups.length) selectedId = groups[0].id;
          render();
        } catch (err) { setError(err?.message || '读取多根工作区失败'); }
      };
      $('#rg-create').onclick = async () => {
        setError('');
        try {
          const name = $('#rg-name').value.trim();
          const roots = $('#rg-roots').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          if (!name) throw new Error('请填写名称');
          if (!roots.length) throw new Error('至少填写一个根目录');
          const result = await apiFetch('/api/root-groups', { method: 'POST', body: { name, roots } });
          selectedId = result.group?.id || selectedId;
          $('#rg-name').value = '';
          $('#rg-roots').value = '';
          showToast?.({ tone: 'success', title: '多根工作区已保存' });
          await load();
        } catch (err) { setError(err?.message || '保存失败'); }
      };
      $('#rg-search').onclick = async () => {
        setError('');
        const group = selected();
        if (!group) return setError('请先选择一个多根工作区');
        const q = $('#rg-query').value.trim();
        if (!q) return setError('请输入搜索关键词');
        $('#rg-results').textContent = '搜索中…';
        try {
          const data = await apiFetch(`/api/root-groups/${encodeURIComponent(group.id)}/search?q=${encodeURIComponent(q)}`);
          const badRoots = (data.roots || []).filter((item) => !item.ok);
          $('#rg-results').innerHTML = `${badRoots.length ? `<p class="au-muted">部分根目录不可用：${esc(badRoots.map((item) => `${item.path} (${item.error || '失败'})`).join('；'))}</p>` : ''}
            ${data.results?.length ? `<table class="data-table"><thead><tr><th>根目录</th><th>文件:行</th><th>内容</th></tr></thead><tbody>${data.results.map((item) => `
              <tr><td><code>${esc(item.root)}</code></td><td><code>${esc(item.path || item.file || '')}${item.line ? `:${esc(item.line)}` : ''}</code></td><td>${esc(String(item.text || item.preview || '').slice(0, 240))}</td></tr>`).join('')}</tbody></table>`
              : '<p class="au-muted">没有匹配结果。</p>'}`;
        } catch (err) { setError(err?.message || '搜索失败'); }
      };
      $('#rg-tasks').onclick = async () => {
        setError('');
        const group = selected();
        if (!group) return setError('请先选择一个多根工作区');
        try {
          const data = await apiFetch('/api/tasks');
          const keys = new Set(group.roots.map((root) => String(root).toLowerCase()));
          const same = (value) => keys.has(String(value || '').toLowerCase());
          const tasks = (data.tasks || []).filter((task) => same(task.projectPath));
          $('#rg-results').innerHTML = tasks.length
            ? `<table class="data-table"><thead><tr><th>任务</th><th>工程</th><th>状态</th><th>分支</th></tr></thead><tbody>${tasks.map((task) => `
              <tr><td>${esc(task.title || task.id)}</td><td><code>${esc(task.projectPath || '')}</code></td><td>${esc(task.status || '')}</td><td>${esc(task.branch || '—')}</td></tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">这个多根工作区下没有看板任务。</p>';
        } catch (err) { setError(err?.message || '读取任务失败'); }
      };
      load();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'root-groups',
      group: 'tasks',
      title: '多根工作区…',
      keywords: 'workspace multi-root roots groups projects 多根 工作区 工程 分组 搜索',
      hint: '把多个工程命名成一个多根工作区，快速切换根目录并跨根搜索代码或查看任务',
      run: () => openRootGroups(context()),
    },
  ];
}
