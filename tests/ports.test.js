import test from 'node:test';
import assert from 'node:assert/strict';
import { listListeningPorts, parseLsofOutput, parseNetstatOutput } from '../src/ports.js';

test('parseNetstatOutput and parseLsofOutput extract listening host, port and pid', () => {
  const netstat = [
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       200',
    '  TCP    [::]:3000              [::]:0                 LISTENING       200',
    '  TCP    192.168.1.2:8080       0.0.0.0:0              ESTABLISHED     300',
    '  UDP    0.0.0.0:5353           *:*                                    400',
  ].join('\r\n');
  assert.deepEqual(parseNetstatOutput(netstat), [
    { host: '127.0.0.1', port: 5173, pid: 200, address: '127.0.0.1:5173' },
    { host: '::', port: 3000, pid: 200, address: '[::]:3000' },
  ]);
  const lsof = [
    'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
    'node    200 alice   22u  IPv4  12345      0t0  TCP 127.0.0.1:5173 (LISTEN)',
    'node    200 alice   23u  IPv6  12346      0t0  TCP *:3000 (LISTEN)',
  ].join('\n');
  assert.deepEqual(parseLsofOutput(lsof), [
    { host: '127.0.0.1', port: 5173, pid: 200, address: '127.0.0.1:5173' },
    { host: '*', port: 3000, pid: 200, address: '*:3000' },
  ]);
});

test('listListeningPorts filters pane process trees, excludes ports and normalizes URLs', async () => {
  const snapshot = new Map([
    [100, { pid: 100, ppid: 1, name: 'pwsh.exe', cwd: 'C:/proj' }],
    [200, { pid: 200, ppid: 100, name: 'node.exe', cwd: 'C:/proj' }],
    [300, { pid: 300, ppid: 1, name: 'other.exe', cwd: 'C:/other' }],
    [400, { pid: 400, ppid: 1, name: 'sibling.exe', cwd: 'C:/other2' }],
  ]);
  const manager = {
    sampler: { snapshot },
    getMeta: (id) => (id === 'p1' ? { id: 'p1', pid: 100 } : null),
    listPanes: () => [{ id: 'p1', pid: 100 }],
  };
  const netstat = [
    '  TCP    127.0.0.1:5173    0.0.0.0:0    LISTENING    200',
    '  TCP    0.0.0.0:3000      0.0.0.0:0    LISTENING    200',
    '  TCP    [::1]:3000        [::]:0       LISTENING    200',
    '  TCP    127.0.0.1:8080    0.0.0.0:0    LISTENING    300',
    '  TCP    127.0.0.1:9090    0.0.0.0:0    LISTENING    400',
  ].join('\n');
  const run = async (command, args) => {
    assert.equal(command, 'netstat');
    assert.deepEqual(args, ['-ano']);
    return { stdout: netstat, stderr: '' };
  };
  const pane = await listListeningPorts({ manager, paneId: 'p1', platform: 'win32', run, excludePorts: [3000] });
  assert.equal(pane.available, true);
  assert.deepEqual(
    pane.ports.map((port) => [port.port, port.host, port.pid, port.paneId, port.processName, port.url]),
    [[5173, '127.0.0.1', 200, 'p1', 'node.exe', 'http://127.0.0.1:5173']],
  );
  const project = await listListeningPorts({ manager, projectPath: 'C:/other', platform: 'win32', run });
  assert.deepEqual(project.ports.map((port) => port.port), [8080]);
  const wildcard = await listListeningPorts({ manager, paneId: 'p1', platform: 'win32', run });
  assert.deepEqual(wildcard.ports.map((port) => [port.port, port.host, port.url]), [
    [3000, '127.0.0.1', 'http://127.0.0.1:3000'],
    [5173, '127.0.0.1', 'http://127.0.0.1:5173'],
  ]);
  await assert.rejects(
    listListeningPorts({ manager, paneId: 'missing', platform: 'win32', run }),
    (err) => err.status === 404 && err.code === 'PANE_NOT_FOUND',
  );
  const missingRun = async () => {
    throw Object.assign(new Error('not found'), { code: 'ENOENT' });
  };
  const unavailable = await listListeningPorts({ manager, platform: 'linux', run: missingRun });
  assert.equal(unavailable.available, false);
  assert.match(unavailable.error, /lsof/);
});
