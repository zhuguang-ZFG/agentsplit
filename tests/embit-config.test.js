import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearEmbitProjectCredential,
  configureEmbitProject,
  copyEmbitProjectCredential,
  describeEmbit,
  embitMagpieRuntimeEnv,
  embitProjectHome,
  initializeAndConfigureEmbitProject,
  inspectEmbitDoctor,
  inspectEmbitProject,
  readEmbitConfig,
  readEmbitSessions,
  readEmbitSessionsAsync,
  resolveEmbitRoot,
  saveEmbitProjectCredential,
  secureEmbitProjectCredential,
  testEmbitModel,
} from '../src/embit.js';

function setupProject(initialConfig = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-'));
  const agentRoot = path.join(root, 'agent');
  const executable = path.join(agentRoot, 'embit-agent.cmd');
  fs.mkdirSync(agentRoot, { recursive: true });
  fs.writeFileSync(executable, '');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const env = { EMBIT_HOME: path.join(root, 'embit-home') };
  const home = embitProjectHome(executable, project, env);
  fs.mkdirSync(home, { recursive: true });
  if (initialConfig !== null) fs.writeFileSync(path.join(home, 'config.toml'), initialConfig);
  return { root, executable, project, env, home, configFile: path.join(home, 'config.toml') };
}

const BASE_CONFIG = `telemetry = false
auto_session_title = false
builtin_product_skills = false
default_permission_mode = "manual"
default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "https://old.example/v1"
api_key_env = "EMBIT_API_KEY"

[models.embit-default]
provider = "embit"
model = "old-model"
max_context_size = 65536
capabilities = ["tool_use"]

[[permission.rules]]
decision = "allow"
pattern = "mcp__embit__project_inspect"
`;

test('readEmbitConfig parses model, provider and Magpie usage from config.toml', () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    const config = readEmbitConfig(ctx.executable, ctx.project, ctx.env);
    assert.equal(config.initialized, true);
    assert.equal(config.configFile, ctx.configFile);
    assert.equal(config.defaultModelKey, 'embit-default');
    assert.equal(config.model, 'old-model');
    assert.equal(config.providerType, 'openai');
    assert.equal(config.baseUrl, 'https://old.example/v1');
    assert.equal(config.apiKeyEnv, 'EMBIT_API_KEY');
    assert.equal(config.usesMagpie, false);
    const missing = readEmbitConfig(ctx.executable, path.join(ctx.root, 'other'), ctx.env);
    assert.equal(missing.initialized, false);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('describeEmbit reports environment and local-file credentials for the configured key env', async () => {
  const ctx = setupProject(BASE_CONFIG.replace('EMBIT_API_KEY', 'CUSTOM_KEY'));
  try {
    const missing = await describeEmbit(ctx.executable, ctx.project, ctx.env);
    assert.equal(missing.initialized, true);
    assert.equal(missing.modelConfigured, true);
    assert.equal(missing.apiKeyEnv, 'CUSTOM_KEY');
    assert.equal(missing.apiKeyPresent, false);
    assert.equal(missing.apiKeySource, 'missing');

    const fromEnv = await describeEmbit(ctx.executable, ctx.project, { ...ctx.env, CUSTOM_KEY: 'env-secret' });
    assert.equal(fromEnv.apiKeyPresent, true);
    assert.equal(fromEnv.apiKeySource, 'environment');

    fs.writeFileSync(path.join(ctx.home, 'credentials.json'), JSON.stringify({ CUSTOM_KEY: 'local-secret' }));
    const fromFile = await describeEmbit(ctx.executable, ctx.project, ctx.env);
    assert.equal(fromFile.apiKeyPresent, true);
    assert.equal(fromFile.apiKeySource, 'local-file');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('Embit project credentials save, clear, copy and reject unsafe files', async () => {
  const ctx = setupProject(BASE_CONFIG);
  const targetProject = path.join(ctx.root, 'project-target');
  fs.mkdirSync(targetProject, { recursive: true });
  try {
    const saved = await saveEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
      apiKeyEnv: 'EMBIT_API_KEY',
      apiKey: ' secret-token ',
      credentialStore: 'file',
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.apiKeyPresent, true);
    const file = path.join(ctx.home, 'credentials.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).EMBIT_API_KEY, 'secret-token');
    assert.equal((await describeEmbit(ctx.executable, ctx.project, ctx.env)).apiKeySource, 'local-file');

    const copied = await copyEmbitProjectCredential({
      agentExecutable: ctx.executable,
      fromCwd: ctx.project,
      toCwd: targetProject,
      env: ctx.env,
      apiKeyEnv: 'EMBIT_API_KEY',
      credentialStore: 'file',
    });
    assert.equal(copied, true);
    assert.equal((await describeEmbit(ctx.executable, targetProject, ctx.env)).apiKeySource, 'local-file');
    assert.equal(
      await copyEmbitProjectCredential({
        agentExecutable: ctx.executable,
        fromCwd: ctx.project,
        toCwd: targetProject,
        env: ctx.env,
        apiKeyEnv: 'EMBIT_API_KEY',
      }),
      false,
    );

    const cleared = await clearEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
      apiKeyEnv: 'EMBIT_API_KEY',
    });
    assert.equal(cleared.removed, true);
    assert.equal(fs.existsSync(file), false);
    await assert.rejects(
      async () =>
        await saveEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
          apiKeyEnv: 'EMBIT_API_KEY',
          apiKey: '',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_API_KEY',
    );
    await assert.rejects(
      async () =>
        await saveEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
          apiKeyEnv: 'bad-key',
          apiKey: 'value',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_KEY_ENV',
    );
    fs.mkdirSync(file);
    await assert.rejects(
      async () =>
        await saveEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
          apiKeyEnv: 'EMBIT_API_KEY',
          apiKey: 'value',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_CREDENTIALS',
    );
    fs.rmdirSync(file);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('clearing credentials rejects a symlinked project credential directory without deleting its target', async () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    await saveEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
      apiKeyEnv: 'EMBIT_API_KEY',
      apiKey: 'preserve-this-secret',
      credentialStore: 'file',
    });
    const redirectedEnv = { ...ctx.env, EMBIT_HOME: path.join(ctx.root, 'redirected-state') };
    const redirectedHome = embitProjectHome(ctx.executable, ctx.project, redirectedEnv);
    fs.mkdirSync(path.dirname(redirectedHome), { recursive: true });
    fs.symlinkSync(ctx.home, redirectedHome, 'junction');

    await assert.rejects(
      async () => await clearEmbitProjectCredential(ctx.executable, ctx.project, redirectedEnv),
      (err) => err.code === 'INVALID_CREDENTIALS',
    );
    const file = path.join(ctx.home, 'credentials.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).EMBIT_API_KEY, 'preserve-this-secret');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('initializeAndConfigureEmbitProject initializes missing projects and validates before spawning', async () => {
  const ctx = setupProject(null);
  try {
    const agentRoot = path.dirname(ctx.executable);
    fs.mkdirSync(path.join(agentRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(agentRoot, 'bin', 'embit-agent.mjs'), '');
    const calls = [];
    const run = async (command, args) => {
      calls.push({ command, args });
      const project = args[args.indexOf('--project') + 1];
      const model = args[args.indexOf('--model') + 1];
      const baseUrl = args[args.indexOf('--base-url') + 1];
      const home = embitProjectHome(ctx.executable, project, ctx.env);
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(
        path.join(home, 'config.toml'),
        `telemetry = false
default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = ${JSON.stringify(baseUrl)}
api_key_env = "EMBIT_API_KEY"

[models.embit-default]
provider = "embit"
model = ${JSON.stringify(model)}
`,
      );
    };
    const result = await initializeAndConfigureEmbitProject({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      model: 'deepseek-v4.1-flash',
      baseUrl: 'http://127.0.0.1:3002/v1',
      providerType: 'openai',
      apiKeyEnv: 'EMBIT_API_KEY',
      apiKey: 'local-token',
      credentialStore: 'file',
      run,
    });
    assert.equal(result.initializedNow, true);
    assert.equal(result.credentialSaved, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes('init'));
    const config = readEmbitConfig(ctx.executable, ctx.project, ctx.env);
    assert.equal(config.initialized, true);
    assert.equal(config.model, 'deepseek-v4.1-flash');
    assert.equal(config.baseUrl, 'http://127.0.0.1:3002/v1');
    assert.equal((await describeEmbit(ctx.executable, ctx.project, ctx.env)).apiKeySource, 'local-file');

    let called = false;
    await assert.rejects(
      () =>
        initializeAndConfigureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: ctx.project,
          env: ctx.env,
          model: 'bad model',
          baseUrl: 'http://127.0.0.1:3002/v1',
          run: async () => {
            called = true;
          },
        }),
      (err) => err.status === 400 && err.code === 'INVALID_MODEL',
    );
    assert.equal(called, false);

    const missingProject = path.join(ctx.root, 'project-fail');
    fs.mkdirSync(missingProject, { recursive: true });
    await assert.rejects(
      () =>
        initializeAndConfigureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: missingProject,
          env: ctx.env,
          model: 'deepseek-v4.1-flash',
          baseUrl: 'http://127.0.0.1:3002/v1',
          run: async () => {
            throw Object.assign(new Error('boom'), { stderr: 'init failed detail' });
          },
        }),
      (err) => err.status === 502 && err.code === 'EMBIT_INIT_FAILED' && /init failed detail/.test(err.message),
    );
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('Embit configuration rejects invalid credential input before initialization or config changes', async () => {
  for (const initialConfig of [null, BASE_CONFIG]) {
    const ctx = setupProject(initialConfig);
    try {
      for (const credential of [
        { apiKey: 'invalid\nkey', credentialStore: 'file', code: 'INVALID_API_KEY' },
        { apiKey: 'valid-key', credentialStore: 'unsupported', code: 'INVALID_CREDENTIAL_STORE' },
      ]) {
        let spawned = false;
        await assert.rejects(initializeAndConfigureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: ctx.project,
          env: ctx.env,
          model: 'replacement-model',
          baseUrl: 'https://replacement.example/v1',
          ...credential,
          run: async () => { spawned = true; },
        }), (err) => err.code === credential.code);
        assert.equal(spawned, false);
        assert.equal(fs.existsSync(ctx.configFile), initialConfig !== null);
        if (initialConfig !== null) assert.equal(fs.readFileSync(ctx.configFile, 'utf8'), initialConfig);
        assert.equal(fs.existsSync(`${ctx.configFile}.bak`), false);
      }
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  }
});

test('configureEmbitProject points the project at Magpie while preserving rules and custom settings', () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    const result = configureEmbitProject({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      model: 'deepseek/deepseek-chat',
      baseUrl: 'http://127.0.0.1:3425/v1',
    });
    assert.equal(result.ok, true);
    assert.equal(result.model, 'deepseek/deepseek-chat');
    assert.equal(result.baseUrl, 'http://127.0.0.1:3425/v1');
    const text = fs.readFileSync(ctx.configFile, 'utf8');
    assert.match(text, /default_model = "embit-default"/);
    assert.match(text, /base_url = "http:\/\/127\.0\.0\.1:3425\/v1"/);
    assert.match(text, /model = "deepseek\/deepseek-chat"/);
    assert.match(text, /max_context_size = 65536/);
    assert.match(text, /mcp__embit__project_inspect/);
    const config = readEmbitConfig(ctx.executable, ctx.project, ctx.env);
    assert.equal(config.model, 'deepseek/deepseek-chat');
    assert.equal(config.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(config.usesMagpie, true);
    assert.deepEqual(embitMagpieRuntimeEnv(ctx.executable, ctx.project, ctx.env), { EMBIT_API_KEY: 'magpie' });
    assert.deepEqual(
      embitMagpieRuntimeEnv(ctx.executable, ctx.project, { ...ctx.env, MAGPIE_API_KEY: 'local-secret' }),
      { EMBIT_API_KEY: 'local-secret' },
    );
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('configureEmbitProject preserves TOML comments, trailing-comment headers and a backup', () => {
  const configText = `telemetry = false # keep me
default_model = "embit-default" # chosen model

[providers.embit] # embit provider
type = "openai" # protocol
base_url = "https://old.example/v1" # old endpoint
api_key_env = "EMBIT_API_KEY"

[models.embit-default] # model block
provider = "embit"
model = "old-model" # previous model
`;
  const ctx = setupProject(configText);
  try {
    configureEmbitProject({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      model: 'deepseek/deepseek-chat',
      baseUrl: 'http://127.0.0.1:3425/v1',
    });
    const text = fs.readFileSync(ctx.configFile, 'utf8');
    assert.equal(text.match(/^\[providers\.embit\]/gm)?.length, 1);
    assert.equal(text.match(/^\[models\.embit-default\]/gm)?.length, 1);
    assert.match(text, /telemetry = false # keep me/);
    assert.match(text, /default_model = "embit-default" # chosen model/);
    assert.match(text, /\[providers\.embit\] # embit provider/);
    assert.match(text, /base_url = "http:\/\/127\.0\.0\.1:3425\/v1" # old endpoint/);
    assert.match(text, /\[models\.embit-default\] # model block/);
    assert.match(text, /model = "deepseek\/deepseek-chat" # previous model/);
    const config = readEmbitConfig(ctx.executable, ctx.project, ctx.env);
    assert.equal(config.model, 'deepseek/deepseek-chat');
    assert.equal(config.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(fs.readFileSync(`${ctx.configFile}.bak`, 'utf8'), configText);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('configureEmbitProject fills missing model defaults on an existing embit-default section', () => {
  const partial = `telemetry = false
default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "https://old.example/v1"
api_key_env = "EMBIT_API_KEY"

[models.embit-default]
provider = "embit"
model = "old-model"
`;
  const ctx = setupProject(partial);
  try {
    configureEmbitProject({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      model: 'deepseek/deepseek-chat',
      baseUrl: 'http://127.0.0.1:3425/v1',
    });
    const text = fs.readFileSync(ctx.configFile, 'utf8');
    assert.equal(text.match(/^\[models\.embit-default\]/gm)?.length, 1);
    assert.match(text, /^max_context_size = 131072$/m);
    assert.match(text, /^capabilities = \["tool_use"\]$/m);
    assert.match(text, /model = "deepseek\/deepseek-chat"/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('configureEmbitProject adds model sections to an initialized config that had no model', () => {
  const ctx = setupProject(`telemetry = false\n\n[[permission.rules]]\ndecision = "allow"\npattern = "x"\n`);
  try {
    configureEmbitProject({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      model: 'group/daily',
      baseUrl: 'http://127.0.0.1:3425/v1',
      providerType: 'openai_responses',
      apiKeyEnv: 'CUSTOM_KEY',
    });
    const config = readEmbitConfig(ctx.executable, ctx.project, ctx.env);
    assert.equal(config.initialized, true);
    assert.equal(config.defaultModelKey, 'embit-default');
    assert.equal(config.model, 'group/daily');
    assert.equal(config.providerType, 'openai_responses');
    assert.equal(config.apiKeyEnv, 'CUSTOM_KEY');
    assert.equal(config.usesMagpie, true);
    const text = fs.readFileSync(ctx.configFile, 'utf8');
    assert.match(text, /max_context_size = 131072/);
    assert.match(text, /pattern = "x"/);
    assert.deepEqual(embitMagpieRuntimeEnv(ctx.executable, ctx.project, ctx.env), { CUSTOM_KEY: 'magpie' });
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('configureEmbitProject normalizes custom default_model to embit-default', () => {
  const customConfig = BASE_CONFIG.replace('default_model = "embit-default"', 'default_model = "legacy-model"').replace(
    '[models.embit-default]',
    '[models.legacy-model]',
  );
  const ctx = setupProject(customConfig);
  try {
    const result = configureEmbitProject({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      model: 'new-model',
      baseUrl: 'http://127.0.0.1:3425/v1',
    });
    assert.equal(result.modelKey, 'embit-default');
    const text = fs.readFileSync(ctx.configFile, 'utf8');
    assert.match(text, /default_model = "embit-default"/);
    assert.match(text, /\[models\.legacy-model\]/);
    assert.match(text, /\[models\.embit-default\]/);
    const config = readEmbitConfig(ctx.executable, ctx.project, ctx.env);
    assert.equal(config.defaultModelKey, 'embit-default');
    assert.equal(config.model, 'new-model');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('configureEmbitProject rejects invalid inputs and uninitialized projects', () => {
  const ctx = setupProject(BASE_CONFIG);
  const missingCtx = setupProject(null);
  try {
    assert.throws(
      () =>
        configureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: ctx.project,
          env: ctx.env,
          model: 'bad model',
          baseUrl: 'http://127.0.0.1:3425/v1',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_MODEL',
    );
    assert.throws(
      () =>
        configureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: ctx.project,
          env: ctx.env,
          model: 'group/daily',
          baseUrl: 'ftp://example.com',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_BASE_URL',
    );
    assert.throws(
      () =>
        configureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: ctx.project,
          env: ctx.env,
          model: 'group/daily',
          baseUrl: 'http://127.0.0.1:3425/v1',
          providerType: 'bogus',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_PROVIDER',
    );
    assert.throws(
      () =>
        configureEmbitProject({
          agentExecutable: ctx.executable,
          cwd: ctx.project,
          env: ctx.env,
          model: 'group/daily',
          baseUrl: 'http://127.0.0.1:3425/v1',
          apiKeyEnv: 'not-valid',
        }),
      (err) => err.status === 400 && err.code === 'INVALID_KEY_ENV',
    );
    assert.throws(
      () =>
        configureEmbitProject({
          agentExecutable: missingCtx.executable,
          cwd: missingCtx.project,
          env: missingCtx.env,
          model: 'group/daily',
          baseUrl: 'http://127.0.0.1:3425/v1',
        }),
      (err) => err.status === 409 && err.code === 'EMBIT_NOT_INITIALIZED',
    );
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
    fs.rmSync(missingCtx.root, { recursive: true, force: true });
  }
});

test('resolveEmbitRoot follows cmd shims and supports the runtime/embit layout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-root-'));
  try {
    const realRoot = path.join(root, 'Embit');
    const shimDir = path.join(root, '.local', 'bin');
    const project = path.join(root, 'project');
    fs.mkdirSync(path.join(realRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(realRoot, 'runtime', 'embit', 'dist'), { recursive: true });
    fs.mkdirSync(path.join(realRoot, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(realRoot, 'agents'), { recursive: true });
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(
      path.join(realRoot, 'package.json'),
      JSON.stringify({ name: 'embit-embedded-agent', version: '0.7.0' }),
    );
    fs.writeFileSync(
      path.join(realRoot, 'runtime', 'embit', 'embit-runtime.json'),
      JSON.stringify({ engineVersion: '2.10.1' }),
    );
    fs.writeFileSync(path.join(realRoot, 'runtime', 'embit', 'dist', 'main.mjs'), '');
    fs.writeFileSync(path.join(realRoot, 'bin', 'embit-agent.mjs'), '');
    fs.writeFileSync(path.join(realRoot, 'tools', process.platform === 'win32' ? 'node.exe' : 'node'), '');
    fs.writeFileSync(path.join(realRoot, 'agents', 'embedded.md'), '');
    fs.writeFileSync(path.join(realRoot, 'embit-agent.cmd'), '@echo off\r\n');
    const realWrapper = path.join(realRoot, 'embit-agent.cmd');
    const shim = path.join(shimDir, 'embit-agent.cmd');
    fs.writeFileSync(shim, `@echo off\r\ncall "${realWrapper}" %*\r\n`);

    assert.equal(resolveEmbitRoot(shim), realRoot);
    const defaultHome = embitProjectHome(shim, project, {});
    assert.ok(defaultHome.startsWith(path.join(realRoot, '.embit')));
    const info = await describeEmbit(shim, project, {});
    assert.equal(info.path, shim);
    assert.equal(info.root, realRoot);
    assert.equal(info.version, '0.7.0');
    assert.equal(info.runtimeLayout, 'embit');
    assert.equal(info.engineVersion, '2.10.1');
    assert.equal(info.enginePresent, true);
    assert.equal(info.agentPresent, true);
    assert.equal(info.nodePresent, true);

    const env = { EMBIT_HOME: path.join(root, 'embit-home') };
    const calls = [];
    const result = await initializeAndConfigureEmbitProject({
      agentExecutable: shim,
      cwd: project,
      env,
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://example.invalid/v1',
      run: async (command, args) => {
        calls.push({ command, args });
        const home = embitProjectHome(shim, project, env);
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(
          path.join(home, 'config.toml'),
          'telemetry = false\ndefault_model = "embit-default"\n\n[providers.embit]\ntype = "openai"\nbase_url = "https://example.invalid/v1"\napi_key_env = "EMBIT_API_KEY"\n\n[models.embit-default]\nprovider = "embit"\nmodel = "deepseek-v4.1-flash"\n',
        );
      },
    });
    assert.equal(result.initializedNow, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, path.join(realRoot, 'tools', process.platform === 'win32' ? 'node.exe' : 'node'));
    assert.equal(calls[0].args[0], path.join(realRoot, 'bin', 'embit-agent.mjs'));
    assert.ok(calls[0].args.includes('init'));
    assert.ok(calls[0].args.includes('--project'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Embit DPAPI credential envelope supports describe, copy and clear with preserved format', async () => {
  const ctx = setupProject(BASE_CONFIG);
  const targetProject = path.join(ctx.root, 'project-target');
  fs.mkdirSync(targetProject, { recursive: true });
  const codec = {
    protect(value) {
      return Buffer.from(`enc:${value}`, 'utf8').toString('base64');
    },
    unprotect(ciphertext) {
      const text = Buffer.from(ciphertext, 'base64').toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext');
      return text.slice(4);
    },
  };
  try {
    const saved = await saveEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
      apiKeyEnv: 'EMBIT_API_KEY',
      apiKey: 'dpapi-secret',
      credentialStore: 'windows-dpapi',
      credentialCrypto: codec,
    });
    assert.equal(saved.credentialStore, 'windows-dpapi');
    const file = path.join(ctx.home, 'credentials.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), ['ciphertext', 'schemaVersion', 'storage']);
    assert.equal(raw.storage, 'windows-dpapi');
    assert.equal(raw.schemaVersion, 1);
    assert.equal(JSON.stringify(raw).includes('dpapi-secret'), false);

    const info = await describeEmbit(ctx.executable, ctx.project, ctx.env, { credentialCrypto: codec });
    assert.equal(info.apiKeyPresent, true);
    assert.equal(info.apiKeySource, 'windows-dpapi');
    assert.equal(info.credentialStore, 'windows-dpapi');
    assert.equal(JSON.stringify(info).includes('dpapi-secret'), false);

    const copied = await copyEmbitProjectCredential({
      agentExecutable: ctx.executable,
      fromCwd: ctx.project,
      toCwd: targetProject,
      env: ctx.env,
      apiKeyEnv: 'EMBIT_API_KEY',
      credentialCrypto: codec,
    });
    assert.equal(copied, true);
    const targetInfo = await describeEmbit(ctx.executable, targetProject, ctx.env, { credentialCrypto: codec });
    assert.equal(targetInfo.apiKeySource, 'windows-dpapi');

    await assert.rejects(
      async () =>
        await clearEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
          apiKeyEnv: 'EMBIT_API_KEY',
          credentialCrypto: {
            protect: codec.protect,
            unprotect() {
              throw new Error('wrong account');
            },
          },
        }),
      (err) => err.status === 400 && err.code === 'INVALID_CREDENTIALS',
    );

    const cleared = await clearEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, {
      apiKeyEnv: 'EMBIT_API_KEY',
      credentialCrypto: codec,
    });
    assert.equal(cleared.removed, true);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('describeEmbit exposes project profile/target, MCP bridge, gateway summary and launch readiness', async () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    fs.writeFileSync(
      path.join(ctx.project, 'CMakeLists.txt'),
      'include("$ENV{IDF_PATH}/tools/cmake/project.cmake")\nproject(MyFirmware)\n',
    );
    fs.writeFileSync(path.join(ctx.project, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32s3"\n');
    fs.writeFileSync(path.join(ctx.home, 'mcp.json'), JSON.stringify({ mcpServers: { embit: {} } }));
    const stateRoot = path.dirname(path.dirname(ctx.home));
    const token = `embit_${'a'.repeat(64)}`;
    fs.writeFileSync(
      path.join(stateRoot, 'gateway-client.json'),
      JSON.stringify({
        schemaVersion: 1,
        url: 'https://embit.example',
        token,
        sshTunnel: {},
        fallbacks: [{ url: 'https://fallback.example' }],
      }),
    );
    const info = await describeEmbit(ctx.executable, ctx.project, ctx.env);
    assert.equal(info.projectInfo.profile, 'esp-idf');
    assert.equal(info.projectInfo.name, 'MyFirmware');
    assert.equal(info.projectInfo.target, 'esp32s3');
    assert.equal(info.projectInfo.targetSource, 'sdkconfig');
    assert.equal(info.mcpConfigured, true);
    assert.equal(info.gatewayConfigured, true);
    assert.equal(info.gatewayHost, 'embit.example');
    assert.equal(info.gatewayFallbacks, 1);
    assert.equal(info.managedModel, true);
    assert.equal(info.modelReady, true);
    assert.equal(info.launchReady, false);
    assert.equal(JSON.stringify(info).includes(token), false);

    const ready = await describeEmbit(ctx.executable, ctx.project, { ...ctx.env, EMBIT_API_KEY: 'test-key' });
    assert.equal(ready.apiKeyPresent, true);
    assert.equal(ready.launchReady, true);
    const inspected = inspectEmbitProject(ctx.project);
    assert.equal(inspected.profile, 'esp-idf');
    assert.equal(inspected.target, 'esp32s3');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('readEmbitSessions parses project session index newest-first', () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    const otherProject = path.join(ctx.root, 'other');
    fs.mkdirSync(otherProject, { recursive: true });
    const sessionsRoot = path.join(ctx.home, 'sessions', 'wd_test');
    const firstDir = path.join(sessionsRoot, 'session_first');
    const secondDir = path.join(sessionsRoot, 'session_second');
    const otherDir = path.join(sessionsRoot, 'session_other');
    for (const dir of [firstDir, secondDir, otherDir]) fs.mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ sessionId: 'session_first', sessionDir: firstDir, workDir: ctx.project, clientKind: 'cli', visibility: ['cli'] }),
      'not-json',
      JSON.stringify({ sessionId: 'session_other', sessionDir: otherDir, workDir: otherProject, clientKind: 'cli' }),
      JSON.stringify({ sessionId: 'session_second', sessionDir: secondDir, workDir: ctx.project, clientKind: 'cli' }),
    ];
    fs.writeFileSync(path.join(ctx.home, 'session_index.jsonl'), `${lines.join('\n')}\n`);
    const sessions = readEmbitSessions(ctx.executable, ctx.project, ctx.env);
    assert.deepEqual(sessions.map((session) => session.sessionId), ['session_second', 'session_first']);
    assert.equal(sessions[0].sessionDir, secondDir);
    assert.equal(sessions[0].workDir, ctx.project);
    assert.ok(sessions[0].updatedAt > 0);
    assert.deepEqual(
      readEmbitSessions(ctx.executable, ctx.project, ctx.env, { limit: 1 }).map((session) => session.sessionId),
      ['session_second'],
    );
    // Session indexes are per project state directory; another project's
    // index is independent and an entry with a foreign workDir is filtered out.
    assert.deepEqual(readEmbitSessions(ctx.executable, otherProject, ctx.env), []);
    assert.deepEqual(readEmbitSessions(ctx.executable, path.join(ctx.root, 'missing'), ctx.env), []);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('readEmbitSessionsAsync matches synchronous project session parsing', async () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    const sessionDir = path.join(ctx.home, 'sessions', 'wd_async', 'session_async');
    fs.mkdirSync(sessionDir, { recursive: true });
    const line = JSON.stringify({
      sessionId: 'session_async',
      sessionDir,
      workDir: ctx.project,
      clientKind: 'cli',
    });
    fs.writeFileSync(path.join(ctx.home, 'session_index.jsonl'), `${line}\nnot-json\n`);
    const syncSessions = readEmbitSessions(ctx.executable, ctx.project, ctx.env);
    const asyncSessions = await readEmbitSessionsAsync(ctx.executable, ctx.project, ctx.env);
    assert.deepEqual(asyncSessions, syncSessions);
    assert.equal(asyncSessions.length, 1);
    assert.equal(asyncSessions[0].sessionId, 'session_async');
    assert.ok(asyncSessions[0].updatedAt > 0);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('secureEmbitProjectCredential migrates plaintext credentials to DPAPI format', async () => {
  const ctx = setupProject(BASE_CONFIG);
  const codec = {
    protect(value) {
      return Buffer.from(`dpapi:${value}`, 'utf8').toString('base64');
    },
    unprotect(ciphertext) {
      const text = Buffer.from(ciphertext, 'base64').toString('utf8');
      if (!text.startsWith('dpapi:')) throw new Error('bad ciphertext');
      return text.slice(6);
    },
  };
  try {
    const file = path.join(ctx.home, 'credentials.json');
    fs.writeFileSync(file, JSON.stringify({ EMBIT_API_KEY: 'plain-key' }));
    const migrated = await secureEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, { credentialCrypto: codec });
    assert.deepEqual(migrated, { ok: true, migrated: true, credentialStore: 'windows-dpapi' });
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.storage, 'windows-dpapi');
    assert.equal(JSON.stringify(raw).includes('plain-key'), false);
    const info = await describeEmbit(ctx.executable, ctx.project, ctx.env, { credentialCrypto: codec });
    assert.equal(info.apiKeySource, 'windows-dpapi');
    assert.equal(info.apiKeyPresent, true);
    const again = await secureEmbitProjectCredential(ctx.executable, ctx.project, ctx.env, { credentialCrypto: codec });
    assert.deepEqual(again, { ok: true, migrated: false, credentialStore: 'windows-dpapi' });
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('testEmbitModel checks /models with redaction and local/environment credentials', async () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    const requests = [];
    const okFetch = (models) => async (url, options) => {
      requests.push({ url: String(url), options });
      return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const result = await testEmbitModel({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: { ...ctx.env, EMBIT_API_KEY: 'env-secret-key' },
      fetchImpl: okFetch(['old-model', 'other-model']),
    });
    assert.equal(result.ok, true);
    assert.equal(result.configuredModelAvailable, true);
    assert.equal(result.modelCount, 2);
    assert.equal(result.apiKeySource, 'environment');
    assert.equal(requests[0].url, 'https://old.example/v1/models');
    assert.equal(requests[0].options.headers.authorization, 'Bearer env-secret-key');
    assert.equal(requests[0].options.redirect, 'manual');
    assert.equal(JSON.stringify(result).includes('env-secret-key'), false);

    fs.writeFileSync(path.join(ctx.home, 'credentials.json'), JSON.stringify({ EMBIT_API_KEY: 'local-secret-key' }));
    const local = await testEmbitModel({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      fetchImpl: okFetch(['old-model']),
    });
    assert.equal(local.ok, true);
    assert.equal(local.apiKeySource, 'local-file');
    assert.equal(requests.at(-1).options.headers.authorization, 'Bearer local-secret-key');
    assert.equal(JSON.stringify(local).includes('local-secret-key'), false);

    const unavailable = await testEmbitModel({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      fetchImpl: okFetch(['other-model']),
    });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.configuredModelAvailable, false);
    assert.equal(unavailable.error.code, 'MODEL_NOT_AVAILABLE');

    fs.rmSync(path.join(ctx.home, 'credentials.json'));
    const missing = await testEmbitModel({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: ctx.env,
      fetchImpl: okFetch(['old-model']),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'API_KEY_MISSING');

    const httpError = await testEmbitModel({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: { ...ctx.env, EMBIT_API_KEY: 'env-secret-key' },
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'invalid env-secret-key' } }), { status: 401 }),
    });
    assert.equal(httpError.ok, false);
    assert.equal(httpError.error.code, 'MODEL_ENDPOINT_HTTP');
    assert.match(httpError.error.message, /\[redacted\]/);
    assert.equal(httpError.error.message.includes('env-secret-key'), false);

    const tooLarge = await testEmbitModel({
      agentExecutable: ctx.executable,
      cwd: ctx.project,
      env: { ...ctx.env, EMBIT_API_KEY: 'env-secret-key' },
      fetchImpl: async () =>
        new Response('', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } }),
    });
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.error.code, 'MODEL_RESPONSE_TOO_LARGE');

    const anthropicCtx = setupProject(
      BASE_CONFIG.replace('type = "openai"', 'type = "anthropic"').replace(
        'https://old.example/v1',
        'https://old.example/api',
      ),
    );
    try {
      const anthropic = await testEmbitModel({
        agentExecutable: anthropicCtx.executable,
        cwd: anthropicCtx.project,
        env: { ...anthropicCtx.env, EMBIT_API_KEY: 'anthropic-key' },
        fetchImpl: async (url, options) => {
          requests.push({ url: String(url), options });
          return new Response(JSON.stringify({ data: [{ id: 'old-model' }] }), { status: 200 });
        },
      });
      assert.equal(anthropic.ok, true);
      assert.equal(requests.at(-1).url, 'https://old.example/api/models');
      assert.equal(requests.at(-1).options.headers['x-api-key'], 'anthropic-key');
      assert.equal(requests.at(-1).options.headers['anthropic-version'], '2023-06-01');
    } finally {
      fs.rmSync(anthropicCtx.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('inspectEmbitDoctor reports local checks, toolchain, hardware and remediation without secrets', async () => {
  const ctx = setupProject(BASE_CONFIG);
  try {
    const agentRoot = path.dirname(ctx.executable);
    const makeExecutable = (file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
      return file;
    };
    fs.mkdirSync(path.join(agentRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(agentRoot, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(agentRoot, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(agentRoot, 'runtime', 'embit', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(agentRoot, 'package.json'), JSON.stringify({ name: 'embit-embedded-agent', version: '0.7.0' }));
    fs.writeFileSync(path.join(agentRoot, 'bin', 'embit-agent.mjs'), '');
    makeExecutable(path.join(agentRoot, 'tools', process.platform === 'win32' ? 'node.exe' : 'node'));
    fs.writeFileSync(path.join(agentRoot, 'agents', 'embedded.md'), '');
    fs.writeFileSync(path.join(agentRoot, 'assets', 'embit-256.png'), '');
    fs.writeFileSync(path.join(agentRoot, 'runtime', 'embit', 'embit-runtime.json'), JSON.stringify({ engineVersion: '2.10.1' }));
    fs.writeFileSync(path.join(agentRoot, 'runtime', 'embit', 'dist', 'main.mjs'), '');
    fs.writeFileSync(path.join(ctx.home, 'mcp.json'), JSON.stringify({ mcpServers: { embit: {} } }));
    const stateRoot = path.dirname(path.dirname(ctx.home));
    fs.writeFileSync(
      path.join(stateRoot, 'gateway-client.json'),
      JSON.stringify({ schemaVersion: 1, url: 'https://gw.example', token: `embit_${'b'.repeat(64)}` }),
    );

    const idfRoot = path.join(ctx.root, 'esp-idf');
    fs.mkdirSync(path.join(idfRoot, 'tools'), { recursive: true });
    makeExecutable(path.join(idfRoot, 'tools', 'idf.py'));
    fs.writeFileSync(path.join(idfRoot, 'version.txt'), 'v5.5.1\n');
    const pythonEnv = path.join(ctx.root, 'idf-python-env');
    const pythonBin =
      process.platform === 'win32'
        ? path.join(pythonEnv, 'Scripts', 'python.exe')
        : path.join(pythonEnv, 'bin', 'python');
    makeExecutable(pythonBin);
    const esptoolPath = makeExecutable(
      path.join(ctx.root, 'bin', process.platform === 'win32' ? 'esptool.exe' : 'esptool'),
    );
    const openocdPath = makeExecutable(
      path.join(ctx.root, 'bin', process.platform === 'win32' ? 'openocd.exe' : 'openocd'),
    );
    const gdbPath = makeExecutable(path.join(ctx.root, 'bin', process.platform === 'win32' ? 'gdb.exe' : 'gdb'));
    const env = {
      ...ctx.env,
      EMBIT_API_KEY: 'secret-doctor-key',
      IDF_PATH: idfRoot,
      IDF_PYTHON_ENV_PATH: pythonEnv,
      EMBIT_ESPTOOL_PATH: esptoolPath,
      EMBIT_OPENOCD_PATH: openocdPath,
      EMBIT_GDB_PATH: gdbPath,
    };
    const doctor = await inspectEmbitDoctor(ctx.executable, ctx.project, env, { serialPorts: ['COM8'] });
    assert.equal(doctor.ok, true);
    assert.equal(doctor.version, '0.7.0');
    assert.equal(doctor.checks.engine, true);
    assert.equal(doctor.checks.logo, true);
    assert.equal(doctor.checks.mcpBridge, true);
    assert.equal(doctor.checks.gateway, true);
    assert.equal(doctor.model.modelReady, true);
    assert.equal(doctor.model.apiKeyPresent, true);
    assert.equal(doctor.model.apiKeySource, 'environment');
    assert.equal(doctor.toolchain.available, true);
    assert.equal(doctor.toolchain.version, '5.5.1');
    assert.deepEqual(doctor.toolchain.missing, []);
    assert.deepEqual(doctor.hardware.serialPorts, ['COM8']);
    assert.equal(doctor.hardware.tools.idf.available, true);
    assert.equal(doctor.hardware.tools.esptool.available, true);
    assert.equal(doctor.hardware.tools.openocd.available, true);
    assert.equal(doctor.hardware.tools.gdb.available, true);
    assert.equal(JSON.stringify(doctor).includes('secret-doctor-key'), false);
    assert.equal(JSON.stringify(doctor).includes('b'.repeat(64)), false);

    const bareEnv = {
      EMBIT_HOME: ctx.env.EMBIT_HOME,
      USERPROFILE: path.join(ctx.root, 'empty-home'),
      HOME: path.join(ctx.root, 'empty-home'),
      PATH: '',
    };
    const missing = await inspectEmbitDoctor(ctx.executable, ctx.project, bareEnv, { serialPorts: [] });
    assert.equal(missing.ok, false);
    assert.equal(missing.model.apiKeyPresent, false);
    assert.equal(missing.toolchain.available, false);
    const codes = (missing.hardware.remediation || []).map((item) => item.code);
    assert.ok(codes.includes('IDF_UNAVAILABLE'));
    assert.ok(codes.includes('ESPTOOL_UNAVAILABLE'));
    assert.ok(codes.includes('OPENOCD_UNAVAILABLE'));
    assert.ok(codes.includes('GDB_UNAVAILABLE'));
    assert.ok(codes.includes('NO_SERIAL_PORTS'));
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});
