import { createProtocolError } from './protocol.js';
import { assertRemoteExecutable } from './remote-command.js';
import { getRemoteHealth, isRemoteHealthFresh, setRemoteHealth } from './remote-node-runtime.js';
import { runRemote } from './remote-ssh.js';
import { emitProactiveEvent } from './proactive-events.js';

const PROBE_TOOLS = [
  'node', 'npm', 'python3', 'pip3', 'git', 'cmake', 'make', 'gcc', 'g++', 'clang',
  'dotnet', 'java', 'go', 'rustc', 'cargo', 'kicad-cli', 'tar', 'rsync', 'curl', 'bash',
];
const PROBE_SCRIPT = `
printf 'hostname=%s\\n' "$(hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown)"
printf 'kernel=%s\\n' "$(uname -sr 2>/dev/null)"
printf 'cpus=%s\\n' "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"
printf 'load=%s\\n' "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
printf 'disk=%s\\n' "$(df -Pk / 2>/dev/null | awk 'NR==2 {print $4, $2}')"
for c in ${PROBE_TOOLS.join(' ')}; do p=$(command -v "$c" 2>/dev/null) && printf 'cap.%s=%s\\n' "$c" "$p"; done
true
`;

function parseProbeOutput(stdout) {
  const fields = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    fields[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  const load = fields.load ? fields.load.split(/\s+/).map(Number).filter(Number.isFinite) : [];
  const disk = fields.disk ? fields.disk.split(/\s+/).map(Number).filter(Number.isFinite) : [];
  const diskFreeKb = disk[0] || 0;
  const diskTotalKb = disk[1] || 0;
  const capabilities = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key.startsWith('cap.') && value) capabilities[key.slice(4)] = value.slice(0, 240);
  }
  return {
    hostname: fields.hostname || '',
    capabilities,
    kernel: fields.kernel || '',
    cpus: Number(fields.cpus) || null,
    load1: load.length > 0 ? load[0] : null,
    load5: load.length > 1 ? load[1] : null,
    load15: load.length > 2 ? load[2] : null,
    diskFreeBytes: diskFreeKb > 0 ? diskFreeKb * 1024 : null,
    diskTotalBytes: diskTotalKb > 0 ? diskTotalKb * 1024 : null,
    diskFreePct: diskTotalKb > 0 ? Math.round((diskFreeKb / diskTotalKb) * 1000) / 10 : null,
  };
}

/** Probe one SSH/Docker workspace, cache the result, and return its health. */
export async function probeRemoteWorkspace(workspace, { env, timeout = 8000, force = true, record = true } = {}) {
  if (!workspace?.id || !workspace?.remote) {
    throw createProtocolError('INVALID_ARGUMENTS', '缺少远程工作区', 400);
  }
  if (!force) {
    const cached = getRemoteHealth(workspace.id);
    if (isRemoteHealthFresh(cached)) return { ...cached, cached: true };
  }
  assertRemoteExecutable(workspace);
  const started = Date.now();
  const result = await runRemote(workspace.remote, PROBE_SCRIPT, { env, timeout, maxBuffer: 64 * 1024 });
  const latencyMs = Date.now() - started;
  if (result.ok) {
    const health = {
      status: 'healthy',
      latencyMs,
      ...parseProbeOutput(result.stdout),
    };
    return record ? setRemoteHealth(workspace.id, health) : { ...health, checkedAt: Date.now(), stale: false };
  }
  const health = {
    status: 'unhealthy',
    latencyMs,
    error: String(result.stderr || result.message || 'probe failed').trim().slice(0, 240),
    failureKind: result.failureKind || 'ssh',
  };
  if (record) {
    void emitProactiveEvent({
      type: 'remote.node.unhealthy',
      id: `node:${workspace.id}:${Math.floor(Date.now() / 300000)}`,
      workspaceId: workspace.id,
      role: workspace.role || '',
      status: 'unhealthy',
      command: '',
      payload: { name: workspace.name, error: health.error, failureKind: health.failureKind, latencyMs },
    });
  }
  return record ? setRemoteHealth(workspace.id, health) : { ...health, checkedAt: Date.now(), stale: false };
}

/** Probe a list with a small worker pool so fleet refresh stays bounded. */
export async function probeRemoteWorkspaces(workspaces, { env, timeout = 8000, force = true, record = true, concurrency = 6 } = {}) {
  const list = Array.isArray(workspaces) ? workspaces.filter((ws) => ws?.remote?.kind === 'ssh' || ws?.remote?.kind === 'docker') : [];
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, list.length || 1)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      const workspace = list[index];
      let health;
      try {
        health = await probeRemoteWorkspace(workspace, { env, timeout, force, record });
      } catch (error) {
        health = {
          status: 'unhealthy',
          latencyMs: null,
          error: String(error?.message || error).slice(0, 240),
          failureKind: error?.code || 'probe',
          ...(record ? setRemoteHealth(workspace.id, { status: 'unhealthy', error: error?.message || String(error), failureKind: error?.code || 'probe' }) : {}),
        };
      }
      results[index] = { workspaceId: workspace.id, name: workspace.name, ...(workspace.role ? { role: workspace.role } : {}), health };
    }
  });
  await Promise.all(workers);
  return results;
}
