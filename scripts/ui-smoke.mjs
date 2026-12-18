#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronModule = await import('electron');
const electronPath = electronModule.default || electronModule;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForTarget(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const target = (Array.isArray(list) ? list : []).find(
        (item) => item && item.type === 'page' && /^http:\/\/(?:127\.0\.0\.1|localhost):/.test(String(item.url || '')),
      );
      if (target?.webSocketDebuggerUrl) return target;
    } catch {
      // DevTools endpoint not ready yet.
    }
    await wait(200);
  }
  throw new Error('Electron DevTools target did not become ready');
}

function createCdp(url) {
  const ws = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  const errors = [];
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params?.exceptionDetails?.text || 'uncaught exception');
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const command = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { ws, ready, command, errors };
}

async function evaluate(cdp, expression) {
  const result = await cdp.command('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'page evaluation failed');
  }
  return result.result?.value;
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ui-smoke-'));
  const port = await freePort();
  const appData = path.join(temp, 'appdata');
  const localAppData = path.join(temp, 'localappdata');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  const childEnv = {
    ...process.env,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    AGENTSPLIT_HOME: path.join(temp, 'config'),
    AGENTSPLIT_MAGPIE_AUTOSTART: '0',
    AGENTSPLIT_PROCESS_SCAN: '0',
    AGENTSPLIT_SHELL_NO_PROFILE: '1',
    AGENTSPLIT_DISABLE_UPDATE_CHECK: '1',
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.NODE_OPTIONS;
  const child = spawn(
    electronPath,
    [
      ROOT,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(temp, 'userdata')}`,
      '--disable-gpu',
    ],
    {
      cwd: ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  let cdp = null;
  try {
    const target = await waitForTarget(port);
    cdp = createCdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.command('Runtime.enable');
    const deadline = Date.now() + 25000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        ready = await evaluate(
          cdp,
          `(() => {
            const overlay = document.getElementById('boot-overlay');
            return Boolean(overlay && overlay.hidden && document.querySelector('.xterm'));
          })()`,
        );
      } catch {
        ready = false;
      }
      if (ready) break;
      await wait(200);
    }
    if (!ready) throw new Error(`UI did not finish booting${stderr ? `: ${stderr.split('\\n').slice(-4).join(' | ')}` : ''}`);
    await wait(450);
    await evaluate(
      cdp,
      `(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await wait(120);
    await evaluate(
      cdp,
      `(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await wait(200);
    const palette = await evaluate(
      cdp,
      `(() => {
        const m = document.querySelector('.modal');
        return { count: document.querySelectorAll('.modal').length, title: m?.querySelector('.modal-title')?.textContent || '' };
      })()`,
    );
    if (!palette.title.includes('命令面板')) throw new Error(`command palette did not open: ${JSON.stringify(palette)}`);
    await evaluate(
      cdp,
      `(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await wait(200);
    const guarded = await evaluate(
      cdp,
      `(() => {
        const m = document.querySelector('.modal');
        return { count: document.querySelectorAll('.modal').length, title: m?.querySelector('.modal-title')?.textContent || '' };
      })()`,
    );
    if (guarded.count !== 1 || !guarded.title.includes('命令面板')) {
      throw new Error(`global shortcut replaced an open modal: ${JSON.stringify(guarded)}`);
    }
    await evaluate(
      cdp,
      `(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await wait(150);
    const closed = await evaluate(cdp, `document.querySelectorAll('.modal').length`);
    if (closed !== 0) throw new Error(`Escape did not close modal: ${closed}`);
    await evaluate(
      cdp,
      `(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await wait(200);
    const quickOpen = await evaluate(
      cdp,
      `(() => {
        const m = document.querySelector('.modal');
        return { count: document.querySelectorAll('.modal').length, title: m?.querySelector('.modal-title')?.textContent || '', hasInput: Boolean(document.getElementById('quick-open-input')) };
      })()`,
    );
    if (quickOpen.count !== 1 || !quickOpen.title.includes('快速打开工程文件') || !quickOpen.hasInput) {
      throw new Error(`Quick Open did not open: ${JSON.stringify(quickOpen)}`);
    }
    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('quick-open-input');
        input.value = 'package.json';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    const quickDeadline = Date.now() + 5000;
    let quickResult = false;
    while (Date.now() < quickDeadline) {
      try {
        quickResult = await evaluate(
          cdp,
          `document.querySelectorAll('#quick-open-list .command-item').length > 0`,
        );
      } catch {
        quickResult = false;
      }
      if (quickResult) break;
      await wait(150);
    }
    if (!quickResult) throw new Error('Quick Open search returned no results for package.json');
    await evaluate(
      cdp,
      `(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await wait(150);
    const moduleOk = await evaluate(
      cdp,
      `import('/src/terminal-input-queue.js').then((m) => {
        if (typeof m.TerminalInputQueue !== 'function' || typeof m.splitTerminalInput !== 'function') return false;
        const q = new m.TerminalInputQueue({ maxChars: 5, maxChunkChars: 2 });
        const queued = q.enqueue('p', 'abcdef');
        const sent = [];
        const drained = q.drain('p', (chunk) => { sent.push(chunk); return true; });
        return queued.dropped === 1 && sent.join('') === 'bcdef' && drained.remaining === 0 && q.pending('p') === 0;
      })`,
    );
    if (!moduleOk) throw new Error('client input queue module failed in browser');
    const pendingOk = await evaluate(
      cdp,
      `import('/src/pending-output.js').then((m) => {
        const store = new m.PendingOutputStore({ maxChars: 4 });
        store.append('p', '123456');
        return store.takeChunks('p').join('') === '3456';
      })`,
    );
    if (!pendingOk) throw new Error('client pending output module failed in browser');
    const workspaceOk = await evaluate(
      cdp,
      `(() => {
        const prefs = JSON.parse(localStorage.getItem('agentsplit.prefs.v2') || 'null');
        const entries = Object.values(prefs?.workspaces || {});
        return entries.length > 0 && entries.some((item) => item && item.layout);
      })()`,
    );
    if (!workspaceOk) throw new Error('per-project workspace prefs were not persisted');
    if (cdp.errors.length) throw new Error(`page exceptions: ${cdp.errors.slice(0, 3).join(' | ')}`);
    console.log('UI smoke passed: boot, modal guard, Quick Open, client modules, workspace prefs, no page exceptions.');
  } finally {
    try {
      cdp?.ws?.close();
    } catch {
      // ignore
    }
    if (child.pid && child.exitCode === null) {
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch {
          child.kill();
        }
      } else {
        child.kill();
      }
    }
    await wait(500);
    try {
      fs.rmSync(temp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup on Windows
    }
  }
}

main().catch((err) => {
  console.error(`UI smoke failed: ${err?.message || err}`);
  process.exitCode = 1;
});
