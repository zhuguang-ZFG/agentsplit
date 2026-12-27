import path from 'node:path';
import { identifyProcess, selectForegroundAgent, isShellExecutable } from './identity.js';

const STATUS_ORDER = { blocked: 0, working: 1, idle: 2, unknown: 3, exited: 4 };

/**
 * True when `childPath` is the project directory itself or anywhere below it.
 * Windows comparisons are case-insensitive; POSIX is case-sensitive.
 */
export function isPathInsideProject(childPath, projectPath, { platform = process.platform } = {}) {
  const child = String(childPath ?? '').trim().replace(/^["']|["']$/g, '');
  const parent = String(projectPath ?? '').trim().replace(/^["']|["']$/g, '');
  if (!child || !parent) return false;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  let resolvedChild;
  let resolvedParent;
  try {
    resolvedChild = pathImpl.resolve(child);
    resolvedParent = pathImpl.resolve(parent);
  } catch {
    return false;
  }
  if (platform === 'win32') {
    resolvedChild = resolvedChild.toLowerCase();
    resolvedParent = resolvedParent.toLowerCase();
  }
  const rel = pathImpl.relative(resolvedParent, resolvedChild);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith('..' + pathImpl.sep) && !pathImpl.isAbsolute(rel);
}

const TERMINAL_RULES = [
  [/windowsterminal|^wt(\.exe)?$/i, 'Windows Terminal'],
  [
    /^code(?: - insiders|-insiders)?(?: helper(?: \([^)]*\))?)?(?:\.exe)?$/i,
    'VS Code 终端',
    /(?:^|[\\/])visual studio code(?: - insiders)?\.app[\\/]/i,
  ],
  [
    /^clion(?:64)?(?:\.exe)?$/i,
    'CLion 终端',
    /(?:^|[\\/])clion(?:\.app|(?:[ -]?20\d{2}[^\\/]*))?[\\/]/i,
  ],
  [/^cursor(\.exe)?$/i, 'Cursor 终端'],
  [/wezterm/i, 'WezTerm'],
  [/alacritty/i, 'Alacritty'],
  [/tabby/i, 'Tabby'],
  [/mintty/i, 'Mintty'],
  [/openconsole|conhost/i, 'Windows 控制台'],
  [/^tmux(\.exe)?$/i, 'tmux'],
  [/gnome-terminal|kgx|konsole|xterm|kitty|foot/i, 'Linux 终端'],
  [/iterm|ghostty|terminal/i, 'macOS 终端'],
  [/agentsplit/i, 'AgentSplit'],
];

function baseName(name) {
  const parts = String(name || '').split(/[\\/]/);
  return parts[parts.length - 1] || String(name || '');
}

function executableFromCommandLine(commandLine) {
  const text = String(commandLine || '').trim();
  if (!text) return '';
  const quote = text[0] === '"' || text[0] === "'" ? text[0] : '';
  if (quote) {
    const end = text.indexOf(quote, 1);
    return end > 0 ? text.slice(1, end) : text.slice(1);
  }
  return text.split(/\s+/)[0] || '';
}

/**
 * Best-effort terminal family guess from a process's ancestor names and
 * command lines. Full command lines cover Linux JetBrains launchers running
 * as `java` and the macOS VS Code `Electron` main process.
 */
export function inferTerminalHint(parentChain = [], parentCommandLines = []) {
  // Rule priority wins over chain proximity, so OpenConsole.exe under
  // WindowsTerminal.exe is reported as Windows Terminal.
  const names = parentChain.map((raw) => baseName(raw));
  const executables = parentCommandLines.map(executableFromCommandLine);
  for (const [pattern, label, pathPattern] of TERMINAL_RULES) {
    if (names.some((name) => pattern.test(name))) return label;
    if (pathPattern && executables.some((value) => pathPattern.test(value))) return label;
  }
  return '';
}

function publicAgent(adapter) {
  return {
    id: adapter.id,
    name: adapter.name,
    glyph: adapter.glyph,
    color: adapter.color,
    hasManifest: Boolean(adapter.manifestDef),
  };
}

function collectDescendants(children, rootPid) {
  const result = new Set();
  const queue = [...(children.get(rootPid) || [])];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const pid = queue[cursor];
    if (result.has(pid)) continue;
    result.add(pid);
    for (const child of children.get(pid) || []) queue.push(child);
  }
  return result;
}

/**
 * Discover agents running inside `projectPath`, both in AgentSplit panes and
 * in external terminals (Windows Terminal, VS Code, plain shells, ...).
 *
 * Pure function: pass a process snapshot whose records may carry `cwd`
 * (resolved by ProcessSampler.resolveCwds). In-app panes are matched by PTY
 * root PID first; remaining matching processes are reported as external.
 */
export function discoverProjectSessions({
  snapshot,
  catalog,
  panes = [],
  projectPath,
  platform = process.platform,
  cwdOverrides = null,
  excludePids = null,
}) {
  const procs = snapshot instanceof Map ? snapshot : new Map((snapshot || []).map((p) => [p.pid, p]));
  const index = catalog?.index || catalog;
  const byId = catalog?.byId || index?.byId;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const result = {
    projectPath: pathApi.resolve(projectPath || ''),
    sessions: [],
    counts: { pane: 0, external: 0 },
  };
  if (!index || !byId) return result;

  const cwdOf = (proc) => {
    if (!proc) return '';
    if (cwdOverrides && cwdOverrides.has(proc.pid)) return cwdOverrides.get(proc.pid) || proc.cwd || '';
    return proc.cwd || '';
  };

  const children = new Map();
  for (const proc of procs.values()) {
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc.pid);
  }

  // Every PID that belongs to one of our own panes is handled as a pane
  // session, never as an external one.
  const allPanePids = new Set();
  const runningPanes = (panes || []).filter((pane) => pane && pane.running !== false);
  for (const pane of runningPanes) {
    if (!pane.rootPid) continue;
    allPanePids.add(pane.rootPid);
    for (const pid of collectDescendants(children, pane.rootPid)) allPanePids.add(pid);
  }

  const sessions = [];

  for (const pane of runningPanes) {
    const match = pane.rootPid ? selectForegroundAgent(procs, pane.rootPid, index) : null;
    const agentId = match?.agentId || pane.agentId || null;
    if (!agentId) continue;
    const adapter = byId.get(agentId);
    if (!adapter) continue;
    const matchedProc = match ? procs.get(match.pid) : null;
    const cwd = cwdOf(matchedProc) || pane.cwd || '';
    if (!isPathInsideProject(cwd, projectPath, { platform })) continue;
    sessions.push({
      source: 'pane',
      paneId: pane.id,
      title: pane.title || '',
      agent: publicAgent(adapter),
      status: pane.status || 'unknown',
      statusRule: pane.statusRule || null,
      statusSource: pane.statusSource || null,
      identitySource: match?.via || null,
      identityMatched: match?.matched || null,
      cwd,
      pid: match?.pid ?? pane.rootPid ?? null,
      commandLine: match?.commandLine || matchedProc?.commandLine || '',
      location: { kind: 'pane', paneId: pane.id, label: `本应用 · 窗格 ${pane.id}` },
    });
  }

  // External candidates: known agent executables/package paths outside panes.
  const candidates = [];
  for (const proc of procs.values()) {
    if (!proc || !proc.pid) continue;
    if (proc.pid === process.pid) continue;
    if (allPanePids.has(proc.pid)) continue;
    if (excludePids && excludePids.has(proc.pid)) continue;
    if (isShellExecutable(proc.name || '')) continue;
    const match = identifyProcess(proc, index);
    if (!match) continue;
    candidates.push({ proc, match, cwd: cwdOf(proc) });
  }

  const projectCandidates = candidates.filter(
    (candidate) => candidate.cwd && isPathInsideProject(candidate.cwd, projectPath, { platform }),
  );
  const candidateByPid = new Map(projectCandidates.map((c) => [c.proc.pid, c]));
  const hasSameAgentAncestor = (candidate) => {
    let currentPid = candidate.proc.ppid;
    for (let depth = 0; depth < 24 && currentPid; depth++) {
      const ancestor = candidateByPid.get(currentPid);
      if (ancestor && ancestor.match.agentId === candidate.match.agentId) return true;
      const parent = procs.get(currentPid);
      if (!parent || parent.ppid === currentPid) break;
      currentPid = parent.ppid;
    }
    return false;
  };

  for (const candidate of projectCandidates) {
    const { proc, match, cwd } = candidate;
    if (hasSameAgentAncestor(candidate)) continue;
    const adapter = byId.get(match.agentId);
    if (!adapter) continue;

    const parentChain = [];
    const parentCommandLines = [];
    const parentProcesses = [];
    let parent = procs.get(proc.ppid);
    for (let depth = 0; depth < 12 && parent; depth++) {
      const parentName = baseName(parent.name || parent.commandLine || '');
      parentChain.push(parentName);
      parentCommandLines.push(parent.commandLine || parent.name || '');
      parentProcesses.push({ pid: parent.pid, name: parentName });
      if (parent.ppid === parent.pid) break;
      parent = procs.get(parent.ppid);
    }
    const terminalHint = inferTerminalHint(parentChain, parentCommandLines);
    sessions.push({
      source: 'external',
      pid: proc.pid,
      ppid: proc.ppid,
      agent: publicAgent(adapter),
      identitySource: match.via || null,
      identityMatched: match.matched || null,
      cwd,
      commandLine: proc.commandLine || '',
      parentChain,
      parentProcesses,
      terminalHint,
      startedAt: Number(proc.createdAt || 0),
      location: {
        kind: 'external',
        pid: proc.pid,
        label: terminalHint ? `外部 · ${terminalHint}` : '外部终端',
      },
    });
  }

  sessions.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'pane' ? -1 : 1;
    if (a.source === 'pane') {
      const sa = STATUS_ORDER[a.status] ?? 5;
      const sb = STATUS_ORDER[b.status] ?? 5;
      if (sa !== sb) return sa - sb;
      return String(a.paneId).localeCompare(String(b.paneId), undefined, { numeric: true });
    }
    const nameCmp = a.agent.name.localeCompare(b.agent.name);
    if (nameCmp !== 0) return nameCmp;
    const cwdCmp = String(a.cwd).localeCompare(String(b.cwd));
    if (cwdCmp !== 0) return cwdCmp;
    return Number(a.pid || 0) - Number(b.pid || 0);
  });

  result.sessions = sessions;
  result.counts.pane = sessions.filter((s) => s.source === 'pane').length;
  result.counts.external = sessions.filter((s) => s.source === 'external').length;
  return result;
}
