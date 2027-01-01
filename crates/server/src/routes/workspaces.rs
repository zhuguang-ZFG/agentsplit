//! Project workspaces and remote-target normalization.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState, settings::to_number, task_execution::js_string};
use agentsplit_persistence::{JsonStore, Result as StoreResult, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    fs,
    path::Path,
    sync::{Arc, LazyLock},
};

const WORKSPACES: &str = "project-workspaces.json";
const PREVIEW_WORKSPACES: &str = "workspaces.json";

const MAX_WORKSPACES: usize = 40;
const MAX_WORKSPACE_PANES: usize = 16;

static PANE_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,64}\z").unwrap());
static HOSTNAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,252}\z").unwrap());
static IPV6_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Fa-f:]{2,45}\z").unwrap());
static USER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}\z").unwrap());
static CONTAINER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\z").unwrap());
static DOCKER_SHELL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:bash|sh|zsh|ash|dash|fish|powershell|pwsh|cmd|/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)?)\z").unwrap()
});
static DOCKER_WORKDIR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/?[A-Za-z0-9._/-]{1,255}\z").unwrap());

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn store_error(status: u16, code: &'static str, message: impl Into<String>) -> StoreError {
    StoreError::new(code, status, message)
}

pub(crate) fn workspace_key(project: &str) -> String {
    let text = project.trim();
    if text.is_empty() {
        return String::new();
    }
    if cfg!(windows) {
        normalize_lexical(&text.replace('/', "\\"), '\\').to_lowercase()
    } else {
        normalize_lexical(text, '/')
    }
}

pub(crate) fn is_absolute_path(value: &str) -> bool {
    if cfg!(windows) {
        let bytes = value.as_bytes();
        value.starts_with('/')
            || value.starts_with('\\')
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && (bytes[2] == b'/' || bytes[2] == b'\\'))
    } else {
        value.starts_with('/')
    }
}

fn normalize_lexical(text: &str, separator: char) -> String {
    // Match path.win32.normalize without resolving against the machine's cwd.
    // Both the host and share belong to the root: `..` cannot remove either.
    let mut prefix = String::new();
    let mut rest = text;
    let mut rooted = text.starts_with(separator);
    if cfg!(windows) {
        let bytes = text.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            prefix.push_str(&text[..2]);
            rest = &text[2..];
            rooted = rest.starts_with(separator);
        } else if let Some(unc) = text.strip_prefix(r"\\")
            && let Some((host, tail)) = unc.split_once(separator)
            && !host.is_empty()
        {
            let tail = tail.trim_start_matches(separator);
            if !tail.is_empty() {
                let (share, path) = tail.split_once(separator).unwrap_or((tail, ""));
                prefix = format!(r"\\{host}\{share}");
                rest = path;
            }
        }
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split(separator) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !rooted {
                    parts.push("..");
                }
            }
            value => parts.push(value),
        }
    }
    if parts.is_empty() {
        if !rooted {
            prefix.push('.');
        } else if prefix.is_empty() {
            prefix.push(separator);
        }
        return prefix;
    }
    for (index, part) in parts.into_iter().enumerate() {
        if rooted || index > 0 {
            prefix.push(separator);
        }
        prefix.push_str(part);
    }
    prefix
}

fn clean_text(text: &str, max: usize) -> String {
    let mut clean = String::new();
    let mut remaining = max;
    for ch in text.chars() {
        if matches!(ch as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f)
            || (clean.is_empty() && ch.is_whitespace())
        {
            continue;
        }
        if ch.len_utf16() > remaining {
            if !ch.is_whitespace() {
                return clean;
            }
            continue;
        }
        remaining -= ch.len_utf16();
        clean.push(ch);
    }
    clean.truncate(clean.trim_end().len());
    clean
}

fn clean_string(value: Option<&Value>, max: usize) -> String {
    let Some(Value::String(text)) = value else {
        return String::new();
    };
    clean_text(text, max)
}

fn integer_port(value: &Value) -> Option<u16> {
    let number = to_number(Some(value))?;
    if number.fract() == 0.0 && (1.0..=65535.0).contains(&number) {
        Some(number as u16)
    } else {
        None
    }
}

fn clean_optional(value: &Value, label: &str, max: usize) -> StoreResult<String> {
    if value.is_null() || value == "" {
        return Ok(String::new());
    }
    let Some(text) = value.as_str() else {
        return Err(store_error(
            400,
            "INVALID_REMOTE",
            format!("{label}必须是字符串"),
        ));
    };
    let text = text.trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.encode_utf16().count() > max {
        return Err(store_error(
            400,
            "INVALID_REMOTE",
            format!("{label}过长（最多 {max} 字符）"),
        ));
    }
    if text
        .chars()
        .any(|value| value <= '\u{1f}' || value == '\u{7f}')
    {
        return Err(store_error(
            400,
            "INVALID_REMOTE",
            format!("{label}包含非法控制字符"),
        ));
    }
    Ok(text.to_string())
}

fn normalize_forwards(raw: Option<&Value>) -> StoreResult<Vec<Value>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let list = raw
        .as_array()
        .ok_or_else(|| store_error(400, "INVALID_REMOTE", "SSH 端口转发规则必须是数组"))?;
    let mut result = Vec::new();
    for item in list.iter().take(12) {
        if !item.is_object() {
            return Err(store_error(
                400,
                "INVALID_REMOTE",
                "SSH 端口转发规则格式无效",
            ));
        }
        let mut kind = js_string(item.get("type").filter(|value| js_truthy(value)))
            .unwrap_or_else(|| "local".into());
        kind.make_ascii_lowercase();
        if !["local", "remote", "dynamic"].contains(&kind.as_str()) {
            return Err(store_error(
                400,
                "INVALID_REMOTE",
                "端口转发类型仅支持 local / remote / dynamic",
            ));
        }
        let port = item.get("port").and_then(integer_port).ok_or_else(|| {
            store_error(
                400,
                "INVALID_REMOTE",
                "本地/远端监听端口必须是 1-65535 的整数",
            )
        })?;
        let mut bind =
            clean_optional(item.get("bind").unwrap_or(&Value::Null), "转发绑定地址", 64)?;
        if bind.is_empty() {
            bind = "127.0.0.1".into();
        }
        if bind != "localhost" && !HOSTNAME_RE.is_match(&bind) && !IPV6_RE.is_match(&bind) {
            return Err(store_error(400, "INVALID_REMOTE", "转发绑定地址不合法"));
        }
        let mut rule = Map::new();
        rule.insert("type".into(), json!(kind));
        rule.insert("bind".into(), json!(bind));
        rule.insert("port".into(), json!(port));
        if kind != "dynamic" {
            let host = clean_optional(
                item.get("host").unwrap_or(&Value::Null),
                "转发目标主机",
                253,
            )?;
            if host.is_empty() || (!HOSTNAME_RE.is_match(&host) && !IPV6_RE.is_match(&host)) {
                return Err(store_error(400, "INVALID_REMOTE", "转发目标主机不合法"));
            }
            let target_port = item
                .get("targetPort")
                .and_then(integer_port)
                .ok_or_else(|| {
                    store_error(400, "INVALID_REMOTE", "转发目标端口必须是 1-65535 的整数")
                })?;
            rule.insert("host".into(), json!(host));
            rule.insert("targetPort".into(), json!(target_port));
        }
        result.push(Value::Object(rule));
    }
    Ok(result)
}

fn normalize_ssh(raw: &Value) -> StoreResult<Value> {
    let mut host = clean_optional(raw.get("host").unwrap_or(&Value::Null), "SSH 主机", 256)?;
    if host.is_empty() {
        return Err(store_error(400, "INVALID_REMOTE", "请填写 SSH 主机地址"));
    }
    if host.starts_with('[') && host.ends_with(']') {
        host = host[1..host.len() - 1].to_string();
    }
    let valid_host = if host.contains(':') {
        IPV6_RE.is_match(&host)
    } else {
        HOSTNAME_RE.is_match(&host)
    };
    if !valid_host {
        return Err(store_error(400, "INVALID_REMOTE", "SSH 主机地址不合法"));
    }
    let user = clean_optional(raw.get("user").unwrap_or(&Value::Null), "SSH 用户名", 64)?;
    if !user.is_empty() && !USER_RE.is_match(&user) {
        return Err(store_error(400, "INVALID_REMOTE", "SSH 用户名不合法"));
    }
    let port = match raw.get("port") {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(text)) if text.is_empty() => Value::Null,
        Some(value) => json!(integer_port(value).ok_or_else(|| {
            store_error(400, "INVALID_REMOTE", "SSH 端口必须是 1-65535 的整数")
        })?),
    };
    let identity_file = clean_optional(
        raw.get("identityFile").unwrap_or(&Value::Null),
        "SSH 私钥路径",
        1024,
    )?;
    if !identity_file.is_empty() && !is_absolute_path(&identity_file) {
        return Err(store_error(
            400,
            "INVALID_REMOTE",
            "SSH 私钥路径必须是绝对路径",
        ));
    }
    let cwd = clean_optional(raw.get("cwd").unwrap_or(&Value::Null), "SSH 远程目录", 1024)?;
    if !cwd.is_empty() && !cwd.starts_with('/') {
        return Err(store_error(
            400,
            "INVALID_REMOTE",
            "SSH 远程目录必须是绝对路径（以 / 开头）",
        ));
    }
    let forwards_raw = raw
        .get("forwards")
        .filter(|value| !value.is_null())
        .or_else(|| raw.get("forwarding"));
    let forwards = normalize_forwards(forwards_raw)?;
    let mut target = Map::new();
    target.insert("kind".into(), json!("ssh"));
    target.insert("host".into(), json!(host));
    target.insert("user".into(), json!(user));
    target.insert("port".into(), port);
    target.insert("identityFile".into(), json!(identity_file));
    if !cwd.is_empty() {
        target.insert("cwd".into(), json!(cwd));
    }
    if !forwards.is_empty() {
        target.insert("forwards".into(), Value::Array(forwards));
    }
    Ok(Value::Object(target))
}

fn normalize_docker(raw: &Value) -> StoreResult<Value> {
    let container = clean_optional(raw.get("container").unwrap_or(&Value::Null), "容器名", 128)?;
    if container.is_empty() || !CONTAINER_RE.is_match(&container) {
        return Err(store_error(400, "INVALID_REMOTE", "Docker 容器名不合法"));
    }
    let shell = clean_optional(raw.get("shell").unwrap_or(&Value::Null), "容器内 Shell", 64)?;
    if !shell.is_empty() && !DOCKER_SHELL_RE.is_match(&shell) {
        return Err(store_error(
            400,
            "INVALID_REMOTE",
            "容器内 Shell 不合法（支持 bash / sh / zsh / ash / pwsh / cmd 或 /bin/xxx）",
        ));
    }
    let user = clean_optional(raw.get("user").unwrap_or(&Value::Null), "容器用户", 64)?;
    if !user.is_empty() && !USER_RE.is_match(&user) {
        return Err(store_error(400, "INVALID_REMOTE", "容器用户不合法"));
    }
    let workdir = clean_optional(
        raw.get("workdir").unwrap_or(&Value::Null),
        "容器工作目录",
        256,
    )?;
    if !workdir.is_empty() && !DOCKER_WORKDIR_RE.is_match(&workdir) {
        return Err(store_error(400, "INVALID_REMOTE", "容器工作目录不合法"));
    }
    Ok(json!({
        "kind": "docker",
        "container": container,
        "shell": shell,
        "user": user,
        "workdir": workdir,
    }))
}

pub(crate) fn normalize_remote_target(raw: &Value) -> StoreResult<Value> {
    if !raw.is_object() {
        return Err(store_error(400, "INVALID_REMOTE", "远程终端参数不合法"));
    }
    let kind = js_string(raw.get("kind")).unwrap_or_default();
    let kind = kind.trim().to_lowercase();
    match kind.as_str() {
        "ssh" => normalize_ssh(raw),
        "docker" => normalize_docker(raw),
        _ => Err(store_error(
            400,
            "INVALID_REMOTE",
            "不支持的远程终端类型（仅支持 ssh / docker）",
        )),
    }
}

fn sanitize_layout_node(node: &Value, depth: usize) -> Option<Value> {
    if !node.is_object() || depth > MAX_WORKSPACE_PANES {
        return None;
    }
    match node.get("type").and_then(Value::as_str) {
        Some("leaf") => {
            let pane = node.get("paneId").and_then(Value::as_str)?;
            PANE_ID_RE
                .is_match(pane)
                .then(|| json!({"type":"leaf","paneId":pane}))
        }
        Some("split") => {
            let dir = node.get("dir").and_then(Value::as_str)?;
            if !matches!(dir, "row" | "col" | "column") {
                return None;
            }
            let a = sanitize_layout_node(node.get("a").unwrap_or(&Value::Null), depth + 1)?;
            let b = sanitize_layout_node(node.get("b").unwrap_or(&Value::Null), depth + 1)?;
            let ratio = to_number(node.get("ratio"))
                .map(|value| (value.clamp(0.12, 0.88) * 1000.0).round() / 1000.0)
                .unwrap_or(0.5);
            Some(json!({
                "type": "split",
                "dir": if dir == "row" { "row" } else { "col" },
                "ratio": ratio,
                "a": a,
                "b": b,
            }))
        }
        _ => None,
    }
}

fn basename(path: &str) -> String {
    let path = if cfg!(windows)
        && path.as_bytes().get(1) == Some(&b':')
        && path.as_bytes()[0].is_ascii_alphabetic()
    {
        &path[2..]
    } else {
        path
    };
    let separator = |ch: char| ch == '/' || (cfg!(windows) && ch == '\\');
    path.trim_end_matches(separator)
        .rsplit(separator)
        .next()
        .unwrap_or_default()
        .to_string()
}

fn sanitize_pane(raw: &Value, index: usize) -> Option<Value> {
    if !raw.is_object() {
        return None;
    }
    let id = raw
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| PANE_ID_RE.is_match(id))
        .map(str::to_string)
        .unwrap_or_else(|| format!("p{}", index + 1));
    let adapter_raw = raw
        .get("adapterId")
        .filter(|value| js_truthy(value))
        .or_else(|| {
            raw.get("requestedAdapterId")
                .filter(|value| js_truthy(value))
        })
        .unwrap_or(&Value::Null);
    let adapter_candidate = clean_string(Some(adapter_raw), 64);
    let adapter_id = if adapter_candidate.is_empty() {
        "shell".to_string()
    } else {
        adapter_candidate
    };
    let cwd = clean_string(raw.get("cwd"), 1024);
    if cwd.is_empty() {
        return None;
    }
    let initial = clean_string(raw.get("initialCommand"), 2000);
    let initial_command = if initial.is_empty() {
        Value::Null
    } else {
        json!(initial)
    };
    let mut remote = Value::Null;
    match raw.get("remote") {
        None | Some(Value::Null) => {}
        Some(Value::String(text)) if text.is_empty() => {}
        Some(value) => {
            if adapter_id != "shell" || !initial_command.is_null() {
                return None;
            }
            remote = normalize_remote_target(value).ok()?;
        }
    }
    let title = {
        let cleaned = clean_string(raw.get("title"), 120);
        if !cleaned.is_empty() {
            cleaned
        } else {
            let base = basename(&cwd);
            if base.is_empty() { id.clone() } else { base }
        }
    };
    let shell_profile = {
        let cleaned = clean_string(raw.get("shellProfileId"), 64);
        if cleaned.is_empty() {
            "default".to_string()
        } else {
            cleaned
        }
    };
    let resume = match raw.get("resumeSession") {
        Some(value) if value.is_object() => json!({
            "agent": null_or_string(clean_string(value.get("agent"), 64)),
            "path": null_or_string(clean_string(value.get("path"), 1024)),
            "id": null_or_string(clean_string(value.get("id"), 256)),
            "source": null_or_string(clean_string(value.get("source"), 64)),
        }),
        _ => Value::Null,
    };
    Some(json!({
        "id": id,
        "title": title,
        "cwd": cwd,
        "adapterId": adapter_id,
        "shellProfileId": shell_profile,
        "initialCommand": initial_command,
        "remote": remote,
        "resumeSession": resume,
    }))
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn null_or_string(value: String) -> Value {
    if value.is_empty() {
        Value::Null
    } else {
        Value::String(value)
    }
}

fn sanitize_workspace(project: &str, raw: &Value, now_ms: i64) -> Value {
    let input = raw.as_object();
    let mut panes: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(items) = input
        .and_then(|object| object.get("panes"))
        .and_then(Value::as_array)
    {
        for (index, item) in items.iter().enumerate() {
            if panes.len() >= MAX_WORKSPACE_PANES {
                break;
            }
            let Some(pane) = sanitize_pane(item, index) else {
                continue;
            };
            let id = pane["id"].as_str().unwrap_or("").to_string();
            if seen.insert(id) {
                panes.push(pane);
            }
        }
    }
    let layout = input
        .and_then(|object| object.get("layout"))
        .and_then(|node| sanitize_layout_node(node, 0))
        .unwrap_or(Value::Null);
    let focused = input
        .and_then(|object| object.get("focusedPaneId"))
        .and_then(Value::as_str)
        .filter(|id| seen.contains(*id))
        .map(|id| json!(id))
        .unwrap_or(Value::Null);
    let shell_profile = {
        let cleaned = clean_string(input.and_then(|object| object.get("shellProfileId")), 64);
        if cleaned.is_empty() {
            "default".to_string()
        } else {
            cleaned
        }
    };
    let updated_at = to_number(raw.get("updatedAt"))
        .map(|value| {
            if value.fract() == 0.0 && value >= i64::MIN as f64 && value <= i64::MAX as f64 {
                json!(value as i64)
            } else {
                json!(value)
            }
        })
        .unwrap_or_else(|| json!(now_ms));
    json!({
        "path": clean_text(project, 1024),
        "key": workspace_key(project),
        "panes": panes,
        "layout": layout,
        "focusedPaneId": focused,
        "shellProfileId": shell_profile,
        "updatedAt": updated_at,
    })
}

fn workspaces_store(file: &Path) -> StoreResult<JsonStore> {
    let mut spec = StoreSpec::new(file, json!({"workspaces": {}}));
    spec.version = Some(2);
    spec.quarantine = false;
    spec.migrations.insert(1, Arc::new(Ok));
    spec.validate = Some(Arc::new(|mut data| {
        let rows = data
            .get_mut("workspaces")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| store_error(500, "STORE_CORRUPT", "工程工作区文件结构不合法"))?;
        let mut corrected = Map::new();
        rows.retain(|key, item| {
            let path = clean_string(item.get("path"), 1024);
            if path.is_empty() {
                return false;
            }
            let canonical = workspace_key(&path);
            if canonical != *key {
                // The Rust preview collapsed UNC paths to a single leading slash.
                // Only recover rows whose stored path proves their ownership.
                if cfg!(windows) && canonical.starts_with(r"\\") && &canonical[1..] == key {
                    corrected.insert(canonical, sanitize_workspace(&path, item, 0));
                }
                return false;
            }
            // Undated rows must not win conflicts just because they were read later.
            *item = sanitize_workspace(&path, item, 0);
            true
        });
        merge_workspaces(rows, Value::Object(corrected));
        Ok(data)
    }));
    JsonStore::new(spec)
}

fn merge_workspaces(current: &mut Map<String, Value>, preview: Value) {
    let Value::Object(rows) = preview else {
        return;
    };
    for (key, row) in rows {
        if current.get(&key).is_none_or(|saved| {
            row["updatedAt"].as_f64().unwrap_or_default()
                > saved["updatedAt"].as_f64().unwrap_or_default()
        }) {
            current.insert(key, row);
        }
    }
}

fn read_workspaces(home: &Path) -> StoreResult<Map<String, Value>> {
    let read = |file: &Path| -> StoreResult<Value> {
        workspaces_store(file)?.with_snapshot(|mut data| Ok(data["workspaces"].take()))
    };
    let preview = home.join(PREVIEW_WORKSPACES);
    // Read the retiring file first: it can disappear only after the merged file is published.
    let extra = if preview.try_exists()? {
        read(&preview).unwrap_or_default()
    } else {
        Value::Null
    };
    let mut rows = match read(&home.join(WORKSPACES)) {
        Ok(Value::Object(rows)) => rows,
        _ => Map::new(),
    };
    merge_workspaces(&mut rows, extra);
    Ok(rows)
}

// Import the preview file once, before applying any mutation (especially DELETE).
// A crash between publication and archival can safely repeat this idempotent merge.
fn writable_store(home: &Path) -> ApiResult<JsonStore> {
    let file = home.join(WORKSPACES);
    let store = workspaces_store(&file)?;
    let preview = home.join(PREVIEW_WORKSPACES);
    if !preview.try_exists()? {
        return Ok(store);
    }
    // Always lock preview before primary, including concurrent first saves.
    let mut source = &preview;
    workspaces_store(&preview)?
        .with_snapshot(|mut snapshot| {
            if !preview.try_exists()? {
                return Ok(());
            }
            source = &file;
            let suffix = uuid::Uuid::new_v4();
            store.update(|mut current| {
                if file.try_exists()? {
                    let mut backup = tempfile::NamedTempFile::new_in(home)?;
                    std::io::copy(&mut fs::File::open(&file)?, &mut backup)?;
                    backup.as_file().sync_all()?;
                    backup
                        .persist_noclobber(home.join(format!("{WORKSPACES}.bak-{suffix}")))
                        .map_err(|failure| failure.error)?;
                }
                merge_workspaces(
                    current["workspaces"].as_object_mut().unwrap(),
                    snapshot["workspaces"].take(),
                );
                Ok(current)
            })?;
            fs::rename(
                &preview,
                home.join(format!("{PREVIEW_WORKSPACES}.bak-{suffix}")),
            )?;
            Ok(())
        })
        .map_err(|failure| map_write_error(source, failure))?;
    Ok(store)
}

fn map_write_error(file: &Path, failure: StoreError) -> ApiError {
    if matches!(failure.code, "WORKSPACES_CORRUPT" | "WORKSPACES_UNREADABLE") {
        return ApiError::from(failure);
    }
    if failure.code == "STORE_CORRUPT" {
        return error(
            500,
            "WORKSPACES_CORRUPT",
            format!(
                "工程工作区文件已损坏，请修复或移走后重试：{}",
                file.display()
            ),
        );
    }
    if failure.status < 500 {
        return ApiError::from(failure);
    }
    ApiError::new(
        503,
        "WORKSPACES_UNREADABLE",
        format!("无法写入工程工作区，已保留原文件：{failure}"),
    )
}

fn project_path_from(body: &Value, query: &Query) -> String {
    let raw = match body.get("path") {
        Some(value) if js_truthy(value) => Some(value.clone()),
        _ => query.get("path").map(|value| Value::String(value.clone())),
    };
    clean_string(raw.as_ref(), 1024)
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if path == "/api/projects/workspaces" {
        if method != Method::GET {
            return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
        }
        let home = state.config.home.clone();
        return Some(
            tokio::task::spawn_blocking(move || -> ApiResult<Output> {
                let rows = read_workspaces(&home)?;
                let list: Vec<Value> = rows.into_iter().map(|(_, row)| row).collect();
                Ok(ok(json!({"workspaces": list})))
            })
            .await
            .unwrap_or_else(|error| Err(error.into())),
        );
    }
    if path != "/api/project/workspace" {
        return None;
    }
    let result = match method.as_str() {
        "GET" => {
            let project = query.get("path").cloned().unwrap_or_default();
            let key = workspace_key(&project);
            if key.is_empty() {
                Err(error(400, "INVALID_PROJECT_PATH", "工程路径不能为空"))
            } else {
                let home = state.config.home.clone();
                tokio::task::spawn_blocking(move || -> ApiResult<Output> {
                    let workspace = read_workspaces(&home)?.remove(&key);
                    Ok(ok(json!({"workspace": workspace})))
                })
                .await
                .unwrap_or_else(|error| Err(error.into()))
            }
        }
        "PUT" | "POST" => save_workspace(state, query, body).await,
        "DELETE" => {
            let home = state.config.home.clone();
            let key = workspace_key(query.get("path").map(String::as_str).unwrap_or(""));
            tokio::task::spawn_blocking(move || delete_workspace(&home, key))
                .await
                .unwrap_or_else(|error| Err(error.into()))
        }
        _ => Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
    };
    Some(result)
}

async fn save_workspace(state: &AppState, query: &Query, body: &Value) -> ApiResult<Output> {
    let project = project_path_from(body, query);
    if project.is_empty() {
        return Err(error(400, "INVALID_PROJECT_PATH", "工程路径不能为空"));
    }
    let now = chrono::Utc::now().timestamp_millis();
    let mut workspace = sanitize_workspace(&project, body, now);
    workspace["updatedAt"] = json!(now);
    let home = state.config.home.clone();
    let key = workspace_key(&project);
    let result = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let store = writable_store(&home)?;
        store
            .update(|mut current| {
                let object = current["workspaces"].as_object_mut().unwrap();
                object.insert(key, workspace.clone());
                let mut entries: Vec<_> = std::mem::take(object).into_iter().collect();
                entries.sort_by(|left, right| {
                    let left_at = left.1["updatedAt"].as_f64().unwrap_or(0.0);
                    let right_at = right.1["updatedAt"].as_f64().unwrap_or(0.0);
                    right_at
                        .partial_cmp(&left_at)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                object.extend(entries.into_iter().take(MAX_WORKSPACES));
                Ok(current)
            })
            .map_err(|failure| map_write_error(store.file(), failure))?;
        Ok(workspace)
    })
    .await??;
    Ok(ok(json!({"workspace": result})))
}

fn delete_workspace(home: &Path, key: String) -> ApiResult<Output> {
    if key.is_empty() {
        return Err(error(400, "INVALID_PROJECT_PATH", "工程路径不能为空"));
    }
    let store = writable_store(home)?;
    store
        .update(|mut current| {
            let object = current["workspaces"].as_object_mut().unwrap();
            if object.remove(&key).is_none() {
                return Err(store_error(404, "WORKSPACE_NOT_FOUND", "工程工作区不存在"));
            }
            Ok(current)
        })
        .map_err(|failure| map_write_error(store.file(), failure))?;
    Ok(ok(json!({"deleted": key})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn preview_unc_workspace_does_not_replace_local_workspace() {
        let home = tempfile::tempdir().unwrap();
        let file = |name: &str, path: &str, title: &str| {
            let data = json!({"version":2,"workspaces":{
                "\\server\\share": {"path":path,"panes":[{"cwd":path,"title":title}]}
            }});
            fs::write(home.path().join(name), data.to_string()).unwrap();
        };
        file(WORKSPACES, "/server/share", "local");
        file(PREVIEW_WORKSPACES, "//Server/Share", "network");

        let rows = read_workspaces(home.path()).unwrap();
        let unc = workspace_key(r"\\SERVER\Share\sub\..\..");
        assert_eq!(unc, r"\\server\share");
        assert_eq!(rows[&unc]["panes"][0]["title"], "network");
        assert_eq!(rows[r"\server\share"]["panes"][0]["title"], "local");
    }

    #[test]
    fn legacy_forwarding_keeps_focused_shell_but_rejects_out_of_range_ports() {
        let saved = json!({"focusedPaneId":"remote","panes":[
            {"id":"bad","cwd":"/project","remote":{"kind":"ssh","host":"host","port":65536}},
            {"id":"remote","cwd":"/project","remote":{
                "kind":"ssh","host":"host","port":"0x16","forwards":null,
                "forwarding":[{"port":["0b10000000000"],"host":"localhost","targetPort":"0o120"}]
            }}
        ]});
        let restored = sanitize_workspace("/project", &saved, 0);
        assert_eq!(restored["focusedPaneId"], "remote");
        assert_eq!(restored["panes"].as_array().unwrap().len(), 1);
        let remote = &restored["panes"][0]["remote"];
        assert_eq!(remote["port"], 22);
        assert_eq!(remote["forwards"][0]["port"], 1024);
        assert_eq!(remote["forwards"][0]["targetPort"], 80);
    }
}
