import { extractFile, listPackage } from '@electron/asar';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

assert.ok(process.argv[2], 'Usage: node scripts/verify-local-build.mjs <unpacked-dir>');
const buildDir = path.resolve(process.argv[2]);
const archive = path.join(buildDir, 'resources', 'app.asar');
const gitText = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const gitBuffer = (...args) => execFileSync('git', args, { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
const commit = gitText('rev-parse', 'HEAD').trim();
const readSource = (file) => gitBuffer('show', `${commit}:${file}`);
const decode = (buffer) => buffer.toString('utf8').replaceAll('\r\n', '\n');
const sameBytes = (file, packed, source) => (/\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|wasm|zip|gz|7z|exe|dll|so|dylib)$/i.test(file)
  ? packed.equals(source)
  : decode(packed) === decode(source));
const walkFiles = (dir, prefix = '') => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
};

const metadata = JSON.parse(extractFile(archive, 'package.json'));
assert.equal(metadata.buildCommit, commit);
assert.ok(Number.isFinite(Date.parse(metadata.builtAt)));
const manifest = JSON.parse(readSource('package.json').toString('utf8'));
assert.equal(metadata.version, manifest.version);
assert.equal(metadata.name, manifest.name);
assert.equal(metadata.main, manifest.main);
assert.deepEqual(metadata.dependencies, manifest.dependencies);

const runtimeRoots = ['bin', 'electron', 'src', 'public', 'manifests', 'assets'];
const tracked = gitText('ls-files', '-z', '--', ...runtimeRoots).split('\0').filter(Boolean);
const files = [...new Set(
  tracked.filter((file) => !file.startsWith('assets/magpie/') && !file.endsWith('.map')),
)].sort();
for (const file of files) {
  const packed = extractFile(archive, path.normalize(file));
  const source = readSource(file);
  assert.ok(sameBytes(file, packed, source), `Build mismatch: ${file}`);
}
const packedRuntime = new Set(listPackage(archive).map((file) => file.replace(/\\/g, '/').replace(/^\//, '')));
const missing = ['package.json', ...files].filter((file) => !packedRuntime.has(file.replace(/\\/g, '/')));
assert.deepEqual(missing, [], `Missing runtime files in app.asar: ${missing.join(', ')}`);

const magpieMeta = JSON.parse(readSource('assets/magpie/version.json').toString('utf8'));
const extraFiles = gitText('ls-files', '-z', '--', 'assets/magpie').split('\0').filter(Boolean);
const extraRoot = path.join(buildDir, 'resources', 'magpie');
for (const file of extraFiles) {
  const rel = path.relative(path.resolve('assets/magpie'), path.resolve(file)).replace(/\\/g, '/');
  const packedPath = path.join(extraRoot, rel);
  assert.ok(fs.existsSync(packedPath), `Missing extra resource: ${file}`);
  assert.ok(sameBytes(file, fs.readFileSync(packedPath), readSource(file)), `Extra resource mismatch: ${file}`);
}
const allowedExtra = new Set([...extraFiles.map((file) => path.relative(path.resolve('assets/magpie'), path.resolve(file)).replace(/\\/g, '/')), ...Object.values(magpieMeta.binaries || {})]);
const unexpectedExtra = walkFiles(extraRoot).filter((file) => !allowedExtra.has(file));
assert.deepEqual(unexpectedExtra, [], `Unexpected extra resources: ${unexpectedExtra.join(', ')}`);

const platformKey = `${process.platform}-${process.arch}`;
const binaryRelative = magpieMeta.binaries?.[platformKey];
assert.ok(binaryRelative, `No bundled Magpie binary declared for ${platformKey}`);
const binaryPath = path.join(extraRoot, binaryRelative);
assert.ok(fs.existsSync(binaryPath), `Missing bundled Magpie binary: ${binaryRelative}`);
const digest = crypto.createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex');
assert.equal(digest, magpieMeta.sha256?.[binaryRelative], `Magpie digest mismatch: ${binaryRelative}`);

console.log(`Verified ${files.length + 1} app files and ${walkFiles(extraRoot).length} extra resources at ${commit}`);
