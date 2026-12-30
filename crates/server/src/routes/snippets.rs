//! Snippet routes.
//!
//! Legacy reference: `src/snippets.js`, `src/features/core-routes.js`.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::{Method, StatusCode};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const MAX_SNIPPETS: usize = 200;
const FILE_NAME: &str = "snippets.json";

fn http_error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn clean_text(value: Option<&Value>, max: usize) -> String {
    let Some(Value::String(s)) = value else {
        return String::new();
    };
    let mut out = String::new();
    for ch in s.replace("\r\n", "\n").chars() {
        if ch == '\0' {
            continue;
        }
        out.push(ch);
    }
    out.trim().chars().take(max).collect()
}

fn id_re_ok(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn pick_field<'a>(
    input: Option<&'a serde_json::Map<String, Value>>,
    key: &str,
    existing: Option<&'a Value>,
) -> Option<&'a Value> {
    // JS: input.field ?? existing?.field (nullish coalescing)
    if let Some(obj) = input
        && let Some(v) = obj.get(key)
        && !v.is_null()
    {
        return Some(v);
    }
    existing.and_then(|e| e.get(key)).filter(|v| !v.is_null())
}

fn normalize_snippet(raw: Option<&Value>, existing: Option<&Value>) -> Result<Value, ApiError> {
    let input = raw.and_then(Value::as_object);
    let requested_id = input
        .and_then(|o| o.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !requested_id.is_empty() && !id_re_ok(requested_id) {
        return Err(http_error(400, "INVALID_SNIPPET_ID", "片段 ID 不合法"));
    }
    let existing_id = existing
        .and_then(|v| v.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let id = if !requested_id.is_empty() {
        requested_id.to_string()
    } else if !existing_id.is_empty() {
        existing_id.to_string()
    } else {
        format!("sn_{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
    };

    let title = clean_text(pick_field(input, "title", existing), 80);
    let command = clean_text(pick_field(input, "command", existing), 4000);
    let description = clean_text(pick_field(input, "description", existing), 300);
    if title.is_empty() {
        return Err(http_error(400, "INVALID_SNIPPET_TITLE", "片段标题不能为空"));
    }
    if command.is_empty() {
        return Err(http_error(
            400,
            "INVALID_SNIPPET_COMMAND",
            "片段命令不能为空",
        ));
    }

    let now = now_ms();
    let created_at = existing
        .and_then(|v| v.get("createdAt"))
        .and_then(Value::as_i64)
        .or_else(|| {
            input
                .and_then(|o| o.get("createdAt"))
                .and_then(Value::as_i64)
        })
        .filter(|v| *v != 0)
        .unwrap_or(now);
    let updated_at = if existing.is_some() {
        now
    } else {
        input
            .and_then(|o| o.get("updatedAt"))
            .and_then(Value::as_i64)
            .filter(|v| *v != 0)
            .unwrap_or(created_at)
    };

    Ok(json!({
        "id": id,
        "title": title,
        "command": command,
        "description": description,
        "createdAt": created_at,
        "updatedAt": updated_at,
    }))
}

pub(crate) fn normalize_snippets(raw: &Value) -> Vec<Value> {
    let list = if let Some(arr) = raw.as_array() {
        arr.as_slice()
    } else if let Some(arr) = raw.get("snippets").and_then(Value::as_array) {
        arr.as_slice()
    } else {
        &[]
    };
    let mut result = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in list.iter().take(MAX_SNIPPETS) {
        if let Ok(snippet) = normalize_snippet(Some(item), None) {
            let id = snippet
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if seen.insert(id) {
                result.push(snippet);
            }
        }
    }
    result
}

fn store_spec(file: PathBuf) -> StoreSpec {
    let mut spec = StoreSpec::new(file, json!({"version": 1, "snippets": []}));
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(std::sync::Arc::new(|value| {
        let obj = value
            .as_object()
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "命令片段文件结构不合法"))?;
        let snippets = obj
            .get("snippets")
            .and_then(Value::as_array)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "命令片段文件结构不合法"))?;
        let normalized = normalize_snippets(&Value::Array(snippets.clone()));
        let version = obj.get("version").and_then(Value::as_i64).unwrap_or(1);
        Ok(json!({"version": version, "snippets": normalized}))
    }));
    spec
}

fn file_path(state: &AppState) -> PathBuf {
    state.config.home.join(FILE_NAME)
}

fn corrupt_error(file: &Path) -> ApiError {
    http_error(
        500,
        "SNIPPETS_CORRUPT",
        format!("命令片段文件已损坏，请修复或移走后重试：{}", file.display()),
    )
}

fn unreadable_write_error(file: &Path, error: &StoreError) -> ApiError {
    if error.code == "SNIPPETS_CORRUPT" || error.code == "SNIPPETS_UNREADABLE" {
        return ApiError::new(error.status, error.code, error.to_string());
    }
    if error.code == "STORE_CORRUPT" {
        return corrupt_error(file);
    }
    if error.code.starts_with("STORE_") {
        return http_error(
            503,
            "SNIPPETS_UNREADABLE",
            format!("无法写入命令片段文件，已保留原文件：{error}"),
        );
    }
    if error.status < 500 {
        return ApiError::new(error.status, error.code, error.to_string());
    }
    http_error(
        503,
        "SNIPPETS_UNREADABLE",
        format!("无法写入命令片段文件，已保留原文件：{error}"),
    )
}

fn read_snippets_tolerant(file: PathBuf) -> Vec<Value> {
    let store = match JsonStore::new(store_spec(file)) {
        Ok(store) => store,
        Err(_) => return Vec::new(),
    };
    match store.read() {
        Ok(value) => value
            .get("snippets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

pub(crate) fn strict_read_snippets(file: &Path) -> Result<Vec<Value>, ApiError> {
    let store = JsonStore::new(store_spec(file.to_path_buf())).map_err(ApiError::from)?;
    match store.read() {
        Ok(value) => Ok(value
            .get("snippets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
        Err(error) if error.code == "STORE_CORRUPT" => Err(corrupt_error(file)),
        Err(error) => Err(http_error(
            503,
            "SNIPPETS_UNREADABLE",
            format!("无法读取命令片段文件，已停止写入以免覆盖：{error}"),
        )),
    }
}

pub(crate) fn import_snippets(
    file: PathBuf,
    incoming: &[Value],
    mode: &str,
) -> Result<Value, ApiError> {
    let store = JsonStore::new(store_spec(file.clone())).map_err(ApiError::from)?;
    let normalized = normalize_snippets(&Value::Array(incoming.to_vec()));
    let replace = mode == "replace";
    let mut summary = Value::Null;
    let result = store.update(|current| {
        let version = current.get("version").cloned().unwrap_or(json!(1));
        let existing = if replace {
            Vec::new()
        } else {
            current
                .get("snippets")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        let existing_ids: std::collections::HashSet<String> = existing
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut added = 0usize;
        let mut updated = 0usize;
        for snippet in &normalized {
            let id = snippet.get("id").and_then(Value::as_str).unwrap_or("");
            if existing_ids.contains(id) {
                updated += 1;
            } else {
                added += 1;
            }
        }
        let normalized_ids: std::collections::HashSet<String> = normalized
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut merged = normalized.clone();
        for item in &existing {
            let id = item.get("id").and_then(Value::as_str).unwrap_or("");
            if !normalized_ids.contains(id) {
                merged.push(item.clone());
            }
        }
        let total_before = merged.len();
        let capped: Vec<Value> = merged.into_iter().take(MAX_SNIPPETS).collect();
        let dropped = total_before.saturating_sub(capped.len());
        summary = json!({
            "added": added,
            "updated": updated,
            "total": capped.len(),
            "dropped": dropped,
        });
        Ok(json!({"version": version, "snippets": capped}))
    });
    match result {
        Ok(_) => Ok(summary),
        Err(err) => Err(unreadable_write_error(&file, &err)),
    }
}

pub(crate) fn read_snippets_for_export(file: PathBuf) -> Vec<Value> {
    let snippets = read_snippets_tolerant(file);
    normalize_snippets(&Value::Array(snippets))
}

fn upsert_snippet(file: PathBuf, input: Value) -> Result<(StatusCode, Value), ApiError> {
    let store = JsonStore::new(store_spec(file.clone())).map_err(ApiError::from)?;
    let mut out_snippet: Option<Value> = None;
    let result = store.update(|mut current| {
        let version = current.get("version").cloned().unwrap_or(json!(1));
        let snippets = current
            .get_mut("snippets")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "命令片段文件结构不合法"))?;

        let input_id = input
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !input_id.is_empty() && !id_re_ok(input_id) {
            return Err(StoreError::new("INVALID_SNIPPET_ID", 400, "片段 ID 不合法"));
        }
        let index = if input_id.is_empty() {
            None
        } else {
            snippets
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(input_id))
        };
        let existing = index.and_then(|i| snippets.get(i)).cloned();
        let snippet = normalize_snippet(Some(&input), existing.as_ref()).map_err(|e| {
            let code = match e.body.code.as_deref() {
                Some("INVALID_SNIPPET_ID") => "INVALID_SNIPPET_ID",
                Some("INVALID_SNIPPET_TITLE") => "INVALID_SNIPPET_TITLE",
                Some("INVALID_SNIPPET_COMMAND") => "INVALID_SNIPPET_COMMAND",
                _ => "INVALID_ARGUMENTS",
            };
            StoreError::new(code, e.status.as_u16(), e.body.error)
        })?;
        if let Some(i) = index {
            snippets.remove(i);
            snippets.insert(0, snippet.clone());
        } else {
            if snippets.len() >= MAX_SNIPPETS {
                return Err(StoreError::new(
                    "SNIPPET_LIMIT",
                    400,
                    format!("命令片段最多保存 {MAX_SNIPPETS} 条"),
                ));
            }
            snippets.insert(0, snippet.clone());
        }
        out_snippet = Some(snippet);
        let snippets_out = snippets.clone();
        Ok(json!({
            "version": version,
            "snippets": snippets_out
        }))
    });

    match result {
        Ok(written) => {
            let snippets = written
                .get("snippets")
                .cloned()
                .unwrap_or_else(|| json!([]));
            Ok((
                StatusCode::OK, // placeholder; caller sets based on wantsUpdate
                json!({"snippet": out_snippet.unwrap_or(Value::Null), "snippets": snippets}),
            ))
        }
        Err(err) => Err(unreadable_write_error(&file, &err)),
    }
}

fn delete_snippet(file: PathBuf, id: &str) -> Result<Value, ApiError> {
    let clean_id = id.trim();
    if !id_re_ok(clean_id) {
        return Err(http_error(400, "INVALID_SNIPPET_ID", "片段 ID 不合法"));
    }
    let store = JsonStore::new(store_spec(file.clone())).map_err(ApiError::from)?;
    let mut deleted: Option<String> = None;
    let result = store.update(|mut current| {
        let version = current.get("version").cloned().unwrap_or(json!(1));
        let snippets = current
            .get_mut("snippets")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "命令片段文件结构不合法"))?;
        let before = snippets.len();
        snippets.retain(|item| item.get("id").and_then(Value::as_str) != Some(clean_id));
        if snippets.len() == before {
            return Err(StoreError::new("SNIPPET_NOT_FOUND", 404, "命令片段不存在"));
        }
        deleted = Some(clean_id.to_string());
        let snippets_out = snippets.clone();
        Ok(json!({
            "version": version,
            "snippets": snippets_out
        }))
    });
    match result {
        Ok(written) => Ok(json!({
            "deleted": deleted.unwrap_or_default(),
            "snippets": written.get("snippets").cloned().unwrap_or_else(|| json!([]))
        })),
        Err(err) => Err(unreadable_write_error(&file, &err)),
    }
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if path != "/api/snippets" {
        return None;
    }
    let file = file_path(state);
    let method = method.clone();
    let query = query.clone();
    let body = body.clone();
    Some(
        tokio::task::spawn_blocking(move || match method {
            Method::GET => {
                let snippets = read_snippets_tolerant(file);
                Ok(ok(json!({"snippets": snippets})))
            }
            Method::POST | Method::PUT => {
                let wants_update = body
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
                let (_status, data) = upsert_snippet(file, body)?;
                // Match JS: status based on wantsUpdate (id present in request), not existence.
                let status = if wants_update {
                    StatusCode::OK
                } else {
                    StatusCode::CREATED
                };
                Ok((status, axum::Json(data)))
            }
            Method::DELETE => {
                let id = query
                    .get("id")
                    .cloned()
                    .or_else(|| body.get("id").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_default();
                let data = delete_snippet(file, &id)?;
                Ok(ok(data))
            }
            _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        })
        .await
        .unwrap_or_else(|e| Err(ApiError::internal(format!("task join error: {e}")))),
    )
}
