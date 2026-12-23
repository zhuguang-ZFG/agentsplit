import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntime } from '../src/config.js';
import {
  discoverProjectSessions,
  inferTerminalHint,
  isPathInsideProject,
} from '../src/sessions.js';

const runtime = loadRuntime({ env: process.env });
const catalog = runtime.catalog;

function proc(pid, ppid, name, commandLine, cwd, createdAt = 1) {
  return { pid, ppid, name, commandLine, cwd, createdAt };
}

test('isPathInsideProject handles nesting, siblings and Windows case', () => {
  assert.equal(isPathInsideProject('D:\\work\\proj', 'D:\\work\\proj', { platform: 'win32' }), true);
  assert.equal(isPathInsideProject('d:\\WORK\\proj\\packages\\a', 'D:\\work\\proj', { platform: 'win32' }), true);
  assert.equal(isPathInsideProject('D:\\work\\proj2', 'D:\\work\\proj', { platform: 'win32' }), false);
  assert.equal(isPathInsideProject('D:\\work\\other', 'D:\\work\\proj', { platform: 'win32' }), false);
  assert.equal(isPathInsideProject('/work/proj/sub', '/work/proj', { platform: 'linux' }), true);
  assert.equal(isPathInsideProject('/work/proj2', '/work/proj', { platform: 'linux' }), false);
  assert.equal(isPathInsideProject('/Work/proj', '/work/proj', { platform: 'linux' }), false);
  assert.equal(isPathInsideProject('', '/work/proj', { platform: 'linux' }), false);
});

test('inferTerminalHint recognises common terminal ancestors', () => {
  assert.equal(inferTerminalHint(['pwsh.exe', 'OpenConsole.exe', 'WindowsTerminal.exe']), 'Windows Terminal');
  assert.equal(inferTerminalHint(['bash', 'node', 'Code.exe']), 'VS Code 终端');
  assert.equal(inferTerminalHint(['zsh', 'tmux', 'sshd']), 'tmux');
  assert.equal(inferTerminalHint(['pwsh.exe', 'explorer.exe']), '');
});

test('inferTerminalHint recognises CLion and VS Code variants', () => {
  assert.equal(inferTerminalHint(['pwsh.exe', 'clion64.exe']), 'CLion 终端');
  assert.equal(inferTerminalHint(['bash', 'clion']), 'CLion 终端');
  assert.equal(inferTerminalHint(['bash', 'Code - Insiders.exe']), 'VS Code 终端');
  assert.equal(inferTerminalHint(['zsh', 'code-insiders']), 'VS Code 终端');
  assert.equal(inferTerminalHint(['zsh', 'Code Helper (Renderer)']), 'VS Code 终端');
  assert.equal(inferTerminalHint(['zsh', 'java'], ['/opt/clion-2024.3/jbr/bin/java com.intellij.idea.Main']), 'CLion 终端');
  assert.equal(
    inferTerminalHint(['zsh', 'Electron'], ['"/Applications/Visual Studio Code.app/Contents/MacOS/Electron" --type=renderer']),
    'VS Code 终端',
  );
});

test('discovers in-app pane sessions and external sessions in the project only', () => {
  const project = 'D:\\work\\proj';
  const claudeCmd = '"C:\\Program Files\\nodejs\\node.exe" D:\\x\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
  const codexCmd = 'node D:\\x\\node_modules\\@openai\\codex\\bin\\codex.js';
  const snapshot = new Map([
    // Pane p1: shell -> claude (with a nested codex child that must NOT be external)
    [1000, proc(1000, 10, 'powershell.exe', 'powershell.exe -NoLogo -NoProfile', project)],
    [1001, proc(1001, 1000, 'node.exe', claudeCmd, 'D:\\work\\proj\\packages\\a', 5)],
    [1002, proc(1002, 1001, 'node.exe', codexCmd, 'D:\\work\\proj', 6)],
    // External codex in Windows Terminal, plus a nested helper of the same agent
    [1499, proc(1499, 1, 'explorer.exe', 'explorer.exe', 'C:\\Windows', 1)],
    [1500, proc(1500, 1499, 'WindowsTerminal.exe', 'WindowsTerminal.exe', 'C:\\Windows', 1)],
    [1999, proc(1999, 1500, 'pwsh.exe', 'pwsh.exe', project, 2)],
    [2000, proc(2000, 1999, 'node.exe', codexCmd, project, 3)],
    [2001, proc(2001, 2000, 'node.exe', codexCmd, project, 4)],
    // External claude outside the project
    [3000, proc(3000, 4000, 'node.exe', claudeCmd, 'D:\\work\\other', 7)],
    // Shell wrapper in project: must not be reported as an agent
    [3100, proc(3100, 4000, 'powershell.exe', 'powershell.exe -NoLogo -Command claude', project, 8)],
    // Agent in a sibling directory whose name starts with the project name
    [3200, proc(3200, 4000, 'node.exe', claudeCmd, 'D:\\work\\proj2', 9)],
    // External aider (identity-only agent)
    [3300, proc(3300, 4000, 'python.exe', 'python -m aider --model x', 'D:\\work\\proj\\tools', 10)],
  ]);
  const panes = [
    { id: 'p1', title: 'Claude 主窗格', cwd: project, rootPid: 1000, running: true, status: 'blocked', statusRule: 'generic_permission_prompt', statusSource: 'manifest', agentId: null },
  ];
  const result = discoverProjectSessions({ snapshot, catalog, panes, projectPath: project, platform: 'win32' });
  assert.equal(result.projectPath, project);
  assert.equal(result.counts.pane, 1);
  assert.equal(result.counts.external, 2);

  const paneSession = result.sessions.find((s) => s.source === 'pane');
  assert.equal(paneSession.paneId, 'p1');
  assert.equal(paneSession.agent.id, 'claude');
  assert.equal(paneSession.status, 'blocked');
  assert.equal(paneSession.statusRule, 'generic_permission_prompt');
  assert.equal(paneSession.pid, 1001);
  assert.equal(paneSession.cwd, 'D:\\work\\proj\\packages\\a');
  assert.equal(paneSession.location.kind, 'pane');
  assert.match(paneSession.location.label, /窗格 p1/);

  const external = result.sessions.filter((s) => s.source === 'external');
  const codex = external.find((s) => s.agent.id === 'codex');
  assert.ok(codex);
  assert.equal(codex.pid, 2000);
  assert.equal(codex.terminalHint, 'Windows Terminal');
  assert.ok(codex.parentChain.includes('WindowsTerminal.exe'));
  assert.equal(codex.location.kind, 'external');
  // nested same-agent helper (2001) and pane descendants (1002) are deduped
  assert.equal(external.some((s) => s.pid === 2001 || s.pid === 1002), false);
  // outside/sibling/shell wrapper excluded
  assert.equal(external.some((s) => s.pid === 3000 || s.pid === 3100 || s.pid === 3200), false);
  // identity-only aider is still discovered
  const aider = external.find((s) => s.agent.id === 'aider');
  assert.ok(aider);
  assert.equal(aider.pid, 3300);
  assert.equal(aider.terminalHint, '');
  assert.equal(aider.location.label, '外部终端');
  // panes sort before external sessions
  assert.equal(result.sessions[0].source, 'pane');
});

test('title-only in-app pane is included when no process descendant is visible', () => {
  const project = '/work/proj';
  const snapshot = new Map([
    [1000, proc(1000, 1, 'bash', 'bash', project)],
  ]);
  const panes = [
    { id: 'p4', title: 'Cursor', cwd: '/work/proj', rootPid: 1000, running: true, status: 'idle', statusRule: null, statusSource: 'identity', agentId: 'cursor' },
    { id: 'p5', title: 'Other project', cwd: '/work/elsewhere', rootPid: 1000, running: true, status: 'idle', agentId: 'cursor' },
    { id: 'p6', title: 'Exited', cwd: project, rootPid: 9999, running: false, status: 'exited', agentId: 'codex' },
  ];
  const result = discoverProjectSessions({ snapshot, catalog, panes, projectPath: project, platform: 'linux' });
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].paneId, 'p4');
  assert.equal(result.sessions[0].agent.id, 'cursor');
  assert.equal(result.sessions[0].pid, 1000);
  assert.equal(result.sessions[0].statusSource, 'identity');
});

test('cwd overrides fill external candidates when the snapshot has no cwd', () => {
  const project = 'D:\\work\\proj';
  const codexCmd = 'node D:\\x\\node_modules\\@openai\\codex\\bin\\codex.js';
  const snapshot = new Map([
    [2000, proc(2000, 4000, 'node.exe', codexCmd, '')],
    [2100, proc(2100, 4000, 'node.exe', codexCmd, '')],
  ]);
  const overrides = new Map([
    [2000, 'D:\\work\\proj\\sub'],
    [2100, 'D:\\work\\other'],
  ]);
  const result = discoverProjectSessions({ snapshot, catalog, panes: [], projectPath: project, platform: 'win32', cwdOverrides: overrides });
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].pid, 2000);
  assert.equal(result.sessions[0].cwd, 'D:\\work\\proj\\sub');
});

test('recently closed pane process trees can be excluded from external sessions', () => {
  const project = 'D:\\work\\proj';
  const codexCmd = 'node D:\\x\\node_modules\\@openai\\codex\\bin\\codex.js';
  const snapshot = new Map([
    [2000, proc(2000, 4000, 'node.exe', codexCmd, project)],
    [2001, proc(2001, 4000, 'node.exe', codexCmd, project)],
  ]);
  const exclude = new Map([[2000, Date.now() + 10000]]);
  const result = discoverProjectSessions({
    snapshot,
    catalog,
    panes: [],
    projectPath: project,
    platform: 'win32',
    excludePids: exclude,
  });
  assert.deepEqual(result.sessions.map((s) => s.pid), [2001]);
});

test('external sessions infer CLion and VS Code terminal hints from paths', () => {
  const project = '/work/proj';
  const codexCmd = 'node /x/node_modules/@openai/codex/bin/codex.js';
  const snapshot = new Map([
    [100, proc(100, 1, 'java', '/opt/clion-2024.3/jbr/bin/java com.intellij.idea.Main', '', 1)],
    [101, proc(101, 100, 'bash', 'bash', project, 2)],
    [102, proc(102, 101, 'node', codexCmd, project, 3)],
    [200, proc(200, 1, 'Electron', '"/Applications/Visual Studio Code.app/Contents/MacOS/Electron" --type=renderer', '', 1)],
    [201, proc(201, 200, 'zsh', 'zsh', `${project}/sub`, 2)],
    [202, proc(202, 201, 'node', codexCmd, `${project}/sub`, 3)],
  ]);
  const result = discoverProjectSessions({ snapshot, catalog, panes: [], projectPath: project, platform: 'linux' });
  assert.equal(result.counts.external, 2);
  const hints = result.sessions.map((session) => session.terminalHint).sort();
  assert.deepEqual(hints, ['CLion 终端', 'VS Code 终端']);
});

test('returns empty results when there is no snapshot evidence in the project', () => {
  const result = discoverProjectSessions({
    snapshot: new Map([[500, proc(500, 1, 'node.exe', 'node C:\\x\\node_modules\\@openai\\codex\\bin\\codex.js', 'C:\\elsewhere')]]),
    catalog,
    panes: [],
    projectPath: 'D:\\work\\proj',
    platform: 'win32',
  });
  assert.deepEqual(result.sessions, []);
  assert.deepEqual(result.counts, { pane: 0, external: 0 });
});
