import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterToolsForProfile, isToolAllowedForProfile, normalizeProfileName, profileHintLines } from '../src/capabilities/profiles.js';
import { rememberMemory, recallMemory, buildMemoryDigest } from '../src/capabilities/memory-store.js';
import { mcpLaunchSpec, toolHintText } from '../src/agent-mcp-config.js';

test('capability profiles filter tools and default to full', () => {
  const tools = ['list_panes', 'read_file', 'write_file', 'verify', 'apply_patch', 'create_task', 'record_task_review'].map((name) => ({ name }));
  const core = filterToolsForProfile(tools, 'core').map((t) => t.name);
  assert.ok(core.includes('verify') && core.includes('write_file'));
  assert.ok(!core.includes('create_task') && !core.includes('record_task_review'));
  const reviewer = filterToolsForProfile(tools, 'reviewer').map((t) => t.name);
  assert.ok(!reviewer.includes('write_file'));
  assert.ok(reviewer.includes('record_task_review'));
  assert.equal(filterToolsForProfile(tools, 'full').length, tools.length);
  // Unknown non-empty profiles fail closed (no tools), while an absent profile keeps full access.
  assert.equal(normalizeProfileName('UNKNOWN'), 'unknown');
  assert.equal(filterToolsForProfile(tools, 'UNKNOWN').length, 0);
  assert.equal(isToolAllowedForProfile('write_file', 'coree'), false);
  assert.equal(isToolAllowedForProfile('write_file', ''), true);
  assert.equal(isToolAllowedForProfile('write_file', undefined), true);
  assert.ok(profileHintLines('UNKNOWN').some((line) => /fail-closed/.test(line)));
  assert.equal(isToolAllowedForProfile('write_file', 'reviewer'), false);
  assert.ok(profileHintLines('executor').length >= 1);

  const spec = mcpLaunchSpec({ env: { ...process.env, AGENTSPLIT_MCP_PROFILE: 'reviewer' }, configDir: os.tmpdir() });
  assert.equal(spec.env.AGENTSPLIT_MCP_PROFILE, 'reviewer');
  assert.ok(toolHintText(spec).includes('Active tool profile: reviewer'));
});

test('project memory remembers, deduplicates, recalls by relevance and rejects secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-mem-'));
  const projectPath = path.join(dir, 'proj');
  fs.mkdirSync(projectPath);

  await rememberMemory({ configDir: dir, projectPath, kind: 'command', text: 'Run tests with npm test -- tests/foo.test.js' });
  await rememberMemory({ configDir: dir, projectPath, kind: 'pitfall', text: 'Do not use PowerShell for grep searches on this repo' });
  await rememberMemory({ configDir: dir, projectPath, kind: 'command', text: 'Run tests with npm test -- tests/foo.test.js', now: Date.now() + 1000 });

  const all = await recallMemory({ configDir: dir, projectPath, query: 'npm test' });
  assert.equal(all.entries.length, 1);
  assert.ok(all.entries[0].score > 0);

  const secretAttempt = rememberMemory({ configDir: dir, projectPath, text: 'key is sk-1234567890abcdefghijklmn' });
  await assert.rejects(secretAttempt, (err) => err.code === 'MEMORY_SECRET');

  const digest = await buildMemoryDigest({ configDir: dir, projectPath, maxChars: 500 });
  assert.ok(digest.includes('项目记忆'));
  assert.ok(digest.includes('npm test'));

  // TTL expiry filters old entries.
  const now = Date.now() + 100000;
  await rememberMemory({ configDir: dir, projectPath, text: 'temporary note', ttlMs: 1000, now: now - 5000 });
  const afterExpiry = await recallMemory({ configDir: dir, projectPath, query: 'temporary', now });
  assert.equal(afterExpiry.entries.length, 0);
});
