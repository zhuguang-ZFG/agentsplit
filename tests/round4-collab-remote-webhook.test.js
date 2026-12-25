import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeRemoteTarget,
  buildRemoteSpawnSpec,
  describeRemoteTarget,
  defaultRemoteTitle,
} from '../src/remote-terminals.js';
import {
  validateWebhookUrl,
  normalizeWebhookConfig,
  detectWebhookFormat,
  buildWebhookRequest,
  sendWebhook,
  createWebhookNotifier,
} from '../src/webhook.js';
import { buildConfigExport, parseConfigImport } from '../src/config-backup.js';
import { normalizeSettings, DEFAULT_SETTINGS } from '../src/settings.js';
import { importSnippets, readSnippets } from '../src/snippets.js';
import { importTemplates, listTemplates } from '../src/templates.js';
import { PaneManager } from '../src/pane-manager.js';
import { loadRuntime } from '../src/config.js';
import { startServer } from '../src/server.js';

function makeTempDir(prefix = 'agentsplit-r4b-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Webhook delivery resolves hostnames before posting, so fake fetches need a
// public answer or the private/loopback guard would reject the request.
const PUBLIC_RESOLVER = async () => [{ address: '93.184.216.34', family: 4 }];

function api(baseUrl, pathname, options = {}) {
  return fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  }).then(async (response) => ({ status: response.status, data: await response.json().catch(() => ({})) }));
}

test('remote-terminals validates SSH/Docker targets and builds argument arrays without shell interpolation', () => {
  const ssh = normalizeRemoteTarget({
    kind: 'ssh',
    host: 'example.com',
    user: 'deploy',
    port: '2222',
    identityFile: '/home/u/.ssh/id_ed25519',
  });
  assert.deepEqual(ssh, {
    kind: 'ssh',
    host: 'example.com',
    user: 'deploy',
    port: 2222,
    identityFile: '/home/u/.ssh/id_ed25519',
  });
  const sshSpec = buildRemoteSpawnSpec(ssh, { env: { AGENTSPLIT_SSH: '/usr/bin/ssh' } });
  assert.equal(sshSpec.file, '/usr/bin/ssh');
  assert.deepEqual(sshSpec.args, ['-t', '-p', '2222', '-i', '/home/u/.ssh/id_ed25519', 'deploy@example.com']);
  assert.equal(describeRemoteTarget(ssh), 'ssh -t -p 2222 -i /home/u/.ssh/id_ed25519 deploy@example.com');
  assert.equal(defaultRemoteTitle(ssh), 'SSH · deploy@example.com');

  const bare = normalizeRemoteTarget({ kind: 'ssh', host: '[::1]' });
  assert.equal(bare.host, '::1');
  assert.equal(bare.port, null);
  assert.deepEqual(buildRemoteSpawnSpec(bare, { env: {} }).args, ['-t', '::1']);

  const docker = normalizeRemoteTarget({
    kind: 'docker',
    container: 'dev_box-1',
    shell: '/bin/zsh',
    user: 'root',
    workdir: '/workspace',
  });
  assert.deepEqual(docker, {
    kind: 'docker',
    container: 'dev_box-1',
    shell: '/bin/zsh',
    user: 'root',
    workdir: '/workspace',
  });
  const dockerSpec = buildRemoteSpawnSpec(docker, { env: { AGENTSPLIT_DOCKER: '/usr/bin/docker' } });
  assert.equal(dockerSpec.file, '/usr/bin/docker');
  assert.deepEqual(dockerSpec.args, ['exec', '-it', '-u', 'root', '-w', '/workspace', 'dev_box-1', '/bin/zsh']);
  assert.equal(defaultRemoteTitle(docker), 'Docker · dev_box-1');

  const invalid = [
    { kind: 'ssh', host: 'bad host' },
    { kind: 'ssh', host: 'example.com', port: 70000 },
    { kind: 'ssh', host: 'example.com', port: 1.5 },
    { kind: 'ssh', host: 'example.com', user: 'bad user' },
    { kind: 'ssh', host: 'example.com', identityFile: 'relative/key' },
    { kind: 'docker', container: 'bad container' },
    { kind: 'docker', container: 'ok', shell: 'bash -c rm' },
    { kind: 'docker', container: 'ok', workdir: 'not/absolute;rm' },
    { kind: 'telnet', host: 'example.com' },
    null,
  ];
  for (const input of invalid) {
    assert.throws(() => normalizeRemoteTarget(input), (err) => err?.code === 'INVALID_REMOTE' && err?.status === 400);
  }
});

test('webhook URL validation enforces https, loopback http and blocks metadata targets', () => {
  assert.equal(validateWebhookUrl('').ok, true);
  assert.equal(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc').ok, true);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook').ok, true);
  assert.equal(validateWebhookUrl('http://localhost/hook').ok, true);
  assert.equal(validateWebhookUrl('http://example.com/hook').ok, false);
  assert.equal(validateWebhookUrl('ftp://example.com/hook').ok, false);
  assert.equal(validateWebhookUrl('https://user:pass@example.com/hook').ok, false);
  assert.equal(validateWebhookUrl('https://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateWebhookUrl('https://metadata.google.internal/x').ok, false);
  assert.equal(validateWebhookUrl('https://example.com/hook with space').ok, false);
  assert.equal(validateWebhookUrl(`https://example.com/${'a'.repeat(2100)}`).ok, false);

  const config = normalizeWebhookConfig({
    webhookEnabled: true,
    webhookUrl: 'http://example.com/hook',
    webhookFormat: 'bogus',
    timeoutMs: 99999,
  });
  assert.equal(config.enabled, true);
  assert.equal(config.url, '', 'invalid url is dropped during normalization');
  assert.equal(config.format, 'auto');
  assert.equal(config.timeoutMs, 15000);
});

test('webhook URL validation rejects metadata, private and mapped IPv6 targets', () => {
  for (const url of [
    'https://metadata.google.internal./x',
    'https://10.0.0.5/hook',
    'https://192.168.1.5/hook',
    'https://[::ffff:169.254.169.254]/hook',
  ]) {
    const checked = validateWebhookUrl(url);
    assert.equal(checked.ok, false, url);
    assert.equal(checked.url, '', url);
  }
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook').ok, true);
  assert.equal(validateWebhookUrl('http://localhost/hook').ok, true);
});

test('sendWebhook rejects private or mismatched DNS answers before calling fetch', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return { status: 200 };
  };
  const event = { type: 'test', title: 't', body: 'b' };

  const loopback = await sendWebhook(
    { webhookEnabled: true, webhookUrl: 'https://example.com/hook' },
    event,
    { fetchImpl, resolveHost: async () => [{ address: '127.0.0.1', family: 4 }] },
  );
  assert.equal(loopback.ok, false);
  assert.equal(fetchCalls, 0, 'private DNS answers must be rejected before fetch');

  const localhostPublic = await sendWebhook(
    { webhookEnabled: true, webhookUrl: 'http://localhost:9/hook' },
    event,
    { fetchImpl, resolveHost: PUBLIC_RESOLVER },
  );
  assert.equal(localhostPublic.ok, false);
  assert.equal(fetchCalls, 0, 'a loopback host resolving publicly must be rejected');

  const publicHost = await sendWebhook(
    { webhookEnabled: true, webhookUrl: 'https://example.com/hook' },
    event,
    { fetchImpl, resolveHost: PUBLIC_RESOLVER },
  );
  assert.equal(publicHost.ok, true);
  assert.equal(fetchCalls, 1);
});

test('sendWebhook posts through the pinned built-in HTTP path without fetch', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    const result = await sendWebhook(
      { webhookEnabled: true, webhookUrl: `http://127.0.0.1:${port}/hook`, webhookFormat: 'json' },
      { type: 'test', title: 't', body: 'b' },
    );
    assert.equal(result.ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].url, '/hook');
    const payload = JSON.parse(received[0].body);
    assert.equal(payload.event, 'test');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('webhook request formats and delivery handle 2xx, redirects, failures and timeouts', async () => {
  assert.equal(detectWebhookFormat('https://open.feishu.cn/open-apis/bot/v2/hook/x'), 'feishu');
  assert.equal(detectWebhookFormat('https://oapi.dingtalk.com/robot/send?access_token=x'), 'dingtalk');
  assert.equal(detectWebhookFormat('https://hooks.slack.com/services/x'), 'slack');
  assert.equal(detectWebhookFormat('https://ntfy.sh/topic'), 'ntfy');
  assert.equal(detectWebhookFormat('https://example.com/hook'), 'json');
  assert.equal(detectWebhookFormat('https://example.com/hook', 'slack'), 'slack');

  const event = { type: 'waiting_input', title: '等待输入', body: '需要确认', paneTitle: 'Claude', exitCode: 2 };
  const feishu = JSON.parse(buildWebhookRequest(event, 'feishu').body);
  assert.equal(feishu.msg_type, 'text');
  assert.ok(feishu.content.text.includes('需要确认'));
  assert.ok(feishu.content.text.includes('退出码：2'));
  const dingtalk = JSON.parse(buildWebhookRequest(event, 'dingtalk').body);
  assert.equal(dingtalk.msgtype, 'text');
  const slack = JSON.parse(buildWebhookRequest(event, 'slack').body);
  assert.ok(slack.text.includes('等待输入'));
  const ntfy = buildWebhookRequest(event, 'ntfy');
  assert.ok(/^[\x20-\x7e]+$/.test(ntfy.headers.Title), 'ntfy title header must stay ASCII-safe');
  assert.equal(ntfy.headers.Tags, 'bell');
  const json = JSON.parse(buildWebhookRequest(event, 'json').body);
  assert.equal(json.source, 'AgentSplit');
  assert.equal(json.event, 'waiting_input');
  assert.equal(json.paneTitle, 'Claude');

  const okFetch = async (url, init) => {
    assert.equal(url, 'https://example.com/hook');
    assert.equal(init.redirect, 'manual');
    return { status: 200 };
  };
  const ok = await sendWebhook({ webhookEnabled: true, webhookUrl: 'https://example.com/hook' }, event, {
    fetchImpl: okFetch,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.format, 'json');

  const redirect = await sendWebhook({ webhookEnabled: true, webhookUrl: 'https://example.com/hook' }, event, {
    fetchImpl: async () => ({ status: 302 }),
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(redirect.ok, false);
  assert.equal(redirect.status, 302);

  const failed = await sendWebhook({ webhookEnabled: true, webhookUrl: 'https://example.com/hook' }, event, {
    fetchImpl: async () => ({ status: 500 }),
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 500);

  const disabled = await sendWebhook({ webhookEnabled: false, webhookUrl: 'https://example.com/hook' }, event, {
    fetchImpl: okFetch,
    resolveHost: PUBLIC_RESOLVER,
  });
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.reason, 'disabled');

  const timeout = await sendWebhook({ webhookEnabled: true, webhookUrl: 'https://example.com/hook' }, event, {
    timeoutMs: 500,
    resolveHost: PUBLIC_RESOLVER,
    fetchImpl: (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  assert.equal(timeout.ok, false);
  assert.match(timeout.error, /超时/);
});

test('webhook notifier dedupes identical events and respects the queue limit', async () => {
  let calls = 0;
  const notifier = createWebhookNotifier({
    getConfig: () => ({ webhookEnabled: true, webhookUrl: 'https://example.com/hook', webhookFormat: 'json' }),
    fetchImpl: async () => {
      calls += 1;
      return { status: 200 };
    },
    resolveHost: PUBLIC_RESOLVER,
    logger: { warn() {} },
    minIntervalMs: 0,
    dedupeWindowMs: 5000,
    maxQueue: 2,
  });
  const event = { type: 'agent_idle', paneId: 'p1', title: '任务完成', body: 'done' };
  const first = await notifier.notify(event);
  assert.equal(first.ok, true);
  const duplicate = await notifier.notify({ ...event });
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(calls, 1);

  const pending = [
    notifier.notify({ ...event, body: 'a' }),
    notifier.notify({ ...event, body: 'b' }),
    notifier.notify({ ...event, body: 'c' }),
  ];
  const results = await Promise.all(pending);
  assert.ok(results.some((item) => item.reason === 'queue-full'));
  assert.ok(calls >= 1 && calls <= 3);
});

test('config backup redacts webhook URLs and validates partial imports', () => {
  const exported = buildConfigExport({
    settings: { ...DEFAULT_SETTINGS, webhookEnabled: true, webhookUrl: 'https://example.com/hook', notificationsEnabled: false },
    snippets: [{ id: 'sn_1', title: 'Echo', command: 'echo hi' }],
    templates: [{ id: 'tpl_1', name: 'Single', layout: { type: 'leaf', adapterId: 'shell' } }],
    now: 1700000000000,
  });
  assert.equal(exported.app, 'AgentSplit');
  assert.equal(exported.version, 1);
  assert.equal(exported.settings.webhookUrl, '');
  assert.equal(exported.settings.webhookEnabled, true);
  assert.deepEqual(exported.redacted, ['settings.webhookUrl']);
  assert.equal(exported.snippets.length, 1);
  assert.equal(exported.templates.length, 1);

  assert.throws(() => parseConfigImport(null), (err) => err?.code === 'INVALID_CONFIG_IMPORT');
  assert.throws(() => parseConfigImport({ app: 'Other', settings: {} }), (err) => err?.code === 'UNSUPPORTED_CONFIG_APP');
  assert.throws(() => parseConfigImport({ app: 'AgentSplit', version: 99, settings: {} }), (err) => err?.code === 'UNSUPPORTED_CONFIG_VERSION');
  assert.throws(() => parseConfigImport({ app: 'AgentSplit', version: 1 }), (err) => err?.code === 'INVALID_CONFIG_IMPORT');

  const parsed = parseConfigImport({
    app: 'AgentSplit',
    version: 1,
    settings: { notificationsEnabled: false, webhookUrl: '' },
    snippets: [
      { id: 'sn_1', title: 'Echo', command: 'echo hi' },
      { id: 'sn_bad', title: '', command: '' },
    ],
    templates: [
      { name: 'Single', layout: { type: 'leaf', adapterId: 'shell' } },
      { name: '', layout: { type: 'leaf', adapterId: 'shell' } },
    ],
  });
  assert.equal(parsed.hasSettings, true);
  assert.equal(parsed.settings.notificationsEnabled, false);
  assert.equal('webhookUrl' in parsed.settings, false, 'empty/redacted webhookUrl must not overwrite local config');
  assert.equal(parsed.invalidSnippets, 1);
  assert.equal(parsed.invalidTemplates, 1);
  assert.equal(parsed.snippets.length, 1);
  assert.equal(parsed.templates.length, 1);

  const explicit = parseConfigImport({
    settings: { webhookUrl: 'https://example.com/new-hook' },
  });
  assert.equal(explicit.settings.webhookUrl, 'https://example.com/new-hook');
  const invalidUrl = parseConfigImport({ settings: { webhookUrl: 'http://example.com/hook' } });
  assert.equal('webhookUrl' in invalidUrl.settings, false);
});

test('settings normalize webhook fields and dedupe SSH hosts', () => {
  const settings = normalizeSettings({
    webhookEnabled: true,
    webhookUrl: 'https://example.com/hook',
    webhookFormat: 'dingtalk',
    sshHosts: [
      { name: 'Dev', user: 'deploy', host: 'example.com', port: 2222, identityFile: '/home/u/.ssh/id_ed25519' },
      { name: 'Dup', user: 'deploy', host: 'example.com', port: '2222' },
      { name: 'Bad', host: 'bad host' },
      { host: 'box.local' },
    ],
  });
  assert.equal(settings.webhookEnabled, true);
  assert.equal(settings.webhookUrl, 'https://example.com/hook');
  assert.equal(settings.webhookFormat, 'dingtalk');
  assert.equal(settings.sshHosts.length, 2);
  assert.equal(settings.sshHosts[0].id, 'deploy@example.com:2222');
  assert.equal(settings.sshHosts[0].name, 'Dev');
  assert.equal(settings.sshHosts[0].port, 2222);
  assert.equal(settings.sshHosts[1].id, 'box.local');
  assert.equal(settings.sshHosts[1].name, 'box.local');

  const blank = normalizeSettings({ webhookUrl: 'http://example.com/hook' });
  assert.equal(blank.webhookUrl, '');
  assert.deepEqual(blank.sshHosts, []);
});

test('snippet and template bulk imports merge, replace and count invalid entries', async () => {
  const dir = makeTempDir();
  try {
    const snippetsFile = path.join(dir, 'snippets.json');
    const first = await importSnippets(snippetsFile, [
      { id: 'sn_a', title: 'A', command: 'echo a' },
      { id: 'sn_b', title: 'B', command: 'echo b' },
      { id: 'sn_bad', title: '', command: '' },
    ]);
    assert.equal(first.added, 2);
    assert.equal(first.total, 2);
    const merged = await importSnippets(snippetsFile, [{ id: 'sn_b', title: 'B2', command: 'echo b2' }]);
    assert.equal(merged.updated, 1);
    assert.equal(merged.added, 0);
    assert.equal(merged.total, 2);
    const stored = await readSnippets(snippetsFile);
    assert.equal(stored.find((item) => item.id === 'sn_b').title, 'B2');
    const replaced = await importSnippets(snippetsFile, [{ id: 'sn_c', title: 'C', command: 'echo c' }], { mode: 'replace' });
    assert.equal(replaced.total, 1);
    assert.equal(replaced.snippets[0].id, 'sn_c');

    const templateFile = path.join(dir, 'templates.json');
    const t1 = await importTemplates(templateFile, [
      { id: 'tpl_a', name: 'A', layout: { type: 'leaf', adapterId: 'shell' } },
      { name: 'B', layout: { type: 'leaf', adapterId: 'shell' } },
      { name: 'Bad', layout: { type: 'nope' } },
    ]);
    assert.equal(t1.added, 2);
    assert.equal(t1.total, 2);
    const t2 = await importTemplates(templateFile, [{ id: 'tpl_a', name: 'A2', layout: { type: 'leaf', adapterId: 'shell' } }]);
    assert.equal(t2.updated, 1);
    assert.equal(t2.total, 2);
    const listed = await listTemplates(templateFile, { maxPanes: 6 });
    assert.ok(listed.some((item) => item.name === 'A2'));
    const t3 = await importTemplates(templateFile, [{ name: 'Only', layout: { type: 'leaf', adapterId: 'shell' } }], {
      mode: 'replace',
    });
    assert.equal(t3.total, 1);
    assert.equal(t3.templates[0].name, 'Only');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PaneManager enforces input lock, resize ownership and remote spawn specs', () => {
  const dir = makeTempDir();
  const runtime = { catalog: { byId: new Map(), index: [] } };
  const manager = new PaneManager({
    runtime,
    env: { ...process.env },
    processScan: false,
    herdrBridge: false,
    logger: { warn() {} },
  });
  manager._scheduleEval = () => {};
  manager._flushHeadless = () => {};
  try {
    const pane = manager._newPaneRecord({
      id: 'p1',
      title: 'Shell',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
    });
    const writes = [];
    const resizes = [];
    pane.proc = {
      write: (data) => writes.push(data),
      resize: (cols, rows) => resizes.push([cols, rows]),
    };
    pane.running = true;
    manager.panes.set(pane.id, pane);

    assert.equal(manager.write('p1', 'ls\r', { clientId: 'client-a' }), true);
    assert.equal(pane.lastInputClientId, 'client-a');
    assert.equal(manager.setInputLock('p1', true).inputLocked, true);
    assert.equal(manager.isInputLocked('p1'), true);
    assert.equal(manager.write('p1', 'rm -rf /\r', { clientId: 'client-b' }), false);
    assert.equal(writes.length, 1);
    assert.equal(manager.setInputLock('p1', false).inputLocked, false);
    assert.equal(manager.write('p1', 'pwd\r', { clientId: 'client-a' }), true);

    assert.equal(manager.resize('p1', 120, 40, { clientId: 'client-b' }), null, 'non-owner resize is ignored');
    const resized = manager.resize('p1', 120, 40, { clientId: 'client-a' });
    assert.equal(resized.cols, 120);
    assert.equal(resized.rows, 40);
    manager.releaseClientOwnership('client-a');
    assert.equal(pane.lastInputClientId, null);
    assert.equal(manager.resize('p1', 100, 30, { clientId: 'client-b' }).cols, 100);
    assert.equal(manager._buildMeta(pane).inputLocked, false);
    assert.equal(manager._buildMeta(pane).remote, null);

    const remotePane = manager._newPaneRecord({
      id: 'p2',
      title: 'SSH',
      cwd: dir,
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
      remote: normalizeRemoteTarget({ kind: 'ssh', host: 'example.com', user: 'deploy', port: 2222 }),
    });
    const spec = manager._spawnSpecForPane(remotePane, null, '');
    assert.equal(spec.file, 'ssh');
    assert.deepEqual(spec.args, ['-t', '-p', '2222', 'deploy@example.com']);
    assert.equal(manager._buildMeta(remotePane).remote.host, 'example.com');
  } finally {
    try {
      manager.close();
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config import preflight blocks partial writes when a store is corrupt', { timeout: 30000 }, async () => {
  const root = makeTempDir();
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'templates.json'), '{not json');
  const env = { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' };
  const runtime = loadRuntime({ env, configDir });
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      runtime,
      env,
      logger: { warn() {}, error() {} },
    });

    const before = await api(handle.baseUrl, '/api/settings');
    assert.equal(before.status, 200);
    assert.equal(before.data.settings.notificationsEnabled, true);

    const imported = await api(handle.baseUrl, '/api/config/import', {
      method: 'POST',
      body: {
        mode: 'merge',
        config: {
          app: 'AgentSplit',
          version: 1,
          settings: { notificationsEnabled: false },
          snippets: [{ id: 'sn_preflight', title: 'Echo', command: 'echo hi' }],
          templates: [{ name: 'Single', layout: { type: 'leaf', adapterId: 'shell' } }],
        },
      },
    });
    assert.ok(imported.status >= 400, `expected a rejected import, got ${imported.status}`);
    assert.equal(imported.data.code, 'TEMPLATES_CORRUPT');

    const settingsAfter = await api(handle.baseUrl, '/api/settings');
    assert.equal(settingsAfter.data.settings.notificationsEnabled, true, 'settings must not be partially imported');
    const snippetsAfter = await api(handle.baseUrl, '/api/snippets');
    assert.deepEqual(snippetsAfter.data.snippets, [], 'snippets must not be partially imported');
  } finally {
    if (handle) await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP API exposes config backup, webhook test, input lock and remote validation', { timeout: 30000 }, async () => {
  const root = makeTempDir();
  const configDir = path.join(root, 'config');
  const env = { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' };
  const runtime = loadRuntime({ env, configDir });
  const manager = new PaneManager({ runtime, env, processScan: false, herdrBridge: false, logger: { warn() {} } });
  manager._scheduleEval = () => {};
  manager._flushHeadless = () => {};
  const pane = manager._newPaneRecord({
    id: 'lock1',
    title: 'Lock Test',
    cwd: root,
    cols: 80,
    rows: 24,
    requestedAdapterId: 'shell',
  });
  pane.proc = { write() {}, resize() {} };
  pane.running = true;
  manager.panes.set(pane.id, pane);
  const webhookCalls = [];
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir,
      runtime,
      paneManager: manager,
      env,
      logger: { warn() {}, error() {} },
      webhookFetch: async (url, init) => {
        webhookCalls.push({ url, init });
        return { status: 200 };
      },
      webhookResolveHost: PUBLIC_RESOLVER,
    });

    const initialExport = await api(handle.baseUrl, '/api/config/export');
    assert.equal(initialExport.status, 200);
    assert.equal(initialExport.data.app, 'AgentSplit');
    assert.equal(initialExport.data.version, 1);
    assert.deepEqual(initialExport.data.redacted, []);

    const badUrl = await api(handle.baseUrl, '/api/settings', {
      method: 'PUT',
      body: { webhookUrl: 'http://example.com/hook' },
    });
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.data.code, 'INVALID_WEBHOOK_URL');

    const saved = await api(handle.baseUrl, '/api/settings', {
      method: 'PUT',
      body: { webhookEnabled: true, webhookUrl: 'https://example.com/hook', webhookFormat: 'json' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.settings.webhookUrl, 'https://example.com/hook');

    const testHook = await api(handle.baseUrl, '/api/webhook/test', { method: 'POST', body: {} });
    assert.equal(testHook.status, 200);
    assert.equal(testHook.data.ok, true);
    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].url, 'https://example.com/hook');
    const payload = JSON.parse(webhookCalls[0].init.body);
    assert.equal(payload.source, 'AgentSplit');
    assert.equal(payload.event, 'test');

    const redactedExport = await api(handle.baseUrl, '/api/config/export');
    assert.equal(redactedExport.data.settings.webhookUrl, '');
    assert.deepEqual(redactedExport.data.redacted, ['settings.webhookUrl']);

    const badVersion = await api(handle.baseUrl, '/api/config/import', {
      method: 'POST',
      body: { config: { app: 'AgentSplit', version: 9, settings: {} } },
    });
    assert.equal(badVersion.status, 400);
    assert.equal(badVersion.data.code, 'UNSUPPORTED_CONFIG_VERSION');

    const imported = await api(handle.baseUrl, '/api/config/import', {
      method: 'POST',
      body: {
        mode: 'merge',
        config: {
          app: 'AgentSplit',
          version: 1,
          settings: { notificationsEnabled: false, webhookUrl: '' },
          snippets: [
            { id: 'sn_keep', title: 'Echo', command: 'echo hi' },
            { id: 'sn_bad', title: '', command: '' },
          ],
          templates: [
            { name: 'Single', layout: { type: 'leaf', adapterId: 'shell' } },
            { name: '', layout: { type: 'leaf', adapterId: 'shell' } },
          ],
        },
      },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.data.settingsUpdated, true);
    assert.equal(imported.data.snippets.added, 1);
    assert.equal(imported.data.templates.added, 1);
    assert.equal(imported.data.invalidSnippets, 1);
    assert.equal(imported.data.invalidTemplates, 1);

    const settingsAfter = await api(handle.baseUrl, '/api/settings');
    assert.equal(settingsAfter.data.settings.notificationsEnabled, false);
    assert.equal(
      settingsAfter.data.settings.webhookUrl,
      'https://example.com/hook',
      'imported redacted backup must preserve local webhook URL',
    );
    const snippetsAfter = await api(handle.baseUrl, '/api/snippets');
    assert.equal(snippetsAfter.data.snippets.length, 1);
    const templatesAfter = await api(handle.baseUrl, '/api/templates');
    assert.equal(templatesAfter.data.templates.length, 1);

    const badRemote = await api(handle.baseUrl, '/api/panes', {
      method: 'POST',
      body: { adapterId: 'shell', cwd: root, remote: { kind: 'ssh', host: 'bad host' } },
    });
    assert.equal(badRemote.status, 400);
    assert.equal(badRemote.data.code, 'INVALID_REMOTE');

    const locked = await api(handle.baseUrl, '/api/panes/lock1/input-lock', {
      method: 'POST',
      body: { locked: true },
    });
    assert.equal(locked.status, 200);
    assert.equal(locked.data.pane.inputLocked, true);
    const unlocked = await api(handle.baseUrl, '/api/panes/lock1', {
      method: 'PATCH',
      body: { inputLocked: false },
    });
    assert.equal(unlocked.status, 200);
    assert.equal(unlocked.data.pane.inputLocked, false);
  } finally {
    if (handle) await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
