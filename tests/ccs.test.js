import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backupCcsConfig,
  detectCcsStatus,
  importCcsProviders,
  listCcsProviders,
  resolveCcsHome,
  rollbackCcsImport,
} from '../src/ccs.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ccs-'));
}

test('CCS rollback preserves batches appended while its CLI is pending', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const historyFile = path.join(root, 'history.json');
  const original = { id: 'old', imported: [{ providerId: 'old-provider' }] };
  fs.writeFileSync(historyFile, JSON.stringify({ batches: [original] }));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const rollback = rollbackCcsImport({ batchId: 'old', historyFile, executable: 'fixture', run: async () => {
    entered.resolve(); await gate.promise; return { stdout: '', stderr: '' };
  } });
  await entered.promise;
  const concurrent = { id: 'new', imported: [{ providerId: 'new-provider' }] };
  fs.writeFileSync(historyFile, JSON.stringify({ batches: [original, concurrent] }));
  gate.resolve();
  assert.equal((await rollback).ok, true);
  const stored = JSON.parse(fs.readFileSync(historyFile, 'utf8')).batches;
  assert.deepEqual(stored.map(batch => batch.id), ['old', 'new']);
  assert.ok(stored[0].rolledBackAt);
  assert.deepEqual(stored[1], concurrent);
});

test('concurrent CCS rollbacks cannot remove the same batch twice or overwrite other rollback results', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const historyFile = path.join(root, 'history.json');
  fs.writeFileSync(historyFile, JSON.stringify({ batches: [
    { id: 'a', imported: [{ providerId: 'provider-a' }] },
    { id: 'b', imported: [{ providerId: 'provider-b' }] },
  ] }));
  const removed = [];
  const run = async (_exe, args) => { removed.push(args[2]); await Promise.resolve(); return {}; };
  const results = await Promise.allSettled(['a', 'a', 'b'].map(batchId =>
    rollbackCcsImport({ batchId, historyFile, executable: 'fixture', run })));
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, 'BATCH_ALREADY_ROLLED_BACK');
  assert.equal(results[2].status, 'fulfilled');
  assert.deepEqual(removed, ['provider-a', 'provider-b']);
  assert.ok(JSON.parse(fs.readFileSync(historyFile, 'utf8')).batches.every(batch => batch.rolledBackAt));
});

test('CCS import commits its new history after an overlapping rollback', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ccsHome = await makeCcsDatabase(root, [SAMPLE_CCS_ROWS[0]]);
  const historyFile = path.join(root, 'history.json');
  fs.writeFileSync(historyFile, JSON.stringify({ batches: [
    { id: 'old', imported: [{ providerId: 'old-provider' }] },
  ] }));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const rollback = rollbackCcsImport({ batchId: 'old', historyFile, executable: 'fixture', run: async () => {
    entered.resolve(); await gate.promise; return {};
  } });
  await entered.promise;
  const keySet = Promise.withResolvers();
  const importing = importCcsProviders({ ids: ['1'], home: root, executable: 'fixture',
    env: { AGENTSPLIT_CCS_HOME: ccsHome }, historyFile, run: async (_exe, args) => {
      if (args[1] === 'show') return { stdout: 'no provider' };
      if (args[1] === 'add') return { stdout: 'added (' + args[2] + ')' };
      if (args[1] === 'key') keySet.resolve();
      return {};
    } });
  await keySet.promise;
  gate.resolve();
  const [rolled, imported] = await Promise.all([rollback, importing]);
  assert.equal(rolled.ok, true);
  assert.equal(imported.ok, true);
  assert.ok(imported.batchId);
  const stored = JSON.parse(fs.readFileSync(historyFile, 'utf8')).batches;
  assert.deepEqual(stored.map(batch => batch.id), ['old', imported.batchId]);
  assert.ok(stored[0].rolledBackAt);
  assert.equal(stored[1].imported.length, 1);
});

async function makeCcsDatabase(root, rows) {
  const ccsHome = path.join(root, '.cc-switch');
  fs.mkdirSync(ccsHome, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(ccsHome, 'cc-switch.db'));
  try {
    db.exec(
      'CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT, name TEXT, settings_config TEXT, category TEXT, sort_index INTEGER, created_at INTEGER)',
    );
    const insert = db.prepare(
      'INSERT INTO providers (id, app_type, name, settings_config, category, sort_index, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    rows.forEach((row, index) => {
      insert.run(
        String(row.id),
        row.app_type,
        row.name,
        JSON.stringify(row.settings_config || {}),
        row.category || null,
        index,
        index,
      );
    });
  } finally {
    db.close();
  }
  return ccsHome;
}

const SAMPLE_CCS_ROWS = [
  {
    id: '1',
    app_type: 'claude',
    name: 'Relay Claude',
    category: 'custom',
    settings_config: {
      env: {
        ANTHROPIC_BASE_URL: 'https://relay.example.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-secret-111',
        ANTHROPIC_MODEL: 'claude-sonnet-4',
      },
    },
  },
  {
    id: '2',
    app_type: 'codex',
    name: 'Codex Corp',
    settings_config: {
      auth: { OPENAI_API_KEY: 'sk-codex-secret-222' },
      config:
        'model = "gpt-5"\nmodel_provider = "custom"\n\n[model_providers.custom]\nbase_url = "https://codex.example.com/v1"\nwire_api = "responses"\n',
      modelCatalog: { models: [{ model: 'gpt-5' }] },
    },
  },
  {
    id: '3',
    app_type: 'pi',
    name: 'Pi Gateway',
    category: 'custom',
    settings_config: {
      baseUrl: 'https://pi.example.com/v1',
      apiKey: 'sk-pi-secret-333',
      api: 'openai-completions',
      models: [{ id: 'deepseek-chat' }, { id: 'qwen-max' }],
    },
  },
  {
    id: '4',
    app_type: 'grokbuild',
    name: 'Grok Relay',
    category: 'custom',
    settings_config: {
      config:
        '[models]\ndefault = "grok-4.5"\n\n[model]\n[model."grok-4.5"]\nmodel = "grok-4.5"\nbase_url = "https://grok.example.com"\napi_backend = "responses"\napi_key = "sk-grok-secret-444"\n',
    },
  },
  {
    id: '5',
    app_type: 'kimicode',
    name: 'Kimi OAuth',
    category: 'official',
    settings_config: {
      provider: { type: 'kimi', oauth: { key: 'oauth-token-5' } },
    },
  },
  {
    id: '6',
    app_type: 'dsh',
    name: 'DSH Local',
    settings_config: {
      options: { baseURL: 'http://127.0.0.1:3002/v1', apiKey: 'sk-dsh-secret-666' },
      models: { 'deepseek-v4': { id: 'deepseek-v4' } },
    },
  },
];

test('listCcsProviders previews importable providers without exposing secrets', async () => {
  const root = makeTempDir();
  try {
    const ccsHome = await makeCcsDatabase(root, SAMPLE_CCS_ROWS);
    const info = await listCcsProviders({ env: { AGENTSPLIT_CCS_HOME: ccsHome }, home: root });
    assert.equal(info.found, true);
    assert.equal(info.totalCount, 6);
    assert.equal(info.importableCount, 5);
    const byId = new Map(info.providers.map((item) => [item.id, item]));
    assert.equal(byId.get('1').protocol, 'anthropic');
    assert.equal(byId.get('1').baseUrl, 'https://relay.example.com');
    assert.equal(byId.get('1').modelCount, 1);
    assert.equal(byId.get('1').sampleModels[0], 'claude-sonnet-4');
    assert.equal(byId.get('2').protocol, 'responses');
    assert.equal(byId.get('2').baseUrl, 'https://codex.example.com/v1');
    assert.equal(byId.get('2').sampleModels[0], 'gpt-5');
    assert.equal(byId.get('3').protocol, 'chat');
    assert.deepEqual(byId.get('3').sampleModels, ['deepseek-chat', 'qwen-max']);
    assert.equal(byId.get('4').protocol, 'responses');
    assert.equal(byId.get('4').baseUrl, 'https://grok.example.com');
    assert.equal(byId.get('4').sampleModels[0], 'grok-4.5');
    assert.equal(byId.get('5').importable, false);
    assert.match(byId.get('5').reason, /OAuth|Base URL/);
    assert.equal(byId.get('6').protocol, 'chat');
    assert.equal(byId.get('6').baseUrl, 'http://127.0.0.1:3002/v1');
    const serialized = JSON.stringify(info);
    for (const secret of ['sk-ant-secret-111', 'sk-codex-secret-222', 'sk-pi-secret-333', 'sk-grok-secret-444', 'sk-dsh-secret-666', 'oauth-token-5']) {
      assert.equal(serialized.includes(secret), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importCcsProviders runs magpie provider add with mapped endpoints and redacts keys', async () => {
  const root = makeTempDir();
  try {
    const ccsHome = await makeCcsDatabase(root, SAMPLE_CCS_ROWS);
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const calls = [];
    const run = async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'provider' && args[1] === 'show') {
        return { stdout: `magpie: no provider "${args[2] || ''}"\n`, stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'key') return { stdout: '✓ key set\n', stderr: '' };
      if (args[0] === 'provider' && args[1] === 'rm') return { stdout: '✓ removed\n', stderr: '' };
      const idArg = args.find((arg) => arg.startsWith('id=')) || '';
      if (idArg.startsWith('id=ccs-grokbuild')) {
        return { stdout: 'magpie: provider is already added with that key\n', stderr: '' };
      }
      if (idArg.startsWith('id=ccs-dsh')) {
        throw Object.assign(new Error('Command failed: magpie provider add key=sk-dsh-secret-666'), {
          stderr: 'network error with key=sk-dsh-secret-666',
        });
      }
      return { stdout: '✓ added provider\n', stderr: '' };
    };
    const result = await importCcsProviders({
      ids: ['1', '2', '3', '4', '5', '6'],
      env: { AGENTSPLIT_CCS_HOME: ccsHome, AGENTSPLIT_MAGPIE: exe },
      home: root,
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.requested, 6);
    assert.equal(result.imported.length, 3);
    assert.equal(result.skipped.length, 2);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(result.counts, { requested: 6, imported: 3, skipped: 2, failed: 1 });
    const addCalls = calls.filter((call) => call.args[0] === 'provider' && call.args[1] === 'add');
    const keyCalls = calls.filter((call) => call.args[0] === 'provider' && call.args[1] === 'key');
    assert.equal(addCalls.length, 5);
    assert.equal(keyCalls.length, 3);
    for (const call of addCalls) {
      assert.ok(call.args.includes('key=__agentsplit_pending__'));
      assert.equal(call.args.some((arg) => arg.startsWith('key=sk-')), false);
    }

    const claudeCall = calls.find((call) => call.args.some((arg) => arg.endsWith('anthropic=https://relay.example.com')));
    assert.ok(claudeCall.args.some((arg) => arg.startsWith('id=ccs-claude-relay-claude-')));
    assert.ok(claudeCall.args.includes('models=claude-sonnet-4'));
    assert.ok(claudeCall.args.includes('key=__agentsplit_pending__'));
    assert.equal(claudeCall.args.includes('url=https://relay.example.com'), false);
    const claudeKeyCall = keyCalls.find((call) => call.args[2] === claudeCall.args[2]);
    assert.ok(claudeKeyCall);
    assert.deepEqual(claudeKeyCall.args, ['provider', 'key', claudeCall.args[2], '-']);
    assert.equal(claudeKeyCall.options.input, 'sk-ant-secret-111\n');

    const codexCall = calls.find((call) => call.args.some((arg) => arg.endsWith('responses=https://codex.example.com/v1')));
    assert.ok(codexCall.args.includes('models=gpt-5'));
    assert.equal(codexCall.args.includes('key=sk-codex-secret-222'), false);
    assert.equal(keyCalls.find((call) => call.args[2] === codexCall.args[2])?.options.input, 'sk-codex-secret-222\n');

    const piCall = calls.find((call) => call.args.some((arg) => arg.endsWith('url=https://pi.example.com/v1')));
    assert.ok(piCall.args.includes('models=deepseek-chat,qwen-max'));
    const grokCall = calls.find((call) => call.args.some((arg) => arg.endsWith('responses=https://grok.example.com')));
    assert.ok(grokCall.args.includes('models=grok-4.5'));

    assert.equal(result.skipped.some((item) => item.id === '5' && /OAuth|Base URL/.test(item.reason)), true);
    assert.equal(result.skipped.some((item) => item.id === '4' && /已存在/.test(item.reason)), true);
    assert.equal(result.failed[0].id, '6');
    assert.equal(result.failed[0].error.includes('sk-dsh-secret-666'), false);
    assert.match(result.failed[0].error, /<redacted>/);
    assert.equal(result.failed[0].error.includes('key=sk-dsh-secret-666'), false);
    const serialized = JSON.stringify(result);
    for (const secret of ['sk-ant-secret-111', 'sk-codex-secret-222', 'sk-pi-secret-333', 'sk-grok-secret-444', 'sk-dsh-secret-666', 'oauth-token-5']) {
      assert.equal(serialized.includes(secret), false);
    }

    await assert.rejects(
      importCcsProviders({ ids: [], env: { AGENTSPLIT_CCS_HOME: ccsHome, AGENTSPLIT_MAGPIE: exe }, home: root, run }),
      (err) => err.status === 400 && err.code === 'INVALID_IDS',
    );

    const cleanupCalls = [];
    const keyFailRun = async (command, args, options) => {
      cleanupCalls.push({ command, args, options });
      if (args[0] === 'provider' && args[1] === 'add') return { stdout: '✓ added provider\n', stderr: '' };
      if (args[0] === 'provider' && args[1] === 'key') {
        throw Object.assign(new Error('Command failed'), { stderr: 'key rejected sk-ant-secret-111' });
      }
      if (args[0] === 'provider' && args[1] === 'rm') return { stdout: '✓ removed\n', stderr: '' };
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    };
    const keyFailed = await importCcsProviders({
      ids: ['1'],
      env: { AGENTSPLIT_CCS_HOME: ccsHome, AGENTSPLIT_MAGPIE: exe },
      home: root,
      run: keyFailRun,
    });
    assert.equal(keyFailed.ok, false);
    assert.equal(keyFailed.failed.length, 1);
    assert.match(keyFailed.failed[0].error, /设置 Key 失败/);
    assert.equal(keyFailed.failed[0].error.includes('sk-ant-secret-111'), false);
    assert.equal(JSON.stringify(keyFailed).includes('sk-ant-secret-111'), false);
    const rmCall = cleanupCalls.find((call) => call.args[0] === 'provider' && call.args[1] === 'rm');
    assert.ok(rmCall);
    assert.ok(rmCall.args[2].startsWith('ccs-claude-relay-claude-'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CCS import deduplicates identical providers and supports batch rollback', async () => {
  const root = makeTempDir();
  try {
    const duplicate = { ...SAMPLE_CCS_ROWS[0], id: '1-copy', name: 'Relay Claude Copy' };
    const ccsHome = await makeCcsDatabase(root, [SAMPLE_CCS_ROWS[0], duplicate]);
    const exe = path.join(root, 'magpie.exe');
    fs.writeFileSync(exe, '');
    const env = { AGENTSPLIT_CCS_HOME: ccsHome, AGENTSPLIT_MAGPIE: exe };
    const historyFile = path.join(root, 'ccs-imports.json');
    const preview = await listCcsProviders({ env, home: root });
    assert.equal(preview.duplicateCount, 1);
    assert.equal(preview.providers.find((item) => item.id === '1').duplicate, false);
    assert.equal(preview.providers.find((item) => item.id === '1-copy').duplicate, true);
    assert.equal(preview.providers.find((item) => item.id === '1-copy').duplicateOf, '1');

    const calls = [];
    let providerExists = false;
    const run = async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === 'provider' && args[1] === 'show') {
        return { stdout: providerExists ? '  Relay Claude  ccs-x  custom\n' : 'magpie: no provider "x"\n', stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'add') {
        providerExists = true;
        return { stdout: `✓ added (${args[2]})\n`, stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'key') return { stdout: '✓ key set\n', stderr: '' };
      if (args[0] === 'provider' && args[1] === 'rm') {
        providerExists = false;
        return { stdout: '✓ removed\n', stderr: '' };
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    const imported = await importCcsProviders({
      ids: ['1', '1-copy'],
      env,
      home: root,
      run,
      historyFile,
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.counts.imported, 1);
    assert.equal(imported.counts.skipped, 1);
    assert.match(imported.skipped[0].reason, /重复/);
    assert.ok(imported.batchId);
    assert.equal(calls.filter((call) => call.args[1] === 'add').length, 1);
    assert.ok(fs.existsSync(historyFile));

    const rolled = await rollbackCcsImport({
      batchId: imported.batchId,
      historyFile,
      env,
      run,
    });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.counts.removed, 1);
    assert.equal(rolled.failed.length, 0);
    assert.equal(calls.some((call) => call.args[1] === 'rm'), true);
    await assert.rejects(
      rollbackCcsImport({ batchId: imported.batchId, historyFile, env, run }),
      (err) => err.status === 409 && err.code === 'BATCH_ALREADY_ROLLED_BACK',
    );
    await assert.rejects(
      rollbackCcsImport({ batchId: 'missing', historyFile, env, run }),
      (err) => err.status === 404 && err.code === 'BATCH_NOT_FOUND',
    );
    await assert.rejects(
      rollbackCcsImport({ batchId: '', historyFile, env, run }),
      (err) => err.status === 400 && err.code === 'INVALID_BATCH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectCcsStatus reports a clean machine and resolves env overrides', async () => {
  const root = makeTempDir();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const status = await detectCcsStatus({
      env: {},
      home,
      probePort: async () => false,
    });
    assert.equal(status.found, false);
    assert.equal(status.proxyListening, false);
    assert.deepEqual(status.affectedAgents, []);
    assert.equal(status.needsMigration, false);
    assert.equal(resolveCcsHome({ env: { AGENTSPLIT_CCS_HOME: root }, home }), path.resolve(root));
    assert.equal(resolveCcsHome({ env: {}, home }), path.join(home, '.cc-switch'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectCcsStatus finds CC Switch data, proxy usage in agent configs and Embit config', async () => {
  const root = makeTempDir();
  try {
    const home = path.join(root, 'home');
    const ccsHome = path.join(home, '.cc-switch');
    fs.mkdirSync(ccsHome, { recursive: true });
    fs.writeFileSync(path.join(ccsHome, 'cc-switch.db'), 'db');
    fs.writeFileSync(path.join(ccsHome, 'settings.json'), '{}');
    const claudeSettings = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(
      claudeSettings,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721/api' } }),
    );
    const codexConfig = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.writeFileSync(codexConfig, 'base_url = "https://api.example.com"\n');
    const status = await detectCcsStatus({
      env: {},
      home,
      projectEmbit: {
        configFile: '/tmp/config.toml',
        baseUrl: 'http://localhost:15721/v1',
        model: 'm',
      },
      probePort: async (port) => port === 15721,
    });
    assert.equal(status.found, true);
    assert.equal(status.hasDatabase, true);
    assert.equal(status.hasSettings, true);
    assert.equal(status.proxyListening, true);
    assert.deepEqual(status.affectedAgents.sort(), ['Claude Code', 'Embit']);
    assert.equal(status.projectEmbit.usesProxy, true);
    assert.equal(status.configs.find((item) => item.agent === 'Codex').usesProxy, false);
    assert.equal(status.needsMigration, true);
    assert.ok(status.steps.some((step) => step.includes('15721')));
    assert.ok(status.steps.some((step) => step.includes('备份')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('backupCcsConfig copies the CC Switch data directory and rejects missing sources', async () => {
  const root = makeTempDir();
  try {
    const home = path.join(root, 'home');
    const ccsHome = path.join(home, '.cc-switch');
    fs.mkdirSync(ccsHome, { recursive: true });
    fs.writeFileSync(path.join(ccsHome, 'cc-switch.db'), 'database');
    fs.writeFileSync(path.join(ccsHome, 'settings.json'), '{"a":1}');
    const backupRoot = path.join(root, 'backups');
    const result = await backupCcsConfig({ env: {}, home, backupRoot, now: Date.UTC(2026, 0, 2, 3, 4, 5) });
    assert.equal(result.ok, true);
    assert.equal(result.source, ccsHome);
    assert.ok(result.target.startsWith(backupRoot));
    assert.equal(result.files, 2);
    assert.equal(fs.readFileSync(path.join(result.target, 'cc-switch.db'), 'utf8'), 'database');
    await assert.rejects(
      backupCcsConfig({ env: {}, home: path.join(root, 'empty'), backupRoot }),
      (err) => err.status === 404 && err.code === 'CCS_NOT_FOUND',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
