/** Pure GitHub repository URL, workflow run and check formatting helpers. */

const RUN_CONCLUSION_TEXT = {
  success: '成功',
  failure: '失败',
  cancelled: '已取消',
  skipped: '已跳过',
  neutral: '中性',
  timed_out: '超时',
  action_required: '需要操作',
  stale: '已过期',
  startup_failure: '启动失败',
};

export function githubRunTone(run) {
  if (run.status && run.status !== 'completed') return 'running';
  if (run.conclusion === 'success') return 'success';
  if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(run.conclusion)) return 'failure';
  if (run.conclusion === 'cancelled') return 'cancelled';
  return 'neutral';
}

export function githubRunLabel(run) {
  if (run.status && run.status !== 'completed') {
    if (run.status === 'in_progress') return '运行中';
    if (run.status === 'queued') return '排队中';
    if (run.status === 'waiting' || run.status === 'pending') return '等待中';
    return run.status;
  }
  return RUN_CONCLUSION_TEXT[run.conclusion] || run.conclusion || '未知';
}

export function githubCheckTone(check) {
  const conclusion = String(check?.conclusion || '').toLowerCase();
  const state = String(check?.state || '').toLowerCase();
  const status = String(check?.status || '').toLowerCase();
  if (['failure', 'error', 'timed_out', 'startup_failure', 'action_required'].includes(conclusion)) return 'failure';
  if (['failure', 'error'].includes(state)) return 'failure';
  if (['success', 'neutral', 'skipped'].includes(conclusion) || state === 'success') return 'success';
  if (
    ['in_progress', 'queued', 'waiting', 'pending', 'requested'].includes(status) ||
    ['pending', 'expected', 'in_progress', 'queued'].includes(state)
  ) {
    return 'running';
  }
  return 'neutral';
}

export function githubCheckLabel(check) {
  const conclusion = String(check?.conclusion || '').toLowerCase();
  const state = String(check?.state || '').toLowerCase();
  const status = String(check?.status || '').toLowerCase();
  if (conclusion) return RUN_CONCLUSION_TEXT[conclusion] || conclusion;
  if (state) return RUN_CONCLUSION_TEXT[state] || (state === 'pending' ? '等待中' : state);
  if (status) return RUN_CONCLUSION_TEXT[status] || (status === 'in_progress' ? '运行中' : status);
  return '未知';
}

/** Normalize a GitHub HTTPS/SSH/shorthand repository reference to its canonical URL. */
export function githubUrlFromInput(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s#?]+?)\/?$/i.exec(raw);
  if (ssh) {
    const name = ssh[2].replace(/\.git$/i, '');
    return name ? `https://github.com/${ssh[1]}/${name}` : null;
  }
  if (/^https?:\/\/(?:www\.)?github\.com\//i.test(raw) || /^(?:www\.)?github\.com\//i.test(raw)) {
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
      const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
      if (parts.length >= 2 && parts[0] && parts[1]) {
        const name = parts[1].replace(/\.git$/i, '');
        if (name) return `https://github.com/${parts[0]}/${name}`;
      }
    } catch {
      // fall through
    }
    return null;
  }
  const shorthand = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(raw);
  return shorthand ? `https://github.com/${shorthand[1]}/${shorthand[2]}` : null;
}
