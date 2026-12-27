export function normalizeProjectKeyClient(value, platform = '') {
  let text = String(value || '').trim();
  if (platform === 'win32') text = text.replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase();
  else text = text.replace(/\/+$/, '');
  return text;
}

function remoteDescriptor(remote) {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return null;
  if (remote.kind === 'ssh') {
    if (typeof remote.host !== 'string' || !remote.host) return null;
    const descriptor = {
      kind: 'ssh',
      host: remote.host.slice(0, 256),
      user: typeof remote.user === 'string' ? remote.user.slice(0, 64) : '',
      port: Number.isInteger(remote.port) ? remote.port : null,
      identityFile: typeof remote.identityFile === 'string' ? remote.identityFile.slice(0, 1024) : '',
    };
    if (typeof remote.cwd === 'string' && remote.cwd) descriptor.cwd = remote.cwd.slice(0, 1024);
    const forwards = Array.isArray(remote.forwards)
      ? remote.forwards
          .filter((rule) => rule && typeof rule === 'object' && !Array.isArray(rule))
          .slice(0, 12)
          .map((rule) => {
            const entry = {
              type: typeof rule.type === 'string' ? rule.type.slice(0, 16) : 'local',
              bind: typeof rule.bind === 'string' ? rule.bind.slice(0, 64) : '127.0.0.1',
              port: Number(rule.port),
            };
            if (entry.type !== 'dynamic') {
              entry.host = typeof rule.host === 'string' ? rule.host.slice(0, 253) : '';
              entry.targetPort = Number(rule.targetPort);
            }
            return entry;
          })
      : [];
    if (forwards.length) descriptor.forwards = forwards;
    return descriptor;
  }
  if (remote.kind === 'docker') {
    if (typeof remote.container !== 'string' || !remote.container) return null;
    return {
      kind: 'docker',
      container: remote.container.slice(0, 128),
      shell: typeof remote.shell === 'string' ? remote.shell.slice(0, 64) : '',
      user: typeof remote.user === 'string' ? remote.user.slice(0, 64) : '',
      workdir: typeof remote.workdir === 'string' ? remote.workdir.slice(0, 256) : '',
    };
  }
  return null;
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
  const remote = remoteDescriptor(meta.remote);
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
    ...(remote ? { remote } : {}),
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
