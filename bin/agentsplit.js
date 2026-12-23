#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installProcessErrorGuards, startServer } from '../src/server.js';
import { resolveConfigDir } from '../src/config.js';
import { writeFileAtomicSync } from '../src/file-store.js';
import { installGlobalStateExtensions } from '../src/omp-pi.js';
import { MAX_PANES_LIMIT } from '../src/constants.js';

const HELP = `AgentSplit — 分屏 AI agent 终端

用法:
  agentsplit [选项]                启动 Web 版本并打开浏览器
  electron .                       启动桌面应用（npm start）

选项:
  -p, --port <port>       监听端口（默认 4310；0 表示随机端口）
      --host <host>       绑定地址（默认 127.0.0.1）
  -C, --cwd <dir>         新窗格的默认工作目录（默认当前目录）
      --max-panes <n>     每个工程的最大窗格数（默认 6，可选 1-${MAX_PANES_LIMIT}）
      --token <token>     访问令牌（默认自动生成；绑定非回环地址时必填）
      --no-token          回环地址下禁用访问令牌（也可设 AGENTSPLIT_NO_TOKEN=1）
      --no-open           不自动打开浏览器；带令牌的访问链接写入
                          <配置目录>/web-session.json（仅当前用户可读）
      --no-initial-pane   启动时不自动创建 Shell 窗格
      --no-process-scan   禁用进程树识别，仅使用标题/屏幕识别
  -v, --version           显示版本
  -h, --help              显示帮助
`;

function parseArgs(argv) {
  const opts = {
    port: undefined,
    host: undefined,
    cwd: undefined,
    token: undefined,
    noToken: false,
    open: true,
    initialPane: true,
    processScan: true,
    maxPanes: undefined,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`选项 ${arg} 需要一个值`);
      return value;
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-v':
      case '--version':
        opts.version = true;
        break;
      case '-p':
      case '--port':
        opts.port = Number(next());
        if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
          throw new Error('端口必须是 0-65535 的整数');
        }
        break;
      case '--host':
        opts.host = next();
        break;
      case '-C':
      case '--cwd':
        opts.cwd = path.resolve(next());
        break;
      case '--max-panes': {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1 || value > MAX_PANES_LIMIT) {
          throw new Error(`--max-panes 必须是 1-${MAX_PANES_LIMIT} 的整数`);
        }
        opts.maxPanes = value;
        break;
      }
      case '--token':
        opts.token = next();
        break;
      case '--no-token':
        opts.noToken = true;
        break;
      case '--no-open':
        opts.open = false;
        break;
      case '--no-initial-pane':
        opts.initialPane = false;
        break;
      case '--no-process-scan':
        opts.processScan = false;
        break;
      default:
        throw new Error(`未知选项：${arg}`);
    }
  }
  return opts;
}

export function resolveCliToken(opts, env = process.env, generate = () => crypto.randomBytes(24).toString('hex')) {
  if (opts.noToken || env.AGENTSPLIT_NO_TOKEN === '1') return '';
  if (opts.token !== undefined) return opts.token;
  if (env.AGENTSPLIT_TOKEN !== undefined) return env.AGENTSPLIT_TOKEN;
  return generate();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/**
 * Write a private redirect page so the tokenised URL never appears in the
 * argv of xdg-open/open or the browser, where other users can read it via ps.
 */
export function writeBrowserTrampoline(url, { tmpDir = os.tmpdir() } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'agentsplit-open-'));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'open.html');
  const scriptUrl = JSON.stringify(String(url)).replace(/</g, '\\u003c');
  const html = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>AgentSplit</title>
<script>location.replace(${scriptUrl});</script>
<a href="${escapeHtml(url)}">打开 AgentSplit</a>
`;
  fs.writeFileSync(file, html, { encoding: 'utf8', mode: 0o600 });
  return { dir, file };
}

export function browserOpenCommand(target, platform = process.platform) {
  if (platform === 'win32') return { command: 'cmd.exe', args: ['/c', 'start', '""', target] };
  if (platform === 'darwin') return { command: 'open', args: [target] };
  return { command: 'xdg-open', args: [target] };
}

function openBrowser(url, platform = process.platform) {
  let trampoline = null;
  try {
    let target = url;
    // Windows only lets the owning user (or admins) read a process command line.
    if (platform !== 'win32' && url.includes('#token=')) {
      trampoline = writeBrowserTrampoline(url);
      target = trampoline.file;
    }
    const { command, args } = browserOpenCommand(target, platform);
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Opening the browser is best-effort.
  }
  if (trampoline) {
    const timer = setTimeout(() => {
      try {
        fs.rmSync(trampoline.dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 60000);
    timer.unref();
  }
  return trampoline;
}

export function writeWebSession(file, info) {
  writeFileAtomicSync(file, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function clearWebSession(file, pid) {
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (current?.pid !== pid) return;
    fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`agentsplit: ${err.message}\n`);
    console.error(HELP);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const pkg = JSON.parse(
    (await import('node:fs')).readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8'),
  );
  if (opts.version) {
    console.log(pkg.version);
    return;
  }

  let handle;
  try {
    try {
      installGlobalStateExtensions(process.env, console);
    } catch {
      // Extension installation is best-effort.
    }
    const effectiveToken = resolveCliToken(opts, process.env);
    handle = await startServer({
      port: opts.port,
      host: opts.host,
      cwd: opts.cwd,
      token: effectiveToken,
      initialPane: opts.initialPane,
      restorePanes: opts.initialPane !== false,
      processScan: opts.processScan,
      maxPanes: opts.maxPanes,
      magpieAutoStart: true,
      env: process.env,
    });
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      console.error(`agentsplit: 端口 ${opts.port} 已被占用，请使用 --port 指定其他端口`);
    } else {
      console.error(`agentsplit: 启动失败：${err.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const shouldOpen = opts.open && process.env.AGENTSPLIT_NO_OPEN !== '1';
  const sessionFile = path.join(handle.runtime.configDir || resolveConfigDir(process.env), 'web-session.json');
  if (handle.token) {
    try {
      writeWebSession(sessionFile, {
        pid: process.pid,
        baseUrl: handle.baseUrl,
        url: handle.url,
        token: handle.token,
        startedAt: Date.now(),
      });
    } catch (err) {
      console.warn(`警告: 无法写入 ${sessionFile}：${err.message}`);
    }
  }

  const installed = handle.runtime.publicAdapters.filter((a) => a.installed);
  console.log(`AgentSplit ${handle.version}`);
  console.log(`AgentSplit listening on ${handle.baseUrl}`);
  if (handle.token) {
    console.log(
      shouldOpen
        ? '访问令牌已启用；浏览器链接通过 URL 片段 #token= 传递令牌（不会发送到服务器或打印到终端）。'
        : '访问令牌已启用；令牌不会打印到终端。',
    );
    console.log(`带令牌的访问链接已写入 ${sessionFile}（仅当前用户可读）。`);
  } else {
    console.log('警告: 访问令牌已禁用，本机任何用户或进程都能控制这些终端。');
  }
  console.log(`工作目录: ${handle.manager.defaultCwd}`);
  console.log(`Shell: ${handle.manager.shell.label}`);
  console.log(`窗格上限: ${handle.manager.maxPanes}`);
  console.log(`进程树识别: ${handle.manager.sampler.enabled ? '开启' : '关闭'}  |  说明清单: ${handle.runtime.manifestStore.byFile.size} 个`);
  if (installed.length) {
    console.log(`已发现 ${installed.length} 个 agent CLI: ${installed.map((a) => a.name).join(', ')}`);
  } else {
    console.log('PATH 中未发现内置 agent CLI；仍可在窗格内手动运行任意命令。');
  }
  if (handle.runtime.errors.length) {
    for (const issue of handle.runtime.errors) console.warn(`警告: ${issue}`);
  }
  console.log('按 Ctrl+C 退出（会结束所有窗格进程）。');

  const trampoline = shouldOpen ? openBrowser(handle.url) : null;

  let stopping = false;
  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    try {
      clearWebSession(sessionFile, process.pid);
      if (trampoline) fs.rmSync(trampoline.dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      await handle.close();
    } finally {
      process.exit(code);
    }
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  installProcessErrorGuards({ logger: console, failFast: true, onFatal: () => shutdown(1) });
}

const isDirectRun = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
