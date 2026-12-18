import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureShellIntegrationScripts } from '../src/shell-integration.js';

test('ensureShellIntegrationScripts writes PowerShell and POSIX OSC 133 snippets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-integration-'));
  try {
    const result = ensureShellIntegrationScripts(root);
    assert.equal(result.files.length, 2);
    const psFile = path.join(root, 'shell-integration', 'agentsplit-powershell.ps1');
    const posixFile = path.join(root, 'shell-integration', 'agentsplit-posix.sh');
    const ps = fs.readFileSync(psFile, 'utf8');
    const posix = fs.readFileSync(posixFile, 'utf8');
    assert.match(ps, /\]133;A/);
    assert.match(ps, /\]133;D;/);
    assert.match(ps, /Set-PSReadLineKeyHandler/);
    assert.match(posix, /printf '\\033\]133;%s\\007'/);
    assert.match(posix, /__agentsplit_osc133 "D;\$code"/);
    assert.match(posix, /__agentsplit_osc133 C/);
    assert.match(posix, /PROMPT_COMMAND/);
    assert.match(posix, /add-zsh-hook/);
    assert.match(posix, /B\\007/);
    assert.match(posix, /PS1="\$\{PS1\}"\$/);
    const again = ensureShellIntegrationScripts(root);
    assert.deepEqual(again.files, result.files);
    assert.equal(fs.readFileSync(psFile, 'utf8'), ps);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
