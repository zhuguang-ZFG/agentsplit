import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';
import {
  CODEX_MCP_PROFILE,
  MCP_SCRIPT_PATH,
  codexProfileToml,
  mcpLaunchSpec,
  openCodeConfigEnv,
  prepareAgentMcpConfig,
} from '../src/agent-mcp-config.js';
import { describeExternalAgents, resolveExternalAgent, runExternalAgent } from '../src/external-agents.js';

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'AGENTSPLIT' || upper.startsWith('AGENTSPLIT_') || upper === 'ELECTRON_RUN_AS_NODE' || upper === 'OMPCODE' || upper === 'CODEX_HOME') {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

test('prepareAgentMcpConfig writes Claude, Codex and OMP configs without touching global settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mcp-config-'));
  try {
    const configDir = path.join(root, 'config');
    const codexHome = path.join(root, 'codex');
    fs.mkdirSync(codexHome);
    const prepared = prepareAgentMcpConfig({
      env: { AGENTSPLIT_HOME: configDir },
      configDir,
      codexHome,
      execPath: 'C:/Program Files/nodejs/node.exe',
      isElectron: true,
    });
    const claude = JSON.parse(fs.readFileSync(prepared.claudeFile, 'utf8'));
    const server = claude.mcpServers.agentsplit;
    assert.equal(server.command, 'C:/Program Files/nodejs/node.exe');
    assert.deepEqual(server.args, [MCP_SCRIPT_PATH]);
    assert.equal(server.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(server.env.AGENTSPLIT_HOME, configDir);

    const hint = fs.readFileSync(prepared.hintFile, 'utf8');
    assert.match(hint, /agentsplit-mcp|agentsplit-mcp\.js/);
    assert.match(hint, /list_panes/);
    assert.match(hint, /delegate_prompt/);
    assert.match(hint, /run_workbuddy/);

    const profile = path.join(codexHome, `${CODEX_MCP_PROFILE}.config.toml`);
    assert.equal(prepared.codexProfile, profile);
    const toml = fs.readFileSync(profile, 'utf8');
    assert.match(toml, /\[mcp_servers\.agentsplit\]/);
    assert.match(toml, /command = "C:\/Program Files\/nodejs\/node\.exe"/);
    assert.match(toml, /args = \["D:\/.*\/bin\/agentsplit-mcp\.js"\]/);
    assert.match(toml, /AGENTSPLIT_HOME = /);
    assert.match(toml, /ELECTRON_RUN_AS_NODE = "1"/);

    // Without an existing CODEX_HOME we do not create user config directories.
    const noCodex = prepareAgentMcpConfig({ env: { AGENTSPLIT_HOME: configDir }, configDir, codexHome: path.join(root, 'missing-codex'), execPath: 'node', isElectron: false });
    assert.equal(noCodex.codexProfile, null);
    assert.equal(fs.existsSync(path.join(root, 'missing-codex')), false);
    assert.equal(JSON.parse(fs.readFileSync(noCodex.claudeFile, 'utf8')).mcpServers.agentsplit.env.ELECTRON_RUN_AS_NODE, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('codexProfileToml quotes paths with forward slashes and env values', () => {
  const spec = mcpLaunchSpec({ env: { AGENTSPLIT_HOME: 'D:/cfg' }, configDir: 'D:/cfg', execPath: 'C:\\Program Files\\nodejs\\node.exe', isElectron: false });
  const toml = codexProfileToml(spec);
  assert.match(toml, /command = "C:\/Program Files\/nodejs\/node\.exe"/);
  assert.match(toml, /env = \{ AGENTSPLIT_HOME = "D:\/cfg" \}/);
  assert.doesNotMatch(toml, /ELECTRON_RUN_AS_NODE/);
});

test('openCodeConfigEnv merges inline config and preserves user-defined servers', () => {
  const spec = { command: 'node', args: ['/repo/bin/agentsplit-mcp.js'], env: { AGENTSPLIT_HOME: '/cfg' } };
  const fresh = openCodeConfigEnv(spec, undefined);
  const parsed = JSON.parse(fresh.OPENCODE_CLI_CONFIG_CONTENT);
  assert.deepEqual(parsed.mcp.servers.agentsplit.command, ['node', '/repo/bin/agentsplit-mcp.js']);
  assert.deepEqual(parsed.mcp.servers.agentsplit.environment, { AGENTSPLIT_HOME: '/cfg' });

  const existing = JSON.stringify({ model: 'x/y', mcp: { servers: { other: { type: 'local', command: ['a'] } } } });
  const merged = JSON.parse(openCodeConfigEnv(spec, existing).OPENCODE_CLI_CONFIG_CONTENT);
  assert.equal(merged.model, 'x/y');
  assert.ok(merged.mcp.servers.other);
  assert.ok(merged.mcp.servers.agentsplit);

  const custom = JSON.stringify({ mcp: { servers: { agentsplit: { type: 'local', command: ['custom'] } } } });
  assert.deepEqual(JSON.parse(openCodeConfigEnv(spec, custom).OPENCODE_CLI_CONFIG_CONTENT).mcp.servers.agentsplit, { type: 'local', command: ['custom'] });

  assert.equal(openCodeConfigEnv(spec, '{not json'), null);
});

test('PaneManager injects MCP flags into claude, codex and omp launches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mcp-launch-'));
  try {
    const configDir = path.join(root, 'config');
    const codexHome = path.join(root, 'codex');
    fs.mkdirSync(codexHome);
    const env = cleanEnv({ AGENTSPLIT_HOME: configDir, CODEX_HOME: codexHome });
    const runtime = loadRuntime({ env, configDir });
    const manager = new PaneManager({ runtime, env, processScan: false, herdrBridge: false, logger: { warn() {} } });
    manager._startPaneProcess = (pane) => {
      pane.running = true;
      pane.rootPid = 4242;
      pane.term = { dispose() {} };
    };
    manager._scheduleEval = () => {};
    manager._schedulePersist = () => {};

    const claude = runtime.catalog.byId.get('claude');
    const claudeLaunch = manager._launchCommandFor(claude, root, null);
    assert.match(claudeLaunch, /--mcp-config /);
    assert.ok(claudeLaunch.includes(path.join(configDir, 'agent-mcp', 'claude.json').replace(/\\/g, '\\')) || claudeLaunch.includes('claude.json'));
    assert.ok(fs.existsSync(path.join(configDir, 'agent-mcp', 'claude.json')));

    const codex = runtime.catalog.byId.get('codex');
    const codexLaunch = manager._launchCommandFor(codex, root, null);
    assert.match(codexLaunch, new RegExp(`-p ${CODEX_MCP_PROFILE}`));
    assert.ok(fs.existsSync(path.join(codexHome, `${CODEX_MCP_PROFILE}.config.toml`)));

    const omp = runtime.catalog.byId.get('omp');
    const ompLaunch = manager._launchCommandFor(omp, root, null);
    assert.match(ompLaunch, /--append-system-prompt /);
    assert.match(ompLaunch, /tools-hint\.md/);

    const opencode = runtime.catalog.byId.get('opencode');
    assert.equal(manager._agentMcpLaunchArgs('opencode'), '');
    assert.ok(manager._agentMcp().spec.args[0].endsWith('agentsplit-mcp.js'));
    assert.ok(opencode);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external agents resolve from env overrides and run headless with hints', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-external-'));
  try {
    const fake = path.join(root, 'fake-agent.js');
    fs.writeFileSync(fake, [
      'const args = process.argv.slice(2);',
      "const prompt = args[args.indexOf('-p') + 1] || '';",
      "if (prompt.includes('FAIL_AUTH')) { process.stderr.write('Authentication required. Please use /login command\\n'); process.exit(0); }",
      "if (prompt.includes('FAIL_MODEL')) { process.stderr.write('Error: Select a model before sending a message\\n'); process.exit(1); }",
      "process.stdout.write(JSON.stringify({ argv: args, cwd: process.cwd() }) + '\\n');",
    ].join('\n'));
    const env = cleanEnv({ AGENTSPLIT_WORKBUDDY_CLI: fake, AGENTSPLIT_ZCODE_CLI: fake });
    const workbuddy = resolveExternalAgent('workbuddy', { env, platform: 'linux', configDir: path.join(root, 'cfg') });
    assert.equal(workbuddy.name, 'workbuddy');
    assert.deepEqual(workbuddy.args, [fake]);
    const zcode = resolveExternalAgent('zcode', { env, platform: 'linux', configDir: path.join(root, 'cfg') });
    assert.equal(zcode.name, 'zcode');
    assert.deepEqual(zcode.args, [fake]);

    const status = describeExternalAgents({ env, platform: 'linux', configDir: path.join(root, 'cfg') });
    assert.equal(status.workbuddy.available, true);
    assert.equal(status.zcode.available, true);
    const missing = describeExternalAgents({ env: { PATH: '' }, platform: 'linux', configDir: path.join(root, 'cfg') });
    assert.equal(missing.workbuddy.available, false);
    assert.equal(missing.zcode.available, false);

    const runOptions = { env, platform: 'linux', configDir: path.join(root, 'cfg'), execPath: process.execPath, isElectron: false };
    const result = await runExternalAgent('workbuddy', { prompt: 'hello', cwd: root }, runOptions);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.output.argv.slice(0, 3), ['-p', 'hello', '--output-format']);
    assert.equal(result.output.cwd, root);

    const zcodeResult = await runExternalAgent('zcode', { prompt: 'hello', cwd: root }, runOptions);
    assert.equal(zcodeResult.ok, true);
    assert.deepEqual(zcodeResult.output.argv.slice(0, 5), ['-p', 'hello', '--json', '--cwd', root]);

    const auth = await runExternalAgent('workbuddy', { prompt: 'FAIL_AUTH', cwd: root }, runOptions);
    assert.equal(auth.ok, false);
    assert.match(auth.hint, /登录/);
    const model = await runExternalAgent('zcode', { prompt: 'FAIL_MODEL', cwd: root }, runOptions);
    assert.equal(model.ok, false);
    assert.match(model.hint, /模型/);

    await assert.rejects(
      runExternalAgent('workbuddy', { prompt: '', cwd: root }, runOptions),
      (error) => error.code === 'INVALID_ARGUMENTS',
    );
    await assert.rejects(
      runExternalAgent('workbuddy', { prompt: 'x', cwd: path.join(root, 'missing') }, runOptions),
      (error) => error.code === 'INVALID_ARGUMENTS',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
