// Extracted from app.js: GitHub notifications modal.

export function openNotificationsModal({
  openModal,
  modalHeader,
  esc,
  state,
  apiFetch,
  showToast,
  openExternal,
  loadNotificationMuteRules,
  isNotificationMuted,
  NOTIFICATION_REASON_TEXT,
  formatRelativeTime,
  updateNotificationsBadge,
  saveNotificationMuteRules,
  openNotificationInApp,
}) {
  const html = `
    ${modalHeader('GitHub 通知', '未读通知与订阅更新（gh api notifications）')}
    <div class="modal-body">
      <div class="gh-project-toolbar">
        <div class="gh-project-path" id="notifications-summary">正在读取 GitHub 通知…</div>
        <div class="gh-diff-actions">
          <button class="btn btn-mini" type="button" id="notifications-refresh">刷新</button>
          <button class="btn btn-mini" type="button" id="notifications-mark-read">全部标为已读</button>
          <button class="btn btn-mini" type="button" id="notifications-open-all">在 GitHub 打开</button>
        </div>
      </div>
      <div class="notify-filters">
        <input class="text-input" id="notifications-filter" type="text" placeholder="过滤标题 / 仓库 / 原因…" autocomplete="off" spellcheck="false" />
        <select class="text-input" id="notifications-repo" aria-label="按仓库过滤"><option value="">全部仓库</option></select>
        <select class="text-input" id="notifications-type" aria-label="按类型过滤"><option value="">全部类型</option></select>
        <select class="text-input" id="notifications-reason" aria-label="按原因过滤"><option value="">全部原因</option></select>
      </div>
      <details class="notify-mute">
        <summary>静音规则（<span id="notify-mute-count">0</span>）</summary>
        <div class="notify-mute-add">
          <select class="text-input" id="notify-mute-kind" aria-label="静音规则类型">
            <option value="repo">仓库</option>
            <option value="type">通知类型</option>
            <option value="reason">原因</option>
          </select>
          <input class="text-input" id="notify-mute-value" type="text" placeholder="例如 acme/app、PullRequest、ci_activity" autocomplete="off" spellcheck="false" />
          <button class="btn btn-mini" type="button" id="notify-mute-add">添加静音</button>
        </div>
        <div id="notify-mute-list" class="notify-mute-list"></div>
      </details>
      <div id="notifications-list"><div class="project-empty">正在读取 GitHub 通知…</div></div>
    </div>
    <div class="modal-foot">
      <span class="foot-spacer"></span>
      <button class="btn btn-primary" type="button" data-modal-close>关闭</button>
    </div>`;
  openModal({
    html,
    onMount(modal) {
      const summaryEl = modal.querySelector('#notifications-summary');
      const listEl = modal.querySelector('#notifications-list');
      const refreshBtn = modal.querySelector('#notifications-refresh');
      const markReadBtn = modal.querySelector('#notifications-mark-read');
      const openAllBtn = modal.querySelector('#notifications-open-all');
      const filterInput = modal.querySelector('#notifications-filter');
      const repoSelect = modal.querySelector('#notifications-repo');
      const typeSelect = modal.querySelector('#notifications-type');
      const reasonSelect = modal.querySelector('#notifications-reason');
      const muteKindEl = modal.querySelector('#notify-mute-kind');
      const muteValueEl = modal.querySelector('#notify-mute-value');
      const muteAddBtn = modal.querySelector('#notify-mute-add');
      const muteListEl = modal.querySelector('#notify-mute-list');
      const muteCountEl = modal.querySelector('#notify-mute-count');
      let seq = 0;
      let data = state.githubNotifications;
      let muteRules = loadNotificationMuteRules();
      let queryText = '';
      let repoFilter = '';
      let typeFilter = '';
      let reasonFilter = '';
      const syncFilterOptions = () => {
        const items = Array.isArray(data?.notifications) ? data.notifications : [];
        const repos = [...new Set(items.map((item) => item.repository).filter(Boolean))].sort((a, b) => a.localeCompare(b));
        const types = [...new Set(items.map((item) => item.type).filter(Boolean))].sort((a, b) => a.localeCompare(b));
        const reasons = [...new Set(items.map((item) => item.reason).filter(Boolean))];
        repoSelect.innerHTML =
          '<option value="">全部仓库</option>' +
          repos.map((repo) => `<option value="${esc(repo)}">${esc(repo)}</option>`).join('');
        typeSelect.innerHTML =
          '<option value="">全部类型</option>' +
          types.map((type) => `<option value="${esc(type)}">${esc(type)}</option>`).join('');
        reasonSelect.innerHTML =
          '<option value="">全部原因</option>' +
          reasons
            .map(
              (reason) =>
                `<option value="${esc(reason)}">${esc(NOTIFICATION_REASON_TEXT[reason] || reason)}</option>`,
            )
            .join('');
        if (!repos.includes(repoFilter)) repoFilter = '';
        if (!types.includes(typeFilter)) typeFilter = '';
        if (!reasons.includes(reasonFilter)) reasonFilter = '';
        repoSelect.value = repoFilter;
        typeSelect.value = typeFilter;
        reasonSelect.value = reasonFilter;
      };
      const renderMuteRules = () => {
        if (muteCountEl) muteCountEl.textContent = String(muteRules.length);
        if (!muteListEl) return;
        const labels = { repo: '仓库', type: '类型', reason: '原因' };
        muteListEl.innerHTML = muteRules.length
          ? muteRules
              .map(
                (rule, index) =>
                  `<span class="notify-mute-chip">${esc(labels[rule.kind] || rule.kind)}: ${esc(rule.value)}<button type="button" data-remove-mute="${index}" title="移除静音规则" aria-label="移除静音规则">×</button></span>`,
              )
              .join('')
          : '<span class="gh-meta-sub">暂无静音规则</span>';
      };
      const filteredItems = () => {
        const items = Array.isArray(data?.notifications) ? data.notifications : [];
        const needle = queryText.trim().toLowerCase();
        return items.filter((item) => {
          if (isNotificationMuted(item, muteRules)) return false;
          if (repoFilter && item.repository !== repoFilter) return false;
          if (typeFilter && item.type !== typeFilter) return false;
          if (reasonFilter && item.reason !== reasonFilter) return false;
          if (!needle) return true;
          const haystack = `${item.title} ${item.repository} ${item.reason} ${
            NOTIFICATION_REASON_TEXT[item.reason] || ''
          } ${item.type}`.toLowerCase();
          return haystack.includes(needle);
        });
      };
      const render = () => {
        if (!modal.isConnected) return;
        const info = data || {};
        const items = Array.isArray(info.notifications) ? info.notifications : [];
        const unread = Number(info.unreadCount) || 0;
        markReadBtn.disabled = !items.length || unread <= 0;
        renderMuteRules();
        if (info.error) {
          summaryEl.textContent = '读取通知出错';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(info.error)}</div>`;
          return;
        }
        if (info.authenticated === false) {
          summaryEl.textContent = '未登录 GitHub CLI';
          listEl.innerHTML = `<div class="gh-notice">${esc(info.reason || '登录 GitHub CLI（gh auth login）后可查看通知')}</div>`;
          return;
        }
        const mutedCount = items.filter((item) => isNotificationMuted(item, muteRules)).length;
        const visible = filteredItems();
        const filtering = Boolean(queryText.trim() || repoFilter || typeFilter || reasonFilter);
        summaryEl.textContent = filtering
          ? `${unread} 条未读 · 显示 ${visible.length} / ${items.length} 条${mutedCount ? ` · 已静音 ${mutedCount}` : ''}`
          : `${unread} 条未读 · 共 ${items.length} 条${mutedCount ? ` · 已静音 ${mutedCount}` : ''}`;
        if (!items.length) {
          listEl.innerHTML = '<div class="project-empty">暂无未读通知</div>';
          return;
        }
        if (!visible.length) {
          listEl.innerHTML = `<div class="project-empty">${mutedCount === items.length ? '所有通知均已被静音规则隐藏' : '没有符合过滤条件的通知'}</div>`;
          return;
        }
        listEl.innerHTML = `<div class="gh-list">${visible
          .map(
            (item) => `
          <div class="gh-row gh-notify-row" role="button" tabindex="0" data-notify-url="${esc(item.url)}" title="${esc(item.url)}">
            <span class="gh-row-dot ${item.unread ? 'is-running' : 'is-issue'}">${item.unread ? '●' : '○'}</span>
            <span class="gh-row-main">
              <span class="gh-row-title">${esc(item.title)}<span class="gh-label">${esc(NOTIFICATION_REASON_TEXT[item.reason] || item.reason || '通知')}</span>${item.unread ? '<span class="gh-draft">未读</span>' : ''}</span>
              <span class="gh-row-sub">${esc(item.repository || 'GitHub')}${item.type ? ` · ${esc(item.type)}` : ''}${item.updatedAt ? ` · ${esc(formatRelativeTime(item.updatedAt))}` : ''}</span>
            </span>
            <button class="btn btn-mini notify-read-btn" type="button" data-notify-read="${esc(item.id)}" title="标为已读">标为已读</button>
            <span class="gh-row-arrow">↗</span>
          </div>`,
          )
          .join('')}</div>`;
      };
      const load = async (force = true) => {
        const current = ++seq;
        refreshBtn.disabled = true;
        listEl.innerHTML = '<div class="project-empty">正在读取 GitHub 通知…</div>';
        try {
          const result = await apiFetch(`/api/github/notifications${force ? '?refresh=1' : ''}`);
          if (current !== seq || !modal.isConnected) return;
          data = result || {};
          state.githubNotifications = data;
          updateNotificationsBadge();
          syncFilterOptions();
          render();
        } catch (err) {
          if (current !== seq || !modal.isConnected) return;
          summaryEl.textContent = '读取通知出错';
          listEl.innerHTML = `<div class="gh-notice is-error">${esc(err?.message || '读取 GitHub 通知失败')}</div>`;
        } finally {
          if (current === seq && modal.isConnected) refreshBtn.disabled = false;
        }
      };
      refreshBtn.addEventListener('click', () => load(true));
      markReadBtn.addEventListener('click', async () => {
        markReadBtn.disabled = true;
        try {
          await apiFetch('/api/github/notifications/read', { method: 'POST', body: {} });
          showToast({ tone: 'success', title: '已全部标为已读', timeout: 2600 });
          await load(true);
        } catch (err) {
          markReadBtn.disabled = false;
          showToast({ tone: 'error', title: '标记已读失败', text: err?.message || '未知错误' });
        }
      });
      filterInput.addEventListener('input', () => {
        queryText = filterInput.value;
        render();
      });
      repoSelect.addEventListener('change', () => {
        repoFilter = repoSelect.value;
        render();
      });
      typeSelect.addEventListener('change', () => {
        typeFilter = typeSelect.value;
        render();
      });
      reasonSelect.addEventListener('change', () => {
        reasonFilter = reasonSelect.value;
        render();
      });
      const addMuteRule = () => {
        const kind = muteKindEl.value;
        const value = muteValueEl.value.trim();
        if (!value) {
          muteValueEl.focus();
          return;
        }
        if (!muteRules.some((rule) => rule.kind === kind && rule.value === value)) {
          muteRules = [...muteRules, { kind, value }];
          saveNotificationMuteRules(muteRules);
        }
        muteValueEl.value = '';
        updateNotificationsBadge();
        render();
      };
      muteAddBtn.addEventListener('click', addMuteRule);
      muteValueEl.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          addMuteRule();
        }
      });
      muteListEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-remove-mute]');
        if (!button) return;
        const index = Number(button.dataset.removeMute);
        muteRules = muteRules.filter((_, idx) => idx !== index);
        saveNotificationMuteRules(muteRules);
        updateNotificationsBadge();
        render();
      });
      openAllBtn.addEventListener('click', () => openExternal('https://github.com/notifications'));
      listEl.addEventListener('click', async (event) => {
        const readBtn = event.target.closest('[data-notify-read]');
        if (readBtn) {
          event.stopPropagation();
          readBtn.disabled = true;
          try {
            await apiFetch('/api/github/notifications/read', {
              method: 'POST',
              body: { id: readBtn.dataset.notifyRead },
            });
            showToast({ tone: 'success', title: '已标为已读', timeout: 2200 });
            await load(true);
          } catch (err) {
            readBtn.disabled = false;
            showToast({ tone: 'error', title: '标记已读失败', text: err?.message || '未知错误' });
          }
          return;
        }
        const row = event.target.closest('[data-notify-url]');
        if (!row) return;
        const targetUrl = row.dataset.notifyUrl;
        const found = (data?.notifications || []).find((n) => n.url === targetUrl) || { url: targetUrl };
        await openNotificationInApp(found);
      });
      listEl.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target.closest('[data-notify-read]')) return;
        const row = event.target.closest('.gh-notify-row[data-notify-url]');
        if (!row) return;
        event.preventDefault();
        const targetUrl = row.dataset.notifyUrl;
        const found = (data?.notifications || []).find((n) => n.url === targetUrl) || { url: targetUrl };
        openNotificationInApp(found);
      });
      syncFilterOptions();
      render();
      load(true);
    },
  });
}
