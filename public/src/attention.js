import { esc, formatLocalTimestamp } from './format-utils.js';
import { openErrorDiagnosis } from './error-diagnosis.js';

const kinds = {
  error: '执行失败',
  auth: '需要登录',
  permission: '等待审批',
  question: '等待回答',
  blocked: '等待输入',
};

function blockedKind(pane) {
  const kind = pane.statusSource === 'program-status' && pane.programStatus?.kind;
  if (kind && Object.hasOwn(kinds, kind)) return kind;
  const reason = `${pane.statusRule || ''} ${pane.statusMessage || ''}`;
  if (/login|sign.in|authenticat|登录|令牌失效/i.test(reason)) return 'auth';
  if (/approval|permission|trust_prompt|审批|权限/i.test(reason)) return 'permission';
  if (/question|\bask\b|提问/i.test(reason)) return 'question';
  if (/error|failed|retry|rate.limit|失败|错误|超时/i.test(reason)) return 'error';
  return 'blocked';
}

// One outstanding decision per pane. Use server timestamps, not the time of
// the most recent reconnect, and never infer task success from an idle pane.
function attentionEvent(pane) {
  let kind;
  let detail = pane.statusMessage || '';
  let since = pane.stateChangedAt;
  if (!pane.running) {
    if (!Number.isInteger(pane.exitCode) || pane.exitCode === 0) return null;
    kind = 'error';
    detail = `窗格已退出 · 退出码 ${pane.exitCode}`;
  } else if (pane.status === 'blocked') {
    kind = blockedKind(pane);
  } else if (pane.statusSource === 'program-status' && pane.programStatus?.state === 'error') {
    kind = 'error';
  } else if (!pane.agent && pane.commandFailure) {
    kind = 'error';
    since = pane.commandFailure.endedAt;
    detail = `Shell 命令失败 · 退出码 ${pane.commandFailure.exitCode}`;
  } else {
    return null;
  }
  return {
    paneId: pane.id, createdAt: pane.createdAt, restarts: pane.restarts, since, kind, detail,
    agent: pane.agent?.name || pane.title || pane.id, project: pane.projectPath || pane.cwd || '',
  };
}

function elapsed(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (!minutes) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

export function createAttentionCenter({ onChange, onReminder }) {
  const active = new Map();
  const history = [];
  let refresh;
  let sequence = 0;
  let count = 0;

  function changed() {
    count = 0;
    for (const item of active.values()) if (!item.snoozed && !item.handled) count++;
    onChange(count);
    refresh?.();
  }

  function finish(item, reason) {
    clearTimeout(item.timer);
    item.timer = null;
    item.snoozed = 0;
    item.handled = reason;
    item.finishedAt = Date.now();
    history.unshift(item);
    if (history.length > 80) history.pop();
  }

  function remove(paneId, reason = '窗格已关闭') {
    const item = active.get(paneId);
    if (!item) return;
    if (!item.handled) finish(item, reason);
    active.delete(paneId);
    changed();
  }

  function update(pane) {
    const next = attentionEvent(pane);
    if (!next) return remove(pane.id, '状态已解除');
    const prev = active.get(pane.id);
    if (prev && prev.createdAt === next.createdAt && prev.restarts === next.restarts &&
        prev.since === next.since && prev.kind === next.kind && prev.detail === next.detail &&
        prev.project === next.project) {
      if (prev.agent !== next.agent) {
        prev.agent = next.agent;
        refresh?.();
      }
      return;
    }
    if (prev && !prev.handled) finish(prev, '状态已变更');
    active.set(pane.id, { ...next, id: ++sequence });
    changed();
  }

  function act(item, action) {
    if (active.get(item.paneId) !== item || item.handled) return;
    if (action === 'later') {
      item.snoozed = Date.now() + 5 * 60000;
      item.timer = setTimeout(() => {
        item.timer = null;
        item.snoozed = 0;
        changed();
        onReminder(item);
      }, 5 * 60000);
    } else if (action === 'now') {
      clearTimeout(item.timer);
      item.timer = null;
      item.snoozed = 0;
    } else {
      finish(item, action === 'ignore' ? '已忽略' : '已处理');
    }
    changed();
  }

  function list(view = 'pending', order = 'priority') {
    if (view === 'history') return history;
    return [...active.values()]
      .filter((item) => !item.handled && Boolean(item.snoozed) === (view === 'later'))
      .sort((a, b) => {
        if (view === 'later') return a.snoozed - b.snoozed;
        const priority = order === 'priority' ? Number(b.kind === 'error') - Number(a.kind === 'error') : 0;
        return priority || a.since - b.since || a.id - b.id;
      });
  }

  function next(ctx) {
    const pending = list();
    if (!pending.length) return ctx.showToast({ title: '没有待处理事项' });
    const current = pending.findIndex((item) => item.paneId === ctx.focusedPaneId);
    ctx.focusPane(pending[(current + 1) % pending.length].paneId);
  }

  function open(ctx) {
    let timer;
    ctx.openModal({
      html: `${ctx.modalHeader('待处理中心', '所有工程 · 处理或忽略只影响本窗口，不会向终端发送输入。')}
        <div class="modal-body attention-center">
          <div class="attention-filters">
            <select class="text-input" aria-label="处理状态" data-inbox-view autofocus>
              <option value="pending">待处理</option><option value="later">稍后提醒</option><option value="history">处理记录</option>
            </select>
            <select class="text-input" aria-label="排序方式" data-inbox-order>
              <option value="priority">失败优先</option><option value="time">等待最久优先</option>
            </select>
            <input type="search" class="text-input" placeholder="工程、窗格或原因" aria-label="筛选事项" />
          </div>
          <div class="window-hint" role="status"></div>
          <div data-inbox-list></div>
        </div>
        <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button></div>`,
      onMount(modal, close) {
        const view = modal.querySelector('[data-inbox-view]');
        const order = modal.querySelector('[data-inbox-order]');
        const search = modal.querySelector('input');
        const hint = modal.querySelector('[role="status"]');
        const rows = modal.querySelector('[data-inbox-list]');
        const updateTimes = () => {
          for (const el of rows.querySelectorAll('[data-since]')) el.textContent = elapsed(Date.now() - Number(el.dataset.since));
        };
        refresh = () => {
          const q = search.value.trim().toLowerCase();
          const items = list(view.value, order.value).filter((item) => !q ||
            [item.agent, item.project, item.paneId, item.detail, kinds[item.kind], item.handled].some((v) => v?.toLowerCase().includes(q)));
          const focused = rows.contains(document.activeElement) ? document.activeElement : null;
          const index = focused ? Array.from(rows.querySelectorAll('button')).indexOf(focused) : -1;
          order.hidden = view.value !== 'pending';
          view.options[0].textContent = `待处理 · ${count}`;
          view.options[1].textContent = `稍后提醒 · ${list('later').length}`;
          view.options[2].textContent = `处理记录 · ${history.length}`;
          hint.textContent = view.value === 'history' ? '仅保留本窗口最近 80 条事件，状态解除不代表任务验收通过。' :
            items.length ? `共 ${items.length} 项 · 跳转会切换到对应工程` : '';
          rows.innerHTML = items.map((item) => {
            const time = item.handled ? `${item.handled} · ${formatLocalTimestamp(item.finishedAt)}` :
              item.snoozed ? `${formatLocalTimestamp(item.snoozed)} 提醒` : `<span data-since="${item.since}"></span>`;
            return `<article class="attention-item" data-event="${item.id}">
              <div class="attention-heading"><strong data-kind="${item.kind}">${kinds[item.kind]}</strong>
                <b>${esc(item.agent)} · ${esc(item.paneId)}</b><span>${time}</span></div>
              <div class="attention-project">${esc(item.project)}</div>
              ${item.detail ? `<div class="attention-detail">${esc(item.detail)}</div>` : ''}
              ${item.handled ? '' : `<div class="attention-actions">
                <button class="btn btn-primary btn-mini" data-action="jump">跳转窗格</button>
                ${item.kind === 'error' ? '<button class="btn btn-mini" data-action="diagnose">诊断</button>' : ''}
                ${item.snoozed ? '<button class="btn btn-mini" data-action="now">移回待处理</button>' : '<button class="btn btn-mini" data-action="later">5 分钟后提醒</button>'}
                <button class="btn btn-mini" data-action="done">标为已处理</button>
                <button class="btn btn-ghost btn-mini" data-action="ignore">忽略</button>
              </div>`}
            </article>`;
          }).join('') || `<div class="project-empty">${q ? '没有匹配的事项' : '暂无此类事项'}</div>`;
          updateTimes();
          if (focused) {
            const buttons = rows.querySelectorAll('button');
            (buttons[Math.min(index, buttons.length - 1)] || view).focus({ preventScroll: true });
          }
        };
        rows.addEventListener('click', (event) => {
          const button = event.target.closest('button[data-action]');
          if (!button) return;
          const id = Number(button.closest('[data-event]').dataset.event);
          const item = [...active.values()].find((entry) => entry.id === id);
          if (!item || item.handled) return;
          if (button.dataset.action === 'jump') {
            close({ restoreFocus: false });
            ctx.focusPane(item.paneId);
          } else if (button.dataset.action === 'diagnose') {
            openErrorDiagnosis(ctx, item);
          } else act(item, button.dataset.action);
        });
        view.addEventListener('change', refresh);
        order.addEventListener('change', refresh);
        search.addEventListener('input', refresh);
        refresh();
        timer = setInterval(updateTimes, 30000);
      },
      onClose() {
        clearInterval(timer);
        refresh = null;
      },
    });
  }

  return { update, remove, list, next, open, get count() { return count; } };
}
