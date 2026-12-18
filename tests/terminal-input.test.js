import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteShellPath,
  joinDroppedPaths,
  findFileLinks,
  displayWidth,
  displayColumn,
  resolveFileLink,
  isMultilinePasteText,
  summarizePasteText,
} from '../public/src/terminal-input.js';

test('quoteShellPath quotes paths per platform and shell', () => {
  assert.equal(
    quoteShellPath('C:\\Users\\me\\file.txt', { platform: 'win32', shellKind: 'powershell' }),
    'C:\\Users\\me\\file.txt',
  );
  assert.equal(
    quoteShellPath("C:\\my dir\\it's.txt", { platform: 'win32', shellKind: 'powershell' }),
    "'C:\\my dir\\it''s.txt'",
  );
  assert.equal(
    quoteShellPath("C:\\my dir\\it's.txt", { platform: 'win32', shellKind: 'posix' }),
    "'C:\\my dir\\it'\\''s.txt'",
  );
  assert.equal(
    quoteShellPath('C:\\my dir\\file.txt', { platform: 'win32', shellKind: 'cmd' }),
    '"C:\\my dir\\file.txt"',
  );
  assert.equal(quoteShellPath('/tmp/a b.txt', { platform: 'linux', shellKind: 'posix' }), "'/tmp/a b.txt'");
  assert.equal(quoteShellPath("/tmp/it's.txt", { platform: 'linux' }), "'/tmp/it'\\''s.txt'");
  assert.equal(quoteShellPath('/tmp/a.txt', { platform: 'linux' }), '/tmp/a.txt');
  assert.equal(quoteShellPath('', {}), '');
  assert.equal(
    quoteShellPath('C:\\tmp\\a&calc.txt', { platform: 'win32', shellKind: 'cmd' }),
    '"C:\\tmp\\a&calc.txt"',
  );
  assert.equal(
    quoteShellPath('C:\\tmp\\100%.txt', { platform: 'win32', shellKind: 'powershell' }),
    "'C:\\tmp\\100%.txt'",
  );
  assert.equal(
    quoteShellPath('C:\\tmp\\a,b.txt', { platform: 'win32', shellKind: 'powershell' }),
    "'C:\\tmp\\a,b.txt'",
  );
});

test('multiline paste detection and summary preview', () => {
  assert.equal(isMultilinePasteText('echo one'), false);
  assert.equal(isMultilinePasteText('echo one\n'), true);
  assert.equal(isMultilinePasteText('echo one\r\necho two'), true);
  assert.equal(isMultilinePasteText(''), false);

  const single = summarizePasteText('echo one\n');
  assert.equal(single.lineCount, 1);
  assert.equal(single.trailingNewline, true);
  assert.match(single.preview, /^ 1 \| echo one$/);

  const many = summarizePasteText('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n');
  assert.equal(many.lineCount, 9);
  assert.equal(many.omitted, 1);
  assert.match(many.preview, /… 其余 1 行/);
  const longLine = summarizePasteText('x'.repeat(200), { maxChars: 20 });
  assert.match(longLine.preview, /…$/);
});

test('joinDroppedPaths joins multiple paths with a trailing space', () => {
  assert.equal(
    joinDroppedPaths(['/tmp/a.txt', '/tmp/b c.txt'], { platform: 'linux', shellKind: 'posix' }),
    "/tmp/a.txt '/tmp/b c.txt' ",
  );
  assert.equal(
    joinDroppedPaths(['C:\\a b.txt', 'C:\\c.txt'], { platform: 'win32', shellKind: 'cmd' }),
    '"C:\\a b.txt" C:\\c.txt ',
  );
  assert.equal(joinDroppedPaths([], {}), '');
  assert.equal(joinDroppedPaths(['', null], {}), '');
});

test('findFileLinks detects path references and ignores URLs and unrelated numbers', () => {
  const line = 'error at src/app.js:12:5 and C:\\Users\\me\\proj\\index.ts:7 and see https://example.com/a.js:1 also v1.2.3 and 10/20';
  const links = findFileLinks(line);
  assert.deepEqual(
    links.map((item) => ({ text: item.text, path: item.path, line: item.line, column: item.column })),
    [
      { text: 'src/app.js:12:5', path: 'src/app.js', line: 12, column: 5 },
      { text: 'C:\\Users\\me\\proj\\index.ts:7', path: 'C:\\Users\\me\\proj\\index.ts', line: 7, column: null },
    ],
  );
  assert.equal(links[0].start, 'error at '.length);
  assert.equal(links[0].length, 'src/app.js:12:5'.length);
});

test('findFileLinks detects bare file:line references and relative Windows paths', () => {
  const bare = findFileLinks('see app.js:42 and ./src/main.ts:9:2 (missing)');
  assert.deepEqual(
    bare.map((item) => [item.path, item.line, item.column]),
    [
      ['app.js', 42, null],
      ['./src/main.ts', 9, 2],
    ],
  );
  const win = findFileLinks('at src\\components\\App.tsx:18');
  assert.deepEqual(
    win.map((item) => [item.path, item.line, item.column]),
    [['src\\components\\App.tsx', 18, null]],
  );
  assert.deepEqual(findFileLinks('plain text 1.2.3 and 12/34'), []);
  assert.deepEqual(findFileLinks(''), []);
});

test('displayWidth and displayColumn count CJK characters as double width', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('中文'), 4);
  assert.equal(displayColumn('中文a', 2), 4);
  const line = '中文 src/app.js:3';
  const links = findFileLinks(line);
  assert.equal(links.length, 1);
  assert.equal(displayColumn(line, links[0].start), 5);
});

test('resolveFileLink resolves relative, absolute, tilde and Windows paths', () => {
  assert.equal(resolveFileLink('src/app.js', '/proj', { platform: 'linux', home: '/home/u' }), '/proj/src/app.js');
  assert.equal(resolveFileLink('../lib/a.js', '/proj/src', { platform: 'linux' }), '/proj/lib/a.js');
  assert.equal(resolveFileLink('/etc/hosts', '/proj', { platform: 'linux' }), '/etc/hosts');
  assert.equal(resolveFileLink('~/notes.txt', '/proj', { platform: 'linux', home: '/home/u' }), '/home/u/notes.txt');
  assert.equal(
    resolveFileLink('src\\app.ts', 'C:\\work\\proj', { platform: 'win32' }),
    'C:\\work\\proj\\src\\app.ts',
  );
  assert.equal(
    resolveFileLink('../lib/a.ts', 'C:/work/proj/src', { platform: 'win32' }),
    'C:\\work\\proj\\lib\\a.ts',
  );
  assert.equal(resolveFileLink('D:/other/b.ts', 'C:\\work\\proj', { platform: 'win32' }), 'D:\\other\\b.ts');
  assert.equal(
    resolveFileLink('~/x.ts', 'C:\\work\\proj', { platform: 'win32', home: 'C:\\Users\\me' }),
    'C:\\Users\\me\\x.ts',
  );
  assert.equal(resolveFileLink('', '/proj'), '');
});
