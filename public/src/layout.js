/** Pure split-layout tree helpers. A leaf is { type:'leaf', paneId }; a split is
 * { type:'split', dir:'row'|'col', ratio:0..1, a:Node, b:Node }. */

export function leaf(paneId) {
  return { type: 'leaf', paneId };
}

export function split(dir, a, b, ratio = 0.5) {
  return { type: 'split', dir: dir === 'col' ? 'col' : 'row', ratio, a, b };
}

export function isLeaf(node) {
  return Boolean(node) && node.type === 'leaf' && typeof node.paneId === 'string';
}

export function isSplit(node) {
  return Boolean(node) && node.type === 'split' && (node.dir === 'row' || node.dir === 'col');
}

export function isValidLayoutNode(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 32) return false;
  if (node.type === 'leaf') return typeof node.paneId === 'string' && node.paneId.length > 0;
  if (node.type !== 'split') return false;
  if (node.dir !== 'row' && node.dir !== 'col') return false;
  if (!Number.isFinite(node.ratio)) return false;
  return isValidLayoutNode(node.a, depth + 1) && isValidLayoutNode(node.b, depth + 1);
}

export function collectPaneIds(node, out = []) {
  if (!node) return out;
  if (node.type === 'leaf') {
    out.push(node.paneId);
  } else if (node.type === 'split') {
    collectPaneIds(node.a, out);
    collectPaneIds(node.b, out);
  }
  return out;
}

export function findLeaf(node, paneId) {
  if (!node) return null;
  if (node.type === 'leaf') return node.paneId === paneId ? node : null;
  return findLeaf(node.a, paneId) || findLeaf(node.b, paneId);
}

export function firstLeaf(node) {
  if (!node) return null;
  if (node.type === 'leaf') return node;
  return firstLeaf(node.a) || firstLeaf(node.b);
}

export function swapPaneIds(root, firstId, secondId) {
  if (!root || !firstId || !secondId || firstId === secondId) return root;
  if (!findLeaf(root, firstId) || !findLeaf(root, secondId)) return root;
  const visit = (node) => {
    if (node.type === 'leaf') {
      if (node.paneId === firstId) return { ...node, paneId: secondId };
      if (node.paneId === secondId) return { ...node, paneId: firstId };
      return node;
    }
    const a = visit(node.a);
    const b = visit(node.b);
    return a === node.a && b === node.b ? node : { ...node, a, b };
  };
  return visit(root);
}

/**
 * Replace a target leaf and widen the ancestor path as needed so the target's
 * subtree keeps at least its fair share by leaf count.
 */
function replaceLeafRebalanced(root, targetId, replacement) {
  if (!root) return root;
  if (root.type === 'leaf') return root.paneId === targetId ? replacement : root;
  if (findLeaf(root.a, targetId)) {
    const a = replaceLeafRebalanced(root.a, targetId, replacement);
    return rebalanceInsertedSplit(root, a, root.b, true);
  }
  const b = replaceLeafRebalanced(root.b, targetId, replacement);
  return rebalanceInsertedSplit(root, root.a, b, false);
}

/**
 * Move a pane relative to another pane's edge:
 * left/right split horizontally, top/bottom split vertically.
 * Center (or any other value) swaps the two panes.
 * Edge moves use the same ancestor rebalancing as inserting a new pane.
 */
export function movePane(root, sourceId, targetId, position = 'right') {
  if (!root || !sourceId || !targetId || sourceId === targetId) return root;
  if (!findLeaf(root, sourceId) || !findLeaf(root, targetId)) return root;
  const withoutSource = removePane(root, sourceId);
  if (!withoutSource) return root;
  if (!findLeaf(withoutSource, targetId)) return root;
  if (position === 'center') return swapPaneIds(root, sourceId, targetId);
  const sourceLeaf = leaf(sourceId);
  const targetLeaf = leaf(targetId);
  let replacement;
  if (position === 'left') replacement = split('row', sourceLeaf, targetLeaf, 0.5);
  else if (position === 'right') replacement = split('row', targetLeaf, sourceLeaf, 0.5);
  else if (position === 'top') replacement = split('col', sourceLeaf, targetLeaf, 0.5);
  else if (position === 'bottom') replacement = split('col', targetLeaf, sourceLeaf, 0.5);
  else return swapPaneIds(root, sourceId, targetId);
  return replaceLeafRebalanced(withoutSource, targetId, replacement);
}

/** Combine two layouts side by side, weighting each side by live leaf count. */
export function appendLayout(existing, addition, dir = 'row') {
  if (!existing) return addition || null;
  if (!addition) return existing;
  const leftCount = countLeaves(existing);
  const rightCount = countLeaves(addition);
  const total = leftCount + rightCount;
  return split(dir, existing, addition, total > 0 ? clampRatio(leftCount / total) : 0.5);
}

export function rightmostLeaf(node) {
  if (!node) return null;
  if (node.type === 'leaf') return node;
  return rightmostLeaf(node.b) || rightmostLeaf(node.a);
}

export function clampRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0.12, Math.min(0.88, n));
}

function countLeaves(node) {
  if (!node) return 0;
  if (node.type === 'leaf') return 1;
  if (node.type !== 'split') return 0;
  return countLeaves(node.a) + countLeaves(node.b);
}

function rebalanceInsertedSplit(node, a, b, targetInA) {
  const countA = countLeaves(a);
  const countB = countLeaves(b);
  const total = countA + countB;
  let ratio = Number.isFinite(node.ratio) ? node.ratio : 0.5;
  if (total > 0) {
    const fairRatio = countA / total;
    // Keep the target side at or above its fair share of the subtree. Custom
    // ratios that already give it enough room stay untouched.
    if (targetInA ? ratio < fairRatio : ratio > fairRatio) ratio = fairRatio;
  }
  return { ...node, a, b, ratio };
}

/**
 * Return a new tree with `newPaneId` split beside `targetPaneId`.
 * Ancestor splits are widened only as needed so the target's subtree gets at
 * least its fair share by leaf count: adding a third pane to a 50/50 row
 * yields three equal widths instead of 50/25/25, while a custom 30/70 split
 * stays 30/35/35.
 */
export function splitPane(root, targetPaneId, newPaneId, dir = 'row') {
  if (!root) return leaf(newPaneId);
  if (!findLeaf(root, targetPaneId)) {
    return splitPane(root, rightmostLeaf(root)?.paneId, newPaneId, dir);
  }
  const nextDir = dir === 'col' ? 'col' : 'row';
  const replacement = split(nextDir, leaf(targetPaneId), leaf(newPaneId), 0.5);
  return replaceLeafRebalanced(root, targetPaneId, replacement);
}

/** Return a new tree with the pane removed; empty splits collapse. */
export function removePane(root, paneId) {
  if (!root) return null;
  if (root.type === 'leaf') return root.paneId === paneId ? null : root;
  const a = removePane(root.a, paneId);
  const b = removePane(root.b, paneId);
  if (!a) return b;
  if (!b) return a;
  if (a === root.a && b === root.b) return root;
  return { ...root, a, b };
}

/** Remove leaves not present in `validIds`. */
export function pruneLayout(root, validIds, seen = new Set()) {
  const valid = validIds instanceof Set ? validIds : new Set(validIds);
  if (!root) return null;
  if (root.type === 'leaf') {
    if (!valid.has(root.paneId) || seen.has(root.paneId)) return null;
    seen.add(root.paneId);
    return root;
  }
  const a = pruneLayout(root.a, valid, seen);
  const b = pruneLayout(root.b, valid, seen);
  if (!a) return b;
  if (!b) return a;
  if (a === root.a && b === root.b) return root;
  return { ...root, a, b };
}

function combineRow(nodes, weights = nodes.map(() => 1)) {
  if (!nodes.length) return null;
  if (nodes.length === 1) return nodes[0];
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const [head, ...rest] = nodes;
  const restWeights = weights.slice(1);
  return split('row', head, combineRow(rest, restWeights), total > 0 ? weights[0] / total : 1 / nodes.length);
}

function stackColumn(ids) {
  if (ids.length === 1) return leaf(ids[0]);
  return split('col', leaf(ids[0]), stackColumn(ids.slice(1)), 1 / ids.length);
}

/**
 * Build a balanced layout:
 * - 3 panes: 3 equal columns (transposed to 3 rows on portrait viewports by the client),
 * - 6 panes: 3 columns x 2 rows,
 * - 2/4/5 panes: 2 columns with the panes distributed evenly so every pane gets the same area,
 * - 7+ panes: balanced multi-column grid (3 columns for 7-9, 4 columns for 10-16).
 */
export function buildDefaultLayout(paneIds) {
  const ids = Array.from(paneIds || []);
  if (!ids.length) return null;
  if (ids.length === 1) return leaf(ids[0]);
  if (ids.length === 3) return combineRow(ids.map((id) => leaf(id)), [1, 1, 1]);
  if (ids.length === 6) {
    const columns = [stackColumn(ids.slice(0, 2)), stackColumn(ids.slice(2, 4)), stackColumn(ids.slice(4, 6))];
    return combineRow(columns, [2, 2, 2]);
  }
  if (ids.length > 6) {
    const colCount = Math.ceil(Math.sqrt(ids.length));
    const base = Math.floor(ids.length / colCount);
    const extra = ids.length % colCount;
    const columns = [];
    const weights = [];
    let offset = 0;
    for (let i = 0; i < colCount; i += 1) {
      const count = base + (i < extra ? 1 : 0);
      columns.push(stackColumn(ids.slice(offset, offset + count)));
      weights.push(count);
      offset += count;
    }
    return combineRow(columns, weights);
  }
  const leftCount = Math.floor(ids.length / 2);
  const rightCount = ids.length - leftCount;
  const columns = [stackColumn(ids.slice(0, leftCount)), stackColumn(ids.slice(leftCount))];
  return combineRow(columns, [leftCount, rightCount]);
}

/**
 * Reconcile a saved layout with the server's live pane ids:
 *  - invalid saved layout -> null (caller builds default)
 *  - drop missing panes, collapse empty splits
 *  - add missing panes by splitting the rightmost leaf to the right
 */
export function reconcileLayout(saved, paneIds) {
  const ids = Array.from(paneIds || []);
  const idSet = new Set(ids);
  if (!saved || !isValidLayoutNode(saved)) {
    return ids.length ? buildDefaultLayout(ids) : null;
  }
  let root = pruneLayout(saved, idSet);
  if (!root) return ids.length ? buildDefaultLayout(ids) : null;
  const present = new Set(collectPaneIds(root));
  for (const id of ids) {
    if (present.has(id)) continue;
    const target = rightmostLeaf(root);
    root = target ? splitPane(root, target.paneId, id, 'row') : leaf(id);
    present.add(id);
  }
  return root;
}

/** Walk up the layout path to a pane: returns array of {split, side}. */
export function findPanePath(root, paneId, trail = []) {
  if (!root) return null;
  if (root.type === 'leaf') return root.paneId === paneId ? trail : null;
  return (
    findPanePath(root.a, paneId, [...trail, { split: root, side: 'a' }]) ||
    findPanePath(root.b, paneId, [...trail, { split: root, side: 'b' }])
  );
}
