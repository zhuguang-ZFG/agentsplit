import { singleLine } from './context-bridge.js';
import { comparisonTarget, isAvailableAgent, matchesComparisonPane, matchesTarget } from './comparison-target.js';

const MAX_PROMPT = 6000;
const MAX_HISTORY = 8;
const comparisons = new Map();
const archiveWrites = new Map();

// Queue archive writes per project so rapid mutations cannot interleave on disk.
function queueArchiveWrite(key, task) {
  const previous = archiveWrites.get(key) || Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(() => {}, () => {});
  archiveWrites.set(key, settled);
  settled.then(() => {
    if (archiveWrites.get(key) === settled) archiveWrites.delete(key);
  });
  return next;
}

function elapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function usageLabel(rows, item) {
  const tool = item.target.agentId;
  const id = item.session;
  const matching = rows.filter((row) => row.tool.toLowerCase() === tool && row.id === id);
  if (!matching.length) return '会话用量未知';
  const sum = (key) => matching.reduce((n, row) => n + row[key], 0);
  const reported = sum('reported'), estimated = sum('estimated');
  const unknown = sum('events') - reported - estimated;
  const models = [...new Set(matching.map((row) => row.model).filter(Boolean))];
  return [models.join('、'), `输入 ${sum('input')} · 输出 ${sum('output')} · 缓存 ${sum('cacheRead') + sum('cacheWrite')}`,
    reported && `上报 $${sum('reportedUsd').toFixed(6)}`, estimated && `估算 $${sum('estimatedUsd').toFixed(6)}`,
    unknown && `${unknown} 条费用未知`].filter(Boolean).join(' · ');
}

function sessionKey(pane) {
  const session = pane.agentSession;
  if (session?.path && ['pi', 'omp'].includes(pane.agent.id)) return session.path.split(/[\\/]/).pop().replace(/\.jsonl$/, '');
  return session?.id;
}

function sample(ctx, record) {
  const panes = new Map(ctx.getProjectPanes().map((pane) => [pane.id, pane]));
  for (const item of record.panes) {
    if (item.stopped) continue;
    const pane = panes.get(item.target.id);
    if (!ctx.isCurrentProject() || !pane?.running || pane.remote || !matchesComparisonPane(pane, item.target)) {
      item.output = '工程或窗格身份已变化，停止读取。';
      item.stopped = Date.now();
      item.boundary = '';
      continue;
    }
    const session = sessionKey(pane);
    if (session !== item.session) {
      item.session = session;
      item.usage = '';
    }
    const text = ctx.getOutput(pane.id);
    // A full-screen TUI can repaint in place or evict the entire old tail.
    // Never attribute a replacement screen to just this prompt.
    if (text.startsWith(item.boundary)) item.output = text.slice(item.boundary.length).trim();
    else if (text) item.output = `【终端已重绘，以下为最近屏幕，可能包含先前内容】\n${text}`;
  }
}

function freeze(record) {
  for (const item of record.panes) {
    item.stopped ||= Date.now();
    item.boundary = '';
  }
}

export function openAgentComparison(ctx, brief = '') {
  const key = ctx.projectKey;
  const records = comparisons.get(key) || [];
  const html = `${ctx.modalHeader('并行 Agent 对比', ctx.projectPath)}
    <div class="modal-body agent-comparison" data-agent-comparison>
      <div class="ac-warning">确认后向各目标发送同一行提示和回车。多个 Agent 可能修改同一目录，请核对工作目录。结果仅供比较，不自动验收。</div>
      <fieldset class="ac-targets"><legend>当前工程的空闲 Agent（选择 2–6 个）</legend><div data-ac-targets></div></fieldset>
      <div class="ac-actions"><button class="btn btn-ghost" type="button" data-ac-reload>刷新目标</button><span class="window-hint">仅限本地、未锁定且由进程或状态通道识别的空闲 Agent。</span></div>
      <label class="form-label" for="ac-prompt">提示（将压缩为单行，最多 ${MAX_PROMPT} 字符）</label>
      <textarea class="text-input ac-prompt" id="ac-prompt" rows="3" autofocus></textarea>
      <div class="ac-preview" data-ac-preview role="status"></div>
      <div class="ac-actions"><button class="btn" type="button" data-ac-preview-btn>预览发送内容</button><button class="btn btn-primary" type="button" data-ac-send disabled>确认发送（含 Enter）</button></div>
      <div class="ac-status" data-ac-status role="status"></div>
      <div class="window-hint">显示终端最近输出，耗时从派发计至手动冻结、下一轮或关闭窗口。用量为已采样会话总计，非本次提示计费。</div>
      <div class="ac-history" data-ac-history></div>
    </div>
    <div class="modal-foot"><button class="btn btn-ghost" type="button" data-modal-close>关闭</button><span class="foot-spacer"></span>
      <button class="btn" type="button" data-ac-usage>刷新会话用量</button><button class="btn btn-ghost" type="button" data-ac-clear>清除本工程记录</button></div>`;
  let timer, active;
  let sending = false;
  let archiveTimer = null;
  let archiveRevision = null;
  let persistArchive = () => {};
  ctx.openModal({ html, onBeforeClose: () => !sending, onClose() {
    clearInterval(timer);
    clearTimeout(archiveTimer);
    if (active) { sample(ctx, active); freeze(active); }
    persistArchive();
  }, onMount(modal) {
    const $ = (selector) => modal.querySelector(selector);
    const targets = $('[data-ac-targets]');
    const prompt = $('#ac-prompt');
    const preview = $('[data-ac-preview]');
    const previewButton = $('[data-ac-preview-btn]');
    const send = $('[data-ac-send]');
    const reload = $('[data-ac-reload]');
    const status = $('[data-ac-status]');
    const history = $('[data-ac-history]');
    const usage = $('[data-ac-usage]');
    const clear = $('[data-ac-clear]');
    let candidates = [], pending = null;
    prompt.value = brief;

    function archivePayload() {
      return records.map((record) => ({
        id: record.id, at: record.at, updatedAt: Date.now(), prompt: record.prompt,
        panes: record.panes.map((item) => ({
          name: item.name, target: item.target, session: item.session,
          output: item.output, usage: item.usage, stopped: item.stopped,
        })),
      }));
    }
    function mergeArchived(archived) {
      // Keep newer local rounds whose archive write may still be in flight;
      // archived copies only fill gaps and never overwrite live local state.
      const merged = [...records];
      for (const record of archived) {
        if (merged.some((item) => item.id === record.id)) continue;
        for (const item of record.panes || []) item.stopped ||= record.updatedAt || record.at || Date.now();
        merged.push(record);
      }
      merged.sort((a, b) => (b.at || 0) - (a.at || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
      records.length = 0;
      for (const record of merged.slice(0, MAX_HISTORY)) records.push(record);
      comparisons.set(key, records);
    }
    async function reloadArchive() {
      const latest = await ctx.apiFetch(`/api/agent-comparison/archive?projectPath=${encodeURIComponent(ctx.projectPath)}&limit=${MAX_HISTORY}`);
      if (Number.isInteger(latest?.revision)) archiveRevision = latest.revision;
      if (Array.isArray(latest?.records)) {
        mergeArchived(latest.records);
        renderHistory();
      }
    }
    persistArchive = () => {
      clearTimeout(archiveTimer);
      archiveTimer = null;
      const projectPath = ctx.projectPath;
      return queueArchiveWrite(key, async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const body = { projectPath, records: archivePayload() };
          if (Number.isInteger(archiveRevision)) body.revision = archiveRevision;
          try {
            const saved = await ctx.apiFetch('/api/agent-comparison/archive', { method: 'PUT', body });
            if (Number.isInteger(saved?.revision)) archiveRevision = saved.revision;
            return;
          } catch (error) {
            if (error.status === 409 && error.code === 'ARCHIVE_REVISION' && attempt === 0) {
              // Another window saved first: merge its rounds into ours, then
              // retry once against the fresh revision.
              try {
                await reloadArchive();
                continue;
              } catch (reloadError) {
                if (modal.isConnected && ctx.isCurrentProject()) status.textContent = `对比记录未能写入归档：${reloadError.message}`;
                return;
              }
            }
            if (modal.isConnected && ctx.isCurrentProject()) status.textContent = `对比记录未能写入归档：${error.message}`;
            return;
          }
        }
      });
    };
    function scheduleArchive() {
      if (archiveTimer) return;
      archiveTimer = setTimeout(() => {
        archiveTimer = null;
        persistArchive();
      }, 2000);
    }
    function clearArchive() {
      const projectPath = ctx.projectPath;
      return queueArchiveWrite(key, async () => {
        try {
          const result = await ctx.apiFetch(`/api/agent-comparison/archive?projectPath=${encodeURIComponent(projectPath)}`, { method: 'DELETE' });
          if (Number.isInteger(result?.revision)) archiveRevision = result.revision;
        } catch (error) {
          if (modal.isConnected && ctx.isCurrentProject()) status.textContent = `未能清除对比归档：${error.message}`;
        }
      });
    }

    function invalidate() {
      pending = null;
      send.disabled = true;
      preview.textContent = '请填写提示并核对目标后预览。';
    }
    function loadTargets() {
      invalidate();
      candidates = ctx.isCurrentProject() ? ctx.getProjectPanes().filter(isAvailableAgent).map((pane) => ({
        target: comparisonTarget(pane), name: pane.agent.name || pane.title || pane.id, session: sessionKey(pane),
      })) : [];
      targets.innerHTML = candidates.map(({ target, name, session }, index) => `
        <label class="ac-target"><input type="checkbox" data-ac-pane value="${index}" ${index < 2 ? 'checked' : ''}>
          <span><strong>${ctx.esc(name)} · ${ctx.esc(target.id)}</strong><small>${ctx.esc(session || '会话未知')}</small>
            <small title="${ctx.esc(target.cwd)}">${ctx.esc(target.cwd)}</small></span></label>`).join('');
      previewButton.disabled = candidates.length < 2;
      if (previewButton.disabled) preview.textContent = '至少需要两个可用 Agent。可在启动 Agent 或解除锁定后刷新目标。';
    }
    function renderHistory() {
      clear.disabled = !records.length || sending;
      history.innerHTML = records.map((record) => `<section class="ac-record">
        <header><strong>${ctx.esc(record.prompt)}</strong><span>${new Date(record.at).toLocaleTimeString()}</span></header>
        <div class="ac-columns">${record.panes.map((item, i) => `<article class="ac-pane">
          <h4>${ctx.esc(item.name)} <small>${ctx.esc(item.target.id)}</small></h4>
          <div class="ac-meta">${item.stopped ? '已冻结' : '已派发'} · ${elapsed((item.stopped || Date.now()) - record.at)}</div>
          <pre>${ctx.esc(item.output || '暂无新输出')}</pre><div class="ac-usage">${ctx.esc(item.usage || '会话用量未知')}</div>
          ${item.stopped || !active ? '' : `<button class="btn btn-ghost" type="button" data-ac-finish="${i}">完成 / 冻结</button>`}
        </article>`).join('')}</div></section>`).join('');
    }
    async function loadArchive() {
      try {
        const data = await ctx.apiFetch(`/api/agent-comparison/archive?projectPath=${encodeURIComponent(ctx.projectPath)}&limit=${MAX_HISTORY}`);
        if (Number.isInteger(data?.revision)) archiveRevision = data.revision;
        if (!modal.isConnected || !ctx.isCurrentProject() || active || sending) return;
        const archived = Array.isArray(data?.records) ? data.records : [];
        if (!archived.length) return;
        mergeArchived(archived);
        renderHistory();
      } catch (error) {
        if (modal.isConnected && ctx.isCurrentProject()) status.textContent = `读取对比归档失败，使用当前窗口记录：${error.message}`;
      }
    }
    function refresh() {
      if (!active || !modal.isConnected) { clearInterval(timer); return; }
      const previousSessions = active.panes.map((item) => item.session);
      sample(ctx, active);
      scheduleArchive();
      const columns = history.querySelectorAll('.ac-record:first-child .ac-pane');
      active.panes.forEach((item, i) => {
        const column = columns[i];
        const output = column.querySelector('pre');
        const text = item.output || '暂无新输出';
        if (output.textContent !== text) output.textContent = text;
        const usage = column.querySelector('.ac-usage');
        const usageText = item.usage || '会话用量未知';
        if (usage && usage.textContent !== usageText) usage.textContent = usageText;
        column.querySelector('.ac-meta').textContent = `${item.stopped ? '已冻结' : '已派发'} · ${elapsed((item.stopped || Date.now()) - active.at)}`;
        if (item.stopped) column.querySelector('[data-ac-finish]')?.remove();
      });
      if (active.panes.some((item, i) => item.session && item.session !== previousSessions[i])) loadUsage();
      if (active.panes.every((item) => item.stopped)) { clearInterval(timer); active = null; }
    }
    async function loadUsage() {
      if (usage.disabled || !ctx.isCurrentProject()) return;
      const entries = records.flatMap((record) => record.panes).filter((item) => item.session);
      if (!entries.length) { status.textContent = '当前记录没有可关联的会话 ID。'; return; }
      usage.disabled = true;
      try {
        const data = await ctx.apiFetch(`/api/session-history/usage?path=${encodeURIComponent(ctx.projectPath)}`);
        if (!modal.isConnected || !ctx.isCurrentProject()) return;
        for (const entry of entries) entry.usage = usageLabel(data.rows, entry);
        renderHistory();
      } catch (error) { status.textContent = `读取用量失败：${error.message}`; }
      finally { usage.disabled = false; }
    }
    history.addEventListener('click', (event) => {
      const button = event.target.closest('[data-ac-finish]');
      if (!button || !active) return;
      sample(ctx, active);
      const item = active.panes[Number(button.dataset.acFinish)];
      item.stopped = Date.now();
      item.boundary = '';
      refresh();
      persistArchive();
      if (!active && item.session) loadUsage();
    });
    clear.addEventListener('click', () => {
      clearInterval(timer);
      clearTimeout(archiveTimer);
      archiveTimer = null;
      active = null;
      records.length = 0;
      comparisons.delete(key);
      renderHistory();
      clearArchive();
      status.textContent = '已清除本工程的对比记录。';
    });
    usage.addEventListener('click', loadUsage);
    reload.addEventListener('click', loadTargets);
    targets.addEventListener('change', invalidate);
    prompt.addEventListener('input', invalidate);
    previewButton.addEventListener('click', () => {
      invalidate();
      const text = singleLine(prompt.value);
      const selected = [...targets.querySelectorAll(':checked')].map((box) => candidates[Number(box.value)]);
      if (!text || text.length > MAX_PROMPT || selected.length < 2 || selected.length > 6) {
        preview.textContent = `请选择 2–6 个目标，压缩后提示应为 1–${MAX_PROMPT} 字符（当前 ${text.length}）。`;
        return;
      }
      pending = { text, selected };
      preview.textContent = `将发送给：\n${selected.map(({ name, target }) => `${name} · ${target.id} · ${target.cwd}`).join('\n')}\n\n${text}\n【回车】`;
      send.disabled = false;
    });
    send.addEventListener('click', async () => {
      if (sending || !pending) return;
      const { text, selected } = pending;
      const panes = ctx.getProjectPanes();
      if (!ctx.isCurrentProject() || !selected.every(({ target }) => panes.some((pane) => isAvailableAgent(pane) && matchesTarget(pane, target)))) {
        loadTargets();
        status.textContent = '工程或目标已变化，未发送。请核对目标并重新预览。';
        return;
      }
      if (active) { sample(ctx, active); freeze(active); active = null; clearInterval(timer); renderHistory(); }
      sending = send.disabled = previewButton.disabled = reload.disabled = prompt.disabled = clear.disabled = true;
      targets.closest('fieldset').disabled = true;
      status.textContent = '正在派发…';
      const at = Date.now();
      const snapshots = selected.map((entry) => ({ ...entry, boundary: ctx.getOutput(entry.target.id) }));
      try {
        const result = await ctx.apiFetch('/api/agent-comparison', { method: 'POST', body: {
          projectPath: ctx.projectPath, targets: selected.map((item) => item.target), prompt: text,
        } });
        status.textContent = `已发送 ${result.sent.length} 个${result.failed.length ? `，写入失败：${result.failed.join('、')}` : ''}。`;
        if (result.sent.length && modal.isConnected) {
          active = { at, prompt: text, panes: snapshots.filter((item) => result.sent.includes(item.target.id)) };
          records.unshift(active);
          if (records.length > MAX_HISTORY) records.pop();
          comparisons.set(key, records);
          renderHistory();
          persistArchive();
          timer = setInterval(refresh, 1000);
          if (active.panes.some((item) => item.session)) loadUsage();
        }
      } catch (error) {
        status.textContent = error.status === 409 ? error.message : `未确认发送结果，请先检查窗格：${error.message}`;
      } finally {
        sending = reload.disabled = prompt.disabled = targets.closest('fieldset').disabled = false;
        clear.disabled = !records.length;
        loadTargets();
      }
    });
    loadTargets();
    renderHistory();
    loadArchive();
  } });
}
