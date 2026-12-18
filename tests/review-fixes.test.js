import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureShellIntegrationScripts } from '../src/shell-integration.js';
import { buildSpawnSpec } from '../src/shell.js';
import { isPathInsideProject } from '../src/sessions.js';
import { describeOmpAsync } from '../src/omp-pi.js';

test('shell integration materializes Bash/Zsh bootstraps and Clink script', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-auto-'));
  try {
    const result = ensureShellIntegrationScripts(root);
    assert.equal(result.files.length, 2);
    assert.ok(fs.existsSync(result.bashBootstrap));
    assert.ok(fs.existsSync(path.join(result.zshDir, '.zshenv')));
    assert.ok(fs.existsSync(path.join(result.zshDir, '.zprofile')));
    assert.ok(fs.existsSync(path.join(result.zshDir, '.zshrc')));
    assert.ok(fs.existsSync(result.clinkScript));
    const bash = fs.readFileSync(result.bashBootstrap, 'utf8');
    assert.match(bash, /\.bash_profile/);
    assert.match(bash, /AGENTSPLIT_OSC133_SCRIPT/);
    const zshrc = fs.readFileSync(path.join(result.zshDir, '.zshrc'), 'utf8');
    assert.match(zshrc, /AGENTSPLIT_ZDOTDIR_BASE/);
    assert.match(zshrc, /AGENTSPLIT_OSC133_SCRIPT/);
    const clink = fs.readFileSync(result.clinkScript, 'utf8');
    assert.match(clink, /clink\.promptfilter/);
    assert.match(clink, /\]133;/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildSpawnSpec injects Bash rcfile and Zsh ZDOTDIR without editing profiles', () => {
  const bash = buildSpawnSpec(
    { executable: '/bin/bash', kind: 'posix', basename: 'bash' },
    null,
    {
      env: { HOME: '/home/me' },
      shellIntegration: { kind: 'bash', scriptPath: '/cfg/posix.sh', bootstrapPath: '/cfg/bash-rc.sh' },
    },
  );
  assert.deepEqual(bash.args, ['--rcfile', '/cfg/bash-rc.sh', '-i']);
  assert.equal(bash.env.AGENTSPLIT_OSC133_SCRIPT, '/cfg/posix.sh');

  const zsh = buildSpawnSpec(
    { executable: '/bin/zsh', kind: 'posix', basename: 'zsh' },
    null,
    {
      env: { HOME: '/home/me' },
      shellIntegration: { kind: 'zsh', scriptPath: '/cfg/posix.sh', zdotdir: '/cfg/zsh' },
    },
  );
  assert.deepEqual(zsh.args, ['-l']);
  assert.equal(zsh.env.ZDOTDIR, '/cfg/zsh');
  assert.equal(zsh.env.AGENTSPLIT_ZDOTDIR_BASE, '');
  assert.equal(zsh.env.AGENTSPLIT_OSC133_SCRIPT, '/cfg/posix.sh');

  const userZdot = buildSpawnSpec(
    { executable: '/bin/zsh', kind: 'posix', basename: 'zsh' },
    null,
    {
      env: { ZDOTDIR: '/my/zdot' },
      shellIntegration: { kind: 'zsh', scriptPath: '/cfg/posix.sh', zdotdir: '/cfg/zsh' },
    },
  );
  assert.equal(userZdot.env.AGENTSPLIT_ZDOTDIR_BASE, '/my/zdot');
});

test('isPathInsideProject treats dot-prefixed sibling names correctly', () => {
  assert.equal(isPathInsideProject('/work/project/..cache', '/work/project', { platform: 'linux' }), true);
  assert.equal(isPathInsideProject('/work/project/../other', '/work/project', { platform: 'linux' }), false);
  assert.equal(isPathInsideProject('/work/project2', '/work/project', { platform: 'linux' }), false);
  assert.equal(isPathInsideProject('C:\\work\\project\\..cache', 'C:\\work\\project', { platform: 'win32' }), true);
  assert.equal(isPathInsideProject('C:\\work\\project', 'c:\\WORK\\project', { platform: 'win32' }), true);
});

test('describeOmpAsync reports a non-installed status without spawning', async () => {
  const info = await describeOmpAsync(null, process.cwd(), {});
  assert.equal(info.installed, false);
  assert.equal(info.herdrExtension, false);
});
