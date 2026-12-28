import { esc as defaultEsc } from './format-utils.js';

if (typeof document !== 'undefined' && !document.getElementById('remote-nodes-stylesheet')) {
  const stylesheet = document.createElement('link');
  stylesheet.id = 'remote-nodes-stylesheet';
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '/remote-nodes.css';
  document.head?.appendChild(stylesheet);
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function targetLabel(remote) {
  const user = remote?.user ? `${remote.user}@` : '';
  const port = remote?.port ? `:${remote.port}` : '';
  return `${user}${remote?.host || ''}${port}`;
}

function hostToRemote(host) {
  return {
    kind: 'ssh',
    host: host.host,
    ...(host.user ? { user: host.user } : {}),
    ...(host.port ? { port: host.port } : {}),
    ...(host.identityFile ? { identityFile: host.identityFile } : {}),
    ...(host.cwd ? { cwd: host.cwd } : {}),
  };
}

function sshTarget(remote) {
  const user = remote?.user ? `${remote.user}@` : '';
  return `${user}${remote?.host || ''}`;
}

function quoteIdentityPath(file) {
  const text = String(file || '');
  if (!/[\s'"$`]/.test(text)) return text;
  const windowsPath = /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\');
  if (windowsPath) return `"${text.replace(/"/g, '\\"')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function sshCommand(remote) {
  const parts = ['ssh'];
  if (remote?.port) parts.push('-p', String(remote.port));
  if (remote?.identityFile) parts.push('-i', quoteIdentityPath(remote.identityFile));
  parts.push(sshTarget(remote));
  return parts.join(' ');
}

function formValue(modal, selector) {
  return String(modal.querySelector(selector)?.value || '').trim();
}

function readNodeForm(modal) {
  const host = formValue(modal, '#rn-host');
  const user = formValue(modal, '#rn-user');
  const role = formValue(modal, '#rn-role');
  const maxConcurrentRaw = formValue(modal, '#rn-max-concurrent');
  const maxConcurrent = maxConcurrentRaw ? Number(maxConcurrentRaw) : null;
  const portRaw = formValue(modal, '#rn-port');
  const port = portRaw ? Number(portRaw) : null;
  const identityFile = formValue(modal, '#rn-identity');
  const cwd = formValue(modal, '#rn-cwd');
  const localProjectPath = formValue(modal, '#rn-local-path');
  const remoteProjectPath = formValue(modal, '#rn-remote-path');
  if (!host) return { error: '请填写 SSH 主机地址', field: '#rn-host' };
  if (!HOST_RE.test(host)) return { error: 'SSH 主机地址不合法', field: '#rn-host' };
  if (user && !USER_RE.test(user)) return { error: 'SSH 用户名不合法', field: '#rn-user' };
  if (role && !ROLE_RE.test(role)) return { error: '角色只能包含字母、数字、点、下划线或连字符（最多 40 字符）', field: '#rn-role' };
  if (maxConcurrent !== null && (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16)) return { error: '最大并发必须是 1–16 的整数', field: '#rn-max-concurrent' };
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return { error: 'SSH 端口必须是 1–65535 的整数', field: '#rn-port' };
  if (identityFile && !/^(\/|[A-Za-z]:[\\/])/.test(identityFile)) return { error: '私钥路径必须是绝对路径', field: '#rn-identity' };
  if (cwd && !cwd.startsWith('/')) return { error: '远程目录必须以 / 开头', field: '#rn-cwd' };
  if (localProjectPath && !/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(localProjectPath)) return { error: '本地项目路径必须是绝对路径', field: '#rn-local-path' };
  if (remoteProjectPath && !remoteProjectPath.startsWith('/')) return { error: '远端项目路径必须以 / 开头', field: '#rn-remote-path' };
  return {
    ...(role ? { role } : {}),
    ...(maxConcurrent ? { maxConcurrent } : {}),
    ...(localProjectPath ? { localProjectPath } : {}),
    ...(remoteProjectPath ? { remoteProjectPath } : {}),
    remote: {
      kind: 'ssh',
      host,
      ...(user ? { user } : {}),
      ...(port ? { port } : {}),
      ...(identityFile ? { identityFile } : {}),
      ...(cwd ? { cwd } : {}),
    },
  };
}

export function openRemoteNodes(ctx) {
  const openModal = ctx.openModal;
  const modalHeader = ctx.modalHeader;
  const esc = ctx.esc || defaultEsc;
  const apiFetch = ctx.apiFetch;
  const showToast = ctx.showToast;

  const html = `
    ${modalHeader('远程节点 / VPS', '用 SSH 把 VPS 保存为远程终端工作区；仅用于远程计算与文件访问，不做备份。')}
    <div class="modal-body rn-body">
      <div class="form-error" id="rn-error" hidden></div>
      <div class="rn-summary">
        <span class="rn-summary-pill"><strong id="rn-workspace-count">0</strong><span>远程工作区</span></span>
        <span class="rn-summary-pill"><strong id="rn-host-count">0</strong><span>已存 SSH 主机</span></span>
        <span class="rn-summary-hint">支持内网穿透后的 SSH 主机与端口；远程终端通过系统 ssh 启动。</span>
        <button class="btn btn-ghost btn-mini" type="button" id="rn-probe-all">探测全部节点</button>
      </div>

      <section class="rn-section" aria-labelledby="rn-workspaces-title">
        <div class="rn-section-head">
          <h3 id="rn-workspaces-title">远程工作区</h3>
          <span class="rn-muted">可在远程终端中运行 Agent、构建或测试</span>
        </div>
        <div id="rn-workspaces" class="rn-grid" aria-live="polite"></div>
      </section>

      <section class="rn-section" aria-labelledby="rn-activity-title">
        <div class="rn-section-head">
          <h3 id="rn-activity-title">最近远程调用</h3>
          <span class="rn-muted">来自审计日志（最近 8 条）</span>
        </div>
        <div id="rn-activity" class="rn-grid" aria-live="polite"></div>
      </section>

      <section class="rn-section" aria-labelledby="rn-hosts-title">
        <div class="rn-section-head">
          <h3 id="rn-hosts-title">SSH 主机</h3>
          <span class="rn-muted">来自设置中的 SSH 主机列表</span>
        </div>
        <div id="rn-hosts" class="rn-grid" aria-live="polite"></div>
      </section>

      <details class="rn-add-card" id="rn-add-card">
        <summary>
          <span class="rn-add-icon" aria-hidden="true">＋</span>
          <span><strong>添加 VPS 节点</strong><em>填写主机与用户名，保存后即可打开远程终端或远程文件</em></span>
        </summary>
        <form id="rn-add-form" class="rn-form" novalidate>
          <label class="rn-field" for="rn-name"><span>名称</span><input class="text-input" id="rn-name" maxlength="80" placeholder="vps-1" autocomplete="off" /></label>
          <label class="rn-field" for="rn-host"><span>主机</span><input class="text-input" id="rn-host" maxlength="253" placeholder="127.0.0.1 或 vps.example.com" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-user"><span>用户</span><input class="text-input" id="rn-user" maxlength="64" placeholder="root" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-role"><span>角色</span><input class="text-input" id="rn-role" maxlength="40" placeholder="可选，如 build / test / review / knowledge" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-max-concurrent"><span>最大并发</span><input class="text-input" id="rn-max-concurrent" type="number" min="1" max="16" placeholder="默认 1" /></label>
          <label class="rn-field" for="rn-port"><span>端口</span><input class="text-input" id="rn-port" type="number" min="1" max="65535" placeholder="22" /></label>
          <label class="rn-field" for="rn-identity"><span>私钥路径</span><input class="text-input" id="rn-identity" maxlength="1024" placeholder="可选，绝对路径" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-cwd"><span>远端目录</span><input class="text-input" id="rn-cwd" maxlength="1024" placeholder="可选，例如 /srv/app" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-local-path"><span>本地项目路径</span><input class="text-input" id="rn-local-path" maxlength="1024" placeholder="可选，remote_sync 默认源" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-remote-path"><span>远端项目路径</span><input class="text-input" id="rn-remote-path" maxlength="1024" placeholder="可选，remote_sync 目标" autocomplete="off" spellcheck="false" /></label>
          <div class="rn-form-actions">
            <button class="btn btn-primary" type="submit" id="rn-add-submit">保存节点</button>
            <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
          </div>
        </form>
      </details>

      <details class="rn-add-card" id="rn-import-card">
        <summary>
          <span class="rn-add-icon" aria-hidden="true">⇄</span>
          <span><strong>从 nodes.json 同步节点</strong><em>读取 nodes.json 与 SSH 配置别名，更新角色、maxConcurrent 和连接信息</em></span>
        </summary>
        <form id="rn-import-form" class="rn-form" novalidate>
          <label class="rn-field" for="rn-import-path"><span>nodes.json 路径</span><input class="text-input" id="rn-import-path" maxlength="2048" placeholder="D:\\...\\config\\nodes.json" autocomplete="off" spellcheck="false" /></label>
          <label class="rn-field" for="rn-import-ssh"><span>SSH 配置路径（可选）</span><input class="text-input" id="rn-import-ssh" maxlength="2048" placeholder="默认 ~/.ssh/config" autocomplete="off" spellcheck="false" /></label>
          <div class="rn-form-actions">
            <button class="btn btn-primary" type="submit" id="rn-import-submit">同步节点配置</button>
            <button class="btn btn-ghost" type="button" data-modal-close>取消</button>
          </div>
        </form>
      </details>
    </div>
    <div class="modal-foot">
      <span class="window-hint">远程节点只用于计算与文件访问；不会创建备份</span>
      <span class="foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-modal-close>关闭</button>
    </div>`;

  openModal({
    html,
    onMount(modal, close) {
      const $ = (selector) => modal.querySelector(selector);
      const errorEl = $('#rn-error');
      const workspaceListEl = $('#rn-workspaces');
      const hostListEl = $('#rn-hosts');
      const workspaceCountEl = $('#rn-workspace-count');
      const hostCountEl = $('#rn-host-count');
      const activityEl = $('#rn-activity');
      const probeAllBtn = $('#rn-probe-all');
      const importCardEl = $('#rn-import-card');
      const importForm = $('#rn-import-form');
      const addCardEl = $('#rn-add-card');
      const addForm = $('#rn-add-form');
      let workspaces = [];
      let hosts = [];
      let activity = [];
      let busy = false;
      let probing = false;
      let loadSeq = 0;

      const setError = (message = '') => {
        errorEl.textContent = message;
        errorEl.hidden = !message;
        if (message) errorEl.scrollIntoView({ block: 'nearest' });
      };

      const emptyCard = (title, hint) => `<div class="rn-empty">
        <span class="rn-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="6" rx="1.6"></rect><rect x="3.5" y="14" width="17" height="6" rx="1.6"></rect><path d="M7 7h.01M7 17h.01M11 7h5M11 17h5"></path></svg></span>
        <strong>${esc(title)}</strong>
        <span>${esc(hint)}</span>
      </div>`;

      function callSshButton(id, remote, label) {
        const command = sshCommand(remote);
        return `<button class="btn btn-ghost btn-mini" type="button" data-rn-copy="${esc(id)}" data-rn-command="${esc(command)}" title="${esc(`${label} · ${command}`)}">复制 SSH 命令</button>`;
      }

      function render() {
        workspaceCountEl.textContent = String(workspaces.length);
        hostCountEl.textContent = String(hosts.length);
        workspaceListEl.innerHTML = workspaces.length
          ? workspaces.map((workspace) => {
              const remote = workspace.remote || {};
              const target = targetLabel(remote);
              const health = workspace.health || { status: 'unknown' };
              const runtime = workspace.runtime || {};
              const healthText = health.status === 'healthy'
                ? `在线 ${health.latencyMs != null ? `${health.latencyMs}ms` : ''}${health.load1 != null ? ` · load ${health.load1}` : ''}${health.diskFreePct != null ? ` · 磁盘 ${health.diskFreePct}%` : ''}`
                : health.status === 'unhealthy'
                  ? `离线${health.error ? `：${health.error}` : ''}`
                  : '未探测';
              const runtimeText = `并发 ${runtime.active ?? 0}/${runtime.maxConcurrent ?? workspace.maxConcurrent ?? 1}${runtime.queued ? ` · 排队 ${runtime.queued}` : ''}`;
              const last = runtime.lastRun;
              const lastText = last
                ? `最近 ${last.ok ? '成功' : '失败'}${Number.isInteger(last.exitCode) ? ` exit ${last.exitCode}` : ''}${last.timedOut ? ' 超时' : ''} · ${last.durationMs}ms`
                : '';
              const meta = [
                target,
                workspace.role ? `角色 ${workspace.role}` : '',
                runtimeText,
                healthText,
                workspace.localProjectPath ? `本地 ${workspace.localProjectPath}` : '',
                workspace.remoteProjectPath ? `远端项目 ${workspace.remoteProjectPath}` : '',
                remote.cwd || '',
                Array.isArray(remote.forwards) && remote.forwards.length ? `${remote.forwards.length} 条端口转发` : '',
                remote.identityFile ? `私钥 ${remote.identityFile}` : '',
                lastText,
              ].filter(Boolean);
              return `<article class="rn-card">
                <div class="rn-card-head">
                  <span class="rn-card-glyph" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="6" rx="1.6"></rect><rect x="3.5" y="14" width="17" height="6" rx="1.6"></rect><path d="M7 7h.01M7 17h.01M11 7h5M11 17h5"></path></svg></span>
                  <div class="rn-card-title"><strong>${esc(workspace.name || target)}</strong><span>${esc(meta.join(' · '))}</span></div>
                  <span class="rn-badge">${runtime.busy ? '运行中' : '工作区'}</span>
                </div>
                <div class="rn-card-actions">
                  <button class="btn btn-primary btn-mini" type="button" data-rn-open="${esc(workspace.id)}">打开终端</button>
                  <button class="btn btn-ghost btn-mini" type="button" data-rn-files="${esc(workspace.id)}">远程文件</button>
                  <button class="btn btn-ghost btn-mini" type="button" data-rn-probe="${esc(workspace.id)}">探测</button>
                  ${callSshButton(workspace.id, remote, workspace.name || target)}
                  <button class="btn btn-ghost btn-mini rn-danger" type="button" data-rn-remove="${esc(workspace.id)}">删除</button>
                </div>
              </article>`;
            }).join('')
          : emptyCard('还没有远程工作区', '点击下方「添加 VPS 节点」保存第一台 SSH 主机。');

        hostListEl.innerHTML = hosts.length
          ? hosts.map((host) => {
              const remote = hostToRemote(host);
              const target = targetLabel(remote);
              const meta = [target, host.cwd || '', host.identityFile ? `私钥 ${host.identityFile}` : ''].filter(Boolean);
              return `<article class="rn-card">
                <div class="rn-card-head">
                  <span class="rn-card-glyph is-host" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5h16v11H4z"></path><path d="M8 10h8M8 13.5h5"></path></svg></span>
                  <div class="rn-card-title"><strong>${esc(host.name || target)}</strong><span>${esc(meta.join(' · '))}</span></div>
                  <span class="rn-badge is-host">SSH 主机</span>
                </div>
                <div class="rn-card-actions">
                  <button class="btn btn-primary btn-mini" type="button" data-rn-host-open="${esc(host.id)}">打开终端</button>
                  <button class="btn btn-ghost btn-mini" type="button" data-rn-host-save="${esc(host.id)}">保存为工作区</button>
                  ${callSshButton(`host-${host.id}`, remote, host.name || target)}
                  <button class="btn btn-ghost btn-mini rn-danger" type="button" data-rn-host-remove="${esc(host.id)}">删除</button>
                </div>
              </article>`;
            }).join('')
          : emptyCard('还没有 SSH 主机', '设置中保存的 SSH 主机会显示在这里；也可以直接添加 VPS 节点。');
        activityEl.innerHTML = activity.length
          ? activity.map((entry) => {
              const label = entry.summary || entry.target || entry.route || '远程调用';
              const meta = [
                entry.actor ? `来源 ${entry.actor}` : '',
                entry.method || '',
                entry.route || '',
                Number.isInteger(entry.status) ? `HTTP ${entry.status}` : '',
                entry.durationMs != null ? `${entry.durationMs}ms` : '',
              ].filter(Boolean);
              const operationFailed = entry.result === 'error' || entry.result === 'denied' || /\bok=false\b/.test(String(entry.summary || ''));
              return `<article class="rn-card">
                <div class="rn-card-head">
                  <div class="rn-card-title"><strong>${esc(label)}</strong><span>${esc(meta.join(' · '))}</span></div>
                  <span class="rn-badge">${operationFailed ? '失败' : entry.result === 'ok' ? '成功' : '调用'}</span>
                </div>
              </article>`;
            }).join('')
          : emptyCard('还没有远程调用记录', '运行 remote_exec / remote_sync 后这里会显示最近的审计记录。');
      }

      async function loadAll() {
        const seq = ++loadSeq;
        setError('');
        try {
          const [wsData, settingsData, auditData] = await Promise.all([
            apiFetch('/api/remote-workspaces', { timeoutMs: 15000 }),
            apiFetch('/api/settings', { timeoutMs: 15000 }),
            apiFetch('/api/audit?limit=100', { timeoutMs: 15000 }).catch(() => ({ entries: [] })),
          ]);
          if (!modal.isConnected || seq !== loadSeq) return;
          workspaces = (Array.isArray(wsData?.workspaces) ? wsData.workspaces : []).filter((item) => item?.remote?.kind === 'ssh');
          hosts = Array.isArray(settingsData?.settings?.sshHosts) ? settingsData.settings.sshHosts : [];
          activity = (Array.isArray(auditData?.entries) ? auditData.entries : [])
            .filter((entry) => /^\/api\/remote-(exec|sync|jobs|import)/.test(entry?.route || ''))
            .slice(0, 8);
          render();
        } catch (error) {
          if (!modal.isConnected || seq !== loadSeq) return;
          workspaces = [];
          hosts = [];
          activity = [];
          render();
          setError(error?.message || '读取远程节点失败');
        }
      }

      async function openTerminal(remote, title) {
        if (busy) return;
        busy = true;
        setError('');
        try {
          const pane = await ctx.spawnRemotePane?.(remote, { title });
          if (pane && modal.isConnected) close({ restoreFocus: false });
        } catch (error) {
          setError(error?.message || '打开远程终端失败');
        } finally {
          busy = false;
        }
      }

      workspaceListEl.addEventListener('click', async (event) => {
        const target = event.target;
        if (!target?.closest) return;
        const open = target.closest('[data-rn-open]');
        if (open) {
          const workspace = workspaces.find((item) => item.id === open.dataset.rnOpen);
          if (workspace) await openTerminal(workspace.remote, workspace.name);
          return;
        }
        const files = target.closest('[data-rn-files]');
        if (files) {
          const workspace = workspaces.find((item) => item.id === files.dataset.rnFiles);
          if (!workspace) return;
          ctx.openRemoteFiles?.({ workspaceId: workspace.id });
          return;
        }
        const probe = target.closest('[data-rn-probe]');
        if (probe && !probing) {
          probing = true;
          setError('');
          try {
            await apiFetch(`/api/remote-probe?workspaceId=${encodeURIComponent(probe.dataset.rnProbe)}`, { timeoutMs: 30000 });
            if (!modal.isConnected) return;
            await loadAll();
            showToast?.({ tone: 'success', title: '节点探测完成' });
          } catch (error) {
            if (modal.isConnected) setError(error?.message || '探测节点失败');
          } finally {
            probing = false;
          }
          return;
        }
        const copy = target.closest('[data-rn-copy]');
        if (copy) {
          try {
            await navigator.clipboard.writeText(copy.dataset.rnCommand || '');
            showToast?.({ tone: 'success', title: '已复制 SSH 命令' });
          } catch {
            setError('复制 SSH 命令失败，请手动复制。');
          }
          return;
        }
        const remove = target.closest('[data-rn-remove]');
        if (remove && !busy) {
          const workspace = workspaces.find((item) => item.id === remove.dataset.rnRemove);
          if (!workspace || !window.confirm(`删除远程工作区「${workspace.name || targetLabel(workspace.remote)}」？`)) return;
          busy = true;
          try {
            await apiFetch(`/api/remote-workspaces?id=${encodeURIComponent(workspace.id)}`, { method: 'DELETE', timeoutMs: 15000 });
            if (!modal.isConnected) return;
            loadSeq += 1;
            await loadAll();
            showToast?.({ tone: 'success', title: '已删除远程工作区' });
          } catch (error) {
            if (modal.isConnected) setError(error?.message || '删除远程工作区失败');
          } finally {
            busy = false;
          }
        }
      });

      hostListEl.addEventListener('click', async (event) => {
        const target = event.target;
        if (!target?.closest) return;
        const open = target.closest('[data-rn-host-open]');
        if (open) {
          const host = hosts.find((item) => item.id === open.dataset.rnHostOpen);
          if (host) await openTerminal(hostToRemote(host), host.name);
          return;
        }
        const copy = target.closest('[data-rn-copy]');
        if (copy) {
          try {
            await navigator.clipboard.writeText(copy.dataset.rnCommand || '');
            showToast?.({ tone: 'success', title: '已复制 SSH 命令' });
          } catch {
            setError('复制 SSH 命令失败，请手动复制。');
          }
          return;
        }
        const save = target.closest('[data-rn-host-save]');
        if (save && !busy) {
          const host = hosts.find((item) => item.id === save.dataset.rnHostSave);
          if (!host) return;
          busy = true;
          try {
            const data = await apiFetch('/api/remote-workspaces', { method: 'POST', body: { name: host.name || undefined, remote: hostToRemote(host) }, timeoutMs: 15000 });
            if (!modal.isConnected) return;
            loadSeq += 1;
            workspaces = (Array.isArray(data?.workspaces) ? data.workspaces : []).filter((item) => item?.remote?.kind === 'ssh');
            render();
            showToast?.({ tone: 'success', title: '已保存为远程工作区' });
          } catch (error) {
            if (modal.isConnected) setError(error?.message || '保存远程工作区失败');
          } finally {
            busy = false;
          }
          return;
        }
        const remove = target.closest('[data-rn-host-remove]');
        if (remove && !busy) {
          const host = hosts.find((item) => item.id === remove.dataset.rnHostRemove);
          if (!host || !window.confirm(`从设置中删除 SSH 主机「${host.name || targetLabel(host)}」？`)) return;
          busy = true;
          try {
            const next = hosts.filter((item) => item.id !== host.id);
            const saved = await ctx.saveSettings?.({ sshHosts: next });
            loadSeq += 1;
            if (saved?.sshHosts) hosts = saved.sshHosts;
            else hosts = next;
            if (modal.isConnected) render();
            showToast?.({ tone: 'success', title: '已删除 SSH 主机' });
          } catch (error) {
            if (modal.isConnected) setError(error?.message || '删除 SSH 主机失败');
          } finally {
            busy = false;
          }
        }
      });

      addForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        const result = readNodeForm(modal);
        if (result.error) {
          setError(result.error);
          modal.querySelector(result.field)?.focus?.();
          return;
        }
        busy = true;
        const submit = $('#rn-add-submit');
        if (submit) submit.disabled = true;
        setError('');
        try {
          const data = await apiFetch('/api/remote-workspaces', {
            method: 'POST',
            body: {
              name: formValue(modal, '#rn-name') || undefined,
              ...(result.role ? { role: result.role } : {}),
              ...(result.maxConcurrent ? { maxConcurrent: result.maxConcurrent } : {}),
              ...(result.localProjectPath ? { localProjectPath: result.localProjectPath } : {}),
              ...(result.remoteProjectPath ? { remoteProjectPath: result.remoteProjectPath } : {}),
              remote: result.remote,
            },
            timeoutMs: 15000,
          });
          if (!modal.isConnected) return;
          loadSeq += 1;
          workspaces = (Array.isArray(data?.workspaces) ? data.workspaces : []).filter((item) => item?.remote?.kind === 'ssh');
          addForm.reset();
          addCardEl.open = false;
          render();
          showToast?.({ tone: 'success', title: 'VPS 节点已保存' });
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '保存 VPS 节点失败');
        } finally {
          busy = false;
          if (submit?.isConnected) submit.disabled = false;
        }
      });

      probeAllBtn?.addEventListener('click', async () => {
        if (probing) return;
        probing = true;
        probeAllBtn.disabled = true;
        setError('');
        try {
          const data = await apiFetch('/api/remote-probe', { timeoutMs: 180000 });
          if (!modal.isConnected) return;
          await loadAll();
          showToast?.({ tone: 'success', title: `已探测 ${Array.isArray(data?.results) ? data.results.length : 0} 个节点` });
        } catch (error) {
          if (modal.isConnected) setError(error?.message || '探测节点失败');
        } finally {
          probing = false;
          if (probeAllBtn?.isConnected) probeAllBtn.disabled = false;
        }
      });

      importForm?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        const filePath = formValue(modal, '#rn-import-path');
        if (!filePath) {
          setError('请填写 nodes.json 路径');
          modal.querySelector('#rn-import-path')?.focus?.();
          return;
        }
        const sshConfigPath = formValue(modal, '#rn-import-ssh');
        busy = true;
        const submit = $('#rn-import-submit');
        if (submit) submit.disabled = true;
        setError('');
        try {
          const request = (options) => apiFetch('/api/remote-import', {
            method: 'POST', body: { filePath, sshConfigPath, ...options }, timeoutMs: 30000,
          });
          const plan = await request({ preview: true });
          if (!modal.isConnected) return;
          const details = plan.skipped.map((item) => item.id + ' · ' + item.reason).join('\n');
          if (!window.confirm('新增 ' + plan.imported + '，更新 ' + plan.updated + '，未变 ' + plan.unchanged +
            '，跳过 ' + plan.skipped.length + '。确认导入？\n' + details)) return;
          const data = await request({ expectedRevision: plan.revision, expectedSource: plan.source });
          if (!modal.isConnected) return;
          await loadAll();
          importForm.reset();
          if (importCardEl) importCardEl.open = false;
          showToast?.({
            tone: 'success',
            title: `节点同步完成：新增 ${data.imported}，更新 ${data.updated}，未变 ${data.unchanged}${data.skipped?.length ? `，跳过 ${data.skipped.length}` : ''}`,
          });
        } catch (error) {
          if (modal.isConnected) {
            const message = error?.message || '同步节点配置失败';
            await loadAll().catch(() => {});
            if (modal.isConnected) setError(message);
          }
        } finally {
          busy = false;
          if (submit?.isConnected) submit.disabled = false;
        }
      });

      render();
      loadAll();
    },
  });
}

export function commands(context) {
  return [
    {
      id: 'remote-nodes',
      group: 'remote',
      title: '远程节点 / VPS…',
      keywords: 'ssh vps remote server worker node tunnel 内网穿透 远程 节点 主机 工作区',
      hint: '管理 SSH VPS 节点，打开远程终端、远程文件并保存为工作区',
      run: () => openRemoteNodes(context()),
    },
  ];
}
