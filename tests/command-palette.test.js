import test from 'node:test';
import assert from 'node:assert/strict';
import { filterCommandPalette, fuzzyMatchScore } from '../public/src/command-palette.js';

const ITEMS = [
  { id: 'settings', title: '设置', hint: '打开设置中心', keywords: 'settings preferences 配置' },
  { id: 'search-pane', title: '搜索当前窗格', hint: '在终端回滚缓冲区中搜索', keywords: 'search find terminal 搜索' },
  { id: 'search-all', title: '在所有窗格中搜索', hint: '搜索所有窗格回滚缓冲区', keywords: 'search all panes global 搜索' },
  { id: 'new-shell', title: '新建 Shell 窗格', hint: '打开系统 Shell', keywords: 'new shell terminal 新建 终端' },
  { id: 'restart', title: '重启当前窗格', hint: '重启聚焦窗格的进程', keywords: 'restart pane reload' },
];

test('filterCommandPalette ranks title matches above hint/keyword matches', () => {
  assert.deepEqual(
    filterCommandPalette(ITEMS, '设置').map((item) => item.id),
    ['settings'],
  );
  const all = filterCommandPalette(ITEMS, 'search');
  assert.deepEqual(
    all.map((item) => item.id),
    ['search-pane', 'search-all'],
    'matches in original order when scores tie',
  );
  const token = filterCommandPalette(ITEMS, '窗格 搜索');
  assert.equal(token[0].id, 'search-pane');
  assert.ok(token.some((item) => item.id === 'search-all'));
});

test('filterCommandPalette supports subsequences, empty queries and limit', () => {
  assert.ok(fuzzyMatchScore('Search current pane', 'srch') > 0);
  assert.equal(fuzzyMatchScore('Search current pane', 'zzz'), 0);
  const fuzzy = filterCommandPalette(ITEMS, 'rst');
  assert.ok(fuzzy.some((item) => item.id === 'restart'));
  assert.deepEqual(filterCommandPalette(ITEMS, '   ').map((item) => item.id), ITEMS.map((item) => item.id));
  assert.equal(filterCommandPalette(ITEMS, 'search', 1).length, 1);
  assert.deepEqual(filterCommandPalette(ITEMS, 'definitely-missing'), []);
});
