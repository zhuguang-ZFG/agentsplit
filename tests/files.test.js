import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveClipboardImage, clipboardImageDir } from '../src/clipboard-image.js';
import { openFileLocation, revealFileLocation, resolveFileEditor } from '../src/open-file.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

test('saveClipboardImage writes PNG files from base64 and data URLs and cleans old files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-paste-test-'));
  try {
    const saved = await saveClipboardImage(PNG.toString('base64'), { dir, now: Date.UTC(2026, 0, 2, 3, 4, 5) });
    assert.equal(path.dirname(saved.path), dir);
    assert.match(path.basename(saved.path), /^paste-20260102030405.*\.png$/);
    assert.deepEqual(fs.readFileSync(saved.path), PNG);
    assert.equal(saved.bytes, PNG.length);

    const saved2 = await saveClipboardImage(`data:image/png;base64,${PNG.toString('base64')}`, { dir });
    assert.ok(fs.existsSync(saved2.path));

    const old = path.join(dir, 'paste-old.png');
    fs.writeFileSync(old, PNG);
    const oldTime = new Date(Date.UTC(2025, 0, 1));
    fs.utimesSync(old, oldTime, oldTime);
    await saveClipboardImage(PNG.toString('base64'), { dir, now: Date.UTC(2026, 0, 3) });
    assert.equal(fs.existsSync(old), false);

    assert.equal(clipboardImageDir({ AGENTSPLIT_PASTE_DIR: dir }), path.resolve(dir));
    const defaultDir = clipboardImageDir({});
    if (process.platform === 'win32') assert.match(defaultDir, /agentsplit-paste$/);
    else assert.match(defaultDir, new RegExp(`agentsplit-paste-${process.getuid()}$`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveClipboardImage rejects empty, non-base64, non-PNG and oversized inputs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-paste-test-'));
  try {
    await assert.rejects(
      saveClipboardImage('', { dir }),
      (err) => err.status === 400 && err.code === 'INVALID_IMAGE',
    );
    await assert.rejects(
      saveClipboardImage('@@@not-base64@@@', { dir }),
      (err) => err.status === 400 && err.code === 'INVALID_IMAGE',
    );
    await assert.rejects(
      saveClipboardImage('data:image/png,abc', { dir }),
      (err) => err.status === 400 && err.code === 'INVALID_IMAGE',
    );
    await assert.rejects(
      saveClipboardImage(Buffer.from('not a png').toString('base64'), { dir }),
      (err) => err.status === 400 && err.code === 'INVALID_IMAGE',
    );
    await assert.rejects(
      saveClipboardImage(PNG.toString('base64'), { dir, maxBytes: 4 }),
      (err) => err.status === 413 && err.code === 'IMAGE_TOO_LARGE',
    );
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openFileLocation launches a detected editor with --goto file:line:col', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-open-test-'));
  const file = path.join(root, 'app.js');
  fs.writeFileSync(file, 'x');
  const localAppData = path.join(root, 'local');
  const exe = path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  try {
    const detected = resolveFileEditor({ env: { LOCALAPPDATA: localAppData }, platform: 'win32' });
    assert.equal(detected.command, exe);
    assert.equal(detected.family, 'vscode');
    const result = await openFileLocation(
      { path: file, line: 12, column: 4 },
      { env: { LOCALAPPDATA: localAppData }, platform: 'win32', spawn },
    );
    assert.equal(result.ok, true);
    assert.equal(result.opener, 'editor');
    assert.equal(result.file, file);
    assert.equal(result.line, 12);
    assert.equal(result.column, 4);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, exe);
    assert.deepEqual(calls[0].args, ['--goto', `${file}:12:4`]);
    assert.equal(calls[0].options.detached, true);
    assert.equal(calls[0].options.env.LOCALAPPDATA, localAppData);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('openFileLocation opens CLion with --line/--column and detects VS Code Insiders', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-clion-test-'));
  const file = path.join(root, 'main.cpp');
  fs.writeFileSync(file, 'int main() {}');
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  try {
    const programFiles = path.join(root, 'pf');
    const clionExe = path.join(programFiles, 'JetBrains', 'CLion 2024.3', 'bin', 'clion64.exe');
    fs.mkdirSync(path.dirname(clionExe), { recursive: true });
    fs.writeFileSync(clionExe, '');
    const env = { ProgramFiles: programFiles, PATH: '' };
    const editor = resolveFileEditor({ env, platform: 'win32' });
    assert.equal(editor.command, clionExe);
    assert.equal(editor.family, 'jetbrains');
    const result = await openFileLocation({ path: file, line: 12, column: 4 }, { env, platform: 'win32', spawn });
    assert.equal(result.opener, 'editor');
    assert.equal(result.command, clionExe);
    assert.deepEqual(calls[0].args, ['--line', '12', '--column', '4', file]);

    const localAppData = path.join(root, 'local');
    const insiders = path.join(localAppData, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe');
    fs.mkdirSync(path.dirname(insiders), { recursive: true });
    fs.writeFileSync(insiders, '');
    const insidersEditor = resolveFileEditor({ env: { LOCALAPPDATA: localAppData }, platform: 'win32' });
    assert.equal(insidersEditor.command, insiders);
    assert.equal(insidersEditor.family, 'vscode');

    const clionLauncher = path.join(root, 'clion');
    fs.writeFileSync(clionLauncher, '');
    await openFileLocation(
      { path: file, line: 7, column: 2 },
      { env: { AGENTSPLIT_EDITOR: clionLauncher }, platform: 'linux', spawn },
    );
    assert.deepEqual(calls[1].args, ['--line', '7', '--column', '2', file]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('openFileLocation honours AGENTSPLIT_EDITOR and falls back to the default opener', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-open-test-'));
  const file = path.join(root, 'readme.md');
  fs.writeFileSync(file, 'hi');
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  const fakeEditor = path.join(root, 'fake-editor');
  fs.writeFileSync(fakeEditor, '');
  try {
    const overridden = await openFileLocation(
      { path: file },
      { env: { AGENTSPLIT_EDITOR: fakeEditor }, platform: 'linux', spawn },
    );
    assert.equal(overridden.opener, 'editor');
    assert.equal(calls[0].command, fakeEditor);
    assert.deepEqual(calls[0].args, ['--goto', `${file}:1:1`]);

    const linux = await openFileLocation({ path: file }, { env: { PATH: '' }, platform: 'linux', spawn });
    assert.equal(linux.opener, 'default');
    assert.equal(calls[1].command, 'xdg-open');
    assert.deepEqual(calls[1].args, [file]);

    const win = await openFileLocation(
      { path: file },
      {
        env: { PATH: '', LOCALAPPDATA: path.join(root, 'empty') },
        platform: 'win32',
        spawn,
      },
    );
    assert.equal(win.opener, 'default');
    assert.equal(calls[2].command, 'powershell.exe');
    assert.equal(calls[2].args[0], '-NoProfile');
    assert.match(calls[2].args.join(' '), /Start-Process -FilePath \$env:AGENTSPLIT_OPEN_FILE/);
    assert.equal(calls[2].options.env.AGENTSPLIT_OPEN_FILE, file);
    assert.equal(calls[2].args.includes(file), false);

    const invalidOverride = await openFileLocation(
      { path: file },
      {
        env: { PATH: '', AGENTSPLIT_EDITOR: path.join(root, 'missing-editor') },
        platform: 'linux',
        spawn,
      },
    );
    assert.equal(invalidOverride.opener, 'default');
    assert.equal(calls[3].command, 'xdg-open');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('revealFileLocation selects files or opens containing directories per platform', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-reveal-'));
  const file = path.join(root, 'note.txt');
  const sub = path.join(root, 'sub');
  fs.writeFileSync(file, 'x');
  fs.mkdirSync(sub);
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { on() {}, unref() {} };
  };
  try {
    const win = await revealFileLocation({ path: file, mode: 'reveal' }, { platform: 'win32', spawn });
    assert.equal(win.command, 'explorer.exe');
    assert.deepEqual(calls[0].args, ['/select,', file]);
    assert.equal(win.directory, root);
    const mac = await revealFileLocation({ path: file }, { platform: 'darwin', spawn });
    assert.equal(mac.command, 'open');
    assert.deepEqual(calls[1].args, ['-R', file]);
    const linuxDir = await revealFileLocation({ path: file, mode: 'openDir' }, { platform: 'linux', spawn });
    assert.equal(linuxDir.command, 'xdg-open');
    assert.deepEqual(calls[2].args, [root]);
    await revealFileLocation({ path: sub }, { platform: 'win32', spawn });
    assert.deepEqual(calls[3].args, [sub]);
    await assert.rejects(
      revealFileLocation({ path: path.join(root, 'missing') }, { platform: 'linux', spawn }),
      (err) => err.status === 404 && err.code === 'FILE_NOT_FOUND',
    );
    await assert.rejects(
      revealFileLocation({ path: '' }, { platform: 'linux', spawn }),
      (err) => err.status === 400 && err.code === 'INVALID_PATH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('openFileLocation validates paths and clamps line/column', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-open-test-'));
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'x');
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { on() {}, unref() {} };
  };
  const fakeEditor = path.join(root, 'editor-bin');
  fs.writeFileSync(fakeEditor, '');
  const env = { AGENTSPLIT_EDITOR: fakeEditor };
  try {
    await assert.rejects(
      openFileLocation({ path: path.join(root, 'missing.txt') }, { env, platform: 'linux', spawn }),
      (err) => err.status === 404 && err.code === 'FILE_NOT_FOUND',
    );
    await assert.rejects(
      openFileLocation({ path: root }, { env, platform: 'linux', spawn }),
      (err) => err.status === 400 && err.code === 'INVALID_PATH',
    );
    await assert.rejects(
      openFileLocation({ path: '' }, { env, platform: 'linux', spawn }),
      (err) => err.status === 400 && err.code === 'INVALID_PATH',
    );
    const clamped = await openFileLocation(
      { path: file, line: 99999999, column: -4 },
      { env, platform: 'linux', spawn },
    );
    assert.equal(clamped.line, 1000000);
    assert.equal(clamped.column, 1);
    assert.equal(calls[0].args[1], `${file}:1000000:1`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
