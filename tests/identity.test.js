import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  tokenizeCommandLine,
  identifyArgv,
  identifyProcess,
  selectForegroundAgent,
  detectAgentFromSignals,
  commandLineMatchesHint,
} from '../src/identity.js';
import { loadRuntime } from '../src/config.js';
import { describeEmbit, embitNeedsInit, embitProjectHome } from '../src/embit.js';
import { resolveShell, buildSpawnSpec, resolveWorkingDirectory } from '../src/shell.js';

const runtime = loadRuntime({ env: process.env });
const catalog = runtime.catalog;
const index = catalog.index;

test('catalog contains 29 agent adapters, 23 with status manifests, no load errors', () => {
  assert.equal(runtime.errors.length, 0);
  assert.equal(catalog.adapters.length, 29);
  assert.equal(catalog.adapters.filter((a) => a.manifestDef).length, 23);
  assert.equal(runtime.publicAdapters.length, 29);
});

test('Embit executable path can be overridden with EMBIT_AGENT_CMD', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-cfg-'));
  try {
    const fake = path.join(dir, process.platform === 'win32' ? 'embit-agent.cmd' : 'embit-agent');
    fs.writeFileSync(fake, 'echo ok');
    const customRuntime = loadRuntime({
      env: { ...process.env, EMBIT_AGENT_CMD: fake },
      configDir: path.join(dir, 'home'),
    });
    const embit = customRuntime.publicAdapters.find((adapter) => adapter.id === 'embit');
    assert.equal(embit.installed, true);
    assert.equal(embit.path, fake);
    assert.equal(customRuntime.catalog.byId.get('embit').executablePath, fake);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('embitNeedsInit mirrors Embit project config hashing and EMBIT_HOME', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-init-'));
  try {
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const executable = path.join(dir, 'embedded-agent', 'embit-agent.cmd');
    const stateHome = path.join(dir, 'state');
    const env = { ...process.env, EMBIT_HOME: stateHome };
    assert.equal(embitNeedsInit(executable, project, env), true);
    const projectHome = embitProjectHome(executable, project, env);
    assert.match(projectHome, /projects[\\/][0-9a-f]{20}$/);
    fs.mkdirSync(projectHome, { recursive: true });
    fs.writeFileSync(path.join(projectHome, 'config.toml'), '');
    assert.equal(embitNeedsInit(executable, project, env), false);
    assert.ok(embitProjectHome(executable, project, { PATH: process.env.PATH }).startsWith(path.join(dir, 'embedded-agent', '.embit')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('describeEmbit reports install, project initialization and env readiness', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-embit-status-'));
  try {
    const agentRoot = path.join(dir, 'embedded-agent');
    const project = path.join(dir, 'project');
    const home = path.join(dir, 'state');
    fs.mkdirSync(path.join(agentRoot, 'runtime', 'kimi-code', 'dist'), { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(agentRoot, 'package.json'), JSON.stringify({ version: '0.5.0' }));
    fs.writeFileSync(path.join(agentRoot, 'runtime', 'kimi-code', 'embit-runtime.json'), JSON.stringify({ engineVersion: '2.10.1' }));
    fs.writeFileSync(path.join(agentRoot, 'runtime', 'kimi-code', 'dist', 'main.mjs'), '');
    const executable = path.join(agentRoot, 'embit-agent.cmd');
    fs.writeFileSync(executable, '');
    const missing = await describeEmbit(null, project, {});
    assert.equal(missing.installed, false);

    const fresh = await describeEmbit(executable, project, { EMBIT_HOME: home, PATH: process.env.PATH });
    assert.equal(fresh.installed, true);
    assert.equal(fresh.version, '0.5.0');
    assert.equal(fresh.engineVersion, '2.10.1');
    assert.equal(fresh.enginePresent, true);
    assert.equal(fresh.runtimeLayout, 'kimi-code');
    assert.equal(fresh.initialized, false);
    assert.equal(fresh.modelConfigured, false);
    assert.equal(fresh.apiKeyPresent, false);
    assert.equal(fresh.modelEnvMismatch, false);

    const projectHome = embitProjectHome(executable, project, { EMBIT_HOME: home });
    fs.mkdirSync(projectHome, { recursive: true });
    fs.writeFileSync(path.join(projectHome, 'config.toml'), 'default_model = "embit-default"\n');
    const ready = await describeEmbit(executable, project, {
      EMBIT_HOME: home,
      EMBIT_API_KEY: 'test-key',
      EMBIT_MODEL: 'model-x',
      EMBIT_BASE_URL: 'https://example.invalid/v1',
    });
    assert.equal(ready.initialized, true);
    assert.equal(ready.modelConfigured, true);
    assert.equal(ready.apiKeyPresent, true);
    assert.equal(ready.modelEnvConfigured, true);
    assert.equal(ready.modelEnvMismatch, false);

    const mismatch = await describeEmbit(executable, project, { EMBIT_HOME: home, EMBIT_MODEL: 'only-model' });
    assert.equal(mismatch.modelEnvMismatch, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenizeCommandLine preserves Windows backslashes and quoted paths', () => {
  assert.deepEqual(tokenizeCommandLine('node "C:\\Program Files\\nodejs\\node.exe" "D:\\a b\\cli.js"'), [
    'node',
    'C:\\Program Files\\nodejs\\node.exe',
    'D:\\a b\\cli.js',
  ]);
  assert.deepEqual(tokenizeCommandLine("bash -lc 'claude --continue'"), ['bash', '-lc', 'claude --continue']);
});

test('identifyArgv recognizes direct executables with Windows shims and paths', () => {
  assert.equal(identifyArgv('claude', index)?.agentId, 'claude');
  assert.equal(identifyArgv('C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd --version', index)?.agentId, 'claude');
  assert.equal(identifyArgv('/usr/local/bin/cursor-agent', index)?.agentId, 'cursor');
  assert.equal(identifyArgv('codex.exe resume --last', index)?.agentId, 'codex');
  assert.equal(identifyArgv('opencode', index)?.agentId, 'opencode');
  assert.equal(identifyArgv('agy --version', index)?.agentId, 'antigravity');
  assert.equal(identifyArgv('ghcs', index)?.agentId, 'copilot');
  assert.equal(identifyArgv('D:\\Users\\kimi\\embedded-agent\\embit-agent.cmd chat', index)?.agentId, 'embit');
});

test('identifyArgv sees through node/npx/python/sh/cmd/powershell wrappers', () => {
  assert.equal(
    identifyArgv('node C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', index)?.agentId,
    'claude',
  );
  assert.equal(identifyArgv('node /usr/lib/node_modules/@openai/codex/bin/codex.js', index)?.agentId, 'codex');
  assert.equal(identifyArgv('npx -y @openai/codex', index)?.agentId, 'codex');
  assert.equal(identifyArgv('npx -y @anthropic-ai/claude-code@latest', index)?.agentId, 'claude');
  assert.equal(identifyArgv('python -m aider --model x', index)?.agentId, 'aider');
  assert.equal(identifyArgv('bunx opencode-ai', index)?.agentId, 'opencode');
  assert.equal(identifyArgv('cmd.exe /c claude --continue', index)?.agentId, 'claude');
  assert.equal(identifyArgv('cmd.exe /c "claude --continue"', index)?.agentId, 'claude');
  assert.equal(identifyArgv('powershell -NoLogo -NoProfile -NoExit -Command claude', index)?.agentId, 'claude');
  assert.equal(identifyArgv('sh -c "codex exec --full-auto"', index)?.agentId, 'codex');
  assert.equal(identifyArgv('env FOO=1 CLAUDE_CODE=1 claude', index)?.agentId, 'claude');
  assert.equal(identifyArgv('& "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.ps1"', index)?.agentId, 'claude');
});

test('identifyArgv recognizes Embit branded Kimi runtime without stealing Kimi Code', () => {
  const embitRuntime =
    '"D:\\Users\\kimi\\embedded-agent\\tools\\node.exe" "D:\\Users\\kimi\\embedded-agent\\runtime\\kimi-code\\dist\\main.mjs" --agent-file "D:\\Users\\kimi\\embedded-agent\\agents\\embedded.md"';
  assert.equal(identifyArgv(embitRuntime, index)?.agentId, 'embit');
  const embitRuntime07 =
    '"D:\\Users\\kimi\\Embit\\tools\\node.exe" "D:\\Users\\kimi\\Embit\\runtime\\embit\\dist\\main.mjs" --session "C:\\Users\\me\\.embit\\sessions\\s1.jsonl"';
  assert.equal(identifyArgv(embitRuntime07, index)?.agentId, 'embit');
  assert.equal(identifyArgv('cmd.exe /c D:\\Users\\kimi\\embedded-agent\\embit-agent.cmd chat --project D:\\proj', index)?.agentId, 'embit');
  assert.equal(identifyArgv('node C:\\Users\\kimi\\embedded-agent\\bin\\embit-agent.mjs chat', index)?.agentId, 'embit');
  assert.equal(identifyArgv('node /usr/local/lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs', index)?.agentId, 'kimi');
  assert.equal(detectAgentFromSignals({ title: '✳ Embit', screen: '', catalog })?.agentId, 'embit');
  assert.equal(detectAgentFromSignals({ title: 'embit-agent', screen: '', catalog })?.agentId, 'embit');
  assert.equal(detectAgentFromSignals({ title: '', screen: 'Welcome to Embit!', catalog })?.agentId, 'embit');
});

test('OMP and Pi titles are disambiguated (π > is OMP, π - and pi are Pi)', () => {
  assert.equal(detectAgentFromSignals({ title: 'π > my-project', screen: '', catalog })?.agentId, 'omp');
  assert.equal(detectAgentFromSignals({ title: 'π - my-project', screen: '', catalog })?.agentId, 'pi');
  assert.equal(detectAgentFromSignals({ title: 'pi', screen: '', catalog })?.agentId, 'pi');
  assert.equal(detectAgentFromSignals({ title: 'Oh My Pi', screen: '', catalog })?.agentId, 'omp');
  assert.equal(detectAgentFromSignals({ title: 'D:\\work\\omp - pwsh', screen: '', catalog }), null);
});

test('identifyArgv does not misclassify random arguments or unrelated commands', () => {
  assert.equal(identifyArgv('node server.js codex', index), null);
  assert.equal(identifyArgv('node /srv/app/server.js --model codex-mini', index), null);
  assert.equal(identifyArgv('vim README.md', index), null);
  assert.equal(identifyArgv('git commit -m "disable claude"', index), null);
  assert.equal(identifyArgv('python -c "print(1)"', index), null);
  assert.equal(identifyArgv('echo decline', index), null);
  assert.equal(identifyArgv('', index), null);
});

test('package hints respect path boundaries', () => {
  assert.equal(commandLineMatchesHint('/x/node_modules/@anthropic-ai/claude-code/cli.js', '@anthropic-ai/claude-code'), true);
  assert.equal(commandLineMatchesHint('/x/node_modules/opencode-ai/bin/opencode', 'opencode-ai'), true);
  assert.equal(commandLineMatchesHint('/x/node_modules/opencode-aix/bin/opencode', 'opencode-ai'), false);
  assert.equal(commandLineMatchesHint('/x/node_modules/decline/cli.js', 'cline'), false);
  assert.equal(commandLineMatchesHint('c:/x/node_modules/cline/cli.js', 'cline'), true);
});

test('identifyProcess uses process name as a fallback', () => {
  assert.equal(identifyProcess({ name: 'codex.exe', commandLine: '' }, index)?.agentId, 'codex');
  assert.equal(identifyProcess({ name: 'node.exe', commandLine: 'node /usr/local/bin/aider --model x' }, index)?.agentId, 'aider');
});

test('selectForegroundAgent picks the shallowest match, then newest at the same depth', () => {
  const snapshot = new Map([
    [10, { pid: 10, ppid: 1, name: 'pwsh.exe', commandLine: 'pwsh -NoExit -Command claude', createdAt: 1 }],
    [11, { pid: 11, ppid: 10, name: 'node.exe', commandLine: 'node C:\\x\\node_modules\\@anthropic-ai\\claude-code\\cli.js', createdAt: 5 }],
    [12, { pid: 12, ppid: 11, name: 'node.exe', commandLine: 'node C:\\x\\node_modules\\@openai\\codex\\bin\\codex.js', createdAt: 6 }],
    [20, { pid: 20, ppid: 10, name: 'cmd.exe', commandLine: 'cmd /c codex', createdAt: 9 }],
  ]);
  // Direct codex child at depth 1 beats claude at depth 1 older; nested codex at depth 2 is ignored.
  const match = selectForegroundAgent(snapshot, 10, index);
  assert.equal(match.agentId, 'codex');
  assert.equal(match.pid, 20);
  assert.equal(match.depth, 1);
});

test('selectForegroundAgent never classifies the root shell itself', () => {
  // A launcher keeps "-Command claude" in the shell command line; after the
  // agent exits the shell must not be re-identified as claude.
  const snapshot = new Map([
    [10, { pid: 10, ppid: 1, name: 'powershell.exe', commandLine: 'powershell.exe -NoExit -Command claude', createdAt: 1 }],
  ]);
  assert.equal(selectForegroundAgent(snapshot, 10, index), null);
});

test('selectForegroundAgent ignores unrelated children and missing roots', () => {
  const snapshot = new Map([[11, { pid: 11, ppid: 99, name: 'node.exe', commandLine: 'node .../claude-code/cli.js', createdAt: 2 }]]);
  assert.equal(selectForegroundAgent(snapshot, 10, index), null);
  assert.equal(selectForegroundAgent(new Map(), 10, index), null);
});

test('title and screen fallbacks identify agents conservatively', () => {
  assert.deepEqual(
    { id: detectAgentFromSignals({ title: '✳ Claude Code', screen: '', catalog })?.agentId, src: detectAgentFromSignals({ title: '✳ Claude Code', screen: '', catalog })?.source },
    { id: 'claude', src: 'title' },
  );
  assert.equal(detectAgentFromSignals({ title: 'OpenAI Codex', screen: '', catalog })?.agentId, 'codex');
  assert.equal(detectAgentFromSignals({ title: '', screen: 'Welcome to Claude Code v2.1.0', catalog })?.agentId, 'claude');
  assert.equal(detectAgentFromSignals({ title: '', screen: 'Aider v0.82.0', catalog })?.agentId, 'aider');
  assert.equal(detectAgentFromSignals({ title: 'D:\\projects\\my-app - pwsh', screen: 'PS D:\\projects> git status', catalog }), null);
});

test('shell resolution and spawn spec keep the shell alive after an agent exits', () => {
  const posix = resolveShell({ env: { SHELL: '/bin/bash' }, platform: 'linux' });
  assert.equal(posix.kind, 'posix');
  const posixAgent = buildSpawnSpec(posix, 'claude', { env: {} });
  assert.deepEqual(posixAgent.args.slice(0, 2), ['-l', '-c']);
  assert.match(posixAgent.args[2], /^claude; exec '\/bin\/bash' -l$/);
  assert.deepEqual(buildSpawnSpec(posix, null, { env: {} }).args, ['-l']);

  const winShell = { executable: 'powershell.exe', kind: 'powershell', label: 'Windows PowerShell', basename: 'powershell' };
  assert.deepEqual(buildSpawnSpec(winShell, 'claude', { env: {} }).args, [
    '-NoLogo',
    '-NoProfile',
    '-NoExit',
    '-Command',
    'claude',
  ]);
  // A plain shell honours AGENTSPLIT_SHELL_NO_PROFILE for deterministic tests.
  assert.deepEqual(buildSpawnSpec(winShell, null, { env: { AGENTSPLIT_SHELL_NO_PROFILE: '1' } }).args, [
    '-NoLogo',
    '-NoProfile',
  ]);

  const cmdShell = { executable: 'cmd.exe', kind: 'cmd', label: 'CMD', basename: 'cmd' };
  assert.deepEqual(buildSpawnSpec(cmdShell, 'claude', { env: {} }).args, ['/K', 'claude']);
});

test('resolveWorkingDirectory validates directories', () => {
  assert.equal(resolveWorkingDirectory(process.cwd()), path.resolve(process.cwd()));
  assert.throws(() => resolveWorkingDirectory(path.join(process.cwd(), 'definitely-missing-dir')), /工作目录不存在/);
});
