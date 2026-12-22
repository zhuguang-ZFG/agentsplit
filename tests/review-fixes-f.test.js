import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installProcessErrorGuards } from '../src/server.js';
import { readProcessCommandLine } from '../src/daemon.js';
import { isSerialPortCacheFresh } from '../src/embit.js';
import { readProjectFile } from '../src/project-files.js';

test('a non-recoverable uncaught exception after fatal shutdown force-exits', () => {
  const target = new EventEmitter();
  const exits = [];
  target.exit = (code) => exits.push(code);
  const logger = { warn() {}, error() {} };
  let fatal = 0;
  const dispose = installProcessErrorGuards({
    logger,
    target,
    maxFatal: 1,
    windowMs: 1000,
    onFatal: () => {
      fatal += 1;
    },
  });
  target.emit('uncaughtException', new TypeError('first'));
  assert.equal(fatal, 1);
  assert.deepEqual(exits, []);
  target.emit('uncaughtException', new TypeError('second'));
  assert.equal(fatal, 1, 'onFatal fires once');
  assert.deepEqual(exits, [1]);
  dispose();
  assert.equal(target.listenerCount('uncaughtException'), 0);
});

test('readProcessCommandLine returns the command line on Windows and POSIX', async () => {
  const win = async (command, args) => {
    assert.equal(command, 'powershell.exe');
    assert.ok(args.at(-1).includes('ProcessId=4242'));
    return '"C:\\Program Files\\AgentSplit\\AgentSplit.exe" "C:\\app\\bin\\agentsplit-daemon.js"\r\n';
  };
  assert.match(await readProcessCommandLine(4242, { platform: 'win32', run: win }), /agentsplit-daemon\.js/);
  const posix = async (command, args) => {
    assert.equal(command, 'ps');
    assert.deepEqual(args.slice(0, 4), ['-p', '77', '-o', 'command=']);
    return 'node /opt/agentsplit/bin/agentsplit-daemon.js\n';
  };
  assert.match(await readProcessCommandLine(77, { platform: 'linux', run: posix }), /agentsplit-daemon\.js/);
  assert.equal(await readProcessCommandLine(0, { platform: 'win32', run: win }), '');
});

test('serial port cache honours the cache key, in-flight coalescing and settled TTL', () => {
  const key = 'powershell\0C:\\Windows\0\0';
  assert.equal(isSerialPortCacheFresh(null, key), false);
  assert.equal(isSerialPortCacheFresh({ key: 'other', at: 1000, result: { ports: [] } }, key, 1500), false);
  assert.equal(isSerialPortCacheFresh({ key, at: 1000, result: { ports: [] } }, key, 1500), true);
  assert.equal(isSerialPortCacheFresh({ key, at: 1000, result: { ports: [] } }, key, 6001), false);
  const pending = Promise.resolve({ ports: [] });
  assert.equal(isSerialPortCacheFresh({ key, at: 0, result: pending }, key, 999999), true);
});

test('binary detection scans the whole preview for 0xFF', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-binary-ff-'));
  try {
    fs.writeFileSync(path.join(root, 'late.bin'), Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0xff])]));
    const info = await readProjectFile(root, 'late.bin');
    assert.equal(info.binary, true);
    assert.equal(info.editable, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
