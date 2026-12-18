import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import headless from '@xterm/headless';
import { OscScanner, TERMINAL_COLOR_REPLIES } from './osc.js';
import { detectState } from './manifest.js';
import { selectForegroundAgent, detectAgentFromSignals, identifyProcess } from './identity.js';
import { resolveShell, buildSpawnSpec, resolveWorkingDirectory } from './shell.js';
import { ProcessSampler } from './processes.js';
import { discoverProjectSessions } from './sessions.js';
import { embitNeedsInit, embitMagpieRuntimeEnv } from './embit.js';
import { KittyGraphicsBridge } from './kitty.js';
import { HerdrChannel } from './herdr-channel.js';
import { ensureAgentSplitExtension, hasAgentSplitExtension } from './omp-pi.js';
import { serializeTerminalSnapshot } from './terminal-snapshot.js';
import {
  MAX_PANES,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  MIN_COLS,
  MAX_COLS,
  MIN_ROWS,
  MAX_ROWS,
  REPLAY_CHAR_LIMIT,
} from './constants.js';

const { Terminal: HeadlessTerminal } = headless;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Owns all PTY sessions, their headless terminal mirrors, replay buffers,
 * detected agent identity and status.
 *
 * Events: 'pane' (meta), 'removed' ({paneId}), 'reset' ({paneId}),
 *         'output' ({paneId, data, seq})
 */
export class PaneManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.runtime = options.runtime;
    this.env = options.env || process.env;
    this.platform = options.platform || process.platform;
    this.logger = options.logger || console;
    this.defaultCwd = path.resolve(options.cwd || this.env.AGENTSPLIT_CWD || process.cwd());
    this.shell = options.shell || resolveShell({ env: this.env, platform: this.platform });
    this.maxPanes = Math.min(MAX_PANES, Math.max(1, Number(options.maxPanes || MAX_PANES)));
    this.idleSettleMs = Math.max(0, Number(options.idleSettleMs ?? this.env.AGENTSPLIT_IDLE_SETTLE_MS ?? 600));
    this.evalDebounceMs = Math.max(0, Number(options.evalDebounceMs ?? 60));
    this.replayLimit = Math.max(4096, Number(options.replayLimit || REPLAY_CHAR_LIMIT));
    this.panes = new Map();
    this.seq = 0;
    this.shellSeq = 0;
    this.closed = false;
    this.lastFastRefreshAt = 0;
    // PID -> expiry for processes that belonged to recently closed/exited
    // panes; they must not briefly surface as external sessions while dying.
    this.recentPanePids = new Map();
    this.paneStateFile = options.paneStateFile ? path.resolve(options.paneStateFile) : null;
    this.persistTimer = null;
    this.lastPersistedJson = null;

    if (options.processSampler) {
      this.sampler = options.processSampler;
      this.ownsSampler = false;
    } else {
      const scanEnabled = options.processScan !== false && this.env.AGENTSPLIT_PROCESS_SCAN !== '0';
      this.sampler = new ProcessSampler({
        platform: this.platform,
        env: this.env,
        intervalMs: Number(options.processIntervalMs || this.env.AGENTSPLIT_PROCESS_INTERVAL_MS || 2500),
        enabled: scanEnabled,
        logger: this.logger,
      });
      this.ownsSampler = true;
    }
    this.sampler.onSnapshot = (snapshot) => this._onProcessSnapshot(snapshot);

    // Activate the herdr-compatible state channel used by Pi/OMP extensions.
    this.herdrBridge =
      options.herdrBridge === false || this.env.AGENTSPLIT_HERDR_BRIDGE === '0'
        ? null
        : new HerdrChannel({ platform: this.platform, logger: this.logger });
    if (this.herdrBridge) {
      this.herdrBridge.onAgentReport = (params) => this._onHerdrAgentReport(params);
      this.herdrBridge.onAgentSession = (params) => this._onHerdrAgentSession(params);
      this.herdrBridge.start();
    }
  }

  start() {
    if (!this.closed) this.sampler.start();
    return this;
  }

  close() {
    if (this.closed) return;
    this._savePersistedPanes();
    this.closed = true;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    for (const pane of Array.from(this.panes.values())) {
      this._destroyPane(pane, { emit: false });
    }
    this.panes.clear();
    this.herdrBridge?.close();
    if (this.ownsSampler) this.sampler.stop();
    else this.sampler.onSnapshot = null;
    this.removeAllListeners();
  }

  count() {
    return this.panes.size;
  }

  listPanes() {
    return Array.from(this.panes.values()).map((pane) => this._buildMeta(pane));
  }

  getPane(paneId) {
    return this.panes.get(paneId) || null;
  }

  getMeta(paneId) {
    const pane = this.panes.get(paneId);
    return pane ? this._buildMeta(pane) : null;
  }

  _sessionPaneViews() {
    return Array.from(this.panes.values())
      .filter((pane) => !pane.deleted)
      .map((pane) => ({
        id: pane.id,
        title: pane.title,
        cwd: pane.cwd,
        rootPid: pane.rootPid,
        running: pane.running,
        status: pane.status,
        statusRule: pane.statusRule,
        statusSource: pane.statusSource,
        agentId: pane.identity.agentId,
      }));
  }

  /**
   * Discover agents running inside `projectPath`: both panes owned by this
   * app and external processes (Windows Terminal, VS Code, other shells)
   * whose working directory is inside the project.
   */
  _rememberPaneProcessTree(pane) {
    if (!pane || !pane.rootPid) return;
    const expiresAt = Date.now() + 15000;
    this.recentPanePids.set(pane.rootPid, expiresAt);
    const snapshot = this.sampler?.snapshot;
    if (!snapshot || !snapshot.size) return;
    const children = new Map();
    for (const proc of snapshot.values()) {
      if (!children.has(proc.ppid)) children.set(proc.ppid, []);
      children.get(proc.ppid).push(proc.pid);
    }
    const queue = [...(children.get(pane.rootPid) || [])];
    const visited = new Set();
    while (queue.length) {
      const pid = queue.shift();
      if (visited.has(pid)) continue;
      visited.add(pid);
      this.recentPanePids.set(pid, expiresAt);
      for (const child of children.get(pid) || []) queue.push(child);
    }
  }

  async discoverProjectSessions(projectPath, { refresh = false } = {}) {
    const startedAt = Date.now();
    let resolved;
    try {
      resolved = resolveWorkingDirectory(projectPath, this.defaultCwd);
    } catch (err) {
      throw httpError(400, err.message);
    }
    let snapshot = new Map();
    let cwdOverrides = new Map();
    let missingCwdChecked = 0;
    let scanRefreshed = false;
    const panes = this._sessionPaneViews();
    if (this.sampler.enabled) {
      const age = Date.now() - this.sampler.updatedAt;
      // Background polling already receives fresh snapshots from the sampler;
      // only force a rescan for explicit refreshes or when the snapshot is
      // clearly stale, avoiding duplicate PowerShell/ps scans on every poll.
      const staleAfter = Math.max(5000, this.sampler.intervalMs * 2);
      if (refresh || !this.sampler.updatedAt || age > staleAfter) {
        scanRefreshed = true;
        try {
          await this.sampler.refreshNow();
        } catch {
          // discovery falls back to the last snapshot / pane metadata
        }
      }
      snapshot = this.sampler.snapshot;
      const missingCwd = [];
      for (const proc of snapshot.values()) {
        if (!proc || !proc.pid || proc.cwd) continue;
        if (identifyProcess(proc, this.runtime.catalog.index)) {
          missingCwd.push(proc.pid);
        }
      }
      missingCwdChecked = missingCwd.length;
      if (missingCwd.length) {
        try {
          cwdOverrides = await this.sampler.resolveCwds(missingCwd);
        } catch {
          cwdOverrides = new Map();
        }
      }
    }
    const now = Date.now();
    for (const [pid, expiresAt] of this.recentPanePids) {
      if (expiresAt <= now) this.recentPanePids.delete(pid);
    }
    const result = discoverProjectSessions({
      snapshot,
      catalog: this.runtime.catalog,
      panes,
      projectPath: resolved,
      platform: this.platform,
      cwdOverrides,
      excludePids: this.recentPanePids,
    });
    const scannedAt = Date.now();
    return {
      ...result,
      projectPath: resolved,
      scannedAt,
      processScan: this.sampler.enabled,
      processScanStatus: this.sampler.getStatus?.() || null,
      diagnostics: {
        durationMs: scannedAt - startedAt,
        scanRefreshed,
        snapshotProcesses: snapshot.size,
        sessionPanes: panes.length,
        missingCwdChecked,
        missingCwdResolved: cwdOverrides.size,
        recentExcludedPids: this.recentPanePids.size,
      },
    };
  }

  // ---------------------------------------------------------------- spawn

  spawn(input = {}, spawnOptions = {}) {
    if (this.closed) throw httpError(503, '服务正在关闭');
    if (this.panes.size >= this.maxPanes) {
      throw httpError(409, `最多只能打开 ${this.maxPanes} 个窗格，请先关闭一个窗格`, 'MAX_PANES');
    }
    const cwd = resolveWorkingDirectory(input.cwd, this.defaultCwd);
    const requested = input.adapterId == null || input.adapterId === '' ? 'shell' : String(input.adapterId);
    const adapter = requested === 'shell' ? null : this.runtime.catalog.byId.get(requested);
    if (requested !== 'shell' && !adapter) throw httpError(400, `未知的智能体：${requested}`);
    const cols = clampInt(input.cols, MIN_COLS, MAX_COLS, DEFAULT_COLS);
    const rows = clampInt(input.rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS);
    let id;
    if (typeof spawnOptions.id === 'string' && /^p\d+$/.test(spawnOptions.id) && !this.panes.has(spawnOptions.id)) {
      id = spawnOptions.id;
      const numeric = Number(id.slice(1));
      if (numeric > this.seq) this.seq = numeric;
    } else {
      id = `p${++this.seq}`;
    }
    let title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : '';
    if (!title) {
      if (adapter) title = adapter.name;
      else title = `终端 ${++this.shellSeq}`;
    }
    let resumeSession = null;
    if ((requested === 'pi' || requested === 'omp') && input.resumeSession && typeof input.resumeSession === 'object') {
      const sessionPath = typeof input.resumeSession.path === 'string' && input.resumeSession.path ? input.resumeSession.path : null;
      const sessionId = typeof input.resumeSession.id === 'string' && input.resumeSession.id ? input.resumeSession.id : null;
      if (sessionPath || sessionId) {
        resumeSession = {
          agent: requested,
          path: sessionPath,
          id: sessionId,
          source: typeof input.resumeSession.source === 'string' ? input.resumeSession.source.slice(0, 60) : null,
          updatedAt: Date.now(),
        };
      }
    }

    const envOverrides =
      input.envOverrides && typeof input.envOverrides === 'object' && !Array.isArray(input.envOverrides)
        ? Object.fromEntries(
            Object.entries(input.envOverrides).filter(
              ([key, value]) => /^[A-Z_][A-Z0-9_]{1,60}$/.test(key) && typeof value === 'string',
            ),
          )
        : null;
    const initialCommand =
      requested === 'shell' && typeof input.initialCommand === 'string' && input.initialCommand.trim()
        ? input.initialCommand.trim().slice(0, 2000)
        : null;
    const pane = this._newPaneRecord({
      id,
      title,
      cwd,
      cols,
      rows,
      requestedAdapterId: requested,
      resumeSession,
      envOverrides: envOverrides && Object.keys(envOverrides).length ? envOverrides : null,
      initialCommand,
    });
    this.panes.set(id, pane);
    try {
      this._startPaneProcess(pane, adapter);
    } catch (err) {
      pane.deleted = true;
      this.panes.delete(id);
      pane.term?.dispose();
      throw httpError(500, `启动终端失败：${err.message}`);
    }
    const meta = this._buildMeta(pane);
    pane.lastMetaJson = JSON.stringify(meta);
    this.emit('pane', meta);
    this._schedulePersist();
    this._scheduleEval(pane, 40);
    // Nudge the process sampler so the first detection does not wait a whole
    // poll interval on Windows.
    setTimeout(() => {
      if (!this.closed && !pane.deleted && pane.running) {
        this.sampler.refreshNow?.().catch(() => {});
      }
    }, 180).unref?.();
    return meta;
  }

  /**
   * Restore pane list saved by the previous app session. IDs/titles/cwd are
   * preserved so the client layout (stored in localStorage) lines up again;
   * Pi/OMP sessions are resumed via their reported session path/ID.
   */
  _loadPersistedState() {
    for (const file of [this.paneStateFile, `${this.paneStateFile}.bak`]) {
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!data || typeof data !== 'object' || !Array.isArray(data.panes)) continue;
        if (file !== this.paneStateFile) this.logger?.warn?.('[agentsplit] recovered pane state from backup');
        return data;
      } catch {
        // try the next candidate
      }
    }
    return null;
  }

  restorePersistedPanes() {
    if (!this.paneStateFile) return 0;
    const data = this._loadPersistedState();
    if (!data) return 0;
    const entries = Array.isArray(data?.panes) ? data.panes : [];
    let restored = 0;
    for (const entry of entries.slice(0, this.maxPanes)) {
      if (!entry || typeof entry.id !== 'string' || !/^p\d+$/.test(entry.id)) continue;
      if (this.panes.has(entry.id)) continue;
      let cwd;
      try {
        cwd = resolveWorkingDirectory(entry.cwd, this.defaultCwd);
      } catch {
        continue;
      }
      const resume =
        entry.resumeSession && typeof entry.resumeSession === 'object' ? entry.resumeSession : null;
      const resumeAgent = resume && (resume.agent === 'pi' || resume.agent === 'omp') ? resume.agent : null;
      let requested = typeof entry.requestedAdapterId === 'string' ? entry.requestedAdapterId : 'shell';
      if (requested === 'shell' && resumeAgent) requested = resumeAgent;
      if (requested !== 'shell' && !this.runtime.catalog.byId.has(requested)) requested = resumeAgent || 'shell';
      try {
        this.spawn(
          {
            adapterId: requested,
            cwd,
            title: typeof entry.title === 'string' ? entry.title : '',
            resumeSession: resumeAgent && requested === resumeAgent ? resume : null,
            initialCommand:
              requested === 'shell' && typeof entry.initialCommand === 'string' ? entry.initialCommand : null,
          },
          { id: entry.id },
        );
        restored += 1;
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] could not restore pane ${entry.id}: ${err.message}`);
      }
    }
    return restored;
  }

  _persistedPaneEntries() {
    return Array.from(this.panes.values())
      .filter((pane) => !pane.deleted)
      .map((pane) => {
        const session = pane.agentSession;
        const identityAgent = pane.identity.agentId;
        const resumeAgent =
          identityAgent === 'pi' || identityAgent === 'omp'
            ? identityAgent
            : session?.agent === 'pi' || session?.agent === 'omp'
              ? session.agent
              : null;
        let resumeSession = null;
        if (resumeAgent && session && (session.path || session.id)) {
          resumeSession = {
            agent: resumeAgent,
            path: session.path || null,
            id: session.id || null,
            source: session.source || null,
          };
        } else if (pane.resumeSession && (pane.resumeSession.path || pane.resumeSession.id)) {
          resumeSession = {
            agent: pane.resumeSession.agent || null,
            path: pane.resumeSession.path || null,
            id: pane.resumeSession.id || null,
            source: pane.resumeSession.source || null,
          };
        }
        return {
          id: pane.id,
          title: pane.title,
          cwd: pane.cwd,
          requestedAdapterId: pane.requestedAdapterId,
          resumeSession,
          initialCommand: pane.initialCommand || null,
        };
      });
  }

  _schedulePersist() {
    if (!this.paneStateFile || this.closed) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this._savePersistedPanes();
    }, 400);
    this.persistTimer.unref?.();
  }

  _savePersistedPanes() {
    if (!this.paneStateFile) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    const payload = JSON.stringify({ version: 1, panes: this._persistedPaneEntries() }, null, 2);
    if (payload === this.lastPersistedJson) return;
    const temp = `${this.paneStateFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.paneStateFile), { recursive: true });
      fs.writeFileSync(temp, payload);
      try {
        if (fs.existsSync(this.paneStateFile)) fs.copyFileSync(this.paneStateFile, `${this.paneStateFile}.bak`);
      } catch {
        // backup is best-effort
      }
      fs.renameSync(temp, this.paneStateFile);
      this.lastPersistedJson = payload;
    } catch (err) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // ignore temp cleanup failures
      }
      this.logger?.warn?.(`[agentsplit] could not persist pane state: ${err.message}`);
    }
  }

  _newPaneRecord({
    id,
    title,
    cwd,
    cols,
    rows,
    requestedAdapterId,
    restarts = 0,
    resumeSession = null,
    envOverrides = null,
    initialCommand = null,
  }) {
    const now = Date.now();
    return {
      id,
      title,
      cwd,
      cols,
      rows,
      requestedAdapterId,
      launchCommand: null,
      initialCommand: initialCommand && typeof initialCommand === 'string' ? initialCommand.slice(0, 2000) : null,
      createdAt: now,
      restarts,
      stateChangedAt: now,
      proc: null,
      rootPid: null,
      running: false,
      exitCode: null,
      deleted: false,
      seq: 0,
      restartSeq: null,
      replay: [],
      replayChars: 0,
      term: null,
      osc: new OscScanner(),
      kitty: new KittyGraphicsBridge(),
      agentReport: null,
      agentSession: null,
      resumeSession: resumeSession || null,
      envOverrides,
      reportProcessSeen: false,
      statusMessage: null,
      screen: '',
      terminalTitle: '',
      progress: '',
      processInfo: null,
      identity: { agentId: null, source: 'none', via: null, process: null },
      agentChangedAt: now,
      agentOverride: null,
      status: 'unknown',
      statusSource: 'none',
      statusRule: null,
      statusVisible: false,
      lastOutputAt: 0,
      pendingIdle: null,
      evalTimer: null,
      lastMetaJson: '',
    };
  }

  _quoteArg(value) {
    const text = String(value || '');
    if (!text) return '';
    if (this.shell.kind === 'powershell' || this.shell.kind === 'cmd') {
      return `"${text.replace(/"/g, '""')}"`;
    }
    return `'${text.replace(/'/g, `'\\''`)}'`;
  }

  _quoteExecutable(value) {
    const exe = String(value || '');
    if (!exe) return '';
    const needsQuote = /[\s"'&()]/.test(exe);
    if (this.shell.kind === 'powershell') {
      return needsQuote ? `& "${exe.replace(/"/g, '`"')}"` : exe;
    }
    if (this.shell.kind === 'cmd') {
      return needsQuote ? `"${exe}"` : exe;
    }
    return `'${exe.replace(/'/g, `'\\''`)}'`;
  }

  _expandLaunch(adapter) {
    if (!adapter) return null;
    const executable = adapter.executablePath;
    if (executable && adapter.launchTemplate) {
      return adapter.launchTemplate.replaceAll('{executable}', this._quoteExecutable(executable));
    }
    const base = adapter.launch || adapter.command || '';
    return base || null;
  }

  _launchCommandFor(adapter, cwd = this.defaultCwd, pane = null) {
    if (!adapter) return null;
    let launch = this._expandLaunch(adapter);
    if (!launch) return null;
    if (adapter.id === 'omp' && !launch.includes('--allow-home')) {
      const home = path.resolve(this.env.USERPROFILE || this.env.HOME || os.homedir());
      const target = path.resolve(cwd);
      const same = this.platform === 'win32' ? target.toLowerCase() === home.toLowerCase() : target === home;
      if (same) launch = `${launch} --allow-home`;
    }
    if (adapter.id === 'embit' && adapter.executablePath && embitNeedsInit(adapter.executablePath, cwd, this.env)) {
      const init = `${this._quoteExecutable(adapter.executablePath)} init --project .`;
      if (this.shell.kind === 'cmd') {
        return `call ${init} >nul 2>&1 & if errorlevel 1 (echo [AgentSplit] Embit init failed; showing details: & call ${init}) else (call ${launch})`;
      }
      if (this.shell.kind === 'powershell') {
        return `${init} *> $null; if ($LASTEXITCODE -eq 0) { ${launch} } else { Write-Host '[AgentSplit] Embit init failed; showing details:'; ${init} }`;
      }
      return `if ${init} >/dev/null 2>&1; then ${launch}; else echo '[AgentSplit] Embit init failed; showing details:'; ${init}; fi`;
    }
    // Resume the previous agent session on manual pane restart when the
    // extension reported a session path/ID for Pi / OMP.
    const resume = pane?.resumeSession;
    if (resume) {
      const resumeAgent = resume.agent || pane?.identity?.agentId || null;
      const pathExists = Boolean(resume.path && fs.existsSync(resume.path));
      if (adapter.id === 'pi' && resumeAgent === 'pi') {
        if (pathExists) launch = `${launch} --session ${this._quoteArg(resume.path)}`;
        else if (resume.id) launch = `${launch} --session-id ${this._quoteArg(resume.id)}`;
      } else if (adapter.id === 'omp' && resumeAgent === 'omp') {
        if (pathExists) launch = `${launch} --resume=${this._quoteArg(resume.path)}`;
        else if (resume.id) launch = `${launch} --session-id=${this._quoteArg(resume.id)}`;
      }
    }
    // Load AgentSplit's own state extension for Pi/OMP when it is not already
    // installed in the agent's global extension directory.
    if (
      this.herdrBridge &&
      adapter.builtin &&
      (adapter.id === 'pi' || adapter.id === 'omp') &&
      !hasAgentSplitExtension(adapter.id, this.env)
    ) {
      const extensionFile = ensureAgentSplitExtension(this.runtime.configDir || this.env.AGENTSPLIT_HOME);
      if (extensionFile) launch = `${launch} --extension ${this._quoteArg(extensionFile)}`;
    }
    return launch;
  }

  _startPaneProcess(pane, adapter) {
    let launchCommand = this._launchCommandFor(adapter, pane.cwd, pane);
    if (!launchCommand && !adapter && pane.initialCommand) launchCommand = pane.initialCommand;
    pane.launchCommand = launchCommand || null;
    const spec = buildSpawnSpec(this.shell, launchCommand, { env: this.env });
    const term = new HeadlessTerminal({
      cols: pane.cols,
      rows: pane.rows,
      // Keep enough mirror scrollback for the replay-overflow ANSI snapshot.
      scrollback: 1000,
      allowProposedApi: true,
    });
    let proc;
    try {
      const childEnv = {
        ...this.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        AGENTSPLIT: '1',
        AGENTSPLIT_PANE_ID: pane.id,
      };
      // Do not let a pane launched from inside OMP inherit the nested marker
      // (the OMP herdr extension intentionally ignores nested sessions).
      delete childEnv.OMPCODE;
      if (pane.envOverrides && typeof pane.envOverrides === 'object') {
        for (const [key, value] of Object.entries(pane.envOverrides)) {
          if (typeof value === 'string') childEnv[key] = value;
        }
      }
      if (adapter?.id === 'embit' && adapter.executablePath) {
        try {
          const extra = embitMagpieRuntimeEnv(adapter.executablePath, pane.cwd, this.env);
          for (const [key, value] of Object.entries(extra)) {
            if (typeof value === 'string' && !childEnv[key]) childEnv[key] = value;
          }
        } catch {
          // keep launching even if config could not be read
        }
      }
      if (this.herdrBridge) {
        childEnv.HERDR_ENV = '1';
        childEnv.HERDR_SOCKET_PATH = this.herdrBridge.envSocketValue;
        childEnv.HERDR_PANE_ID = pane.id;
      } else {
        delete childEnv.HERDR_ENV;
        delete childEnv.HERDR_SOCKET_PATH;
        delete childEnv.HERDR_PANE_ID;
      }
      proc = pty.spawn(spec.file, spec.args, {
        name: 'xterm-256color',
        cols: pane.cols,
        rows: pane.rows,
        cwd: pane.cwd,
        env: childEnv,
      });
    } catch (err) {
      term.dispose();
      throw err;
    }
    pane.term = term;
    pane.proc = proc;
    pane.rootPid = proc.pid;
    pane.running = true;
    pane.exitCode = null;
    pane.startedAt = Date.now();
    pane.processInfo = null;

    proc.onData((data) => {
      if (pane.deleted || pane.proc !== proc) return;
      try {
        this._onData(pane, data);
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] pane output handler failed: ${err?.message || err}`);
      }
    });
    proc.onExit((event) => {
      if (pane.deleted || pane.proc !== proc) return;
      try {
        this._onExit(pane, event);
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] pane exit handler failed: ${err?.message || err}`);
        if (!pane.deleted) {
          pane.proc = null;
          pane.running = false;
          pane.exitCode = event?.exitCode ?? -1;
          this._clearTimers(pane);
          this._setStatus(pane, 'exited', 'none', null, false);
          this._emitPane(pane);
        }
      }
    });
  }

  // ---------------------------------------------------------------- output

  _onData(pane, data) {
    const now = Date.now();
    pane.lastOutputAt = now;

    const oscEvents = pane.osc.push(data);
    if (oscEvents.title !== null) pane.terminalTitle = oscEvents.title;
    if (oscEvents.progress !== null) pane.progress = oscEvents.progress;
    if (oscEvents.colorQueries.length && pane.proc) {
      for (const which of oscEvents.colorQueries) {
        try {
          pane.proc.write(TERMINAL_COLOR_REPLIES[which]);
        } catch {
          // PTY may have exited.
        }
      }
    }
    for (const write of oscEvents.clipboardWrites || []) {
      this.emit('clipboard-write', { paneId: pane.id, selection: write.selection, text: write.text });
    }
    for (const read of oscEvents.clipboardReads || []) {
      this.emit('clipboard-read', { paneId: pane.id, selection: read.selection });
    }

    // Translate Kitty graphics APC sequences into iTerm2 inline images so the
    // renderer can display them; reply to Kitty queries over PTY input.
    const kittyEvents = pane.kitty.push(data);
    if (kittyEvents.responses.length && pane.proc) {
      for (const reply of kittyEvents.responses) {
        try {
          pane.proc.write(reply);
        } catch {
          // PTY may have exited.
        }
      }
    }
    const displayData = kittyEvents.data;
    if (!displayData) {
      this._scheduleEval(pane, this.evalDebounceMs);
      return;
    }

    // Append to replay ring buffer.
    const seq = ++pane.seq;
    pane.replay.push({ seq, data: displayData });
    pane.replayChars += displayData.length;
    while (pane.replay.length > 1 && pane.replayChars > this.replayLimit) {
      const dropped = pane.replay.shift();
      pane.replayChars -= dropped.data.length;
    }
    if (pane.replay.length === 1 && pane.replayChars > this.replayLimit) {
      const only = pane.replay[0];
      const sliced = only.data.slice(-this.replayLimit);
      pane.replayChars = sliced.length;
      pane.replay[0] = { seq: only.seq, data: sliced, sliced: true };
    }

    try {
      pane.term.write(displayData);
    } catch {
      // Terminal was disposed during shutdown.
    }
    this.emit('output', { paneId: pane.id, data: displayData, seq });
    this._scheduleEval(pane, this.evalDebounceMs);
  }

  _readScreen(pane) {
    if (!pane.term) return '';
    const buf = pane.term.buffer.active;
    const rows = pane.term.rows;
    const total = buf.length;
    const top = Math.min(buf.baseY, total);
    const lines = [];
    const end = Math.min(top + rows, total);
    for (let y = top; y < end; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? '');
    }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }

  getReplay(paneId, afterSeq) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    const seq = pane.seq;
    const hasAfter = afterSeq !== null && afterSeq !== undefined && Number.isFinite(Number(afterSeq));
    if (!hasAfter) {
      return {
        data: pane.replay.map((c) => c.data).join(''),
        seq,
        reset: true,
        truncated: false,
      };
    }
    const after = Number(afterSeq);
    // Pane restarts clear the replay buffer without resetting seq. A client
    // re-attaching with a seq at or before the restart boundary still has the
    // pre-restart screen and must be reset instead of appending to stale output.
    const crossedRestart =
      after >= 0 && Number.isFinite(pane.restartSeq) && after <= pane.restartSeq;
    if (crossedRestart && !pane.replay.length) {
      return { data: '', seq, reset: true, truncated: false };
    }
    if (!crossedRestart && after >= seq) return { data: '', seq, reset: false, truncated: false };
    const first = pane.replay[0];
    const truncated = Boolean(
      first &&
        after >= 0 &&
        (after + 1 < first.seq || (first.sliced && after < first.seq) || crossedRestart),
    );
    if (truncated) {
      // The client missed chunks that already fell out of the ring buffer.
      // Prefer a deterministic ANSI screen snapshot of the server mirror;
      // otherwise reset and replay everything still retained.
      const snapshot = pane.term ? serializeTerminalSnapshot(pane.term) : '';
      if (snapshot) {
        return {
          data: snapshot,
          seq,
          reset: true,
          truncated: true,
          snapshot: true,
        };
      }
      return {
        data: pane.replay.map((c) => c.data).join(''),
        seq,
        reset: true,
        truncated: true,
      };
    }
    const chunks = pane.replay.filter((c) => c.seq > after);
    return {
      data: chunks.map((c) => c.data).join(''),
      seq,
      reset: after < 0,
      truncated: false,
    };
  }

  // ---------------------------------------------------------------- input / resize

  write(paneId, data) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted || !pane.running || !pane.proc) return false;
    if (typeof data !== 'string' || data.length === 0) return false;
    try {
      pane.proc.write(data);
      return true;
    } catch {
      return false;
    }
  }

  resize(paneId, cols, rows) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted) return null;
    const nextCols = clampInt(cols, MIN_COLS, MAX_COLS, pane.cols);
    const nextRows = clampInt(rows, MIN_ROWS, MAX_ROWS, pane.rows);
    if (nextCols === pane.cols && nextRows === pane.rows) return this._buildMeta(pane);
    pane.cols = nextCols;
    pane.rows = nextRows;
    try {
      pane.proc?.resize(nextCols, nextRows);
    } catch {
      // PTY may have exited.
    }
    try {
      pane.term?.resize(nextCols, nextRows);
    } catch {
      // ignore
    }
    this._emitPane(pane);
    this._scheduleEval(pane, 30);
    return this._buildMeta(pane);
  }

  // ---------------------------------------------------------------- mutations

  rename(paneId, title) {
    const pane = this.panes.get(paneId);
    if (!pane) throw httpError(404, '窗格不存在');
    const next = String(title ?? '').trim().slice(0, 80);
    if (!next) throw httpError(400, '标题不能为空');
    pane.title = next;
    this._emitPane(pane);
    return this._buildMeta(pane);
  }

  setAgentOverride(paneId, agentOverride) {
    const pane = this.panes.get(paneId);
    if (!pane) throw httpError(404, '窗格不存在');
    let next = agentOverride;
    if (next === '' || next === 'auto') next = null;
    if (next != null && !this.runtime.catalog.byId.has(String(next))) {
      throw httpError(400, `未知的智能体：${next}`);
    }
    pane.agentOverride = next ? String(next) : null;
    this._clearPendingIdle(pane);
    this._evaluatePane(pane, { force: true });
    return this._buildMeta(pane);
  }

  restart(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) throw httpError(404, '窗格不存在');
    const resumeAgent = pane.identity.agentId || pane.agentSession?.agent || null;
    const resumeSession =
      pane.agentSession && (resumeAgent === 'pi' || resumeAgent === 'omp')
        ? { ...pane.agentSession, agent: resumeAgent }
        : null;
    this._clearTimers(pane);
    const oldProc = pane.proc;
    pane.proc = null;
    pane.running = false;
    pane.exitCode = null;
    if (oldProc) {
      try {
        oldProc.kill();
      } catch {
        // ignore
      }
    }
    try {
      pane.term?.dispose();
    } catch {
      // ignore
    }
    pane.term = null;
    pane.osc = new OscScanner();
    pane.kitty = new KittyGraphicsBridge();
    pane.restartSeq = Number.isFinite(pane.seq) ? pane.seq : 0;
    pane.replay = [];
    pane.replayChars = 0;
    pane.screen = '';
    pane.terminalTitle = '';
    pane.progress = '';
    pane.processInfo = null;
    pane.agentReport = null;
    pane.agentSession = null;
    pane.resumeSession = resumeSession;
    pane.envOverrides = null;
    pane.reportProcessSeen = false;
    pane.identity = { agentId: null, source: 'none', via: null, process: null };
    pane.status = 'unknown';
    pane.statusSource = 'none';
    pane.statusRule = null;
    pane.statusVisible = false;
    pane.statusMessage = null;
    pane.restarts = (pane.restarts || 0) + 1;
    pane.agentChangedAt = Date.now();
    pane.stateChangedAt = Date.now();
    pane.lastMetaJson = '';

    const adapter = pane.requestedAdapterId !== 'shell' ? this.runtime.catalog.byId.get(pane.requestedAdapterId) : null;
    try {
      this._startPaneProcess(pane, adapter || null);
    } catch (err) {
      pane.running = false;
      pane.exitCode = -1;
      pane.status = 'exited';
      this._emitPane(pane);
      throw httpError(500, `重启终端失败：${err.message}`);
    }
    this.emit('reset', { paneId: pane.id });
    this._evaluatePane(pane, { force: true });
    this._scheduleEval(pane, 80);
    setTimeout(() => {
      if (!this.closed && !pane.deleted && pane.running) {
        this.sampler.refreshNow?.().catch(() => {});
      }
    }, 180).unref?.();
    return this._buildMeta(pane);
  }

  kill(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) return false;
    this._destroyPane(pane, { emit: true });
    return true;
  }

  _destroyPane(pane, { emit }) {
    if (pane.deleted) return;
    pane.deleted = true;
    this._rememberPaneProcessTree(pane);
    this._clearTimers(pane);
    const proc = pane.proc;
    pane.proc = null;
    pane.running = false;
    this.panes.delete(pane.id);
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    try {
      pane.term?.dispose();
    } catch {
      // ignore
    }
    pane.term = null;
    if (emit) this.emit('removed', { paneId: pane.id });
    this._schedulePersist();
  }

  _clearPendingIdle(pane) {
    if (pane.pendingIdle) {
      clearTimeout(pane.pendingIdle.timer);
      pane.pendingIdle = null;
    }
  }

  _clearTimers(pane) {
    this._clearPendingIdle(pane);
    clearTimeout(pane.evalTimer);
    pane.evalTimer = null;
  }

  // ---------------------------------------------------------------- detection

  _scheduleEval(pane, delay = this.evalDebounceMs) {
    if (pane.deleted || pane.evalTimer) return;
    pane.evalTimer = setTimeout(() => {
      pane.evalTimer = null;
      this._evaluatePane(pane);
    }, Math.max(0, delay));
    pane.evalTimer.unref?.();
  }

  _onHerdrAgentReport(params) {
    if (!params || typeof params !== 'object') return;
    const paneId = typeof params.pane_id === 'string' ? params.pane_id : '';
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted) return;
    const agent = String(params.agent || '').toLowerCase();
    if (!agent || !this.runtime.catalog.byId.has(agent)) return;
    const state = params.state === 'working' || params.state === 'blocked' || params.state === 'idle' ? params.state : null;
    if (!state) return;
    const seq = Number(params.seq);
    if (
      pane.agentReport &&
      Number.isFinite(seq) &&
      Number.isFinite(pane.agentReport.seq) &&
      seq < pane.agentReport.seq
    ) {
      return;
    }
    const message =
      typeof params.message === 'string'
        ? params.message.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300)
        : '';
    pane.agentReport = {
      agent,
      state,
      message,
      source: typeof params.source === 'string' ? params.source.slice(0, 60) : 'herdr',
      seq: Number.isFinite(seq) ? seq : null,
      receivedAt: Date.now(),
    };
    this._applyHerdrSessionRef(pane, params);
    if (pane.processInfo && pane.processInfo.agentId === agent) pane.reportProcessSeen = true;
    this._evaluatePane(pane, { force: true });
  }

  _onHerdrAgentSession(params) {
    if (!params || typeof params !== 'object') return;
    const paneId = typeof params.pane_id === 'string' ? params.pane_id : '';
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted) return;
    const agent = String(params.agent || '').toLowerCase();
    if (agent && !this.runtime.catalog.byId.has(agent)) return;
    this._applyHerdrSessionRef(pane, params);
    if (pane.agentReport || pane.identity.agentId) this._emitPane(pane);
  }

  _applyHerdrSessionRef(pane, params) {
    const sessionPath =
      typeof params.agent_session_path === 'string' && params.agent_session_path
        ? params.agent_session_path.slice(0, 600)
        : null;
    const sessionId =
      typeof params.agent_session_id === 'string' && params.agent_session_id
        ? params.agent_session_id.slice(0, 200)
        : null;
    if (!sessionPath && !sessionId) return;
    const previous = pane.agentSession || {};
    const agent = typeof params.agent === 'string' && params.agent ? params.agent.toLowerCase() : previous.agent || null;
    pane.agentSession = {
      agent,
      path: sessionPath || previous.path || null,
      id: sessionId || previous.id || null,
      source: typeof params.source === 'string' ? params.source.slice(0, 60) : previous.source || 'herdr',
      updatedAt: Date.now(),
    };
    pane.resumeSession = null;
  }

  _onProcessSnapshot(snapshot) {
    if (this.closed) return;
    for (const pane of this.panes.values()) {
      if (pane.deleted || !pane.running || !pane.rootPid) continue;
      const match = selectForegroundAgent(snapshot, pane.rootPid, this.runtime.catalog.index);
      pane.processInfo = match;
      // Screen writes may still be parsing; evaluate on the next turn.
      this._scheduleEval(pane, 0);
    }
  }

  _processScanTrusted(pane) {
    if (!this.sampler?.enabled || !this.sampler.updatedAt || !pane.rootPid) return false;
    const age = Date.now() - this.sampler.updatedAt;
    const maxAge = Math.max(5000, this.sampler.intervalMs * 3);
    if (age > maxAge) return false;
    return this.sampler.snapshot.has(pane.rootPid);
  }

  _resolveIdentity(pane) {
    if (pane.agentOverride) {
      return { agentId: pane.agentOverride, source: 'manual', via: 'manual', process: null };
    }
    if (pane.processInfo) {
      const p = pane.processInfo;
      return {
        agentId: p.agentId,
        source: 'process',
        via: p.via,
        process: {
          pid: p.pid,
          ppid: p.ppid,
          name: p.name,
          commandLine: p.commandLine.slice(0, 300),
          depth: p.depth,
          matched: p.matched,
        },
      };
    }
    const scanTrusted = this._processScanTrusted(pane);
    if (scanTrusted && pane.agentReport && pane.reportProcessSeen) {
      // The sampler previously saw the reported agent and now sees no agent
      // descendants: the agent exited. Drop the stale extension report.
      pane.agentReport = null;
      pane.reportProcessSeen = false;
    }
    if (pane.agentReport && this.runtime.catalog.byId.has(pane.agentReport.agent)) {
      return {
        agentId: pane.agentReport.agent,
        source: 'extension',
        via: pane.agentReport.source || 'herdr',
        process: null,
      };
    }
    // When the process sampler is healthy and sees our shell, an empty
    // descendant list is authoritative: don't let a stale title or old
    // prompt keep identifying an agent that already exited.
    if (scanTrusted) {
      return { agentId: null, source: 'none', via: null, process: null };
    }
    const screen = this._readScreen(pane);
    pane.screen = screen;
    const signal = detectAgentFromSignals({
      title: pane.terminalTitle,
      screen,
      catalog: this.runtime.catalog,
    });
    if (signal) {
      this._maybeFastRefresh();
      return { agentId: signal.agentId, source: signal.source, via: 'signal', process: null };
    }
    return { agentId: null, source: 'none', via: null, process: null };
  }

  _maybeFastRefresh() {
    const now = Date.now();
    if (now - this.lastFastRefreshAt < 1200) return;
    if (!this.sampler?.enabled) return;
    this.lastFastRefreshAt = now;
    this.sampler.refreshNow?.().catch(() => {});
  }

  _evaluatePane(pane, opts = {}) {
    if (pane.deleted) return;
    const nextIdentity = this._resolveIdentity(pane);
    const prevAgentId = pane.identity.agentId;
    const identityChanged = prevAgentId !== nextIdentity.agentId;
    if (pane.agentReport && nextIdentity.agentId && nextIdentity.agentId !== pane.agentReport.agent) {
      pane.agentReport = null;
      pane.reportProcessSeen = false;
    }
    if (pane.agentReport && nextIdentity.source === 'process' && nextIdentity.agentId === pane.agentReport.agent) {
      pane.reportProcessSeen = true;
    }
    if (identityChanged) {
      this._clearPendingIdle(pane);
      pane.identity = nextIdentity;
      pane.agentChangedAt = Date.now();
      pane.status = nextIdentity.agentId ? 'unknown' : 'idle';
      pane.statusSource = nextIdentity.agentId ? 'identity' : 'shell';
      pane.statusRule = null;
      pane.statusVisible = false;
      pane.statusMessage = null;
    } else {
      pane.identity = nextIdentity;
    }

    if (pane.running) {
      const adapter = pane.identity.agentId ? this.runtime.catalog.byId.get(pane.identity.agentId) : null;
      if (adapter?.manifestDef) pane.screen = this._readScreen(pane);
      this._applyStatus(pane, { force: identityChanged || Boolean(opts.force) });
      if (pane.agentReport && pane.identity.agentId === pane.agentReport.agent) {
        this._clearPendingIdle(pane);
        const report = pane.agentReport;
        this._setStatus(
          pane,
          report.state,
          'extension',
          report.source || 'herdr',
          report.state === 'blocked' || report.state === 'working',
          report.message || null,
        );
      }
    } else {
      this._clearPendingIdle(pane);
      this._setStatus(pane, 'exited', 'none', null, false);
    }
    this._emitPane(pane);
  }

  _applyStatus(pane, { force = false } = {}) {
    const agentId = pane.identity.agentId;
    if (!agentId) {
      this._clearPendingIdle(pane);
      this._setStatus(pane, 'idle', 'shell', null, false);
      return;
    }
    const adapter = this.runtime.catalog.byId.get(agentId);
    const manifest = adapter?.manifestDef || null;
    if (!manifest) {
      this._clearPendingIdle(pane);
      this._setStatus(pane, 'unknown', 'identity', null, false);
      return;
    }
    const raw = detectState(manifest, {
      screen: pane.screen,
      title: pane.terminalTitle,
      progress: pane.progress,
    });
    if (raw.skipUpdate) return;

    const fromActive = pane.status === 'working' || pane.status === 'blocked';
    if (raw.state === 'idle' && !force && fromActive && this.idleSettleMs > 0) {
      this._scheduleIdleCommit(pane, raw);
      return;
    }
    this._clearPendingIdle(pane);
    this._setStatus(pane, raw.state, 'manifest', raw.rule, raw.visible);
  }

  _scheduleIdleCommit(pane, raw) {
    if (pane.pendingIdle) {
      pane.pendingIdle.rule = raw.rule;
      pane.pendingIdle.visible = raw.visible;
      return;
    }
    const timer = setTimeout(() => {
      if (pane.deleted || !pane.pendingIdle) return;
      const pending = pane.pendingIdle;
      pane.pendingIdle = null;
      if (!pane.running || !pane.identity.agentId) return;
      if (pane.status !== 'working' && pane.status !== 'blocked') return;
      this._setStatus(pane, 'idle', 'manifest', pending.rule, pending.visible);
      this._emitPane(pane);
    }, this.idleSettleMs);
    timer.unref?.();
    pane.pendingIdle = { rule: raw.rule, visible: raw.visible, timer };
  }

  _setStatus(pane, status, source, rule, visible, message = null) {
    if (pane.status !== status) pane.stateChangedAt = Date.now();
    pane.status = status;
    pane.statusSource = source;
    pane.statusRule = rule || null;
    pane.statusVisible = Boolean(visible);
    pane.statusMessage = message ? String(message).slice(0, 300) : null;
  }

  _onExit(pane, event) {
    this._rememberPaneProcessTree(pane);
    pane.proc = null;
    pane.running = false;
    pane.exitCode = Number.isInteger(event?.exitCode) ? event.exitCode : event?.signal ?? -1;
    pane.processInfo = null;
    pane.agentReport = null;
    pane.agentSession = null;
    pane.resumeSession = null;
    pane.reportProcessSeen = false;
    this._clearTimers(pane);
    this._setStatus(pane, 'exited', 'none', null, false);
    this._emitPane(pane);
  }

  // ---------------------------------------------------------------- meta / events

  _buildMeta(pane) {
    const agentId = pane.identity.agentId;
    const adapter = agentId ? this.runtime.catalog.byId.get(agentId) : null;
    return {
      id: pane.id,
      title: pane.title,
      cwd: pane.cwd,
      requestedAdapterId: pane.requestedAdapterId,
      command: pane.launchCommand,
      scriptCommand: pane.initialCommand || null,
      cols: pane.cols,
      rows: pane.rows,
      pid: pane.rootPid,
      running: pane.running,
      exitCode: pane.exitCode,
      createdAt: pane.createdAt,
      restarts: pane.restarts,
      agent: adapter
        ? {
            id: adapter.id,
            name: adapter.name,
            glyph: adapter.glyph,
            color: adapter.color,
            source: pane.identity.source,
            via: pane.identity.via,
            manifestVersion: adapter.manifestDef?.version || null,
            hasManifest: Boolean(adapter.manifestDef),
            process: pane.identity.process || null,
          }
        : null,
      manualAgentId: pane.agentOverride || null,
      status: pane.status,
      statusSource: pane.statusSource,
      statusRule: pane.statusRule,
      statusVisible: pane.statusVisible,
      statusMessage: pane.statusMessage || null,
      agentSession: pane.agentSession
        ? {
            agent: pane.agentSession.agent || null,
            path: pane.agentSession.path || null,
            id: pane.agentSession.id || null,
            source: pane.agentSession.source || null,
          }
        : null,
      terminalTitle: pane.terminalTitle,
      progress: pane.progress,
      stateChangedAt: pane.stateChangedAt,
      shell: { label: this.shell.label, kind: this.shell.kind },
    };
  }

  _emitPane(pane) {
    if (pane.deleted) return;
    const meta = this._buildMeta(pane);
    const json = JSON.stringify(meta);
    if (json === pane.lastMetaJson) return;
    pane.lastMetaJson = json;
    this.emit('pane', meta);
    this._schedulePersist();
  }
}

