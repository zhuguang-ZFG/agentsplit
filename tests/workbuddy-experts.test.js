import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listWorkBuddyExperts, resolveWorkBuddyExpert, runExternalAgent } from '../src/external-agents.js';
import { callTool } from '../src/agent-mcp.js';

test('run_workbuddy resolves local WorkBuddy expert bundles and passes agent/plugin flags', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-wb-expert-'));
  try {
    const wbConfig = path.join(root, 'workbuddy-config');
    const pluginDir = path.join(wbConfig, 'plugins', 'marketplaces', 'experts', 'plugins', 'demo-experts');
    fs.mkdirSync(path.join(pluginDir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'agents', 'demo-expert.md'), [
      '---',
      'name: demo-expert',
      'description: Demo expert',
      '---',
      '# Demo',
    ].join('\n'));
    const fake = path.join(root, 'fake-codebuddy.js');
    fs.writeFileSync(fake, [
      'const args = process.argv.slice(2);',
      "process.stdout.write(JSON.stringify({ argv: args, cwd: process.cwd() }) + '\\n');",
    ].join('\n'));
    const env = { ...process.env, AGENTSPLIT_WORKBUDDY_CLI: fake, WORKBUDDY_CONFIG_DIR: wbConfig, USERPROFILE: root, HOME: root };
    const experts = listWorkBuddyExperts({ env });
    assert.ok(experts.some((item) => item.id === 'demo-expert' && item.bundle === 'demo-experts'));
    assert.equal(resolveWorkBuddyExpert('DEMO-EXPERT', { env })?.id, 'demo-expert');

    const options = { env, platform: process.platform, configDir: path.join(root, 'cfg'), execPath: process.execPath, isElectron: false };
    const result = await runExternalAgent('workbuddy', { prompt: 'hello expert', cwd: root, expert: 'demo-expert' }, options);
    assert.equal(result.ok, true);
    const argv = result.output.argv;
    assert.ok(argv.includes('--agent'));
    assert.equal(argv[argv.indexOf('--agent') + 1], 'demo-expert');
    assert.ok(argv.includes('--plugin-dir'));
    assert.equal(argv[argv.indexOf('--plugin-dir') + 1], pluginDir);

    const explicit = await runExternalAgent('workbuddy', { prompt: 'custom', cwd: root, agent: 'custom-agent', pluginDir }, options);
    assert.equal(explicit.ok, true);
    assert.equal(explicit.output.argv[explicit.output.argv.indexOf('--agent') + 1], 'custom-agent');
    assert.equal(explicit.output.argv[explicit.output.argv.indexOf('--plugin-dir') + 1], pluginDir);

    await assert.rejects(
      runExternalAgent('workbuddy', { prompt: 'bad', cwd: root, expert: 'missing-expert' }, options),
      (error) => error.code === 'EXPERT_NOT_FOUND' && /demo-expert/.test(error.hint || ''),
    );

    const viaMcp = await callTool('run_workbuddy', { prompt: 'mcp expert', cwd: root, expert: 'demo-expert' }, { env, configDir: path.join(root, 'mcp-cfg') });
    assert.equal(viaMcp.ok, true);
    assert.equal(viaMcp.output.argv[viaMcp.output.argv.indexOf('--agent') + 1], 'demo-expert');
    assert.equal(viaMcp.output.argv[viaMcp.output.argv.indexOf('--plugin-dir') + 1], pluginDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
