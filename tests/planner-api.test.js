import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';

test('planner status and autonomy UI static assets are served by the server', { timeout: 30000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-planner-api-'));
  let handle = null;
  try {
    handle = await startServer({
      host: '127.0.0.1', port: 0, initialPane: false, processScan: false,
      configDir: path.join(root, 'config'), token: 'full-token',
      env: { ...process.env, AGENTSPLIT_MAGPIE_AUTOSTART: '0', AGENTSPLIT_LLM_PLANNER: 'zcode' },
      logger: { warn() {}, error() {} },
      autonomyIntervalMs: 600000,
    });
    const base = handle.baseUrl;
    const headers = { Authorization: 'Bearer full-token' };

    const statusRes = await fetch(`${base}/api/planner/status`, { headers });
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.defaultProvider, 'zcode');
    assert.ok('workbuddy' in status.providers && 'zcode' in status.providers);

    const css = await fetch(`${base}/autonomy.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') || '', /css/);
    assert.match(await css.text(), /\.autonomy-modal/);

    const panelJs = await fetch(`${base}/src/autonomy/panel.js`);
    assert.equal(panelJs.status, 200);
    assert.match(await panelJs.text(), /initAutonomyPanel/);

    const logicJs = await fetch(`${base}/src/autonomy/logic.js`);
    assert.equal(logicJs.status, 200);

    const indexHtml = await (await fetch(`${base}/`)).text();
    assert.ok(indexHtml.includes('href="/autonomy.css"'));
    assert.ok(indexHtml.includes('src="/src/autonomy/panel.js"'));

    // Traversal attempts against /src/ stay blocked.
    const traversal = await fetch(`${base}/src/..%2f..%2fpackage.json`);
    assert.equal(traversal.status, 404);
  } finally {
    await handle?.close?.();
  }
});
