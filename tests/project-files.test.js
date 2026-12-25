import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProjectTree, readProjectFile, searchProjectFiles, writeAllAt, writeProjectFile } from '../src/project-files.js';

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-files-'));
  fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'node_modules', 'nested-pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), '# Demo\nhello Alpha\nsecond line alpha\n');
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'export const alpha = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'nested', 'deep.txt'), 'beta alpha\n');
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'alpha ignored\n');
  fs.writeFileSync(path.join(root, 'src', 'node_modules', 'nested-pkg', 'index.js'), 'alpha nested ignored\n');
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
  return root;
}

test('listProjectTree lists sorted entries and skips ignored directories', async () => {
  const root = makeProject();
  try {
    const list = await listProjectTree(root);
    assert.equal(list.dir, '');
    assert.deepEqual(
      list.entries.map((entry) => `${entry.type}:${entry.name}`),
      ['dir:src', 'file:blob.bin', 'file:README.md'],
    );
    assert.equal(list.entries[0].path, 'src');
    const nested = await listProjectTree(root, { dir: 'src' });
    assert.equal(nested.dir, 'src');
    assert.deepEqual(
      nested.entries.map((entry) => entry.name),
      ['nested', 'app.js'],
    );
    await assert.rejects(
      listProjectTree(root, { dir: '../' }),
      (err) => err.status === 400 && err.code === 'INVALID_PATH',
    );
    await assert.rejects(
      listProjectTree(root, { dir: path.parse(root).root }),
      (err) => err.status === 400 && err.code === 'INVALID_PATH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('searchProjectFiles supports case, regex, path include/exclude and file types', async () => {
  const root = makeProject();
  fs.writeFileSync(path.join(root, 'README.md'), '# Demo\nCaseNeedle\ncaseNeedle\nCaseNeedle\n');
  fs.writeFileSync(path.join(root, 'src', 'alpha.js'), 'export const x = "CaseNeedle";\n');
  fs.writeFileSync(path.join(root, 'src', 'alpha.test.js'), 'test("CaseNeedle", () => {});\n');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'guide.md'), 'Document CaseNeedle\n');
  fs.writeFileSync(path.join(root, 'src', 'data.json'), '{"CaseNeedle": true}\n');
  try {
    for (const useRg of [true, false]) {
      const caseSensitive = await searchProjectFiles(root, 'CaseNeedle', {
        env: process.env,
        useRg,
        caseSensitive: true,
        type: 'md',
      });
      assert.ok(caseSensitive.results.length >= 2, `useRg=${useRg}`);
      assert.equal(caseSensitive.results.some((item) => item.text?.includes('caseNeedle')), false);
      assert.ok(caseSensitive.results.every((item) => item.path.endsWith('.md')));

      const caseInsensitive = await searchProjectFiles(root, 'caseneedle', {
        env: process.env,
        useRg,
        type: 'md',
      });
      assert.ok(caseInsensitive.results.some((item) => item.text?.includes('caseNeedle')), `useRg=${useRg}`);

      const regex = await searchProjectFiles(root, 'Case(Needle|Other)', {
        env: process.env,
        useRg,
        regex: true,
        type: 'js',
      });
      assert.ok(regex.results.some((item) => item.path === 'src/alpha.js'), `useRg=${useRg}`);
      assert.equal(regex.results.some((item) => item.path.endsWith('.json')), false);

      const scoped = await searchProjectFiles(root, 'CaseNeedle', {
        env: process.env,
        useRg,
        include: 'src/**',
        exclude: '*.test.js',
        type: 'js',
      });
      assert.deepEqual(
        [...new Set(scoped.results.map((item) => item.path))],
        ['src/alpha.js'],
        `useRg=${useRg}`,
      );
    }

    await assert.rejects(
      searchProjectFiles(root, '([', { regex: true, env: process.env }),
      (err) => err.status === 400 && err.code === 'INVALID_REGEX',
    );
    await assert.rejects(
      searchProjectFiles(root, 'x', { type: 'bad/type', env: process.env }),
      (err) => err.status === 400 && err.code === 'INVALID_TYPE',
    );
    await assert.rejects(
      searchProjectFiles(root, 'x', { include: 'x'.repeat(301), env: process.env }),
      (err) => err.status === 400 && err.code === 'INVALID_FILTER',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readProjectFile returns text previews, truncates and rejects binary/traversal/symlinks', async () => {
  const root = makeProject();
  fs.writeFileSync(path.join(root, 'text.txt'), 'line1\nline2\nline3\n');
  fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2, 3]));
  const outside = path.join(path.dirname(root), `outside-${Date.now()}.txt`);
  fs.writeFileSync(outside, 'SECRET');
  try {
    const preview = await readProjectFile(root, 'text.txt');
    assert.equal(preview.file, 'text.txt');
    assert.equal(preview.binary, false);
    assert.equal(preview.truncated, false);
    assert.equal(preview.content, 'line1\nline2\nline3\n');
    assert.ok(preview.size > 0);

    const truncated = await readProjectFile(root, 'text.txt', { maxBytes: 6 });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.bytesRead, 6);
    assert.equal(truncated.content, 'line1\n');

    const binary = await readProjectFile(root, 'bin.dat');
    assert.equal(binary.binary, true);
    assert.equal(binary.content, '');

    await assert.rejects(
      readProjectFile(root, 'missing.txt'),
      (err) => err.status === 404 && err.code === 'FILE_NOT_FOUND',
    );
    for (const bad of ['../outside.txt', 'C:\\Windows\\win.ini', '/etc/passwd', 'src/../../x', '']) {
      await assert.rejects(
        readProjectFile(root, bad),
        (err) => err.status === 400 && err.code === 'INVALID_FILE',
        bad,
      );
    }
    await assert.rejects(
      readProjectFile(root, 'src'),
      (err) => err.status === 400 && err.code === 'INVALID_FILE',
    );
    const saved = await writeProjectFile(root, 'text.txt', 'updated\ncontent\n', { expectedHash: preview.hash });
    assert.equal(saved.ok, true);
    assert.equal(saved.file, 'text.txt');
    assert.notEqual(saved.hash, preview.hash);
    assert.equal(fs.readFileSync(path.join(root, 'text.txt'), 'utf8'), 'updated\ncontent\n');
    await assert.rejects(
      writeProjectFile(root, 'text.txt', 'stale write', { expectedHash: preview.hash }),
      (err) => err.status === 409 && err.code === 'FILE_CHANGED' && typeof err.details?.currentHash === 'string',
    );
    const forced = await writeProjectFile(root, 'text.txt', 'forced\n', {
      expectedHash: preview.hash,
      force: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(fs.readFileSync(path.join(root, 'text.txt'), 'utf8'), 'forced\n');
    await assert.rejects(
      writeProjectFile(root, 'bin.dat', 'text'),
      (err) => err.status === 400 && err.code === 'BINARY_FILE',
    );
    await assert.rejects(
      writeProjectFile(root, '../outside.txt', 'x'),
      (err) => err.status === 400 && err.code === 'INVALID_FILE',
    );
    await assert.rejects(
      writeProjectFile(root, 'missing.txt', 'x'),
      (err) => err.status === 404 && err.code === 'FILE_NOT_FOUND',
    );
    try {
      fs.symlinkSync(outside, path.join(root, 'link.txt'), 'file');
      await assert.rejects(
        readProjectFile(root, 'link.txt'),
        (err) => err.status === 400 && err.code === 'INVALID_FILE',
      );
    } catch (err) {
      if (!/privilege|EPERM/i.test(String(err?.message || err))) throw err;
    }
  } finally {
    fs.rmSync(outside, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent project saves with the same hash reject the stale writer', async () => {
  const root = makeProject();
  try {
    const initial = await readProjectFile(root, 'README.md');
    const results = await Promise.allSettled([
      writeProjectFile(root, 'README.md', 'first writer\n', { expectedHash: initial.hash }),
      writeProjectFile(root, 'README.md', 'second writer\n', { expectedHash: initial.hash }),
    ]);
    assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = results.find((item) => item.status === 'rejected');
    assert.equal(rejected.reason.code, 'FILE_CHANGED');
    const final = await readProjectFile(root, 'README.md');
    assert.ok(['first writer\n', 'second writer\n'].includes(final.content));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeAllAt rewrites from offset zero, truncates and ignores the handle position', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-writeat-'));
  const file = path.join(dir, 'data.txt');
  fs.writeFileSync(file, 'ORIGINAL\n');
  try {
    const handle = await fs.promises.open(file, 'r+');
    try {
      await handle.writeFile('NEW CONTENT MUCH LONGER\n');
      await writeAllAt(handle, Buffer.from('ORIGINAL\n'));
    } finally {
      await handle.close();
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'ORIGINAL\n');

    const emptyHandle = await fs.promises.open(file, 'r+');
    try {
      await writeAllAt(emptyHandle, Buffer.alloc(0));
    } finally {
      await emptyHandle.close();
    }
    assert.equal(fs.readFileSync(file, 'utf8'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchProjectFiles finds file names and content, skips binary and ignored dirs', async () => {
  const root = makeProject();
  try {
    const result = await searchProjectFiles(root, 'ALPHA');
    const paths = result.results.map((item) => `${item.kind}:${item.path}${item.line ? `:${item.line}` : ''}`);
    assert.equal(paths.includes('filename:src/app.js'), false);
    assert.ok(paths.includes('content:src/app.js:1'));
    const nameResult = await searchProjectFiles(root, 'app.js');
    assert.ok(nameResult.results.some((item) => item.kind === 'filename' && item.path === 'src/app.js'));
    const fallback = await searchProjectFiles(root, 'ALPHA', { useRg: false });
    assert.equal(fallback.engine, 'node');
    assert.ok(
      fallback.results.some((item) => item.kind === 'content' && item.path === 'src/app.js' && item.line === 1),
    );
    assert.ok(paths.includes('content:README.md:2'));
    assert.ok(paths.includes('content:README.md:3'));
    assert.ok(paths.includes('content:src/nested/deep.txt:1'));
    assert.equal(fallback.results.some((item) => item.path.includes('node_modules')), false);
    assert.equal(result.results.some((item) => item.path.includes('node_modules')), false);
    assert.equal(result.results.some((item) => item.path.startsWith('.git')), false);
    assert.equal(result.results.some((item) => item.path === 'blob.bin'), false);
    assert.equal(result.truncated, false);

    const limited = await searchProjectFiles(root, 'alpha', { limit: 2 });
    assert.equal(limited.results.length, 2);
    assert.equal(limited.truncated, true);

    await assert.rejects(
      searchProjectFiles(root, '   '),
      (err) => err.status === 400 && err.code === 'INVALID_QUERY',
    );
    await assert.rejects(
      searchProjectFiles(path.join(root, 'missing'), 'alpha'),
      (err) => err.status === 400 && err.code === 'INVALID_DIR',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
