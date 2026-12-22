import test from 'node:test';
import assert from 'node:assert/strict';
import {
  leaf,
  split,
  isValidLayoutNode,
  collectPaneIds,
  findLeaf,
  splitPane,
  movePane,
  appendLayout,
  removePane,
  pruneLayout,
  buildDefaultLayout,
  reconcileLayout,
  clampRatio,
  swapPaneIds,
} from '../public/src/layout.js';

test('buildDefaultLayout balances 1..6 panes with 2-3 columns', () => {
  for (let n = 1; n <= 6; n++) {
    const ids = Array.from({ length: n }, (_, i) => `p${i + 1}`);
    const tree = buildDefaultLayout(ids);
    assert.ok(isValidLayoutNode(tree));
    assert.deepEqual(collectPaneIds(tree).sort(), ids.slice().sort());
  }
  const six = buildDefaultLayout(['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(six.type, 'split');
  assert.equal(six.dir, 'row');
  assert.equal(six.a.dir, 'col');
  assert.equal(six.b.a.dir, 'col');
  assert.equal(six.b.b.dir, 'col');
});

function leafAreas(node, weight = 1, out = {}) {
  if (!node) return out;
  if (node.type === 'leaf') {
    out[node.paneId] = weight;
    return out;
  }
  leafAreas(node.a, weight * node.ratio, out);
  leafAreas(node.b, weight * (1 - node.ratio), out);
  return out;
}

test('splitPane widens ancestors so a third pane keeps equal area', () => {
  const root = split('row', leaf('a'), leaf('b'), 0.5);
  const next = splitPane(root, 'b', 'c', 'row');
  assert.deepEqual(collectPaneIds(next), ['a', 'b', 'c']);
  const areas = leafAreas(next);
  for (const id of ['a', 'b', 'c']) assert.ok(Math.abs(areas[id] - 1 / 3) < 1e-9);

  const custom = split('row', leaf('a'), leaf('b'), 0.3);
  const customNext = splitPane(custom, 'b', 'c', 'row');
  assert.equal(customNext.ratio, 0.3);
  assert.deepEqual(leafAreas(customNext), { a: 0.3, b: 0.35, c: 0.35 });
});

test('appendLayout combines existing and added layouts with fair leaf weights', () => {
  const existing = buildDefaultLayout(['a']);
  const addition = buildDefaultLayout(['b', 'c']);
  const merged = appendLayout(existing, addition);
  assert.equal(merged.dir, 'row');
  const areas = leafAreas(merged);
  for (const id of ['a', 'b', 'c']) assert.ok(Math.abs(areas[id] - 1 / 3) < 1e-9);
  assert.equal(appendLayout(null, addition), addition);
  assert.equal(appendLayout(existing, null), existing);
});

test('movePane rebalances ancestor splits when moving a pane to an edge', () => {
  const root = buildDefaultLayout(['a', 'b', 'c']);
  const moved = movePane(root, 'a', 'c', 'right');
  assert.deepEqual(collectPaneIds(moved), ['b', 'c', 'a']);
  const areas = leafAreas(moved);
  for (const id of ['b', 'c', 'a']) assert.ok(Math.abs(areas[id] - 1 / 3) < 1e-9);
  assert.deepEqual(collectPaneIds(root), ['a', 'b', 'c']);

  const vertical = movePane(buildDefaultLayout(['a', 'b']), 'a', 'b', 'bottom');
  assert.equal(vertical.dir, 'col');
  assert.deepEqual(collectPaneIds(vertical), ['b', 'a']);
  assert.equal(vertical.ratio, 0.5);

  const swapped = movePane(root, 'a', 'c', 'center');
  assert.deepEqual(collectPaneIds(swapped), ['c', 'b', 'a']);
  assert.equal(swapped.ratio, root.ratio);
});

test('splitPane replaces the target leaf with a 50/50 split, preserving other ratios', () => {
  const root = split('row', leaf('a'), leaf('b'), 0.3);
  const next = splitPane(root, 'b', 'c', 'col');
  assert.deepEqual(collectPaneIds(next), ['a', 'b', 'c']);
  assert.equal(next.ratio, 0.3);
  assert.equal(next.a.paneId, 'a');
  assert.equal(next.b.dir, 'col');
  assert.equal(next.b.ratio, 0.5);
  assert.ok(findLeaf(next, 'c'));
  // original tree is untouched (immutable helper)
  assert.deepEqual(collectPaneIds(root), ['a', 'b']);
});

test('removePane collapses the parent split and preserves the sibling', () => {
  const root = split('row', leaf('a'), split('col', leaf('b'), leaf('c'), 0.4), 0.6);
  const withoutB = removePane(root, 'b');
  assert.deepEqual(collectPaneIds(withoutB), ['a', 'c']);
  assert.equal(withoutB.ratio, 0.6);
  assert.equal(withoutB.b.paneId, 'c');
  const withoutC = removePane(withoutB, 'c');
  assert.deepEqual(collectPaneIds(withoutC), ['a']);
  assert.equal(withoutC.paneId, 'a');
  assert.equal(removePane(withoutC, 'a'), null);
});

test('pruneLayout drops dead panes and returns null when nothing remains', () => {
  const root = split('row', leaf('a'), split('col', leaf('b'), leaf('c')));
  assert.deepEqual(collectPaneIds(pruneLayout(root, new Set(['a', 'c']))), ['a', 'c']);
  assert.equal(pruneLayout(root, new Set()), null);
});

test('reconcileLayout adopts new panes and drops removed ones', () => {
  const saved = split('row', leaf('p1'), split('col', leaf('p2'), leaf('p3')), 0.4);
  const next = reconcileLayout(saved, ['p1', 'p3', 'p4']);
  assert.deepEqual(collectPaneIds(next).sort(), ['p1', 'p3', 'p4']);
  assert.ok(findLeaf(next, 'p4'));
  assert.equal(findLeaf(next, 'p2'), null);
  // stays at or below the 6 pane cap when given a valid list
  const many = reconcileLayout(saved, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  assert.equal(collectPaneIds(many).length, 6);
  assert.ok(isValidLayoutNode(many));
});

test('reconcileLayout recovers from corrupt or missing saved layouts', () => {
  assert.equal(reconcileLayout(null, []), null);
  assert.deepEqual(collectPaneIds(reconcileLayout(null, ['p1', 'p2'])), ['p1', 'p2']);
  assert.deepEqual(collectPaneIds(reconcileLayout({ type: 'split', dir: 'row', ratio: 0.5 }, ['p1'])), ['p1']);
  assert.equal(isValidLayoutNode({ type: 'split', dir: 'diagonal', ratio: 0.5, a: leaf('a'), b: leaf('b') }), false);
});

test('reconcileLayout removes duplicate pane leaves and restores missing panes once', () => {
  const saved = split('row', leaf('p1'), leaf('p1'));
  const layout = reconcileLayout(saved, ['p1', 'p2']);
  assert.deepEqual(collectPaneIds(layout), ['p1', 'p2']);
});

test('clampRatio bounds draggable sizes', () => {
  assert.equal(clampRatio(-5), 0.12);
  assert.equal(clampRatio(2), 0.88);
  assert.equal(clampRatio(0.5), 0.5);
  assert.equal(clampRatio(Number.NaN), 0.5);
});

test('swapPaneIds exchanges two leaves while keeping tree structure and ratios', () => {
  const root = split('row', leaf('a'), split('col', leaf('b'), leaf('c'), 0.4), 0.6);
  const swapped = swapPaneIds(root, 'a', 'c');
  assert.deepEqual(collectPaneIds(swapped), ['c', 'b', 'a']);
  assert.equal(swapped.ratio, 0.6);
  assert.equal(swapped.b.ratio, 0.4);
  assert.deepEqual(collectPaneIds(root), ['a', 'b', 'c']);
  assert.equal(swapPaneIds(root, 'a', 'missing'), root);
  assert.equal(swapPaneIds(root, 'a', 'a'), root);
});
