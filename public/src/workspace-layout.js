import { buildDefaultLayout, clampRatio, collectPaneIds } from './layout.js';

export const MIN_SPLIT_PANE_WIDTH = 180;
export const MIN_SPLIT_PANE_HEIGHT = 110;
export const SPLIT_SASH_SIZE = 6;

export function transposeLayoutNode(node) {
  if (!node || node.type === 'leaf') return node;
  return {
    ...node,
    dir: node.dir === 'row' ? 'col' : 'row',
    a: transposeLayoutNode(node.a),
    b: transposeLayoutNode(node.b),
  };
}

export function layoutLeafMetrics(node, width, height, out = []) {
  if (!node) return out;
  if (node.type === 'leaf') {
    out.push({ paneId: node.paneId, width, height });
    return out;
  }
  const ratio = clampRatio(node.ratio);
  if (node.dir === 'col') {
    const usable = Math.max(0, height - SPLIT_SASH_SIZE);
    layoutLeafMetrics(node.a, width, usable * ratio, out);
    layoutLeafMetrics(node.b, width, usable * (1 - ratio), out);
  } else {
    const usable = Math.max(0, width - SPLIT_SASH_SIZE);
    layoutLeafMetrics(node.a, usable * ratio, height, out);
    layoutLeafMetrics(node.b, usable * (1 - ratio), height, out);
  }
  return out;
}

export function layoutFitScore(node, width, height) {
  if (!node || !(width > 0) || !(height > 0)) return 0;
  let worst = Infinity;
  for (const leaf of layoutLeafMetrics(node, width, height)) {
    if (!(leaf.width > 0) || !(leaf.height > 0)) return 0;
    worst = Math.min(worst, leaf.width / MIN_SPLIT_PANE_WIDTH, leaf.height / MIN_SPLIT_PANE_HEIGHT);
  }
  return Number.isFinite(worst) ? worst : 0;
}

/**
 * Nested same-direction splits shrink panes exponentially (50% -> 25% -> 12.5% ...).
 * If a layout would produce panes below a usable size, rebalance it into an equal-area
 * layout (or its transpose, whichever fits the current workspace aspect better).
 */
export function fitLayoutToWorkspaceSize(node, width, height) {
  if (!node || node.type === 'leaf') return node;
  const ids = collectPaneIds(node);
  if (ids.length < 2) return node;
  if (!(width > 0) || !(height > 0)) return node;
  const currentScore = layoutFitScore(node, width, height);
  if (currentScore >= 1) return node;
  const balanced = buildDefaultLayout(ids);
  const transposed = transposeLayoutNode(balanced);
  const preferred = width >= height ? balanced : transposed;
  const fallback = width >= height ? transposed : balanced;
  const preferredScore = layoutFitScore(preferred, width, height);
  if (preferredScore >= 1) return preferred;
  const fallbackScore = layoutFitScore(fallback, width, height);
  if (fallbackScore >= 1) return fallback;
  const candidates = [
    { layout: node, score: currentScore },
    { layout: preferred, score: preferredScore },
    { layout: fallback, score: fallbackScore },
  ];
  let best = candidates[0];
  for (const candidate of candidates.slice(1)) {
    if (candidate.score > best.score + 1e-9) best = candidate;
  }
  return best.layout;
}
