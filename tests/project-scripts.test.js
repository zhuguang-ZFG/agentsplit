import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readProjectScripts, resolveProjectScript } from '../src/project-scripts.js';

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-scripts-'));
}

test('readProjectScripts detects package manager, validates names and reports missing package.json', async () => {
  const root = makeDir();
  try {
    const empty = await readProjectScripts(root);
    assert.equal(empty.isNodeProject, false);
    assert.deepEqual(empty.scripts, []);

    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        packageManager: 'pnpm@9.1.0',
        scripts: {
          dev: 'vite --host',
          'test:unit': 'node --test',
          'bad name': 'echo nope',
          'build/weird': 'echo weird',
          empty: '',
        },
      }),
    );
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
    const info = await readProjectScripts(root);
    assert.equal(info.isNodeProject, true);
    assert.equal(info.packageName, 'demo-app');
    assert.equal(info.packageManager, 'pnpm');
    assert.deepEqual(
      info.scripts.map((script) => [script.name, script.runCommand]),
      [
        ['dev', 'pnpm run dev'],
        ['test:unit', 'pnpm run test:unit'],
        ['build/weird', 'pnpm run build/weird'],
      ],
    );
    assert.equal(info.skipped, 2);

    const resolved = await resolveProjectScript(root, 'dev');
    assert.equal(resolved.command, 'pnpm run dev');
    assert.equal(resolved.script.command, 'vite --host');

    await assert.rejects(
      resolveProjectScript(root, 'missing'),
      (err) => err.status === 404 && err.code === 'SCRIPT_NOT_FOUND',
    );
    await assert.rejects(
      resolveProjectScript(root, 'bad name'),
      (err) => err.status === 400 && err.code === 'INVALID_SCRIPT_NAME',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readProjectScripts detects lockfiles, defaults to npm and rejects invalid package.json', async () => {
  const root = makeDir();
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { start: 'node index.js' } }));
    fs.writeFileSync(path.join(root, 'yarn.lock'), '');
    const yarn = await readProjectScripts(root);
    assert.equal(yarn.packageManager, 'yarn');
    assert.equal(yarn.scripts[0].runCommand, 'yarn run start');

    fs.rmSync(path.join(root, 'yarn.lock'));
    const npm = await readProjectScripts(root);
    assert.equal(npm.packageManager, 'npm');
    assert.equal(npm.scripts[0].runCommand, 'npm run start');

    fs.writeFileSync(path.join(root, 'package.json'), '{ invalid json');
    await assert.rejects(
      readProjectScripts(root),
      (err) => err.status === 400 && err.code === 'INVALID_PACKAGE_JSON',
    );
    await assert.rejects(
      readProjectScripts(path.join(root, 'missing')),
      (err) => err.status === 400 && err.code === 'INVALID_DIR',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
