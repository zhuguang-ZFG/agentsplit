import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { findExecutable } from './catalog.js';
import { normalizeUsageMap, parsePosixUsage } from './pane-resources.js';

const MAX_WORKER_STDOUT_CHARS = 32 * 1024 * 1024;

const POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$hasCwdReader = $false
try {
  Add-Type @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
public static class AgentSplitProcCwd {
  private static readonly Dictionary<string, string[]> InfoCache = new Dictionary<string, string[]>();
  private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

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
  [DllImport("ntdll.dll", EntryPoint="NtQueryInformationProcess")] static extern int NtQueryWow64(IntPtr h, int cls, out IntPtr val, int len, out int retLen);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr baseAddr, byte[] buf, int size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static string ReadUnicode(IntPtr h, long headerAddr) {
    byte[] header = new byte[16];
    IntPtr read;
    if (!ReadProcessMemory(h, (IntPtr)headerAddr, header, 16, out read)) return "";
    ushort length = BitConverter.ToUInt16(header, 0);
    long bufferPtr = IntPtr.Size == 8 ? BitConverter.ToInt64(header, 8) : BitConverter.ToInt32(header, 4);
    if (length == 0 || length > 32768 || bufferPtr == 0) return "";
    byte[] strBuf = new byte[length];
    if (!ReadProcessMemory(h, (IntPtr)bufferPtr, strBuf, length, out read)) return "";
    return Encoding.Unicode.GetString(strBuf);
  }
  static string ReadUnicode32(IntPtr h, long headerAddr) {
    byte[] header = new byte[8];
    IntPtr read;
    if (!ReadProcessMemory(h, (IntPtr)headerAddr, header, 8, out read)) return "";
    ushort length = BitConverter.ToUInt16(header, 0);
    int bufferPtr = BitConverter.ToInt32(header, 4);
    if (length == 0 || length > 32768 || bufferPtr == 0) return "";
    byte[] strBuf = new byte[length];
    if (!ReadProcessMemory(h, (IntPtr)bufferPtr, strBuf, length, out read)) return "";
    return Encoding.Unicode.GetString(strBuf);
  }
  public static string Get(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      PBI pbi; int ret;
      if (NtQueryInformationProcess(h, 0, out pbi, Marshal.SizeOf(typeof(PBI)), out ret) != 0) return "";
      long peb64 = pbi.PebBaseAddress.ToInt64();
      long peb32 = 0;
      IntPtr wow; int wowRet;
      if (IntPtr.Size == 8 && NtQueryWow64(h, 26, out wow, IntPtr.Size, out wowRet) == 0) peb32 = wow.ToInt64();
      if (IntPtr.Size == 4 || peb32 != 0) {
        long peb = peb32 != 0 ? peb32 : peb64;
        byte[] ptrBuf = new byte[4];
        IntPtr read;
        if (!ReadProcessMemory(h, (IntPtr)(peb + 0x10), ptrBuf, 4, out read)) return "";
        long pp = BitConverter.ToInt32(ptrBuf, 0);
        if (pp == 0) return "";
        return ReadUnicode32(h, pp + 0x24);
      }
      byte[] ptr64 = new byte[8];
      IntPtr read64;
      if (!ReadProcessMemory(h, (IntPtr)(peb64 + 0x20), ptr64, 8, out read64)) return "";
      long pp64 = BitConverter.ToInt64(ptr64, 0);
      if (pp64 == 0) return "";
      return ReadUnicode(h, pp64 + 0x38);
    } finally { CloseHandle(h); }
  }
  public static string GetInfo(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      PBI pbi; int ret;
      if (NtQueryInformationProcess(h, 0, out pbi, Marshal.SizeOf(typeof(PBI)), out ret) != 0) return "";
      long ppid = pbi.InheritedFromUniqueProcessId.ToInt64();
      long peb64 = pbi.PebBaseAddress.ToInt64();
      long peb32 = 0;
      IntPtr wow; int wowRet;
      if (IntPtr.Size == 8 && NtQueryWow64(h, 26, out wow, IntPtr.Size, out wowRet) == 0) peb32 = wow.ToInt64();
      string commandLine = "";
      if (IntPtr.Size == 4 || peb32 != 0) {
        long peb = peb32 != 0 ? peb32 : peb64;
        byte[] ptrBuf = new byte[4];
        IntPtr read;
        if (ReadProcessMemory(h, (IntPtr)(peb + 0x10), ptrBuf, 4, out read)) {
          long pp = BitConverter.ToInt32(ptrBuf, 0);
          if (pp != 0) commandLine = ReadUnicode32(h, pp + 0x40);
        }
      } else {
        byte[] ptr64 = new byte[8];
        IntPtr read64;
        if (ReadProcessMemory(h, (IntPtr)(peb64 + 0x20), ptr64, 8, out read64)) {
          long pp64 = BitConverter.ToInt64(ptr64, 0);
          if (pp64 != 0) commandLine = ReadUnicode(h, pp64 + 0x70);
        }
      }
      return ppid.ToString() + " " + commandLine;
    } finally { CloseHandle(h); }
  }
  static void AppendJsonString(StringBuilder sb, string value) {
    sb.Append('"');
    if (!string.IsNullOrEmpty(value)) {
      for (int i = 0; i < value.Length; i++) {
        char c = value[i];
        int code = (int)c;
        if (code == 0x22) { sb.Append((char)92); sb.Append('"'); }
        else if (code == 0x5c) { sb.Append((char)92); sb.Append((char)92); }
        else if (code == 0x08) { sb.Append((char)92); sb.Append('b'); }
        else if (code == 0x0c) { sb.Append((char)92); sb.Append('f'); }
        else if (code == 0x0a) { sb.Append((char)92); sb.Append('n'); }
        else if (code == 0x0d) { sb.Append((char)92); sb.Append('r'); }
        else if (code == 0x09) { sb.Append((char)92); sb.Append('t'); }
        else if (code < 0x20) {
          sb.Append((char)92);
          sb.Append('u');
          sb.Append(code.ToString("x4", CultureInfo.InvariantCulture));
        } else {
          sb.Append(c);
        }
      }
    }
    sb.Append('"');
  }
  public static string SnapshotJson() {
    var ic = CultureInfo.InvariantCulture;
    Process[] procs = Process.GetProcesses();
    StringBuilder sb = new StringBuilder(Math.Max(16384, procs.Length * 160));
    sb.Append('[');
    bool first = true;
    for (int i = 0; i < procs.Length; i++) {
      using (Process p = procs[i]) {
        int pidValue = p.Id;
        long created = 0;
        try {
          created = (long)(p.StartTime.ToUniversalTime() - UnixEpoch).TotalMilliseconds;
        } catch {}
        string pidStr = pidValue.ToString(ic);
        string createdStr = created.ToString(ic);
        string cacheKey = pidStr + ":" + createdStr;
        string[] cached;
        if (!InfoCache.TryGetValue(cacheKey, out cached)) {
          string info = "";
          try { info = GetInfo(pidValue); } catch { info = ""; }
          int ppidValue = 0;
          string cmdLine = "";
          if (!string.IsNullOrEmpty(info)) {
            int sep = info.IndexOf(' ');
            if (sep > 0) {
              int.TryParse(info.Substring(0, sep), NumberStyles.Integer, ic, out ppidValue);
              if (sep + 1 < info.Length) cmdLine = info.Substring(sep + 1);
            } else if (sep < 0) {
              int.TryParse(info, NumberStyles.Integer, ic, out ppidValue);
            }
          }
          cached = new string[] { ppidValue.ToString(ic), cmdLine };
          if (created > 0 && ppidValue > 0) InfoCache[cacheKey] = cached;
        }
        string name = "";
        try { name = p.ProcessName ?? ""; } catch {}
        if (name.Length > 0 && !name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name + ".exe";
        if (!first) sb.Append(',');
        first = false;
        sb.Append("{\\"pid\\":").Append(pidStr);
        sb.Append(",\\"ppid\\":").Append(cached[0]);
        sb.Append(",\\"name\\":"); AppendJsonString(sb, name);
        sb.Append(",\\"commandLine\\":"); AppendJsonString(sb, cached[1]);
        sb.Append(",\\"createdAt\\":").Append(createdStr);
        sb.Append(",\\"cwd\\":\\"\\"}");
      }
    }
    sb.Append(']');
    if (InfoCache.Count > 1200) InfoCache.Clear();
    return sb.ToString();
  }
  public static string UsageJson(string pidList) {
    var ic = CultureInfo.InvariantCulture;
    StringBuilder sb = new StringBuilder(1024);
    sb.Append('[');
    bool first = true;
    if (!string.IsNullOrEmpty(pidList)) {
      string[] parts = pidList.Split(',');
      for (int i = 0; i < parts.Length; i++) {
        int pidValue;
        if (!int.TryParse(parts[i], NumberStyles.Integer, ic, out pidValue) || pidValue <= 0) continue;
        try {
          using (Process p = Process.GetProcessById(pidValue)) {
            double cpu = 0;
            long ws = 0;
            try { cpu = p.TotalProcessorTime.TotalSeconds; } catch {}
            if (double.IsNaN(cpu) || double.IsInfinity(cpu) || cpu < 0) cpu = 0;
            try { ws = p.WorkingSet64; } catch {}
            if (ws < 0) ws = 0;
            if (!first) sb.Append(',');
            first = false;
            sb.Append("{\\"pid\\":").Append(pidValue.ToString(ic));
            sb.Append(",\\"cpuSeconds\\":").Append(cpu.ToString("R", ic));
            sb.Append(",\\"workingSetBytes\\":").Append(ws.ToString(ic)).Append('}');
          }
        } catch {}
      }
    }
    sb.Append(']');
    return sb.ToString();
  }
  public static string CwdsJson(string pidList) {
    var ic = CultureInfo.InvariantCulture;
    StringBuilder sb = new StringBuilder(1024);
    sb.Append('{');
    bool first = true;
    if (!string.IsNullOrEmpty(pidList)) {
      string[] parts = pidList.Split(',');
      for (int i = 0; i < parts.Length; i++) {
        int pidValue;
        if (!int.TryParse(parts[i], NumberStyles.Integer, ic, out pidValue) || pidValue <= 0) continue;
        string cwd = "";
        try { cwd = Get(pidValue); } catch { cwd = ""; }
        if (!first) sb.Append(',');
        first = false;
        sb.Append('"').Append(pidValue.ToString(ic)).Append("\\":");
        AppendJsonString(sb, cwd);
      }
    }
    sb.Append('}');
    return sb.ToString();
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
      if ($hasCwdReader) {
        $json = [AgentSplitProcCwd]::SnapshotJson()
      } else {
        $items = New-Object System.Collections.ArrayList
        foreach ($p in (Get-CimInstance Win32_Process)) {
          try {
            $created = [long]0
            if ($p.CreationDate) { $created = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }
            [void]$items.Add(@{
              pid = [int]$p.ProcessId
              ppid = [int]$p.ParentProcessId
              name = [string]$p.Name
              commandLine = [string]$p.CommandLine
              createdAt = $created
              cwd = ''
            })
          } finally {
            if ($p -is [IDisposable]) { $p.Dispose() }
          }
        }
        $json = ConvertTo-Json -InputObject $items -Compress -Depth 3
      }
      [Console]::Out.WriteLine('@@SNAP@@' + $json)
      [Console]::Out.Flush()
    } catch {
      [Console]::Out.WriteLine('@@ERR@@' + $_.Exception.Message)
      [Console]::Out.Flush()
    }
  } elseif ($line.StartsWith('usage ')) {
    try {
      if ($hasCwdReader) {
        $json = [AgentSplitProcCwd]::UsageJson($line.Substring(6))
      } else {
        $usage = New-Object System.Collections.ArrayList
        foreach ($rawPid in $line.Substring(6).Split(',')) {
          $pidValue = 0
          if ([int]::TryParse($rawPid, [ref]$pidValue) -and $pidValue -gt 0) {
            $p = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
            if ($p) {
              try {
                [void]$usage.Add(@{
                  pid = [int]$p.Id
                  cpuSeconds = [double]$p.CPU
                  workingSetBytes = [long]$p.WorkingSet64
                })
              } finally {
                $p.Dispose()
              }
            }
          }
        }
        $json = ConvertTo-Json -InputObject $usage -Compress -Depth 3
      }
      [Console]::Out.WriteLine('@@USAGE@@' + $json)
      [Console]::Out.Flush()
    } catch {
      [Console]::Out.WriteLine('@@ERR@@' + $_.Exception.Message)
      [Console]::Out.Flush()
    }
  } elseif ($line.StartsWith('cwds ')) {
    try {
      if ($hasCwdReader) {
        $json = [AgentSplitProcCwd]::CwdsJson($line.Substring(5))
      } else {
        $json = '{}'
      }
      [Console]::Out.WriteLine('@@CWDS@@' + $json)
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
    map.set(pid, { pid, ppid, name: base, commandLine, createdAt: 0, cwd: '' });
  }
  return map;
}

/**
 * Resolve `/proc/<pid>/cwd` only for processes that can be agent candidates.
 * Reads are synchronous, so touching every process on every poll would block
 * the event loop while holding each target's mmap lock.
 */
export function fillLinuxProcessCwds(
  map,
  cwdNeed = () => true,
  readlinkSync = (pid) => fs.readlinkSync(`/proc/${pid}/cwd`),
) {
  for (const proc of map?.values?.() || []) {
    let needed = false;
    try {
      needed = Boolean(cwdNeed(proc));
    } catch {
      needed = false;
    }
    if (!needed) continue;
    try {
      proc.cwd = readlinkSync(proc.pid) || '';
    } catch {
      proc.cwd = '';
    }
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
    this.cwdNeed = typeof options.cwdNeed === 'function' ? options.cwdNeed : () => true;
    this.cwdCache = new Map();
    this.maxCwdCache = Math.max(100, Number(options.maxCwdCache || 2000));
    this.cwdCacheTtlMs = Math.max(1000, Number(options.cwdCacheTtlMs || 30000));
    this.suspended = false;
    this.snapshot = new Map();
    this.updatedAt = 0;
    this.timer = null;
    this.inFlight = false;
    this.inFlightPromise = null;
    this.stopped = true;
    this.hasStarted = false;
    this.worker = null;
    this.workerReady = false;
    this.workerWarmedUp = false;
    this.stdoutBuffer = '';
    this.pendingRequest = null;
    this.workerQueue = Promise.resolve();
    this.workerGeneration = 0;
    this.lastErrorLogAt = 0;
    this.workerBlockedUntil = 0;
    this.workerIdleTimer = null;
    this.workerIdleMs = Math.max(1000, Number(options.workerIdleMs || 20000));
    this.lastSuccessAt = 0;
    this.lastError = null;
    this.lastErrorAt = 0;
    this.lastDurationMs = 0;
    this.consecutiveFailures = 0;
  }

  start() {
    if (this.stopped) {
      this.stopped = false;
      this.hasStarted = true;
      if (this.enabled && !this.suspended) {
        this._runTick();
        this.timer = setInterval(() => this._runTick(), this.intervalMs);
        this.timer.unref?.();
      }
    }
    return this;
  }

  /** Pause periodic scans while no UI client is attached; explicit refreshes still run. */
  setSuspended(suspended) {
    const next = Boolean(suspended);
    if (this.suspended === next) return;
    this.suspended = next;
    if (this.suspended) {
      clearInterval(this.timer);
      this.timer = null;
      this._scheduleWorkerIdleKill();
      return;
    }
    clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = null;
    if (!this.stopped && this.enabled) {
      clearInterval(this.timer);
      this._runTick();
      this.timer = setInterval(() => this._runTick(), this.intervalMs);
      this.timer.unref?.();
    }
  }

  stop() {
    this.stopped = true;
    this.workerGeneration += 1;
    clearInterval(this.timer);
    this.timer = null;
    clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = null;
    this.cwdCache.clear();
    // Settle any in-flight worker request so awaiting callers never hang on shutdown.
    this._rejectPending(new Error('Process sampler stopped'));
    this._killWorker();
    this.stdoutBuffer = '';
    this.workerQueue = Promise.resolve();
    this.inFlight = false;
    this.inFlightPromise = null;
  }

  getSnapshot() {
    return this.snapshot;
  }

  get updatedAtMs() {
    return this.updatedAt;
  }

  /** Read-only scanner health for session discovery diagnostics. */
  getStatus() {
    const now = Date.now();
    const enabled = Boolean(this.enabled);
    const lastSnapshotAt = this.updatedAt || null;
    const snapshotAgeMs = lastSnapshotAt ? Math.max(0, now - lastSnapshotAt) : null;
    const staleAfter = Math.max(1000, this.intervalMs * 3);
    const stale = Boolean(lastSnapshotAt && snapshotAgeMs > staleAfter);
    const errorAfterSuccess = Boolean(this.lastError && (!this.lastSuccessAt || this.lastErrorAt > this.lastSuccessAt));
    return {
      enabled,
      healthy: enabled && !errorAfterSuccess && Boolean(this.lastSuccessAt) && !stale,
      running: !this.stopped,
      suspended: this.suspended,
      cwdCacheSize: this.cwdCache.size,
      mode: this.platform === 'win32' ? 'powershell-worker' : 'ps',
      intervalMs: this.intervalMs,
      lastSuccessAt: this.lastSuccessAt || null,
      lastSnapshotAt,
      snapshotAgeMs,
      stale,
      lastError: this.lastError || null,
      lastErrorAt: this.lastErrorAt || null,
      lastDurationMs: this.lastDurationMs || 0,
      consecutiveFailures: this.consecutiveFailures,
      snapshotProcesses: this.snapshot?.size || 0,
    };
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
    const startedAt = Date.now();
    this.inFlight = true;
    let task;
    task = (async () => {
      const map = this.platform === 'win32' ? await this._windowsSnapshot() : await this._posixSnapshot();
      // A stop/restart can happen while the worker request is in flight; never
      // let an older run overwrite the snapshot or clear a newer run's state.
      if (map && !this.stopped && this.inFlightPromise === task) {
        this.snapshot = map;
        this.updatedAt = Date.now();
        this.lastSuccessAt = this.updatedAt;
        this.lastDurationMs = Math.max(0, this.updatedAt - startedAt);
        this.lastError = null;
        this.consecutiveFailures = 0;
        try {
          this.onSnapshot?.(map);
        } catch (err) {
          this._recordError(err);
        }
      }
    })();
    this.inFlightPromise = task;
    try {
      await task;
    } catch (err) {
      if (!this.stopped && this.inFlightPromise === task) this._recordError(err);
    } finally {
      if (this.inFlightPromise === task) {
        this.inFlight = false;
        this.inFlightPromise = null;
      }
    }
    return this.snapshot;
  }

  _runTick() {
    if (this.stopped || this.inFlight || this.suspended) return;
    // Fire and forget; inFlight guards overlap.
    this.refreshNow().catch(() => {});
  }

  _recordError(err) {
    const now = Date.now();
    this.lastError = String(err?.message || err || '未知错误').slice(0, 500);
    this.lastErrorAt = now;
    this.consecutiveFailures++;
    this._logError(err);
  }

  _logError(err) {
    const now = Date.now();
    if (now - this.lastErrorLogAt > 30000) {
      this.lastErrorLogAt = now;
      this.logger.warn?.(
        `[agentsplit] process scan unavailable, using title/screen detection: ${err?.message || err}`,
      );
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
    if (this.stopped && this.hasStarted) throw new Error('Process sampler stopped');
    if (this.worker && !this.worker.killed && this.workerReady) return;
    if (Date.now() < this.workerBlockedUntil) throw new Error('PowerShell worker restart backoff');
    this._killWorker();
    const compactScript = POWERSHELL_SCRIPT.replace(/^[ \t]+/gm, '').replace(/\n+/g, '\n').trim();
    const encoded = Buffer.from(compactScript, 'utf16le').toString('base64');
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
    this.workerWarmedUp = false;
    this.stdoutBuffer = '';
    let stderrTail = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this._onWorkerStdout(chunk, child));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-500);
    });
    child.stdin.on('error', (err) => {
      if (this.worker !== child) return;
      this.workerReady = false;
      this.workerWarmedUp = false;
      this.worker = null;
      this.workerBlockedUntil = Date.now() + 3000;
      this._rejectPending(new Error(`PowerShell stdin failed: ${err.message}`));
      try {
        child.kill();
      } catch {
        // ignore
      }
    });
    child.on('error', (err) => {
      if (this.worker !== child) return;
      this.workerReady = false;
      this.workerWarmedUp = false;
      this.worker = null;
      this.workerBlockedUntil = Date.now() + 10000;
      this._rejectPending(new Error(`spawn PowerShell failed: ${err.message}`));
    });
    child.on('exit', (code) => {
      if (this.worker === child) {
        this.worker = null;
        this.workerReady = false;
        this.workerWarmedUp = false;
        this.workerBlockedUntil = Date.now() + 3000;
        const detail = stderrTail.trim().split(/\r?\n/).pop() || `exit ${code}`;
        this._rejectPending(new Error(`PowerShell worker exited: ${detail}`));
      }
    });
  }

  _scheduleWorkerIdleKill() {
    clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = null;
    if (!this.suspended || !this.worker) return;
    this.workerIdleTimer = setTimeout(() => {
      this.workerIdleTimer = null;
      if (!this.suspended || !this.worker) return;
      if (this.pendingRequest) {
        this._scheduleWorkerIdleKill();
        return;
      }
      this._killWorker();
    }, this.workerIdleMs);
    this.workerIdleTimer.unref?.();
  }

  _killWorker() {
    const worker = this.worker;
    this.worker = null;
    this.workerReady = false;
    this.workerWarmedUp = false;
    this.stdoutBuffer = '';
    // A killed worker will not answer its pending request; reject it now
    // instead of waiting for a timeout or an exit event that may be ignored.
    this._rejectPending(new Error('PowerShell worker stopped'));
    if (!worker) return;
    try {
      if (worker.stdin?.writable && !worker.stdin.destroyed) worker.stdin.write('quit\n');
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

  _onWorkerStdout(chunk, source = null) {
    // Output already buffered by a killed/replaced worker must never satisfy
    // the current request, even if its data event arrives after the restart.
    if (source && this.worker !== source) return;
    if (this.stopped && this.hasStarted) return;
    if (this.stdoutBuffer.length + chunk.length > MAX_WORKER_STDOUT_CHARS) {
      // Never let a line without a newline grow the buffer without bound.
      this.stdoutBuffer = '';
      this._rejectPending(new Error('PowerShell worker output exceeded limit'));
      this._killWorker();
      return;
    }
    this.stdoutBuffer += chunk;
    let newline;
    while ((newline = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      const pending = this.pendingRequest;
      if (!pending) continue;
      if (line.startsWith('@@ERR@@')) {
        clearTimeout(pending.timer);
        this.pendingRequest = null;
        pending.reject(new Error(line.slice('@@ERR@@'.length) || 'PowerShell request error'));
        continue;
      }
      if (!line.startsWith(pending.prefix)) continue;
      clearTimeout(pending.timer);
      this.pendingRequest = null;
      this.workerWarmedUp = true;
      try {
        const payload = line.slice(pending.prefix.length);
        if (pending.prefix === '@@SNAP@@') pending.resolve(parseWindowsSnapshot(payload));
        else {
          const parsed = JSON.parse(payload || '{}');
          pending.resolve(parsed && typeof parsed === 'object' ? parsed : {});
        }
      } catch (err) {
        pending.reject(new Error(`bad process payload: ${err.message}`));
      }
    }
  }

  _workerRequest(command, prefix, timeoutMs = 5000) {
    const generation = this.workerGeneration;
    const run = () =>
      new Promise((resolve, reject) => {
        if (generation !== this.workerGeneration) {
          reject(new Error('Process sampler stopped'));
          return;
        }
        if (this.stopped && this.hasStarted) {
          reject(new Error('Process sampler stopped'));
          return;
        }
        try {
          this._ensureWorker();
        } catch (err) {
          reject(err);
          return;
        }
        const worker = this.worker;
        if (!worker || !worker.stdin || !worker.stdin.writable || worker.stdin.destroyed) {
          reject(new Error('PowerShell worker not available'));
          return;
        }
        // Cold-starting the worker compiles the inline C# helper once via Add-Type.
        const effectiveTimeout = this.workerWarmedUp ? timeoutMs : Math.max(timeoutMs, 15000);
        const timer = setTimeout(() => {
          const pending = this.pendingRequest;
          if (pending && pending.resolve === resolve) {
            this.pendingRequest = null;
            this.workerBlockedUntil = Date.now() + 5000;
            this._killWorker();
            reject(new Error('PowerShell request timed out'));
          }
        }, Math.max(1000, effectiveTimeout));
        timer.unref?.();
        this.pendingRequest = { resolve, reject, timer, prefix };
        try {
          worker.stdin.write(`${command}\n`);
        } catch (err) {
          clearTimeout(timer);
          this.pendingRequest = null;
          this._killWorker();
          reject(new Error(`PowerShell stdin write failed: ${err.message}`));
        }
      });
    const next = this.workerQueue.then(run, run);
    this.workerQueue = next.catch(() => {});
    return next.finally(() => this._scheduleWorkerIdleKill());
  }

  /**
   * Sample CPU time and working set for the supplied PIDs. Callers compute
   * per-pane deltas; failures return an empty map instead of breaking UI.
   */
  async queryUsage(pids) {
    const clean = Array.from(
      new Set(
        (pids || [])
          .map((pid) => Number(pid))
          .filter((pid) => Number.isInteger(pid) && pid > 0),
      ),
    ).slice(0, 256);
    if (!clean.length) return new Map();
    if (this.platform === 'win32') {
      const raw = await this._workerRequest(`usage ${clean.join(',')}`, '@@USAGE@@', 5000);
      return normalizeUsageMap(raw);
    }
    return new Promise((resolve) => {
      execFile(
        'ps',
        ['-o', 'pid=,time=,rss=', '-p', clean.join(',')],
        { maxBuffer: 1024 * 1024, timeout: 3000, env: { ...this.env, NODE_OPTIONS: '' } },
        (err, stdout) => {
          if (err) resolve(new Map());
          else resolve(parsePosixUsage(stdout));
        },
      );
    });
  }

  async _windowsSnapshot() {
    const map = await this._workerRequest('snapshot', '@@SNAP@@', 5000);
    if (!map?.size) return map;
    const missing = [];
    const cacheKeys = new Map();
    for (const proc of map.values()) {
      let needed = false;
      try {
        needed = Boolean(this.cwdNeed(proc));
      } catch {
        needed = false;
      }
      if (!needed) continue;
      // StartTime can be unreadable (createdAt=0); include identity fields so
      // a reused PID cannot inherit the previous process's cached cwd.
      const key = proc.createdAt
        ? `${proc.pid}:${proc.createdAt}`
        : `${proc.pid}:0:${proc.name || ''}:${proc.commandLine || ''}`;
      const cached = this.cwdCache.get(key);
      if (cached && Date.now() - cached.at < this.cwdCacheTtlMs) {
        proc.cwd = cached.cwd || '';
      } else {
        if (cached) this.cwdCache.delete(key);
        missing.push(proc);
        cacheKeys.set(proc.pid, key);
      }
    }
    const postStop = () => this.stopped && this.hasStarted;
    for (let offset = 0; offset < missing.length && !postStop(); offset += 200) {
      const batch = missing.slice(offset, offset + 200);
      let result = null;
      try {
        result = await this._workerRequest(`cwds ${batch.map((proc) => proc.pid).join(',')}`, '@@CWDS@@', 5000);
      } catch {
        result = null;
      }
      if (postStop()) break;
      for (const proc of batch) {
        const cwd = result && typeof result[String(proc.pid)] === 'string' ? result[String(proc.pid)] : '';
        proc.cwd = cwd;
        const key = cacheKeys.get(proc.pid);
        if (!key) continue;
        this.cwdCache.set(key, { cwd, at: Date.now() });
      }
      while (this.cwdCache.size > this.maxCwdCache) {
        const oldest = this.cwdCache.keys().next().value;
        if (oldest === undefined) break;
        this.cwdCache.delete(oldest);
      }
    }
    return map;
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
            fillLinuxProcessCwds(map, this.cwdNeed);
          }
          resolve(map);
        },
      );
    });
  }
}
