import { t } from './locale.js';

const STATUS_LABELS = { 1: '已启用', 2: '已停用', 3: '自动停用' };

export function openNewapiManageModal(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader(t('NewAPI 渠道管理'), t('查看、测试与启停 NewAPI 渠道；不显示密钥，不修改渠道配置'))}
      <div class="modal-body">
        <section class="settings-section" id="nap-section">
          <div class="settings-title-row">
            <h3 class="settings-title">${t('NewAPI 渠道')}</h3>
            <button class="btn btn-mini" type="button" id="nap-refresh">${t('刷新')}</button>
          </div>
          <div class="window-hint">${t('读取 Guardian secrets（~/.omp/guardian/secrets.json）或 NEWAPI_BASE / NEWAPI_TOKEN / NEWAPI_USER；仅查看、测试与启停渠道，不显示密钥，不修改渠道配置。')}</div>
          <div class="window-hint" id="nap-summary" role="status">${t('正在读取 NewAPI 渠道…')}</div>
          <div class="magpie-plugin-toolbar">
            <input class="text-input" id="nap-search" type="search" placeholder="${t('搜索渠道 ID / 名称 / 模型 / 标签')}" autocomplete="off" spellcheck="false" aria-label="${t('搜索 NewAPI 渠道')}" />
            <select class="text-input settings-input-narrow" id="nap-status-filter" aria-label="${t('按状态筛选 NewAPI 渠道')}">
              <option value="all">${t('全部状态')}</option>
              <option value="1">${t('已启用')}</option>
              <option value="2">${t('已停用')}</option>
              <option value="3">${t('自动停用')}</option>
            </select>
          </div>
          <div id="nap-list" class="magpie-plugins-body newapi-channel-list"><div class="magpie-hint">${t('正在读取 NewAPI 渠道…')}</div></div>
        </section>
      </div>
      <div class="modal-foot">
        <span class="foot-spacer"></span>
        <button class="btn btn-primary" type="button" data-modal-close>${t('关闭')}</button>
      </div>`,
    onMount(modal) {
      const summaryEl = modal.querySelector('#nap-summary');
      const listEl = modal.querySelector('#nap-list');
      const searchEl = modal.querySelector('#nap-search');
      const statusFilterEl = modal.querySelector('#nap-status-filter');
      const refreshBtn = modal.querySelector('#nap-refresh');
      let info = null;
      let loading = false;
      let reloadQueued = false;
      let error = '';
      let armed = null;
      const pending = new Set();
      const testResults = new Map();

      const statusLabel = (status) => (
        STATUS_LABELS[status] ? t(STATUS_LABELS[status]) : t('状态 {status}', { status })
      );

      const render = () => {
        if (!modal.isConnected) return;
        if (loading && !info) {
          summaryEl.textContent = t('正在读取 NewAPI 渠道…');
          listEl.innerHTML = `<div class="magpie-hint">${esc(t('正在读取 NewAPI 渠道…'))}</div>`;
          return;
        }
        if (!info) {
          summaryEl.textContent = error ? t('读取失败：{error}', { error: t(error) }) : t('尚未读取 NewAPI 渠道…');
          listEl.innerHTML = error
            ? `<div class="magpie-line is-error">${esc(t(error))}</div>`
            : `<div class="magpie-hint">${esc(t('尚未读取 NewAPI 渠道。'))}</div>`;
          return;
        }
        if (!info.configured) {
          const missing = Array.isArray(info.missing) && info.missing.length
            ? t('（缺少 {missing}）', { missing: info.missing.join(' / ') })
            : '';
          summaryEl.textContent = `${t(info.baseError || info.secretsError || '未配置 NewAPI 管理凭据')}${missing}`;
          listEl.innerHTML = `<div class="gh-notice">${esc(t('未配置 {file} 的 newapi_base / newapi_token / newapi_user，或环境变量 NEWAPI_BASE / NEWAPI_TOKEN / NEWAPI_USER。', { file: info.secretsFile || '~/.omp/guardian/secrets.json' }))}</div>`;
          return;
        }
        const channels = Array.isArray(info.channels) ? info.channels : [];
        const enabled = channels.filter((item) => item.status === 1).length;
        const disabled = channels.filter((item) => item.status === 2).length;
        const autoDisabled = channels.filter((item) => item.status === 3).length;
        const source = info.credentialSource === 'env'
          ? t('环境变量')
          : info.credentialSource === 'guardian-secrets' ? 'Guardian secrets' : '';
        const summary = t('{base} · 共 {total} 个渠道{truncated} · 已启用 {enabled} / 已停用 {disabled}{auto}{source}{loading}', {
          base: info.base,
          total: info.total,
          truncated: info.truncated ? t('（已读取 {count}）', { count: info.fetched }) : '',
          enabled,
          disabled,
          auto: autoDisabled ? t(' / 自动停用 {count}', { count: autoDisabled }) : '',
          source: source ? t(' · 凭据：{source}', { source }) : '',
          loading: loading ? t(' · 刷新中…') : '',
        });
        summaryEl.textContent = error ? `${t('读取失败：{error} · ', { error: t(error) })}${summary}` : summary;
        const query = String(searchEl.value || '').trim().toLowerCase();
        const statusFilter = statusFilterEl.value || 'all';
        const filtered = channels.filter((channel) => {
          if (statusFilter !== 'all' && String(channel.status) !== statusFilter) return false;
          if (!query) return true;
          return [String(channel.id), channel.name, channel.tag, channel.group, channel.testModel, ...(channel.models || channel.sampleModels || [])]
            .map((item) => String(item || '').toLowerCase())
            .some((item) => item.includes(query));
        });
        const errorNotice = error ? `<div class="magpie-line is-error">${esc(t('读取失败：{error}', { error: t(error) }))}</div>` : '';
        if (!channels.length) {
          listEl.innerHTML = `${errorNotice}<div class="magpie-hint">${esc(t('没有读取到 NewAPI 渠道。'))}</div>`;
          return;
        }
        if (!filtered.length) {
          listEl.innerHTML = `${errorNotice}<div class="magpie-hint">${esc(t('没有匹配的渠道。'))}</div>`;
          return;
        }
        listEl.innerHTML = `${errorNotice}${filtered.map((channel) => {
          const targetStatus = channel.status === 1 ? 2 : 1;
          const isArmed = Boolean(armed && armed.id === channel.id && armed.status === targetStatus);
          const isPending = pending.has(channel.id);
          const result = testResults.get(channel.id);
          const samples = (channel.sampleModels || []).join(', ');
          const canTest = Boolean(channel.testModel);
          const label = statusLabel(channel.status);
          const group = t(channel.group || '未分组');
          const modelText = t('{count} 个模型', { count: channel.modelCount });
          const testModelText = channel.testModel ? ` · ${t('测试模型 {model}', { model: channel.testModel })}` : '';
          const resultText = result ? `
              <div class="magpie-plugin-meta">${esc(t(result.ok ? '测试通过' : '测试失败'))}${result.timeMs !== null && result.timeMs !== undefined ? ` · ${esc(result.timeMs)} ms` : ''}${result.model ? ` · ${esc(result.model)}` : ''}${result.message ? ` · ${esc(result.message)}` : ''}</div>` : '';
          const actionLabel = isArmed
            ? t(targetStatus === 1 ? '确认启用' : '确认停用')
            : t(targetStatus === 1 ? '启用渠道' : '停用渠道');
          const testTitle = t(canTest ? '测试模型：{model}' : '该渠道没有可用于测试的模型', { model: channel.testModel || '' });
          return `
          <div class="magpie-plugin-row">
            <div class="magpie-plugin-main">
              <div class="magpie-plugin-name">#${esc(channel.id)} ${esc(channel.name)}<span class="magpie-badge">${esc(label)}</span>${channel.autoBan ? '<span class="magpie-badge">auto_ban</span>' : ''}${channel.tag ? `<span class="magpie-badge">${esc(channel.tag)}</span>` : ''}</div>
              <div class="magpie-plugin-meta">${esc(group)} · type ${esc(channel.type)} · p${esc(channel.priority)} / w${esc(channel.weight)} · ${esc(modelText)}${channel.baseHost ? ` · ${esc(channel.baseHost)}` : ''}${samples ? ` · ${esc(samples)}` : ''}${testModelText ? esc(testModelText) : ''}</div>${resultText}
            </div>
            <div class="config-actions">
              <button class="btn btn-mini" type="button" data-nap-action="test" data-nap-id="${esc(channel.id)}" ${isPending || !canTest ? 'disabled' : ''} title="${esc(testTitle)}">${esc(t('测试'))}</button>
              <button class="btn ${isArmed ? 'btn-danger is-armed' : ''} btn-mini" type="button" data-nap-action="status" data-nap-id="${esc(channel.id)}" data-nap-target="${targetStatus}" ${isPending ? 'disabled' : ''}>${esc(actionLabel)}</button>
            </div>
          </div>`;
        }).join('')}`;
      };

      const load = async () => {
        if (loading) {
          reloadQueued = true;
          return;
        }
        armed = null;
        loading = true;
        error = '';
        render();
        try {
          const data = await apiFetch('/api/newapi/channels', { timeoutMs: 65000 });
          if (!modal.isConnected) return;
          info = { ...(data || { configured: false }), configured: Boolean(data?.configured) };
        } catch (err) {
          if (!modal.isConnected) return;
          error = err?.message || t('读取 NewAPI 渠道失败');
        } finally {
          loading = false;
          if (modal.isConnected) render();
          if (reloadQueued && modal.isConnected) {
            reloadQueued = false;
            void load();
          } else {
            reloadQueued = false;
          }
        }
      };

      refreshBtn.addEventListener('click', () => { void load(); });
      searchEl.addEventListener('input', render);
      statusFilterEl.addEventListener('change', render);
      listEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-nap-action]');
        if (!button || button.disabled) return;
        const id = Number(button.dataset.napId);
        const channel = info?.channels?.find((item) => item.id === id);
        if (!channel || pending.has(id)) return;
        const action = button.dataset.napAction;
        if (action === 'test') {
          const model = String(channel.testModel || '').trim();
          if (!model) {
            showToast?.({ tone: 'info', title: t('该渠道没有可用于测试的模型'), text: `#${id} ${channel.name}`, timeout: 3000 });
            return;
          }
          armed = null;
          pending.add(id);
          render();
          try {
            const result = await apiFetch('/api/newapi/channel', { method: 'POST', body: { action: 'test', id, model }, timeoutMs: 70000 });
            if (!modal.isConnected) return;
            testResults.set(id, {
              ok: Boolean(result?.ok),
              model: result?.model || model,
              timeMs: result?.timeMs ?? null,
              message: String(result?.message || ''),
            });
            showToast?.({
              tone: result?.ok ? 'success' : 'warning',
              title: t(result?.ok ? 'NewAPI 渠道测试通过' : 'NewAPI 渠道测试失败'),
              text: `#${id} ${channel.name}${result?.message ? ` · ${result.message}` : ''}`.slice(0, 200),
              timeout: 4200,
            });
          } catch (err) {
            if (modal.isConnected) {
              testResults.set(id, { ok: false, model, timeMs: null, message: String(err?.message || t('测试失败')) });
              showToast?.({ tone: 'error', title: t('测试 NewAPI 渠道失败'), text: err?.message || '未知错误', timeout: 4200 });
            }
          } finally {
            pending.delete(id);
            if (modal.isConnected) render();
          }
          return;
        }
        if (action === 'status') {
          const target = Number(button.dataset.napTarget);
          if (target !== 1 && target !== 2) return;
          if (!armed || armed.id !== id || armed.status !== target) {
            armed = { id, status: target };
            render();
            return;
          }
          armed = null;
          pending.add(id);
          render();
          try {
            await apiFetch('/api/newapi/channel', { method: 'POST', body: { action: 'set-status', id, status: target } });
            if (!modal.isConnected) return;
            testResults.delete(id);
            showToast?.({
              tone: 'success',
              title: t(target === 1 ? 'NewAPI 渠道已启用' : 'NewAPI 渠道已停用'),
              text: `#${id} ${channel.name}`,
              timeout: 2800,
            });
            await load();
          } catch (err) {
            if (modal.isConnected) {
              showToast?.({ tone: 'error', title: t('修改 NewAPI 渠道状态失败'), text: err?.message || '未知错误' });
            }
          } finally {
            pending.delete(id);
            if (modal.isConnected) render();
          }
        }
      });

      void load();
    },
  });
}
