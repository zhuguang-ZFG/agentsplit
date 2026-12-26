import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyUnifiedPatch, applyHunksToText, parseUnifiedDiff } from '../src/capabilities/apply-patch.js';
import { runVerification, assertSafeVerifyCommand, suggestVerifyCommands } from '../src/capabilities/verify.js';

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-patch-'));
  fs.writeFileSync(path.join(root, 'hello.js'), 'line1\nline2\nline3\nline4\n');
  return root;
}

test('applyUnifiedPatch previews and applies hunks safely', async () => {
  const root = makeProject();
  const diff = [
    '--- a/hello.js', '+++ b/hello.js', '@@ -2,3 +2,4 @@',
    ' line2', '-line3', '+line3-updated', '+line3b', ' line4', '',
  ].join('\n');

  const preview = await applyUnifiedPatch({ root, diff, dryRun: true });
  assert.equal(preview.files[0].changed, true);
  assert.equal(fs.readFileSync(path.join(root, 'hello.js'), 'utf8'), 'line1\nline2\nline3\nline4\n');

  const applied = await applyUnifiedPatch({ root, diff });
  assert.equal(applied.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'hello.js'), 'utf8'), 'line1\nline2\nline3-updated\nline3b\nline4\n');

  // Context mismatch must fail with 409 PATCH_CONFLICT and leave file unchanged.
  await assert.rejects(
    applyUnifiedPatch({ root, diff }),
    (err) => err.code === 'PATCH_CONFLICT' && err.status === 409,
  );

  // Path traversal is rejected.
  await assert.rejects(
    applyUnifiedPatch({ root, diff: diff.replace('a/hello.js', 'a/../evil.js').replace('b/hello.js', 'b/../evil.js') }),
    (err) => err.code === 'INVALID_ARGUMENTS',
  );
});

test('applyUnifiedPatch creates new files and rejects deletes', async () => {
  const root = makeProject();
  const createDiff = '--- /dev/null\n+++ b/new-dir/new.js\n@@ -0,0 +1,2 @@\n+const a = 1;\n+export { a };\n';
  await applyUnifiedPatch({ root, diff: createDiff });
  assert.equal(fs.readFileSync(path.join(root, 'new-dir', 'new.js'), 'utf8'), 'const a = 1;\nexport { a };\n');

  const deleteDiff = '--- a/hello.js\n+++ /dev/null\n@@ -1,4 +0,0 @@\n-line1\n-line2\n-line3\n-line4\n';
  await assert.rejects(applyUnifiedPatch({ root, diff: deleteDiff }), (err) => err.code === 'INVALID_ARGUMENTS');
});

test('applyHunksToText tolerates small line offsets', () => {
  const result = applyHunksToText('extra\na\nb\nc\n', parseUnifiedDiff('--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n')[0].hunks);
  assert.equal(result, 'extra\na\nB\nc\n');
});

test('runVerification executes commands and reports structured results, rejecting dangerous commands', async () => {
  const root = makeProject();
  const okResult = await runVerification({ cwd: root, commands: ['node -e "process.exit(0)"'] });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.checks[0].exitCode, 0);

  const failResult = await runVerification({ cwd: root, commands: ['node -e "process.exit(3)"', 'node -e "process.exit(0)"'] });
  assert.equal(failResult.ok, false);
  assert.equal(failResult.checks.length, 1);
  assert.equal(failResult.checks[0].exitCode, 3);

  assert.throws(() => assertSafeVerifyCommand('git push --force origin main'), (err) => err.code === 'VERIFY_COMMAND_FORBIDDEN');
  assert.throws(() => assertSafeVerifyCommand('rm -rf /'), (err) => err.code === 'VERIFY_COMMAND_FORBIDDEN');

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } }));
  assert.deepEqual(await suggestVerifyCommands(root), ['npm run lint', 'npm test']);
});
