// Agent adapter registry, Magpie role-model policy and verified manifest update UI.

const STATUS_LABELS = {
  manifest: '清单',
  extension: '扩展',
  'program-status': '程序状态',
  none: '无',
};

const MCP_LABELS = {
  mcp: 'MCP 自动注入',
  'cli-hint': 'CLI 提示注入',
  merge: 'mcp.json 临时合并',
  none: '未注入',
};

function rows(items, render) {
  return items.map(render).join('');
}

async function openAdaptersRegistryModal(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader('Agent 适配器与清单', '启动参数、恢复方式、状态来源、MCP 注入与清单在线更新')}
      <div class="modal-body">
        <div class="form-error" id="ad-error" hidden></div>
        <div id="ad-registry" aria-live="polite">加载中…</div>
        <h3>清单覆盖（~/.agentsplit/manifests）</h3>
        <div id="ad-manifests">加载中…</div>
        <div class="ad-manifest-editor">
          <label>适配器
            <select class="text-input" id="ad-manifest-adapter"></select>
          </label>
          <textarea class="text-input" id="ad-manifest-toml" rows="10" placeholder="粘贴 herdr 清单 TOML；先验证再应用"></textarea>
          <div class="ad-actions">
            <button class="btn" type="button" id="ad-verify">验证</button>
            <button class="btn btn-primary" type="button" id="ad-apply">验证并应用</button>
          </div>
          <pre id="ad-verify-result" class="ad-result" hidden></pre>
        </div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#ad-error');
      const setError = (msg = '') => {
        error.textContent = msg;
        error.hidden = !msg;
      };
      const load = async () => {
        setError('');
        try {
          const [registry, manifests] = await Promise.all([
            apiFetch('/api/adapters/registry'),
            apiFetch('/api/adapters/manifests'),
          ]);
          $('#ad-registry').innerHTML = `<table class="data-table"><thead><tr><th>适配器</th><th>状态来源</th><th>MCP</th><th>恢复</th><th>启动参数</th></tr></thead><tbody>${rows(registry.adapters, (adapter) => `
            <tr>
              <td><strong>${esc(adapter.name)}</strong> ${adapter.installed ? '<span class="badge">已安装</span>' : '<span class="badge muted">未安装</span>'}</td>
              <td>${esc(STATUS_LABELS[adapter.statusSource] || adapter.statusSource || '—')}</td>
              <td>${esc(MCP_LABELS[adapter.mcpInjection?.mode] || '—')}${adapter.mcpInjection?.active ? ' · 生效' : ''}</td>
              <td>${adapter.resume ? '支持' : '—'}</td>
              <td><code>${esc((adapter.launchArgs || []).join(' ') || adapter.launch || '—')}</code></td>
            </tr>`)}</tbody></table>`;
          $('#ad-manifests').innerHTML = manifests.adapters.length
            ? `<table class="data-table"><thead><tr><th>适配器</th><th>版本</th><th>来源</th><th>覆盖</th></tr></thead><tbody>${rows(manifests.adapters, (item) => `
              <tr><td>${esc(item.id)}</td><td>${esc(item.version ?? '—')}</td><td>${esc(item.source)}</td>
              <td>${item.hasOverride ? `<button class="btn btn-ghost" type="button" data-remove-manifest="${esc(item.manifest || `${item.id}.toml`)}">移除覆盖</button>` : '—'}</td></tr>`)}</tbody></table>`
            : '<p class="muted">没有可管理的清单。</p>';
          const select = $('#ad-manifest-adapter');
          select.innerHTML = manifests.adapters
            .map((item) => `<option value="${esc(item.manifest || `${item.id}.toml`)}">${esc(item.id)} · ${esc(item.manifest || `${item.id}.toml`)}</option>`)
            .join('');
          select.onchange = async () => {
            $('#ad-manifest-toml').value = '';
            $('#ad-verify-result').hidden = true;
          };
          modal.querySelectorAll('[data-remove-manifest]').forEach((button) => {
            button.onclick = async () => {
              try {
                await apiFetch('/api/adapters/manifests/remove', { method: 'POST', body: { names: [button.dataset.removeManifest] } });
                showToast?.({ tone: 'success', title: '已移除清单覆盖' });
                await load();
              } catch (err) {
                setError(err?.message || '移除失败');
              }
            };
          });
        } catch (err) {
          setError(err?.message || '加载适配器失败');
        }
      };
      const submit = async (apply) => {
        const name = $('#ad-manifest-adapter').value;
        const toml = $('#ad-manifest-toml').value;
        if (!toml.trim()) return setError('请粘贴清单 TOML 内容');
        setError('');
        try {
          const result = await apiFetch('/api/adapters/manifests/update', {
            method: 'POST',
            body: { files: [{ name, toml }], apply },
          });
          const file = result.verified?.[0] || {};
          $('#ad-verify-result').hidden = false;
          $('#ad-verify-result').textContent = JSON.stringify(result, null, 2);
          if (apply && result.applied) {
            showToast?.({ tone: 'success', title: '清单已验证并应用', text: `${file.name} · ${file.rules ?? 0} 条规则` });
            await load();
          } else if (file.ok) {
            showToast?.({ tone: 'success', title: '清单验证通过', text: `${file.rules ?? 0} 条规则` });
          }
        } catch (err) {
          setError(err?.message || '清单校验失败');
        }
      };
      $('#ad-verify').onclick = () => submit(false);
      $('#ad-apply').onclick = () => submit(true);
      load();
    },
  });
}

async function openModelPolicy(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  openModal({
    html: `${modalHeader('Magpie 角色模型路由', '规划/执行/评审按角色选模型；评审默认使用与执行不同的模型家族，失败时按候选链降级')}
      <div class="modal-body">
        <div class="form-error" id="mp-error" hidden></div>
        <div id="mp-form">加载中…</div>
        <div class="ad-actions">
          <button class="btn" type="button" id="mp-preview">预览路由</button>
          <button class="btn btn-primary" type="button" id="mp-save">保存策略</button>
        </div>
        <pre id="mp-preview-result" class="ad-result" hidden></pre>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#mp-error');
      const setError = (msg = '') => {
        error.textContent = msg;
        error.hidden = !msg;
      };
      let status = null;
      const roleRow = (role, policy) => `
        <fieldset class="ad-role">
          <legend>${esc(role)}</legend>
          <label>模型<input class="text-input" data-role="${esc(role)}" data-field="model" value="${esc(policy.model || '')}" placeholder="provider/model" /></label>
          <label>Provider<input class="text-input" data-role="${esc(role)}" data-field="provider" value="${esc(policy.provider || '')}" list="mp-providers" /></label>
          <label>Magpie Profile<input class="text-input" data-role="${esc(role)}" data-field="profile" value="${esc(policy.profile || '')}" /></label>
          ${role === 'reviewer' ? `<label class="ad-check"><input type="checkbox" data-role="reviewer" data-field="differentFamily" ${policy.differentFamily !== false ? 'checked' : ''}/> 强制与执行模型不同家族</label>` : ''}
        </fieldset>`;
      const load = async () => {
        try {
          status = await apiFetch('/api/adapters/model-policy');
          $('#mp-form').innerHTML = `
            <label class="ad-check"><input type="checkbox" id="mp-enabled" ${status.policy.enabled ? 'checked' : ''}/> 启用角色模型路由</label>
            <datalist id="mp-providers">${status.providers.map((provider) => `<option value="${esc(provider.id)}">`).join('')}</datalist>
            ${['planner', 'executor', 'reviewer', 'summarizer'].map((role) => roleRow(role, status.policy.roles[role] || {})).join('')}
            <p class="muted">Provider 模型：${esc(status.providers.map((provider) => `${provider.id}(${provider.modelCount})`).join('、') || 'Magpie 未配置 Provider')}</p>`;
        } catch (err) {
          setError(err?.message || '加载模型策略失败');
        }
      };
      const readForm = () => {
        const roles = {};
        for (const role of ['planner', 'executor', 'reviewer', 'summarizer']) {
          roles[role] = {};
          modal.querySelectorAll(`[data-role="${role}"][data-field]`).forEach((input) => {
            roles[role][input.dataset.field] = input.type === 'checkbox' ? input.checked : input.value.trim();
          });
        }
        return { enabled: $('#mp-enabled').checked, roles };
      };
      $('#mp-save').onclick = async () => {
        setError('');
        try {
          const result = await apiFetch('/api/adapters/model-policy', { method: 'PUT', body: readForm() });
          showToast?.({ tone: 'success', title: '模型策略已保存' });
          if (result.policy) await load();
        } catch (err) {
          setError(err?.message || '保存失败');
        }
      };
      $('#mp-preview').onclick = async () => {
        setError('');
        try {
          const form = readForm();
          const role = form.roles.reviewer?.model ? 'reviewer' : 'executor';
          const adapterId = prompt('按哪个适配器预览？（claude / codex / omp / opencode）', 'claude');
          if (!adapterId) return;
          const executorModel = form.roles.executor?.model || '';
          const result = await apiFetch('/api/adapters/model-route', {
            method: 'POST',
            body: { role, adapterId, executorModel },
          });
          $('#mp-preview-result').hidden = false;
          $('#mp-preview-result').textContent = JSON.stringify(result, null, 2);
        } catch (err) {
          setError(err?.message || '预览失败');
        }
      };
      load();
    },
  });
}

async function openMcpInjection(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast, projectPath } = context;
  openModal({
    html: `${modalHeader('Pi / Embit MCP 注入', '启动时临时合并 agentsplit MCP 服务器到用户 mcp.json，退出后按备份还原')}
      <div class="modal-body">
        <div class="form-error" id="mi-error" hidden></div>
        <p class="muted">目标工程：<code>${esc(projectPath || '当前工程')}</code></p>
        <div class="ad-actions">
          <button class="btn" type="button" data-apply-injection="pi">为 Pi 合并 MCP</button>
          <button class="btn" type="button" data-apply-injection="embit">为 Embit 合并 MCP</button>
          <button class="btn" type="button" id="mi-restore">还原全部</button>
        </div>
        <div id="mi-status">加载中…</div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (sel) => modal.querySelector(sel);
      const error = $('#mi-error');
      const setError = (msg = '') => {
        error.textContent = msg;
        error.hidden = !msg;
      };
      const load = async () => {
        try {
          const data = await apiFetch('/api/adapters/mcp-injection');
          $('#mi-status').innerHTML = data.records.length
            ? `<table class="data-table"><thead><tr><th>Agent</th><th>工程</th><th>配置</th><th>原始文件</th><th>时间</th></tr></thead><tbody>${rows(data.records, (record) => `
              <tr><td>${esc(record.agentId || '—')}</td><td><code>${esc(record.projectPath || '—')}</code></td>
              <td><code>${esc(record.file || '—')}</code></td><td>${record.originalExists ? '有' : '无（将删除）'}</td>
              <td>${record.createdAt ? esc(new Date(record.createdAt).toLocaleString()) : '—'}</td></tr>`)}</tbody></table>`
            : '<p class="muted">当前没有活动的临时注入。</p>';
        } catch (err) {
          setError(err?.message || '读取注入状态失败');
        }
      };
      modal.querySelectorAll('[data-apply-injection]').forEach((button) => {
        button.onclick = async () => {
          setError('');
          try {
            const result = await apiFetch('/api/adapters/mcp-injection', {
              method: 'POST',
              body: { action: 'apply', agentId: button.dataset.applyInjection, projectPath: projectPath || undefined },
            });
            if (result.skipped) setError(`未注入：${result.reason}`);
            else showToast?.({ tone: 'success', title: '已临时合并 MCP 配置', text: result.file || '' });
            await load();
          } catch (err) {
            setError(err?.message || '注入失败');
          }
        };
      });
      $('#mi-restore').onclick = async () => {
        setError('');
        try {
          await apiFetch('/api/adapters/mcp-injection', { method: 'POST', body: { action: 'restore' } });
          showToast?.({ tone: 'success', title: '已还原 MCP 配置' });
          await load();
        } catch (err) {
          setError(err?.message || '还原失败');
        }
      };
      load();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'adapters-registry',
      group: 'insight',
      title: 'Agent 适配器与清单…',
      keywords: 'adapter registry sdk launch resume status mcp manifest 适配器 清单 在线更新 启动参数 恢复',
      hint: '查看适配器启动/恢复/状态/MCP 能力，并验证后应用清单覆盖',
      run: () => openAdaptersRegistryModal(context()),
    },
    {
      id: 'model-policy',
      group: 'tasks',
      title: 'Magpie 角色模型路由…',
      keywords: 'model policy planner executor reviewer family magpie route 模型 角色 规划 执行 评审 换家族',
      hint: '按角色选择模型与 Provider，评审默认换家族并带降级候选',
      run: () => openModelPolicy(context()),
    },
    {
      id: 'mcp-injection',
      group: 'insight',
      title: 'Pi / Embit MCP 注入…',
      keywords: 'mcp injection pi embit merge backup restore 注入 合并 备份 还原',
      hint: '为 Pi/Embit 临时合并 AgentSplit MCP 服务器，并安全还原用户配置',
      run: () => openMcpInjection(context()),
    },
  ];
}


