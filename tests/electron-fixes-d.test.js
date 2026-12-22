import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkDaemonHealth,
  daemonStateMatchesInfo,
  isLikelyDaemonProcess,
  readProcessExecutable,
} from '../src/daemon.js';
import { isRendererPermissionAllowed, isTrustedAppOrigin, normalizeUpdateFeedUrl } from '../electron/security.js';

const INFO = { baseUrl: 'http://127.0.0.1:4321', token: 'tok', version: '1.2.3' };

test('checkDaemonHealth rejects an unauthenticated or foreign server on the daemon port', async () => {
  const healthzOnly = async (url) => ({ ok: url.endsWith('/healthz'), json: async () => ({ ok: true }) });
  assert.equal(await checkDaemonHealth(INFO, { fetchImpl: healthzOnly }), false);

  const unauthorized = async () => ({ ok: false, status: 401, json: async () => ({}) });
  assert.equal(await checkDaemonHealth(INFO, { fetchImpl: unauthorized }), false);

  const wrongVersion = async () => ({ ok: true, json: async () => ({ serverId: 'x', version: '9.9.9' }) });
  assert.equal(await checkDaemonHealth(INFO, { fetchImpl: wrongVersion }), false);

  const badJson = async () => ({
    ok: true,
    json: async () => {
      throw new SyntaxError('bad');
    },
  });
  assert.equal(await checkDaemonHealth(INFO, { fetchImpl: badJson }), false);

  assert.equal(await checkDaemonHealth({ baseUrl: INFO.baseUrl }, { fetchImpl: wrongVersion }), false);
});

test('daemonStateMatchesInfo checks serverId when daemon.json records one', () => {
  assert.equal(daemonStateMatchesInfo(INFO, { serverId: 'a', version: '1.2.3' }), true);
  assert.equal(daemonStateMatchesInfo({ ...INFO, serverId: 'a' }, { serverId: 'b', version: '1.2.3' }), false);
  assert.equal(daemonStateMatchesInfo(INFO, { version: '1.2.3' }), false);
  assert.equal(daemonStateMatchesInfo(INFO, null), false);
});

test('readProcessExecutable parses tasklist CSV and ps output', async () => {
  const tasklist = async () => '"AgentSplit.exe","4242","Console","1","120,000 K"\r\n';
  assert.equal(await readProcessExecutable(4242, { platform: 'win32', run: tasklist }), 'AgentSplit.exe');
  const noMatch = async () => 'INFO: No tasks are running which match the specified criteria.\r\n';
  assert.equal(await readProcessExecutable(4242, { platform: 'win32', run: noMatch }), '');
  const ps = async () => '/Applications/AgentSplit.app/Contents/MacOS/AgentSplit\n';
  assert.equal(
    await readProcessExecutable(77, { platform: 'darwin', run: ps }),
    '/Applications/AgentSplit.app/Contents/MacOS/AgentSplit',
  );
  assert.equal(await readProcessExecutable(0, { platform: 'win32', run: tasklist }), '');
});

test('isLikelyDaemonProcess refuses PIDs reused by other programs', async () => {
  const pid = process.ppid;
  const execPath = 'C:\\Program Files\\AgentSplit\\AgentSplit.exe';
  const daemonScript = 'C:\\Program Files\\AgentSplit\\resources\\app.asar\\bin\\agentsplit-daemon.js';
  const runFor = ({ image = 'AgentSplit.exe', commandLine = `"${execPath}" "${daemonScript}"` } = {}) =>
    async (command) => {
      if (command === 'tasklist') return `"${image}","${pid}","Console","1","1 K"\r\n`;
      if (command === 'powershell.exe' || command === 'ps') return `${commandLine}\r\n`;
      return null;
    };
  assert.equal(await isLikelyDaemonProcess(pid, { platform: 'win32', execPath, run: runFor() }), true);
  assert.equal(await isLikelyDaemonProcess(pid, { platform: 'win32', execPath, run: runFor({ image: 'chrome.exe' }) }), false);
  // Same Electron image, but another app's command line must not match.
  assert.equal(
    await isLikelyDaemonProcess(pid, {
      platform: 'win32',
      execPath,
      run: runFor({ commandLine: `"${execPath}" "C:\\other\\app\\main.js"` }),
    }),
    false,
  );
  // An unreadable command line is refused conservatively.
  assert.equal(
    await isLikelyDaemonProcess(pid, { platform: 'win32', execPath, run: runFor({ commandLine: '' }) }),
    false,
  );
  assert.equal(
    await isLikelyDaemonProcess(pid, { platform: 'win32', execPath, excludePids: [pid], run: runFor() }),
    false,
  );
  assert.equal(await isLikelyDaemonProcess(process.pid, { platform: 'win32', execPath, run: runFor() }), false);
  const unknown = async () => null;
  assert.equal(await isLikelyDaemonProcess(pid, { platform: 'win32', execPath, run: unknown }), false);
  const truncated = async (command, args) => {
    if (command === 'ps' && args.includes('comm=')) return 'agentsplit-desk\n';
    if (command === 'ps' && args.includes('command=')) return 'node /opt/AgentSplit/bin/agentsplit-daemon.js\n';
    return null;
  };
  assert.equal(
    await isLikelyDaemonProcess(pid, {
      platform: 'linux',
      execPath: '/opt/AgentSplit/agentsplit-desktop',
      run: truncated,
      readlink: async () => {
        throw new Error('EACCES');
      },
    }),
    true,
  );
});

test('isTrustedAppOrigin only accepts the current local server origin', () => {
  const base = 'http://127.0.0.1:4310';
  assert.equal(isTrustedAppOrigin('http://127.0.0.1:4310/#token=abc', base), true);
  assert.equal(isTrustedAppOrigin('http://127.0.0.1:4311/', base), false);
  assert.equal(isTrustedAppOrigin('http://localhost:4310/', base), false);
  assert.equal(isTrustedAppOrigin('https://evil.example/', base), false);
  assert.equal(isTrustedAppOrigin('data:text/html,hi', base), false);
  assert.equal(isTrustedAppOrigin('http://127.0.0.1:4310/', null), false);
  assert.equal(isTrustedAppOrigin('http://evil.example/', 'http://evil.example'), false);
});

test('isRendererPermissionAllowed denies by default', () => {
  const base = 'http://127.0.0.1:4310';
  assert.equal(isRendererPermissionAllowed('clipboard-read', 'http://127.0.0.1:4310/', base), true);
  assert.equal(isRendererPermissionAllowed('notifications', 'http://127.0.0.1:4310', base), true);
  assert.equal(isRendererPermissionAllowed('media', 'http://127.0.0.1:4310/', base), false);
  assert.equal(isRendererPermissionAllowed('geolocation', 'http://127.0.0.1:4310/', base), false);
  assert.equal(isRendererPermissionAllowed('clipboard-read', 'http://127.0.0.1:9999/', base), false);
  const panel = { panelOrigin: 'http://127.0.0.1:9999' };
  assert.equal(isRendererPermissionAllowed('clipboard-sanitized-write', 'http://127.0.0.1:9999/x', base, panel), true);
  assert.equal(isRendererPermissionAllowed('clipboard-read', 'http://127.0.0.1:9999/x', base, panel), false);
});

test('normalizeUpdateFeedUrl requires https except for loopback hosts', () => {
  assert.equal(normalizeUpdateFeedUrl('https://updates.example.com/agentsplit/'), 'https://updates.example.com/agentsplit');
  assert.equal(normalizeUpdateFeedUrl('http://127.0.0.1:8080/feed'), 'http://127.0.0.1:8080/feed');
  assert.equal(normalizeUpdateFeedUrl('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(normalizeUpdateFeedUrl('http://[::1]:8080'), 'http://[::1]:8080');
  assert.equal(normalizeUpdateFeedUrl('http://updates.example.com/'), null);
  assert.equal(normalizeUpdateFeedUrl('ftp://updates.example.com/'), null);
  assert.equal(normalizeUpdateFeedUrl('https://user:pw@updates.example.com/'), null);
  assert.equal(normalizeUpdateFeedUrl('not a url'), null);
  assert.equal(normalizeUpdateFeedUrl(''), null);
});
