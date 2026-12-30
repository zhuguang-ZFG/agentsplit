//! Project workspaces and remote-target normalization.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, Result as StoreResult, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::sync::{Arc, LazyLock};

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
        let normalized = normalize_lexical(&text.replace('/', "\\"), '\\').to_lowercase();
        let trimmed = normalized.trim_end_matches('\\').to_string();
        if trimmed.is_empty() {
            "\\".into()
        } else {
            trimmed
        }
    } else {
        let normalized = normalize_lexical(text, '/');
        let trimmed = normalized.trim_end_matches('/').to_string();
        if trimmed.is_empty() {
            "/".into()
        } else {
            trimmed
        }
    }
}

fn is_absolute_path(value: &str) -> bool {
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
    let (prefix, rooted, rest) = if cfg!(windows) {
        let bytes = text.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            (
                text[..2].to_string(),
                text[2..].starts_with(separator),
                &text[2..],
            )
        } else if text.starts_with(separator) {
            (String::new(), true, text)
        } else {
            (String::new(), false, text)
        }
    } else if text.starts_with(separator) {
        (String::new(), true, text)
    } else {
        (String::new(), false, text)
    };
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
    let mut result = prefix;
    if rooted {
        result.push(separator);
    }
    result.push_str(&parts.join(&separator.to_string()));
    if result.is_empty() {
        separator.to_string()
    } else {
        result
    }
}

fn clean_text(text: &str, max: usize) -> String {
    text.chars()
        .filter(|value| !matches!(*value as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f))
        .collect::<String>()
        .trim()
        .chars()
        .take(max)
        .collect()
}

fn clean_string(value: Option<&Value>, max: usize) -> String {
    let Some(Value::String(text)) = value else {
        return String::new();
    };
    clean_text(text, max)
}

fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            if text.trim().is_empty() {
                Some(0.0)
            } else {
                text.trim().parse::<f64>().ok()
            }
        }
        Value::Bool(value) => Some(if *value { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

fn integer_port(value: &Value) -> Option<u16> {
    let number = js_number(value)?;
    if number.is_finite() && number.fract() == 0.0 && (1.0..=65535.0).contains(&number) {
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
    if text.chars().count() > max {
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
        let kind = match item.get("type") {
            None | Some(Value::Null) => "local".to_string(),
            Some(Value::String(value)) if value.is_empty() => "local".to_string(),
            Some(Value::String(value)) => value.to_lowercase(),
            Some(_) => String::new(),
        };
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
    let forwards_raw = raw.get("forwards").or_else(|| raw.get("forwarding"));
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
    let kind = raw
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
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
            let ratio = node
                .get("ratio")
                .and_then(js_number)
                .filter(|value| value.is_finite())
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
    let trimmed = path.trim_end_matches(['/', '\\']);
    if let Some(index) = trimmed.rfind(['/', '\\']) {
        trimmed[index + 1..].to_string()
    } else {
        trimmed.to_string()
    }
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
    let updated_at = input
        .and_then(|object| object.get("updatedAt"))
        .and_then(js_number)
        .filter(|value| value.is_finite())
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

fn workspaces_store(state: &AppState, strict: bool) -> StoreResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("workspaces.json"),
        json!({"workspaces": {}}),
    );
    spec.version = Some(2);
    spec.quarantine = !strict;
    spec.max_bytes = 8 * 1024 * 1024;
    spec.migrations.insert(
        1,
        Arc::new(|data| {
            Ok(json!({"workspaces": data.get("workspaces").cloned().unwrap_or(Value::Null)}))
        }),
    );
    spec.validate = Some(Arc::new(|data| {
        let object = data
            .as_object()
            .ok_or_else(|| store_error(500, "STORE_CORRUPT", "工程工作区文件结构不合法"))?;
        let raw = object
            .get("workspaces")
            .and_then(Value::as_object)
            .ok_or_else(|| store_error(500, "STORE_CORRUPT", "工程工作区文件结构不合法"))?;
        let mut workspaces = Map::new();
        for (key, item) in raw {
            let path = item
                .get("path")
                .and_then(Value::as_str)
                .map(|value| clean_string(Some(&json!(value)), 1024))
                .unwrap_or_default();
            let clean = sanitize_workspace(&path, item, chrono::Utc::now().timestamp_millis());
            if clean["key"].as_str() == Some(key.as_str()) {
                workspaces.insert(key.clone(), clean);
            }
        }
        Ok(json!({"workspaces": workspaces}))
    }));
    JsonStore::new(spec)
}

fn read_workspaces(state: &AppState, strict: bool) -> ApiResult<Map<String, Value>> {
    let store = workspaces_store(state, strict)?;
    match store.read() {
        Ok(value) => Ok(value["workspaces"].as_object().cloned().unwrap_or_default()),
        Err(_) if !strict => Ok(Map::new()),
        Err(failure) if failure.code == "STORE_CORRUPT" || failure.code == "STORE_TOO_LARGE" => {
            Err(error(
                500,
                "WORKSPACES_CORRUPT",
                format!(
                    "工程工作区文件已损坏，请修复或移走后重试：{}",
                    state.config.home.join("workspaces.json").display()
                ),
            ))
        }
        Err(failure) => Err(error(
            503,
            "WORKSPACES_UNREADABLE",
            format!("无法读取工程工作区文件，已停止写入以免覆盖：{failure}"),
        )),
    }
}

fn map_write_error(state: &AppState, failure: StoreError) -> ApiError {
    if matches!(failure.code, "WORKSPACES_CORRUPT" | "WORKSPACES_UNREADABLE") {
        return ApiError::from(failure);
    }
    if failure.code == "STORE_CORRUPT" || failure.code == "STORE_TOO_LARGE" {
        return error(
            500,
            "WORKSPACES_CORRUPT",
            format!(
                "工程工作区文件已损坏，请修复或移走后重试：{}",
                state.config.home.join("workspaces.json").display()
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
        return Some(read_workspaces(state, false).map(|workspaces| {
            let list: Vec<Value> = workspaces.values().cloned().collect();
            ok(json!({"workspaces": list}))
        }));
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
                read_workspaces(state, false).map(|workspaces| {
                    ok(json!({"workspace": workspaces.get(&key).cloned().unwrap_or(Value::Null)}))
                })
            }
        }
        "PUT" | "POST" => save_workspace(state, query, body).await,
        "DELETE" => delete_workspace(state, query),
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
    let workspace = sanitize_workspace(&project, body, now);
    let home = state.clone();
    let workspace_for_store = workspace.clone();
    let result = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let store =
            workspaces_store(&home, true).map_err(|failure| map_write_error(&home, failure))?;
        store
            .update(|current| {
                let mut object = current["workspaces"]
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                object.insert(
                    workspace_for_store["key"].as_str().unwrap_or("").into(),
                    workspace_for_store.clone(),
                );
                let mut entries: Vec<(String, Value)> = object.into_iter().collect();
                entries.sort_by(|left, right| {
                    let left_at = left.1["updatedAt"].as_f64().unwrap_or(0.0);
                    let right_at = right.1["updatedAt"].as_f64().unwrap_or(0.0);
                    right_at
                        .partial_cmp(&left_at)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                entries.truncate(MAX_WORKSPACES);
                let mut workspaces = Map::new();
                for (key, value) in entries {
                    workspaces.insert(key, value);
                }
                Ok(json!({"workspaces": workspaces}))
            })
            .map(|_| workspace)
            .map_err(|failure| map_write_error(&home, failure))
    })
    .await??;
    Ok(ok(json!({"workspace": result})))
}

fn delete_workspace(state: &AppState, query: &Query) -> ApiResult<Output> {
    let project = query.get("path").cloned().unwrap_or_default();
    let key = workspace_key(&project);
    if key.is_empty() {
        return Err(error(400, "INVALID_PROJECT_PATH", "工程路径不能为空"));
    }
    let store = workspaces_store(state, true).map_err(|failure| map_write_error(state, failure))?;
    let deleted = store
        .update(|current| {
            let mut object = current["workspaces"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            if !object.contains_key(&key) {
                return Err(store_error(404, "WORKSPACE_NOT_FOUND", "工程工作区不存在"));
            }
            object.remove(&key);
            Ok(json!({"workspaces": object}))
        })
        .map_err(|failure| map_write_error(state, failure))?;
    let _ = deleted;
    Ok(ok(json!({"deleted": key})))
}
