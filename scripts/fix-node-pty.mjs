#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ptyRoot = path.join(root, 'node_modules', 'node-pty');

// node-pty 1.1.0 WindowsPtyAgent creates a ConoutConnection worker thread and
// a native ConPTY handle before calling fs.openSync(term.conin, 'w'). When
// fs.openSync throws (for example EBUSY from antivirus/filter drivers or FS
// preload hooks), the worker thread and native ConPTY handle are leaked,
// preventing the Node process from exiting and causing retries to fail.
function patchWindowsPtyAgent() {
  const agentFile = path.join(ptyRoot, 'lib', 'windowsPtyAgent.js');
  let source;
  try {
    if (!fs.existsSync(agentFile)) return;
    source = fs.readFileSync(agentFile, 'utf8');
  } catch {
    return;
  }
  if (source.includes('AGENTSPLIT_CONPTY_PATCH')) return;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const target = [
    "        var inSocketFD = fs.openSync(term.conin, 'w');",
    '        this._inSocket = new net_1.Socket({',
    '            fd: inSocketFD,',
    '            readable: false,',
    '            writable: true',
    '        });',
    "        this._inSocket.setEncoding('utf8');",
    '        if (this._useConpty) {',
    '            var connect = this._ptyNative.connect(this._pty, commandLine, cwd, env, this._useConptyDll, function (c) { return _this._$onProcessExit(c); });',
    '            this._innerPid = connect.pid;',
    '        }',
  ].join(eol);
  if (!source.includes(target)) return;
  const replacement = [
    '        /* AGENTSPLIT_CONPTY_PATCH */',
    '        var inSocketFD;',
    '        try {',
    '            var _openConin = function (pipePath) {',
    "                if (typeof pipePath === 'string' && pipePath.indexOf('\\\\\\\\.\\\\pipe\\\\') === 0 && typeof process.binding === 'function') {",
    '                    try {',
    "                        var _fsb = process.binding('fs');",
    '                        var _constants = fs.constants || {};',
    '                        var _flags = (_constants.O_WRONLY !== undefined ? _constants.O_WRONLY : 1) | (_constants.O_CREAT !== undefined ? _constants.O_CREAT : 0);',
    '                        if (typeof _fsb.open === "function" && path && typeof path.toNamespacedPath === "function") {',
    '                            return _fsb.open(path.toNamespacedPath(pipePath), _flags, 0o666);',
    '                        }',
    '                    }',
    '                    catch (_bindErr) { }',
    '                }',
    "                return fs.openSync(pipePath, 'w');",
    '            };',
    '            for (var _openAttempt = 0; ; _openAttempt++) {',
    '                try {',
    '                    inSocketFD = _openConin(term.conin);',
    '                    break;',
    '                }',
    '                catch (_openErr) {',
    "                    var _retryable = _openErr && (_openErr.code === 'EBUSY' || _openErr.code === 'EACCES' || _openErr.code === 'EPERM');",
    '                    if (!_retryable || _openAttempt >= 4) {',
    '                        throw _openErr;',
    '                    }',
    '                    try {',
    '                        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (_openAttempt + 1));',
    '                    }',
    '                    catch (_waitErr) { }',
    '                }',
    '            }',
    '            this._inSocket = new net_1.Socket({',
    '                fd: inSocketFD,',
    '                readable: false,',
    '                writable: true',
    '            });',
    "            this._inSocket.setEncoding('utf8');",
    '            if (this._useConpty) {',
    '                var connect = this._ptyNative.connect(this._pty, commandLine, cwd, env, this._useConptyDll, function (c) { return _this._$onProcessExit(c); });',
    '                this._innerPid = connect.pid;',
    '            }',
    '        }',
    '        catch (_initErr) {',
    '            if (inSocketFD !== undefined && !this._inSocket) {',
    '                try { fs.closeSync(inSocketFD); } catch (_e) { }',
    '            }',
    '            if (this._inSocket) {',
    '                try { this._inSocket.destroy(); } catch (_e) { }',
    '            }',
    '            if (this._outSocket) {',
    '                try { this._outSocket.destroy(); } catch (_e) { }',
    '            }',
    '            if (this._useConpty && this._pty !== undefined) {',
    '                try { this._ptyNative.kill(this._pty, this._useConptyDll); } catch (_e) { }',
    '            }',
    '            if (this._conoutSocketWorker) {',
    '                try {',
    '                    if (this._conoutSocketWorker._worker) {',
    '                        this._conoutSocketWorker._worker.terminate();',
    '                    }',
    '                    else {',
    '                        this._conoutSocketWorker.dispose();',
    '                    }',
    '                }',
    '                catch (_e) { }',
    '            }',
    '            throw _initErr;',
    '        }',
  ].join(eol);
  try {
    fs.writeFileSync(agentFile, source.replace(target, replacement), 'utf8');
  } catch {
    // Best-effort postinstall patch.
  }
}

function patchConptyConsoleListAgent() {
  const listAgentFile = path.join(ptyRoot, 'lib', 'conpty_console_list_agent.js');
  let source;
  try {
    if (!fs.existsSync(listAgentFile)) return;
    source = fs.readFileSync(listAgentFile, 'utf8');
  } catch {
    return;
  }
  if (source.includes('AGENTSPLIT_CONSOLE_LIST_PATCH')) return;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const target = [
    'var consoleProcessList = getConsoleProcessList(shellPid);',
    'process.send({ consoleProcessList: consoleProcessList });',
  ].join(eol);
  if (!source.includes(target)) return;
  const replacement = [
    '/* AGENTSPLIT_CONSOLE_LIST_PATCH */',
    'var consoleProcessList = [shellPid];',
    'try {',
    '    consoleProcessList = getConsoleProcessList(shellPid);',
    '}',
    'catch (_e) { }',
    'if (typeof process.send === "function") {',
    '    process.send({ consoleProcessList: consoleProcessList });',
    '}',
  ].join(eol);
  try {
    fs.writeFileSync(listAgentFile, source.replace(target, replacement), 'utf8');
  } catch {
    // Best-effort postinstall patch.
  }
}

patchWindowsPtyAgent();
patchConptyConsoleListAgent();

// node-pty 1.1.0 ships prebuilt macOS spawn-helper binaries as mode 0644 in
// its npm tarball. Unix posix_spawnp requires the helper to be executable.
if (process.platform === 'win32') process.exit(0);
const candidates = [];
const prebuilds = path.join(ptyRoot, 'prebuilds');
try {
  for (const entry of fs.readdirSync(prebuilds, { withFileTypes: true })) {
    if (entry.isDirectory()) candidates.push(path.join(prebuilds, entry.name, 'spawn-helper'));
  }
} catch {
  // prebuilds directory may not exist when node-pty was built from source
}
candidates.push(path.join(ptyRoot, 'build', 'Release', 'spawn-helper'));

for (const helper of candidates) {
  try {
    if (!fs.existsSync(helper)) continue;
    const mode = fs.statSync(helper).mode & 0o777;
    if ((mode & 0o111) !== 0o111) fs.chmodSync(helper, mode | 0o755);
  } catch {
    // Best-effort; packaging will surface a real load failure if needed.
  }
}
