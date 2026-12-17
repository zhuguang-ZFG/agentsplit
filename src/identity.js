import { executableKey } from './catalog.js';

const SHELLS = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'ash', 'busybox',
  'pwsh', 'powershell', 'cmd', 'wsl', 'nu', 'elvish', 'xonsh',
]);

const SIMPLE_WRAPPERS = new Set(['env', 'nohup', 'time', 'exec', 'command', 'sudo', 'doas', 'stdbuf', 'nice', 'ionice']);

const RUNTIME_WRAPPERS = new Set([
  'node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node',
  'python', 'python3', 'python2', 'py', 'uv', 'uvx', 'pipx',
  'npx', 'bunx', 'pnpm', 'npm', 'yarn', 'corepack',
]);

const MAX_DEPTH = 4;

/** True when a process name belongs to a known shell/interpreter wrapper. */
export function isShellExecutable(name) {
  return SHELLS.has(executableKey(name || ''));
}

/** Split a command line into argv-ish tokens, honouring single/double quotes. */
export function tokenizeCommandLine(commandLine) {
  const text = String(commandLine || '');
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken || current) tokens.push(current);
  return tokens;
}

function stripPathAndExtension(value) {
  return executableKey(value);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeForMatch(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
}

/** Match a package hint against a normalized (forward-slash, lowercase) command line. */
export function commandLineMatchesHint(normalizedCommandLine, hint) {
  const haystack = normalizeForMatch(normalizedCommandLine);
  let needle = normalizeForMatch(hint).replace(/\/+$/, '');
  if (!needle) return false;
  const before = "[\\s/\"'=;:(,]";
  const after = "[\\s/\"'=;:),.@]";
  const rx = new RegExp(`(?:^|${before})${escapeRegExp(needle)}(?=$|${after})`);
  return rx.test(haystack);
}

function matchByExecutable(token, index, seen) {
  const key = stripPathAndExtension(token);
  if (!key || seen.has(key)) return null;
  const agentId = index.byExecutable.get(key);
  return agentId ? { agentId, via: 'executable', matched: key } : null;
}

function matchByPackageHint(normalized, index) {
  for (const { hint, agentId } of index.hints) {
    if (commandLineMatchesHint(normalized, hint)) {
      return { agentId, via: 'package', matched: hint };
    }
  }
  return null;
}

/**
 * Identify an agent from an argv array (process tree) or a raw command line.
 * Looks through runtime wrappers (node/bun/python/npx/...), env assignments and
 * shell `-c` / PowerShell `-Command` wrappers.
 */
export function identifyArgv(input, index, depth = 0, seen = new Set()) {
  if (!index || depth > MAX_DEPTH) return null;
  let tokens = Array.isArray(input) ? input.map(String) : tokenizeCommandLine(input);
  if (!tokens.length) return null;

  // Drop leading environment assignments and simple wrappers.
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      i++;
      continue;
    }
    const key = stripPathAndExtension(raw);
    if (SIMPLE_WRAPPERS.has(key)) {
      i++;
      // Skip common wrapper flags that take a value.
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const flag = tokens[i];
        i++;
        if ((flag === '-u' || flag === '-g' || flag === '-n' || flag === '-o' || flag === '-e') && i < tokens.length) i++;
      }
      continue;
    }
    break;
  }
  tokens = tokens.slice(i);
  // PowerShell call operator: & "C:\path\agent.cmd" ...
  while (tokens.length && (tokens[0] === '&' || tokens[0] === '.')) tokens.shift();
  if (!tokens.length) return null;

  const first = tokens[0];
  const firstKey = stripPathAndExtension(first);

  if (SHELLS.has(firstKey)) {
    let cmdIndex = -1;
    for (let k = 1; k < tokens.length; k++) {
      const lower = tokens[k].toLowerCase();
      if (['-c', '-lc', '-ic', '-lic', '/c', '-command', '-cmd'].includes(lower)) {
        cmdIndex = k + 1;
        break;
      }
      if (/^-[a-z]*c[a-z]*$/i.test(tokens[k])) {
        cmdIndex = k + 1;
        break;
      }
    }
    if (cmdIndex > 0 && cmdIndex < tokens.length) {
      const inner = tokens.slice(cmdIndex).join(' ');
      return identifyArgv(inner, index, depth + 1, seen);
    }
    if (cmdIndex > 0) return null;
    return null;
  }

  if (RUNTIME_WRAPPERS.has(firstKey)) {
    // The script/package spec is the first non-flag argument: `node /path/to/claude`,
    // `python -m aider`, `npx -y @anthropic-ai/claude-code`.
    const rest = tokens.slice(1).filter((t) => !t.startsWith('-'));
    if (rest.length) {
      const arg = rest[0].replace(/@(latest|next|[0-9][\w.+-]*)$/i, '');
      const key = stripPathAndExtension(arg);
      if (key && index.byExecutable.has(key)) {
        return { agentId: index.byExecutable.get(key), via: 'wrapper', matched: key };
      }
    }
    const hintMatch = matchByPackageHint(tokens.join(' '), index);
    if (hintMatch) return hintMatch;
    return null;
  }

  // Direct executable match (claude, codex, /usr/local/bin/cursor-agent, ...).
  const direct = matchByExecutable(first, index, seen);
  if (direct) return direct;

  // Fall back to package/path hints anywhere in the command line.
  return matchByPackageHint(tokens.join(' '), index);
}

/**
 * Identify a single process snapshot record.
 */
export function identifyProcess(proc, index) {
  if (!proc) return null;
  const commandLine = proc.commandLine || proc.command_line || proc.cmd || proc.name || '';
  const result = identifyArgv(commandLine, index);
  if (result) return result;
  // Process name may be more reliable than a missing/odd command line.
  if (proc.name) {
    const key = stripPathAndExtension(proc.name);
    const agentId = index.byExecutable.get(key);
    if (agentId) return { agentId, via: 'executable', matched: key };
  }
  return null;
}

/**
 * Find the agent running in the foreground of a pane.
 *
 * `processes` is a Map or array of snapshot records: { pid, ppid, name,
 * commandLine, createdAt }. The pane's root process is the shell PTY; it is
 * never itself classified (agent launchers keep `-Command <agent>` in the
 * shell's command line, which would otherwise look stale after the agent
 * exits). Among matching descendants the shallowest wins; ties go to the most
 * recently created process.
 */
export function selectForegroundAgent(processes, rootPid, index) {
  const byPid = processes instanceof Map ? processes : new Map((processes || []).map((p) => [p.pid, p]));
  if (!byPid.size || !rootPid) return null;
  const children = new Map();
  for (const proc of byPid.values()) {
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc);
  }
  const queue = [];
  for (const child of children.get(rootPid) || []) queue.push({ proc: child, depth: 1 });
  const candidates = [];
  const visited = new Set();
  while (queue.length) {
    const { proc, depth } = queue.shift();
    if (visited.has(proc.pid)) continue;
    visited.add(proc.pid);
    const match = identifyProcess(proc, index);
    if (match) {
      candidates.push({
        agentId: match.agentId,
        via: match.via,
        matched: match.matched,
        depth,
        pid: proc.pid,
        ppid: proc.ppid,
        name: proc.name || '',
        commandLine: proc.commandLine || '',
        createdAt: Number(proc.createdAt || 0),
      });
    }
    for (const child of children.get(proc.pid) || []) {
      queue.push({ proc: child, depth: depth + 1 });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return b.pid - a.pid;
  });
  return candidates[0];
}

/**
 * Lower-confidence fallback when no process evidence exists: OS window title,
 * then visible screen text.
 */
export function detectAgentFromSignals({ title = '', screen = '', catalog }) {
  if (!catalog) return null;
  const titleText = String(title || '').trim();
  if (titleText) {
    for (const adapter of catalog.adapters) {
      for (const rx of adapter.titleRegexes || []) {
        if (rx.test(titleText)) {
          return { agentId: adapter.id, source: 'title', matched: rx.source };
        }
      }
    }
  }
  const tail = String(screen || '').slice(-8000);
  if (tail) {
    for (const adapter of catalog.adapters) {
      for (const rx of adapter.outputRegexes || []) {
        if (rx.test(tail)) {
          return { agentId: adapter.id, source: 'screen', matched: rx.source };
        }
      }
    }
  }
  return null;
}
