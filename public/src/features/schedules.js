// F-14: scheduled/event automation rules, runs and live event sources.

const EVENT_LABELS = {
  'task.completed': '任务完成',
  'pr.updated': 'PR 更新',
  'project.file.changed': '工程文件变更',
};
const ACTION_LABELS = {
  notify: '发送通知',
  create_task: '创建任务',
  dispatch_task: '派发已批准任务',
  run_script: '运行工程脚本',
};

function fmtTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function triggerLabel(trigger) {
  if (!trigger) return '—';
  if (trigger.type === 'schedule') return `cron ${trigger.cron} (${trigger.timezone || 'utc'})`;
  return `${EVENT_LABELS[trigger.event] || trigger.event}${trigger.filters?.projectPath ? ` · ${trigger.filters.projectPath}` : ''}`;
}

function actionsLabel(actions) {
  return (Array.isArray(actions) ? actions : []).map((action) => ACTION_LABELS[action.type] || action.type).join(' → ');
}

function actionFields(type) {
  if (type === 'notify') {
    return `<label class="au-field">通知标题<input class="text-input" id="au-action-title" maxlength="120" placeholder="默认使用规则名称" /></label>
      <label class="au-field">通知内容<input class="text-input" id="au-action-body" maxlength="500" placeholder="可选说明" /></label>`;
  }
  if (type === 'create_task') {
    return `<label class="au-field">任务标题<input class="text-input" id="au-action-title" maxlength="200" required /></label>
      <label class="au-field is-wide">任务描述<textarea class="text-input" id="au-action-description" rows="3" maxlength="4000"></textarea></label>
      <label class="au-field">工程路径<input class="text-input" id="au-action-project" placeholder="当前默认工程" /></label>
      <label class="au-field">优先级<select class="text-input" id="au-action-priority"><option value="normal">normal</option><option value="high">high</option><option value="low">low</option><option value="urgent">urgent</option></select></label>`;
  }
  if (type === 'dispatch_task') {
    return `<label class="au-field">任务 ID<input class="text-input" id="au-action-task-id" required placeholder="任务看板中的待办任务 ID" /></label>
      <label class="au-field is-wide">派发提示词<textarea class="text-input" id="au-action-prompt" rows="3" maxlength="6000"></textarea></label>`;
  }
  return `<label class="au-field">工程路径<input class="text-input" id="au-action-project" required placeholder="绝对路径" /></label>
    <label class="au-field">脚本名<input class="text-input" id="au-action-script" required placeholder="npm script / make 目标" /></label>
    <label class="au-field">超时（毫秒）<input class="text-input" id="au-action-timeout" type="number" min="1000" max="600000" value="120000" /></label>`;
}

async function openAutomationModal(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast, projectPath } = context;
  openModal({
    html: `${modalHeader('定时与事件自动化', '规则由你创建；启用后调度与事件监听自动运行。派发与脚本动作受工程路径和预算门禁约束。')}
      <div class="modal-body">
        <div class="form-error" id="au-auto-error" hidden></div>
        <div class="au-section">
          <div class="au-section-head"><h3>新建规则</h3><span class="au-muted">定时规则使用 UTC 5 段 cron</span></div>
          <div class="au-form-grid">
            <label class="au-field">规则名称<input class="text-input" id="au-rule-name" maxlength="120" placeholder="例如：每日上午检查" /></label>
            <label class="au-field">触发器<select class="text-input" id="au-trigger-type"><option value="schedule">定时 schedule</option><option value="event">事件 event</option></select></label>
            <label class="au-field" id="au-cron-field">cron 表达式<input class="text-input" id="au-cron" placeholder="0 9 * * 1-5" value="0 9 * * *" /></label>
            <label class="au-field" id="au-event-field" hidden>事件类型<select class="text-input" id="au-event"><option value="task.completed">task.completed · 任务完成</option><option value="project.file.changed">project.file.changed · 文件变更</option><option value="pr.updated">pr.updated · PR 更新（每轮最多 12 个工程，每工程前 20 条开放 PR）</option></select></label>
            <label class="au-field" id="au-filter-project-field" hidden>限定工程路径（可选）<input class="text-input" id="au-filter-project" placeholder="留空表示任意工程" /></label>
            <label class="au-field">动作<select class="text-input" id="au-action-type">${Object.entries(ACTION_LABELS).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
            <div class="is-wide au-form-grid" id="au-action-fields"></div>
            <label class="au-field-inline is-wide"><span><input type="checkbox" id="au-rule-enabled" checked /> 创建后立即启用</span></label>
          </div>
          <div class="au-actions"><button class="btn btn-primary" id="au-rule-create" type="button">保存规则</button></div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>规则</h3><span id="au-status-line" class="au-muted"></span></div>
          <div id="au-rules" aria-live="polite">加载中…</div>
        </div>
        <div class="au-section">
          <div class="au-section-head"><h3>最近运行</h3><button class="btn btn-ghost" id="au-runs-refresh" type="button">刷新</button></div>
          <div id="au-runs" aria-live="polite">加载中…</div>
        </div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
    onMount(modal) {
      const $ = (selector) => modal.querySelector(selector);
      const error = $('#au-auto-error');
      const setError = (message = '') => { error.textContent = message; error.hidden = !message; };
      let rulesById = new Map();
      const renderActionFields = () => {
        $('#au-action-fields').innerHTML = actionFields($('#au-action-type').value);
      };
      const syncTrigger = () => {
        const schedule = $('#au-trigger-type').value === 'schedule';
        $('#au-cron-field').hidden = !schedule;
        $('#au-event-field').hidden = schedule;
        $('#au-filter-project-field').hidden = schedule;
      };
      const readAction = () => {
        const type = $('#au-action-type').value;
        const value = (id) => String($(id)?.value || '').trim();
        if (type === 'notify') return { type, ...(value('#au-action-title') ? { title: value('#au-action-title') } : {}), ...(value('#au-action-body') ? { body: value('#au-action-body') } : {}) };
        if (type === 'create_task') return { type, title: value('#au-action-title'), description: value('#au-action-description'), priority: value('#au-action-priority') || 'normal', ...(value('#au-action-project') ? { projectPath: value('#au-action-project') } : {}) };
        if (type === 'dispatch_task') return { type, taskId: value('#au-action-task-id'), prompt: value('#au-action-prompt') };
        return { type, projectPath: value('#au-action-project'), script: value('#au-action-script'), timeoutMs: Number(value('#au-action-timeout')) || 120000 };
      };
      const readRule = () => {
        const triggerType = $('#au-trigger-type').value;
        const trigger = triggerType === 'schedule'
          ? { type: 'schedule', cron: $('#au-cron').value.trim(), timezone: 'utc' }
          : { type: 'event', event: $('#au-event').value, ...(String($('#au-filter-project').value || '').trim() ? { filters: { projectPath: $('#au-filter-project').value.trim() } } : {}) };
        return {
          name: $('#au-rule-name').value.trim(),
          enabled: $('#au-rule-enabled').checked,
          trigger,
          actions: [readAction()],
        };
      };
      const load = async () => {
        setError('');
        try {
          const [data, runs] = await Promise.all([
            apiFetch('/api/automation/rules'),
            apiFetch('/api/automation/runs?limit=30'),
          ]);
          const status = data.status || {};
          $('#au-status-line').textContent = `${status.running ? '运行中' : '已停止'} · ${data.rules?.length || 0} 条规则 · 事件源：${(data.eventSources || []).map((item) => `${EVENT_LABELS[item.type] || item.type}:${item.automatic ? '自动' : '仅显式'}`).join('，')}`;
          rulesById = new Map((data.rules || []).map((rule) => [rule.id, rule]));
          $('#au-rules').innerHTML = data.rules?.length
            ? `<table class="data-table"><thead><tr><th>名称</th><th>触发</th><th>动作</th><th>状态</th><th>下次</th><th></th></tr></thead><tbody>${data.rules.map((rule) => `
              <tr>
                <td><strong>${esc(rule.name)}</strong><div class="au-dim">${esc(rule.description || rule.id)}</div></td>
                <td>${esc(triggerLabel(rule.trigger))}</td>
                <td>${esc(actionsLabel(rule.actions))}</td>
                <td>${rule.enabled ? '已启用' : '已停用'}${rule.lastStatus ? `<div class="au-dim">${esc(rule.lastStatus)}</div>` : ''}</td>
                <td>${esc(fmtTime(rule.nextRunAt))}</td>
                <td><div class="au-actions">
                  <button class="btn btn-ghost" type="button" data-auto-toggle="${esc(rule.id)}">${rule.enabled ? '停用' : '启用'}</button>
                  <button class="btn" type="button" data-auto-run="${esc(rule.id)}">运行</button>
                  <button class="btn btn-ghost" type="button" data-auto-delete="${esc(rule.id)}">删除</button>
                </div></td>
              </tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">还没有规则。填写上方表单创建第一条规则。</p>';
          $('#au-runs').innerHTML = runs.runs?.length
            ? `<table class="data-table"><thead><tr><th>规则</th><th>触发</th><th>状态</th><th>开始</th><th>动作结果</th></tr></thead><tbody>${runs.runs.slice(0, 30).map((run) => `
              <tr>
                <td>${esc(run.ruleName || run.ruleId)}</td>
                <td>${esc(run.trigger)}${run.eventType ? ` · ${esc(run.eventType)}` : ''}</td>
                <td>${esc(run.status)}${run.error ? `<div class="au-dim">${esc(run.error)}</div>` : ''}</td>
                <td>${esc(fmtTime(run.startedAt))}</td>
                <td>${esc((run.actions || []).map((item) => `${item.type}:${item.status}${item.error ? `(${item.error})` : ''}`).join('；'))}</td>
              </tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">还没有运行记录。</p>';
          modal.querySelectorAll('[data-auto-toggle]').forEach((button) => {
            button.onclick = async () => {
              const rule = rulesById.get(button.dataset.autoToggle);
              if (!rule) return;
              try {
                await apiFetch(`/api/automation/rules/${encodeURIComponent(rule.id)}`, { method: 'PATCH', body: { enabled: !rule.enabled } });
                await load();
              } catch (err) { setError(err?.message || '更新规则失败'); }
            };
          });
          modal.querySelectorAll('[data-auto-run]').forEach((button) => {
            button.onclick = async () => {
              setError('');
              try {
                const result = await apiFetch(`/api/automation/rules/${encodeURIComponent(button.dataset.autoRun)}/run`, { method: 'POST', body: {} });
                showToast?.({ tone: result?.ok ? 'success' : 'warning', title: result?.ok ? '规则已运行' : '规则未执行', text: result?.run?.error || result?.reason || '' });
                await load();
              } catch (err) { setError(err?.message || '运行失败'); }
            };
          });
          modal.querySelectorAll('[data-auto-delete]').forEach((button) => {
            button.onclick = async () => {
              if (!window.confirm('删除这条自动化规则？')) return;
              try {
                await apiFetch(`/api/automation/rules/${encodeURIComponent(button.dataset.autoDelete)}`, { method: 'DELETE' });
                await load();
              } catch (err) { setError(err?.message || '删除失败'); }
            };
          });
        } catch (err) {
          setError(err?.message || '读取自动化规则失败');
        }
      };
      $('#au-trigger-type').onchange = syncTrigger;
      $('#au-action-type').onchange = renderActionFields;
      $('#au-runs-refresh').onclick = () => load();
      $('#au-rule-create').onclick = async () => {
        setError('');
        try {
          const rule = readRule();
          if (!rule.name) throw new Error('请填写规则名称');
          await apiFetch('/api/automation/rules', { method: 'POST', body: rule });
          showToast?.({ tone: 'success', title: '自动化规则已保存' });
          $('#au-rule-name').value = '';
          await load();
        } catch (err) { setError(err?.message || '保存规则失败'); }
      };
      syncTrigger();
      renderActionFields();
      if (projectPath) $('#au-filter-project').placeholder = projectPath;
      load();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'automation-schedules',
      group: 'tasks',
      title: '定时与事件自动化…',
      keywords: 'automation schedule cron event watcher rule 自动化 定时 事件 规则 触发',
      hint: '创建按 cron 或事件触发的自动化规则，自动创建任务、派发已批准任务、运行脚本或发送通知',
      run: () => openAutomationModal(context()),
    },
  ];
}
