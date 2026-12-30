//! TCP listening port discovery for panes and project directories.
use crate::processes::{self, now_ms};
use crate::{ApiError, ApiResult, AppState, process};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
    sync::LazyLock,
};

static NETSTAT_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0|\[::\]|\*):0\s+(\S+)\s+(\d+)\s*$")
        .expect("netstat pattern")
});
static TCP_STATE_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?i)^(?:ESTABLISHED|TIME_WAIT|CLOSE_WAIT|SYN_SENT|SYN_RECEIVED|FIN_WAIT_[12]|LAST_ACK|CLOSING|CLOSED)$",
    )
    .expect("tcp state pattern")
});

#[derive(Clone, Debug)]
struct PortEntry {
    host: String,
    port: u16,
    pid: u32,
    address: String,
}

fn platform_name() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn parse_host_port(address_text: &str) -> Option<(String, u16)> {
    let mut text = address_text.trim();
    if text.len() >= 8 && text[text.len() - 8..].eq_ignore_ascii_case("(LISTEN)") {
        text = text[..text.len() - 8].trim_end();
    }
    let index = text.rfind(':')?;
    if index == 0 {
        return None;
    }
    let mut host = text[..index].trim().to_string();
    let port = text[index + 1..]
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|value| {
            value.is_finite() && value.fract() == 0.0 && *value > 0.0 && *value <= 65535.0
        })?;
    if host.starts_with('[') && host.ends_with(']') {
        host = host[1..host.len() - 1].to_string();
    }
    Some((host, port as u16))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_netstat_output(stdout: &str) -> Vec<PortEntry> {
    let mut entries = Vec::new();
    for line in stdout.lines() {
        let Some(captures) = NETSTAT_RE.captures(line) else {
            continue;
        };
        let state = captures.get(2).map_or("", |value| value.as_str());
        if TCP_STATE_RE.is_match(state) {
            continue;
        }
        let address = captures.get(1).map_or("", |value| value.as_str());
        let Some((host, port)) = parse_host_port(address) else {
            continue;
        };
        let pid = captures
            .get(3)
            .and_then(|value| value.as_str().parse::<u32>().ok())
            .unwrap_or(0);
        entries.push(PortEntry {
            host,
            port,
            pid,
            address: address.to_string(),
        });
    }
    entries
}

#[cfg_attr(windows, allow(dead_code))]
fn parse_lsof_output(stdout: &str) -> Vec<PortEntry> {
    let mut entries = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.to_ascii_uppercase().starts_with("COMMAND ") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 9 {
            continue;
        }
        let Ok(pid) = parts[1].parse::<u32>() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        let last = parts[parts.len() - 1];
        let name_field = if last == "(LISTEN)" {
            parts[parts.len() - 2]
        } else {
            last
        };
        let Some((host, port)) = parse_host_port(name_field) else {
            continue;
        };
        entries.push(PortEntry {
            host,
            port,
            pid,
            address: name_field.to_string(),
        });
    }
    entries
}

fn default_port_host(host: &str) -> String {
    let value = host.trim();
    if value.is_empty() || matches!(value, "*" | "0.0.0.0" | "::") {
        "127.0.0.1".to_string()
    } else {
        value.to_string()
    }
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

fn normalize_path(value: &Path) -> String {
    let absolute = std::path::absolute(value).unwrap_or_else(|_| value.to_path_buf());
    let mut text = absolute.to_string_lossy().replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') {
        text.pop();
    }
    if cfg!(windows) {
        text = text.to_lowercase();
    }
    text
}

fn is_path_within_project(parent: &Path, child: &Path) -> bool {
    if parent.as_os_str().is_empty() || child.as_os_str().is_empty() {
        return false;
    }
    let root = normalize_path(parent);
    let target = normalize_path(child);
    if root == "/" {
        return target.starts_with('/');
    }
    target == root || target.starts_with(&format!("{root}/"))
}

async fn read_ports(root: &Path) -> Result<Vec<PortEntry>, String> {
    let failure = |stderr: &str, stdout: &str, code: i32| -> String {
        let detail = stderr.trim();
        let message = if !detail.is_empty() {
            detail.to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("端口检测失败（exit {code}）")
        };
        message.chars().take(300).collect()
    };
    #[cfg(windows)]
    {
        let args: Vec<String> = vec!["-ano".into()];
        match process::capture("netstat", &args, root, None, 6).await {
            Ok(captured) if captured.code == 0 => Ok(parse_netstat_output(&captured.stdout)),
            Ok(captured) => Err(failure(&captured.stderr, &captured.stdout, captured.code)),
            Err(error) if error.body.code.as_deref() == Some("COMMAND_UNAVAILABLE") => {
                Err("未找到 netstat 命令".to_string())
            }
            Err(error) => Err(error.body.error.chars().take(300).collect()),
        }
    }
    #[cfg(not(windows))]
    {
        let args: Vec<String> = vec!["-nP".into(), "-iTCP".into(), "-sTCP:LISTEN".into()];
        match process::capture("lsof", &args, root, None, 6).await {
            Ok(captured) if captured.code == 0 => Ok(parse_lsof_output(&captured.stdout)),
            Ok(captured) => Err(failure(&captured.stderr, &captured.stdout, captured.code)),
            Err(error) if error.body.code.as_deref() == Some("COMMAND_UNAVAILABLE") => {
                Err("未找到 lsof 命令，无法检测监听端口".to_string())
            }
            Err(error) => Err(error.body.error.chars().take(300).collect()),
        }
    }
}

fn unavailable(message: String) -> Value {
    json!({
        "ports": [],
        "available": false,
        "error": message,
        "scannedAt": now_ms(),
        "platform": platform_name(),
    })
}

pub(crate) async fn list_route(
    state: &AppState,
    query: &crate::routes::Query,
    target: &Path,
) -> ApiResult<Value> {
    let pane_id = query
        .get("paneId")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let target_pane = if let Some(id) = &pane_id {
        match state.panes.get(id) {
            Ok(pane) => Some(pane),
            Err(error) => {
                return Err(if error.status == 404 {
                    ApiError::new(404, "PANE_NOT_FOUND", format!("窗格不存在：{id}"))
                } else {
                    error.into()
                });
            }
        }
    } else {
        None
    };
    let panes = state.panes.list();
    let root = state.config.cwd.clone();
    let mut snapshot = processes::snapshot(&root).await.unwrap_or_default();
    let children = processes::children_index(&snapshot);
    let pane_trees: HashMap<String, HashSet<u32>> = panes
        .iter()
        .filter_map(|pane| {
            let id = pane.get("id").and_then(Value::as_str)?;
            let pid = pane
                .get("pid")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            Some((
                id.to_string(),
                processes::pane_tree_pids(&snapshot, &children, pid),
            ))
        })
        .collect();
    let target_pids = if let Some(pane) = &target_pane {
        let pid = pane
            .get("pid")
            .and_then(Value::as_u64)
            .map(|value| value as u32);
        Some(processes::pane_tree_pids(&snapshot, &children, pid))
    } else {
        None
    };
    let entries = match read_ports(&root).await {
        Ok(entries) => entries,
        Err(message) => return Ok(unavailable(message)),
    };
    let port_pids: Vec<u32> = entries
        .iter()
        .map(|entry| entry.pid)
        .filter(|pid| *pid > 0)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let cwds = processes::resolve_cwds(&root, &port_pids).await;
    for (pid, cwd) in cwds {
        if let Some(process) = snapshot.get_mut(&pid)
            && process.cwd.is_empty()
        {
            process.cwd = cwd;
        }
    }
    let mut excluded: HashSet<u16> = HashSet::new();
    if state.config.port > 0 {
        excluded.insert(state.config.port);
    }
    let mut by_port: BTreeMap<u16, Value> = BTreeMap::new();
    let mut by_port_host: BTreeMap<u16, String> = BTreeMap::new();
    for entry in entries {
        if entry.port == 0 || excluded.contains(&entry.port) {
            continue;
        }
        if let Some(pid_set) = &target_pids {
            if !pid_set.contains(&entry.pid) {
                continue;
            }
        } else {
            let process_cwd = snapshot
                .get(&entry.pid)
                .map(|process| process.cwd.as_str())
                .unwrap_or("");
            if process_cwd.is_empty() || !is_path_within_project(target, Path::new(process_cwd)) {
                continue;
            }
        }
        let mut owner_pane = pane_id.clone();
        if owner_pane.is_none() {
            owner_pane = pane_trees
                .iter()
                .find(|(_, pids)| pids.contains(&entry.pid))
                .map(|(id, _)| id.clone());
        }
        let host = default_port_host(&entry.host);
        let url_host = if host.contains(':') {
            format!("[{host}]")
        } else {
            host.clone()
        };
        let candidate = json!({
            "port": entry.port,
            "host": host,
            "address": entry.address,
            "pid": entry.pid,
            "processName": snapshot.get(&entry.pid).map(|process| process.name.clone()).unwrap_or_default(),
            "paneId": owner_pane,
            "url": format!("http://{url_host}:{}", entry.port),
        });
        let replace = match by_port_host.get(&entry.port) {
            None => true,
            Some(existing) => is_loopback_host(&host) && !is_loopback_host(existing),
        };
        if replace {
            by_port.insert(entry.port, candidate);
            by_port_host.insert(entry.port, host);
        }
    }
    Ok(json!({
        "ports": by_port.into_values().collect::<Vec<_>>(),
        "available": true,
        "error": Value::Null,
        "scannedAt": now_ms(),
        "platform": platform_name(),
    }))
}
