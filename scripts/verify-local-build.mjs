import { extractFile } from '@electron/asar';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';

const archive = path.resolve(process.argv[2], 'resources/app.asar');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8000000 });
const commit = git('rev-parse', 'HEAD').trim();
const metadata = JSON.parse(extractFile(archive, 'package.json'));
assert.equal(metadata.buildCommit, commit);
assert.ok(Number.isFinite(Date.parse(metadata.builtAt)));
assert.equal(metadata.version, JSON.parse(git('show', 'HEAD:package.json')).version);
const files = git('ls-files', '-z', '--', 'bin', 'electron', 'src', 'public', 'manifests').split('\0')
  .filter((file) => /\.(js|mjs|cjs|html|css|json|ps1|toml)$/.test(file));
for (const file of files) {
  const packed = extractFile(archive, path.normalize(file)).toString().replaceAll('\r\n', '\n');
  const source = git('show', commit + ':' + file).replaceAll('\r\n', '\n');
  assert.ok(packed === source, 'Build mismatch: ' + file);
}
console.log('Verified', files.length, 'files at', commit);
