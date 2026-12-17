import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findPaneSearchMatches,
  formatPaneHtml,
  formatPaneLog,
  formatPaneSearchResults,
  formatReplayHtml,
  sanitizeExportFilename,
  xtermPaletteColor,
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

test('formatPaneHtml emits colored, escaped spans and replay HTML safely embeds frames', () => {
  assert.equal(xtermPaletteColor(16), '#000000');
  assert.equal(xtermPaletteColor(231), '#ffffff');
  assert.equal(xtermPaletteColor(232), '#080808');
  assert.equal(xtermPaletteColor(255), '#eeeeee');
  const html = formatPaneHtml({
    lines: [
      {
        number: 1,
        runs: [
          { text: 'red ', fg: '#cd3131', bold: true },
          { text: '<script>&', bg: '#223344', underline: true },
        ],
      },
    ],
    title: 'pwsh <1>',
    projectPath: 'D:/app',
    exportedAt: new Date('2026-01-02T03:04:05Z'),
  });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /color:#cd3131/);
  assert.match(html, /background:#223344/);
  assert.match(html, /font-weight:700/);
  assert.match(html, /&lt;script&gt;&amp;/);
  assert.equal(html.includes('<script>&'), false);
  assert.match(html, /pwsh &lt;1&gt;/);

  const replay = formatReplayHtml({
    frames: [
      { t: 0, text: 'line one' },
      { t: 1500, text: 'line two </script><x>' },
    ],
    title: 'replay',
    projectPath: 'D:/app',
    exportedAt: new Date('2026-01-02T03:04:05Z'),
  });
  assert.match(replay, /id="play"/);
  assert.match(replay, /line two/);
  assert.equal(replay.includes('"text":"line two </script>'), false);
  assert.match(replay, /\\u003c\/script\\u003e/);
  assert.match(replay, /max="1500"/);
});

test('sanitizeExportFilename removes illegal characters and appends extension', () => {
  assert.equal(sanitizeExportFilename('proj/终端:1?*.log', '.log'), 'proj-终端-1-.log');
  assert.equal(sanitizeExportFilename('report', '.txt'), 'report.txt');
  assert.equal(sanitizeExportFilename('report.txt', '.txt'), 'report.txt');
  assert.equal(sanitizeExportFilename('   ', '.log'), 'agentsplit-export.log');
});
