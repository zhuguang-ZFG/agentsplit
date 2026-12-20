#!/usr/bin/env node
// Visual baseline + axe accessibility checks for the Electron renderer.
// Usage:
//   node scripts/ui-a11y.mjs                 # compare screenshots with tests/ui-baselines/<platform>/ and run axe
//   node scripts/ui-a11y.mjs --update        # rewrite screenshot baselines
//   node scripts/ui-a11y.mjs --skip-axe      # screenshots only
//   node scripts/ui-a11y.mjs --skip-screens  # axe only
//   node scripts/ui-a11y.mjs --max-diff=0.002
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronModule = await import('electron');
const electronPath = electronModule.default || electronModule;
const AXE_PATH = path.join(ROOT, 'node_modules', 'axe-core', 'axe.min.js');
const BASELINE_ROOT = path.join(ROOT, 'tests', 'ui-baselines', process.platform);
const VIEWPORTS = [
  { width: 1365, height: 860 },
  { width: 860, height: 860 },
  { width: 680, height: 860 },
  { width: 520, height: 860 },
];

const args = new Set(process.argv.slice(2));
const updateBaselines = args.has('--update');
const skipAxe = args.has('--skip-axe');
const skipScreens = args.has('--skip-screens');
const showAllImpacts = args.has('--show-all-impacts');
const maxDiffArg = [...args].find((item) => item.startsWith('--max-diff='));
const maxDiffRatio = maxDiffArg ? Math.max(0, Number(maxDiffArg.split('=')[1]) || 0) : 0.002;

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
      errors.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'uncaught exception');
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
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
  }
  return result.result?.value;
}

async function waitForEval(cdp, expression, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(cdp, expression);
      if (predicate(last)) return last;
    } catch {
      // page is navigating or modal state is changing
    }
    await wait(120);
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last)}`);
}

// ---------------------------------------------------------------- PNG decode (8-bit, non-interlaced)

function decodePng(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) throw new Error('not a PNG file');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[pos + x];
      const left = x >= channels ? pixels[rowStart + x - channels] : 0;
      const up = y > 0 ? pixels[prevStart + x] : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[prevStart + x - channels] : 0;
      let value;
      if (filter === 0) value = byte;
      else if (filter === 1) value = (byte + left) & 0xff;
      else if (filter === 2) value = (byte + up) & 0xff;
      else if (filter === 3) value = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upperLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upperLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upperLeft;
        value = (byte + predictor) & 0xff;
      } else {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
      pixels[rowStart + x] = value;
    }
    pos += stride;
  }
  return { width, height, channels, pixels };
}

function comparePng(baselineBuffer, currentBuffer) {
  const a = decodePng(baselineBuffer);
  const b = decodePng(currentBuffer);
  if (a.width !== b.width || a.height !== b.height) {
    return { widthMismatch: true, a: [a.width, a.height], b: [b.width, b.height] };
  }
  const total = a.width * a.height;
  let differing = 0;
  let maxDelta = 0;
  for (let i = 0; i < total; i += 1) {
    const ai = i * a.channels;
    const bi = i * b.channels;
    const dr = Math.abs(a.pixels[ai] - b.pixels[bi]);
    const dg = Math.abs(a.pixels[ai + 1] - b.pixels[bi + 1]);
    const db = Math.abs(a.pixels[ai + 2] - b.pixels[bi + 2]);
    const delta = Math.max(dr, dg, db);
    if (delta > 8) differing += 1;
    if (delta > maxDelta) maxDelta = delta;
  }
  return { differing, total, ratio: total ? differing / total : 0, maxDelta };
}

// ---------------------------------------------------------------- app helpers

async function settleTerminal(cdp) {
  // Wait until the visible terminal text stops changing and layout has settled.
  let previous = null;
  let stable = 0;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const sample = await evaluate(
      cdp,
      `(() => {
        const rows = document.querySelector('.xterm-rows');
        const panes = document.querySelectorAll('.pane[data-pane-id]').length;
        return { text: rows?.textContent || '', panes, ready: Boolean(document.getElementById('boot-overlay')?.hidden) };
      })()`,
    );
    if (sample?.ready && sample.panes > 0 && sample.text.trim()) {
      if (sample.text === previous) stable += 1;
      else stable = 0;
      previous = sample.text;
      if (stable >= 3) break;
    }
    await wait(220);
  }
  await wait(350);
}

async function dismissOnboarding(cdp) {
  await wait(250);
  const hasModal = await evaluate(cdp, `document.querySelectorAll('.modal').length > 0`);
  if (!hasModal) return;
  await evaluate(
    cdp,
    `(() => {
      const buttons = Array.from(document.querySelectorAll('.modal button'));
      const start = buttons.find((el) => /开始使用/.test(el.textContent || '')) || document.querySelector('.modal [data-modal-close]');
      start?.click();
      return true;
    })()`,
  );
  await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'onboarding dismissed');
  await wait(250);
}

async function setViewport(cdp, width, height) {
  await cdp.command('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
    screenWidth: width,
    screenHeight: height,
  });
  await evaluate(cdp, `window.dispatchEvent(new Event('resize'))`);
  await wait(450);
}

async function capturePng(cdp) {
  const result = await cdp.command('Page.captureScreenshot', { format: 'png', fromSurface: true });
  return Buffer.from(result.data, 'base64');
}

async function injectAxe(cdp) {
  if (!fs.existsSync(AXE_PATH)) {
    throw new Error(`axe-core is not installed at ${AXE_PATH}; run npm install`);
  }
  const source = fs.readFileSync(AXE_PATH, 'utf8');
  await evaluate(cdp, `${source}\n;window.axe && window.axe.version`);
}

async function runAxe(cdp, label) {
  return evaluate(
    cdp,
    `(async () => {
      if (!window.axe) throw new Error('axe-core not injected');
      const result = await window.axe.run(document, {
        resultTypes: ['violations'],
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] },
      });
      return {
        version: window.axe.version,
        violations: result.violations.map((violation) => ({
          id: violation.id,
          impact: violation.impact || 'minor',
          help: violation.help,
          count: violation.nodes.length,
          nodes: violation.nodes.slice(0, 6).map((node) => ({
            target: node.target?.join?.(' ') || String(node.target),
            summary: String(node.failureSummary || '').replace(/\s+/g, ' ').slice(0, 240),
          })),
        })),
      };
    })()`,
  ).then((result) => ({ ...result, label }));
}

function formatViolations(violations) {
  return violations
    .map(
      (violation) =>
        `  - [${violation.impact}] ${violation.id} (${violation.count}): ${violation.help}\n${violation.nodes
          .slice(0, 4)
          .map((node) => `      ${node.target}${node.summary ? `\n        ${node.summary}` : ''}`)
          .join('\n')}`,
    )
    .join('\n');
}

async function openOverlay(cdp, kind) {
  if (kind === 'settings') {
    await evaluate(cdp, `document.getElementById('app-menu-btn').click()`);
    await wait(120);
    await evaluate(cdp, `document.querySelector('[data-app-action="settings"]')?.click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('settings-ui-theme'))`, Boolean, 5000, 'settings modal');
  } else if (kind === 'palette') {
    await evaluate(cdp, `document.getElementById('command-btn').click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('command-input'))`, Boolean, 5000, 'command palette');
  }
  await wait(250);
}

async function stabilizeSettingsModal(cdp) {
  // Mask volatile text (last update-check timestamp and available update count)
  // so visual baselines stay stable across hosts.
  await evaluate(
    cdp,
    `(() => {
      const root = document.querySelector('.modal');
      if (!root) return false;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let changed = false;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (
          !node.nodeValue ||
          (!node.nodeValue.includes('上次检查') && !node.nodeValue.includes('个已安装'))
        ) {
          continue;
        }
        const next = node.nodeValue
          .replace(
            /上次检查 \\d{4}\\/\\d{1,2}\\/\\d{1,2} \\d{1,2}:\\d{2}:\\d{2}/,
            '上次检查 2026/01/01 00:00:00',
          )
          .replace(/(\\d+ 个已安装)(?: · \\d+ 个可更新)?/, '$1 · 3 个可更新');
        if (next !== node.nodeValue) {
          node.nodeValue = next;
          changed = true;
        }
      }
      return changed;
    })()`,
  );
}

async function closeOverlay(cdp) {
  await evaluate(cdp, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'overlay closed');
  await wait(150);
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ui-a11y-'));
  const port = await freePort();
  const appData = path.join(temp, 'appdata');
  const localAppData = path.join(temp, 'localappdata');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (/^AGENTSPLIT/i.test(key) || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS') delete childEnv[key];
  }
  Object.assign(childEnv, {
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    AGENTSPLIT_HOME: path.join(temp, 'config'),
    AGENTSPLIT_NO_DAEMON: '1',
    AGENTSPLIT_MAGPIE_AUTOSTART: '0',
    AGENTSPLIT_PROCESS_SCAN: '0',
    AGENTSPLIT_SHELL_NO_PROFILE: '1',
    AGENTSPLIT_DISABLE_UPDATE_CHECK: '1',
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
  });
  const child = spawn(
    electronPath,
    [
      ROOT,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(temp, 'userdata')}`,
      '--disable-gpu',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    ],
    { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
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
    await cdp.command('Page.enable');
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
    if (!ready) {
      throw new Error(`UI did not finish booting${stderr ? `: ${stderr.split('\n').slice(-4).join(' | ')}` : ''}`);
    }
    // Stable appearance for screenshots: no blinking cursor, light UI, deterministic fonts/animations.
    await evaluate(
      cdp,
      `import('/src/api.js').then((m) =>
        m.apiFetch('/api/settings', {
          method: 'PUT',
          body: { terminalCursorBlink: false, terminalThemeFollowUi: false, uiTheme: 'light' },
        }),
      )`,
    );
    await evaluate(
      cdp,
      `(() => {
        const style = document.createElement('style');
        style.id = 'ui-a11y-stability';
        style.textContent = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }';
        document.head.appendChild(style);
        return true;
      })()`,
    );
    await dismissOnboarding(cdp);
    await settleTerminal(cdp);

    const failures = [];
    const report = [];

    const recordScreenshot = async (name) => {
      if (skipScreens) return;
      const current = await capturePng(cdp);
      const baselinePath = path.join(BASELINE_ROOT, name);
      if (updateBaselines) {
        fs.mkdirSync(BASELINE_ROOT, { recursive: true });
        fs.writeFileSync(baselinePath, current);
        report.push(`screenshot ${name}: baseline updated`);
        return;
      }
      if (!fs.existsSync(baselinePath)) {
        failures.push(`missing screenshot baseline ${path.relative(ROOT, baselinePath)} (run with --update)`);
        return;
      }
      const diff = comparePng(fs.readFileSync(baselinePath), current);
      if (diff.widthMismatch) {
        failures.push(`screenshot ${name}: dimension mismatch ${diff.a.join('x')} -> ${diff.b.join('x')}`);
        return;
      }
      const summary = `screenshot ${name}: ${diff.differing}/${diff.total} px differ (${(diff.ratio * 100).toFixed(3)}%, maxDelta=${diff.maxDelta})`;
      if (diff.ratio > maxDiffRatio) failures.push(`${summary} exceeds max-diff=${(maxDiffRatio * 100).toFixed(3)}%`);
      else report.push(summary);
    };

    for (const viewport of VIEWPORTS) {
      await setViewport(cdp, viewport.width, viewport.height);
      await recordScreenshot(`workspace-${viewport.width}x${viewport.height}.png`);
    }
    for (const viewport of VIEWPORTS) {
      await setViewport(cdp, viewport.width, viewport.height);
      await openOverlay(cdp, 'settings');
      await stabilizeSettingsModal(cdp);
      await wait(250);
      await recordScreenshot(`settings-${viewport.width}x${viewport.height}.png`);
      await closeOverlay(cdp);
    }

    if (!skipAxe) {
      await setViewport(cdp, 1365, 860);
      await injectAxe(cdp);
      const runs = [];
      runs.push(await runAxe(cdp, 'workspace@1365x860'));
      await setViewport(cdp, 520, 860);
      runs.push(await runAxe(cdp, 'workspace@520x860'));
      await setViewport(cdp, 1365, 860);
      await openOverlay(cdp, 'settings');
      runs.push(await runAxe(cdp, 'settings-modal@1365x860'));
      await closeOverlay(cdp);
      await setViewport(cdp, 520, 860);
      await openOverlay(cdp, 'settings');
      runs.push(await runAxe(cdp, 'settings-modal@520x860'));
      await closeOverlay(cdp);
      await setViewport(cdp, 1365, 860);
      await openOverlay(cdp, 'palette');
      runs.push(await runAxe(cdp, 'command-palette@1365x860'));
      await closeOverlay(cdp);

      let serious = 0;
      let totalViolations = 0;
      for (const run of runs) {
        const failedImpact = run.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical');
        const counts = run.violations.reduce((acc, item) => {
          acc[item.impact] = (acc[item.impact] || 0) + item.count;
          return acc;
        }, {});
        totalViolations += run.violations.reduce((sum, item) => sum + item.count, 0);
        serious += failedImpact.reduce((sum, item) => sum + item.count, 0);
        const ids = run.violations.map((item) => item.id).join(', ');
        report.push(
          `axe ${run.label}: ${run.violations.length ? `${run.violations.length} rule(s), ${JSON.stringify(counts)} [${ids}]` : 'clean'}`,
        );
        if (showAllImpacts && run.violations.length) {
          console.log(`axe details (${run.label}):\n${formatViolations(run.violations)}`);
        }
        if (failedImpact.length) {
          failures.push(`axe ${run.label} serious/critical violations:\n${formatViolations(failedImpact)}`);
        }
      }
      report.push(`axe total violations reported: ${totalViolations}, serious/critical: ${serious}`);
    }

    if (cdp.errors.length) failures.push(`page exceptions: ${cdp.errors.slice(0, 3).join(' | ')}`);
    for (const line of report) console.log(line);
    if (failures.length) {
      for (const failure of failures) console.error(`FAIL: ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `UI a11y/visual checks passed${updateBaselines ? ' (baselines updated)' : ''}${skipAxe ? ' [axe skipped]' : ''}${skipScreens ? ' [screens skipped]' : ''}.`,
    );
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
  console.error(`UI a11y/visual checks failed: ${err?.stack || err}`);
  process.exitCode = 1;
});
