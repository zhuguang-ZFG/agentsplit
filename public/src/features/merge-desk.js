// F-08: interactive three-way merge/rebase conflict desk.

function fmtStatus(status) {
  const operation = status?.operation || '';
  const count = status?.conflictCount ?? 0;
  return operation ? `${operation} 进行中 · ${count} 个冲突` : `没有进行中的合并 · ${count} 个冲突`;
}

async function openMergeDesk(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast, projectPath } = context;
  openModal({
    html: `${modalHeader('三方冲突解决台', '解决本地 merge / rebase / cherry-pick 冲突；保存即暂存，解决后继续，失败可安全中止并恢复')}
      <div class="modal-body">
        <div class="form-error" id="md-error" hidden></div>
        <label class="au-field">工作区根目录<input class="text-input" id="md-path" value="${esc(projectPath || '')}" /></label>
        <div class="au-actions">
          <button class="btn" id="md-refresh" type="button">刷新</button>
          <button class="btn" id="md-abort" type="button">中止操作</button>
          <button class="btn btn-primary" id="md-continue" type="button">继续提交</button>
        </div>
        <p class="au-muted" id="md-summary">加载中…</p>
        <div class="au-form-grid">
          <label class="au-field">冲突文件<select class="text-input" id="md-file"></select></label>
          <div class="au-actions">
            <button class="btn" id="md-use-ours" type="button">采用 Ours</button>
            <button class="btn" id="md-use-theirs" type="button">采用 Theirs</button>
            <button class="btn" id="md-use-both" type="button">两边都保留</button>
            <button class="btn btn-primary" id="md-save" type="button">保存并暂存</button>
            <button class="btn btn-ghost" id="md-delete" type="button">删除文件</button>
          </div>
          <label class="au-field is-wide">解决结果（编辑后保存并 git add）<textarea class="text-input" id="md-working" rows="14" spellcheck="false"></textarea></label>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>三方内容</h3><span class="au-muted">BASE / OURS / THEIRS</span></div>
          <div class="au-form-grid">
            <label class="au-field">BASE（共同祖先）<textarea class="text-input" id="md-base" rows="8" readonly></textarea></label>
            <label class="au-field">OURS（当前分支）<textarea class="text-input" id="md-ours" rows="8" readonly></textarea></label>
            <label class="au-field is-wide">THEIRS（合入分支）<textarea class="text-input" id="md-theirs" rows="8" readonly></textarea></label>
          </div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>解决后验证</h3></div>
          <label class="au-field">验收命令（每行一条；留空自动推断）<textarea class="text-input" id="md-commands" rows="3" placeholder="npm test"></textarea></label>
          <div class="au-actions"><button class="btn" id="md-verify" type="button">验证当前工作区</button></div>
          <pre id="md-result" class="ad-result" hidden></pre>
        </div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#md-error');
      const setError = (msg = '') => { error.textContent = msg; error.hidden = !msg; };
      let status = null;
      let revision = 0;
      let saving = null;
      let staged = null;
      const drafts = new Map();
      let displayed = null;
      const rememberDraft = () => {
        const editor = $('#md-working');
        if (displayed && !editor.readOnly) {
          drafts.set(displayed.file, { hash: displayed.hash, content: editor.value });
        }
      };
      const current = () => (status?.conflicts || []).find((item) => item.file === $('#md-file').value);
      const completeText = (side) => Boolean(side?.exists && !side.binary && !side.truncated);
      const setEditor = (content, editable) => {
        const editor = $('#md-working');
        editor.value = editable ? content : '';
        editor.readOnly = !editable;
        editor.placeholder = editable ? '' : '无法完整显示工作文件，请选择可用的完整文本或在外部解决冲突';
        $('#md-save').disabled = !editable;
      };
      const renderFile = () => {
        $('#md-abort').disabled = !status?.operation;
        $('#md-continue').disabled = !status?.operation || Boolean(status.conflictCount);
        const item = current();
        const ours = completeText(item?.ours);
        const theirs = completeText(item?.theirs);
        $('#md-use-ours').disabled = !ours;
        $('#md-use-theirs').disabled = !theirs;
        $('#md-use-both').disabled = !ours || !theirs;
        $('#md-delete').disabled = !item;
        displayed = item;
        const draft = drafts.get(item?.file);
        if (draft && draft.hash === item.hash) setEditor(draft.content, true);
        else setEditor(item?.working.content, completeText(item?.working));
        const locked = saving || staged;
        if (locked) {
          for (const id of ['#md-save', '#md-delete', '#md-abort', '#md-continue']) $(id).disabled = true;
          if (locked.file === item?.file) {
            $('#md-working').readOnly = true;
            for (const id of ['#md-use-ours', '#md-use-theirs', '#md-use-both']) $(id).disabled = true;
          }
        }
        for (const id of ['#md-base', '#md-ours', '#md-theirs']) $(id).value = '';
        if (!item) {
          $('#md-working').placeholder = !status ? '' : status.operation ? '所有冲突已解决，可以点击「继续提交」' : '当前没有冲突';
          return;
        }
        $('#md-base').value = item.base.exists ? item.base.content : '(文件不存在)';
        $('#md-ours').value = item.ours.exists ? item.ours.content : '(文件不存在)';
        $('#md-theirs').value = item.theirs.exists ? item.theirs.content : '(文件不存在)';
      };
      const clearWorkspace = () => {
        saving = null;
        staged = null;
        revision++;
        drafts.clear();
        status = null;
        $('#md-file').innerHTML = '';
        $('#md-summary').textContent = '';
        $('#md-result').hidden = true;
        setError('');
        renderFile();
      };
      const load = async (owner = null) => {
        if (saving && saving !== owner) return;
        const request = ++revision;
        setError('');
        try {
          const next = await apiFetch(`/api/merge-desk/status?path=${encodeURIComponent($('#md-path').value.trim())}`);
          if (request !== revision) return;
          rememberDraft();
          if (saving === owner) saving = null;
          if (staged) drafts.delete(staged.file);
          staged = null;
          const selected = displayed?.file;
          status = next;
          $('#md-summary').textContent = `${fmtStatus(status)} · ${status.path}`;
          $('#md-file').innerHTML = (status.conflicts || []).map((item) => `<option value="${esc(item.file)}">${esc(item.file)}${item.working.exists ? '' : '（已删除）'}</option>`).join('');
          if (status.conflicts?.some((item) => item.file === selected)) $('#md-file').value = selected;
          else if (selected) drafts.delete(selected);
          renderFile();
        } catch (err) {
          if (request === revision) setError(staged ? '已暂存，读取冲突状态失败，请点击刷新后继续' : err?.message || '读取冲突状态失败');
        }
      };
      const resolve = async (payload) => {
        if (saving || staged) return;
        const item = current();
        if (!item) return setError('请选择冲突文件');
        revision++;
        rememberDraft();
        saving = item;
        renderFile();
        setError('');
        try {
          const result = await apiFetch('/api/merge-desk/resolve', {
            method: 'POST',
            body: { path: status.path, file: item.file, expectedHash: item.hash, ...payload },
          });
          if (saving !== item) return;
          staged = item;
          showToast?.({ tone: 'success', title: '已暂存解决结果', text: `剩余 ${result.conflictCount} 个冲突` });
          await load(item);
        } catch (err) {
          if (saving === item) setError(err?.message || '保存解决结果失败');
        } finally {
          if (saving === item) {
            rememberDraft();
            saving = null;
            renderFile();
          }
        }
      };
      const action = async (verb) => {
        if (!status?.operation) return;
        const request = ++revision;
        setError('');
        try {
          const result = await apiFetch('/api/merge-desk/action', { method: 'POST', body: { path: status.path, action: verb } });
          if (request !== revision) return;
          showToast?.({ tone: 'success', title: verb === 'abort' ? '已中止合并操作' : '已继续并完成操作' });
          drafts.clear();
          status = result;
          $('#md-summary').textContent = `${fmtStatus(status)} · ${status.path}`;
          $('#md-file').innerHTML = (status.conflicts || []).map((item) => `<option value="${esc(item.file)}">${esc(item.file)}</option>`).join('');
          renderFile();
        } catch (err) {
          if (request === revision) setError(err?.message || '操作失败');
        }
      };
      $('#md-path').oninput = clearWorkspace;
      $('#md-file').onchange = () => { rememberDraft(); renderFile(); };
      $('#md-refresh').onclick = () => load();
      for (const side of ['ours', 'theirs']) {
        $('#md-use-' + side).onclick = () => {
          const version = current()?.[side];
          if (completeText(version)) setEditor(version.content, true);
        };
      }
      $('#md-use-both').onclick = () => {
        const item = current();
        if (!completeText(item?.ours) || !completeText(item?.theirs)) return;
        const { ours, theirs } = item;
        setEditor(ours.content + (ours.content ? '\n' : '') + theirs.content, true);
      };
      $('#md-save').onclick = () => resolve({ content: $('#md-working').value });
      $('#md-delete').onclick = () => {
        if (globalThis.confirm?.('从解决结果中删除这个文件？')) resolve({ delete: true });
      };
      $('#md-abort').onclick = () => action('abort');
      $('#md-continue').onclick = () => action('continue');
      $('#md-verify').onclick = async () => {
        const request = revision;
        setError('');
        try {
          const commands = $('#md-commands').value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
          const result = await apiFetch('/api/merge-desk/verify', { method: 'POST', body: { path: $('#md-path').value.trim(), commands } });
          if (request !== revision) return;
          $('#md-result').hidden = false;
          $('#md-result').textContent = JSON.stringify(result, null, 2);
          showToast?.({ tone: result.ok ? 'success' : 'warning', title: result.ok ? '验证通过' : '验证未通过' });
        } catch (err) {
          if (request === revision) setError(err?.message || '验证失败');
        }
      };
      renderFile();
      load();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'merge-desk',
      group: 'git',
      title: '三方冲突解决台…',
      keywords: 'merge conflict rebase cherry-pick ours theirs base resolve 冲突 合并 解决',
      hint: '查看 base/ours/theirs，选择或编辑解决方案，暂存后继续合并并在解决后运行验证',
      run: () => openMergeDesk(context()),
    },
  ];
}
