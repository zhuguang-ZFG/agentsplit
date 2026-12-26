import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** True when an executable/script path is the OMP CLI itself (not merely a path containing "omp"). */
export function isOmpEntryPath(value) {
  const normalized = String(value || '').replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/@oh-my-pi/')) return true;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).replace(/\.(?:exe|cmd|bat|ps1|js|mjs|cjs|ts)$/, '');
  return base === 'omp' || base === 'oh-my-pi';
}

/**
 * AgentSplit-owned state extension for Pi / Oh My Pi.
 *
 * Loaded via `--extension <path>` when the app launches Pi/OMP from its
 * launcher. It reports state over the local herdr-compatible channel in
 * `full` mode, or emits herdr:blocked events for an already installed herdr
 * extension in `bridge` mode (so Pi permission prompts become blocked too).
 */
export default function agentsplitStateExtension(pi) {
  const env = process.env;
  if (!pi || env.HERDR_ENV !== '1' || !env.HERDR_SOCKET_PATH || !env.HERDR_PANE_ID) return;
  const paneId = env.HERDR_PANE_ID;
  let selfPath = '';
  try {
    selfPath = fileURLToPath(import.meta.url).replace(/\\/g, '/').toLowerCase();
  } catch {
    // import.meta.url unavailable
  }
  const detectAgent = () => {
    if (env.AGENTSPLIT_AGENT_ID === 'omp' || env.AGENTSPLIT_AGENT_ID === 'pi') return env.AGENTSPLIT_AGENT_ID;
    if (selfPath.includes('/.omp/')) return 'omp';
    if (selfPath.includes('/.pi/')) return 'pi';
    if (isOmpEntryPath(process.execPath)) return 'omp';
    if ((process.argv || []).slice(0, 2).some(isOmpEntryPath)) return 'omp';
    return 'pi';
  };
  const agent = detectAgent();
  // Nested OMP sessions inherit OMPCODE=1 from their parent; they must not
  // overwrite the root pane's state/session with a short-lived child session.
  if (agent === 'omp' && env.OMPCODE === '1') return;
  const detectConfigDir = () => {
    const home = env.USERPROFILE || env.HOME || '';
    const profile = agent === 'omp' ? String(env.OMP_PROFILE || '').trim() : '';
    if (profile && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) {
      return path.join(home, '.omp', 'profiles', profile, 'agent');
    }
    const override = env.PI_CODING_AGENT_DIR;
    if (override) {
      const expanded = String(override).replace(/^~(?=$|[\\/])/, home);
      return path.resolve(expanded);
    }
    return path.join(home, agent === 'omp' ? '.omp' : '.pi', 'agent');
  };
  const herdrExtensionActive = () => {
    const dir = detectConfigDir();
    const extDir = path.join(dir, 'extensions');
    if (agent === 'omp') {
      const readConfig = (file) => {
        try {
          return fs.readFileSync(file, 'utf8');
        } catch {
          return '';
        }
      };
      const globalConfig = readConfig(path.join(dir, 'config.yml'));
      const projectConfig = readConfig(path.join(process.cwd(), '.omp', 'config.yml'));
      const configured =
        fs.existsSync(path.join(extDir, 'herdr-omp-agent-state.ts')) ||
        `${globalConfig}\n${projectConfig}`.includes('herdr-omp-agent-state');
      if (!configured) return false;
      const disabledText = `${globalConfig}\n${projectConfig}`
        .split(/\r?\n/)
        .filter((line) => /herdr-omp-agent-state/i.test(line) && /disabledExtensions|^\s*-\s*/.test(line))
        .join('\n');
      return !disabledText;
    }
    return fs.existsSync(path.join(extDir, 'herdr-agent-state.ts'));
  };
  const mode =
    env.AGENTSPLIT_STATE_MODE === 'bridge' || env.AGENTSPLIT_STATE_MODE === 'full'
      ? env.AGENTSPLIT_STATE_MODE
      : herdrExtensionActive()
        ? 'bridge'
        : 'full';
  const source = mode === 'bridge' ? `agentsplit:${agent}:bridge` : `agentsplit:${agent}`;
  const socketPath =
    process.platform === 'win32' ? `\\\\.\\pipe\\${env.HERDR_SOCKET_PATH}` : env.HERDR_SOCKET_PATH;

  const on = (name, handler) => {
    try {
      pi.on?.(name, handler);
    } catch {
      // older runtime without this event
    }
  };
  const onEvent = (name, handler) => {
    try {
      pi.events?.on?.(name, handler);
    } catch {
      // event bus unavailable
    }
  };
  const numEnv = (name, fallback) => {
    const value = Number.parseInt(env[name] || '', 10);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };

  // ------------------------------------------------------------ bridge mode
  if (mode === 'bridge') {
    const blocked = new Map();
    let lastLabel = '';
    const update = (key, label) => {
      const before = blocked.size;
      if (label == null) blocked.delete(key);
      else {
        blocked.set(key, label);
        lastLabel = label;
      }
      if (before === 0 && blocked.size > 0) {
        try {
          pi.events?.emit?.('herdr:blocked', { active: true, label: lastLabel || 'waiting for user input' });
        } catch {
          // ignore
        }
      } else if (before > 0 && blocked.size === 0) {
        try {
          pi.events?.emit?.('herdr:blocked', { active: false });
        } catch {
          // ignore
        }
      }
    };
    const permissionLabel = (raw) => {
      if (typeof raw?.value === 'string' && raw.value) {
        return `${raw.surface || 'permission'}: ${raw.value}`;
      }
      return `${raw?.surface || 'permission'} approval`;
    };
    on('ui_prompt_start', (event) => update('ui', event?.title || event?.kind || 'waiting for user input'));
    on('ui_prompt_end', () => update('ui', null));
    onEvent('permissions:ui_prompt', (raw) => update(`perm:${raw?.requestId || 'prompt'}`, permissionLabel(raw)));
    onEvent('permissions:decision', (raw) => update(`perm:${raw?.requestId || 'prompt'}`, null));
    return;
  }

  // -------------------------------------------------------------- full mode
  let requestQueue = Promise.resolve();
  let reportSeq = Date.now() * 1000;
  const nextSeq = () => {
    reportSeq += 1;
    return reportSeq;
  };

  const attempt = (request, timeoutMs) =>
    new Promise((resolve) => {
      let done = false;
      let timer;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        resolve(ok);
      };
      const socket = net.createConnection(socketPath);
      socket.on('error', () => finish(false));
      socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
      socket.on('data', () => finish(true));
      socket.on('end', () => finish(false));
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
    });

  const sendRequest = (request) => {
    const run = async () => {
      if (await attempt(request, 500)) return;
      await attempt(request, 1500);
    };
    requestQueue = requestQueue.then(run, run);
    return requestQueue;
  };

  let sessionPath;
  let sessionId;
  const updateSession = (ctx) => {
    try {
      const file = ctx?.sessionManager?.getSessionFile?.();
      sessionPath =
        typeof file === 'string' && (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) ? file : undefined;
    } catch {
      sessionPath = undefined;
    }
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      sessionId = typeof id === 'string' && id.length > 0 ? id : undefined;
    } catch {
      sessionId = undefined;
    }
  };
  const sessionRef = () => {
    const ref = {};
    if (sessionPath) ref.agent_session_path = sessionPath;
    if (sessionId) ref.agent_session_id = sessionId;
    return ref;
  };
  const reportSession = (startSource) => {
    const ref = sessionRef();
    if (!ref.agent_session_path && !ref.agent_session_id) return Promise.resolve();
    return sendRequest({
      id: `${source}:session:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      method: 'pane.report_agent_session',
      params: {
        pane_id: paneId,
        source,
        agent,
        seq: nextSeq(),
        session_start_source: startSource,
        ...ref,
      },
    });
  };

  let agentActive = false;
  let retryHoldActive = false;
  let failureBlocked = false;
  let failureMessage;
  let blockedLabel = '';
  let lastState;
  let lastMessage;
  let rootSession = false;
  let idleTimer;
  let retryTimer;
  const blocked = new Map();
  const idleDebounceMs = numEnv('AGENTSPLIT_IDLE_DEBOUNCE_MS', 250);
  const retryGraceMs = numEnv('AGENTSPLIT_RETRY_GRACE_MS', 2500);
  const retryableErrorPattern =
    /overloaded|provider.?returned.?error|rate.?limit|too many requests|429|500|502|503|504|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|connection.?lost|websocket.?closed|websocket.?error|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|ended without|http2 request did not get a response|timed? out|timeout|terminated|retry delay/i;

  const desiredState = () => {
    if (blocked.size > 0) return { state: 'blocked', message: blockedLabel || [...blocked.values()].pop() };
    if (failureBlocked) return { state: 'blocked', message: failureMessage };
    if (agentActive || retryHoldActive) return { state: 'working', message: undefined };
    return { state: 'idle', message: undefined };
  };
  const sendState = (state, message, seq = nextSeq()) => {
    const params = { pane_id: paneId, source, agent, state, seq, ...sessionRef() };
    if (message) params.message = String(message).slice(0, 300);
    return sendRequest({
      id: `${source}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      method: 'pane.report_agent',
      params,
    });
  };
  const publish = (force = false) => {
    const next = desiredState();
    if (!force && next.state === lastState && next.message === lastMessage) return;
    lastState = next.state;
    lastMessage = next.message;
    void sendState(next.state, next.message);
  };

  const clearTimer = (timer) => {
    if (timer) clearTimeout(timer);
    return undefined;
  };
  const clearPendingTimers = () => {
    idleTimer = clearTimer(idleTimer);
    retryTimer = clearTimer(retryTimer);
  };
  const clearFailure = () => {
    retryHoldActive = false;
    failureBlocked = false;
    failureMessage = undefined;
  };
  const scheduleIdle = () => {
    idleTimer = clearTimer(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      publish();
    }, idleDebounceMs);
    idleTimer.unref?.();
  };
  const holdForRetry = (message) => {
    clearPendingTimers();
    clearFailure();
    retryHoldActive = true;
    failureMessage = message;
    publish();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryHoldActive = false;
      failureBlocked = true;
      publish();
    }, retryGraceMs);
    retryTimer.unref?.();
  };
  const lastAssistantMessage = (messages) => {
    if (!Array.isArray(messages)) return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') return messages[i];
    }
    return undefined;
  };
  const retryableErrorMessage = (event) => {
    const assistant = lastAssistantMessage(event?.messages);
    if (assistant?.stopReason !== 'error') return undefined;
    const text = String(assistant.errorMessage ?? '');
    return retryableErrorPattern.test(text) ? text || 'retryable provider error' : undefined;
  };
  const inUi = (ctx) => {
    if (!ctx) return false;
    if (ctx.mode && ctx.mode !== 'tui') return false;
    if (ctx.hasUI === false) return false;
    return true;
  };
  const activateRoot = (ctx, startSource) => {
    if (!inUi(ctx)) return false;
    rootSession = true;
    updateSession(ctx);
    void reportSession(startSource);
    return true;
  };
  const setBlocked = (key, label) => {
    if (label == null) {
      blocked.delete(key);
      blockedLabel = [...blocked.values()].pop() || '';
    } else {
      blocked.set(key, label);
      blockedLabel = label;
    }
    publish();
  };
  const resetSessionState = () => {
    clearPendingTimers();
    clearFailure();
    agentActive = false;
    blocked.clear();
    blockedLabel = '';
  };

  on('session_start', (event, ctx) => {
    if (!activateRoot(ctx, event?.reason || 'startup')) return;
    agentActive = ctx?.isIdle?.() === false;
    publish(true);
  });
  on('session_switch', (event, ctx) => {
    if (!activateRoot(ctx, event?.reason || 'resume')) return;
    resetSessionState();
    agentActive = ctx?.isIdle?.() === false;
    publish(true);
  });
  on('agent_start', (_event, ctx) => {
    if (!rootSession && !activateRoot(ctx, 'startup')) return;
    updateSession(ctx);
    void reportSession();
    clearPendingTimers();
    clearFailure();
    agentActive = true;
    publish();
  });
  on('agent_settled', (_event, ctx) => {
    if (!rootSession || ctx?.isIdle?.() !== true) return;
    idleTimer = clearTimer(idleTimer);
    agentActive = false;
    publish();
  });
  on('agent_end', (event) => {
    if (!rootSession || !agentActive) return;
    if (event?.willContinue === true) return;
    agentActive = false;
    idleTimer = clearTimer(idleTimer);
    const retryMessage = retryableErrorMessage(event);
    if (retryMessage) {
      holdForRetry(retryMessage);
      return;
    }
    scheduleIdle();
  });
  on('tool_approval_requested', (event, ctx) => {
    if (!rootSession && !activateRoot(ctx, 'startup')) return;
    setBlocked('tool-approval', event?.reason || `${event?.toolName || 'Tool'} approval`);
  });
  on('tool_approval_resolved', (_event, ctx) => {
    if (!rootSession && !activateRoot(ctx, 'startup')) return;
    setBlocked('tool-approval', null);
  });
  on('tool_execution_start', (event, ctx) => {
    if (event?.toolName !== 'ask') return;
    if (!rootSession && !activateRoot(ctx, 'startup')) return;
    const questions = Array.isArray(event?.args?.questions) ? event.args.questions : [];
    const first = questions.find((q) => typeof q?.question === 'string');
    setBlocked('ask', first?.question || 'waiting for user input');
  });
  on('tool_execution_end', (event, ctx) => {
    if (event?.toolName !== 'ask') return;
    if (!rootSession && !activateRoot(ctx, 'startup')) return;
    setBlocked('ask', null);
  });
  on('ui_prompt_start', (event) => setBlocked('ui', event?.title || event?.kind || 'waiting for user input'));
  on('ui_prompt_end', () => setBlocked('ui', null));
  onEvent('permissions:ui_prompt', (raw) => {
    const label =
      typeof raw?.value === 'string' && raw.value
        ? `${raw.surface || 'permission'}: ${raw.value}`
        : `${raw?.surface || 'permission'} approval`;
    setBlocked(`perm:${raw?.requestId || 'prompt'}`, label);
  });
  onEvent('permissions:decision', (raw) => setBlocked(`perm:${raw?.requestId || 'prompt'}`, null));
  onEvent('herdr:blocked', (data) => {
    setBlocked('herdr', data?.active ? data?.label || 'waiting for user input' : null);
  });
  on('session_shutdown', () => {
    clearPendingTimers();
  });
}
