import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { loadRuntime } from '../src/config.js';
import { PaneManager } from '../src/pane-manager.js';
import {
  CODEX_MCP_PROFILE,
  MCP_SCRIPT_PATH,
  codexProfileToml,
  describeOpenCodeInjection,
  mcpLaunchSpec,
  mcpWrapperScript,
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
    assert.ok(prepared.wrapper && fs.existsSync(prepared.wrapper));
    assert.ok(hint.includes(`"${prepared.wrapper}"`), 'hint must invoke the wrapper so Electron runs as Node');
    const wrapper = fs.readFileSync(prepared.wrapper, 'utf8');
    assert.match(wrapper, /ELECTRON_RUN_AS_NODE/);
    assert.match(wrapper, /AGENTSPLIT_HOME/);
    assert.match(wrapper, /agentsplit-mcp\.js/);
    assert.match(hint, /list_panes/);
    assert.match(hint, /delegate_prompt/);
    assert.match(hint, /run_workbuddy/);
    assert.match(hint, /When to collaborate proactively/);
    assert.match(hint, /idleAgent/);

    const profile = path.join(codexHome, `${CODEX_MCP_PROFILE}.config.toml`);
    assert.equal(prepared.codexProfile, profile);
    const toml = parseToml(fs.readFileSync(profile, 'utf8'));
    const codex = toml.mcp_servers.agentsplit;
    const localEntry = fileURLToPath(new URL('../bin/agentsplit-mcp.js', import.meta.url)).replace(/\\/g, '/');
    assert.equal(codex.command, 'C:/Program Files/nodejs/node.exe');
    assert.deepEqual(codex.args, [localEntry]);
    assert.deepEqual({ ...codex.env }, { AGENTSPLIT_HOME: configDir.replace(/\\/g, '/'), ELECTRON_RUN_AS_NODE: '1' });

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
  const parsed = JSON.parse(fresh.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(parsed.mcp.servers.agentsplit.command, ['node', '/repo/bin/agentsplit-mcp.js']);
  assert.deepEqual(parsed.mcp.servers.agentsplit.environment, { AGENTSPLIT_HOME: '/cfg' });

  const existing = JSON.stringify({ model: 'x/y', mcp: { servers: { other: { type: 'local', command: ['a'] } } } });
  const merged = JSON.parse(openCodeConfigEnv(spec, existing).OPENCODE_CONFIG_CONTENT);
  assert.equal(merged.model, 'x/y');
  assert.ok(merged.mcp.servers.other);
  assert.ok(merged.mcp.servers.agentsplit);

  const custom = JSON.stringify({ mcp: { servers: { agentsplit: { type: 'local', command: ['custom'] } } } });
  assert.deepEqual(JSON.parse(openCodeConfigEnv(spec, custom).OPENCODE_CONFIG_CONTENT).mcp.servers.agentsplit, { type: 'local', command: ['custom'] });

  assert.equal(openCodeConfigEnv(spec, '{not json'), null);
});

test('mcpWrapperScript generates shell wrappers and executes the CLI', () => {
  const spec = { command: 'C:/Program Files/nodejs/node.exe', args: ['C:/repo/bin/agentsplit-mcp.js'], env: { AGENTSPLIT_HOME: 'C:/cfg dir', ELECTRON_RUN_AS_NODE: '1' } };
  const cmd = mcpWrapperScript(spec, 'win32');
  assert.match(cmd, /setlocal DisableDelayedExpansion/);
  assert.match(cmd, /^set ELECTRON_RUN_AS_NODE=1$/m);
  assert.match(cmd, /^set AGENTSPLIT_HOME=C:\/cfg dir$/m);
  assert.match(cmd, /"C:\/Program Files\/nodejs\/node\.exe" "C:\/repo\/bin\/agentsplit-mcp\.js" %\*/);
  const tricky = mcpWrapperScript({ command: 'C:/tool.cmd', args: [], env: { TEST_VALUE: 'a"b&c!d%e^f|g' } }, 'win32');
  assert.match(tricky, /^set TEST_VALUE=a\^"b\^&c!d%%e\^\^f\^\|g$/m);
  const sh = mcpWrapperScript(spec, 'linux');
  assert.match(sh, /^#!\/bin\/sh\n/);
  assert.match(sh, /export AGENTSPLIT_HOME='C:\/cfg dir'/);
  assert.match(sh, /export ELECTRON_RUN_AS_NODE='1'/);
  assert.match(sh, /exec 'C:\/Program Files\/nodejs\/node\.exe' 'C:\/repo\/bin\/agentsplit-mcp\.js' "\$@"/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mcp-wrapper-'));
  try {
    const configDir = path.join(root, 'config');
    const prepared = prepareAgentMcpConfig({
      env: { AGENTSPLIT_HOME: configDir },
      configDir,
      codexHome: path.join(root, 'missing-codex'),
      execPath: process.execPath,
      isElectron: false,
    });
    const version = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version;
    const run =
      process.platform === 'win32'
        ? spawnSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', `& '${prepared.wrapper.replace(/'/g, "''")}' --version`],
            { encoding: 'utf8', env: cleanEnv({}) },
          )
        : spawnSync(prepared.wrapper, ['--version'], { encoding: 'utf8', env: cleanEnv({}) });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), version);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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
    assert.equal(manager._agentMcpLaunchArgs('opencode'), '--standalone');
    assert.match(manager._launchCommandFor(opencode, root, null), /--standalone/);
    assert.ok(manager._agentMcp().spec.args[0].endsWith('agentsplit-mcp.js'));
    assert.ok(opencode);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeOpenCodeInjection and PaneManager surface MCP injection failures instead of skipping silently', () => {
  const spec = { command: 'node', args: ['/repo/bin/agentsplit-mcp.js'], env: { AGENTSPLIT_HOME: '/cfg' } };
  assert.equal(describeOpenCodeInjection(spec, undefined).warning, null);
  const invalid = describeOpenCodeInjection(spec, '{not json');
  assert.equal(invalid.env, null);
  assert.match(invalid.warning, /不是合法 JSON/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mcp-warning-'));
  try {
    const configDir = path.join(root, 'config');
    const missingCodex = path.join(root, 'missing-codex');
    const env = cleanEnv({ AGENTSPLIT_HOME: configDir, CODEX_HOME: missingCodex });
    const runtime = loadRuntime({ env, configDir });
    const manager = new PaneManager({ runtime, env, processScan: false, herdrBridge: false, logger: { warn() {} } });
    assert.match(manager._mcpWarningFor('codex'), /CODEX_HOME/);
    assert.equal(manager._mcpWarningFor('claude'), null);
    assert.equal(manager._mcpWarningFor('shell'), null);

    const badConfig = path.join(root, 'not-a-directory');
    fs.writeFileSync(badConfig, 'x');
    const badEnv = cleanEnv({ AGENTSPLIT_HOME: badConfig, CODEX_HOME: missingCodex });
    const badRuntime = loadRuntime({ env: badEnv, configDir: badConfig });
    const broken = new PaneManager({ runtime: badRuntime, env: badEnv, processScan: false, herdrBridge: false, logger: { warn() {} } });
    assert.match(broken._mcpWarningFor('claude'), /MCP 配置生成失败/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external agents settle on timeout and cancellation and reap child processes', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-external-timeout-'));
  try {
    const pidFile = path.join(root, 'grandchild.pid');
    const fake = path.join(root, 'hang-agent.js');
    fs.writeFileSync(fake, [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "setInterval(()=>{},1000);",
    ].join('\n'));
    const env = cleanEnv({ AGENTSPLIT_WORKBUDDY_CLI: fake });
    const runOptions = {
      env, platform: process.platform, configDir: path.join(root, 'cfg'),
      execPath: process.execPath, isElectron: false,
    };
    const started = Date.now();
    const timedOut = await runExternalAgent('workbuddy', { prompt: 'hang', cwd: root, timeoutMs: 1000 }, runOptions);
    const elapsed = Date.now() - started;
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);
    assert.ok(elapsed < 6000, `timeout took ${elapsed}ms`);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(pid) && pid > 0);
    let alive = true;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(alive, false, 'grandchild process must be killed on timeout');

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const cancelStart = Date.now();
    const cancelled = await runExternalAgent('workbuddy', { prompt: 'hang', cwd: root, timeoutMs: 60000 }, {
      ...runOptions, signal: controller.signal,
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.cancelled, true);
    assert.ok(Date.now() - cancelStart < 6000);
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

test('PaneManager.spawn rejects unsupported remote/initialCommand combinations and oversized commands', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-spawn-validation-'));
  try {
    const adapters = new Map([
      ['claude', { id: 'claude', name: 'Claude', executablePath: process.execPath, command: 'claude', launchTemplate: '{executable} --mcp-config x' }],
      ['codex', { id: 'codex', name: 'Codex', executablePath: process.execPath, command: 'codex', launchTemplate: '{executable} -p x' }],
    ]);
    const configDir = path.join(root, 'config');
    const runtime = { catalog: { byId: adapters, index: [], adapters: [...adapters.values()] }, configDir };
    const manager = new PaneManager({
      runtime,
      env: cleanEnv({ AGENTSPLIT_HOME: configDir }),
      processScan: false,
      herdrBridge: false,
      logger: { warn() {} },
    });
    let started = 0;
    manager._startPaneProcess = () => {
      started += 1;
    };
    try {
      assert.throws(
        () => manager.spawn({ adapterId: 'claude', cwd: root, remote: { kind: 'ssh', host: 'example.com' } }),
        (error) => error.status === 400 && error.code === 'REMOTE_REQUIRES_SHELL',
      );
      assert.throws(
        () => manager.spawn({ adapterId: 'codex', cwd: root, initialCommand: 'npm test' }),
        (error) => error.status === 400 && error.code === 'INITIAL_COMMAND_UNSUPPORTED',
      );
      assert.throws(
        () => manager.spawn({ adapterId: 'shell', cwd: root, remote: { kind: 'ssh', host: 'example.com' }, initialCommand: 'ls' }),
        (error) => error.status === 400 && error.code === 'INITIAL_COMMAND_UNSUPPORTED',
      );
      assert.throws(
        () => manager.spawn({ adapterId: 'shell', cwd: root, initialCommand: 'x'.repeat(2001) }),
        (error) => error.status === 400 && error.code === 'INITIAL_COMMAND_TOO_LONG',
      );
      assert.equal(started, 0, 'rejected spawn requests must not start a process');
      assert.equal(manager.count(), 0, 'rejected spawn requests must not leave a pane record');
    } finally {
      manager.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
