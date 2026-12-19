import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentManagementService } from '../src/agent-management.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-skills-recovery-'));
  const dir = path.join(root, '.claude', 'skills');
  fs.mkdirSync(dir, { recursive: true });
  const adapter = { id: 'claude', name: 'Claude' };
  const service = createAgentManagementService({
    runtime: { catalog: { adapters: [adapter], byId: new Map([['claude', adapter]]) } },
    env: { USERPROFILE: root, HOME: root, PATH: '' },
    configDir: root,
  });
  const artifact = (name, text = 'original skill', { stale = true } = {}) => {
    const full = path.join(dir, name);
    fs.mkdirSync(full);
    fs.writeFileSync(path.join(full, 'SKILL.md'), text);
    if (stale) {
      const timestamp = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(full, timestamp, timestamp);
    }
    return full;
  };
  return { root, dir, service, artifact };
}

test('skill listing recovers the only backup after an interrupted replacement', async () => {
  const ctx = setup();
  try {
    ctx.artifact('.agentsplit-old-example-1234abcd', 'original skill', { stale: false });
    const temp = ctx.artifact('.agentsplit-tmp-example-5678abcd', 'incomplete update');
    const result = await ctx.service.getAgentResources({ agentId: 'claude' });
    assert.deepEqual(result.skills.items.map((item) => item.name), ['example']);
    assert.equal(fs.readFileSync(path.join(ctx.dir, 'example', 'SKILL.md'), 'utf8'), 'original skill');
    assert.equal(fs.existsSync(temp), false);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('skill recovery preserves ambiguous backups and artifacts owned by a live process', async () => {
  const ctx = setup();
  try {
    const first = ctx.artifact('.agentsplit-old-example-1234abcd', 'first');
    const second = ctx.artifact('.agentsplit-old-example-5678abcd', 'second');
    const live = ctx.artifact('.agentsplit-old-live-1234abcd');
    fs.writeFileSync(`${live}.lock`, String(process.pid));
    await ctx.service.getAgentResources({ agentId: 'claude' });
    for (const backup of [first, second, live]) assert.equal(fs.existsSync(backup), true);
    assert.equal(fs.existsSync(path.join(ctx.dir, 'example')), false);
    assert.equal(fs.existsSync(path.join(ctx.dir, 'live')), false);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('a direct skill update recovers an interrupted replacement before checking existence', async () => {
  const ctx = setup();
  try {
    ctx.artifact('.agentsplit-old-example-1234abcd');
    const source = path.join(ctx.root, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'updated skill');
    await ctx.service.runResourceAction({ agentId: 'claude', kind: 'skills', action: 'update', name: 'example', source });
    assert.equal(fs.readFileSync(path.join(ctx.dir, 'example', 'SKILL.md'), 'utf8'), 'updated skill');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('skill cleanup keeps backups until a complete replacement exists', async () => {
  const ctx = setup();
  try {
    const backup = ctx.artifact('.agentsplit-old-example-1234abcd');
    const destination = path.join(ctx.dir, 'example');
    fs.mkdirSync(destination);
    await ctx.service.getAgentResources({ agentId: 'claude' });
    assert.equal(fs.existsSync(backup), true);
    fs.writeFileSync(path.join(destination, 'SKILL.md'), 'complete replacement');
    await ctx.service.getAgentResources({ agentId: 'claude' });
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'), 'complete replacement');
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});
