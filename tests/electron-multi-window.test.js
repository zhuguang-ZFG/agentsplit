import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { clampZoom, initialBounds, nextDisplayBounds, resetBounds } from '../src/window-state.js';

const desktopSource = fs.readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function section(start, end) {
  const from = desktopSource.indexOf(start);
  const to = desktopSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return desktopSource.slice(from, to);
}

function makeWindow(id, bounds) {
  const win = {
    id,
    destroyed: false,
    fullscreen: false,
    alwaysOnTop: false,
    minimized: false,
    focused: false,
    bounds: { ...bounds },
    zoom: 1,
    webContents: {
      id,
      send: (channel, payload) => win.sent.push({ channel, payload }),
      setZoomFactor: (value) => {
        win.zoom = value;
      },
    },
    sent: [],
    isDestroyed: () => win.destroyed,
    isFullScreen: () => win.fullscreen,
    isMaximized: () => false,
    isAlwaysOnTop: () => win.alwaysOnTop,
    isMinimized: () => win.minimized,
    getNormalBounds: () => ({ ...win.bounds }),
    getBounds: () => ({ ...win.bounds }),
    setFullScreen: (value) => {
      win.fullscreen = value;
    },
    setAlwaysOnTop: (value) => {
      win.alwaysOnTop = value;
    },
    setBounds: (value) => {
      win.bounds = { ...value };
    },
    unmaximize: () => {},
    show: () => {},
    focus: () => {
      win.focused = true;
    },
    restore: () => {},
  };
  return win;
}

function harness() {
  const displays = [
    {
      id: 1,
      label: 'Primary',
      bounds: { x: 0, y: 0, width: 1600, height: 900 },
      workArea: { x: 0, y: 0, width: 1600, height: 860 },
      scaleFactor: 1,
      primary: true,
    },
  ];
  const sent = [];
  const saves = [];
  const created = [];
  const appWindows = new Map();
  const ctx = vm.createContext({
    appWindows,
    mainWindow: null,
    MAX_APP_WINDOWS: 4,
    windowState: {
      zoomFactor: 1.1,
      fullscreen: false,
      alwaysOnTop: false,
      globalShortcuts: false,
      bounds: { x: 100, y: 80, width: 1000, height: 700 },
    },
    windowStateFile: 'fixture-window-state.json',
    shortcutsEnabled: false,
    appUrl: null,
    appBaseUrl: null,
    displayList: () => [],
    screen: {
      getPrimaryDisplay: () => displays[0],
      getAllDisplays: () => displays,
      getDisplayMatching: () => displays[0],
    },
    BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
    clampZoom,
    initialBounds,
    nextDisplayBounds,
    resetBounds,
    scheduleSaveWindowState: () => saves.push(ctx.windowState.zoomFactor),
    console,
  });
  ctx.createWindow = (url, origin, options) => {
    const win = makeWindow(100 + created.length, options?.bounds || { x: 0, y: 0, width: 900, height: 600 });
    win.sent = [];
    const record = {
      win,
      primary: false,
      state: { bounds: { ...win.bounds }, zoomFactor: 1, fullscreen: false, alwaysOnTop: false },
    };
    appWindows.set(win.webContents.id, record);
    created.push({ url, origin, options, record });
    return record;
  };
  vm.runInContext(section('function windowRecordFor(', 'function createTray()'), ctx);
  vm.runInContext(section('function broadcastWindowState()', 'function daemonContext()'), ctx);
  vm.runInContext(section('function openNewAppWindow(', 'async function shutdownServer()'), ctx);
  const primaryWin = makeWindow(1, ctx.windowState.bounds);
  const primary = {
    win: primaryWin,
    primary: true,
    state: { bounds: { ...ctx.windowState.bounds }, zoomFactor: 1.1, fullscreen: false, alwaysOnTop: false },
  };
  ctx.mainWindow = primaryWin;
  appWindows.set(1, primary);
  return { ctx, sent, saves, created, appWindows, primary, primaryWin, displays };
}

function addSecondary(h, id, bounds, zoomFactor = 1) {
  const win = makeWindow(id, bounds);
  const record = {
    win,
    primary: false,
    state: { bounds: { ...bounds }, zoomFactor, fullscreen: false, alwaysOnTop: false },
  };
  h.appWindows.set(win.webContents.id, record);
  return record;
}

test('extra windows are cascaded inside the nearest display work area', () => {
  const h = harness();
  const base = { x: 100, y: 80, width: 1000, height: 700 };
  assert.deepEqual({ ...h.ctx.cascadeWindowBounds(base, h.displays, 72) }, {
    x: 172,
    y: 152,
    width: 1000,
    height: 700,
  });
  const clamped = h.ctx.cascadeWindowBounds({ x: 1200, y: 500, width: 1000, height: 700 }, h.displays, 500);
  assert.deepEqual({ ...clamped }, { x: 600, y: 160, width: 1000, height: 700 });
  assert.equal(clamped.x + clamped.width <= 1600, true);
  assert.equal(clamped.y + clamped.height <= 860, true);
  assert.deepEqual({ ...h.ctx.cascadeWindowBounds(null, [], 36) }, { x: 36, y: 36, width: 1440, height: 920 });
});

test('each window keeps its own zoom, bounds and state broadcasts', () => {
  const h = harness();
  const secondary = addSecondary(h, 2, { x: 300, y: 200, width: 1000, height: 700 });

  const snapshot = h.ctx.applyZoom(1.4, secondary);
  assert.equal(secondary.win.zoom, 1.4);
  assert.equal(snapshot.zoomFactor, 1.4);
  assert.equal(h.ctx.windowState.zoomFactor, 1.1, 'secondary zoom is not persisted as primary state');
  assert.equal(h.primaryWin.zoom, 1, 'secondary zoom never touches the primary renderer');
  assert.deepEqual(
    secondary.win.sent.map((entry) => entry.channel),
    ['window:state-changed'],
  );
  assert.equal(h.primaryWin.sent.length, 0);
  assert.equal(h.saves.length, 0);

  assert.equal(h.ctx.stepZoom(0.1, secondary).zoomFactor, 1.5);
  assert.equal(h.ctx.stepZoom(-0.2, h.primary).zoomFactor, 0.9);
  assert.equal(h.ctx.windowState.zoomFactor, 0.9);
  assert.equal(h.primaryWin.zoom, 0.9);
  assert.equal(h.saves.length, 1);

  h.ctx.setFullscreen(true, secondary);
  assert.equal(secondary.win.fullscreen, true);
  assert.equal(h.ctx.windowState.fullscreen, false);
  h.ctx.setAlwaysOnTop(true, h.primary);
  assert.equal(h.ctx.windowState.alwaysOnTop, true);
  assert.equal(secondary.win.alwaysOnTop, false);

  const before = { ...h.ctx.windowState.bounds };
  h.ctx.moveToNextDisplay(secondary);
  assert.deepEqual({ ...secondary.state.bounds }, { ...secondary.win.bounds });
  assert.deepEqual(h.ctx.windowState.bounds, before, 'moving a secondary window does not persist its bounds');
});

test('global state broadcasts reach every live window only', () => {
  const h = harness();
  const secondary = addSecondary(h, 2, { x: 300, y: 200, width: 1000, height: 700 });
  h.ctx.broadcastWindowStateToAll();
  assert.equal(h.primaryWin.sent.length, 1);
  assert.equal(secondary.win.sent.length, 1);

  secondary.win.destroyed = true;
  h.ctx.broadcastWindowStateToAll();
  assert.equal(h.primaryWin.sent.length, 2);
  assert.equal(secondary.win.sent.length, 1);
});

test('opening another window needs the live server and stops at the window cap', () => {
  const h = harness();
  assert.equal(h.ctx.openNewAppWindow().ok, false, 'no server URL yet');

  h.ctx.appUrl = 'http://127.0.0.1:4321/#token=abc';
  h.ctx.appBaseUrl = 'http://127.0.0.1:4321';
  const first = h.ctx.openNewAppWindow();
  assert.equal(first.ok, true);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].url, h.ctx.appUrl);
  assert.equal(h.created[0].origin, h.ctx.appBaseUrl);
  assert.equal(h.created[0].options.secondary, true);
  assert.deepEqual({ ...h.created[0].options.bounds }, { x: 136, y: 116, width: 1000, height: 700 });

  h.ctx.openNewAppWindow();
  h.ctx.openNewAppWindow();
  assert.equal(h.created.length, 3);
  assert.equal(h.created[2].options.bounds.x, 100 + 36 * 3);

  const capped = h.ctx.openNewAppWindow();
  assert.equal(capped.ok, true);
  assert.equal(capped.reused, true);
  assert.equal(h.created.length, 3, 'the cap reuses the newest extra window');
  assert.equal(h.created[2].record.win.focused, true);
});
