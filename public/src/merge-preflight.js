import { esc } from './format-utils.js';

const OUTCOMES = {
  'up-to-date': ['目标已包含来源提交', '无需合并当前来源提交。'],
  'fast-forward': ['可以快进', '目标没有独有提交，确认工作区状态后可在目标分支快进。'],
  clean: ['预演未发现合并冲突', '两侧都有独有提交。请在集成分支验证合并后的行为，并运行相关测试。'],
  conflict: ['预演发现合并冲突', '先协调冲突文件的负责人，在独立分支解决冲突，提交后重新预检。'],
};

function fileList(title, { count, files }, open = false) {
  if (!count) return '';
  return `<details class="mp-list" ${open ? 'open' : ''}>
    <summary>${title} · ${count}${count > files.length ? `（仅列前 ${files.length} 项）` : ''}</summary>
    <ul>${files.map(({ path, status }) => `<li><small>${esc(status)}</small><code>${esc(path)}</code></li>`).join('')}</ul>
  </details>`;
}

function report(data) {
  const { source, destination, ahead, behind, bases, kind, conflicts, conflictCount, changes } = data;
  const [title, advice] = OUTCOMES[kind];
  const dirty = source.dirty.count || destination.dirty.count;
  return `<section class="mp-result ${kind === 'conflict' ? 'is-conflict' : dirty ? 'is-dirty' : ''}">
      <h3>${title}</h3>
      <p>${esc(source.branch)} <code>${esc(source.headShort)}</code> → ${esc(destination.branch)} <code>${esc(destination.headShort)}</code></p>
      <p>来源独有 ${ahead} 个提交 · 目标独有 ${behind} 个提交 · 共同祖先 ${bases.map((id) => esc(id.slice(0, 8))).join('、')}</p>
      <p>${advice}</p>
      ${destination.dirty.count ? '<p><strong>目标有本地修改，可能阻止合并。</strong> 请先保存、提交或暂存到 Stash，再重新预检。</p>' : ''}
      ${source.dirty.count ? '<p><strong>来源有未提交的修改，未参与预演。</strong> 需要合入的内容请先提交。</p>' : ''}
      ${source.locked || destination.locked ? '<p>所选工作区有锁定标记，请先与使用者确认。</p>' : ''}
    </section>
    ${fileList('冲突文件', { count: conflictCount, files: conflicts.map((path) => ({ path, status: '冲突' })) }, true)}
    ${kind === 'conflict' && !conflictCount ? '<p>Git 报告冲突但未给出具体路径，请手动核对分支。</p>' : ''}
    ${fileList('目标未提交', destination.dirty)}${fileList('来源未提交', source.dirty)}
    ${fileList(`来源变更（相对${bases.length > 1 ? '首个' : ''}共同祖先）`, changes, !conflictCount && changes.count <= 12)}
    <p class="wtr-hint">仅比较本地提交，不拉取远端、不执行合并。分叉时使用 Git 默认策略隔离预演，未加载自定义合并驱动；实际结果可能不同。</p>`;
}

export function openMergePreflight(ctx) {
  const project = encodeURIComponent(ctx.projectPath);
  let request;
  ctx.openModal({
    html: `${ctx.modalHeader('Worktree 合并预检', '将来源分支合入目标分支 · 不修改工作区、索引或分支')}
      <div class="modal-body mp-body">
        <div class="mp-direction">
          <label>来源工作区<select class="text-input" data-mp-source></select><small></small></label>
          <button type="button" class="btn btn-ghost" data-mp-swap>交换方向</button>
          <label>目标工作区<select class="text-input" data-mp-destination></select><small></small></label>
        </div>
        <div data-mp-report role="status"></div>
      </div>
      <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
        <span class="foot-spacer"></span><button class="btn" type="button" data-mp-refresh>刷新工作区</button>
        <button class="btn btn-primary" type="button" data-mp-run disabled>开始预检</button></div>`,
    onClose() { request?.abort(); },
    onMount(modal) {
      const $ = (name) => modal.querySelector(`[data-mp-${name}]`);
      const source = $('source');
      const target = $('destination');
      const output = $('report');
      const run = $('run');
      const swap = $('swap');
      let trees = [];
      const stop = () => {
        request?.abort();
        request = new AbortController();
        return request.signal;
      };
      function selection() {
        request?.abort();
        for (const field of [source, target]) field.nextElementSibling.textContent = field.value;
        run.disabled = swap.disabled = !source.value || !target.value || source.value === target.value;
        output.textContent = run.disabled ? '请选择两个不同的工作区。' : '请核对来源与目标方向，再开始预检。';
      }
      async function load() {
        const signal = stop();
        const previous = [source.value, target.value];
        source.disabled = target.disabled = swap.disabled = run.disabled = true;
        output.textContent = '正在读取本地工作区…';
        try {
          const data = await ctx.apiFetch(`/api/git/worktrees?path=${project}`, { signal });
          if (signal.aborted || !modal.isConnected) return;
          trees = data.worktrees.filter((tree) => tree.exists && !tree.bare && !tree.prunable && tree.branch && tree.head && !/^0+$/.test(tree.head));
          const options = trees.map((tree) => `<option value="${esc(tree.path)}">${esc(tree.branch)} · ${esc(tree.headShort)}${tree.isCurrent ? '（当前）' : ''}</option>`).join('');
          for (const field of [source, target]) {
            field.innerHTML = options;
            field.nextElementSibling.textContent = '';
          }
          if (trees.length < 2) {
            output.textContent = data.isGit ? '需要两个已有提交、已检出分支的工作区。请先在 Git Worktree 中准备另一工作区。' : '当前工程不是 Git 仓库。';
            return;
          }
          source.disabled = target.disabled = false;
          if (previous.every((p) => trees.some((t) => t.path === p))) {
            [source.value, target.value] = previous;
          } else {
            target.value = (trees.find((tree) => tree.isMain) || trees[0]).path;
            source.value = (trees.find((tree) => tree.isCurrent && tree.path !== target.value) || trees.find((tree) => tree.path !== target.value)).path;
          }
          selection();
        } catch (err) {
          if (!signal.aborted) output.textContent = err.message;
        }
      }
      source.onchange = target.onchange = selection;
      swap.onclick = () => {
        [source.value, target.value] = [target.value, source.value];
        selection();
      };
      $('refresh').onclick = load;
      run.onclick = async () => {
        if (!ctx.isCurrentProject()) { output.textContent = '工程已切换，请重新打开合并预检。'; return; }
        const signal = stop();
        run.disabled = true;
        output.textContent = '正在核对分支和未提交变更…';
        try {
          const data = await ctx.apiFetch(`/api/worktree-risks/preflight?path=${project}&source=${encodeURIComponent(source.value)}&destination=${encodeURIComponent(target.value)}`, { signal });
          if (signal.aborted || !modal.isConnected) return;
          const matches = (tree, field) => trees.some((entry) => entry.path === field.value && entry.path === tree.path && entry.head === tree.head && entry.branch === tree.branch);
          if (!ctx.isCurrentProject() || !matches(data.source, source) || !matches(data.destination, target)) {
            output.textContent = '工程或所选分支已变化，结果已丢弃。请刷新工作区并核对方向。';
            return;
          }
          output.innerHTML = report(data);
        } catch (err) {
          if (!signal.aborted) output.textContent = err.message;
        } finally {
          if (!signal.aborted) run.disabled = false;
        }
      };
      load();
    },
  });
}
