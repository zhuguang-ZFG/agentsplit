import { PRIORITIES, PRIORITY_LABEL, taskBrief } from './task-board.js';
import { isAvailableAgent, matchesTarget } from './comparison-target.js';
import { singleLine } from './context-bridge.js';
import { deliveryLabel } from './task-execution.js';
import { workspacesOverlap } from './task-recommendation.js';

const priorities = PRIORITIES.map(({ id }) => id);
const directory = (task) => task.worktreePath || task.projectPath;

export function openTaskDispatch(ctx) {
  const { esc } = ctx;
  let committing = false;
  ctx.openModal({
    html: `${ctx.modalHeader('多 Agent 任务调度中心', '每个工作区选择一项待办。只匹配同目录、未锁定的本地空闲 Agent。')}
      <div class="modal-body td-body">
        <div id="td-error" class="form-error" role="alert" hidden></div>
        <fieldset id="td-options">
          <legend class="form-label">可开工任务 · 按优先级排列</legend>
          <div class="td-controls">
            <label>范围 <select class="text-input" id="td-scope"><option value="project">当前工程</option><option value="all">全部工程</option></select></label>
            <button type="button" class="btn" id="td-reload">刷新</button>
            <button type="button" class="btn" id="td-auto">按优先级选取</button>
            <span id="td-count" role="status"></span>
          </div>
          <div id="td-list"></div>
          <label class="settings-check"><input type="checkbox" id="td-send">同时向各窗格发送对应任务和回车</label>
          <p class="window-hint">默认仅关联窗格并改为进行中。发送前请检查目录及输入框，确认没有未提交的输入。不会自动验收。</p>
        </fieldset>
        <div id="td-plan" hidden></div>
        <div role="status" id="td-status"></div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-ghost" data-modal-close>关闭</button>
        <button type="button" class="btn" id="td-board">任务看板…</button>
        <button type="button" class="btn" id="td-monitor">执行监控…</button><span class="foot-spacer"></span>
        <button type="button" class="btn" id="td-edit" hidden>重新选择</button>
        <button type="button" class="btn btn-primary" id="td-preview" disabled>预览分配</button>
        <button type="button" class="btn btn-primary" id="td-confirm" hidden></button>
      </div>`,
    onBeforeClose: () => !committing,
    onMount(modal) {
      const $ = (id) => modal.querySelector(`#td-${id}`);
      const list = $('list');
      const preview = $('preview');
      const confirm = $('confirm');
      const options = $('options');
      const plan = $('plan');
      const status = $('status');
      let revision;
      let candidates = [];
      let rows = [];
      let pending;
      let loadSeq = 0;

      function error(message = '') {
        $('error').hidden = !message;
        $('error').textContent = message;
        if (message) $('error').scrollIntoView({ block: 'nearest' });
      }

      const selected = () => Array.from(list.querySelectorAll(':checked'), (input) => rows[Number(input.value)]);
      const request = (action, items) => ctx.apiFetch('/api/tasks/dispatch', { method: 'POST', body: { action, items, revision } });

      function sync() {
        const tasks = selected();
        $('count').textContent = `共 ${rows.length} 项 · 已选 ${tasks.length}/6`;
        preview.disabled = !tasks.length;
        for (const box of list.querySelectorAll('input:not([data-unavailable])')) {
          const path = directory(rows[Number(box.value)]);
          box.disabled = !box.checked && (tasks.length >= 6 || tasks.some((task) => workspacesOverlap(directory(task), path, ctx)));
        }
      }

      function renderList() {
        rows = $('scope').value === 'all' ? candidates : candidates.filter((task) =>
          ctx.sameProject(task.projectPath) || (task.worktreePath && ctx.sameProject(task.worktreePath)));
        const idle = ctx.getPanes().filter((pane) => isAvailableAgent(pane) && ctx.samePath(pane.projectPath || pane.cwd, pane.cwd));
        list.innerHTML = rows.map((task, index) => {
          const path = directory(task);
          const reason = !task.projectPath ? '未指定工程' : idle.some((pane) => ctx.samePath(pane.cwd, path)) ? '' : '此目录暂无空闲 Agent';
          return `<label class="td-row"><input type="checkbox" value="${index}" ${reason ? 'disabled data-unavailable' : ''}>
            <span><strong>${esc(task.title)}</strong><small>${esc(path)}${task.branch ? ` · ${esc(task.branch)}` : ''}</small>
            <small>${esc(PRIORITY_LABEL[task.priority])}优先级 · ${esc(task.agentId || '自动匹配')}${reason ? ` · ${reason}` : ''}</small></span></label>`;
        }).join('') || '<p class="window-hint">没有符合范围的可开工任务。请先完成前置任务，或切换到全部工程。</p>';
        sync();
      }

      async function load() {
        const seq = ++loadSeq;
        error();
        options.disabled = preview.disabled = true;
        status.textContent = '正在读取任务…';
        try {
          const data = await ctx.apiFetch('/api/tasks');
          if (!modal.isConnected || seq !== loadSeq) return;
          revision = data.revision;
          const done = new Set(data.tasks.filter((task) => task.status === 'done').map((task) => task.id));
          candidates = data.tasks.filter((task) => task.status === 'todo' && (!task.dependencies || task.dependencies.every((id) => done.has(id))));
          candidates.sort((a, b) => priorities.indexOf(a.priority) - priorities.indexOf(b.priority));
          renderList();
        } catch (err) {
          if (!modal.isConnected || seq !== loadSeq) return;
          candidates = rows = [];
          list.replaceChildren();
          sync();
          error(err.message);
        } finally {
          if (seq === loadSeq) {
            status.textContent = '';
            options.disabled = false;
          }
        }
      }

      function edit() {
        pending = null;
        plan.hidden = $('edit').hidden = confirm.hidden = true;
        plan.replaceChildren();
        options.hidden = preview.hidden = false;
        status.textContent = '';
        error();
        sync();
      }

      $('board').onclick = () => ctx.openTasks();
      $('monitor').onclick = () => ctx.openMonitor();
      $('edit').onclick = edit;
      $('reload').onclick = load;
      $('scope').onchange = renderList;
      $('auto').onclick = () => {
        const picked = [];
        for (const box of list.querySelectorAll('input:not([data-unavailable])')) {
          const path = directory(rows[Number(box.value)]);
          box.checked = picked.length < 6 && !picked.some((other) => workspacesOverlap(other, path, ctx));
          if (box.checked) picked.push(path);
        }
        sync();
      };
      list.onchange = sync;
      preview.onclick = async () => {
        if (!ctx.isCurrentProject()) return error('工程已切换，请重新打开调度中心。');
        error();
        const tasks = selected();
        const send = $('send').checked;
        options.disabled = preview.disabled = true;
        status.textContent = '正在核对工作区、依赖和空闲 Agent…';
        try {
          const result = await request('preview', tasks.map(({ id }) => ({ id })));
          if (!modal.isConnected) return;
          const items = result.plan.map((item, i) => {
            if (!send) return item;
            const prompt = singleLine(taskBrief({ ...tasks[i], status: 'in_progress' }));
            if (prompt.length > 6000) throw new Error(`「${tasks[i].title}」提示超过 6000 字符，请精简或仅关联。`);
            return { ...item, prompt };
          });
          pending = { items, send };
          plan.innerHTML = `<h3>确认分配 · ${items.length} 项</h3>` + items.map(({ target, reason, branch, head, prompt }, i) => `
            <article><strong>${esc(tasks[i].title)} → ${esc(target.agentId)} · ${esc(target.id)}</strong>
              <small>${esc(target.cwd)}${branch ? ` · ${esc(branch)}` : ''}${head ? ` · ${esc(head.slice(0, 7))}` : ''}</small>
              <small>${esc(reason)} · ${esc(target.sessionId || '未记录会话')}</small>
              ${send ? `<pre class="paste-preview">${esc(prompt)}【回车】</pre>` : ''}</article>`).join('');
          options.hidden = preview.hidden = true;
          plan.hidden = $('edit').hidden = confirm.hidden = false;
          confirm.textContent = send ? '确认开工并发送（含回车）' : '确认关联并开工';
          status.textContent = send ? '先保存全部分配，再向各窗格写入。已发送的内容不能撤回。' : '仅更新任务看板，不向终端写入。';
          $('edit').focus({ preventScroll: true });
          modal.querySelector('.td-body').scrollTop = 0;
        } catch (err) {
          status.textContent = '';
          error(err.message);
        } finally {
          options.disabled = preview.disabled = false;
        }
      };
      confirm.onclick = async () => {
        if (!pending || committing) return;
        const { items, send } = pending;
        const panes = ctx.getPanes();
        if (!ctx.isCurrentProject() || !items.every(({ target }) => panes.some((pane) => isAvailableAgent(pane) && matchesTarget(pane, target)))) {
          edit();
          error('工程、会话或窗格状态已变化，未派发。请刷新并重新预览。');
          return;
        }
        committing = confirm.disabled = $('edit').disabled = $('board').disabled = $('monitor').disabled = true;
        status.textContent = '正在确认分配…';
        try {
          const result = await request(send ? 'send' : 'assign', items);
          pending = null;
          $('monitor').textContent = '监控本批次';
          $('monitor').onclick = () => ctx.openMonitor({ scope: result.batchId });
          confirm.hidden = $('edit').hidden = true;
          for (const [i, article] of plan.querySelectorAll('article').entries()) {
            const label = document.createElement('b');
            label.textContent = deliveryLabel(result.deliveries[items[i].id]);
            article.append(label);
          }
          status.textContent = `已关联并开工 ${items.length} 项。${send ? `已写入 ${result.sent.length} 项，跳过或失败 ${items.length - result.sent.length} 项。` : '未发送终端输入。'}`;
          if (result.warning) error(result.warning);
        } catch (err) {
          edit();
          error(err.status === 400 || err.status === 409 ? err.message : `未确认结果，请先检查任务看板与窗格，切勿重复发送。${err.message}`);
        } finally {
          committing = confirm.disabled = $('edit').disabled = $('board').disabled = $('monitor').disabled = false;
        }
      };
      load();
    },
  });
}
