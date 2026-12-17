import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findPaneSearchMatches,
  formatPaneLog,
  formatPaneSearchResults,
  sanitizeExportFilename,
} from '../public/src/terminal-export.js';

test('formatPaneLog writes header and trims trailing blank buffer lines', () => {
  const output = formatPaneLog({
    lines: [
      { number: 1, text: 'first line' },
      { number: 2, text: 'second line' },
      { number: 3, text: '  ' },
    ],
    title: '终端 2',
    projectPath: 'D:/work/app',
    exportedAt: new Date('2026-01-02T03:04:05Z'),
  });
  assert.match(output, /^# AgentSplit 终端导出/);
  assert.match(output, /# 窗格: 终端 2/);
  assert.match(output, /# 工程: D:\/work\/app/);
  assert.match(output, /# 导出时间: 2026-01-02T03:04:05.000Z/);
  assert.match(output, /first line\nsecond line\n$/);
  assert.equal(output.includes('  \n'), false);
});

test('findPaneSearchMatches and formatPaneSearchResults are case-insensitive literal matches', () => {
  const lines = [
    { number: 1, text: 'Hello Error here' },
    { number: 2, text: 'no match' },
    { number: 3, text: 'another ERROR and error' },
  ];
  const matches = findPaneSearchMatches(lines, 'error');
  assert.deepEqual(matches.map((item) => item.number), [1, 3]);
  const output = formatPaneSearchResults({
    lines,
    query: 'error',
    title: 'build',
    projectPath: 'D:/work/app',
    exportedAt: new Date('2026-01-02T03:04:05Z'),
  });
  assert.match(output, /# 搜索词: error/);
  assert.match(output, /# 匹配行: 2/);
  assert.match(output, /1: Hello Error here\n3: another ERROR and error\n$/);
  assert.deepEqual(findPaneSearchMatches(lines, '   '), []);
});

test('sanitizeExportFilename removes illegal characters and appends extension', () => {
  assert.equal(sanitizeExportFilename('proj/终端:1?*.log', '.log'), 'proj-终端-1-.log');
  assert.equal(sanitizeExportFilename('report', '.txt'), 'report.txt');
  assert.equal(sanitizeExportFilename('report.txt', '.txt'), 'report.txt');
  assert.equal(sanitizeExportFilename('   ', '.log'), 'agentsplit-export.log');
});
