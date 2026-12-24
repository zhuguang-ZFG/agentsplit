/** Parse `ps -o time=` CPU time text into seconds. Supports [[dd-]hh:]mm:ss. */
export function parseCpuTimeSeconds(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (match) {
    const days = Number(match[1] || 0);
    const hours = Number(match[2] || 0);
    const minutes = Number(match[3] || 0);
    const seconds = Number(match[4] || 0);
    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
  }
  const plain = Number(text);
  return Number.isFinite(plain) && plain >= 0 ? plain : null;
}

export function parsePosixUsage(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const cpuSeconds = parseCpuTimeSeconds(match[2]);
    const rssKb = Number(match[3]);
    if (!Number.isFinite(pid) || cpuSeconds == null || !Number.isFinite(rssKb)) continue;
    map.set(pid, { pid, cpuSeconds, memoryBytes: Math.max(0, rssKb) * 1024 });
  }
  return map;
}

export function normalizeUsageMap(raw) {
  const map = new Map();
  const items =
    raw instanceof Map
      ? Array.from(raw.values())
      : Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && raw.pid
          ? [raw]
          : [];
  for (const item of items) {
    const pid = Number(item?.pid);
    const cpuSeconds = Number(item?.cpuSeconds);
    const memoryBytes = Number(item?.workingSetBytes ?? item?.memoryBytes ?? 0);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    map.set(pid, {
      pid,
      cpuSeconds: Number.isFinite(cpuSeconds) && cpuSeconds >= 0 ? cpuSeconds : 0,
      memoryBytes: Number.isFinite(memoryBytes) && memoryBytes >= 0 ? memoryBytes : 0,
    });
  }
  return map;
}

export function createProcessChildrenIndex(snapshot) {
  const children = new Map();
  for (const proc of snapshot?.values?.() || []) {
    const pid = Number(proc?.pid);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const ppid = Number(proc.ppid);
    if (!Number.isFinite(ppid) || ppid <= 0) continue;
    let siblings = children.get(ppid);
    if (!siblings) {
      siblings = [];
      children.set(ppid, siblings);
    }
    siblings.push(pid);
  }
  return children;
}

export function paneTreePids(snapshot, rootPid, childrenIndex = null) {
  const pids = new Set();
  const root = Number(rootPid);
  if (!Number.isFinite(root) || root <= 0) return pids;
  const children = childrenIndex || createProcessChildrenIndex(snapshot);
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const pid = queue[index];
    if (pids.has(pid)) continue;
    pids.add(pid);
    for (const child of children.get(pid) || []) queue.push(child);
  }
  return pids;
}

/**
 * Aggregate CPU/memory usage for each pane's process tree. CPU percent is
 * normalized to one core (100% = one fully used logical core), matching how
 * Windows Task Manager reports per-process CPU for single-thread workloads.
 */
export function aggregatePaneResources({ panes, snapshot, usage, previous, now, cpuCount, children: providedChildren }) {
  const usageMap = normalizeUsageMap(usage);
  const prevMap = previous instanceof Map ? previous : new Map();
  const wallMs = now - (prevMap.__at || 0);
  const elapsedSec = wallMs > 0 ? wallMs / 1000 : 0;
  const result = {};
  const next = new Map();
  next.__at = now;
  const children = providedChildren || createProcessChildrenIndex(snapshot);
  for (const pane of panes || []) {
    if (!pane || !pane.id) continue;
    const pids = paneTreePids(snapshot, pane.pid, children);
    let memoryBytes = 0;
    let cpuSeconds = 0;
    let processCount = 0;
    let prevCpuSeconds = 0;
    let prevSeen = true;
    for (const pid of pids) {
      const current = usageMap.get(pid);
      if (!current) continue;
      processCount++;
      memoryBytes += current.memoryBytes;
      cpuSeconds += current.cpuSeconds;
      next.set(pid, current.cpuSeconds);
      const prev = prevMap.get(pid);
      if (Number.isFinite(prev)) prevCpuSeconds += prev;
      else prevSeen = false;
    }
    const deltaCpu = cpuSeconds - prevCpuSeconds;
    let cpuPercent = 0;
    if (elapsedSec > 0 && prevMap.__at && prevSeen && deltaCpu >= 0) {
      cpuPercent = (deltaCpu / elapsedSec) * 100;
    } else if (prevMap.__at && prevSeen && deltaCpu < 0) {
      // Process was replaced or counter reset; report 0 for this sample.
      cpuPercent = 0;
    }
    const cpuLimit = Math.max(100, (Number(cpuCount) || 1) * 100);
    cpuPercent = Math.max(0, Math.min(cpuLimit, Math.round(cpuPercent * 10) / 10));
    result[pane.id] = {
      pid: pane.pid || null,
      running: pane.running !== false,
      processCount,
      memoryBytes,
      cpuPercent: pane.running === false ? 0 : cpuPercent,
    };
  }
  return { panes: result, next };
}
