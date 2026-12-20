import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureShellIntegrationScripts,
  clinkScriptDirectory,
  detectClink,
  isClinkAutorunActive,
  syncClinkUserScript,
} from '../src/shell-integration.js';
import { buildSpawnSpec } from '../src/shell.js';

test('buildSpawnSpec keeps a fallback shell after comments, pipes and continuations', () => {
  const bash = { kind: 'posix', basename: 'bash', executable: '/bin/bash' };
  const commandLine = (launch) => buildSpawnSpec(bash, launch, { env: {} }).args[2];
  assert.equal(commandLine('npm test'), "npm test; exec '/bin/bash' -l");
  assert.equal(
    commandLine('echo hi # comment with "quotes"'),
    'echo hi # comment with "quotes"\nexec \'/bin/bash\' -l',
  );
  assert.equal(commandLine("echo hi # don't"), "echo hi # don't\nexec '/bin/bash' -l");
  assert.equal(commandLine('echo hi |'), "echo hi |\nexec '/bin/bash' -l");
  assert.equal(commandLine('echo hi \\'), "echo hi \\\n\nexec '/bin/bash' -l");
  assert.equal(commandLine('echo "# not a comment"'), 'echo "# not a comment"; exec \'/bin/bash\' -l');
  assert.equal(commandLine('npm test\n'), "npm test; exec '/bin/bash' -l");
});

test('ensureShellIntegrationScripts writes PowerShell and POSIX OSC 133 snippets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-shell-integration-'));
  try {
    const result = ensureShellIntegrationScripts(root);
    assert.equal(result.files.length, 3);
    const psFile = path.join(root, 'shell-integration', 'agentsplit-powershell.ps1');
    const posixFile = path.join(root, 'shell-integration', 'agentsplit-posix.sh');
    const ps = fs.readFileSync(psFile, 'utf8');
    const posix = fs.readFileSync(posixFile, 'utf8');
    assert.match(ps, /\]133;A/);
    assert.match(ps, /\]133;D;/);
    assert.match(ps, /Set-PSReadLineKeyHandler/);
    assert.match(ps, /PSConsoleHostReadLine/);
    assert.match(ps, /__AgentSplitOsc133Active = \$true/);
    assert.match(posix, /printf '\\033\]133;%s\\007'/);
    assert.match(posix, /__agentsplit_osc133 "D;\$code"/);
    assert.match(posix, /__agentsplit_osc133 C/);
    assert.match(posix, /PROMPT_COMMAND/);
    assert.match(posix, /add-zsh-hook/);
    assert.match(posix, /B\\007/);
    assert.match(posix, /PS1="\$\{PS1\}"\$/);
    assert.match(fs.readFileSync(result.fishScript, 'utf8'), /fish_preexec/);
    assert.match(fs.readFileSync(result.fishScript, 'utf8'), /fish_postexec/);
    assert.match(fs.readFileSync(result.fishScript, 'utf8'), /133;A/);
    const again = ensureShellIntegrationScripts(root);
    assert.deepEqual(again.files, result.files);
    assert.equal(fs.readFileSync(psFile, 'utf8'), ps);
    const profile = path.join(root, 'clink-profile');
    fs.mkdirSync(profile);
    const env = { AGENTSPLIT_FORCE_CLINK: '1', CLINK_PROFILE: profile };
    assert.equal(clinkScriptDirectory(env), profile);
    const userScript = path.join(profile, 'user.lua'); fs.writeFileSync(userScript, 'user');
    const managed = syncClinkUserScript({ enabled: true, env });
    assert.ok(fs.existsSync(managed));
    assert.equal(fs.readFileSync(userScript, 'utf8'), 'user');
    assert.equal(syncClinkUserScript({ enabled: false, env }), '');
    assert.equal(fs.existsSync(managed), false);
    const clink = path.join(root, 'clink.bat'); fs.writeFileSync(clink, '');
    assert.equal(detectClink({ env: { AGENTSPLIT_CLINK: clink }, platform: 'win32' }), clink);
    assert.equal(
      isClinkAutorunActive(clink, { platform: 'win32', run: () => 'native : "clink.bat" inject --autorun' }),
      true,
    );
    assert.equal(
      isClinkAutorunActive(clink, { platform: 'win32', run: () => 'native : <unset>' }),
      false,
    );
    assert.deepEqual(buildSpawnSpec({ kind: 'posix', basename: 'fish', executable: 'fish' }, null, { shellIntegration: { kind: 'fish', scriptPath: "C:\\tmp\\fish init.fish" } }).args,
      ['-l', '-C', "source 'C:/tmp/fish init.fish'"]);
    const clinkSpec = buildSpawnSpec({ kind: 'cmd', executable: 'cmd.exe' }, null, { shellIntegration: { clinkLauncher: clink } });
    assert.deepEqual(clinkSpec.args, ['/K', 'call %AGENTSPLIT_CLINK_LAUNCHER% inject']);
    assert.equal(clinkSpec.env.AGENTSPLIT_CLINK_LAUNCHER, `"${clink}"`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
