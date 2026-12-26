import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentManagementService } from '../src/agent-management.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-opencode-mcp-'));
  const xdg = path.join(root, 'xdg');
  const file = path.join(xdg, 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const adapter = { id: 'opencode', name: 'OpenCode', command: 'opencode' };
  const service = createAgentManagementService({
    runtime: {
      catalog: { adapters: [adapter], byId: new Map([['opencode', adapter]]) },
      publicAdapters: [{ id: 'opencode', installed: true, path: 'opencode' }],
    },
    env: { PATH: '', HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: xdg },
    run: async () => {
      throw new Error('unexpected command');
    },
  });
  return { root, file, service };
}

test('OpenCode MCP provider reads v2 and legacy layouts and writes mcp.servers', async () => {
  const { root, file, service } = setup();
  try {
    fs.writeFileSync(file, JSON.stringify({
      model: 'x/y',
      mcp: {
        timeout: { catalog: 5000 },
        servers: {
          playwright: { type: 'local', command: ['bunx', '@playwright/mcp'] },
          paused: { type: 'remote', url: 'https://example.com/mcp', disabled: true },
        },
        legacy: { type: 'local', command: ['node', 'legacy.js'], enabled: false },
      },
    }));
    const resources = await service.getAgentResources({ agentId: 'opencode' });
    const byName = new Map(resources.mcp.items.map((item) => [item.name, item]));
    assert.deepEqual([...byName.keys()].sort(), ['legacy', 'paused', 'playwright']);
    assert.equal(byName.get('playwright').command, 'bunx');
    assert.equal(byName.get('playwright').enabled, true);
    assert.equal(byName.get('paused').transport, 'http');
    assert.equal(byName.get('paused').enabled, false);
    assert.equal(byName.get('legacy').enabled, false);

    await service.runResourceAction({
      agentId: 'opencode', kind: 'mcp', action: 'save', name: 'fresh',
      transport: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: 't' },
    });
    let doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.model, 'x/y');
    assert.deepEqual(doc.mcp.timeout, { catalog: 5000 });
    assert.deepEqual(doc.mcp.servers.fresh, {
      type: 'local', command: ['node', 'server.js'], environment: { TOKEN: 't' },
    });
    assert.equal(doc.mcp.servers.fresh.enabled, undefined);

    // Updating a legacy entry migrates it under mcp.servers.
    await service.runResourceAction({
      agentId: 'opencode', kind: 'mcp', action: 'save', name: 'legacy',
      transport: 'http', url: 'https://example.com/legacy',
    });
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.mcp.legacy, undefined);
    assert.deepEqual(doc.mcp.servers.legacy, { type: 'remote', url: 'https://example.com/legacy' });

    await service.runResourceAction({ agentId: 'opencode', kind: 'mcp', action: 'remove', name: 'fresh' });
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.mcp.servers.fresh, undefined);
    assert.ok(doc.mcp.servers.playwright);
    await assert.rejects(
      service.runResourceAction({ agentId: 'opencode', kind: 'mcp', action: 'remove', name: 'fresh' }),
      (error) => error.status === 404 && error.code === 'MCP_NOT_FOUND',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
