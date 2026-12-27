import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openFileLocation, revealFileLocation, isLaunchableFile, isWindowsNetworkPath } from '../src/open-file.js';
import { parseFileUri, parseTerminalLinkUri, osc8LinkNeedsConfirm } from '../public/src/terminal-input.js';
import { readSnippets, upsertSnippet } from '../src/snippets.js';
import { saveTemplate, listTemplates } from '../src/templates.js';
import { saveProjectWorkspace, readProjectWorkspaces, deleteProjectWorkspace } from '../src/project-workspaces.js';
import { saveClipboardImage, clipboardImageDir } from '../src/clipboard-image.js';
import { getPullRequestDetails, listGithubNotifications } from '../src/github.js';
import { installProcessErrorGuards, isRecoverableProcessError } from '../src/server.js';
import { resolveCliToken, writeBrowserTrampoline, browserOpenCommand, writeWebSession } from '../bin/agentsplit.js';

function tempDir(prefix = 'agentsplit-fixb-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeChild({ fail = false } = {}) {
  const child = new EventEmitter();
  child.unref = () => {};
  setImmediate(() => {
    if (fail) child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
    else child.emit('spawn');
  });
  return child;
}

// ---------------------------------------------------------------- CLI token

test('CLI always generates a token unless explicitly disabled', () => {
  const gen = () => 'generated';
  assert.equal(resolveCliToken({ open: false }, {}, gen), 'generated');
  assert.equal(resolveCliToken({ open: true }, {}, gen), 'generated');
  assert.equal(resolveCliToken({ open: false }, { AGENTSPLIT_NO_OPEN: '1' }, gen), 'generated');
  assert.equal(resolveCliToken({ noToken: true }, {}, gen), '');
  assert.equal(resolveCliToken({}, { AGENTSPLIT_NO_TOKEN: '1' }, gen), '');
  assert.equal(resolveCliToken({ token: 'abc' }, {}, gen), 'abc');
  assert.equal(resolveCliToken({}, { AGENTSPLIT_TOKEN: 'env' }, gen), 'env');
});

test('browser trampoline keeps the token out of argv and is private', () => {
  const root = tempDir();
  try {
    const url = 'http://127.0.0.1:4310/#token=secret"<x>';
    const { dir, file } = writeBrowserTrampoline(url, { tmpDir: root });
    const html = fs.readFileSync(file, 'utf8');
    assert.match(html, /location\.replace\(/);
    assert.ok(!html.includes('<x>'), 'url must be escaped in HTML');
    const { args } = browserOpenCommand(file, 'linux');
    assert.equal(args.some((arg) => arg.includes('secret')), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    const sessionFile = path.join(root, 'web-session.json');
    writeWebSession(sessionFile, { pid: 1, url });
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).url, url);
    if (process.platform !== 'win32') assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- process guards

test('process error guards survive stray errors and shut down after repeated fatal errors', () => {
  const target = new EventEmitter();
  const logs = [];
  const logger = { warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) };
  let fatal = 0;
  let clock = 0;
  const dispose = installProcessErrorGuards({ logger, target, maxFatal: 3, windowMs: 1000, now: () => clock, onFatal: () => fatal++ });
  target.emit('uncaughtException', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  target.emit('unhandledRejection', new Error('nope'));
  assert.equal(fatal, 0);
  assert.equal(isRecoverableProcessError({ code: 'EPIPE' }), true);
  assert.equal(isRecoverableProcessError(new TypeError('x')), false);
  target.emit('uncaughtException', new TypeError('a'));
  clock = 2000;
  target.emit('uncaughtException', new TypeError('b'));
  target.emit('uncaughtException', new TypeError('c'));
  assert.equal(fatal, 0, 'errors outside the window do not accumulate');
  target.emit('uncaughtException', new TypeError('d'));
  assert.equal(fatal, 1);
  target.emit('uncaughtException', new TypeError('e'));
  assert.equal(fatal, 1, 'onFatal fires once');
  assert.ok(logs.some(([level, m]) => level === 'warn' && /EPIPE/.test(m)));
  assert.ok(logs.some(([level, m]) => level === 'error' && /unhandledRejection/.test(m)));
  dispose();
  assert.equal(target.listenerCount('uncaughtException'), 0);
});
// ---------------------------------------------------------------- file links

test('file:// links with remote hosts never become UNC paths', () => {
  assert.equal(parseFileUri('file://attacker.example/s/a.exe'), null);
  assert.equal(parseFileUri('file:////attacker/s/a.txt'), null);
  assert.equal(parseTerminalLinkUri('file://evil/share/x'), null);
  assert.deepEqual(parseFileUri('file://localhost/home/me/a.js'), { path: '/home/me/a.js', line: null, column: null });
  assert.equal(parseFileUri('file:///C:/a.ts').path, 'C:/a.ts');
});

test('OSC 8 links whose label differs from the URL need confirmation', () => {
  assert.equal(osc8LinkNeedsConfirm('https://example.com/docs', 'https://example.com/docs'), false);
  assert.equal(osc8LinkNeedsConfirm('example.com/docs/', 'https://example.com/docs'), false);
  assert.equal(osc8LinkNeedsConfirm('README.md', 'https://evil.example/x'), true);
  assert.equal(osc8LinkNeedsConfirm('', 'https://evil.example/x'), true);
  assert.equal(osc8LinkNeedsConfirm('https://good.example', 'https://evil.example'), true);
});

test('openFileLocation and revealFileLocation refuse UNC paths on Windows before touching them', async () => {
  let spawned = 0;
  const spawn = () => {
    spawned += 1;
    return fakeChild();
  };
  for (const p of ['\\\\attacker\\share\\a.txt', '//attacker/share/a.txt', '\\\\?\\UNC\\attacker\\s\\a', '\\\\.\\pipe\\x']) {
    assert.equal(isWindowsNetworkPath(p), true);
    await assert.rejects(
      openFileLocation({ path: p }, { env: {}, platform: 'win32', spawn }),
      (err) => err.status === 403 && err.code === 'NETWORK_PATH_REFUSED',
    );
    await assert.rejects(
      revealFileLocation({ path: p }, { platform: 'win32', spawn }),
      (err) => err.status === 403 && err.code === 'NETWORK_PATH_REFUSED',
    );
  }
  assert.equal(spawned, 0);
});

test('default opener refuses executable file types', async () => {
  assert.equal(isLaunchableFile('C:/x/setup.BAT', { platform: 'win32', env: {} }), true);
  assert.equal(isLaunchableFile('C:/x/a.lnk', { platform: 'win32', env: { PATHEXT: '.EXE' } }), true);
  assert.equal(isLaunchableFile('C:/x/a.py', { platform: 'win32', env: { PATHEXT: '.EXE;.PY' } }), true);
  assert.equal(isLaunchableFile('C:/x/a.md', { platform: 'win32', env: {} }), false);
  assert.equal(isLaunchableFile('/x/Thing.app', { platform: 'darwin' }), true);
  assert.equal(isLaunchableFile('/x/run.command', { platform: 'darwin' }), true);
  assert.equal(isLaunchableFile('/x/notes.txt', { platform: 'darwin', mode: 0o644 }), false);
  assert.equal(isLaunchableFile('/x/script', { platform: 'linux', mode: 0o755 }), true);
  assert.equal(isLaunchableFile('/x/app.desktop', { platform: 'linux', mode: 0o644 }), true);

  const root = tempDir();
  const bat = path.join(root, 'setup.bat');
  const md = path.join(root, 'readme.md');
  fs.writeFileSync(bat, '@echo off');
  fs.writeFileSync(md, '# hi');
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return fakeChild();
  };
  const env = { PATH: '', LOCALAPPDATA: path.join(root, 'none') };
  try {
    await assert.rejects(
      openFileLocation({ path: bat }, { env, platform: 'win32', spawn }),
      (err) => err.status === 403 && err.code === 'EXECUTABLE_REFUSED',
    );
    assert.equal(calls.length, 0);
    const ok = await openFileLocation({ path: md }, { env, platform: 'win32', spawn });
    assert.equal(ok.opener, 'default');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('openFileLocation falls back when the editor fails to spawn asynchronously', async () => {
  const root = tempDir();
  const file = path.join(root, 'a.md');
  const editor = path.join(root, 'editor');
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(editor, '');
  const calls = [];
  const spawn = (command) => {
    calls.push(command);
    return fakeChild({ fail: command === editor });
  };
  try {
    const result = await openFileLocation({ path: file }, { env: { AGENTSPLIT_EDITOR: editor, PATH: '' }, platform: 'linux', spawn });
    assert.equal(result.opener, 'default');
    assert.deepEqual(calls, [editor, 'xdg-open']);
    const failAll = () => fakeChild({ fail: true });
    await assert.rejects(
      openFileLocation({ path: file }, { env: { PATH: '' }, platform: 'linux', spawn: failAll }),
      (err) => err.code === 'OPEN_FAILED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- unreadable stores are never overwritten

test('snippet and workspace writes refuse to overwrite a corrupt store', async () => {
  const dir = tempDir();
  try {
    const snippetsFile = path.join(dir, 'snippets.json');
    fs.writeFileSync(snippetsFile, '{ not json');
    assert.deepEqual(await readSnippets(snippetsFile), []);
    await assert.rejects(upsertSnippet(snippetsFile, { name: 'x', command: 'echo x' }), (err) => err.code === 'SNIPPETS_CORRUPT');
    assert.equal(fs.readFileSync(snippetsFile, 'utf8'), '{ not json');

    const workspacesFile = path.join(dir, 'project-workspaces.json');
    fs.writeFileSync(workspacesFile, '{ not json');
    await assert.rejects(saveProjectWorkspace(workspacesFile, dir, {}), (err) => err.code === 'WORKSPACES_CORRUPT');
    assert.equal(fs.readFileSync(workspacesFile, 'utf8'), '{ not json');

    // A directory in place of the file gives EISDIR, standing in for EBUSY/EACCES.
    const lockedFile = path.join(dir, 'locked.json');
    fs.mkdirSync(lockedFile);
    await assert.rejects(upsertSnippet(lockedFile, { name: 'x', command: 'echo x' }), (err) => err.code === 'SNIPPETS_UNREADABLE');
    assert.deepEqual(await readProjectWorkspaces(lockedFile), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('valid JSON stores with malformed top-level fields are never overwritten', async () => {
  const dir = tempDir();
  try {
    const malformedSnippets = JSON.stringify({ version: 1, snippets: 'corrupt' });
    const snippetsFile = path.join(dir, 'snippets.json');
    fs.writeFileSync(snippetsFile, malformedSnippets);
    assert.deepEqual(await readSnippets(snippetsFile), []);
    await assert.rejects(readSnippets(snippetsFile, { strict: true }), (err) => err.code === 'SNIPPETS_CORRUPT');
    await assert.rejects(
      upsertSnippet(snippetsFile, { title: 'x', command: 'echo x' }),
      (err) => err.code === 'SNIPPETS_CORRUPT',
    );
    assert.equal(fs.readFileSync(snippetsFile, 'utf8'), malformedSnippets);

    const malformedTemplates = JSON.stringify({ version: 1, templates: {} });
    const templateFile = path.join(dir, 'templates.json');
    fs.writeFileSync(templateFile, malformedTemplates);
    assert.deepEqual(await listTemplates(templateFile), []);
    await assert.rejects(listTemplates(templateFile, { strict: true }), (err) => err.code === 'TEMPLATES_CORRUPT');
    await assert.rejects(
      saveTemplate(templateFile, { name: 't', layout: { type: 'leaf', adapterId: 'shell' } }),
      (err) => err.code === 'TEMPLATES_CORRUPT',
    );
    assert.equal(fs.readFileSync(templateFile, 'utf8'), malformedTemplates);

    const malformedWorkspaces = JSON.stringify({ version: 2, workspaces: [] });
    const workspacesFile = path.join(dir, 'project-workspaces.json');
    fs.writeFileSync(workspacesFile, malformedWorkspaces);
    assert.deepEqual(await readProjectWorkspaces(workspacesFile), {});
    await assert.rejects(
      readProjectWorkspaces(workspacesFile, { strict: true }),
      (err) => err.code === 'WORKSPACES_CORRUPT',
    );
    await assert.rejects(
      saveProjectWorkspace(workspacesFile, dir, {}),
      (err) => err.code === 'WORKSPACES_CORRUPT',
    );
    await assert.rejects(
      deleteProjectWorkspace(workspacesFile, dir),
      (err) => err.code === 'WORKSPACES_CORRUPT',
    );
    assert.equal(fs.readFileSync(workspacesFile, 'utf8'), malformedWorkspaces);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('templates with more panes than the current limit survive unrelated writes', async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'templates.json');
    const leaf = { type: 'leaf', adapterId: 'shell' };
    const build = (n) => (n === 1 ? { ...leaf } : { type: 'split', dir: 'row', a: { ...leaf }, b: build(n - 1) });
    const wide = build(8);
    await saveTemplate(file, { name: 'wide', layout: wide }, { maxPanes: 8, allowedAdapters: new Set(['shell']) });
    await saveTemplate(file, { name: 'single', layout: { ...leaf } }, { maxPanes: 6, allowedAdapters: new Set(['shell']) });
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')).templates.map((item) => item.name).sort();
    assert.deepEqual(stored, ['single', 'wide']);
    const visible = (await listTemplates(file, { maxPanes: 6, allowedAdapters: new Set(['shell']) })).map((item) => item.name);
    assert.ok(!visible.includes('wide'));

    fs.writeFileSync(file, '{ broken');
    await assert.rejects(
      saveTemplate(file, { name: 'again', layout: { ...leaf } }, { maxPanes: 6, allowedAdapters: new Set(['shell']) }),
      (err) => err.code === 'TEMPLATES_CORRUPT',
    );
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clipboard images go to a per-user private directory on POSIX', { skip: process.platform === 'win32' }, async () => {
  assert.match(clipboardImageDir({}, { platform: 'linux', uid: 1234 }), /agentsplit-paste-1234$/);
  const dir = tempDir();
  try {
    const target = path.join(dir, 'paste');
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const result = await saveClipboardImage(png.toString('base64'), { dir: target });
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
    assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('notifications report gh as unavailable when it is not installed', async () => {
  const run = async () => {
    throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  };
  const result = await listGithubNotifications({ env: {}, run });
  assert.equal(result.available, false);
  assert.equal(result.authenticated, false);
});

test('PR diff over the capture limit is shown truncated instead of failing', async () => {
  const root = tempDir();
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  const run = async (command, args) => {
    if (command === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ number: 1, title: 't' }), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'diff') {
      throw Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        stdout: 'x'.repeat(5000),
      });
    }
    if (args[0] === 'api') return { stdout: '[]', stderr: '' };
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  try {
    const result = await getPullRequestDetails(repoDir, 1, { env: {}, run, maxDiffBytes: 1024 });
    assert.equal(result.diffError, null);
    assert.equal(result.truncated, true);
    assert.equal(result.diff.length, 1024);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
