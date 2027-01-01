import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureShellIntegrationScripts } from '../src/shell-integration.js';

function executable(candidates) {
  return candidates.find((candidate) => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || '';
}

test('PowerShell preserves the original prompt and reports failure then success', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-runtime-'));
  try {
    const info = ensureShellIntegrationScripts(root);
    const script = info.files.find((f) => f.endsWith('agentsplit-powershell.ps1'));
    const commands = [
      "function global:prompt { 'qa> ' }",
      '. $env:AGENTSPLIT_OSC133_SCRIPT',
      '$global:__AgentSplitOsc133Active = $true',
      "& $env:ComSpec /d /c 'exit 7'",
      'prompt',
      '$global:__AgentSplitOsc133Active = $true',
      'Write-Output ok',
      'prompt',
    ];
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', commands.join('; ')], {
      env: { ...process.env, AGENTSPLIT_OSC133_SCRIPT: script }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.match(/\x1b\]133;D;\d+\x07/g), ['\x1b]133;D;7\x07', '\x1b]133;D;0\x07']);
    assert.equal(result.stdout.split('\x1b]133;A\x07qa> \x1b]133;B\x07').length - 1, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('bash emits OSC 133 marks from the generated script', (t) => {
  const bash = executable(process.platform === 'win32'
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')]
    : ['/bin/bash', '/usr/bin/bash']);
  if (!bash) return t.skip('bash executable unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-runtime-'));
  try {
    const info = ensureShellIntegrationScripts(root);
    const result = spawnSync(bash, ['--noprofile', '--norc', '-c', `. '${info.files.find((f) => /agentsplit-posix/.test(f)).replace(/'/g, "'\\''")}' ; __agentsplit_osc133 C`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('\x1b]133;C\x07'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('zsh and fish generated scripts execute when binaries are available', (t) => {
  const zsh = executable(process.platform === 'win32' ? [] : ['/bin/zsh', '/usr/bin/zsh']);
  const fish = executable(process.platform === 'win32' ? [] : ['/usr/bin/fish', '/bin/fish']);
  if (!zsh && !fish) return t.skip('zsh and fish executables unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-runtime-'));
  try {
    const info = ensureShellIntegrationScripts(root);
    if (zsh) {
      const script = info.files.find((f) => /agentsplit-posix/.test(f));
      const result = spawnSync(zsh, ['-f', '-c', `source '${script.replace(/'/g, "'\\''")}'; __agentsplit_osc133 C`], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes('\x1b]133;C\x07'));
    }
    if (fish) {
      const result = spawnSync(
        fish,
        ['-c', `source '${info.fishScript.replace(/'/g, "'\\''")}'; functions -q __agentsplit_preexec; and functions -q __agentsplit_postexec; and functions -q fish_prompt`],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
