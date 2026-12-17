import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configureEmbitProject,
  describeEmbit,
  embitMagpieRuntimeEnv,
  embitProjectHome,
  readEmbitConfig,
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

test('describeEmbit reports environment and local-file credentials for the configured key env', () => {
  const ctx = setupProject(BASE_CONFIG.replace('EMBIT_API_KEY', 'CUSTOM_KEY'));
  try {
    const missing = describeEmbit(ctx.executable, ctx.project, ctx.env);
    assert.equal(missing.initialized, true);
    assert.equal(missing.modelConfigured, true);
    assert.equal(missing.apiKeyEnv, 'CUSTOM_KEY');
    assert.equal(missing.apiKeyPresent, false);
    assert.equal(missing.apiKeySource, 'missing');

    const fromEnv = describeEmbit(ctx.executable, ctx.project, { ...ctx.env, CUSTOM_KEY: 'env-secret' });
    assert.equal(fromEnv.apiKeyPresent, true);
    assert.equal(fromEnv.apiKeySource, 'environment');

    fs.writeFileSync(path.join(ctx.home, 'credentials.json'), JSON.stringify({ CUSTOM_KEY: 'local-secret' }));
    const fromFile = describeEmbit(ctx.executable, ctx.project, ctx.env);
    assert.equal(fromFile.apiKeyPresent, true);
    assert.equal(fromFile.apiKeySource, 'local-file');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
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
