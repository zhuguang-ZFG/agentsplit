import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDiagnosticsBundle, redactForDiagnostics } from '../src/diagnostics.js';

test('redactForDiagnostics hides secret keys, tokens and URL query secrets', () => {
  const input = {
    theme: 'dark',
    token: 'abc',
    apiKey: 'sk-live-123456',
    nested: {
      password: 'hunter2',
      webhookUrl: 'https://user:pass@hooks.example.com/x?token=secret123&ok=1',
      note: 'Authorization: Bearer sk-abcdef1234567890',
    },
    list: [{ secret: 'x', value: 1 }],
  };
  const redacted = redactForDiagnostics(input);
  const raw = JSON.stringify(redacted);
  assert.equal(redacted.theme, 'dark');
  assert.equal(redacted.token, '[redacted]');
  assert.equal(redacted.apiKey, '[redacted]');
  assert.equal(redacted.nested.password, '[redacted]');
  assert.equal(redacted.nested.webhookUrl.includes('pass'), false);
  assert.equal(redacted.nested.webhookUrl.includes('secret123'), false);
  assert.match(redacted.nested.webhookUrl, /redacted/);
  assert.equal(raw.includes('hunter2'), false);
  assert.equal(raw.includes('sk-live-123456'), false);
  assert.equal(raw.includes('abcdef1234567890'), false);
  assert.equal(redacted.list[0].secret, '[redacted]');
});

test('buildDiagnosticsBundle summarizes metadata, files, audit and logs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-diag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  const manager = {
    listPanes: () => [{
      id: 'p1',
      title: 'Claude',
      cwd: dir,
      projectPath: dir,
      agent: { id: 'claude', name: 'Claude Code', source: 'process' },
      status: 'working',
      statusSource: 'manifest',
      running: true,
      exitCode: null,
      inputLocked: false,
      delegatePending: false,
      remote: null,
      stateChangedAt: 123,
      mcpWarning: null,
      screen: 'must not leak terminal text',
      output: 'must not leak terminal text',
    }],
    sampler: { getStatus: () => ({ enabled: true, healthy: true, intervalMs: 1000 }) },
  };
  const bundle = await buildDiagnosticsBundle({
    version: '9.9.9',
    configDir: dir,
    env: { AGENTSPLIT_PROCESS_SCAN: '0', AGENTSPLIT_HERDR_BRIDGE: '0' },
    manager,
    settings: { webhookEnabled: true, webhookUrl: 'https://hooks.example.com/x?token=topsecret', token: 'abc' },
    logs: [{ at: '2026-01-01T00:00:00.000Z', level: 'warn', message: 'slow request' }],
    adapters: [{ id: 'claude', name: 'Claude Code', installed: true, manifest: true }],
  });
  assert.equal(bundle.app.version, '9.9.9');
  assert.equal(bundle.env.processScanDisabled, true);
  assert.equal(bundle.env.herdrBridgeDisabled, true);
  assert.equal(bundle.panes.length, 1);
  assert.equal(bundle.panes[0].id, 'p1');
  assert.equal('screen' in bundle.panes[0], false);
  assert.equal(JSON.stringify(bundle).includes('must not leak'), false);
  assert.equal(bundle.settings.token, '[redacted]');
  assert.equal(bundle.settings.webhookUrl.includes('topsecret'), false);
  assert.equal(bundle.processScan.healthy, true);
  assert.ok(bundle.files.some((file) => file.name === 'settings.json' && file.exists === true));
  assert.equal(bundle.audit.length, 0);
  assert.equal(bundle.logs[0].message, 'slow request');
  assert.equal(bundle.adapters[0].id, 'claude');
});
