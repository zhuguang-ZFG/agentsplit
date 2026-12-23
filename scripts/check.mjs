import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoots = ['src', 'public', 'bin', 'electron', 'scripts', 'tests'];
const skipDirs = new Set(['node_modules', '.git', 'release', 'dist', 'assets', 'build', 'docs']);
const sourceExts = new Set(['.js', '.mjs', '.cjs']);

function collectFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.tmp')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      collectFiles(full, out);
    } else if (entry.isFile() && sourceExts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

const lintResult = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js'), '.'],
  { cwd: root, stdio: 'inherit' },
);
if (lintResult.status !== 0) {
  console.error('\nESLint check failed.');
  process.exit(1);
}
console.log('ESLint check passed.');

const files = [];
for (const rel of sourceRoots) collectFiles(path.join(root, rel), files);
files.sort();

let syntaxFailures = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    syntaxFailures += 1;
    console.error(`\nSyntax check failed: ${path.relative(root, file)}`);
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
}
if (syntaxFailures) {
  console.error(`\n${syntaxFailures} file(s) failed syntax check.`);
  process.exit(1);
}
console.log(`Syntax check passed for ${files.length} files.`);

const testsDir = path.join(root, 'tests');
const testFiles = fs
  .readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.js') && name !== 'integration.test.js')
  .sort()
  .map((name) => path.join('tests', name));

if (!testFiles.length) {
  console.error('No unit test files found.');
  process.exit(1);
}
const result = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', ...testFiles],
  { cwd: root, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
