import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeClientPrefs, readClientPrefs, writeClientPrefs } from '../src/client-prefs.js';
import { startServer } from '../src/server.js';

test('client prefs normalize paths and keep the latest unique recent projects', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-client-prefs-'));
  const file = path.join(root, 'client-prefs.json');
  try {
    const normalized = normalizeClientPrefs(
      {
        projectPath: '  D:/Work/Project  ',
        recentCwds: ['D:/Work/A', 'D:/Work/B', 'D:/Work/A', '', 42, ...Array.from({ length: 10 }, (_, i) => `D:/Work/R${i}`)],
      },
      { platform: 'win32' },
    );
    assert.equal(normalized.projectPath, 'D:/Work/Project');
    assert.equal(normalized.recentCwds.length, 8);
    assert.deepEqual(normalized.recentCwds.slice(0, 2), ['D:/Work/A', 'D:/Work/B']);

    const saved = await writeClientPrefs(file, { projectPath: 'D:/Work/Project', recentCwds: ['D:/Work/A'] });
    assert.deepEqual(saved, { projectPath: 'D:/Work/Project', recentCwds: ['D:/Work/A'] });
    assert.deepEqual(await readClientPrefs(file), saved);
    fs.writeFileSync(file, '{not json');
    assert.deepEqual(await readClientPrefs(file), { projectPath: '', recentCwds: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('client prefs endpoint persists the active project and recent projects', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-client-prefs-api-'));
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      initialPane: false,
      processScan: false,
      configDir: path.join(root, 'config'),
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0' },
      logger: { warn() {}, error() {} },
    });
    const initial = await (await fetch(`${handle.baseUrl}/api/client-prefs`)).json();
    assert.deepEqual(initial.prefs, { projectPath: '', recentCwds: [] });
    const savedResponse = await fetch(`${handle.baseUrl}/api/client-prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: 'D:/Work/Project', recentCwds: ['D:/Work/Project', 'D:/Work/Other'] }),
    });
    assert.equal(savedResponse.status, 200);
    const saved = await savedResponse.json();
    assert.deepEqual(saved.prefs, { projectPath: 'D:/Work/Project', recentCwds: ['D:/Work/Project', 'D:/Work/Other'] });
    const reread = await (await fetch(`${handle.baseUrl}/api/client-prefs`)).json();
    assert.deepEqual(reread.prefs, saved.prefs);
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'config', 'client-prefs.json'), 'utf8'));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.projectPath, 'D:/Work/Project');
  } finally {
    await handle?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
