import { agentHints, claimedConflicts } from './agent-hints.js';
import { taskPane, taskSignal } from './task-execution.js';
import { openMemoryCenter } from './memory-center.js';
import { projectBrief, knowledgeDraft } from './project-brief.js';
import { formatRelativeTime } from './relative-time.js';

export function openProjectCenter(ctx, commands) {
  const { esc, projectPath, apiFetch } = ctx;
  const key = 'agentsplit:brief:' + (ctx.projectKey || projectPath);
  const controller = new AbortController();
  let timer;
  let dirty = false;
  let useSummary = true;
  const links = [['autonomy-goals', '自主目标'], ['tasks', '任务看板'], ['task-dispatch', '调度'], ['task-monitor', '执行监控'], ['session-history', '恢复会话'],
    ['worktree-risks', '文件冲突'], ['checkpoints', '快照与恢复'], ['session-usage', '预算'], ['memory-center', '知识库']];
  ctx.openModal({
    html: ctx.modalHeader('工程概览与续作', projectPath) +
      '<div class="modal-body"><div class="au-actions">' + links.map(([id, label]) => '<button class="btn" data-tool="' + id + '">' + label + '</button>').join('') +
      '</div><div class="window-hint" role="status" data-status></div><div data-live></div><div data-summary></div>' +
      '<h3>交接草稿</h3><p class="window-hint">保存到本机当前浏览器。分享或存入知识库前，请核对私人信息。恢复不会执行命令。</p>' +
      '<textarea class="text-input" aria-label="交接草稿" rows="8" data-note></textarea>' +
      '<div class="au-actions"><button class="btn" data-save>保存草稿</button><button class="btn" data-load>恢复已保存内容</button>' +
      '<button class="btn" data-clear>删除本地草稿</button><button class="btn" data-copy>复制</button><button class="btn" data-knowledge>转为知识库草稿</button></div><div data-tasks></div></div>' +
      '<div class="modal-foot"><button class="btn" data-refresh>刷新概览</button><button class="btn" data-modal-close>关闭</button></div>',
    onBeforeClose: () => !dirty || window.confirm('草稿尚未保存，确认离开？'),
    onClose() { clearInterval(timer); controller.abort(); },
    onMount(modal) {
      const el = (name) => modal.querySelector('[data-' + name + ']');
      const note = el('note');
      const message = (value) => { el('status').textContent = value; };
      const line = (value) => '<div class="window-hint">' + esc(value) + '</div>';
      const current = () => modal.isConnected && ctx.isCurrentProject();
      let brief;
      let revision;
      const signal = (task) => taskSignal(task, taskPane(task, ctx.getPanes().find((p) => p.id === task.paneId), ctx), ctx.isConnected());
      const taskCard = ({ task, label, waiting }, i) => {
        const running = ['in_progress', 'blocked'].includes(task.status);
        const state = running ? signal(task) : null;
        const history = (task.activity || []).slice(-10).reverse();
        const links = (task.dependencies || []).map((id) => {
          const index = brief.rows.findIndex((r) => r.task.id === id);
          if (index < 0 || index >= 100) return '';
          const parent = brief.rows[index].task;
          return '<button class="link-btn" data-jump="' + index + '">← ' + esc(parent.title) + (parent.status === 'done' ? ' ✓' : '') + '</button>';
        });
        return '<section tabindex="-1" class="au-section" data-row="' + i + '">' +
          '<strong>' + esc(label) + '</strong>' + line([formatRelativeTime(task.updatedAt), task.agentId, state?.label].filter(Boolean).join(' · ')) +
          (waiting.length ? line('等待 ' + waiting.join('、')) : '') + links.join(' ') +
          (history.length ? '<details><summary>最近操作</summary>' + history.map((a) => line(formatRelativeTime(a.at) + ' · ' + a.text)).join('') + '</details>' : '') +
          '<div class="au-actions"><button class="link-btn" data-search="' + i + '">查找相关知识</button>' +
          (state?.needsAction && ctx.isConnected() ? '<button class="link-btn" data-requeue="' + i + '">退回待办并重新分配…</button>' : '') +
          (task.status === 'done' ? '<button class="link-btn" data-review="' + i + '">审阅</button><button class="link-btn" data-learn="' + i + '">提取经验草稿</button>' : '') + '</div></section>';
      };
      const read = (url) => apiFetch(url, { signal: controller.signal, timeoutMs: 12000 });
      function live() {
        if (!current() || document.hidden) return;
        const panes = ctx.getProjectPanes();
        const overlaps = claimedConflicts(panes).map(({ file, panes: owners }) =>
          line(owners.length + ' 个窗格上报同一文件 · ' + file + ' · 建议分配独立 Worktree')).join('');
        const html = overlaps + '<h3>当前工程 · ' + panes.length + ' 个窗格</h3>' + panes.map((pane) => {
          const r = ctx.paneResource(pane.id);
          const hints = agentHints(pane);
          const info = [hints.file, hints.context != null && '上下文已用 ' + hints.context + '%', hints.quota != null && '额度剩余 ' + hints.quota + '%'].filter(Boolean);
          return line([pane.agent?.name || pane.title || '终端', pane.status || '—', ...info, r ? 'CPU ' + Number(r.cpuPercent || 0).toFixed(1) + '% · ' + Math.round(r.memoryBytes / 1048576) + ' MB' : '暂无采样'].join(' · '));
        }).join('');
        if (el('live').innerHTML !== html) el('live').innerHTML = html;
      }
      async function refresh() {
        el('refresh').disabled = true;
        message('正在读取工程…');
        try {
          const path = encodeURIComponent(projectPath);
          const [board, git, remote, usage] = await Promise.allSettled([read('/api/tasks'), read('/api/git/changes?path=' + path),
            read('/api/remote-workspaces'), read('/api/session-history/usage?path=' + path)]);
          if (!current()) return message('工程已切换，请重新打开。');
          const totals = (usage.value?.rows || []).reduce((acc, row) => {
            acc.tokens += row.input + row.output + row.cacheRead + row.cacheWrite;
            acc.usd += row.reportedUsd + row.estimatedUsd;
            return acc;
          }, { tokens: 0, usd: 0 });
          el('summary').innerHTML = '<h3>工程用量 · 全部采样</h3>' + line(usage.value ? totals.tokens.toLocaleString() + ' Token · 已计价约 $' + totals.usd.toFixed(2) : '未能读取') +
            '<h3>远程节点 · 最近状态</h3>' + ((remote.value?.workspaces || []).map((w) => line([w.name, w.health?.status || '未探测', '并发 ' + (w.runtime?.active || 0) + '/' + (w.maxConcurrent || 1), '排队 ' + (w.runtime?.queued || 0)].join(' · '))).join('') || line(remote.value ? '暂无节点' : '未能读取'));
          if (!board.value) throw board.reason;
          const tasks = board.value.tasks.filter((t) => ctx.sameProject(t.projectPath) || (t.worktreePath && ctx.sameProject(t.worktreePath)));
          brief = projectBrief(tasks, git.value?.changes, ctx.getProjectPanes());
          if (useSummary) note.value = brief.summary;
          revision = board.value.revision;
          el('tasks').innerHTML = '<h3>任务时间线与依赖 · 最近 100 项</h3>' + brief.rows.slice(0, 100).map(taskCard).join('');
          message('已刷新 · ' + tasks.length + ' 项任务' + (git.value ? '' : ' · Git 变更不可用'));
        } catch (error) { message(error.message); }
        finally { el('refresh').disabled = false; }
      }
      note.oninput = () => { useSummary = false; dirty = true; };
      modal.addEventListener('click', async (event) => {
        const button = event.target.closest('button');
        if (!button || !current()) return;
        const data = button.dataset;
        try {
          if ('knowledge' in data && note.value.trim()) {
            const wasDirty = dirty;
            dirty = false;
            try { openMemoryCenter(ctx, { tab: 'knowledge', draft: note.value }); }
            finally { dirty = wasDirty; }
          }
          if (data.tool === 'memory-center') openMemoryCenter(ctx, { tab: 'knowledge' });
          else if (data.tool) commands.find((cmd) => cmd.id === data.tool)?.run();
          if ('refresh' in data) await refresh();
          if ('save' in data) { localStorage.setItem(key, note.value); useSummary = false; dirty = false; message('已保存到本机'); }
          if ('clear' in data && window.confirm('删除此工程已保存的草稿？')) { localStorage.removeItem(key); message('已删除本地草稿'); }
          if ('copy' in data) { await navigator.clipboard.writeText(note.value); message('已复制'); }
          if ('search' in data) openMemoryCenter(ctx, { tab: 'knowledge', query: brief.rows[Number(data.search)].task.title });
          if ('jump' in data) modal.querySelector('[data-row="' + Number(data.jump) + '"]')?.focus();
          if ('requeue' in data) {
            const task = brief.rows[Number(data.requeue)].task;
            if (!ctx.isConnected() || !signal(task).needsAction) return message('状态已变化，请刷新核对');
            if (!window.confirm('确认原任务已停止且没有未保存的输出？将解除「' + task.title + '」的窗格及会话关联，保留工作区与依赖，退回待办。不会终止进程或自动发送。')) return;
            button.disabled = true;
            try {
              await apiFetch('/api/tasks/' + encodeURIComponent(task.id), { method: 'PATCH',
                body: { revision, status: 'todo', paneId: '', paneCreatedAt: '', sessionId: '', agentId: '' } });
              if (current()) { await refresh(); if (current()) ctx.openDispatch(); }
            } finally { button.disabled = false; }
          }
          if ('review' in data) ctx.openReview(brief.rows[Number(data.review)].task);
          if ('load' in data || 'learn' in data) {
            const content = 'load' in data ? localStorage.getItem(key) : knowledgeDraft(brief.rows[Number(data.learn)].task);
            if (content === null) return message('此工程暂无保存的草稿');
            if (dirty && !window.confirm('替换未保存的草稿？')) return;
            note.value = content;
            useSummary = false;
            dirty = 'learn' in data;
            note.focus();
          }
        } catch (error) { message(error.message); }
      });
      live();
      timer = setInterval(live, 5000);
      void refresh();
    },
  });
}
