import { esc } from './format-utils.js';

const STORAGE_PREFIX = 'agentsplit.worktree-risks.assignments.';

function loadAssignments(projectPath) {
  try {
    const value = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}${projectPath}`) || '[]');
    return Array.isArray(value) ? value.filter((item) => item && typeof item.path === 'string' && typeof item.owner === 'string') : [];
  } catch {
    return [];
  }
}

function saveAssignments(projectPath, items) {
  try { localStorage.setItem(`${STORAGE_PREFIX}${projectPath}`, JSON.stringify(items.slice(0, 100))); } catch { /* Storage may be unavailable in private windows. */ }
}

function render(data, assignments) {
  const trees = data.worktrees || [];
  const risks = data.risks || [];
  const riskRows = risks.length ? risks.map((risk) => `
    <article class="wtr-risk">
      <button type="button" class="wtr-file" data-file="${esc(risk.path)}">${esc(risk.path)}</button>
      <span class="wtr-badge">${risk.kind === 'line-overlap' ? '行区间重叠' : '同文件修改'}</span>
      <p>${esc(risk.message || '多个工作区修改了此文件。')}</p>
      <small>${(risk.branches || []).map(esc).join(' ↔ ')}</small>
      ${(risk.ranges || []).map((range) => `<small>重叠行 ${esc(`${range.start}–${range.end}`)}</small>`).join('')}
    </article>`).join('') : '<div class="wtr-empty">未发现多个工作区修改同一文件。预检仅提示风险，不会执行合并或写入。</div>';
  const treeRows = trees.length ? trees.map((tree) => `
    <details class="wtr-tree"><summary>${esc(tree.branch)} <small>${esc(tree.path)}</small></summary>
      <div class="wtr-files">${[...(tree.dirty || []).map((item) => ({ ...item, kind: '未提交' })), ...(tree.committed || []).map((item) => ({ ...item, kind: '已提交' }))].slice(0, 100).map((item) => `<div><button type="button" class="wtr-file" data-file="${esc(item.path)}" data-tree="${esc(tree.path)}">${esc(item.path)}</button><span>${esc(item.kind)} · ${esc(item.status)}</span></div>`).join('') || '<small>无本地变更</small>'}</div>
    </details>`).join('') : '<div class="wtr-empty">当前工程未检测到 Git worktree。</div>';
  const assignmentRows = assignments.map((item, index) => `<div class="wtr-assignment"><button type="button" class="wtr-file" data-file="${esc(item.path)}">${esc(item.path)}</button><span>${esc(item.owner)}</span><button type="button" class="wtr-remove" data-remove="${index}" aria-label="移除负责范围">移除</button></div>`).join('');
  return `<div class="modal-body wtr-body">
    <section><div class="wtr-heading"><h3>风险预警</h3><span>${data.checked === false ? '需要至少两个活跃 Agent' : `发现 ${risks.length} 项`}</span></div>${riskRows}</section>
    <section><h3>工作区与分支</h3>${treeRows}</section>
    <section><h3>本地负责范围</h3><p class="wtr-hint">仅保存在此浏览器，不代表实际作者；共享目录不推断具体 Agent。</p>
      <form class="wtr-assignment-form"><label class="form-label" for="wtr-path">文件或目录</label><input class="text-input" id="wtr-path" name="path" placeholder="src/feature.js 或 src/" required maxlength="500"><label class="form-label" for="wtr-owner">负责窗格 / Agent 说明</label><input class="text-input" id="wtr-owner" name="owner" placeholder="例如：窗格 A（自愿声明）" required maxlength="120"><button class="btn btn-secondary" type="submit">添加范围</button></form>${assignmentRows || '<small>尚无手动声明</small>'}
    </section></div>`;
}

export function openWorktreeRisks(ctx) {
  const projectPath = String(ctx.projectPath || '');
  let assignments = loadAssignments(projectPath);
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
  const pathJoin = (base, relative) => `${String(base || '').replace(/[\\/]$/, '')}/${String(relative || '').replaceAll('\\', '/')}`;
  let requestId = 0;
  const refresh = async (modal, loading = true) => {
    const id = ++requestId;
    const body = modal.querySelector('.wtr-body');
    if (loading) body.innerHTML = '<div class="wtr-empty">正在读取 worktree 状态…</div>';
    try {
      const data = await ctx.apiFetch(`/api/worktree-risks?path=${encodeURIComponent(projectPath)}`);
      if (id !== requestId || !modal.isConnected) return;
      const content = render(data, assignments);
      body.outerHTML = content;
      bind(modal);
      modal.querySelector('[data-wtr-refresh]')?.removeAttribute('disabled');
    } catch (error) {
      if (id !== requestId || !modal.isConnected) return;
      body.innerHTML = `<div class="wtr-empty is-error">${esc(error?.message || '读取冲突风险失败')}</div>`;
    }
  };
  function bind(modal) {
    modal.querySelectorAll('[data-file]').forEach((button) => button.addEventListener('click', () => {
      const tree = button.dataset.tree;
      const relative = button.dataset.file;
      const base = tree || projectPath;
      const absolute = pathJoin(base, relative);
      const target = normalizePath(projectPath);
      const full = normalizePath(absolute);
      if (!full.startsWith(`${target}/`) && full !== target) {
        ctx.showToast?.({ tone: 'warning', title: '工作区不在当前工程内', text: '请切换到对应工程后打开文件。' });
        return;
      }
      ctx.openFile?.(projectPath, full.slice(target.length + 1));
    }));
    modal.querySelectorAll('[data-remove]').forEach((button) => button.addEventListener('click', () => {
      assignments.splice(Number(button.dataset.remove), 1);
      saveAssignments(projectPath, assignments);
      refresh(modal, false);
    }));
    modal.querySelector('.wtr-assignment-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const path = form.elements.path.value.trim().replaceAll('\\', '/').replace(/^\/+/, '');
      const owner = form.elements.owner.value.trim();
      if (!path || !owner || path.split('/').includes('..')) return;
      assignments = [...assignments.filter((item) => item.path !== path), { path, owner }];
      saveAssignments(projectPath, assignments);
      refresh(modal, false);
    });
  }
  ctx.openModal({
    html: `${ctx.modalHeader('多 Agent 文件冲突预警', '对照已提交与本地变更。文件重叠不一定意味着合并冲突。')}<div class="wtr-toolbar"><span>${esc(projectPath)}</span><button type="button" class="btn btn-secondary" data-wtr-refresh>刷新</button></div><div class="modal-body wtr-body"><div class="wtr-empty">正在读取 worktree 状态…</div></div>
      <div class="modal-foot"><button type="button" class="btn btn-ghost" data-modal-close>关闭</button><span class="foot-spacer"></span><button type="button" class="btn btn-primary" data-wtr-preflight>Worktree 合并预检…</button></div>`,
    onMount(modal) {
      modal.querySelector('[data-wtr-preflight]').addEventListener('click', ctx.openMergePreflight);
      modal.querySelector('[data-wtr-refresh]')?.addEventListener('click', () => refresh(modal));
      refresh(modal, false);
    },
    onClose() { requestId += 1; },
  });
}
