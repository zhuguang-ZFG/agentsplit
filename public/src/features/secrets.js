// F-12: local credential vault status (secrets migrate automatically on startup).

async function openSecretVault(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader('凭证保险箱', '设置中的 Webhook 等凭据自动写入本机受保护存储；不导出明文，不需要环境变量或手工迁移')}
      <div class="modal-body">
        <div class="form-error" id="sv-error" hidden></div>
        <p class="au-muted">Windows 使用当前用户 DPAPI 保护；其他平台使用仅当前用户可读的本机密钥文件（AES-256-GCM）。旧版明文设置会在启动时自动迁移。</p>
        <div id="sv-status" class="au-muted">加载中…</div>
        <div class="au-actions"><button class="btn" id="sv-refresh" type="button">刷新状态</button></div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#sv-error');
      const load = async () => {
        error.hidden = true;
        try {
          const data = await apiFetch('/api/secrets/status');
          $('#sv-status').innerHTML = `<table class="data-table"><tbody>
            <tr><th>保护方式</th><td><code>${esc(data.protection)}</code></td></tr>
            <tr><th>存储文件</th><td><code>${esc(data.file)}</code></td></tr>
            <tr><th>已保护条目</th><td>${esc(String(data.count ?? 0))}</td></tr>
            ${data.error ? `<tr><th>状态</th><td>${esc(data.error)}</td></tr>` : ''}
          </tbody></table>`;
        } catch (err) {
          error.textContent = err?.message || '读取保险箱状态失败';
          error.hidden = false;
        }
      };
      $('#sv-refresh').onclick = () => { void load(); showToast?.({ tone: 'info', title: '已刷新保险箱状态' }); };
      load();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'secret-vault',
      group: 'insight',
      title: '凭证保险箱…',
      keywords: 'secret vault credential dpapi webhook token 凭证 保险箱 密钥 安全',
      hint: '查看本机受保护凭据存储的保护方式、位置和自动迁移状态（不显示明文）',
      run: () => openSecretVault(context()),
    },
  ];
}
