//! Git merge/rebase/cherry-pick conflict desk: status, staged file reads, resolution and continuation.
use crate::{
    ApiError, ApiResult, AppState, process,
    routes::Query,
    session_usage::resolve_path,
    task_execution::{js_string, js_truthy},
    verify::{run_verification, suggest_verify_commands},
};
use axum::http::Method;
use futures_util::stream::{self, StreamExt};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, process::Command};

const MAX_CONFLICTS: usize = 80;
const MAX_CONTENT_BYTES: usize = 256 * 1024;
const STAGE_READ_CONCURRENCY: usize = 8;
const STAGE_TIMEOUT_MS: u64 = 30_000;
const ACTION_TIMEOUT_SECS: u64 = 120;
const MAX_RESOLVED_BYTES: usize = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS: usize = 1000;

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

fn value_text(value: Option<&Value>) -> String {
    match value {
        Some(value) if js_truthy(value) => js_string(Some(value)).unwrap_or_default(),
        _ => String::new(),
    }
}

fn number_value(value: Option<&Value>) -> Option<f64> {
    let parsed = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        Value::Bool(value) => f64::from(u8::from(*value)),
        Value::Null => 0.0,
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}

fn git_program() -> String {
    std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into())
}

struct GitText {
    ok: bool,
    stdout: String,
    stderr: String,
}

async fn git_text(cwd: &Path, args: &[&str], seconds: u64) -> GitText {
    let arguments: Vec<String> = args.iter().map(|arg| (*arg).to_string()).collect();
    match process::capture(&git_program(), &arguments, cwd, None, seconds).await {
        Ok(result) => GitText {
            ok: result.code == 0,
            stdout: result.stdout,
            stderr: result.stderr,
        },
        Err(error) => GitText {
            ok: false,
            stdout: String::new(),
            stderr: error.body.error.clone(),
        },
    }
}

fn git_detail(result: &GitText) -> String {
    result.stderr.trim().to_string()
}

fn clean_relative_file(value: Option<&Value>) -> ApiResult<String> {
    let invalid = |message: &str| ApiError::new(400, "INVALID_ARGUMENTS", message);
    let raw_value = value_text(value);
    let slash = if std::path::MAIN_SEPARATOR == '\\' {
        raw_value.replace('\\', "/")
    } else {
        raw_value
    };
    if slash.is_empty()
        || slash.encode_utf16().count() > 1024
        || slash.starts_with('/')
        || slash.contains('\0')
        || slash.contains(':')
        || (slash.len() >= 2
            && slash.as_bytes()[0].is_ascii_alphabetic()
            && slash.as_bytes()[1] == b':')
    {
        return Err(invalid("冲突文件路径不合法"));
    }
    let parts: Vec<&str> = slash.split('/').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return Err(invalid("冲突文件路径不能越出工程目录"));
    }
    Ok(parts.join("/"))
}

struct Worktree {
    root: PathBuf,
    git_dir: PathBuf,
}

async fn resolve_worktree(raw_path: &str, default_cwd: &Path) -> ApiResult<Worktree> {
    let target = if raw_path.is_empty() {
        resolve_path(default_cwd)
    } else {
        resolve_path(Path::new(raw_path))
    };
    let is_directory = fs::metadata(&target)
        .map(|metadata| metadata.is_dir())
        .unwrap_or(false);
    if !is_directory {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("工程目录不存在：{}", target.to_string_lossy()),
        ));
    }
    let top = git_text(&target, &["rev-parse", "--show-toplevel"], 30).await;
    if !top.ok {
        return Err(ApiError::new(400, "NOT_GIT", "当前目录不是 Git 工作区"));
    }
    let root = resolve_path(Path::new(top.stdout.trim()));
    let git_dir_result = git_text(&target, &["rev-parse", "--git-dir"], 30).await;
    let git_dir = if git_dir_result.ok {
        let raw_dir = git_dir_result.stdout.trim();
        let path = Path::new(raw_dir);
        if path.is_absolute() {
            resolve_path(path)
        } else {
            resolve_path(&target.join(path))
        }
    } else {
        root.join(".git")
    };
    Ok(Worktree { root, git_dir })
}

fn detect_operation(git_dir: &Path) -> &'static str {
    let exists = |name: &str| fs::metadata(git_dir.join(name)).is_ok();
    if exists("rebase-merge") || exists("rebase-apply") {
        return "rebase";
    }
    if exists("MERGE_HEAD") {
        return "merge";
    }
    if exists("CHERRY_PICK_HEAD") {
        return "cherry-pick";
    }
    if exists("REVERT_HEAD") {
        return "revert";
    }
    ""
}

struct ConflictList {
    files: Vec<String>,
    total: usize,
}

async fn list_conflict_files(root: &Path) -> ApiResult<ConflictList> {
    let result = git_text(root, &["diff", "--name-only", "--diff-filter=U", "-z"], 30).await;
    if !result.ok {
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!("无法读取冲突列表：{}", git_detail(&result)),
        ));
    }
    let mut seen = HashSet::new();
    let mut all = Vec::new();
    for item in result.stdout.split('\0').filter(|item| !item.is_empty()) {
        if seen.insert(item.to_string()) {
            all.push(item.to_string());
        }
    }
    let total = all.len();
    all.truncate(MAX_CONFLICTS);
    Ok(ConflictList { files: all, total })
}

async fn is_conflict_file(root: &Path, file: &str) -> ApiResult<bool> {
    let result = git_text(
        root,
        &[
            "--literal-pathspecs",
            "diff",
            "--name-only",
            "--diff-filter=U",
            "-z",
            "--",
            file,
        ],
        30,
    )
    .await;
    if !result.ok {
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!("无法校验冲突状态：{}", git_detail(&result)),
        ));
    }
    Ok(result.stdout.split('\0').any(|item| item == file))
}

#[derive(Clone)]
struct StageContent {
    exists: bool,
    content: String,
    binary: bool,
    truncated: bool,
}

impl StageContent {
    fn missing() -> Self {
        Self {
            exists: false,
            content: String::new(),
            binary: false,
            truncated: false,
        }
    }
    fn to_value(&self) -> Value {
        json!({
            "exists": self.exists,
            "content": self.content,
            "binary": self.binary,
            "truncated": self.truncated,
        })
    }
}

fn decode_stage_buffer(buffer: &[u8], truncated: bool) -> StageContent {
    if buffer.contains(&0) {
        return StageContent {
            exists: true,
            content: String::new(),
            binary: true,
            truncated: false,
        };
    }
    let mut bytes = buffer;
    if truncated {
        // Trim a split multi-byte UTF-8 sequence at the capture boundary.
        let mut start = bytes.len() as isize - 1;
        while start >= 0
            && (bytes.len() as isize - start) <= 3
            && (bytes[start as usize] & 0xc0) == 0x80
        {
            start -= 1;
        }
        if start >= 0 {
            let lead = bytes[start as usize];
            let expected = if (lead & 0xe0) == 0xc0 {
                2
            } else if (lead & 0xf0) == 0xe0 {
                3
            } else if (lead & 0xf8) == 0xf0 {
                4
            } else {
                1
            };
            if bytes.len() as isize - start < expected {
                bytes = &bytes[..start as usize];
            }
        }
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => StageContent {
            exists: true,
            content: text.to_string(),
            binary: false,
            truncated,
        },
        Err(_) => StageContent {
            exists: true,
            content: String::new(),
            binary: true,
            truncated,
        },
    }
}

async fn read_stage_inner(mut command: Command, max_bytes: usize) -> StageContent {
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => return StageContent::missing(),
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        return StageContent::missing();
    };
    let mut buffer = Vec::new();
    let mut chunk = vec![0u8; 65536];
    let mut truncated = false;
    loop {
        match stdout.read(&mut chunk).await {
            Ok(0) => break,
            Ok(count) => {
                if buffer.len() + count > max_bytes {
                    let remaining = max_bytes.saturating_sub(buffer.len());
                    buffer.extend_from_slice(&chunk[..remaining]);
                    truncated = true;
                    let _ = child.kill().await;
                    break;
                }
                buffer.extend_from_slice(&chunk[..count]);
            }
            Err(_) => {
                let _ = child.kill().await;
                return StageContent::missing();
            }
        }
    }
    if truncated {
        let _ = child.wait().await;
        return decode_stage_buffer(&buffer, true);
    }
    match child.wait().await {
        Ok(status) if status.success() => decode_stage_buffer(&buffer, false),
        _ => StageContent::missing(),
    }
}

async fn read_stage(
    root: &Path,
    stage: u8,
    file: &str,
    max_bytes: usize,
    timeout_ms: u64,
) -> StageContent {
    let mut command = Command::new(git_program());
    command
        .arg("show")
        .arg(format!(":{stage}:{file}"))
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_EDITOR", "true")
        .env("GIT_PAGER", "cat")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.as_std_mut().creation_flags(0x08000000);
    }
    match tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        Box::pin(read_stage_inner(command, max_bytes)),
    )
    .await
    {
        Ok(value) => value,
        Err(_) => StageContent::missing(),
    }
}

fn path_within(root: &Path, candidate: &Path) -> bool {
    let normalize = |path: &Path| -> String {
        let value = resolve_path(path).to_string_lossy().to_string();
        if cfg!(windows) {
            value.to_lowercase()
        } else {
            value
        }
    };
    let root = normalize(root);
    let candidate = normalize(candidate);
    if candidate == root {
        return true;
    }
    let prefix = if root.ends_with('/') || root.ends_with('\\') {
        root
    } else {
        format!("{root}{}", std::path::MAIN_SEPARATOR)
    };
    candidate.starts_with(&prefix)
}

struct Working {
    exists: bool,
    content: String,
    binary: bool,
    truncated: bool,
    hash: String,
}

impl Working {
    fn missing() -> Self {
        Self {
            exists: false,
            content: String::new(),
            binary: false,
            truncated: false,
            hash: String::new(),
        }
    }
    fn to_value(&self) -> Value {
        json!({
            "exists": self.exists,
            "content": self.content,
            "binary": self.binary,
            "truncated": self.truncated,
            "hash": self.hash,
        })
    }
}

fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn read_working_sync(root: &Path, file: &str, root_real: &Path) -> Working {
    let abs = root.join(file);
    let Ok(link_meta) = fs::symlink_metadata(&abs) else {
        return Working::missing();
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Working::missing();
    }
    let Ok(real) = fs::canonicalize(&abs) else {
        return Working::missing();
    };
    if !path_within(root_real, &real) {
        return Working::missing();
    }
    let Ok(mut handle) = fs::File::open(&real) else {
        return Working::missing();
    };
    let Ok(meta) = handle.metadata() else {
        return Working::missing();
    };
    if !meta.is_file() {
        return Working::missing();
    }
    let size = meta.len();
    if size > MAX_CONTENT_BYTES as u64 {
        let mut hasher = Sha256::new();
        let mut binary = false;
        let mut buffer = [0u8; 65536];
        loop {
            match handle.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let chunk = &buffer[..count];
                    if chunk.contains(&0) {
                        binary = true;
                    }
                    hasher.update(chunk);
                }
                Err(_) => return Working::missing(),
            }
        }
        let digest = hasher.finalize();
        let mut hash = String::with_capacity(digest.len() * 2);
        for byte in digest {
            hash.push_str(&format!("{byte:02x}"));
        }
        return Working {
            exists: true,
            content: String::new(),
            binary,
            truncated: true,
            hash,
        };
    }
    let mut bytes = Vec::with_capacity(size as usize);
    if handle.take(size).read_to_end(&mut bytes).is_err() {
        return Working::missing();
    }
    let hash = hash_bytes(&bytes);
    let decoded = decode_stage_buffer(&bytes, false);
    Working {
        exists: true,
        content: decoded.content,
        binary: decoded.binary,
        truncated: decoded.truncated,
        hash,
    }
}

async fn read_working(root: PathBuf, file: String, root_real: PathBuf) -> Working {
    match tokio::task::spawn_blocking(move || read_working_sync(&root, &file, &root_real)).await {
        Ok(value) => value,
        Err(_) => Working::missing(),
    }
}

struct WorkingTarget {
    target: PathBuf,
}

fn resolve_safe_working_target(
    root_real: &Path,
    file: &str,
    create_parents: bool,
) -> ApiResult<WorkingTarget> {
    let invalid = |message: String| ApiError::new(400, "INVALID_ARGUMENTS", message);
    let segments: Vec<&str> = file.split('/').collect();
    let Some((name, directories)) = segments.split_last() else {
        return Err(invalid("冲突文件路径不合法".into()));
    };
    let mut current = root_real.to_path_buf();
    for (index, segment) in directories.iter().enumerate() {
        let next = current.join(segment);
        let mut stat = match fs::symlink_metadata(&next) {
            Ok(meta) => Some(meta),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        if stat.is_none() {
            if !create_parents {
                let mut missing = current.join(segment);
                for rest in &directories[index + 1..] {
                    missing.push(rest);
                }
                return Ok(WorkingTarget {
                    target: missing.join(name),
                });
            }
            match fs::create_dir(&next) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            stat = Some(fs::symlink_metadata(&next)?);
        }
        let stat = stat.expect("directory metadata");
        if stat.file_type().is_symlink() || !stat.is_dir() {
            return Err(invalid(format!("冲突文件路径包含符号链接或非目录：{file}")));
        }
        let real = fs::canonicalize(&next)?;
        if !path_within(root_real, &real) {
            return Err(invalid(format!("冲突文件路径越出仓库：{file}")));
        }
        current = real;
    }
    let target = current.join(name);
    let stat = match fs::symlink_metadata(&target) {
        Ok(meta) => Some(meta),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if let Some(stat) = stat {
        if stat.file_type().is_symlink() || !stat.is_file() {
            return Err(invalid(format!("冲突文件不是普通文件：{file}")));
        }
        let real = fs::canonicalize(&target)?;
        if !path_within(root_real, &real) {
            return Err(invalid(format!("冲突文件路径越出仓库：{file}")));
        }
    }
    Ok(WorkingTarget { target })
}

fn write_atomic(target: &Path, content: &str) -> ApiResult<()> {
    let parent = target
        .parent()
        .ok_or_else(|| ApiError::internal("冲突文件缺少父目录"))?;
    let name = target
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    let previous_mode = fs::metadata(target).ok().map(|meta| meta.permissions());
    let mut temp_path = None;
    for attempt in 0..10u32 {
        let candidate = parent.join(format!(
            ".{name}.agentsplit-{}-{attempt}-{}.tmp",
            std::process::id(),
            now_nanos()
        ));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut file) => {
                let write_result = (|| -> std::io::Result<()> {
                    file.write_all(content.as_bytes())?;
                    file.sync_all()?;
                    Ok(())
                })();
                if let Err(error) = write_result {
                    let _ = fs::remove_file(&candidate);
                    return Err(error.into());
                }
                if let Some(mode) = &previous_mode {
                    let _ = fs::set_permissions(&candidate, mode.clone());
                }
                drop(file);
                temp_path = Some(candidate);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    let Some(temp_path) = temp_path else {
        return Err(ApiError::new(500, "IO_ERROR", "无法创建临时文件"));
    };
    let mut last_error = None;
    for attempt in 0..5u32 {
        match fs::rename(&temp_path, target) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(10 * u64::from(attempt + 1)));
                }
            }
        }
    }
    let _ = fs::remove_file(&temp_path);
    Err(last_error
        .map(ApiError::from)
        .unwrap_or_else(|| ApiError::new(500, "IO_ERROR", "无法替换冲突文件")))
}

async fn build_status(raw_path: &str, default_cwd: &Path) -> ApiResult<Value> {
    let worktree = resolve_worktree(raw_path, default_cwd).await?;
    let root_real = fs::canonicalize(&worktree.root).unwrap_or_else(|_| worktree.root.clone());
    let operation = detect_operation(&worktree.git_dir);
    let conflict_list = list_conflict_files(&worktree.root).await?;
    let root = worktree.root.clone();
    let conflicts = stream::iter(conflict_list.files.iter().cloned().enumerate().map(
        |(index, file)| {
            let root = root.clone();
            let root_real = root_real.clone();
            async move {
                let (base, ours, theirs) = tokio::join!(
                    read_stage(&root, 1, &file, MAX_CONTENT_BYTES, STAGE_TIMEOUT_MS),
                    read_stage(&root, 2, &file, MAX_CONTENT_BYTES, STAGE_TIMEOUT_MS),
                    read_stage(&root, 3, &file, MAX_CONTENT_BYTES, STAGE_TIMEOUT_MS)
                );
                let working = read_working(root.clone(), file.clone(), root_real.clone()).await;
                let hash = working.hash.clone();
                let value = json!({
                    "file": file,
                    "base": base.to_value(),
                    "ours": ours.to_value(),
                    "theirs": theirs.to_value(),
                    "working": working.to_value(),
                    "hash": hash,
                });
                (index, value)
            }
        },
    ))
    .buffer_unordered(STAGE_READ_CONCURRENCY)
    .collect::<Vec<_>>()
    .await;
    let mut ordered = conflicts;
    ordered.sort_by_key(|(index, _)| *index);
    let conflicts: Vec<Value> = ordered.into_iter().map(|(_, value)| value).collect();
    let total = conflict_list.total;
    let truncated = total > conflicts.len();
    Ok(json!({
        "ok": true,
        "path": worktree.root.to_string_lossy(),
        "operation": operation,
        "conflicts": conflicts,
        "conflictCount": total,
        "conflictsTruncated": truncated,
    }))
}

async fn handle_resolve(state: &AppState, body: &Value) -> ApiResult<Value> {
    let raw_path = value_text(body.get("path"));
    let worktree = resolve_worktree(&raw_path, &state.config.cwd).await?;
    let root_real = fs::canonicalize(&worktree.root).unwrap_or_else(|_| worktree.root.clone());
    let file = clean_relative_file(body.get("file"))?;
    let expected_hash = match body.get("expectedHash") {
        Some(Value::String(value)) => value.clone(),
        _ => {
            return Err(ApiError::new(
                400,
                "INVALID_ARGUMENTS",
                "缺少 expectedHash，请刷新冲突文件后重试",
            ));
        }
    };
    let lock_target = resolve_safe_working_target(&root_real, &file, false)?.target;
    let lock = {
        let mut locks = state.repository_locks.lock().unwrap();
        locks.entry(lock_target).or_default().clone()
    };
    let guard = lock.lock().await;
    let result = async {
        if !is_conflict_file(&worktree.root, &file).await? {
            return Err(ApiError::new(
                409,
                "NOT_CONFLICTED",
                format!("文件当前没有未解决冲突：{file}"),
            ));
        }
        let current = read_working(worktree.root.clone(), file.clone(), root_real.clone()).await;
        if expected_hash != current.hash {
            return Err(ApiError::new(
                409,
                "FILE_CHANGED",
                "冲突文件已被其他窗口修改，请刷新后重试",
            ));
        }
        if body.get("delete") == Some(&Value::Bool(true)) {
            let target = resolve_safe_working_target(&root_real, &file, false)?.target;
            let mut removed = git_text(
                &worktree.root,
                &["--literal-pathspecs", "rm", "-f", "--", &file],
                30,
            )
            .await;
            if !removed.ok {
                removed = git_text(
                    &worktree.root,
                    &[
                        "--literal-pathspecs",
                        "rm",
                        "-f",
                        "--cached",
                        "--ignore-unmatch",
                        "--",
                        &file,
                    ],
                    30,
                )
                .await;
            }
            if !removed.ok {
                return Err(ApiError::new(
                    502,
                    "GIT_FAILED",
                    format!("移除冲突文件失败：{}", git_detail(&removed)),
                ));
            }
            let _ = fs::remove_file(&target);
        } else {
            let Some(Value::String(content)) = body.get("content") else {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    "请提供解决后的文件内容",
                ));
            };
            if content.len() > MAX_RESOLVED_BYTES {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    "解决结果超过 2 MB 上限",
                ));
            }
            let target = resolve_safe_working_target(&root_real, &file, true)?.target;
            write_atomic(&target, content)?;
            let staged = git_text(
                &worktree.root,
                &["--literal-pathspecs", "add", "--", &file],
                30,
            )
            .await;
            if !staged.ok {
                return Err(ApiError::new(
                    502,
                    "GIT_FAILED",
                    format!("暂存解决结果失败：{}", git_detail(&staged)),
                ));
            }
        }
        Ok(())
    }
    .await;
    drop(guard);
    result?;
    let remaining = list_conflict_files(&worktree.root).await?;
    let remaining_len = remaining.files.len();
    let truncated = remaining.total > remaining_len;
    Ok(json!({
        "ok": true,
        "file": file,
        "remaining": remaining.files,
        "conflictCount": remaining.total,
        "conflictsTruncated": truncated,
    }))
}

async fn handle_action(state: &AppState, body: &Value) -> ApiResult<Value> {
    let raw_path = value_text(body.get("path"));
    let worktree = resolve_worktree(&raw_path, &state.config.cwd).await?;
    let action = value_text(body.get("action")).trim().to_string();
    if action != "abort" && action != "continue" {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "只支持 abort 或 continue",
        ));
    }
    let operation = detect_operation(&worktree.git_dir);
    if operation.is_empty() {
        return Err(ApiError::new(
            409,
            "NO_OPERATION",
            "当前没有进行中的 merge / rebase / cherry-pick",
        ));
    }
    if action == "continue" {
        let remaining = list_conflict_files(&worktree.root).await?;
        if remaining.total > 0 {
            let mut error = ApiError::new(
                409,
                "CONFLICTS_REMAIN",
                format!("仍有 {} 个冲突未解决", remaining.total),
            );
            error.body.details = Some(json!({"files": remaining.files}));
            return Err(error);
        }
    }
    let command = if operation == "merge" {
        "merge"
    } else {
        operation
    };
    let flag = format!("--{action}");
    let result = git_text(
        &worktree.root,
        &[command, flag.as_str()],
        ACTION_TIMEOUT_SECS,
    )
    .await;
    if !result.ok {
        return Err(ApiError::new(
            409,
            "GIT_FAILED",
            format!("{operation} --{action} 失败：{}", git_detail(&result)),
        ));
    }
    let output: String = format!("{}{}", result.stdout, result.stderr)
        .chars()
        .take(MAX_OUTPUT_CHARS)
        .collect();
    let status = Box::pin(build_status(
        &worktree.root.to_string_lossy(),
        &state.config.cwd,
    ))
    .await?;
    let mut response = Map::new();
    response.insert("ok".into(), json!(true));
    response.insert("action".into(), Value::String(action));
    response.insert("operation".into(), Value::String(operation.to_string()));
    response.insert(
        "path".into(),
        Value::String(worktree.root.to_string_lossy().to_string()),
    );
    response.insert("output".into(), Value::String(output));
    if let Value::Object(status) = status {
        for (key, value) in status {
            response.insert(key, value);
        }
    }
    Ok(Value::Object(response))
}

async fn handle_verify(state: &AppState, body: &Value) -> ApiResult<Value> {
    let raw_path = value_text(body.get("path"));
    let worktree = resolve_worktree(&raw_path, &state.config.cwd).await?;
    let commands: Vec<String> = match body.get("commands") {
        Some(Value::Array(items)) if !items.is_empty() => {
            items.iter().map(|item| value_text(Some(item))).collect()
        }
        _ => suggest_verify_commands(&worktree.root),
    };
    let timeout_ms = number_value(body.get("timeoutMs"));
    Box::pin(run_verification(&worktree.root, &commands, timeout_ms)).await
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let action = path.strip_prefix("/api/merge-desk/").unwrap_or("");
    match action {
        "status" => {
            if *method != Method::GET {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            let raw_path = query.get("path").map(String::as_str).unwrap_or("");
            Box::pin(build_status(raw_path, &state.config.cwd)).await
        }
        "resolve" => {
            if *method != Method::POST {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            Box::pin(handle_resolve(state, body)).await
        }
        "action" => {
            if *method != Method::POST {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            Box::pin(handle_action(state, body)).await
        }
        "verify" => {
            if *method != Method::POST {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            Box::pin(handle_verify(state, body)).await
        }
        _ => Err(ApiError::not_found()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use std::collections::HashMap;
    use std::process::Command as StdCommand;

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = StdCommand::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("run git");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[test]
    fn validates_relative_conflict_paths() {
        assert_eq!(
            clean_relative_file(Some(&json!("src/a.ts"))).unwrap(),
            "src/a.ts"
        );
        for bad in [
            json!(""),
            json!("/abs"),
            json!("C:/abs"),
            json!("a/../b"),
            json!("a//b"),
            json!("a/./b"),
            json!("a\0b"),
            json!("a:b"),
        ] {
            let error = clean_relative_file(Some(&bad)).unwrap_err();
            assert_eq!(error.status.as_u16(), 400, "reject {bad}");
        }
    }

    #[test]
    fn decodes_stage_buffers_and_truncated_utf8() {
        assert_eq!(decode_stage_buffer(b"hello", false).content, "hello");
        let binary = decode_stage_buffer(b"a\0b", false);
        assert!(binary.binary);
        assert!(!binary.truncated);
        let invalid = decode_stage_buffer(&[0xff, 0xfe], false);
        assert!(invalid.binary);
        assert!(!invalid.truncated);
        // A truncated 3-byte UTF-8 sequence at the boundary is trimmed instead of marked binary.
        let mut bytes = "ok".as_bytes().to_vec();
        bytes.extend_from_slice(&[0xe4, 0xb8]);
        let decoded = decode_stage_buffer(&bytes, true);
        assert!(!decoded.binary);
        assert!(decoded.truncated);
        assert_eq!(decoded.content, "ok");
    }

    #[tokio::test]
    async fn merge_conflict_status_resolve_and_continue() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let repo = repo.canonicalize().unwrap();
        git(&repo, &["init"]);
        git(&repo, &["config", "user.name", "AgentSplit"]);
        git(&repo, &["config", "user.email", "agentsplit@example.com"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "other"]);
        fs::write(repo.join("a.txt"), "theirs\n").unwrap();
        git(&repo, &["commit", "-am", "theirs"]);
        git(&repo, &["checkout", "-"]);
        fs::write(repo.join("a.txt"), "ours\n").unwrap();
        git(&repo, &["commit", "-am", "ours"]);
        let merge = StdCommand::new("git")
            .args(["merge", "other"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(!merge.status.success());

        let config = ServerConfig {
            cwd: repo.clone(),
            home: temp.path().join("home"),
            ..Default::default()
        };
        let state = AppState::new(config).unwrap();
        let query = HashMap::new();
        let status = handle(
            &state,
            &Method::GET,
            "/api/merge-desk/status",
            &query,
            &json!({}),
        )
        .await
        .unwrap();
        assert_eq!(status["operation"], "merge");
        assert_eq!(status["conflictCount"], 1);
        let conflict = &status["conflicts"][0];
        assert_eq!(conflict["file"], "a.txt");
        assert_eq!(conflict["base"]["content"], "base\n");
        assert_eq!(conflict["ours"]["content"], "ours\n");
        assert_eq!(conflict["theirs"]["content"], "theirs\n");
        assert_eq!(conflict["working"]["exists"], true);
        let hash = conflict["hash"].as_str().unwrap().to_string();

        let resolved = handle(
            &state,
            &Method::POST,
            "/api/merge-desk/resolve",
            &query,
            &json!({"path": repo.to_string_lossy(), "file": "a.txt", "expectedHash": hash, "content": "resolved\n"}),
        )
        .await
        .unwrap();
        assert_eq!(resolved["ok"], true);
        assert_eq!(resolved["conflictCount"], 0);
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "resolved\n"
        );

        let again = handle(
            &state,
            &Method::POST,
            "/api/merge-desk/resolve",
            &query,
            &json!({"path": repo.to_string_lossy(), "file": "a.txt", "expectedHash": "whatever", "content": "x"}),
        )
        .await
        .unwrap_err();
        assert_eq!(again.body.code.as_deref(), Some("NOT_CONFLICTED"));

        let continued = handle(
            &state,
            &Method::POST,
            "/api/merge-desk/action",
            &query,
            &json!({"path": repo.to_string_lossy(), "action": "continue"}),
        )
        .await
        .unwrap();
        assert_eq!(continued["ok"], true);
        assert_eq!(continued["operation"], "");
        assert_eq!(continued["action"], "continue");
        assert_eq!(continued["conflictCount"], 0);
        let post = handle(
            &state,
            &Method::GET,
            "/api/merge-desk/status",
            &query,
            &json!({}),
        )
        .await
        .unwrap();
        assert_eq!(post["operation"], "");

        let verified = handle(
            &state,
            &Method::POST,
            "/api/merge-desk/verify",
            &query,
            &json!({"path": repo.to_string_lossy(), "commands": ["echo merge-verify"]}),
        )
        .await
        .unwrap();
        assert_eq!(verified["ok"], true);
        assert!(
            verified["checks"][0]["outputTail"]
                .as_str()
                .unwrap()
                .contains("merge-verify")
        );
        let forbidden = handle(
            &state,
            &Method::POST,
            "/api/merge-desk/verify",
            &query,
            &json!({"path": repo.to_string_lossy(), "commands": ["git push origin main"]}),
        )
        .await
        .unwrap_err();
        assert_eq!(
            forbidden.body.code.as_deref(),
            Some("VERIFY_COMMAND_FORBIDDEN")
        );
    }
}
