import fsp from 'node:fs/promises';
import path from 'node:path';
import { readSettings, readSettingsStrict, writeSettings } from '../settings.js';
import { readSnippets, importSnippets } from '../snippets.js';
import { listTemplates, importTemplates } from '../templates.js';
import { parseConfigImport } from '../config-backup.js';
import { sendWebhook, validateWebhookUrl } from '../webhook.js';
import { serializeFileMutation, writeFileAtomic } from '../file-store.js';
import { getStoredSecret, storeSecret, deleteSecret } from '../secret-store.js';

/**
 * Settings, config import and webhook routes (moved verbatim from server.js).
 *
 * Required context keys (passed by the parent through the route table mount):
 *   - settingsFile          absolute path to settings.json
 *   - snippetsFile          absolute path to snippets.json (config import only)
 *   - templateFile          absolute path to templates.json (config import only)
 *   - manager               pane manager (uses manager.maxPanes for template validation)
 *   - applySettingsToRuntime(settings, patch) applies live settings; MUST be the
 *                           server's own closure (it also touches magpie state)
 *   - webhookNotifier       createWebhookNotifier() instance (outbox API)
 * Optional:
 *   - webhookFetch, webhookResolveHost  forwarded to sendWebhook for /api/webhook/test
 *
 * Settings writes (settings PUT/PATCH/POST and the settings leg of a config
 * import) share one module-local per-file queue, so concurrent requests cannot
 * interleave writeSettings + applySettingsToRuntime. Config imports are
 * serialized by their own per-settings-file queue.
 */

const settingsQueues = new Map();
const importQueues = new Map();

function routeError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

/** Mirror of server.js `settingsWriteQueue = next.catch(() => {})` chaining. */
function enqueue(map, key, task) {
  const previous = map.get(key) || Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.catch(() => {});
  map.set(key, settled);
  settled.then(() => {
    if (map.get(key) === settled) map.delete(key);
  });
  return next;
}

function requirePath(ctx, key) {
  const value = ctx?.[key];
  if (typeof value !== 'string' || !value) {
    throw routeError(500, `settings route missing context key: ${key}`, 'SETTINGS_ROUTE_CONTEXT_MISSING');
  }
  return value;
}

function requireApplySettings(ctx) {
  const apply = ctx?.applySettingsToRuntime;
  if (typeof apply !== 'function') {
    throw routeError(
      500,
      'settings route missing context key: applySettingsToRuntime',
      'SETTINGS_ROUTE_CONTEXT_MISSING',
    );
  }
  return apply;
}

function requireWebhookNotifier(ctx) {
  const notifier = ctx?.webhookNotifier;
  if (!notifier || typeof notifier.listOutbox !== 'function') {
    throw routeError(500, 'webhook route missing context key: webhookNotifier', 'WEBHOOK_ROUTE_CONTEXT_MISSING');
  }
  return notifier;
}

function outboxSummary(entries) {
  return {
    entries,
    pending: entries.filter((entry) => entry.state === 'pending').length,
    dead: entries.filter((entry) => entry.state === 'dead').length,
  };
}

async function updateSettings(ctx) {
  const settingsFile = requirePath(ctx, 'settingsFile');
  const body = ctx.body || {};
  if (Object.prototype.hasOwnProperty.call(body, 'webhookUrl') && body.webhookUrl) {
    const checked = validateWebhookUrl(body.webhookUrl);
    if (!checked.ok) throw routeError(400, checked.reason, 'INVALID_WEBHOOK_URL');
  }
  const applySettingsToRuntime = requireApplySettings(ctx);
  const settings = await enqueue(settingsQueues, settingsFile, async () => {
    const next = await writeSettings(settingsFile, body);
    applySettingsToRuntime(next, body);
    return next;
  });
  return { settings };
}

async function importConfig(ctx) {
  const settingsFile = requirePath(ctx, 'settingsFile');
  const body = ctx.body || {};
  const payload =
    body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : body;
  const mode = body.mode === 'replace' ? 'replace' : 'merge';
  const parsed = parseConfigImport(payload);
  const snippetsFile = parsed.hasSnippets ? requirePath(ctx, 'snippetsFile') : null;
  const templateFile = parsed.hasTemplates ? requirePath(ctx, 'templateFile') : null;
  const maxPanes = ctx.manager?.maxPanes;

  const runImport = async () => {
    const applySettingsToRuntime = parsed.hasSettings ? requireApplySettings(ctx) : null;
    // Validate every affected store before the first write so a corrupt or
    // unreadable later store cannot leave a partial import behind.
    if (parsed.hasSettings) await readSettingsStrict(settingsFile);
    if (parsed.hasSnippets) await readSnippets(snippetsFile, { strict: true });
    if (parsed.hasTemplates) await listTemplates(templateFile, { maxPanes, strict: true });
    // Snapshots are captured inside each file's mutation lock immediately
    // before this import writes it, so a concurrent edit that lands while the
    // import is starting is part of what a rollback restores instead of being
    // overwritten with an older pre-import copy.
    const snapshots = new Map();
    const captureSnapshot = async (file) => {
      try {
        snapshots.set(file, { exists: true, content: await fsp.readFile(file) });
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        snapshots.set(file, { exists: false });
      }
    };
    // The webhook URL lives in the encrypted vault behind a stable reference;
    // snapshot the value inside the settings lock right before writing so a
    // rollback restores what the old settings file pointed to.
    const settingsConfigDir = path.dirname(path.resolve(settingsFile));
    let previousSecret = null;
    let importedSecret = null;
    // file -> bytes this import persisted (captured inside each write's queue
    // from the persisted value itself), so rollback never clobbers a concurrent edit.
    const writtenFiles = new Map();
    const rollbackSkipped = new Set();
    const recordPersisted = (file) => (persisted) => {
      writtenFiles.set(file, Buffer.from(`${JSON.stringify(persisted, null, 2)}\n`, 'utf8'));
    };
    const fileUnchanged = async (file) => {
      const recorded = writtenFiles.get(file);
      if (!recorded) return false;
      try { return (await fsp.readFile(file)).equals(recorded); } catch { return false; }
    };
    const restoreFileIfUnchanged = async (file) => {
      const snapshot = snapshots.get(file);
      if (!(await fileUnchanged(file))) { rollbackSkipped.add(file); return; }
      if (snapshot.exists) await writeFileAtomic(file, snapshot.content);
      else await fsp.rm(file, { force: true });
    };
    let settings = null;
    let snippetsResult = null;
    let templatesResult = null;
    try {
      if (parsed.hasSettings) {
        settings = await enqueue(settingsQueues, settingsFile, () =>
          serializeFileMutation(path.resolve(settingsFile), async () => {
            await captureSnapshot(settingsFile);
            previousSecret = await getStoredSecret(settingsConfigDir, 'settings.webhookUrl');
            const next = await writeSettings(settingsFile, parsed.settings, { onPersisted: recordPersisted(settingsFile) });
            importedSecret = next?.webhookUrl || null;
            applySettingsToRuntime(next, parsed.settings);
            return next;
          }));
      }
      if (parsed.hasSnippets) {
        snippetsResult = await serializeFileMutation(path.resolve(snippetsFile), async () => {
          await captureSnapshot(snippetsFile);
          return importSnippets(snippetsFile, parsed.snippets, {
            mode, onPersisted: recordPersisted(snippetsFile),
          });
        });
      }
      if (parsed.hasTemplates) {
        templatesResult = await serializeFileMutation(path.resolve(templateFile), async () => {
          await captureSnapshot(templateFile);
          return importTemplates(templateFile, parsed.templates, {
            mode, onPersisted: recordPersisted(templateFile),
          });
        });
      }
    } catch (error) {
      // Roll back already-written files under their mutation queues, and only
      // when no concurrent writer replaced the imported content.
      if (writtenFiles.has(settingsFile)) {
        try {
          await enqueue(settingsQueues, settingsFile, async () => {
            await serializeFileMutation(path.resolve(settingsFile), async () => {
              if (!(await fileUnchanged(settingsFile))) { rollbackSkipped.add(settingsFile); return; }
              if (importedSecret !== previousSecret) {
                let currentSecret;
                try { currentSecret = await getStoredSecret(settingsConfigDir, 'settings.webhookUrl'); }
                catch { rollbackSkipped.add(settingsFile); return; }
                if (currentSecret !== importedSecret) { rollbackSkipped.add(settingsFile); return; }
                if (previousSecret === null) await deleteSecret(settingsConfigDir, 'settings.webhookUrl').catch(() => {});
                else await storeSecret(settingsConfigDir, 'settings.webhookUrl', previousSecret);
              }
              await restoreFileIfUnchanged(settingsFile);
            });
          });
        } catch {
          // Best-effort rollback; the original error is still reported.
        }
      }
      for (const file of [snippetsFile, templateFile].filter(Boolean)) {
        if (!writtenFiles.has(file)) continue;
        try {
          await serializeFileMutation(path.resolve(file), () => restoreFileIfUnchanged(file));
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
      rollbackError.message = rollbackSkipped.size
        ? `配置导入失败；以下文件已被并发修改，未回滚：${[...rollbackSkipped].join('、')}。${rollbackError.message}`
        : `配置导入失败，已回滚：${rollbackError.message}`;
      if (rollbackSkipped.size) rollbackError.rollbackSkipped = [...rollbackSkipped];
      throw rollbackError;
    }
    return { settings, snippetsResult, templatesResult };
  };

  const { settings, snippetsResult, templatesResult } = await enqueue(importQueues, settingsFile, runImport);
  return {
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
  };
}

async function handleOutbox(ctx) {
  const webhookNotifier = requireWebhookNotifier(ctx);
  const body = ctx.body || {};
  const action = String(body.action || 'drain');
  if (action === 'drain') {
    const result = await webhookNotifier.drainOutbox();
    const entries = await webhookNotifier.listOutbox();
    return { ...result, ...outboxSummary(entries) };
  }
  if (action === 'retry') {
    if (typeof body.id !== 'string' || !body.id.trim()) {
      throw routeError(400, 'retry 需要条目 id', 'OUTBOX_ID_REQUIRED');
    }
    const result = await webhookNotifier.retryOutbox(body.id.trim());
    const entries = await webhookNotifier.listOutbox();
    return { status: result.retried ? 200 : 404, data: { ...result, entries } };
  }
  if (action === 'purge-dead') {
    const result = await webhookNotifier.purgeDeadOutbox();
    const entries = await webhookNotifier.listOutbox();
    return { ...result, entries };
  }
  throw routeError(400, '不支持的 outbox 操作', 'INVALID_OUTBOX_ACTION');
}

async function sendTestWebhook(ctx) {
  const settingsFile = requirePath(ctx, 'settingsFile');
  const body = ctx.body || {};
  const current = await readSettings(settingsFile);
  const candidateUrl = typeof body.url === 'string' && body.url.trim() ? body.url : current.webhookUrl;
  const checked = validateWebhookUrl(candidateUrl);
  if (!checked.ok) throw routeError(400, checked.reason, 'INVALID_WEBHOOK_URL');
  if (!checked.url) throw routeError(400, '请先填写 Webhook URL', 'WEBHOOK_URL_REQUIRED');
  const result = await sendWebhook(
    {
      webhookEnabled: true,
      webhookUrl: checked.url,
      webhookFormat: body.format || current.webhookFormat,
    },
    {
      type: 'test',
      title: 'AgentSplit 测试通知',
      body: '这是一条来自 AgentSplit 的测试 Webhook 通知。',
    },
    { fetchImpl: ctx.webhookFetch, resolveHost: ctx.webhookResolveHost },
  );
  return { status: result.ok ? 200 : 502, data: result };
}

export const routes = [
  {
    method: 'GET',
    path: '/api/settings',
    handler: async (ctx) => {
      const settings = await readSettings(requirePath(ctx, 'settingsFile'));
      if (ctx.authScope === 'read') {
        return { settings: { ...settings, webhookUrl: '' }, webhookUrlRedacted: Boolean(settings.webhookUrl) };
      }
      return { settings };
    },
  },
  { method: 'PUT', path: '/api/settings', handler: updateSettings },
  { method: 'PATCH', path: '/api/settings', handler: updateSettings },
  { method: 'POST', path: '/api/settings', handler: updateSettings },
  {
    method: 'POST',
    path: '/api/config/import',
    // The inline handler accepted up to 2 MB of backup JSON.
    bodyLimit: 2 * 1024 * 1024,
    handler: importConfig,
  },
  {
    method: 'GET',
    path: '/api/webhook/outbox',
    handler: async (ctx) => {
      const webhookNotifier = requireWebhookNotifier(ctx);
      return outboxSummary(await webhookNotifier.listOutbox());
    },
  },
  { method: 'POST', path: '/api/webhook/outbox', handler: handleOutbox },
  { method: 'POST', path: '/api/webhook/test', handler: sendTestWebhook },
];
