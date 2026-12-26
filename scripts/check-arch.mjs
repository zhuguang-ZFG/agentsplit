import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Architecture line-budget ratchet: oversized files recorded in
// scripts/arch-baseline.json may only shrink; any other source file must stay
// within the default budget. Run with --write-baseline only after extracting
// code out of an oversized file (or when intentionally re-baselining).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(root, 'scripts', 'arch-baseline.json');
const DEFAULT_LIMIT = 1200;
const SOURCE_DIRS = ['src', 'electron', 'public/src', 'scripts'];
const WATCHED_FILES = ['public/app.js', 'public/styles.css'];
const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs']);

function toRel(file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function collectFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      collectFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function countLines(file) {
  const content = fs.readFileSync(file, 'utf8');
  if (!content) return 0;
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
}

const writeBaseline = process.argv.includes('--write-baseline');
const files = new Map();
for (const rel of WATCHED_FILES) {
  const full = path.join(root, rel);
  if (fs.existsSync(full)) files.set(rel, countLines(full));
}
for (const dir of SOURCE_DIRS) {
  for (const full of collectFiles(path.join(root, dir))) files.set(toRel(full), countLines(full));
}

if (writeBaseline) {
  const baseline = { version: 1, defaultLimit: DEFAULT_LIMIT, files: {} };
  for (const [rel, lines] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (lines > DEFAULT_LIMIT || WATCHED_FILES.includes(rel)) baseline.files[rel] = lines;
  }
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  console.log(`Wrote architecture baseline (${Object.keys(baseline.files).length} tracked files).`);
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
} catch (error) {
  console.error(`Cannot read ${path.relative(root, baselinePath)}: ${error.message}`);
  process.exit(1);
}
const defaultLimit = Number.isFinite(baseline.defaultLimit) ? baseline.defaultLimit : DEFAULT_LIMIT;
const tracked = baseline.files && typeof baseline.files === 'object' ? baseline.files : {};
const failures = [];
for (const [rel, lines] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const max = Object.prototype.hasOwnProperty.call(tracked, rel) ? Number(tracked[rel]) : null;
  if (max !== null) {
    if (Number.isFinite(max) && lines > max) {
      failures.push(`${rel}: ${lines} lines > baseline ${max} (split instead of growing)`);
    }
  } else if (lines > defaultLimit) {
    failures.push(`${rel}: ${lines} lines > budget ${defaultLimit} (new file over budget)`);
  }
}
if (failures.length) {
  for (const line of failures) console.error(`arch budget: ${line}`);
  console.error(`\n${failures.length} architecture budget violation(s).`);
  process.exit(1);
}
console.log(`Architecture budget check passed for ${files.size} files (default limit ${defaultLimit}, ${Object.keys(tracked).length} tracked oversized files).`);
