import { comparisonTarget, isAvailableAgent, matchesTarget } from './comparison-target.js';
import { formatLocalTimestamp } from './format-utils.js';
import { linkedWorktree, recommendTaskStart } from './task-recommendation.js';
import { deliveryLabel, paneState, taskPane } from './task-execution.js';

const STATUSES = [
  { id: 'todo', label: '待办' },
  { id: 'in_progress', label: '进行中' },
  { id: 'blocked', label: '受阻' },
  { id: 'done', label: '已完成' },
];
const STATUS_ORDER = STATUSES.map((s) => s.id);
const TODO_QUEUES = { ready: '可开工', waiting: '等待前置' };
export const PRIORITIES = [
  { id: 'urgent', label: '紧急' },
  { id: 'high', label: '高' },
  { id: 'normal', label: '普通' },
  { id: 'low', label: '低' },
];
export const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.id, s.label]));
export const PRIORITY_LABEL = Object.fromEntries(PRIORITIES.map((p) => [p.id, p.label]));
const PRIORITY_ORDER = PRIORITIES.map((p) => p.id);

function baseName(p) {
  return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
}

export function taskBrief(task) {
  const lines = [`# ${task.title}`, `状态：${STATUS_LABEL[task.status] || task.status} · 优先级：${PRIORITY_LABEL[task.priority] || task.priority}`];
  if (task.projectPath) lines.push(`工程：${baseName(task.projectPath)}`);
  if (task.branch) lines.push(`分支：${task.branch}`);
  if (task.worktreePath) lines.push(`独立工作区：${task.worktreePath}`);
  if (task.issue) lines.push(`Issue：${task.issue}`);
  if (task.description) lines.push('', task.description);
  if (task.acceptance) lines.push('', '验收标准：', task.acceptance);
  if (task.reviewFeedback) lines.push('', '复审退回意见：', task.reviewFeedback);
  const openFindings = (task.reviews || []).flatMap((review) => review.findings || []).filter((finding) => !finding.resolvedAt);
  if (openFindings.length) lines.push('', `待处理审阅问题：${openFindings.length}`, ...openFindings.map((finding) => `- ${finding.severity} ${finding.text}`));
  lines.push('', '请先说明计划再实施；完成后给出可验证的结果，不要自行判定任务已完成。');
  return lines.join('\n');
}

function hasCycle(tasks, selfId, deps) {
  const edges = new Map(tasks.map((t) => [t.id, t.dependencies || []]));
  edges.set(selfId, deps);
  const seen = new Set();
  const stack = [...deps];
  while (stack.length) {
    const id = stack.pop();
    if (id === selfId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(edges.get(id) || []));
  }
  return false;
}

export function openTaskBoard(ctx, prefill = {}) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = ctx;
  let data = { revision: -1, tasks: [] };
  let dirty = false;
  const batch = prefill.createdIds && new Set(prefill.createdIds);
  const filter = { text: '', project: batch ? 'batch' : 'all', status: 'all', priority: 'all' };
  let busy = false;
  let modalEl = null;
  let tick = null;

  const html = `
    ${modalHeader('任务看板', '跨工程本地任务：手动迁移状态；等待/错误来自实时窗格，空闲不代表完成')}
    <div class="modal-body task-board">
      <div class="form-error" id="tb-error" hidden></div>
      <div class="tb-toolbar">
        <input class="text-input" id="tb-filter-text" type="search" placeholder="搜索标题、描述、分支或 Issue" aria-label="搜索任务" />
        <select class="text-input" id="tb-filter-project" aria-label="按工程筛选">
          <option value="all">全部工程</option>
          <option value="current">当前工程</option>
          ${batch ? `<option value="batch" selected>本次创建（${batch.size}）</option>` : ''}
        </select>
        <select class="text-input" id="tb-filter-status" aria-label="按状态筛选">
          <option value="all">全部状态</option>
          <option value="open">未完成</option>
          ${Object.entries(TODO_QUEUES).map(([id, label]) => `<option value="${id}">${label}（按优先级）</option>`).join('')}
          ${STATUSES.map((s) => `<option value="${s.id}">${s.label}</option>`).join('')}
        </select>
        <select class="text-input" id="tb-filter-priority" aria-label="按优先级筛选">
          <option value="all">全部优先级</option>
          ${PRIORITIES.map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}
        </select>
        <button class="btn btn-primary" type="button" id="tb-new">新建任务</button>
      </div>
      <div class="tb-summary" id="tb-summary"></div>
      <div class="tb-editor" id="tb-editor" hidden></div>
      <div class="tb-detail" id="tb-detail" hidden></div>
      <div class="tb-board" id="tb-board" aria-live="polite"></div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
      <span class="foot-spacer"></span>
      <button class="btn" type="button" id="tb-dispatch">任务调度…</button>
      ${prefill.monitor ? '<button class="btn" type="button" id="tb-monitor">返回执行监控</button>' : ''}
      <button class="btn btn-ghost" type="button" id="tb-templates">协作模板…</button>
      <button class="btn btn-ghost" type="button" id="tb-effectiveness">${prefill.effectiveness ? '返回效能统计' : '效能统计…'}</button>
      <button class="btn" type="button" id="tb-refresh">刷新</button>
    </div>`;

  const canDiscard = () => !dirty || window.confirm('放弃尚未保存的任务草稿？');
  openModal({
    html,
    onBeforeClose: canDiscard,
    onMount(modal, close) {
      modalEl = modal;
      const $ = (sel) => modal.querySelector(sel);
      const errorEl = $('#tb-error');
      const boardEl = $('#tb-board');
      const editorEl = $('#tb-editor');
      const detailEl = $('#tb-detail');
      const summaryEl = $('#tb-summary');
      const setError = (msg = '') => {
        errorEl.textContent = msg;
        errorEl.hidden = !msg;
        if (msg) errorEl.scrollIntoView({ block: 'nearest' });
      };
      const paneMap = () => new Map(ctx.getPanes().map((pane) => [pane.id, pane]));
      const workspace = (task) => task.worktreePath || task.projectPath || ctx.projectPath;
      const inProject = (task) => ctx.isCurrentProject() && ctx.sameProject(workspace(task));
      const linkedPane = (task, panes) => taskPane(task, panes.get(task.paneId), ctx);
      const hideEditor = () => {
        dirty = false;
        editorEl.hidden = true;
        editorEl.replaceChildren();
      };
      const projectLabel = (p) => baseName(p) || '未指定工程';
      const byId = new Map();
      const pendingCounts = new Map();
      const reviewTarget = (task) => task?.reviewSource ? byId.get(task.reviewSource.taskId) || task : task;
      const depDone = (id) => byId.get(id)?.status === 'done';
      // Build once per snapshot, not on every keystroke or pane update.
      function setBoard(next) {
        data = next;
        byId.clear();
        pendingCounts.clear();
        for (const task of data.tasks) byId.set(task.id, task);
        for (const task of data.tasks) {
          if (!task.dependencies?.length) continue;
          let pending = 0;
          for (const id of task.dependencies) if (!depDone(id)) pending++;
          if (pending) pendingCounts.set(task.id, pending);
        }
      }
      const pendingCount = (task) => pendingCounts.get(task.id) || 0;
      const ready = (task) => !pendingCounts.has(task.id);
      const canStart = (task) => task.status === 'todo' && ready(task);
      const inspectWorkspace = (task) => apiFetch(`/api/git/worktrees?path=${encodeURIComponent(task.projectPath)}`);
      const showTask = (id) => {
        if (modal.isConnected && byId.has(id)) renderDetail(byId.get(id));
        else ctx.openTasks({ detailId: id });
      };
      const openWorkspace = async (task) => {
        try {
          const match = linkedWorktree(task, await inspectWorkspace(task), ctx.samePath);
          if (!match) throw new Error('关联工作区或分支已变化，请检查 Git Worktree 或解除关联。');
          if (modal.isConnected && byId.get(task.id) === task && close({ restoreFocus: false })) ctx.openProject(match.path);
        } catch (error) { setError(error.message); }
      };

      const save = async (payload, method, id) => {
        if (busy) return;
        busy = true;
        try {
          const previous = byId.get(id);
          const target = id ? `/api/tasks/${encodeURIComponent(id)}` : '/api/tasks';
          const result = method === 'DELETE'
            ? await apiFetch(`${target}?revision=${encodeURIComponent(String(data.revision))}`, { method })
            : await apiFetch(target, { method, body: { ...payload, revision: data.revision }, timeoutMs: payload.allocateWorktree ? 150000 : 60000 });
          if (result.revision >= data.revision) setBoard(result);
          setError('');
          detailEl.hidden = true;
          render();
          const saved = byId.get(result.task?.id);
          if (result.worktree && saved) {
            showToast({ title: '已分配独立工作区', text: saved.worktreePath });
            renderDetail(saved);
          } else if (saved?.status === 'done' && previous?.status !== 'done') {
            const reviewTask = saved.reviewSource ? data.tasks.find((item) => item.id === saved.reviewSource.taskId) || saved : saved;
            showToast({ title: saved.reviewSource ? '修复已完成，可回写复审结果' : '任务已完成，可交给另一位 Agent 审阅', text: saved.title,
              actionLabel: inProject(reviewTask) ? (saved.reviewSource ? '回到复审' : '选择变更') : '查看任务',
              onAction: () => inProject(reviewTask) ? ctx.openReview(reviewTask) : showTask(saved.id) });
          } else {
            showToast({ title: method === 'POST' ? '已创建任务' : method === 'DELETE' ? '已删除任务' : '已保存任务' });
          }
          if (result.readyTasks.length) {
            showToast({ title: `${result.readyTasks.length} 项任务的前置依赖已完成`,
              text: result.readyTasks.slice(0, 3).map((item) => item.title).join('、'),
              actionLabel: '查看任务', onAction: () => showTask(result.readyTasks[0].id) });
          }
          return true;
        } catch (err) {
          if (err.code === 'TASK_REVISION') {
            if (await load()) setError('其他窗口已修改任务列表，已刷新。请核对最新内容后再保存。');
          } else {
            setError(err.message || '保存失败');
          }
        } finally {
          busy = false;
        }
      };

      async function load() {
        try {
          const next = await apiFetch('/api/tasks');
          if (next.revision < data.revision) return false;
          setBoard(next);
          detailEl.hidden = true;
          setError('');
          render();
          return true;
        } catch (err) {
          setError(err.message || '无法读取任务');
          return false;
        }
      }

      const filtered = (queue) => {
        const text = filter.text.trim().toLowerCase();
        const list = data.tasks.filter((task) => {
          if (filter.project === 'batch' && !batch.has(task.id)) return false;
          if (filter.project === 'current' && task.projectPath && !ctx.sameProject(task.projectPath) && !ctx.sameProject(workspace(task))) return false;
          if (queue && (task.status !== 'todo' || ready(task) !== (filter.status === 'ready'))) return false;
          if (filter.status === 'open' && task.status === 'done') return false;
          if (STATUS_ORDER.includes(filter.status) && task.status !== filter.status) return false;
          if (filter.priority !== 'all' && task.priority !== filter.priority) return false;
          if (!text) return true;
          return [task.title, task.description, task.branch, task.issue].join('\n').toLowerCase().includes(text);
        });
        if (queue) list.sort((a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority));
        return list;
      };

      function cardHtml(task, panes) {
        const meta = task.paneId ? linkedPane(task, panes) : null;
        const state = task.paneId ? paneState(meta) : null;
        const idx = STATUS_ORDER.indexOf(task.status);
        const pending = pendingCount(task);
        const detailLabel = task.status !== 'todo' ? '详情' : pending ? '详情 · 查看依赖' : '详情 · 开工建议';
        return `<article class="tb-card" data-task="${esc(task.id)}">
          <div class="tb-card-head">
            <span class="tb-pri tb-pri-${esc(task.priority)}">${esc(PRIORITY_LABEL[task.priority] || task.priority)}</span>
            <strong class="tb-title">${esc(task.title)}</strong>
          </div>
          ${task.description ? `<p class="tb-desc">${esc(task.description.slice(0, 240))}</p>` : ''}
          <div class="tb-meta">
            <span>${esc(projectLabel(task.projectPath))}</span>
            ${task.branch ? `<span>分支 ${esc(task.branch)}</span>` : ''}
            ${task.worktreePath ? `<span title="${esc(task.worktreePath)}">独立工作区 · ${esc(baseName(task.worktreePath))}</span>` : ''}
            ${task.issue ? `<span>Issue ${esc(task.issue)}</span>` : ''}
            ${task.agentId ? `<span>Agent ${esc(task.agentId)}</span>` : ''}
            ${task.model ? `<span>模型 ${esc(task.model)}</span>` : ''}
            ${task.usage ? `<span>用量 ${esc(task.usage)}</span>` : ''}
            ${task.elapsedMs ? `<span>耗时 ${esc(Math.round(task.elapsedMs / 60000))} 分钟</span>` : ''}
          </div>
          ${state ? `<div class="tb-pane tb-pane-${state.tone}">${esc(meta?.title || task.paneId)} · ${esc(state.label)}</div>` : ''}
          ${task.dispatch ? `<div class="tb-deps">调度：${esc(deliveryLabel(task.dispatch.delivery))}</div>` : ''}
          ${task.dependencies?.length ? `<div class="tb-deps">前置已完成 ${task.dependencies.length - pending}/${task.dependencies.length}</div>` : ''}
          ${(task.reviews || []).length ? `<div class="tb-review-state">审阅 ${(task.reviews || []).length} 轮 · 待处理 ${(task.reviews || []).flatMap((review) => review.findings || []).filter((finding) => !finding.resolvedAt).length} 项</div>` : ''}
          ${task.reviewSource ? '<div class="tb-review-state tb-review-fix">审阅修复任务 · 完成后需复审</div>' : ''}
          <div class="tb-actions">
            <button class="link-btn" type="button" data-act="move" data-to="${STATUS_ORDER[idx - 1] || ''}" ${idx <= 0 ? 'disabled' : ''}>← 上一状态</button>
            <button class="link-btn" type="button" data-act="move" data-to="${STATUS_ORDER[idx + 1] || ''}" ${idx >= STATUS_ORDER.length - 1 ? 'disabled' : ''}>下一状态 →</button>
            <button class="link-btn" type="button" data-act="detail">${detailLabel}</button>
            <button class="link-btn" type="button" data-act="edit">编辑</button>
            ${task.paneId ? '<button class="link-btn" type="button" data-act="focus">跳到窗格</button>' : ''}
            <button class="link-btn" type="button" data-act="send">发给 Agent</button>
            ${task.worktreePath ? '<button class="link-btn" type="button" data-act="workspace">打开工作区</button>' : ''}
            ${task.status === 'done' ? `<button class="link-btn" type="button" data-act="review">${task.reviewSource ? '回源任务复审' : '交叉审阅'}</button>` : ''}
            <button class="link-btn" type="button" data-act="tasks">创建任务</button>
            <button class="link-btn tb-danger" type="button" data-act="delete">删除</button>
          </div>
        </article>`;
      }

      function render() {
        const queue = TODO_QUEUES[filter.status];
        const list = filtered(queue);
        const panes = paneMap();
        boardEl.classList.toggle('tb-queue', Boolean(queue));
        if (queue) {
          summaryEl.textContent = `共 ${data.tasks.length} 项，筛选后${queue} ${list.length} 项 · 按优先级排列`;
          boardEl.innerHTML = list.map((task) => cardHtml(task, panes)).join('') || `<div class="tb-empty">没有符合筛选条件的待办（${queue}）</div>`;
          return;
        }
        const columns = new Map(STATUSES.map((s) => [s.id, []]));
        let startable = 0;
        for (const task of list) {
          columns.get(task.status).push(task);
          if (canStart(task)) startable++;
        }
        summaryEl.textContent = `共 ${data.tasks.length} 项，筛选后 ${list.length} 项 · ` + STATUSES.map((s) =>
          `${s.label} ${columns.get(s.id).length}${s.id === 'todo' ? `（可开工 ${startable}，等待前置 ${columns.get('todo').length - startable}）` : ''}`).join(' · ');
        boardEl.innerHTML = STATUSES.map((s) => `<section class="tb-col">
            <h3>${s.label} <span class="tb-count">${columns.get(s.id).length}</span></h3>
            <div class="tb-col-body">${columns.get(s.id).map((task) => cardHtml(task, panes)).join('') || '<div class="tb-empty">暂无任务</div>'}</div>
          </section>`).join('');
      }

      function renderEditor(task = null, draft = {}, allocate = false) {
        if (busy || !canDiscard()) return;
        const paneOptions = paneMap();
        const fields = task || draft;
        const selectedPane = linkedPane(fields, paneOptions);
        dirty = Boolean(draft.title || draft.description);
        detailEl.hidden = true;
        editorEl.hidden = false;
        editorEl.innerHTML = `
          <form class="tb-form" id="tb-form">
            <div class="form-label"><span>${task ? '编辑任务' : '新建任务'}</span><span class="hint">Ctrl/⌘ + Enter 保存</span></div>
            <label class="form-label" for="tb-title"><span>标题</span></label>
            <input class="text-input" id="tb-title" name="title" maxlength="300" required value="${esc(fields.title || '')}" />
            <label class="form-label" for="tb-desc"><span>描述</span></label>
            <textarea class="text-input pr-textarea" id="tb-desc" name="description" rows="3" maxlength="12000">${esc(fields.description || '')}</textarea>
            <div class="tb-form-row">
              <label class="form-label"><span>状态</span>
                <select class="text-input" name="status">${STATUSES.map((s) => `<option value="${s.id}" ${((task?.status || 'todo') === s.id) ? 'selected' : ''}>${s.label}</option>`).join('')}</select>
              </label>
              <label class="form-label"><span>优先级</span>
                <select class="text-input" name="priority">${PRIORITIES.map((p) => `<option value="${p.id}" ${((task?.priority || 'normal') === p.id) ? 'selected' : ''}>${p.label}</option>`).join('')}</select>
              </label>
            </div>
            <div class="tb-form-row">
              <label class="form-label"><span>工程</span>
                <input class="text-input" name="projectPath" ${task?.worktreePath ? 'readonly' : ''} value="${esc(fields.projectPath ?? ctx.projectPath ?? '')}" />
              </label>
              <label class="form-label"><span>分支</span>
                <input class="text-input" name="branch" maxlength="300" ${task?.worktreePath ? 'readonly' : ''} value="${esc(task?.branch || '')}" />
              </label>
              <label class="form-label"><span>Issue</span>
                <input class="text-input" name="issue" maxlength="500" value="${esc(task?.issue || '')}" />
              </label>
            </div>
            ${task?.worktreePath ? `<p class="window-hint">独立工作区：${esc(task.worktreePath)}。如需更换，请先在详情中解除关联。</p>` : `
              <label class="settings-check"><input type="checkbox" name="allocate" /> 保存时分配独立 Worktree 并开始任务</label>
              <div id="tb-allocation" hidden>
                <label class="form-label">基准引用（可选）<input class="text-input" name="base" maxlength="200" placeholder="默认 HEAD" /></label>
                <p class="window-hint">在仓库同级目录检出上方分支，分支不存在时从基准新建。会取消原窗格关联，不会自动启动 Agent。</p>
              </div>`}
            <div class="tb-form-row">
              <label class="form-label"><span>关联窗格</span>
                <select class="text-input" name="paneId">
                  <option value="">不关联</option>
                  ${[...paneOptions.values()].map((p) => `<option value="${esc(p.id)}" ${selectedPane === p ? 'selected' : ''}>${esc(p.title || p.id)} · ${esc(p.id)}${p.agent ? '（Agent）' : ''}</option>`).join('')}
                </select>
              </label>
              <label class="form-label"><span>Agent</span>
                <input class="text-input" name="agentId" value="${esc(fields.agentId || '')}" />
              </label>
              <label class="form-label"><span>会话 ID</span>
                <input class="text-input" name="sessionId" value="${esc(fields.sessionId || '')}" />
              </label>
            </div>
            <label class="form-label"><span>依赖任务</span></label>
            <select class="text-input" name="dependencies" multiple size="4">
              ${data.tasks.filter((t) => t.id !== task?.id).map((t) => `<option value="${esc(t.id)}" ${task?.dependencies?.includes(t.id) ? 'selected' : ''}>${esc(t.title)}（${esc(STATUS_LABEL[t.status] || t.status)}）</option>`).join('')}
            </select>
            <label class="form-label" for="tb-accept"><span>验收标准</span></label>
            <textarea class="text-input pr-textarea" id="tb-accept" name="acceptance" rows="2">${esc(task?.acceptance || '')}</textarea>
            <div class="tb-form-actions">
              <button class="btn btn-ghost" type="button" data-tb-cancel>取消</button>
              <span class="foot-spacer"></span>
              <button class="btn btn-primary" type="submit">${task ? '保存' : '创建'}</button>
            </div>
          </form>`;
        const form = editorEl.querySelector('#tb-form');
        const inputs = form.elements;
        const syncAllocation = () => {
          const enabled = inputs.allocate.checked;
          $('#tb-allocation').hidden = !enabled;
          inputs.branch.required = enabled;
          inputs.paneId.disabled = enabled;
          if (enabled) {
            inputs.status.value = 'in_progress';
            if (!inputs.branch.value) inputs.branch.focus();
          }
        };
        inputs.allocate?.addEventListener('change', syncAllocation);
        form.addEventListener('input', () => { dirty = true; });
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (busy) return;
          const latest = task && data.tasks.find((t) => t.id === task.id);
          if (task && !latest) { setError('该任务已删除，请先复制需要保留的草稿内容。'); return; }
          if (task && latest.updatedAt !== task.updatedAt && !window.confirm('这项任务已被修改。确定用当前草稿覆盖最新内容？')) return;
          const fd = new FormData(form);
          const payload = {};
          for (const key of ['title', 'description', 'status', 'priority', 'projectPath', 'branch', 'issue', 'paneId', 'agentId', 'sessionId', 'acceptance']) {
            payload[key] = String(fd.get(key) || '');
          }
          payload.dependencies = [...form.querySelector('[name="dependencies"]').selectedOptions].map((o) => o.value);
          if (inputs.allocate?.checked) {
            if (payload.status !== 'in_progress') { setError('分配工作区需要将状态设为进行中。'); return; }
            payload.allocateWorktree = { branch: payload.branch, base: inputs.base.value.trim() };
          }
          if (payload.paneId) {
            payload.paneCreatedAt = String(paneOptions.get(payload.paneId)?.createdAt || '');
            if (!linkedPane({ ...payload, worktreePath: latest?.worktreePath }, paneMap())) { setError('所选窗格已变化或不属于该工作区，请重新选择或取消关联。'); return; }
          } else {
            payload.paneCreatedAt = '';
          }
          if (!payload.title.trim()) { setError('任务标题不能为空'); return; }
          const selfId = task?.id || 'new';
          if (task && hasCycle(data.tasks, selfId, payload.dependencies)) { setError('依赖会形成循环'); return; }
          if (payload.status === 'in_progress' && !payload.dependencies.every(depDone)) { setError('依赖任务尚未完成，无法开始'); return; }
          if (payload.description.length > 12000) { setError('任务描述超出 12000 字符，请精简后再保存。'); return; }
          form.inert = true;
          if (await save(payload, task ? 'PUT' : 'POST', task?.id)) hideEditor();
          else form.inert = false;
        });
        form.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); form.requestSubmit(); }
        });
        editorEl.querySelector('[data-tb-cancel]').addEventListener('click', hideEditor);
        if (allocate) {
          dirty = true;
          inputs.allocate.checked = true;
          syncAllocation();
          inputs.branch.focus();
        } else form.querySelector('#tb-title')?.focus();
      }

      function mountRecommendation(task, panel) {
        const live = () => panel.isConnected && !detailEl.hidden && byId.get(task.id) === task;
        const allocate = $('#tb-allocate');
        const readSuggestion = async () => {
          const git = task.projectPath && inProject(task) ? await inspectWorkspace(task) : null;
          return recommendTaskStart(task, data.tasks, ctx, git);
        };
        const refresh = async () => {
          setError('');
          panel.textContent = '正在核对工作区和空闲 Agent…';
          let suggestion;
          try {
            suggestion = await readSuggestion();
          } catch (error) {
            suggestion = { reason: `无法核对工作区：${error.message}` };
          }
          if (!live()) return;
          const { pane, reason, action } = suggestion;
          const target = pane && comparisonTarget(pane);
          const assigned = task.status === 'in_progress' && pane && pane.id === task.paneId &&
            pane.agent.id === task.agentId && (target.sessionId || '') === task.sessionId;
          const label = assigned ? '预览发送…' : task.status === 'todo' ? '关联并开工' : '关联此窗格';
          panel.innerHTML = `
            <div class="form-label"><strong>${task.status === 'todo' ? '开工建议' : '派发建议'}</strong>
              <button class="link-btn" type="button" data-refresh>刷新建议</button></div>
            ${task.projectPath ? `<div>${task.worktreePath ? '独立工作区' : '任务工程'} · ${esc(workspace(task))}</div>` : ''}
            <div>${pane ? `<strong>${esc(pane.agent.name || pane.agent.id)} · ${esc(pane.title || pane.id)}（${esc(pane.id)}）</strong> · ` : ''}${esc(reason)}</div>
            ${pane ? `<div class="tb-form-actions"><button type="button" class="btn btn-primary" data-assign>${label}</button>
              <span class="hint">${assigned ? '已关联，核对内容后再发送。' : `保存窗格、Agent 和会话关联${target.sessionId ? `（${esc(target.sessionId)}）` : ''}，不发送任务。`}</span></div>` : ''}
            ${action === 'open' && !task.worktreePath ? '<button class="btn" type="button" data-open>打开任务工程</button>' : ''}`;
          panel.querySelector('[data-refresh]').onclick = refresh;
          panel.querySelector('[data-open]')?.addEventListener('click', async () => {
            try {
              const { projectPath } = await inspectWorkspace(task);
              if (live() && close({ restoreFocus: false })) ctx.openProject(projectPath);
            } catch (error) { if (live()) setError(error.message); }
          });
          if (allocate) {
            if (action === 'allocate') panel.append(allocate);
            else if (!allocate.isConnected) $('#tb-review').before(allocate);
          }
          panel.querySelector('[data-assign]')?.addEventListener('click', async (event) => {
            if (busy || !live()) return;
            if (!editorEl.hidden) { setError('请先保存或取消编辑中的任务。'); return; }
            const button = event.currentTarget;
            button.disabled = true;
            try {
              const [next, latest] = await Promise.all([readSuggestion(), assigned ? apiFetch('/api/tasks') : null]);
              if (!live() || !button.isConnected || busy || !editorEl.hidden) return;
              if (latest && latest.revision !== data.revision) {
                setError('任务列表已变化，请刷新看板并重新核对依赖。');
                return;
              }
              if (!matchesTarget(next.pane, target)) {
                setError('工作区或推荐窗格已变化，请刷新建议后再确认。');
                return;
              }
              if (assigned) {
                sendTask(task, '', (meta) => inProject(task) && isAvailableAgent(meta) && matchesTarget(meta, target));
                return;
              }
              const saved = await save({ status: 'in_progress', paneId: target.id,
                paneCreatedAt: String(target.createdAt), agentId: target.agentId, sessionId: target.sessionId || '' }, 'PATCH', task.id);
              if (saved && modal.isConnected && editorEl.hidden && byId.has(task.id)) renderDetail(byId.get(task.id));
            } catch (error) {
              if (live()) setError(error.message);
            } finally { button.disabled = false; }
          });
        };
        refresh();
      }

      function dependencyRows(task) {
        // A filter can hide the very task that would unblock this one.
        const successors = data.tasks.filter((other) => other.dependencies?.includes(task.id));
        const link = (other, downstream = false) => {
          if (!other) return '<li>找不到前置任务，请检查依赖</li>';
          let state = STATUS_LABEL[other.status];
          if (other.status === 'todo') {
            const pending = pendingCount(other);
            if (!pending) state = '可开工';
            else if (downstream && task.status !== 'done' && pending === 1) state = '完成本项即可开工';
            else state = `等待 ${pending} 项前置`;
          }
          return `<li><button type="button" class="link-btn" data-tb-related="${esc(other.id)}" title="${esc(other.projectPath)}">${esc(other.title)}</button>
            <span>${esc(state)} · ${esc(projectLabel(other.projectPath))}</span></li>`;
        };
        return `${task.dependencies?.length ? `<dt>前置任务</dt><dd><ul class="tb-relations">${task.dependencies.map((id) => link(byId.get(id))).join('')}</ul></dd>` : ''}
          ${successors.length ? `<dt>后续任务</dt><dd><ul class="tb-relations">${successors.map((other) => link(other, true)).join('')}</ul></dd>` : ''}`;
      }

      detailEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-tb-related]');
        if (!button) return;
        showTask(button.dataset.tbRelated);
        detailEl.querySelector('.tb-detail-title').focus();
      });

      function renderReviewHistory(task) {
        const history = detailEl.querySelector('.tb-review-history');
        const list = history.querySelector('[data-review-list]');
        const filter = history.querySelector('[data-review-pending]');
        const newer = history.querySelector('[data-review-newer]');
        const older = history.querySelector('[data-review-older]');
        const pageSize = 5;
        let rounds = task.reviews;
        let offset = 0;

        function findingHtml(finding) {
          const fix = byId.get(finding.fixTaskId);
          const status = finding.resolvedAt ? '已复审通过' : !fix ? '待创建修复任务'
            : fix.status === 'done' ? '修复完成 · 待复审' : `修复任务 · ${STATUS_LABEL[fix.status]}`;
          const checks = finding.checks || [];
          return `<li><strong>${esc(finding.severity)}</strong> ${esc(finding.text)} <span class="hint">${esc(status)}</span>
            ${fix ? `<button class="link-btn" type="button" data-tb-related="${esc(fix.id)}">查看修复任务</button>` : ''}
            ${checks.length ? `<details><summary>复审记录 · ${checks.length} 次</summary>${checks.map((check) => `
              <p>${check.round ? `第 ${esc(check.round)} 轮 · ` : ''}${esc(check.reviewer)} · ${esc(formatLocalTimestamp(Date.parse(check.at)))} · ${check.verdict === 'approved' ? '通过复审' : '退回修复'}<br>${esc(check.summary)}</p>`).join('')}</details>` : ''}</li>`;
        }

        function draw() {
          const end = rounds.length - offset;
          newer.disabled = offset === 0;
          older.disabled = end <= pageSize;
          history.querySelector('[data-review-range]').textContent = rounds.length
            ? `${offset + 1}–${Math.min(offset + pageSize, rounds.length)} / ${rounds.length} 轮` : '没有未关闭的问题';
          list.innerHTML = rounds.slice(Math.max(0, end - pageSize), end).reverse().map((review) => {
            const findings = filter.checked ? review.findings.filter((item) => !item.resolvedAt) : review.findings;
            return `<article class="tb-review-round">
              <div class="tb-review-round-head">第 ${esc(review.round)} 轮 · ${esc(review.reviewer)} · 当时${review.verdict === 'approved' ? '通过' : '需修复'}</div>
              <p>${esc(review.summary)}</p>${findings.length ? `<ul>${findings.map(findingHtml).join('')}</ul>` : '<div class="window-hint">本轮没有新增问题。</div>'}
            </article>`;
          }).join('');
        }
        filter.onchange = () => {
          rounds = filter.checked ? task.reviews.filter((review) => review.findings.some((item) => !item.resolvedAt)) : task.reviews;
          offset = 0;
          draw();
        };
        newer.onclick = () => { offset -= pageSize; draw(); };
        older.onclick = () => { offset += pageSize; draw(); };
        draw();
      }

      function renderDetail(task) {
        detailEl.hidden = false;
        const meta = linkedPane(task, paneMap());
        const state = task.paneId ? paneState(meta) : null;
        const output = meta ? ctx.getOutput(meta.id) : '';
        detailEl.innerHTML = `
          <div class="form-label"><span class="tb-detail-title" tabindex="-1">${esc(task.title)}</span><span class="hint">${esc(STATUS_LABEL[task.status])} · 更新于 ${esc(formatLocalTimestamp(Date.parse(task.updatedAt)) || '—')}</span></div>
          ${['todo', 'in_progress'].includes(task.status) && ready(task) ? '<section class="tb-recommendation" aria-live="polite"></section>' : ''}
          <dl class="tb-detail-list">
            <dt>工程</dt><dd>${esc(task.projectPath || '未指定')}</dd>
            ${task.worktreePath ? `<dt>独立工作区</dt><dd>${esc(task.worktreePath)}</dd>` : ''}
            ${dependencyRows(task)}
            <dt>分支 / Issue</dt><dd>${esc([task.branch, task.issue].filter(Boolean).join(' · ') || '未记录')}</dd>
            <dt>Agent / 会话</dt><dd>${esc([task.agentId, task.sessionId].filter(Boolean).join(' · ') || '未关联')}</dd>
            <dt>窗格</dt><dd>${esc(task.paneId ? `${meta?.title || task.paneId} · ${state.label}` : '未关联')}</dd>
            ${task.dispatch ? `<dt>调度回执</dt><dd>${esc(deliveryLabel(task.dispatch.delivery))} · 批次 ${esc(task.dispatch.batchId.slice(0, 6))}</dd>` : ''}
            <dt>验收标准</dt><dd>${esc(task.acceptance || '未填写')}</dd>
            ${task.reviewSource ? `<dt>审阅来源</dt><dd><button class="link-btn" type="button" data-tb-related="${esc(task.reviewSource.taskId)}">查看来源任务与复审记录</button></dd>` : ''}
            ${task.reviewFeedback ? `<dt>复审反馈</dt><dd>${esc(task.reviewFeedback)}</dd>` : ''}
            ${task.reviews?.length ? `<dt>审阅记录</dt><dd>${task.reviews.length} 轮，待处理 ${(task.reviews || []).flatMap((review) => review.findings || []).filter((finding) => !finding.resolvedAt).length} 项</dd>` : ''}
            <dt>耗时</dt><dd>${task.elapsedMs ? `${Math.round(task.elapsedMs / 60000)} 分钟` : '未记录'}</dd>
            ${task.model ? `<dt>模型</dt><dd>${esc(task.model)}</dd>` : ''}
            ${task.usage ? `<dt>用量</dt><dd>${esc(task.usage)}</dd>` : ''}
          </dl>
          ${task.reviews?.length ? `<section class="tb-review-history">
            <div class="tb-review-controls"><strong>审阅问题清单</strong>
              <label><input type="checkbox" data-review-pending> 仅未关闭</label>
              <span class="hint" role="status" data-review-range></span>
              <button class="link-btn" type="button" data-review-newer>较新轮次</button>
              <button class="link-btn" type="button" data-review-older>较早轮次</button>
            </div><div data-review-list></div></section>` : ''}
          <div class="form-label"><span>活动日志</span><span class="hint">最近 ${task.activity?.length || 0} 条</span></div>
          <ul class="tb-activity">${(task.activity || []).slice(-20).reverse().map((a) => `<li><span class="hint">${esc(a.at || '')}</span> ${esc(a.text || '')}</li>`).join('') || '<li>暂无记录</li>'}</ul>
          ${output ? `<div class="form-label"><span>最近输出（只读）</span></div><pre class="paste-preview">${esc(output.slice(-4000))}</pre>` : ''}
          <div class="tb-form-actions">
            ${task.worktreePath ? '<button class="btn" type="button" id="tb-workspace">打开工作区</button><button class="btn btn-ghost" type="button" id="tb-detach">解除关联</button>' : '<button class="btn" type="button" id="tb-allocate">分配独立 Worktree…</button>'}
            <button class="btn" type="button" id="tb-review">${task.reviewSource ? '回源任务复审…' : '交叉审阅…'}</button>
            <button class="btn" type="button" id="tb-compare">并行对比…</button>
            <button class="btn" type="button" id="tb-checkpoint">开工前建立检查点</button>
            ${task.checkpointId ? '<button class="btn" type="button" id="tb-view-checkpoint">查看检查点差异</button>' : ''}
            ${output ? '<button class="btn" type="button" id="tb-send-output">附上以上输出预览…</button>' : ''}
            <button class="btn btn-ghost" type="button" data-tb-detail-close>收起</button>
          </div>`;
        detailEl.querySelector('[data-tb-detail-close]').addEventListener('click', () => { detailEl.hidden = true; detailEl.innerHTML = ''; });
        if (task.reviews?.length) renderReviewHistory(task);
        const target = workspace(task);
        $('#tb-workspace')?.addEventListener('click', () => openWorkspace(task));
        $('#tb-detach')?.addEventListener('click', () => {
          if (window.confirm('解除工作区和窗格关联？Git 分支及目录将保留。')) save({ detachWorktree: true }, 'PATCH', task.id);
        });
        $('#tb-allocate')?.addEventListener('click', () => renderEditor(task, {}, true));
        const recommendation = detailEl.querySelector('.tb-recommendation');
        if (recommendation) mountRecommendation(task, recommendation);
        $('#tb-review').addEventListener('click', () => ctx.openReview(reviewTarget(task)));
        $('#tb-compare').addEventListener('click', () => {
          if (canDispatch(task)) ctx.openComparison(taskBrief(task));
        });
        detailEl.querySelector('#tb-view-checkpoint')?.addEventListener('click', () => ctx.openCheckpoints(task.checkpointId, task.checkpointPath || target));
        detailEl.querySelector('#tb-send-output')?.addEventListener('click', () => sendTask(task, output.slice(-4000)));
        detailEl.scrollIntoView({ block: 'nearest' });
        detailEl.querySelector('#tb-checkpoint').addEventListener('click', async (event) => {
          const button = event.currentTarget;
          if (busy) return;
          if (!target) { setError('该任务未关联工程'); return; }
          try {
            button.disabled = true;
            const result = await apiFetch('/api/checkpoints', { method: 'POST', body: { path: target, label: `任务：${task.title}`.slice(0, 80) } });
            const checkpointId = result?.checkpoint?.id;
            if (!checkpointId) throw new Error('检查点未返回 ID');
            showToast({ title: '已建立检查点', text: result?.checkpoint?.label || '' });
            if (await save({ checkpointId }, 'PATCH', task.id) && modal.isConnected) ctx.openCheckpoints(checkpointId, target);
          } catch (err) {
            setError(err.message || '检查点创建失败');
          } finally { button.disabled = false; }
        });
      }

      function canDispatch(task) {
        if (!ready(task)) { setError('前置任务尚未完成，无法派发。'); return false; }
        if (!inProject(task)) { setError(`请先打开任务工作区「${workspace(task)}」再发送。`); return false; }
        return true;
      }

      function sendTask(task, output = '', canReceive = null) {
        if (!canDispatch(task)) return;
        const pane = linkedPane(task, paneMap());
        const items = [{ kind: 'text', title: task.title, content: taskBrief(task), meta: `任务看板 · ${STATUS_LABEL[task.status]}` }];
        if (output) items.push({ kind: 'terminal', title: `${task.paneId} 最近输出`, content: output, meta: '仅供分析，不代表成功' });
        ctx.openContextBridgeModal(items, { preferPaneId: pane?.id || ctx.focusedPaneId, title: '把任务发给 Agent', canReceive });
      }

      boardEl.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-act]');
        if (!button) return;
        const task = byId.get(button.closest('[data-task]')?.dataset.task);
        if (!task) return;
        const act = button.dataset.act;
        if (act === 'move') {
          const to = button.dataset.to;
          if (!to) return;
          if (to === 'in_progress' && !ready(task)) { setError('依赖任务尚未完成，无法开始'); return; }
          save({ status: to }, 'PATCH', task.id);
        } else if (act === 'workspace') {
          openWorkspace(task);
        } else if (act === 'review') {
          ctx.openReview(reviewTarget(task));
        } else if (act === 'edit') {
          renderEditor(task);
        } else if (act === 'detail') {
          renderDetail(task);
        } else if (act === 'delete') {
          if (window.confirm(`删除任务「${task.title}」？${task.worktreePath ? '关联的 Git 工作区和分支会保留。' : ''}`)) save(null, 'DELETE', task.id);
        } else if (act === 'focus') {
          if (!linkedPane(task, paneMap())) { setError('原窗格已关闭或已变化，请重新关联。'); return; }
          if (close({ restoreFocus: false })) ctx.focusPane(task.paneId);
        } else if (act === 'tasks') {
          ctx.openTasks?.({ title: task.title, description: task.description, projectPath: task.projectPath || ctx.projectPath });
        } else if (act === 'send') sendTask(task);
      });

      $('#tb-dispatch').addEventListener('click', ctx.openDispatch);
      $('#tb-monitor')?.addEventListener('click', () => ctx.openMonitor(prefill.monitor));
      $('#tb-templates').addEventListener('click', ctx.openTemplates);
      $('#tb-effectiveness').addEventListener('click', () => ctx.openEffectiveness(prefill.effectiveness));
      $('#tb-new').addEventListener('click', () => renderEditor());
      $('#tb-refresh').addEventListener('click', () => load());
      $('#tb-filter-text').addEventListener('input', (e) => { filter.text = e.target.value; render(); });
      for (const [key, id] of [['project', '#tb-filter-project'], ['status', '#tb-filter-status'], ['priority', '#tb-filter-priority']]) {
        $(id).addEventListener('change', (e) => { filter[key] = e.target.value; render(); });
      }

      tick = window.setInterval(() => {
        if (!modalEl || !document.body.contains(modalEl)) return;
        const badges = boardEl.querySelectorAll('.tb-pane');
        if (!badges.length) return;
        const panes = paneMap();
        for (const badge of badges) {
          const task = byId.get(badge.closest('[data-task]').dataset.task);
          const pane = linkedPane(task, panes);
          const state = paneState(pane);
          const text = `${pane?.title || task.paneId} · ${state.label}`;
          if (badge.textContent !== text) {
            badge.className = `tb-pane tb-pane-${state.tone}`;
            badge.textContent = text;
          }
        }
      }, 5000);

      load().then((loaded) => {
        if (!modal.isConnected || !editorEl.hidden) return;
        if (prefill.title || prefill.paneId) renderEditor(null, prefill);
        else if (loaded && prefill.detailId) {
          const task = byId.get(prefill.detailId);
          if (task) renderDetail(task);
          else setError('未找到该任务，可能已被其他窗口删除。');
        }
      });
    },
    onClose() {
      window.clearInterval(tick);
      tick = null;
      modalEl = null;
    },
  });
}
