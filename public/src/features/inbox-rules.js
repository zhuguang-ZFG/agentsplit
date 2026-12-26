// F-07: persistent attention rules, event history and unread/resolved state.

const KIND_LABELS = {
  '': '任意状态',
  error: '执行失败',
  auth: '需要登录',
  permission: '等待审批',
  question: '等待回答',
  blocked: '等待输入',
};

function fmtTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

async function openInboxRules(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader('通知规则与待处理历史', '把真实出现的待处理/失败事件按 Agent、工程、关键词或状态归档、静音、通知或记录历史')}
      <div class="modal-body">
        <div class="form-error" id="ir-error" hidden></div>
        <div class="au-section">
          <div class="au-section-head"><h3>新建规则</h3><span class="au-muted">同一事件在多个窗口只记录一次</span></div>
          <div class="au-form-grid">
            <label class="au-field">规则名称<input class="text-input" id="ir-name" maxlength="120" placeholder="例如：构建失败通知" /></label>
            <label class="au-field">匹配 Agent（可选）<input class="text-input" id="ir-agent" maxlength="120" placeholder="包含即匹配" /></label>
            <label class="au-field">匹配工程路径（可选）<input class="text-input" id="ir-project" maxlength="500" /></label>
            <label class="au-field">关键词（可选）<input class="text-input" id="ir-keyword" maxlength="200" placeholder="错误详情/标题包含" /></label>
            <label class="au-field">事件状态<select class="text-input" id="ir-kind">${Object.entries(KIND_LABELS).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
            <label class="au-field-inline"><span><input type="checkbox" id="ir-enabled" checked /> 启用</span></label>
            <label class="au-field-inline"><span><input type="checkbox" id="ir-mute" /> 静音（不通知）</span></label>
            <label class="au-field-inline"><span><input type="checkbox" id="ir-system" checked /> 系统通知</span></label>
            <label class="au-field-inline"><span><input type="checkbox" id="ir-webhook" /> Webhook 通知</span></label>
          </div>
          <div class="au-actions"><button class="btn btn-primary" id="ir-create" type="button">保存规则</button></div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>规则</h3><span id="ir-rules-count" class="au-muted"></span></div>
          <div id="ir-rules">加载中…</div>
        </div>
        <div class="au-section">
          <div class="au-section-head">
            <h3>事件历史</h3>
            <div class="au-actions">
              <select class="text-input" id="ir-history-filter" aria-label="按状态筛选事件历史"><option value="">全部</option><option value="unread">未读</option><option value="unresolved">未解决</option><option value="resolved">已解决</option></select>
              <button class="btn btn-ghost" id="ir-read-all" type="button">全部标为已读</button>
            </div>
          </div>
          <div id="ir-history">加载中…</div>
        </div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#ir-error');
      const setError = (msg = '') => { error.textContent = msg; error.hidden = !msg; };
      let rules = [];
      let history = [];
      const load = async () => {
        setError('');
        try {
          const [rulesData, historyData] = await Promise.all([
            apiFetch('/api/inbox/rules'),
            apiFetch(`/api/inbox/history${$('#ir-history-filter').value ? `?status=${encodeURIComponent($('#ir-history-filter').value)}` : ''}`),
          ]);
          rules = rulesData.rules || [];
          history = historyData.history || [];
          $('#ir-rules-count').textContent = `${rules.length} 条`;
          $('#ir-rules').innerHTML = rules.length
            ? `<table class="data-table"><thead><tr><th>名称</th><th>匹配</th><th>动作</th><th>状态</th><th></th></tr></thead><tbody>${rules.map((rule) => `
              <tr>
                <td><strong>${esc(rule.name)}</strong></td>
                <td>${esc([rule.match?.agent && `Agent=${rule.match.agent}`, rule.match?.project && `工程=${rule.match.project}`, rule.match?.keyword && `关键词=${rule.match.keyword}`, rule.match?.kind && `状态=${KIND_LABELS[rule.match.kind] || rule.match.kind}`].filter(Boolean).join('；'))}</td>
                <td>${esc([rule.actions?.mute && '静音', rule.actions?.system !== false && '系统通知', rule.actions?.webhook && 'Webhook'].filter(Boolean).join(' / ') || '仅记录')}</td>
                <td>${rule.enabled ? '已启用' : '已停用'}</td>
                <td><div class="au-actions">
                  <button class="btn btn-ghost" type="button" data-ir-toggle="${esc(rule.id)}">${rule.enabled ? '停用' : '启用'}</button>
                  <button class="btn btn-ghost" type="button" data-ir-delete="${esc(rule.id)}">删除</button>
                </div></td>
              </tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">还没有规则。未命中任何规则的真实待处理事件会被忽略，不会伪造通知。</p>';
          $('#ir-history').innerHTML = history.length
            ? `<table class="data-table"><thead><tr><th>事项</th><th>工程</th><th>规则</th><th>时间</th><th>状态</th><th></th></tr></thead><tbody>${history.map((item) => `
              <tr>
                <td><strong>${esc(KIND_LABELS[item.kind] || item.kind)}</strong><div class="au-dim">${esc(item.agent || item.paneId || '—')}${item.detail ? ` · ${esc(item.detail)}` : ''}</div></td>
                <td><code>${esc(item.project || '—')}</code></td>
                <td>${esc((item.ruleNames || []).join('、') || '—')}${item.muted ? ' · 静音' : ''}</td>
                <td>${esc(fmtTime(item.at))}</td>
                <td>${item.resolved ? '已解决' : item.read ? '已读' : '未读'}</td>
                <td><div class="au-actions">
                  ${item.read ? '' : `<button class="btn btn-ghost" type="button" data-ir-read="${esc(item.id)}">标为已读</button>`}
                  <button class="btn ${item.resolved ? 'btn-ghost' : 'btn-primary'}" type="button" data-ir-resolve="${esc(item.id)}">${item.resolved ? '重新打开' : '标为已解决'}</button>
                </div></td>
              </tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">还没有匹配的记录。</p>';
          modal.querySelectorAll('[data-ir-toggle]').forEach((button) => {
            button.onclick = async () => {
              const rule = rules.find((item) => item.id === button.dataset.irToggle);
              if (!rule) return;
              try {
                await apiFetch(`/api/inbox/rules/${encodeURIComponent(rule.id)}`, { method: 'PATCH', body: { ...rule, enabled: !rule.enabled } });
                await load();
              } catch (err) { setError(err?.message || '更新规则失败'); }
            };
          });
          modal.querySelectorAll('[data-ir-delete]').forEach((button) => {
            button.onclick = async () => {
              if (!globalThis.confirm?.('删除这条通知规则？')) return;
              try {
                await apiFetch(`/api/inbox/rules/${encodeURIComponent(button.dataset.irDelete)}`, { method: 'DELETE' });
                await load();
              } catch (err) { setError(err?.message || '删除规则失败'); }
            };
          });
          modal.querySelectorAll('[data-ir-read]').forEach((button) => {
            button.onclick = async () => {
              try {
                await apiFetch(`/api/inbox/history/${encodeURIComponent(button.dataset.irRead)}`, { method: 'POST', body: { read: true } });
                await load();
              } catch (err) { setError(err?.message || '标记失败'); }
            };
          });
          modal.querySelectorAll('[data-ir-resolve]').forEach((button) => {
            button.onclick = async () => {
              const item = history.find((entry) => entry.id === button.dataset.irResolve);
              if (!item) return;
              try {
                await apiFetch(`/api/inbox/history/${encodeURIComponent(item.id)}`, { method: 'POST', body: { resolved: !item.resolved, read: true } });
                await load();
              } catch (err) { setError(err?.message || '更新记录失败'); }
            };
          });
        } catch (err) {
          setError(err?.message || '加载通知规则失败');
        }
      };
      $('#ir-history-filter').onchange = () => load();
      $('#ir-read-all').onclick = async () => {
        try { await apiFetch('/api/inbox/history/read-all', { method: 'POST', body: {} }); await load(); }
        catch (err) { setError(err?.message || '操作失败'); }
      };
      $('#ir-create').onclick = async () => {
        setError('');
        try {
          const rule = {
            name: $('#ir-name').value.trim(),
            enabled: $('#ir-enabled').checked,
            match: {
              agent: $('#ir-agent').value.trim(),
              project: $('#ir-project').value.trim(),
              keyword: $('#ir-keyword').value.trim(),
              kind: $('#ir-kind').value,
            },
            actions: { mute: $('#ir-mute').checked, system: $('#ir-system').checked, webhook: $('#ir-webhook').checked },
          };
          if (!rule.name) throw new Error('请填写规则名称');
          if (!rule.match.agent && !rule.match.project && !rule.match.keyword && !rule.match.kind) throw new Error('至少填写一个匹配条件');
          await apiFetch('/api/inbox/rules', { method: 'POST', body: rule });
          showToast?.({ tone: 'success', title: '通知规则已保存' });
          $('#ir-name').value = '';
          await load();
        } catch (err) { setError(err?.message || '保存规则失败'); }
      };
      load();
    },
  });
}

export function onInboxRuleMessage(payload, { notifySystem, showToast } = {}) {
  const event = payload?.event;
  if (!event || event.muted) return;
  const title = `待处理事项：${event.agent || event.paneId || 'Agent'}`;
  const body = `${event.project || ''}${event.detail ? ` · ${event.detail}` : ''}`.slice(0, 500);
  if (payload.system !== false && typeof notifySystem === 'function') {
    try { notifySystem(title, body, { paneId: event.paneId || null }); return; } catch { /* fall back to toast */ }
  }
  if (payload.system !== false) showToast?.({ title, text: body, tone: event.kind === 'error' ? 'error' : 'blocked' });
}

export function commands(context) {
  return [
    {
      id: 'inbox-rules',
      group: 'review',
      title: '通知规则与待处理历史…',
      keywords: 'inbox rules notify attention mute history unread 通知 规则 待处理 历史 静音',
      hint: '按 Agent/工程/关键词/状态匹配待处理事件，持久化未读与解决状态，并发送系统或 Webhook 通知',
      run: () => openInboxRules(context()),
    },
  ];
}
