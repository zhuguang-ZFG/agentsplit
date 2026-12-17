import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProjectTree, searchProjectFiles } from '../src/project-files.js';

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
