//! `/api/remote-fetch`: pull a remote directory snapshot back to a local directory.
//!
//! Legacy reference: `src/remote-sync.js` (`fetchRemoteArtifact` and the fetch route in
//! `src/features/remote-exec.js`).
use crate::remote_command::{
    assert_remote_executable, clean_cwd, clean_queue_timeout, describe_remote_workspace,
};
use crate::remote_runtime::{
    RemoteLease, acquire_remote_slot, begin_remote_activity, finish_remote_activity,
    set_remote_health,
};
use crate::remote_ssh::{RemoteRunner, classify_remote_outcome, run_remote_binary, shell_quote};
use crate::remote_sync::{MAX_ARCHIVE_BYTES, REMOTE_EXTRACT_TIMEOUT_MS, capture_local_binary};
use crate::remote_workspace_select::{normalize_selector, select_remote_workspace};
use crate::routes::{Output, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

const MAX_FETCH_FILES: usize = 20_000;
const MAX_FETCH_EXTRACTED_BYTES: u64 = 256 * 1024 * 1024;
const LOCAL_TAR_TIMEOUT_MS: u64 = 60_000;
const MAX_TAR_LIST_BYTES: usize = 8 * 1024 * 1024;

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn truncate_utf16(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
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

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn is_absolute_local(text: &str) -> bool {
    text.starts_with('/') || text.starts_with("\\\\") || {
        let bytes = text.as_bytes();
        bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\')
    }
}

fn resolve_local(text: &str) -> String {
    let mut normalized = PathBuf::new();
    for component in Path::new(text).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized.to_string_lossy().to_string()
}

fn clean_local_output_path(value: Option<&Value>) -> ApiResult<String> {
    let Some(Value::String(raw)) = value else {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少本地输出目录 localPath",
        ));
    };
    let text = raw.trim();
    if text.is_empty() {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少本地输出目录 localPath",
        ));
    }
    if !is_absolute_local(text) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "本地输出目录必须是绝对路径",
        ));
    }
    match fs::metadata(text) {
        Ok(metadata) => {
            if !metadata.is_dir() {
                return Err(error(
                    400,
                    "INVALID_ARGUMENTS",
                    format!("本地输出路径不是目录：{text}"),
                ));
            }
        }
        Err(_) => {
            fs::create_dir_all(text).map_err(|failure| {
                ApiError::new(
                    500,
                    "REMOTE_FETCH_FAILED",
                    format!("无法创建本地输出目录：{failure}"),
                )
            })?;
        }
    }
    Ok(resolve_local(text))
}

fn is_protected_remote_path(value: &str) -> bool {
    const ROOTS: &[&str] = &[
        "/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/boot",
        "/dev",
        "/proc",
        "/sys",
        "/lib",
        "/lib64",
        "/root/.ssh",
        "/var/lib",
        "/var/log",
        "/run",
    ];
    if value.is_empty() || value == "/" {
        return true;
    }
    if value == "/root" || value == "/home" {
        return false;
    }
    if value.starts_with("/home/") && !value["/home/".len()..].contains('/') {
        return false;
    }
    ROOTS
        .iter()
        .any(|root| value == *root || value.starts_with(&format!("{root}/")))
}

struct TempCleanup(PathBuf);

impl Drop for TempCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn make_temp_dir(parent: &Path, prefix: &str) -> ApiResult<TempCleanup> {
    let path = parent.join(format!(
        "{prefix}{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    ));
    fs::create_dir(&path).map_err(|failure| {
        ApiError::new(
            500,
            "REMOTE_FETCH_FAILED",
            format!("无法创建临时目录：{failure}"),
        )
    })?;
    Ok(TempCleanup(path))
}

fn local_tar_args(args: &[&str]) -> Vec<String> {
    args.iter().map(|value| (*value).to_string()).collect()
}

async fn run_local_tar(args: &[&str], max_bytes: usize) -> ApiResult<Vec<u8>> {
    capture_local_binary(
        "tar",
        &local_tar_args(args),
        None,
        LOCAL_TAR_TIMEOUT_MS,
        max_bytes,
    )
    .await
    .map_err(|failure| {
        ApiError::new(
            500,
            "REMOTE_FETCH_TAR_FAILED",
            format!("本地 tar 命令失败：{}", failure.message),
        )
    })
}

fn lines_from_bytes(bytes: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(bytes)
        .lines()
        .map(|line| line.trim_end_matches('\r').to_string())
        .filter(|line| !line.is_empty())
        .collect()
}

fn validate_entries(entries: &[String]) -> ApiResult<()> {
    for entry in entries {
        let bytes = entry.as_bytes();
        let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
        if entry.starts_with('/') || drive || entry.split('/').any(|part| part == "..") {
            return Err(error(
                400,
                "REMOTE_ARCHIVE_UNSAFE",
                format!("远端归档包含不安全路径：{}", truncate_utf16(entry, 120)),
            ));
        }
    }
    Ok(())
}

fn validate_typed_entries(entries: &[String]) -> ApiResult<()> {
    if let Some(line) = entries
        .iter()
        .find(|line| !line.starts_with('-') && !line.starts_with('d'))
    {
        return Err(error(
            400,
            "REMOTE_ARCHIVE_UNSAFE",
            format!("远端归档包含链接或特殊条目：{}", truncate_utf16(line, 120)),
        ));
    }
    Ok(())
}

fn validate_extracted_tree(root: &Path) -> ApiResult<(usize, u64)> {
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut stack = vec![String::new()];
    while let Some(rel_dir) = stack.pop() {
        let dir = if rel_dir.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&rel_dir)
        };
        let entries = fs::read_dir(&dir).map_err(|failure| {
            ApiError::new(
                500,
                "REMOTE_FETCH_FAILED",
                format!("无法读取展开后的归档目录：{failure}"),
            )
        })?;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let rel = if rel_dir.is_empty() {
                name
            } else {
                format!("{rel_dir}/{name}")
            };
            let file_type = entry.file_type().map_err(|failure| {
                ApiError::new(
                    500,
                    "REMOTE_FETCH_FAILED",
                    format!("无法读取展开后的归档条目：{failure}"),
                )
            })?;
            if file_type.is_symlink() {
                return Err(error(
                    400,
                    "REMOTE_ARCHIVE_UNSAFE",
                    format!("远端归档包含符号链接：{}", truncate_utf16(&rel, 120)),
                ));
            }
            if file_type.is_dir() {
                stack.push(rel);
                continue;
            }
            if !file_type.is_file() {
                return Err(error(
                    400,
                    "REMOTE_ARCHIVE_UNSAFE",
                    format!(
                        "远端归档包含不支持的条目类型：{}",
                        truncate_utf16(&rel, 120)
                    ),
                ));
            }
            files += 1;
            let metadata = entry.metadata().map_err(|failure| {
                ApiError::new(
                    500,
                    "REMOTE_FETCH_FAILED",
                    format!("无法读取展开后的归档条目：{failure}"),
                )
            })?;
            bytes = bytes.saturating_add(metadata.len());
            if files > MAX_FETCH_FILES || bytes > MAX_FETCH_EXTRACTED_BYTES {
                return Err(error(
                    413,
                    "REMOTE_FETCH_TOO_LARGE",
                    "远端归档展开后超过大小或文件数上限",
                ));
            }
        }
    }
    Ok((files, bytes))
}

fn is_link_or_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT covers junctions as well as symlinks.
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

fn target_link_error(path: &Path, action: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!("拒绝{action}符号链接或重解析点：{}", path.display()),
    )
}

fn ensure_safe_directory_chain(target: &Path) -> io::Result<()> {
    for ancestor in target.ancestors() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                if is_link_or_reparse(&metadata) {
                    return Err(target_link_error(ancestor, "写入"));
                }
                if !metadata.is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!("目标路径不是目录：{}", ancestor.display()),
                    ));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
    }
    fs::create_dir_all(target)?;
    let metadata = fs::symlink_metadata(target)?;
    if is_link_or_reparse(&metadata) || !metadata.is_dir() {
        return Err(target_link_error(target, "使用"));
    }
    Ok(())
}

fn ensure_target_directory(destination: &Path) -> io::Result<()> {
    match fs::symlink_metadata(destination) {
        Ok(metadata) => {
            if is_link_or_reparse(&metadata) {
                return Err(target_link_error(destination, "写入"));
            }
            if !metadata.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("目标文件占用了目录路径：{}", destination.display()),
                ));
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => fs::create_dir(destination),
        Err(error) => Err(error),
    }
}

fn copy_file_replacing(source: &Path, destination: &Path) -> io::Result<()> {
    let parent = destination
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "目标文件缺少父目录"))?;
    let parent_meta = fs::symlink_metadata(parent)?;
    if is_link_or_reparse(&parent_meta) || !parent_meta.is_dir() {
        return Err(target_link_error(parent, "写入"));
    }
    match fs::symlink_metadata(destination) {
        Ok(metadata) => {
            if is_link_or_reparse(&metadata) {
                return Err(target_link_error(destination, "覆盖"));
            }
            if !metadata.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("目标路径不是普通文件：{}", destination.display()),
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    let temporary = parent.join(format!(".agentsplit-fetch-{}.tmp", uuid::Uuid::new_v4()));
    let copied = (|| -> io::Result<()> {
        let mut source_file = fs::File::open(source)?;
        let mut target_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        io::copy(&mut source_file, &mut target_file)?;
        let _ = target_file.sync_all();
        drop(target_file);

        // Re-check the destination chain immediately before replacing the entry.
        // Removing a hard-linked name and renaming a new inode over it never
        // truncates the other hard link.
        let parent_meta = fs::symlink_metadata(parent)?;
        if is_link_or_reparse(&parent_meta) || !parent_meta.is_dir() {
            return Err(target_link_error(parent, "写入"));
        }
        match fs::symlink_metadata(destination) {
            Ok(metadata) => {
                if is_link_or_reparse(&metadata) {
                    return Err(target_link_error(destination, "覆盖"));
                }
                if !metadata.is_file() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!("目标路径不是普通文件：{}", destination.display()),
                    ));
                }
                fs::remove_file(destination)?;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        fs::rename(&temporary, destination)
    })();
    if copied.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    copied
}

fn copy_dir_contents(source: &Path, target: &Path) -> io::Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let destination = target.join(entry.file_name());
        if file_type.is_dir() {
            ensure_target_directory(&destination)?;
            copy_dir_contents(&entry.path(), &destination)?;
        } else if file_type.is_file() {
            copy_file_replacing(&entry.path(), &destination)?;
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("源目录包含不支持的条目类型：{}", entry.path().display()),
            ));
        }
    }
    Ok(())
}

fn copy_dir_all(source: &Path, target: &Path) -> io::Result<()> {
    ensure_safe_directory_chain(target)?;
    copy_dir_contents(source, target)
}

fn update_health_failure(workspace: &Value, failure_kind: &str, message: &str, stderr: &str) {
    if !matches!(failure_kind, "auth" | "network" | "hostkey") {
        return;
    }
    let health_error = if !message.is_empty() {
        message.to_string()
    } else if !stderr.is_empty() {
        stderr.to_string()
    } else {
        failure_kind.to_string()
    };
    set_remote_health(
        workspace.get("id").and_then(Value::as_str).unwrap_or(""),
        &json!({
            "status": "unhealthy",
            "error": health_error,
            "failureKind": failure_kind,
        }),
    );
}

struct FetchOutcome {
    response: Value,
    ok: bool,
    exit_code: Value,
    timed_out: bool,
    failure_kind: Option<String>,
    stderr: String,
    error: Option<String>,
}

async fn fetch_inner(
    workspace: &Value,
    env: &HashMap<String, String>,
    resolved_remote: &str,
    resolved_local: &str,
    lease: &RemoteLease,
    started: i64,
) -> ApiResult<FetchOutcome> {
    let script = format!(
        "command -v tar >/dev/null 2>&1 || {{ printf '%s\\n' 'remote tar not found' >&2; exit 127; }}\ntar -czf - -C {} .",
        shell_quote(resolved_remote)
    );
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let result = run_remote_binary(
        &remote,
        &script,
        env,
        None,
        REMOTE_EXTRACT_TIMEOUT_MS,
        MAX_ARCHIVE_BYTES,
    )
    .await;
    let duration_ms = (now_ms() - started).max(0);
    if !result.ok {
        let raw = if !result.message.is_empty() {
            result.message.as_str()
        } else if !result.stderr.is_empty() {
            result.stderr.as_str()
        } else {
            "remote fetch failed"
        };
        let message = truncate_utf16(raw.trim(), 300);
        let failure_kind = classify_remote_outcome(&result).to_string();
        update_health_failure(workspace, &failure_kind, &message, &result.stderr);
        return Ok(FetchOutcome {
            response: json!({
                "ok": false,
                "workspace": describe_remote_workspace(workspace),
                "remotePath": resolved_remote,
                "localPath": resolved_local,
                "bytes": 0,
                "fileCount": 0,
                "durationMs": duration_ms,
                "queueWaitMs": lease.queued_ms(),
                "exitCode": result.code,
                "failureKind": failure_kind,
                "error": message,
            }),
            ok: false,
            exit_code: result.code.map_or(Value::Null, |value| json!(value)),
            timed_out: result.timed_out,
            failure_kind: Some(failure_kind),
            stderr: result.stderr,
            error: Some(message),
        });
    }
    let archive = result.stdout_bytes;
    let temp_dir = make_temp_dir(&std::env::temp_dir(), "agentsplit-fetch-")?;
    let archive_file = temp_dir.0.join("artifact.tgz");
    fs::write(&archive_file, &archive).map_err(|failure| {
        ApiError::new(
            500,
            "REMOTE_FETCH_FAILED",
            format!("无法写入临时归档：{failure}"),
        )
    })?;
    let archive_text = archive_file.to_string_lossy().to_string();
    let listed = run_local_tar(&["-tzf", archive_text.as_str()], MAX_TAR_LIST_BYTES).await?;
    validate_entries(&lines_from_bytes(&listed))?;
    let verbose = run_local_tar(&["-tvzf", archive_text.as_str()], MAX_TAR_LIST_BYTES).await?;
    validate_typed_entries(&lines_from_bytes(&verbose))?;
    let local = Path::new(resolved_local);
    let parent = local.parent().unwrap_or_else(|| Path::new("."));
    let stage = make_temp_dir(parent, ".agentsplit-fetch-")?;
    let stage_text = stage.0.to_string_lossy().to_string();
    run_local_tar(
        &["-xzf", archive_text.as_str(), "-C", stage_text.as_str()],
        MAX_ARCHIVE_BYTES,
    )
    .await?;
    let (file_count, _) = validate_extracted_tree(&stage.0)?;
    copy_dir_all(&stage.0, local).map_err(|failure| {
        ApiError::new(
            500,
            "REMOTE_FETCH_FAILED",
            format!("无法写入本地目录：{failure}"),
        )
    })?;
    Ok(FetchOutcome {
        response: json!({
            "ok": true,
            "workspace": describe_remote_workspace(workspace),
            "remotePath": resolved_remote,
            "localPath": resolved_local,
            "bytes": archive.len(),
            "fileCount": file_count,
            "durationMs": (now_ms() - started).max(0),
            "queueWaitMs": lease.queued_ms(),
        }),
        ok: true,
        exit_code: json!(0),
        timed_out: false,
        failure_kind: None,
        stderr: String::new(),
        error: None,
    })
}

async fn fetch_remote_artifact(
    env: &HashMap<String, String>,
    workspace: &Value,
    remote_path: &Value,
    local_path: Option<&Value>,
    queue_timeout_ms: u64,
) -> ApiResult<Value> {
    assert_remote_executable(workspace)?;
    let resolved_remote = clean_cwd(Some(remote_path))?;
    if resolved_remote.is_empty()
        || resolved_remote == "/"
        || is_protected_remote_path(&resolved_remote)
    {
        return Err(error(
            403,
            "REMOTE_PATH_PROTECTED",
            format!(
                "拒绝从受保护远端路径拉取：{}",
                if resolved_remote.is_empty() {
                    "(空)".to_string()
                } else {
                    resolved_remote
                }
            ),
        ));
    }
    let resolved_local = clean_local_output_path(local_path)?;
    let workspace_id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
    let mut lease = acquire_remote_slot(
        workspace_id,
        workspace.get("maxConcurrent"),
        Some(queue_timeout_ms as f64),
    )
    .await?;
    let activity = begin_remote_activity(
        workspace_id,
        "fetch",
        false,
        None,
        workspace.get("role").and_then(Value::as_str),
    );
    let activity_id = activity
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let started = now_ms();
    let outcome = fetch_inner(
        workspace,
        env,
        &resolved_remote,
        &resolved_local,
        &lease,
        started,
    )
    .await;
    match outcome {
        Ok(outcome) => {
            let mut activity_result = Map::new();
            activity_result.insert("ok".into(), json!(outcome.ok));
            activity_result.insert("exitCode".into(), outcome.exit_code);
            activity_result.insert("timedOut".into(), json!(outcome.timed_out));
            if outcome.failure_kind.is_some() {
                activity_result.insert("failureKind".into(), json!(outcome.failure_kind));
            }
            if !outcome.stderr.is_empty() {
                activity_result.insert("stderr".into(), json!(outcome.stderr));
            }
            if let Some(message) = outcome.error {
                activity_result.insert("error".into(), json!(message));
            }
            finish_remote_activity(workspace_id, &activity_id, &Value::Object(activity_result));
            lease.release();
            Ok(outcome.response)
        }
        Err(failure) => {
            finish_remote_activity(
                workspace_id,
                &activity_id,
                &json!({"ok": false, "exitCode": null, "error": failure.body.error}),
            );
            lease.release();
            Err(failure)
        }
    }
}

fn select_fetch_path(body: &Value, key: &str, workspace: &Value, workspace_key: &str) -> Value {
    match body.get(key) {
        Some(value) if js_truthy(Some(value)) => value.clone(),
        _ => workspace.get(workspace_key).cloned().unwrap_or(Value::Null),
    }
}

async fn handle_fetch(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    if state.config.home.as_os_str().is_empty() {
        return Err(error(
            503,
            "INVALID_ARGUMENTS",
            "未配置数据目录，无法读取远程工作区",
        ));
    }
    let data = crate::remote_workspaces::read_workspace_data(state)?;
    let workspaces: Vec<Value> = data
        .get("workspaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let selector = normalize_selector(body.get("workspaceId"), body.get("role"), body.get("name"))?;
    let selection =
        select_remote_workspace(&workspaces, &selector, env, Some(state), 8000, runner).await?;
    let workspace = selection.get("workspace").cloned().unwrap_or(Value::Null);
    let remote_path = select_fetch_path(body, "remotePath", &workspace, "remoteProjectPath");
    if !js_truthy(Some(&remote_path)) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少 remotePath 或工作区 remoteProjectPath",
        ));
    }
    let local_path = select_fetch_path(body, "localPath", &workspace, "localProjectPath");
    if !js_truthy(Some(&local_path)) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少 localPath 或工作区 localProjectPath",
        ));
    }
    let queue_timeout_ms = clean_queue_timeout(body.get("queueTimeoutMs"))?;
    let result = fetch_remote_artifact(
        env,
        &workspace,
        &remote_path,
        Some(&local_path),
        queue_timeout_ms,
    )
    .await?;
    let mut response = result.as_object().cloned().unwrap_or_default();
    response.insert(
        "selectedBy".into(),
        selection.get("selectedBy").cloned().unwrap_or(Value::Null),
    );
    Ok(Value::Object(response))
}

async fn handle_with_runner(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-fetch" {
        return None;
    }
    if *method != Method::POST {
        return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
    }
    Some(handle_fetch(state, body, env, runner).await.map(ok))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let env: HashMap<String, String> = std::env::vars().collect();
    handle_with_runner(state, method, path, body, &env, &RemoteRunner::Default).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_archive_entries_and_extracted_trees() {
        assert!(validate_entries(&["dir/file.txt".into(), "./ok".into()]).is_ok());
        assert!(validate_entries(&["/etc/passwd".into()]).is_err());
        assert!(validate_entries(&["C:/Windows/win.ini".into()]).is_err());
        assert!(validate_entries(&["dir/../secret".into()]).is_err());
        assert!(
            validate_typed_entries(&["drwxr-xr-x 0 0 0 foo".into(), "-rw-r--r-- 0 0 0 a".into()])
                .is_ok()
        );
        assert!(validate_typed_entries(&["lrwxrwxrwx link -> /etc".into()]).is_err());

        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("a.txt"), "12345").unwrap();
        fs::create_dir_all(temp.path().join("sub")).unwrap();
        fs::write(temp.path().join("sub/b.txt"), "123").unwrap();
        let (files, bytes) = validate_extracted_tree(temp.path()).unwrap();
        assert_eq!(files, 2);
        assert_eq!(bytes, 8);
        let target = temp.path().join("copy");
        copy_dir_all(&temp.path().join("sub"), &target).unwrap();
        assert_eq!(fs::read_to_string(target.join("b.txt")).unwrap(), "123");

        #[cfg(unix)]
        {
            let link_root = temp.path().join("links");
            fs::create_dir_all(&link_root).unwrap();
            std::os::unix::fs::symlink("/etc", link_root.join("escape")).unwrap();
            assert_eq!(
                validate_extracted_tree(&link_root)
                    .unwrap_err()
                    .body
                    .code
                    .as_deref(),
                Some("REMOTE_ARCHIVE_UNSAFE")
            );
        }
    }

    #[cfg(windows)]
    fn create_directory_alias(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .is_ok_and(|status| status.success())
            && fs::symlink_metadata(link).is_ok()
    }

    #[cfg(unix)]
    fn create_directory_alias(link: &Path, target: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    fn create_file_alias(link: &Path, target: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            false
        }
    }

    #[test]
    fn copy_dir_all_rejects_linked_targets_and_replaces_hardlinks_safely() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let source = root.join("source");
        fs::create_dir_all(source.join("nested")).unwrap();
        fs::write(source.join("nested/file.txt"), "incoming").unwrap();
        fs::write(source.join("plain.txt"), "fresh").unwrap();

        let normal = root.join("normal");
        fs::create_dir_all(normal.join("nested")).unwrap();
        fs::write(normal.join("plain.txt"), "old").unwrap();
        fs::write(normal.join("nested/file.txt"), "old nested").unwrap();
        copy_dir_all(&source, &normal).unwrap();
        assert_eq!(
            fs::read_to_string(normal.join("plain.txt")).unwrap(),
            "fresh"
        );
        assert_eq!(
            fs::read_to_string(normal.join("nested/file.txt")).unwrap(),
            "incoming"
        );
        assert!(fs::read_dir(&normal).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".agentsplit-fetch-")
        }));

        let outside = root.join("outside.txt");
        fs::write(&outside, "original").unwrap();
        let hard = root.join("hard");
        fs::create_dir_all(&hard).unwrap();
        fs::hard_link(&outside, hard.join("plain.txt")).unwrap();
        copy_dir_all(&source, &hard).unwrap();
        assert_eq!(fs::read_to_string(&outside).unwrap(), "original");
        assert_eq!(fs::read_to_string(hard.join("plain.txt")).unwrap(), "fresh");

        let outside_dir = root.join("outside-dir");
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(outside_dir.join("nested-placeholder"), "keep").unwrap();
        fs::create_dir_all(outside_dir.join("nested")).unwrap();
        fs::write(outside_dir.join("nested/file.txt"), "original").unwrap();
        let linked = root.join("linked");
        fs::create_dir_all(&linked).unwrap();
        assert!(create_directory_alias(
            &linked.join("nested"),
            &outside_dir.join("nested")
        ));
        assert!(copy_dir_all(&source, &linked).is_err());
        assert_eq!(
            fs::read_to_string(outside_dir.join("nested/file.txt")).unwrap(),
            "original"
        );

        let root_link = root.join("root-link");
        assert!(create_directory_alias(&root_link, &outside_dir));
        assert!(copy_dir_all(&source, &root_link).is_err());
        assert_eq!(
            fs::read_to_string(outside_dir.join("nested/file.txt")).unwrap(),
            "original"
        );

        let file_outside = root.join("file-outside.txt");
        fs::write(&file_outside, "original").unwrap();
        let file_link_dir = root.join("file-link");
        fs::create_dir_all(&file_link_dir).unwrap();
        if create_file_alias(&file_link_dir.join("plain.txt"), &file_outside) {
            assert!(copy_dir_all(&source, &file_link_dir).is_err());
            assert_eq!(fs::read_to_string(&file_outside).unwrap(), "original");
        }
    }

    #[test]
    fn cleans_local_output_paths() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("out");
        let resolved = clean_local_output_path(Some(&json!(target.to_string_lossy()))).unwrap();
        assert!(Path::new(&resolved).is_dir());
        assert!(
            clean_local_output_path(Some(&json!("relative/path")))
                .unwrap_err()
                .body
                .error
                .contains("绝对路径")
        );
        let file = temp.path().join("file.txt");
        fs::write(&file, "x").unwrap();
        assert!(
            clean_local_output_path(Some(&json!(file.to_string_lossy())))
                .unwrap_err()
                .body
                .error
                .contains("不是目录")
        );
        assert_eq!(
            clean_local_output_path(None).unwrap_err().body.error,
            "缺少本地输出目录 localPath"
        );
    }
}
