//! Remote file listing, reading, writing and search over SSH workspaces.
//!
//! Legacy reference: `src/features/remote-files.js`.
use crate::remote_ssh::{
    MAX_REMOTE_OUTPUT_BYTES, RemoteOutcome, RemoteRunner, run_remote_with, shell_quote,
};
use crate::routes::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
};
use tokio::sync::OwnedMutexGuard;

const MAX_READ_BYTES: usize = 512 * 1024;
const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
const REMOTE_EXIT_ROOT: i32 = 10;
const REMOTE_EXIT_TARGET: i32 = 11;
const REMOTE_EXIT_OUTSIDE: i32 = 12;
const REMOTE_EXIT_TYPE: i32 = 13;
const REMOTE_EXIT_MKDIR: i32 = 14;
const REMOTE_EXIT_WRITE: i32 = 15;
const REMOTE_EXIT_CONFLICT: i32 = 16;
const DEFAULT_TIMEOUT_MS: u64 = 20000;
const SEARCH_TIMEOUT_MS: u64 = 25000;

static REMOTE_CANON: &str = r#"ag_canon() {
  _p=$1
  if command -v realpath >/dev/null 2>&1; then
    _c=$(realpath -m -- "$_p" 2>/dev/null) && [ -n "$_c" ] && { printf '%s\n' "$_c"; return 0; }
    _c=$(realpath -- "$_p" 2>/dev/null) && [ -n "$_c" ] && { printf '%s\n' "$_c"; return 0; }
  fi
  if command -v readlink >/dev/null 2>&1; then
    _c=$(readlink -f -- "$_p" 2>/dev/null) && [ -n "$_c" ] && { printf '%s\n' "$_c"; return 0; }
  fi
  _rest=
  _hops=0
  while :; do
    if [ -e "$_p" ] || [ -L "$_p" ]; then
      _c=$(cd -- "$_p" 2>/dev/null && pwd -P)
      if [ -n "$_c" ]; then printf '%s%s\n' "$_c" "$_rest"; return 0; fi
      _hops=$((_hops + 1))
      [ "$_hops" -le 32 ] || return 1
      _d=${_p%/*}
      [ -n "$_d" ] || _d=/
      if [ -L "$_p" ]; then
        _t=$(readlink -- "$_p" 2>/dev/null) || return 1
        case "$_t" in
          /*) _p=$_t ;;
          *) _p=$_d/$_t ;;
        esac
        continue
      fi
      _b=${_p##*/}
      _c=$(ag_canon "$_d") || return 1
      [ "$_c" = / ] && _c=
      printf '%s/%s%s\n' "$_c" "$_b" "$_rest"
      return 0
    fi
    _b=${_p##*/}
    _p=${_p%/*}
    [ -n "$_p" ] || _p=/
    [ "$_b" = "$_p" ] && return 1
    _rest="/$_b$_rest"
  done
}
ag_inside() {
  [ "$2" = "$1" ] && return 0
  if [ "$1" = / ]; then case "$2" in /*) return 0 ;; *) return 1 ;; esac; fi
  case "$2" in "$1"/*) return 0 ;; esac
  return 1
}"#;

static SEARCH_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*?):(\d+):(.*)\z").expect("search line pattern"));
static SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}\z").expect("sha256 pattern"));
static REMOTE_WRITE_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn has_control(text: &str) -> bool {
    text.chars()
        .any(|ch| matches!(ch as u32, 0x00..=0x1f | 0x7f))
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn truncate_utf16(text: &str, max: usize) -> String {
    if utf16_len(text) <= max {
        return text.to_string();
    }
    let mut used = 0;
    let mut output = String::new();
    for ch in text.chars() {
        let units = ch.len_utf16();
        if used + units > max {
            break;
        }
        used += units;
        output.push(ch);
    }
    output
}

fn posix_normalize(text: &str) -> String {
    let trailing_slash = text.len() > 1 && text.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in text.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            value => parts.push(value),
        }
    }
    let mut output = String::from("/");
    output.push_str(&parts.join("/"));
    if trailing_slash && !output.ends_with('/') {
        output.push('/');
    }
    output
}

fn posix_relative(root: &str, target: &str) -> String {
    let root_parts: Vec<&str> = root.split('/').filter(|part| !part.is_empty()).collect();
    let target_parts: Vec<&str> = target.split('/').filter(|part| !part.is_empty()).collect();
    let mut common = 0;
    while common < root_parts.len()
        && common < target_parts.len()
        && root_parts[common] == target_parts[common]
    {
        common += 1;
    }
    let ups = root_parts.len() - common;
    let mut output = "../".repeat(ups);
    output.push_str(&target_parts[common..].join("/"));
    if output.ends_with('/') {
        output.pop();
    }
    output
}

fn posix_join(base: &str, name: &str) -> String {
    if base == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", base.trim_end_matches('/'), name)
    }
}

fn clean_remote_path(value: &str, required: bool, base: &str) -> ApiResult<String> {
    let mut text = value.trim().to_string();
    if text.is_empty() {
        if required {
            return Err(error(400, "INVALID_ARGUMENTS", "缺少远端路径参数"));
        }
        text = if base.is_empty() {
            "/".to_string()
        } else {
            base.to_string()
        };
    }
    if utf16_len(&text) > 4096 || has_control(&text) {
        return Err(error(400, "INVALID_ARGUMENTS", "远端路径包含非法字符"));
    }
    if !text.starts_with('/') {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "远端路径必须是绝对路径（以 / 开头）",
        ));
    }
    Ok(posix_normalize(&text))
}

fn workspace_path(
    value: &str,
    root: &str,
    required: bool,
    allow_root: bool,
    label: &str,
) -> ApiResult<String> {
    let target = clean_remote_path(value, required, root)?;
    let relative = posix_relative(root, &target);
    if relative == ".." || relative.starts_with("../") || relative.starts_with('/') {
        return Err(error(
            403,
            "REMOTE_PATH_OUTSIDE_WORKSPACE",
            format!("{label}必须位于工作区根目录内：{root}"),
        ));
    }
    if relative.is_empty() && !allow_root {
        return Err(error(
            400,
            "REMOTE_PATH_INVALID",
            format!("{label}不能是工作区根目录"),
        ));
    }
    Ok(target)
}

fn contained_script(root: &str, target: &str, allow_root: bool, body: &[String]) -> String {
    let mut lines: Vec<String> = vec![
        REMOTE_CANON.to_string(),
        format!("AG_R={}", shell_quote(root)),
        format!("AG_T={}", shell_quote(target)),
        format!("AG_R=$(ag_canon \"$AG_R\") || exit {REMOTE_EXIT_ROOT}"),
        format!("AG_T=$(ag_canon \"$AG_T\") || exit {REMOTE_EXIT_TARGET}"),
        format!("[ -d \"$AG_R\" ] || exit {REMOTE_EXIT_ROOT}"),
    ];
    if !allow_root {
        lines.push(format!(
            "[ \"$AG_T\" = \"$AG_R\" ] && exit {REMOTE_EXIT_TYPE}"
        ));
    }
    lines.push(format!(
        "ag_inside \"$AG_R\" \"$AG_T\" || exit {REMOTE_EXIT_OUTSIDE}"
    ));
    lines.extend(body.iter().cloned());
    lines.join("\n")
}

fn find_script(root: &str, base: &str, predicate: &str) -> String {
    contained_script(
        root,
        base,
        true,
        &[
            format!("[ -e \"$AG_T\" ] || exit {REMOTE_EXIT_TARGET}"),
            format!("[ -d \"$AG_T\" ] || exit {REMOTE_EXIT_TYPE}"),
            format!("cd -- \"$AG_T\" || exit {REMOTE_EXIT_TYPE}"),
            format!("find . -maxdepth 1 -mindepth 1 {predicate} -print0"),
        ],
    )
}

fn parse_entries(stdout: &str) -> Vec<String> {
    stdout
        .split('\0')
        .filter(|entry| !entry.is_empty())
        .map(|entry| entry.strip_prefix("./").unwrap_or(entry).to_string())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn remote_path_error(result: &RemoteOutcome, label: &str) -> ApiError {
    match result.code {
        Some(REMOTE_EXIT_ROOT) => error(
            502,
            "REMOTE_WORKSPACE_ROOT_UNAVAILABLE",
            format!("{label}失败：远端工作区根目录不可用"),
        ),
        Some(REMOTE_EXIT_TARGET) => error(
            404,
            "REMOTE_PATH_NOT_FOUND",
            format!("{label}失败：远端路径不存在"),
        ),
        Some(REMOTE_EXIT_OUTSIDE) => error(
            403,
            "REMOTE_PATH_OUTSIDE_WORKSPACE",
            format!("{label}失败：远端路径超出工作区根目录"),
        ),
        Some(REMOTE_EXIT_TYPE) => error(
            400,
            "REMOTE_PATH_INVALID",
            format!("{label}失败：远端路径类型不符合要求（需要目录或普通文件）"),
        ),
        Some(REMOTE_EXIT_CONFLICT) => error(
            409,
            "REMOTE_CONTENT_CONFLICT",
            format!("{label}失败：远端文件已变化或无法校验，请重新读取后再保存"),
        ),
        _ => remote_command_error(result, label),
    }
}

fn remote_command_error(result: &RemoteOutcome, label: &str) -> ApiError {
    if result.too_large {
        return error(
            413,
            "REMOTE_OUTPUT_TOO_LARGE",
            format!("{label}输出超过上限，结果已截断"),
        );
    }
    let raw_detail = if !result.stderr.is_empty() {
        result.stderr.as_str()
    } else {
        result.message.as_str()
    };
    let detail = truncate_utf16(raw_detail.trim(), 600);
    let detail = if detail.is_empty() {
        "SSH 未成功返回".to_string()
    } else {
        detail
    };
    error(
        502,
        "REMOTE_COMMAND_FAILED",
        format!("{label}失败：{detail}"),
    )
}

fn workspace_for(state: &AppState, id: &str) -> ApiResult<(Value, String)> {
    let workspace = crate::remote_workspaces::find_workspace(state, id).ok_or_else(|| {
        error(
            404,
            "REMOTE_WORKSPACE_NOT_FOUND",
            format!(
                "远程工作区不存在：{}",
                if id.is_empty() { "(空)" } else { id }
            ),
        )
    })?;
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    if remote.get("kind").and_then(Value::as_str) != Some("ssh") {
        return Err(error(
            400,
            "REMOTE_TYPE_UNSUPPORTED",
            "远程文件管理当前需要 SSH 工作区",
        ));
    }
    let cwd = remote
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if cwd.is_empty() {
        return Err(error(
            400,
            "REMOTE_WORKSPACE_ROOT_REQUIRED",
            "远程工作区缺少远端目录（remote.cwd），无法进行远端文件操作",
        ));
    }
    let root = clean_remote_path(cwd, true, "")?;
    Ok((workspace, root))
}

async fn list_files(
    state: &AppState,
    query: &Query,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let id = query.get("workspaceId").map(String::as_str).unwrap_or("");
    let (workspace, root) = workspace_for(state, id)?;
    let base = workspace_path(
        query.get("path").map(String::as_str).unwrap_or(""),
        &root,
        false,
        true,
        "远端目录",
    )?;
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let dirs = run_remote_with(
        runner,
        &remote,
        &find_script(&root, &base, "-type d"),
        env,
        None,
        DEFAULT_TIMEOUT_MS,
        MAX_REMOTE_OUTPUT_BYTES,
    )
    .await;
    if !dirs.ok {
        return Err(remote_path_error(&dirs, "列出远端目录"));
    }
    let files = run_remote_with(
        runner,
        &remote,
        &find_script(&root, &base, "! -type d"),
        env,
        None,
        DEFAULT_TIMEOUT_MS,
        MAX_REMOTE_OUTPUT_BYTES,
    )
    .await;
    if !files.ok {
        return Err(remote_path_error(&files, "列出远端文件"));
    }
    let dir_names = parse_entries(&dirs.stdout);
    let file_names = parse_entries(&files.stdout);
    let mut entries = Vec::new();
    for name in dir_names.iter().take(500) {
        entries.push(json!({
            "name": name,
            "type": "directory",
            "path": posix_join(&base, name),
        }));
    }
    for name in file_names.iter().take(1000) {
        entries.push(json!({
            "name": name,
            "type": "file",
            "path": posix_join(&base, name),
        }));
    }
    Ok(json!({
        "ok": true,
        "workspaceId": workspace["id"],
        "path": base,
        "entries": entries,
        "truncated": dir_names.len() > 500 || file_names.len() > 1000,
    }))
}

async fn read_file(
    state: &AppState,
    query: &Query,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let id = query.get("workspaceId").map(String::as_str).unwrap_or("");
    let (workspace, root) = workspace_for(state, id)?;
    let file = workspace_path(
        query.get("file").map(String::as_str).unwrap_or(""),
        &root,
        true,
        false,
        "远端文件",
    )?;
    let script = contained_script(
        &root,
        &file,
        false,
        &[
            format!("[ -e \"$AG_T\" ] || exit {REMOTE_EXIT_TARGET}"),
            format!("[ -f \"$AG_T\" ] || exit {REMOTE_EXIT_TYPE}"),
            format!("head -c {} -- \"$AG_T\"", MAX_READ_BYTES + 1),
        ],
    );
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let result = run_remote_with(
        runner,
        &remote,
        &script,
        env,
        None,
        DEFAULT_TIMEOUT_MS,
        MAX_REMOTE_OUTPUT_BYTES,
    )
    .await;
    if !result.ok {
        return Err(remote_path_error(&result, "读取远端文件"));
    }
    let buffer = result.stdout.as_bytes().to_vec();
    let binary = buffer.contains(&0);
    let truncated = buffer.len() > MAX_READ_BYTES;
    let content = if binary {
        String::new()
    } else {
        String::from_utf8_lossy(&buffer[..buffer.len().min(MAX_READ_BYTES)]).into_owned()
    };
    let sha256 = if binary || truncated {
        Value::Null
    } else {
        json!(sha256_hex(content.as_bytes()))
    };
    Ok(json!({
        "ok": true,
        "workspaceId": workspace["id"],
        "file": file,
        "binary": binary,
        "truncated": truncated,
        "content": content,
        "sha256": sha256,
    }))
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

fn port_value(value: Option<&Value>) -> Option<f64> {
    if !truthy(value) {
        return None;
    }
    Some(js_number(value))
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => {
            if number.as_f64() == Some(0.0) {
                String::new()
            } else {
                number.to_string()
            }
        }
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn js_string_or_empty(value: Option<&Value>) -> String {
    if !truthy(value) {
        return String::new();
    }
    js_string(value)
}

fn remote_target_changed(body: &Value, remote: &Value) -> bool {
    let Some(expected) = body.get("expectedRemote").filter(|value| value.is_object()) else {
        return false;
    };
    for key in [
        "kind",
        "host",
        "user",
        "port",
        "identityFile",
        "cwd",
        "container",
    ] {
        if key == "port" {
            let expected_port = port_value(expected.get(key));
            let current_port = port_value(remote.get(key));
            let mismatch = match (expected_port, current_port) {
                (None, None) => false,
                (Some(left), Some(right)) => left != right,
                _ => true,
            };
            if mismatch {
                return true;
            }
        } else if js_string_or_empty(expected.get(key)) != js_string_or_empty(remote.get(key)) {
            return true;
        }
    }
    false
}

struct RemoteWriteGuard {
    key: String,
    guard: Option<OwnedMutexGuard<()>>,
}

impl Drop for RemoteWriteGuard {
    fn drop(&mut self) {
        drop(self.guard.take());
        let mut locks = REMOTE_WRITE_LOCKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if locks
            .get(&self.key)
            .is_some_and(|mutex| Arc::strong_count(mutex) == 1)
        {
            locks.remove(&self.key);
        }
    }
}

async fn lock_remote_write(key: &str) -> RemoteWriteGuard {
    let mutex = {
        let mut locks = REMOTE_WRITE_LOCKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        Arc::clone(
            locks
                .entry(key.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    };
    let guard = mutex.lock_owned().await;
    RemoteWriteGuard {
        key: key.to_string(),
        guard: Some(guard),
    }
}

async fn write_file(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let id = body
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let (workspace, root) = workspace_for(state, id)?;
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    if remote_target_changed(body, &remote) {
        return Err(error(
            409,
            "REMOTE_TARGET_CHANGED",
            "远程工作区目标已变更，请刷新后重新读取文件再保存",
        ));
    }
    let file = workspace_path(
        body.get("file").and_then(Value::as_str).unwrap_or(""),
        &root,
        true,
        false,
        "远端文件",
    )?;
    let Some(content) = body.get("content").and_then(Value::as_str) else {
        return Err(error(400, "INVALID_ARGUMENTS", "缺少文件内容"));
    };
    if content.len() > MAX_WRITE_BYTES {
        return Err(error(413, "INVALID_ARGUMENTS", "远端写入超过 2 MB 上限"));
    }
    if content.contains('\0') {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "远端文本写入不接受二进制内容",
        ));
    }
    let expected_hash = body
        .get("expectedHash")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if !expected_hash.is_empty() && !SHA256_RE.is_match(&expected_hash) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "expectedHash 必须是 64 位 SHA-256 十六进制字符串",
        ));
    }
    let mut script_lines: Vec<String> = Vec::new();
    if !expected_hash.is_empty() {
        script_lines.push(format!("[ -f \"$AG_T\" ] || exit {REMOTE_EXIT_CONFLICT}"));
        script_lines
            .push("AG_H=$(sha256sum -- \"$AG_T\" 2>/dev/null | awk '{print $1}') || AG_H=".into());
        script_lines.push(
            "if [ -z \"$AG_H\" ]; then AG_H=$(shasum -a 256 -- \"$AG_T\" 2>/dev/null | awk '{print $1}') || AG_H=; fi".into(),
        );
        script_lines.push(format!(
            "[ \"$AG_H\" = {} ] || exit {REMOTE_EXIT_CONFLICT}",
            shell_quote(&expected_hash)
        ));
    }
    script_lines.extend([
        "AG_D=${AG_T%/*}".to_string(),
        "[ -n \"$AG_D\" ] || AG_D=/".to_string(),
        "umask 077".to_string(),
        format!("mkdir -p -- \"$AG_D\" || exit {REMOTE_EXIT_MKDIR}"),
        format!("AG_D=$(ag_canon \"$AG_D\") || exit {REMOTE_EXIT_TARGET}"),
        format!("ag_inside \"$AG_R\" \"$AG_D\" || exit {REMOTE_EXIT_OUTSIDE}"),
        "AG_T=\"$AG_D/${AG_T##*/}\"".to_string(),
        format!(
            "if [ -e \"$AG_T\" ] && [ ! -f \"$AG_T\" ]; then exit {REMOTE_EXIT_TYPE}; fi"
        ),
        "AG_F=\"$AG_D/.agentsplit-$$.tmp\"".to_string(),
        format!("cat > \"$AG_F\" || {{ rm -f -- \"$AG_F\"; exit {REMOTE_EXIT_WRITE}; }}"),
        "if [ -f \"$AG_T\" ]; then".to_string(),
        "  chmod --reference=\"$AG_T\" \"$AG_F\" 2>/dev/null || {".to_string(),
        "    AG_M=$(stat -c %a -- \"$AG_T\" 2>/dev/null || stat -f %Lp -- \"$AG_T\" 2>/dev/null || true)".to_string(),
        "    [ -z \"$AG_M\" ] || chmod \"$AG_M\" \"$AG_F\" 2>/dev/null || true".to_string(),
        "  }".to_string(),
        "fi".to_string(),
        format!(
            "mv -f -- \"$AG_F\" \"$AG_T\" || {{ rm -f -- \"$AG_F\"; exit {REMOTE_EXIT_WRITE}; }}"
        ),
    ]);
    let script = contained_script(&root, &file, false, &script_lines);
    let user = remote.get("user").and_then(Value::as_str).unwrap_or("");
    let host = remote.get("host").and_then(Value::as_str).unwrap_or("");
    let port = match remote.get("port") {
        Some(Value::Number(number)) => number
            .as_u64()
            .map(|value| value.to_string())
            .unwrap_or_else(|| "22".into()),
        Some(Value::String(text)) if !text.is_empty() => text.clone(),
        _ => "22".into(),
    };
    let write_key = format!("{user}@{host}:{port}\0{file}");
    let result = {
        let _guard = lock_remote_write(&write_key).await;
        run_remote_with(
            runner,
            &remote,
            &script,
            env,
            Some(content),
            DEFAULT_TIMEOUT_MS,
            MAX_REMOTE_OUTPUT_BYTES,
        )
        .await
    };
    if !result.ok {
        return Err(remote_path_error(&result, "写入远端文件"));
    }
    Ok(json!({
        "ok": true,
        "workspaceId": workspace["id"],
        "file": file,
        "bytes": content.len(),
        "sha256": sha256_hex(content.as_bytes()),
    }))
}

async fn search_files(
    state: &AppState,
    query: &Query,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let id = query.get("workspaceId").map(String::as_str).unwrap_or("");
    let (workspace, root) = workspace_for(state, id)?;
    let base = workspace_path(
        query.get("path").map(String::as_str).unwrap_or(""),
        &root,
        false,
        true,
        "远端目录",
    )?;
    let q = query
        .get("q")
        .map(String::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if q.is_empty() || utf16_len(&q) > 200 || has_control(&q) {
        return Err(error(400, "INVALID_ARGUMENTS", "搜索关键词不合法"));
    }
    let script = contained_script(
        &root,
        &base,
        true,
        &[
            format!("[ -e \"$AG_T\" ] || exit {REMOTE_EXIT_TARGET}"),
            format!("[ -d \"$AG_T\" ] || exit {REMOTE_EXIT_TYPE}"),
            format!("cd -- \"$AG_T\" || exit {REMOTE_EXIT_TYPE}"),
            format!(
                "grep -rInF --binary-files=without-match --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=build --exclude-dir=release -- {} . 2>/dev/null | head -n 120",
                shell_quote(&q)
            ),
        ],
    );
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let result = run_remote_with(
        runner,
        &remote,
        &script,
        env,
        None,
        SEARCH_TIMEOUT_MS,
        MAX_REMOTE_OUTPUT_BYTES,
    )
    .await;
    if !result.ok && result.code != Some(1) {
        return Err(remote_path_error(&result, "搜索远端文件"));
    }
    let mut results = Vec::new();
    for line in result.stdout.split('\n').take(120) {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(captures) = SEARCH_LINE_RE.captures(line) else {
            continue;
        };
        let raw_file = captures.get(1).map(|value| value.as_str()).unwrap_or("");
        let file = raw_file.strip_prefix("./").unwrap_or(raw_file);
        let line_number = captures
            .get(2)
            .and_then(|value| value.as_str().parse::<u64>().ok())
            .unwrap_or(0);
        let text = truncate_utf16(
            captures.get(3).map(|value| value.as_str()).unwrap_or(""),
            400,
        );
        results.push(json!({
            "file": file,
            "line": line_number,
            "text": text,
        }));
    }
    Ok(json!({
        "ok": true,
        "workspaceId": workspace["id"],
        "path": base,
        "query": q,
        "results": results,
    }))
}

async fn handle_with_runner(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> Option<ApiResult<Output>> {
    match path {
        "/api/remote-files/list" => {
            if *method != Method::GET {
                return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
            }
            Some(list_files(state, query, env, runner).await.map(ok))
        }
        "/api/remote-files/read" => {
            if *method != Method::GET {
                return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
            }
            Some(read_file(state, query, env, runner).await.map(ok))
        }
        "/api/remote-files/write" => {
            if *method != Method::POST {
                return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
            }
            Some(write_file(state, body, env, runner).await.map(ok))
        }
        "/api/remote-files/search" => {
            if *method != Method::GET {
                return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
            }
            Some(search_files(state, query, env, runner).await.map(ok))
        }
        _ => None,
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let env: HashMap<String, String> = std::env::vars().collect();
    handle_with_runner(
        state,
        method,
        path,
        query,
        body,
        &env,
        &RemoteRunner::Default,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use axum::Json;
    use std::fs;

    fn test_state(temp: &tempfile::TempDir, workspaces: Value) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        fs::write(
            home.join("remote-workspaces.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "revision": 1,
                "workspaces": workspaces,
            }))
            .unwrap(),
        )
        .unwrap();
        let config = ServerConfig {
            cwd: project,
            home,
            ..ServerConfig::default()
        };
        AppState::new(config).unwrap()
    }

    fn ssh_workspace(id: &str, cwd: &str) -> Value {
        json!({
            "id": id,
            "name": "Remote",
            "remote": {
                "kind": "ssh",
                "host": "example.com",
                "user": "deploy",
                "port": null,
                "identityFile": "",
                "cwd": cwd,
            },
            "createdAt": 1,
            "updatedAt": 1,
        })
    }

    fn query(pairs: &[(&str, &str)]) -> Query {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    async fn call_with<F>(
        state: &AppState,
        method: Method,
        path: &str,
        query: &Query,
        body: Value,
        runner: &F,
    ) -> ApiResult<Value>
    where
        F: Fn(&Value, &str, Option<&str>, u64, usize) -> RemoteOutcome + Sync,
    {
        let env = HashMap::new();
        let runner = RemoteRunner::Fake(runner);
        handle_with_runner(state, &method, path, query, &body, &env, &runner)
            .await
            .expect("handled")
            .map(|(_, Json(value))| value)
    }

    fn ok(stdout: &str) -> RemoteOutcome {
        RemoteOutcome {
            ok: true,
            code: Some(0),
            stdout: stdout.to_string(),
            stderr: String::new(),
            message: String::new(),
            too_large: false,
            timed_out: false,
            stdout_bytes: Vec::new(),
        }
    }

    fn failure(code: Option<i32>, stderr: &str, too_large: bool) -> RemoteOutcome {
        RemoteOutcome {
            ok: false,
            code,
            stdout: String::new(),
            stderr: stderr.to_string(),
            message: "Command failed".into(),
            too_large,
            timed_out: false,
            stdout_bytes: Vec::new(),
        }
    }

    #[tokio::test]
    async fn lists_directories_and_files_and_parses_read_results() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp, json!([ssh_workspace("rw_one", "/srv/app")]));
        let scripts = Mutex::new(Vec::new());
        let runner =
            |_remote: &Value, script: &str, _input: Option<&str>, _timeout: u64, _max: usize| {
                scripts.lock().unwrap().push(script.to_string());
                if script.contains("-type d")
                    && script.contains("find . -maxdepth 1 -mindepth 1 -type d")
                {
                    ok("./src\0./docs\0")
                } else if script.contains("find . -maxdepth 1 -mindepth 1 ! -type d") {
                    ok("./a.txt\0./b.txt\0")
                } else if script.contains("head -c") {
                    ok("hello world\n")
                } else {
                    ok("")
                }
            };
        let listed = call_with(
            &state,
            Method::GET,
            "/api/remote-files/list",
            &query(&[("workspaceId", "rw_one"), ("path", "/srv/app/./")]),
            json!({}),
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(listed["ok"], true);
        assert_eq!(listed["path"], "/srv/app/");
        assert_eq!(
            listed["entries"],
            json!([
                {"name": "src", "type": "directory", "path": "/srv/app/src"},
                {"name": "docs", "type": "directory", "path": "/srv/app/docs"},
                {"name": "a.txt", "type": "file", "path": "/srv/app/a.txt"},
                {"name": "b.txt", "type": "file", "path": "/srv/app/b.txt"}
            ])
        );
        assert_eq!(listed["truncated"], false);
        {
            let captured = scripts.lock().unwrap();
            assert_eq!(captured.len(), 2);
            assert!(captured[0].contains("AG_R='/srv/app'"));
            assert!(captured[0].contains("AG_T='/srv/app/'"));
            assert!(!captured[0].contains("[ \"$AG_T\" = \"$AG_R\" ] && exit 13"));
            assert!(captured[0].contains("find . -maxdepth 1 -mindepth 1 -type d -print0"));
        }

        let read = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one"), ("file", "/srv/app/src/main.js")]),
            json!({}),
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(read["content"], "hello world\n");
        assert_eq!(read["binary"], false);
        assert_eq!(read["truncated"], false);
        assert_eq!(
            read["sha256"],
            "a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447"
        );
    }

    #[tokio::test]
    async fn read_reports_binary_truncated_and_path_errors() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp, json!([ssh_workspace("rw_one", "/srv/app")]));
        let binary = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| ok("abc\0def");
        let value = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one"), ("file", "/srv/app/bin.dat")]),
            json!({}),
            &binary,
        )
        .await
        .unwrap();
        assert_eq!(value["binary"], true);
        assert_eq!(value["content"], "");
        assert_eq!(value["sha256"], Value::Null);
        assert_eq!(value["truncated"], false);

        let truncated_output = "a".repeat(MAX_READ_BYTES + 10);
        let truncated =
            move |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| ok(&truncated_output);
        let value = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one"), ("file", "/srv/app/big.txt")]),
            json!({}),
            &truncated,
        )
        .await
        .unwrap();
        assert_eq!(value["binary"], false);
        assert_eq!(value["truncated"], true);
        assert_eq!(value["content"].as_str().unwrap().len(), MAX_READ_BYTES);
        assert_eq!(value["sha256"], Value::Null);

        let never = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("runner should not run")
        };
        let outside = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one"), ("file", "/srv/other/secret.txt")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(outside.status.as_u16(), 403);
        assert_eq!(
            outside.body.code.as_deref(),
            Some("REMOTE_PATH_OUTSIDE_WORKSPACE")
        );
        let root_file = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one"), ("file", "/srv/app/")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(root_file.status.as_u16(), 400);
        assert_eq!(root_file.body.code.as_deref(), Some("REMOTE_PATH_INVALID"));
        let relative = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one"), ("file", "src/main.js")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(relative.status.as_u16(), 400);
        assert_eq!(relative.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        let missing = call_with(
            &state,
            Method::GET,
            "/api/remote-files/read",
            &query(&[("workspaceId", "rw_one")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.body.error, "缺少远端路径参数");
        let missing_workspace = call_with(
            &state,
            Method::GET,
            "/api/remote-files/list",
            &query(&[("workspaceId", "rw_nope")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_workspace.status.as_u16(), 404);
        assert_eq!(
            missing_workspace.body.code.as_deref(),
            Some("REMOTE_WORKSPACE_NOT_FOUND")
        );
        assert_eq!(missing_workspace.body.error, "远程工作区不存在：rw_nope");
    }

    #[tokio::test]
    async fn writes_with_hash_checks_target_checks_and_validation() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp, json!([ssh_workspace("rw_one", "/srv/app")]));
        let seen = Mutex::new(Vec::new());
        let runner =
            |_remote: &Value, script: &str, input: Option<&str>, _timeout: u64, _max: usize| {
                seen.lock()
                    .unwrap()
                    .push((script.to_string(), input.map(str::to_string)));
                ok("")
            };
        let hash = "A".repeat(64);
        let written = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({
                "workspaceId": "rw_one",
                "file": "/srv/app/new.txt",
                "content": "hello\n",
                "expectedHash": hash
            }),
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(written["ok"], true);
        assert_eq!(written["file"], "/srv/app/new.txt");
        assert_eq!(written["bytes"], 6);
        assert_eq!(
            written["sha256"],
            "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"
        );
        {
            let captured = seen.lock().unwrap();
            let (script, input) = &captured[0];
            assert_eq!(input.as_deref(), Some("hello\n"));
            assert!(script.contains(
                "AG_H=$(sha256sum -- \"$AG_T\" 2>/dev/null | awk '{print $1}') || AG_H="
            ));
            assert!(script.contains(&format!("[ \"$AG_H\" = '{}' ] || exit 16", "a".repeat(64))));
            assert!(script.contains("mkdir -p -- \"$AG_D\" || exit 14"));
            assert!(script.contains("cat > \"$AG_F\" || { rm -f -- \"$AG_F\"; exit 15; }"));
        }

        let mismatch = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({
                "workspaceId": "rw_one",
                "file": "/srv/app/new.txt",
                "content": "x",
                "expectedRemote": {"kind": "ssh", "host": "other.example", "user": "deploy"}
            }),
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(mismatch.status.as_u16(), 409);
        assert_eq!(mismatch.body.code.as_deref(), Some("REMOTE_TARGET_CHANGED"));
        assert_eq!(seen.lock().unwrap().len(), 1);

        let matching = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({
                "workspaceId": "rw_one",
                "file": "/srv/app/new.txt",
                "content": "x",
                "expectedRemote": {
                    "kind": "ssh", "host": "example.com", "user": "deploy",
                    "identityFile": "", "cwd": "/srv/app"
                }
            }),
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(matching["bytes"], 1);

        let conflict_runner = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            failure(Some(16), "", false)
        };
        let conflict = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({
                "workspaceId": "rw_one", "file": "/srv/app/new.txt", "content": "x",
                "expectedHash": "a".repeat(64)
            }),
            &conflict_runner,
        )
        .await
        .unwrap_err();
        assert_eq!(conflict.status.as_u16(), 409);
        assert_eq!(
            conflict.body.code.as_deref(),
            Some("REMOTE_CONTENT_CONFLICT")
        );

        let never = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("runner should not run")
        };
        let missing_content = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({"workspaceId": "rw_one", "file": "/srv/app/a.txt"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_content.status.as_u16(), 400);
        assert_eq!(missing_content.body.error, "缺少文件内容");
        let binary = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({"workspaceId": "rw_one", "file": "/srv/app/a.txt", "content": "a\0b"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(binary.body.error, "远端文本写入不接受二进制内容");
        let too_large = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({"workspaceId": "rw_one", "file": "/srv/app/a.txt", "content": "x".repeat(MAX_WRITE_BYTES + 1)}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(too_large.status.as_u16(), 413);
        assert_eq!(too_large.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        let bad_hash = call_with(
            &state,
            Method::POST,
            "/api/remote-files/write",
            &Query::new(),
            json!({"workspaceId": "rw_one", "file": "/srv/app/a.txt", "content": "x", "expectedHash": "bad"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_hash.status.as_u16(), 400);
        assert_eq!(
            bad_hash.body.error,
            "expectedHash 必须是 64 位 SHA-256 十六进制字符串"
        );
    }

    #[tokio::test]
    async fn searches_and_maps_remote_exit_codes() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp, json!([ssh_workspace("rw_one", "/srv/app")]));
        let search_runner = |_r: &Value, script: &str, _i: Option<&str>, _t: u64, _m: usize| {
            assert!(script.contains("grep -rInF --binary-files=without-match"));
            assert!(script.contains("-- 'needle' ."));
            ok("./src/a.js:3:const needle = 1;\nREADME.md:12:needle here\r\nignored line\n")
        };
        let searched = call_with(
            &state,
            Method::GET,
            "/api/remote-files/search",
            &query(&[("workspaceId", "rw_one"), ("q", " needle ")]),
            json!({}),
            &search_runner,
        )
        .await
        .unwrap();
        assert_eq!(searched["query"], "needle");
        assert_eq!(
            searched["results"],
            json!([
                {"file": "src/a.js", "line": 3, "text": "const needle = 1;"},
                {"file": "README.md", "line": 12, "text": "needle here"}
            ])
        );
        let no_matches =
            |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| RemoteOutcome {
                ok: false,
                code: Some(1),
                stdout: String::new(),
                stderr: String::new(),
                message: String::new(),
                too_large: false,
                timed_out: false,
                stdout_bytes: Vec::new(),
            };
        let empty = call_with(
            &state,
            Method::GET,
            "/api/remote-files/search",
            &query(&[("workspaceId", "rw_one"), ("q", "missing")]),
            json!({}),
            &no_matches,
        )
        .await
        .unwrap();
        assert_eq!(empty["results"], json!([]));

        let never = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("runner should not run")
        };
        for bad_q in ["", "   ", "a\nb", &"x".repeat(201)] {
            let response = call_with(
                &state,
                Method::GET,
                "/api/remote-files/search",
                &query(&[("workspaceId", "rw_one"), ("q", bad_q)]),
                json!({}),
                &never,
            )
            .await
            .unwrap_err();
            assert_eq!(response.status.as_u16(), 400);
            assert_eq!(response.body.error, "搜索关键词不合法");
        }
        for (code, status, expected) in [
            (REMOTE_EXIT_ROOT, 502, "REMOTE_WORKSPACE_ROOT_UNAVAILABLE"),
            (REMOTE_EXIT_TARGET, 404, "REMOTE_PATH_NOT_FOUND"),
            (REMOTE_EXIT_OUTSIDE, 403, "REMOTE_PATH_OUTSIDE_WORKSPACE"),
            (REMOTE_EXIT_TYPE, 400, "REMOTE_PATH_INVALID"),
            (REMOTE_EXIT_CONFLICT, 409, "REMOTE_CONTENT_CONFLICT"),
            (255, 502, "REMOTE_COMMAND_FAILED"),
        ] {
            let runner = move |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
                failure(Some(code), "remote failure detail", false)
            };
            let response = call_with(
                &state,
                Method::GET,
                "/api/remote-files/list",
                &query(&[("workspaceId", "rw_one")]),
                json!({}),
                &runner,
            )
            .await
            .unwrap_err();
            assert_eq!(response.status.as_u16(), status);
            assert_eq!(response.body.code.as_deref(), Some(expected));
        }
        let too_large =
            |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| failure(None, "", true);
        let response = call_with(
            &state,
            Method::GET,
            "/api/remote-files/list",
            &query(&[("workspaceId", "rw_one")]),
            json!({}),
            &too_large,
        )
        .await
        .unwrap_err();
        assert_eq!(response.status.as_u16(), 413);
        assert_eq!(
            response.body.code.as_deref(),
            Some("REMOTE_OUTPUT_TOO_LARGE")
        );
        assert_eq!(response.body.error, "列出远端目录输出超过上限，结果已截断");

        let docker_state = test_state(
            &temp,
            json!([
                ssh_workspace("rw_one", "/srv/app"),
                {"id": "rw_docker", "name": "Docker", "remote": {"kind": "docker", "container": "box", "shell": "", "user": "", "workdir": ""}, "createdAt": 1, "updatedAt": 1},
                {"id": "rw_nocwd", "name": "NoCwd", "remote": {"kind": "ssh", "host": "example.com", "user": "", "port": null, "identityFile": ""}, "createdAt": 1, "updatedAt": 1}
            ]),
        );
        let unsupported = call_with(
            &docker_state,
            Method::GET,
            "/api/remote-files/list",
            &query(&[("workspaceId", "rw_docker")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(unsupported.status.as_u16(), 400);
        assert_eq!(
            unsupported.body.code.as_deref(),
            Some("REMOTE_TYPE_UNSUPPORTED")
        );
        let no_cwd = call_with(
            &docker_state,
            Method::GET,
            "/api/remote-files/list",
            &query(&[("workspaceId", "rw_nocwd")]),
            json!({}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(no_cwd.status.as_u16(), 400);
        assert_eq!(
            no_cwd.body.code.as_deref(),
            Some("REMOTE_WORKSPACE_ROOT_REQUIRED")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn serializes_concurrent_writes_per_target_and_file() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp, json!([ssh_workspace("rw_one", "/srv/app")]));
        let active = std::sync::atomic::AtomicUsize::new(0);
        let max_active = std::sync::atomic::AtomicUsize::new(0);
        let runner = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            let current = active.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            max_active.fetch_max(current, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(80));
            active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            ok("")
        };
        let state_a = state.clone();
        let state_b = state.clone();
        let body = json!({"workspaceId": "rw_one", "file": "/srv/app/a.txt", "content": "x"});
        let env = HashMap::new();
        let empty_query = Query::new();
        let runner_ref = RemoteRunner::Fake(&runner);
        let (left, right) = tokio::join!(
            handle_with_runner(
                &state_a,
                &Method::POST,
                "/api/remote-files/write",
                &empty_query,
                &body,
                &env,
                &runner_ref,
            ),
            handle_with_runner(
                &state_b,
                &Method::POST,
                "/api/remote-files/write",
                &empty_query,
                &body,
                &env,
                &runner_ref,
            ),
        );
        assert!(left.unwrap().is_ok());
        assert!(right.unwrap().is_ok());
        assert_eq!(max_active.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn method_mismatch_and_unknown_paths_are_not_handled() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp, json!([]));
        let env = HashMap::new();
        let never = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("runner should not run")
        };
        let runner = RemoteRunner::Fake(&never);
        let response = handle_with_runner(
            &state,
            &Method::POST,
            "/api/remote-files/list",
            &Query::new(),
            &json!({}),
            &env,
            &runner,
        )
        .await
        .expect("handled")
        .unwrap_err();
        assert_eq!(response.status.as_u16(), 405);
        assert!(
            handle_with_runner(
                &state,
                &Method::GET,
                "/api/remote-files/unknown",
                &Query::new(),
                &json!({}),
                &env,
                &runner,
            )
            .await
            .is_none()
        );
    }
}
