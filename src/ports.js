import { execFile } from 'node:child_process';
import path from 'node:path';

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function defaultRun(command, args, { timeout = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = String(stdout || '');
          err.stderr = String(stderr || '');
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

function parseHostPort(addressText) {
  const text = String(addressText || '').trim().replace(/\(LISTEN\)$/i, '').trim();
  const index = text.lastIndexOf(':');
  if (index <= 0) return null;
  let host = text.slice(0, index).trim();
  const port = Number(text.slice(index + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return { host, port };
}

export function parseNetstatOutput(stdout) {
  const entries = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    // The state column is localized (e.g. "ABHÖREN"); listening sockets are the ones with remote port 0.
    const match = /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0|\[::\]|\*):0\s+(\S+)\s+(\d+)\s*$/i.exec(rawLine);
    if (!match) continue;
    if (/^(?:ESTABLISHED|TIME_WAIT|CLOSE_WAIT|SYN_SENT|SYN_RECEIVED|FIN_WAIT_[12]|LAST_ACK|CLOSING|CLOSED)$/i.test(match[2])) continue;
    const parsed = parseHostPort(match[1]);
    if (!parsed) continue;
    entries.push({ ...parsed, pid: Number(match[3]) || 0, address: match[1] });
  }
  return entries;
}

export function parseLsofOutput(stdout) {
  const entries = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^COMMAND\s+/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 9) continue;
    const pid = Number(parts[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const last = parts[parts.length - 1];
    const nameField = last === '(LISTEN)' ? parts[parts.length - 2] : last;
    const parsed = parseHostPort(nameField);
    if (!parsed) continue;
    entries.push({ ...parsed, pid, address: nameField });
  }
  return entries;
}

function defaultPortHost(host) {
  const value = String(host || '').trim();
  if (!value || value === '*' || value === '0.0.0.0' || value === '::') return '127.0.0.1';
  return value;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isPathWithinProject(parent, child, platform) {
  if (!parent || !child) return false;
  const caseInsensitive = platform === 'win32';
  const normalize = (value) => {
    let text = path.resolve(value).replace(/\\/g, '/');
    while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
    return caseInsensitive ? text.toLowerCase() : text;
  };
  const root = normalize(parent);
  const target = normalize(child);
  if (root === '/') return target.startsWith('/');
  return target === root || target.startsWith(`${root}/`);
}

/**
 * List TCP listening ports owned by a pane's process tree (or other panes).
 * Returns `available: false` with a message when the OS command is unavailable.
 */
export async function listListeningPorts({
  manager = null,
  paneId = '',
  projectPath = '',
  platform = process.platform,
  run = defaultRun,
  excludePorts = [],
} = {}) {
  const cleanPaneId = String(paneId || '').trim();
  let targetPane = null;
  if (cleanPaneId) {
    targetPane = manager?.getMeta?.(cleanPaneId) || null;
    if (!targetPane) throw httpError(404, `窗格不存在：${cleanPaneId}`, 'PANE_NOT_FOUND');
  }
  const snapshot = manager?.sampler?.snapshot instanceof Map ? manager.sampler.snapshot : new Map();
  const children = new Map();
  for (const proc of snapshot.values()) {
    if (!proc || !Number.isInteger(proc.pid)) continue;
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc.pid);
  }
  const treeFor = (rootPid) => {
    const set = new Set();
    if (!Number.isInteger(rootPid) || rootPid <= 0) return set;
    const queue = [rootPid];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const pid = queue[cursor];
      if (set.has(pid)) continue;
      set.add(pid);
      for (const child of children.get(pid) || []) queue.push(child);
    }
    return set;
  };
  const panes = typeof manager?.listPanes === 'function' ? manager.listPanes() : [];
  const paneTrees = new Map();
  for (const pane of panes) paneTrees.set(pane.id, treeFor(pane.pid));
  const targetPids = cleanPaneId ? paneTrees.get(cleanPaneId) || treeFor(targetPane.pid) : null;

  let parsed;
  try {
    if (platform === 'win32') {
      const res = await run('netstat', ['-ano']);
      parsed = parseNetstatOutput(res.stdout);
    } else {
      const res = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']);
      parsed = parseLsofOutput(res.stdout);
    }
  } catch (err) {
    const missing = err?.code === 'ENOENT';
    return {
      ports: [],
      available: false,
      error: missing
        ? platform === 'win32'
          ? '未找到 netstat 命令'
          : '未找到 lsof 命令，无法检测监听端口'
        : String(err?.stderr || err?.message || '端口检测失败').trim().slice(0, 300),
      scannedAt: Date.now(),
      platform,
    };
  }

  const excluded = new Set((Array.isArray(excludePorts) ? excludePorts : []).map((port) => Number(port)).filter(Boolean));
  const normalizedProject = projectPath ? path.resolve(String(projectPath)) : '';
  const byPort = new Map();
  for (const entry of parsed) {
    if (!entry || !entry.port || excluded.has(entry.port)) continue;
    if (cleanPaneId) {
      if (!targetPids || !targetPids.has(entry.pid)) continue;
    } else {
      const inAnyPane = [...paneTrees.values()].some((set) => set.has(entry.pid));
      const procCwd = snapshot.get(entry.pid)?.cwd || '';
      const inProject = Boolean(normalizedProject && procCwd && isPathWithinProject(normalizedProject, procCwd, platform));
      if (normalizedProject) {
        if (!inProject) continue;
      } else if (!inAnyPane) {
        continue;
      }
    }
    let ownerPaneId = cleanPaneId || null;
    if (!ownerPaneId) {
      for (const [id, set] of paneTrees) {
        if (set.has(entry.pid)) {
          ownerPaneId = id;
          break;
        }
      }
    }
    const host = defaultPortHost(entry.host);
    const urlHost = host.includes(':') ? `[${host}]` : host;
    const candidate = {
      port: entry.port,
      host,
      address: entry.address,
      pid: entry.pid,
      processName: snapshot.get(entry.pid)?.name || '',
      paneId: ownerPaneId,
      url: `http://${urlHost}:${entry.port}`,
    };
    const existing = byPort.get(entry.port);
    if (!existing || (isLoopbackHost(host) && !isLoopbackHost(existing.host))) {
      byPort.set(entry.port, candidate);
    }
  }
  const ports = [...byPort.values()].sort((a, b) => a.port - b.port);
  return { ports, available: true, error: null, scannedAt: Date.now(), platform };
}
