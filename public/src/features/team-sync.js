// F-16: signed team template/layout/settings sync through a user-selected Git remote.

async function openTeamSync(context) {
  const { openModal, modalHeader, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader('团队模板与配置同步', '通过你选择的 Git 远端/分支交换安全白名单设置与布局模板；快照有校验和与 Ed25519 签名，首次导入需核对并信任公钥指纹')}
      <div class="modal-body">
        <div class="form-error" id="ts-error" hidden></div>
        <div class="au-section">
          <div class="au-section-head"><h3>同步目标</h3><span id="ts-key" class="au-muted"></span></div>
          <div class="au-form-grid">
            <label class="au-field is-wide">Git 远端<input class="text-input" id="ts-remote" placeholder="https://github.com/org/team-config.git 或 /path/to/repo" /></label>
            <label class="au-field">分支<input class="text-input" id="ts-branch" value="main" /></label>
          </div>
          <div class="au-actions">
            <button class="btn" id="ts-preview" type="button">获取并预览</button>
            <button class="btn btn-primary" id="ts-import" type="button">信任并导入</button>
            <button class="btn btn-primary" id="ts-publish" type="button">发布并推送</button>
          </div>
          <p class="au-muted">发布只包含安全白名单设置与去除命令/本地路径的布局模板，不包含 Webhook、SSH 凭证、API Key 或密钥库内容。</p>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>预览</h3></div>
          <pre id="ts-preview-result" class="ad-result" hidden></pre>
        </div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#ts-error');
      const setError = (msg = '') => { error.textContent = msg; error.hidden = !msg; };
      let preview = null;
      const target = () => ({ remote: $('#ts-remote').value.trim(), branch: $('#ts-branch').value.trim() || 'main' });
      const show = (value) => {
        $('#ts-preview-result').hidden = false;
        $('#ts-preview-result').textContent = JSON.stringify(value, null, 2);
      };
      apiFetch('/api/team-sync/status').then((data) => {
        $('#ts-key').textContent = `本机签名指纹：${data.keyFingerprint}`;
      }).catch(() => {});
      $('#ts-preview').onclick = async () => {
        setError('');
        try {
          preview = await apiFetch('/api/team-sync/preview', { method: 'POST', body: target() });
          show({
            fingerprint: preview.fingerprint, trusted: preview.trusted, signatureOk: preview.signatureOk,
            checksum: preview.checksum, exportedAt: preview.exportedAt, diff: preview.diff,
            signerPublicKey: preview.signerPublicKey,
            payload: { settings: Object.keys(preview.payload?.settings || {}), templates: preview.payload?.templates?.map((item) => item.name) || [] },
          });
          showToast?.({ tone: preview.trusted ? 'success' : 'warning', title: preview.trusted ? '快照签名有效且已信任' : '快照签名有效，但需要你核对公钥指纹', text: preview.fingerprint });
        } catch (err) { setError(err?.message || '获取团队快照失败'); }
      };
      $('#ts-import').onclick = async () => {
        setError('');
        try {
          if (!preview) preview = await apiFetch('/api/team-sync/preview', { method: 'POST', body: target() });
          const result = await apiFetch('/api/team-sync/import', {
            method: 'POST',
            body: { ...target(), confirm: true, trustFingerprint: preview.trusted ? undefined : preview.fingerprint },
          });
          show(result);
          showToast?.({ tone: 'success', title: '团队配置已导入', text: `模板 +${result.templates?.added || 0} / 更新 ${result.templates?.updated || 0}` });
        } catch (err) { setError(err?.message || '导入失败'); }
      };
      $('#ts-publish').onclick = async () => {
        setError('');
        if (!globalThis.confirm?.('发布并推送到所选远端分支？这会把团队配置写入该 Git 仓库。')) return;
        try {
          const result = await apiFetch('/api/team-sync/publish', { method: 'POST', body: { ...target(), confirm: true, push: true } });
          show(result);
          showToast?.({ tone: 'success', title: '团队快照已发布并推送', text: result.commit?.slice(0, 12) || '' });
        } catch (err) { setError(err?.message || '发布失败'); }
      };
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'team-sync',
      group: 'tasks',
      title: '团队模板与配置同步…',
      keywords: 'team sync git remote template settings share snapshot signature 团队 模板 同步 配置 签名',
      hint: '通过 Git 远端发布或导入带校验和/签名的团队布局模板与安全白名单设置',
      run: () => openTeamSync(context()),
    },
  ];
}
