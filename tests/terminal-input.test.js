import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteShellPath,
  joinDroppedPaths,
  findFileLinks,
  findWrappedFileLinks,
  parseFileUri,
  parseTerminalLinkUri,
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

test('findWrappedFileLinks maps a soft-wrapped link onto row segments', () => {
  const rows = ['see /very/long/path/to/', 'project/src/lib/Compon', 'ent.tsx:42:7 for details'];
  const segments = findWrappedFileLinks(rows);
  assert.equal(segments.length, 3);
  for (const segment of segments) {
    assert.equal(segment.text, '/very/long/path/to/project/src/lib/Component.tsx:42:7');
    assert.equal(segment.path, '/very/long/path/to/project/src/lib/Component.tsx');
    assert.equal(segment.line, 42);
    assert.equal(segment.column, 7);
  }
  assert.deepEqual(
    segments.map(({ row, startX, endX }) => ({ row, startX, endX })),
    [
      { row: 0, startX: 5, endX: 23 },
      { row: 1, startX: 1, endX: 22 },
      { row: 2, startX: 1, endX: 12 },
    ],
  );
  const single = findWrappedFileLinks(['open C:/repo/src/app.ts:12']);
  assert.equal(single.length, 1);
  assert.equal(single[0].row, 0);
  assert.equal(single[0].path, 'C:/repo/src/app.ts');
  assert.equal(single[0].line, 12);
  assert.deepEqual(findWrappedFileLinks(['', '   ']), []);
});

test('findFileLinks detects quoted paths with spaces and file:// URIs', () => {
  const quoted = findFileLinks('open "C:\\Program Files\\My App\\main.ts:12:3" and \'src/my file.js:7\' done');
  assert.deepEqual(
    quoted.map(({ text, path, line, column }) => ({ text, path, line, column })),
    [
      {
        text: 'C:\\Program Files\\My App\\main.ts:12:3',
        path: 'C:\\Program Files\\My App\\main.ts',
        line: 12,
        column: 3,
      },
      { text: 'src/my file.js:7', path: 'src/my file.js', line: 7, column: null },
    ],
  );
  assert.equal(quoted[0].start, 6);

  assert.deepEqual(parseFileUri('file:///C:/Program%20Files/My%20App/main.ts:12:3'), {
    path: 'C:/Program Files/My App/main.ts',
    line: 12,
    column: 3,
  });
  assert.deepEqual(parseFileUri('file://localhost/home/me/app.js:5'), {
    path: '/home/me/app.js',
    line: 5,
    column: null,
  });
  assert.equal(parseFileUri('file://server/share/a.ts'), null);
  assert.equal(parseFileUri('file:////server/share/a.ts'), null);
  assert.equal(parseFileUri('file:///%5C%5Cserver/share/a.ts'), null);
  assert.equal(parseTerminalLinkUri('file://attacker.example/s/a.exe'), null);
  assert.equal(parseFileUri('https://example.com/a.ts'), null);
  assert.deepEqual(parseTerminalLinkUri('https://example.com/docs?q=1'), {
    kind: 'url',
    url: 'https://example.com/docs?q=1',
  });
  assert.deepEqual(parseTerminalLinkUri('file:///C:/Users/me/My%20File.ts:9:2'), {
    kind: 'file',
    path: 'C:/Users/me/My File.ts',
    line: 9,
    column: 2,
  });
  assert.equal(parseTerminalLinkUri('javascript:alert(1)'), null);
  assert.equal(parseTerminalLinkUri(''), null);

  const uriLine = 'see file:///C:/Users/me/My%20File.ts:9:2 and https://example.com/a.ts:1';
  const uriLinks = findFileLinks(uriLine);
  assert.deepEqual(
    uriLinks.map(({ text, path, line, column }) => ({ text, path, line, column })),
    [
      {
        text: 'file:///C:/Users/me/My%20File.ts:9:2',
        path: 'C:/Users/me/My File.ts',
        line: 9,
        column: 2,
      },
    ],
  );
  assert.equal(uriLinks[0].start, 4);

  const wrapped = findWrappedFileLinks(['error "C:\\Program Files\\My', ' App\\main.ts:12" failed']);
  assert.equal(wrapped.length, 2);
  assert.deepEqual(
    wrapped.map(({ row, text, path, line }) => ({ row, text, path, line })),
    [
      { row: 0, text: 'C:\\Program Files\\My App\\main.ts:12', path: 'C:\\Program Files\\My App\\main.ts', line: 12 },
      { row: 1, text: 'C:\\Program Files\\My App\\main.ts:12', path: 'C:\\Program Files\\My App\\main.ts', line: 12 },
    ],
  );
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
