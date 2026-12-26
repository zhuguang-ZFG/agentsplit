import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoots = ['src', 'public', 'bin', 'electron', 'scripts', 'tests'];
const skipDirs = new Set(['node_modules', '.git', 'release', 'dist', 'assets', 'build', 'docs']);
const sourceExts = new Set(['.js', '.mjs', '.cjs']);
// Test files may spawn their own Git, PTY and server processes.
const concurrency = Math.min(4, availableParallelism());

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

const run = promisify(execFile);
const pending = files.values();
const syntaxFailures = new Map();
async function checkSyntax() {
  for (const file of pending) {
    try {
      await run(process.execPath, ['--check', file], { cwd: root, windowsHide: true });
    } catch (error) {
      syntaxFailures.set(file, error);
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, checkSyntax));
if (syntaxFailures.size) {
  for (const file of files) {
    const error = syntaxFailures.get(file);
    if (!error) continue;
    console.error(`\nSyntax check failed: ${path.relative(root, file)}`);
    if (error.stdout) process.stderr.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    else console.error(error.message);
  }
  console.error(`\n${syntaxFailures.size} file(s) failed syntax check.`);
  process.exit(1);
}
console.log(`Syntax check passed for ${files.length} files.`);

const archResult = spawnSync(
  process.execPath,
  [path.join(root, 'scripts', 'check-arch.mjs')],
  { cwd: root, stdio: 'inherit' },
);
if (archResult.status !== 0) {
  console.error('\nArchitecture budget check failed.');
  process.exit(1);
}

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
  ['--test', `--test-concurrency=${concurrency}`, ...testFiles],
  { cwd: root, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
