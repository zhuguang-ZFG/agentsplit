import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkDaemonHealth,
  clearDaemonInfo,
  daemonPaths,
  isProcessAlive,
  readDaemonInfo,
  resolveDaemonConfigDir,
  writeDaemonInfo,
} from '../src/daemon.js';

test('daemon info read/write/clear validates fields and permissions-safe paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-daemon-'));
  try {
    const { infoFile } = daemonPaths(root);
    assert.equal(readDaemonInfo(infoFile), null);
    const info = {
      pid: process.pid,
      port: 4321,
      token: 'secret-token',
      baseUrl: 'http://127.0.0.1:4321',
      url: 'http://127.0.0.1:4321/#token=secret-token',
      version: '0.1.0',
      startedAt: 1000,
      logFile: null,
    };
    writeDaemonInfo(infoFile, info);
    assert.deepEqual(readDaemonInfo(infoFile), info);
    assert.equal(clearDaemonInfo(infoFile, info.pid + 1), false);
    assert.deepEqual(readDaemonInfo(infoFile), info);
    assert.equal(clearDaemonInfo(infoFile, info.pid), true);
    assert.equal(readDaemonInfo(infoFile), null);

    fs.writeFileSync(infoFile, JSON.stringify({ pid: 1, port: 0, token: '' }));
    assert.equal(readDaemonInfo(infoFile), null);
    fs.writeFileSync(infoFile, JSON.stringify({ pid: 1, port: 5000, token: 'x', baseUrl: 'http://evil.example' }));
    assert.equal(readDaemonInfo(infoFile), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveDaemonConfigDir and checkDaemonHealth use env override and injected fetch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-daemon-'));
  try {
    assert.equal(resolveDaemonConfigDir({ env: { AGENTSPLIT_HOME: root }, home: root }), path.resolve(root));
    const info = { baseUrl: 'http://127.0.0.1:4321', token: 'tok', version: '1.0.0' };
    const calls = [];
    const ok = await checkDaemonHealth(info, {
      fetchImpl: async (url, init) => {
        calls.push([url, init.headers.Authorization]);
        return { ok: true, json: async () => ({ serverId: 's1', version: '1.0.0' }) };
      },
    });
    assert.equal(ok, true);
    assert.deepEqual(calls, [['http://127.0.0.1:4321/api/state', 'Bearer tok']]);
    const failed = await checkDaemonHealth(info, {
      fetchImpl: async () => {
        throw new Error('refused');
      },
    });
    assert.equal(failed, false);
    assert.equal(await checkDaemonHealth({}, { fetchImpl: async () => ({ ok: true }) }), false);
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(0), false);
    assert.equal(isProcessAlive(-1), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
