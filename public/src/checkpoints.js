import { esc as escapeLine } from './format-utils.js';

/**
 * 开发检查点与安全回滚（前端）。
 * 后端 /api/checkpoints 路由族保存「HEAD 基线 + 当时变更快照」；
 * 本模块提供历史列表、两检查点对比、逐文件预览与明确确认后的恢复。
 * 仅做文件级恢复，不做 hunk 级选择。
 */
const KIND_LABEL = { modify: '覆盖为检查点内容', add: '重新创建', remove: '移除（检查点后新增）' };

function fmtTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未知时间';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 粗略行级差异：去掉公共首尾后的中间段，足够预览，不做完整 LCS。 */
export function checkpointLineDiff(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  return { removed: a.slice(head, a.length - tail), added: b.slice(head, b.length - tail) };
}

function renderDiffLines(removed, added, limit = 400) {
  return `${removed
    .slice(0, limit)
    .map((line) => `<div class="cp-del">- ${escapeLine(line)}</div>`)
    .join('')}${added
    .slice(0, limit)
    .map((line) => `<div class="cp-add">+ ${escapeLine(line)}</div>`)
    .join('')}`;
}

export function openCheckpoints(ctx, checkpointId) {
  const { openModal, modalHeader, esc, apiFetch, showToast } = ctx;
  const projectPath = String(ctx.projectPath || '');
  const state = {
    list: [],
    limits: null,
    head: null,
    picked: new Set(),
    panel: null, // {kind:'diff'|'compare'|'restore'|'confirm', ...}
    busy: false,
    error: '',
    focusId: checkpointId ? String(checkpointId) : '',
    ackRemove: false,
  };

  const pathQuery = (extra = '') => `path=${encodeURIComponent(projectPath)}${extra}`;
  const findItem = (id) => state.list.find((item) => item.id === id) || null;

  async function call(url, options) {
    try {
      return await apiFetch(url, options);
    } catch (err) {
      throw new Error(err?.body?.error || err?.message || '请求失败');
    }
  }

  async function loadList() {
    const data = await call(`/api/checkpoints?${pathQuery()}`);
    state.list = Array.isArray(data?.checkpoints) ? data.checkpoints : [];
    state.limits = data?.limits || state.limits;
    state.head = data?.head || state.head;
    for (const id of [...state.picked]) if (!findItem(id)) state.picked.delete(id);
  }

  function headNote() {
    const head = state.head;
    if (!head) return '';
    const commit = head.commit ? head.commit.slice(0, 8) : '（无提交）';
    return `当前 HEAD：${commit}${head.branch ? ` · ${head.branch}` : ''}`;
  }

  function rowsHtml() {
    if (!state.list.length) return '<p class="cp-empty">还没有检查点。填写名称后点击「创建检查点」保存当前工作区。</p>';
    return state.list
      .map((item) => {
        const isFocus = item.id === state.focusId;
        return `<div class="cp-row${isFocus ? ' is-focus' : ''}" role="listitem" data-row="${esc(item.id)}">
  <label class="cp-check"><input type="checkbox" data-action="pick" data-id="${esc(item.id)}"${state.picked.has(item.id) ? ' checked' : ''} aria-label="选择用于对比"></label>
  <div class="cp-main">
    <div class="cp-label">${esc(item.label)}</div>
    <div class="cp-meta">${esc(fmtTime(item.createdAt))} · ${Number(item.files) || 0} 个文件 · ${esc(fmtSize(item.bytes))}${item.head ? ` · HEAD ${esc(String(item.head).slice(0, 8))}` : ' · 无 HEAD'}</div>
  </div>
  <div class="cp-actions">
    <button type="button" class="btn btn-small" data-action="diff" data-id="${esc(item.id)}">查看差异</button>
    <button type="button" class="btn btn-small" data-action="restore" data-id="${esc(item.id)}">恢复…</button>
    <button type="button" class="btn btn-small btn-danger" data-action="delete" data-id="${esc(item.id)}">删除</button>
  </div>
</div>`;
      })
      .join('');
  }

  function panelHeadWarn() {
    if (!state.panel?.headChanged) return '';
    return '<p class="cp-warn" role="alert">HEAD 已与检查点时不同。为避免误覆盖，该检查点不能直接恢复；请用「对比」查看差异后手动处理。</p>';
  }

  function diffPanelHtml() {
    const panel = state.panel;
    const item = findItem(panel.id);
    if (!item) return '';
    const rows = panel.changes
      .map(
        (change) => `<details class="cp-file">
  <summary><span class="cp-file-path">${esc(change.path)}</span> <span class="cp-file-tag">${esc(KIND_LABEL[change.kind] || '')}${change.fromBaseline ? ' · 取自 HEAD 基线' : ''}</span></summary>
  <div class="cp-pre-pair">
    <div><h4>检查点内容</h4><pre class="cp-pre">${esc(change.checkpointExists ? change.before : '（检查点中不存在此文件）')}</pre></div>
    <div><h4>当前内容</h4><pre class="cp-pre">${esc(change.currentExists ? change.current : '（当前不存在此文件）')}</pre></div>
  </div>
</details>`,
      )
      .join('');
    return `<section class="cp-panel" aria-label="检查点差异">
  <h3>「${esc(item.label)}」与当前工作区</h3>
  ${panelHeadWarn()}
  <p class="cp-hint">只读预览：对比检查点当时的变更与当前变更的并集；检查点时干净的文件取自 HEAD 基线。文本超过 12000 字符会截断，二进制文件不显示内容。</p>
  ${panel.truncated ? '<p class="cp-warn">文件较多，仅显示前 200 个差异文件。</p>' : ''}
  ${rows || '<p class="cp-empty">该检查点与当前工作区没有内容差异。</p>'}
  <div class="modal-actions"><button type="button" class="btn" data-action="close-panel">收起</button><button type="button" class="btn btn-primary" data-action="restore" data-id="${esc(item.id)}">恢复此检查点…</button></div>
</section>`;
  }

  function comparePanelHtml() {
    const panel = state.panel;
    const a = findItem(panel.id);
    const b = findItem(panel.id2);
    if (!a || !b) return '';
    const body = panel.compare
      .map((row) => {
        const diff = checkpointLineDiff(row.a, row.b);
        return `<details class="cp-file"${diff.removed.length || diff.added.length ? ' open' : ''}>
  <summary><span class="cp-file-path">${esc(row.path)}</span> <span class="cp-file-tag">-${diff.removed.length} +${diff.added.length}</span></summary>
  <pre class="cp-pre">${renderDiffLines(diff.removed, diff.added)}</pre>
</details>`;
      })
      .join('');
    return `<section class="cp-panel" aria-label="检查点对比">
  <h3>对比：${esc(a.label)} → ${esc(b.label)}</h3>
  <p class="cp-hint">左为「${esc(a.label)}」的快照内容，右为「${esc(b.label)}」的快照内容；只比较这两个检查点，不代表当前工作区。</p>
  ${panel.truncated ? '<p class="cp-warn">仅显示前 200 个差异文件。</p>' : ''}
  ${panel.compare.length ? body : '<p class="cp-empty">两个检查点的文件内容完全一致。</p>'}
  <div class="modal-actions"><button type="button" class="btn" data-action="close-panel">收起</button></div>
</section>`;
  }

  function restorePanelHtml() {
    const panel = state.panel;
    const item = findItem(panel.id);
    if (!item) return '';
    const pickable = panel.changes.filter((change) => change.changed && !change.unsupported);
    const unsupported = panel.changes.filter((change) => change.unsupported);
    const rows = pickable
      .map((change) => {
        const checked = panel.files.has(change.path);
        const tag = `${KIND_LABEL[change.kind] || ''}${change.fromBaseline ? ' · 取自 HEAD 基线' : ''}`;
        return `<label class="cp-file-row"><input type="checkbox" data-action="pick-file" data-path="${esc(change.path)}"${checked ? ' checked' : ''}> <span class="cp-file-path">${esc(change.path)}</span> <span class="cp-file-tag">${esc(tag)}</span></label>`;
      })
      .join('');
    const preview = [...panel.files]
      .slice(0, 8)
      .map((file) => {
        const change = panel.changes.find((entry) => entry.path === file);
        if (!change) return '';
        const diff = checkpointLineDiff(change.current, change.checkpointExists ? change.before : '');
        return `<details class="cp-file"><summary>${esc(file)}</summary><pre class="cp-pre">${renderDiffLines(diff.removed, diff.added, 200)}</pre></details>`;
      })
      .join('');
    const removeCount = [...panel.files].filter((file) => panel.changes.find((entry) => entry.path === file)?.kind === 'remove').length;
    return `<section class="cp-panel" aria-label="恢复预览">
  <h3>恢复「${esc(item.label)}」</h3>
  ${panelHeadWarn()}
  <p class="cp-warn">将按所选文件把磁盘内容改回检查点时状态。不会执行 git reset / clean，也不会改动暂存区或未勾选的文件。检查点时干净、此后被修改的文件会从 HEAD 基线还原；检查点之后新增的文件会作为「移除」候选。恢复前会自动创建一个「恢复前安全快照」检查点。忽略文件、符号链接与超过 2 MiB 的文件不参与检查点。</p>
  ${removeCount ? `<p class="cp-warn">注意：所选内容包含 ${removeCount} 个检查点之后新增的文件，恢复会删除它们（可用安全快照找回）。</p>` : ''}
  ${rows || '<p class="cp-empty">该检查点已与当前工作区一致，无需恢复。</p>'}
  ${unsupported.length ? `<p class="cp-hint">已跳过 ${unsupported.length} 个不支持或不安全的文件（符号链接 / 特殊文件 / 过大文件）。</p>` : ''}
  ${preview ? `<h4>变更预览（最多 8 个文件）</h4>${preview}` : ''}
  <div class="modal-actions">
    <button type="button" class="btn" data-action="close-panel">取消</button>
    <button type="button" class="btn btn-primary" data-action="confirm-restore" data-id="${esc(item.id)}"${panel.files.size ? '' : ' disabled'}>下一步：确认恢复 ${panel.files.size} 个文件</button>
  </div>
</section>`;
  }

  function confirmPanelHtml() {
    const panel = state.panel;
    const item = findItem(panel.id);
    if (!item) return '';
    const removes = panel.removals || [];
    return `<section class="cp-panel cp-confirm" role="alertdialog" aria-label="确认恢复">
  <h3>确认恢复 ${panel.files.length} 个文件？</h3>
  <ul class="cp-confirm-list">${panel.files.slice(0, 50).map((file) => `<li>${esc(file)}${removes.includes(file) ? ' <span class="cp-file-tag">将删除</span>' : ''}</li>`).join('')}</ul>
  <p class="cp-warn">恢复会立即覆盖磁盘内容，且无法通过 Git 找回未提交的改动；安全快照仅保存在本机检查点存储中。若预览之后文件又被修改，恢复会被拒绝并提示重新预览。</p>
  ${removes.length ? `<label class="cp-file-row"><input type="checkbox" data-action="ack-remove"${state.ackRemove ? ' checked' : ''}> 我确认删除上述 ${removes.length} 个检查点之后新增的文件</label>` : ''}
  <div class="modal-actions">
    <button type="button" class="btn" data-action="close-panel">返回</button>
    <button type="button" class="btn btn-danger" data-action="do-restore" data-id="${esc(item.id)}"${removes.length && !state.ackRemove ? ' disabled' : ''}>确认覆盖</button>
  </div>
</section>`;
  }

  function panelHtml() {
    const kind = state.panel?.kind;
    if (kind === 'diff') return diffPanelHtml();
    if (kind === 'compare') return comparePanelHtml();
    if (kind === 'restore') return restorePanelHtml();
    if (kind === 'confirm') return confirmPanelHtml();
    return '';
  }

  function limitsText() {
    const limits = state.limits;
    if (!limits) return '';
    return `上限：${limits.count} 个检查点；每个最多 ${limits.overlayFiles} 个变更文件 / ${fmtSize(limits.overlayBytes)}，单文件 ${fmtSize(limits.fileBytes)}；基线最多 ${limits.baselineFiles} 个文件；单次恢复最多 ${limits.restoreFiles} 个文件。数据仅保存在本机配置目录，不含 .git 内容与被忽略文件。`;
  }

  function render(modal) {
    const body = modal?.querySelector('.cp-body');
    if (!body) return;
    const labelInput = body.querySelector('#cp-label-input');
    const typedLabel = labelInput ? labelInput.value : '';
    const compareReady = state.picked.size === 2;
    body.innerHTML = `
  <p class="cp-hint">检查点保存 HEAD 基线与当时已修改 / 未跟踪文件的内容快照。创建检查点不会提交、暂存、重置或清理任何内容。</p>
  <div class="cp-toolbar">
    <label class="form-label" for="cp-label-input">检查点名称</label>
    <input class="text-input cp-label-input" id="cp-label-input" maxlength="80" placeholder="例如：重构前基线" autocomplete="off" value="${esc(typedLabel)}">
    <button type="button" class="btn btn-primary" data-action="create"${state.busy ? ' disabled' : ''}>创建检查点</button>
    <button type="button" class="btn" data-action="refresh"${state.busy ? ' disabled' : ''}>刷新</button>
  </div>
  <div class="cp-toolbar cp-toolbar-compare">
    <span class="cp-meta">${esc(headNote())} · 已选择 ${state.picked.size}/2 个检查点</span>
    <button type="button" class="btn" data-action="compare"${compareReady && !state.busy ? '' : ' disabled'}>对比所选检查点</button>
  </div>
  ${state.error ? `<p class="cp-error" role="alert">${esc(state.error)}</p>` : ''}
  <div class="cp-list" role="list">${rowsHtml()}</div>
  <p class="cp-limits">${esc(limitsText())}</p>
  ${panelHtml()}`;
    if (state.busy) body.setAttribute('aria-busy', 'true');
    else body.removeAttribute('aria-busy');
    const focusRow = modal.querySelector('.cp-row.is-focus');
    if (focusRow && !modal.dataset.focused) {
      modal.dataset.focused = '1';
      setTimeout(() => {
        try {
          focusRow.scrollIntoView({ block: 'nearest' });
          focusRow.querySelector('[data-action="restore"]')?.focus({ preventScroll: true });
        } catch {
          // 定位失败不影响使用
        }
      }, 0);
    }
  }

  function fail(err) {
    state.error = err?.message || '操作失败';
    showToast?.({ title: '检查点操作失败', text: state.error, tone: 'error' });
  }

  async function run(modal, fn) {
    if (state.busy) return;
    state.busy = true;
    state.error = '';
    render(modal);
    try {
      await fn();
    } catch (err) {
      fail(err);
    } finally {
      state.busy = false;
      render(modal);
    }
  }

  async function loadDiff(id) {
    return call(`/api/checkpoints/diff?${pathQuery(`&id=${encodeURIComponent(id)}`)}`);
  }

  async function create(modal) {
    const input = modal.querySelector('#cp-label-input');
    const label = String(input?.value || '').trim();
    if (!label) {
      state.error = '请填写检查点名称';
      render(modal);
      modal.querySelector('#cp-label-input')?.focus();
      return;
    }
    await run(modal, async () => {
      const data = await call('/api/checkpoints', { method: 'POST', body: { path: projectPath, label } });
      const created = data?.checkpoint;
      if (created?.id) {
        state.focusId = created.id;
        showToast?.({ title: '已创建检查点', text: `「${created.label}」 · ${created.files} 个变更文件 · 基线 ${created.baselineFiles} 个`, tone: 'success' });
      }
      await loadList();
    });
  }

  openModal({
    html: `${modalHeader('开发检查点', projectPath || '当前工程')}<div class="modal-body cp-body" aria-live="polite"></div><div class="modal-actions"><button type="button" class="btn" data-action="close">关闭</button></div>`,
    onMount(modal, close) {
      modal.addEventListener('click', (event) => {
        const target = event.target?.closest?.('[data-action]');
        if (!target || !modal.contains(target)) return;
        const action = target.dataset.action;
        const id = target.dataset.id || '';
        if (action === 'close') {
          close();
        } else if (action === 'create') {
          event.preventDefault();
          void create(modal);
        } else if (action === 'refresh') {
          void run(modal, loadList);
        } else if (action === 'pick') {
          if (target.checked) {
            if (state.picked.size >= 2) {
              target.checked = false;
              showToast?.({ title: '无法选择检查点', text: '最多选择两个检查点用于对比。', tone: 'error' });
              return;
            }
            state.picked.add(id);
          } else {
            state.picked.delete(id);
          }
          render(modal);
        } else if (action === 'diff') {
          void run(modal, async () => {
            const data = await loadDiff(id);
            state.focusId = id;
            state.panel = { kind: 'diff', id, changes: data?.changes || [], truncated: Boolean(data?.truncated), headChanged: Boolean(data?.headChanged) };
          });
        } else if (action === 'restore') {
          void run(modal, async () => {
            const data = await loadDiff(id);
            const changes = data?.changes || [];
            state.focusId = id;
            state.panel = {
              kind: 'restore',
              id,
              changes,
              headChanged: Boolean(data?.headChanged),
              files: new Set(changes.filter((change) => change.changed && !change.unsupported).map((change) => change.path)),
            };
          });
        } else if (action === 'delete') {
          const item = findItem(id);
          if (!item || !window.confirm(`删除检查点「${item.label}」？仅删除本机保存的快照，不会改动工作区文件。`)) return;
          void run(modal, async () => {
            await call(`/api/checkpoints?id=${encodeURIComponent(id)}&${pathQuery()}`, { method: 'DELETE' });
            if (state.panel?.id === id) state.panel = null;
            state.picked.delete(id);
            await loadList();
            showToast?.({ title: '检查点已删除', tone: 'success' });
          });
        } else if (action === 'compare') {
          const [a, b] = [...state.picked];
          if (!a || !b) return;
          void run(modal, async () => {
            const data = await call(`/api/checkpoints/compare?${pathQuery(`&id=${encodeURIComponent(a)}&compare=${encodeURIComponent(b)}`)}`);
            const compare = (data?.changes || []).map((change) => ({ path: change.path, a: change.before, b: change.current }));
            state.panel = { kind: 'compare', id: a, id2: b, compare, truncated: Boolean(data?.truncated) };
          });
        } else if (action === 'pick-file') {
          const file = target.dataset.path || '';
          if (target.checked) state.panel?.files.add(file);
          else state.panel?.files.delete(file);
          render(modal);
        } else if (action === 'close-panel') {
          state.panel = null;
          state.ackRemove = false;
          render(modal);
        } else if (action === 'ack-remove') {
          state.ackRemove = Boolean(target.checked);
          render(modal);
        } else if (action === 'confirm-restore') {
          const panel = state.panel;
          if (!panel || panel.kind !== 'restore') return;
          const files = panel.changes.filter((change) => panel.files.has(change.path)).map((change) => change.path);
          if (!files.length) return;
          state.ackRemove = false;
          state.panel = {
            kind: 'confirm',
            id: panel.id,
            files,
            removals: panel.changes.filter((change) => panel.files.has(change.path) && change.kind === 'remove').map((change) => change.path),
            preview: Object.fromEntries(panel.changes.map((change) => [change.path, change.currentHash ?? null])),
          };
          render(modal);
        } else if (action === 'do-restore') {
          const panel = state.panel;
          if (!panel || panel.kind !== 'confirm') return;
          if (panel.removals?.length && !state.ackRemove) return;
          void run(modal, async () => {
            const data = await call('/api/checkpoints/restore', {
              method: 'POST',
              body: { path: projectPath, id: panel.id, files: panel.files, preview: panel.preview, confirmRemove: panel.removals?.length ? true : false },
            });
            state.panel = null;
            state.ackRemove = false;
            await loadList();
            showToast?.({ title: data?.ok === false ? '检查点部分恢复' : '检查点已恢复', text: data?.message || `已处理 ${panel.files.length} 个文件`, tone: data?.ok === false ? 'warning' : 'success' });
          });
        }
      });
      modal.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && event.target?.id === 'cp-label-input') {
          event.preventDefault();
          void create(modal);
        }
      });
      render(modal);
      void run(modal, async () => {
        await loadList();
        if (state.focusId) {
          const item = findItem(state.focusId);
          if (item) {
            const data = await loadDiff(item.id);
            state.panel = { kind: 'diff', id: item.id, changes: data?.changes || [], truncated: Boolean(data?.truncated), headChanged: Boolean(data?.headChanged) };
          } else {
            state.focusId = '';
            showToast?.({ title: '未找到指定的检查点', tone: 'error' });
          }
        }
      });
    },
  });
}
