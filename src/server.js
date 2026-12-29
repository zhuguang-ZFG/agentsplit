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
import { discoverProjects } from './workspace.js';
import { createExtendedRouteTable } from './extended-routes.js';
import { createFeatureRouteTable, startFeatureRuntime } from './features/runtime.js';
import { createOrchestrator } from './autonomy/orchestrator.js';
import { probeAgents } from './agent-probe.js';
import { appendAudit, flushAudit } from './audit.js';
import { attentionEvent } from '../public/src/attention-event.js';
import { openFileLocation } from './open-file.js';
import { createMagpieManager } from './magpie.js';
import { readSettings, migrateSettingsSecrets } from './settings.js';
import { ensureShellIntegrationScripts } from './shell-integration.js';
import { createWebhookNotifier } from './webhook.js';
import { createWebhookOutbox } from './webhook-outbox.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(MODULE_DIR, '../public');
const VERSION = JSON.parse(fs.readFileSync(path.resolve(MODULE_DIR, '../package.json'), 'utf8')).version;

const VENDOR_FILES = {
  '/vendor/xterm.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/xterm/lib/xterm.js'), '/vendor/xterm.css': path.resolve(MODULE_DIR, '../node_modules/@xterm/xterm/css/xterm.css'), '/vendor/addon-fit.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-fit/lib/addon-fit.js'),
  '/vendor/addon-webgl.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-webgl/lib/addon-webgl.js'), '/vendor/addon-search.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-search/lib/addon-search.js'), '/vendor/addon-web-links.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-web-links/lib/addon-web-links.js'),
  '/vendor/addon-unicode11.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-unicode11/lib/addon-unicode11.js'), '/vendor/addon-image.js': path.resolve(MODULE_DIR, '../node_modules/@xterm/addon-image/lib/addon-image.js'),
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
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

function recordRequestAudit(res, status) {
  const context = res?.__audit;
  if (!context || context.recorded) return;
  context.recorded = true;
  const durationMs = Math.max(0, Date.now() - (Number(context.startedAt) || Date.now()));
  if (durationMs > 1000) {
    context.logger?.warn?.(`[agentsplit] slow request ${context.method} ${context.route} ${status} ${durationMs}ms (${context.reqId})`);
  }
  if (!context.configDir) return;
  void appendAudit(context.configDir, {
    ms: Date.now(),
    actor: context.actor,
    method: context.method,
    route: context.route,
    status,
    durationMs,
    reqId: context.reqId,
    project: context.project || undefined,
    target: context.target || context.route, summary: context.summary || undefined,
  });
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
  recordRequestAudit(res, status);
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
  if (!env.AGENTSPLIT_KNOWLEDGE_LEARNING) env.AGENTSPLIT_KNOWLEDGE_LEARNING = 'auto';
  const baseLogger = options.logger || console;
  const logRing = [];
  const recordLog = (level, args) => {
    try {
      const message = args
        .map((item) => (typeof item === 'string' ? item : item instanceof Error ? item.message : (() => {
          try { return JSON.stringify(item); } catch { return String(item); }
        })()))
        .join(' ');
      logRing.push({ at: new Date().toISOString(), level, message: message.slice(0, 2000) });
      if (logRing.length > 500) logRing.shift();
    } catch {
      // Log capture is best-effort.
    }
  };
  const logger = {
    ...baseLogger,
    warn: (...args) => { recordLog('warn', args); baseLogger.warn?.(...args); },
    error: (...args) => { recordLog('error', args); baseLogger.error?.(...args); },
    info: (...args) => { recordLog('info', args); baseLogger.info?.(...args); },
    debug: (...args) => { recordLog('debug', args); baseLogger.debug?.(...args); },
  };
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
  try {
    const migrated = await migrateSettingsSecrets(settingsFile);
    if (migrated?.migrated) logger.info?.('[agentsplit] migrated legacy settings secrets into protected storage');
  } catch (err) {
    logger.warn?.(`[agentsplit] settings secret migration failed: ${err?.message || err}`);
  }
  const initialSettings = await readSettings(settingsFile);
  const host = options.host || env.AGENTSPLIT_HOST || '127.0.0.1';
  const loopbackOnly = isLoopbackHost(host);
  const port = Number(options.port ?? env.AGENTSPLIT_PORT ?? 4310);
  const token = String(options.token ?? env.AGENTSPLIT_TOKEN ?? '');
  const readToken = String(options.readToken ?? env.AGENTSPLIT_READ_TOKEN ?? '');
  const mcpWriteRate = (() => {
    const raw = options.mcpWriteLimit ?? env.AGENTSPLIT_MCP_WRITE_RATE;
    if (raw === undefined || raw === null || raw === '') return 120;
    const numeric = Number(raw);
    return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : 120;
  })();
  const mcpWriteWindow = new Map();
  const MCP_WRITE_WINDOW_MS = 60_000;
  const allowMcpWrite = (bucket) => {
    if (!mcpWriteRate) return true;
    const now = Date.now();
    const list = (mcpWriteWindow.get(bucket) || []).filter((at) => now - at < MCP_WRITE_WINDOW_MS);
    if (list.length >= mcpWriteRate) {
      mcpWriteWindow.set(bucket, list);
      return false;
    }
    list.push(now);
    mcpWriteWindow.set(bucket, list);
    if (mcpWriteWindow.size > 500) {
      for (const [key, times] of mcpWriteWindow) {
        if (!times.length || now - times[times.length - 1] >= MCP_WRITE_WINDOW_MS) mcpWriteWindow.delete(key);
      }
    }
    return true;
  };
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
  const extendedRouteTable = createExtendedRouteTable();
  const featureRouteTable = createFeatureRouteTable();
  let featureCleanup = null;
  let orchestrator = null;
  const getOrchestrator = () => {
    if (!orchestrator) {
      orchestrator = createOrchestrator({
        configDir: runtime.configDir, manager, env,
        run: options.gitRun || options.githubRun,
        githubRun: options.githubRun || options.gitRun,
        logger,
      });
      orchestrator.startDriver({ intervalMs: Number(options.autonomyIntervalMs) || 5000 });
    }
    return orchestrator;
  };

  const serverId = crypto.randomUUID();
  const clients = new Set();
  let projectsCache = null;
  const githubCaches = {
    repos: null,
    notifications: null,
    project: new Map(),
    resetProjects: () => {
      projectsCache = null;
    },
  };
  const templateFile = path.join(runtime.configDir, 'templates.json');
  const snippetsFile = path.join(runtime.configDir, 'snippets.json');
  const workspacesFile = path.join(runtime.configDir, 'project-workspaces.json');
  const clientPrefsFile = path.join(runtime.configDir, 'client-prefs.json');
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

  const tokenScope = (req) => {
    if (!token) return 'full';
    const header = req.headers.authorization || '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!presented) return '';
    if (tokensEqual(presented, token)) return 'full';
    if (readToken && tokensEqual(presented, readToken)) return 'read';
    return '';
  };
  // WebSocket upgrades and privileged paths require the full token; the
  // optional AGENTSPLIT_READ_TOKEN is accepted only for read-only HTTP calls.
  const authorized = (req) => tokenScope(req) === 'full';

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
    let rawPathname;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      rawPathname = url.pathname;
      pathname = decodeURIComponent(rawPathname);
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    const method = req.method || 'GET';
    const reqId = `r-${crypto.randomBytes(4).toString('hex')}`;
    const requestStartedAt = Date.now();
    const clientHeader = String(req.headers['x-agentsplit-client'] || '').trim().toLowerCase();
    if (pathname.startsWith('/api/')) {
      try {
        res.setHeader('X-Request-Id', reqId);
      } catch {
        // Headers may already be sent on aborted sockets.
      }
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        res.__audit = {
          configDir: runtime.configDir,
          logger,
          method,
          route: pathname,
          reqId,
          startedAt: requestStartedAt,
          project: url.searchParams.get('path') || url.searchParams.get('projectPath') || '',
          actor: clientHeader === 'mcp' ? 'mcp' : 'ui',
          clientHeader,
          recorded: false,
        };
      }
    }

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
        const scope = tokenScope(req);
        if (!scope) {
          sendJson(res, 401, { error: '需要访问令牌', code: 'UNAUTHORIZED' });
          return;
        }
        const mutatingRequest = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        if (res.__audit) {
          res.__audit.actor = scope === 'read' ? 'read' : clientHeader === 'mcp' ? 'mcp' : 'ui';
        }
        if (scope === 'read' && mutatingRequest) {
          sendJson(res, 403, { error: '只读令牌不能执行写操作', code: 'INSUFFICIENT_SCOPE' });
          return;
        }
        if (res.__audit?.actor === 'mcp' && mutatingRequest) {
          const bucket = (res.__audit.project || 'global').toLowerCase();
          if (!allowMcpWrite(bucket)) {
            sendJson(res, 429, { error: 'MCP 写操作过于频繁，请稍后再试', code: 'WRITE_RATE_LIMITED' });
            return;
          }
        }
        // Route tables match and decode params from the raw (still encoded)
        // path exactly once; legacy handlers use the already-decoded pathname.
        if (await extendedRouteTable.handle({ pathname: rawPathname, decodedPathname: pathname, method, url, req, res, env, manager, configDir: runtime.configDir, defaultCwd: manager.defaultCwd, readJsonBody, sendJson, getOrchestrator, authScope: scope })) return;
        if (await featureRouteTable.handle({
          pathname: rawPathname, decodedPathname: pathname, method, url, req, res, env, manager, configDir: runtime.configDir,
          defaultCwd: manager.defaultCwd, readJsonBody, sendJson, getOrchestrator, authScope: scope,
          run: options.gitRun || options.githubRun,
          githubRun: options.githubRun, caches: githubCaches,
          runtime, settingsFile, snippetsFile, templateFile, logRing, version: VERSION,
          agentVersions, agentManagement, probeAgents, options, logger, clientPrefsFile, workspacesFile,
          getProjects, httpServer, opener, applySettingsToRuntime, webhookNotifier,
          webhookFetch: options.webhookFetch, webhookResolveHost: options.webhookResolveHost,
          magpie, statePayload, paneVersions, getAttentionVersion: () => attentionVersion,
          registerVersionWaiter, runSerializedEmbitInit, securityHeaders, recordRequestAudit,
        })) return;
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
        pathname === '/autonomy.css' ||
        pathname === '/interaction.css' ||
        pathname === '/terminal.css' ||
        pathname === '/visual-impact.css' ||
        pathname === '/polish.css' ||
        pathname === '/redesign.css' ||
        pathname === '/memory-center.css' ||
        pathname === '/remote-nodes.css' ||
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
        if (!manager.write(msg.paneId, msg.data, { clientId: ws.clientId, processGeneration: msg.processGeneration })) {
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
    try { await featureCleanup?.(); } catch (cleanupErr) { logger.warn?.(`[agentsplit] feature cleanup failed: ${cleanupErr?.message || cleanupErr}`); }
    orchestrator?.stopDriver();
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

  // Start schedulers/automation only after the port is bound: a failed listen
  // (for example EADDRINUSE) must not run catch-up rules that mutate tasks.
  try {
    featureCleanup = await startFeatureRuntime({
      configDir: runtime.configDir, manager, env, defaultCwd: manager.defaultCwd, logger,
      run: options.gitRun || options.githubRun, githubRun: options.githubRun || options.gitRun,
      webhookNotifier, broadcast,
    });
  } catch (err) {
    logger.warn?.(`[agentsplit] feature runtime startup failed: ${err?.message || err}`);
  }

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
      let cleanupPromise;
      try {
        cleanupPromise = Promise.resolve(featureCleanup?.()).catch((err) => {
          logger.warn?.(`[agentsplit] feature cleanup failed: ${err?.message || err}`);
        });
      } catch (err) {
        logger.warn?.(`[agentsplit] feature cleanup failed: ${err?.message || err}`);
        cleanupPromise = Promise.resolve();
      }
      orchestrator?.stopDriver();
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
      let serverClosed = false;
      let cleanupDone = false;
      const maybeResolve = () => {
        if (serverClosed && cleanupDone) resolve(flushAudit(runtime.configDir));
      };
      cleanupPromise.then(() => {
        cleanupDone = true;
        maybeResolve();
      });
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      httpServer.close(() => {
        serverClosed = true;
        maybeResolve();
      });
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
