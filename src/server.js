import http from 'node:http';
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { loadRuntime } from './config.js';
import { PaneManager } from './pane-manager.js';
import { createAgentVersionService } from './agent-versions.js';
import { createAgentManagementService } from './agent-management.js';
import { listDirectories, discoverProjects } from './workspace.js';
import {
  listGithubRepos,
  searchGithubRepos,
  cloneGithubRepo,
  GITHUB_PROJECT_LIST_MAX_LIMIT,
  GITHUB_PAGED_LIST_MAX_PAGE,
  GITHUB_PAGED_LIST_SCAN_MAX,
  describeProjectGithub,
  listProjectGithubItems,
  normalizeGithubRunStatus,
  getPullRequestDetails,
  createPullRequest,
  submitPullRequestReview,
  getIssueDetails,
  getWorkflowRunDetails,
  listGithubNotifications,
  mergePullRequest,
  checkoutPullRequest,
  createIssue,
  addIssueComment,
  setIssueState,
  editIssue,
  markGithubNotificationsRead,
  rerunWorkflowRun,
  cancelWorkflowRun,
  setPullRequestDraft,
  setPullRequestState,
  editPullRequest,
  addPullRequestLineComment,
  replyPullRequestComment,
  setPullRequestThreadResolved,
} from './github.js';
import { handleGitApiRoute } from './routes-git.js';
import { handleCheckpoints } from './checkpoints.js';
import { handleTaskBoard } from './task-board.js';
import { handleAgentComparison } from './agent-comparison.js';
import { probeAgents } from './agent-probe.js';
import { isAvailableAgent } from '../public/src/comparison-target.js';
import { attentionEvent } from '../public/src/attention-event.js';
import { handleDelegationArchive } from './delegation-archive.js';
import { handleRemoteWorkspaces } from './remote-workspaces.js';
import { handleProjectBudgets } from './project-budgets.js';
import { handleSessionHistory } from './session-history.js';
import { handleWorktreeRisks } from './worktree-risks.js';
import { saveClipboardImage } from './clipboard-image.js';
import { openFileLocation, revealFileLocation } from './open-file.js';
import { listTemplates, saveTemplate, deleteTemplate, importTemplates } from './templates.js';
import {
  createMagpieManager,
  resolveMagpieUrl,
  resolveMagpieApiKey,
  magpieQuota,
  magpieUsage,
  selectMagpieModel,
  magpiePluginsList,
  setMagpiePluginState,
  updateMagpiePlugins,
  listMagpieProviders,
  addMagpieProvider,
  updateMagpieProvider,
  deleteMagpieProvider,
  testMagpieProvider,
  listMagpieProfiles,
  magpieProfileAction,
  getProjectProfileBinding,
  setProjectProfileBinding,
  applyProjectProfileBinding,
  renameProjectProfileBindings,
  testAllMagpieProviders,
  installMagpiePlugin,
  removeMagpiePlugin,
  setMagpiePluginAutoUpdate,
} from './magpie.js';
import {
  describeEmbit,
  configureEmbitProject,
  readEmbitConfig,
  initializeAndConfigureEmbitProject,
  saveEmbitProjectCredential,
  clearEmbitProjectCredential,
  secureEmbitProjectCredential,
  testEmbitModel,
  inspectEmbitDoctor,
} from './embit.js';
import { readSettings, readSettingsStrict, writeSettings } from './settings.js';
import { writeFileAtomic } from './file-store.js';
import { ensureShellIntegrationScripts } from './shell-integration.js';
import {
  detectCcsStatus,
  backupCcsConfig,
  listCcsProviders,
  importCcsProviders,
  rollbackCcsImport,
} from './ccs.js';
import { describeOmpAsync, describePi } from './omp-pi.js';
import { resolveWorkingDirectory } from './shell.js';
import { listProjectTree, readProjectFile, searchProjectFiles, writeProjectFile } from './project-files.js';
import { readProjectScripts, resolveProjectScript } from './project-scripts.js';
import { listListeningPorts } from './ports.js';
import { deleteSnippet, importSnippets, readSnippets, upsertSnippet } from './snippets.js';
import { createWebhookNotifier, sendWebhook, validateWebhookUrl } from './webhook.js';
import { createWebhookOutbox } from './webhook-outbox.js';
import { buildConfigExport, parseConfigImport } from './config-backup.js';
import {
  deleteProjectWorkspace,
  getProjectWorkspace,
  readProjectWorkspaces,
  saveProjectWorkspace,
} from './project-workspaces.js';
import { readClientPrefs, writeClientPrefs } from './client-prefs.js';
import { aggregatePaneResources, createProcessChildrenIndex, paneTreePids } from './pane-resources.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(MODULE_DIR, '../public');
const MAX_PANE_INPUT_CHARS = 100000;
const WORKBENCH_ROUTES = new Map([
  ['/api/checkpoints', handleCheckpoints],
  ['/api/tasks', handleTaskBoard],
  ['/api/agent-comparison', handleAgentComparison],
  ['/api/delegation-archive', handleDelegationArchive],
  ['/api/remote-workspaces', handleRemoteWorkspaces],
  ['/api/project-budgets', handleProjectBudgets],
  ['/api/session-history', handleSessionHistory],
  ['/api/worktree-risks', handleWorktreeRisks],
]);
const VERSION = JSON.parse(fs.readFileSync(path.resolve(MODULE_DIR, '../package.json'), 'utf8')).version;

const VENDOR_FILES = {
  '/vendor/xterm.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/xterm/lib/xterm.js'),
  '/vendor/xterm.css': path.resolve(MODULE_DIR, '../node_modules/@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-fit/lib/addon-fit.js'),
  '/vendor/addon-webgl.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-webgl/lib/addon-webgl.js'),
  '/vendor/addon-search.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-search/lib/addon-search.js'),
  '/vendor/addon-web-links.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-web-links/lib/addon-web-links.js'),
  '/vendor/addon-unicode11.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-unicode11/lib/addon-unicode11.js'),
  '/vendor/addon-image.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-image/lib/addon-image.js'),
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'none'",
  );
  if (res.req?.bodyTooLarge) res.setHeader('Connection', 'close');
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  securityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  securityHeaders(res);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

const COMPRESSIBLE_MIME = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/;
const STATIC_CACHE_LIMIT = 64;
const staticEncodingCache = new Map();
const staticEncodingInflight = new Map();
const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);

function acceptedStaticEncoding(req) {
  const address = String(req.socket?.remoteAddress || '').toLowerCase();
  // Loopback transfers are effectively free; compressing them would add
  // first-load CPU latency on every startup. Compress only remote clients.
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return '';
  const header = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!header) return '';
  if (/\bbr\b/.test(header)) return 'br';
  if (/\bgzip\b/.test(header)) return 'gzip';
  return '';
}

async function compressedStatic(filePath, stat, encoding) {
  const key = `${filePath}|${stat.size}|${stat.mtimeMs}|${encoding}`;
  const cached = staticEncodingCache.get(key);
  if (cached) return cached;
  const pending = staticEncodingInflight.get(key);
  if (pending) return pending;
  const task = (async () => {
    let raw;
    try {
      raw = await fsp.readFile(filePath);
    } catch {
      return null;
    }
    let out;
    try {
      out =
        encoding === 'br'
          ? await brotliCompressAsync(raw, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : await gzipAsync(raw, { level: 6 });
    } catch {
      return null;
    }
    if (staticEncodingCache.size >= STATIC_CACHE_LIMIT) staticEncodingCache.clear();
    staticEncodingCache.set(key, out);
    return out;
  })();
  staticEncodingInflight.set(key, task);
  try {
    return await task;
  } finally {
    if (staticEncodingInflight.get(key) === task) staticEncodingInflight.delete(key);
  }
}

async function sendFile(req, res, filePath, method, cacheControl = 'no-cache') {
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  const release = async () => {
    if (!handle) return;
    const current = handle;
    handle = null;
    await current.close().catch(() => {});
  };
  let stat;
  try {
    stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    await release();
    sendText(res, 404, 'Not found');
    return;
  }
  if (res.destroyed || res.writableEnded) {
    await release();
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const compressible = stat.size >= 1024 && COMPRESSIBLE_MIME.test(contentType);
  const encoding = compressible ? acceptedStaticEncoding(req) : '';
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${encoding ? `-${encoding}` : ''}"`;
  securityHeaders(res);
  const ifNoneMatch = req.headers['if-none-match'];
  if (
    ifNoneMatch &&
    String(ifNoneMatch)
      .split(',')
      .some((token) => token.trim() === etag || token.trim() === '*')
  ) {
    await release();
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl, ...(compressible ? { Vary: 'Accept-Encoding' } : {}) });
    res.end();
    return;
  }
  const headers = {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': cacheControl,
    ETag: etag,
  };
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (method === 'HEAD') {
    await release();
    if (encoding) {
      const body = await compressedStatic(filePath, stat, encoding);
      if (!body) {
        sendText(res, 404, 'Not found');
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      headers['Content-Length'] = body.length;
      headers['Content-Encoding'] = encoding;
    }
    res.writeHead(200, headers);
    res.end();
    return;
  }
  if (encoding) {
    await release();
    const body = await compressedStatic(filePath, stat, encoding);
    if (!body) {
      sendText(res, 404, 'Not found');
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    headers['Content-Length'] = body.length;
    headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    res.end(body);
    return;
  }
  if (res.destroyed || res.writableEnded) {
    await release();
    return;
  }
  // The file can disappear or become unreadable between open and read.
  // Never let the stream emit an unhandled error and crash the server.
  const stream = handle.createReadStream({ autoClose: true });
  handle = null;
  stream.on('error', () => {
    if (!res.headersSent) sendText(res, 404, 'Not found');
    else res.destroy();
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  res.writeHead(200, headers);
  stream.pipe(res);
}

const RECOVERABLE_ERROR_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EIO',
  'EBADF',
  'ENOTCONN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SOCKET_CLOSED',
  'ERR_IPC_CHANNEL_CLOSED',
]);

/** I/O errors on a single stream/socket/pty do not corrupt shared state. */
export function isRecoverableProcessError(err) {
  return Boolean(err && typeof err === 'object' && RECOVERABLE_ERROR_CODES.has(err.code));
}

/**
 * Keep a long-lived server alive across stray stream errors and rejections.
 * Recoverable stream/socket errors are logged and ignored. With `failFast`,
 * the first non-recoverable uncaught exception invokes `onFatal` immediately.
 * Otherwise up to `maxFatal` within `windowMs` are tolerated (state may be
 * corrupted before shutdown); reaching the threshold invokes `onFatal` once,
 * and a further uncaught exception force-exits with code 1.
 */
export function installProcessErrorGuards({
  logger = console,
  onFatal = () => process.exit(1),
  maxFatal = 5,
  windowMs = 60000,
  failFast = false,
  target = process,
  now = () => Date.now(),
} = {}) {
  const fatalTimes = [];
  let fatalTriggered = false;
  const describe = (err) => err?.stack || err?.message || String(err);
  const onException = (err, origin) => {
    if (isRecoverableProcessError(err)) {
      logger.warn?.(`[agentsplit] ignored ${origin || 'uncaughtException'} (${err.code}): ${err.message}`);
      return;
    }
    logger.error?.(`[agentsplit] ${origin || 'uncaughtException'}: ${describe(err)}`);
    if (fatalTriggered) {
      logger.error?.('[agentsplit] further uncaught exception after fatal shutdown; exiting immediately');
      target.exit?.(1);
      return;
    }
    if (failFast) {
      fatalTriggered = true;
      logger.error?.('[agentsplit] non-recoverable uncaught exception; shutting down immediately');
      try {
        onFatal(err);
      } catch {
        target.exit?.(1);
      }
      return;
    }
    const time = now();
    fatalTimes.push(time);
    while (fatalTimes.length && time - fatalTimes[0] > windowMs) fatalTimes.shift();
    if (fatalTimes.length >= maxFatal && !fatalTriggered) {
      fatalTriggered = true;
      logger.error?.(`[agentsplit] ${fatalTimes.length} uncaught exceptions within ${windowMs}ms; shutting down`);
      try {
        onFatal(err);
      } catch {
        target.exit?.(1);
      }
    }
  };
  const onRejection = (reason) => {
    logger.error?.(`[agentsplit] unhandledRejection: ${describe(reason)}`);
  };
  target.on('uncaughtException', onException);
  target.on('unhandledRejection', onRejection);
  return () => {
    target.off?.('uncaughtException', onException);
    target.off?.('unhandledRejection', onRejection);
  };
}

const BODY_TOO_LARGE_DRAIN_MS = 2000;

function readJsonBody(req, limit = 1024 * 1024, { drainTimeoutMs = BODY_TOO_LARGE_DRAIN_MS } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    let bodyTooLargeError = null;
    let drainTimer = null;
    const chunks = [];
    const clearDrainTimer = () => {
      if (!drainTimer) return;
      clearTimeout(drainTimer);
      drainTimer = null;
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearDrainTimer();
      chunks.length = 0;
      reject(err);
    };
    const onData = (chunk) => {
      if (settled || bodyTooLargeError) return;
      size += chunk.length;
      if (size > limit) {
        bodyTooLargeError = new Error('请求体过大');
        bodyTooLargeError.status = 413;
        bodyTooLargeError.code = 'BODY_TOO_LARGE';
        req.bodyTooLarge = true;
        chunks.length = 0;
        if (!drainTimer && Number(drainTimeoutMs) > 0) {
          drainTimer = setTimeout(() => {
            if (!settled) fail(bodyTooLargeError);
          }, Number(drainTimeoutMs));
          drainTimer.unref?.();
        }
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      clearDrainTimer();
      if (settled) return;
      if (bodyTooLargeError) {
        fail(bodyTooLargeError);
        return;
      }
      settled = true;
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('请求体必须是 JSON 对象');
          err.status = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('无效的 JSON 请求体');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', (err) => fail(err));
    req.on('aborted', () => {
      const err = new Error('请求已中止');
      err.status = 400;
      err.code = 'REQUEST_ABORTED';
      fail(err);
    });
  });
}

const WS_PROTOCOL = 'agentsplit';
const WS_TOKEN_PROTOCOL_PREFIX = 'agentsplit.token.';
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;

function tokensEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function hostHeaderIsLoopback(req) {
  const raw = String(req.headers.host || '').trim();
  if (!raw) return false;
  try {
    return isLoopbackHost(new URL(`http://${raw}`).hostname);
  } catch {
    return false;
  }
}

function originMatchesHost(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const host = String(req.headers.host || '').toLowerCase();
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      return parsed.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  const referer = req.headers.referer;
  if (referer) {
    try {
      const parsed = new URL(referer);
      return parsed.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return true;
}

function wsProtocolToken(req) {
  const header = req.headers['sec-websocket-protocol'];
  if (!header) return '';
  for (const raw of String(header).split(',')) {
    const protocol = raw.trim();
    if (!protocol.startsWith(WS_TOKEN_PROTOCOL_PREFIX)) continue;
    try {
      return Buffer.from(protocol.slice(WS_TOKEN_PROTOCOL_PREFIX.length), 'base64url').toString('utf8');
    } catch {
      return '';
    }
  }
  return '';
}

export async function startServer(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;
  // First listen with an explicit host pays a one-off resolution/setup cost.
  // Start it now so it overlaps module-independent synchronous setup.
  try {
    dns.lookup(options.host || env.AGENTSPLIT_HOST || '127.0.0.1', () => {});
  } catch {
    // Actual listen reports invalid hosts.
  }
  const runtime =
    options.runtime ||
    loadRuntime({
      env,
      logger,
      configDir: options.configDir,
      customAgents: options.customAgents,
    });
  let shellIntegrationInfo = null;
  if (!options.paneManager) {
    try {
      shellIntegrationInfo = ensureShellIntegrationScripts(runtime.configDir);
    } catch (err) {
      logger.warn?.(`[agentsplit] could not write shell integration scripts: ${err?.message || err}`);
    }
  }
  const settingsFile = path.join(runtime.configDir, 'settings.json');
  const initialSettings = await readSettings(settingsFile);
  const host = options.host || env.AGENTSPLIT_HOST || '127.0.0.1';
  const loopbackOnly = isLoopbackHost(host);
  const port = Number(options.port ?? env.AGENTSPLIT_PORT ?? 4310);
  const token = String(options.token ?? env.AGENTSPLIT_TOKEN ?? '');
  if (!isLoopbackHost(host) && !token) {
    throw new Error('绑定非回环地址时必须设置 --token 或 AGENTSPLIT_TOKEN，否则会把本机终端暴露给网络');
  }

  const paneStateFile =
    options.paneStateFile !== undefined
      ? options.paneStateFile
      : options.restorePanes
        ? path.join(runtime.configDir, 'panes.json')
        : null;
  const manager =
    options.paneManager ||
    new PaneManager({
      runtime,
      env,
      logger,
      cwd: options.cwd,
      platform: options.platform,
      processScan: options.processScan,
      processIntervalMs: options.processIntervalMs,
      idleSettleMs: options.idleSettleMs,
      maxPanes: options.maxPanes,
      evalDebounceMs: options.evalDebounceMs,
      terminalScrollback: initialSettings.terminalScrollback,
      shellAutoIntegration: initialSettings.shellAutoIntegration === true,
      autoRestartPanes: initialSettings.autoRestartPanes === true,
      restorePaneHistory: initialSettings.restorePaneHistory === true,
      opencodeRun: options.opencodeRun,
      paneStateFile,
      executableCache: runtime.pathLookupCache,
      shellIntegrationInfo,
    });

  if (options.restorePanes) {
    try {
      manager.restorePersistedPanes();
    } catch (err) {
      logger.warn?.(`[agentsplit] could not restore panes: ${err.message}`);
    }
  }
  let deferredPaneTimer = null;
  const spawnInitialPane = () => {
    if (manager.closed || manager.count() !== 0) return;
    try {
      manager.spawn({ adapterId: 'shell', cwd: manager.defaultCwd, cols: options.cols, rows: options.rows });
    } catch (err) {
      logger.warn?.(`[agentsplit] could not open initial shell: ${err.message}`);
    }
  };
  const deferPaneMs = Number(options.deferInitialPaneMs);
  if (options.initialPane !== false && manager.count() === 0) {
    if (Number.isFinite(deferPaneMs) && deferPaneMs >= 0) {
      deferredPaneTimer = setTimeout(() => {
        deferredPaneTimer = null;
        spawnInitialPane();
      }, deferPaneMs);
      deferredPaneTimer.unref?.();
    } else {
      spawnInitialPane();
    }
  }
  manager.setClientPresence?.(false);
  manager.start();

  const serverId = crypto.randomUUID();
  const clients = new Set();
  let projectsCache = null;
  let githubReposCache = null;
  let githubNotificationsCache = null;
  const githubProjectCache = new Map();
  const templateFile = path.join(runtime.configDir, 'templates.json');
  const projectProfilesFile = path.join(runtime.configDir, 'project-profiles.json');
  const ccsImportHistoryFile = path.join(runtime.configDir, 'ccs-imports.json');
  const snippetsFile = path.join(runtime.configDir, 'snippets.json');
  const workspacesFile = path.join(runtime.configDir, 'project-workspaces.json');
  const clientPrefsFile = path.join(runtime.configDir, 'client-prefs.json');
  let resourcePrevious = new Map();
  let resourceRequest = null;
  let resourceCache = null;
  const RESOURCE_CACHE_TTL_MS = 2000;
  let settingsWriteQueue = Promise.resolve();
  let configImportQueue = Promise.resolve();
  const embitInitQueues = new Map();
  const runSerializedEmbitInit = (cwdTarget, task) => {
    const key = process.platform === 'win32' ? path.resolve(cwdTarget).toLowerCase() : path.resolve(cwdTarget);
    const prev = embitInitQueues.get(key) || Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = next.then(
      () => {
        if (embitInitQueues.get(key) === cleanup) embitInitQueues.delete(key);
      },
      () => {
        if (embitInitQueues.get(key) === cleanup) embitInitQueues.delete(key);
      },
    );
    embitInitQueues.set(key, cleanup);
    return next;
  };
  const opener = options.openFile || openFileLocation;
  const magpie =
    options.magpieManager ||
    createMagpieManager({
      env,
      platform: process.platform,
      arch: process.arch,
      logger,
      fetchImpl: options.magpieFetch,
      spawn: options.magpieSpawn,
      timeoutMs: options.magpieTimeoutMs,
      logFile: path.join(runtime.configDir, 'magpie.log'),
      autoStart: env.AGENTSPLIT_MAGPIE_AUTOSTART === '0' ? false : initialSettings.magpieAutoStart !== false,
    });
  const agentVersions =
    options.agentVersions ||
    createAgentVersionService({
      runtime,
      env,
      platform: options.platform || process.platform,
      configDir: runtime.configDir,
      logger,
      fetchImpl: options.agentFetch,
      run: options.agentRun,
      now: options.now,
      versionTimeoutMs: options.agentVersionTimeoutMs,
      selfCheckTimeoutMs: options.agentSelfCheckTimeoutMs,
      updateTimeoutMs: options.agentUpdateTimeoutMs,
      versionTtlMs: options.agentVersionTtlMs,
      updateTtlMs: options.agentUpdateTtlMs,
      cacheFile: options.agentUpdatesCacheFile,
    });
  const agentManagement =
    options.agentManagement ||
    createAgentManagementService({
      runtime,
      env,
      platform: options.platform || process.platform,
      configDir: runtime.configDir,
      logger,
      run: options.agentManageRun || options.agentRun,
      timeoutMs: options.agentActionTimeoutMs,
      resourceTimeoutMs: options.agentResourceTimeoutMs,
    });

  const webhookOutbox = createWebhookOutbox({
    file: path.join(runtime.configDir, 'webhook-outbox.json'),
    logger,
  });
  try {
    await webhookOutbox.init();
  } catch (err) {
    logger.warn?.(`[agentsplit] could not initialize webhook outbox: ${err?.message || err}`);
  }
  const webhookNotifier = createWebhookNotifier({
    getConfig: () => readSettings(settingsFile),
    fetchImpl: options.webhookFetch,
    resolveHost: options.webhookResolveHost,
    logger,
    outbox: webhookOutbox,
  });
  const webhookDrainTimer = setInterval(() => {
    webhookNotifier.drainOutbox().catch((err) => {
      logger.warn?.(`[agentsplit] webhook outbox drain failed: ${err?.message || err}`);
    });
  }, 15000);
  webhookDrainTimer.unref?.();
  webhookNotifier.drainOutbox().catch((err) => {
    logger.warn?.(`[agentsplit] webhook outbox startup drain failed: ${err?.message || err}`);
  });

  const applySettingsToRuntime = (settings, patch = {}) => {
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    if (has('shellAutoIntegration')) {
      manager.shellAutoIntegration = settings.shellAutoIntegration === true;
    }
    if (has('autoRestartPanes')) {
      manager.autoRestartPanes = settings.autoRestartPanes === true;
    }
    if (has('restorePaneHistory')) {
      manager.setRestorePaneHistory?.(settings.restorePaneHistory === true);
    }
    if (has('terminalScrollback')) {
      manager.setTerminalScrollback?.(settings.terminalScrollback);
    }
    if (has('magpieAutoStart')) {
      const enabled = settings.magpieAutoStart !== false;
      magpie.setAutoStart?.(enabled);
      if (enabled) magpie.autoStart?.().catch(() => {});
    }
  };

  const getProjects = async (refresh) => {
    if (!refresh && projectsCache && Date.now() - projectsCache.scannedAt < 30000) return projectsCache;
    projectsCache = await discoverProjects({
      home: os.homedir(),
      defaultCwd: manager.defaultCwd,
      env,
    });
    return projectsCache;
  };

  const authorized = (req) => {
    if (!token) return true;
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') && tokensEqual(header.slice(7), token);
  };

  const statePayload = () => ({
    serverId,
    version: VERSION,
    platform: process.platform,
    defaultCwd: manager.defaultCwd,
    home: os.homedir(),
    configDir: runtime.configDir,
    shell: { label: manager.shell.label, kind: manager.shell.kind, executable: manager.shell.basename },
    shellProfiles: manager.listShellProfiles ? manager.listShellProfiles() : [],
    maxPanes: manager.maxPanes,
    processScan: manager.sampler.enabled,
    idleSettleMs: manager.idleSettleMs,
    adapters: runtime.publicAdapters,
    shellAdapter: runtime.shellAdapter,
    panes: manager.listPanes(),
    issues: runtime.errors,
    stateVersion: paneVersions.get('*') || 0,
    attentionVersion,
  });

  // Per-pane meta version + long-poll waiters for /api/panes/:id/wait so
  // agents can wait on state changes without polling /api/state.
  const paneVersions = new Map();
  const paneWaiters = new Map();
  const paneStatusSignatures = new Map();
  const paneAttentionSignatures = new Map();
  let attentionVersion = 0;
  // Only status-relevant meta fields bump the pane version so noisy title /
  // progress updates never wake long-poll waiters.
  const paneStatusSignature = (pane) => JSON.stringify([
    pane.running,
    pane.exitCode,
    pane.status,
    pane.statusSource,
    pane.statusRule,
    pane.statusMessage,
    pane.stateChangedAt,
    pane.programStatus ? [pane.programStatus.state, pane.programStatus.kind, pane.programStatus.message, pane.programStatus.updatedAt] : null,
    pane.commandFailure ? [pane.commandFailure.exitCode, pane.commandFailure.endedAt] : null,
  ]);
  const updatePaneStatusSignature = (paneId, signature) => {
    if (paneStatusSignatures.get(paneId) === signature) return;
    paneStatusSignatures.set(paneId, signature);
    bumpPaneVersion(paneId);
  };
  const updateAttentionSignature = (paneId, meta) => {
    const next = meta ? JSON.stringify(attentionEvent(meta)) : 'null';
    const previous = paneAttentionSignatures.get(paneId) || 'null';
    if (previous === next) return;
    if (next === 'null') paneAttentionSignatures.delete(paneId);
    else paneAttentionSignatures.set(paneId, next);
    attentionVersion += 1;
    notifyPaneWaiters('attention');
  };
  const notifyPaneWaiters = (key) => {
    const waiters = paneWaiters.get(key);
    if (!waiters) return;
    paneWaiters.delete(key);
    for (const wake of Array.from(waiters)) {
      try {
        wake();
      } catch {
        // A waiter cleans up after itself; one failure must not delay others.
      }
    }
  };
  const bumpPaneVersion = (paneId, { removed = false } = {}) => {
    if (removed) paneVersions.delete(paneId);
    else paneVersions.set(paneId, (paneVersions.get(paneId) || 0) + 1);
    paneVersions.set('*', (paneVersions.get('*') || 0) + 1);
    notifyPaneWaiters(paneId);
    notifyPaneWaiters('*');
  };
  const registerVersionWaiter = (key, timeoutMs, res, onWake) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      timer = null;
      const waiters = paneWaiters.get(key);
      if (waiters) {
        waiters.delete(wake);
        if (!waiters.size) paneWaiters.delete(key);
      }
      res.off?.('close', onClose);
    };
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (res.writableEnded || res.destroyed) return;
      onWake(timedOut);
    };
    const wake = () => finish(false);
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };
    let waiters = paneWaiters.get(key);
    if (!waiters) {
      waiters = new Set();
      paneWaiters.set(key, waiters);
    }
    waiters.add(wake);
    timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    res.on?.('close', onClose);
  };

  const handler = async (req, res) => {
    let url;
    let pathname;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    const method = req.method || 'GET';

    try {
      if (loopbackOnly && !hostHeaderIsLoopback(req)) {
        sendJson(res, 403, { error: '请求 Host 不被允许', code: 'INVALID_HOST' });
        return;
      }
      if (pathname === '/healthz' && method === 'GET') {
        sendJson(res, 200, { ok: true, version: VERSION });
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (!originMatchesHost(req)) {
          sendJson(res, 403, { error: '跨站请求被拒绝', code: 'CROSS_ORIGIN' });
          return;
        }
        if (!authorized(req)) {
          sendJson(res, 401, { error: '需要访问令牌', code: 'UNAUTHORIZED' });
          return;
        }
        if (pathname === '/api/state' && method === 'GET') {
          sendJson(res, 200, statePayload());
          return;
        }
        if (pathname === '/api/state/wait' && method === 'GET') {
          const sinceRaw = url.searchParams.get('since');
          const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
          const timeoutRaw = Number.parseInt(url.searchParams.get('timeoutMs') || '', 10);
          const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(600000, Math.max(0, timeoutRaw)) : 0;
          const attention = url.searchParams.get('attention') === '1';
          const key = attention ? 'attention' : '*';
          const currentVersion = () => (attention ? attentionVersion : (paneVersions.get('*') || 0));
          const respond = (timedOut) => {
            const version = currentVersion();
            sendJson(res, 200, { version, changed: since !== null && version !== since, timedOut });
          };
          if (since === null || currentVersion() !== since || timeoutMs === 0) {
            respond(false);
            return;
          }
          registerVersionWaiter(key, timeoutMs, res, respond);
          return;
        }
        if (pathname === '/api/agents/status') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, await agentVersions.getStatus({ refresh: url.searchParams.get('refresh') === '1' }));
          return;
        }
        if (pathname === '/api/agents/check-updates') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const body = await readJsonBody(req);
          sendJson(res, 200, await agentVersions.checkUpdates({ refresh: body.refresh === true }));
          return;
        }
        if (pathname === '/api/agents/catalog') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, { agents: agentManagement.listManagedAgents() });
          return;
        }
        if (pathname === '/api/agents/probe') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const projectPath = (url.searchParams.get('path') || '').trim();
          if (projectPath && !path.isAbsolute(projectPath)) {
            sendJson(res, 400, { error: 'path 必须是绝对路径', code: 'INVALID_PATH' });
            return;
          }
          const paneId = (url.searchParams.get('paneId') || '').trim().slice(0, 200);
          sendJson(res, 200, await probeAgents({ manager, env, projectPath, paneId }));
          return;
        }
        if (pathname === '/api/agents/action') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const body = await readJsonBody(req);
          const result = await agentManagement.runAgentAction({ agentId: body.agentId, action: body.action });
          if (typeof agentVersions.invalidate === 'function') {
            agentVersions.invalidate(body.agentId);
          } else if (typeof agentVersions.getStatus === 'function') {
            try {
              await agentVersions.getStatus({ refresh: true });
            } catch {
              // Fallback cache refresh is best-effort; the action itself succeeded.
            }
          }
          sendJson(res, 200, {
            ...result,
            agents: agentManagement.listManagedAgents(),
            adapters: runtime.publicAdapters,
          });
          return;
        }
        if (pathname === '/api/agents/resources') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const agentId = url.searchParams.get('agentId') || '';
          sendJson(res, 200, await agentManagement.getAgentResources({ agentId }));
          return;
        }
        if (pathname === '/api/agents/resources/action') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const body = await readJsonBody(req);
          sendJson(res, 200, await agentManagement.runResourceAction(body));
          return;
        }
        if (pathname === '/api/daemon/shutdown') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          if (typeof options.onDaemonShutdown !== 'function') {
            sendJson(res, 404, { error: '后台守护未启用' });
            return;
          }
          const clearPanes =
            url.searchParams.get('clearPanes') === '1' || url.searchParams.get('clearPanes') === 'true';
          sendJson(res, 200, { ok: true, clearPanes });
          setTimeout(() => {
            Promise.resolve()
              .then(() => options.onDaemonShutdown({ clearPanes }))
              .catch((err) => logger.error?.(`[agentsplit] daemon shutdown failed: ${err?.message || err}`));
          }, 80);
          return;
        }
        if (pathname === '/api/settings') {
          if (method === 'GET') {
            sendJson(res, 200, { settings: await readSettings(settingsFile) });
            return;
          }
          if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
            const body = await readJsonBody(req);
            if (Object.prototype.hasOwnProperty.call(body, 'webhookUrl') && body.webhookUrl) {
              const checked = validateWebhookUrl(body.webhookUrl);
              if (!checked.ok) {
                sendJson(res, 400, { error: checked.reason, code: 'INVALID_WEBHOOK_URL' });
                return;
              }
            }
            const apply = async () => {
              const settings = await writeSettings(settingsFile, body);
              applySettingsToRuntime(settings, body);
              return settings;
            };
            const next = settingsWriteQueue.then(apply, apply);
            settingsWriteQueue = next.catch(() => {});
            const settings = await next;
            sendJson(res, 200, { settings });
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        if (pathname === '/api/snippets') {
          if (method === 'GET') {
            sendJson(res, 200, { snippets: await readSnippets(snippetsFile) });
            return;
          }
          if (method === 'POST' || method === 'PUT') {
            const body = await readJsonBody(req);
            const wantsUpdate = typeof body?.id === 'string' && body.id.trim().length > 0;
            const result = await upsertSnippet(snippetsFile, body);
            sendJson(res, wantsUpdate ? 200 : 201, result);
            return;
          }
          if (method === 'DELETE') {
            const body =
              req.headers['content-length'] && Number(req.headers['content-length']) > 0
                ? await readJsonBody(req)
                : {};
            const id = url.searchParams.get('id') || body?.id || '';
            sendJson(res, 200, await deleteSnippet(snippetsFile, id));
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        if (pathname === '/api/config/export' && method === 'GET') {
          const [settings, snippets, templates] = await Promise.all([
            readSettings(settingsFile),
            readSnippets(snippetsFile),
            listTemplates(templateFile, { maxPanes: manager.maxPanes }),
          ]);
          sendJson(res, 200, buildConfigExport({ settings, snippets, templates }));
          return;
        }
        if (pathname === '/api/config/import' && method === 'POST') {
          const body = await readJsonBody(req, 2 * 1024 * 1024);
          const payload =
            body && typeof body === 'object' && body.config && typeof body.config === 'object' && !Array.isArray(body.config)
              ? body.config
              : body;
          const mode = body?.mode === 'replace' ? 'replace' : 'merge';
          const parsed = parseConfigImport(payload);
          const runImport = async () => {
            // Validate every affected store before the first write so a corrupt
            // or unreadable later store cannot leave a partial import behind.
            if (parsed.hasSettings) await readSettingsStrict(settingsFile);
            if (parsed.hasSnippets) await readSnippets(snippetsFile, { strict: true });
            if (parsed.hasTemplates) await listTemplates(templateFile, { maxPanes: manager.maxPanes, strict: true });
            const targets = [
              parsed.hasSettings ? settingsFile : null,
              parsed.hasSnippets ? snippetsFile : null,
              parsed.hasTemplates ? templateFile : null,
            ].filter(Boolean);
            const snapshots = new Map();
            for (const file of targets) {
              try {
                snapshots.set(file, { exists: true, content: await fsp.readFile(file) });
              } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
                snapshots.set(file, { exists: false });
              }
            }
            let settings = null;
            let snippetsResult = null;
            let templatesResult = null;
            try {
              if (parsed.hasSettings) {
                const apply = async () => {
                  const next = await writeSettings(settingsFile, parsed.settings);
                  applySettingsToRuntime(next, parsed.settings);
                  return next;
                };
                const next = settingsWriteQueue.then(apply, apply);
                settingsWriteQueue = next.catch(() => {});
                settings = await next;
              }
              if (parsed.hasSnippets) snippetsResult = await importSnippets(snippetsFile, parsed.snippets, { mode });
              if (parsed.hasTemplates) templatesResult = await importTemplates(templateFile, parsed.templates, { mode });
            } catch (error) {
              // Roll back already-written files and the live runtime settings.
              for (const file of targets) {
                const snapshot = snapshots.get(file);
                try {
                  if (snapshot.exists) await writeFileAtomic(file, snapshot.content);
                  else await fsp.rm(file, { force: true });
                } catch {
                  // Best-effort rollback; the original error is still reported.
                }
              }
              if (parsed.hasSettings) {
                try {
                  const restored = await readSettings(settingsFile);
                  applySettingsToRuntime(restored, restored);
                } catch {
                  // Runtime restoration is best-effort as well.
                }
              }
              const rollbackError = error instanceof Error ? error : new Error(String(error));
              rollbackError.message = `配置导入失败，已回滚：${rollbackError.message}`;
              throw rollbackError;
            }
            return { settings, snippetsResult, templatesResult };
          };
          const nextImport = configImportQueue.then(runImport, runImport);
          configImportQueue = nextImport.catch(() => {});
          try {
            const { settings, snippetsResult, templatesResult } = await nextImport;
            sendJson(res, 200, {
              ok: true,
              mode,
              settings,
              settingsUpdated: Boolean(settings),
              snippets: snippetsResult
                ? {
                    added: snippetsResult.added,
                    updated: snippetsResult.updated,
                    total: snippetsResult.total,
                    dropped: snippetsResult.dropped,
                  }
                : null,
              templates: templatesResult
                ? {
                    added: templatesResult.added,
                    updated: templatesResult.updated,
                    total: templatesResult.total,
                    dropped: templatesResult.dropped,
                  }
                : null,
              invalidSnippets: parsed.invalidSnippets,
              invalidTemplates: parsed.invalidTemplates,
            });
          } catch (error) {
            sendJson(res, Number(error?.status) || 500, {
              error: error?.message || '配置导入失败，已回滚',
              code: error?.code,
            });
          }
          return;
        }
        if (pathname === '/api/webhook/outbox') {
          if (method === 'GET') {
            const entries = await webhookNotifier.listOutbox();
            sendJson(res, 200, {
              entries,
              pending: entries.filter((entry) => entry.state === 'pending').length,
              dead: entries.filter((entry) => entry.state === 'dead').length,
            });
            return;
          }
          if (method === 'POST') {
            const body = (await readJsonBody(req)) || {};
            const action = String(body.action || 'drain');
            if (action === 'drain') {
              const result = await webhookNotifier.drainOutbox();
              const entries = await webhookNotifier.listOutbox();
              sendJson(res, 200, {
                ...result,
                entries,
                pending: entries.filter((entry) => entry.state === 'pending').length,
                dead: entries.filter((entry) => entry.state === 'dead').length,
              });
              return;
            }
            if (action === 'retry') {
              if (typeof body.id !== 'string' || !body.id.trim()) {
                sendJson(res, 400, { error: 'retry 需要条目 id', code: 'OUTBOX_ID_REQUIRED' });
                return;
              }
              const result = await webhookNotifier.retryOutbox(body.id.trim());
              const entries = await webhookNotifier.listOutbox();
              sendJson(res, result.retried ? 200 : 404, { ...result, entries });
              return;
            }
            if (action === 'purge-dead') {
              const result = await webhookNotifier.purgeDeadOutbox();
              const entries = await webhookNotifier.listOutbox();
              sendJson(res, 200, { ...result, entries });
              return;
            }
            sendJson(res, 400, { error: '不支持的 outbox 操作', code: 'INVALID_OUTBOX_ACTION' });
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        if (pathname === '/api/webhook/test' && method === 'POST') {
          const body = await readJsonBody(req);
          const current = await readSettings(settingsFile);
          const candidateUrl = typeof body?.url === 'string' && body.url.trim() ? body.url : current.webhookUrl;
          const checked = validateWebhookUrl(candidateUrl);
          if (!checked.ok) {
            sendJson(res, 400, { error: checked.reason, code: 'INVALID_WEBHOOK_URL' });
            return;
          }
          if (!checked.url) {
            sendJson(res, 400, { error: '请先填写 Webhook URL', code: 'WEBHOOK_URL_REQUIRED' });
            return;
          }
          const result = await sendWebhook(
            {
              webhookEnabled: true,
              webhookUrl: checked.url,
              webhookFormat: body?.format || current.webhookFormat,
            },
            {
              type: 'test',
              title: 'AgentSplit 测试通知',
              body: '这是一条来自 AgentSplit 的测试 Webhook 通知。',
            },
            { fetchImpl: options.webhookFetch, resolveHost: options.webhookResolveHost },
          );
          sendJson(res, result.ok ? 200 : 502, result);
          return;
        }
        if (pathname === '/api/projects/workspaces' && method === 'GET') {
          const workspaces = await readProjectWorkspaces(workspacesFile, { platform: process.platform });
          sendJson(res, 200, { workspaces: Object.values(workspaces) });
          return;
        }
        if (pathname === '/api/client-prefs') {
          if (method === 'GET') {
            sendJson(res, 200, { prefs: await readClientPrefs(clientPrefsFile) });
            return;
          }
          if (method === 'PUT' || method === 'POST') {
            const body = await readJsonBody(req);
            sendJson(res, 200, { prefs: await writeClientPrefs(clientPrefsFile, body) });
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        if (pathname === '/api/project/workspace') {
          if (method === 'GET') {
            const target = url.searchParams.get('path') || '';
            sendJson(res, 200, {
              workspace: await getProjectWorkspace(workspacesFile, target, { platform: process.platform }),
            });
            return;
          }
          if (method === 'PUT' || method === 'POST') {
            const body = await readJsonBody(req);
            const workspace = await saveProjectWorkspace(
              workspacesFile,
              body?.path || url.searchParams.get('path') || '',
              body || {},
              { platform: process.platform },
            );
            sendJson(res, 200, { workspace });
            return;
          }
          if (method === 'DELETE') {
            const target = url.searchParams.get('path') || '';
            sendJson(
              res,
              200,
              await deleteProjectWorkspace(workspacesFile, target, { platform: process.platform }),
            );
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        if (pathname === '/api/panes/resources' && method === 'GET') {
          const forceRefresh = url.searchParams.get('fresh') === '1';
          const paneSignature = manager
            .listPanes()
            .map((pane) => `${pane.id}:${pane.pid || 0}:${pane.status || ''}`)
            .join('|');
          if (
            !forceRefresh &&
            resourceCache &&
            resourceCache.signature === paneSignature &&
            Date.now() - resourceCache.at < RESOURCE_CACHE_TTL_MS
          ) {
            sendJson(res, 200, resourceCache.data);
            return;
          }
          if (!resourceRequest) {
            resourceRequest = (async () => {
              const panes = manager.listPanes();
              const snapshot = manager.sampler?.getSnapshot?.() || new Map();
              const children = createProcessChildrenIndex(snapshot);
              const pids = new Set();
              for (const pane of panes) {
                for (const pid of paneTreePids(snapshot, pane.pid, children)) pids.add(pid);
              }
              let usage = new Map();
              if (manager.sampler?.queryUsage) {
                try {
                  usage = await manager.sampler.queryUsage(Array.from(pids));
                } catch {
                  usage = new Map();
                }
              }
              const now = Date.now();
              if (!resourcePrevious.__at || now - resourcePrevious.__at > 30000) resourcePrevious = new Map();
              const aggregated = aggregatePaneResources({
                panes,
                snapshot,
                usage,
                previous: resourcePrevious,
                now,
                cpuCount: os.cpus().length,
                children,
              });
              resourcePrevious = aggregated.next;
              const payload = { at: now, panes: aggregated.panes };
              resourceCache = {
                at: now,
                signature: panes.map((pane) => `${pane.id}:${pane.pid || 0}:${pane.status || ''}`).join('|'),
                data: payload,
              };
              return payload;
            })();
          }
          try {
            sendJson(res, 200, await resourceRequest);
          } finally {
            resourceRequest = null;
          }
          return;
        }
        if (pathname === '/api/fs/list' && method === 'GET') {
          try {
            const data = await listDirectories(url.searchParams.get('path') || manager.defaultCwd, {
              home: os.homedir(),
              defaultCwd: manager.defaultCwd,
              platform: process.platform,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '无法读取目录' });
          }
          return;
        }
        if (pathname === '/api/projects' && method === 'GET') {
          const data = await getProjects(url.searchParams.get('refresh') === '1');
          sendJson(res, 200, data);
          return;
        }
        if (pathname === '/api/projects/sessions' && method === 'GET') {
          const target = url.searchParams.get('path') || manager.defaultCwd;
          const data = await manager.discoverProjectSessions(target, {
            refresh: url.searchParams.get('refresh') === '1',
          });
          sendJson(res, 200, data);
          return;
        }
        if (pathname === '/api/projects/sessions/external-resume' && method === 'GET') {
          try {
            const data = await manager.resolveExternalSessionResumeAsync({
              agentId: url.searchParams.get('agent'),
              cwd: url.searchParams.get('cwd'),
              startedAt: url.searchParams.get('startedAt'),
              projectPath: url.searchParams.get('path') || '',
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '无法查找可恢复的会话',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/project/tree') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const data = await listProjectTree(target, {
              dir: url.searchParams.get('dir') || '',
              limit: url.searchParams.get('limit') || undefined,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '无法读取工程目录', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/project/file' && method === 'GET') {
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const data = await readProjectFile(target, url.searchParams.get('file') || '', {
              maxBytes: url.searchParams.get('maxBytes') || undefined,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '读取工程文件失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/project/file' && (method === 'PUT' || method === 'POST')) {
          try {
            const body = await readJsonBody(req, 8 * 1024 * 1024);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await writeProjectFile(target, body.file, body.content, {
              expectedHash: body.expectedHash,
              force: body.force === true,
            });
            sendJson(res, 200, data);
          } catch (err) {
            const details = err?.details && typeof err.details === 'object' ? err.details : {};
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '保存工程文件失败',
              code: err?.code,
              ...details,
            });
          }
          return;
        }
        if (pathname === '/api/project/ports') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            if (manager.sampler?.enabled) {
              try {
                await manager.sampler.refreshNow();
              } catch {
                // fall back to last snapshot
              }
            }
            let excludePorts = [];
            try {
              const address = httpServer.address();
              if (address && typeof address === 'object' && address.port) excludePorts = [address.port];
            } catch {
              excludePorts = [];
            }
            const data = await listListeningPorts({
              manager,
              paneId: url.searchParams.get('paneId') || '',
              projectPath: target,
              platform: options.platform || process.platform,
              run: options.portsRun,
              excludePorts,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '检测监听端口失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/project/scripts') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            sendJson(res, 200, await readProjectScripts(target));
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '读取工程脚本失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/project/run-script') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const resolved = await resolveProjectScript(target, body.name);
            const pane = manager.spawn({
              adapterId: 'shell',
              cwd: target,
              projectPath: body.projectPath || target,
              cols: body.cols,
              rows: body.rows,
              title: `脚本: ${resolved.script.name}`.slice(0, 80),
              initialCommand: resolved.command,
            });
            sendJson(res, 201, {
              pane,
              packageManager: resolved.packageManager,
              runner: resolved.script?.runner || resolved.packageManager || null,
              script: resolved.script,
            });
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '启动工程脚本失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/project/search') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const flag = (name) => ['1', 'true'].includes(String(url.searchParams.get(name) || '').toLowerCase());
            const data = await searchProjectFiles(target, url.searchParams.get('q') || '', {
              limit: url.searchParams.get('limit') || undefined,
              offset: url.searchParams.get('offset') || 0,
              caseSensitive: flag('case'),
              regex: flag('regex'),
              include: url.searchParams.get('include') || '',
              exclude: url.searchParams.get('exclude') || '',
              type: url.searchParams.get('type') || '',
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '搜索工程失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/repos') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const query = String(url.searchParams.get('q') || '').trim();
          if (query) {
            const data = await searchGithubRepos({
              query,
              limit: url.searchParams.get('limit') || 30,
              sort: url.searchParams.get('sort') || '',
              env,
              run: options.githubRun,
            });
            sendJson(res, 200, data);
            return;
          }
          const refresh = url.searchParams.get('refresh') === '1';
          if (!refresh && githubReposCache && Date.now() - githubReposCache.at < 60000) {
            sendJson(res, 200, githubReposCache.data);
            return;
          }
          const data = await listGithubRepos({ env, run: options.githubRun });
          githubReposCache = { at: Date.now(), data };
          sendJson(res, 200, data);
          return;
        }
        if (pathname === '/api/github/clone') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const body = await readJsonBody(req);
          const result = await cloneGithubRepo(
            { repo: body.repo, dir: body.dir, name: body.name },
            { env, run: options.githubRun, home: os.homedir() },
          );
          projectsCache = null;
          githubProjectCache.clear();
          sendJson(res, 201, {
            project: { name: result.name, path: result.path, isGit: true },
            repo: result.repo,
            method: result.method,
          });
          return;
        }
        if (pathname === '/api/github/list') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const kind = url.searchParams.get('kind') || 'prs';
            if (!['prs', 'issues', 'runs'].includes(kind)) {
              sendJson(res, 400, { error: '列表类型不合法', code: 'INVALID_LIST_KIND' });
              return;
            }
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const requestedLimit = Number(url.searchParams.get('limit'));
            const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
              ? Math.max(1, Math.min(GITHUB_PAGED_LIST_MAX_PAGE, Math.floor(requestedLimit)))
              : 20;
            const requestedOffset = Number(url.searchParams.get('offset'));
            const offset = Number.isFinite(requestedOffset) && requestedOffset > 0
              ? Math.min(GITHUB_PAGED_LIST_SCAN_MAX, Math.floor(requestedOffset))
              : 0;
            const cursor = url.searchParams.get('cursor') || '';
            if (cursor.length > 4096) {
              sendJson(res, 400, { error: '分页游标不合法', code: 'INVALID_CURSOR' });
              return;
            }
            const requestedState = url.searchParams.get('state');
            const listState = requestedState === 'closed' || requestedState === 'all' ? requestedState : 'open';
            const actionStatus = normalizeGithubRunStatus(url.searchParams.get('runStatus'));
            const search = url.searchParams.get('search') || '';
            const filter = url.searchParams.get('filter') || 'all';
            const refresh = url.searchParams.get('refresh') === '1';
            const cacheKey = `list|${JSON.stringify([
              process.platform === 'win32' ? target.toLowerCase() : target,
              kind,
              limit,
              offset,
              cursor,
              listState,
              actionStatus,
              search.trim(),
              filter,
            ])}`;
            const cached = githubProjectCache.get(cacheKey);
            if (!refresh && cached && Date.now() - cached.at < 30000) {
              sendJson(res, 200, cached.data);
              return;
            }
            const data = await listProjectGithubItems(kind, target, {
              env,
              run: options.githubRun,
              limit,
              offset,
              cursor,
              state: listState,
              runStatus: actionStatus,
              search,
              filter,
            });
            if (githubProjectCache.size > 24) githubProjectCache.clear();
            githubProjectCache.set(cacheKey, { at: Date.now(), data });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '无法读取 GitHub 列表',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/github/project') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const refresh = url.searchParams.get('refresh') === '1';
            const requestedLimit = Number(url.searchParams.get('limit'));
            const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
              ? Math.max(1, Math.min(GITHUB_PROJECT_LIST_MAX_LIMIT, Math.floor(requestedLimit)))
              : 5;
            const requestedState = url.searchParams.get('state');
            const listState = requestedState === 'closed' || requestedState === 'all' ? requestedState : 'open';
            const actionStatus = normalizeGithubRunStatus(url.searchParams.get('runStatus'));
            const probeMore = url.searchParams.get('probe') === '1';
            const cacheKey = `${process.platform === 'win32' ? target.toLowerCase() : target}|${limit}|${listState}|${actionStatus}|${probeMore ? 'probe' : 'plain'}`;
            const cached = githubProjectCache.get(cacheKey);
            if (!refresh && cached && Date.now() - cached.at < 30000) {
              sendJson(res, 200, cached.data);
              return;
            }
            const data = await describeProjectGithub(target, { env, run: options.githubRun, limit, state: listState, runStatus: actionStatus, probeMore });
            if (githubProjectCache.size > 24) githubProjectCache.clear();
            githubProjectCache.set(cacheKey, { at: Date.now(), data });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '无法读取 GitHub 工程信息',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/github/notifications') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const refresh = url.searchParams.get('refresh') === '1';
            if (!refresh && githubNotificationsCache && Date.now() - githubNotificationsCache.at < 30000) {
              sendJson(res, 200, githubNotificationsCache.data);
              return;
            }
            const data = await listGithubNotifications({
              env,
              run: options.githubRun,
              limit: url.searchParams.get('limit') || 20,
            });
            githubNotificationsCache = { at: Date.now(), data };
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '读取 GitHub 通知失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/github/notifications/read') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const data = await markGithubNotificationsRead({ id: body.id }, { env, run: options.githubRun });
            githubNotificationsCache = null;
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '标记通知已读失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/issue') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const data = await getIssueDetails(target, url.searchParams.get('number'), {
              env,
              run: options.githubRun,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取 Issue 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/run/cancel') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await cancelWorkflowRun(
              target,
              body.id,
              { force: body.force === true },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '取消 Actions 运行失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/run/rerun') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await rerunWorkflowRun(
              target,
              body.id,
              { failedOnly: body.failedOnly },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '重新运行 Actions 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/run') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const data = await getWorkflowRunDetails(target, url.searchParams.get('id'), {
              env,
              run: options.githubRun,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取 Actions 运行失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const data = await getPullRequestDetails(target, url.searchParams.get('number'), {
              env,
              run: options.githubRun,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取 PR 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/issue/create') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await createIssue(target, { title: body.title, body: body.body }, { env, run: options.githubRun });
            githubProjectCache.clear();
            sendJson(res, 201, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '创建 Issue 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/issue/comment') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await addIssueComment(target, body.number, body.body, { env, run: options.githubRun });
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '评论 Issue 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/issue/state') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await setIssueState(
              target,
              body.number,
              { state: body.state, comment: body.comment },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '更新 Issue 状态失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/issue/edit') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await editIssue(
              target,
              body.number,
              {
                title: body.title,
                body: body.body,
                addLabels: body.addLabels,
                removeLabels: body.removeLabels,
                addAssignees: body.addAssignees,
                removeAssignees: body.removeAssignees,
              },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '更新 Issue 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/merge') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await mergePullRequest(
              target,
              body.number,
              { method: body.method, deleteBranch: body.deleteBranch },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '合并 PR 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/checkout') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await checkoutPullRequest(target, body.number, { env, run: options.githubRun });
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Checkout PR 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/create') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await createPullRequest(
              target,
              { title: body.title, body: body.body, base: body.base, draft: body.draft },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 201, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '创建 PR 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/review') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await submitPullRequestReview(
              target,
              body.number,
              {
                action: body.action,
                body: body.body,
                comments: body.comments,
                commitId: body.commitId,
              },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '提交 PR 审查失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/comment') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await addPullRequestLineComment(
              target,
              body.number,
              {
                body: body.body,
                path: body.file,
                line: body.line,
                side: body.side,
                startLine: body.startLine,
                startSide: body.startSide,
                commitId: body.commitId,
              },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 201, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '添加行内评论失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/comment/reply') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await replyPullRequestComment(
              target,
              body.number,
              { commentId: body.commentId, body: body.body },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 201, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '回复行内评论失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/thread/resolve') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await setPullRequestThreadResolved(
              target,
              { threadId: body.threadId, resolved: body.resolved },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '更新审查线程状态失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/draft') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await setPullRequestDraft(
              target,
              body.number,
              body.draft,
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '切换 PR 草稿状态失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/state') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await setPullRequestState(
              target,
              body.number,
              { state: body.state, deleteBranch: body.deleteBranch },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '更新 PR 状态失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/github/pr/edit') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const data = await editPullRequest(
              target,
              body.number,
              {
                addLabels: body.addLabels,
                removeLabels: body.removeLabels,
                addReviewers: body.addReviewers,
                removeReviewers: body.removeReviewers,
              },
              { env, run: options.githubRun },
            );
            githubProjectCache.clear();
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '更新 PR 失败', code: err?.code });
          }
          return;
        }
        const subpath = pathname.indexOf('/', 5);
        const workbenchRoute = WORKBENCH_ROUTES.get(subpath === -1 ? pathname : pathname.slice(0, subpath));
        if (workbenchRoute && await workbenchRoute({
          pathname, method, url, req, res, env, manager,
          configDir: runtime.configDir, defaultCwd: manager.defaultCwd,
          run: options.gitRun || options.githubRun, readJsonBody, sendJson,
          onMutated: () => githubProjectCache.clear(),
        })) return;
        if (
          await handleGitApiRoute({
            pathname,
            method,
            url,
            req,
            res,
            env,
            defaultCwd: manager.defaultCwd,
            run: options.gitRun || options.githubRun,
            readJsonBody,
            sendJson,
            onMutated: () => githubProjectCache.clear(),
          })
        ) {
          return;
        }
        if (pathname === '/api/templates') {
          if (method === 'GET') {
            const templates = await listTemplates(templateFile, { maxPanes: manager.maxPanes });
            sendJson(res, 200, { templates });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const allowedAdapters = new Set(['shell', ...runtime.catalog.byId.keys()]);
            const allowedShellProfiles = new Set(
              (manager.listShellProfiles ? manager.listShellProfiles() : []).map((profile) => profile.id),
            );
            const template = await saveTemplate(
              templateFile,
              { name: body.name, layout: body.layout },
              { allowedAdapters, allowedShellProfiles, maxPanes: manager.maxPanes },
            );
            sendJson(res, 201, { template });
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        const templateMatch = /^\/api\/templates\/([^/]+)$/.exec(pathname);
        if (templateMatch) {
          if (method !== 'DELETE') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const ok = await deleteTemplate(templateFile, templateMatch[1], { maxPanes: manager.maxPanes });
          if (!ok) {
            sendJson(res, 404, { error: '模板不存在' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        if (pathname === '/api/files/open') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const body = await readJsonBody(req);
          const result = await opener(
            { path: body.path, line: body.line, column: body.column },
            { env, spawn: options.fileSpawn },
          );
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/files/reveal') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const result = await revealFileLocation(
              { path: body.path, mode: body.mode },
              { platform: options.platform || process.platform, spawn: options.revealSpawn },
            );
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '无法打开文件所在位置', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/clipboard/image') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const body = await readJsonBody(req, 12 * 1024 * 1024);
          const result = await saveClipboardImage(body.dataUrl || body.base64 || body.pngBase64 || '', {
            env,
            dir: options.clipboardDir,
          });
          sendJson(res, 201, result);
          return;
        }
        if (pathname === '/api/magpie/logs') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(
            res,
            200,
            magpie.getLogs ? magpie.getLogs({ lines: Number(url.searchParams.get('lines') || 200) }) : { lines: [], logFile: null },
          );
          return;
        }
        if (pathname === '/api/magpie/status') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, await magpie.status());
          return;
        }
        if (pathname === '/api/magpie/start') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, await magpie.start());
          return;
        }
        if (pathname === '/api/magpie/stop') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, await magpie.stop());
          return;
        }
        if (pathname === '/api/magpie/quota') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, await magpieQuota({ env, run: options.magpieCliRun }));
          return;
        }
        if (pathname === '/api/magpie/usage') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const range = url.searchParams.get('range') || '7d';
          sendJson(res, 200, await magpieUsage({ env, range, run: options.magpieCliRun }));
          return;
        }
        if (pathname === '/api/magpie/select-model') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const data = await selectMagpieModel({
              agent: body.agent,
              model: body.model,
              env,
              run: options.magpieCliRun,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '切换模型失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/magpie/providers') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, listMagpieProviders({ env, home: os.homedir() }));
          return;
        }
        if (pathname === '/api/magpie/provider') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const action = String(body.action || '').trim();
            let data;
            if (action === 'add') {
              data = await addMagpieProvider({
                name: body.name,
                protocol: body.protocol,
                baseUrl: body.baseUrl,
                apiKey: body.apiKey,
                models: body.models,
                env,
                home: os.homedir(),
                run: options.magpieCliRun,
              });
            } else if (action === 'update') {
              data = await updateMagpieProvider({
                id: body.id,
                name: body.name,
                baseUrl: body.baseUrl,
                apiKey: body.apiKey,
                models: body.models,
                env,
                home: os.homedir(),
                run: options.magpieCliRun,
              });
            } else if (action === 'remove') {
              data = await deleteMagpieProvider({
                id: body.id,
                env,
                home: os.homedir(),
                run: options.magpieCliRun,
              });
            } else if (action === 'test') {
              data = await testMagpieProvider({ id: body.id, env, run: options.magpieCliRun });
            } else if (action === 'test-all') {
              data = await testAllMagpieProviders({ env, home: os.homedir(), run: options.magpieCliRun });
            } else {
              sendJson(res, 400, { error: '不支持的 Provider 操作', code: 'INVALID_PROVIDER_ACTION' });
              return;
            }
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Provider 操作失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/magpie/profiles') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          const projectPath = url.searchParams.get('path') || '';
          const data = listMagpieProfiles({ env, home: os.homedir() });
          const bound = projectPath
            ? getProjectProfileBinding(projectProfilesFile, projectPath, { platform: process.platform })
            : null;
          sendJson(res, 200, {
            ...data,
            projectPath: projectPath || null,
            boundProfile: bound?.profile || null,
            boundAt: bound?.updatedAt || null,
          });
          return;
        }
        if (pathname === '/api/magpie/profile') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const action = String(body.action || '').trim();
            if (action === 'bind' || action === 'unbind') {
              if (action === 'bind') {
                const profiles = listMagpieProfiles({ env, home: os.homedir() });
                const target = String(body.name || '').trim();
                if (!profiles.profiles.some((item) => item.name === target)) {
                  sendJson(res, 404, { error: `Profile 不存在：${target || '（空）'}`, code: 'PROFILE_NOT_FOUND' });
                  return;
                }
                const binding = setProjectProfileBinding(projectProfilesFile, body.path, target, {
                  platform: process.platform,
                });
                sendJson(res, 200, { ok: true, action, projectPath: body.path, boundProfile: binding.profile });
              } else {
                setProjectProfileBinding(projectProfilesFile, body.path, null, { platform: process.platform });
                sendJson(res, 200, { ok: true, action, projectPath: body.path, boundProfile: null });
              }
              return;
            }
            if (!['save', 'use', 'rm', 'rename'].includes(action)) {
              sendJson(res, 400, { error: '不支持的 Profile 操作', code: 'INVALID_PROFILE_ACTION' });
              return;
            }
            const data = await magpieProfileAction({
              action,
              name: body.name,
              newName: body.newName,
              env,
              run: options.magpieCliRun,
            });
            if (action === 'rename') {
              renameProjectProfileBindings(projectProfilesFile, body.name, body.newName);
            }
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || 'Profile 操作失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/magpie/profile/apply') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const data = await applyProjectProfileBinding({
              file: projectProfilesFile,
              projectPath: body.path,
              env,
              run: options.magpieCliRun,
              platform: process.platform,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '应用 Profile 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/magpie/plugins') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          sendJson(res, 200, await magpiePluginsList({ env, run: options.magpieCliRun }));
          return;
        }
        if (pathname === '/api/magpie/plugin') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const action = String(body.action || '').trim();
            if (action === 'update') {
              sendJson(res, 200, await updateMagpiePlugins({ env, run: options.magpieCliRun }));
            } else if (action === 'on' || action === 'off') {
              sendJson(
                res,
                200,
                await setMagpiePluginState({ action, spec: body.spec, env, run: options.magpieCliRun }),
              );
            } else if (action === 'add') {
              sendJson(res, 200, await installMagpiePlugin({ spec: body.spec, env, run: options.magpieCliRun }));
            } else if (action === 'rm') {
              sendJson(res, 200, await removeMagpiePlugin({ spec: body.spec, env, run: options.magpieCliRun }));
            } else if (action === 'autoupdate') {
              sendJson(
                res,
                200,
                await setMagpiePluginAutoUpdate({ spec: body.spec, mode: body.mode, env, run: options.magpieCliRun }),
              );
            } else {
              sendJson(res, 400, { error: '不支持的插件操作', code: 'INVALID_PLUGIN_ACTION' });
            }
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '插件操作失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/ccs/status') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          let projectEmbit = null;
          try {
            const target = resolveWorkingDirectory(
              url.searchParams.get('path') || manager.defaultCwd,
              manager.defaultCwd,
            );
            const adapter = runtime.catalog.byId.get('embit');
            if (adapter?.executablePath) {
              const cfg = readEmbitConfig(adapter.executablePath, target, env);
              if (cfg.initialized) {
                projectEmbit = { configFile: cfg.configFile, baseUrl: cfg.baseUrl, model: cfg.model };
              }
            }
          } catch {
            projectEmbit = null;
          }
          const data = await detectCcsStatus({
            env,
            home: os.homedir(),
            projectEmbit,
            probePort: options.ccsProbePort,
          });
          sendJson(res, 200, data);
          return;
        }
        if (pathname === '/api/ccs/providers') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const data = await listCcsProviders({ env, home: os.homedir() });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '读取 CCS Provider 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/ccs/import') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const data = await importCcsProviders({
              ids: body.ids,
              env,
              home: os.homedir(),
              run: options.magpieCliRun,
              historyFile: ccsImportHistoryFile,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '导入 CCS Provider 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/ccs/rollback') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const data = await rollbackCcsImport({
              batchId: body.batchId,
              historyFile: ccsImportHistoryFile,
              env,
              run: options.magpieCliRun,
            });
            sendJson(res, 200, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '回滚 CCS 导入失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/ccs/backup') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const data = await backupCcsConfig({
              env,
              home: os.homedir(),
              backupRoot: path.join(runtime.configDir, 'backups'),
            });
            sendJson(res, 201, data);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '备份 CCS 失败', code: err?.code });
          }
          return;
        }
        const agentStatusMatch = /^\/api\/(embit|omp|pi)\/status$/.exec(pathname);
        if (agentStatusMatch) {
          if (method !== 'GET') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const target = resolveWorkingDirectory(url.searchParams.get('path') || manager.defaultCwd, manager.defaultCwd);
            const agentId = agentStatusMatch[1];
            const adapter = runtime.catalog.byId.get(agentId);
            const executable = adapter?.executablePath || null;
            const env = runtime.env || process.env;
            const info =
              agentId === 'embit'
                ? await describeEmbit(executable, target, env)
                : agentId === 'omp'
                  ? await describeOmpAsync(executable, target, env)
                  : describePi(executable, target, env);
            sendJson(res, 200, info);
          } catch (err) {
            sendJson(res, 400, { error: err?.message || '无法读取工程目录' });
          }
          return;
        }
        if (pathname === '/api/embit/configure') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const adapter = runtime.catalog.byId.get('embit');
            const executable = adapter?.executablePath;
            if (!executable) {
              sendJson(res, 400, { error: '未检测到 Embit 可执行文件', code: 'EMBIT_UNAVAILABLE' });
              return;
            }
            const baseUrl =
              typeof body.baseUrl === 'string' && body.baseUrl.trim()
                ? body.baseUrl.trim()
                : `${resolveMagpieUrl(env).replace(/\/+$/, '')}/v1`;
            const data = await initializeAndConfigureEmbitProject({
              agentExecutable: executable,
              cwd: target,
              env,
              model: body.model,
              baseUrl,
              providerType: body.providerType || 'openai',
              apiKeyEnv: body.apiKeyEnv || 'EMBIT_API_KEY',
              apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
              credentialSourceProject:
                typeof body.credentialSourceProject === 'string' ? body.credentialSourceProject.trim() : '',
              credentialStore:
                body.credentialStore === 'file' || body.credentialStore === 'windows-dpapi'
                  ? body.credentialStore
                  : undefined,
            });
            sendJson(res, 200, { ...data, info: await describeEmbit(executable, target, env) });
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, { error: err?.message || '配置 Embit 失败', code: err?.code });
          }
          return;
        }
        if (pathname === '/api/embit/credential') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const adapter = runtime.catalog.byId.get('embit');
            const executable = adapter?.executablePath;
            if (!executable) {
              sendJson(res, 400, { error: '未检测到 Embit 可执行文件', code: 'EMBIT_UNAVAILABLE' });
              return;
            }
            const action = String(body.action || '').trim();
            let data;
            if (action === 'save') {
              data = await saveEmbitProjectCredential(executable, target, env, {
                apiKeyEnv: body.apiKeyEnv || 'EMBIT_API_KEY',
                apiKey: body.apiKey,
                credentialStore:
                  body.credentialStore === 'file' || body.credentialStore === 'windows-dpapi'
                    ? body.credentialStore
                    : undefined,
              });
            } else if (action === 'clear') {
              data = await clearEmbitProjectCredential(executable, target, env, {
                apiKeyEnv: body.apiKeyEnv || 'EMBIT_API_KEY',
              });
            } else if (action === 'secure') {
              data = await secureEmbitProjectCredential(executable, target, env);
            } else {
              sendJson(res, 400, { error: '不支持的 Embit 凭据操作', code: 'INVALID_CREDENTIAL_ACTION' });
              return;
            }
            sendJson(res, 200, { ...data, info: await describeEmbit(executable, target, env) });
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '更新 Embit 凭据失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/embit/doctor') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const adapter = runtime.catalog.byId.get('embit');
            const executable = adapter?.executablePath;
            if (!executable) {
              sendJson(res, 400, { error: '未检测到 Embit 可执行文件', code: 'EMBIT_UNAVAILABLE' });
              return;
            }
            const result = await inspectEmbitDoctor(executable, target, env);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '读取 Embit 诊断失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/embit/test') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: '不支持的请求方法' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const target = resolveWorkingDirectory(body.path || manager.defaultCwd, manager.defaultCwd);
            const adapter = runtime.catalog.byId.get('embit');
            const executable = adapter?.executablePath;
            if (!executable) {
              sendJson(res, 400, { error: '未检测到 Embit 可执行文件', code: 'EMBIT_UNAVAILABLE' });
              return;
            }
            const result = await testEmbitModel({ agentExecutable: executable, cwd: target, env });
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, Number(err?.status) || 400, {
              error: err?.message || '测试 Embit 模型连接失败',
              code: err?.code,
            });
          }
          return;
        }
        if (pathname === '/api/panes' && method === 'POST') {
          const body = await readJsonBody(req);
          let envOverrides = null;
          const embitModel = typeof body.magpieModel === 'string' ? body.magpieModel.trim() : '';
          if (body.adapterId === 'embit') {
            const adapter = runtime.catalog.byId.get('embit');
            const executable = adapter?.executablePath;
            if (!executable) {
              sendJson(res, 400, { error: '未检测到 Embit 可执行文件', code: 'EMBIT_UNAVAILABLE' });
              return;
            }
            let cwdTarget;
            try {
              cwdTarget = resolveWorkingDirectory(body.cwd, manager.defaultCwd);
            } catch (err) {
              sendJson(res, 400, { error: err?.message || '工作目录不存在', code: 'INVALID_DIR' });
              return;
            }
            if (embitModel) {
              const magpieBaseUrl = `${resolveMagpieUrl(env).replace(/\/+$/, '')}/v1`;
              const apiKey = resolveMagpieApiKey({ env });
              envOverrides = await runSerializedEmbitInit(cwdTarget, async () => {
                const config = readEmbitConfig(executable, cwdTarget, env);
                if (config.initialized) {
                  configureEmbitProject({
                    agentExecutable: executable,
                    cwd: cwdTarget,
                    env,
                    model: embitModel,
                    baseUrl: magpieBaseUrl,
                    providerType: 'openai',
                    apiKeyEnv: 'EMBIT_API_KEY',
                  });
                  return { EMBIT_API_KEY: apiKey };
                }
                return { EMBIT_MODEL: embitModel, EMBIT_BASE_URL: magpieBaseUrl, EMBIT_API_KEY: apiKey };
              });
            } else {
              await runSerializedEmbitInit(cwdTarget, async () => {
                const config = readEmbitConfig(executable, cwdTarget, env);
                if (!config.initialized) {
                  const preset = (await readSettings(settingsFile)).embitDefault;
                  if (preset?.model && preset?.baseUrl) {
                    try {
                      await initializeAndConfigureEmbitProject({
                        agentExecutable: executable,
                        cwd: cwdTarget,
                        env,
                        model: preset.model,
                        baseUrl: preset.baseUrl,
                        providerType: preset.providerType,
                        apiKeyEnv: preset.apiKeyEnv,
                        credentialSourceProject: preset.sourceProject,
                      });
                    } catch (err) {
                      logger.warn?.(`[agentsplit] could not apply default Embit config: ${err.message}`);
                    }
                  }
                }
              });
            }
          }
          const pane = manager.spawn({
            adapterId: body.adapterId,
            cwd: body.cwd,
            projectPath: body.projectPath || null,
            cols: body.cols,
            rows: body.rows,
            title: body.title,
            shellProfileId: body.shellProfileId,
            initialCommand: body.initialCommand,
            resumeSession: body.resumeSession,
            remote: body.remote,
            envOverrides,
          });
          sendJson(res, 201, { pane });
          return;
        }
        const paneMatch = /^\/api\/panes\/([^/]+)(?:\/(restart|input-lock|screen|input|wait|release-claim))?$/.exec(pathname);
        if (paneMatch) {
          const paneId = paneMatch[1];
          const isRestart = paneMatch[2] === 'restart';
          const isInputLock = paneMatch[2] === 'input-lock';
          const isScreen = paneMatch[2] === 'screen';
          const isInput = paneMatch[2] === 'input';
          const isWait = paneMatch[2] === 'wait';
          const isReleaseClaim = paneMatch[2] === 'release-claim';
          if (isReleaseClaim) {
            if (method !== 'POST') {
              sendJson(res, 405, { error: '不支持的请求方法' });
              return;
            }
            const released = manager.releaseDelegateClaim?.(paneId) === true;
            sendJson(res, 200, { ok: true, paneId, released });
            return;
          }
          if (isWait) {
            if (method !== 'GET') {
              sendJson(res, 405, { error: '不支持的请求方法' });
              return;
            }
            const sinceRaw = url.searchParams.get('since');
            const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
            const timeoutRaw = Number.parseInt(url.searchParams.get('timeoutMs') || '', 10);
            const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(600000, Math.max(0, timeoutRaw)) : 0;
            const snapshot = () => {
              const meta = manager.getMeta(paneId);
              return {
                paneId,
                exists: Boolean(meta),
                version: meta ? (paneVersions.get(paneId) || 0) : 0,
                pane: meta || null,
              };
            };
            const initial = snapshot();
            // Without `since` the endpoint returns the current snapshot and
            // version so callers can then long-poll from that exact version.
            if (since === null) {
              sendJson(res, 200, { ...initial, changed: false, timedOut: false });
              return;
            }
            if (!initial.exists || initial.version !== since || timeoutMs === 0) {
              sendJson(res, 200, {
                ...initial,
                changed: initial.exists && initial.version !== since,
                timedOut: false,
              });
              return;
            }
            registerVersionWaiter(paneId, timeoutMs, res, (timedOut) => {
              const current = snapshot();
              sendJson(res, 200, {
                ...current,
                changed: !current.exists || current.version !== since,
                timedOut,
              });
            });
            return;
          }
          if (isScreen) {
            if (method !== 'GET') {
              sendJson(res, 405, { error: '不支持的请求方法' });
              return;
            }
            const meta = manager.getMeta(paneId);
            if (!meta) {
              sendJson(res, 404, { error: '窗格不存在' });
              return;
            }
            const parsed = Number.parseInt(url.searchParams.get('lines') || '', 10);
            const screen = manager.getScreenText(paneId, { lines: Number.isFinite(parsed) ? parsed : 120 });
            if (!screen) {
              sendJson(res, 404, { error: '窗格不存在' });
              return;
            }
            sendJson(res, 200, { paneId, ...screen, pane: meta });
            return;
          }
          if (isInput) {
            if (method !== 'POST') {
              sendJson(res, 405, { error: '不支持的请求方法' });
              return;
            }
            const body = await readJsonBody(req);
            const data = typeof body?.data === 'string' ? body.data : '';
            if (!data.length || data.length > MAX_PANE_INPUT_CHARS) {
              sendJson(res, 400, { error: `输入内容须为 1–${MAX_PANE_INPUT_CHARS} 字符` });
              return;
            }
            const meta = manager.getMeta(paneId);
            if (!meta) {
              sendJson(res, 404, { error: '窗格不存在' });
              return;
            }
            if (!meta.running) {
              sendJson(res, 409, { error: '窗格未在运行', code: 'PANE_NOT_RUNNING' });
              return;
            }
            if (meta.inputLocked) {
              sendJson(res, 409, { error: '窗格输入已锁定', code: 'INPUT_LOCKED' });
              return;
            }
            // Delegation writes must succeed only while the pane is still an
            // available idle agent, and atomically claim it so concurrent
            // callers cannot interleave prompts before the pane leaves idle.
            if (body?.requireIdleAgent === true) {
              if (!isAvailableAgent(meta)) {
                sendJson(res, 409, { error: '窗格当前不可委派（忙碌、已锁定或已被其他委派占用）', code: 'PANE_NOT_READY' });
                return;
              }
              if (!manager.claimIdleAgent(paneId, { ttlMs: body?.claimTtlMs })) {
                sendJson(res, 409, { error: '窗格已被其他委派占用', code: 'PANE_BUSY' });
                return;
              }
            }
            const payload = body?.submit === true && !data.endsWith('\r') ? `${data}\r` : data;
            if (!manager.write(paneId, payload)) {
              if (body?.requireIdleAgent === true) manager.releaseDelegateClaim(paneId);
              sendJson(res, 409, { error: '窗格未接受输入', code: 'WRITE_FAILED' });
              return;
            }
            sendJson(res, 200, { ok: true, paneId, bytes: Buffer.byteLength(payload) });
            return;
          }
          if (isRestart && method === 'POST') {
            sendJson(res, 200, { pane: manager.restart(paneId) });
            return;
          }
          if (isInputLock) {
            if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
              sendJson(res, 405, { error: '不支持的请求方法' });
              return;
            }
            const body = await readJsonBody(req);
            const pane = manager.setInputLock(paneId, body?.locked === true);
            if (!pane) {
              sendJson(res, 404, { error: '窗格不存在' });
              return;
            }
            sendJson(res, 200, { pane });
            return;
          }
          if (method === 'PATCH' && !isRestart) {
            const body = await readJsonBody(req);
            if (Object.prototype.hasOwnProperty.call(body, 'agentOverride')) {
              manager.setAgentOverride(paneId, body.agentOverride);
            }
            if (Object.prototype.hasOwnProperty.call(body, 'title')) {
              manager.rename(paneId, body.title);
            }
            if (Object.prototype.hasOwnProperty.call(body, 'inputLocked')) {
              manager.setInputLock(paneId, body.inputLocked === true);
            }
            sendJson(res, 200, { pane: manager.getMeta(paneId) });
            return;
          }
          if (method === 'DELETE' && !isRestart) {
            const ok = manager.kill(paneId);
            if (!ok) {
              sendJson(res, 404, { error: '窗格不存在' });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 405, { error: '不支持的请求方法' });
          return;
        }
        sendJson(res, 404, { error: '接口不存在' });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        await sendFile(req, res, path.join(PUBLIC_DIR, 'index.html'), method);
        return;
      }
      if (VENDOR_FILES[pathname]) {
        await sendFile(req, res, VENDOR_FILES[pathname], method, 'public, max-age=3600');
        return;
      }
      if (
        pathname === '/app.js' ||
        pathname === '/tokens.css' ||
        pathname === '/styles.css' ||
        pathname === '/theme-dark.css' ||
        pathname === '/attention.css' ||
        pathname === '/task-board.css' ||
        pathname === '/task-review.css' ||
        pathname === '/agent-comparison.css' ||
        pathname === '/session-history.css' ||
        pathname === '/checkpoints.css' ||
        pathname === '/worktree-risks.css' ||
        pathname === '/workbench-hub.css' ||
        pathname === '/favicon.svg'
      ) {
        await sendFile(req, res, path.join(PUBLIC_DIR, pathname.slice(1)), method);
        return;
      }
      if (pathname.startsWith('/src/')) {
        const relative = pathname.slice('/src/'.length);
        if (!/^[a-zA-Z0-9._/-]+\.js$/.test(relative) || relative.includes('..')) {
          sendText(res, 404, 'Not found');
          return;
        }
        const filePath = path.resolve(PUBLIC_DIR, 'src', relative);
        if (!filePath.startsWith(path.join(PUBLIC_DIR, 'src') + path.sep)) {
          sendText(res, 404, 'Not found');
          return;
        }
        await sendFile(req, res, filePath, method);
        return;
      }
      sendText(res, 404, 'Not found');
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (status >= 500) logger.error?.('[agentsplit] request error:', err);
      if (!res.headersSent) {
        const details = err?.details && typeof err.details === 'object' && !Array.isArray(err.details) ? err.details : {};
        sendJson(res, status, { error: err?.message || '服务器错误', code: err?.code, ...details });
      } else {
        res.end();
      }
    }
  };

  const httpServer = http.createServer(handler);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  wss.on('error', (err) => {
    logger.warn?.(`[agentsplit] websocket server error: ${err?.message || err}`);
  });

  const broadcast = (message) => {
    const payload = JSON.stringify(message);
    for (const ws of clients) {
      if (ws.readyState !== WebSocket.OPEN || !ws.attached) continue;
      if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        // A slow/stalled client would otherwise accumulate an unbounded send queue.
        // Drop it; it can reconnect and recover from the replay/snapshot buffer.
        try {
          ws.terminate();
        } catch {
          // close handler cleans up
        }
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        // close handler cleans up
      }
    }
  };

  const presenceSnapshot = () => {
    const now = Date.now();
    const attached = [];
    const activeInputs = [];
    for (const ws of clients) {
      if (!ws.attached || ws.readyState !== WebSocket.OPEN) continue;
      attached.push({
        id: ws.clientId,
        connectedAt: ws.attachedAt || ws.connectedAt || now,
        userAgent: ws.clientLabel || '',
      });
      if (ws.lastInputAt && now - ws.lastInputAt < 6000 && ws.lastPaneId) {
        activeInputs.push({
          clientId: ws.clientId,
          paneId: ws.lastPaneId,
          at: ws.lastInputAt,
        });
      }
    }
    return { type: 'presence', clients: attached, activeInputs };
  };

  let presenceTimer = null;
  const broadcastPresence = () => {
    if (presenceTimer) return;
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      broadcast(presenceSnapshot());
    }, 80);
    presenceTimer.unref?.();
  };

  // Coalesce PTY output into short frames so high-throughput programs do not
  // produce one JSON/WebSocket frame per read. Replay buffers still store every
  // original chunk with its seq; the merged message carries the last seq.
  const rawBatchMs = Number(options.outputBatchMs ?? env.AGENTSPLIT_OUTPUT_BATCH_MS ?? 16);
  const outputBatchMs = Number.isFinite(rawBatchMs) ? Math.max(0, Math.min(500, rawBatchMs)) : 16;
  const outputBatchMaxChars = 64 * 1024;
  const pendingOutput = new Map();
  let outputFlushTimer = null;

  const hasAttachedClients = () => {
    for (const ws of clients) {
      if (ws.attached && ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  };

  const clearPendingOutput = () => {
    pendingOutput.clear();
    if (outputFlushTimer) {
      clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
    }
  };

  const flushPendingOutput = () => {
    if (outputFlushTimer) {
      clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
    }
    if (!pendingOutput.size) return;
    const entries = Array.from(pendingOutput.values());
    pendingOutput.clear();
    for (const entry of entries) {
      broadcast({ type: 'output', paneId: entry.paneId, data: entry.data, seq: entry.seq });
    }
  };

  const queueOutput = ({ paneId, data, seq }) => {
    if (typeof paneId !== 'string' || typeof data !== 'string' || !data) return;
    if (outputBatchMs <= 0) {
      broadcast({ type: 'output', paneId, data, seq });
      return;
    }
    // Without attached clients there is nothing to stream; attach replays from
    // the manager's ring buffer instead.
    if (!hasAttachedClients()) return;
    let entry = pendingOutput.get(paneId);
    if (!entry) {
      entry = { paneId, data: '', chars: 0, seq };
      pendingOutput.set(paneId, entry);
    }
    entry.data += data;
    entry.chars += data.length;
    entry.seq = seq;
    if (entry.chars >= outputBatchMaxChars) {
      flushPendingOutput();
      return;
    }
    if (!outputFlushTimer) {
      outputFlushTimer = setTimeout(flushPendingOutput, outputBatchMs);
      outputFlushTimer.unref?.();
    }
  };

  const paneWebhookState = new Map();
  const notifyPaneWebhook = (pane) => {
    if (!pane || typeof pane !== 'object' || !pane.id) return;
    const prev = paneWebhookState.get(pane.id) || { status: null, running: null };
    const next = { status: pane.status || null, running: pane.running === true };
    paneWebhookState.set(pane.id, next);
    if (prev.status === null && prev.running === null) return;
    const base = {
      paneId: pane.id,
      paneTitle: pane.title || '',
      agent: pane.agent?.name || pane.agent?.id || null,
      projectPath: pane.projectPath || null,
      cwd: pane.cwd || null,
    };
    if (prev.running === true && next.running === false) {
      const exitCode = Number.isInteger(pane.exitCode) ? pane.exitCode : null;
      webhookNotifier
        .notify({
          type: 'pane_exited',
          ...base,
          exitCode,
          title: `窗格已退出：${pane.title || pane.id}`,
          body: exitCode === null ? '进程已退出' : `退出码 ${exitCode}`,
        })
        .catch(() => {});
      return;
    }
    if (prev.status !== 'blocked' && next.status === 'blocked' && next.running) {
      webhookNotifier
        .notify({
          type: 'waiting_input',
          ...base,
          title: `等待输入：${pane.title || pane.id}`,
          body: pane.statusMessage || 'Agent 正在等待你的确认或输入',
        })
        .catch(() => {});
      return;
    }
    if ((prev.status === 'working' || prev.status === 'blocked') && next.status === 'idle' && pane.statusVisible) {
      webhookNotifier
        .notify({
          type: 'agent_idle',
          ...base,
          title: `任务完成：${pane.title || pane.id}`,
          body: 'Agent 已回到空闲状态',
        })
        .catch(() => {});
    }
  };

  manager.on('pane', (pane) => {
    flushPendingOutput();
    updatePaneStatusSignature(pane.id, paneStatusSignature(pane));
    updateAttentionSignature(pane.id, pane);
    broadcast({ type: 'pane', pane });
    try {
      notifyPaneWebhook(pane);
    } catch {
      // Notification failures must never affect pane updates.
    }
  });
  manager.on('removed', ({ paneId }) => {
    flushPendingOutput();
    paneStatusSignatures.delete(paneId);
    updateAttentionSignature(paneId, null);
    bumpPaneVersion(paneId, { removed: true });
    broadcast({ type: 'pane-removed', paneId });
    paneWebhookState.delete(paneId);
  });
  manager.on('reset', ({ paneId }) => {
    flushPendingOutput();
    bumpPaneVersion(paneId);
    broadcast({ type: 'pane-reset', paneId });
  });
  manager.on('output', (event) => queueOutput(event));
  manager.on('clipboard-write', (payload) => {
    flushPendingOutput();
    broadcast({ type: 'clipboard-write', ...payload });
  });
  manager.on('clipboard-read', (payload) => {
    flushPendingOutput();
    broadcast({ type: 'clipboard-read', ...payload });
  });

  wss.on('connection', (ws) => {
    ws.attached = false;
    ws.isAlive = true;
    ws.clientId = crypto.randomUUID();
    ws.connectedAt = Date.now();
    ws.attachedAt = 0;
    ws.lastInputAt = 0;
    ws.lastPaneId = null;
    ws.clientLabel = String(ws._socket?.remoteAddress || '').slice(0, 64);
    clients.add(ws);
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('close', () => {
      clients.delete(ws);
      manager.releaseClientOwnership?.(ws.clientId);
      if (!hasAttachedClients()) {
        clearPendingOutput();
        manager.setClientPresence?.(false);
      } else {
        broadcastPresence();
      }
    });
    ws.on('error', () => {
      clients.delete(ws);
      manager.releaseClientOwnership?.(ws.clientId);
      if (!hasAttachedClients()) manager.setClientPresence?.(false);
      else broadcastPresence();
    });

    const send = (message) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify(message));
      } catch {
        // ignore
      }
    };

    send({
      type: 'hello',
      serverId,
      clientId: ws.clientId,
      version: VERSION,
      maxPanes: manager.maxPanes,
      panes: manager.listPanes(),
    });

    const handleClientMessage = (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        send({ type: 'error', error: '无效的消息格式' });
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'attach') {
        // Deliver queued batches to existing clients before this client
        // replays, otherwise the new client would receive them twice.
        flushPendingOutput();
        ws.attached = true;
        ws.attachedAt = Date.now();
        manager.setClientPresence?.(true);
        const seqs = msg.seqs && typeof msg.seqs === 'object' ? msg.seqs : {};
        const panes = manager.listPanes();
        for (const pane of panes) {
          const replay = manager.getReplay(pane.id, seqs[pane.id]);
          if (replay) send({ type: 'replay', paneId: pane.id, ...replay });
        }
        send({ type: 'sync', panes });
        broadcastPresence();
        return;
      }
      if (msg.type === 'input') {
        if (!ws.attached) return;
        if (typeof msg.paneId !== 'string' || typeof msg.data !== 'string') return;
        if (msg.data.length > 1024 * 1024) return;
        ws.lastPaneId = msg.paneId;
        ws.lastInputAt = Date.now();
        broadcastPresence();
        if (!manager.write(msg.paneId, msg.data, { clientId: ws.clientId })) {
          send({ type: 'input-rejected', paneId: msg.paneId, locked: manager.isInputLocked?.(msg.paneId) === true });
        }
        return;
      }
      if (msg.type === 'clipboard-reply') {
        if (!ws.attached) return;
        if (typeof msg.paneId !== 'string' || typeof msg.text !== 'string') return;
        const selection = !msg.selection || msg.selection === 'c' ? 'c' : null;
        if (!selection) return;
        const bytes = Buffer.from(msg.text.slice(0, 96 * 1024), 'utf8');
        if (bytes.length > 72 * 1024) return;
        const encoded = bytes.toString('base64');
        if (!manager.write(msg.paneId, `\x1b]52;${selection};${encoded}\x1b\\`)) {
          send({ type: 'input-rejected', paneId: msg.paneId, locked: manager.isInputLocked?.(msg.paneId) === true });
        }
        return;
      }
      if (msg.type === 'resize') {
        if (!ws.attached) return;
        if (typeof msg.paneId !== 'string') return;
        manager.resize(msg.paneId, msg.cols, msg.rows, { clientId: ws.clientId });
        return;
      }
      if (msg.type === 'ping') {
        send({ type: 'pong', t: msg.t });
      }
    };
    ws.on('message', (raw) => {
      try {
        handleClientMessage(raw);
      } catch (err) {
        send({ type: 'error', error: '消息处理失败' });
        logger.warn?.(`[agentsplit] websocket message failed: ${err?.message || err}`);
      }
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      // Ignore pre-upgrade socket errors instead of crashing the server.
    });
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (loopbackOnly && !hostHeaderIsLoopback(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // WebSockets are not protected by CORS: only accept the page served by
    // this same local server (or non-browser clients that omit Origin).
    if (!originMatchesHost(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const headerAuthorized = authorized(req);
    const protocolToken = wsProtocolToken(req);
    const protocolAuthorized = Boolean(token && protocolToken && tokensEqual(protocolToken, token));
    if (!headerAuthorized && !protocolAuthorized) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }
  }, 30000);
  heartbeat.unref?.();

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });
  } catch (err) {
    // manager.start()/restore already created PTYs, a sampler worker and
    // background services; release them so a failed bind (EADDRINUSE) exits
    // cleanly instead of hanging the CLI with orphan panes.
    clearInterval(heartbeat);
    clearInterval(webhookDrainTimer);
    clearTimeout(deferredPaneTimer);
    deferredPaneTimer = null;
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    clients.clear();
    try {
      wss.close();
    } catch {
      // ignore
    }
    try {
      manager.close();
    } catch (closeErr) {
      logger.warn?.(`[agentsplit] cleanup after failed listen: ${closeErr?.message || closeErr}`);
    }
    try {
      magpie.dispose();
    } catch {
      // ignore
    }
    throw err;
  }
  httpServer.on('error', (err) => {
    logger.warn?.(`[agentsplit] http server error: ${err?.message || err}`);
  });

  if (
    options.magpieAutoStart === true &&
    env.AGENTSPLIT_MAGPIE_AUTOSTART !== '0' &&
    initialSettings.magpieAutoStart !== false
  ) {
    magpie.autoStart().catch(() => {});
  }

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const baseUrl = `http://${displayHost.includes(':') ? `[${displayHost}]` : displayHost}:${actualPort}`;
  const url = token ? `${baseUrl}/#token=${encodeURIComponent(token)}` : `${baseUrl}/`;

  let closing = null;
  const close = (closeOptions = {}) => {
    if (closing) return closing;
    closing = new Promise((resolve) => {
      clearInterval(heartbeat);
      clearInterval(webhookDrainTimer);
      clearTimeout(deferredPaneTimer);
      deferredPaneTimer = null;
      clearPendingOutput();
      for (const ws of clients) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      clients.clear();
      try {
        wss.close();
      } catch {
        // ignore
      }
      manager.close(closeOptions);
      try {
        magpie.dispose();
      } catch {
        // ignore
      }
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      httpServer.close(() => resolve());
    });
    return closing;
  };

  return {
    server: httpServer,
    wss,
    manager,
    runtime,
    url,
    baseUrl,
    port: actualPort,
    host,
    token,
    serverId,
    version: VERSION,
    state: statePayload,
    magpie,
    agentVersions,
    agentManagement,
    close,
  };
}
