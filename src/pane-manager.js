import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildRemoteSpawnSpec, defaultRemoteTitle, describeRemoteTarget, normalizeRemoteTarget } from './remote-terminals.js';
import { OscScanner, TERMINAL_COLOR_REPLIES } from './osc.js';
import { programStatusMeta, screenHints, PROGRAM_STATUS_QUERY_REPLY, PROGRAM_STATUS_CHILD_ID_RE } from './program-status.js';
import { executableKey, resolveSpawnExecutable } from './catalog.js';
import { detectState } from './manifest.js';
import { selectForegroundAgent, detectAgentFromSignals, identifyProcess } from './identity.js';
import {
  resolveShell,
  buildSpawnSpec,
  resolveWorkingDirectory,
  quotePowerShellLiteral,
  quoteFish,
  isFishShell,
} from './shell.js';
import { discoverShellProfiles, findShellProfile, publicShellProfile } from './shell-profiles.js';
import { CommandMarkScanner } from './command-marks.js';
import {
  ensureShellIntegrationScripts,
  syncClinkUserScript,
  detectClink,
  isClinkAutorunActive,
} from './shell-integration.js';
import { ProcessSampler } from './processes.js';
import { discoverProjectSessions, isPathInsideProject } from './sessions.js';
import {
  findExternalSessionResume,
  findOpenCodeSessionResume,
  readCodexSessionsAsync,
} from './agent-sessions.js';
import { embitNeedsInit, embitMagpieRuntimeEnv, readEmbitSessions, readEmbitSessionsAsync } from './embit.js';
import { KittyGraphicsBridge } from './kitty.js';
import { HerdrChannel } from './herdr-channel.js';
import { ensureAgentSplitExtension, hasAgentSplitExtension } from './omp-pi.js';
import { prepareAgentMcpConfig, resolveAgentConfigDir, describeOpenCodeInjection } from './agent-mcp-config.js';
import {
  cleanResumeId,
  embitResumeId,
  prepareAgentSession,
  buildResumeArgs,
  maybeTrackClaudeForkSession,
  maybeTrackOpenCodeSession,
} from './agents/session-refs.js';
import { launchArgsFor, mcpLaunchArgs, mcpInjectionWarning } from './agents/registry.js';
import { applyMcpInjection, restoreMcpInjection } from './agents/mcp-injection.js';
import { modelLaunchArgs, routeRoleModel, routeRoleModelSync } from './capabilities/router.js';
import { serializeTerminalSnapshotWithInfo } from './terminal-snapshot.js';
import { renameSyncWithRetry, sleepSync } from './file-store.js';
import { createAsciinemaRecorder } from './asciinema.js';
import {
  MAX_PANES,
  MAX_PANES_LIMIT,
  MAX_TOTAL_PANES,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  MIN_COLS,
  MAX_COLS,
  MIN_ROWS,
  MAX_ROWS,
  REPLAY_CHAR_LIMIT,
} from './constants.js';

const require = createRequire(import.meta.url);
let ptyModule = null;
let HeadlessTerminal = null;

function nodePty() {
  if (!ptyModule) {
    const loaded = require('node-pty');
    ptyModule = loaded?.spawn ? loaded : loaded?.default || loaded;
  }
  return ptyModule;
}

function headlessTerminalClass() {
  if (!HeadlessTerminal) {
    const loaded = require('@xterm/headless');
    HeadlessTerminal = loaded?.Terminal || loaded?.default?.Terminal || loaded?.default;
  }
  return HeadlessTerminal;
}

const EMPTY_LIST = Object.freeze([]);
const EMPTY_OSC_EVENTS = Object.freeze({
  title: null,
  progress: null,
  cwd: null,
  colorQueries: EMPTY_LIST,
  clipboardWrites: EMPTY_LIST,
  clipboardReads: EMPTY_LIST,
});
// Agents whose session reference can be restored via CLI arguments.
const RESUMABLE_SESSION_AGENTS = new Set(['pi', 'omp', 'embit', 'claude', 'codex', 'opencode']);
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const MAX_PROGRAM_STATUS_CHILDREN = 16;
const DELEGATE_CLAIM_TTL_MS = 60 * 1000;
const DELEGATE_CLAIM_MAX_TTL_MS = 5 * 60 * 1000;
const PANE_HISTORY_VERSION = 1;
const PANE_HISTORY_MAX_LINES = 1000;
const PANE_HISTORY_MAX_CHARS = 192 * 1024;
const PANE_HISTORY_MAX_FILE_BYTES = 2 * 1024 * 1024;
const PANE_HISTORY_MARKER = '\x1b[0;2m── [AgentSplit] 上次会话输出已恢复 ──\x1b[0m\r\n';
const PANE_STATE_LOCK_REFRESH_MS = 30000;
const PANE_STATE_LOCK_STALE_MS = 120000;
const SESSION_TRACK_BASE_DELAY_MS = 1200;
const SESSION_TRACK_MAX_DELAY_MS = 15000;
const SESSION_TRACK_MAX_ATTEMPTS = 80;
const CODEX_LAUNCH_GROUP_MS = 5000;

function sessionTrackDelay(attempts) {
  const count = Math.max(0, Math.trunc(Number(attempts) || 0));
  return Math.min(
    SESSION_TRACK_MAX_DELAY_MS,
    Math.round(SESSION_TRACK_BASE_DELAY_MS * 1.35 ** Math.min(count, 20)),
  );
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}


function codexSessionRef(pane) {
  if (pane.requestedAdapterId !== 'codex') return null;
  return [pane.agentSession, pane.resumeSession, pane.exitedSession].find(
    (ref) => ref?.agent === 'codex' && cleanResumeId(ref),
  ) || null;
}

// Tracking reads rollouts oldest first. Reserve one per unresolved earlier
// launch in the same batch, using pane insertion order to break time ties.
function selectCodexRollout(pane, panes, sessions, platform) {
  const claimed = new Set();
  const pending = [];
  let cutoff = Infinity;
  for (const other of panes) {
    if (other.deleted) continue;
    for (const ref of [other.agentSession, other.resumeSession, other.exitedSession]) {
      if (ref?.agent === 'codex' && cleanResumeId(ref)) claimed.add(ref.id);
    }
    if (other.requestedAdapterId !== 'codex' || !samePaneDirectory(platform, other.cwd, pane.cwd)) continue;
    const offset = other.startedAt - pane.startedAt;
    // An idle pane can poll for minutes. A later batch owns its own files.
    if (offset > CODEX_LAUNCH_GROUP_MS) cutoff = Math.min(cutoff, other.startedAt);
    if (offset < -CODEX_LAUNCH_GROUP_MS || offset > 0 || !other.running || codexSessionRef(other)) continue;
    if (other.codexSessionAttempts >= SESSION_TRACK_MAX_ATTEMPTS && !other.codexSessionCheckInFlight) continue;
    pending.push(other);
  }
  pending.sort((a, b) => a.startedAt - b.startedAt);
  let owner = 0;
  for (const session of sessions) {
    if (session.createdAt >= cutoff || !pending[owner]) break;
    if (claimed.has(session.sessionId) || session.createdAt < pending[owner].startedAt) continue;
    if (pending[owner] === pane) return session;
    owner++;
  }
  return null;
}

function samePaneDirectory(platform, left, right) {
  const normalize = (value) => {
    const text = path.resolve(String(value || '')).replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? text.toLowerCase() : text;
  };
  return normalize(left) === normalize(right);
}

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
    const executableCache =
      options.executableCache && typeof options.executableCache === 'object'
        ? options.executableCache
        : { results: new Map(), indexes: new Map() };
    if (!executableCache.results) executableCache.results = new Map();
    if (!executableCache.indexes) executableCache.indexes = new Map();
    this.shell =
      options.shell || resolveShell({ env: this.env, platform: this.platform, cache: executableCache });
    this.shellProfiles =
      Array.isArray(options.shellProfiles) && options.shellProfiles.length
        ? options.shellProfiles
        : discoverShellProfiles({
            shell: this.shell,
            env: this.env,
            platform: this.platform,
            cache: executableCache,
          });
    this.shellAutoIntegration = options.shellAutoIntegration === true;
    this.autoRestartPanes = options.autoRestartPanes === true;
    this.shellIntegrationInfo = options.shellIntegrationInfo || null;
    this.shellIntegrationFiles = Array.isArray(this.shellIntegrationInfo?.files)
      ? this.shellIntegrationInfo.files
      : null;
    const rawMaxPanes = Number(options.maxPanes ?? this.env.AGENTSPLIT_MAX_PANES ?? MAX_PANES);
    this.maxPanes = Math.min(
      MAX_PANES_LIMIT,
      Math.max(1, Number.isFinite(rawMaxPanes) ? Math.floor(rawMaxPanes) : MAX_PANES),
    );
    const rawMaxTotalPanes = Number(
      options.maxTotalPanes ?? this.env.AGENTSPLIT_MAX_TOTAL_PANES ?? this.maxPanes * 4,
    );
    this.maxTotalPanes = Math.min(
      MAX_TOTAL_PANES,
      Math.max(
        this.maxPanes,
        Number.isFinite(rawMaxTotalPanes) ? Math.floor(rawMaxTotalPanes) : this.maxPanes * 4,
      ),
    );
    this.idleSettleMs = Math.max(0, Number(options.idleSettleMs ?? this.env.AGENTSPLIT_IDLE_SETTLE_MS ?? 600));
    this.evalDebounceMs = Math.max(0, Number(options.evalDebounceMs ?? 60));
    this.terminalScrollback = clampInt(options.terminalScrollback, 1000, 50000, 8000);
    // Coalesce PTY output before feeding the headless mirror so high-throughput
    // programs do not trigger one parser write per PTY read.
    const rawHeadlessFlushMs = Number(
      options.headlessFlushMs ?? this.env.AGENTSPLIT_HEADLESS_FLUSH_MS ?? 12,
    );
    this.headlessFlushMs = Number.isFinite(rawHeadlessFlushMs)
      ? Math.max(0, Math.min(500, rawHeadlessFlushMs))
      : 12;
    this.headlessFlushChars = Math.max(
      4096,
      Number(options.headlessFlushChars ?? 256 * 1024) || 256 * 1024,
    );
    const rawHeadlessMaxPending = Number(
      options.headlessMaxPendingChars ?? this.env.AGENTSPLIT_HEADLESS_MAX_PENDING_CHARS ?? 2 * 1024 * 1024,
    );
    this.headlessMaxPendingChars = Number.isFinite(rawHeadlessMaxPending)
      ? Math.max(4096, Math.min(64 * 1024 * 1024, Math.round(rawHeadlessMaxPending)))
      : 2 * 1024 * 1024;
    this.headlessResumeWatermark = Math.floor(this.headlessMaxPendingChars / 2);
    this.replayLimit = Math.max(4096, Number(options.replayLimit || REPLAY_CHAR_LIMIT));
    const rawReplayChunkLimit = Number(
      options.replayChunkLimit ?? this.env.AGENTSPLIT_REPLAY_CHUNK_LIMIT ?? 2048,
    );
    this.replayChunkLimit = Number.isFinite(rawReplayChunkLimit)
      ? Math.max(64, Math.min(100000, Math.round(rawReplayChunkLimit)))
      : 2048;
    const rawCastMaxBytes = Number(options.castMaxBytes ?? this.env.AGENTSPLIT_CAST_MAX_BYTES ?? 4 * 1024 * 1024);
    this.castMaxBytes = Number.isFinite(rawCastMaxBytes)
      ? Math.max(64 * 1024, Math.min(64 * 1024 * 1024, Math.round(rawCastMaxBytes)))
      : 4 * 1024 * 1024;
    const rawCastMaxFrames = Number(options.castMaxFrames ?? this.env.AGENTSPLIT_CAST_MAX_FRAMES ?? 200000);
    this.castMaxFrames = Number.isFinite(rawCastMaxFrames)
      ? Math.max(1000, Math.min(2_000_000, Math.round(rawCastMaxFrames)))
      : 200000;
    this.panes = new Map();
    this.seq = 0;
    this.shellSeq = 0;
    this.closed = false;
    this.lastFastRefreshAt = 0;
    // PID -> expiry for processes that belonged to recently closed/exited
    // panes; they must not briefly surface as external sessions while dying.
    this.recentPanePids = new Map();
    this.paneStateFile = options.paneStateFile ? path.resolve(options.paneStateFile) : null;
    this.restorePaneHistory = options.restorePaneHistory === true;
    this.opencodeRun = typeof options.opencodeRun === 'function' ? options.opencodeRun : null;
    this.persistTimer = null;
    this.lastPersistedJson = null;
    this.paneStateLockFile = this.paneStateFile ? `${this.paneStateFile}.lock` : null;
    this.paneStateLockToken = crypto.randomUUID();
    this.paneStateLockHeld = false;
    this.paneStateLockTimer = null;
    this.paneStateLockWarned = false;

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
        // Only read PEB cwd for processes that can be an agent candidate.
        cwdNeed: (proc) => {
          try {
            return Boolean(identifyProcess(proc, this.runtime.catalog.index));
          } catch {
            return false;
          }
        },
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

  setClientPresence(active) {
    if (this.ownsSampler) this.sampler.setSuspended?.(!active);
  }

  _writePaneStateLock(flag) {
    const payload = JSON.stringify({ pid: process.pid, token: this.paneStateLockToken, updatedAt: Date.now() });
    fs.writeFileSync(this.paneStateLockFile, payload, { encoding: 'utf8', mode: 0o600, flag });
  }

  _refreshPaneStateLock() {
    // Renew the lease by touching mtime only. Never replace the canonical lock
    // file: a former owner resuming after a takeover must not be able to
    // overwrite the new owner's lock with its own token.
    const current = this._readPaneStateLock();
    if (!current || current.invalid || current.token !== this.paneStateLockToken) return false;
    const now = new Date();
    try {
      fs.utimesSync(this.paneStateLockFile, now, now);
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      throw err;
    }
    return this._readPaneStateLock()?.token === this.paneStateLockToken;
  }

  _readPaneStateLock() {
    let stat;
    try {
      stat = fs.statSync(this.paneStateLockFile);
    } catch (err) {
      return err?.code === 'ENOENT' ? null : { invalid: true, mtimeMs: 0 };
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.paneStateLockFile, 'utf8'));
      if (!data || typeof data !== 'object') return { invalid: true, mtimeMs: stat.mtimeMs };
      return { ...data, mtimeMs: stat.mtimeMs };
    } catch {
      return { invalid: true, mtimeMs: stat.mtimeMs };
    }
  }

  _paneStateLockIsStale(lock) {
    if (!lock) return true;
    const mtimeMs = Number(lock.mtimeMs) || 0;
    if (lock.invalid) {
      // An unreadable lock may just be mid-replacement; only take over once it
      // has stayed unreadable past the stale window.
      return Date.now() - mtimeMs > PANE_STATE_LOCK_STALE_MS;
    }
    if (!processAlive(Number(lock.pid))) return true;
    // Owners refresh the lock periodically, so an old mtime means a crashed
    // owner whose PID has since been reused.
    return Date.now() - mtimeMs > PANE_STATE_LOCK_STALE_MS;
  }

  _discardStalePaneStateLock(staleLock) {
    const quarantine = `${this.paneStateLockFile}.stale-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.renameSync(this.paneStateLockFile, quarantine);
    } catch (err) {
      // A peer already moved or released the lock; retry exclusive creation.
      return err?.code === 'ENOENT';
    }
    // Re-check the quarantined lock itself: the owner may have renewed its
    // lease after we inspected the canonical path but before the rename.
    let moved = null;
    let movedMtimeMs = 0;
    try {
      movedMtimeMs = fs.statSync(quarantine).mtimeMs;
      moved = JSON.parse(fs.readFileSync(quarantine, 'utf8'));
    } catch {
      // unreadable or partially written lock
    }
    let matches = false;
    if (moved && typeof moved === 'object') {
      const sameOwner =
        !staleLock?.invalid &&
        moved.token === staleLock?.token &&
        moved.pid === staleLock?.pid;
      matches = sameOwner && this._paneStateLockIsStale({ ...moved, mtimeMs: movedMtimeMs });
    } else {
      matches =
        Boolean(staleLock?.invalid) &&
        movedMtimeMs > 0 &&
        Date.now() - movedMtimeMs > PANE_STATE_LOCK_STALE_MS;
    }
    if (!matches) {
      // A peer replaced or refreshed the lock between inspection and rename;
      // restore the live lock atomically when the canonical path is still empty.
      try {
        fs.linkSync(quarantine, this.paneStateLockFile);
      } catch {
        // Another contender already owns the lock path.
      }
    }
    try {
      fs.rmSync(quarantine, { force: true });
    } catch {
      // Best-effort cleanup; never hide a successful lock acquisition.
    }
    return matches;
  }

  _demotePaneStateLock() {
    clearInterval(this.paneStateLockTimer);
    this.paneStateLockTimer = null;
    this.paneStateLockHeld = false;
    if (!this.paneStateLockWarned) {
      this.paneStateLockWarned = true;
      this.logger?.warn?.('[agentsplit] pane state lock was taken over by another instance; restore/persist disabled');
    }
  }

  /**
   * Only one process may restore/write a given panes.json and its history
   * directory; others run without persistence until the lock is released.
   */
  _ownsPaneState() {
    if (!this.paneStateFile) return false;
    if (this.paneStateLockHeld) {
      // A suspended process can have its lock declared stale and taken over;
      // verify ownership and renew an aging lease before every write instead
      // of trusting the flag.
      const current = this._readPaneStateLock();
      if (!current || current.invalid || current.token !== this.paneStateLockToken) {
        this._demotePaneStateLock();
        return false;
      }
      const mtimeMs = Number(current.mtimeMs) || 0;
      if (Date.now() - mtimeMs >= PANE_STATE_LOCK_REFRESH_MS) {
        let renewed = false;
        try {
          renewed = this._refreshPaneStateLock();
        } catch {
          renewed = false;
        }
        const latest = this._readPaneStateLock();
        if (!latest || latest.invalid || latest.token !== this.paneStateLockToken) {
          this._demotePaneStateLock();
          return false;
        }
        if (!renewed && Date.now() - (Number(latest.mtimeMs) || 0) >= PANE_STATE_LOCK_STALE_MS) {
          // The lease has already expired and renewal failed; do not write.
          this._demotePaneStateLock();
          return false;
        }
      }
      return true;
    }
    if (this.closed) return false;
    try {
      fs.mkdirSync(path.dirname(this.paneStateLockFile), { recursive: true });
    } catch {
      // writeFileSync below reports the real error
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        this._writePaneStateLock('wx');
        const written = this._readPaneStateLock();
        if (written?.token !== this.paneStateLockToken) return false;
        this.paneStateLockHeld = true;
        this.paneStateLockWarned = false;
        this.paneStateLockTimer = setInterval(() => {
          try {
            if (!this._refreshPaneStateLock()) this._demotePaneStateLock();
          } catch {
            // the next refresh retries
          }
        }, PANE_STATE_LOCK_REFRESH_MS);
        this.paneStateLockTimer.unref?.();
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          this.logger?.warn?.(`[agentsplit] could not lock pane state: ${err.message}`);
          return false;
        }
      }
      const current = this._readPaneStateLock();
      if (!this._paneStateLockIsStale(current)) break;
      if (!this._discardStalePaneStateLock(current)) break;
    }
    if (!this.paneStateLockWarned) {
      this.paneStateLockWarned = true;
      this.logger?.warn?.('[agentsplit] pane state is in use by another AgentSplit instance; restore/persist disabled');
    }
    return false;
  }

  _releasePaneStateLock() {
    clearInterval(this.paneStateLockTimer);
    this.paneStateLockTimer = null;
    if (!this.paneStateLockHeld) return;
    this.paneStateLockHeld = false;
    try {
      if (this._readPaneStateLock()?.token === this.paneStateLockToken) {
        fs.rmSync(this.paneStateLockFile, { force: true });
      }
    } catch {
      // a stale lock is detected by the next owner
    }
  }

  _clearPersistedPanes() {
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (!this._ownsPaneState()) return;
    for (const file of [this.paneStateFile, `${this.paneStateFile}.bak`]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // ignore cleanup errors; shutdown still terminates panes
      }
    }
    this._clearPaneHistory();
    this.lastPersistedJson = null;
  }

  _paneHistoryDir() {
    return this.paneStateFile ? path.join(path.dirname(this.paneStateFile), 'pane-history') : '';
  }

  _paneHistoryFile(paneId) {
    if (!/^p\d+$/.test(String(paneId || ''))) return '';
    const dir = this._paneHistoryDir();
    return dir ? path.join(dir, `${paneId}.json`) : '';
  }

  _clearPaneHistory() {
    const dir = this._paneHistoryDir();
    if (!dir || !this._ownsPaneState()) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // history is best-effort
    }
  }

  _removePaneHistory(paneId) {
    const file = this._paneHistoryFile(paneId);
    if (!file || !this._ownsPaneState()) return;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // ignore cleanup failures
    }
  }

  _consumePaneHistory(paneId) {
    this._removePaneHistory(paneId);
  }

  _capturePaneHistory(pane) {
    if (!pane || pane.deleted || !pane.term) return null;
    const replayBudget = Math.max(2048, this.replayLimit - 4096);
    const charLimit = Math.min(PANE_HISTORY_MAX_CHARS, replayBudget);
    try {
      const snapshot = serializeTerminalSnapshotWithInfo(pane.term, {
        maxLines: Math.min(this.terminalScrollback, PANE_HISTORY_MAX_LINES),
        maxChars: charLimit,
        mainScreenOnly: true,
        endWithNewline: true,
      });
      if (!snapshot?.data || !snapshot.lineCount) return null;
      const data = `${snapshot.data}${PANE_HISTORY_MARKER}`;
      if (data.length > replayBudget) return null;
      return {
        version: PANE_HISTORY_VERSION,
        paneId: pane.id,
        ...(pane.requestedAdapterId === 'codex' ? { codexSessionId: codexSessionRef(pane)?.id || null } : {}),
        cwd: pane.cwd,
        title: pane.title,
        savedAt: Date.now(),
        lineCount: snapshot.lineCount,
        omitted: snapshot.omitted,
        data,
      };
    } catch {
      return null;
    }
  }

  _savePaneHistory() {
    if (!this._ownsPaneState()) return;
    const dir = this._paneHistoryDir();
    if (!this.restorePaneHistory) {
      this._clearPaneHistory();
      return;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      return;
    }
    const expected = new Set();
    for (const pane of this.panes.values()) {
      if (pane.deleted) continue;
      const file = this._paneHistoryFile(pane.id);
      if (!file) continue;
      const history = this._capturePaneHistory(pane);
      if (!history) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // ignore
        }
        continue;
      }
      const temp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify(history), { encoding: 'utf8', mode: 0o600 });
        renameSyncWithRetry(temp, file);
        expected.add(path.basename(file));
      } catch (err) {
        try {
          fs.rmSync(temp, { force: true });
        } catch {
          // ignore
        }
        this.logger?.warn?.(`[agentsplit] could not save pane history for ${pane.id}: ${err.message}`);
      }
    }
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith('.json')) continue;
        if (expected.has(entry.name)) continue;
        fs.rmSync(path.join(dir, entry.name), { force: true });
      }
    } catch {
      // ignore stale cleanup failures
    }
  }

  _readPaneHistory(paneId, cwd) {
    const file = this._paneHistoryFile(paneId);
    if (!file) return null;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > PANE_HISTORY_MAX_FILE_BYTES) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || parsed.version !== PANE_HISTORY_VERSION) return null;
      if (parsed.paneId !== paneId) return null;
      if (!samePaneDirectory(this.platform, parsed.cwd, cwd)) return null;
      if (typeof parsed.data !== 'string' || !parsed.data) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  _applyRestoredHistory(pane, history) {
    if (!pane?.term || !history || history.version !== PANE_HISTORY_VERSION) return false;
    if (history.paneId !== pane.id) return false;
    if (!samePaneDirectory(this.platform, history.cwd, pane.cwd)) return false;
    // Pane IDs can be reused, and the state and terminal snapshot files are
    // written separately. Never prepend an unverified Codex conversation.
    if (pane.requestedAdapterId === 'codex' || Object.hasOwn(history, 'codexSessionId')) {
      if (!history.codexSessionId || history.codexSessionId !== codexSessionRef(pane)?.id) return false;
    }
    const data = history.data;
    if (typeof data !== 'string' || !data) return false;
    if (data.length > Math.max(2048, this.replayLimit - 1024)) return false;
    pane.seq = 1;
    pane.replay = [{ seq: 1, data }];
    pane.replayChars = data.length;
    this._queueHeadlessWrite(pane, data);
    return true;
  }

  close({ clearPanes = false } = {}) {
    if (this.closed) return;
    if (clearPanes) {
      this._clearPersistedPanes();
    } else {
      this._savePersistedPanes();
      if (this.restorePaneHistory) this._savePaneHistory();
      else this._clearPaneHistory();
    }
    this.closed = true;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    for (const pane of Array.from(this.panes.values())) {
      this._destroyPane(pane, { emit: false, keepHistory: true });
    }
    this.panes.clear();
    this._releasePaneStateLock();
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

  listShellProfiles() {
    return this.shellProfiles.map(publicShellProfile).filter(Boolean);
  }

  resolveShellProfile(profileId) {
    const id = typeof profileId === 'string' && profileId.trim() ? profileId.trim() : 'default';
    const profile = findShellProfile(this.shellProfiles, id);
    if (!profile) throw httpError(400, `未知的 Shell 类型：${id}`, 'UNKNOWN_SHELL_PROFILE');
    return profile;
  }

  setRestorePaneHistory(enabled) {
    this.restorePaneHistory = enabled === true;
    if (!this.restorePaneHistory) this._clearPaneHistory();
    return this.restorePaneHistory;
  }

  setTerminalScrollback(value) {
    this.terminalScrollback = clampInt(value, 1000, 50000, this.terminalScrollback);
    for (const pane of this.panes.values()) {
      if (!pane.term) continue;
      try {
        pane.term.options.scrollback = this.terminalScrollback;
      } catch {
        // Keep the active PTY usable if the mirror rejects an option update.
      }
    }
    return this.terminalScrollback;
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
  _collectPaneProcessTreePids(rootPid) {
    const result = [];
    const snapshot = this.sampler?.snapshot;
    if (!Number.isInteger(rootPid) || rootPid <= 0 || !snapshot || !snapshot.size) return result;
    const children = new Map();
    for (const proc of snapshot.values()) {
      if (!proc || !Number.isInteger(proc.pid)) continue;
      if (!children.has(proc.ppid)) children.set(proc.ppid, []);
      children.get(proc.ppid).push(proc);
    }
    const rootCreatedAt = Number(snapshot.get(rootPid)?.createdAt) || 0;
    const queue = (children.get(rootPid) || []).map((proc) => ({ proc, parentCreatedAt: rootCreatedAt }));
    const visited = new Set();
    for (let head = 0; head < queue.length; head += 1) {
      const { proc, parentCreatedAt } = queue[head];
      const pid = proc.pid;
      if (pid === rootPid || visited.has(pid)) continue;
      visited.add(pid);
      const createdAt = Number(proc.createdAt) || 0;
      // A child older than its parent means the parent PID was reused; ppid
      // links are not reliable on Windows.
      if (createdAt && parentCreatedAt && createdAt + 1000 < parentCreatedAt) continue;
      result.push(pid);
      for (const child of children.get(pid) || []) queue.push({ proc: child, parentCreatedAt: createdAt });
    }
    return result;
  }

  /** Descendants that are safe to signal: requires a fresh snapshot that still shows this pane's root process. */
  _killablePaneDescendants(pane, rootPid) {
    const sampler = this.sampler;
    if (!sampler?.enabled || !sampler.updatedAt) return EMPTY_LIST;
    const maxAge = Math.max(5000, (Number(sampler.intervalMs) || 0) * 3);
    if (Date.now() - sampler.updatedAt > maxAge) return EMPTY_LIST;
    const root = sampler.snapshot?.get(rootPid);
    if (!root) return EMPTY_LIST;
    const startedAt = Number(pane?.startedAt) || 0;
    const rootCreatedAt = Number(root.createdAt) || 0;
    if (startedAt && rootCreatedAt && Math.abs(rootCreatedAt - startedAt) > 10000) return EMPTY_LIST;
    if (startedAt && sampler.updatedAt < startedAt) return EMPTY_LIST;
    return this._collectPaneProcessTreePids(rootPid);
  }

  _rememberPaneProcessTree(pane) {
    if (!pane || !pane.rootPid) return;
    const now = Date.now();
    for (const [pid, expiry] of this.recentPanePids) {
      if (expiry <= now) this.recentPanePids.delete(pid);
    }
    const expiresAt = now + 15000;
    this.recentPanePids.set(pane.rootPid, expiresAt);
    for (const pid of this._collectPaneProcessTreePids(pane.rootPid)) {
      this.recentPanePids.set(pid, expiresAt);
    }
  }

  _terminatePaneProcess(pane, proc) {
    if (!proc) return;
    const pid = Number(proc.pid || 0);
    if (!Number.isInteger(pid) || pid <= 0) {
      try {
        proc.kill?.();
      } catch {
        // ignore
      }
      return;
    }
    // node-pty must perform its own ConPTY teardown here. Killing the shell
    // process first (for example with taskkill /T) removes node-pty's native
    // handle before ClosePseudoConsole runs, leaving conhost.exe and its pipes
    // alive and preventing the app/test process from exiting.
    const descendants = this._killablePaneDescendants(pane, pid);
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGHUP');
      } catch {
        // Process may not be a group leader; fall back below.
      }
    }
    try {
      proc.kill?.();
    } catch {
      // ignore
    }
    // Kill any detached descendants tracked by the process sampler as well.
    for (const childPid of descendants) {
      try {
        process.kill(childPid);
      } catch {
        // child may already have exited
      }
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

  /** Session IDs already owned/resumed by AgentSplit panes. */
  claimedSessionIds() {
    const claimed = new Set();
    for (const pane of this.panes.values()) {
      if (!pane || pane.deleted) continue;
      const id = codexSessionRef(pane)?.id || cleanResumeId(pane.agentSession) || cleanResumeId(pane.resumeSession);
      if (id) claimed.add(id);
    }
    return claimed;
  }

  _externalResumeScope({ cwd, projectPath } = {}) {
    let target;
    try {
      target = resolveWorkingDirectory(cwd, this.defaultCwd);
    } catch (err) {
      throw httpError(400, err?.message || '工作目录不存在', 'INVALID_DIR');
    }
    if (projectPath) {
      let projectRoot;
      try {
        projectRoot = resolveWorkingDirectory(projectPath, this.defaultCwd);
      } catch {
        projectRoot = '';
      }
      if (projectRoot && !isPathInsideProject(target, projectRoot, { platform: this.platform })) {
        return { available: false, reason: 'outside-project' };
      }
    }
    return { target };
  }

  /**
   * Look up the latest Claude Code / Codex session created by an external
   * agent process so it can be continued inside a new AgentSplit pane.
   */
  resolveExternalSessionResume({ agentId, cwd, startedAt, projectPath } = {}) {
    const agent = String(agentId || '').trim();
    if (agent !== 'claude' && agent !== 'codex') {
      return { available: false, reason: 'unsupported-agent' };
    }
    const scope = this._externalResumeScope({ cwd, projectPath });
    if (scope.available === false) return scope;
    const start = Number(startedAt);
    const found = findExternalSessionResume({
      adapterId: agent,
      cwd: scope.target,
      startedAt: Number.isFinite(start) && start > 0 ? start : 0,
      env: this.env,
      now: Date.now(),
      claimedSessionIds: this.claimedSessionIds(),
    });
    if (!found) return { available: false };
    return { available: true, ...found };
  }

  /** Async external session lookup that also supports OpenCode's CLI listing. */
  async resolveExternalSessionResumeAsync({ agentId, cwd, startedAt, projectPath } = {}) {
    const agent = String(agentId || '').trim();
    if (agent !== 'opencode') {
      return this.resolveExternalSessionResume({ agentId, cwd, startedAt, projectPath });
    }
    const scope = this._externalResumeScope({ cwd, projectPath });
    if (scope.available === false) return scope;
    const adapter = this.runtime.catalog?.byId?.get?.('opencode');
    const executable = this.env.AGENTSPLIT_OPENCODE || adapter?.executablePath || adapter?.command || 'opencode';
    const start = Number(startedAt);
    const found = await findOpenCodeSessionResume({
      cwd: scope.target,
      startedAt: Number.isFinite(start) && start > 0 ? start : 0,
      env: this.env,
      claimedSessionIds: this.claimedSessionIds(),
      executable,
      timeout: 20000,
      run: this.opencodeRun,
    });
    if (!found) return { available: false };
    return { available: true, ...found };
  }

  // ---------------------------------------------------------------- spawn

  _projectKey(projectPath) {
    const text = typeof projectPath === 'string' ? projectPath.trim() : '';
    if (!text) return '';
    let resolved = path.resolve(text);
    if (this.platform === 'win32') resolved = resolved.toLowerCase();
    return resolved;
  }

  spawn(input = {}, spawnOptions = {}) {
    if (this.closed) throw httpError(503, '服务正在关闭');
    const projectPath =
      typeof input.projectPath === 'string' && input.projectPath.trim() ? path.resolve(input.projectPath) : '';
    const projectKey = this._projectKey(projectPath);
    let projectPaneCount = 0;
    for (const existing of this.panes.values()) {
      if (!existing.deleted && this._projectKey(existing.projectPath) === projectKey) projectPaneCount += 1;
    }
    if (projectPaneCount >= this.maxPanes) {
      throw httpError(409, `该工程最多只能打开 ${this.maxPanes} 个窗格，请先关闭一个窗格`, 'MAX_PANES');
    }
    if (this.panes.size >= this.maxTotalPanes) {
      throw httpError(409, `全局最多只能同时打开 ${this.maxTotalPanes} 个窗格，请先关闭一个窗格`, 'MAX_PANES');
    }
    let cwd;
    try {
      cwd = resolveWorkingDirectory(typeof input.cwd === 'string' ? input.cwd : '', this.defaultCwd);
    } catch (err) {
      throw httpError(400, err?.message || '工作目录不存在', 'INVALID_DIR');
    }
    const requested = input.adapterId == null || input.adapterId === '' ? 'shell' : String(input.adapterId);
    const adapter = requested === 'shell' ? null : this.runtime.catalog.byId.get(requested);
    if (requested !== 'shell' && !adapter) throw httpError(400, `未知的智能体：${requested}`);
    if (adapter && !adapter.executablePath) {
      throw httpError(
        400,
        `未检测到 ${adapter.name || adapter.id} 可执行文件，请先安装或检查 PATH`,
        'AGENT_NOT_INSTALLED',
      );
    }
    let remote = null;
    if (input.remote !== undefined && input.remote !== null && input.remote !== '') {
      if (requested !== 'shell') {
        throw httpError(400, '远程工作区仅支持 shell 窗格', 'REMOTE_REQUIRES_SHELL');
      }
      if (typeof input.remote !== 'object' || Array.isArray(input.remote)) {
        throw httpError(400, '远程目标格式无效', 'INVALID_REMOTE');
      }
      remote = normalizeRemoteTarget(input.remote);
    }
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
      else if (remote) title = defaultRemoteTitle(remote);
      else title = `终端 ${++this.shellSeq}`;
    }
    let resumeSession = null;
    if (RESUMABLE_SESSION_AGENTS.has(requested) && input.resumeSession && typeof input.resumeSession === 'object') {
      const sessionPath = typeof input.resumeSession.path === 'string' && input.resumeSession.path ? input.resumeSession.path : null;
      const sessionId =
        requested === 'embit'
          ? embitResumeId(input.resumeSession) || null
          : typeof input.resumeSession.id === 'string' && input.resumeSession.id
            ? input.resumeSession.id
            : null;
      if (sessionPath || sessionId) {
        resumeSession = {
          agent: requested,
          path: sessionPath,
          id: sessionId,
          source: typeof input.resumeSession.source === 'string' ? input.resumeSession.source.slice(0, 60) : null,
          fork: requested === 'claude' && input.resumeSession.fork === true,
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
    const initialCommandText =
      typeof input.initialCommand === 'string' && input.initialCommand.trim() ? input.initialCommand.trim() : '';
    if (initialCommandText && requested !== 'shell') {
      throw httpError(400, '仅 shell 窗格支持 initialCommand', 'INITIAL_COMMAND_UNSUPPORTED');
    }
    if (initialCommandText && remote) {
      throw httpError(400, '远程窗格不支持 initialCommand', 'INITIAL_COMMAND_UNSUPPORTED');
    }
    if (initialCommandText.length > 2000) {
      throw httpError(400, 'initialCommand 最多 2000 个字符', 'INITIAL_COMMAND_TOO_LONG');
    }
    const initialCommand = initialCommandText || null;
    const shellProfile =
      requested === 'shell'
        ? this.resolveShellProfile(input.shellProfileId)
        : findShellProfile(this.shellProfiles, 'default') || this.shellProfiles[0] || null;
    const role = typeof input.role === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(input.role) ? input.role : null;
    let modelHint = null;
    if (input.modelHint && typeof input.modelHint === 'object' && !Array.isArray(input.modelHint)) {
      modelHint = {
        role: typeof input.modelHint.role === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(input.modelHint.role)
          ? input.modelHint.role
          : role,
        model: typeof input.modelHint.model === 'string' && input.modelHint.model.trim()
          ? input.modelHint.model.trim().slice(0, 200)
          : null,
        source: typeof input.modelHint.source === 'string' ? input.modelHint.source.slice(0, 40) : 'request',
      };
    } else if (typeof input.model === 'string' && input.model.trim()) {
      modelHint = { role, model: input.model.trim().slice(0, 200), source: 'request' };
    } else if (role || adapter) {
      const effectiveRole = role || 'executor';
      const executorModel = effectiveRole === 'reviewer'
        ? ([...this.panes.values()].find((candidate) => candidate?.role === 'executor' && candidate.modelHint?.model)?.modelHint.model || '')
        : '';
      const routed = adapter ? routeRoleModelSync({ configDir: this.runtime?.configDir, env: this.env, role: effectiveRole, adapterId: requested, executorModel }) : null;
      modelHint = routed?.model
        ? { role: effectiveRole, model: routed.model, source: routed.source || 'role-policy' }
        : { role: effectiveRole, model: null, source: 'role' };
    }

    const pane = this._newPaneRecord({
      id,
      title,
      cwd,
      projectPath,
      cols,
      rows,
      requestedAdapterId: requested,
      resumeSession,
      envOverrides: envOverrides && Object.keys(envOverrides).length ? envOverrides : null,
      initialCommand,
      shellProfile,
      remote,
    });
    this.panes.set(id, pane);
    pane.role = role;
    pane.modelHint = modelHint;
    pane.mcpInjection = this._applyMcpInjectionFor(pane, adapter);
    this._initAsciinemaRecorder(pane, { reset: true });
    try {
      this._startPaneProcess(pane, adapter);
    } catch (err) {
      this._restoreMcpInjection(pane);
      pane.deleted = true;
      this.panes.delete(id);
      pane.term?.dispose();
      throw httpError(500, `启动终端失败：${err.message}`);
    }
    if (spawnOptions.restoredHistory) {
      try {
        this._applyRestoredHistory(pane, spawnOptions.restoredHistory);
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] could not restore pane history for ${pane.id}: ${err?.message || err}`);
      }
    }
    const meta = this._buildMeta(pane);
    pane.lastMetaJson = JSON.stringify(meta);
    this.emit('pane', meta);
    this._schedulePersist();
    this._scheduleEval(pane, 40);
    // Nudge the process sampler so the first detection does not wait a whole
    // poll interval on Windows.
    setTimeout(() => {
      if (!this.closed && !pane.deleted && pane.running && !this.sampler.suspended) {
        this.sampler.refreshNow?.().catch(() => {});
      }
    }, 180).unref?.();
    return meta;
  }

  /**
   * Restore pane list saved by the previous app session. IDs/titles/cwd are
   * preserved so the client layout (stored in localStorage) lines up again;
   * resumable agent sessions are restored via their saved session reference.
   */
  _loadPersistedState() {
    for (const file of [this.paneStateFile, `${this.paneStateFile}.bak`]) {
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        // Version 2 is written only by builds that also support explicit
        // full-exit clearing. Legacy v1 state came from builds that restored
        // panes unexpectedly after a full exit, so ignore it on upgrade.
        if (!data || typeof data !== 'object' || data.version !== 2 || !Array.isArray(data.panes)) continue;
        if (file !== this.paneStateFile) this.logger?.warn?.('[agentsplit] recovered pane state from backup');
        return data;
      } catch {
        // try the next candidate
      }
    }
    return null;
  }

  restorePersistedPanes() {
    if (!this._ownsPaneState()) return 0;
    const data = this._loadPersistedState();
    if (!data) return 0;
    const entries = Array.isArray(data?.panes) ? data.panes : [];
    let restored = 0;
    for (const entry of entries.slice(0, this.maxTotalPanes)) {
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
      const resumeAgent = resume && RESUMABLE_SESSION_AGENTS.has(resume.agent) ? resume.agent : null;
      let requested = typeof entry.requestedAdapterId === 'string' ? entry.requestedAdapterId : 'shell';
      if (requested === 'shell' && resumeAgent) requested = resumeAgent;
      if (requested !== 'shell' && !this.runtime.catalog.byId.has(requested)) requested = resumeAgent || 'shell';
      const savedProfileId = typeof entry.shellProfileId === 'string' ? entry.shellProfileId : 'default';
      const shellProfileId =
        requested === 'shell' && !findShellProfile(this.shellProfiles, savedProfileId) ? 'default' : savedProfileId;
      const history = this.restorePaneHistory ? this._readPaneHistory(entry.id, cwd) : null;
      try {
        this.spawn(
          {
            adapterId: requested,
            cwd,
            projectPath: typeof entry.projectPath === 'string' ? entry.projectPath : '',
            title: typeof entry.title === 'string' ? entry.title : '',
            resumeSession: resumeAgent && requested === resumeAgent ? resume : null,
            initialCommand:
              requested === 'shell' && typeof entry.initialCommand === 'string' ? entry.initialCommand : null,
            shellProfileId,
            remote: entry.remote && typeof entry.remote === 'object' ? entry.remote : null,
          },
          { id: entry.id, restoredHistory: history },
        );
        if (history) this._consumePaneHistory(entry.id);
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
        const codexRef = codexSessionRef(pane);
        const session = codexRef || pane.agentSession;
        const identityAgent = codexRef?.agent || pane.identity.agentId;
        const resumeAgent = RESUMABLE_SESSION_AGENTS.has(identityAgent)
          ? identityAgent
          : RESUMABLE_SESSION_AGENTS.has(session?.agent)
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
        } else {
          const fallback = [pane.resumeSession, pane.exitedSession].find(
            (candidate) => candidate && (candidate.path || candidate.id),
          );
          if (fallback) {
            resumeSession = {
              agent: fallback.agent || null,
              path: fallback.path || null,
              id: fallback.id || null,
              source: fallback.source || null,
            };
          }
        }
        return {
          id: pane.id,
          title: pane.title,
          cwd: pane.cwd,
          projectPath: pane.projectPath || null,
          requestedAdapterId: pane.requestedAdapterId,
          shellProfileId: pane.requestedAdapterId === 'shell' ? pane.shellProfile?.id || 'default' : null,
          resumeSession,
          initialCommand: pane.initialCommand || null,
          remote: pane.remote || null,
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
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (!this._ownsPaneState()) return;
    const payload = JSON.stringify({ version: 2, panes: this._persistedPaneEntries() }, null, 2);
    if (payload === this.lastPersistedJson) return;
    const temp = `${this.paneStateFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.paneStateFile), { recursive: true });
      fs.writeFileSync(temp, payload, { mode: 0o600 });
      try {
        if (fs.existsSync(this.paneStateFile)) fs.copyFileSync(this.paneStateFile, `${this.paneStateFile}.bak`);
      } catch {
        // backup is best-effort
      }
      renameSyncWithRetry(temp, this.paneStateFile);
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
    projectPath = '',
    cols,
    rows,
    requestedAdapterId,
    restarts = 0,
    resumeSession = null,
    envOverrides = null,
    initialCommand = null,
    shellProfile = null,
    remote = null,
  }) {
    const now = Date.now();
    return {
      id,
      title,
      cwd,
      projectPath: projectPath || '',
      cols,
      rows,
      requestedAdapterId,
      shellProfile: shellProfile || null,
      remote: remote || null,
      inputLocked: false,
      lastInputClientId: null,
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
      programStatus: null,
      agentSession: null,
      resumeSession: resumeSession || null,
      exitedSession: null,
      envOverrides,
      embitSessionBaseline: null,
      lastEmbitSessionCheck: 0,
      embitSessionAttempts: 0,
      embitSessionCheckInFlight: false,
      lastCodexSessionCheck: 0,
      codexSessionAttempts: 0,
      codexSessionCheckInFlight: false,
      reportProcessSeen: false,
      autoRestartTimer: null,
      autoRestartAttempts: 0,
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
      lastInputAt: 0,
      exitedAt: 0,
      quickExitRetried: false,
      pendingIdle: null,
      evalTimer: null,
      evalAt: 0,
      delegateClaimAt: 0,
      delegateClaimTtlMs: DELEGATE_CLAIM_TTL_MS,
      delegateClaimTimer: null,
      headlessPending: '',
      headlessQueue: [],
      headlessFlushTimer: null,
      headlessWriting: false,
      headlessWritingChars: 0,
      headlessPaused: false,
      evalAfterFlush: false,
      commandScanner: new CommandMarkScanner(),
      commandMarks: [],
      commandMarkSeq: 0,
      pendingCommandMark: null,
      activeCommandMark: null,
      lastCommandMark: null,
      asciinema: null,
      lastMetaJson: '',
    };
  }

  _quoteArg(value) {
    const text = String(value || '');
    if (!text) return '';
    if (this.shell.kind === 'powershell') {
      // PowerShell expands $ and backticks inside double quotes; single
      // quotes keep session paths/IDs with those characters literal.
      return quotePowerShellLiteral(text);
    }
    if (this.shell.kind === 'cmd') {
      return `"${text.replace(/"/g, '""')}"`;
    }
    if (isFishShell(this.shell)) return quoteFish(text);
    return `'${text.replace(/'/g, `'\\''`)}'`;
  }

  _quoteExecutable(value) {
    const exe = String(value || '');
    if (!exe) return '';
    if (this.shell.kind === 'powershell') {
      // Always use the call operator with a single-quoted path so spaces,
      // dollar signs, apostrophes and other PowerShell metacharacters work.
      return `& ${quotePowerShellLiteral(exe)}`;
    }
    if (this.shell.kind === 'cmd') {
      // Quoting is always safe in cmd and protects spaces and metacharacters.
      return `"${exe}"`;
    }
    if (isFishShell(this.shell)) return quoteFish(exe);
    return `'${exe.replace(/'/g, `'\\''`)}'`;
  }

  /** Lazily materialize the per-user MCP config files used by agent launches. */
  _agentMcp() {
    if (this.agentMcpConfig !== undefined) return this.agentMcpConfig;
    this.agentMcpError = null;
    try {
      const home = this.env.USERPROFILE || this.env.HOME || os.homedir();
      const configDir = this.runtime?.configDir || this.env.AGENTSPLIT_HOME || path.join(home, '.agentsplit');
      const codexHome = this.env.CODEX_HOME ? path.resolve(this.env.CODEX_HOME) : path.join(home, '.codex');
      this.agentMcpConfig = prepareAgentMcpConfig({ env: this.env, configDir, codexHome });
    } catch (error) {
      this.agentMcpConfig = null;
      this.agentMcpError = error?.message || String(error);
      this.logger?.warn?.(`[agentsplit] 无法生成 AgentSplit MCP 配置：${this.agentMcpError}`);
    }
    return this.agentMcpConfig;
  }

  /** Warning shown on pane metadata when MCP tools could not be injected into an agent launch. */
  _mcpWarningFor(adapterId) {
    return mcpInjectionWarning(adapterId, this._agentMcp(), this.agentMcpError);
  }

  /** CLI flags that expose AgentSplit tools to supported agents for this run only. */
  _agentMcpLaunchArgs(adapterId, cwd = '') {
    return mcpLaunchArgs(adapterId, this._agentMcp(), (value) => this._quoteArg(value), { projectPath: cwd });
  }

  _applyMcpInjectionFor(pane, adapter) {
    if (!adapter || !['pi', 'embit'].includes(adapter.id)) return null;
    const config = this._agentMcp();
    if (!config?.spec) return null;
    try {
      const configDir = this.runtime?.configDir || resolveAgentConfigDir({ env: this.env });
      const result = applyMcpInjection({
        agentId: adapter.id,
        adapter,
        cwd: pane.cwd,
        projectPath: pane.projectPath || '',
        env: this.env,
        configDir,
        server: { command: config.spec.command, args: config.spec.args, env: config.spec.env },
      });
      if (result?.skipped) config.mergeErrors = { ...(config.mergeErrors || {}), [adapter.id]: result.reason };
      else if (result?.active) config.merge = { ...(config.merge || {}), [adapter.id]: result };
      return result?.active ? result : null;
    } catch (err) {
      const message = err?.message || String(err);
      pane.mcpWarning = `${adapter.id} MCP 注入失败：${message}`;
      config.mergeErrors = { ...(config.mergeErrors || {}), [adapter.id]: message };
      return null;
    }
  }

  _restoreMcpInjection(pane) {
    const injection = pane?.mcpInjection;
    if (!injection?.recordFile) return;
    pane.mcpInjection = null;
    try {
      const result = restoreMcpInjection({ recordFile: injection.recordFile });
      if (result.conflicts?.length) {
        this.logger?.warn?.(`[agentsplit] MCP 配置在运行期间被修改，未还原：${injection.recordFile}`);
      }
    } catch (err) {
      this.logger?.warn?.(`[agentsplit] 还原 MCP 配置失败：${err?.message || err}`);
    }
  }

  async roleModel(role, { adapterId = null, executorModel = '' } = {}) {
    const configDir = this.runtime?.configDir || resolveAgentConfigDir({ env: this.env });
    return routeRoleModel({ configDir, env: this.env, role, adapterId, executorModel });
  }

  _expandLaunch(adapter, cwd = this.defaultCwd, pane = null) {
    if (!adapter) return null;
    const executable = adapter.executablePath;
    let base = null;
    if (executable && adapter.launchTemplate) {
      base = adapter.launchTemplate.replaceAll('{executable}', this._quoteExecutable(executable));
    } else {
      const command = String(adapter.command || '').trim();
      const raw = String(adapter.launch || command || '').trim();
      if (!raw) return null;
      // When the launcher was not given extra arguments, execute the resolved
      // path with proper quoting instead of the raw (possibly spaced) command.
      base = executable && command && raw === command ? this._quoteExecutable(executable) : raw;
    }
    const extra = launchArgsFor(adapter, {
      cwd,
      projectPath: pane?.projectPath || cwd,
      sessionId: pane?.agentSession?.id || '',
      model: pane?.modelHint?.model || '',
    });
    if (!extra.length) return base;
    return `${base} ${extra.map((arg) => this._quoteArg(arg)).join(' ')}`;
  }

  _launchCommandFor(adapter, cwd = this.defaultCwd, pane = null) {
    if (!adapter) return null;
    let launch = this._expandLaunch(adapter, cwd, pane);
    if (!launch) return null;
    // Codex needs its profile flag before a `resume <id>` subcommand; Claude
    // and OMP flags go at the end so variadic options cannot swallow them.
    if (adapter.id === 'codex') {
      const codexModel = modelLaunchArgs('codex', pane?.modelHint?.model || '');
      if (codexModel.length) launch = `${launch} ${codexModel.map((arg) => this._quoteArg(arg)).join(' ')}`;
      const codexArgs = this._agentMcpLaunchArgs('codex');
      if (codexArgs) launch = `${launch} ${codexArgs}`;
    }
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
    // Resume the previous agent session on restart using saved session
    // references (Pi/OMP extensions, Embit index, Claude session-id, Codex rollout).
    const resume = pane?.resumeSession;
    if (resume) {
      const pathExists = Boolean(
        typeof resume.path === 'string' && path.isAbsolute(resume.path) && fs.existsSync(resume.path),
      );
      const resumeArgs = buildResumeArgs(adapter, resume, pane, { pathExists });
      if (resumeArgs.length) launch = `${launch} ${this._formatResumeArgs(resumeArgs)}`;
    } else if (adapter.id === 'claude' && pane?.claudeSessionId) {
      launch = `${launch} --session-id ${this._quoteArg(pane.claudeSessionId)}`;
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
    if (adapter.id !== 'codex') {
      const modelArgs = modelLaunchArgs(adapter.id, pane?.modelHint?.model || '');
      if (modelArgs.length) launch = `${launch} ${modelArgs.map((arg) => this._quoteArg(arg)).join(' ')}`;
      const mcpArgs = this._agentMcpLaunchArgs(adapter.id, cwd);
      if (mcpArgs) launch = `${launch} ${mcpArgs}`;
    }
    return launch;
  }

  _formatResumeArgs(args) {
    if (args.length === 1 && typeof args[0] === 'string' && args[0].includes('=')) {
      const eq = args[0].indexOf('=');
      return `${args[0].slice(0, eq + 1)}${this._quoteArg(args[0].slice(eq + 1))}`;
    }
    return args.map((arg, index) => index === 0 || (typeof arg === 'string' && (arg.startsWith('-') || arg === 'resume')) ? String(arg) : this._quoteArg(arg)).join(' ');
  }

  _captureEmbitSessionIds(adapter, cwd) {
    if (!adapter?.executablePath) return new Set();
    try {
      const sessions = readEmbitSessions(adapter.executablePath, cwd, this.env, { limit: 50 });
      return new Set(sessions.map((session) => session.sessionId));
    } catch {
      return new Set();
    }
  }

  _prepareAgentSession(pane, adapter) {
    prepareAgentSession(pane, adapter);
  }

  _maybeTrackOpenCodeSession(pane) {
    maybeTrackOpenCodeSession(this, pane);
  }

  _maybeTrackClaudeForkSession(pane) {
    maybeTrackClaudeForkSession(this, pane, { maxAttempts: SESSION_TRACK_MAX_ATTEMPTS, delay: sessionTrackDelay });
  }

  _maybeTrackCodexSession(pane) {
    if (!pane || pane.deleted || !pane.running) return;
    if (pane.requestedAdapterId !== 'codex') return;
    if (codexSessionRef(pane)) return;
    if (pane.codexSessionCheckInFlight) return;
    const startedAt = Number(pane.startedAt) || 0;
    if (!startedAt) return;
    const now = Date.now();
    const attempts = Number(pane.codexSessionAttempts) || 0;
    if (attempts >= SESSION_TRACK_MAX_ATTEMPTS) return;
    if (now - (Number(pane.lastCodexSessionCheck) || 0) < sessionTrackDelay(attempts)) return;
    const token = {};
    pane.lastCodexSessionCheck = now;
    pane.codexSessionAttempts = attempts + 1;
    pane.codexSessionCheckInFlight = token;
    const cwd = pane.cwd;
    let sinceMs = startedAt;
    for (const other of this.panes.values()) {
      if (!other.running || other.deleted || other.requestedAdapterId !== 'codex' || codexSessionRef(other)) continue;
      if (other.startedAt < startedAt - CODEX_LAUNCH_GROUP_MS || other.startedAt >= sinceMs) continue;
      if (samePaneDirectory(this.platform, cwd, other.cwd)) sinceMs = other.startedAt;
    }
    return readCodexSessionsAsync(cwd, this.env, {
      limit: MAX_TOTAL_PANES * 2,
      sinceMs,
      paneTracking: true,
      now,
    })
      .then((sessions) => {
        if (this.closed || pane.deleted || !pane.running) return;
        if (Number(pane.startedAt) !== startedAt || pane.codexSessionCheckInFlight !== token) return;
        if (codexSessionRef(pane) || !samePaneDirectory(this.platform, cwd, pane.cwd)) return;
        const candidate = selectCodexRollout(pane, this.panes.values(), sessions, this.platform);
        if (!candidate) return;
        const id = cleanResumeId({ id: candidate.sessionId });
        if (!id) return;
        pane.agentSession = {
          agent: 'codex',
          id,
          path: candidate.path || null,
          source: 'codex:rollout',
          updatedAt: now,
        };
        pane.resumeSession = null;
        this._schedulePersist();
        this._emitPane(pane);
      })
      .catch(() => {})
      .finally(() => {
        if (pane.codexSessionCheckInFlight === token) pane.codexSessionCheckInFlight = false;
      });
  }

  _hasOtherEmbitPaneInDirectory(pane) {
    // With multiple Embit panes in the same directory, assigning new session
    // index entries to panes would be ambiguous; leave the previous session
    // untouched instead of resuming the wrong conversation.
    for (const other of this.panes.values()) {
      if (other === pane || other.deleted || !other.running) continue;
      if (!samePaneDirectory(this.platform, other.cwd, pane.cwd)) continue;
      if (
        other.identity?.agentId === 'embit' ||
        other.requestedAdapterId === 'embit' ||
        other.agentSession?.agent === 'embit'
      ) {
        return true;
      }
    }
    return false;
  }

  _maybeTrackEmbitSession(pane) {
    if (!pane || pane.deleted || !pane.running) return;
    const embitAdapter = this.runtime.catalog?.byId?.get?.('embit');
    if (!embitAdapter?.executablePath) return;
    const isEmbit =
      pane.identity?.agentId === 'embit' ||
      pane.requestedAdapterId === 'embit' ||
      pane.agentSession?.agent === 'embit';
    if (!isEmbit) return;
    if (pane.agentSession?.agent === 'embit' && cleanResumeId(pane.agentSession)) return;
    if (pane.embitSessionCheckInFlight) return;
    const now = Date.now();
    const attempts = Number(pane.embitSessionAttempts) || 0;
    if (attempts >= SESSION_TRACK_MAX_ATTEMPTS) return;
    if (now - (Number(pane.lastEmbitSessionCheck) || 0) < sessionTrackDelay(attempts)) return;
    if (this._hasOtherEmbitPaneInDirectory(pane)) return;
    const startedAt = Number(pane.startedAt) || 0;
    const token = {};
    pane.lastEmbitSessionCheck = now;
    pane.embitSessionAttempts = attempts + 1;
    pane.embitSessionCheckInFlight = token;
    return readEmbitSessionsAsync(embitAdapter.executablePath, pane.cwd, this.env, { limit: 30 })
      .then((sessions) => {
        if (this.closed || pane.deleted || !pane.running) return;
        if (Number(pane.startedAt) !== startedAt) return;
        if (pane.agentSession?.agent === 'embit' && cleanResumeId(pane.agentSession)) return;
        if (this._hasOtherEmbitPaneInDirectory(pane)) return;
        if (!sessions.length) return;
        const baseline = pane.embitSessionBaseline instanceof Set ? pane.embitSessionBaseline : new Set();
        const currentId = pane.agentSession?.agent === 'embit' ? pane.agentSession.id : null;
        const candidate = sessions.find(
          (session) =>
            !baseline.has(session.sessionId) &&
            session.sessionId !== currentId &&
            (!session.updatedAt || !startedAt || session.updatedAt >= startedAt - 5000),
        );
        if (!candidate) return;
        pane.agentSession = {
          agent: 'embit',
          id: candidate.sessionId,
          path: candidate.sessionDir || null,
          source: 'embit:session-index',
          updatedAt: now,
        };
        pane.resumeSession = null;
        this._schedulePersist();
        this._emitPane(pane);
      })
      .catch(() => {})
      .finally(() => {
        if (pane.embitSessionCheckInFlight === token) pane.embitSessionCheckInFlight = false;
      });
  }

  _startPaneProcess(pane, adapter) {
    this._prepareAgentSession(pane, adapter);
    pane.mcpWarning = adapter?.id ? this._mcpWarningFor(adapter.id) : null;
    if (adapter?.id === 'embit') {
      const resumeId = embitResumeId(pane.resumeSession);
      if (resumeId) {
        pane.agentSession = {
          agent: 'embit',
          id: resumeId,
          path: pane.resumeSession?.path || null,
          source: pane.resumeSession?.source || 'embit:session-index',
          updatedAt: Date.now(),
        };
      }
      pane.embitSessionBaseline = this._captureEmbitSessionIds(adapter, pane.cwd);
      pane.lastEmbitSessionCheck = 0;
      pane.embitSessionAttempts = 0;
      pane.embitSessionCheckInFlight = false;
    }
    let launchCommand = this._launchCommandFor(adapter, pane.cwd, pane);
    if (!launchCommand && !adapter && pane.initialCommand) launchCommand = pane.initialCommand;
    if (!adapter && pane.remote) launchCommand = describeRemoteTarget(pane.remote);
    pane.launchCommand = launchCommand || null;
    this._initAsciinemaRecorder(pane);
    if (pane.asciinema) {
      try {
        pane.asciinema.setMeta({ command: pane.launchCommand || '', title: pane.terminalTitle || pane.title || '' });
      } catch {
        // ignore
      }
    }
    const spec = this._spawnSpecForPane(pane, adapter, launchCommand);
    const term = this._createHeadlessTerminal(pane.cols, pane.rows);
    let proc = null;
    let spawnError = null;
    try {
      const childEnv = {
        ...this.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        AGENTSPLIT: '1',
        AGENTSPLIT_PANE_ID: pane.id,
      };
      // Do not let a pane launched from inside OMP inherit the nested marker
      // or OMP's touch-hook NODE_OPTIONS preload (which wraps fs.openSync and
      // breaks single-instance Windows ConPTY named pipes in child Node CLIs).
      delete childEnv.OMPCODE;
      if (typeof childEnv.NODE_OPTIONS === 'string' && childEnv.NODE_OPTIONS.includes('_omp_preload')) {
        const cleaned = childEnv.NODE_OPTIONS.replace(
          /--require\s+(?:"[^"]*_omp_preload[^"]*"|'[^']*_omp_preload[^']*'|\S*_omp_preload\S*)/g,
          '',
        ).trim();
        if (cleaned) childEnv.NODE_OPTIONS = cleaned;
        else delete childEnv.NODE_OPTIONS;
      }
      if (adapter?.id === 'opencode') {
        const config = this._agentMcp();
        if (config) {
          const injection = describeOpenCodeInjection(config.spec, childEnv.OPENCODE_CONFIG_CONTENT);
          if (injection.env) Object.assign(childEnv, injection.env);
          if (injection.warning) pane.mcpWarning = injection.warning;
        }
      }
      if (pane.mcpWarning) this.logger?.warn?.(`[agentsplit] ${pane.id}: ${pane.mcpWarning}`);
      if (pane.envOverrides && typeof pane.envOverrides === 'object') {
        for (const [key, value] of Object.entries(pane.envOverrides)) {
          if (typeof value === 'string') childEnv[key] = value;
        }
      }
      if (spec.env && typeof spec.env === 'object') {
        for (const [key, value] of Object.entries(spec.env)) {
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
      // Re-apply after every overlay: envOverrides/spec.env are allowed for
      // agent credentials, but must not reintroduce daemon-host internals.
      for (const key of [
        'ELECTRON_RUN_AS_NODE',
        'AGENTSPLIT_DAEMON_CHILD',
        'AGENTSPLIT_DAEMON_CWD',
        'AGENTSPLIT_DAEMON_PORT',
        'AGENTSPLIT_MAX_PANES',
        'AGENTSPLIT_MAX_TOTAL_PANES',
      ]) {
        delete childEnv[key];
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
      const effectiveShell = adapter ? this.shell : pane.shellProfile || this.shell;
      // node-pty escapes quotes in argv with backslashes, which cmd.exe does
      // not understand. Pass cmd launch commands as one raw command line and
      // wrap it in /S quotes so cmd strips only the outer pair and keeps all
      // inner quoted paths/arguments intact.
      const spawnArgs =
        process.platform === 'win32' &&
        effectiveShell.kind === 'cmd' &&
        Array.isArray(spec.args) &&
        spec.args.length === 2 &&
        spec.args[0] === '/K'
          ? `/s /K "${spec.args[1]}"`
          : spec.args;
      const ptyBackoffsMs = [35, 90];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          proc = nodePty().spawn(resolveSpawnExecutable(spec.file, this.env), spawnArgs, {
            name: 'xterm-256color',
            cols: pane.cols,
            rows: pane.rows,
            cwd: pane.cwd,
            env: childEnv,
          });
          spawnError = null;
          break;
        } catch (err) {
          spawnError = err;
          if (attempt < 2) {
            this.logger?.warn?.(
              `[agentsplit] PTY spawn failed for ${pane.id} (attempt ${attempt + 1}/3): ${err?.message || err}; retrying`,
            );
            sleepSync(ptyBackoffsMs[attempt] || 60);
          }
        }
      }
      if (!proc) throw spawnError;
    } catch (err) {
      term.dispose();
      throw err;
    }
    pane.term = term;
    pane.proc = proc;
    pane.rootPid = proc.pid;
    pane.running = true;
    pane.exitCode = null;
    pane.exitedAt = 0;
    pane.startedAt = Date.now();
    pane.processInfo = null;

    // node-pty rethrows socket errors unless another listener is attached;
    // teardown can legitimately emit EPIPE/EOF on Windows.
    proc.on('error', (err) => {
      if (pane.deleted || pane.proc !== proc) return;
      this.logger?.warn?.(`[agentsplit] pane PTY error (${pane.id}): ${err?.message || err}`);
    });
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
        this._onExit(pane, event, proc);
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] pane exit handler failed: ${err?.message || err}`);
        if (!pane.deleted) {
          pane.proc = null;
          this._releaseExitedPty(proc);
          pane.running = false;
          pane.exitCode = event?.exitCode ?? -1;
          this._clearTimers(pane);
          this._setStatus(pane, 'exited', 'none', null, false);
          this._emitPane(pane);
        }
      }
    });
  }

  _createHeadlessTerminal(cols, rows) {
    return new (headlessTerminalClass())({
      cols,
      rows,
      // Match the renderer so replay snapshots retain the configured history.
      scrollback: this.terminalScrollback,
      allowProposedApi: true,
    });
  }

  // ---------------------------------------------------------------- output

  _shellIntegrationScriptFiles() {
    if (!Array.isArray(this.shellIntegrationFiles)) {
      const result = ensureShellIntegrationScripts(this.runtime?.configDir || this.env.AGENTSPLIT_HOME);
      this.shellIntegrationInfo = result;
      this.shellIntegrationFiles = Array.isArray(result?.files) ? result.files : [];
    }
    return this.shellIntegrationFiles;
  }

  _shellIntegrationInfo() {
    if (!this.shellIntegrationInfo) {
      this.shellIntegrationInfo = ensureShellIntegrationScripts(this.runtime?.configDir || this.env.AGENTSPLIT_HOME);
    }
    if (!Array.isArray(this.shellIntegrationFiles)) {
      this.shellIntegrationFiles = Array.isArray(this.shellIntegrationInfo?.files)
        ? this.shellIntegrationInfo.files
        : [];
    }
    return this.shellIntegrationInfo;
  }

  _initAsciinemaRecorder(pane, { reset = false } = {}) {
    if (!pane || pane.deleted) return null;
    if (pane.asciinema && !reset) return pane.asciinema;
    if (pane.asciinema && typeof pane.asciinema.close === 'function') {
      try {
        pane.asciinema.close();
      } catch {
        // ignore recorder close errors
      }
    }
    pane.asciinema = createAsciinemaRecorder({
      cols: pane.cols || DEFAULT_COLS,
      rows: pane.rows || DEFAULT_ROWS,
      startedAtMs: Date.now(),
      command: pane.launchCommand || '',
      title: pane.terminalTitle || pane.title || '',
      maxBytes: this.castMaxBytes,
      maxFrames: this.castMaxFrames,
    });
    return pane.asciinema;
  }

  _recordAsciinemaOutput(pane, data) {
    if (!pane || pane.deleted || typeof data !== 'string' || !data) return;
    const recorder = this._initAsciinemaRecorder(pane);
    if (!recorder) return;
    try {
      recorder.setMeta({
        command: pane.launchCommand || '',
        title: pane.terminalTitle || pane.title || '',
      });
      recorder.recordOutput(data, Date.now());
    } catch {
      // Recording must never break PTY output flow.
    }
  }

  exportAsciicast(paneId) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    const recorder = pane.asciinema || this._initAsciinemaRecorder(pane);
    if (recorder) {
      try {
        recorder.setMeta({
          command: pane.launchCommand || '',
          title: pane.terminalTitle || pane.title || '',
        });
        recorder.resize(pane.cols || DEFAULT_COLS, pane.rows || DEFAULT_ROWS);
      } catch {
        // ignore metadata sync errors
      }
    }
    const snapshot = recorder && typeof recorder.snapshot === 'function'
      ? recorder.snapshot()
      : { frames: [], width: pane.cols || DEFAULT_COLS, height: pane.rows || DEFAULT_ROWS, startedAtMs: Date.now() };
    return {
      pane: this._buildMeta(pane),
      recording: {
        ...snapshot,
        width: snapshot.width || pane.cols || DEFAULT_COLS,
        height: snapshot.height || pane.rows || DEFAULT_ROWS,
        command: snapshot.command || pane.launchCommand || '',
        title: snapshot.title || pane.terminalTitle || pane.title || '',
      },
    };
  }
  _spawnSpecForPane(pane, adapter, launchCommand) {
    if (pane.remote && !adapter) {
      return buildRemoteSpawnSpec(pane.remote, { env: this.env });
    }
    const effectiveShell = adapter ? this.shell : pane.shellProfile || this.shell;
    let shellIntegration = null;
    if (!adapter && effectiveShell.kind === 'cmd') {
      if (this.shellAutoIntegration) {
        const clinkLauncher = detectClink({ env: this.env });
        if (clinkLauncher) {
          syncClinkUserScript({ enabled: true, env: this.env });
          if (!isClinkAutorunActive(clinkLauncher, { env: this.env, platform: this.platform })) {
            shellIntegration = { clinkLauncher };
          }
        }
      } else {
        syncClinkUserScript({ enabled: false, env: this.env });
      }
    }
    if (!adapter && !launchCommand && this.shellAutoIntegration) {
      if (effectiveShell.kind === 'powershell') {
        const files = this._shellIntegrationScriptFiles();
        const scriptPath = files.find((file) => /\.ps1$/i.test(file)) || '';
        if (scriptPath) shellIntegration = { scriptPath };
      } else if (effectiveShell.kind === 'fish' || effectiveShell.basename === 'fish') {
        const info = this._shellIntegrationInfo();
        if (info.fishScript) shellIntegration = { kind: 'fish', scriptPath: info.fishScript };
      } else if (effectiveShell.kind === 'posix') {
        const files = this._shellIntegrationScriptFiles();
        const info = this._shellIntegrationInfo();
        const scriptPath = files.find((file) => /agentsplit-posix\.sh$/i.test(file)) || '';
        const shellName = String(effectiveShell.basename || path.basename(effectiveShell.executable || ''))
          .toLowerCase()
          .replace(/\.(exe|cmd|bat|com)$/i, '');
        const posixPath = (value) => String(value || '').replace(/\\/g, '/');
        if (shellName === 'bash' && info.bashBootstrap && scriptPath) {
          shellIntegration = {
            kind: 'bash',
            scriptPath: posixPath(scriptPath),
            bootstrapPath: posixPath(info.bashBootstrap),
          };
        } else if (shellName === 'zsh' && info.zshDir && scriptPath) {
          shellIntegration = {
            kind: 'zsh',
            scriptPath: posixPath(scriptPath),
            zdotdir: posixPath(info.zshDir),
          };
        }
      }
    }
    return buildSpawnSpec(effectiveShell, launchCommand, { env: this.env, shellIntegration });
  }

  _updatePaneCwd(pane, rawCwd) {
    if (!pane || pane.deleted || typeof rawCwd !== 'string') return false;
    const candidate = rawCwd.trim();
    if (!candidate || candidate.length > 1024 || /[\x00-\x1f\x7f]/.test(candidate)) return false;
    let resolved;
    try {
      resolved = path.resolve(candidate);
    } catch {
      return false;
    }
    if (samePaneDirectory(this.platform, resolved, pane.cwd)) return false;
    try {
      if (!fs.statSync(resolved).isDirectory()) return false;
    } catch {
      return false;
    }
    // Legacy panes without project ownership inherit their original directory
    // before cwd changes, so moving directories cannot detach them from the
    // workspace. Explicit projectPath ownership is preserved; the updated cwd
    // still drives relative file links, new splits and persisted state.
    if (!pane.projectPath) pane.projectPath = pane.cwd;
    pane.cwd = resolved;
    this._emitPane(pane);
    this._scheduleEval(pane, 40);
    return true;
  }

  _onData(pane, data) {
    const now = Date.now();
    pane.lastOutputAt = now;
    const hasEsc = data.includes('\x1b');

    const oscPending = Boolean(pane.osc.pending);
    const oscEvents =
      oscPending || (hasEsc && (data.includes('\x1b]') || data.endsWith('\x1b')))
        ? pane.osc.push(data)
        : EMPTY_OSC_EVENTS;
    if (oscEvents.title !== null) pane.terminalTitle = oscEvents.title;
    if (oscEvents.progress !== null) pane.progress = oscEvents.progress;
    if (oscEvents.cwd) this._updatePaneCwd(pane, oscEvents.cwd);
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
    if (oscEvents.programStatusQueries && pane.proc) {
      for (let i = 0; i < oscEvents.programStatusQueries; i += 1) {
        try {
          pane.proc.write(PROGRAM_STATUS_QUERY_REPLY);
        } catch {
          // PTY may have exited.
        }
      }
    }
    for (const report of oscEvents.programStatuses || EMPTY_LIST) {
      this._applyProgramStatusReport(pane, report);
    }

    // Translate Kitty graphics APC sequences into iTerm2 inline images so the
    // renderer can display them; reply to Kitty queries over PTY input.
    let displayData = data;
    let kittyResponses = EMPTY_LIST;
    if (
      pane.kitty.pending ||
      pane.kitty.apcActive ||
      pane.kitty.transfer ||
      pane.kitty.discardApc ||
      (hasEsc && (data.includes('\x1b_') || data.endsWith('\x1b')))
    ) {
      const kittyEvents = pane.kitty.push(data);
      displayData = kittyEvents.data;
      kittyResponses = kittyEvents.responses || EMPTY_LIST;
    }
    if (kittyResponses.length && pane.proc) {
      for (const reply of kittyResponses) {
        try {
          pane.proc.write(reply);
        } catch {
          // PTY may have exited.
        }
      }
    }
    if (!displayData) {
      this._scheduleEval(pane, this.evalDebounceMs);
      return;
    }

    // Append to replay ring buffer.
    const seq = ++pane.seq;
    pane.replay.push({ seq, data: displayData });
    pane.replayChars += displayData.length;
    while (
      pane.replay.length > 1 &&
      (pane.replayChars > this.replayLimit || pane.replay.length > this.replayChunkLimit)
    ) {
      const dropped = pane.replay.shift();
      pane.replayChars -= dropped.data.length;
    }
    if (pane.replay.length === 1 && pane.replayChars > this.replayLimit) {
      const only = pane.replay[0];
      const sliced = only.data.slice(-this.replayLimit);
      pane.replayChars = sliced.length;
      pane.replay[0] = { seq: only.seq, data: sliced, sliced: true };
    }

    if (!pane.commandScanner) pane.commandScanner = new CommandMarkScanner();
    const displayEsc =
      displayData === data
        ? hasEsc && (data.includes('\x1b]') || data.endsWith('\x1b'))
        : displayData.includes('\x1b]') || displayData.endsWith('\x1b');
    if (!pane.commandScanner.pending && !displayEsc) {
      this._queueHeadlessWrite(pane, displayData);
    } else {
      this._enqueueHeadlessOps(pane, pane.commandScanner.push(displayData));
    }
    this._recordAsciinemaOutput(pane, displayData);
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

  /** Plain-text tail of a pane's mirror buffer (scrollback + visible rows) for agents. */
  getScreenText(paneId, { lines = 120 } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted) return null;
    if (!pane.term) return { text: '', totalLines: 0, truncated: false };
    const buf = pane.term.buffer.active;
    const total = buf.length;
    const limit = Math.max(1, Math.min(2000, Number.isFinite(lines) ? Math.floor(lines) : 120));
    // Unused rows below the output must not consume the caller's line budget.
    const out = [];
    let start = total;
    while (start > 0 && out.length < limit) {
      const line = buf.getLine(--start)?.translateToString(true) ?? '';
      if (line || out.length) out.push(line);
    }
    return { text: out.reverse().join('\n'), totalLines: total, truncated: start > 0 };
  }

  getReplay(paneId, afterSeq) {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    const seq = pane.seq;
    const replay = Array.isArray(pane.replay) ? pane.replay : [];
    const replayData = () => replay.map((chunk) => chunk.data).join('');
    const truncatedReplay = () => {
      // The client missed chunks that already fell out of the ring buffer.
      // Prefer a deterministic ANSI screen snapshot of the server mirror;
      // otherwise reset and replay everything still retained.
      // The mirror is written asynchronously and may lag behind the replay
      // buffer by one coalescing window. Avoid serving a stale screen snapshot.
      const mirrorReady =
        !pane.headlessPending &&
        !pane.headlessWriting &&
        !(Array.isArray(pane.headlessQueue) && pane.headlessQueue.length);
      const snapshot = pane.term && mirrorReady
        ? serializeTerminalSnapshotWithInfo(pane.term, { maxLines: this.terminalScrollback + pane.rows })
        : null;
      if (snapshot?.data) {
        const commandMarks = this._commandMarksForSnapshot(
          pane,
          snapshot.startLine,
          snapshot.lineCount,
          snapshot.omitted,
        );
        return {
          data: snapshot.data,
          seq,
          reset: true,
          truncated: true,
          snapshot: true,
          ...(commandMarks.length ? { commandMarks } : {}),
        };
      }
      return {
        data: replayData(),
        seq,
        reset: true,
        truncated: true,
      };
    };
    const afterNumber =
      afterSeq === null || afterSeq === undefined || afterSeq === ''
        ? Number.NaN
        : Number(afterSeq);
    const hasAfter = Number.isFinite(afterNumber) && afterNumber >= 0;
    if (!hasAfter) {
      const first = replay[0];
      const baseline = Number.isFinite(Number(pane.restartSeq)) ? Number(pane.restartSeq) + 1 : 1;
      const incomplete = Boolean(first && (first.sliced || Number(first.seq) > baseline));
      if (incomplete) return truncatedReplay();
      return {
        data: replayData(),
        seq,
        reset: true,
        truncated: false,
      };
    }
    const after = afterNumber;
    // Pane restarts clear the replay buffer without resetting seq. A client
    // re-attaching with a seq at or before the restart boundary still has the
    // pre-restart screen and must be reset instead of appending to stale output.
    const crossedRestart = Number.isFinite(pane.restartSeq) && after <= pane.restartSeq;
    if (crossedRestart && !replay.length) {
      return { data: '', seq, reset: true, truncated: false };
    }
    if (!crossedRestart && after === seq) return { data: '', seq, reset: false, truncated: false };
    if (!crossedRestart && after > seq) {
      // The client cursor is ahead of this stream: the pane's history was
      // restored with a fresh sequence (or the pane was recreated). Its screen
      // cannot be trusted, so reset and replay whatever the server retains.
      const first = replay[0];
      if (first && (first.sliced || Number(first.seq) > 1)) return truncatedReplay();
      return { data: replayData(), seq, reset: true, truncated: false };
    }
    const first = replay[0];
    const truncated = Boolean(
      first && (after + 1 < first.seq || (first.sliced && after < first.seq) || crossedRestart),
    );
    if (truncated) return truncatedReplay();
    const chunks = replay.filter((chunk) => chunk.seq > after);
    return {
      data: chunks.map((chunk) => chunk.data).join(''),
      seq,
      reset: false,
      truncated: false,
    };
  }

  // ---------------------------------------------------------------- input / resize

  write(paneId, data, { clientId = null } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted || !pane.running || !pane.proc) return false;
    if (pane.inputLocked) return false;
    if (typeof data !== 'string' || data.length === 0) return false;
    pane.lastInputAt = Date.now();
    if (clientId) pane.lastInputClientId = clientId;
    try {
      pane.proc.write(data);
      return true;
    } catch {
      return false;
    }
  }

  isInputLocked(paneId) {
    const pane = this.panes.get(paneId);
    return Boolean(pane && !pane.deleted && pane.inputLocked);
  }

  _delegateClaimPending(pane, now = Date.now()) {
    const at = Number(pane?.delegateClaimAt) || 0;
    if (!at) return false;
    const ttl = Math.max(100, Number(pane.delegateClaimTtlMs) || DELEGATE_CLAIM_TTL_MS);
    return now - at < ttl;
  }

  _clearDelegateClaim(pane) {
    if (!pane) return;
    if (pane.delegateClaimTimer) {
      clearTimeout(pane.delegateClaimTimer);
      pane.delegateClaimTimer = null;
    }
    pane.delegateClaimAt = 0; pane.delegateClaimToken = null;
  }

  /**
   * Reserve an idle agent pane for one delegation. The claim keeps concurrent
   * callers from interleaving prompts before the pane leaves idle, and expires
   * automatically if the pane never starts working.
   */
  claimIdleAgent(paneId, { ttlMs, issueToken = false } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted || !pane.running || pane.inputLocked) return false;
    const now = Date.now();
    if (this._delegateClaimPending(pane, now)) return false;
    const ttl = Math.max(100, Math.min(DELEGATE_CLAIM_MAX_TTL_MS, Number(ttlMs) || DELEGATE_CLAIM_TTL_MS));
    this._clearDelegateClaim(pane);
    pane.delegateClaimAt = now;
    pane.delegateClaimTtlMs = ttl;
    pane.delegateClaimToken = crypto.randomBytes(24).toString('hex');
    const claimAt = now;
    const timer = setTimeout(() => {
      if (pane.delegateClaimAt !== claimAt) return;
      this._clearDelegateClaim(pane);
      this._emitPane(pane);
    }, ttl);
    timer.unref?.();
    pane.delegateClaimTimer = timer;
    this._emitPane(pane);
    return issueToken ? pane.delegateClaimToken : true;
  }

  releaseDelegateClaim(paneId, token) {
    const pane = this.panes.get(paneId);
    if (!pane || !this._delegateClaimPending(pane)) return false;
    const expected = Buffer.from(typeof pane.delegateClaimToken === 'string' ? pane.delegateClaimToken : '');
    const actual = Buffer.from(typeof token === 'string' ? token : '');
    if (!expected.length || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw httpError(403, '委派认领令牌无效', 'CLAIM_TOKEN_INVALID');
    this._clearDelegateClaim(pane);
    this._emitPane(pane);
    return true;
  }

  setInputLock(paneId, locked) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted) return null;
    const next = Boolean(locked);
    if (pane.inputLocked === next) return this._buildMeta(pane);
    pane.inputLocked = next;
    // Locking a pane hands control to the user; drop any pending delegation claim.
    if (next) this._clearDelegateClaim(pane);
    this._emitPane(pane);
    return this._buildMeta(pane);
  }

  /** Clear resize ownership held by a disconnected client so others can resize. */
  releaseClientOwnership(clientId) {
    if (!clientId) return;
    for (const pane of this.panes.values()) {
      if (pane.lastInputClientId === clientId) pane.lastInputClientId = null;
    }
  }

  resize(paneId, cols, rows, { clientId = null } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane || pane.deleted) return null;
    // Multi-client coordination: the client that most recently sent input owns
    // the PTY geometry. Other clients' resize events are ignored until the
    // owner disconnects or types elsewhere, avoiding tug-of-war resizing.
    if (clientId && pane.lastInputClientId && pane.lastInputClientId !== clientId) {
      return null;
    }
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
    this._flushHeadless(pane);
    try {
      pane.term?.resize(nextCols, nextRows);
    } catch {
      // ignore
    }
    try {
      pane.asciinema?.resize?.(nextCols, nextRows);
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

  restart(paneId, { auto = false } = {}) {
    const pane = this.panes.get(paneId);
    if (!pane) throw httpError(404, '窗格不存在');
    if (pane.autoRestartTimer) {
      clearTimeout(pane.autoRestartTimer);
      pane.autoRestartTimer = null;
    }
    if (!auto) pane.autoRestartAttempts = 0;
    const codexRef = codexSessionRef(pane);
    const resumeSource = codexRef || pane.agentSession || pane.exitedSession || null;
    const resumeAgent = codexRef?.agent || pane.identity.agentId || resumeSource?.agent || null;
    const resumeSession =
      resumeSource && RESUMABLE_SESSION_AGENTS.has(resumeAgent)
        ? { ...resumeSource, agent: resumeAgent }
        : null;
    this._clearTimers(pane);
    this._resetHeadless(pane);
    this._resetCommandMarks(pane);
    this._rememberPaneProcessTree(pane);
    try {
      pane.asciinema?.close?.();
    } catch {
      // ignore
    }
    const oldProc = pane.proc;
    pane.proc = null;
    pane.running = false;
    pane.exitCode = null;
    pane.exitedAt = 0;
    pane.lastInputAt = 0;
    if (!auto) pane.quickExitRetried = false;
    if (oldProc) this._terminatePaneProcess(pane, oldProc);
    // Clear the previous run's identity only after teardown so descendant
    // termination still verifies the old root's start time.
    pane.rootPid = null;
    pane.startedAt = 0;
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
    this._initAsciinemaRecorder(pane, { reset: true });
    pane.screen = '';
    pane.screenHints = null;
    pane.terminalTitle = '';
    pane.progress = '';
    pane.processInfo = null;
    pane.agentReport = null;
    pane.programStatus = null;
    pane.programStatusChildren = null;
    pane.agentSession = null;
    pane.resumeSession = resumeSession;
    pane.exitedSession = null;
    // Keep spawn-time environment overrides across restarts: Embit panes
    // launched with a Magpie model receive model/base/key env before the
    // project config is initialized, and losing them breaks the relaunch.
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
      if (!this.closed && !pane.deleted && pane.running && !this.sampler.suspended) {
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

  _destroyPane(pane, { emit, keepHistory = false }) {
    if (pane.deleted) return;
    pane.deleted = true;
    if (!keepHistory) this._removePaneHistory(pane.id);
    this._rememberPaneProcessTree(pane);
    try {
      pane.asciinema?.close?.();
    } catch {
      // ignore
    }
    this._clearTimers(pane);
    this._resetHeadless(pane);
    this._resetCommandMarks(pane);
    const proc = pane.proc;
    pane.proc = null;
    pane.running = false;
    this.panes.delete(pane.id);
    if (proc) this._terminatePaneProcess(pane, proc);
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
    pane.evalAt = 0;
    this._clearDelegateClaim(pane);
    clearTimeout(pane.headlessFlushTimer);
    pane.headlessFlushTimer = null;
    if (pane.autoRestartTimer) {
      clearTimeout(pane.autoRestartTimer);
      pane.autoRestartTimer = null;
    }
  }

  _scheduleAutoRestart(pane) {
    if (!this.autoRestartPanes || this.closed || pane.deleted || pane.running) return;
    const exitCode = Number(pane.exitCode);
    if (!Number.isFinite(exitCode) || exitCode === 0) {
      pane.autoRestartAttempts = 0;
      return;
    }
    // A pane that stayed healthy for a while starts a fresh retry budget.
    if (pane.startedAt && Date.now() - pane.startedAt > 30000) pane.autoRestartAttempts = 0;
    if (pane.autoRestartAttempts >= 3) return;
    const delayMs = [1000, 3000, 7000][pane.autoRestartAttempts] || 7000;
    pane.autoRestartTimer = setTimeout(() => {
      pane.autoRestartTimer = null;
      if (!this.autoRestartPanes || this.closed || pane.deleted || pane.running) return;
      if (this.panes.get(pane.id) !== pane) return;
      pane.autoRestartAttempts += 1;
      try {
        this.restart(pane.id, { auto: true });
        this.logger?.warn?.(`[agentsplit] auto-restarted pane ${pane.id} after exit ${pane.exitCode}`);
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] auto-restart failed for pane ${pane.id}: ${err?.message || err}`);
        this._scheduleAutoRestart(pane);
      }
    }, delayMs);
    pane.autoRestartTimer.unref?.();
  }

  _resetHeadless(pane) {
    clearTimeout(pane.headlessFlushTimer);
    pane.headlessFlushTimer = null;
    pane.headlessPending = '';
    pane.headlessQueue = [];
    pane.headlessWriting = false;
    pane.headlessWritingChars = 0;
    pane.headlessPaused = false;
    pane.evalAfterFlush = false;
    if (pane.commandScanner) pane.commandScanner.reset();
    else pane.commandScanner = new CommandMarkScanner();
  }

  _createCommandMarkEntry(pane) {
    pane.commandMarkSeq = (Number(pane.commandMarkSeq) || 0) + 1;
    return {
      id: pane.commandMarkSeq,
      command: '',
      promptMarker: null,
      commandMarker: null,
      endMarker: null,
      promptFallbackLine: -1,
      commandFallbackLine: -1,
      endFallbackLine: -1,
      promptColumns: 0,
      promptAt: 0,
      startedAt: 0,
      endedAt: 0,
      durationMs: null,
      exitCode: null,
      running: false,
      done: false,
    };
  }

  _disposeCommandMarkEntry(entry) {
    if (!entry) return;
    for (const key of ['promptMarker', 'commandMarker', 'endMarker']) {
      try {
        entry[key]?.dispose?.();
      } catch {
        // ignore
      }
      entry[key] = null;
    }
  }

  /**
   * Close an in-flight command mark that never received its OSC 133 D (for
   * example the shell printed a new prompt after an interrupted command).
   * Keeps its end line unknown and moves it into the bounded history instead
   * of overwriting it on the next command start.
   */
  _retireActiveCommandMark(pane, now) {
    const active = pane.activeCommandMark;
    if (!active) return;
    pane.activeCommandMark = null;
    if (pane.pendingCommandMark === active) pane.pendingCommandMark = null;
    if (!active.running) {
      this._disposeCommandMarkEntry(active);
      return;
    }
    active.running = false;
    active.endedAt = now;
    active.durationMs = active.startedAt > 0 ? Math.max(0, now - active.startedAt) : null;
    if (!pane.commandMarks.includes(active)) {
      pane.commandMarks.push(active);
      while (pane.commandMarks.length > 100) {
        this._disposeCommandMarkEntry(pane.commandMarks.shift());
      }
    }
    pane.lastCommandMark = active;
  }

  _resetCommandMarks(pane) {
    if (!pane) return;
    for (const entry of pane.commandMarks || []) this._disposeCommandMarkEntry(entry);
    this._disposeCommandMarkEntry(pane.pendingCommandMark);
    this._disposeCommandMarkEntry(pane.activeCommandMark);
    pane.commandMarks = [];
    pane.pendingCommandMark = null;
    pane.activeCommandMark = null;
    pane.lastCommandMark = null;
  }

  _registerCommandMarkMarker(pane, entry, markerKey, fallbackKey, offset = 0) {
    if (entry[markerKey]) {
      try {
        entry[markerKey].dispose?.();
      } catch {
        // ignore
      }
    }
    entry[markerKey] = null;
    try {
      if (typeof pane.term?.registerMarker === 'function') entry[markerKey] = pane.term.registerMarker(offset);
    } catch {
      entry[markerKey] = null;
    }
    try {
      const buffer = pane.term?.buffer?.active;
      entry[fallbackKey] = buffer ? buffer.baseY + buffer.cursorY + offset : -1;
    } catch {
      entry[fallbackKey] = -1;
    }
  }

  _readCommandTextAtC(pane, entry) {
    try {
      const buffer = pane.term?.buffer?.active;
      if (!buffer) return { text: '', offset: 0 };
      const cursorLine = buffer.baseY + buffer.cursorY;
      const promptColumns = Math.max(0, Number(entry?.promptColumns) || 0);
      for (const offset of [0, -1]) {
        const y = cursorLine + offset;
        if (y < 0) continue;
        const line = buffer.getLine(y);
        if (!line) continue;
        const fullText = line.translateToString(true).trim();
        if (!fullText) continue;
        if (promptColumns > 0) {
          const commandText = line.translateToString(true, promptColumns).trim();
          if (commandText) return { text: commandText.slice(0, 600), offset };
        }
        return { text: fullText.slice(0, 600), offset };
      }
    } catch {
      // ignore text capture failures
    }
    return { text: '', offset: 0 };
  }

  _handleHeadlessCommandMark(pane, mark) {
    if (!pane || pane.deleted || !pane.term || !mark) return;
    const type = String(mark.kind || '').toUpperCase();
    const now = Date.now();
    try {
      if (type === 'A') {
        this._clearTransientProgramStatus(pane);
        this._retireActiveCommandMark(pane, now);
        if (pane.pendingCommandMark && !pane.pendingCommandMark.running) {
          this._disposeCommandMarkEntry(pane.pendingCommandMark);
        }
        const entry = this._createCommandMarkEntry(pane);
        entry.promptAt = now;
        this._registerCommandMarkMarker(pane, entry, 'promptMarker', 'promptFallbackLine');
        pane.pendingCommandMark = entry;
        return;
      }
      if (type === 'B') {
        if (!pane.pendingCommandMark) {
          const entry = this._createCommandMarkEntry(pane);
          entry.promptAt = now;
          this._registerCommandMarkMarker(pane, entry, 'promptMarker', 'promptFallbackLine');
          pane.pendingCommandMark = entry;
        }
        try {
          pane.pendingCommandMark.promptColumns = pane.term?.buffer?.active?.cursorX || 0;
        } catch {
          pane.pendingCommandMark.promptColumns = 0;
        }
        return;
      }
      if (type === 'C') {
        const entry = pane.pendingCommandMark || (pane.pendingCommandMark = this._createCommandMarkEntry(pane));
        if (pane.activeCommandMark && pane.activeCommandMark !== entry) {
          this._retireActiveCommandMark(pane, now);
        }
        if (!entry.promptMarker && entry.promptFallbackLine < 0) {
          entry.promptAt = entry.promptAt || now;
          this._registerCommandMarkMarker(pane, entry, 'promptMarker', 'promptFallbackLine');
        }
        const captured = this._readCommandTextAtC(pane, entry);
        entry.command = captured.text;
        entry.startedAt = now;
        entry.running = true;
        this._registerCommandMarkMarker(pane, entry, 'commandMarker', 'commandFallbackLine', captured.offset);
        pane.activeCommandMark = entry;
        return;
      }
      if (type === 'D') {
        const entry = pane.activeCommandMark || pane.pendingCommandMark;
        if (!entry) return;
        entry.endedAt = now;
        entry.running = false;
        entry.done = true;
        entry.exitCode = Number.isInteger(mark.exitCode) ? mark.exitCode : null;
        entry.durationMs = entry.startedAt > 0 ? Math.max(0, now - entry.startedAt) : null;
        this._registerCommandMarkMarker(pane, entry, 'endMarker', 'endFallbackLine');
        if (!pane.commandMarks.includes(entry)) {
          pane.commandMarks.push(entry);
          while (pane.commandMarks.length > 100) {
            this._disposeCommandMarkEntry(pane.commandMarks.shift());
          }
        }
        pane.lastCommandMark = entry;
        pane.pendingCommandMark = null;
        pane.activeCommandMark = null;
      }
    } catch {
      // Command marks are best-effort and must never break terminal parsing.
    }
  }

  _commandMarkEntryLine(entry) {
    const markerLine = (marker, fallbackKey) => {
      if (marker) {
        const line = Number(marker.line);
        return Number.isFinite(line) && line >= 0 ? line : -1;
      }
      const fallback = Number(entry?.[fallbackKey]);
      return Number.isFinite(fallback) && fallback >= 0 ? fallback : -1;
    };
    const commandLine = markerLine(entry?.commandMarker, 'commandFallbackLine');
    if (commandLine >= 0) return commandLine;
    return markerLine(entry?.promptMarker, 'promptFallbackLine');
  }

  _commandMarkEndLine(entry) {
    const marker = entry?.endMarker;
    if (marker) {
      const line = Number(marker.line);
      return Number.isFinite(line) && line >= 0 ? line : -1;
    }
    const fallback = Number(entry?.endFallbackLine);
    return Number.isFinite(fallback) && fallback >= 0 ? fallback : -1;
  }

  _commandMarksForSnapshot(pane, startLine, lineCount, omitted) {
    const entries = [...(pane.commandMarks || [])];
    if (pane.activeCommandMark && !entries.includes(pane.activeCommandMark)) entries.push(pane.activeCommandMark);
    const offset = omitted ? 1 : 0;
    return entries.map((entry) => {
      const line = this._commandMarkEntryLine(entry);
      const mapped = line >= startLine && line < startLine + lineCount ? line - startLine + offset : null;
      const endLine = this._commandMarkEndLine(entry);
      const mappedEnd =
        endLine >= startLine && endLine < startLine + lineCount ? endLine - startLine + offset : null;
      return {
        id: entry.id,
        command: entry.command,
        exitCode: entry.exitCode,
        durationMs: entry.durationMs,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        promptAt: entry.promptAt,
        running: entry.running,
        done: entry.done,
        line: mapped,
        endLine: mappedEnd,
      };
    });
  }

  // ---------------------------------------------------------------- headless mirror

  _scheduleHeadlessFlush(pane) {
    if (!pane || pane.deleted || !pane.term || pane.headlessWriting) return;
    if (this.headlessFlushMs <= 0 || pane.headlessPending.length >= this.headlessFlushChars) {
      this._flushHeadless(pane);
      return;
    }
    if (pane.headlessFlushTimer) return;
    if (!pane.headlessPending && !(Array.isArray(pane.headlessQueue) && pane.headlessQueue.length)) return;
    pane.headlessFlushTimer = setTimeout(() => {
      pane.headlessFlushTimer = null;
      this._flushHeadless(pane);
    }, this.headlessFlushMs);
    pane.headlessFlushTimer.unref?.();
  }

  _headlessBacklogSize(pane) {
    let total = (pane.headlessPending?.length || 0) + (pane.headlessWritingChars || 0);
    if (Array.isArray(pane.headlessQueue)) {
      for (const op of pane.headlessQueue) {
        if (op?.type === 'write' && typeof op.data === 'string') total += op.data.length;
      }
    }
    return total;
  }

  _updateHeadlessBackpressure(pane) {
    if (!pane || pane.deleted) return;
    const backlog = this._headlessBacklogSize(pane);
    if (!pane.headlessPaused && backlog >= this.headlessMaxPendingChars) {
      if (typeof pane.proc?.pause === 'function') {
        try {
          pane.proc.pause();
          pane.headlessPaused = true;
        } catch {
          // ignore pause failures
        }
      }
    } else if (pane.headlessPaused && backlog <= this.headlessResumeWatermark) {
      pane.headlessPaused = false;
      try {
        pane.proc?.resume?.();
      } catch {
        // ignore resume failures
      }
    }
  }

  _queueHeadlessWrite(pane, data) {
    if (!pane || pane.deleted || !pane.term || typeof data !== 'string' || !data) return;
    pane.headlessPending += data;
    this._updateHeadlessBackpressure(pane);
    this._scheduleHeadlessFlush(pane);
  }

  _enqueueHeadlessOps(pane, ops) {
    if (!pane || pane.deleted || !pane.term || !Array.isArray(ops) || !ops.length) return;
    if (!Array.isArray(pane.headlessQueue)) pane.headlessQueue = [];
    let hasMark = false;
    for (const op of ops) {
      if (!op) continue;
      if (op.type === 'write') {
        if (op.data) pane.headlessPending += op.data;
      } else if (op.type === 'mark') {
        if (pane.headlessPending) {
          pane.headlessQueue.push({ type: 'write', data: pane.headlessPending });
          pane.headlessPending = '';
        }
        pane.headlessQueue.push({ type: 'mark', mark: op.mark });
        hasMark = true;
      }
    }
    this._updateHeadlessBackpressure(pane);
    if (hasMark) this._flushHeadless(pane);
    else this._scheduleHeadlessFlush(pane);
  }

  _flushHeadless(pane) {
    if (!pane || pane.deleted) return;
    if (pane.headlessFlushTimer) {
      clearTimeout(pane.headlessFlushTimer);
      pane.headlessFlushTimer = null;
    }
    if (pane.headlessWriting) return;
    this._drainHeadless(pane);
  }

  _drainHeadless(pane) {
    if (!pane || pane.deleted || pane.headlessWriting) return;
    const term = pane.term;
    if (!term) {
      pane.headlessPending = '';
      pane.headlessQueue = [];
      return;
    }
    if (!Array.isArray(pane.headlessQueue)) pane.headlessQueue = [];
    if (pane.headlessPending) {
      pane.headlessQueue.push({ type: 'write', data: pane.headlessPending });
      pane.headlessPending = '';
    }
    while (pane.headlessQueue.length) {
      const op = pane.headlessQueue.shift();
      if (!op) continue;
      if (op.type === 'mark') {
        this._handleHeadlessCommandMark(pane, op.mark);
        continue;
      }
      if (typeof op.data !== 'string' || !op.data) continue;
      pane.headlessWriting = true;
      pane.headlessWritingChars = op.data.length;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (pane.term !== term) return;
        pane.headlessWriting = false;
        pane.headlessWritingChars = 0;
        if (pane.deleted) return;
        this._updateHeadlessBackpressure(pane);
        this._drainHeadless(pane);
      };
      try {
        term.write(op.data, finish);
      } catch {
        if (pane.term === term) {
          pane.headlessWriting = false;
          pane.headlessWritingChars = 0;
        }
        continue;
      }
      return;
    }
    this._updateHeadlessBackpressure(pane);
    if (pane.evalAfterFlush) {
      pane.evalAfterFlush = false;
      this._evaluatePane(pane);
    }
  }

  // ---------------------------------------------------------------- detection

  _scheduleEval(pane, delay = this.evalDebounceMs) {
    if (pane.deleted) return;
    const ms = Math.max(0, Number(delay) || 0);
    const dueAt = Date.now() + ms;
    if (pane.evalTimer) {
      if (dueAt >= pane.evalAt) return;
      clearTimeout(pane.evalTimer);
      pane.evalTimer = null;
    }
    pane.evalAt = dueAt;
    pane.evalTimer = setTimeout(() => {
      pane.evalTimer = null;
      pane.evalAt = 0;
      if (pane.deleted) return;
      if (
        pane.headlessPending ||
        pane.headlessWriting ||
        (Array.isArray(pane.headlessQueue) && pane.headlessQueue.length)
      ) {
        pane.evalAfterFlush = true;
        this._flushHeadless(pane);
        return;
      }
      this._evaluatePane(pane);
    }, ms);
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

  _programStatusAgentId(app) {
    if (!app) return null;
    const catalog = this.runtime?.catalog;
    if (!catalog) return null;
    const direct = String(app).toLowerCase();
    if (catalog.byId?.has(direct)) return direct;
    const key = executableKey(direct);
    const mapped = key ? catalog.index?.byExecutable?.get(key) : null;
    return mapped && catalog.byId?.has(mapped) ? mapped : null;
  }

  _programStatusChildren(pane, create = false) {
    let children = pane.programStatusChildren;
    if (children instanceof Map) return children;
    if (!create) return null;
    children = new Map();
    pane.programStatusChildren = children;
    return children;
  }

  _applyProgramStatusReport(pane, report) {
    if (!pane || pane.deleted || !report || typeof report !== 'object') return;
    const reportId = typeof report.id === 'string' && PROGRAM_STATUS_CHILD_ID_RE.test(report.id) ? report.id : null;
    if (report.type === 'clear') {
      if (reportId) {
        const children = this._programStatusChildren(pane);
        if (children?.delete(reportId)) this._scheduleEval(pane, 0);
        return;
      }
      if (pane.programStatus || pane.programStatusChildren) {
        pane.programStatus = null;
        pane.programStatusChildren = null;
        this._scheduleEval(pane, 0);
      }
      return;
    }
    const rawState = report.state;
    if (!['idle', 'working', 'done', 'blocked', 'error'].includes(rawState)) return;
    const app = typeof report.app === 'string' && report.app ? report.app.slice(0, 32) : null;
    const state = rawState === 'working' ? 'working' : rawState === 'blocked' ? 'blocked' : 'idle';
    const kind = report.kind || null;
    const progress = Number.isInteger(report.progress) ? report.progress : null;
    const title = report.title || null;
    const message = report.message || null;
    if (reportId) {
      const children = this._programStatusChildren(pane, true);
      if (!children.has(reportId) && children.size >= MAX_PROGRAM_STATUS_CHILDREN) {
        let oldestId = null;
        let oldestAt = Infinity;
        for (const [childId, child] of children) {
          if (child.receivedAt < oldestAt) {
            oldestAt = child.receivedAt;
            oldestId = childId;
          }
        }
        if (oldestId !== null) children.delete(oldestId);
      }
      children.set(reportId, {
        id: reportId,
        rawState,
        state,
        app,
        kind,
        progress,
        title,
        message,
        receivedAt: Date.now(),
      });
      this._scheduleEval(pane, 0);
      return;
    }
    pane.programStatus = {
      hints: report.hints,
      rawState,
      state,
      app,
      agentId: this._programStatusAgentId(app),
      kind,
      progress,
      title,
      message,
      receivedAt: Date.now(),
    };
    this._scheduleEval(pane, 0);
  }

  _clearTransientProgramStatus(pane) {
    if (!pane) return;
    const rawState = pane.programStatus?.rawState;
    if (rawState === 'done' || rawState === 'error') return;
    if (!pane.programStatus && !pane.programStatusChildren) return;
    pane.programStatus = null;
    pane.programStatusChildren = null;
    this._scheduleEval(pane, 0);
  }

  _applyHerdrSessionRef(pane, params) {
    const sessionPath =
      typeof params.agent_session_path === 'string' && params.agent_session_path
        ? params.agent_session_path.slice(0, 600)
        : null;
    const sessionId =
      typeof params.agent_session_id === 'string' && SESSION_ID_RE.test(params.agent_session_id)
        ? params.agent_session_id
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
    if (pane.programStatus?.agentId && this.runtime.catalog.byId.has(pane.programStatus.agentId)) {
      return {
        agentId: pane.programStatus.agentId,
        source: 'program-status',
        via: 'osc7501',
        process: null,
      };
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
    if (!this.sampler?.enabled || this.sampler.suspended) return;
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
      if (prevAgentId && nextIdentity.agentId !== prevAgentId) {
        const sessionAgent = pane.agentSession?.agent || null;
        if (!nextIdentity.agentId || !sessionAgent || sessionAgent === prevAgentId) {
          // A process sample may lose Codex before the PTY exits. Retain its
          // ID only for dedicated panes so a shell never reopens as Codex.
          pane.resumeSession = codexSessionRef(pane);
          pane.agentSession = null;
        }
      }
      pane.identity = nextIdentity;
      if (nextIdentity.agentId === 'codex' && pane.running && !pane.agentSession) {
        pane.agentSession = codexSessionRef(pane);
      }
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
      const programActive = Boolean(
        pane.programStatus &&
          pane.identity.agentId &&
          (!pane.programStatus.agentId || pane.programStatus.agentId === pane.identity.agentId),
      );
      if (adapter && !pane.remote) {
        pane.screen = this._readScreen(pane);
        pane.screenHints = screenHints(pane.screen, identityChanged ? null : pane.screenHints);
      } else {
        pane.screenHints = null;
        if (adapter?.manifestDef && !programActive) pane.screen = this._readScreen(pane);
      }
      if (programActive) {
        this._clearPendingIdle(pane);
        const ps = pane.programStatus;
        this._setStatus(
          pane,
          ps.state,
          'program-status',
          null,
          ps.state === 'blocked' || ps.state === 'working',
          ps.message || ps.title || null,
        );
      } else {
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
      }
      this._maybeTrackEmbitSession(pane);
      this._maybeTrackClaudeForkSession(pane);
      this._maybeTrackCodexSession(pane);
      this._maybeTrackOpenCodeSession(pane);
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
    if (pane.status !== status) {
      pane.stateChangedAt = Date.now();
      // A delegation claim only lasts until the pane leaves idle; once the
      // agent reports busy/blocked/exited the normal availability checks apply.
      if (status !== 'idle') this._clearDelegateClaim(pane);
    }
    pane.status = status;
    pane.statusSource = source;
    pane.statusRule = rule || null;
    pane.statusVisible = Boolean(visible);
    pane.statusMessage = message ? String(message).slice(0, 300) : null;
  }

  // node-pty on Windows keeps its ConPTY output worker and pipe alive after a
  // natural process exit unless its own teardown runs; otherwise the host
  // process stays alive even though the pane is already dead. Unix kill()
  // signals a PID that may already be reused, so this is Windows-only.
  _releaseExitedPty(proc) {
    if (process.platform !== 'win32' || !proc) return;
    try {
      proc.kill?.();
    } catch {
      // Already exited or torn down.
    }
  }

  _onExit(pane, event, proc) {
    this._rememberPaneProcessTree(pane);
    this._restoreMcpInjection(pane);
    pane.proc = null;
    this._releaseExitedPty(proc);
    pane.running = false;
    pane.exitCode = Number.isInteger(event?.exitCode) ? event.exitCode : event?.signal ?? -1;
    pane.exitedAt = Date.now();
    const uptimeMs = pane.startedAt ? Math.max(0, pane.exitedAt - pane.startedAt) : 0;
    pane.processInfo = null;
    pane.agentReport = null;
    pane.programStatus = null;
    pane.programStatusChildren = null;
    const exitSession = codexSessionRef(pane) || pane.agentSession || pane.resumeSession || null;
    const exitAgent = exitSession?.agent || pane.identity?.agentId || null;
    const resumableExit =
      exitSession && RESUMABLE_SESSION_AGENTS.has(exitAgent) ? { ...exitSession, agent: exitAgent } : null;
    const keepSession = pane.exitCode !== 0 || (pane.requestedAdapterId === 'codex' && exitAgent === 'codex');
    pane.exitedSession = keepSession ? resumableExit : null;
    pane.agentSession = null;
    pane.resumeSession = null;
    this._schedulePersist();
    pane.reportProcessSeen = false;
    // Parse any buffered output before marking the pane exited so later
    // replay snapshots include the final screen.
    const scannerOps = pane.commandScanner?.flush?.() || [];
    if (scannerOps.length) this._enqueueHeadlessOps(pane, scannerOps);
    this._flushHeadless(pane);
    this._clearTimers(pane);
    pane.evalAfterFlush = false;
    pane.headlessPaused = false;
    const exitSummary = `pane ${pane.id} exited (code=${pane.exitCode}, uptime=${Math.round(uptimeMs)}ms, adapter=${pane.requestedAdapterId}, project=${pane.projectPath || '-'})`;
    if (pane.exitCode !== 0) this.logger?.warn?.(`[agentsplit] ${exitSummary}`);
    else this.logger?.log?.(`[agentsplit] ${exitSummary}`);
    const quickShellExit =
      !pane.deleted &&
      pane.requestedAdapterId === 'shell' &&
      !pane.launchCommand &&
      !pane.initialCommand &&
      !pane.lastInputAt &&
      !pane.quickExitRetried;
    if (quickShellExit) {
      pane.quickExitRetried = true;
      this.logger?.warn?.(
        `[agentsplit] shell pane ${pane.id} exited without any input (code=${pane.exitCode}, ${Math.round(uptimeMs)}ms); retrying once`,
      );
      try {
        this.restart(pane.id, { auto: true });
      } catch (err) {
        this.logger?.warn?.(`[agentsplit] immediate-exit retry failed for ${pane.id}: ${err?.message || err}`);
      }
      return;
    }
    this._setStatus(pane, 'exited', 'none', null, false);
    this._emitPane(pane);
    this._scheduleAutoRestart(pane);
  }

  // ---------------------------------------------------------------- meta / events

  _buildMeta(pane) {
    const resume = pane.resumeSession || (pane.exitedSession?.agent === 'codex' ? pane.exitedSession : null);
    const agentId = pane.identity.agentId;
    const adapter = agentId ? this.runtime.catalog.byId.get(agentId) : null;
    // Background panes may have no renderer. Publish only the failed command's
    // exit status, never the command text or its output.
    const mark = !pane.activeCommandMark && pane.lastCommandMark;
    return {
      id: pane.id,
      title: pane.title,
      cwd: pane.cwd,
      projectPath: pane.projectPath || null,
      requestedAdapterId: pane.requestedAdapterId,
      command: pane.launchCommand,
      scriptCommand: pane.initialCommand || null,
      cols: pane.cols,
      rows: pane.rows,
      pid: pane.rootPid,
      running: pane.running,
      exitCode: pane.exitCode,
      commandFailure: mark?.startedAt && mark.exitCode ? { exitCode: mark.exitCode, endedAt: mark.endedAt } : null,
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
      role: pane.role || null,
      modelHint: pane.modelHint || null,
      status: pane.status,
      statusSource: pane.statusSource,
      statusRule: pane.statusRule,
      statusVisible: pane.statusVisible,
      statusMessage: pane.statusMessage || null,
      programStatus: programStatusMeta(pane.programStatus),
      ...(pane.running && pane.screenHints ? { screenHints: pane.screenHints } : {}),
      programStatusChildren: this._programStatusChildrenMeta(pane),
      agentSession: pane.agentSession
        ? { agent: pane.agentSession.agent || null, path: pane.agentSession.path || null, id: pane.agentSession.id || null, source: pane.agentSession.source || null }
        : null,
      // Snapshot-safe resume pointer until an extension reports the live session.
      resumeSession: resume
        ? { agent: resume.agent || null, path: resume.path || null, id: resume.id || null, source: resume.source || null }
        : null,
      terminalTitle: pane.terminalTitle,
      progress: pane.progress,
      stateChangedAt: pane.stateChangedAt,
      inputLocked: Boolean(pane.inputLocked),
      delegatePending: this._delegateClaimPending(pane),
      mcpWarning: pane.mcpWarning || null,
      remote: pane.remote || null,
      shellProfileId: pane.shellProfile?.id || 'default',
      shell: {
        label: pane.shellProfile?.label || this.shell.label,
        kind: pane.shellProfile?.kind || this.shell.kind,
        profileId: pane.shellProfile?.id || 'default',
      },
    };
  }

  _programStatusChildrenMeta(pane) {
    const children = pane.programStatusChildren;
    if (!(children instanceof Map) || children.size === 0) return EMPTY_LIST;
    return Array.from(children.values())
      .sort((a, b) => a.receivedAt - b.receivedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((child) => ({
        id: child.id,
        state: child.state,
        app: child.app || null,
        kind: child.kind || null,
        progress: child.progress,
        title: child.title || null,
        message: child.message || null,
      }));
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

