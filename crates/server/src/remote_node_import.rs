//! Import saved remote workspaces from an external nodes.json catalog and
//! the local SSH config.
//!
//! Legacy reference: `src/remote-node-import.js`.
use crate::routes::{Output, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};

const MAX_CONFIG_BYTES: u64 = 2 * 1024 * 1024;

static ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z").expect("node id pattern"));
static ROLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,39}\z").expect("node role pattern"));
static SSH_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([A-Za-z0-9_]+)(?:\s*=\s*|\s+)(.*)\z").expect("ssh config line pattern")
});

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn js_string_or_empty(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    if !truthy(Some(value)) {
        return String::new();
    }
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                Value::String(text) => text.clone(),
                Value::Bool(flag) => flag.to_string(),
                Value::Number(number) => number.to_string(),
                _ => "[object Object]".into(),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Null => String::new(),
    }
}

fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => {
            if items.is_empty() {
                0.0
            } else if items.len() == 1 {
                js_number(items.first())
            } else {
                f64::NAN
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                output.pop();
            }
            other => output.push(other.as_os_str()),
        }
    }
    output
}

fn resolve_path(base: &Path, value: &Path) -> PathBuf {
    if value.is_absolute() {
        normalize_path(value)
    } else {
        normalize_path(&base.join(value))
    }
}

fn join_under(home_dir: &Path, rest: &str) -> PathBuf {
    let mut output = home_dir.to_path_buf();
    for segment in rest.split(['/', '\\']) {
        if !segment.is_empty() {
            output.push(segment);
        }
    }
    normalize_path(&output)
}

fn expand_home(value: &str, home_dir: &Path) -> PathBuf {
    let text = value.trim();
    if text.is_empty() {
        return PathBuf::new();
    }
    if text == "~" {
        return home_dir.to_path_buf();
    }
    if let Some(rest) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
        return join_under(home_dir, rest);
    }
    PathBuf::from(text)
}

fn is_absolute_identity(text: &str) -> bool {
    if text.starts_with('/') || text.starts_with(r"\\") {
        return true;
    }
    let bytes = text.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn read_text_file(file_path: &Path, label: &str) -> ApiResult<String> {
    let metadata = fs::metadata(file_path).map_err(|_| {
        error(
            400,
            "INVALID_ARGUMENTS",
            format!("{label}不存在：{}", file_path.display()),
        )
    })?;
    if !metadata.is_file() {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("{label}不是文件：{}", file_path.display()),
        ));
    }
    if metadata.len() > MAX_CONFIG_BYTES {
        return Err(error(
            413,
            "INVALID_ARGUMENTS",
            format!("{label}超过 {MAX_CONFIG_BYTES} 字节上限"),
        ));
    }
    let bytes = fs::read(file_path).map_err(|failure| {
        error(
            400,
            "INVALID_ARGUMENTS",
            format!("无法读取{label}：{failure}"),
        )
    })?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[derive(Clone, Default, Debug)]
struct SshOptions {
    host_name: Option<String>,
    user: Option<String>,
    port: Option<String>,
    identity_file: Option<String>,
    proxy_jump: Option<String>,
    proxy_command: Option<String>,
}

#[derive(Clone, Debug)]
struct SshHost {
    host_name: String,
    user: String,
    port: Option<i64>,
    identity_file: String,
    proxy_jump: String,
    proxy_command: String,
}

fn clean_config_value(value: &str) -> String {
    let trimmed = value.trim();
    let mut text = trimmed;
    if let Some(rest) = text.strip_prefix('"') {
        text = rest;
    }
    if let Some(rest) = text.strip_suffix('"') {
        text = rest;
    }
    text.to_string()
}

fn parse_port(text: Option<&str>) -> Option<i64> {
    let text = text?;
    let trimmed = text.trim();
    let value = if trimmed.is_empty() {
        0.0
    } else {
        trimmed.parse::<f64>().unwrap_or(f64::NAN)
    };
    if value.is_finite() && value.fract() == 0.0 && (1.0..=65535.0).contains(&value) {
        Some(value as i64)
    } else {
        None
    }
}

/// Parse the subset of SSH config needed to resolve exact Host aliases.
fn parse_ssh_config(text: &str, home_dir: &Path) -> HashMap<String, SshHost> {
    struct Block {
        aliases: Vec<String>,
        options: SshOptions,
    }
    let mut hosts: HashMap<String, SshOptions> = HashMap::new();
    let mut current: Option<Block> = None;
    let finish_block = |block: &mut Option<Block>, hosts: &mut HashMap<String, SshOptions>| {
        if let Some(block) = block.take() {
            for alias in block.aliases {
                hosts.insert(alias.to_lowercase(), block.options.clone());
            }
        }
    };
    for raw_line in text.split('\n') {
        let raw_line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let without_comment = raw_line.split('#').next().unwrap_or("");
        let line = without_comment.trim();
        if line.is_empty() {
            continue;
        }
        let Some(captures) = SSH_LINE_RE.captures(line) else {
            continue;
        };
        let key = captures
            .get(1)
            .map(|value| value.as_str())
            .unwrap_or("")
            .to_lowercase();
        let value = clean_config_value(captures.get(2).map(|value| value.as_str()).unwrap_or(""));
        if key == "host" {
            finish_block(&mut current, &mut hosts);
            let aliases = value
                .split_whitespace()
                .filter(|item| !item.is_empty() && !item.contains(['*', '?', '!']))
                .map(str::to_string)
                .collect();
            current = Some(Block {
                aliases,
                options: SshOptions::default(),
            });
            continue;
        }
        let Some(block) = current.as_mut() else {
            continue;
        };
        match key.as_str() {
            "hostname" => block.options.host_name = Some(value),
            "user" => block.options.user = Some(value),
            "port" => block.options.port = Some(value),
            "identityfile" => {
                let needs_value = block
                    .options
                    .identity_file
                    .as_deref()
                    .map(str::is_empty)
                    .unwrap_or(true);
                if needs_value {
                    block.options.identity_file = Some(value);
                }
            }
            "proxyjump" => block.options.proxy_jump = Some(value),
            "proxycommand" => block.options.proxy_command = Some(value),
            _ => {}
        }
    }
    finish_block(&mut current, &mut hosts);
    let mut resolved = HashMap::new();
    for (alias_key, options) in hosts {
        let identity_raw = expand_home(options.identity_file.as_deref().unwrap_or(""), home_dir);
        let identity_text = identity_raw.to_string_lossy().to_string();
        let identity_file = if identity_text.is_empty() {
            String::new()
        } else if is_absolute_identity(&identity_text) {
            identity_raw.to_string_lossy().to_string()
        } else {
            resolve_path(home_dir, &identity_raw)
                .to_string_lossy()
                .to_string()
        };
        let host = SshHost {
            host_name: options.host_name.unwrap_or_default(),
            user: options.user.unwrap_or_default(),
            port: parse_port(options.port.as_deref()),
            identity_file,
            proxy_jump: options.proxy_jump.unwrap_or_default(),
            proxy_command: options.proxy_command.unwrap_or_default(),
        };
        resolved.insert(alias_key, host);
    }
    resolved
}

#[derive(Clone, Debug)]
struct Node {
    id: String,
    ssh_alias: String,
    role: String,
    max_concurrent: i64,
}

fn parse_nodes_catalog(text: &str) -> ApiResult<Vec<Node>> {
    let parsed: Value = serde_json::from_str(text).map_err(|failure| {
        error(
            400,
            "INVALID_ARGUMENTS",
            format!("nodes.json 不是有效 JSON：{failure}"),
        )
    })?;
    let Some(object) = parsed.as_object() else {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "nodes.json 缺少 nodes 数组",
        ));
    };
    let Some(raw_nodes) = object.get("nodes").and_then(Value::as_array) else {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "nodes.json 缺少 nodes 数组",
        ));
    };
    let mut nodes = Vec::new();
    for raw in raw_nodes {
        let Some(raw) = raw.as_object() else {
            continue;
        };
        let id = js_string_or_empty(raw.get("id")).trim().to_string();
        let ssh_alias_source = if truthy(raw.get("sshAlias")) {
            raw.get("sshAlias")
        } else {
            raw.get("ssh_alias")
        };
        let ssh_alias = js_string_or_empty(ssh_alias_source).trim().to_string();
        let role = js_string_or_empty(raw.get("role")).trim().to_string();
        if !ID_RE.is_match(&id) || !ID_RE.is_match(&ssh_alias) {
            continue;
        }
        if !role.is_empty() && !ROLE_RE.is_match(&role) {
            continue;
        }
        let parsed_limit = js_number(raw.get("maxConcurrent"));
        let max_concurrent = if parsed_limit.is_finite()
            && parsed_limit.fract() == 0.0
            && (1.0..=16.0).contains(&parsed_limit)
        {
            parsed_limit as i64
        } else {
            1
        };
        nodes.push(Node {
            id,
            ssh_alias,
            role,
            max_concurrent,
        });
    }
    Ok(nodes)
}

fn same_target(workspace: &Value, remote: &Value) -> bool {
    let Some(current) = workspace.get("remote") else {
        return false;
    };
    if current.get("kind").and_then(Value::as_str) != Some("ssh")
        || remote.get("kind").and_then(Value::as_str) != Some("ssh")
    {
        return false;
    }
    let current_host = current.get("host").and_then(Value::as_str);
    let remote_host = remote.get("host").and_then(Value::as_str);
    let current_user = current.get("user").and_then(Value::as_str).unwrap_or("");
    let remote_user = remote.get("user").and_then(Value::as_str).unwrap_or("");
    let port_or_default = |value: Option<&Value>| -> f64 {
        if truthy(value) {
            js_number(value)
        } else {
            22.0
        }
    };
    current_host == remote_host
        && current_user == remote_user
        && port_or_default(current.get("port")) == port_or_default(remote.get("port"))
}

fn find_existing_workspace<'a>(
    workspaces: &'a [Value],
    node: &Node,
    remote: &Value,
) -> Option<&'a Value> {
    let prefixes = [
        format!("{} ·", node.id),
        format!("{} ", node.id),
        format!("{} ·", node.ssh_alias),
        format!("{} ", node.ssh_alias),
    ];
    let by_name = workspaces.iter().find(|workspace| {
        let Some(name) = workspace.get("name").and_then(Value::as_str) else {
            return false;
        };
        name == node.id
            || name == node.ssh_alias
            || prefixes.iter().any(|prefix| name.starts_with(prefix))
    });
    if by_name.is_some() {
        return by_name;
    }
    workspaces
        .iter()
        .find(|workspace| same_target(workspace, remote))
}

fn default_remote_cwd(user: &str) -> String {
    if user.is_empty() {
        String::new()
    } else if user == "root" {
        "/root".into()
    } else {
        format!("/home/{user}")
    }
}

fn expected_revision_matches(value: &Value, revision: i64) -> bool {
    if let Some(number) = value.as_i64() {
        return number == revision;
    }
    if let Some(number) = value.as_f64() {
        return number.fract() == 0.0 && number == revision as f64;
    }
    false
}

fn remote_import_input(node: &Node, resolved: &SshHost, existing: Option<&Value>) -> Value {
    let existing_remote = existing.and_then(|workspace| workspace.get("remote"));
    let existing_cwd = existing_remote
        .and_then(|remote| remote.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let existing_identity = existing_remote
        .and_then(|remote| remote.get("identityFile"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let existing_forwards = existing_remote
        .and_then(|remote| remote.get("forwards"))
        .and_then(Value::as_array)
        .cloned();
    let identity_file = if !resolved.identity_file.is_empty() {
        resolved.identity_file.clone()
    } else {
        existing_identity.to_string()
    };
    let cwd = if !existing_cwd.is_empty() {
        existing_cwd.to_string()
    } else {
        default_remote_cwd(&resolved.user)
    };
    let mut remote = Map::new();
    remote.insert("kind".into(), json!("ssh"));
    remote.insert("host".into(), json!(resolved.host_name));
    if !resolved.user.is_empty() {
        remote.insert("user".into(), json!(resolved.user));
    }
    if let Some(port) = resolved.port {
        remote.insert("port".into(), json!(port));
    }
    remote.insert("identityFile".into(), json!(identity_file));
    remote.insert("cwd".into(), json!(cwd));
    if let Some(forwards) = existing_forwards
        && !forwards.is_empty()
    {
        remote.insert("forwards".into(), Value::Array(forwards));
    }
    let name = existing
        .and_then(|workspace| workspace.get("name"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let role = if node.role.is_empty() {
                "ssh"
            } else {
                &node.role
            };
            format!("{} · {role}", node.id)
        });
    let mut input = Map::new();
    if let Some(id) = existing.and_then(|workspace| workspace.get("id")) {
        input.insert("id".into(), id.clone());
    }
    input.insert("name".into(), json!(name));
    if !node.role.is_empty() {
        input.insert("role".into(), json!(node.role));
    }
    input.insert("maxConcurrent".into(), json!(node.max_concurrent));
    input.insert("remote".into(), Value::Object(remote));
    Value::Object(input)
}

struct ImportOptions<'a> {
    file_path: &'a str,
    ssh_config_path: &'a str,
    preview: bool,
    expected_revision: Option<&'a Value>,
    expected_source: Option<&'a Value>,
}

fn import_remote_nodes(
    state: &AppState,
    options: &ImportOptions<'_>,
    home_dir: &Path,
) -> ApiResult<Value> {
    if state.config.home.as_os_str().is_empty() {
        return Err(error(
            503,
            "INVALID_ARGUMENTS",
            "未配置数据目录，无法导入远程节点",
        ));
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let catalog_expanded = expand_home(options.file_path, home_dir);
    let catalog_path = resolve_path(&cwd, &catalog_expanded);
    let ssh_path = if options.ssh_config_path.is_empty() {
        home_dir.join(".ssh").join("config")
    } else {
        resolve_path(&cwd, &expand_home(options.ssh_config_path, home_dir))
    };
    let catalog = read_text_file(&catalog_path, "nodes.json")?;
    let ssh = read_text_file(&ssh_path, "SSH 配置")?;
    let source = sha256_hex(
        serde_json::to_string(&json!([catalog, ssh]))
            .unwrap_or_default()
            .as_bytes(),
    );
    if let Some(expected) = options.expected_source
        && expected.as_str() != Some(source.as_str())
    {
        return Err(error(409, "IMPORT_CHANGED", "导入文件已更改，请重新预览"));
    }
    let nodes = parse_nodes_catalog(&catalog)?;
    let ssh_hosts = parse_ssh_config(&ssh, home_dir);
    let mut snapshot = crate::remote_workspaces::read_workspace_data(state)?;
    let base_revision = snapshot
        .get("revision")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if let Some(expected) = options.expected_revision
        && !expected_revision_matches(expected, base_revision)
    {
        return Err(error(
            409,
            "WORKSPACE_CHANGED",
            "节点配置已更改，请重新预览",
        ));
    }
    let now = chrono::Utc::now().timestamp_millis();
    let mut imported = 0u64;
    let mut updated = 0u64;
    let mut unchanged = 0u64;
    let mut skipped: Vec<Value> = Vec::new();
    for node in &nodes {
        let Some(resolved) = ssh_hosts.get(&node.ssh_alias.to_lowercase()) else {
            skipped.push(json!({
                "id": node.id,
                "sshAlias": node.ssh_alias,
                "reason": "SSH 配置中未找到该 Host 别名",
            }));
            continue;
        };
        if resolved.host_name.is_empty() {
            skipped.push(json!({
                "id": node.id,
                "sshAlias": node.ssh_alias,
                "reason": "SSH 配置缺少 HostName",
            }));
            continue;
        }
        if !resolved.proxy_jump.is_empty() || !resolved.proxy_command.is_empty() {
            skipped.push(json!({
                "id": node.id,
                "sshAlias": node.ssh_alias,
                "reason": "SSH 配置使用了 ProxyJump / ProxyCommand，AgentSplit 远程目标暂不支持",
            }));
            continue;
        }
        let target = json!({
            "kind": "ssh",
            "host": resolved.host_name,
            "user": resolved.user,
            "port": resolved.port,
        });
        let existing = {
            let workspaces = snapshot
                .get("workspaces")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            find_existing_workspace(workspaces, node, &target).cloned()
        };
        let input = remote_import_input(node, resolved, existing.as_ref());
        let remote = input.get("remote").cloned().unwrap_or(Value::Null);
        if let Some(existing) = existing.as_ref() {
            let same_role = existing.get("role").and_then(Value::as_str).unwrap_or("") == node.role;
            let same_max = existing
                .get("maxConcurrent")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                == node.max_concurrent as u64;
            let existing_remote = existing.get("remote");
            let same_remote = same_target(existing, &target)
                && existing_remote
                    .and_then(|value| value.get("cwd"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    == remote.get("cwd").and_then(Value::as_str).unwrap_or("")
                && existing_remote
                    .and_then(|value| value.get("identityFile"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    == remote
                        .get("identityFile")
                        .and_then(Value::as_str)
                        .unwrap_or("");
            if same_role && same_max && same_remote {
                unchanged += 1;
                continue;
            }
            crate::remote_workspaces::apply_workspace_input(&mut snapshot, &input, now)?;
            updated += 1;
        } else {
            crate::remote_workspaces::apply_workspace_input(&mut snapshot, &input, now)?;
            imported += 1;
        }
    }
    let revision_after = snapshot
        .get("revision")
        .and_then(Value::as_i64)
        .unwrap_or(base_revision);
    if !options.preview && revision_after != base_revision {
        crate::remote_workspaces::publish_workspace_snapshot(
            state,
            base_revision,
            snapshot.clone(),
        )?;
    }
    let workspaces = snapshot.get("workspaces").cloned().unwrap_or(json!([]));
    Ok(json!({
        "imported": imported,
        "updated": updated,
        "unchanged": unchanged,
        "skipped": skipped,
        "revision": base_revision,
        "workspaces": crate::remote_workspaces::decorate_workspaces(&workspaces),
        "ok": true,
        "preview": options.preview,
        "source": source,
        "filePath": catalog_path.to_string_lossy(),
        "sshConfigPath": ssh_path.to_string_lossy(),
    }))
}

pub(crate) fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-import" {
        return None;
    }
    if *method != Method::POST {
        return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
    }
    if state.config.home.as_os_str().is_empty() {
        return Some(Err(error(
            503,
            "INVALID_ARGUMENTS",
            "未配置数据目录，无法读取远程工作区",
        )));
    }
    let Some(file_path) = body
        .get("filePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Some(Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少 nodes.json 路径 filePath",
        )));
    };
    let options = ImportOptions {
        file_path,
        ssh_config_path: body
            .get("sshConfigPath")
            .and_then(Value::as_str)
            .unwrap_or(""),
        preview: body.get("preview") == Some(&Value::Bool(true)),
        expected_revision: body.get("expectedRevision"),
        expected_source: body.get("expectedSource"),
    };
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    Some(import_remote_nodes(state, &options, &home).map(ok))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use axum::Json;
    use std::fs;

    fn test_state(temp: &tempfile::TempDir) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let home = temp.path().join("config");
        fs::create_dir_all(&home).unwrap();
        let config = ServerConfig {
            cwd: project,
            home,
            ..ServerConfig::default()
        };
        AppState::new(config).unwrap()
    }

    fn write_nodes(path: &Path, role: &str, max_concurrent: Value) {
        fs::write(
            path,
            serde_json::to_vec(&json!({
                "schemaVersion": 1,
                "nodes": [
                    {"id": "box", "sshAlias": "box", "role": role, "maxConcurrent": max_concurrent},
                    {"id": "skip", "sshAlias": "absent", "role": "test", "maxConcurrent": 1}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
    }

    fn write_ssh(path: &Path, extra: &str) {
        fs::write(
            path,
            [
                "# comment",
                "Host box",
                "  HostName 203.0.113.20 # inline comment",
                "  User deploy",
                "  Port 2222",
                "  IdentityFile ~/.ssh/id_ed25519",
                extra,
            ]
            .join("\n"),
        )
        .unwrap();
    }

    #[test]
    fn parses_ssh_config_aliases_and_nodes_catalog() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let config = [
            "Host box db-box",
            "  HostName \"203.0.113.20\"",
            "  User deploy",
            "  Port 2222",
            "  IdentityFile ~/.ssh/id_ed25519",
            "Host wildcard*",
            "  HostName ignored.example",
            "Host jump",
            "  HostName jump.example",
            "  ProxyJump bastion",
            "Host cmd",
            "  HostName cmd.example",
            "  ProxyCommand nc %h %p",
            "Host noport",
            "  HostName noport.example",
            "  Port 99999",
            "",
        ]
        .join("\r\n");
        let hosts = parse_ssh_config(&config, home);
        let host = hosts.get("box").unwrap();
        assert_eq!(host.host_name, "203.0.113.20");
        assert_eq!(host.user, "deploy");
        assert_eq!(host.port, Some(2222));
        assert_eq!(
            host.identity_file,
            path_text(&home.join(".ssh").join("id_ed25519"))
        );
        assert_eq!(hosts.get("db-box").unwrap().host_name, "203.0.113.20");
        assert_eq!(hosts.get("db-box").unwrap().user, "deploy");
        assert!(!hosts.contains_key("wildcard*"));
        assert_eq!(hosts.get("jump").unwrap().proxy_jump, "bastion");
        assert_eq!(hosts.get("cmd").unwrap().proxy_command, "nc %h %p");
        assert_eq!(hosts.get("noport").unwrap().port, None);

        let catalog = json!({
            "nodes": [
                {"id": "box", "sshAlias": "box", "role": "build", "maxConcurrent": "2"},
                {"id": "alias2", "ssh_alias": "box", "role": "", "maxConcurrent": 17},
                {"id": "bad id", "sshAlias": "box"},
                {"id": "badrole", "sshAlias": "box", "role": "bad role"},
                {"id": "nonobject"}
            ]
        });
        let nodes = parse_nodes_catalog(&catalog.to_string()).unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].id, "box");
        assert_eq!(nodes[0].max_concurrent, 2);
        assert_eq!(nodes[1].id, "alias2");
        assert_eq!(nodes[1].ssh_alias, "box");
        assert_eq!(nodes[1].max_concurrent, 1);
        assert!(
            parse_nodes_catalog("not json")
                .unwrap_err()
                .body
                .error
                .starts_with("nodes.json 不是有效 JSON：")
        );
        assert_eq!(
            parse_nodes_catalog("{}").unwrap_err().body.error,
            "nodes.json 缺少 nodes 数组"
        );
    }

    fn path_text(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    #[test]
    fn imports_previews_updates_and_skips_workspaces() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let home = temp.path();
        let nodes_file = temp.path().join("nodes.json");
        let ssh_file = temp.path().join("ssh_config");
        write_nodes(&nodes_file, "build", json!(2));
        write_ssh(&ssh_file, "");

        let options = ImportOptions {
            file_path: nodes_file.to_str().unwrap(),
            ssh_config_path: ssh_file.to_str().unwrap(),
            preview: true,
            expected_revision: None,
            expected_source: None,
        };
        let preview = import_remote_nodes(&state, &options, home).unwrap();
        assert_eq!(preview["imported"], 1);
        assert_eq!(preview["updated"], 0);
        assert_eq!(preview["unchanged"], 0);
        assert_eq!(preview["skipped"].as_array().unwrap().len(), 1);
        assert_eq!(
            preview["skipped"][0]["reason"],
            "SSH 配置中未找到该 Host 别名"
        );
        assert_eq!(preview["ok"], true);
        assert_eq!(preview["preview"], true);
        assert_eq!(preview["revision"], 0);
        let workspace = preview["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == "box · build")
            .unwrap();
        assert_eq!(workspace["role"], "build");
        assert_eq!(workspace["maxConcurrent"], 2);
        assert_eq!(workspace["remote"]["host"], "203.0.113.20");
        assert_eq!(workspace["remote"]["port"], 2222);
        assert_eq!(workspace["remote"]["cwd"], "/home/deploy");
        assert_eq!(
            workspace["remote"]["identityFile"],
            path_text(&home.join(".ssh").join("id_ed25519"))
        );
        assert!(workspace["runtime"].is_object() && workspace["health"].is_object());
        let workspace_file = state.config.home.join("remote-workspaces.json");
        assert!(!workspace_file.exists());

        let first = import_remote_nodes(
            &state,
            &ImportOptions {
                preview: false,
                ..options
            },
            home,
        )
        .unwrap();
        assert_eq!(first["imported"], 1);
        assert!(workspace_file.exists());
        let stored: Value = serde_json::from_slice(&fs::read(&workspace_file).unwrap()).unwrap();
        assert_eq!(stored["revision"], 1);
        assert_eq!(stored["workspaces"].as_array().unwrap().len(), 1);
        let stored_id = stored["workspaces"][0]["id"].clone();

        let second = import_remote_nodes(
            &state,
            &ImportOptions {
                preview: false,
                ..options
            },
            home,
        )
        .unwrap();
        assert_eq!(second["unchanged"], 1);
        assert_eq!(second["imported"], 0);
        assert_eq!(second["updated"], 0);
        assert_eq!(second["revision"], 1);

        fs::write(
            &nodes_file,
            serde_json::to_vec(&json!({
                "schemaVersion": 1,
                "nodes": [{"id": "box", "sshAlias": "box", "role": "review", "maxConcurrent": 1}]
            }))
            .unwrap(),
        )
        .unwrap();
        let third = import_remote_nodes(
            &state,
            &ImportOptions {
                preview: false,
                ..options
            },
            home,
        )
        .unwrap();
        assert_eq!(third["updated"], 1);
        assert_eq!(third["imported"], 0);
        let updated = third["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == stored_id)
            .unwrap();
        assert_eq!(updated["name"], "box · build");
        assert_eq!(updated["role"], "review");
        assert_eq!(updated["maxConcurrent"], 1);

        // A role-less catalog entry keeps the existing role.
        fs::write(
            &nodes_file,
            serde_json::to_vec(&json!({
                "schemaVersion": 1,
                "nodes": [{"id": "box", "sshAlias": "box", "maxConcurrent": 3}]
            }))
            .unwrap(),
        )
        .unwrap();
        let fourth = import_remote_nodes(
            &state,
            &ImportOptions {
                preview: false,
                ..options
            },
            home,
        )
        .unwrap();
        assert_eq!(fourth["updated"], 1);
        let updated = fourth["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == stored_id)
            .unwrap();
        assert_eq!(updated["role"], "review");
        assert_eq!(updated["maxConcurrent"], 3);
    }

    #[test]
    fn detects_stale_sources_revisions_and_skips_unsupported_proxy_hosts() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let home = temp.path();
        let nodes_file = temp.path().join("nodes.json");
        let ssh_file = temp.path().join("ssh_config");
        fs::write(
            &nodes_file,
            serde_json::to_vec(&json!({
                "nodes": [
                    {"id": "noalias", "sshAlias": "missing"},
                    {"id": "nohost", "sshAlias": "nohost"},
                    {"id": "proxy", "sshAlias": "proxy"},
                    {"id": "box", "sshAlias": "box", "role": "build", "maxConcurrent": 2}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        write_ssh(
            &ssh_file,
            "Host proxy\n  HostName proxy.example\n  ProxyJump bastion\nHost nohost\n  User deploy",
        );
        let options = ImportOptions {
            file_path: nodes_file.to_str().unwrap(),
            ssh_config_path: ssh_file.to_str().unwrap(),
            preview: true,
            expected_revision: None,
            expected_source: None,
        };
        let plan = import_remote_nodes(&state, &options, home).unwrap();
        assert_eq!(plan["skipped"].as_array().unwrap().len(), 3);
        assert_eq!(plan["imported"], 1);
        let source = plan["source"].as_str().unwrap().to_string();
        assert_eq!(plan["revision"], 0);

        let stale_source = import_remote_nodes(
            &state,
            &ImportOptions {
                expected_source: Some(&json!("deadbeef")),
                ..options
            },
            home,
        )
        .unwrap_err();
        assert_eq!(stale_source.status.as_u16(), 409);
        assert_eq!(stale_source.body.code.as_deref(), Some("IMPORT_CHANGED"));

        let matching = import_remote_nodes(
            &state,
            &ImportOptions {
                expected_source: Some(&json!(source)),
                ..options
            },
            home,
        )
        .unwrap();
        assert_eq!(matching["imported"], 1);
        let _ = import_remote_nodes(
            &state,
            &ImportOptions {
                preview: false,
                ..options
            },
            home,
        )
        .unwrap();
        let stale_revision = import_remote_nodes(
            &state,
            &ImportOptions {
                expected_revision: Some(&json!(0)),
                ..options
            },
            home,
        )
        .unwrap_err();
        assert_eq!(stale_revision.status.as_u16(), 409);
        assert_eq!(
            stale_revision.body.code.as_deref(),
            Some("WORKSPACE_CHANGED")
        );
        // The same expected revision also fails in preview mode.
        let preview_conflict = import_remote_nodes(
            &state,
            &ImportOptions {
                expected_revision: Some(&json!(0)),
                ..options
            },
            home,
        )
        .unwrap_err();
        assert_eq!(preview_conflict.status.as_u16(), 409);
    }

    #[test]
    fn validates_import_route_arguments_and_bodies() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let env_none = json!({});
        let response = handle(&state, &Method::POST, "/api/remote-import", &env_none)
            .unwrap()
            .map(|(_, Json(_))| ())
            .unwrap_err();
        assert_eq!(response.status.as_u16(), 400);
        assert_eq!(response.body.error, "缺少 nodes.json 路径 filePath");
        let method = handle(&state, &Method::GET, "/api/remote-import", &env_none)
            .unwrap()
            .map(|(_, Json(_))| ())
            .unwrap_err();
        assert_eq!(method.status.as_u16(), 405);
        assert!(handle(&state, &Method::POST, "/api/other", &env_none).is_none());

        let missing = handle(
            &state,
            &Method::POST,
            "/api/remote-import",
            &json!({"filePath": temp.path().join("missing.json").to_string_lossy()}),
        )
        .unwrap()
        .map(|(_, Json(_))| ())
        .unwrap_err();
        assert_eq!(missing.status.as_u16(), 400);
        assert!(missing.body.error.contains("nodes.json不存在："));
        let directory = handle(
            &state,
            &Method::POST,
            "/api/remote-import",
            &json!({"filePath": temp.path().to_string_lossy()}),
        )
        .unwrap()
        .map(|(_, Json(_))| ())
        .unwrap_err();
        assert!(directory.body.error.starts_with("nodes.json不是文件："));
        let oversized = temp.path().join("large.json");
        let file = fs::File::create(&oversized).unwrap();
        file.set_len(MAX_CONFIG_BYTES + 1).unwrap();
        drop(file);
        let too_large = handle(
            &state,
            &Method::POST,
            "/api/remote-import",
            &json!({"filePath": oversized.to_string_lossy()}),
        )
        .unwrap()
        .map(|(_, Json(_))| ())
        .unwrap_err();
        assert_eq!(too_large.status.as_u16(), 413);
        assert!(too_large.body.error.contains("字节上限"));
    }
}
