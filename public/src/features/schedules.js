// F-14: scheduled/event automation rules, runs and live event sources.

const MAX_ACTIONS = 10;

const EVENT_LABELS = {
  'task.completed': '任务完成',
  'pr.updated': 'PR 更新',
  'project.file.changed': '工程文件变更',
  'verify.failed': '验证失败',
  'remote.job.failed': '远程作业失败',
  'remote.node.unhealthy': '远程节点不可用',
  'ci.failed': 'CI 失败',
};
const EVENT_OPTIONS = [
  ['task.completed', 'task.completed · 任务完成'],
  ['pr.updated', 'pr.updated · PR 更新'],
  ['project.file.changed', 'project.file.changed · 文件变更'],
  ['verify.failed', 'verify.failed · 验证失败'],
  ['remote.job.failed', 'remote.job.failed · 远程作业失败'],
  ['remote.node.unhealthy', 'remote.node.unhealthy · 远程节点不可用'],
  ['ci.failed', 'ci.failed · CI 失败（仅显式注入）'],
];
const EVENT_FILTERS = {
  'task.completed': ['projectPath', 'taskId'],
  'project.file.changed': ['projectPath', 'pathPrefix'],
  'pr.updated': ['projectPath', 'prNumber'],
  'verify.failed': ['projectPath', 'workspaceId', 'role', 'jobId'],
  'remote.job.failed': ['projectPath', 'workspaceId', 'role', 'jobId'],
  'remote.node.unhealthy': ['projectPath', 'workspaceId', 'role'],
  'ci.failed': ['projectPath', 'workspaceId', 'role'],
};
const FILTER_FIELDS = [
  { name: 'projectPath', label: '限定工程路径（可选）', placeholder: '留空表示任意工程', maxlength: 4096 },
  { name: 'pathPrefix', label: '路径前缀（可选）', placeholder: '例如 src/components', maxlength: 1024 },
  { name: 'taskId', label: '任务 ID（可选）', placeholder: '任务看板中的任务 ID', maxlength: 100 },
  { name: 'prNumber', label: 'PR 编号（可选）', type: 'number', min: 1, placeholder: '正整数' },
  { name: 'workspaceId', label: '工作区 ID（可选）', placeholder: '远程工作区 ID', maxlength: 200 },
  { name: 'role', label: '角色（可选）', placeholder: '例如 build / review', maxlength: 40 },
  { name: 'jobId', label: '作业 ID（可选）', placeholder: '远程作业 ID', maxlength: 80 },
];
const ACTION_LABELS = {
  notify: '发送通知',
  create_task: '创建任务',
  dispatch_task: '派发已批准任务',
  run_script: '运行工程脚本',
  remote_worker: '远程执行 worker',
};
const ACTION_DEFAULTS = {
  notify: { type: 'notify', title: '', body: '', silent: false },
  create_task: { type: 'create_task', title: '', description: '', priority: 'normal', projectPath: '' },
  dispatch_task: { type: 'dispatch_task', taskId: '', prompt: '' },
  run_script: { type: 'run_script', projectPath: '', script: '', timeoutMs: 120000 },
  remote_worker: {
    type: 'remote_worker', command: '', workspaceId: '', role: '', name: '',
    projectPath: '', remotePath: '', cwd: '', timeoutMs: 600000, queueTimeoutMs: 30000, sync: false,
  },
};

function defaultAction(type) {
  return { ...(ACTION_DEFAULTS[type] || ACTION_DEFAULTS.notify) };
}

function draftAction(raw) {
  const type = raw && typeof raw === 'object' && ACTION_DEFAULTS[raw.type] ? raw.type : 'notify';
  const action = defaultAction(type);
  if (!raw || typeof raw !== 'object') return action;
  for (const key of Object.keys(action)) {
    if (key === 'type') continue;
    if (typeof action[key] === 'boolean') action[key] = raw[key] === true;
    else if (typeof action[key] === 'number') {
      const number = Number(raw[key]);
      action[key] = Number.isFinite(number) ? number : action[key];
    } else if (raw[key] !== undefined && raw[key] !== null) {
      action[key] = String(raw[key]);
    }
  }
  return action;
}

function fmtTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function triggerLabel(trigger) {
  if (!trigger) return '—';
  if (trigger.type === 'schedule') return `cron ${trigger.cron} (${trigger.timezone || 'utc'})`;
  const filters = trigger.filters && typeof trigger.filters === 'object' ? Object.entries(trigger.filters) : [];
  const suffix = filters.length ? ' · ' + filters.map(([key, value]) => `${key}=${value}`).join(', ') : '';
  return `${EVENT_LABELS[trigger.event] || trigger.event}${suffix}`;
}

function actionLabel(action) {
  const label = ACTION_LABELS[action?.type] || action?.type || '';
  if (action?.type === 'run_script' && action.script) return `${label} · ${action.script}`;
  if (action?.type === 'remote_worker') {
    const target = action.workspaceId ? `workspaceId=${action.workspaceId}`
      : action.role ? `role=${action.role}`
        : action.name ? `name=${action.name}` : '';
    return target ? `${label} · ${target}` : label;
  }
  return label;
}

function actionsLabel(actions) {
  return (Array.isArray(actions) ? actions : []).map(actionLabel).join(' → ');
}

function actionFieldsHtml(action, esc) {
  const input = (label, field, value, options = {}) => {
    const { type = 'text', placeholder = '', maxlength, min, max, wide = false, required = false } = options;
    return `<label class="au-field${wide ? ' is-wide' : ''}">${esc(label)}<input class="text-input" type="${type}" data-action-field="${field}"${maxlength ? ` maxlength="${maxlength}"` : ''}${min !== undefined ? ` min="${min}"` : ''}${max !== undefined ? ` max="${max}"` : ''}${required ? ' required' : ''}${placeholder ? ` placeholder="${esc(placeholder)}"` : ''} value="${esc(value ?? '')}" /></label>`;
  };
  const textarea = (label, field, value, options = {}) => {
    const { rows = 3, maxlength, placeholder = '', required = false, wide = true } = options;
    return `<label class="au-field${wide ? ' is-wide' : ''}">${esc(label)}<textarea class="text-input" data-action-field="${field}" rows="${rows}"${maxlength ? ` maxlength="${maxlength}"` : ''}${required ? ' required' : ''}${placeholder ? ` placeholder="${esc(placeholder)}"` : ''}>${esc(value ?? '')}</textarea></label>`;
  };
  const select = (label, field, value, options) => `<label class="au-field">${esc(label)}<select class="text-input" data-action-field="${field}">${options.map(([optionValue, optionLabel]) => `<option value="${optionValue}"${optionValue === value ? ' selected' : ''}>${esc(optionLabel)}</option>`).join('')}</select></label>`;
  const checkbox = (field, checked, text) => `<label class="au-field-inline is-wide"><span><input type="checkbox" data-action-field="${field}"${checked ? ' checked' : ''} /> ${esc(text)}</span></label>`;

  if (action.type === 'notify') {
    return input('通知标题', 'title', action.title, { maxlength: 120, placeholder: '默认使用规则名称' })
      + textarea('通知内容', 'body', action.body, { rows: 2, maxlength: 500, placeholder: '可选说明' })
      + checkbox('silent', action.silent === true, '静默通知（不播放提示音）');
  }
  if (action.type === 'create_task') {
    return input('任务标题', 'title', action.title, { maxlength: 200, required: true })
      + textarea('任务描述', 'description', action.description, { rows: 3, maxlength: 4000 })
      + input('工程路径', 'projectPath', action.projectPath, { placeholder: '当前默认工程' })
      + select('优先级', 'priority', action.priority || 'normal', [['low', 'low'], ['normal', 'normal'], ['high', 'high'], ['urgent', 'urgent']]);
  }
  if (action.type === 'dispatch_task') {
    return input('任务 ID', 'taskId', action.taskId, { maxlength: 100, required: true, placeholder: '任务看板中的待办任务 ID' })
      + input('派发提示词', 'prompt', action.prompt, { maxlength: 6000, required: true, wide: true, placeholder: '发送给空闲 Agent 的提示词（单行）' });
  }
  if (action.type === 'run_script') {
    return input('工程路径', 'projectPath', action.projectPath, { placeholder: '绝对路径', required: true })
      + input('脚本名', 'script', action.script, { placeholder: 'npm script / make 目标', maxlength: 100, required: true })
      + input('超时（毫秒）', 'timeoutMs', action.timeoutMs ?? 120000, { type: 'number', min: 1000, max: 600000 });
  }
  if (action.type === 'remote_worker') {
    return textarea('执行命令', 'command', action.command, { rows: 3, maxlength: 20000, placeholder: '例如 npm test', required: true })
      + input('工作区 ID（可选）', 'workspaceId', action.workspaceId, { maxlength: 200, placeholder: 'workspaceId' })
      + input('角色（可选）', 'role', action.role, { maxlength: 40, placeholder: '例如 build / review' })
      + input('工作区名称（可选）', 'name', action.name, { maxlength: 80, placeholder: '远程工作区名称' })
      + input('本地工程路径（sync 时必填）', 'projectPath', action.projectPath, { placeholder: '绝对路径' })
      + input('远端项目路径（可选）', 'remotePath', action.remotePath, { maxlength: 1024, placeholder: '远端绝对路径，如 /srv/app' })
      + input('远端工作目录（可选）', 'cwd', action.cwd, { maxlength: 4096, placeholder: '远端绝对路径，留空使用同步目录' })
      + input('超时（毫秒）', 'timeoutMs', action.timeoutMs ?? 600000, { type: 'number', min: 1000, max: 3600000 })
      + input('队列等待超时（毫秒）', 'queueTimeoutMs', action.queueTimeoutMs ?? 30000, { type: 'number', min: 0, max: 600000 })
      + checkbox('sync', action.sync === true, '执行前同步本地工程（sync）')
      + '<div class="is-wide au-muted">workspaceId / role / name 至少填写一项；sync 需要本地工程路径。</div>';
  }
  return '';
}

async function openAutomationModal(context) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = context;
  const eventSourceHint = (reason) => esc(reason || '');
  openModal({
    html: `${modalHeader('定时与事件自动化', '规则由你创建；启用后调度与事件监听自动运行。派发与脚本动作受工程路径和预算门禁约束。')}
      <div class="modal-body">
        <div class="form-error" id="au-auto-error" hidden></div>
        <div class="au-section">
          <div class="au-section-head"><h3 id="au-form-title">新建规则</h3><span class="au-muted">定时规则使用 UTC 5 段 cron</span></div>
          <div class="au-form-grid">
            <label class="au-field">规则名称<input class="text-input" id="au-rule-name" maxlength="120" placeholder="例如：每日上午检查" /></label>
            <label class="au-field">规则描述（可选）<input class="text-input" id="au-rule-description" maxlength="500" placeholder="可选说明" /></label>
            <label class="au-field">触发器<select class="text-input" id="au-trigger-type"><option value="schedule">定时 schedule</option><option value="event">事件 event</option></select></label>
            <label class="au-field" id="au-cron-field">cron 表达式<input class="text-input" id="au-cron" placeholder="0 9 * * 1-5" value="0 9 * * *" /></label>
            <label class="au-field" id="au-event-field" hidden>事件类型<select class="text-input" id="au-event">${EVENT_OPTIONS.map(([value, label]) => `<option value="${value}">${esc(label)}</option>`).join('')}</select><span class="au-muted" id="au-event-hint">事件源状态加载中…</span></label>
            ${FILTER_FIELDS.map((field) => `<label class="au-field" data-au-filter="${field.name}" hidden>${esc(field.label)}<input class="text-input" type="${field.type || 'text'}"${field.maxlength ? ` maxlength="${field.maxlength}"` : ''}${field.min !== undefined ? ` min="${field.min}"` : ''}${field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : ''} /></label>`).join('')}
            <div class="is-wide">
              <div class="au-section-head"><h3>动作</h3><div class="au-actions"><span class="au-muted" id="au-action-count"></span><button class="btn btn-ghost" id="au-action-add" type="button">添加动作</button></div></div>
              <div class="au-action-list" id="au-actions"></div>
            </div>
            <label class="au-field-inline is-wide"><span><input type="checkbox" id="au-rule-enabled" checked /> <span id="au-rule-enabled-label">创建后立即启用</span></span></label>
          </div>
          <div class="au-actions">
            <button class="btn btn-primary" id="au-rule-create" type="button">保存规则</button>
            <button class="btn btn-ghost" id="au-rule-cancel-edit" type="button" hidden>取消编辑</button>
          </div>
          <details class="au-event-source-info" id="au-event-source-info" hidden>
            <summary class="au-muted">事件源可用性</summary>
            <div id="au-event-sources"></div>
          </details>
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
      let eventSources = new Map();
      let eventSourcesLoaded = false;
      let editingRuleId = null;
      let actions = [defaultAction('notify')];

      const readActionCard = (card) => {
        const value = (field) => {
          const element = card.querySelector(`[data-action-field="${field}"]`);
          if (!element) return '';
          return element.type === 'checkbox' ? element.checked : String(element.value ?? '').trim();
        };
        const type = value('type') || 'notify';
        if (type === 'notify') return { type, title: value('title'), body: value('body'), silent: value('silent') === true };
        if (type === 'create_task') return { type, title: value('title'), description: value('description'), priority: value('priority') || 'normal', projectPath: value('projectPath') };
        if (type === 'dispatch_task') return { type, taskId: value('taskId'), prompt: value('prompt') };
        if (type === 'run_script') return { type, projectPath: value('projectPath'), script: value('script'), timeoutMs: value('timeoutMs') };
        if (type === 'remote_worker') {
          return {
            type, command: value('command'), workspaceId: value('workspaceId'), role: value('role'), name: value('name'),
            projectPath: value('projectPath'), remotePath: value('remotePath'), cwd: value('cwd'),
            timeoutMs: value('timeoutMs'), queueTimeoutMs: value('queueTimeoutMs'), sync: value('sync') === true,
          };
        }
        return defaultAction(type);
      };
      const readActionsFromDom = () => {
        const cards = [...modal.querySelectorAll('#au-actions [data-action-card]')];
        return cards.length ? cards.map(readActionCard) : actions.map((action) => ({ ...action }));
      };

      const renderActions = () => {
        $('#au-actions').innerHTML = actions.map((action, index) => `
          <div class="au-step-card au-action-card" data-action-card data-action-index="${index}">
            <div class="au-step-head">
              <span class="au-step-id">#${index + 1}</span>
              <span class="au-step-title">动作</span>
              <select class="text-input" data-action-field="type" aria-label="动作类型">${Object.entries(ACTION_LABELS).map(([value, label]) => `<option value="${value}"${value === action.type ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>
              <button class="btn btn-ghost au-action-remove" type="button" data-action-remove${actions.length === 1 ? ' disabled' : ''}>删除</button>
            </div>
            <div class="au-form-grid">${actionFieldsHtml(action, esc)}</div>
          </div>`).join('');
        $('#au-action-add').disabled = actions.length >= MAX_ACTIONS;
        $('#au-action-count').textContent = `${actions.length} / ${MAX_ACTIONS}`;
      };

      const syncEventHint = () => {
        const hint = $('#au-event-hint');
        if (!hint) return;
        const source = eventSources.get($('#au-event').value);
        if (!eventSourcesLoaded) {
          hint.textContent = '事件源状态加载中…';
          return;
        }
        if (!source) {
          hint.textContent = '事件源状态未知';
          return;
        }
        hint.innerHTML = `<span class="au-badge ${source.automatic ? 'is-success' : 'is-muted'}">${source.automatic ? '自动' : '仅显式'}</span> <span>${eventSourceHint(source.reason)}</span>`;
      };

      const syncTrigger = ({ clearHidden = true } = {}) => {
        const schedule = $('#au-trigger-type').value === 'schedule';
        $('#au-cron-field').hidden = !schedule;
        $('#au-event-field').hidden = schedule;
        const allowed = schedule ? new Set() : new Set(EVENT_FILTERS[$('#au-event').value] || []);
        for (const label of modal.querySelectorAll('[data-au-filter]')) {
          const visible = allowed.has(label.dataset.auFilter);
          label.hidden = !visible;
          if (!visible && clearHidden) {
            const inputEl = label.querySelector('input');
            if (inputEl) inputEl.value = '';
          }
        }
        syncEventHint();
      };

      const updateFormMode = () => {
        const editing = Boolean(editingRuleId);
        $('#au-form-title').textContent = editing ? '编辑规则' : '新建规则';
        $('#au-rule-create').textContent = editing ? '保存修改' : '保存规则';
        $('#au-rule-cancel-edit').hidden = !editing;
        $('#au-rule-enabled-label').textContent = editing ? '启用规则' : '创建后立即启用';
      };

      const resetForm = () => {
        editingRuleId = null;
        $('#au-rule-name').value = '';
        $('#au-rule-description').value = '';
        $('#au-trigger-type').value = 'schedule';
        $('#au-cron').value = '0 9 * * *';
        $('#au-event').value = EVENT_OPTIONS[0][0];
        $('#au-rule-enabled').checked = true;
        for (const label of modal.querySelectorAll('[data-au-filter]')) {
          const inputEl = label.querySelector('input');
          if (inputEl) inputEl.value = '';
        }
        actions = [defaultAction('notify')];
        renderActions();
        syncTrigger({ clearHidden: false });
        updateFormMode();
      };

      const populateForm = (rule) => {
        editingRuleId = rule.id;
        $('#au-rule-name').value = rule.name || '';
        $('#au-rule-description').value = rule.description || '';
        const trigger = rule.trigger || {};
        $('#au-trigger-type').value = trigger.type === 'event' ? 'event' : 'schedule';
        if (trigger.type === 'event') {
          $('#au-event').value = trigger.event || EVENT_OPTIONS[0][0];
        } else {
          $('#au-cron').value = trigger.cron || '0 9 * * *';
        }
        const filters = trigger.filters && typeof trigger.filters === 'object' ? trigger.filters : {};
        for (const label of modal.querySelectorAll('[data-au-filter]')) {
          const inputEl = label.querySelector('input');
          if (!inputEl) continue;
          const value = filters[label.dataset.auFilter];
          inputEl.value = value === undefined || value === null ? '' : String(value);
        }
        $('#au-rule-enabled').checked = rule.enabled !== false;
        const rawActions = Array.isArray(rule.actions) && rule.actions.length ? rule.actions : [defaultAction('notify')];
        actions = rawActions.slice(0, MAX_ACTIONS).map(draftAction);
        renderActions();
        syncTrigger({ clearHidden: false });
        updateFormMode();
        setError('');
        modal.querySelector('.modal-body')?.scrollTo(0, 0);
        $('#au-rule-name').focus();
      };

      const readFilters = () => {
        const filters = {};
        for (const label of modal.querySelectorAll('[data-au-filter]')) {
          const inputEl = label.querySelector('input');
          const value = String(inputEl?.value || '').trim();
          if (!value) continue;
          const name = label.dataset.auFilter;
          if (name === 'prNumber') {
            const number = Number(value);
            if (!Number.isInteger(number) || number <= 0) throw new Error('PR 编号必须是正整数');
            filters.prNumber = number;
          } else {
            filters[name] = value;
          }
        }
        return filters;
      };

      const integerValue = (raw, fallback, min, max, label) => {
        const text = String(raw ?? '').trim();
        if (!text) return fallback;
        const value = Number(text);
        if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label}必须是 ${min}–${max} 的整数`);
        return value;
      };

      const normalizeAction = (action, index, ruleName) => {
        const prefix = `动作 ${index + 1}：`;
        if (action.type === 'notify') {
          const title = action.title || (!action.body ? ruleName : '');
          return { type: 'notify', title, body: action.body, silent: action.silent === true };
        }
        if (action.type === 'create_task') {
          if (!action.title) throw new Error(prefix + '请填写任务标题');
          return {
            type: 'create_task', title: action.title, description: action.description,
            priority: action.priority || 'normal', projectPath: action.projectPath || '',
          };
        }
        if (action.type === 'dispatch_task') {
          if (!action.taskId) throw new Error(prefix + '请填写任务 ID');
          if (!action.prompt) throw new Error(prefix + '请填写派发提示词');
          return { type: 'dispatch_task', taskId: action.taskId, prompt: action.prompt };
        }
        if (action.type === 'run_script') {
          if (!action.projectPath) throw new Error(prefix + '请填写工程路径');
          if (!action.script) throw new Error(prefix + '请填写脚本名');
          return {
            type: 'run_script', projectPath: action.projectPath, script: action.script,
            timeoutMs: integerValue(action.timeoutMs, 120000, 1000, 600000, prefix + '超时（毫秒）'),
          };
        }
        if (action.type === 'remote_worker') {
          if (!action.command) throw new Error(prefix + '请填写执行命令');
          if (!action.workspaceId && !action.role && !action.name) throw new Error(prefix + '请至少填写 workspaceId、role 或 name');
          if (action.sync && !action.projectPath) throw new Error(prefix + '勾选 sync 时必须填写本地工程路径');
          return {
            type: 'remote_worker', command: action.command, workspaceId: action.workspaceId, role: action.role, name: action.name,
            projectPath: action.projectPath, remotePath: action.remotePath, cwd: action.cwd,
            timeoutMs: integerValue(action.timeoutMs, 600000, 1000, 3600000, prefix + '超时（毫秒）'),
            queueTimeoutMs: integerValue(action.queueTimeoutMs, 30000, 0, 600000, prefix + '队列等待超时（毫秒）'),
            sync: action.sync === true,
          };
        }
        throw new Error(prefix + '不支持的动作类型');
      };

      const readRule = () => {
        const name = $('#au-rule-name').value.trim();
        if (!name) throw new Error('请填写规则名称');
        const triggerType = $('#au-trigger-type').value;
        let trigger;
        if (triggerType === 'schedule') {
          trigger = { type: 'schedule', cron: $('#au-cron').value.trim(), timezone: 'utc' };
        } else {
          const filters = readFilters();
          trigger = { type: 'event', event: $('#au-event').value, ...(Object.keys(filters).length ? { filters } : {}) };
        }
        return {
          name,
          description: $('#au-rule-description').value.trim(),
          enabled: $('#au-rule-enabled').checked,
          trigger,
          actions: readActionsFromDom().map((action, index) => normalizeAction(action, index, name)),
        };
      };

      const applyEventSources = (sources) => {
        eventSources = new Map((Array.isArray(sources) ? sources : []).map((item) => [item.type, item]));
        eventSourcesLoaded = true;
        const list = $('#au-event-sources');
        const info = $('#au-event-source-info');
        if (!eventSources.size) {
          list.innerHTML = '';
          info.hidden = true;
          syncEventHint();
          return;
        }
        list.innerHTML = [...eventSources.values()].map((item) => `
          <div class="au-event-source-row">
            <div class="au-event-source-head"><strong>${esc(EVENT_LABELS[item.type] || item.label || item.type)}</strong><span class="au-badge ${item.automatic ? 'is-success' : 'is-muted'}">${item.automatic ? '自动' : '仅显式'}</span></div>
            <div class="au-dim">${esc(item.reason || '')}</div>
          </div>`).join('');
        info.hidden = false;
        syncEventHint();
      };

      const load = async () => {
        setError('');
        try {
          const [data, runs] = await Promise.all([
            apiFetch('/api/automation/rules'),
            apiFetch('/api/automation/runs?limit=30'),
          ]);
          const status = data.status || {};
          const sources = Array.isArray(data.eventSources) ? data.eventSources : [];
          const automaticCount = sources.filter((item) => item && item.automatic).length;
          $('#au-status-line').textContent = `${status.running ? '运行中' : '已停止'} · ${data.rules?.length || 0} 条规则 · 事件源 ${sources.length}（自动 ${automaticCount}）`;
          applyEventSources(sources);
          rulesById = new Map((data.rules || []).map((rule) => [rule.id, rule]));
          if (editingRuleId && !rulesById.has(editingRuleId)) resetForm();
          $('#au-rules').innerHTML = data.rules?.length
            ? `<table class="data-table"><thead><tr><th>名称</th><th>触发</th><th>动作</th><th>状态</th><th>下次</th><th></th></tr></thead><tbody>${data.rules.map((rule) => `
              <tr>
                <td><strong>${esc(rule.name)}</strong><div class="au-dim">${esc(rule.description || rule.id)}</div></td>
                <td>${esc(triggerLabel(rule.trigger))}</td>
                <td>${esc(actionsLabel(rule.actions))}</td>
                <td>${rule.enabled ? '已启用' : '已停用'}${rule.lastStatus ? `<div class="au-dim">${esc(rule.lastStatus)}</div>` : ''}</td>
                <td>${esc(fmtTime(rule.nextRunAt))}</td>
                <td><div class="au-actions">
                  <button class="btn btn-ghost" type="button" data-auto-edit="${esc(rule.id)}">编辑</button>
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
                <td>${esc((run.actions || []).map((item) => `${ACTION_LABELS[item.type] || item.type}:${item.status}${item.error ? `(${item.error})` : ''}`).join('；'))}</td>
              </tr>`).join('')}</tbody></table>`
            : '<p class="au-muted">还没有运行记录。</p>';
          modal.querySelectorAll('[data-auto-edit]').forEach((button) => {
            button.onclick = () => {
              const rule = rulesById.get(button.dataset.autoEdit);
              if (!rule) return;
              populateForm(rule);
            };
          });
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
              const ruleId = button.dataset.autoDelete;
              try {
                await apiFetch(`/api/automation/rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' });
                if (editingRuleId === ruleId) resetForm();
                await load();
              } catch (err) { setError(err?.message || '删除失败'); }
            };
          });
        } catch (err) {
          setError(err?.message || '读取自动化规则失败');
        }
      };

      $('#au-actions').addEventListener('click', (event) => {
        const remove = event.target.closest('[data-action-remove]');
        if (!remove) return;
        const card = remove.closest('[data-action-card]');
        if (!card) return;
        const index = Number(card.dataset.actionIndex);
        if (!Number.isInteger(index) || actions.length <= 1) return;
        actions = readActionsFromDom();
        actions.splice(index, 1);
        renderActions();
      });
      $('#au-actions').addEventListener('change', (event) => {
        const select = event.target.closest('[data-action-field="type"]');
        if (!select) return;
        const card = select.closest('[data-action-card]');
        if (!card) return;
        const index = Number(card.dataset.actionIndex);
        if (!Number.isInteger(index)) return;
        actions = readActionsFromDom();
        actions[index] = defaultAction(select.value);
        renderActions();
        modal.querySelectorAll('#au-actions [data-action-card]')[index]?.querySelector('[data-action-field="type"]')?.focus();
      });
      $('#au-action-add').onclick = () => {
        if (actions.length >= MAX_ACTIONS) return;
        actions = readActionsFromDom();
        actions.push(defaultAction('notify'));
        renderActions();
        const cards = modal.querySelectorAll('#au-actions [data-action-card]');
        cards[cards.length - 1]?.querySelector('[data-action-field="type"]')?.focus();
      };
      $('#au-trigger-type').onchange = () => syncTrigger();
      $('#au-event').onchange = () => syncTrigger();
      $('#au-runs-refresh').onclick = () => load();
      $('#au-rule-cancel-edit').onclick = () => { setError(''); resetForm(); };
      $('#au-rule-create').onclick = async () => {
        setError('');
        const button = $('#au-rule-create');
        if (button.disabled) return;
        button.disabled = true;
        try {
          const rule = readRule();
          if (editingRuleId) {
            await apiFetch(`/api/automation/rules/${encodeURIComponent(editingRuleId)}`, { method: 'PATCH', body: rule });
            showToast?.({ tone: 'success', title: '自动化规则已更新' });
          } else {
            await apiFetch('/api/automation/rules', { method: 'POST', body: rule });
            showToast?.({ tone: 'success', title: '自动化规则已保存' });
          }
          resetForm();
          await load();
        } catch (err) {
          setError(err?.message || '保存规则失败');
        } finally {
          if (button.isConnected) button.disabled = false;
        }
      };
      resetForm();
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
      keywords: 'automation schedule cron event watcher rule edit remote worker 自动化 定时 事件 规则 触发 编辑 远程',
      hint: '创建和编辑按 cron 或事件触发的自动化规则，支持任务、派发、脚本、通知与远程 worker 动作',
      run: () => openAutomationModal(context()),
    },
  ];
}
