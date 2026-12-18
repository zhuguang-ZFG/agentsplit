import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverShellProfiles, findShellProfile, publicShellProfile } from '../src/shell-profiles.js';
import { buildSpawnSpec } from '../src/shell.js';
import { PaneManager } from '../src/pane-manager.js';

function fakeSampler() {
  return {
    onSnapshot: null,
    enabled: false,
    snapshot: new Map(),
    updatedAt: 0,
    intervalMs: 1000,
    start() {},
    stop() {},
    async refreshNow() {},
  };
}

test('discoverShellProfiles lists Windows profiles and dedupes the default shell', () => {
  const found = new Map([
    ['pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'],
    ['powershell.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
    ['cmd.exe', 'C:\\Windows\\System32\\cmd.exe'],
    ['git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe'],
    ['wsl.exe', 'C:\\Windows\\System32\\wsl.exe'],
  ]);
  const existing = new Set(['C:\\Program Files\\Git\\bin\\bash.exe']);
  const profiles = discoverShellProfiles({
    shell: {
      executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      label: 'PowerShell 7',
      kind: 'powershell',
      basename: 'pwsh',
    },
    env: { ProgramFiles: 'C:\\Program Files' },
    platform: 'win32',
    find: (name) => found.get(name) || '',
    exists: (file) => existing.has(file),
  });
  assert.deepEqual(
    profiles.map((profile) => [profile.id, profile.kind]),
    [
      ['default', 'powershell'],
      ['windows-powershell', 'powershell'],
      ['cmd', 'cmd'],
      ['git-bash', 'posix'],
      ['wsl', 'wsl'],
    ],
  );
  assert.equal(profiles[0].isDefault, true);
  assert.equal(findShellProfile(profiles, 'git-bash').executable, 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.equal(findShellProfile(profiles, 'missing'), null);
  assert.deepEqual(publicShellProfile(profiles[3]), {
    id: 'git-bash',
    label: 'Git Bash',
    kind: 'posix',
    command: 'bash.exe',
    available: true,
    isDefault: false,
  });
});

test('discoverShellProfiles lists POSIX shells and respects AGENTSPLIT_GIT_BASH', () => {
  const linux = discoverShellProfiles({
    shell: { executable: '/bin/bash', label: 'Bash', kind: 'posix', basename: 'bash' },
    env: {},
    platform: 'linux',
    find: (name) => ({ zsh: '/usr/bin/zsh', fish: '/usr/bin/fish' })[name] || '',
    exists: () => false,
  });
  assert.deepEqual(
    linux.map((profile) => profile.id),
    ['default', 'zsh', 'fish'],
  );

  const override = 'D:\\Tools\\Git\\bin\\bash.exe';
  const win = discoverShellProfiles({
    shell: { executable: 'C:\\Windows\\System32\\cmd.exe', label: 'CMD', kind: 'cmd', basename: 'cmd' },
    env: { AGENTSPLIT_GIT_BASH: override },
    platform: 'win32',
    find: () => '',
    exists: (file) => file === override,
  });
  assert.equal(findShellProfile(win, 'git-bash')?.executable, override);
});

test('buildSpawnSpec supports PowerShell integration loading and WSL', () => {
  const powershell = { executable: 'pwsh.exe', label: 'PowerShell 7', kind: 'powershell' };
  const integrated = buildSpawnSpec(powershell, null, {
    env: { AGENTSPLIT_SHELL_NO_PROFILE: '1' },
    shellIntegration: { scriptPath: "C:\\Users\\O'Brien\\shell.ps1" },
  });
  assert.deepEqual(integrated.args, [
    '-NoLogo',
    '-NoProfile',
    '-NoExit',
    '-Command',
    ". 'C:\\Users\\O''Brien\\shell.ps1'",
  ]);
  assert.deepEqual(buildSpawnSpec(powershell, 'claude', { env: {} }).args, [
    '-NoLogo',
    '-NoProfile',
    '-NoExit',
    '-Command',
    'claude',
  ]);

  const wsl = { executable: 'wsl.exe', label: 'WSL', kind: 'wsl' };
  assert.deepEqual(buildSpawnSpec(wsl, null, { env: {} }).args, []);
  assert.deepEqual(buildSpawnSpec(wsl, 'npm test', { env: {} }).args, [
    '--',
    'bash',
    '-lc',
    'npm test; exec bash -l',
  ]);
});

test('PaneManager resolves and validates configured shell profiles', () => {
  const manager = new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processSampler: fakeSampler(),
    herdrBridge: false,
    shell: { executable: 'C:\\Windows\\System32\\cmd.exe', label: 'CMD', kind: 'cmd', basename: 'cmd' },
    env: {},
    platform: 'win32',
    shellProfiles: [
      { id: 'default', label: 'CMD', kind: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe', basename: 'cmd.exe', isDefault: true },
      { id: 'wsl', label: 'WSL', kind: 'wsl', executable: 'C:\\Windows\\System32\\wsl.exe', basename: 'wsl.exe' },
    ],
  });
  try {
    assert.equal(manager.resolveShellProfile('').id, 'default');
    assert.equal(manager.resolveShellProfile('wsl').kind, 'wsl');
    assert.throws(
      () => manager.resolveShellProfile('unknown'),
      (err) => err.status === 400 && err.code === 'UNKNOWN_SHELL_PROFILE',
    );
    assert.deepEqual(
      manager.listShellProfiles().map((profile) => profile.id),
      ['default', 'wsl'],
    );
    const pane = manager._newPaneRecord({
      id: 'p9',
      title: 'WSL',
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
      shellProfile: manager.resolveShellProfile('wsl'),
    });
    const meta = manager._buildMeta(pane);
    assert.equal(meta.shellProfileId, 'wsl');
    assert.equal(meta.shell.label, 'WSL');
    assert.equal(meta.shell.kind, 'wsl');
    assert.deepEqual(manager._spawnSpecForPane(pane, null, null).args, []);
  } finally {
    manager.close();
  }

  const integratedManager = new PaneManager({
    runtime: { catalog: { byId: new Map(), index: [] } },
    processSampler: fakeSampler(),
    herdrBridge: false,
    shell: { executable: 'pwsh.exe', label: 'PowerShell 7', kind: 'powershell', basename: 'pwsh.exe' },
    env: { AGENTSPLIT_SHELL_NO_PROFILE: '1' },
    platform: 'win32',
    shellAutoIntegration: true,
    shellProfiles: [
      { id: 'default', label: 'PowerShell 7', kind: 'powershell', executable: 'pwsh.exe', basename: 'pwsh.exe', isDefault: true },
    ],
  });
  try {
    integratedManager.shellIntegrationFiles = ['C:\\Users\\me\\.agentsplit\\shell-integration\\agentsplit-powershell.ps1'];
    const pane = integratedManager._newPaneRecord({
      id: 'p10',
      title: 'PowerShell',
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      requestedAdapterId: 'shell',
      shellProfile: integratedManager.resolveShellProfile('default'),
    });
    assert.deepEqual(integratedManager._spawnSpecForPane(pane, null, null).args, [
      '-NoLogo',
      '-NoProfile',
      '-NoExit',
      '-Command',
      ". 'C:\\Users\\me\\.agentsplit\\shell-integration\\agentsplit-powershell.ps1'",
    ]);
    assert.deepEqual(integratedManager._spawnSpecForPane(pane, null, 'npm test').args, [
      '-NoLogo',
      '-NoProfile',
      '-NoExit',
      '-Command',
      'npm test',
    ]);
    integratedManager.shellAutoIntegration = false;
    assert.deepEqual(integratedManager._spawnSpecForPane(pane, null, null).args, ['-NoLogo', '-NoProfile']);
  } finally {
    integratedManager.close();
  }
});
