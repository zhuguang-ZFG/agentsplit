//! Durable archive for delegate_prompt results.
//! Port of `src/delegation-archive.js` (sanitized prompts/outputs, no secrets).
use crate::{ApiError, ApiResult, AppState, routes::Query};
use agentsplit_persistence::{JsonStore, StoreSpec};
use axum::http::Method;
use serde_json::{Map, Value, json};
use std::path::Path;

pub const DELEGATION_ARCHIVE_VERSION: u32 = 1;
pub const MAX_DELEGATION_PROJECT_RECORDS: usize = 100;
pub const MAX_DELEGATION_TOTAL_RECORDS: usize = 500;
pub const MAX_DELEGATION_OUTPUT: usize = 20_000;
pub const MAX_DELEGATION_PROMPT: usize = 6_000;
pub const MAX_DELEGATION_RECORD_BYTES: usize = 128 * 1024;
const MAX_PATH_LENGTH: usize = 4096;

fn http_error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn clean_text(value: Option<&str>, max: usize) -> String {
    crate::comparison::clean_text(value.unwrap_or_default(), max)
}

fn has_control(value: &str) -> bool {
    value.chars().any(|c| c.is_control())
}

fn require_project_path(project_path: Option<&str>) -> ApiResult<String> {
    let text = project_path.unwrap_or("").trim();
    if text.is_empty()
        || text.encode_utf16().count() > MAX_PATH_LENGTH
        || !crate::session_usage::is_absolute_like_js(text)
        || has_control(text)
    {
        return Err(http_error(
            400,
            "INVALID_PROJECT_PATH",
            "projectPath 必须是绝对路径",
        ));
    }
    Ok(text.to_string())
}

/// Stable per-project key; Windows paths are case-insensitive.
pub fn delegation_archive_key(project_path: &str) -> String {
    crate::session_usage::comparable_path_key(project_path)
}

fn sanitize_pane(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let id = clean_text(obj.get("id").and_then(Value::as_str), 200)
        .trim()
        .to_string();
    if id.is_empty() {
        return None;
    }
    Some(json!({
        "id": id,
        "title": clean_text(obj.get("title").and_then(Value::as_str), 300).trim(),
        "cwd": clean_text(obj.get("cwd").and_then(Value::as_str), 2048).trim(),
        "projectPath": clean_text(obj.get("projectPath").and_then(Value::as_str), 2048).trim(),
        "agentId": clean_text(obj.get("agentId").and_then(Value::as_str), 80).trim(),
        "agentName": clean_text(obj.get("agentName").and_then(Value::as_str), 160).trim(),
        "status": clean_text(obj.get("status").and_then(Value::as_str), 40).trim(),
    }))
}

fn sanitize_attention(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let kind = clean_text(obj.get("kind").and_then(Value::as_str), 40)
        .trim()
        .to_string();
    if kind.is_empty() {
        return None;
    }
    let since = obj.get("since").and_then(Value::as_i64).unwrap_or(0);
    Some(json!({
        "kind": kind,
        "detail": clean_text(obj.get("detail").and_then(Value::as_str), 500),
        "since": since,
        "agent": clean_text(obj.get("agent").and_then(Value::as_str), 200),
        "project": clean_text(obj.get("project").and_then(Value::as_str), 2048),
        "paneId": clean_text(obj.get("paneId").and_then(Value::as_str), 200),
    }))
}

fn record_bytes(record: &Value) -> usize {
    serde_json::to_vec(record)
        .map(|v| v.len())
        .unwrap_or(usize::MAX)
}

fn fit_record(mut record: Value) -> Value {
    loop {
        if record_bytes(&record) <= MAX_DELEGATION_RECORD_BYTES {
            return record;
        }
        let output_len = record
            .get("output")
            .and_then(Value::as_str)
            .map(|s| s.chars().count())
            .unwrap_or(0);
        if output_len > 0 {
            let trimmed: String = record["output"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(output_len / 2)
                .collect();
            record["output"] = Value::String(trimmed);
            continue;
        }
        let prompt_len = record
            .get("prompt")
            .and_then(Value::as_str)
            .map(|s| s.chars().count())
            .unwrap_or(0);
        if prompt_len > 0 {
            let trimmed: String = record["prompt"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(prompt_len / 2)
                .collect();
            record["prompt"] = Value::String(trimmed.trim().to_string());
            continue;
        }
        return record;
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
/// Sanitize one delegation result; returns None when it has no prompt or project path.
pub fn sanitize_delegation_record(raw: Option<&Value>, now: Option<i64>) -> Option<Value> {
    let raw = raw?.as_object()?;
    let prompt = clean_text(
        raw.get("prompt").and_then(Value::as_str),
        MAX_DELEGATION_PROMPT,
    )
    .trim()
    .to_string();
    if prompt.is_empty() {
        return None;
    }
    let project_path = require_project_path(raw.get("projectPath").and_then(Value::as_str)).ok()?;
    let now = now.unwrap_or_else(now_ms);
    let at = raw.get("at").and_then(Value::as_i64).unwrap_or(now);
    let updated_at = raw.get("updatedAt").and_then(Value::as_i64).unwrap_or(at);
    let id = {
        let v = clean_text(raw.get("id").and_then(Value::as_str), 128)
            .trim()
            .to_string();
        if v.is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            v
        }
    };
    let outcome = {
        let v = clean_text(raw.get("outcome").and_then(Value::as_str), 40)
            .trim()
            .to_string();
        if v.is_empty() {
            "unknown".to_string()
        } else {
            v
        }
    };
    let elapsed = raw
        .get("elapsedMs")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let bytes = raw.get("bytes").and_then(Value::as_i64).unwrap_or(0).max(0);
    let output = clean_text(
        raw.get("output").and_then(Value::as_str),
        MAX_DELEGATION_OUTPUT,
    );
    let truncated = raw
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let ok = raw.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let pane = sanitize_pane(raw.get("pane")).unwrap_or(Value::Null);
    let attention = sanitize_attention(raw.get("attention")).unwrap_or(Value::Null);

    Some(fit_record(json!({
        "id": id,
        "at": at,
        "updatedAt": updated_at,
        "projectPath": project_path,
        "prompt": prompt,
        "outcome": outcome,
        "ok": ok,
        "elapsedMs": elapsed,
        "bytes": bytes,
        "output": output,
        "truncated": truncated,
        "pane": pane,
        "attention": attention,
    })))
}

fn empty_archive() -> Value {
    json!({ "version": DELEGATION_ARCHIVE_VERSION, "revision": 0, "projects": {} })
}

fn normalize_archive(parsed: &Value) -> Value {
    let mut archive = empty_archive();
    let revision = parsed.get("revision").and_then(Value::as_i64).unwrap_or(0);
    archive["revision"] = json!(if revision >= 0 { revision } else { 0 });
    let mut out_projects = Map::new();
    let Some(projects) = parsed.get("projects").and_then(Value::as_object) else {
        return archive;
    };
    for (key, value) in projects {
        let Some(obj) = value.as_object() else {
            continue;
        };
        let project_path =
            match require_project_path(obj.get("projectPath").and_then(Value::as_str)) {
                Ok(v) => v,
                Err(_) => continue,
            };
        if delegation_archive_key(&project_path) != *key {
            continue;
        }
        let mut records: Vec<Value> = Vec::new();
        let mut ids = std::collections::HashSet::new();
        if let Some(items) = obj.get("records").and_then(Value::as_array) {
            for raw in items {
                if let Some(record) = sanitize_delegation_record(Some(raw), None) {
                    let id = record
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if id.is_empty() || !ids.insert(id) {
                        continue;
                    }
                    records.push(record);
                    if records.len() >= MAX_DELEGATION_PROJECT_RECORDS {
                        break;
                    }
                }
            }
        }
        if !records.is_empty() {
            out_projects.insert(
                key.clone(),
                json!({"projectPath": project_path, "records": records}),
            );
        }
    }
    archive["projects"] = Value::Object(out_projects);
    enforce_total(&mut archive);
    archive
}

fn enforce_total(archive: &mut Value) -> usize {
    let mut entries: Vec<(String, usize, i64)> = Vec::new();
    if let Some(projects) = archive.get("projects").and_then(Value::as_object) {
        for (key, project) in projects {
            if let Some(records) = project.get("records").and_then(Value::as_array) {
                for (index, record) in records.iter().enumerate() {
                    let updated = record.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
                    entries.push((key.clone(), index, updated));
                }
            }
        }
    }
    if entries.len() <= MAX_DELEGATION_TOTAL_RECORDS {
        return 0;
    }
    entries.sort_by(|a, b| a.2.cmp(&b.2).then(a.0.cmp(&b.0)).then(a.1.cmp(&b.1)));
    let drop_count = entries.len() - MAX_DELEGATION_TOTAL_RECORDS;
    let mut drop: std::collections::HashSet<(String, usize)> = std::collections::HashSet::new();
    for (key, index, _) in entries.into_iter().take(drop_count) {
        drop.insert((key, index));
    }
    let mut empty_keys: Vec<String> = Vec::new();
    if let Some(projects) = archive.get_mut("projects").and_then(Value::as_object_mut) {
        for (key, project) in projects.iter_mut() {
            if let Some(records) = project.get_mut("records").and_then(Value::as_array_mut) {
                let mut kept: Vec<Value> = Vec::with_capacity(records.len());
                for (index, record) in records.iter().enumerate() {
                    if !drop.contains(&(key.clone(), index)) {
                        kept.push(record.clone());
                    }
                }
                *records = kept;
            }
            let is_empty = project
                .get("records")
                .and_then(Value::as_array)
                .map(|a| a.is_empty())
                .unwrap_or(true);
            if is_empty {
                empty_keys.push(key.clone());
            }
        }
        for key in empty_keys {
            projects.remove(&key);
        }
    }
    drop_count
}

fn archive_store(file: &Path) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(file, empty_archive());
    spec.version = Some(DELEGATION_ARCHIVE_VERSION);
    let path = file.to_owned();
    spec.validate = Some(std::sync::Arc::new(move |value| {
        if value
            .get("projects")
            .is_some_and(|projects| !projects.is_object())
        {
            // JsonStore holds the file lock, so quarantine cannot race a new writer.
            let target = path.with_extension(format!("json.corrupt-{}", uuid::Uuid::new_v4()));
            std::fs::rename(&path, target)?;
            return Ok(empty_archive());
        }
        Ok(value)
    }));
    JsonStore::new(spec).map_err(map_store_error)
}

fn map_store_error(error: agentsplit_persistence::StoreError) -> ApiError {
    match error.code {
        "STORE_VERSION_AHEAD" => http_error(
            409,
            error.code,
            format!("委派归档来自较新版本，当前版本拒绝覆盖：{error}"),
        ),
        "STORE_TOO_LARGE" => http_error(
            413,
            error.code,
            format!("委派归档超过大小上限，当前版本拒绝覆盖：{error}"),
        ),
        _ if error.status < 500 => error.into(),
        _ => http_error(
            503,
            "ARCHIVE_UNREADABLE",
            format!("无法读取委派归档：{error}"),
        ),
    }
}

fn read_archive(file: &Path) -> ApiResult<Value> {
    let value = archive_store(file)?.read().map_err(map_store_error)?;
    Ok(normalize_archive(&value))
}

fn mutate_archive(file: &Path, change: impl FnOnce(&mut Value) -> Value) -> ApiResult<Value> {
    let mut outcome = None;
    archive_store(file)?
        .update(|current| {
            let mut archive = normalize_archive(&current);
            outcome = Some(change(&mut archive));
            Ok(archive)
        })
        .map_err(map_store_error)?;
    outcome.ok_or_else(|| ApiError::internal("委派归档写入未返回结果"))
}

pub async fn list_delegations(
    file_path: &Path,
    project_path: &str,
    limit: Option<usize>,
) -> ApiResult<Value> {
    let target = require_project_path(Some(project_path))?;
    let max = limit
        .filter(|n| *n != 0)
        .unwrap_or(50)
        .min(MAX_DELEGATION_PROJECT_RECORDS);
    let file_path = file_path.to_path_buf();
    let result = tokio::task::spawn_blocking(move || {
        let archive = read_archive(&file_path)?;
        let key = delegation_archive_key(&target);
        let records = archive["projects"][&key]["records"]
            .as_array()
            .map_or(&[][..], |all| &all[..all.len().min(max)]);
        Ok::<_, ApiError>(
            json!({"revision":archive["revision"],"projectPath":target,"records":records}),
        )
    })
    .await
    .map_err(|e| http_error(500, "INTERNAL_ERROR", e.to_string()))??;
    Ok(result)
}

pub async fn append_delegation(
    file_path: &Path,
    project_path: &str,
    record: Option<&Value>,
    now: Option<i64>,
) -> ApiResult<Value> {
    let target = require_project_path(Some(project_path))?;
    let sanitized = sanitize_delegation_record(
        record
            .map(|r| {
                // merge projectPath
                let mut merged = r.clone();
                if let Some(obj) = merged.as_object_mut() {
                    obj.insert("projectPath".to_string(), Value::String(target.clone()));
                }
                merged
            })
            .as_ref(),
        now,
    )
    .ok_or_else(|| http_error(400, "INVALID_DELEGATION_RECORD", "委派记录格式无效"))?;
    let file_path = file_path.to_path_buf();
    let result = tokio::task::spawn_blocking(move || {
        mutate_archive(&file_path, |archive| {
            let key = delegation_archive_key(&target);
            let projects = archive["projects"].as_object_mut().unwrap();
            let entry = projects
                .entry(key.clone())
                .or_insert_with(|| json!({"projectPath": target, "records": []}));
            let records = entry["records"].as_array_mut().unwrap();
            records.retain(|record| record["id"] != sanitized["id"]);
            records.insert(0, sanitized.clone());
            records.truncate(MAX_DELEGATION_PROJECT_RECORDS);
            enforce_total(archive);
            let rev = archive.get("revision").and_then(Value::as_i64).unwrap_or(0) + 1;
            archive["revision"] = json!(rev);
            let count = archive
                .get("projects")
                .and_then(|p| p.get(&key))
                .and_then(|p| p.get("records"))
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            json!({"revision": rev, "record": sanitized, "count": count})
        })
    })
    .await
    .map_err(|e| http_error(500, "INTERNAL_ERROR", e.to_string()))??;
    Ok(result)
}

pub async fn clear_delegations(file_path: &Path, project_path: &str) -> ApiResult<Value> {
    let target = require_project_path(Some(project_path))?;
    let file_path = file_path.to_path_buf();
    let result = tokio::task::spawn_blocking(move || {
        mutate_archive(&file_path, |archive| {
            let key = delegation_archive_key(&target);
            let projects = archive
                .as_object_mut()
                .unwrap()
                .entry("projects")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap();
            let cleared = projects.remove(&key).is_some();
            if cleared {
                let rev = archive.get("revision").and_then(Value::as_i64).unwrap_or(0) + 1;
                archive["revision"] = json!(rev);
                json!({"revision": rev, "cleared": true})
            } else {
                let rev = archive.get("revision").and_then(Value::as_i64).unwrap_or(0);
                json!({"revision": rev, "cleared": false})
            }
        })
    })
    .await
    .map_err(|e| http_error(500, "INTERNAL_ERROR", e.to_string()))??;
    Ok(result)
}
pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let file_path = state.config.home.join("delegation-archive.json");
    match *method {
        Method::GET => {
            let project_path = query.get("projectPath").map(String::as_str).unwrap_or("");
            let limit = query.get("limit").and_then(|v| v.parse::<usize>().ok());
            list_delegations(&file_path, project_path, limit).await
        }
        Method::POST => {
            let project_path = body
                .get("projectPath")
                .and_then(Value::as_str)
                .unwrap_or("");
            let record = body.get("record");
            append_delegation(&file_path, project_path, record, None).await
        }
        Method::DELETE => {
            let project_path = query.get("projectPath").map(String::as_str).unwrap_or("");
            clear_delegations(&file_path, project_path).await
        }
        _ => Err(http_error(
            405,
            "METHOD_NOT_ALLOWED",
            "仅支持 GET、POST 或 DELETE",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn append_and_list_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("delegation-archive.json");
        let project = if cfg!(windows) {
            "C:\\repo\\proj"
        } else {
            "/tmp/repo/proj"
        };
        let rec = json!({"projectPath": project, "prompt":"do x","outcome":"idle","ok":true,"output":"ok"});
        let appended = append_delegation(&file, project, Some(&rec), Some(1000))
            .await
            .unwrap();
        assert_eq!(appended["record"]["prompt"], "do x");
        let listed = list_delegations(&file, project, Some(10)).await.unwrap();
        assert_eq!(listed["records"].as_array().unwrap().len(), 1);
        assert_eq!(listed["records"][0]["ok"], true);
    }

    #[tokio::test]
    async fn concurrent_delegations_preserve_both_results_and_reject_future_versions() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("delegation-archive.json");
        let project = temp.path().to_str().unwrap();
        let first = json!({"id":"a", "prompt":"first"});
        let second = json!({"id":"b", "prompt":"second"});
        let (one, two) = tokio::join!(
            append_delegation(&file, project, Some(&first), Some(5)),
            append_delegation(&file, project, Some(&second), Some(5))
        );
        let mut revisions = [
            one.unwrap()["revision"].as_i64().unwrap(),
            two.unwrap()["revision"].as_i64().unwrap(),
        ];
        revisions.sort();
        assert_eq!(revisions, [1, 2]);
        let list = list_delegations(&file, project, None).await.unwrap();
        let mut ids: Vec<_> = list["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        ids.sort();
        assert_eq!(ids, ["a", "b"]);
        let future = br#"{"version":2,"projects":{}}"#;
        std::fs::write(&file, future).unwrap();
        let err = clear_delegations(&file, project).await.unwrap_err();
        assert_eq!(err.body.code.as_deref(), Some("STORE_VERSION_AHEAD"));
        assert_eq!(std::fs::read(file).unwrap(), future);
    }

    #[test]
    fn sanitize_drops_invalid() {
        assert!(sanitize_delegation_record(None, Some(0)).is_none());
        let bad = json!({"projectPath":"C:\\p","prompt":""});
        assert!(sanitize_delegation_record(Some(&bad), Some(0)).is_none());
    }
}
