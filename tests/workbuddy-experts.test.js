import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listWorkBuddyExperts, resolveWorkBuddyExpert, runExternalAgent } from '../src/external-agents.js';
import { callTool } from '../src/agent-mcp.js';
import { auditFilePath } from '../src/audit.js';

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

test('run_workbuddy keeps an explicit WORKBUDDY_CONFIG_DIR and filters invalid expert ids', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-wb-config-'));
  try {
    const home = path.join(root, 'home');
    const custom = path.join(root, 'custom-wb');
    fs.mkdirSync(path.join(home, '.workbuddy-ai'), { recursive: true });
    const roots = path.join(custom, 'plugins', 'marketplaces', 'experts', 'plugins');
    const myRoots = path.join(custom, 'plugins', 'marketplaces', 'my-experts', 'plugins');
    const makeExpert = (bundleRoot, bundle, file, name) => {
      const dir = path.join(bundleRoot, bundle, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), `---\nname: ${name}\n---\n# Expert\n`);
    };
    makeExpert(roots, 'beta-bundle', 'dup.md', 'dup-expert');
    makeExpert(roots, 'alpha-bundle', 'dup.md', 'dup-expert');
    makeExpert(myRoots, 'space-bundle', 'space.md', 'UI Designer');
    const fake = path.join(root, 'fake-codebuddy.js');
    fs.writeFileSync(fake, [
      'const args = process.argv.slice(2);',
      "process.stdout.write(JSON.stringify({ argv: args, configDir: process.env.WORKBUDDY_CONFIG_DIR || null }));",
    ].join('\n'));
    const env = {
      ...process.env, AGENTSPLIT_WORKBUDDY_CLI: fake,
      WORKBUDDY_CONFIG_DIR: custom, USERPROFILE: home, HOME: home,
    };
    const experts = listWorkBuddyExperts({ env });
    assert.deepEqual(experts.map((item) => item.id), ['dup-expert']);
    assert.equal(experts[0].bundle, 'alpha-bundle');
    assert.equal(resolveWorkBuddyExpert('UI Designer', { env }), null);

    const options = { env, platform: process.platform, configDir: path.join(root, 'cfg'), execPath: process.execPath, isElectron: false };
    const result = await runExternalAgent('workbuddy', { prompt: 'hi', cwd: root, expert: 'dup-expert' }, options);
    assert.equal(result.ok, true);
    assert.equal(result.output.configDir, custom);
    assert.equal(result.output.argv[result.output.argv.indexOf('--plugin-dir') + 1], path.join(roots, 'alpha-bundle'));

    const mcpConfigDir = path.join(root, 'mcp-cfg');
    await callTool('run_workbuddy', { prompt: 'audit cwd', cwd: root, agent: 'custom-agent' }, { env, configDir: mcpConfigDir });
    const entries = fs.readFileSync(auditFilePath(mcpConfigDir), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const toolEntry = entries.find((entry) => entry.route === 'run_workbuddy');
    assert.ok(toolEntry);
    assert.equal(toolEntry.project, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
