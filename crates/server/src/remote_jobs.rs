//! Background remote command jobs: metadata, incremental logs, cancellation.
//!
//! Legacy reference: `src/remote-jobs.js` and the job routes in
//! `src/features/remote-exec.js`.
use crate::remote_command::{prepare_remote_execution, prepare_workspace_summary};
use crate::remote_runtime::{
    RemoteLease, acquire_remote_slot, begin_remote_activity, finish_remote_activity,
    set_remote_health,
};
use crate::remote_ssh::{RemoteOutcome, classify_remote_outcome};
use crate::routes::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::io::AsyncReadExt;

pub(crate) const MAX_JOB_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_LOG_CHUNK_BYTES: usize = 65_536;
const DEFAULT_LOG_CHUNK_BYTES: usize = 32_768;
const MAX_JOB_HISTORY: usize = 100;

static JOB_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^rj_[A-Za-z0-9_-]{8,80}\z").expect("job id pattern"));
static ACTIVE_JOBS: LazyLock<Mutex<HashMap<String, ActiveJob>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static JOB_STATE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

struct ActiveJob {
    pid: Option<u32>,
    cancel_requested: Arc<AtomicBool>,
}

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

fn base36(mut value: u64) -> String {
    if value == 0 {
        return "0".into();
    }
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut bytes = Vec::new();
    while value > 0 {
        bytes.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    bytes.reverse();
    String::from_utf8(bytes).unwrap_or_default()
}

fn jobs_root(home: &Path) -> ApiResult<PathBuf> {
    if home.as_os_str().is_empty() {
        return Err(error(
            503,
            "INVALID_ARGUMENTS",
            "未配置数据目录，无法管理远程作业",
        ));
    }
    Ok(home.join("remote-jobs"))
}

struct JobFiles {
    meta: PathBuf,
    stdout: PathBuf,
    stderr: PathBuf,
}

fn job_files(home: &Path, job_id: &str) -> ApiResult<JobFiles> {
    let root = jobs_root(home)?;
    Ok(JobFiles {
        meta: root.join(format!("{job_id}.json")),
        stdout: root.join(format!("{job_id}.out")),
        stderr: root.join(format!("{job_id}.err")),
    })
}

pub(crate) fn clean_remote_job_id(value: &str) -> ApiResult<String> {
    let id = value.trim();
    if !JOB_ID_RE.is_match(id) {
        return Err(error(400, "INVALID_ARGUMENTS", "jobId 不合法"));
    }
    Ok(id.to_string())
}

fn write_job_file(file: &Path, job: &Value) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(job).unwrap_or_default()
    );
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temp = file.with_file_name(format!(
        ".{}.{}.tmp",
        file.file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "job".into()),
        &random[..8]
    ));
    let result = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut handle = options.open(&temp)?;
        handle.write_all(text.as_bytes())?;
        handle.flush()?;
        drop(handle);
        let mut last_error = None;
        for attempt in 0..4 {
            match fs::rename(&temp, file) {
                Ok(()) => return Ok(()),
                Err(failure) => {
                    last_error = Some(failure);
                    if attempt < 3 {
                        std::thread::sleep(Duration::from_millis(10 * (attempt + 1) as u64));
                    }
                }
            }
        }
        Err(last_error.unwrap_or_else(|| std::io::Error::other("rename failed")))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn file_size(file: &Path) -> u64 {
    fs::metadata(file)
        .ok()
        .filter(|meta| meta.is_file())
        .map(|meta| meta.len())
        .unwrap_or(0)
}

fn read_tail_sync(file: &Path, max_bytes: u64) -> String {
    let size = file_size(file);
    if size == 0 {
        return String::new();
    }
    let length = size.min(max_bytes) as usize;
    let Ok(mut handle) = fs::File::open(file) else {
        return String::new();
    };
    let _ = handle.seek(SeekFrom::Start(size - length as u64));
    let mut buffer = vec![0u8; length];
    let bytes = handle.read(&mut buffer).unwrap_or(0);
    String::from_utf8_lossy(&buffer[..bytes]).into_owned()
}

fn hydrate_job(job: &Value, home: &Path) -> Value {
    let id = job.get("id").and_then(Value::as_str).unwrap_or("");
    let files = job_files(home, id).ok();
    let active = ACTIVE_JOBS
        .lock()
        .map(|map| map.contains_key(id))
        .unwrap_or(false);
    let raw_status = job.get("status").and_then(Value::as_str).unwrap_or("");
    let status_owned;
    let status = if matches!(raw_status, "running" | "cancelling") && !active {
        status_owned = "interrupted".to_string();
        status_owned.as_str()
    } else {
        raw_status
    };
    let mut result = job.as_object().cloned().unwrap_or_default();
    result.remove("configDir");
    result.insert("status".into(), json!(status));
    let output_bytes = json!({
        "stdout": files.as_ref().map(|files| file_size(&files.stdout)).unwrap_or(0),
        "stderr": files.as_ref().map(|files| file_size(&files.stderr)).unwrap_or(0),
    });
    result.insert("outputBytes".into(), output_bytes);
    if status == "interrupted" {
        result.insert("interrupted".into(), json!(true));
        let current_error = job
            .get("error")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        result.insert(
            "error".into(),
            json!(current_error.unwrap_or_else(|| "服务重启或作业进程已丢失".into())),
        );
    }
    Value::Object(result)
}

fn read_job_record(file: &Path, id: &str) -> std::io::Result<Value> {
    let pending_path = PathBuf::from(format!("{}.pending", file.to_string_lossy()));
    if !pending_path.exists() {
        let bytes = fs::read(file)?;
        return serde_json::from_slice(&bytes)
            .map_err(|failure| std::io::Error::new(std::io::ErrorKind::InvalidData, failure));
    }
    let pending = match fs::read(&pending_path) {
        Ok(bytes) => Some(
            serde_json::from_slice::<Value>(&bytes)
                .map_err(|failure| std::io::Error::new(std::io::ErrorKind::InvalidData, failure))?,
        ),
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => None,
        Err(failure) => return Err(failure),
    };
    if let Some(pending) = pending {
        let status = pending.get("status").and_then(Value::as_str).unwrap_or("");
        if pending.get("id").and_then(Value::as_str) == Some(id)
            && matches!(status, "done" | "failed" | "cancelled" | "timeout")
        {
            if write_job_file(file, &pending).is_ok() {
                let _ = fs::remove_file(&pending_path);
                return Ok(pending);
            }
            let mut result = pending.as_object().cloned().unwrap_or_default();
            result.insert("persistencePending".into(), json!(true));
            return Ok(Value::Object(result));
        }
    }
    let bytes = fs::read(file)?;
    serde_json::from_slice(&bytes)
        .map_err(|failure| std::io::Error::new(std::io::ErrorKind::InvalidData, failure))
}

pub(crate) fn get_remote_job(home: &Path, job_id: &str) -> ApiResult<Value> {
    let id = clean_remote_job_id(job_id)?;
    let files = job_files(home, &id)?;
    let parsed = match read_job_record(&files.meta, &id) {
        Ok(parsed) => parsed,
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {
            return Err(error(
                404,
                "REMOTE_JOB_NOT_FOUND",
                format!("远程作业不存在：{id}"),
            ));
        }
        Err(_) => {
            return Err(error(
                500,
                "REMOTE_JOB_CORRUPT",
                format!("远程作业记录无法读取：{id}"),
            ));
        }
    };
    if !parsed.is_object() || parsed.get("id").and_then(Value::as_str) != Some(id.as_str()) {
        return Err(error(
            500,
            "REMOTE_JOB_CORRUPT",
            format!("远程作业记录不合法：{id}"),
        ));
    }
    Ok(hydrate_job(&parsed, home))
}

pub(crate) fn list_remote_jobs(
    home: &Path,
    workspace_id: &str,
    limit: Option<f64>,
) -> ApiResult<Vec<Value>> {
    let root = jobs_root(home)?;
    let entries = match fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(failure) => return Err(ApiError::from(failure)),
    };
    let mut names: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let stripped = name.strip_suffix(".pending").unwrap_or(&name);
        if let Some(base) = stripped.strip_suffix(".json")
            && JOB_ID_RE.is_match(base)
        {
            names.insert(format!("{base}.json"));
        }
    }
    let cap = limit
        .filter(|value| value.is_finite())
        .map(|value| value.trunc().clamp(1.0, 200.0) as usize)
        .unwrap_or(20);
    let mut jobs = Vec::new();
    for name in names {
        let id = name.trim_end_matches(".json");
        let Ok(parsed) = read_job_record(&root.join(&name), id) else {
            continue;
        };
        if parsed.get("id").and_then(Value::as_str) != Some(id) {
            continue;
        }
        let job = hydrate_job(&parsed, home);
        if !workspace_id.is_empty()
            && job
                .get("workspace")
                .and_then(|workspace| workspace.get("id"))
                .and_then(Value::as_str)
                != Some(workspace_id)
        {
            continue;
        }
        jobs.push(job);
    }
    jobs.sort_by(|left, right| {
        let left_started = left
            .get("startedAt")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .unwrap_or(0.0);
        let right_started = right
            .get("startedAt")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .unwrap_or(0.0);
        right_started
            .partial_cmp(&left_started)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    jobs.truncate(cap);
    Ok(jobs)
}

fn utf8_safe_byte_length(buffer: &[u8], bytes: usize, eof: bool) -> usize {
    if eof || bytes == 0 {
        return bytes;
    }
    let mut lead_index = bytes as isize - 1;
    let mut continuations = 0;
    while lead_index >= 0 && continuations < 3 && (buffer[lead_index as usize] & 0xc0) == 0x80 {
        lead_index -= 1;
        continuations += 1;
    }
    if lead_index < 0 {
        return bytes;
    }
    let lead = buffer[lead_index as usize];
    let expected = if (lead & 0xe0) == 0xc0 {
        2
    } else if (lead & 0xf0) == 0xe0 {
        3
    } else if (lead & 0xf8) == 0xf0 {
        4
    } else {
        0
    };
    if expected == 0 {
        return bytes;
    }
    let available = bytes as isize - lead_index;
    if (available as usize) < expected {
        lead_index as usize
    } else {
        bytes
    }
}

fn read_stream_chunk(file: &Path, offset: u64, limit: usize) -> Value {
    let total = file_size(file);
    let start = offset.min(total);
    let length = limit.clamp(1, MAX_LOG_CHUNK_BYTES);
    if total == 0 || start >= total {
        return json!({
            "text": "",
            "offset": start,
            "nextOffset": total,
            "totalBytes": total,
            "eof": true,
            "bytes": 0,
        });
    }
    let capacity = (length as u64).min(total - start) as usize;
    let mut buffer = vec![0u8; capacity];
    let bytes = fs::File::open(file)
        .and_then(|mut handle| {
            handle.seek(SeekFrom::Start(start))?;
            let mut read_total = 0usize;
            while read_total < capacity {
                let read = handle.read(&mut buffer[read_total..])?;
                if read == 0 {
                    break;
                }
                read_total += read;
            }
            Ok(read_total)
        })
        .unwrap_or_default();
    let eof = start + bytes as u64 >= total;
    let safe_bytes = utf8_safe_byte_length(&buffer, bytes, eof);
    let text = String::from_utf8_lossy(&buffer[..safe_bytes]).into_owned();
    let next_offset = start + safe_bytes as u64;
    json!({
        "text": text,
        "offset": start,
        "nextOffset": next_offset,
        "totalBytes": total,
        "eof": next_offset >= total,
        "bytes": safe_bytes,
    })
}

pub(crate) fn get_remote_job_log(
    home: &Path,
    job_id: &str,
    stream: Option<&str>,
    offset: Option<f64>,
    limit: Option<f64>,
) -> ApiResult<Value> {
    let job = get_remote_job(home, job_id)?;
    let id = job
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let files = job_files(home, &id)?;
    let clean_offset = offset
        .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
        .map(|value| value.trunc() as u64)
        .unwrap_or(0);
    let clean_limit = limit
        .filter(|value| value.is_finite() && value.fract() == 0.0)
        .map(|value| value.trunc().clamp(1.0, MAX_LOG_CHUNK_BYTES as f64) as usize)
        .unwrap_or(DEFAULT_LOG_CHUNK_BYTES);
    let requested = stream
        .filter(|value| !value.is_empty())
        .unwrap_or("both")
        .to_lowercase();
    if !matches!(requested.as_str(), "both" | "stdout" | "stderr") {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "stream 必须是 both / stdout / stderr",
        ));
    }
    let status = job.get("status").cloned().unwrap_or(Value::Null);
    if requested == "stdout" || requested == "stderr" {
        let chunk = if requested == "stdout" {
            read_stream_chunk(&files.stdout, clean_offset, clean_limit)
        } else {
            read_stream_chunk(&files.stderr, clean_offset, clean_limit)
        };
        let mut result = Map::new();
        result.insert("ok".into(), json!(true));
        result.insert("jobId".into(), json!(id));
        result.insert("status".into(), status);
        result.insert("stream".into(), json!(requested));
        if let Value::Object(chunk) = chunk {
            for (key, value) in chunk {
                result.insert(key, value);
            }
        }
        return Ok(Value::Object(result));
    }
    Ok(json!({
        "ok": true,
        "jobId": id,
        "status": status,
        "stream": "both",
        "stdout": read_stream_chunk(&files.stdout, clean_offset, clean_limit),
        "stderr": read_stream_chunk(&files.stderr, clean_offset, clean_limit),
    }))
}

fn kill_pid_tree(pid: u32) {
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

pub(crate) fn cancel_remote_job(home: &Path, job_id: &str) -> ApiResult<Value> {
    let id = clean_remote_job_id(job_id)?;
    let files = job_files(home, &id)?;
    let pid: Option<u32>;
    {
        let _state = JOB_STATE_LOCK
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let active = ACTIVE_JOBS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(&id)
            .map(|job| (job.pid, Arc::clone(&job.cancel_requested)));
        if let Some((active_pid, cancel_requested)) = active {
            cancel_requested.store(true, Ordering::SeqCst);
            if let Ok(bytes) = fs::read(&files.meta)
                && let Ok(mut job) = serde_json::from_slice::<Value>(&bytes)
                && let Some(object) = job.as_object_mut()
            {
                object.insert("cancelRequested".into(), json!(true));
                object.insert("status".into(), json!("cancelling"));
                let _ = write_job_file(&files.meta, &job);
            }
            pid = active_pid;
        } else {
            drop(_state);
            let job = get_remote_job(home, &id)?;
            let status = job.get("status").cloned().unwrap_or(Value::Null);
            let status_text = status.as_str().unwrap_or("");
            if status_text == "running" || status_text == "cancelling" {
                let finished_at = now_ms();
                let started_at = job.get("startedAt").and_then(Value::as_i64).unwrap_or(0);
                let mut updated = job.as_object().cloned().unwrap_or_default();
                updated.insert("status".into(), json!("cancelled"));
                updated.insert("ok".into(), json!(false));
                updated.insert("finishedAt".into(), json!(finished_at));
                updated.insert(
                    "durationMs".into(),
                    json!((finished_at - started_at).max(0)),
                );
                updated.insert("error".into(), json!("作业进程已不存在，标记为已取消"));
                let _ = write_job_file(&files.meta, &Value::Object(updated));
                return Ok(json!({
                    "ok": true,
                    "jobId": id,
                    "cancelRequested": true,
                    "status": "cancelled",
                }));
            }
            return Ok(json!({
                "ok": true,
                "jobId": id,
                "cancelRequested": false,
                "alreadyFinished": true,
                "status": status,
            }));
        }
    }
    if let Some(pid) = pid {
        kill_pid_tree(pid);
    }
    Ok(json!({
        "ok": true,
        "jobId": id,
        "cancelRequested": true,
        "status": "cancelling",
    }))
}

fn prune_jobs(home: &Path) {
    let Ok(root) = jobs_root(home) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let mut metas: Vec<(String, std::time::SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        metas.push((name, modified));
    }
    metas.sort_by_key(|entry| std::cmp::Reverse(entry.1));
    let active = ACTIVE_JOBS
        .lock()
        .map(|map| map.keys().cloned().collect::<HashSet<_>>())
        .unwrap_or_default();
    for (name, _) in metas.into_iter().skip(MAX_JOB_HISTORY) {
        let base = name.trim_end_matches(".json");
        if active.contains(base) {
            continue;
        }
        let pending = format!("{}.pending", root.join(&name).to_string_lossy());
        if Path::new(&pending).exists() {
            continue;
        }
        for extension in [".json", ".out", ".err"] {
            let _ = fs::remove_file(root.join(format!("{base}{extension}")));
        }
    }
}

async fn pump_stream(
    mut reader: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    path: PathBuf,
    max_bytes: usize,
) -> (u64, bool) {
    let mut file = match tokio::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&path)
        .await
    {
        Ok(file) => file,
        Err(_) => return (0, false),
    };
    let mut buffer = [0u8; 8192];
    let mut written = 0u64;
    let mut truncated = false;
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let remaining = max_bytes.saturating_sub(written as usize);
                if remaining == 0 {
                    truncated = true;
                    continue;
                }
                let take = read.min(remaining);
                if take < read {
                    truncated = true;
                }
                if tokio::io::AsyncWriteExt::write_all(&mut file, &buffer[..take])
                    .await
                    .is_err()
                {
                    break;
                }
                written += take as u64;
            }
        }
    }
    (written, truncated)
}

fn spawn_job_child(
    prepared: &crate::remote_command::PreparedRemoteExecution,
    env: &HashMap<String, String>,
) -> std::io::Result<tokio::process::Child> {
    let (program, arguments, verbatim) =
        crate::open_file::resolve_command_invocation(&prepared.executable, &prepared.args, env);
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
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command.spawn()
}

pub(crate) type RemoteJobSettled = Box<dyn FnOnce() + Send + 'static>;

#[allow(clippy::too_many_arguments)]
pub(crate) async fn start_remote_job(
    home: &Path,
    env: &HashMap<String, String>,
    workspace: &Value,
    command: &str,
    cwd: &str,
    timeout_ms: u64,
    queue_timeout_ms: u64,
    causation_depth: Option<Value>,
    on_settled: Option<RemoteJobSettled>,
    automation_hook: Option<crate::automation::EventSink>,
) -> ApiResult<Value> {
    let workspace_id = workspace
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut lease: RemoteLease = acquire_remote_slot(
        &workspace_id,
        workspace.get("maxConcurrent"),
        Some(queue_timeout_ms as f64),
    )
    .await?;
    let job_id = format!(
        "rj_{}_{}",
        base36(now_ms() as u64),
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    );
    let files = job_files(home, &job_id)?;
    let started_at = now_ms();
    let prepared = match prepare_remote_execution(workspace, command, cwd, env) {
        Ok(prepared) => prepared,
        Err(failure) => {
            lease.release();
            return Err(failure);
        }
    };
    if let Some(parent) = files.meta.parent()
        && let Err(failure) = fs::create_dir_all(parent)
    {
        lease.release();
        return Err(ApiError::internal(failure.to_string()));
    }
    let _ = fs::write(&files.stdout, b"");
    let _ = fs::write(&files.stderr, b"");
    let role = workspace.get("role").and_then(Value::as_str);
    let activity = begin_remote_activity(&workspace_id, "exec", true, Some(&job_id), role);
    let activity_id = activity
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let meta_job_id = job_id.clone();
    let mut job = Map::new();
    job.insert("id".into(), json!(job_id));
    job.insert("status".into(), json!("running"));
    job.insert("ok".into(), Value::Null);
    job.insert("exitCode".into(), Value::Null);
    job.insert("timedOut".into(), json!(false));
    job.insert("cancelRequested".into(), json!(false));
    job.insert("truncated".into(), json!(false));
    job.insert(
        "outputTruncated".into(),
        json!({"stdout": false, "stderr": false}),
    );
    job.insert("workspace".into(), prepare_workspace_summary(workspace));
    job.insert(
        "commandPreview".into(),
        json!(crate::remote_command::command_preview(command, 160)),
    );
    job.insert(
        "cwd".into(),
        if prepared.cwd.is_empty() {
            Value::Null
        } else {
            json!(prepared.cwd)
        },
    );
    job.insert("startedAt".into(), json!(started_at));
    job.insert("finishedAt".into(), Value::Null);
    job.insert("durationMs".into(), Value::Null);
    job.insert("queueWaitMs".into(), json!(lease.queued_ms()));
    job.insert("timeoutMs".into(), json!(timeout_ms));
    if let Some(depth) = causation_depth {
        job.insert("causationDepth".into(), depth);
    }
    job.insert("background".into(), json!(true));
    job.insert("outputLimitBytes".into(), json!(MAX_JOB_OUTPUT_BYTES));
    let job = Value::Object(job);
    if let Err(failure) = write_job_file(&files.meta, &job) {
        let _ = fs::remove_file(&files.meta);
        let _ = fs::remove_file(&files.stdout);
        let _ = fs::remove_file(&files.stderr);
        finish_remote_activity(
            &workspace_id,
            &activity_id,
            &json!({"ok": false, "background": true, "jobId": meta_job_id, "error": failure.to_string()}),
        );
        lease.release();
        return Err(ApiError::internal(failure.to_string()));
    }
    let mut child = match spawn_job_child(&prepared, env) {
        Ok(child) => child,
        Err(failure) => {
            let _ = fs::remove_file(&files.meta);
            let _ = fs::remove_file(&files.stdout);
            let _ = fs::remove_file(&files.stderr);
            finish_remote_activity(
                &workspace_id,
                &activity_id,
                &json!({"ok": false, "background": true, "jobId": meta_job_id, "error": failure.to_string()}),
            );
            lease.release();
            return Err(ApiError::internal(failure.to_string()));
        }
    };
    let pid = child.id();
    let cancel_requested = Arc::new(AtomicBool::new(false));
    ACTIVE_JOBS
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(
            job_id.clone(),
            ActiveJob {
                pid,
                cancel_requested: Arc::clone(&cancel_requested),
            },
        );
    let stdout_reader = child.stdout.take().expect("stdout piped");
    let stderr_reader = child.stderr.take().expect("stderr piped");
    let stdout_path = files.stdout.clone();
    let stderr_path = files.stderr.clone();
    let out_task = tokio::spawn(pump_stream(
        stdout_reader,
        stdout_path,
        MAX_JOB_OUTPUT_BYTES,
    ));
    let err_task = tokio::spawn(pump_stream(
        stderr_reader,
        stderr_path,
        MAX_JOB_OUTPUT_BYTES,
    ));
    let response = json!({
        "ok": true,
        "jobId": job_id,
        "status": "running",
        "workspace": prepare_workspace_summary(workspace),
        "cwd": if prepared.cwd.is_empty() { Value::Null } else { json!(prepared.cwd) },
        "startedAt": started_at,
        "queueWaitMs": lease.queued_ms(),
    });
    let home_owned = home.to_path_buf();
    let files_meta = files.meta.clone();
    let files_stderr = files.stderr.clone();
    let job_id_task = job_id.clone();
    let workspace_id_task = workspace_id.clone();
    let activity_id_task = activity_id.clone();
    tokio::spawn(async move {
        let timeout = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(timeout);
        let mut timed_out = false;
        let code: Option<i32>;
        tokio::select! {
            result = child.wait() => {
                code = result.ok().and_then(|status| status.code());
            }
            _ = &mut timeout => {
                timed_out = true;
                if let Some(pid) = pid {
                    kill_pid_tree(pid);
                }
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                code = None;
            }
        }
        let (stdout_bytes, stdout_truncated) = out_task.await.unwrap_or((0, true));
        let (stderr_bytes, stderr_truncated) = err_task.await.unwrap_or((0, true));
        let mut job = job;
        let cancel_requested_now = cancel_requested.load(Ordering::SeqCst);
        let status = if cancel_requested_now {
            "cancelled"
        } else if timed_out {
            "timeout"
        } else if code == Some(0) {
            "done"
        } else {
            "failed"
        };
        let finished_at = now_ms();
        let stderr_tail = read_tail_sync(&files_stderr, 8192);
        let outcome = RemoteOutcome {
            ok: status == "done",
            code: if timed_out { None } else { code },
            stdout: String::new(),
            stderr: stderr_tail.clone(),
            message: String::new(),
            too_large: false,
            timed_out,
            stdout_bytes: Vec::new(),
        };
        let failure_kind = classify_remote_outcome(&outcome);
        let failure_text = truncate_utf16(format!("{stderr_tail}\n").trim(), 1000);
        let mut error_message: Option<String> = None;
        if status != "done" {
            if timed_out {
                error_message = Some(format!("远程作业超过 {timeout_ms} ms 已终止"));
            } else if !failure_text.is_empty() {
                error_message = Some(truncate_utf16(&failure_text, 240));
            } else if !stderr_tail.is_empty() {
                error_message = Some(truncate_utf16(stderr_tail.trim(), 240));
            } else {
                error_message = Some(format!("remote job {status}"));
            }
        }
        let meta_persisted = {
            let _state = JOB_STATE_LOCK
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(object) = job.as_object_mut() {
                object.insert("status".into(), json!(status));
                object.insert("ok".into(), json!(status == "done"));
                object.insert("timedOut".into(), json!(timed_out));
                object.insert("cancelRequested".into(), json!(cancel_requested_now));
                object.insert(
                    "exitCode".into(),
                    if timed_out {
                        Value::Null
                    } else {
                        code.map_or(Value::Null, |value| json!(value))
                    },
                );
                object.insert("signal".into(), Value::Null);
                object.insert("finishedAt".into(), json!(finished_at));
                object.insert(
                    "durationMs".into(),
                    json!((finished_at - started_at).max(0)),
                );
                object.insert(
                    "truncated".into(),
                    json!(stdout_truncated || stderr_truncated),
                );
                object.insert(
                    "outputTruncated".into(),
                    json!({"stdout": stdout_truncated, "stderr": stderr_truncated}),
                );
                object.insert(
                    "outputBytes".into(),
                    json!({"stdout": stdout_bytes, "stderr": stderr_bytes}),
                );
                if status != "done" {
                    object.insert("failureKind".into(), json!(failure_kind));
                    if let Some(message) = &error_message {
                        object.insert("error".into(), json!(message));
                    }
                }
            }
            let mut meta_persisted = false;
            for _ in 0..2 {
                if write_job_file(&files_meta, &job).is_ok() {
                    meta_persisted = true;
                    break;
                }
            }
            if !meta_persisted {
                let pending = PathBuf::from(format!("{}.pending", files_meta.to_string_lossy()));
                meta_persisted = write_job_file(&pending, &job).is_ok();
            }
            ACTIVE_JOBS
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .remove(&job_id_task);
            if status != "done"
                && (matches!(failure_kind, "auth" | "network" | "hostkey")
                    || (code == Some(255) && !stderr_tail.trim().is_empty()))
            {
                let health_error = if stderr_tail.is_empty() {
                    failure_text.clone()
                } else {
                    stderr_tail.clone()
                };
                set_remote_health(
                    &workspace_id_task,
                    &json!({
                        "status": "unhealthy",
                        "error": health_error,
                        "failureKind": failure_kind,
                    }),
                );
            }
            meta_persisted
        };

        let mut activity_result = Map::new();
        activity_result.insert("ok".into(), json!(status == "done"));
        activity_result.insert(
            "exitCode".into(),
            if timed_out {
                Value::Null
            } else {
                code.map_or(Value::Null, |value| json!(value))
            },
        );
        activity_result.insert("timedOut".into(), json!(timed_out));
        activity_result.insert(
            "truncated".into(),
            json!(stdout_truncated || stderr_truncated),
        );
        if let Some(message) = error_message {
            activity_result.insert("error".into(), json!(message));
        }
        finish_remote_activity(
            &workspace_id_task,
            &activity_id_task,
            &Value::Object(activity_result),
        );
        lease.release();
        prune_jobs(&home_owned);
        if let Some(on_settled) = on_settled {
            on_settled();
        }
        if status != "done"
            && meta_persisted
            && let Some(automation_hook) = automation_hook
        {
            let role = job
                .get("workspace")
                .and_then(|workspace| workspace.get("role"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut event = Map::new();
            event.insert("type".into(), json!("remote.job.failed"));
            event.insert("id".into(), json!(format!("job:{job_id_task}:{status}")));
            event.insert("workspaceId".into(), json!(workspace_id_task));
            if !role.is_empty() {
                event.insert("role".into(), json!(role));
            }
            event.insert("jobId".into(), json!(job_id_task));
            event.insert("status".into(), json!(status));
            event.insert(
                "command".into(),
                job.get("commandPreview").cloned().unwrap_or(json!("")),
            );
            if let Some(depth) = job
                .get("causationDepth")
                .filter(|value| value.as_i64().is_some())
            {
                event.insert("causationDepth".into(), depth.clone());
            }
            event.insert(
                "payload".into(),
                json!({
                    "exitCode": job.get("exitCode").cloned().unwrap_or(Value::Null),
                    "failureKind": job.get("failureKind").cloned().unwrap_or(json!("exit")),
                    "error": job.get("error").cloned().unwrap_or(json!("")),
                    "durationMs": job.get("durationMs").cloned().unwrap_or(json!(0)),
                }),
            );
            automation_hook(Value::Object(event));
        }
    });
    prune_jobs(home);
    Ok(response)
}

fn query_integer(query: &Query, name: &str) -> Option<f64> {
    let raw = query.get(name)?;
    if raw.is_empty() {
        return None;
    }
    let value = raw.trim().parse::<f64>().ok()?;
    if value.is_finite() && value.fract() == 0.0 {
        Some(value)
    } else {
        None
    }
}

fn job_route_path(path: &str) -> Option<Vec<String>> {
    let suffix = path.strip_prefix("/api/remote-jobs")?;
    if suffix.is_empty() {
        return Some(Vec::new());
    }
    let suffix = suffix.strip_prefix('/')?;
    Some(suffix.split('/').map(str::to_string).collect())
}

pub(crate) fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
) -> Option<ApiResult<Output>> {
    let parts = job_route_path(path)?;
    let home = &state.config.home;
    let result = match (method.as_str(), parts.as_slice()) {
        ("GET", []) => {
            let workspace_id = query.get("workspaceId").map(String::as_str).unwrap_or("");
            let limit_raw = query_integer(query, "limit");
            let limit = Some(match limit_raw {
                Some(value) => value.clamp(1.0, 200.0),
                None => 20.0,
            });
            list_remote_jobs(home, workspace_id, limit)
                .map(|jobs| ok(json!({"ok": true, "jobs": jobs})))
        }
        ("GET", [id]) => get_remote_job(home, id).map(ok),
        ("GET", [id, logs]) if logs == "logs" => {
            let offset_raw = query_integer(query, "offset");
            let limit_raw = query_integer(query, "limit");
            let offset = offset_raw.map(|value| value.max(0.0));
            let stream = query.get("stream").map(String::as_str);
            get_remote_job_log(home, id, stream, offset, limit_raw).map(ok)
        }
        ("POST", [id, cancel]) if cancel == "cancel" => cancel_remote_job(home, id).map(ok),
        (_, [_, logs]) if logs == "logs" => {
            Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
        }
        (_, [_, cancel]) if cancel == "cancel" => {
            Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
        }
        (_, []) => Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        _ => return None,
    };
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use crate::remote_runtime::{lock_test_runtime, reset_remote_runtime};
    use axum::Json;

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
    fn reads_hydrates_and_replays_job_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let root = state.config.home.join("remote-jobs");
        fs::create_dir_all(&root).unwrap();
        let id = "rj_cancelling_12345678";
        fs::write(
            root.join(format!("{id}.json")),
            serde_json::to_vec(&json!({"id": id, "status": "cancelling", "startedAt": now_ms() - 1000, "workspace": {"id": "rw_x"}})).unwrap(),
        )
        .unwrap();
        fs::write(root.join(format!("{id}.out")), b"hello").unwrap();
        let job = get_remote_job(&state.config.home, id).unwrap();
        assert_eq!(job["status"], "interrupted");
        assert_eq!(job["interrupted"], true);
        assert_eq!(job["outputBytes"]["stdout"], 5);
        assert_eq!(job["error"], "服务重启或作业进程已丢失");

        let id2 = "rj_replay_12345678";
        fs::write(
            root.join(format!("{id2}.json")),
            serde_json::to_vec(&json!({"id": id2, "status": "running", "startedAt": 1})).unwrap(),
        )
        .unwrap();
        fs::write(
            root.join(format!("{id2}.json.pending")),
            serde_json::to_vec(&json!({"id": id2, "status": "done", "ok": true})).unwrap(),
        )
        .unwrap();
        let listed = list_remote_jobs(&state.config.home, "", None).unwrap();
        assert_eq!(listed.len(), 2);
        let replayed = get_remote_job(&state.config.home, id2).unwrap();
        assert_eq!(replayed["status"], "done");
        assert!(!root.join(format!("{id2}.json.pending")).exists());
        let stored: Value =
            serde_json::from_slice(&fs::read(root.join(format!("{id2}.json"))).unwrap()).unwrap();
        assert_eq!(stored["ok"], true);
        assert_eq!(
            get_remote_job(&state.config.home, "bad")
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_ARGUMENTS")
        );
        assert_eq!(
            get_remote_job(&state.config.home, "rj_missing_12345678")
                .unwrap_err()
                .status
                .as_u16(),
            404
        );
    }

    #[test]
    fn streams_log_chunks_at_utf8_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let root = state.config.home.join("remote-jobs");
        fs::create_dir_all(&root).unwrap();
        let id = "rj_logs_12345678";
        fs::write(
            root.join(format!("{id}.json")),
            serde_json::to_vec(&json!({"id": id, "status": "running"})).unwrap(),
        )
        .unwrap();
        fs::write(root.join(format!("{id}.out")), "a中b".as_bytes()).unwrap();
        fs::write(root.join(format!("{id}.err")), b"err").unwrap();
        let both = get_remote_job_log(&state.config.home, id, None, None, None).unwrap();
        assert_eq!(both["stream"], "both");
        assert_eq!(both["stdout"]["text"], "a中b");
        assert_eq!(both["stdout"]["totalBytes"], 5);
        assert_eq!(both["stderr"]["text"], "err");
        let first =
            get_remote_job_log(&state.config.home, id, Some("stdout"), Some(0.0), Some(2.0))
                .unwrap();
        assert_eq!(first["text"], "a");
        assert_eq!(first["bytes"], 1);
        assert_eq!(first["nextOffset"], 1);
        assert_eq!(first["eof"], false);
        let stalled =
            get_remote_job_log(&state.config.home, id, Some("stdout"), Some(1.0), Some(2.0))
                .unwrap();
        assert_eq!(stalled["text"], "");
        assert_eq!(stalled["bytes"], 0);
        assert_eq!(stalled["nextOffset"], 1);
        assert_eq!(stalled["eof"], false);
        let second =
            get_remote_job_log(&state.config.home, id, Some("stdout"), Some(1.0), Some(3.0))
                .unwrap();
        assert_eq!(second["text"], "中");
        assert_eq!(second["bytes"], 3);
        assert_eq!(second["nextOffset"], 4);
        assert_eq!(second["eof"], false);
        let eof = get_remote_job_log(&state.config.home, id, Some("stdout"), Some(4.0), Some(2.0))
            .unwrap();
        assert_eq!(eof["text"], "b");
        assert_eq!(eof["eof"], true);
        let invalid =
            get_remote_job_log(&state.config.home, id, Some("bad"), None, None).unwrap_err();
        assert_eq!(invalid.status.as_u16(), 400);
        assert_eq!(invalid.body.error, "stream 必须是 both / stdout / stderr");
    }

    #[tokio::test]
    async fn runs_background_jobs_captures_logs_and_cancels() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let workspace = json!({
            "id": "rw_job", "name": "Job Box", "role": "build", "maxConcurrent": 1,
            "remote": {"kind": "ssh", "host": "example.com", "user": "deploy", "port": null, "identityFile": "", "cwd": "/srv/app"}
        });
        let env = HashMap::new();
        // Use a local command directly to avoid requiring an SSH binary.
        let prepared = local_command("echo out-line", "echo out-line & echo err-line 1>&2");
        let started = start_job_for_test(&state, &workspace, &env, prepared, 5000)
            .await
            .unwrap();
        let job_id = started["jobId"].as_str().unwrap().to_string();
        assert_eq!(started["status"], "running");
        let finished = wait_job(&state.config.home, &job_id).await;
        assert_eq!(finished["status"], "done");
        assert_eq!(finished["ok"], true);
        assert_eq!(finished["exitCode"], 0);
        assert_eq!(finished["workspace"]["id"], "rw_job");
        let logs = get_remote_job_log(&state.config.home, &job_id, None, None, None).unwrap();
        assert!(
            logs["stdout"]["text"]
                .as_str()
                .unwrap()
                .contains("out-line")
        );
        assert!(
            logs["stderr"]["text"]
                .as_str()
                .unwrap()
                .contains("err-line")
        );
        let out_only =
            get_remote_job_log(&state.config.home, &job_id, Some("stdout"), None, None).unwrap();
        assert_eq!(out_only["stream"], "stdout");
        assert!(out_only["text"].as_str().unwrap().contains("out-line"));
        let cancelled = cancel_remote_job(&state.config.home, &job_id).unwrap();
        assert_eq!(cancelled["cancelRequested"], false);
        assert_eq!(cancelled["alreadyFinished"], true);
        assert_eq!(cancelled["status"], "done");

        let sleep = local_command("sleep 5", "ping -n 6 127.0.0.1 >nul");
        let running = start_job_for_test(&state, &workspace, &env, sleep, 60000)
            .await
            .unwrap();
        let running_id = running["jobId"].as_str().unwrap().to_string();
        let cancel = cancel_remote_job(&state.config.home, &running_id).unwrap();
        assert_eq!(cancel["cancelRequested"], true);
        assert_eq!(cancel["status"], "cancelling");
        let final_job = wait_job(&state.config.home, &running_id).await;
        assert_eq!(final_job["status"], "cancelled");
        assert_eq!(final_job["ok"], false);
        reset_remote_runtime();
    }

    fn local_command(
        _unix: &str,
        _windows: &str,
    ) -> crate::remote_command::PreparedRemoteExecution {
        #[cfg(windows)]
        {
            crate::remote_command::PreparedRemoteExecution {
                cwd: "/srv/app".into(),
                executable: "cmd".into(),
                args: vec!["/C".into(), _windows.into()],
            }
        }
        #[cfg(not(windows))]
        {
            crate::remote_command::PreparedRemoteExecution {
                cwd: "/srv/app".into(),
                executable: "sh".into(),
                args: vec!["-c".into(), _unix.into()],
            }
        }
    }

    async fn start_job_for_test(
        state: &AppState,
        workspace: &Value,
        env: &HashMap<String, String>,
        prepared: crate::remote_command::PreparedRemoteExecution,
        timeout_ms: u64,
    ) -> ApiResult<Value> {
        // Bypass SSH preparation for the local test process.
        let job_id = format!(
            "rj_test_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        );
        let home = &state.config.home;
        let root = jobs_root(home)?;
        fs::create_dir_all(&root).unwrap();
        let files = JobFiles {
            meta: root.join(format!("{job_id}.json")),
            stdout: root.join(format!("{job_id}.out")),
            stderr: root.join(format!("{job_id}.err")),
        };
        fs::write(&files.stdout, b"").unwrap();
        fs::write(&files.stderr, b"").unwrap();
        let started_at = now_ms();
        let job = json!({
            "id": job_id, "status": "running", "ok": null, "exitCode": null,
            "timedOut": false, "cancelRequested": false, "truncated": false,
            "outputTruncated": {"stdout": false, "stderr": false},
            "workspace": prepare_workspace_summary(workspace),
            "commandPreview": "test", "cwd": prepared.cwd,
            "startedAt": started_at, "finishedAt": null, "durationMs": null,
            "queueWaitMs": 0, "timeoutMs": timeout_ms, "background": true,
            "outputLimitBytes": MAX_JOB_OUTPUT_BYTES,
        });
        write_job_file(&files.meta, &job).unwrap();
        let mut child = spawn_job_child(&prepared, env).unwrap();
        let pid = child.id();
        let cancel_requested = Arc::new(AtomicBool::new(false));
        ACTIVE_JOBS.lock().unwrap().insert(
            job_id.clone(),
            ActiveJob {
                pid,
                cancel_requested: Arc::clone(&cancel_requested),
            },
        );
        let stdout_reader = child.stdout.take().unwrap();
        let stderr_reader = child.stderr.take().unwrap();
        let out_task = tokio::spawn(pump_stream(
            stdout_reader,
            files.stdout.clone(),
            MAX_JOB_OUTPUT_BYTES,
        ));
        let err_task = tokio::spawn(pump_stream(
            stderr_reader,
            files.stderr.clone(),
            MAX_JOB_OUTPUT_BYTES,
        ));
        let meta = files.meta.clone();
        let job_id_task = job_id.clone();
        tokio::spawn(async move {
            let mut job = job;
            let (stdout_bytes, stdout_truncated) = out_task.await.unwrap_or((0, true));
            let (stderr_bytes, stderr_truncated) = err_task.await.unwrap_or((0, true));
            let status_result = child.wait().await;
            let code = status_result.ok().and_then(|status| status.code());
            let cancelled = cancel_requested.load(Ordering::SeqCst);
            let status = if cancelled {
                "cancelled"
            } else if code == Some(0) {
                "done"
            } else {
                "failed"
            };
            let finished_at = now_ms();
            let _state = JOB_STATE_LOCK.lock().unwrap();
            if let Some(object) = job.as_object_mut() {
                object.insert("status".into(), json!(status));
                object.insert("ok".into(), json!(status == "done"));
                object.insert(
                    "exitCode".into(),
                    code.map_or(Value::Null, |value| json!(value)),
                );
                object.insert("signal".into(), Value::Null);
                object.insert("finishedAt".into(), json!(finished_at));
                object.insert(
                    "durationMs".into(),
                    json!((finished_at - started_at).max(0)),
                );
                object.insert(
                    "truncated".into(),
                    json!(stdout_truncated || stderr_truncated),
                );
                object.insert(
                    "outputTruncated".into(),
                    json!({"stdout": stdout_truncated, "stderr": stderr_truncated}),
                );
                object.insert(
                    "outputBytes".into(),
                    json!({"stdout": stdout_bytes, "stderr": stderr_bytes}),
                );
            }
            let _ = write_job_file(&meta, &job);
            ACTIVE_JOBS.lock().unwrap().remove(&job_id_task);
        });
        let _ = env;
        let _ = timeout_ms;
        Ok(json!({"ok": true, "jobId": job_id, "status": "running"}))
    }

    async fn wait_job(home: &Path, job_id: &str) -> Value {
        for _ in 0..200 {
            let job = get_remote_job(home, job_id).unwrap();
            let status = job.get("status").and_then(Value::as_str).unwrap_or("");
            if matches!(status, "done" | "failed" | "cancelled" | "timeout") {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("job did not finish");
    }

    #[tokio::test]
    async fn job_routes_validate_methods_and_missing_jobs() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let env = Query::new();
        let response = handle(&state, &Method::GET, "/api/remote-jobs", &env)
            .unwrap()
            .map(|(_, Json(value))| value)
            .unwrap();
        assert_eq!(response["ok"], true);
        assert_eq!(response["jobs"], json!([]));
        let missing = handle(
            &state,
            &Method::GET,
            "/api/remote-jobs/rj_missing_12345678",
            &env,
        )
        .unwrap()
        .map(|(_, Json(_))| ())
        .unwrap_err();
        assert_eq!(missing.status.as_u16(), 404);
        let method = handle(&state, &Method::POST, "/api/remote-jobs", &env)
            .unwrap()
            .map(|(_, Json(_))| ())
            .unwrap_err();
        assert_eq!(method.status.as_u16(), 405);
        assert!(handle(&state, &Method::GET, "/api/other", &env).is_none());
    }
}
