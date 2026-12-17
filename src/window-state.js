/** Pure helpers for window zoom, bounds persistence and multi-monitor placement. */

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.0;

export const ZOOM_MIN_FACTOR = ZOOM_MIN;
export const ZOOM_MAX_FACTOR = ZOOM_MAX;

export function clampZoom(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, n));
  return Math.round(clamped * 100) / 100;
}

export function normalizeWindowState(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let bounds = null;
  const b = input.bounds;
  if (
    b &&
    typeof b === 'object' &&
    Number.isFinite(Number(b.x)) &&
    Number.isFinite(Number(b.y)) &&
    Number.isFinite(Number(b.width)) &&
    Number.isFinite(Number(b.height))
  ) {
    const width = Math.max(400, Math.min(10000, Math.round(Number(b.width))));
    const height = Math.max(300, Math.min(10000, Math.round(Number(b.height))));
    bounds = {
      x: Math.round(Number(b.x)),
      y: Math.round(Number(b.y)),
      width,
      height,
    };
  }
  return {
    zoomFactor: clampZoom(input.zoomFactor, 1),
    fullscreen: Boolean(input.fullscreen),
    alwaysOnTop: Boolean(input.alwaysOnTop),
    globalShortcuts: Boolean(input.globalShortcuts),
    bounds,
  };
}

export function intersectionArea(a, b) {
  if (!a || !b) return 0;
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

/** Require a meaningful chunk of the saved window to overlap a display work area. */
export function boundsVisibleOnDisplays(bounds, displays) {
  if (!bounds || !Array.isArray(displays) || !displays.length) return false;
  return displays.some((display) => {
    const area = display.workArea || display.bounds;
    if (!area) return false;
    const overlap = intersectionArea(bounds, area);
    const minWidth = Math.min(160, bounds.width);
    const minHeight = Math.min(80, bounds.height);
    return overlap >= minWidth * minHeight;
  });
}

export function centeredBounds(width, height, workArea) {
  const area = workArea || { x: 0, y: 0, width: 1440, height: 920 };
  const w = Math.max(400, Math.min(area.width, Math.round(width)));
  const h = Math.max(300, Math.min(area.height, Math.round(height)));
  return {
    x: Math.round(area.x + (area.width - w) / 2),
    y: Math.round(area.y + (area.height - h) / 2),
    width: w,
    height: h,
  };
}

export function primaryWorkArea(displays) {
  if (!Array.isArray(displays) || !displays.length) return { x: 0, y: 0, width: 1440, height: 920 };
  const primary = displays.find((display) => display.primary) || displays[0];
  return primary.workArea || primary.bounds || { x: 0, y: 0, width: 1440, height: 920 };
}

export function initialBounds(savedBounds, displays, defaults = { width: 1440, height: 920 }) {
  if (savedBounds && boundsVisibleOnDisplays(savedBounds, displays)) return savedBounds;
  return centeredBounds(defaults.width, defaults.height, primaryWorkArea(displays));
}

export function nextDisplayBounds(currentBounds, displays) {
  if (!Array.isArray(displays) || !displays.length) return null;
  const bounds = currentBounds || { x: 0, y: 0, width: 1440, height: 920 };
  let currentIndex = 0;
  let bestOverlap = -1;
  displays.forEach((display, index) => {
    const area = display.workArea || display.bounds;
    if (!area) return;
    const overlap = intersectionArea(bounds, area);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      currentIndex = index;
    }
  });
  const nextIndex = displays.length > 1 ? (currentIndex + 1) % displays.length : 0;
  const next = displays[nextIndex];
  return centeredBounds(bounds.width, bounds.height, next.workArea || next.bounds);
}

export function resetBounds(displays, defaults = { width: 1440, height: 920 }) {
  return centeredBounds(defaults.width, defaults.height, primaryWorkArea(displays));
}
