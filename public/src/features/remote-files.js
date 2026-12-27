// F-11: SSH forwarding rules plus remote file browsing, search and editing.

function parseForwards(text) {
  const rules = [];
  for (const line of String(text || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    const parts = line.split(/\s+/);
    const type = ['local', 'remote', 'dynamic'].includes(parts[0]) ? parts[0] : 'local';
    const spec = type === parts[0] ? parts[1] : parts[0];
    if (!spec) throw new Error(`转发规则格式无效：${line}`);
    const pieces = spec.split(':');
    if (type === 'dynamic') {
      if (pieces.length < 2) throw new Error(`dynamic 规则需要 bind:port：${line}`);
      rules.push({ type, bind: pieces[0], port: Number(pieces[1]) });
    } else {
      if (pieces.length !== 4) throw new Error(`${type} 规则需要 bind:port:host:targetPort：${line}`);
      rules.push({ type, bind: pieces[0], port: Number(pieces[1]), host: pieces[2], targetPort: Number(pieces[3]) });
    }
  }
  return rules;
}

function formatForwards(remote) {
  return (remote?.forwards || []).map((rule) => rule.type === 'dynamic'
    ? `dynamic ${rule.bind}:${rule.port}`
    : `${rule.type} ${rule.bind}:${rule.port}:${rule.host}:${rule.targetPort}`).join('\n');
}

function remoteTargetSignature(remote) {
  return JSON.stringify([
    remote?.kind || '', remote?.host || '', remote?.user || '', remote?.port || null,
    remote?.identityFile || '', remote?.cwd || '', remote?.container || '',
  ]);
}

/** Resolve which SSH workspace stays selected after a workspace-list reload. */
export function resolveWorkspaceSelection({ workspaces = [], selectedAtStart = '', selectedNow = '', keepId = '' } = {}) {
  const exists = (id) => Boolean(id) && workspaces.some((item) => item.id === id);
  // A workspace the user actively picked while the refresh was in flight wins
  // over the keepId snapshot captured at request start.
  const userChanged = selectedNow !== selectedAtStart;
  const targetId = userChanged && exists(selectedNow)
    ? selectedNow
    : exists(keepId)
      ? keepId
      : exists(selectedNow)
        ? selectedNow
        : (workspaces[0]?.id || '');
  return { targetId, userChanged, selectionChanged: targetId !== selectedNow };
}

export async function openRemoteFiles(context, options = {}) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  const initialWorkspaceId = typeof options.workspaceId === 'string' ? options.workspaceId : '';
  openModal({
    html: `${modalHeader('远程文件与端口转发', '通过已验证的 SSH 工作区浏览、搜索、读写远端文本文件；SSH 隧道参数逐项校验后以参数数组传入 ssh')}
      <div class="modal-body">
        <div class="form-error" id="rf-error" hidden></div>
        <div class="au-section">
          <div class="au-section-head"><h3>SSH 工作区</h3><button class="btn btn-ghost" id="rf-refresh" type="button">刷新</button></div>
          <div class="au-form-grid">
            <label class="au-field">工作区<select class="text-input" id="rf-workspace"></select></label>
            <label class="au-field is-wide">端口转发规则（每行 local/remote/dynamic bind:port[:host:targetPort]）<textarea class="text-input" id="rf-forwards" rows="3" placeholder="local 127.0.0.1:8080:localhost:80"></textarea></label>
          </div>
          <div class="au-actions"><button class="btn" id="rf-save-forwards" type="button">保存转发并重载连接</button></div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>文件浏览</h3><span class="au-muted" id="rf-path"></span></div>
          <div class="au-actions">
            <input class="text-input" id="rf-path-input" placeholder="/remote/path" />
            <button class="btn" id="rf-go" type="button">打开目录</button>
            <button class="btn btn-ghost" id="rf-up" type="button">上一级</button>
          </div>
          <div id="rf-list" aria-live="polite">选择 SSH 工作区后加载。</div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>远端搜索</h3></div>
          <div class="au-actions">
            <input class="text-input" id="rf-query" placeholder="在远端文件内容中搜索（固定字符串）" />
            <button class="btn" id="rf-search" type="button">搜索</button>
          </div>
          <div id="rf-search-results" class="au-muted"></div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>编辑 / 上传文本</h3><span class="au-muted" id="rf-file-label"></span></div>
          <label class="au-field">远端文件路径<input class="text-input" id="rf-file" placeholder="/remote/path/file.txt" /></label>
          <label class="au-field">本地文件（可选，读入文本框后保存到远端）<input type="file" id="rf-upload" /></label>
          <textarea class="text-input" id="rf-content" rows="9" spellcheck="false" placeholder="打开一个远端文本文件，或直接输入内容"></textarea>
          <div class="au-actions">
            <button class="btn" id="rf-read" type="button">读取</button>
            <button class="btn btn-primary" id="rf-write" type="button">保存到远端</button>
            <button class="btn btn-ghost" id="rf-download" type="button">下载到本机</button>
          </div>
        </div>
        <details class="au-section">
          <summary>添加 SSH 工作区</summary>
          <div class="au-form-grid">
            <label class="au-field">名称<input class="text-input" id="rf-new-name" placeholder="远端开发机" /></label>
            <label class="au-field">主机<input class="text-input" id="rf-new-host" placeholder="dev.example.com" /></label>
            <label class="au-field">用户<input class="text-input" id="rf-new-user" placeholder="deploy" /></label>
            <label class="au-field">端口<input class="text-input" id="rf-new-port" type="number" value="22" /></label>
            <label class="au-field">私钥路径（可选）<input class="text-input" id="rf-new-identity" /></label>
            <label class="au-field">远端目录<input class="text-input" id="rf-new-cwd" placeholder="/srv/app" /></label>
            <label class="au-field is-wide">转发规则<textarea class="text-input" id="rf-new-forwards" rows="2"></textarea></label>
          </div>
          <div class="au-actions"><button class="btn" id="rf-add" type="button">保存 SSH 工作区</button></div>
        </details>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#rf-error');
      const setError = (msg = '') => { error.textContent = msg; error.hidden = !msg; };
      let workspaces = [];
      let currentPath = '';
      let selectedTargetSig = '';
      let readSeq = 0;
      let listSeq = 0;
      let searchSeq = 0;
      let workspacesSeq = 0;
      let editorMode = 'draft';
      let loaded = null;
      const contentEl = $('#rf-content');
      const writeBtn = $('#rf-write');
      const syncEditor = (mode) => {
        editorMode = mode;
        contentEl.readOnly = mode === 'loading' || mode === 'blocked';
        writeBtn.disabled = mode === 'loading' || mode === 'blocked';
      };
      const resetEditor = () => {
        readSeq += 1;
        listSeq += 1;
        searchSeq += 1;
        loaded = null;
        $('#rf-file').value = '';
        $('#rf-file-label').textContent = '';
        $('#rf-search-results').textContent = '';
        contentEl.value = '';
        syncEditor('draft');
      };
      const workspace = () => workspaces.find((item) => item.id === $('#rf-workspace').value) || null;
      const loadWorkspaces = async (keepId = '') => {
        const seq = ++workspacesSeq;
        const selectedAtStart = $('#rf-workspace').value;
        try {
          const data = await apiFetch('/api/remote-workspaces');
          if (seq !== workspacesSeq || !modal.isConnected) return;
          const list = (data.workspaces || []).filter((item) => item.remote?.kind === 'ssh');
          const { targetId, userChanged, selectionChanged } = resolveWorkspaceSelection({
            workspaces: list,
            selectedAtStart,
            selectedNow: $('#rf-workspace').value,
            keepId,
          });
          workspaces = list;
          $('#rf-workspace').innerHTML = list.map((item) => `<option value="${esc(item.id)}">${esc(item.name)} · ${esc(item.remote.host)}</option>`).join('') || '<option value="">没有 SSH 工作区</option>';
          $('#rf-workspace').value = targetId;
          const ws = workspace();
          const nextTargetSig = ws ? remoteTargetSignature(ws.remote) : '';
          const targetChanged = nextTargetSig !== selectedTargetSig;
          selectedTargetSig = nextTargetSig;
          // Switching workspaces or retargeting the selected ID must not leave
          // the previous target's content loadable/savable.
          if (selectionChanged || targetChanged) resetEditor();
          if (!userChanged || selectionChanged || targetChanged) $('#rf-forwards').value = ws ? formatForwards(ws.remote) : '';
          if (ws && (!userChanged || selectionChanged || targetChanged)) {
            currentPath = ws.remote.cwd || '/';
            $('#rf-path-input').value = currentPath;
            await loadList();
          }
        } catch (err) {
          if (seq === workspacesSeq) setError(err?.message || '读取远程工作区失败');
        }
      };
      const renderList = (data) => {
        $('#rf-path').textContent = data.path;
        currentPath = data.path;
        $('#rf-path-input').value = data.path;
        $('#rf-list').innerHTML = data.entries?.length
          ? `<table class="data-table"><thead><tr><th>名称</th><th>类型</th><th></th></tr></thead><tbody>${data.entries.map((entry) => `
            <tr><td><strong>${esc(entry.name)}</strong></td><td>${entry.type === 'directory' ? '目录' : '文件'}</td>
            <td>${entry.type === 'directory'
              ? `<button class="btn btn-ghost" type="button" data-rf-dir="${esc(entry.path)}">打开</button>`
              : `<button class="btn" type="button" data-rf-file="${esc(entry.path)}">读取</button>`}</td></tr>`).join('')}</tbody></table>`
          : '<p class="au-muted">目录为空。</p>';
        modal.querySelectorAll('[data-rf-dir]').forEach((button) => {
          button.onclick = async () => { currentPath = button.dataset.rfDir; $('#rf-path-input').value = currentPath; await loadList(); };
        });
        modal.querySelectorAll('[data-rf-file]').forEach((button) => {
          button.onclick = async () => { $('#rf-file').value = button.dataset.rfFile; await readFile(); };
        });
      };
      const loadList = async () => {
        const ws = workspace();
        if (!ws) return;
        const seq = ++listSeq;
        setError('');
        try {
          const data = await apiFetch(`/api/remote-files/list?workspaceId=${encodeURIComponent(ws.id)}&path=${encodeURIComponent(currentPath || '/')}`);
          if (seq !== listSeq || workspace()?.id !== ws.id) return;
          renderList(data);
        } catch (err) { if (seq === listSeq) setError(err?.message || '列出远端目录失败'); }
      };
      const readFile = async () => {
        const ws = workspace();
        const file = $('#rf-file').value.trim();
        if (!ws || !file) return setError('请选择工作区并填写远端文件路径');
        const seq = ++readSeq;
        loaded = null;
        syncEditor('loading');
        setError('');
        $('#rf-file-label').textContent = file;
        $('#rf-content').value = '读取中…';
        try {
          const data = await apiFetch(`/api/remote-files/read?workspaceId=${encodeURIComponent(ws.id)}&file=${encodeURIComponent(file)}`);
          if (seq !== readSeq || workspace()?.id !== ws.id || $('#rf-file').value.trim() !== file) return;
          if (data.binary) {
            $('#rf-content').value = '';
            $('#rf-file-label').textContent = `${data.file}（二进制，只读）`;
            syncEditor('blocked');
            setError('这是二进制文件，当前编辑器不支持显示或保存');
            return;
          }
          if (data.truncated) {
            $('#rf-content').value = data.content;
            $('#rf-file-label').textContent = `${data.file}（已截断到 512 KB，只读）`;
            syncEditor('blocked');
            setError('文件超过 512 KB，已截断为只读；为避免覆盖丢失后半部分，请勿在此直接保存');
            return;
          }
          $('#rf-file-label').textContent = data.file;
          $('#rf-content').value = data.content;
          loaded = { workspaceId: ws.id, file: data.file || file, sha256: data.sha256 || null };
          syncEditor('loaded');
        } catch (err) {
          if (seq !== readSeq) return;
          $('#rf-content').value = '';
          $('#rf-file-label').textContent = `${file}（读取失败，禁止保存）`;
          syncEditor('blocked');
          setError(err?.message || '读取远端文件失败');
        }
      };
      $('#rf-file').addEventListener('input', () => {
        readSeq += 1;
        const file = $('#rf-file').value.trim();
        const sameLoaded = loaded && loaded.file === file;
        if (!sameLoaded) loaded = null;
        if (editorMode === 'loading' || editorMode === 'blocked') {
          $('#rf-content').value = '';
          $('#rf-file-label').textContent = '';
          syncEditor('draft');
        } else if (editorMode === 'loaded' && !sameLoaded) {
          $('#rf-file-label').textContent = '';
          syncEditor('draft');
        }
      });
      $('#rf-workspace').onchange = async () => {
        const ws = workspace();
        selectedTargetSig = ws ? remoteTargetSignature(ws.remote) : '';
        resetEditor();
        $('#rf-forwards').value = ws ? formatForwards(ws.remote) : '';
        if (ws) { currentPath = ws.remote.cwd || '/'; $('#rf-path-input').value = currentPath; await loadList(); }
      };
      $('#rf-refresh').onclick = () => loadWorkspaces(workspace()?.id || '');
      $('#rf-go').onclick = async () => { currentPath = $('#rf-path-input').value.trim() || '/'; await loadList(); };
      $('#rf-up').onclick = async () => {
        const parent = currentPath.split('/').filter(Boolean).slice(0, -1).join('/');
        currentPath = `/${parent}`;
        $('#rf-path-input').value = currentPath;
        await loadList();
      };
      $('#rf-read').onclick = () => readFile();
      $('#rf-write').onclick = async () => {
        const ws = workspace();
        const file = $('#rf-file').value.trim();
        if (!ws || !file) return setError('请选择工作区并填写远端文件路径');
        if (editorMode === 'loading') return setError('正在读取远端文件，请稍候');
        if (editorMode === 'blocked') return setError('当前文件为只读或读取失败状态，不能直接保存；请重新读取完整文件或使用上传/新建');
        if (loaded && (loaded.workspaceId !== ws.id || loaded.file !== file)) {
          loaded = null;
          syncEditor('draft');
        }
        const saveSeq = readSeq;
        const body = {
          workspaceId: ws.id,
          file,
          content: contentEl.value,
          expectedRemote: {
            kind: ws.remote.kind || '',
            host: ws.remote.host || '',
            user: ws.remote.user || '',
            port: ws.remote.port || null,
            identityFile: ws.remote.identityFile || '',
            cwd: ws.remote.cwd || '',
            container: ws.remote.container || '',
          },
        };
        if (loaded?.sha256) body.expectedHash = loaded.sha256;
        setError('');
        try {
          const result = await apiFetch('/api/remote-files/write', { method: 'POST', body });
          if (saveSeq === readSeq && workspace()?.id === ws.id && $('#rf-file').value.trim() === file && result.sha256) {
            loaded = { workspaceId: ws.id, file: result.file || file, sha256: result.sha256 };
            syncEditor('loaded');
          }
          showToast?.({ tone: 'success', title: '已写入远端文件', text: `${result.file} · ${result.bytes} bytes` });
        } catch (err) { setError(err?.message || '写入远端文件失败'); }
      };
      $('#rf-download').onclick = () => {
        if (editorMode === 'loading' || editorMode === 'blocked') return setError('当前内容不完整或不可编辑，无法下载');
        const file = $('#rf-file').value.trim();
        if (!file || !$('#rf-content').value) return setError('请先读取远端文件');
        const blob = new Blob([$('#rf-content').value], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url; anchor.download = file.split('/').pop() || 'remote.txt';
        document.body.appendChild(anchor); anchor.click(); anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      };
      $('#rf-upload').onchange = async (event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        if (file.size > 2 * 1024 * 1024) { setError('本地文件超过 2 MB 上限'); event.target.value = ''; return; }
        const ws = workspace();
        const uploadSeq = ++readSeq;
        loaded = null;
        syncEditor('loading');
        contentEl.value = '读取本地文件…';
        let text;
        try {
          text = await file.text();
        } catch (err) {
          if (uploadSeq === readSeq) {
            contentEl.value = '';
            syncEditor('draft');
            setError(err?.message || '读取本地文件失败');
          }
          return;
        }
        if (uploadSeq !== readSeq || workspace()?.id !== ws?.id) return;
        syncEditor('upload');
        contentEl.value = text;
        $('#rf-file-label').textContent = `上传内容：${file.name}（保存到目标路径）`;
        if (!$('#rf-file').value.trim() && currentPath) $('#rf-file').value = `${currentPath.replace(/\/$/, '')}/${file.name}`;
      };
      $('#rf-save-forwards').onclick = async () => {
        const ws = workspace();
        if (!ws) return setError('请选择 SSH 工作区');
        setError('');
        try {
          const forwards = parseForwards($('#rf-forwards').value);
          await apiFetch('/api/remote-workspaces', { method: 'POST', body: { id: ws.id, name: ws.name, remote: { ...ws.remote, forwards } } });
          showToast?.({ tone: 'success', title: 'SSH 转发规则已保存', text: '重新打开该 SSH 窗格后生效' });
          await loadWorkspaces(ws.id);
        } catch (err) { setError(err?.message || '保存转发规则失败'); }
      };
      $('#rf-search').onclick = async () => {
        const ws = workspace();
        const q = $('#rf-query').value.trim();
        if (!ws || !q) return setError('请选择工作区并填写搜索关键词');
        const seq = ++searchSeq;
        const requestedPath = currentPath || '/';
        setError('');
        $('#rf-search-results').textContent = '搜索中…';
        try {
          const data = await apiFetch(`/api/remote-files/search?workspaceId=${encodeURIComponent(ws.id)}&path=${encodeURIComponent(requestedPath)}&q=${encodeURIComponent(q)}`);
          if (seq !== searchSeq || workspace()?.id !== ws.id || currentPath !== requestedPath || $('#rf-query').value.trim() !== q) return;
          $('#rf-search-results').innerHTML = data.results?.length
            ? `<table class="data-table"><thead><tr><th>文件:行</th><th>内容</th></tr></thead><tbody>${data.results.map((item) => `<tr><td><code>${esc(item.file)}:${esc(item.line)}</code></td><td>${esc(item.text)}</td></tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">没有匹配结果。</p>';
        } catch (err) {
          if (seq !== searchSeq) return;
          $('#rf-search-results').textContent = '';
          setError(err?.message || '搜索远端文件失败');
        }
      };
      $('#rf-add').onclick = async () => {
        setError('');
        try {
          const remote = {
            kind: 'ssh',
            host: $('#rf-new-host').value.trim(), user: $('#rf-new-user').value.trim(),
            port: Number($('#rf-new-port').value) || null,
            identityFile: $('#rf-new-identity').value.trim(),
            cwd: $('#rf-new-cwd').value.trim(),
            forwards: parseForwards($('#rf-new-forwards').value),
          };
          const data = await apiFetch('/api/remote-workspaces', { method: 'POST', body: { name: $('#rf-new-name').value.trim() || undefined, remote } });
          showToast?.({ tone: 'success', title: 'SSH 工作区已保存' });
          await loadWorkspaces(data.workspace?.id || '');
        } catch (err) { setError(err?.message || '保存 SSH 工作区失败'); }
      };
      syncEditor('draft');
      loadWorkspaces(initialWorkspaceId).catch((err) => setError(err?.message || '加载失败'));
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'remote-files',
      group: 'tasks',
      title: '远程文件与端口转发…',
      keywords: 'ssh sftp remote files forwarding tunnel -L -R -D 远程 文件 转发 隧道',
      hint: '管理 SSH 端口转发规则，浏览、搜索、编辑与传输远端文件',
      run: () => openRemoteFiles(context()),
    },
  ];
}
