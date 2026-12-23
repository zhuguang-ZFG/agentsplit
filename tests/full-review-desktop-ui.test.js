import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const desktopSource = fs.readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const uiSource = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function section(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}

function desktop() {
  let tick;
  const loads = [];
  const timers = [];
  const shutdowns = [];
  let recoveries = 0;
  const ctx = vm.createContext({
    usedDaemon: true, daemonWatchdogTimer: null, daemonRecoveryInFlight: null,
    daemonMaintenance: null, quitting: false, updateState: { status: 'downloaded' },
    appUrl: 'http://127.0.0.1:4321/#token=old', appBaseUrl: 'http://127.0.0.1:4321',
    daemonContext: () => ({ infoFile: 'fixture' }), readDaemonInfo: () => null,
    checkDaemonHealth: async () => false, daemonPidIsOurs: async () => false,
    isProcessAlive: () => false, terminateDaemonPid: async () => false,
    clearDaemonInfo() {}, rebuildTrayMenu() {}, console,
    updateSupported: () => true, isPortableUnpacked: () => false,
    ensureDaemonServer: async () => { recoveries++; return {
      url: 'http://127.0.0.1:4321/#token=new', baseUrl: 'http://127.0.0.1:4321',
    }; },
    mainWindow: { isDestroyed: () => false, loadURL: async url => loads.push(url) },
    requestDaemonShutdown: async info => { shutdowns.push(info.pid); return true; },
    autoUpdater: { quitAndInstall() {} }, loadAutoUpdater: async () => null,
    setInterval(fn) { tick = fn; return { unref() {} }; },
    clearInterval() {},
    setTimeout(fn) { timers.push(fn); },
  });
  ctx.setUpdateState = patch => Object.assign(ctx.updateState, patch);
  ctx.updateSnapshot = () => ({ ...ctx.updateState });
  vm.runInContext(
    section(desktopSource, 'function startDaemonWatchdog()', 'function applyGlobalShortcuts(enabled)') +
    section(desktopSource, 'async function installUpdate()', 'function broadcastWindowState()') +
    ';startDaemonWatchdog();', ctx);
  return { ctx, tick: () => tick(), loads, timers, shutdowns, recoveries: () => recoveries };
}

test('daemon recovery reloads a same-port renderer when its token changes', async () => {
  const h = desktop();
  await h.tick();
  assert.deepEqual(h.loads, ['http://127.0.0.1:4321/#token=new']);
  assert.equal(h.ctx.daemonRecoveryInFlight, null);
  await h.tick();
  assert.equal(h.loads.length, 1, 'same URL does not reload a healthy renderer repeatedly');
});

test('update shutdown and scheduled installation suppress watchdog restarts', async () => {
  const h = desktop();
  h.ctx.readDaemonInfo = () => ({ pid: 123 });
  h.ctx.requestDaemonShutdown = async info => {
    h.shutdowns.push(info.pid);
    await h.tick();
    assert.equal(h.recoveries(), 0);
    return true;
  };
  let installs = 0;
  h.ctx.autoUpdater.quitAndInstall = () => { installs++; };
  await h.ctx.installUpdate();
  await h.tick();
  assert.deepEqual(h.shutdowns, [123]);
  assert.equal(h.recoveries(), 0);
  assert.equal(h.timers.length, 1);
  await h.ctx.installUpdate();
  assert.equal(h.timers.length, 1, 'duplicate install action cannot schedule another installer');
  h.timers[0]();
  assert.equal(installs, 1);
  await h.tick();
  assert.equal(h.recoveries(), 0);
});

test('installation waits for an already-spawning daemon and shuts down its final PID', async () => {
  const h = desktop();
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let info = null;
  h.ctx.readDaemonInfo = () => info;
  h.ctx.ensureDaemonServer = async () => {
    started.resolve(); await gate.promise;
    info = { pid: 456 };
    return { url: 'http://127.0.0.1:4321/#token=spawned', baseUrl: 'http://127.0.0.1:4321' };
  };
  const recovery = h.tick();
  await started.promise;
  const installing = h.ctx.installUpdate();
  await Promise.resolve();
  assert.equal(h.shutdowns.length, 0);
  gate.resolve();
  await Promise.all([recovery, installing]);
  assert.deepEqual(h.shutdowns, [456]);
  assert.equal(h.ctx.daemonMaintenance, 'scheduled');
});

test('stopping the daemon waits for an in-flight recovery and shuts down the final PID', async () => {
  const h = desktop();
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let info = null;
  h.ctx.readDaemonInfo = () => info;
  h.ctx.ensureDaemonServer = async () => {
    started.resolve();
    await gate.promise;
    info = { pid: 789 };
    return { url: 'http://127.0.0.1:4321/#token=recovered', baseUrl: 'http://127.0.0.1:4321' };
  };
  const recovery = h.tick();
  await started.promise;
  let stopSettled = false;
  const stopping = h.ctx.stopDaemonProcess().then((result) => {
    stopSettled = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(stopSettled, false, 'stop must wait while recovery is spawning a daemon');
  gate.resolve();
  const [result] = await Promise.all([stopping, recovery]);
  assert.equal(result.ok, true);
  assert.deepEqual(h.shutdowns, [789]);
  assert.equal(h.ctx.quitting, true);
});

test('installation during an awaited health probe prevents a later recovery spawn', async () => {
  const h = desktop();
  const gate = Promise.withResolvers();
  h.ctx.readDaemonInfo = () => ({ pid: 123 });
  h.ctx.checkDaemonHealth = () => gate.promise;
  const probing = h.tick();
  const installing = h.ctx.installUpdate();
  gate.resolve(false);
  await Promise.all([probing, installing]);
  assert.equal(h.recoveries(), 0);
  assert.deepEqual(h.shutdowns, [123]);
});

for (const failure of ['shutdown', 'updater missing', 'installer throws']) {
  test('watchdog resumes after update failure: ' + failure, async () => {
    const h = desktop();
    if (failure === 'shutdown') {
      h.ctx.readDaemonInfo = () => ({ pid: 123 });
      h.ctx.requestDaemonShutdown = async () => { throw new Error('synthetic shutdown failure'); };
    } else if (failure === 'updater missing') {
      h.ctx.autoUpdater = null;
    } else {
      h.ctx.autoUpdater.quitAndInstall = () => { throw new Error('synthetic installer failure'); };
    }
    await h.ctx.installUpdate();
    if (h.timers.length) h.timers[0]();
    assert.equal(h.ctx.daemonMaintenance, null);
    await h.tick();
    assert.equal(h.recoveries(), 1);
  });
}

test('asynchronous updater error releases maintenance and allows daemon recovery', async () => {
  const h = desktop();
  let errorHandler;
  h.ctx.autoUpdater.on = (event, callback) => { assert.equal(event, 'error'); errorHandler = callback; };
  vm.runInContext(section(desktopSource, "autoUpdater.on('error',", '  return autoUpdater;'), h.ctx);
  await h.ctx.installUpdate();
  h.timers[0]();
  assert.equal(h.ctx.daemonMaintenance, 'installing');
  errorHandler(new Error('synthetic asynchronous installer failure'));
  assert.equal(h.ctx.daemonMaintenance, null);
  await h.tick();
  assert.equal(h.recoveries(), 1);
});

test('watchdog keeps a live but busy daemon and serializes overlapping probes', async () => {
  const h = desktop();
  const gate = Promise.withResolvers();
  let probes = 0;
  h.ctx.readDaemonInfo = () => ({ pid: 123 });
  h.ctx.checkDaemonHealth = async () => { probes++; return gate.promise; };
  h.ctx.daemonPidIsOurs = async () => true;
  const probing = h.tick();
  await h.tick();
  assert.equal(probes, 1);
  gate.resolve(false); await probing;
  assert.equal(h.recoveries(), 0);
  assert.equal(h.ctx.daemonRecoveryInFlight, null);
});

function ui() {
  const response = Promise.withResolvers();
  const calls = { api: 0, focus: 0, update: 0, toast: 0 };
  const pane = { id: 'p', projectPath: 'A', status: 'exited' };
  const view = {};
  const state = { panes: new Map([['p', pane]]), terminal: new Map([['p', view]]),
    prevStatus: new Map(), projectPath: 'A', defaultCwd: 'A', focusedPaneId: 'p',
    lastSeq: new Map(), suspendedOutputPanes: new Set(), layout: null };
  const ctx = vm.createContext({ state, Map, encodeURIComponent,
    normalizeProjectKey: value => value.toLowerCase(),
    paneBelongsToProject: value => value.projectPath === state.projectPath,
    queueTerminalReset() {}, clearPendingForPane() {},
    apiFetch: () => { calls.api++; return response.promise; },
    updatePaneUI: () => { calls.update++; }, renderSidebar() {}, updateTopbar() {}, scheduleFitAll() {},
    setFocus: () => { calls.focus++; }, showToast: () => { calls.toast++; },
    disposeView: id => state.terminal.delete(id), removePane: () => null,
    collectPaneIds: () => [], firstLeaf: () => null, renderWorkspace() {}, focusTerminal() {},
  });
  vm.runInContext(section(uiSource, 'function removePaneLocally(', 'const paneRestartRequests ='), ctx);
  vm.runInContext(section(uiSource, 'const paneRestartRequests =', 'async function chooseAgentOverride('), ctx);
  return { ctx, state, calls, response, pane, view, restart: () => ctx.restartPane('p'),
    complete: () => response.resolve({ pane: { ...pane, status: 'running' } }) };
}

test('closing a pane while its restart is pending cannot resurrect or focus it', async () => {
  const h = ui(); const pending = h.restart();
  h.state.panes.delete('p'); h.state.terminal.delete('p');
  h.complete(); await pending;
  assert.equal(h.state.panes.size, 0);
  assert.equal(h.calls.update, 0);
  assert.equal(h.calls.focus, 0);
});

test('a pane recreated with the same ID rejects the previous view restart response', async () => {
  const h = ui(); const pending = h.restart();
  const replacement = { id: 'p', status: 'new-instance', projectPath: 'A' };
  h.state.panes.set('p', replacement); h.state.terminal.set('p', {});
  h.complete(); await pending;
  assert.equal(h.state.panes.get('p'), replacement);
  assert.equal(h.calls.focus, 0);
});

test('closing a background pane invalidates pending restart even when neither instance has a terminal view', async () => {
  const h = ui(); h.state.terminal.clear();
  const pending = h.restart();
  h.ctx.removePaneLocally('p');
  const replacement = { id: 'p', status: 'new-instance', projectPath: 'A' };
  h.state.panes.set('p', replacement);
  h.complete(); await pending;
  assert.equal(h.state.panes.get('p'), replacement);
  assert.equal(h.calls.update, 0);
});

for (const change of ['project', 'focus']) {
  test('late pane restart does not steal a changed ' + change, async () => {
    const h = ui(); const pending = h.restart();
    if (change === 'project') h.state.projectPath = 'B';
    else h.state.focusedPaneId = 'other';
    h.complete(); await pending;
    assert.equal(h.state.panes.get('p').status, 'running');
    assert.equal(h.calls.focus, 0);
  });
}

test('normal restart updates and focuses once, suppresses overlap, and releases its guard', async () => {
  const h = ui(); const pending = h.restart();
  await h.restart();
  assert.equal(h.calls.api, 1);
  h.complete(); await pending;
  assert.equal(h.calls.update, 1); assert.equal(h.calls.focus, 1);
  await h.restart();
  assert.equal(h.calls.api, 2);
});

test('failed restart of a closed pane does not display a stale error', async () => {
  const h = ui(); const pending = h.restart();
  h.state.panes.delete('p'); h.state.terminal.delete('p');
  h.response.reject(new Error('synthetic failure'));
  await pending;
  assert.equal(h.calls.toast, 0);
});
