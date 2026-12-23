import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readProjectFile, writeProjectFile, searchProjectFiles, filterRgOutput } from '../src/project-files.js';
import { applyFileHunk, getProjectFileDiff } from '../src/git-changes.js';
import { parseNetstatOutput } from '../src/ports.js';
import { readProjectScripts, resolveProjectScript } from '../src/project-scripts.js';
import { findExecutable } from '../src/catalog.js';
import { isOmpEntryPath } from '../src/agentsplit-state-extension.js';

function makeTempDir(prefix = 'agentsplit-fixes-c-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('readProjectFile marks non-UTF-8 text as read-only and saving it is refused', async () => {
  const root = makeTempDir();
  try {
    // "中文" in GBK: valid bytes for the old 0x00/0xFF binary sniff, invalid UTF-8.
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
    fs.writeFileSync(path.join(root, 'gbk.txt'), gbk);
    const info = await readProjectFile(root, 'gbk.txt');
    assert.equal(info.binary, false);
    assert.equal(info.encoding, 'unknown');
    assert.equal(info.editable, false);
    assert.equal(info.hash, null);
    await assert.rejects(
      writeProjectFile(root, 'gbk.txt', 'x', { force: true }),
      (err) => err.status === 400 && err.code === 'UNSUPPORTED_ENCODING',
    );
    assert.deepEqual(fs.readFileSync(path.join(root, 'gbk.txt')), gbk);

    fs.writeFileSync(path.join(root, 'utf8.txt'), '中文\n');
    const utf8 = await readProjectFile(root, 'utf8.txt');
    assert.equal(utf8.encoding, 'utf-8');
    assert.equal(utf8.editable, true);
    assert.ok(utf8.hash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('binary detection scans past the first 8 KB for NUL bytes', async () => {
  const root = makeTempDir();
  try {
    const buf = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00, 0x01, 0x02])]);
    fs.writeFileSync(path.join(root, 'mixed.dat'), buf);
    const info = await readProjectFile(root, 'mixed.dat');
    assert.equal(info.binary, true);
    assert.equal(info.editable, false);
    await assert.rejects(
      writeProjectFile(root, 'mixed.dat', 'text', { force: true }),
      (err) => err.code === 'BINARY_FILE',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a truncated preview cut inside a UTF-8 sequence is still reported as UTF-8', async () => {
  const root = makeTempDir();
  try {
    fs.writeFileSync(path.join(root, 'big.txt'), '中'.repeat(1000));
    const info = await readProjectFile(root, 'big.txt', { maxBytes: 1000 });
    assert.equal(info.truncated, true);
    assert.equal(info.encoding, 'utf-8');
    assert.equal(info.editable, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saving keeps an existing UTF-8 BOM', async () => {
  const root = makeTempDir();
  try {
    const file = path.join(root, 'bom.txt');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('old\n')]));
    const info = await readProjectFile(root, 'bom.txt');
    assert.equal(info.encoding, 'utf-8-bom');
    await writeProjectFile(root, 'bom.txt', 'new\n', { expectedHash: info.hash });
    const bytes = fs.readFileSync(file);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(bytes.subarray(3).toString('utf8'), 'new\n');
    // Content that already carries a BOM must not get a second one.
    await writeProjectFile(root, 'bom.txt', '\ufeffagain\n', { force: true });
    const again = fs.readFileSync(file);
    assert.deepEqual([...again.subarray(0, 4)], [0xef, 0xbb, 0xbf, 0x61]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saving preserves POSIX permission bits', { skip: process.platform === 'win32' }, async () => {
  const root = makeTempDir();
  try {
    const file = path.join(root, 'build.sh');
    fs.writeFileSync(file, '#!/bin/sh\necho old\n');
    fs.chmodSync(file, 0o755);
    await writeProjectFile(root, 'build.sh', '#!/bin/sh\necho new\n', { force: true });
    assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('applyFileHunk stages a single hunk of a CRLF file in a real repository', { skip: !gitAvailable() }, async () => {
  const root = makeTempDir();
  const repo = path.join(root, 'repo');
  try {
    fs.mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    fs.writeFileSync(path.join(repo, 'a.txt'), `${lines.join('\r\n')}\r\n`);
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
    lines[1] = 'changed2';
    lines[18] = 'changed19';
    fs.writeFileSync(path.join(repo, 'a.txt'), `${lines.join('\r\n')}\r\n`);

    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const preview = await getProjectFileDiff(repo, 'a.txt', { env });
    await applyFileHunk(repo, 'a.txt', 1, { env, expectedDiffHash: preview.diffHash });
    const staged = git(repo, ['diff', '--cached', '--', 'a.txt']);
    assert.match(staged, /\+changed19\r/);
    assert.doesNotMatch(staged, /changed2/);

    const stagedPreview = await getProjectFileDiff(repo, 'a.txt', { env, staged: true });
    await applyFileHunk(repo, 'a.txt', 0, { reverse: true, env, expectedDiffHash: stagedPreview.diffHash });
    assert.equal(git(repo, ['diff', '--cached', '--', 'a.txt']), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('filterRgOutput applies include globs and regex queries to rg results', () => {
  const names = ['src/a.js', 'src/b.ts', 'docs/readme.md'].join('\0');
  const result = filterRgOutput(names, '', {
    query: '^src/',
    caseSensitive: false,
    regex: true,
    maxResults: 10,
    include: ['*.js'],
    exclude: [],
    types: [],
  });
  assert.deepEqual(result.results.map((item) => item.path), ['src/a.js']);
});

test('searchProjectFiles survives a catastrophic regex without blocking the event loop', async () => {
  const root = makeTempDir();
  try {
    fs.writeFileSync(path.join(root, `${'a'.repeat(34)}!.txt`), 'x');
    let last = Date.now();
    let maxGap = 0;
    const interval = setInterval(() => {
      const now = Date.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 10);
    let outcome;
    try {
      outcome = await searchProjectFiles(root, '(a+)+$', { regex: true, searchTimeoutMs: 400 }).catch((err) => err);
    } finally {
      clearInterval(interval);
    }
    assert.equal(outcome?.code, 'SEARCH_TIMEOUT');
    assert.ok(maxGap < 300, `event loop stalled for ${maxGap}ms`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('netstat parsing ignores the localized state column', () => {
  const stdout = [
    '  Proto  Lokale Adresse         Remoteadresse          Status           PID',
    '  TCP    0.0.0.0:4310           0.0.0.0:0              ABHÖREN          1234',
    '  TCP    [::]:5173              [::]:0                 ABHÖREN          5678',
    '  TCP    127.0.0.1:50000        127.0.0.1:4310         HERGESTELLT      1234',
  ].join('\r\n');
  const entries = parseNetstatOutput(stdout);
  assert.deepEqual(
    entries.map((item) => [item.port, item.pid]),
    [
      [4310, 1234],
      [5173, 5678],
    ],
  );
});

test('project scripts starting with "-" are rejected', async () => {
  const root = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { '--inspect': 'node evil.js', build: 'node build.js' } }),
    );
    const listed = await readProjectScripts(root);
    const names = (listed.scripts || listed).map((item) => item.name);
    assert.ok(names.includes('build'));
    assert.ok(!names.includes('--inspect'));
    await assert.rejects(resolveProjectScript(root, '--inspect'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findExecutable never resolves a Windows .ps1 shim', () => {
  const dir = 'C:\\bin';
  const files = new Set(['C:\\bin\\tool.ps1']);
  const fakeFs = {
    statSync: (file) => {
      if (!files.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    existsSync: (file) => files.has(file),
  };
  const found = findExecutable('tool', {
    env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' },
    platform: 'win32',
    fs: fakeFs,
    path: path.win32,
  });
  assert.equal(found, null);
});

test('isOmpEntryPath matches executable names, not substrings', () => {
  assert.equal(isOmpEntryPath('/usr/local/bin/omp'), true);
  assert.equal(isOmpEntryPath('C:\\Users\\u\\AppData\\Roaming\\npm\\omp.cmd'), true);
  assert.equal(isOmpEntryPath('/usr/lib/node_modules/@oh-my-pi/cli/dist/index.js'), true);
  assert.equal(isOmpEntryPath('/home/thompson/prompt/component.js'), false);
  assert.equal(isOmpEntryPath('prompt'), false);
});
