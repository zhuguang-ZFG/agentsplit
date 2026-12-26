export function normalizeProjectKeyClient(value, platform = '') {
  let text = String(value || '').trim();
  if (platform === 'win32') text = text.replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase();
  else text = text.replace(/\/+$/, '');
  return text;
}

export function paneDescriptorFromMeta(meta) {
  if (!meta || typeof meta !== 'object' || !meta.id) return null;
  const cwd = typeof meta.cwd === 'string' ? meta.cwd.trim() : '';
  if (!cwd) return null;
  // Live agentSession wins once it carries a pointer; before the extension
  // reports one, keep the restored resumeSession so snapshots do not erase it.
  const session =
    [meta.agentSession, meta.resumeSession].find(
      (candidate) => candidate && typeof candidate === 'object' && (candidate.path || candidate.id),
    ) || null;
  return {
    id: String(meta.id).slice(0, 64),
    title: typeof meta.title === 'string' ? meta.title.slice(0, 120) : '',
    cwd,
    adapterId: typeof meta.requestedAdapterId === 'string' && meta.requestedAdapterId ? meta.requestedAdapterId : 'shell',
    shellProfileId: typeof meta.shellProfileId === 'string' && meta.shellProfileId ? meta.shellProfileId : 'default',
    initialCommand: typeof meta.scriptCommand === 'string' && meta.scriptCommand ? meta.scriptCommand.slice(0, 2000) : null,
    resumeSession:
      session && (session.path || session.id)
        ? {
            agent: session.agent || meta.requestedAdapterId || null,
            path: session.path || null,
            id: session.id || null,
            source: session.source || null,
          }
        : null,
  };
}

export function collectPaneDescriptors(panes) {
  const list = panes instanceof Map ? Array.from(panes.values()) : Array.isArray(panes) ? panes : [];
  return list.map(paneDescriptorFromMeta).filter(Boolean);
}

export function isPathInsideProjectClient(childPath, projectPath, platform = '') {
  const rawChild = String(childPath || '').trim();
  const rawParent = String(projectPath || '').trim();
  let child = rawChild.replace(/[\\/]+$/, '');
  let parent = rawParent.replace(/[\\/]+$/, '');
  if (platform !== 'win32') {
    // Preserve the POSIX root instead of collapsing '/' to an empty string.
    if (!child && rawChild.startsWith('/')) child = '/';
    if (!parent && rawParent.startsWith('/')) parent = '/';
  }
  if (!child || !parent) return false;
  if (platform === 'win32') {
    const c = child.replace(/\//g, '\\').toLowerCase();
    const p = parent.replace(/\//g, '\\').toLowerCase();
    return c === p || c.startsWith(`${p}\\`);
  }
  return child === parent || (parent === '/' ? child.startsWith('/') : child.startsWith(`${parent}/`));
}

export function descriptorsInProject(descriptors, projectPath, platform = '') {
  return (Array.isArray(descriptors) ? descriptors : []).filter((item) =>
    isPathInsideProjectClient(item?.cwd, projectPath, platform),
  );
}

export function mapLayoutPaneIds(node, idMap) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'leaf') {
    const mapped = idMap instanceof Map ? idMap.get(node.paneId) : idMap?.[node.paneId];
    return mapped ? { type: 'leaf', paneId: mapped } : null;
  }
  if (node.type === 'split') {
    const a = mapLayoutPaneIds(node.a, idMap);
    const b = mapLayoutPaneIds(node.b, idMap);
    if (a && b) return { ...node, a, b };
    return a || b || null;
  }
  return null;
}

export function formatResourceBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatPaneResource(resource) {
  if (!resource || !resource.processCount) return '';
  const cpu = Number(resource.cpuPercent) || 0;
  const memory = formatResourceBytes(resource.memoryBytes);
  return `${cpu.toFixed(cpu >= 10 ? 0 : 1)}% · ${memory}`;
}
