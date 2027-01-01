//! Parallel-agent comparison dispatch and durable archive.
//!
//! Legacy reference: `src/agent-comparison.js`, `src/comparison-archive.js`.
use crate::routes::{Output, Query, ok};
use crate::session_usage::{is_absolute_like_js, resolve_path};
use crate::task_dispatch::{is_available_agent, matches_target};
use crate::task_dispatch_route::{
    budget_override_allowed, exceeded_message, indeterminate_message,
};
use crate::task_execution::pane_belongs_to_project;
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

const ARCHIVE_FILE: &str = "agent-comparison.json";
const COMPARISON_ARCHIVE_VERSION: u64 = 1;
const MAX_PROJECT_RECORDS: usize = 8;
const MAX_TOTAL_RECORDS: usize = 200;
const MAX_STORED_RECORD_BYTES: usize = 128 * 1024;
const MAX_STORED_OUTPUT: usize = 20000;
const MAX_STORED_PROMPT: usize = 6000;
const MAX_PANES_PER_RECORD: usize = 6;
const MAX_PATH_LENGTH: usize = 4096;

static ANSI_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"[\u{001B}\u{009B}][\[\]()#;?]*(?:(?:(?:[a-zA-Z0-9]*(?:;[-a-zA-Z0-9/#&.:=?%@~_]+)*)?\u{0007})|(?:(?:[0-9]{1,4}(?:[;:][0-9]{0,4})*)?[0-9A-PR-TZcf-nq-uy=><~]))",
    )
    .expect("ansi pattern")
});
static CONTROL_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\u{0000}-\u{0008}\u{000B}\u{000C}\u{000E}-\u{001F}\u{007F}-\u{009F}]")
        .expect("control pattern")
});

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn has_control_test(text: &str) -> bool {
    text.chars().any(|ch| {
        let code = ch as u32;
        code <= 0x08
            || code == 0x0b
            || code == 0x0c
            || (0x0e..=0x1f).contains(&code)
            || (0x7f..=0x9f).contains(&code)
    })
}

pub(crate) fn clean_text(value: &str, max: usize) -> String {
    if value.is_empty() {
        return String::new();
    }
    let without_ansi = ANSI_PATTERN.replace_all(value, "");
    let normalized = without_ansi
        .replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{2029}'], "\n");
    let cleaned = CONTROL_PATTERN.replace_all(&normalized, "");
    cleaned.chars().take(max).collect()
}

fn require_project_path(value: Option<&Value>) -> ApiResult<String> {
    let Some(text) = value.and_then(Value::as_str).map(str::trim) else {
        return Err(ApiError::new(
            400,
            "INVALID_PROJECT_PATH",
            "projectPath 必须是绝对路径",
        ));
    };
    if text.is_empty()
        || text.encode_utf16().count() > MAX_PATH_LENGTH
        || !is_absolute_like_js(text)
        || has_control_test(text)
    {
        return Err(ApiError::new(
            400,
            "INVALID_PROJECT_PATH",
            "projectPath 必须是绝对路径",
        ));
    }
    Ok(text.to_string())
}

fn comparison_archive_key(project_path: &str) -> String {
    let resolved = resolve_path(Path::new(project_path));
    let mut text = crate::state::display_path(&resolved);
    if cfg!(windows) {
        text = text.replace('/', "\\").to_lowercase();
    }
    let trimmed = text.trim_end_matches(['/', '\\']).to_string();
    if trimmed.is_empty() { text } else { trimmed }
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
}

fn sanitize_target(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let id_value = object.get("id")?;
    let id = clean_text(id_value.as_str().unwrap_or(""), 128)
        .trim()
        .to_string();
    if id.is_empty() {
        return None;
    }
    let mut target = Map::new();
    target.insert("id".into(), Value::String(id));
    for (key, max) in [
        ("agentId", 64),
        ("source", 32),
        ("cwd", 1024),
        ("projectPath", 1024),
        ("sessionId", 256),
        ("sessionPath", 1024),
    ] {
        match object.get(key) {
            Some(Value::String(text)) if !text.is_empty() => {
                target.insert(key.into(), Value::String(clean_text(text, max)));
            }
            Some(Value::Null) => {
                target.insert(key.into(), Value::Null);
            }
            _ => {}
        }
    }
    for key in ["createdAt", "restarts", "pid"] {
        match object.get(key) {
            Some(value) if finite_number(Some(value)).is_some() => {
                target.insert(key.into(), value.clone());
            }
            Some(Value::Null) => {
                target.insert(key.into(), Value::Null);
            }
            _ => {}
        }
    }
    Some(Value::Object(target))
}

fn sanitize_pane(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let target = sanitize_target(object.get("target")?)?;
    let target_id = target
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let name = clean_text(
        object.get("name").and_then(Value::as_str).unwrap_or(""),
        120,
    )
    .trim()
    .to_string();
    let name = if name.is_empty() { target_id } else { name };
    let session = clean_text(
        object.get("session").and_then(Value::as_str).unwrap_or(""),
        256,
    );
    let output = clean_text(
        object.get("output").and_then(Value::as_str).unwrap_or(""),
        MAX_STORED_OUTPUT,
    );
    let usage = clean_text(
        object.get("usage").and_then(Value::as_str).unwrap_or(""),
        500,
    );
    let stopped = object
        .get("stopped")
        .filter(|value| finite_number(Some(value)).is_some())
        .cloned()
        .unwrap_or(json!(0));
    Some(json!({
        "name": name,
        "target": target,
        "session": session,
        "output": output,
        "usage": usage,
        "stopped": stopped,
    }))
}

fn record_bytes(record: &Value) -> usize {
    serde_json::to_string(record).map_or(0, |text| text.len())
}

fn fit_record(mut record: Value) -> Value {
    while record_bytes(&record) > MAX_STORED_RECORD_BYTES {
        let mut longest: Option<(usize, usize)> = None;
        if let Some(panes) = record.get("panes").and_then(Value::as_array) {
            for (index, pane) in panes.iter().enumerate() {
                let length = pane
                    .get("output")
                    .and_then(Value::as_str)
                    .map(|text| text.chars().count())
                    .unwrap_or(0);
                if longest.is_none_or(|(_, best)| length > best) {
                    longest = Some((index, length));
                }
            }
        }
        if let Some((index, length)) = longest
            && length > 0
        {
            let current = record["panes"][index]["output"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let next: String = current.chars().take(length / 2).collect();
            record["panes"][index]["output"] = json!(next);
            continue;
        }
        let prompt = record
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if prompt.is_empty() {
            break;
        }
        let next: String = prompt
            .chars()
            .take(prompt.chars().count() / 2)
            .collect::<String>()
            .trim()
            .to_string();
        record["prompt"] = json!(next);
    }
    record
}

fn to_base36(value: i64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_string();
    }
    let negative = value < 0;
    let mut current = value.unsigned_abs();
    let mut out = Vec::new();
    while current > 0 {
        out.push(DIGITS[(current % 36) as usize] as char);
        current /= 36;
    }
    if negative {
        out.push('-');
    }
    out.iter().rev().collect()
}

fn sanitize_comparison_record(raw: &Value, now: i64) -> Option<Value> {
    let object = raw.as_object()?;
    let prompt = clean_text(
        object.get("prompt").and_then(Value::as_str).unwrap_or(""),
        MAX_STORED_PROMPT,
    )
    .trim()
    .to_string();
    if prompt.is_empty() {
        return None;
    }
    let mut panes: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in object
        .get("panes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if panes.len() >= MAX_PANES_PER_RECORD {
            break;
        }
        let Some(pane) = sanitize_pane(item) else {
            continue;
        };
        let id = pane["target"]["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        panes.push(pane);
    }
    if panes.is_empty() {
        return None;
    }
    let at = finite_number(object.get("at"))
        .map(|value| value.trunc() as i64)
        .unwrap_or(now);
    let updated_at = finite_number(object.get("updatedAt"))
        .map(|value| value.trunc() as i64)
        .unwrap_or(at);
    let raw_id = clean_text(object.get("id").and_then(Value::as_str).unwrap_or(""), 128)
        .trim()
        .to_string();
    let id = if raw_id.is_empty() {
        let digest = crate::mcp_injection::sha1_hex(prompt.as_bytes());
        format!("{}-{}", to_base36(at), &digest[..10])
    } else {
        raw_id
    };
    Some(fit_record(json!({
        "id": id,
        "at": at,
        "updatedAt": updated_at,
        "prompt": prompt,
        "panes": panes,
    })))
}

fn sanitize_comparison_records(records: &[Value], now: i64) -> Vec<Value> {
    let mut result: Vec<Value> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    for raw in records {
        let Some(record) = sanitize_comparison_record(raw, now) else {
            continue;
        };
        let id = record["id"].as_str().unwrap_or("").to_string();
        if !ids.insert(id) {
            continue;
        }
        result.push(record);
    }
    result.sort_by(|left, right| {
        let left_at = left["at"].as_i64().unwrap_or(0);
        let right_at = right["at"].as_i64().unwrap_or(0);
        right_at.cmp(&left_at).then_with(|| {
            let left_updated = left["updatedAt"].as_i64().unwrap_or(0);
            let right_updated = right["updatedAt"].as_i64().unwrap_or(0);
            right_updated.cmp(&left_updated)
        })
    });
    result.truncate(MAX_PROJECT_RECORDS);
    result
}

fn enforce_total(archive: &mut Value) -> usize {
    let Some(projects) = archive.get("projects").and_then(Value::as_object) else {
        return 0;
    };
    let mut entries: Vec<(String, usize, f64)> = Vec::new();
    for (key, project) in projects {
        if let Some(records) = project.get("records").and_then(Value::as_array) {
            for (index, record) in records.iter().enumerate() {
                let updated = finite_number(record.get("updatedAt")).unwrap_or(0.0);
                entries.push((key.clone(), index, updated));
            }
        }
    }
    if entries.len() <= MAX_TOTAL_RECORDS {
        return 0;
    }
    entries.sort_by(|left, right| {
        left.2
            .partial_cmp(&right.2)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let drop_count = entries.len() - MAX_TOTAL_RECORDS;
    let mut dropped: HashMap<String, HashSet<usize>> = HashMap::new();
    for (key, index, _) in entries.into_iter().take(drop_count) {
        dropped.entry(key).or_default().insert(index);
    }
    let Some(projects_mut) = archive.get_mut("projects").and_then(Value::as_object_mut) else {
        return 0;
    };
    let mut remove_keys: Vec<String> = Vec::new();
    for (key, project) in projects_mut.iter_mut() {
        let Some(drop_indexes) = dropped.get(key) else {
            continue;
        };
        let Some(records) = project.get_mut("records").and_then(Value::as_array_mut) else {
            continue;
        };
        let mut index = 0;
        records.retain(|_| {
            let keep = !drop_indexes.contains(&index);
            index += 1;
            keep
        });
        if records.is_empty() {
            remove_keys.push(key.clone());
        }
    }
    for key in &remove_keys {
        projects_mut.remove(key);
    }
    drop_count
}

fn empty_archive() -> Value {
    json!({
        "version": COMPARISON_ARCHIVE_VERSION,
        "revision": 0,
        "projects": {},
    })
}

fn normalize_archive(parsed: &Value) -> Value {
    let mut archive = empty_archive();
    let revision = finite_number(parsed.get("revision"))
        .filter(|value| *value >= 0.0)
        .map(|value| value.floor() as i64)
        .unwrap_or(0);
    archive["revision"] = json!(revision);
    if let Some(projects) = parsed.get("projects").and_then(Value::as_object) {
        let now = now_ms();
        for (key, value) in projects {
            let Some(object) = value.as_object() else {
                continue;
            };
            let Some(project_path) = object
                .get("projectPath")
                .and_then(Value::as_str)
                .map(|text| require_project_path(Some(&Value::String(text.to_string()))))
                .and_then(Result::ok)
            else {
                continue;
            };
            if comparison_archive_key(&project_path) != *key {
                continue;
            }
            let records_raw = object
                .get("records")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let records = sanitize_comparison_records(&records_raw, now);
            if !records.is_empty() {
                archive["projects"][key.as_str()] = json!({
                    "projectPath": project_path,
                    "records": records,
                });
            }
        }
    }
    enforce_total(&mut archive);
    archive
}

fn validate_archive(value: Value) -> agentsplit_persistence::Result<Value> {
    let Some(object) = value.as_object() else {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "unexpected archive envelope",
        ));
    };
    if object.get("version").and_then(Value::as_u64) != Some(COMPARISON_ARCHIVE_VERSION) {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "unexpected archive envelope",
        ));
    }
    if let Some(projects) = object.get("projects")
        && !projects.is_object()
    {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "unexpected archive envelope",
        ));
    }
    Ok(normalize_archive(&value))
}

fn archive_store(file: &Path) -> Result<JsonStore, StoreError> {
    let mut spec = StoreSpec::new(file, empty_archive());
    spec.version = Some(COMPARISON_ARCHIVE_VERSION as u32);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(validate_archive));
    JsonStore::new(spec)
}

fn refusal_error(error: &StoreError) -> Option<ApiError> {
    match error.code {
        "STORE_VERSION_AHEAD" => Some(ApiError::new(
            409,
            "STORE_VERSION_AHEAD",
            format!("对比归档来自较新版本，当前版本拒绝覆盖：{error}"),
        )),
        "STORE_TOO_LARGE" => Some(ApiError::new(
            413,
            "STORE_TOO_LARGE",
            format!("对比归档超过大小上限，当前版本拒绝覆盖：{error}"),
        )),
        _ => None,
    }
}

fn quarantine(file: &Path) {
    let target = PathBuf::from(format!("{}.corrupt-{}", file.to_string_lossy(), now_ms()));
    let _ = fs::rename(file, target);
}

fn read_archive(file: &Path) -> ApiResult<Value> {
    let store = archive_store(file).map_err(|error| {
        refusal_error(&error).unwrap_or_else(|| {
            ApiError::new(
                503,
                "ARCHIVE_UNREADABLE",
                format!("无法读取对比归档：{error}"),
            )
        })
    })?;
    match store.read() {
        Ok(value) => Ok(value),
        Err(error) => {
            if let Some(refusal) = refusal_error(&error) {
                return Err(refusal);
            }
            if error.code == "STORE_CORRUPT" {
                quarantine(file);
                return Ok(empty_archive());
            }
            Err(ApiError::new(
                503,
                "ARCHIVE_UNREADABLE",
                format!("无法读取对比归档：{error}"),
            ))
        }
    }
}

fn static_error_code(code: Option<&str>) -> &'static str {
    match code {
        Some("ARCHIVE_REVISION") => "ARCHIVE_REVISION",
        Some("INVALID_PROJECT_PATH") => "INVALID_PROJECT_PATH",
        Some("INVALID_RECORDS") => "INVALID_RECORDS",
        Some("INVALID_REVISION") => "INVALID_REVISION",
        Some("INVALID_RECORD") => "INVALID_RECORD",
        _ => "ARCHIVE_TASK_FAILED",
    }
}

fn mutate_archive<T, F>(file: &Path, task: F) -> ApiResult<T>
where
    F: FnOnce(&mut Value) -> ApiResult<T>,
{
    // Read first so corrupt archives are quarantined before the write pass.
    let _ = read_archive(file)?;
    let store = archive_store(file).map_err(|error| {
        ApiError::new(
            503,
            "ARCHIVE_UNREADABLE",
            format!("无法读取对比归档：{error}"),
        )
    })?;
    let mut outcome: Option<T> = None;
    let details_slot: RefCell<Option<Value>> = RefCell::new(None);
    let result = store.update(|mut archive| match task(&mut archive) {
        Ok(value) => {
            outcome = Some(value);
            Ok(archive)
        }
        Err(error) => {
            *details_slot.borrow_mut() = error.body.details.clone();
            Err(StoreError::new(
                static_error_code(error.body.code.as_deref()),
                error.status.as_u16(),
                error.body.error.clone(),
            ))
        }
    });
    match result {
        Ok(_) => outcome.ok_or_else(|| ApiError::internal("对比归档写入未返回结果")),
        Err(error) => {
            let mut api = refusal_error(&error)
                .unwrap_or_else(|| ApiError::new(error.status, error.code, error.to_string()));
            if api.body.details.is_none() {
                api.body.details = details_slot.into_inner();
            }
            Err(api)
        }
    }
}

fn clamp_limit(limit: Option<&str>) -> usize {
    let Some(text) = limit else {
        return MAX_PROJECT_RECORDS;
    };
    if text.is_empty() {
        return MAX_PROJECT_RECORDS;
    }
    match text.trim().parse::<f64>() {
        Ok(value) if value.is_finite() => {
            let floored = value.floor();
            if floored < 1.0 {
                1
            } else if floored > MAX_PROJECT_RECORDS as f64 {
                MAX_PROJECT_RECORDS
            } else {
                floored as usize
            }
        }
        _ => MAX_PROJECT_RECORDS,
    }
}

fn list_comparison_records(
    file: &Path,
    project_path: Option<&Value>,
    limit: Option<&str>,
) -> ApiResult<Value> {
    let clean_path = require_project_path(project_path)?;
    let key = comparison_archive_key(&clean_path);
    let archive = read_archive(file)?;
    let project = archive
        .get("projects")
        .and_then(|projects| projects.get(&key));
    let out_path = project
        .and_then(|project| project.get("projectPath"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or(clean_path);
    let records = project
        .and_then(|project| project.get("records"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let limit = clamp_limit(limit);
    let records: Vec<Value> = records.into_iter().take(limit).collect();
    Ok(json!({
        "revision": archive.get("revision").cloned().unwrap_or(json!(0)),
        "projectPath": out_path,
        "records": records,
    }))
}

fn revision_error(revision: i64) -> ApiError {
    let mut error = ApiError::new(
        409,
        "ARCHIVE_REVISION",
        format!("对比归档已被其他窗口更新（当前 revision {revision}），请重新加载后再保存"),
    );
    error.body.details = Some(json!({"revision": revision}));
    error
}

fn save_comparison_records(
    file: &Path,
    project_path: Option<&Value>,
    records: Option<&Value>,
    expected_revision: Option<&Value>,
) -> ApiResult<Value> {
    let clean_path = require_project_path(project_path)?;
    let Some(records) = records.and_then(Value::as_array) else {
        return Err(ApiError::new(400, "INVALID_RECORDS", "对比记录必须是数组"));
    };
    let has_expected = expected_revision.is_some_and(|value| !value.is_null());
    let expected = if has_expected {
        let Some(value) = expected_revision
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
            .map(|value| value as i64)
        else {
            return Err(ApiError::new(
                400,
                "INVALID_REVISION",
                "对比归档 revision 无效",
            ));
        };
        Some(value)
    } else {
        None
    };
    let key = comparison_archive_key(&clean_path);
    let now = now_ms();
    let clean_for_task = clean_path.clone();
    let key_for_task = key.clone();
    mutate_archive(file, |archive| {
        let current = archive.get("revision").and_then(Value::as_i64).unwrap_or(0);
        if let Some(expected) = expected
            && current != expected
        {
            return Err(revision_error(current));
        }
        let sanitized = sanitize_comparison_records(records, now);
        let dropped = records.len().saturating_sub(sanitized.len());
        if sanitized.is_empty() {
            if let Some(projects) = archive.get_mut("projects").and_then(Value::as_object_mut) {
                projects.remove(&key_for_task);
            }
        } else {
            archive["projects"][key_for_task.as_str()] = json!({
                "projectPath": clean_for_task,
                "records": sanitized,
            });
        }
        enforce_total(archive);
        let revision = current + 1;
        archive["revision"] = json!(revision);
        let stored = archive
            .get("projects")
            .and_then(|projects| projects.get(&key_for_task))
            .and_then(|project| project.get("records"))
            .cloned()
            .unwrap_or_else(|| json!([]));
        Ok(json!({
            "revision": revision,
            "projectPath": clean_for_task,
            "records": stored,
            "dropped": dropped,
        }))
    })
}

fn clear_comparison_project(file: &Path, project_path: Option<&Value>) -> ApiResult<Value> {
    let clean_path = require_project_path(project_path)?;
    let key = comparison_archive_key(&clean_path);
    mutate_archive(file, |archive| {
        let current = archive.get("revision").and_then(Value::as_i64).unwrap_or(0);
        let exists = archive
            .get("projects")
            .and_then(Value::as_object)
            .is_some_and(|projects| projects.contains_key(&key));
        if !exists {
            return Ok(json!({
                "revision": current,
                "cleared": false,
            }));
        }
        if let Some(projects) = archive.get_mut("projects").and_then(Value::as_object_mut) {
            projects.remove(&key);
        }
        let revision = current + 1;
        archive["revision"] = json!(revision);
        Ok(json!({
            "revision": revision,
            "cleared": true,
        }))
    })
}

// --- Dispatch and routes ---

fn validate_comparison_request(body: &Value) -> ApiResult<(String, String, Vec<Value>)> {
    let invalid = || {
        ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "请选择同一工程中的 2–6 个不同 Agent，并提供至多 6000 字符的单行提示",
        )
    };
    let Some(project_path) = body
        .get("projectPath")
        .and_then(Value::as_str)
        .filter(|text| is_absolute_like_js(text))
    else {
        return Err(invalid());
    };
    let Some(prompt) = body.get("prompt").and_then(Value::as_str) else {
        return Err(invalid());
    };
    if prompt.trim().is_empty()
        || prompt.encode_utf16().count() > MAX_STORED_PROMPT
        || prompt.chars().any(|ch| {
            let code = ch as u32;
            code <= 0x1f || (0x7f..=0x9f).contains(&code) || ch == '\u{2028}' || ch == '\u{2029}'
        })
    {
        return Err(invalid());
    }
    let Some(targets) = body.get("targets").and_then(Value::as_array) else {
        return Err(invalid());
    };
    if targets.len() < 2 || targets.len() > 6 {
        return Err(invalid());
    }
    let mut ids: HashSet<String> = HashSet::new();
    for target in targets {
        let Some(id) = target
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            return Err(invalid());
        };
        if !ids.insert(id.to_string()) {
            return Err(invalid());
        }
    }
    Ok((
        project_path.to_string(),
        prompt.to_string(),
        targets.clone(),
    ))
}

async fn dispatch_comparison(state: &AppState, body: &Value) -> ApiResult<Value> {
    let (project_path, prompt, targets) = validate_comparison_request(body)?;
    let override_budget = body.get("overrideBudget") == Some(&Value::Bool(true));
    let mut budget_for_response: Option<Value> = None;
    if !state.config.home.as_os_str().is_empty() {
        let table =
            crate::project_budgets::check_projects(state, std::slice::from_ref(&project_path))
                .await?;
        let status = table
            .get("projects")
            .and_then(Value::as_array)
            .and_then(|projects| projects.first())
            .cloned()
            .unwrap_or(Value::Null);
        let exceeded = status.get("exceeded") == Some(&Value::Bool(true));
        let indeterminate = status.get("indeterminate") == Some(&Value::Bool(true));
        let allowed = budget_override_allowed();
        let with_budget = |mut error: ApiError| {
            error.body.details = Some(json!({"budget": status.clone()}));
            error
        };
        if exceeded && override_budget && !allowed {
            return Err(with_budget(ApiError::new(
                409,
                "BUDGET_OVERRIDE_FORBIDDEN",
                "工程预算已达上限：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 时使用；请由用户调整或清除预算",
            )));
        }
        if exceeded && !override_budget {
            return Err(with_budget(ApiError::new(
                409,
                "BUDGET_EXCEEDED",
                exceeded_message(&status),
            )));
        }
        if indeterminate && override_budget && !allowed {
            return Err(with_budget(ApiError::new(
                409,
                "BUDGET_OVERRIDE_FORBIDDEN",
                "工程用量统计不完整：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 时使用；请修复/清理会话数据",
            )));
        }
        if indeterminate && !override_budget {
            return Err(with_budget(ApiError::new(
                409,
                "BUDGET_INDETERMINATE",
                indeterminate_message(&status),
            )));
        }
        if status.get("enabled") == Some(&Value::Bool(true)) {
            budget_for_response = Some(status);
        }
    }
    let panes = state.panes.list();
    let eligible = |target: &Value| -> bool {
        let Some(id) = target.get("id").and_then(Value::as_str) else {
            return false;
        };
        let Some(pane) = panes
            .iter()
            .find(|pane| pane.get("id").and_then(Value::as_str) == Some(id))
        else {
            return false;
        };
        is_available_agent(pane)
            && matches_target(pane, target)
            && pane_belongs_to_project(pane, &project_path)
    };
    if !targets.iter().all(&eligible) {
        return Err(ApiError::new(
            409,
            "COMPARISON_TARGETS_CHANGED",
            "工程、窗格身份或空闲状态已变化，本次未发送，请重新预览",
        ));
    }
    let input = format!("{prompt}\r");
    let mut sent: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for target in &targets {
        let id = target
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if eligible(target) && state.panes.write(&id, &input, None).is_ok() {
            sent.push(id);
        } else {
            failed.push(id);
        }
    }
    let mut response = Map::new();
    response.insert("sent".into(), json!(sent));
    response.insert("failed".into(), json!(failed));
    if let Some(budget) = budget_for_response {
        response.insert("budget".into(), budget);
    }
    Ok(Value::Object(response))
}

async fn archive_route(
    state: &AppState,
    method: &Method,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    if state.config.home.as_os_str().is_empty() {
        return Err(ApiError::new(
            503,
            "ARCHIVE_UNAVAILABLE",
            "未配置数据目录，无法使用对比归档",
        ));
    }
    let file = state.config.home.join(ARCHIVE_FILE);
    match method.as_str() {
        "GET" => {
            let project = query
                .get("projectPath")
                .map(|text| Value::String(text.clone()));
            let limit = query.get("limit").cloned();
            tokio::task::spawn_blocking(move || {
                list_comparison_records(&file, project.as_ref(), limit.as_deref())
            })
            .await?
        }
        "PUT" | "POST" => {
            let project = body.get("projectPath").cloned();
            let records = body.get("records").cloned();
            let expected = body.get("revision").cloned();
            tokio::task::spawn_blocking(move || {
                save_comparison_records(
                    &file,
                    project.as_ref(),
                    records.as_ref(),
                    expected.as_ref(),
                )
            })
            .await?
        }
        "DELETE" => {
            let project = query
                .get("projectPath")
                .map(|text| Value::String(text.clone()));
            tokio::task::spawn_blocking(move || clear_comparison_project(&file, project.as_ref()))
                .await?
        }
        _ => Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "仅支持 GET、PUT、POST 或 DELETE",
        )),
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    match path {
        "/api/agent-comparison" => {
            if *method != Method::POST {
                return Some(Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "仅支持 POST")));
            }
            Some(dispatch_comparison(state, body).await.map(ok))
        }
        "/api/agent-comparison/archive" => {
            Some(archive_route(state, method, query, body).await.map(ok))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use crate::task_dispatch::comparison_target;
    use agentsplit_terminal::SpawnOptions;

    const ARCHIVE_FILE_NAME: &str = "agent-comparison.json";

    fn record(prompt: &str, at: i64, pane_count: usize, output: &str) -> Value {
        let panes: Vec<Value> = (0..pane_count)
            .map(|index| {
                json!({
                    "name": format!("Agent {index}"),
                    "target": {"id": format!("p{index}"), "agentId": "omp", "source": "process"},
                    "session": format!("s{index}"),
                    "output": output,
                    "usage": "",
                    "stopped": 0,
                })
            })
            .collect();
        json!({"prompt": prompt, "at": at, "panes": panes})
    }

    #[test]
    fn archive_validates_saves_lists_and_reports_revisions() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join(ARCHIVE_FILE_NAME);
        let project = temp.path().join("project");
        let project_value = Value::String(project.to_string_lossy().to_string());

        let empty = list_comparison_records(&file, Some(&project_value), None).unwrap();
        assert_eq!(empty["revision"], 0);
        assert_eq!(empty["projectPath"], project.to_string_lossy().as_ref());
        assert_eq!(empty["records"], json!([]));

        let relative =
            list_comparison_records(&file, Some(&json!("relative/project")), None).unwrap_err();
        assert_eq!(relative.body.code.as_deref(), Some("INVALID_PROJECT_PATH"));
        let missing = list_comparison_records(&file, None, None).unwrap_err();
        assert_eq!(missing.body.code.as_deref(), Some("INVALID_PROJECT_PATH"));

        let saved = save_comparison_records(
            &file,
            Some(&project_value),
            Some(&json!([
                record("first round", 1000, 2, "ok"),
                record("second round", 2000, 2, "ok")
            ])),
            None,
        )
        .unwrap();
        assert_eq!(saved["revision"], 1);
        assert_eq!(saved["dropped"], 0);
        assert_eq!(saved["records"][0]["prompt"], "second round");
        assert_eq!(saved["records"][1]["prompt"], "first round");
        assert!(
            saved["records"][0]["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        );

        let limited = list_comparison_records(&file, Some(&project_value), Some("1")).unwrap();
        assert_eq!(limited["revision"], 1);
        assert_eq!(limited["records"].as_array().unwrap().len(), 1);
        assert_eq!(limited["records"][0]["prompt"], "second round");
        let all = list_comparison_records(&file, Some(&project_value), None).unwrap();
        assert_eq!(all["records"].as_array().unwrap().len(), 2);

        let posted = save_comparison_records(
            &file,
            Some(&project_value),
            Some(&json!([record("post round", 3000, 2, "ok")])),
            None,
        )
        .unwrap();
        assert_eq!(posted["revision"], 2);
        assert_eq!(posted["records"][0]["prompt"], "post round");

        let stale = save_comparison_records(
            &file,
            Some(&project_value),
            Some(&json!([record("stale", 1000, 2, "ok")])),
            Some(&json!(0)),
        )
        .unwrap_err();
        assert_eq!(stale.status.as_u16(), 409);
        assert_eq!(stale.body.code.as_deref(), Some("ARCHIVE_REVISION"));
        assert_eq!(stale.body.details, Some(json!({"revision": 2})));

        let retried = save_comparison_records(
            &file,
            Some(&project_value),
            Some(&json!([
                record("first writer", 1000, 2, "ok"),
                record("second writer", 2000, 2, "ok")
            ])),
            Some(&json!(2)),
        )
        .unwrap();
        assert_eq!(retried["revision"], 3);
        assert_eq!(retried["records"][0]["prompt"], "second writer");
        assert_eq!(retried["records"][1]["prompt"], "first writer");
        let invalid_revision = save_comparison_records(
            &file,
            Some(&project_value),
            Some(&json!([])),
            Some(&json!("bad")),
        )
        .unwrap_err();
        assert_eq!(invalid_revision.status.as_u16(), 400);
        assert_eq!(
            invalid_revision.body.code.as_deref(),
            Some("INVALID_REVISION")
        );

        let rounds: Vec<Value> = (0..10)
            .map(|index| record(&format!("round {index}"), 1000 + index, 2, "ok"))
            .collect();
        let limited_rounds = save_comparison_records(
            &file,
            Some(&project_value),
            Some(&Value::Array(rounds)),
            None,
        )
        .unwrap();
        assert_eq!(limited_rounds["records"].as_array().unwrap().len(), 8);
        assert_eq!(limited_rounds["dropped"], 2);
        assert_eq!(limited_rounds["records"][0]["prompt"], "round 9");
        assert_eq!(limited_rounds["records"][7]["prompt"], "round 2");
    }

    #[test]
    fn archive_caps_records_sanitizes_and_rejects_invalid_records() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join(ARCHIVE_FILE_NAME);
        let project = Value::String(temp.path().join("project").to_string_lossy().to_string());
        let noisy_output = format!(
            "\u{001b}[31mred\u{001b}[0m\u{0000}\u{0007}{}",
            "汉".repeat(30000)
        );
        let noisy = record("noisy", 3000, 6, &noisy_output);
        let long_prompt = record(&"p".repeat(7000), 4000, 2, "ok");
        let saved = save_comparison_records(
            &file,
            Some(&project),
            Some(&json!([noisy, long_prompt])),
            None,
        )
        .unwrap();
        let records = saved["records"].as_array().unwrap();
        assert_eq!(records.len(), 2);
        let stored = records
            .iter()
            .find(|item| item["prompt"] == "noisy")
            .unwrap();
        assert_eq!(stored["panes"].as_array().unwrap().len(), 6);
        for pane in stored["panes"].as_array().unwrap() {
            let output = pane["output"].as_str().unwrap();
            assert!(output.chars().count() <= MAX_STORED_OUTPUT);
            assert!(output.starts_with("red"));
            assert!(!output.chars().any(|ch| {
                let code = ch as u32;
                code <= 0x08
                    || code == 0x0b
                    || code == 0x0c
                    || (0x0e..=0x1f).contains(&code)
                    || (0x7f..=0x9f).contains(&code)
            }));
        }
        assert!(record_bytes(stored) <= MAX_STORED_RECORD_BYTES);
        let capped = records
            .iter()
            .find(|item| item["prompt"] != "noisy")
            .unwrap();
        assert_eq!(capped["prompt"].as_str().unwrap().chars().count(), 6000);

        let invalid_path =
            save_comparison_records(&file, Some(&json!("relative/path")), Some(&json!([])), None)
                .unwrap_err();
        assert_eq!(
            invalid_path.body.code.as_deref(),
            Some("INVALID_PROJECT_PATH")
        );
        let invalid_records =
            save_comparison_records(&file, Some(&project), Some(&json!("nope")), None).unwrap_err();
        assert_eq!(
            invalid_records.body.code.as_deref(),
            Some("INVALID_RECORDS")
        );

        let dropped = save_comparison_records(
            &file,
            Some(&project),
            Some(&json!([
                null,
                {"prompt": "no panes", "at": 1},
                {"prompt": "bad target", "at": 2, "panes": [{"target": {}}]}
            ])),
            None,
        )
        .unwrap();
        assert_eq!(dropped["dropped"], 3);
        assert_eq!(dropped["records"], json!([]));
        let listed = list_comparison_records(&file, Some(&project), None).unwrap();
        assert_eq!(listed["records"], json!([]));
    }

    #[test]
    fn archive_clears_projects_persists_and_quarantines_corruption() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join(ARCHIVE_FILE_NAME);
        let project_a = Value::String(temp.path().join("project-a").to_string_lossy().to_string());
        let project_b = Value::String(temp.path().join("project-b").to_string_lossy().to_string());
        save_comparison_records(
            &file,
            Some(&project_a),
            Some(&json!([record("A round", 1000, 2, "ok")])),
            None,
        )
        .unwrap();
        save_comparison_records(
            &file,
            Some(&project_b),
            Some(&json!([record("B round", 2000, 2, "ok")])),
            None,
        )
        .unwrap();
        let listed_a = list_comparison_records(&file, Some(&project_a), None).unwrap();
        assert_eq!(listed_a["records"][0]["prompt"], "A round");
        let cleared = clear_comparison_project(&file, Some(&project_a)).unwrap();
        assert_eq!(cleared["cleared"], true);
        assert!(cleared["revision"].as_i64().unwrap() >= 3);
        assert_eq!(
            list_comparison_records(&file, Some(&project_a), None).unwrap()["records"],
            json!([])
        );
        assert_eq!(
            list_comparison_records(&file, Some(&project_b), None).unwrap()["records"][0]["prompt"],
            "B round"
        );
        let cleared_again = clear_comparison_project(&file, Some(&project_a)).unwrap();
        assert_eq!(cleared_again["cleared"], false);

        let on_disk: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(on_disk["version"], 1);
        let project_b_key = comparison_archive_key(project_b.as_str().unwrap());
        assert!(on_disk["projects"].get(&project_b_key).is_some());

        fs::write(&file, "{not json").unwrap();
        let after_corrupt = list_comparison_records(&file, Some(&project_b), None).unwrap();
        assert_eq!(after_corrupt["records"], json!([]));
        let quarantined: Vec<String> = fs::read_dir(temp.path())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.starts_with("agent-comparison.json.corrupt-"))
            .collect();
        assert_eq!(quarantined.len(), 1);
        assert_eq!(
            fs::read_to_string(temp.path().join(&quarantined[0])).unwrap(),
            "{not json"
        );
        let saved = save_comparison_records(
            &file,
            Some(&project_b),
            Some(&json!([record("after corrupt", 1000, 2, "ok")])),
            None,
        )
        .unwrap();
        assert_eq!(saved["revision"], 1);
        assert_eq!(
            list_comparison_records(&file, Some(&project_b), None).unwrap()["records"][0]["prompt"],
            "after corrupt"
        );

        fs::write(&file, r#"{"version":2,"revision":0,"projects":{}}"#).unwrap();
        let ahead = read_archive(&file).unwrap_err();
        assert_eq!(ahead.status.as_u16(), 409);
        assert_eq!(ahead.body.code.as_deref(), Some("STORE_VERSION_AHEAD"));
    }

    #[test]
    fn dispatch_validates_request_shape_before_touching_panes() {
        let valid_targets = json!([
            {"id": "p1", "agentId": "omp", "source": "process"},
            {"id": "p2", "agentId": "omp", "source": "process"}
        ]);
        let project = "/repo/project";
        let valid =
            json!({"projectPath": project, "prompt": "compare this", "targets": valid_targets});
        let (path, prompt, targets) = validate_comparison_request(&valid).unwrap();
        assert_eq!(path, project);
        assert_eq!(prompt, "compare this");
        assert_eq!(targets.len(), 2);

        for invalid in [
            json!({"projectPath": "relative", "prompt": "x", "targets": valid_targets}),
            json!({"projectPath": project, "prompt": "   ", "targets": valid_targets}),
            json!({"projectPath": project, "prompt": "line\nbreak", "targets": valid_targets}),
            json!({"projectPath": project, "prompt": "p".repeat(6001), "targets": valid_targets}),
            json!({"projectPath": project, "prompt": "ok", "targets": [{"id": "p1"}]}),
            json!({"projectPath": project, "prompt": "ok", "targets": [
                {"id": "p1"}, {"id": "p2"}, {"id": "p3"}, {"id": "p4"},
                {"id": "p5"}, {"id": "p6"}, {"id": "p7"}
            ]}),
            json!({"projectPath": project, "prompt": "ok", "targets": [{"id": "p1"}, {"id": "p1"}]}),
            json!({"projectPath": project, "prompt": "ok", "targets": [{"id": "p1"}, {}]}),
        ] {
            let error = validate_comparison_request(&invalid).unwrap_err();
            assert_eq!(error.status.as_u16(), 400, "{invalid}");
            assert_eq!(error.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        }
    }

    #[tokio::test]
    async fn dispatch_rejects_stale_targets_and_sends_to_idle_panes() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let project_text = project.to_string_lossy().to_string();
        let config = ServerConfig {
            cwd: project.clone(),
            home: temp.path().join("home"),
            ..ServerConfig::default()
        };
        fs::create_dir_all(&config.home).unwrap();
        let state = AppState::new(config).unwrap();
        let mut options = SpawnOptions::shell(project.clone());
        options.cols = 40;
        options.rows = 10;
        let pane = state.panes.spawn(options.clone()).unwrap();
        let pane_id = pane["id"].as_str().unwrap().to_string();
        let other = state.panes.spawn(options).unwrap();
        let other_id = other["id"].as_str().unwrap().to_string();
        let patch = json!({
            "agent": {"id": "omp", "name": "OMP", "source": "process", "process": {"pid": 42}},
            "status": "idle",
            "projectPath": project_text,
            "cwd": project_text,
            "inputLocked": false,
            "delegatePending": false,
        });
        let first = state.panes.update_runtime(&pane_id, &patch).unwrap();
        let second = state.panes.update_runtime(&other_id, &patch).unwrap();
        let targets = json!([comparison_target(&first), comparison_target(&second)]);
        let body = json!({
            "projectPath": project_text,
            "prompt": "compare this",
            "targets": targets,
        });
        let stale = json!({
            "projectPath": project_text,
            "prompt": "compare this",
            "targets": [comparison_target(&first), {
                "id": other_id,
                "createdAt": 0,
                "restarts": 0,
                "agentId": "omp",
                "source": "process",
                "pid": 999,
                "sessionId": null,
                "sessionPath": null,
                "cwd": project_text,
                "projectPath": project_text,
            }],
        });
        let error = dispatch_comparison(&state, &stale).await.unwrap_err();
        assert_eq!(error.status.as_u16(), 409);
        assert_eq!(
            error.body.code.as_deref(),
            Some("COMPARISON_TARGETS_CHANGED")
        );
        let result = dispatch_comparison(&state, &body).await.unwrap();
        assert_eq!(result["sent"], json!([pane_id, other_id]));
        assert_eq!(result["failed"], json!([]));
        assert!(result.get("budget").is_none());
        let _ = state.panes.remove(&pane_id);
        let _ = state.panes.remove(&other_id);
    }
}
