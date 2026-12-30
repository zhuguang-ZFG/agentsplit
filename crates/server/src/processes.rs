//! OS process sampling used for pane resource usage and listening port ownership.
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Debug, Default)]
#[allow(dead_code)]
pub struct ProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    pub command_line: String,
    pub created_at: u64,
    pub cwd: String,
}

pub type ProcessMap = HashMap<u32, ProcessInfo>;

#[derive(Clone, Debug, Default)]
pub struct Usage {
    pub cpu_seconds: f64,
    pub memory_bytes: f64,
}

#[derive(Clone, Debug, Default)]
pub struct ResourceStore {
    pub previous_at: u64,
    pub previous_cpu: HashMap<u32, f64>,
    pub cache_at: u64,
    pub cache_signature: String,
    pub cache: Option<Value>,
}

const CSHARP_CWD_READER: &str = r#"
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
}
"#;

const PS_SNAPSHOT: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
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
ConvertTo-Json -InputObject @($items) -Compress -Depth 3
"#;

const PS_USAGE: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$out = New-Object System.Collections.ArrayList
foreach ($raw in '__PIDS__'.Split(',')) {
  $pidValue = 0
  if ([int]::TryParse($raw, [ref]$pidValue) -and $pidValue -gt 0) {
    $p = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
    if ($p) {
      $cpu = 0.0
      try { $cpu = [double]$p.TotalProcessorTime.TotalSeconds } catch { $cpu = 0.0 }
      if ([double]::IsNaN($cpu) -or [double]::IsInfinity($cpu) -or $cpu -lt 0) { $cpu = 0.0 }
      $ws = [long]0
      try { $ws = [long]$p.WorkingSet64 } catch { $ws = 0 }
      if ($ws -lt 0) { $ws = 0 }
      [void]$out.Add(@{ pid = [int]$pidValue; cpuSeconds = $cpu; workingSetBytes = $ws })
      $p.Dispose()
    }
  }
}
ConvertTo-Json -InputObject @($out) -Compress
"#;

const PS_CWDS: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type @"
__CSHARP__
"@
  $out = @{}
  foreach ($raw in '__PIDS__'.Split(',')) {
    $pidValue = 0
    if ([int]::TryParse($raw, [ref]$pidValue) -and $pidValue -gt 0) {
      $out[[string]$pidValue] = [AgentSplitProcCwd]::Get($pidValue)
    }
  }
  ConvertTo-Json -InputObject $out -Compress
} catch {
  '{}'
}
"#;

fn base64_std_encode(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((triple >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((triple >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((triple >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(triple & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn failure_text(stderr: &str, stdout: &str, code: i32) -> String {
    let detail = stderr.trim();
    if !detail.is_empty() {
        return detail.to_string();
    }
    let out = stdout.trim();
    if !out.is_empty() {
        return out.to_string();
    }
    format!("command exited with code {code}")
}

#[cfg_attr(not(windows), allow(dead_code))]
async fn run_powershell(root: &Path, script: &str) -> Result<String, String> {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let args: Vec<String> = vec![
        "-NoLogo".into(),
        "-NoProfile".into(),
        "-NonInteractive".into(),
        "-OutputFormat".into(),
        "Text".into(),
        "-EncodedCommand".into(),
        base64_std_encode(&bytes),
    ];
    match crate::process::capture("powershell.exe", &args, root, None, 45).await {
        Ok(captured) if captured.code == 0 => Ok(captured.stdout),
        Ok(captured) => Err(failure_text(
            &captured.stderr,
            &captured.stdout,
            captured.code,
        )),
        Err(error) => Err(error.body.error.clone()),
    }
}

fn json_array(value: Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items,
        Value::Null => Vec::new(),
        other => vec![other],
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_windows_snapshot(text: &str) -> ProcessMap {
    let mut map = HashMap::new();
    let parsed: Value = serde_json::from_str(text.trim()).unwrap_or(Value::Null);
    for item in json_array(parsed) {
        let Some(pid) = item
            .get("pid")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map(|value| value as u32)
        else {
            continue;
        };
        let ppid = item
            .get("ppid")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map_or(0, |value| value as u32);
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let command_line = item
            .get("commandLine")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let created_at = item
            .get("createdAt")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map_or(0, |value| value as u64);
        let cwd = item
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        map.insert(
            pid,
            ProcessInfo {
                pid,
                ppid,
                name,
                command_line,
                created_at,
                cwd,
            },
        );
    }
    map
}

#[cfg_attr(windows, allow(dead_code))]
pub fn parse_posix_ps(stdout: &str) -> ProcessMap {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(pid) = parts.next().and_then(|value| value.parse::<u32>().ok()) else {
            continue;
        };
        let Some(ppid) = parts.next().and_then(|value| value.parse::<u32>().ok()) else {
            continue;
        };
        let command_line = parts.collect::<Vec<_>>().join(" ");
        let first = command_line.split_whitespace().next().unwrap_or("");
        let name = first.rsplit(['/', '\\']).next().unwrap_or("").to_string();
        map.insert(
            pid,
            ProcessInfo {
                pid,
                ppid,
                name,
                command_line,
                created_at: 0,
                cwd: String::new(),
            },
        );
    }
    map
}

#[cfg_attr(windows, allow(dead_code))]
pub fn parse_cpu_time_seconds(value: &str) -> Option<f64> {
    let text = value.trim();
    if text.is_empty() {
        return None;
    }
    if let Some((days, rest)) = text.split_once('-') {
        let days = days.parse::<f64>().ok()?;
        let parts: Vec<&str> = rest.split(':').collect();
        return match parts.len() {
            2 => {
                let minutes = parts[0].parse::<f64>().ok()?;
                let seconds = parts[1].parse::<f64>().ok()?;
                Some(days * 86_400.0 + minutes * 60.0 + seconds)
            }
            3 => {
                let hours = parts[0].parse::<f64>().ok()?;
                let minutes = parts[1].parse::<f64>().ok()?;
                let seconds = parts[2].parse::<f64>().ok()?;
                Some(days * 86_400.0 + hours * 3_600.0 + minutes * 60.0 + seconds)
            }
            _ => None,
        };
    }
    if text.contains(':') {
        let parts: Vec<&str> = text.split(':').collect();
        return match parts.len() {
            2 => {
                let minutes = parts[0].parse::<f64>().ok()?;
                let seconds = parts[1].parse::<f64>().ok()?;
                Some(minutes * 60.0 + seconds)
            }
            3 => {
                let hours = parts[0].parse::<f64>().ok()?;
                let minutes = parts[1].parse::<f64>().ok()?;
                let seconds = parts[2].parse::<f64>().ok()?;
                Some(hours * 3_600.0 + minutes * 60.0 + seconds)
            }
            _ => None,
        };
    }
    text.parse::<f64>().ok().filter(|value| *value >= 0.0)
}

#[cfg_attr(windows, allow(dead_code))]
pub fn parse_posix_usage(stdout: &str) -> HashMap<u32, Usage> {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() != 3 {
            continue;
        }
        let Ok(pid) = parts[0].parse::<u32>() else {
            continue;
        };
        let Some(cpu_seconds) = parse_cpu_time_seconds(parts[1]) else {
            continue;
        };
        let Ok(rss_kb) = parts[2].parse::<f64>() else {
            continue;
        };
        if !rss_kb.is_finite() {
            continue;
        }
        map.insert(
            pid,
            Usage {
                cpu_seconds: if cpu_seconds >= 0.0 { cpu_seconds } else { 0.0 },
                memory_bytes: (rss_kb * 1024.0).max(0.0),
            },
        );
    }
    map
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_usage(text: &str) -> HashMap<u32, Usage> {
    let mut map = HashMap::new();
    let parsed: Value = serde_json::from_str(text.trim()).unwrap_or(Value::Null);
    for item in json_array(parsed) {
        let Some(pid) = item
            .get("pid")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map(|value| value as u32)
        else {
            continue;
        };
        let cpu_seconds = item
            .get("cpuSeconds")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
            .unwrap_or(0.0);
        let memory_bytes = item
            .get("workingSetBytes")
            .or_else(|| item.get("memoryBytes"))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
            .unwrap_or(0.0);
        map.insert(
            pid,
            Usage {
                cpu_seconds,
                memory_bytes,
            },
        );
    }
    map
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_cwds(text: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    let Ok(Value::Object(object)) = serde_json::from_str::<Value>(text.trim()) else {
        return map;
    };
    for (key, value) in object {
        let Ok(pid) = key.parse::<u32>() else {
            continue;
        };
        let cwd = value.as_str().unwrap_or("").to_string();
        if !cwd.is_empty() {
            map.insert(pid, cwd);
        }
    }
    map
}

pub async fn snapshot(root: &Path) -> Result<ProcessMap, String> {
    #[cfg(windows)]
    {
        let output = run_powershell(root, PS_SNAPSHOT).await?;
        Ok(parse_windows_snapshot(&output))
    }
    #[cfg(not(windows))]
    {
        let args: Vec<String> = vec!["-eo".into(), "pid=,ppid=,args=".into()];
        match crate::process::capture("ps", &args, root, None, 10).await {
            Ok(captured) if captured.code == 0 => Ok(parse_posix_ps(&captured.stdout)),
            Ok(captured) => Err(failure_text(
                &captured.stderr,
                &captured.stdout,
                captured.code,
            )),
            Err(error) => Err(error.body.error.clone()),
        }
    }
}

fn clean_pids(pids: &[u32]) -> Vec<u32> {
    let mut seen = HashSet::new();
    let mut clean = Vec::new();
    for pid in pids {
        if *pid > 0 && seen.insert(*pid) && clean.len() < 256 {
            clean.push(*pid);
        }
    }
    clean
}

pub async fn query_usage(root: &Path, pids: &[u32]) -> HashMap<u32, Usage> {
    let clean = clean_pids(pids);
    if clean.is_empty() {
        return HashMap::new();
    }
    #[cfg(windows)]
    {
        let list = clean
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let script = PS_USAGE.replace("__PIDS__", &list);
        match run_powershell(root, &script).await {
            Ok(output) => parse_windows_usage(&output),
            Err(_) => HashMap::new(),
        }
    }
    #[cfg(not(windows))]
    {
        let list = clean
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let args: Vec<String> = vec!["-o".into(), "pid=,time=,rss=".into(), "-p".into(), list];
        match crate::process::capture("ps", &args, root, None, 5).await {
            Ok(captured) if captured.code == 0 => parse_posix_usage(&captured.stdout),
            _ => HashMap::new(),
        }
    }
}

pub async fn resolve_cwds(root: &Path, pids: &[u32]) -> HashMap<u32, String> {
    let clean = clean_pids(pids);
    let mut result = HashMap::new();
    if clean.is_empty() {
        return result;
    }
    #[cfg(windows)]
    {
        let list = clean
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let script = PS_CWDS
            .replace("__CSHARP__", CSHARP_CWD_READER)
            .replace("__PIDS__", &list);
        if let Ok(output) = run_powershell(root, &script).await {
            result = parse_windows_cwds(&output);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let _ = root;
        for pid in clean {
            if let Ok(path) = std::fs::read_link(format!("/proc/{pid}/cwd"))
                && let Some(text) = path.to_str()
                && !text.is_empty()
            {
                result.insert(pid, text.to_string());
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let list = clean
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let args: Vec<String> = vec![
            "-a".into(),
            "-d".into(),
            "cwd".into(),
            "-Fn".into(),
            "-p".into(),
            list,
        ];
        if let Ok(captured) = crate::process::capture("lsof", &args, root, None, 5).await
            && captured.code == 0
        {
            let mut current: Option<u32> = None;
            for line in captured.stdout.lines() {
                if let Some(rest) = line.strip_prefix('p') {
                    current = rest.trim().parse::<u32>().ok();
                } else if let Some(rest) = line.strip_prefix('n')
                    && let Some(pid) = current
                {
                    result.insert(pid, rest.to_string());
                }
            }
        }
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = root;
    }
    result
}

pub fn children_index(snapshot: &ProcessMap) -> HashMap<u32, Vec<u32>> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for proc in snapshot.values() {
        if proc.pid == 0 || proc.ppid == 0 {
            continue;
        }
        children.entry(proc.ppid).or_default().push(proc.pid);
    }
    children
}

pub fn pane_tree_pids(
    snapshot: &ProcessMap,
    children: &HashMap<u32, Vec<u32>>,
    root: Option<u32>,
) -> HashSet<u32> {
    let mut pids = HashSet::new();
    let Some(root) = root.filter(|pid| *pid > 0) else {
        return pids;
    };
    let mut queue = vec![root];
    let mut cursor = 0usize;
    while cursor < queue.len() {
        let pid = queue[cursor];
        cursor += 1;
        if !pids.insert(pid) {
            continue;
        }
        if let Some(descendants) = children.get(&pid) {
            queue.extend(descendants.iter().copied());
        }
    }
    let _ = snapshot;
    pids
}

pub fn aggregate_resources(
    panes: &[Value],
    snapshot: &ProcessMap,
    usage: &HashMap<u32, Usage>,
    store: &mut ResourceStore,
    now: u64,
    cpu_count: usize,
) -> Value {
    if store.previous_at == 0 || now.saturating_sub(store.previous_at) > 30_000 {
        store.previous_cpu.clear();
        store.previous_at = 0;
    }
    let had_previous = store.previous_at != 0;
    let elapsed_sec = if had_previous && now > store.previous_at {
        (now - store.previous_at) as f64 / 1000.0
    } else {
        0.0
    };
    let children = children_index(snapshot);
    let mut result = serde_json::Map::new();
    let mut next_cpu: HashMap<u32, f64> = HashMap::new();
    let cpu_limit = (cpu_count.max(1) as f64 * 100.0).max(100.0);
    for pane in panes {
        let Some(id) = pane.get("id").and_then(Value::as_str) else {
            continue;
        };
        let root = pane
            .get("pid")
            .and_then(Value::as_u64)
            .map(|value| value as u32);
        let pids = pane_tree_pids(snapshot, &children, root);
        let mut memory_bytes = 0.0f64;
        let mut cpu_seconds = 0.0f64;
        let mut process_count = 0u64;
        let mut previous_cpu = 0.0f64;
        let mut previous_seen = true;
        for pid in &pids {
            let Some(current) = usage.get(pid) else {
                continue;
            };
            process_count += 1;
            memory_bytes += current.memory_bytes;
            cpu_seconds += current.cpu_seconds;
            next_cpu.insert(*pid, current.cpu_seconds);
            match store.previous_cpu.get(pid) {
                Some(previous) => previous_cpu += *previous,
                None => previous_seen = false,
            }
        }
        let delta = cpu_seconds - previous_cpu;
        let mut percent = if elapsed_sec > 0.0 && had_previous && previous_seen && delta >= 0.0 {
            delta / elapsed_sec * 100.0
        } else {
            0.0
        };
        percent = (percent * 10.0).round() / 10.0;
        percent = percent.clamp(0.0, cpu_limit);
        let running = pane.get("running") != Some(&Value::Bool(false));
        let pid_value = root.map(|pid| json!(pid)).unwrap_or(Value::Null);
        result.insert(
            id.to_string(),
            json!({
                "pid": pid_value,
                "running": running,
                "processCount": process_count,
                "memoryBytes": memory_bytes.max(0.0) as u64,
                "cpuPercent": if running { percent } else { 0.0 },
            }),
        );
    }
    store.previous_cpu = next_cpu;
    store.previous_at = now;
    json!({"at": now, "panes": Value::Object(result)})
}
