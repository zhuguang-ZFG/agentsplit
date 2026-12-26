import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRepoMap, buildPlannerRepoContext } from '../src/capabilities/repo-map.js';

function createFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-map-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fixture-app',
    scripts: { dev: 'node dev.js', test: 'node --test', build: 'node build.js' },
  }));
  fs.mkdirSync(path.join(dir, 'src', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), [
    'export function alpha() {}',
    'export async function betaAsync() {}',
    'export class Beta {}',
    'export const gamma = 1;',
    'const internal = 2;',
    'export { alpha as renamedAlpha, internal };',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'auth-login.js'), [
    'export function loginUser() {}',
    'export class AuthSession {}',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'nested', 'b.py'), [
    'def pyHello(name):',
    '    return name',
    '',
    'class PyThing:',
    '    pass',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'binary.js'), Buffer.concat([
    Buffer.from('export function hiddenBin() {}'),
    Buffer.from([0, 1, 2]),
  ]));
  fs.mkdirSync(path.join(dir, 'node_modules', 'junk'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'junk', 'index.js'), 'export function junkSymbol() {}\n');
  for (const noise of ['dist', '.git', 'coverage', '__pycache__']) {
    fs.mkdirSync(path.join(dir, noise), { recursive: true });
    fs.writeFileSync(path.join(dir, noise, 'noise.js'), 'export const noise = 1;');
  }
  return dir;
}

test('buildRepoMap 包含导出符号与 scripts，且排除噪声目录', (t) => {
  const dir = createFixture(t);
  const map = buildRepoMap(dir, { maxChars: 12000 });
  assert.equal(map.projectPath, path.resolve(dir));
  assert.equal(typeof map.summary, 'string');
  assert.ok(map.summary.includes('fixture-app'));
  assert.ok(map.summary.includes('dev') && map.summary.includes('test') && map.summary.includes('build'));
  assert.ok(map.summary.includes('src/a.js'));
  assert.ok(map.summary.includes('alpha') && map.summary.includes('Beta') && map.summary.includes('gamma'));
  assert.ok(map.summary.includes('pyHello') && map.summary.includes('PyThing'));
  assert.ok(!map.summary.includes('hiddenBin'), '含 NUL 的二进制文件不应提取符号');
  assert.ok(!map.summary.includes('node_modules'));
  assert.ok(!map.summary.includes('junk'));
  assert.ok(!map.summary.includes('dist/'));
  assert.ok(!map.summary.includes('coverage/'));
  assert.ok(map.fileCount > 0 && map.dirCount > 0);
  assert.equal(map.truncated, false);
  assert.ok(typeof map.durationMs === 'number' && map.durationMs >= 0);
});

test('buildRepoMap summary.length 严格不超过 maxChars（含极小值）', (t) => {
  const dir = createFixture(t);
  for (const maxChars of [600, 300, 50, 1, 0]) {
    const map = buildRepoMap(dir, { maxChars });
    assert.ok(map.summary.length <= maxChars, `maxChars=${maxChars} 时超长: ${map.summary.length}`);
    if (maxChars === 0) assert.equal(map.summary, '');
    if (maxChars === 50 || maxChars === 1) {
      assert.equal(map.truncated, true);
      assert.ok(map.summary.endsWith('…'));
    }
  }
});

test('buildPlannerRepoContext 优先展示命中 focusText 的文件与符号且受长度约束', (t) => {
  const dir = createFixture(t);
  const ctx = buildPlannerRepoContext(dir, { focusText: 'auth-login 登录认证 loginUser', maxChars: 1200 });
  assert.ok(ctx.length > 0 && ctx.length <= 1200);
  assert.ok(ctx.includes('scripts:'));
  assert.ok(ctx.includes('src/auth-login.js'));
  assert.ok(ctx.includes('loginUser') || ctx.includes('AuthSession'));
  const authPos = ctx.indexOf('src/auth-login.js');
  const otherPos = ctx.indexOf('src/nested/b.py');
  if (otherPos !== -1) assert.ok(authPos < otherPos, '命中 focus 的文件应排在其他普通文件前面');
  assert.ok(!ctx.includes('node_modules'));

  const small = buildPlannerRepoContext(dir, { focusText: 'loginUser', maxChars: 300 });
  assert.ok(small.length <= 300);
});

test('不存在目录与 maxChars: 0 等边界行为优雅返回', () => {
  const missing = path.join(os.tmpdir(), `repo-map-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const map = buildRepoMap(missing);
  assert.equal(map.fileCount, 0);
  assert.equal(map.dirCount, 0);
  assert.equal(map.truncated, false);
  assert.ok(map.summary.startsWith('（无法读取工程目录'));

  assert.equal(buildRepoMap(missing, { maxChars: 10 }).summary.length <= 10, true);
  assert.equal(buildPlannerRepoContext(missing), '');
  assert.equal(buildPlannerRepoContext(missing, { maxChars: 0 }), '');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-map-empty-'));
  try {
    assert.equal(buildPlannerRepoContext(root, { maxChars: 0 }), '');
    assert.equal(buildPlannerRepoContext(root, { maxChars: -5 }), '');
    assert.equal(buildRepoMap(root, { maxChars: 0 }).summary, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('文件数超过 maxFiles 时 truncated 为 true，符号文件数受 maxSymbolFiles 控制', (t) => {
  const dir = createFixture(t);
  fs.mkdirSync(path.join(dir, 'many'), { recursive: true });
  for (let i = 0; i < 40; i += 1) {
    fs.writeFileSync(path.join(dir, 'many', `file-${i}.js`), `export const v${i} = ${i};\n`);
  }
  const map = buildRepoMap(dir, { maxFiles: 5, maxChars: 20000 });
  assert.equal(map.truncated, true);
  assert.ok(map.fileCount > 5);

  const capped = buildRepoMap(dir, { maxFiles: 500, maxSymbolFiles: 2, maxChars: 20000 });
  assert.equal(capped.truncated, false);
  assert.ok(capped.summary.length <= 20000);
});
