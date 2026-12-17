import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { findExecutable } from './catalog.js';

const POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$hasCwdReader = $false
try {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AgentSplitProcCwd {
  [StructLayout(LayoutKind.Sequential)]
  public struct PBI {
    public IntPtr ExitStatus;
    public IntPtr PebBaseAddress;
    public IntPtr AffinityMask;
    public IntPtr BasePriority;
    public IntPtr UniqueProcessId;
    public IntPtr InheritedFromUniqueProcessId;
  }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, out PBI pbi, int len, out int retLen);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr baseAddr, byte[] buf, int size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static string Get(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      PBI pbi; int ret;
      if (NtQueryInformationProcess(h, 0, out pbi, Marshal.SizeOf(typeof(PBI)), out ret) != 0) return "";
      bool x64 = IntPtr.Size == 8;
      int ptrSize = IntPtr.Size;
      IntPtr read;
      byte[] ptrBuf = new byte[ptrSize];
      if (!ReadProcessMemory(h, (IntPtr)((long)pbi.PebBaseAddress + (x64 ? 0x20 : 0x10)), ptrBuf, ptrSize, out read)) return "";
      long pp = x64 ? BitConverter.ToInt64(ptrBuf, 0) : BitConverter.ToInt32(ptrBuf, 0);
      byte[] usBuf = new byte[16];
      if (!ReadProcessMemory(h, (IntPtr)(pp + (x64 ? 0x38 : 0x24)), usBuf, 16, out read)) return "";
      ushort length = BitConverter.ToUInt16(usBuf, 0);
      long bufferPtr = x64 ? BitConverter.ToInt64(usBuf, 8) : BitConverter.ToInt32(usBuf, 4);
      if (length == 0 || bufferPtr == 0) return "";
      byte[] strBuf = new byte[length];
      if (!ReadProcessMemory(h, (IntPtr)bufferPtr, strBuf, length, out read)) return "";
      return Encoding.Unicode.GetString(strBuf);
    } finally { CloseHandle(h); }
  }
}
"@ -ErrorAction Stop
  $hasCwdReader = $true
} catch { $hasCwdReader = $false }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'quit') { break }
  if ($line -eq 'snapshot') {
    try {
      $items = New-Object System.Collections.ArrayList
      foreach ($p in (Get-CimInstance Win32_Process)) {
        $created = [long]0
        if ($p.CreationDate) { $created = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }
        $cwd = ''
        if ($hasCwdReader) { try { $cwd = [AgentSplitProcCwd]::Get([int]$p.ProcessId) } catch { $cwd = '' } }
        [void]$items.Add(@{
          pid = [int]$p.ProcessId
          ppid = [int]$p.ParentProcessId
          name = [string]$p.Name
          commandLine = [string]$p.CommandLine
          createdAt = $created
          cwd = $cwd
        })
      }
      $json = ConvertTo-Json -InputObject $items -Compress -Depth 3
      [Console]::Out.WriteLine('@@SNAP@@' + $json)
      [Console]::Out.Flush()
    } catch {
      [Console]::Out.WriteLine('@@ERR@@' + $_.Exception.Message)
      [Console]::Out.Flush()
    }
  }
}
`;

export function parseWindowsSnapshot(jsonText) {
  const parsed = JSON.parse(jsonText);
  const items = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const map = new Map();
  for (const item of items) {
    const pid = Number(item.pid);
    const ppid = Number(item.ppid);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    map.set(pid, {
      pid,
      ppid: Number.isFinite(ppid) ? ppid : 0,
      name: String(item.name || ''),
      commandLine: String(item.commandLine || ''),
      createdAt: Number(item.createdAt || 0),
      cwd: String(item.cwd || ''),
    });
  }
  return map;
}

export function parsePosixPs(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const commandLine = match[3].trim();
    const first = commandLine.split(/\s+/)[0] || '';
    const base = first.split(/[\\/]/).pop() || '';
    map.set(pid, { pid, ppid, name: base, commandLine, createdAt: 0 });
  }
  return map;
}

/**
 * Periodically snapshots the OS process table.
 *
 * Windows uses one long-lived PowerShell worker (Get-CimInstance takes
 * ~250ms per call, far too slow to spawn per poll). POSIX runs `ps`.
 * When the sampler is unavailable the detector falls back to title/screen
 * signals; process scanning failures never crash the app.
 */
export class ProcessSampler {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.intervalMs = Math.max(100, Number(options.intervalMs || (this.platform === 'win32' ? 2500 : 1500)));
    this.logger = options.logger || console;
    this.env = options.env || process.env;
    this.enabled = options.enabled !== false;
    this.onSnapshot = options.onSnapshot || null;
    this.snapshot = new Map();
    this.updatedAt = 0;
    this.timer = null;
    this.inFlight = false;
    this.inFlightPromise = null;
    this.stopped = true;
    this.worker = null;
    this.workerReady = false;
    this.stdoutBuffer = '';
    this.pendingRequest = null;
    this.lastErrorLogAt = 0;
    this.workerBlockedUntil = 0;
  }

  start() {
    if (this.stopped) {
      this.stopped = false;
      if (this.enabled) {
        this._runTick();
        this.timer = setInterval(() => this._runTick(), this.intervalMs);
        this.timer.unref?.();
      }
    }
    return this;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
    this._killWorker();
    if (this.pendingRequest) {
      clearTimeout(this.pendingRequest.timer);
      this.pendingRequest = null;
    }
    this.inFlight = false;
  }

  getSnapshot() {
    return this.snapshot;
  }

  get updatedAtMs() {
    return this.updatedAt;
  }

  /**
   * Fill in missing working directories for candidate PIDs. Windows snapshots
   * already carry cwd (PEB read); Linux reads /proc/<pid>/cwd; macOS batches
   * `lsof`. Failures are ignored (cwd stays empty).
   */
  async resolveCwds(pids) {
    const result = new Map();
    const missing = [];
    for (const rawPid of pids || []) {
      const pid = Number(rawPid);
      if (!Number.isFinite(pid)) continue;
      const known = this.snapshot.get(pid)?.cwd;
      if (known) result.set(pid, known);
      else missing.push(pid);
    }
    if (!missing.length) return result;
    if (this.platform === 'linux') {
      for (const pid of missing) {
        try {
          const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
          if (cwd) result.set(pid, cwd);
        } catch {
          // process may have exited or belong to another user
        }
      }
      return result;
    }
    if (this.platform === 'darwin') {
      await new Promise((resolve) => {
        execFile(
          'lsof',
          ['-a', '-d', 'cwd', '-Fn', '-p', missing.join(',')],
          { maxBuffer: 4 * 1024 * 1024, timeout: 3500, env: { ...this.env, NODE_OPTIONS: '' } },
          (err, stdout) => {
            if (!err) {
              let current = null;
              for (const line of String(stdout).split(/\r?\n/)) {
                if (line.startsWith('p')) current = Number(line.slice(1));
                else if (line.startsWith('n') && current) result.set(current, line.slice(1));
              }
            }
            resolve();
          },
        );
      });
    }
    return result;
  }

  async refreshNow() {
    if (!this.enabled || this.stopped) return this.snapshot;
    if (this.inFlight && this.inFlightPromise) {
      try {
        await this.inFlightPromise;
      } catch {
        // the first caller logs the error
      }
      return this.snapshot;
    }
    this.inFlight = true;
    this.inFlightPromise = (async () => {
      const map = this.platform === 'win32' ? await this._windowsSnapshot() : await this._posixSnapshot();
      if (map) {
        this.snapshot = map;
        this.updatedAt = Date.now();
        try {
          this.onSnapshot?.(map);
        } catch (err) {
          this._logError(err);
        }
      }
    })();
    try {
      await this.inFlightPromise;
    } catch (err) {
      this._logError(err);
    } finally {
      this.inFlight = false;
      this.inFlightPromise = null;
    }
    return this.snapshot;
  }

  _runTick() {
    if (this.stopped || this.inFlight) return;
    // Fire and forget; inFlight guards overlap.
    this.refreshNow().catch(() => {});
  }

  _logError(err) {
    const now = Date.now();
    if (now - this.lastErrorLogAt > 30000) {
      this.lastErrorLogAt = now;
      this.logger.warn?.(`[agentsplit] process scan unavailable, using title/screen detection: ${err.message}`);
    }
  }

  _powershellPath() {
    return (
      findExecutable('powershell.exe', { env: this.env, platform: 'win32' }) ||
      findExecutable('powershell', { env: this.env, platform: 'win32' }) ||
      'powershell.exe'
    );
  }

  _ensureWorker() {
    if (this.worker && !this.worker.killed && this.workerReady) return;
    if (Date.now() < this.workerBlockedUntil) throw new Error('PowerShell worker restart backoff');
    this._killWorker();
    const encoded = Buffer.from(POWERSHELL_SCRIPT, 'utf16le').toString('base64');
    const child = spawn(
      this._powershellPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...this.env, NODE_OPTIONS: '' },
      },
    );
    this.worker = child;
    this.workerReady = true;
    this.stdoutBuffer = '';
    let stderrTail = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this._onWorkerStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-500);
    });
    child.on('error', (err) => {
      this.workerReady = false;
      this.worker = null;
      this.workerBlockedUntil = Date.now() + 10000;
      this._rejectPending(new Error(`spawn PowerShell failed: ${err.message}`));
    });
    child.on('exit', (code) => {
      if (this.worker === child) {
        this.worker = null;
        this.workerReady = false;
        this.workerBlockedUntil = Date.now() + 3000;
        const detail = stderrTail.trim().split(/\r?\n/).pop() || `exit ${code}`;
        this._rejectPending(new Error(`PowerShell worker exited: ${detail}`));
      }
    });
  }

  _killWorker() {
    const worker = this.worker;
    this.worker = null;
    this.workerReady = false;
    if (!worker) return;
    try {
      worker.stdin?.write('quit\n');
    } catch {
      // ignore
    }
    try {
      worker.kill();
    } catch {
      // ignore
    }
  }

  _rejectPending(err) {
    const pending = this.pendingRequest;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRequest = null;
    pending.reject(err);
  }

  _onWorkerStdout(chunk) {
    this.stdoutBuffer += chunk;
    let newline;
    while ((newline = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      const pending = this.pendingRequest;
      if (!pending) continue;
      if (line.startsWith('@@SNAP@@')) {
        clearTimeout(pending.timer);
        this.pendingRequest = null;
        try {
          pending.resolve(parseWindowsSnapshot(line.slice('@@SNAP@@'.length)));
        } catch (err) {
          pending.reject(new Error(`bad process snapshot: ${err.message}`));
        }
      } else if (line.startsWith('@@ERR@@')) {
        clearTimeout(pending.timer);
        this.pendingRequest = null;
        pending.reject(new Error(line.slice('@@ERR@@'.length) || 'PowerShell snapshot error'));
      }
    }
  }

  _windowsSnapshot() {
    return new Promise((resolve, reject) => {
      try {
        this._ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }
      const worker = this.worker;
      if (!worker || !worker.stdin) {
        reject(new Error('PowerShell worker not available'));
        return;
      }
      const timer = setTimeout(() => {
        if (this.pendingRequest) {
          this.pendingRequest = null;
          this.workerBlockedUntil = Date.now() + 5000;
          this._killWorker();
          reject(new Error('PowerShell snapshot timed out'));
        }
      }, 5000);
      timer.unref?.();
      this.pendingRequest = { resolve, reject, timer };
      try {
        worker.stdin.write('snapshot\n');
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequest = null;
        this._killWorker();
        reject(new Error(`PowerShell stdin write failed: ${err.message}`));
      }
    });
  }

  _posixSnapshot() {
    return new Promise((resolve, reject) => {
      execFile(
        'ps',
        ['-eo', 'pid=,ppid=,args='],
        { maxBuffer: 8 * 1024 * 1024, timeout: 4000, env: { ...this.env, NODE_OPTIONS: '' } },
        (err, stdout) => {
          if (err) {
            reject(new Error(`ps failed: ${err.message}`));
            return;
          }
          const map = parsePosixPs(stdout);
          if (this.platform === 'linux') {
            for (const proc of map.values()) {
              try {
                proc.cwd = fs.readlinkSync(`/proc/${proc.pid}/cwd`);
              } catch {
                proc.cwd = '';
              }
            }
          }
          resolve(map);
        },
      );
    });
  }
}
