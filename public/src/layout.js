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

function replaceLeaf(root, targetId, replacement) {
  if (!root) return root;
  if (root.type === 'leaf') return root.paneId === targetId ? replacement : root;
  const a = replaceLeaf(root.a, targetId, replacement);
  const b = replaceLeaf(root.b, targetId, replacement);
  return a === root.a && b === root.b ? root : { ...root, a, b };
}

/**
 * Move a pane relative to another pane's edge:
 * left/right split horizontally, top/bottom split vertically.
 * Center (or any other value) swaps the two panes.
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
  return replaceLeaf(withoutSource, targetId, replacement);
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

/** Return a new tree with `newPaneId` split beside `targetPaneId`. */
export function splitPane(root, targetPaneId, newPaneId, dir = 'row') {
  if (!root) return leaf(newPaneId);
  if (!findLeaf(root, targetPaneId)) {
    return splitPane(root, rightmostLeaf(root)?.paneId, newPaneId, dir);
  }
  const visit = (node) => {
    if (node.type === 'leaf') {
      if (node.paneId !== targetPaneId) return node;
      return split(dir, leaf(node.paneId), leaf(newPaneId), 0.5);
    }
    return { ...node, a: visit(node.a), b: visit(node.b) };
  };
  return visit(root);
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
export function pruneLayout(root, validIds) {
  const valid = validIds instanceof Set ? validIds : new Set(validIds);
  if (!root) return null;
  if (root.type === 'leaf') return valid.has(root.paneId) ? root : null;
  const a = pruneLayout(root.a, valid);
  const b = pruneLayout(root.b, valid);
  if (!a) return b;
  if (!b) return a;
  if (a === root.a && b === root.b) return root;
  return { ...root, a, b };
}

function combineRow(nodes) {
  if (!nodes.length) return null;
  if (nodes.length === 1) return nodes[0];
  const [head, ...rest] = nodes;
  return split('row', head, combineRow(rest), 1 / nodes.length);
}

/**
 * Build a balanced grid-like layout: 2 columns when there are 2-4 panes,
 * 3 columns (top/bottom in each) for 5-6 panes.
 */
export function buildDefaultLayout(paneIds) {
  const ids = Array.from(paneIds || []);
  if (!ids.length) return null;
  if (ids.length === 1) return leaf(ids[0]);
  const columns = [];
  for (let i = 0; i < ids.length; i += 2) {
    if (i + 1 < ids.length) columns.push(split('col', leaf(ids[i]), leaf(ids[i + 1]), 0.5));
    else columns.push(leaf(ids[i]));
  }
  return combineRow(columns);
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
