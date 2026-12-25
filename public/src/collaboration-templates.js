import { PRIORITIES, PRIORITY_LABEL } from './task-board.js';
import { esc } from './format-utils.js';

function preview(template) {
  return template.steps.map((step, index) => `
    <li class="ct-step">
      <div class="ct-row"><strong>${index + 1}. <span data-ct-prefix></span>${esc(step.title)}</strong>
        <span>${esc(step.agentId || '未指定 Agent')} · ${esc(PRIORITY_LABEL[step.priority])}优先级</span></div>
      ${step.description ? `<p>${esc(step.description)}</p>` : ''}
      ${step.acceptance ? `<p>验收：${esc(step.acceptance)}</p>` : ''}
      <small>${step.dependencies.length ? `等待：${step.dependencies.map((id) => `${id + 1}. ${esc(template.steps[id].title)}`).join('、')}` : '可直接开工'}</small>
    </li>`).join('');
}

function editorSteps(steps) {
  return steps.map((step, index) => `<fieldset class="ct-step" data-ct-step>
    <legend>任务 ${index + 1}</legend>
    <div class="ct-fields">
      <label>任务标题<input class="text-input" required maxlength="200" name="title" value="${esc(step.title)}"></label>
      <label>首选 Agent<input class="text-input" maxlength="200" name="agentId" placeholder="可留空" value="${esc(step.agentId)}"></label>
      <label>优先级<select class="text-input" name="priority">${PRIORITIES.map(({ id, label }) => `<option value="${id}" ${id === (step.priority || 'normal') ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    </div>
    <div class="ct-fields ct-notes">
      <label>分工说明<textarea class="text-input" maxlength="4000" name="description">${esc(step.description)}</textarea></label>
      <label>验收标准<textarea class="text-input" maxlength="2000" name="acceptance">${esc(step.acceptance)}</textarea></label>
    </div>
    <div class="ct-row ct-deps">${steps.length > 1 ? `等待任务：${steps.map((_, id) => index === id ? '' : `<label><input type="checkbox" value="${id}" ${step.dependencies?.includes(id) ? 'checked' : ''}>${id + 1}</label>`).join('')}
      <button type="button" class="link-btn" data-ct-remove="${index}">移除此项</button>` : '首项任务，无前置依赖'}</div>
  </fieldset>`).join('');
}

function readSteps(form) {
  return [...form.querySelectorAll('[data-ct-step]')].map((row) => {
    const { title, agentId, priority, description, acceptance } = row.elements;
    return {
      title: title.value, agentId: agentId.value, priority: priority.value,
      description: description.value, acceptance: acceptance.value,
      dependencies: [...row.querySelectorAll('input:checked')].map((input) => Number(input.value)),
    };
  });
}

export function openCollaborationTemplates(ctx) {
  const endpoint = `/api/tasks/templates?path=${encodeURIComponent(ctx.projectPath)}`;
  let data;
  let current;
  let dirty = false;
  let saving = false;
  let goal = '';
  const canDiscard = () => !dirty || window.confirm('放弃未保存的模板修改？');
  ctx.openModal({
    html: `${ctx.modalHeader('工程协作模板', '先检查分工与依赖，再创建待办。不会启动 Agent、发送指令或创建 Worktree。')}
      <div class="modal-body ct-body">
        <div class="ct-project">本次工程 · ${esc(ctx.projectPath)}</div>
        <div class="form-error" role="alert" hidden></div>
        <div data-ct-content>正在读取模板…</div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
        <button class="btn btn-ghost" type="button" data-ct-refresh>重新加载</button><span class="foot-spacer"></span>
        <button class="btn btn-primary" type="button" data-ct-apply disabled>创建任务</button>
      </div>`,
    onBeforeClose: () => !saving && canDiscard(),
    onMount(modal) {
      const $ = (selector) => modal.querySelector(selector);
      const content = $('[data-ct-content]');
      const error = $('.form-error');
      const apply = $('[data-ct-apply]');
      const reload = $('[data-ct-refresh]');
      const message = (text = '') => {
        error.textContent = text;
        error.hidden = !text;
        if (text) error.scrollIntoView({ block: 'nearest' });
      };
      const projectMatches = () => {
        if (ctx.isCurrentProject()) return true;
        message('工程已切换，请在目标工程重新打开协作模板。');
        return false;
      };

      function show(selected) {
        current = selected;
        dirty = false;
        message();
        apply.hidden = false;
        apply.disabled = false;
        apply.textContent = `创建 ${current.steps.length} 项待办`;
        content.innerHTML = `<div class="ct-row">
          <select class="text-input" aria-label="选择协作模板" data-ct-list>${data.templates.map((t, i) => `<option value="${i}" ${t === current ? 'selected' : ''}>${t.builtin ? '内置' : '本工程'} · ${esc(t.name)}</option>`).join('')}</select>
          <button type="button" class="btn" data-ct-new>新建模板</button>
          <button type="button" class="btn" data-ct-copy>复制修改</button>
          ${current.builtin ? '' : '<button type="button" class="btn" data-ct-edit>编辑</button><button type="button" class="link-btn" data-ct-delete>删除</button>'}
        </div>
        <label class="ct-goal">本次目标（作为标题前缀，可留空）<input class="text-input" data-ct-goal maxlength="80" value="${esc(goal)}" placeholder="例如：登录页改版"></label>
        <h3>创建预览 · ${current.steps.length} 项任务</h3>
        <ol class="ct-steps">${preview(current)}</ol>`;
        const updateGoal = () => {
          goal = $('[data-ct-goal]').value;
          const prefix = goal.trim() ? `${goal.trim()} · ` : '';
          for (const span of content.querySelectorAll('[data-ct-prefix]')) span.textContent = prefix;
        };
        updateGoal();
        $('[data-ct-goal]').oninput = updateGoal;
        $('[data-ct-list]').onchange = (event) => show(data.templates[event.target.value]);
        $('[data-ct-new]').onclick = () => edit({ name: '', steps: [{}] });
        $('[data-ct-copy]').onclick = () => edit({ name: `${current.name.slice(0, 75)} 副本`, steps: current.steps });
        if (!current.builtin) {
          $('[data-ct-edit]').onclick = () => edit(current);
          $('[data-ct-delete]').onclick = () => {
            if (window.confirm(`删除工程模板「${current.name}」？已创建的任务不受影响。`)) mutate({ action: 'delete', id: current.id });
          };
        }
        $('.ct-body').scrollTop = 0;
      }

      function edit(template) {
        apply.hidden = true;
        message();
        content.innerHTML = `<form class="ct-editor">
          <label>模板名称<input class="text-input" name="templateName" maxlength="80" value="${esc(template.name)}" required></label>
          <div class="ct-steps"></div>
          <div class="ct-row"><button class="btn" type="button" data-ct-add>添加任务</button><span class="foot-spacer"></span>
          <button class="btn btn-ghost" type="button" data-ct-cancel>取消</button><button class="btn btn-primary" type="submit">保存到本工程</button></div>
        </form>`;
        const form = $('.ct-editor');
        const add = $('[data-ct-add]');
        const render = (steps) => {
          $('.ct-steps').innerHTML = editorSteps(steps);
          add.disabled = steps.length >= 20;
        };
        render(template.steps);
        form.oninput = () => { dirty = true; };
        form.onclick = (event) => {
          const remove = event.target.closest('[data-ct-remove]');
          if (!remove) return;
          const index = Number(remove.dataset.ctRemove);
          const steps = readSteps(form);
          if (steps.some((step) => step.dependencies.includes(index)) && !window.confirm('其他任务依赖此项。要同时移除这些依赖吗？')) return;
          steps.splice(index, 1);
          for (const step of steps) step.dependencies = step.dependencies.filter((id) => id !== index).map((id) => id > index ? id - 1 : id);
          dirty = true;
          render(steps);
        };
        add.onclick = () => {
          dirty = true;
          render([...readSteps(form), {}]);
          form.querySelector('[data-ct-step]:last-child [name=title]').focus();
        };
        $('[data-ct-cancel]').onclick = () => { if (canDiscard()) show(current); };
        form.onsubmit = (event) => {
          event.preventDefault();
          mutate({ action: template.id ? 'update' : 'create', id: template.id, name: form.elements.templateName.value, steps: readSteps(form) });
        };
        form.elements.templateName.focus();
      }

      async function mutate(payload) {
        if (saving || !projectMatches()) return;
        saving = true;
        content.inert = true;
        apply.disabled = reload.disabled = true;
        try {
          const result = await ctx.apiFetch(endpoint, { method: 'POST', body: { ...payload, revision: data.revision } });
          if (!modal.isConnected) return;
          dirty = false;
          if (result.createdIds) {
            saving = false;
            ctx.showToast({ title: `已创建 ${result.createdIds.length} 项待办`, text: current.name });
            if (projectMatches()) ctx.openTasks({ createdIds: result.createdIds });
          } else {
            data = result;
            show(data.templates.find((t) => t.id === result.id) || data.templates[0]);
            ctx.showToast({ title: payload.action === 'delete' ? '已删除工程模板' : '已保存工程模板' });
          }
        } catch (err) {
          message(err.code === 'TASK_REVISION' ? '看板或模板已变化，本次未写入。请保留草稿内容，重新加载后核对。' : err.message);
        } finally {
          saving = false;
          content.inert = false;
          apply.disabled = reload.disabled = false;
        }
      }

      async function load() {
        if (reload.disabled || !projectMatches() || !canDiscard()) return;
        reload.disabled = apply.disabled = true;
        content.inert = true;
        try {
          const result = await ctx.apiFetch(endpoint);
          if (!modal.isConnected || !projectMatches()) return;
          data = result;
          show(data.templates.find((t) => t.id === current?.id) || data.templates[0]);
        } catch (err) {
          if (!data) content.textContent = '';
          message(err.message);
        } finally {
          reload.disabled = content.inert = false;
          apply.disabled = !data;
        }
      }
      reload.onclick = load;
      apply.onclick = () => mutate({ action: 'apply', id: current.id, goal });
      load();
    },
  });
}
