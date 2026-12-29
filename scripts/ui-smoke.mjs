#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordVerificationExperience } from '../src/capabilities/experience.js';
import { createCdp, evaluate, freePort, wait, waitForEval, waitForTarget } from './lib/electron-cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronModule = await import('electron');
const packaged = process.argv[2];
const electronPath = packaged || electronModule.default || electronModule;

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-ui-smoke-'));
  const port = await freePort();
  const appData = path.join(temp, 'appdata');
  const localAppData = path.join(temp, 'localappdata');
  const projectB = path.join(temp, 'project-b');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  const childEnv = {
    ...process.env,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    AGENTSPLIT_HOME: path.join(temp, 'config'),
    AGENTSPLIT_KNOWLEDGE_DIR: path.join(temp, 'knowledge'),
    AGENTSPLIT_NO_DAEMON: '1',
    AGENTSPLIT_MAGPIE_AUTOSTART: '0',
    AGENTSPLIT_PROCESS_SCAN: '0',
    AGENTSPLIT_SHELL_NO_PROFILE: '1',
    AGENTSPLIT_DISABLE_UPDATE_CHECK: '1',
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.NODE_OPTIONS;
  const launchedAt = Date.now();
  const child = spawn(
    electronPath,
    [
      ...(packaged ? [`--cwd=${ROOT}`] : [ROOT]),
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(temp, 'userdata')}`,
      '--disable-gpu',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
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
    console.log('Boot to visible terminal (ms):', Date.now() - launchedAt);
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
    const openHandoff = async () => {
      await evaluate(cdp, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true }))`);
      await waitForEval(cdp, "!!document.querySelector('#command-input')", Boolean, 4000, 'palette for project center');
      await evaluate(cdp, `(() => {
        const input = document.querySelector('#command-input');
        input.value = '工程概览与续作';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-command-index="0"]').click();
      })()`);
      await waitForEval(cdp, "document.querySelector('.modal [data-note]')?.value", (value) => value?.includes('待继续'), 16000, 'project handoff');
    };
    await openHandoff();
    await evaluate(cdp, `(() => {
      const area = document.querySelector('.modal [data-note]');
      area.value = 'smoke-draft';
      area.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.modal [data-save]').click();
      document.querySelector('.modal [data-refresh]').click();
    })()`);
    await waitForEval(cdp, "!document.querySelector('.modal [data-refresh]').disabled", Boolean, 16000, 'refresh handoff');
    await evaluate(cdp, `(() => {
      if (document.querySelector('[data-note]').value !== 'smoke-draft') throw Error('refresh replaced saved draft');
      document.querySelector('[data-tool=memory-center]').click();
      if (!document.querySelector('#mc-tab-knowledge.is-active')) throw Error('wrong knowledge tab');
      document.querySelector('.modal [data-modal-close]').click();
    })()`);
    await openHandoff();
    await evaluate(cdp, `(() => {
      const area = document.querySelector('.modal [data-note]');
      document.querySelector('.modal [data-load]').click();
      if (area.value !== 'smoke-draft') throw Error('restore failed');
      document.querySelector('.modal [data-knowledge]').click();
    })()`);
    await waitForEval(cdp, "document.querySelector('#mc-doc-editor')?.value", (v) => v === 'smoke-draft', 4000, 'knowledge draft');
    await evaluate(cdp, `(() => {
      const $ = s => document.querySelector(s);
      window.__kbConfirm = window.confirm;
      window.__kbPrompts = 0;
      window.confirm = () => { window.__kbPrompts++; return false; };
      $('.modal [data-modal-close]').click();
      $('[data-mc-cancel-doc]').click();
      if (window.__kbPrompts !== 2 || $('#mc-doc-editor')?.value !== 'smoke-draft') throw Error('unguarded draft');
      $('#mc-doc-path').value = 'smoke.md';
      window.__kbFetch = window.fetch;
      window.fetch = async (url, options) => {
        const response = await window.__kbFetch(url, options);
        if (url === '/api/knowledge/doc' && ['POST', 'PUT'].includes(options?.method)) {
          await new Promise(resolve => { window.__finishKB = resolve; });
        }
        return response;
      };
    })()`);
    for (const suffix of ['-created', '-edited']) {
      await evaluate(cdp, "document.querySelector('[data-mc-save-doc]').click()");
      await waitForEval(cdp, '!!window.__finishKB', Boolean, 6000, 'pending knowledge save');
      await evaluate(cdp, `(() => {
        const area = document.querySelector('#mc-doc-editor');
        area.value += '${suffix}';
        area.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.modal [data-modal-close]').click();
        if (!area.isConnected || window.__kbPrompts !== 2) throw Error('closed during save');
        window.__finishKB(); delete window.__finishKB;
      })()`);
      await waitForEval(cdp, "document.querySelector('[data-mc-save-doc]')?.disabled === false", Boolean, 4000, 'knowledge save completed');
      const value = await evaluate(cdp, "document.querySelector('#mc-doc-editor').value");
      if (!value.endsWith(suffix)) throw Error('lost typing during save');
    }
    await evaluate(cdp, `(() => {
      window.fetch = (url, options) => url === '/api/knowledge/doc' && options?.method === 'PUT'
        ? Promise.reject(Error('simulated offline save')) : window.__kbFetch(url, options);
      document.querySelector('[data-mc-save-doc]').click();
    })()`);
    await waitForEval(cdp, "document.querySelector('#mc-error')?.hidden === false && !document.querySelector('[data-mc-save-doc]')?.disabled", Boolean, 4000, 'failed save recovery');
    await evaluate(cdp, `(() => {
      window.fetch = window.__kbFetch;
      if (document.querySelector('#mc-doc-editor')?.value !== 'smoke-draft-created-edited') throw Error('failed save lost draft');
      document.querySelector('[data-mc-save-doc]').click();
    })()`);
    await waitForEval(cdp, "!!document.querySelector('[data-mc-move-doc]')", Boolean, 5000, 'saved knowledge document');
    if (fs.readFileSync(path.join(temp, 'knowledge', 'smoke.md'), 'utf8') !== 'smoke-draft-created-edited') throw Error('wrong saved Markdown');
    fs.writeFileSync(path.join(temp, 'knowledge', 'other.md'), 'Second document');
    await waitForEval(cdp, `(() => {
      document.querySelector('[data-mc-move-doc]')?.click();
      return !!document.querySelector('#mc-doc-new-path');
    })()`, Boolean, 4000, 'rename knowledge document');
    await evaluate(cdp, `(() => {
      const input = document.querySelector('#mc-doc-new-path');
      input.value = 'renamed.md';
      document.querySelector('[data-mc-cancel-doc]').click();
      if (!input.isConnected || window.__kbPrompts !== 3) throw Error('unguarded rename');
      window.confirm = window.__kbConfirm;
      document.querySelector('[data-mc-save-doc]').click();
    })()`);
    await waitForEval(cdp, "!!document.querySelector('[data-mc-move-doc]')", Boolean, 5000, 'moved knowledge document');
    if (fs.readFileSync(path.join(temp, 'knowledge', 'renamed.md'), 'utf8') !== 'smoke-draft-created-edited') throw Error('wrong moved Markdown');
    await waitForEval(cdp, "!!document.querySelector('[data-mc-doc=\"other.md\"]')", Boolean, 5000, 'second document');
    await evaluate(cdp, `(() => {
      window.fetch = async (url, options) => {
        const response = await window.__kbFetch(url, options);
        if (options?.method === 'DELETE' && url.startsWith('/api/knowledge/doc?')) {
          await new Promise(resolve => { window.__finishDelete = resolve; });
        }
        return response;
      };
      window.confirm = () => true;
      document.querySelector('[data-mc-delete-doc]').click();
      window.confirm = window.__kbConfirm;
    })()`);
    await waitForEval(cdp, '!!window.__finishDelete', Boolean, 5000, 'pending delete');
    await evaluate(cdp, "document.querySelector('[data-mc-doc=\"other.md\"]').click()");
    const otherPreview = "document.querySelector('#mc-kb-doc').textContent.includes('Second document')";
    await waitForEval(cdp, otherPreview, Boolean, 4000, 'switch during delete');
    await evaluate(cdp, 'window.fetch = window.__kbFetch; window.__finishDelete()');
    await waitForEval(cdp, "document.querySelector('#mc-kb-count').textContent === '1 / 1'", Boolean, 4000, 'delete refreshed');
    if (!await evaluate(cdp, otherPreview)) throw Error('delete cleared newer selection');
    await evaluate(cdp, `(() => {
      window.fetch = async (url, options) => {
        const response = await window.__kbFetch(url, options);
        if (url.startsWith('/api/knowledge/doc?')) {
          await new Promise(resolve => { window.__finishRead = resolve; });
        }
        return response;
      };
      document.querySelector('[data-mc-doc]').click();
    })()`);
    await waitForEval(cdp, '!!window.__finishRead', Boolean, 5000, 'pending preview');
    await evaluate(cdp, `(() => {
      document.querySelector('#mc-kb-query').value = 'no-matching-document';
      document.querySelector('#mc-kb-refresh').click();
    })()`);
    await waitForEval(cdp, "document.querySelector('#mc-kb-count').textContent === '0 / 1'", Boolean, 4000, 'filtered pending preview');
    const emptyPreview = "document.querySelector('#mc-kb-doc strong')?.textContent === '选择左侧文档预览'";
    if (!await evaluate(cdp, emptyPreview)) throw Error('filtered preview still loading');
    await evaluate(cdp, 'window.fetch = window.__kbFetch; window.__finishRead()');
    const learned = await recordVerificationExperience({
      configDir: childEnv.AGENTSPLIT_HOME, env: { AGENTSPLIT_KNOWLEDGE_DIR: childEnv.AGENTSPLIT_KNOWLEDGE_DIR },
      projectPath: ROOT, result: { ok: true, checks: [{ command: 'npm test', ok: true, exitCode: 0 }] },
    });
    if (!learned.knowledgePath) throw Error('missing learned knowledge path');
    const learnedText = fs.readFileSync(path.join(childEnv.AGENTSPLIT_KNOWLEDGE_DIR, learned.knowledgePath), 'utf8');
    if (!learnedText.includes('npm test')) throw Error('wrong learned content');
    await evaluate(cdp, `(() => {
      const input = document.querySelector('#mc-kb-query');
      input.value = '';
      document.querySelector('#mc-kb-refresh').click();
    })()`);
    await waitForEval(cdp, `Array.from(document.querySelectorAll('[data-mc-doc]')).some(el => el.dataset.mcDoc === ${JSON.stringify(learned.knowledgePath)})`, Boolean, 5000, 'learned note listed');
    if (await evaluate(cdp, "!!document.querySelector('.mc-candidate')")) throw Error('candidate review UI still present');
    await evaluate(cdp, "document.querySelector('.modal [data-modal-close]').click()");
    await waitForEval(cdp, "!document.querySelector('.modal')", Boolean, 4000, 'close project handoff');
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
        q.enqueue('p', 'abc');
        const queued = q.enqueue('p', 'de\\r');
        const sent = [];
        const drained = q.drain('p', (chunk) => { sent.push(chunk); return true; });
        if (queued.dropped !== 6 || sent.length || drained.remaining || q.pending('p')) return false;
        q.enqueue('p', 'valid');
        q.drain('p', chunk => sent.push(chunk));
        return sent.join('') === 'valid' && sent.length === 3;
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

    const pageApi = (pathname, transform = '') =>
      `import('/src/api.js').then((m) => m.apiFetch(${JSON.stringify(pathname)})${transform})`;
    // Settings persistence through the real settings modal and server API.
    await evaluate(cdp, `document.getElementById('rail-settings-btn').click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('settings-font-size'))`, Boolean, 5000, 'settings modal');
    const settingsBefore = await evaluate(cdp, pageApi('/api/settings', '.then((d) => d.settings)'));
    const wantedFont = settingsBefore.terminalFontSize === 17 ? 18 : 17;
    const wantedTheme = settingsBefore.terminalTheme === 'light' ? 'dark' : 'light';
    await evaluate(
      cdp,
      `(() => {
        const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
        const font = document.getElementById('settings-font-size');
        font.value = '${wantedFont}';
        fire(font, 'input'); fire(font, 'change'); fire(font, 'blur');
        const line = document.getElementById('settings-line-height');
        line.value = '1.35';
        fire(line, 'input'); fire(line, 'change'); fire(line, 'blur');
        const theme = document.getElementById('settings-theme');
        theme.value = '${wantedTheme}';
        fire(theme, 'change');
        return true;
      })()`,
    );
    await waitForEval(
      cdp,
      pageApi('/api/settings', '.then((d) => d.settings)'),
      (s) => s?.terminalFontSize === wantedFont && s?.terminalLineHeight === 1.35 && s?.terminalTheme === wantedTheme,
      6000,
      'settings persisted to server',
    );
    await evaluate(cdp, `document.querySelector('.modal [data-modal-close]')?.click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'settings modal closed');
    await evaluate(cdp, `document.getElementById('rail-settings-btn').click()`);
    const reopenedSettings = await waitForEval(
      cdp,
      `(() => {
        const font = document.getElementById('settings-font-size');
        if (!font) return null;
        return {
          font: Number(font.value),
          line: Number(document.getElementById('settings-line-height')?.value),
          theme: document.getElementById('settings-theme')?.value,
        };
      })()`,
      (value) => value && value.font === wantedFont && value.line === 1.35 && value.theme === wantedTheme,
      5000,
      'settings reflected after reopening modal',
    );
    if (!reopenedSettings) throw new Error('settings modal did not reopen');
    await evaluate(cdp, `document.querySelector('.modal [data-modal-close]')?.click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'settings modal closed again');

    // Magpie status window and redacted logs modal.
    await evaluate(cdp, `document.getElementById('app-menu-btn').click()`);
    await wait(120);
    await evaluate(cdp, `document.querySelector('[data-app-action="window"]')?.click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('magpie-logs'))`, Boolean, 5000, 'Magpie window modal');
    await evaluate(cdp, `document.getElementById('magpie-logs')?.click()`);
    await waitForEval(
      cdp,
      `document.getElementById('magpie-logs-content')?.textContent || ''`,
      (text) => Boolean(text) && !String(text).includes('正在读取日志'),
      5000,
      'Magpie logs modal loaded',
    );
    await evaluate(cdp, `document.querySelector('.modal-foot [data-modal-close]')?.click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'Magpie logs modal closed');

    // Command snippet create, palette search and insertion into the focused pane.
    await evaluate(cdp, `document.getElementById('command-btn').click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('command-input'))`, Boolean, 4000, 'command palette');
    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('command-input');
        input.value = '命令片段库';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    await waitForEval(cdp, `document.querySelectorAll('#command-list .command-item').length`, (n) => n > 0, 3000, 'snippet palette command');
    await evaluate(cdp, `document.querySelector('#command-list .command-item')?.click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('snippet-title'))`, Boolean, 4000, 'snippet modal');
    const snippetTitle = `Smoke snippet ${Date.now()}`;
    await evaluate(
      cdp,
      `(() => {
        document.getElementById('snippet-title').value = ${JSON.stringify(snippetTitle)};
        document.getElementById('snippet-description').value = 'Created by UI smoke';
        document.getElementById('snippet-command').value = 'echo UI_SMOKE_SNIPPET';
        document.getElementById('snippet-save').click();
        return true;
      })()`,
    );
    const snippets = await waitForEval(
      cdp,
      pageApi('/api/snippets', '.then((d) => d.snippets)'),
      (list) => Array.isArray(list) && list.some((item) => item.title === snippetTitle),
      5000,
      'snippet saved through API',
    );
    await waitForEval(
      cdp,
      `document.querySelectorAll('#snippet-list .snippet-item').length`,
      (n) => n >= 1,
      3000,
      'snippet list rendered',
    );
    await evaluate(cdp, `document.querySelector('.modal-foot [data-modal-close]')?.click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'snippet modal closed');
    await evaluate(cdp, `document.getElementById('command-btn').click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('command-input'))`, Boolean, 4000, 'command palette for snippet');
    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('command-input');
        input.value = ${JSON.stringify(snippetTitle)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    await waitForEval(
      cdp,
      `Array.from(document.querySelectorAll('#command-list .command-item .command-title')).map((el) => el.textContent).join('|')`,
      (text) => String(text).includes(`插入片段：${snippetTitle}`),
      3000,
      'snippet entry in command palette',
    );
    await evaluate(
      cdp,
      `(() => {
        const row = Array.from(document.querySelectorAll('#command-list .command-item')).find((el) => el.textContent.includes(${JSON.stringify(snippetTitle)}));
        row?.click();
        return Boolean(row);
      })()`,
    );
    await waitForEval(
      cdp,
      `Array.from(document.querySelectorAll('.toast-title')).map((el) => el.textContent).join('|')`,
      (text) => String(text).includes('已插入命令片段'),
      3000,
      'snippet insertion toast',
    );
    if (!snippets.length) throw new Error('snippet list unexpectedly empty');

    const workspaceOk = await evaluate(
      cdp,
      `(() => {
        const prefs = JSON.parse(localStorage.getItem('agentsplit.prefs.v2') || 'null');
        const entries = Object.values(prefs?.workspaces || {});
        return entries.length > 0 && entries.some((item) => item && item.layout);
      })()`,
    );
    if (!workspaceOk) throw new Error('per-project workspace prefs were not persisted');

    const openPicker = async () => {
      await evaluate(cdp, `document.getElementById('project-chip').click()`);
      await waitForEval(cdp, `Boolean(document.getElementById('project-path'))`, Boolean, 4000, 'project picker');
    };
    const switchProject = async (target, { launchShell = false } = {}) => {
      const acceptedPaths = [target];
      try {
        acceptedPaths.push(fs.realpathSync(target));
      } catch {
        // use the literal path only
      }
      const normalizePathText = (value) => String(value || '').trim().replace(/[\\/]+$/, '');
      const acceptedNormalized = new Set(acceptedPaths.map(normalizePathText));
      await openPicker();
      await evaluate(
        cdp,
        `(() => {
          const input = document.getElementById('project-path');
          input.value = ${JSON.stringify(target)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('project-confirm')?.click();
          return true;
        })()`,
      );
      await waitForEval(
        cdp,
        `Boolean(document.getElementById('launch-form')) || document.querySelectorAll('.modal').length === 0`,
        Boolean,
        5000,
        'project selected',
      );
      if (launchShell) {
        await waitForEval(cdp, `Boolean(document.getElementById('launch-submit'))`, Boolean, 4000, 'launch modal for new project');
        await evaluate(cdp, `document.getElementById('launch-submit')?.click()`);
        await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 6000, 'new project pane launched');
        await waitForEval(
          cdp,
          `document.querySelectorAll('.pane[data-pane-id]').length`,
          (n) => n >= 1,
          5000,
          'new project pane rendered',
        );
      } else {
        await wait(150);
        await evaluate(cdp, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
        await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'launch modal closed after switch');
      }
      await waitForEval(
        cdp,
        `document.getElementById('project-chip-path')?.textContent || ''`,
        (text) => acceptedNormalized.has(normalizePathText(text)),
        4000,
        'project chip updated',
      );
    };

    const initialWorkspaces = await waitForEval(
      cdp,
      pageApi('/api/projects/workspaces'),
      (data) =>
        Array.isArray(data?.workspaces) &&
        data.workspaces.some((item) => item.panes?.length >= 1),
      6000,
      'initial project workspace synced to server',
    );
    if (!initialWorkspaces.workspaces.some((item) => item.panes?.[0]?.cwd)) {
      throw new Error('server workspace snapshot missing pane cwd');
    }
    const initialPanes = await waitForEval(
      cdp,
      pageApi('/api/state'),
      (state) => Array.isArray(state?.panes) && state.panes.some((pane) => pane.id === 'p1' && pane.running),
      5000,
      'initial project pane running',
    );
    const paneA = initialPanes.panes.find((pane) => pane.id === 'p1');

    await switchProject(projectB, { launchShell: true });
    await waitForEval(
      cdp,
      pageApi('/api/state'),
      (state) =>
        Array.isArray(state?.panes) &&
        state.panes.some((pane) => pane.id !== 'p1' && pane.running) &&
        state.panes.some((pane) => pane.id === 'p1' && pane.running),
      6000,
      'project B pane running while project A pane stays alive',
    );
    const paneIdsAfterB = await waitForEval(
      cdp,
      `Array.from(document.querySelectorAll('.pane[data-pane-id]')).map((el) => el.dataset.paneId)`,
      (ids) => Array.isArray(ids) && ids.length === 1 && ids[0] !== 'p1',
      4000,
      'project B shows only its pane',
    );
    const paneBId = paneIdsAfterB[0];
    await waitForEval(
      cdp,
      pageApi('/api/projects/workspaces'),
      (data) => Array.isArray(data?.workspaces) && data.workspaces.length >= 2,
      6000,
      'second project workspace synced to server',
    );

    await switchProject(ROOT);
    await waitForEval(
      cdp,
      `Array.from(document.querySelectorAll('.pane[data-pane-id]')).map((el) => el.dataset.paneId)`,
      (ids) => Array.isArray(ids) && ids.length === 1 && ids[0] === 'p1',
      5000,
      'project A shows its original live pane',
    );
    const stateAfterReturn = await evaluate(cdp, pageApi('/api/state'));
    if (!stateAfterReturn.panes.some((pane) => pane.id === 'p1' && pane.running && pane.pid === paneA.pid)) {
      throw new Error('project A pane was not kept alive across project switch');
    }
    if (!stateAfterReturn.panes.some((pane) => pane.id === paneBId && pane.running)) {
      throw new Error('project B pane stopped when switching away');
    }

    await switchProject(projectB);
    await waitForEval(
      cdp,
      `Array.from(document.querySelectorAll('.pane[data-pane-id]')).map((el) => el.dataset.paneId)`,
      (ids) => Array.isArray(ids) && ids.length === 1 && ids[0] === paneBId,
      5000,
      'project B restores its live pane',
    );
    await waitForEval(
      cdp,
      pageApi('/api/state'),
      (state) => state?.panes?.some((pane) => pane.id === 'p1' && pane.running),
      4000,
      'project A pane still running in background',
    );
    await switchProject(ROOT);
    const switchedPrefs = await evaluate(
      cdp,
      `(() => {
        const prefs = JSON.parse(localStorage.getItem('agentsplit.prefs.v2') || 'null');
        return { projectPath: prefs?.projectPath || '', keys: Object.keys(prefs?.workspaces || {}) };
      })()`,
    );
    if (switchedPrefs.projectPath !== ROOT || switchedPrefs.keys.length < 2) {
      throw new Error(`workspace switch did not persist both projects: ${JSON.stringify(switchedPrefs)}`);
    }
    await waitForEval(
      cdp,
      `Array.from(document.querySelectorAll('.pane[data-pane-id]')).map((el) => el.dataset.paneId)`,
      (ids) => Array.isArray(ids) && ids.length === 1 && ids[0] === 'p1',
      5000,
      'project A view restored before editor checks',
    );

    // File editor dirty-close guard through Quick Open -> preview -> edit -> cancel.
    await evaluate(
      cdp,
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`,
    );
    await waitForEval(cdp, `Boolean(document.getElementById('quick-open-input'))`, Boolean, 4000, 'Quick Open for editor guard');
    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('quick-open-input');
        input.value = 'package.json';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    await waitForEval(cdp, `document.querySelectorAll('#quick-open-list .command-item').length`, (n) => n > 0, 5000, 'Quick Open result for editor');
    await evaluate(cdp, `document.querySelector('#quick-open-list .command-item')?.click()`);
    await waitForEval(
      cdp,
      `(() => { const button = document.getElementById('file-preview-edit'); return Boolean(button && !button.hidden); })()`,
      Boolean,
      5000,
      'file preview modal editable',
    );
    await evaluate(cdp, `document.getElementById('file-preview-edit')?.click()`);
    await waitForEval(cdp, `Boolean(document.getElementById('file-edit-content'))`, Boolean, 4000, 'file editor mode');
    // Delay saves to verify browser drafts without modifying the source file.
    await evaluate(cdp, `(() => {
      window.__editorFetch = window.fetch;
      window.__editorSaves = [];
      window.fetch = (url, options) => {
        if (url === '/api/project/file' && options?.method === 'PUT') {
          window.__editorSaves.push(JSON.parse(options.body));
          return new Promise(resolve => {
            window.__finishEditorSave = () => resolve(new Response(JSON.stringify({
              hash: 'ui-save-' + window.__editorSaves.length,
              size: window.__editorSaves.at(-1).content.length, mtimeMs: Date.now(),
            }), { status: 200 }));
          });
        }
        return window.__editorFetch(url, options);
      };
      const ta = document.getElementById('file-edit-content');
      ta.value += ' first saved edit';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('file-preview-save').click();
      ta.value += ' later unsaved edit';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.modal-foot [data-modal-close]').click();
      if (!document.getElementById('file-edit-content')) throw new Error('save-in-progress editor closed');
      window.__finishEditorSave();
    })()`);
    await waitForEval(
      cdp,
      `(() => ({ draft: document.getElementById('file-edit-content')?.value, hint: document.getElementById('file-edit-hint')?.textContent }))()`,
      (value) => value?.draft?.endsWith(' later unsaved edit') && value.hint.includes('已修改'),
      4000,
      'typing during save remains an unsaved draft',
    );
    await evaluate(cdp, `(() => {
      document.getElementById('file-preview-save').click();
      if (window.__editorSaves[1]?.expectedHash !== 'ui-save-1') throw new Error('second save used a stale disk hash');
      window.__finishEditorSave();
      window.fetch = window.__editorFetch;
    })()`);
    await waitForEval(cdp, `!document.getElementById('file-edit-content')`, Boolean, 4000, 'second save exits editor');
    await evaluate(cdp, `document.getElementById('file-preview-edit')?.click()`);
    await evaluate(
      cdp,
      `(() => {
        const ta = document.getElementById('file-edit-content');
        ta.value = ta.value + '\\n// ui-smoke-unsaved-change';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('file-preview-cancel')?.click();
        return true;
      })()`,
    );
    const armed = await waitForEval(
      cdp,
      `document.getElementById('file-preview-cancel')?.textContent || ''`,
      (text) => String(text).includes('确认放弃修改'),
      3000,
      'file editor discard armed',
    );
    if (!String(armed).includes('确认放弃修改')) throw new Error('file editor discard was not armed');
    await evaluate(cdp, `document.querySelector('.modal-foot [data-modal-close]')?.click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'file editor modal closed after guard');

    // Mock Git reads and Stash actions so review regressions cannot mutate this repository.
    await evaluate(cdp, `(() => {
      window.__gitReviewFetch = window.fetch;
      window.__gitReviewTruncated = true;
      window.fetch = (url, options) => {
        const route = String(url).split('?')[0];
        let data;
        if (route === '/api/github/project') data = { github: false, isGit: true };
        else if (route === '/api/git/changes') data = { isGit: true, changes: [{ path: 'review.txt', unstaged: true, status: 'modified' }] };
        else if (route === '/api/git/commits') data = { commits: [] };
        else if (route === '/api/git/stashes') data = { stashes: [{ index: 0, hash: 'a'.repeat(40), message: 'review fixture' }] };
        else if (route === '/api/git/diff') data = { diff: 'diff --git a/review.txt b/review.txt\\n--- a/review.txt\\n+++ b/review.txt\\n@@ -1 +1 @@\\n-old\\n+new\\n', truncated: window.__gitReviewTruncated, diffHash: 'b'.repeat(64) };
        else if (route === '/api/git/stash' && options?.method === 'POST') {
          window.__gitReviewStashBody = JSON.parse(options.body);
          return Promise.resolve(new Response(JSON.stringify({ code: 'STASH_CHANGED', error: 'review fixture changed' }), { status: 409 }));
        } else return window.__gitReviewFetch(url, options);
        return Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));
      };
      document.getElementById('app-menu-btn').click();
    })()`);
    await evaluate(cdp, `document.querySelector('[data-app-action="github-project"]')?.click()`);
    await waitForEval(cdp, `Boolean(document.querySelector('[data-change-path="review.txt"]'))`, Boolean, 5000, 'Git review fixture');
    await evaluate(cdp, `document.querySelector('[data-change-path="review.txt"]').click()`);
    await waitForEval(cdp, `document.querySelector('.gh-diff-body')?.textContent.includes('已截断')`, Boolean, 4000, 'truncated diff loaded');
    if (await evaluate(cdp, `Boolean(document.querySelector('[data-hunk-action]'))`)) throw new Error('truncated diff exposes hunk actions');
    await evaluate(cdp, `window.__gitReviewTruncated = false; document.querySelector('[data-change-path="review.txt"]').click()`);
    await waitForEval(cdp, `Boolean(document.querySelector('[data-hunk-action]'))`, Boolean, 4000, 'complete diff permits hunk actions');
    await evaluate(cdp, `document.querySelector('[data-stash-action="apply"]').click()`);
    await waitForEval(cdp, `window.__gitReviewStashBody?.expectedHash`, (hash) => hash === 'a'.repeat(40), 4000, 'Stash request carries selected hash');
    await waitForEval(cdp, `!document.getElementById('gh-project-refresh')?.disabled`, Boolean, 4000, 'stale Stash list refreshed');
    await evaluate(cdp, `window.fetch = window.__gitReviewFetch; document.querySelector('.modal-foot [data-modal-close]').click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'Git review modal closed');

    // Mock the GitHub dashboard APIs to cover cursor forwarding, server-side search/filter, rollback and focus.
    await evaluate(
      cdp,
      `(() => {
        window.__ghFetch = window.fetch;
        window.__ghCalls = [];
        window.__ghFailIssues = false;
        const mkPr = (number, title, decision) => ({ number, title, url: 'https://github.com/octocat/demo/pull/' + number, draft: false, author: 'alice', headBranch: 'branch-' + number, labels: [], reviewDecision: decision || 'review_required', additions: 1, deletions: 0, changedFiles: 1, mergeable: 'mergeable', updatedAt: '2026-01-02T00:00:00Z' });
        const mkIssue = (number, title) => ({ number, title, url: 'https://github.com/octocat/demo/issues/' + number, author: 'bob', labels: [], assignees: [], milestone: '', updatedAt: '2026-01-02T00:00:00Z' });
        const pr1 = mkPr(1, 'PR one');
        const pr2 = mkPr(2, 'PR two', 'approved');
        const pr3 = mkPr(3, 'PR three');
        const prNeedle = mkPr(9, 'PR Needle');
        const issue1 = mkIssue(1, 'Issue one');
        const issue2 = mkIssue(2, 'Issue two');
        const issueNeedle = mkIssue(9, 'Issue Needle');
        const commit1 = { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', author: 'Alice', date: '2026-01-02T00:00:00Z', refs: ['HEAD -> main'], subject: 'Commit one' };
        const commitNeedle = { hash: 'b'.repeat(40), shortHash: 'bbbbbbb', author: 'Alice', date: '2026-01-02T00:00:00Z', refs: [], subject: 'Commit Needle' };
        const project = {
          projectPath: 'D:\\\\Users\\\\cmd',
          gitRoot: 'D:\\\\Users\\\\cmd',
          isGit: true,
          github: true,
          authenticated: true,
          error: null,
          remoteUrl: 'https://github.com/octocat/demo',
          repo: { fullName: 'octocat/demo', url: 'https://github.com/octocat/demo', description: 'demo', private: false, archived: false, defaultBranch: 'main', viewerPermission: 'ADMIN' },
          branch: { name: 'main', ahead: 0, behind: 0, dirty: false, changedFiles: 0 },
          latestCommit: { shortHash: 'aaaaaaa', subject: 'Commit one', author: 'Alice', date: '2026-01-02T00:00:00Z' },
          prs: [pr1, pr2],
          issues: [issue1],
          runs: [],
          hasMore: { prs: true, issues: true, runs: false },
          cursors: { prs: 'cursor-prs-1', issues: 'cursor-issues-1', runs: null },
        };
        const respond = (data, status = 200) => Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }));
        window.fetch = (url, options) => {
          const text = String(url);
          window.__ghCalls.push(text);
          const parsedUrl = new URL(text, location.origin);
          const route = parsedUrl.pathname;
          const params = parsedUrl.searchParams;
          if (route === '/api/github/project') return respond(project);
          if (route === '/api/github/list') {
            const kind = params.get('kind');
            const search = params.get('search') || '';
            const filter = params.get('filter') || 'all';
            const cursor = params.get('cursor') || '';
            if (search === 'needle') {
              return respond({ kind, items: kind === 'prs' ? [prNeedle] : kind === 'issues' ? [issueNeedle] : [], offset: 0, limit: 20, nextCursor: null, nextOffset: null, hasMore: false, scanned: 1, scanLimited: false, search, filter });
            }
            if (kind === 'prs') {
              if (filter === 'approved') return respond({ kind, items: [pr2], offset: 0, limit: 20, nextCursor: null, nextOffset: null, hasMore: false, scanned: 1, scanLimited: false, search, filter });
              if (cursor === 'cursor-prs-1') return respond({ kind, items: [pr3], offset: 0, limit: 20, nextCursor: null, nextOffset: null, hasMore: false, scanned: 1, scanLimited: false, search, filter });
              return respond({ kind, items: [pr1, pr2], offset: 0, limit: 20, nextCursor: 'cursor-prs-1', nextOffset: 'cursor-prs-1', hasMore: true, scanned: 2, scanLimited: false, search, filter });
            }
            if (kind === 'issues') {
              if (cursor === 'cursor-issues-1') {
                if (window.__ghFailIssues) return respond({ error: 'mock issue page failure' }, 500);
                return respond({ kind, items: [issue2], offset: 0, limit: 20, nextCursor: null, nextOffset: null, hasMore: false, scanned: 1, scanLimited: false, search, filter });
              }
              return respond({ kind, items: [issue1], offset: 0, limit: 20, nextCursor: 'cursor-issues-1', nextOffset: 'cursor-issues-1', hasMore: true, scanned: 1, scanLimited: false, search, filter });
            }
            return respond({ kind, items: [], offset: 0, limit: 20, nextCursor: null, nextOffset: null, hasMore: false, scanned: 0, scanLimited: false, search, filter });
          }
          if (route === '/api/git/commits') {
            const search = params.get('search') || '';
            const list = search === 'needle' ? [commitNeedle] : [commit1];
            return respond({ isGit: true, commits: list, offset: 0, limit: 8, hasMore: search === 'needle' ? false : true, nextOffset: list.length });
          }
          if (route === '/api/git/changes') return respond({ isGit: true, changes: [], counts: { total: 0, staged: 0, unstaged: 0, untracked: 0 } });
          if (route === '/api/git/stashes') return respond({ isGit: true, stashes: [] });
          return window.__ghFetch(url, options);
        };
        document.getElementById('app-menu-btn').click();
      })()`,
    );
    await evaluate(cdp, `document.querySelector('[data-app-action="github-project"]')?.click()`);
    await waitForEval(
      cdp,
      `document.querySelectorAll('[data-gh-dashboard-section="prs"] .gh-row').length`,
      (n) => n === 2,
      5000,
      'GitHub dashboard fixture loaded',
    );
    await waitForEval(
      cdp,
      `document.querySelector('#gh-dashboard-tab-prs')?.dataset.count || ''`,
      (count) => count === '2+',
      3000,
      'GitHub pagination count indicator',
    );
    await evaluate(cdp, `document.querySelector('#gh-dashboard-tab-prs').click()`);
    await waitForEval(
      cdp,
      `document.querySelector('#gh-dashboard-more')?.textContent || ''`,
      (text) => text.includes('加载更多 PR'),
      3000,
      'view-aware PR load-more label',
    );
    await evaluate(cdp, `document.querySelector('#gh-dashboard-more').click()`);
    await waitForEval(
      cdp,
      `document.querySelectorAll('[data-gh-dashboard-section="prs"] .gh-row').length`,
      (n) => n === 3,
      4000,
      'PR cursor page appended',
    );
    const prCursorSent = await evaluate(
      cdp,
      `window.__ghCalls.some((url) => url.includes('/api/github/list?') && url.includes('kind=prs') && url.includes('cursor=cursor-prs-1'))`,
    );
    if (!prCursorSent) throw new Error('load more did not forward the opaque PR cursor');
    await waitForEval(
      cdp,
      `document.activeElement?.id || ''`,
      (id) => id === 'gh-project-refresh',
      3000,
      'focus moves to refresh when PR list is exhausted',
    );

    await evaluate(cdp, `document.querySelector('#gh-dashboard-tab-issues').click()`);
    await waitForEval(
      cdp,
      `document.querySelector('#gh-dashboard-more')?.textContent || ''`,
      (text) => text.includes('加载更多 Issue'),
      3000,
      'Issue load-more label',
    );
    await evaluate(cdp, `window.__ghFailIssues = true; document.querySelector('#gh-dashboard-more').click()`);
    await waitForEval(
      cdp,
      `document.getElementById('gh-project-error')?.textContent || ''`,
      (text) => text.includes('mock issue page failure'),
      4000,
      'load-more failure shown',
    );
    await waitForEval(
      cdp,
      `!document.querySelector('#gh-dashboard-more')?.disabled && document.querySelector('#gh-dashboard-more')?.textContent.includes('加载更多 Issue')`,
      Boolean,
      3000,
      'load-more button restored after failure',
    );
    await waitForEval(
      cdp,
      `document.activeElement?.id || ''`,
      (id) => id === 'gh-project-refresh',
      3000,
      'focus moves to refresh after load-more failure',
    );
    const issueOffsetUnchanged = await evaluate(
      cdp,
      `window.__ghCalls.filter((url) => url.includes('kind=issues') && url.includes('cursor=cursor-issues-1')).length === 1`,
    );
    if (!issueOffsetUnchanged) throw new Error('failed load more reissued or skipped cursor request');
    await evaluate(cdp, `window.__ghFailIssues = false; document.querySelector('#gh-dashboard-more').click()`);
    await waitForEval(
      cdp,
      `document.querySelectorAll('[data-gh-dashboard-section="issues"] .gh-row').length`,
      (n) => n === 2,
      4000,
      'Issue cursor page retried successfully',
    );

    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('gh-dashboard-search');
        input.value = 'needle';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    await waitForEval(
      cdp,
      `window.__ghCalls.filter((url) => url.includes('search=needle')).length`,
      (n) => n >= 4,
      5000,
      'server-side search requested for GitHub lists and commits',
    );
    await waitForEval(
      cdp,
      `document.querySelector('[data-gh-dashboard-section="commits"] .gh-row-title')?.textContent || ''`,
      (text) => text.includes('Commit Needle'),
      4000,
      'server-side commit search rendered',
    );
    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('gh-dashboard-search');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    await wait(450);
    await waitForEval(
      cdp,
      `window.__ghCalls.filter((url) => url.includes('/api/github/list?') && url.includes('search=&')).length`,
      (n) => n >= 3,
      5000,
      'clearing search reloads unfiltered lists',
    );
    await evaluate(cdp, `document.querySelector('#gh-dashboard-tab-prs').click()`);
    await evaluate(
      cdp,
      `(() => {
        const select = document.getElementById('gh-pr-review-filter');
        select.value = 'approved';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    );
    await waitForEval(
      cdp,
      `window.__ghCalls.some((url) => url.includes('/api/github/list?') && url.includes('kind=prs') && url.includes('filter=approved'))`,
      Boolean,
      4000,
      'PR review filter requested from server',
    );
    await waitForEval(
      cdp,
      `[...document.querySelectorAll('[data-gh-dashboard-section="prs"] .gh-row')].map((row) => row.textContent).join('|')`,
      (text) => text.includes('PR two') && !text.includes('PR one'),
      4000,
      'server-filtered PR rows rendered',
    );
    await evaluate(cdp, `window.fetch = window.__ghFetch; document.querySelector('.modal-foot [data-modal-close]').click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'GitHub pagination modal closed');

    // Multiline clipboard paste must open the confirmation modal, then cancel safely.
    await evaluate(cdp, `window.agentsplitDesktop?.writeClipboard('echo ui-smoke-1\\necho ui-smoke-2')`);
    await wait(120);
    await evaluate(
      cdp,
      `(() => {
        const ta = document.querySelector('.xterm-helper-textarea');
        ta?.focus();
        ta?.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, bubbles: true, cancelable: true }));
        return Boolean(ta);
      })()`,
    );
    const pasteModal = await waitForEval(
      cdp,
      `document.querySelector('.modal-title')?.textContent || ''`,
      (text) => String(text).includes('确认粘贴多行内容'),
      4000,
      'multiline paste confirmation modal',
    );
    if (!String(pasteModal).includes('确认粘贴多行内容')) throw new Error('multiline paste modal did not open');
    await evaluate(cdp, `document.querySelector('.modal [data-modal-close]')?.click()`);
    await waitForEval(cdp, `document.querySelectorAll('.modal').length`, (n) => n === 0, 3000, 'paste confirmation cancelled');

    // Disconnect/reconnect: queue terminal input while offline, then flush after reconnect.
    await cdp.command('Network.enable');
    await cdp.command('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
      connectionType: 'none',
    });
    await evaluate(cdp, `window.dispatchEvent(new Event('offline'))`);
    let wentOffline = false;
    try {
      await waitForEval(
        cdp,
        `document.getElementById('conn-pill')?.dataset.state || ''`,
        (state) => state === 'closed' || state === 'connecting',
        4000,
        'offline disconnect',
      );
      wentOffline = true;
    } catch {
      // Some Chromium builds keep existing sockets under network emulation.
    }
    if (wentOffline) {
      await evaluate(cdp, `window.agentsplitDesktop?.writeClipboard('echo UI_RECONNECT_OK')`);
      await wait(120);
      await evaluate(
        cdp,
        `(() => {
          const ta = document.querySelector('.xterm-helper-textarea');
          ta?.focus();
          ta?.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, bubbles: true, cancelable: true }));
          return true;
        })()`,
      );
      await waitForEval(
        cdp,
        `Array.from(document.querySelectorAll('.toast-title')).map((el) => el.textContent).join('|')`,
        (text) => String(text).includes('输入已暂存') || String(text).includes('连接未就绪'),
        3000,
        'offline input queued toast',
      );
      await cdp.command('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await cdp.command('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await wait(250);
      if (
        cdp.events.some(
          (event) =>
            event.method === 'Network.webSocketFrameSent' &&
            String(event.params?.response?.payloadData || '').includes('UI_RECONNECT_OK'),
        )
      ) {
        throw new Error('offline input was sent over WebSocket instead of being queued');
      }
      await cdp.command('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
        connectionType: 'wifi',
      });
      await evaluate(cdp, `window.dispatchEvent(new Event('online'))`);
      await waitForEval(
        cdp,
        `document.getElementById('conn-pill')?.dataset.state || ''`,
        (state) => state === 'open',
        8000,
        'websocket reconnect after offline',
      );
      const frameDeadline = Date.now() + 8000;
      let flushed = false;
      while (Date.now() < frameDeadline) {
        flushed = cdp.events.some(
          (event) =>
            event.method === 'Network.webSocketFrameSent' &&
            String(event.params?.response?.payloadData || '').includes('UI_RECONNECT_OK'),
        );
        if (flushed) break;
        await wait(120);
      }
      if (!flushed) throw new Error('queued input WebSocket frame was not sent after reconnect');
    } else {
      await cdp.command('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
        connectionType: 'wifi',
      });
    }

    if (cdp.errors.length) throw new Error(`page exceptions: ${cdp.errors.slice(0, 3).join(' | ')}`);
    console.log(`UI smoke passed: boot, modal guard, project handoff, knowledge draft, Quick Open, client modules, workspace prefs, settings persistence, Magpie logs, snippets, live project panes, project switching, file editor guard, GitHub pagination/search/filter rollback, multiline paste, reconnect queue=${wentOffline ? 'verified' : 'offline-emulation-unavailable'}, no page exceptions.`);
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
