//! Remote project synchronization via git/tar archives over SSH/Docker.
//!
//! Legacy reference: `src/remote-sync.js` (sync route portion).
use crate::remote_command::{MAX_SYNC_TIMEOUT_MS, assert_remote_executable, clean_cwd};
use crate::remote_runtime::{
    RemoteLease, acquire_remote_slot, begin_remote_activity, finish_remote_activity,
    set_remote_health,
};
use crate::remote_ssh::{MAX_REMOTE_OUTPUT_BYTES, classify_remote_outcome, run_remote_binary};
use crate::remote_workspace_select::{normalize_selector, select_remote_workspace};
use crate::routes::{Output, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::io::AsyncReadExt;

pub(crate) const MAX_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;
const MAX_INCREMENTAL_FILES: usize = 4000;
const MAX_INCREMENTAL_CHANGED: usize = 300;
const MAX_INCREMENTAL_DELETED: usize = 500;
const MANIFEST_STABILITY_MS: i64 = 5000;
const MAX_REMOTE_SYNC_SCRIPT_CHARS: usize = 20000;
const ARCHIVE_TIMEOUT_MS: u64 = 60000;
pub(crate) const REMOTE_EXTRACT_TIMEOUT_MS: u64 = 180000;
const EXCLUDE_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "release",
    "dist",
    "build",
    ".cache",
    ".venv",
    "venv",
    "__pycache__",
    "tmp",
    ".pytest_cache",
    "coverage",
];
const PROTECTED_REMOTE_ROOTS: &[&str] = &[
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

static LOG_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.log\z").unwrap());
static MARKER_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{24}\z").unwrap());
static DESTINATION_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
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

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn locale_compare(left: &str, right: &str) -> std::cmp::Ordering {
    left.to_lowercase()
        .cmp(&right.to_lowercase())
        .then_with(|| left.cmp(right))
}

fn has_control(text: &str) -> bool {
    text.chars()
        .any(|ch| matches!(ch as u32, 0x00..=0x1f | 0x7f))
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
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

pub(crate) fn clean_sync_source(value: Option<&Value>) -> ApiResult<String> {
    if matches!(value, None | Some(Value::Null)) || value == Some(&Value::String(String::new())) {
        return Ok("auto".into());
    }
    let source = match value {
        Some(Value::String(text)) => text.trim().to_lowercase(),
        Some(other) => other.to_string().trim().to_lowercase(),
        None => String::new(),
    };
    if !matches!(source.as_str(), "auto" | "git" | "worktree") {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "source 必须是 auto / git / worktree",
        ));
    }
    Ok(source)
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

pub(crate) fn clean_local_project_path(value: Option<&Value>) -> ApiResult<String> {
    let Some(Value::String(raw)) = value else {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少本地项目路径 localPath",
        ));
    };
    let text = raw.trim();
    if text.is_empty() {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少本地项目路径 localPath",
        ));
    }
    if utf16_len(text) > 2048 || has_control(text) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "本地项目路径过长或包含非法字符",
        ));
    }
    if !is_absolute_local(text) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "本地项目路径必须是绝对路径",
        ));
    }
    match fs::metadata(text) {
        Ok(metadata) if metadata.is_dir() => Ok(path_text(&absolute_path(text))),
        Ok(_) => Err(error(400, "INVALID_ARGUMENTS", "本地项目路径必须是目录")),
        Err(_) => Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("本地项目目录不存在：{text}"),
        )),
    }
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn absolute_path(text: &str) -> PathBuf {
    let path = Path::new(text);
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn normalized_remote_path(value: &str) -> String {
    let raw = value.trim().replace('\\', "/");
    if raw.is_empty() {
        return String::new();
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let normalized = format!("/{}", parts.join("/"));
    if normalized == "/" {
        "/".into()
    } else {
        normalized.trim_end_matches('/').to_string()
    }
}

fn is_protected_remote_path(value: &str) -> bool {
    let target = normalized_remote_path(value);
    if target.is_empty() || target == "/" {
        return true;
    }
    if target == "/root" || target == "/home" {
        return false;
    }
    if target.starts_with("/home/") && !target["/home/".len()..].contains('/') {
        return false;
    }
    PROTECTED_REMOTE_ROOTS
        .iter()
        .any(|root| target == *root || target.starts_with(&format!("{root}/")))
}

fn assert_writable_remote_project_path(value: &str) -> ApiResult<String> {
    let target = normalized_remote_path(value);
    if target.is_empty() || !target.starts_with('/') || target == "/" {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "远端目标目录不能是根目录 /",
        ));
    }
    if is_protected_remote_path(&target) {
        return Err(error(
            403,
            "REMOTE_PATH_PROTECTED",
            format!("拒绝写入系统受保护目录：{target}"),
        ));
    }
    Ok(target)
}

pub(crate) fn clean_remote_project_path(
    value: Option<&Value>,
    fallback: &str,
) -> ApiResult<String> {
    let target = match value {
        None | Some(Value::Null) => Value::String(fallback.to_string()),
        Some(Value::String(text)) if text.is_empty() => Value::String(fallback.to_string()),
        Some(other) => other.clone(),
    };
    if !js_truthy(Some(&target)) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少远端项目路径；请设置工作区 remoteProjectPath 或传 remotePath",
        ));
    }
    let cleaned = clean_cwd(Some(&target))?;
    assert_writable_remote_project_path(&cleaned)
}

fn safe_relative_sync_path(file: &str) -> String {
    if file.is_empty()
        || file.starts_with('/')
        || (file.len() >= 2
            && file.as_bytes()[0].is_ascii_alphabetic()
            && file.as_bytes()[1] == b':')
        || file.contains('\0')
    {
        return String::new();
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in file.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return String::new();
                }
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return String::new();
    }
    parts.join("/")
}

fn destination_key(workspace: &Value, remote_path: &str) -> String {
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let target = [
        remote.get("kind").and_then(Value::as_str).unwrap_or(""),
        remote.get("host").and_then(Value::as_str).unwrap_or(""),
        remote
            .get("container")
            .and_then(Value::as_str)
            .unwrap_or(""),
        remote.get("user").and_then(Value::as_str).unwrap_or(""),
        &remote
            .get("port")
            .map(|value| match value {
                Value::Number(number) => number.to_string(),
                Value::String(text) => text.clone(),
                _ => String::new(),
            })
            .unwrap_or_default(),
        remote
            .get("identityFile")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ]
    .join("\0");
    sha256_hex(format!("{target}\0{remote_path}").as_bytes())[..32].to_string()
}

pub(crate) struct DestinationLease {
    key: String,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    wait_ms: u64,
}

impl DestinationLease {
    pub(crate) fn wait_ms(&self) -> u64 {
        self.wait_ms
    }
}

impl Drop for DestinationLease {
    fn drop(&mut self) {
        drop(self.guard.take());
        let mut locks = DESTINATION_LOCKS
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

pub(crate) async fn acquire_destination_lock(
    workspace: &Value,
    remote_path: &str,
    queue_timeout_ms: u64,
) -> ApiResult<DestinationLease> {
    let key = destination_key(workspace, remote_path);
    let mutex = {
        let mut locks = DESTINATION_LOCKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        Arc::clone(
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    };
    let started = std::time::Instant::now();
    let wait = Duration::from_millis(queue_timeout_ms.min(600_000));
    let guard = match tokio::time::timeout(wait, mutex.lock_owned()).await {
        Ok(guard) => guard,
        Err(_) => {
            let mut failure = error(
                429,
                "REMOTE_NODE_BUSY",
                "远程节点繁忙：1/1 正在运行，0 个排队",
            );
            failure.body.details = Some(json!({
                "workspaceId": workspace.get("id").cloned().unwrap_or(Value::Null),
                "active": 1, "maxConcurrent": 1, "queued": 0,
            }));
            return Err(failure);
        }
    };
    Ok(DestinationLease {
        key,
        guard: Some(guard),
        wait_ms: started.elapsed().as_millis() as u64,
    })
}

fn sync_cache_key(workspace: &Value, local_path: &str, remote_path: &str) -> String {
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let target = [
        workspace.get("id").and_then(Value::as_str).unwrap_or(""),
        remote.get("kind").and_then(Value::as_str).unwrap_or(""),
        remote.get("host").and_then(Value::as_str).unwrap_or(""),
        remote
            .get("container")
            .and_then(Value::as_str)
            .unwrap_or(""),
        remote.get("user").and_then(Value::as_str).unwrap_or(""),
        &remote
            .get("port")
            .map(|value| match value {
                Value::Number(number) => number.to_string(),
                Value::String(text) => text.clone(),
                _ => String::new(),
            })
            .unwrap_or_default(),
        remote
            .get("identityFile")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ]
    .join("\0");
    sha256_hex(format!("{target}\0{local_path}\0{remote_path}").as_bytes())[..32].to_string()
}

fn marker_path_for(workspace: &Value, remote_path: &str) -> String {
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let target = [
        remote.get("kind").and_then(Value::as_str).unwrap_or(""),
        remote.get("host").and_then(Value::as_str).unwrap_or(""),
        remote
            .get("container")
            .and_then(Value::as_str)
            .unwrap_or(""),
        remote.get("user").and_then(Value::as_str).unwrap_or(""),
        &remote
            .get("port")
            .map(|value| match value {
                Value::Number(number) => number.to_string(),
                Value::String(text) => text.clone(),
                _ => String::new(),
            })
            .unwrap_or_default(),
        remote
            .get("identityFile")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ]
    .join("\0");
    let key = sha256_hex(format!("{target}\0{remote_path}").as_bytes());
    format!("/tmp/.agentsplit-sync-{}.marker", &key[..32])
}

fn sync_cache_store(home: &Path) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(
        home.join("remote-sync-cache.json"),
        json!({"version": 1, "entries": {}}),
    );
    spec.version = Some(1);
    spec.validate = Some(Arc::new(|raw| {
        let Some(object) = raw.as_object() else {
            return Err(agentsplit_persistence::StoreError::new(
                "STORE_CORRUPT",
                500,
                "同步缓存文件结构不合法",
            ));
        };
        let Some(entries) = object.get("entries").and_then(Value::as_object) else {
            return Err(agentsplit_persistence::StoreError::new(
                "STORE_CORRUPT",
                500,
                "同步缓存文件结构不合法",
            ));
        };
        Ok(json!({"version": 1, "entries": entries.clone()}))
    }));
    JsonStore::new(spec).map_err(ApiError::from)
}

fn load_sync_cache(home: &Path) -> Value {
    if home.as_os_str().is_empty() {
        return json!({"version": 1, "entries": {}});
    }
    sync_cache_store(home)
        .and_then(|store| store.read().map_err(ApiError::from))
        .unwrap_or_else(|_| json!({"version": 1, "entries": {}}))
}

fn save_sync_cache_entry(home: &Path, key: &str, entry: Value) {
    if home.as_os_str().is_empty() {
        return;
    }
    if let Ok(store) = sync_cache_store(home) {
        let _ = store.update(|mut current| {
            let Some(object) = current.as_object_mut() else {
                return Ok(current);
            };
            let entries = object
                .entry("entries".to_string())
                .or_insert_with(|| json!({}));
            if let Some(entries) = entries.as_object_mut() {
                entries.insert(key.to_string(), entry);
            }
            Ok(current)
        });
    }
}

fn safe_rm_function() -> &'static str {
    "ag_safe_rm() {\n  for _p in \"$@\"; do\n    _a=${_p%/*}\n    [ \"$_a\" = \"$_p\" ] && _a=.\n    while [ \"$_a\" != \".\" ] && [ \"$_a\" != \"/\" ]; do\n      [ ! -L \"$_a\" ] || return 1\n      _n=${_a%/*}\n      [ \"$_n\" = \"$_a\" ] && break\n      _a=${_n:-.}\n    done\n    rm -f -- \"$_p\" || return 1\n  done\n}"
}

fn build_remote_sync_script(
    remote_path: &str,
    extract: bool,
    deletes: &[String],
    marker_path: &str,
    marker_id: &str,
    pending: &str,
    previous_id: &str,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !pending.is_empty() {
        parts.push(format!(
            "printf '%s\\n' {} > {}",
            shell_quote(pending),
            shell_quote(marker_path)
        ));
    } else {
        parts.push(format!("rm -f -- {}", shell_quote(marker_path)));
    }
    parts.push(format!("mkdir -p -- {}", shell_quote(remote_path)));
    parts.push("command -v tar >/dev/null 2>&1 || { printf '%s\\n' 'remote tar not found' >&2; exit 127; }".into());
    let mut prefix = String::new();
    if !deletes.is_empty() {
        let safe_deletes: Vec<String> = deletes
            .iter()
            .map(|file| safe_relative_sync_path(file))
            .filter(|file| !file.is_empty())
            .collect();
        if safe_deletes.len() == deletes.len() {
            prefix = format!("{}\n", safe_rm_function());
            let quoted: Vec<String> = safe_deletes.iter().map(|file| shell_quote(file)).collect();
            parts.push(format!(
                "cd -- {} && ag_safe_rm {}",
                shell_quote(remote_path),
                quoted.join(" ")
            ));
            let mut parent_dirs: BTreeMap<String, usize> = BTreeMap::new();
            for file in &safe_deletes {
                let mut dir: &str = file;
                while let Some(index) = dir.rfind('/') {
                    dir = &dir[..index];
                    if dir.is_empty() || dir == "." || dir == "/" {
                        break;
                    }
                    parent_dirs.insert(dir.to_string(), dir.split('/').count());
                }
            }
            if !parent_dirs.is_empty() {
                let mut ordered: Vec<(String, usize)> = parent_dirs.into_iter().collect();
                ordered.sort_by(|left, right| {
                    right
                        .1
                        .cmp(&left.1)
                        .then_with(|| locale_compare(&right.0, &left.0))
                });
                let dirs: Vec<String> = ordered.iter().map(|(dir, _)| shell_quote(dir)).collect();
                parts.push(format!(
                    "cd -- {} && {{ rmdir -- {} 2>/dev/null || true; }}",
                    shell_quote(remote_path),
                    dirs.join(" ")
                ));
            }
        }
    }
    if extract {
        parts.push(format!("tar -xzf - -C {}", shell_quote(remote_path)));
    }
    if !marker_path.is_empty() && !marker_id.is_empty() {
        let stamp = |id: &str| {
            shell_quote(&format!(
                "{}/.agentsplit-sync-{id}",
                remote_path.trim_end_matches('/')
            ))
        };
        parts.push(format!("mkdir -- {}", stamp(marker_id)));
        parts.push(format!(
            "printf '%s\\n' {} > {}",
            shell_quote(marker_id),
            shell_quote(marker_path)
        ));
        if MARKER_ID_RE.is_match(previous_id) {
            parts.push(format!(
                "{{ rmdir -- {} 2>/dev/null || true; }}",
                stamp(previous_id)
            ));
        }
    }
    format!("{prefix}{}", parts.join(" && "))
}

fn sync_scripts(
    remote_path: &str,
    deletes: &[String],
    extract: bool,
    marker_path: &str,
    marker_id: &str,
    previous_id: &str,
    pending: &str,
) -> ApiResult<Vec<String>> {
    #[allow(clippy::too_many_arguments)]
    fn append(
        batch: &[String],
        last: bool,
        out: &mut Vec<String>,
        remote_path: &str,
        extract: bool,
        marker_path: &str,
        marker_id: &str,
        previous_id: &str,
        pending: &str,
    ) -> ApiResult<()> {
        let script = build_remote_sync_script(
            remote_path,
            last && extract,
            batch,
            marker_path,
            if last { marker_id } else { "" },
            pending,
            previous_id,
        );
        if script.encode_utf16().count() <= MAX_REMOTE_SYNC_SCRIPT_CHARS {
            out.push(script);
            return Ok(());
        }
        if batch.len() < 2 {
            return Err(error(
                400,
                "REMOTE_SYNC_COMMAND_TOO_LONG",
                "远端同步脚本超过安全长度上限",
            ));
        }
        let middle = batch.len() / 2;
        append(
            &batch[..middle],
            false,
            out,
            remote_path,
            extract,
            marker_path,
            marker_id,
            previous_id,
            pending,
        )?;
        append(
            &batch[middle..],
            last,
            out,
            remote_path,
            extract,
            marker_path,
            marker_id,
            previous_id,
            pending,
        )
    }
    let mut scripts = Vec::new();
    let total = deletes.len().max(1);
    let mut index = 0;
    while index < total {
        let end = (index + MAX_INCREMENTAL_DELETED).min(deletes.len());
        let batch: Vec<String> = if deletes.is_empty() {
            Vec::new()
        } else {
            deletes[index..end].to_vec()
        };
        append(
            &batch,
            end >= deletes.len(),
            &mut scripts,
            remote_path,
            extract,
            marker_path,
            marker_id,
            previous_id,
            pending,
        )?;
        index += MAX_INCREMENTAL_DELETED;
    }
    if scripts.is_empty() {
        append(
            &[],
            true,
            &mut scripts,
            remote_path,
            extract,
            marker_path,
            marker_id,
            previous_id,
            pending,
        )?;
    }
    Ok(scripts)
}

#[derive(Debug)]
pub(crate) struct LocalCaptureError {
    pub(crate) status: Option<u16>,
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

fn capture_api_error(failure: LocalCaptureError) -> ApiError {
    match failure.status {
        Some(status) => ApiError::new(status, failure.code, failure.message),
        None => error(
            500,
            "REMOTE_SYNC_ARCHIVE_FAILED",
            format!("本地快照创建失败：{}", failure.message),
        ),
    }
}

pub(crate) async fn capture_local_binary(
    executable: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout_ms: u64,
    max_bytes: usize,
) -> Result<Vec<u8>, LocalCaptureError> {
    let empty_env = HashMap::new();
    let (program, arguments, verbatim) =
        crate::open_file::resolve_command_invocation(executable, args, &empty_env);
    let mut command = tokio::process::Command::new(&program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if verbatim && !arguments.is_empty() {
            command.args(&arguments[..arguments.len() - 1]);
            command.as_std_mut().raw_arg(arguments.last().unwrap());
        } else {
            command.args(&arguments);
        }
        command.creation_flags(0x08000000);
    }
    #[cfg(not(windows))]
    {
        let _ = verbatim;
        command.args(&arguments);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|failure| LocalCaptureError {
        status: None,
        code: "CAPTURE_FAILED",
        message: failure.to_string(),
    })?;
    let mut stdout = child.stdout.take().expect("stdout piped");
    let mut stderr = child.stderr.take().expect("stderr piped");
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut out_buf = [0u8; 8192];
    let mut err_buf = [0u8; 8192];
    let mut out_done = false;
    let mut err_done = false;
    let mut status = None;
    let mut timed_out = false;
    let mut too_large = false;
    loop {
        if status.is_some() && out_done && err_done {
            break;
        }
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => { timed_out = true; break; }
            read = stdout.read(&mut out_buf), if !out_done => {
                match read { Ok(0)=>out_done=true, Ok(n)=> { out.extend_from_slice(&out_buf[..n]); if out.len()>max_bytes { too_large=true; break; } }, Err(_)=>out_done=true }
            }
            read = stderr.read(&mut err_buf), if !err_done => {
                match read { Ok(0)=>err_done=true, Ok(n)=> { if err.len()<16000 { let take=n.min(16000-err.len()); err.extend_from_slice(&err_buf[..take]); } }, Err(_)=>err_done=true }
            }
            result = child.wait(), if status.is_none() => { status=Some(result); }
        }
    }
    if timed_out || too_large {
        if let Some(pid) = child.id() {
            #[cfg(windows)]
            {
                let _ = std::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
            #[cfg(not(windows))]
            {
                let _ = std::process::Command::new("kill")
                    .args(["-KILL", &format!("-{pid}")])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    if timed_out {
        return Err(LocalCaptureError {
            status: None,
            code: "ETIMEDOUT",
            message: format!("本地归档超时（{timeout_ms}ms）"),
        });
    }
    if too_large {
        return Err(LocalCaptureError {
            status: Some(413),
            code: "REMOTE_SYNC_TOO_LARGE",
            message: format!("同步归档超过 {} MiB 上限", MAX_ARCHIVE_BYTES / 1024 / 1024),
        });
    }
    let code = status
        .and_then(|result| result.ok())
        .and_then(|exit| exit.code());
    if code == Some(0) {
        return Ok(out);
    }
    let stderr_text = String::from_utf8_lossy(&err).trim().to_string();
    Err(LocalCaptureError {
        status: None,
        code: "COMMAND_FAILED",
        message: if stderr_text.is_empty() {
            format!(
                "本地归档命令失败（退出码 {}）",
                code.map_or("null".into(), |value| value.to_string())
            )
        } else {
            stderr_text
        },
    })
}

struct GitInfo {
    is_repo: bool,
    commit: Option<String>,
    dirty: bool,
}

async fn git_info(local_path: &str) -> GitInfo {
    let runner = crate::agents::AgentRunner::Default;
    let head = crate::agents::run_command(
        Path::new("git"),
        &[
            "-C".into(),
            local_path.to_string(),
            "rev-parse".into(),
            "HEAD".into(),
        ],
        10_000,
        &runner,
    )
    .await;
    if head.code != 0 {
        return GitInfo {
            is_repo: false,
            commit: None,
            dirty: false,
        };
    }
    let status = crate::agents::run_command(
        Path::new("git"),
        &[
            "-C".into(),
            local_path.to_string(),
            "status".into(),
            "--porcelain".into(),
        ],
        10_000,
        &runner,
    )
    .await;
    if status.code != 0 {
        return GitInfo {
            is_repo: false,
            commit: None,
            dirty: false,
        };
    }
    GitInfo {
        is_repo: true,
        commit: Some(head.stdout.trim().to_string()),
        dirty: !status.stdout.trim().is_empty(),
    }
}

async fn git_diff_changed(
    local_path: &str,
    from_commit: &str,
    to_commit: &str,
) -> ApiResult<(Vec<String>, Vec<String>)> {
    let outcome = crate::agents::run_command(
        Path::new("git"),
        &[
            "-C".into(),
            local_path.to_string(),
            "diff".into(),
            "--relative".into(),
            "--name-status".into(),
            "--no-renames".into(),
            "-z".into(),
            from_commit.into(),
            to_commit.into(),
            "--".into(),
            ".".into(),
        ],
        15_000,
        &crate::agents::AgentRunner::Default,
    )
    .await;
    if outcome.code != 0 {
        return Err(error(
            500,
            "GIT_DIFF_FAILED",
            outcome.error.unwrap_or_else(|| "git diff failed".into()),
        ));
    }
    let parts: Vec<&str> = outcome
        .stdout
        .split('\0')
        .filter(|part| !part.is_empty())
        .collect();
    let mut changed = Vec::new();
    let mut deleted = Vec::new();
    let mut seen_changed = HashSet::new();
    let mut seen_deleted = HashSet::new();
    let mut index = 0;
    while index + 1 < parts.len() {
        let status = parts[index];
        let file = safe_relative_sync_path(parts[index + 1]);
        if !file.is_empty() {
            if status == "D" {
                if seen_deleted.insert(file.clone()) {
                    deleted.push(file);
                }
            } else if seen_changed.insert(file.clone()) {
                changed.push(file);
            }
        }
        index += 2;
    }
    Ok((changed, deleted))
}

fn hash_file(file: &Path) -> std::io::Result<String> {
    let mut handle = fs::File::open(file)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = handle.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

struct Manifest {
    files: Map<String, Value>,
    stats: Map<String, Value>,
}

fn file_mode(metadata: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        format!("{:o}", metadata.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        if metadata.permissions().readonly() {
            "444".into()
        } else {
            "666".into()
        }
    }
}

fn collect_manifest(local_path: &str, previous: Option<&Value>) -> Option<Manifest> {
    let previous_files = previous
        .and_then(|entry| entry.get("manifest"))
        .and_then(|manifest| manifest.as_object());
    let previous_stats = previous
        .and_then(|entry| entry.get("stats"))
        .and_then(|stats| stats.as_object());
    let saved_at = previous
        .and_then(|entry| entry.get("updatedAt"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let reuse_stable = saved_at > 0.0 && now_ms() as f64 - saved_at > MANIFEST_STABILITY_MS as f64;
    let mut files = Map::new();
    let mut stats = Map::new();
    let mut count = 0usize;
    let mut stack = vec![String::new()];
    while let Some(rel_dir) = stack.pop() {
        let dir = if rel_dir.is_empty() {
            PathBuf::from(local_path)
        } else {
            Path::new(local_path).join(&rel_dir)
        };
        let entries = fs::read_dir(&dir).ok()?;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if EXCLUDE_NAMES.contains(&name.as_str()) || LOG_SUFFIX_RE.is_match(&name) {
                continue;
            }
            let rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                count += 1;
                if count > MAX_INCREMENTAL_FILES {
                    return None;
                }
                let target = fs::read_link(&path).ok()?;
                files.insert(
                    rel,
                    Value::String(format!("link:{}", target.to_string_lossy())),
                );
                continue;
            }
            if file_type.is_dir() {
                stack.push(rel);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            count += 1;
            if count > MAX_INCREMENTAL_FILES {
                return None;
            }
            let metadata = fs::metadata(&path).ok()?;
            let mode = file_mode(&metadata);
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs_f64() * 1000.0)
                .unwrap_or(0.0);
            let created = metadata
                .created()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs_f64() * 1000.0)
                .unwrap_or(modified);
            let stat_key = format!("{mode}:{}:{modified}:{created}:0", metadata.len());
            stats.insert(rel.clone(), Value::String(stat_key.clone()));
            let same_stat = previous_stats
                .and_then(|map| map.get(&rel))
                .and_then(Value::as_str)
                == Some(stat_key.as_str())
                && previous_files
                    .and_then(|map| map.get(&rel))
                    .is_some_and(Value::is_string);
            if same_stat
                && reuse_stable
                && let Some(value) = previous_files.and_then(|map| map.get(&rel))
            {
                files.insert(rel, value.clone());
                continue;
            }
            let hash = hash_file(&path).ok()?;
            files.insert(rel, Value::String(format!("{mode}:{hash}")));
        }
    }
    Some(Manifest { files, stats })
}

fn diff_manifests(
    previous: &Map<String, Value>,
    next: &Map<String, Value>,
) -> (Vec<String>, Vec<String>) {
    let mut changed = Vec::new();
    let mut deleted = Vec::new();
    for (file, hash) in next {
        if previous.get(file) != Some(hash) {
            changed.push(file.clone());
        }
    }
    for file in previous.keys() {
        if !next.contains_key(file) {
            deleted.push(file.clone());
        }
    }
    changed.sort();
    deleted.sort();
    (changed, deleted)
}

async fn build_archive(
    local_path: &str,
    mode: &str,
    git: &GitInfo,
) -> ApiResult<(Vec<u8>, String, Option<String>, bool)> {
    if mode == "git" {
        let commit = git.commit.clone().unwrap_or_default();
        let archive = capture_local_binary(
            "git",
            &[
                "-C".into(),
                local_path.to_string(),
                "archive".into(),
                "--format=tar.gz".into(),
                commit.clone(),
            ],
            None,
            ARCHIVE_TIMEOUT_MS,
            MAX_ARCHIVE_BYTES,
        )
        .await
        .map_err(capture_api_error)?;
        return Ok((archive, "git".into(), Some(commit), false));
    }
    let mut args = vec!["-czf".to_string(), "-".to_string()];
    for name in EXCLUDE_NAMES {
        args.push(format!("--exclude={name}"));
    }
    args.push("--exclude=*.log".into());
    args.push("-C".into());
    args.push(local_path.to_string());
    args.push(".".into());
    let archive = capture_local_binary("tar", &args, None, ARCHIVE_TIMEOUT_MS, MAX_ARCHIVE_BYTES)
        .await
        .map_err(capture_api_error)?;
    Ok((
        archive,
        "worktree".into(),
        git.commit.clone(),
        if git.is_repo { git.dirty } else { true },
    ))
}

async fn read_remote_marker(
    workspace: &Value,
    remote_path: &str,
    marker_path: &str,
    env: &HashMap<String, String>,
    previous_id: &str,
) -> ApiResult<String> {
    if !MARKER_ID_RE.is_match(previous_id) {
        return Ok(String::new());
    }
    let script = [
        format!("[ -d {} ] || exit 0", shell_quote(remote_path)),
        format!(
            "[ -d {} ] || exit 0",
            shell_quote(&format!(
                "{}/.agentsplit-sync-{previous_id}",
                remote_path.trim_end_matches('/')
            ))
        ),
        format!("cat -- {} 2>/dev/null || true", shell_quote(marker_path)),
    ]
    .join(" && ");
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let result = run_remote_binary(&remote, &script, env, None, 10_000, 4096).await;
    if !result.ok {
        return Err(error(
            502,
            "REMOTE_SYNC_MARKER_FAILED",
            "无法读取远端同步标记，请重试",
        ));
    }
    Ok(truncate_utf16(result.stdout.trim(), 128))
}

fn update_health_failure(
    workspace: &Value,
    result: &crate::remote_ssh::RemoteOutcome,
    error_message: &str,
) {
    let kind = classify_remote_outcome(result);
    if !matches!(kind, "auth" | "network" | "hostkey") {
        return;
    }
    let health_error = if !error_message.is_empty() {
        error_message.to_string()
    } else if !result.stderr.is_empty() {
        result.stderr.clone()
    } else {
        kind.to_string()
    };
    set_remote_health(
        workspace.get("id").and_then(Value::as_str).unwrap_or(""),
        &json!({"status": "unhealthy", "error": health_error, "failureKind": kind}),
    );
}

pub(crate) struct SyncOptions<'a> {
    pub(crate) state: &'a AppState,
    pub(crate) env: &'a HashMap<String, String>,
    pub(crate) workspace: &'a Value,
    pub(crate) local_path: &'a str,
    pub(crate) remote_path: Option<&'a Value>,
    pub(crate) source: &'a str,
    pub(crate) incremental: bool,
    pub(crate) queue_timeout_ms: u64,
    pub(crate) destination_locked: bool,
}

pub(crate) async fn sync_remote_workspace(options: SyncOptions<'_>) -> ApiResult<Value> {
    let SyncOptions {
        state,
        env,
        workspace,
        local_path,
        remote_path,
        source,
        incremental,
        queue_timeout_ms,
        destination_locked,
    } = options;
    assert_remote_executable(workspace)?;
    let resolved_local = clean_local_project_path(Some(&json!(local_path)))?;
    let fallback_remote = workspace
        .get("remoteProjectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let resolved_remote = clean_remote_project_path(remote_path, fallback_remote)?;
    let source = clean_sync_source(Some(&json!(source)))?;
    let destination = if destination_locked {
        None
    } else {
        Some(acquire_destination_lock(workspace, &resolved_remote, queue_timeout_ms).await?)
    };
    let lock_wait_ms = destination.as_ref().map_or(0, DestinationLease::wait_ms);
    let remaining_queue = queue_timeout_ms.saturating_sub(lock_wait_ms);
    let workspace_id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
    let mut lease: RemoteLease = acquire_remote_slot(
        workspace_id,
        workspace.get("maxConcurrent"),
        Some(remaining_queue as f64),
    )
    .await?;
    lease.add_queued_ms(lock_wait_ms);
    let activity = begin_remote_activity(
        workspace_id,
        "sync",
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
    let outcome = sync_inner(
        state,
        env,
        workspace,
        &resolved_local,
        &resolved_remote,
        &source,
        incremental,
        &mut lease,
        started,
    )
    .await;
    match outcome {
        Ok((response, success, timed_out)) => {
            finish_remote_activity(
                workspace_id,
                &activity_id,
                &json!({
                    "ok": success,
                    "exitCode": response.get("exitCode").cloned().unwrap_or(json!(0)),
                    "timedOut": timed_out,
                    "error": response.get("error").cloned().unwrap_or(Value::Null),
                }),
            );
            lease.release();
            drop(destination);
            Ok(response)
        }
        Err(failure) => {
            finish_remote_activity(
                workspace_id,
                &activity_id,
                &json!({"ok": false, "exitCode": null, "error": failure.body.error}),
            );
            lease.release();
            drop(destination);
            Err(failure)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn sync_inner(
    state: &AppState,
    env: &HashMap<String, String>,
    workspace: &Value,
    resolved_local: &str,
    resolved_remote: &str,
    source: &str,
    incremental: bool,
    lease: &mut RemoteLease,
    started: i64,
) -> ApiResult<(Value, bool, bool)> {
    let git = git_info(resolved_local).await;
    let wants_worktree = source == "worktree";
    if source == "git" && !git.is_repo {
        return Err(error(
            400,
            "REMOTE_SYNC_NOT_GIT",
            "所选本地目录不是 Git 仓库，无法使用 git 归档",
        ));
    }
    let mut mode = if git.is_repo && !git.dirty && !wants_worktree {
        "git".to_string()
    } else {
        "worktree".to_string()
    };
    let cache = load_sync_cache(&state.config.home);
    let key = sync_cache_key(workspace, resolved_local, resolved_remote);
    let marker_path = marker_path_for(workspace, resolved_remote);
    let mut previous = cache
        .get("entries")
        .and_then(|entries| entries.get(&key))
        .cloned();
    let mut recovering = false;
    if incremental && let Some(entry) = previous.clone() {
        let marker = entry.get("marker").and_then(Value::as_str).unwrap_or("");
        if marker.is_empty() {
            previous = None;
        } else {
            let remote_marker =
                read_remote_marker(workspace, resolved_remote, &marker_path, env, marker).await?;
            recovering = remote_marker == format!("pending-{marker}");
            if !recovering && remote_marker != marker {
                previous = None;
            }
        }
    }
    let mut archive: Vec<u8> = Vec::new();
    let mut commit = if git.is_repo {
        git.commit.clone()
    } else {
        None
    };
    let mut dirty = if mode.as_str() == "worktree" {
        if git.is_repo { git.dirty } else { true }
    } else {
        false
    };
    let mut changed_files: Vec<String> = Vec::new();
    let mut deleted_files: Vec<String> = Vec::new();
    let mut incremental_used = false;
    let manifest = if mode.as_str() == "worktree" {
        collect_manifest(resolved_local, previous.as_ref())
    } else {
        None
    };
    let mut skipped = false;
    if incremental && let Some(previous_entry) = previous.as_ref() {
        if mode.as_str() == "git"
            && previous_entry.get("mode").and_then(Value::as_str) == Some("git")
            && let Some(previous_commit) = previous_entry.get("commit").and_then(Value::as_str)
            && let Some(current_commit) = git.commit.as_deref()
        {
            if previous_commit == current_commit {
                skipped = !recovering;
            } else {
                match git_diff_changed(resolved_local, previous_commit, current_commit).await {
                    Ok((changed, deleted)) => {
                        changed_files = changed;
                        deleted_files = deleted;
                        if !recovering && changed_files.len() <= MAX_INCREMENTAL_CHANGED {
                            let captured = if changed_files.is_empty() {
                                Ok(Vec::new())
                            } else {
                                let mut args = vec![
                                    "-C".to_string(),
                                    resolved_local.to_string(),
                                    "--literal-pathspecs".into(),
                                    "archive".into(),
                                    "--format=tar.gz".into(),
                                    current_commit.to_string(),
                                    "--".into(),
                                ];
                                args.extend(changed_files.iter().cloned());
                                capture_local_binary(
                                    "git",
                                    &args,
                                    None,
                                    ARCHIVE_TIMEOUT_MS,
                                    MAX_ARCHIVE_BYTES,
                                )
                                .await
                            };
                            match captured {
                                Ok(bytes) => {
                                    archive = bytes;
                                    incremental_used = true;
                                }
                                Err(_) => {
                                    incremental_used = false;
                                    archive.clear();
                                }
                            }
                        }
                    }
                    Err(failure) => {
                        if recovering {
                            return Err(failure);
                        }
                        incremental_used = false;
                        archive.clear();
                    }
                }
            }
        } else if mode.as_str() == "worktree"
            && previous_entry.get("mode").and_then(Value::as_str) == Some("worktree")
            && let Some(previous_manifest) =
                previous_entry.get("manifest").and_then(Value::as_object)
            && let Some(manifest) = manifest.as_ref()
        {
            let (changed, deleted) = diff_manifests(previous_manifest, &manifest.files);
            changed_files = changed;
            deleted_files = deleted;
            if changed_files.is_empty() && deleted_files.is_empty() {
                skipped = !recovering;
            } else if !recovering && changed_files.len() <= MAX_INCREMENTAL_CHANGED {
                let safe_changed: Vec<String> = changed_files
                    .iter()
                    .map(|file| safe_relative_sync_path(file))
                    .filter(|file| !file.is_empty())
                    .collect();
                if safe_changed.len() == changed_files.len() {
                    archive = if safe_changed.is_empty() {
                        Vec::new()
                    } else {
                        let mut args = vec![
                            "-czf".to_string(),
                            "-".into(),
                            "-C".into(),
                            resolved_local.to_string(),
                            "--".into(),
                        ];
                        args.extend(safe_changed);
                        capture_local_binary(
                            "tar",
                            &args,
                            None,
                            ARCHIVE_TIMEOUT_MS,
                            MAX_ARCHIVE_BYTES,
                        )
                        .await
                        .map_err(capture_api_error)?
                    };
                    incremental_used = true;
                }
            }
        }
    }
    if recovering {
        let previous_mode = previous
            .as_ref()
            .and_then(|entry| entry.get("mode"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if mode.as_str() != previous_mode || (mode.as_str() == "worktree" && manifest.is_none()) {
            return Err(error(
                409,
                "REMOTE_SYNC_RECOVERY_FAILED",
                "上次同步未完成，请恢复原同步模式及可读取的项目清单后重试",
            ));
        }
    }
    if skipped {
        return Ok((
            json!({
                "ok": true,
                "skipped": true,
                "incremental": true,
                "workspace": crate::remote_command::describe_remote_workspace(workspace),
                "localPath": resolved_local,
                "remotePath": resolved_remote,
                "source": mode,
                "commit": commit,
                "dirty": dirty,
                "changedFiles": [],
                "deletedFiles": [],
                "archiveBytes": 0,
                "durationMs": (now_ms() - started).max(0),
                "queueWaitMs": lease.queued_ms(),
            }),
            true,
            false,
        ));
    }
    if !incremental_used {
        let (full_archive, full_mode, full_commit, full_dirty) =
            build_archive(resolved_local, &mode, &git).await?;
        archive = full_archive;
        mode = full_mode;
        commit = full_commit;
        dirty = full_dirty;
    }
    if let Some(manifest) = &manifest {
        let current = collect_manifest(resolved_local, None);
        let same = current
            .as_ref()
            .is_some_and(|other| other.files == manifest.files && other.stats == manifest.stats);
        if !same {
            return Err(error(
                409,
                "REMOTE_SYNC_SOURCE_CHANGED",
                "归档期间项目文件发生变化，请重试同步",
            ));
        }
    }
    if archive.len() > MAX_ARCHIVE_BYTES {
        return Err(error(
            413,
            "REMOTE_SYNC_TOO_LARGE",
            format!("同步归档超过 {} MiB 上限", MAX_ARCHIVE_BYTES / 1024 / 1024),
        ));
    }
    let deletes: Vec<String> = deleted_files
        .iter()
        .map(|file| safe_relative_sync_path(file))
        .filter(|file| !file.is_empty())
        .collect();
    if deletes.len() != deleted_files.len() {
        return Err(error(
            400,
            "REMOTE_SYNC_INVALID_PATH",
            "增量同步包含无法安全表示的远端路径，已取消本次同步",
        ));
    }
    let marker_id = uuid::Uuid::new_v4().simple().to_string()[..24].to_string();
    let can_replay = incremental
        && previous.as_ref().is_some_and(|entry| {
            entry.get("mode").and_then(Value::as_str) == Some(mode.as_str())
                && if mode == "git" {
                    entry
                        .get("commit")
                        .and_then(Value::as_str)
                        .is_some_and(|commit| !commit.is_empty())
                } else {
                    entry
                        .get("manifest")
                        .is_some_and(|manifest| manifest.is_object())
                        && manifest.is_some()
                }
        });
    let previous_marker = previous
        .as_ref()
        .and_then(|entry| entry.get("marker"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let pending = if can_replay && !previous_marker.is_empty() {
        format!("pending-{previous_marker}")
    } else {
        String::new()
    };
    let scripts = sync_scripts(
        resolved_remote,
        &deletes,
        !archive.is_empty(),
        &marker_path,
        &marker_id,
        previous_marker,
        &pending,
    )?;
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let mut result = None;
    for (index, script) in scripts.iter().enumerate() {
        let input = if index == scripts.len() - 1 {
            archive.as_slice()
        } else {
            &[]
        };
        let outcome = run_remote_binary(
            &remote,
            script,
            env,
            Some(input),
            REMOTE_EXTRACT_TIMEOUT_MS,
            MAX_REMOTE_OUTPUT_BYTES,
        )
        .await;
        let ok = outcome.ok;
        result = Some(outcome);
        if !ok {
            break;
        }
    }
    let result = result.expect("at least one script");
    let duration_ms = (now_ms() - started).max(0);
    let failure_kind = if result.ok {
        None
    } else {
        Some(classify_remote_outcome(&result))
    };
    let error_text = if result.ok {
        String::new()
    } else {
        let raw = if !result.stderr.is_empty() {
            result.stderr.as_str()
        } else if !result.message.is_empty() {
            result.message.as_str()
        } else {
            "remote sync failed"
        };
        truncate_utf16(raw.trim(), 300)
    };
    let mut response = Map::new();
    response.insert("ok".into(), json!(result.ok));
    response.insert("skipped".into(), json!(false));
    response.insert("incremental".into(), json!(incremental_used));
    response.insert(
        "workspace".into(),
        crate::remote_command::describe_remote_workspace(workspace),
    );
    response.insert("localPath".into(), json!(resolved_local));
    response.insert("remotePath".into(), json!(resolved_remote));
    response.insert("source".into(), json!(mode.as_str()));
    response.insert("commit".into(), json!(commit));
    response.insert("dirty".into(), json!(dirty));
    response.insert(
        "changedFiles".into(),
        if incremental_used {
            json!(changed_files.len())
        } else {
            Value::Null
        },
    );
    response.insert(
        "deletedFiles".into(),
        if incremental_used || !deletes.is_empty() {
            json!(deletes.len())
        } else {
            Value::Null
        },
    );
    response.insert("archiveBytes".into(), json!(archive.len()));
    response.insert("durationMs".into(), json!(duration_ms));
    response.insert("queueWaitMs".into(), json!(lease.queued_ms()));
    response.insert(
        "exitCode".into(),
        if result.ok {
            json!(0)
        } else {
            result.code.map_or(Value::Null, |value| json!(value))
        },
    );
    if !result.ok {
        response.insert("stderr".into(), json!(result.stderr));
        response.insert("failureKind".into(), json!(failure_kind.unwrap_or("exit")));
        response.insert("error".into(), json!(error_text));
    }
    if !result.ok {
        update_health_failure(workspace, &result, &error_text);
    }
    if result.ok {
        let mut entry = Map::new();
        entry.insert("mode".into(), json!(mode.as_str()));
        entry.insert(
            "commit".into(),
            if mode.as_str() == "git" {
                json!(commit)
            } else {
                if git.is_repo {
                    json!(git.commit)
                } else {
                    Value::Null
                }
            },
        );
        entry.insert("localPath".into(), json!(resolved_local));
        entry.insert("remotePath".into(), json!(resolved_remote));
        entry.insert("marker".into(), json!(marker_id));
        entry.insert("updatedAt".into(), json!(now_ms()));
        if mode.as_str() == "worktree"
            && let Some(manifest) = manifest
        {
            entry.insert("manifest".into(), Value::Object(manifest.files));
            entry.insert("stats".into(), Value::Object(manifest.stats));
        }
        save_sync_cache_entry(&state.config.home, &key, Value::Object(entry));
    }
    Ok((Value::Object(response), result.ok, result.timed_out))
}

async fn handle_sync(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &crate::remote_ssh::RemoteRunner<'_>,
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
    let kind = workspace
        .get("remote")
        .and_then(|remote| remote.get("kind"))
        .and_then(Value::as_str);
    if !matches!(kind, Some("ssh" | "docker")) {
        return Err(error(
            400,
            "REMOTE_TYPE_UNSUPPORTED",
            "remote_sync 仅支持 SSH 或 Linux Docker 工作区",
        ));
    }
    let source = clean_sync_source(body.get("source"))?;
    let local_path = match body.get("localPath").filter(|value| js_truthy(Some(value))) {
        Some(value) => value.clone(),
        None => workspace
            .get("localProjectPath")
            .cloned()
            .unwrap_or(Value::Null),
    };
    if !js_truthy(Some(&local_path)) {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "缺少 localPath；请在请求中传入或配置工作区 localProjectPath",
        ));
    }
    let local_text = local_path.as_str().unwrap_or("");
    clean_local_project_path(Some(&local_path))?;
    let queue_timeout_ms = crate::remote_command::clean_queue_timeout(body.get("queueTimeoutMs"))?;
    let _ = MAX_SYNC_TIMEOUT_MS;
    let result = sync_remote_workspace(SyncOptions {
        state,
        env,
        workspace: &workspace,
        local_path: local_text,
        remote_path: body.get("remotePath"),
        source: &source,
        incremental: body.get("incremental") != Some(&Value::Bool(false)),
        queue_timeout_ms,
        destination_locked: false,
    })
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
    runner: &crate::remote_ssh::RemoteRunner<'_>,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-sync" {
        return None;
    }
    if *method != Method::POST {
        return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
    }
    Some(handle_sync(state, body, env, runner).await.map(ok))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let env: HashMap<String, String> = std::env::vars().collect();
    handle_with_runner(
        state,
        method,
        path,
        body,
        &env,
        &crate::remote_ssh::RemoteRunner::Default,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use std::process::Command as ProcessCommand;

    fn git(cwd: &Path, args: &[&str]) {
        let output = ProcessCommand::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git command");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn test_state(temp: &tempfile::TempDir) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let config = ServerConfig {
            cwd: project,
            home,
            ..ServerConfig::default()
        };
        AppState::new(config).unwrap()
    }

    #[test]
    fn validates_sync_source_and_paths() {
        assert_eq!(clean_sync_source(None).unwrap(), "auto");
        assert_eq!(clean_sync_source(Some(&json!("GIT"))).unwrap(), "git");
        assert!(clean_sync_source(Some(&json!("bad"))).is_err());
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("proj");
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            clean_local_project_path(Some(&json!(dir.to_string_lossy()))).unwrap(),
            dir.to_string_lossy()
        );
        assert!(
            clean_local_project_path(Some(&json!("relative/path")))
                .unwrap_err()
                .body
                .error
                .contains("本地项目路径必须是绝对路径")
        );
        assert!(
            clean_local_project_path(Some(&json!(temp.path().join("missing").to_string_lossy())))
                .is_err()
        );
        assert_eq!(
            clean_remote_project_path(Some(&json!("/srv/app/./sub")), "").unwrap(),
            "/srv/app/sub"
        );
        assert_eq!(
            clean_remote_project_path(None, "/fallback").unwrap(),
            "/fallback"
        );
        assert!(clean_remote_project_path(Some(&json!("/")), "").is_err());
        assert!(clean_remote_project_path(Some(&json!("relative")), "").is_err());
        assert!(clean_remote_project_path(Some(&json!("/etc")), "").is_err());
        assert!(clean_remote_project_path(Some(&json!("")), "").is_err());
        let _ = test_state(&temp);
    }

    #[test]
    fn builds_sync_scripts_with_markers_deletes_and_batching() {
        let script = build_remote_sync_script(
            "/srv/app",
            true,
            &["src/old.js".into(), "docs/a/b.txt".into()],
            "/tmp/marker",
            "0123456789abcdef01234567",
            "",
            "aaaaaaaaaaaaaaaaaaaaaaaa",
        );
        assert!(script.contains("ag_safe_rm()"));
        assert!(script.contains("ag_safe_rm 'src/old.js' 'docs/a/b.txt'"));
        assert!(script.contains("rmdir -- 'docs/a' 'src' 'docs' 2>/dev/null || true"));
        assert!(script.contains("tar -xzf - -C '/srv/app'"));
        assert!(script.contains("mkdir -- '/srv/app/.agentsplit-sync-0123456789abcdef01234567'"));
        assert!(script.contains("printf '%s\\n' '0123456789abcdef01234567' > '/tmp/marker'"));
        assert!(script.contains(
            "rmdir -- '/srv/app/.agentsplit-sync-aaaaaaaaaaaaaaaaaaaaaaaa' 2>/dev/null || true"
        ));
        let pending_script = build_remote_sync_script(
            "/srv/app",
            false,
            &[],
            "/tmp/marker",
            "0123456789abcdef01234567",
            "pending-aaaaaaaaaaaaaaaaaaaaaaaa",
            "aaaaaaaaaaaaaaaaaaaaaaaa",
        );
        assert!(
            pending_script
                .contains("printf '%s\\n' 'pending-aaaaaaaaaaaaaaaaaaaaaaaa' > '/tmp/marker'")
        );
        let scripts = sync_scripts(
            "/srv/app",
            &[],
            true,
            "/tmp/marker",
            "0123456789abcdef01234567",
            "",
            "",
        )
        .unwrap();
        assert_eq!(scripts.len(), 1);
        let many: Vec<String> = (0..1200)
            .map(|index| format!("dir/file-{index:04}.txt"))
            .collect();
        let scripts = sync_scripts(
            "/srv/app",
            &many,
            true,
            "/tmp/marker",
            "0123456789abcdef01234567",
            "",
            "",
        )
        .unwrap();
        assert!(scripts.len() >= 3);
    }

    #[test]
    fn collects_manifests_with_hashes_and_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.txt"), "hello").unwrap();
        fs::write(root.join("debug.log"), "ignored").unwrap();
        let manifest = collect_manifest(root.to_str().unwrap(), None).unwrap();
        assert!(manifest.files.contains_key("src/a.txt"));
        assert!(!manifest.files.contains_key("debug.log"));
        let hash = manifest
            .files
            .get("src/a.txt")
            .and_then(Value::as_str)
            .unwrap();
        assert!(hash.ends_with(&sha256_hex(b"hello")));
        let previous = json!({
            "mode": "worktree",
            "manifest": manifest.files,
            "stats": manifest.stats,
            "updatedAt": now_ms() - 10000,
        });
        let reused = collect_manifest(root.to_str().unwrap(), Some(&previous)).unwrap();
        assert_eq!(
            reused.files.get("src/a.txt"),
            manifest.files.get("src/a.txt")
        );
    }

    #[test]
    fn rejects_falsy_remote_overrides_and_traversal_paths() {
        assert!(clean_remote_project_path(Some(&json!(false)), "/fallback").is_err());
        assert!(clean_remote_project_path(Some(&json!(0)), "/fallback").is_err());
        assert!(clean_remote_project_path(Some(&json!(true)), "/fallback").is_err());
        assert_eq!(
            clean_remote_project_path(Some(&json!("")), "/fallback").unwrap(),
            "/fallback"
        );
        assert_eq!(safe_relative_sync_path("../evil"), "");
        assert_eq!(safe_relative_sync_path("a/../../b"), "");
        assert_eq!(safe_relative_sync_path("/abs"), "");
        assert_eq!(safe_relative_sync_path("C:/abs"), "");
        assert_eq!(safe_relative_sync_path("a/./b"), "a/b");
        assert_eq!(safe_relative_sync_path("a/../b"), "b");
        assert_eq!(safe_relative_sync_path("a/\0b"), "");
    }

    #[test]
    fn normalizes_local_project_path_lexically() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let input = format!("{}/./project/../project", temp.path().to_string_lossy());
        let cleaned = clean_local_project_path(Some(&json!(input))).unwrap();
        assert_eq!(PathBuf::from(cleaned), project);
    }

    #[tokio::test]
    async fn destination_lock_honors_zero_queue_timeout() {
        let workspace = json!({"id": "rw_lock", "remote": {"kind": "ssh", "host": "example.com"}});
        let first = acquire_destination_lock(&workspace, "/srv/app", 0)
            .await
            .unwrap();
        let busy = acquire_destination_lock(&workspace, "/srv/app", 0)
            .await
            .err()
            .expect("lock should be busy");
        assert_eq!(busy.status.as_u16(), 429);
        assert_eq!(busy.body.code.as_deref(), Some("REMOTE_NODE_BUSY"));
        assert_eq!(busy.body.details.as_ref().unwrap()["active"], 1);
        drop(first);
        let _second = acquire_destination_lock(&workspace, "/srv/app", 0)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn git_diff_changed_scopes_relative_paths_and_preserves_order() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        git(root, &["init", "-q"]);
        for file in ["outside.txt", "project/old.txt", "project/outside.txt"] {
            fs::write(root.join(file), "base").unwrap();
        }
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "base"]);
        fs::remove_file(root.join("outside.txt")).unwrap();
        fs::remove_file(project.join("old.txt")).unwrap();
        fs::write(project.join("[new].txt"), "added").unwrap();
        git(root, &["add", "-A"]);
        git(root, &["commit", "-qm", "update"]);

        let (changed, deleted) = git_diff_changed(&project.to_string_lossy(), "HEAD~1", "HEAD")
            .await
            .unwrap();
        assert_eq!(changed, vec!["[new].txt".to_string()]);
        assert_eq!(deleted, vec!["old.txt".to_string()]);
        let info = git_info(&project.to_string_lossy()).await;
        assert!(info.is_repo);
        assert!(!info.dirty);
        assert!(info.commit.is_some());

        let plain_root = tempfile::tempdir().unwrap();
        let plain = git_info(&plain_root.path().to_string_lossy()).await;
        assert!(!plain.is_repo);
        assert!(plain.commit.is_none());
    }
}
