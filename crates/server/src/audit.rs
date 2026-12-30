//! Append-only audit log.
use crate::AppState;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use tokio::sync::Mutex as AsyncMutex;

pub const AUDIT_FILE: &str = "audit.jsonl";
pub const AUDIT_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const AUDIT_MAX_ROTATIONS: usize = 3;
pub const AUDIT_DEFAULT_LIMIT: usize = 200;
pub const AUDIT_MAX_LIMIT: usize = 1000;
const AUDIT_READ_TAIL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ROUTE_CHARS: usize = 500;
const MAX_SUMMARY_CHARS: usize = 400;
const MAX_PROJECT_CHARS: usize = 1024;

fn write_queues() -> &'static Mutex<HashMap<PathBuf, &'static AsyncMutex<()>>> {
    static QUEUES: OnceLock<Mutex<HashMap<PathBuf, &'static AsyncMutex<()>>>> = OnceLock::new();
    QUEUES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn queue_for(path: &Path) -> &'static AsyncMutex<()> {
    let mut queues = write_queues().lock().expect("audit queue poisoned");
    if let Some(queue) = queues.get(path) {
        return queue;
    }
    let queue: &'static AsyncMutex<()> = Box::leak(Box::new(AsyncMutex::new(())));
    queues.insert(path.to_path_buf(), queue);
    queue
}

fn control_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\x00-\x1f\x7f]").unwrap())
}

fn secret_patterns() -> &'static [(Regex, &'static str); 4] {
    static PATTERNS: OnceLock<[(Regex, &'static str); 4]> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            (
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+").unwrap(),
                "Bearer [redacted]",
            ),
            (
                Regex::new(r"\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs]|AKIA|AIza)[A-Za-z0-9_-]{8,}\b").unwrap(),
                "[redacted]",
            ),
            (
                Regex::new(r"(?i)([?&](?:token|key|api[_-]?key|apikey|secret|password|sig|signature)=)[^&\s#]+").unwrap(),
                "${1}[redacted]",
            ),
            (
                Regex::new(r#"(?i)\b(token|secret|password|api[_-]?key|apikey)\s*[:=]\s*["']?[^\s"',;]+"#).unwrap(),
                "${1}=[redacted]",
            ),
        ]
    })
}

fn allowed_actor(value: &str) -> bool {
    matches!(value, "ui" | "mcp" | "read" | "system")
}

/** Strip control characters and common secret shapes from a short audit string. */
pub fn sanitize_audit_text(value: &str, max: usize) -> String {
    let mut text = control_re().replace_all(value, " ").trim().to_string();
    for (pattern, replacement) in secret_patterns() {
        text = pattern.replace_all(&text, *replacement).into_owned();
    }
    let limit = max.max(1);
    text.chars().take(limit).collect()
}

fn sanitize_project(value: &str) -> Option<String> {
    let text = control_re().replace_all(value, "").trim().to_string();
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(MAX_PROJECT_CHARS).collect())
}

fn comparable_path(value: &str) -> String {
    let text = value.trim();
    if text.is_empty() {
        return String::new();
    }
    let resolved = dunce_canonicalize_fallback(text);
    if cfg!(windows) {
        resolved.replace('/', "\\").to_lowercase()
    } else {
        resolved
    }
}

fn dunce_canonicalize_fallback(value: &str) -> String {
    let path = Path::new(value);
    if let Ok(canonical) = path.canonicalize() {
        return canonical.to_string_lossy().into_owned();
    }
    if path.is_absolute() {
        return path.to_string_lossy().into_owned();
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(path).to_string_lossy().into_owned())
        .unwrap_or_else(|_| value.to_string())
}

pub fn audit_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join(AUDIT_FILE)
}

fn sanitize_route(value: &str) -> String {
    sanitize_audit_text(value, MAX_ROUTE_CHARS)
}

fn sanitize_summary(value: &str) -> String {
    sanitize_audit_text(value, MAX_SUMMARY_CHARS)
}

fn sanitize_target(value: &str) -> String {
    sanitize_audit_text(value, 200)
}

fn sanitize_req_id(value: &str) -> String {
    sanitize_audit_text(value, 64)
}

fn sanitize_method(value: &str) -> String {
    let method = sanitize_audit_text(value, 16).to_uppercase();
    if method.is_empty() {
        "GET".to_string()
    } else {
        method
    }
}

fn entry_u64(entry: &Value, key: &str) -> Option<u64> {
    entry.get(key).and_then(Value::as_u64)
}

fn entry_i64(entry: &Value, key: &str) -> Option<i64> {
    entry.get(key).and_then(Value::as_i64)
}

fn entry_string<'a>(entry: &'a Value, key: &str) -> &'a str {
    entry.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Build one normalized audit record; never includes request/response bodies.
pub fn normalize_audit_entry(entry: &Value) -> Value {
    let now_ms = entry_u64(entry, "ms")
        .filter(|value| *value > 0)
        .or_else(|| {
            entry_i64(entry, "ms")
                .and_then(|value| u64::try_from(value).ok())
                .filter(|value| *value > 0)
        })
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis() as u64);
    let status = entry
        .get("status")
        .and_then(Value::as_i64)
        .and_then(|value| {
            if value >= 0 && value <= i64::from(i32::MAX) {
                Some(value)
            } else {
                None
            }
        });
    let method = sanitize_method(entry_string(entry, "method"));
    let route = sanitize_route(entry_string(entry, "route"));
    let actor_raw = entry_string(entry, "actor").to_lowercase();
    let actor = if allowed_actor(&actor_raw) {
        actor_raw
    } else {
        "ui".to_string()
    };
    let result = match entry.get("result").and_then(Value::as_str) {
        Some("ok" | "denied" | "error" | "unknown") => {
            entry["result"].as_str().unwrap().to_string()
        }
        _ => match status {
            None => "unknown".to_string(),
            Some(status) if (200..400).contains(&status) => "ok".to_string(),
            Some(status) if status >= 500 => "error".to_string(),
            Some(_) => "denied".to_string(),
        },
    };
    let ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now_ms as i64)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let mut record = json!({
        "ts": ts,
        "ms": now_ms,
        "actor": actor,
        "method": method,
        "route": route,
        "status": status.map(Value::from).unwrap_or(Value::Null),
        "result": result,
    });

    if let Some(duration) = entry.get("durationMs").and_then(Value::as_f64) {
        if duration.is_finite() && duration >= 0.0 {
            record["durationMs"] = json!(duration.round() as i64);
        }
    } else if let Some(duration) = entry.get("durationMs").and_then(Value::as_i64)
        && duration >= 0
    {
        record["durationMs"] = json!(duration);
    }

    let req_id = sanitize_req_id(entry_string(entry, "reqId"));
    if !req_id.is_empty() {
        record["reqId"] = json!(req_id);
    }
    if let Some(project) = entry
        .get("project")
        .and_then(Value::as_str)
        .and_then(sanitize_project)
    {
        record["project"] = json!(project);
    }
    let target = sanitize_target(entry_string(entry, "target"));
    if !target.is_empty() {
        record["target"] = json!(target);
    }
    let summary = sanitize_summary(entry_string(entry, "summary"));
    if !summary.is_empty() {
        record["summary"] = json!(summary);
    }
    record
}

fn rotate_if_needed(file: &Path, max_bytes: u64) -> std::io::Result<()> {
    let metadata = match fs::metadata(file) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.len() < max_bytes {
        return Ok(());
    }
    for index in (1..AUDIT_MAX_ROTATIONS).rev() {
        let from = file.with_extension(format!("jsonl.{index}"));
        let to = file.with_extension(format!("jsonl.{}", index + 1));
        match fs::rename(&from, &to) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    fs::rename(file, file.with_extension("jsonl.1"))
}

fn append_record_sync(file: &Path, record: &Value, max_bytes: u64) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    rotate_if_needed(file, max_bytes)?;
    let mut options = OpenOptions::new();
    options.create(true).append(true).read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file_handle = options.open(file)?;
    let line = serde_json::to_string(record).unwrap_or_else(|_| "{}".to_string());
    file_handle.write_all(line.as_bytes())?;
    file_handle.write_all(b"\n")?;
    file_handle.sync_data()?;
    Ok(())
}

pub async fn append_audit(
    config_dir: &Path,
    entry: Value,
    max_bytes: Option<u64>,
) -> Option<Value> {
    let file = audit_file_path(config_dir);
    let record = normalize_audit_entry(&entry);
    let threshold = max_bytes
        .filter(|value| *value > 0)
        .unwrap_or(AUDIT_MAX_BYTES);
    let queue = queue_for(&file);
    let _guard = queue.lock().await;
    let file_for_task = file.clone();
    let record_for_task = record.clone();
    let result = tokio::task::spawn_blocking(move || {
        append_record_sync(&file_for_task, &record_for_task, threshold)
    })
    .await;
    match result {
        Ok(Ok(())) => Some(record),
        _ => None,
    }
}

/// Append one audit record (best-effort: never panics/throws into callers).
pub(crate) async fn append(state: &AppState, entry: Value) {
    let _ = append_audit(&state.config.home, entry, None).await;
}

fn parse_since_ms(value: Option<&String>) -> Option<u64> {
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(numeric) = raw.parse::<u64>()
        && numeric > 0
    {
        return Some(numeric);
    }
    if let Ok(numeric) = raw.parse::<i64>()
        && numeric > 0
    {
        return Some(numeric as u64);
    }
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|value| value.timestamp_millis())
        .and_then(|value| u64::try_from(value).ok())
}

fn read_tail_sync(file: &Path) -> std::io::Result<String> {
    let mut handle = fs::File::open(file)?;
    let metadata = handle.metadata()?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Ok(String::new());
    }
    let len = metadata.len();
    let start = len.saturating_sub(AUDIT_READ_TAIL_BYTES);
    let mut buf = Vec::new();
    if start > 0 {
        handle.seek(SeekFrom::Start(start))?;
        handle.read_to_end(&mut buf)?;
        if let Some(pos) = buf.iter().position(|byte| *byte == b'\n') {
            buf = buf[(pos + 1)..].to_vec();
        }
    } else {
        handle.read_to_end(&mut buf)?;
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

pub async fn read_audit_log(
    config_dir: &Path,
    since: Option<&String>,
    project: Option<&String>,
    actor: Option<&String>,
    limit: Option<usize>,
) -> Vec<Value> {
    let file = audit_file_path(config_dir);
    let text = match tokio::task::spawn_blocking(move || read_tail_sync(&file)).await {
        Ok(Ok(text)) => text,
        _ => return Vec::new(),
    };
    if text.is_empty() {
        return Vec::new();
    }
    let since_ms = parse_since_ms(since);
    let project_key = project
        .map(|value| comparable_path(value))
        .unwrap_or_default();
    let actor_filter = actor
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_default();
    let mut cleaned = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if !parsed.is_object() {
            continue;
        }
        let entry = normalize_audit_entry(&parsed);
        if let Some(since_ms) = since_ms
            && entry.get("ms").and_then(Value::as_u64).unwrap_or(0) < since_ms
        {
            continue;
        }
        if !actor_filter.is_empty()
            && entry.get("actor").and_then(Value::as_str).unwrap_or("") != actor_filter
        {
            continue;
        }
        if !project_key.is_empty() {
            let entry_project = entry.get("project").and_then(Value::as_str).unwrap_or("");
            if comparable_path(entry_project) != project_key {
                continue;
            }
        }
        cleaned.push(entry);
    }
    let cap = limit
        .unwrap_or(AUDIT_DEFAULT_LIMIT)
        .clamp(1, AUDIT_MAX_LIMIT);
    if cleaned.len() > cap {
        cleaned = cleaned.split_off(cleaned.len() - cap);
    }
    cleaned.reverse();
    cleaned
}
