import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCommandCapture } from '../command-launch.js';
import { serializeFileMutation } from '../file-store.js';
import { createJsonStore } from '../store/json-store.js';
import { readSettings, writeSettings } from '../settings.js';
import { readTemplateStore, importTemplates } from '../templates.js';

const FORMAT = 'agentsplit-team-sync';
const FORMAT_VERSION = 1;
const SNAPSHOT_FILE = 'agentsplit-team-sync.json';
const MAX_REMOTE = 1024;
const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,100}$/;
const SAFE_SETTINGS = [
  'uiTheme', 'terminalTheme', 'terminalThemeFollowUi', 'terminalFontSize', 'terminalFontFamily',
  'terminalLineHeight', 'terminalCursorStyle', 'terminalCursorBlink', 'terminalScrollback',
  'terminalBell', 'confirmMultilinePaste', 'copyOnSelect', 'shortcuts',
];
const queues = new Map();
const keyCache = new Map();

function syncError(message, code = 'TEAM_SYNC_FAILED', status = 400, details) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (details !== undefined) error.details = details;
  return error;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function cleanRemote(value) {
  const text = String(value ?? '').trim();
  if (!text || text.length > MAX_REMOTE || /[\u0000-\u001f\u007f]/.test(text) || text.startsWith('-')) {
    throw syncError('Git 远端地址不合法', 'INVALID_REMOTE', 400);
  }
  if (path.isAbsolute(text)) return path.resolve(text);
  if (/^(https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/)/.test(text) || /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(text)) return text;
  throw syncError('Git 远端仅支持 https/ssh/git/file URL、git@host:path 或本地绝对路径', 'INVALID_REMOTE', 400);
}

function cleanBranch(value) {
  const text = String(value ?? '').trim();
  if (!BRANCH_RE.test(text)) throw syncError('分支名不合法', 'INVALID_BRANCH', 400);
  return text;
}

function gitEnv(env) {
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GIT_OPTIONAL_LOCKS: '0' };
}

function gitCommand(env) {
  return String(env?.AGENTSPLIT_GIT || 'git');
}

async function git(cwd, args, { env = process.env, timeout = 120000, input } = {}) {
  try {
    const result = await runCommandCapture(gitCommand(env), args, {
      cwd, env: gitEnv(env), timeoutMs: timeout, maxBuffer: 4 * 1024 * 1024, input,
    });
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return { ok: false, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || ''), code: error?.code, message: error?.message || String(error) };
  }
}

async function keyPair(configDir) {
  const dir = path.resolve(String(configDir));
  if (keyCache.has(dir)) return keyCache.get(dir);
  const file = path.join(dir, 'team-sync-key.json');
  const readExisting = async () => {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      if (parsed?.version === 1 && parsed.publicKeyPem && parsed.privateKeyPem) {
        return { publicKeyPem: parsed.publicKeyPem, privateKeyPem: parsed.privateKeyPem, fingerprint: sha256(parsed.publicKeyPem).slice(0, 32) };
      }
      throw syncError('团队同步密钥文件损坏', 'TEAM_SYNC_KEY_CORRUPT', 500);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  };
  return serializeFileMutation(file, async () => {
    if (keyCache.has(dir)) return keyCache.get(dir);
    const existing = await readExisting();
    if (existing) { keyCache.set(dir, existing); return existing; }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await fs.mkdir(dir, { recursive: true });
    const body = `${JSON.stringify({ version: 1, publicKeyPem, privateKeyPem }, null, 2)}\n`;
    try {
      // Exclusive create: a concurrent process that wins the race leaves its
      // persisted pair in place, and every caller reads that same pair.
      await fs.writeFile(file, body, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const persisted = await readExisting();
      if (!persisted) throw error;
      keyCache.set(dir, persisted);
      return persisted;
    }
    const pair = { publicKeyPem, privateKeyPem, fingerprint: sha256(publicKeyPem).slice(0, 32) };
    keyCache.set(dir, pair);
    return pair;
  });
}

function trustStore(configDir) {
  return createJsonStore({
    file: path.join(configDir, 'team-sync-trust.json'),
    version: 1,
    defaults: () => ({ trusted: [] }),
    validate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.trusted)) {
        throw Object.assign(new Error('团队同步信任文件结构不合法'), { code: 'STORE_CORRUPT' });
      }
      return { trusted: value.trusted.filter((item) => item && typeof item.fingerprint === 'string') };
    },
  });
}

function canonicalRemote(remote) {
  return path.isAbsolute(remote) ? path.resolve(remote) : remote.replace(/\.git\/?$/, '').replace(/\/+$/, '');
}

async function isTrusted(configDir, remote, branch, fingerprint) {
  const data = await trustStore(configDir).read();
  const key = canonicalRemote(remote);
  return (data.trusted || []).some((item) => item.fingerprint === fingerprint && item.branch === branch && canonicalRemote(item.remote) === key);
}

async function rememberTrust(configDir, remote, branch, fingerprint) {
  await trustStore(configDir).update((data) => {
    const key = canonicalRemote(remote);
    if (!(data.trusted || []).some((item) => item.fingerprint === fingerprint && item.branch === branch && canonicalRemote(item.remote) === key)) {
      data.trusted = [...(data.trusted || []), { remote: key, branch, fingerprint, at: new Date().toISOString() }].slice(-100);
    }
  });
}

function cleanLayout(layout) {
  if (!layout || typeof layout !== 'object') return null;
  if (layout.type === 'leaf') return { type: 'leaf', adapterId: layout.adapterId || 'shell', title: String(layout.title || '').slice(0, 120) };
  if (layout.type === 'split') return { type: 'split', dir: layout.dir === 'col' ? 'col' : 'row', ratio: layout.ratio, a: cleanLayout(layout.a), b: cleanLayout(layout.b) };
  return null;
}

async function collectLocalSnapshot(configDir) {
  const settings = await readSettings(path.join(configDir, 'settings.json'));
  const safeSettings = Object.fromEntries(SAFE_SETTINGS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]]));
  const store = await readTemplateStore(path.join(configDir, 'templates.json'));
  const templates = (store.templates || []).map((item) => ({ name: item.name, layout: cleanLayout(item.layout) })).filter((item) => item.name && item.layout);
  return { version: FORMAT_VERSION, exportedAt: new Date().toISOString(), settings: safeSettings, templates };
}

function signSnapshot(payload, pair) {
  const body = stableStringify(payload);
  return {
    format: FORMAT,
    version: FORMAT_VERSION,
    payload,
    checksum: sha256(body),
    publicKey: pair.publicKeyPem,
    signature: crypto.sign(null, Buffer.from(body, 'utf8'), pair.privateKeyPem).toString('base64'),
  };
}

function verifySnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.format !== FORMAT || raw.version !== FORMAT_VERSION) {
    throw syncError('不是有效的 AgentSplit 团队同步快照', 'SNAPSHOT_INVALID', 422);
  }
  if (!raw.payload || typeof raw.payload !== 'object' || typeof raw.checksum !== 'string' || typeof raw.publicKey !== 'string' || typeof raw.signature !== 'string') {
    throw syncError('快照缺少完整性字段', 'SNAPSHOT_INVALID', 422);
  }
  if (sha256(stableStringify(raw.payload)) !== raw.checksum) {
    throw syncError('快照校验和不匹配，内容可能被修改', 'SNAPSHOT_CHECKSUM_MISMATCH', 422);
  }
  let signatureOk = false;
  try {
    signatureOk = crypto.verify(null, Buffer.from(stableStringify(raw.payload), 'utf8'), raw.publicKey, Buffer.from(raw.signature, 'base64'));
  } catch { signatureOk = false; }
  if (!signatureOk) throw syncError('快照签名校验失败', 'SNAPSHOT_SIGNATURE_INVALID', 422);
  const fingerprint = sha256(raw.publicKey).slice(0, 32);
  return {
    raw, payload: raw.payload, fingerprint, signatureOk: true,
    checksum: raw.checksum, signerPublicKey: raw.publicKey,
  };
}

function safePayload(raw) {
  const payload = raw.payload || {};
  const settings = payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings) ? payload.settings : {};
  const templates = Array.isArray(payload.templates) ? payload.templates.map((item) => ({
    name: String(item?.name || '').slice(0, 60),
    layout: cleanLayout(item?.layout),
    createdAt: Number(item?.createdAt) || undefined,
    updatedAt: Number(item?.updatedAt) || undefined,
  })).filter((item) => item.name && item.layout) : [];
  return {
    settings: Object.fromEntries(SAFE_SETTINGS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]])),
    templates,
  };
}

function cacheDir(configDir, remote) {
  return path.join(configDir, 'team-sync', sha256(canonicalRemote(remote)).slice(0, 20));
}

function queueFor(key, task) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const queued = next.catch(() => {});
  queues.set(key, queued);
  return next.finally(() => { if (queues.get(key) === queued) queues.delete(key); });
}

async function ensureRepo(configDir, remote, { env } = {}) {
  const dir = cacheDir(configDir, remote);
  let cloned = false;
  try { await fs.access(dir); cloned = true; } catch { /* not cloned */ }
  await fs.mkdir(path.dirname(dir), { recursive: true });
  if (!cloned) {
    const result = await git(path.dirname(dir), ['clone', '--no-checkout', '--', remote, dir], { env });
    if (!result.ok) {
      // An empty remote cannot be cloned; publish can initialise its own app-owned cache.
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      const init = await git(dir, ['init'], { env });
      if (!init.ok) throw syncError(`无法初始化同步缓存：${init.stderr || init.message}`, 'GIT_FAILED', 502);
      const added = await git(dir, ['remote', 'add', 'origin', remote], { env });
      if (!added.ok) throw syncError(`无法设置同步远端：${added.stderr || added.message}`, 'GIT_FAILED', 502);
    }
  }
  const fetched = await git(dir, ['fetch', '--prune', 'origin'], { env, timeout: 120000 });
  return { dir, fetched };
}

async function ensureBranch(repoDir, branch, { env, create = false } = {}) {
  const remoteRef = await git(repoDir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], { env });
  if (remoteRef.ok) {
    const checkout = await git(repoDir, ['checkout', '-B', branch, `origin/${branch}`], { env });
    if (!checkout.ok) throw syncError(`无法检出分支 ${branch}：${checkout.stderr || checkout.message}`, 'GIT_FAILED', 502);
    return true;
  }
  if (!create) return false;
  const orphan = await git(repoDir, ['checkout', '--orphan', branch], { env });
  if (!orphan.ok) throw syncError(`无法创建分支 ${branch}：${orphan.stderr || orphan.message}`, 'GIT_FAILED', 502);
  const cleaned = await git(repoDir, ['rm', '-rf', '--ignore-unmatch', '.'], { env });
  if (!cleaned.ok) throw syncError(`无法清理同步缓存分支：${cleaned.stderr || cleaned.message}`, 'GIT_FAILED', 502);
  return false;
}

async function fetchRemoteSnapshot(configDir, remote, branch, { env } = {}) {
  const { dir, fetched } = await ensureRepo(configDir, remote, { env });
  if (!fetched.ok) {
    const ref = await git(dir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], { env });
    if (!ref.ok) throw syncError(`无法获取远端分支 ${branch}：${fetched.stderr || fetched.message}`, 'GIT_FETCH_FAILED', 502);
  }
  await ensureBranch(dir, branch, { env, create: false });
  const shown = await git(dir, ['show', `origin/${branch}:${SNAPSHOT_FILE}`], { env });
  if (!shown.ok) throw syncError(`远端分支 ${branch} 没有 ${SNAPSHOT_FILE}`, 'SNAPSHOT_NOT_FOUND', 404);
  let parsed;
  try { parsed = JSON.parse(shown.stdout); } catch { throw syncError('远端快照不是合法 JSON', 'SNAPSHOT_INVALID', 422); }
  return { dir, snapshot: parsed, verified: verifySnapshot(parsed) };
}

function diffPayload(local, remote) {
  const localSettings = local.settings || {};
  const remoteSettings = remote.settings || {};
  const settingChanges = [];
  for (const key of SAFE_SETTINGS) {
    if (JSON.stringify(localSettings[key]) !== JSON.stringify(remoteSettings[key])) {
      settingChanges.push({ key, local: localSettings[key], remote: remoteSettings[key] });
    }
  }
  const localTemplates = new Map((local.templates || []).map((item) => [item.name, item]));
  const remoteTemplates = new Map((remote.templates || []).map((item) => [item.name, item]));
  const added = [...remoteTemplates.keys()].filter((name) => !localTemplates.has(name));
  const removed = [...localTemplates.keys()].filter((name) => !remoteTemplates.has(name));
  const changed = [...remoteTemplates.keys()].filter((name) => localTemplates.has(name) && JSON.stringify(localTemplates.get(name).layout) !== JSON.stringify(remoteTemplates.get(name).layout));
  return { settings: settingChanges, templates: { added, removed, changed }, totalRemoteTemplates: remoteTemplates.size };
}

export const routes = [
  {
    method: 'GET', path: '/api/team-sync/status',
    handler: async ({ configDir }) => {
      const pair = await keyPair(configDir);
      const data = await trustStore(configDir).read();
      return { keyFingerprint: pair.fingerprint, publicKey: pair.publicKeyPem, trusted: data.trusted || [] };
    },
  },
  {
    method: 'POST', path: '/api/team-sync/preview',
    handler: async ({ body, configDir, env }) => {
      const remote = cleanRemote(body?.remote);
      const branch = cleanBranch(body?.branch || 'main');
      return queueFor(cacheDir(configDir, remote), async () => {
        const { snapshot, verified } = await fetchRemoteSnapshot(configDir, remote, branch, { env });
        const payload = safePayload(verified);
        const local = await collectLocalSnapshot(configDir);
        const trusted = await isTrusted(configDir, remote, branch, verified.fingerprint);
        return {
          ok: true, remote, branch, trusted, fingerprint: verified.fingerprint,
          checksum: verified.checksum, signatureOk: verified.signatureOk,
          diff: diffPayload(local, payload), payload,
          signerPublicKey: verified.signerPublicKey, exportedAt: snapshot.payload?.exportedAt || '',
        };
      });
    },
  },
  {
    method: 'POST', path: '/api/team-sync/import',
    handler: async ({ body, configDir, env }) => {
      const remote = cleanRemote(body?.remote);
      const branch = cleanBranch(body?.branch || 'main');
      if (body?.confirm !== true) throw syncError('导入团队配置需要显式 confirm=true', 'CONFIRM_REQUIRED', 400);
      return queueFor(cacheDir(configDir, remote), async () => {
        const { verified } = await fetchRemoteSnapshot(configDir, remote, branch, { env });
        const trusted = await isTrusted(configDir, remote, branch, verified.fingerprint);
        if (!trusted) {
          if (body?.trustFingerprint !== verified.fingerprint) {
            throw syncError('签名公钥尚未受信任，请在预览后提交 trustFingerprint 确认', 'TRUST_REQUIRED', 409, {
              fingerprint: verified.fingerprint, publicKey: verified.signerPublicKey,
            });
          }
          await rememberTrust(configDir, remote, branch, verified.fingerprint);
        }
        const payload = safePayload(verified);
        if (Object.keys(payload.settings).length) {
          await writeSettings(path.join(configDir, 'settings.json'), payload.settings);
        }
        const replaceMode = body?.mode === 'replace';
        const templateResult = payload.templates.length || replaceMode
          ? await importTemplates(path.join(configDir, 'templates.json'), payload.templates, { mode: replaceMode ? 'replace' : 'merge' })
          : { added: 0, updated: 0, total: 0 };
        return {
          ok: true, remote, branch, fingerprint: verified.fingerprint,
          settingsKeys: Object.keys(payload.settings), templates: templateResult,
          warnings: payload.settings.shortcuts ? ['快捷键配置已按安全白名单导入'] : [],
        };
      });
    },
  },
  {
    method: 'POST', path: '/api/team-sync/publish',
    handler: async ({ body, configDir, env }) => {
      const remote = cleanRemote(body?.remote);
      const branch = cleanBranch(body?.branch || 'main');
      if (body?.confirm !== true) throw syncError('发布团队快照需要显式 confirm=true', 'CONFIRM_REQUIRED', 400);
      const push = body?.push === true;
      return queueFor(cacheDir(configDir, remote), async () => {
        const pair = await keyPair(configDir);
        const payload = await collectLocalSnapshot(configDir);
        const envelope = signSnapshot(payload, pair);
        const { dir, fetched } = await ensureRepo(configDir, remote, { env });
        if (!fetched.ok) {
          const ref = await git(dir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], { env });
          if (!ref.ok) throw syncError(`无法访问远端：${fetched.stderr || fetched.message}`, 'GIT_FETCH_FAILED', 502);
        }
        await ensureBranch(dir, branch, { env, create: true });
        await fs.writeFile(path.join(dir, SNAPSHOT_FILE), `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
        const added = await git(dir, ['add', '--', SNAPSHOT_FILE], { env });
        if (!added.ok) throw syncError(`暂存快照失败：${added.stderr || added.message}`, 'GIT_FAILED', 502);
        const diff = await git(dir, ['diff', '--cached', '--quiet'], { env });
        let committed = false;
        let commit = '';
        if (diff.ok) {
          commit = (await git(dir, ['rev-parse', 'HEAD'], { env })).stdout.trim();
        } else {
          const message = String(body?.message || 'Update AgentSplit team snapshot').trim().slice(0, 200) || 'Update AgentSplit team snapshot';
          const commitResult = await git(dir, ['-c', 'user.name=AgentSplit', '-c', 'user.email=agentsplit@local', 'commit', '-m', message], { env });
          if (!commitResult.ok) throw syncError(`提交快照失败：${commitResult.stderr || commitResult.message}`, 'GIT_COMMIT_FAILED', 502);
          committed = true;
          commit = (await git(dir, ['rev-parse', 'HEAD'], { env })).stdout.trim();
        }
        let pushResult = null;
        if (push) {
          const pushed = await git(dir, ['push', '-u', 'origin', branch], { env, timeout: 120000 });
          if (!pushed.ok) throw syncError(`推送团队快照失败：${pushed.stderr || pushed.message}`, 'GIT_PUSH_FAILED', 502);
          pushResult = true;
        }
        return { ok: true, remote, branch, commit, committed, pushed: pushResult === true, checksum: envelope.checksum, fingerprint: pair.fingerprint };
      });
    },
  },
];

export function start() {
  return () => {};
}
