import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampZoom,
  normalizeWindowState,
  boundsVisibleOnDisplays,
  initialBounds,
  nextDisplayBounds,
  resetBounds,
  ZOOM_MIN_FACTOR,
  ZOOM_MAX_FACTOR,
} from '../src/window-state.js';

const displays = [
  {
    id: 1,
    primary: true,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  },
  {
    id: 2,
    primary: false,
    bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
    workArea: { x: 1920, y: 0, width: 2560, height: 1400 },
  },
];

test('clampZoom clamps and rounds values into the supported range', () => {
  assert.equal(clampZoom(1.25), 1.25);
  assert.equal(clampZoom(0.1), ZOOM_MIN_FACTOR);
  assert.equal(clampZoom(99), ZOOM_MAX_FACTOR);
  assert.equal(clampZoom('1.234'), 1.23);
  assert.equal(clampZoom('bad'), 1);
  assert.equal(clampZoom(undefined, 1.5), 1.5);
});

test('normalizeWindowState sanitizes persisted fields and bounds', () => {
  const state = normalizeWindowState({
    zoomFactor: 9,
    fullscreen: 1,
    alwaysOnTop: true,
    globalShortcuts: 'yes',
    bounds: { x: 10.4, y: -5.6, width: 10, height: 999999 },
  });
  assert.equal(state.zoomFactor, 2);
  assert.equal(state.fullscreen, true);
  assert.equal(state.alwaysOnTop, true);
  assert.equal(state.globalShortcuts, true);
  assert.deepEqual(state.bounds, { x: 10, y: -6, width: 400, height: 10000 });

  assert.deepEqual(normalizeWindowState(null), {
    zoomFactor: 1,
    fullscreen: false,
    alwaysOnTop: false,
    globalShortcuts: false,
    bounds: null,
  });
  assert.equal(normalizeWindowState({ bounds: { x: 'bad', y: 0, width: 800, height: 600 } }).bounds, null);
});

test('initialBounds keeps visible saved bounds and recenters off-screen ones', () => {
  const visible = { x: 100, y: 80, width: 1200, height: 800 };
  assert.deepEqual(initialBounds(visible, displays), visible);
  assert.equal(boundsVisibleOnDisplays(visible, displays), true);

  const offscreen = { x: 9000, y: 9000, width: 1200, height: 800 };
  assert.equal(boundsVisibleOnDisplays(offscreen, displays), false);
  const recovered = initialBounds(offscreen, displays);
  assert.deepEqual(recovered, { x: 240, y: 60, width: 1440, height: 920 });
  assert.equal(initialBounds(offscreen, displays, { width: 9999, height: 9999 }).width, 1920);
});

test('nextDisplayBounds cycles monitors and clamps to the target work area', () => {
  const onPrimary = { x: 100, y: 100, width: 1400, height: 900 };
  const next = nextDisplayBounds(onPrimary, displays);
  assert.equal(next.width, 1400);
  assert.equal(next.height, 900);
  assert.equal(next.x, 1920 + Math.round((2560 - 1400) / 2));
  assert.equal(next.y, Math.round((1400 - 900) / 2));

  const back = nextDisplayBounds(next, displays);
  assert.equal(back.x, Math.round((1920 - 1400) / 2));
  assert.equal(back.y, Math.round((1040 - 900) / 2));

  const huge = nextDisplayBounds({ x: 0, y: 0, width: 5000, height: 4000 }, [displays[1]]);
  assert.equal(huge.width, 2560);
  assert.equal(huge.height, 1400);
  assert.equal(nextDisplayBounds(onPrimary, []), null);
});

test('resetBounds centers on the primary display with clamped size', () => {
  assert.deepEqual(resetBounds(displays), { x: 240, y: 60, width: 1440, height: 920 });
  assert.deepEqual(resetBounds(displays, { width: 5000, height: 5000 }), {
    x: 0,
    y: 0,
    width: 1920,
    height: 1040,
  });
});
