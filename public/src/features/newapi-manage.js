import { t } from './locale.js';

const STATUS_LABELS = { 1: '已启用', 2: '已停用', 3: '自动停用' };

export function openNewapiManageModal(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader(t('NewAPI 渠道管理'), t('查看、新增、编辑、测试与启停 NewAPI 渠道；不显示密钥，新渠道默认停用'))}
      <div class="modal-body">
        <section class="settings-section" id="nap-section">
          <div class="settings-title-row">
            <h3 class="settings-title">${t('NewAPI 渠道')}</h3>
            <div class="config-actions">
              <button class="btn btn-primary btn-mini" type="button" id="nap-add">${t('新增渠道')}</button>
              <button class="btn btn-mini" type="button" id="nap-fix">${t('修复模型路由')}</button>
              <button class="btn btn-mini" type="button" id="nap-refresh">${t('刷新')}</button>
            </div>
          </div>
          <div class="window-hint">${t('读取 Guardian secrets（~/.omp/guardian/secrets.json）或 NEWAPI_BASE / NEWAPI_TOKEN / NEWAPI_USER；支持新增、编辑、删除、测试与启停渠道，渠道 Key 仅写入不回显。')}</div>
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
          <form id="nap-form" class="settings-grid" hidden>
            <div class="form-label" style="grid-column: 1 / -1">
              <strong id="nap-form-title">${t('新增 NewAPI 渠道')}</strong>
              <span class="hint" id="nap-form-hint"></span>
            </div>
            <div>
              <label class="form-label" for="nap-form-name"><span>${t('名称')}</span></label>
              <input class="text-input" id="nap-form-name" type="text" maxlength="200" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="nap-form-type"><span>${t('类型')}</span><span class="hint">${t('NewAPI 渠道类型编号')}</span></label>
              <input class="text-input" id="nap-form-type" type="number" min="1" max="999" step="1" value="1" />
            </div>
            <div style="grid-column: 1 / -1">
              <label class="form-label" for="nap-form-base-url"><span>Base URL</span></label>
              <input class="text-input" id="nap-form-base-url" type="text" maxlength="2048" spellcheck="false" autocomplete="off" placeholder="https://api.example.com/v1" />
            </div>
            <div style="grid-column: 1 / -1">
              <label class="form-label" for="nap-form-key"><span>API Key</span><span class="hint" id="nap-form-key-hint"></span></label>
              <input class="text-input" id="nap-form-key" type="password" maxlength="4096" placeholder="${t('粘贴 API Key')}" spellcheck="false" autocomplete="new-password" />
            </div>
            <div style="grid-column: 1 / -1">
              <label class="form-label" for="nap-form-models"><span>${t('模型')}</span><span class="hint">${t('每行一个模型，或用逗号分隔')}</span></label>
              <textarea class="text-input" id="nap-form-models" rows="3" spellcheck="false" placeholder="model-a,model-b"></textarea>
            </div>
            <div>
              <label class="form-label" for="nap-form-group"><span>${t('分组')}</span></label>
              <input class="text-input" id="nap-form-group" type="text" maxlength="160" value="default" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="nap-form-test-model"><span>${t('测试模型')}</span></label>
              <input class="text-input" id="nap-form-test-model" type="text" maxlength="200" spellcheck="false" autocomplete="off" />
            </div>
            <div>
              <label class="form-label" for="nap-form-priority"><span>${t('优先级')}</span></label>
              <input class="text-input" id="nap-form-priority" type="number" min="-100000" max="100000" step="1" value="0" />
            </div>
            <div>
              <label class="form-label" for="nap-form-weight"><span>${t('权重')}</span></label>
              <input class="text-input" id="nap-form-weight" type="number" min="0" max="100000" step="1" value="1" />
            </div>
            <div>
              <label class="form-label" for="nap-form-tag"><span>${t('标签')}</span></label>
              <input class="text-input" id="nap-form-tag" type="text" maxlength="120" autocomplete="off" />
            </div>
            <div style="display: flex; align-items: end; padding-bottom: 6px">
              <label class="settings-check" for="nap-form-auto-ban"><input type="checkbox" id="nap-form-auto-ban" checked /><span>${t('自动封禁')}</span></label>
            </div>
            <div style="grid-column: 1 / -1">
              <label class="form-label" for="nap-form-model-mapping"><span>${t('模型映射')}</span><span class="hint">${t('JSON 对象，可留空')}</span></label>
              <input class="text-input" id="nap-form-model-mapping" type="text" maxlength="4000" spellcheck="false" autocomplete="off" placeholder='{"alias":"upstream-model"}' />
            </div>
            <div class="config-actions" style="grid-column: 1 / -1">
              <button class="btn btn-primary btn-mini" type="submit" id="nap-form-save">${t('添加渠道')}</button>
              <button class="btn btn-mini" type="button" id="nap-form-cancel">${t('取消')}</button>
              <span class="form-error" id="nap-form-error" hidden></span>
            </div>
          </form>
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
      const addBtn = modal.querySelector('#nap-add');
      const fixBtn = modal.querySelector('#nap-fix');
      const formEl = modal.querySelector('#nap-form');
      const formTitleEl = modal.querySelector('#nap-form-title');
      const formHintEl = modal.querySelector('#nap-form-hint');
      const formErrorEl = modal.querySelector('#nap-form-error');
      const nameEl = modal.querySelector('#nap-form-name');
      const typeEl = modal.querySelector('#nap-form-type');
      const baseUrlEl = modal.querySelector('#nap-form-base-url');
      const keyEl = modal.querySelector('#nap-form-key');
      const keyHintEl = modal.querySelector('#nap-form-key-hint');
      const modelsEl = modal.querySelector('#nap-form-models');
      const groupEl = modal.querySelector('#nap-form-group');
      const testModelEl = modal.querySelector('#nap-form-test-model');
      const priorityEl = modal.querySelector('#nap-form-priority');
      const weightEl = modal.querySelector('#nap-form-weight');
      const tagEl = modal.querySelector('#nap-form-tag');
      const autoBanEl = modal.querySelector('#nap-form-auto-ban');
      const mappingEl = modal.querySelector('#nap-form-model-mapping');
      const saveBtn = modal.querySelector('#nap-form-save');
      const cancelBtn = modal.querySelector('#nap-form-cancel');
      let info = null;
      let loading = false;
      let reloadQueued = false;
      let error = '';
      let armed = null;
      let deleteArmedId = null;
      let fixArmed = false;
      let fixBusy = false;
      let formBusy = false;
      let editingId = null;
      const pending = new Set();
      const testResults = new Map();

      const statusLabel = (status) => (
        STATUS_LABELS[status] ? t(STATUS_LABELS[status]) : t('状态 {status}', { status })
      );
      const setFormError = (message = '') => {
        formErrorEl.textContent = message;
        formErrorEl.hidden = !message;
      };
      const syncToolbar = () => {
        if (!modal.isConnected) return;
        const busy = loading || fixBusy || formBusy;
        addBtn.disabled = busy || !info?.configured;
        fixBtn.disabled = busy || !info?.configured;
        fixBtn.textContent = t(fixArmed ? '确认修复路由' : '修复模型路由');
        fixBtn.classList.toggle('btn-danger', fixArmed);
        saveBtn.disabled = formBusy || !info?.configured;
      };

      const render = () => {
        if (!modal.isConnected) return;
        syncToolbar();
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
          const isDeleteArmed = deleteArmedId === channel.id;
          const isPending = pending.has(channel.id);
          const result = testResults.get(channel.id);
          const samples = (channel.sampleModels || []).join(', ');
          const canTest = Boolean(channel.testModel);
          const label = statusLabel(channel.status);
          const group = t(channel.group || '未分组');
          const modelText = t('{count} 个模型', { count: channel.modelCount });
          const testModelText = channel.testModel ? ` · ${t('测试模型 {model}', { model: channel.testModel })}` : '';
          const baseDisplay = channel.baseUrl || channel.baseHost || '';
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
              <div class="magpie-plugin-meta">${esc(group)} · type ${esc(channel.type)} · p${esc(channel.priority)} / w${esc(channel.weight)} · ${esc(modelText)}${baseDisplay ? ` · ${esc(baseDisplay)}` : ''}${samples ? ` · ${esc(samples)}` : ''}${testModelText ? esc(testModelText) : ''}</div>${resultText}
            </div>
            <div class="config-actions">
              <button class="btn btn-mini" type="button" data-nap-action="test" data-nap-id="${esc(channel.id)}" ${isPending || !canTest ? 'disabled' : ''} title="${esc(testTitle)}">${esc(t('测试'))}</button>
              <button class="btn ${isArmed ? 'btn-danger is-armed' : ''} btn-mini" type="button" data-nap-action="status" data-nap-id="${esc(channel.id)}" data-nap-target="${targetStatus}" ${isPending ? 'disabled' : ''}>${esc(actionLabel)}</button>
              <button class="btn btn-mini" type="button" data-nap-action="edit" data-nap-id="${esc(channel.id)}" ${isPending ? 'disabled' : ''}>${esc(t('编辑'))}</button>
              <button class="btn ${isDeleteArmed ? 'btn-danger is-armed' : ''} btn-mini" type="button" data-nap-action="remove" data-nap-id="${esc(channel.id)}" ${isPending ? 'disabled' : ''}>${esc(t(isDeleteArmed ? '确认删除' : '删除'))}</button>
            </div>
          </div>`;
        }).join('')}`;
      };

      const closeForm = () => {
        editingId = null;
        formEl.hidden = true;
        setFormError('');
        keyEl.value = '';
        if (modal.isConnected) {
          syncToolbar();
          render();
        }
      };

      const openForm = (channel = null) => {
        editingId = channel?.id || null;
        armed = null;
        deleteArmedId = null;
        setFormError('');
        formEl.hidden = false;
        nameEl.value = channel?.name || '';
        typeEl.value = String(channel?.type ?? 1);
        const baseEditable = !channel || channel.baseUrlEditable !== false;
        baseUrlEl.disabled = !baseEditable;
        baseUrlEl.value = baseEditable ? (channel?.baseUrl || '') : '';
        baseUrlEl.placeholder = baseEditable
          ? 'https://api.example.com/v1'
          : t('当前 Base URL 含凭据或查询参数，保存时保持原值');
        keyEl.value = '';
        keyEl.required = !channel;
        keyEl.placeholder = channel ? t('留空表示不修改 Key') : t('粘贴 API Key');
        keyHintEl.textContent = channel ? t('留空保持不变') : t('新增时必填');
        const modelsEditable = !channel || channel.modelsEditable !== false;
        modelsEl.disabled = !modelsEditable;
        modelsEl.value = modelsEditable ? (channel?.models || []).join('\n') : '';
        modelsEl.placeholder = modelsEditable
          ? t('每行一个模型，或用逗号分隔')
          : t('模型超过 100 个，保存时保持原值');
        groupEl.value = channel?.group || 'default';
        testModelEl.value = channel?.testModel || '';
        priorityEl.value = String(channel?.priority ?? 0);
        weightEl.value = String(channel?.weight ?? 1);
        autoBanEl.checked = channel ? Boolean(channel.autoBan) : true;
        tagEl.value = channel?.tag || '';
        const mappingEditable = !channel || channel.modelMappingEditable !== false;
        mappingEl.disabled = !mappingEditable;
        mappingEl.value = mappingEditable ? (channel?.modelMapping || '') : '';
        mappingEl.placeholder = mappingEditable ? '{"alias":"upstream-model"}' : t('模型映射过长，保存时保持原值');
        formTitleEl.textContent = t(channel ? '编辑 NewAPI 渠道' : '新增 NewAPI 渠道');
        formHintEl.textContent = channel
          ? t('保存会保留未展示的渠道配置；留空 Key 不会修改现有 Key。')
          : t('新渠道默认停用；测试通过后再启用。');
        saveBtn.textContent = t(channel ? '保存修改' : '添加渠道');
        if (modal.isConnected) {
          syncToolbar();
          render();
        }
        nameEl.focus();
      };

      const load = async () => {
        if (loading) {
          reloadQueued = true;
          return;
        }
        armed = null;
        deleteArmedId = null;
        fixArmed = false;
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
      addBtn.addEventListener('click', () => {
        if (addBtn.disabled) return;
        openForm(null);
      });
      fixBtn.addEventListener('click', async () => {
        if (fixBtn.disabled) return;
        if (!fixArmed) {
          fixArmed = true;
          syncToolbar();
          return;
        }
        fixArmed = false;
        fixBusy = true;
        syncToolbar();
        try {
          await apiFetch('/api/newapi/channel', { method: 'POST', body: { action: 'fix' }, timeoutMs: 70000 });
          if (!modal.isConnected) return;
          showToast?.({ tone: 'success', title: t('NewAPI 模型路由已修复'), timeout: 3000 });
          await load();
        } catch (err) {
          if (modal.isConnected) {
            showToast?.({ tone: 'error', title: t('修复 NewAPI 模型路由失败'), text: t(err?.message || ''), timeout: 4200 });
          }
        } finally {
          fixBusy = false;
          if (modal.isConnected) syncToolbar();
        }
      });
      cancelBtn.addEventListener('click', closeForm);
      formEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (formBusy) return;
        setFormError('');
        const wasEditing = Boolean(editingId);
        const payload = {
          name: nameEl.value.trim(),
          type: Number(typeEl.value),
          group: groupEl.value.trim() || 'default',
          testModel: testModelEl.value.trim(),
          priority: Number(priorityEl.value || 0),
          weight: Number(weightEl.value || 1),
          autoBan: autoBanEl.checked,
          tag: tagEl.value.trim(),
        };
        if (!baseUrlEl.disabled) payload.baseUrl = baseUrlEl.value.trim();
        if (!keyEl.disabled && keyEl.value.trim()) payload.key = keyEl.value.trim();
        if (!modelsEl.disabled) payload.models = modelsEl.value;
        if (!mappingEl.disabled) payload.modelMapping = mappingEl.value.trim();
        if (!payload.name) {
          setFormError(t('请输入渠道名称'));
          nameEl.focus();
          return;
        }
        if (!wasEditing && !baseUrlEl.value.trim()) {
          setFormError(t('请输入 Base URL'));
          baseUrlEl.focus();
          return;
        }
        if (!wasEditing && !keyEl.value.trim()) {
          setFormError(t('请输入 API Key'));
          keyEl.focus();
          return;
        }
        if (!modelsEl.disabled && !modelsEl.value.trim()) {
          setFormError(t('请至少填写一个模型'));
          modelsEl.focus();
          return;
        }
        formBusy = true;
        syncToolbar();
        saveBtn.textContent = t('正在保存…');
        try {
          const result = await apiFetch('/api/newapi/channel', {
            method: 'POST',
            body: wasEditing
              ? { action: 'update', id: editingId, channel: payload }
              : { action: 'create', channel: payload },
            timeoutMs: 60000,
          });
          if (!modal.isConnected) return;
          const label = result?.id ? `#${result.id} ${result.name || payload.name}` : (result?.name || payload.name);
          showToast?.({
            tone: 'success',
            title: t(wasEditing ? 'NewAPI 渠道已更新' : 'NewAPI 渠道已创建'),
            text: wasEditing ? label : `${label} · ${t('默认停用')}`,
            timeout: 3200,
          });
          editingId = null;
          formEl.hidden = true;
          keyEl.value = '';
          setFormError('');
          await load();
        } catch (err) {
          if (modal.isConnected) setFormError(t(err?.message || '保存 NewAPI 渠道失败'));
        } finally {
          formBusy = false;
          if (modal.isConnected) {
            saveBtn.textContent = t(wasEditing ? '保存修改' : '添加渠道');
            syncToolbar();
            render();
          }
        }
      });
      searchEl.addEventListener('input', render);
      statusFilterEl.addEventListener('change', render);
      listEl.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-nap-action]');
        if (!button || button.disabled) return;
        const id = Number(button.dataset.napId);
        const channel = info?.channels?.find((item) => item.id === id);
        if (!channel || pending.has(id)) return;
        const action = button.dataset.napAction;
        if (action === 'edit') {
          openForm(channel);
          return;
        }
        if (action === 'remove') {
          armed = null;
          if (deleteArmedId !== id) {
            deleteArmedId = id;
            render();
            return;
          }
          deleteArmedId = null;
          pending.add(id);
          render();
          try {
            await apiFetch('/api/newapi/channel', { method: 'POST', body: { action: 'remove', id }, timeoutMs: 30000 });
            if (!modal.isConnected) return;
            testResults.delete(id);
            if (editingId === id) {
              editingId = null;
              formEl.hidden = true;
              keyEl.value = '';
              setFormError('');
            }
            showToast?.({ tone: 'success', title: t('NewAPI 渠道已删除'), text: `#${id} ${channel.name}`, timeout: 3000 });
            await load();
          } catch (err) {
            if (modal.isConnected) {
              showToast?.({ tone: 'error', title: t('删除 NewAPI 渠道失败'), text: t(err?.message || ''), timeout: 4200 });
            }
          } finally {
            pending.delete(id);
            if (modal.isConnected) render();
          }
          return;
        }
        if (action === 'test') {
          const model = String(channel.testModel || '').trim();
          if (!model) {
            showToast?.({ tone: 'info', title: t('该渠道没有可用于测试的模型'), text: `#${id} ${channel.name}`, timeout: 3000 });
            return;
          }
          armed = null;
          deleteArmedId = null;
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
          deleteArmedId = null;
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
