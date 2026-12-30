//! Local session history listing, transcript detail, recall and metadata.
use crate::{
    ApiError, ApiResult, AppState,
    session_index::{
        SESSION_INDEX_MAX_SNIPPETS, SESSION_INDEX_SNIPPET_CHARS, SESSION_INDEX_TOOLS, SessionIndex,
        search_session_index, session_continuation, session_entry_key, session_project_key,
    },
    session_usage::{
        MAX_SESSIONS, Session, SessionUsageEnv, Tail, is_absolute_like_js, js_number, mtime_ms,
        project_sessions, resolve_path, session_tail,
    },
};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};

const MAX_FILE_BYTES: u64 = 1024 * 1024;
const PI_PREVIEW_BYTES: u64 = 256 * 1024;
const PI_HEAD_BYTES: u64 = 16 * 1024;
const INDEX_READ_BYTES: u64 = 512 * 1024;
const INDEX_LIST_SCAN_BYTES: u64 = 2 * 1024 * 1024;
const INDEX_RECALL_SCAN_BYTES: u64 = 8 * 1024 * 1024;
const RECALL_DEFAULT_LIMIT: usize = 8;
const RECALL_MAX_LIMIT: usize = 20;
const RECALL_DEFAULT_SNIPPETS: usize = 3;
const RECALL_MAX_SNIPPETS: usize = 5;
const RECALL_QUERY_PARAM_LIMIT: usize = 300;
const MAX_SNIPPET_LINE_BYTES: usize = 256 * 1024;

static SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\b(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^\s"']{8,}"#)
        .expect("session history secret pattern")
});

fn clean(value: &str, limit: usize) -> String {
    let stripped: String = value
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code <= 0x08
                || code == 0x0B
                || code == 0x0C
                || (0x0E..=0x1F).contains(&code)
                || code == 0x7F)
        })
        .collect();
    let redacted = SECRET_RE.replace_all(&stripped, "[已隐藏敏感值]");
    redacted.chars().take(limit).collect()
}

fn value_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|value| value != 0.0 && !value.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JS `String(value ?? '')` for scalar values.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => number.to_string(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// JS Array.join element conversion: null/undefined become empty.
fn join_element(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        other => js_string(other),
    }
}

fn session_text(record: &Value) -> String {
    let message = record
        .get("message")
        .filter(|value| value_truthy(value))
        .or_else(|| {
            record
                .get("payload")
                .and_then(|payload| payload.get("message"))
                .filter(|value| value_truthy(value))
        });
    let content = message
        .and_then(|message| message.get("content"))
        .filter(|value| !value.is_null())
        .or_else(|| {
            record
                .get("payload")
                .and_then(|payload| payload.get("content"))
                .filter(|value| !value.is_null())
        })
        .or_else(|| record.get("content").filter(|value| !value.is_null()))
        .or_else(|| record.get("text").filter(|value| !value.is_null()));
    let Some(content) = content else {
        return String::new();
    };
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|part| match part {
                Value::String(text) => text.clone(),
                Value::Object(object)
                    if object.get("type").and_then(Value::as_str) == Some("text") =>
                {
                    object
                        .get("text")
                        .filter(|value| !value.is_null())
                        .map(js_string)
                        .unwrap_or_default()
                }
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn record_role(record: &Value) -> &str {
    let candidates = [
        record.get("message").and_then(|value| value.get("role")),
        record.get("payload").and_then(|value| value.get("role")),
        record
            .get("payload")
            .and_then(|value| value.get("message"))
            .and_then(|value| value.get("role")),
        record.get("role"),
    ];
    for candidate in candidates.into_iter().flatten() {
        if value_truthy(candidate) {
            return match candidate.as_str() {
                Some("user") => "user",
                Some("assistant") => "assistant",
                _ => "",
            };
        }
    }
    match record.get("type").and_then(Value::as_str) {
        Some("user") => "user",
        Some("assistant") => "assistant",
        Some("event_msg")
            if record
                .get("payload")
                .and_then(|payload| payload.get("message"))
                .is_some_and(value_truthy) =>
        {
            "assistant"
        }
        _ => "",
    }
}

pub(crate) fn parse_conversation(text: &str) -> Vec<Value> {
    let mut rows = Vec::new();
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() || line.encode_utf16().count() > MAX_SNIPPET_LINE_BYTES {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !record.is_object() {
            continue;
        }
        let role = record_role(&record);
        if role != "user" && role != "assistant" {
            continue;
        }
        let body = clean(&session_text(&record), 4000);
        let body = body.trim();
        if !body.is_empty() {
            rows.push(json!({"role": role, "text": body}));
        }
    }
    if rows.len() > 100 {
        let cutoff = rows.len() - 100;
        rows.drain(..cutoff);
    }
    rows
}

fn read_prefix(path: &Path, limit: u64) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut buffer = Vec::new();
    file.take(limit).read_to_end(&mut buffer).ok()?;
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

fn pi_omp_preview(session: &Session) -> String {
    let content = read_prefix(&session.path, PI_PREVIEW_BYTES)
        .or_else(|| read_prefix(&session.path, PI_HEAD_BYTES))
        .unwrap_or_default();
    let rows = parse_conversation(&content);
    let start = rows.len().saturating_sub(2);
    let joined = rows[start..]
        .iter()
        .filter_map(|row| row.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join(" ");
    joined.chars().take(240).collect()
}

fn session_preview(session: &Session, env: &SessionUsageEnv) -> String {
    let Some(tail) = session_tail(session, env, 128 * 1024) else {
        return String::new();
    };
    let rows = parse_conversation(&tail.text);
    let start = rows.len().saturating_sub(20);
    let joined = rows[start..]
        .iter()
        .filter_map(|row| row.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join(" ");
    joined.chars().take(8000).collect()
}

fn session_index_entry(session: &Session, project: &str, tail: &Tail) -> Value {
    let rows = parse_conversation(&tail.text);
    let start = rows.len().saturating_sub(SESSION_INDEX_MAX_SNIPPETS);
    let mut snippets = Vec::new();
    for row in &rows[start..] {
        let role = row.get("role").and_then(Value::as_str).unwrap_or("");
        let text = clean(
            row.get("text").and_then(Value::as_str).unwrap_or(""),
            SESSION_INDEX_SNIPPET_CHARS,
        );
        let text = text.trim();
        if !text.is_empty() {
            snippets.push(json!({"role": role, "text": text}));
        }
    }
    json!({
        "tool": session.tool,
        "id": session.id,
        "project": project,
        "createdAt": js_number(session.created_ms),
        "updatedAt": js_number(session.updated_ms),
        "size": js_number(tail.size as f64),
        "mtimeMs": js_number(tail.mtime_ms),
        "bytesRead": js_number(tail.bytes_read as f64),
        "truncated": tail.truncated,
        "snippets": snippets,
        "storedAt": 0,
    })
}

fn summary_value(
    candidates: usize,
    scanned: usize,
    indexed: usize,
    reused: usize,
    unreadable: usize,
    limited: bool,
    truncated: usize,
) -> Value {
    json!({
        "candidates": candidates,
        "scanned": scanned,
        "indexed": indexed,
        "reused": reused,
        "unreadable": unreadable,
        "limited": limited,
        "truncated": truncated,
    })
}

fn index_sessions(
    sessions: &[Session],
    project: &str,
    env: &SessionUsageEnv,
    home: Option<&Path>,
    budget_bytes: u64,
) -> (Value, Option<Value>) {
    let mut scanned = 0usize;
    let mut indexed = 0usize;
    let mut reused = 0usize;
    let mut unreadable = 0usize;
    let mut truncated = 0usize;
    let mut limited = false;
    let Some(home) = home else {
        return (summary_value(sessions.len(), 0, 0, 0, 0, false, 0), None);
    };
    if sessions.is_empty() {
        return (summary_value(0, 0, 0, 0, 0, false, 0), None);
    }
    let mut store = SessionIndex::new(home);
    if store.load().is_err() {
        return (summary_value(sessions.len(), 0, 0, 0, 0, false, 0), None);
    }
    let mut remaining = budget_bytes;
    for session in sessions {
        let Ok(metadata) = fs::metadata(&session.path) else {
            unreadable += 1;
            continue;
        };
        if !metadata.is_file() {
            unreadable += 1;
            continue;
        }
        let key = session_entry_key(session.tool, session.path.to_string_lossy().as_ref());
        let previous = store
            .index()
            .and_then(|index| index.get("entries"))
            .and_then(|entries| entries.get(&key))
            .cloned();
        if let Some(previous) = previous {
            let same_tool = previous.get("tool").and_then(Value::as_str) == Some(session.tool);
            let same_size =
                previous.get("size").and_then(Value::as_f64) == Some(metadata.len() as f64);
            let same_mtime =
                previous.get("mtimeMs").and_then(Value::as_f64) == Some(mtime_ms(&metadata));
            if same_tool && same_size && same_mtime {
                reused += 1;
                if previous.get("truncated") == Some(&json!(true)) {
                    truncated += 1;
                }
                continue;
            }
        }
        if remaining == 0 {
            limited = true;
            break;
        }
        let limit = INDEX_READ_BYTES.min(remaining);
        let Some(tail) = session_tail(session, env, limit) else {
            unreadable += 1;
            continue;
        };
        remaining -= tail.bytes_read.min(remaining);
        scanned += 1;
        if tail.truncated {
            truncated += 1;
        }
        let entry = session_index_entry(session, project, &tail);
        if store.set(&key, entry) {
            indexed += 1;
        }
    }
    let _ = store.save();
    let index = store.index().cloned();
    (
        summary_value(
            sessions.len(),
            scanned,
            indexed,
            reused,
            unreadable,
            limited,
            truncated,
        ),
        index,
    )
}

fn save_session_index_entry(home: Option<&Path>, session: &Session, project: &str, tail: &Tail) {
    let Some(home) = home else {
        return;
    };
    let mut store = SessionIndex::new(home);
    if store.load().is_err() {
        return;
    }
    let key = session_entry_key(session.tool, session.path.to_string_lossy().as_ref());
    store.set(&key, session_index_entry(session, project, tail));
    let _ = store.save();
}

fn metadata_file(home: &Path) -> PathBuf {
    home.join("session-history.json")
}

fn metadata_store(home: &Path) -> Result<JsonStore, StoreError> {
    let mut spec = StoreSpec::new(metadata_file(home), json!({}));
    spec.quarantine = false;
    JsonStore::new(spec)
}

fn load_metadata(home: Option<&Path>) -> Value {
    let Some(home) = home else {
        return json!({});
    };
    let Ok(store) = metadata_store(home) else {
        return json!({});
    };
    match store.read() {
        Ok(value) if value.is_object() => value,
        _ => json!({}),
    }
}

fn apply_metadata(
    current: Value,
    key: &str,
    patch: &Map<String, Value>,
) -> Result<Value, StoreError> {
    let mut all = current.as_object().cloned().unwrap_or_default();
    let mut entry = all
        .get(key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (name, value) in patch {
        entry.insert(name.clone(), value.clone());
    }
    all.insert(key.to_string(), Value::Object(entry));
    Ok(Value::Object(all))
}

fn update_metadata(home: Option<&Path>, key: &str, patch: &Map<String, Value>) -> ApiResult<Value> {
    let Some(home) = home else {
        return Err(ApiError::new(
            503,
            "SESSION_METADATA_UNAVAILABLE",
            "未配置数据目录，无法保存会话元数据",
        ));
    };
    let store = metadata_store(home).map_err(ApiError::from)?;
    let first_patch = patch.clone();
    match store.update(move |current| apply_metadata(current, key, &first_patch)) {
        Ok(updated) => Ok(updated.get(key).cloned().unwrap_or_else(|| json!({}))),
        Err(error) if error.code == "STORE_CORRUPT" => {
            store.reset().map_err(ApiError::from)?;
            let second_patch = patch.clone();
            let updated = store
                .update(move |current| apply_metadata(current, key, &second_patch))
                .map_err(ApiError::from)?;
            Ok(updated.get(key).cloned().unwrap_or_else(|| json!({})))
        }
        Err(error) => Err(ApiError::from(error)),
    }
}

fn limitations() -> Value {
    json!([
        {
            "tool": "OpenCode",
            "code": "TRANSCRIPT_UNREADABLE",
            "reason": "OpenCode keeps messages in its local SQLite store and no existing transcript reader parses them safely; session IDs are still tracked for resume, but recall indexes Claude, Codex, Pi and OMP only."
        },
        {
            "tool": "Embit",
            "code": "TRANSCRIPT_UNREADABLE",
            "reason": "Embit session metadata is tracked by the app, but its transcripts are not parsed by any existing reader; recall indexes Claude, Codex, Pi and OMP only."
        }
    ])
}

fn parse_int_prefix(value: &str) -> Option<f64> {
    let trimmed = value.trim_start();
    let mut chars = trimmed.chars().peekable();
    let sign = match chars.peek() {
        Some('-') => {
            chars.next();
            -1.0
        }
        Some('+') => {
            chars.next();
            1.0
        }
        _ => 1.0,
    };
    let mut digits = String::new();
    while let Some(ch) = chars.peek() {
        if ch.is_ascii_digit() {
            digits.push(*ch);
            chars.next();
        } else {
            break;
        }
    }
    if digits.is_empty() {
        return None;
    }
    digits
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
        .map(|number| number * sign)
}

fn clamp_param(value: Option<&String>, min: usize, max: usize, fallback: usize) -> usize {
    match value.and_then(|text| parse_int_prefix(text)) {
        Some(parsed) => parsed.clamp(min as f64, max as f64) as usize,
        None => fallback,
    }
}

fn valid_tool(name: &str) -> bool {
    SESSION_INDEX_TOOLS.contains(&name)
}

fn config_home(home: &Path) -> Option<&Path> {
    if home.as_os_str().is_empty() {
        None
    } else {
        Some(home)
    }
}

fn handle_list(
    cwd: &Path,
    env: &SessionUsageEnv,
    home: Option<&Path>,
    query: &HashMap<String, String>,
) -> ApiResult<Value> {
    let cwd_text = cwd.to_string_lossy().to_string();
    let sessions = project_sessions(cwd, env);
    let _ = index_sessions(&sessions, &cwd_text, env, home, INDEX_LIST_SCAN_BYTES);
    let metadata = load_metadata(home);
    let query_text: String =
        clean(query.get("q").map(String::as_str).unwrap_or(""), 200).to_lowercase();
    let tool_filter = query
        .get("tool")
        .map(|value| value.to_lowercase())
        .filter(|value| !value.is_empty());
    let mut output = Vec::new();
    for session in sessions.iter().take(MAX_SESSIONS) {
        if let Some(filter) = &tool_filter
            && session.tool.to_lowercase() != *filter
        {
            continue;
        }
        let mut object = Map::new();
        object.insert("id".into(), Value::String(session.id.clone()));
        object.insert("tool".into(), Value::String(session.tool.to_string()));
        object.insert("project".into(), Value::String(cwd_text.clone()));
        object.insert("createdAt".into(), js_number(session.created_ms));
        object.insert("updatedAt".into(), js_number(session.updated_ms));
        if session.tool == "Pi" || session.tool == "OMP" {
            object.insert("preview".into(), Value::String(pi_omp_preview(session)));
        }
        let metadata_key = format!("{}:{}", session.tool, session.id);
        if let Some(extra) = metadata.get(&metadata_key).and_then(Value::as_object) {
            for (name, value) in extra {
                object.insert(name.clone(), value.clone());
            }
        }
        if !query_text.is_empty() {
            let mut haystack_parts: Vec<String> = vec![
                session.id.clone(),
                session.tool.to_string(),
                object.get("title").map(join_element).unwrap_or_default(),
            ];
            match object.get("tags") {
                Some(Value::Array(tags)) => {
                    haystack_parts.extend(tags.iter().map(join_element));
                }
                Some(Value::String(text)) => {
                    haystack_parts.extend(text.chars().map(|ch| ch.to_string()));
                }
                _ => {}
            }
            haystack_parts.push(object.get("preview").map(join_element).unwrap_or_default());
            let haystack = haystack_parts.join(" ").to_lowercase();
            if !haystack.contains(&query_text) {
                let preview = session_preview(session, env);
                if !preview.to_lowercase().contains(&query_text) {
                    continue;
                }
                object.insert("preview".into(), Value::String(preview));
            }
        }
        output.push(Value::Object(object));
    }
    Ok(json!({"sessions": output}))
}

fn handle_detail(
    cwd: &Path,
    env: &SessionUsageEnv,
    home: Option<&Path>,
    query: &HashMap<String, String>,
) -> ApiResult<Value> {
    let cwd_text = cwd.to_string_lossy().to_string();
    let id: String = clean(query.get("id").map(String::as_str).unwrap_or(""), 200);
    let tool = query.get("tool").map(String::as_str).unwrap_or("");
    if id.is_empty() || !valid_tool(tool) {
        return Err(ApiError::new(400, "INVALID_ARGUMENTS", "无效会话标识"));
    }
    let sessions = project_sessions(cwd, env);
    let Some(session) = sessions
        .iter()
        .find(|session| session.tool == tool && session.id == id)
        .cloned()
    else {
        return Err(ApiError::new(
            404,
            "SESSION_NOT_FOUND",
            "会话不存在或不属于当前工程",
        ));
    };
    let Some(tail) = session_tail(&session, env, MAX_FILE_BYTES) else {
        return Err(ApiError::new(
            404,
            "SESSION_UNAVAILABLE",
            "会话文件不可用或路径不可信",
        ));
    };
    let records = parse_conversation(&tail.text);
    save_session_index_entry(home, &session, &cwd_text, &tail);
    Ok(json!({
        "id": id,
        "tool": tool,
        "records": records,
        "truncated": tail.truncated,
    }))
}

fn handle_recall(
    cwd: &Path,
    env: &SessionUsageEnv,
    home: Option<&Path>,
    query: &HashMap<String, String>,
) -> ApiResult<Value> {
    let cwd_text = cwd.to_string_lossy().to_string();
    let q: String = clean(
        query.get("q").map(String::as_str).unwrap_or(""),
        RECALL_QUERY_PARAM_LIMIT,
    )
    .trim()
    .to_string();
    if q.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "必须提供检索关键词 q",
        ));
    }
    let tool = query.get("tool").map(String::as_str).unwrap_or("");
    if !tool.is_empty() && !valid_tool(tool) {
        let all = limitations();
        let matched = all
            .as_array()
            .and_then(|items| items.iter().find(|item| item["tool"] == tool).cloned());
        let message = matched
            .as_ref()
            .and_then(|item| item["reason"].as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("不支持检索 {tool} 会话"));
        let mut error = ApiError::new(400, "PROVIDER_UNSUPPORTED", message);
        let limitations_value = match matched {
            Some(item) => json!([item]),
            None => all,
        };
        error.body.details = Some(json!({"limitations": limitations_value}));
        return Err(error);
    }
    let limit = clamp_param(
        query.get("limit"),
        1,
        RECALL_MAX_LIMIT,
        RECALL_DEFAULT_LIMIT,
    );
    let max_snippets = clamp_param(
        query.get("maxSnippets"),
        1,
        RECALL_MAX_SNIPPETS,
        RECALL_DEFAULT_SNIPPETS,
    );
    let mut candidates = project_sessions(cwd, env);
    if !tool.is_empty() {
        candidates.retain(|session| session.tool == tool);
    }
    let (summary, index) =
        index_sessions(&candidates, &cwd_text, env, home, INDEX_RECALL_SCAN_BYTES);
    let (terms, found) =
        search_session_index(index.as_ref(), &cwd_text, tool, &q, limit, max_snippets);
    let metadata = load_metadata(home);
    let project_key = session_project_key(&cwd_text);
    let mut sessions = Vec::with_capacity(found.len());
    for entry in &found {
        let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
        let entry_tool = entry.get("tool").and_then(Value::as_str).unwrap_or("");
        let key = entry.get("key").and_then(Value::as_str).unwrap_or("");
        let metadata_key = format!("{entry_tool}:{id}");
        let meta = metadata.get(&metadata_key).and_then(Value::as_object);
        let title = meta
            .and_then(|meta| meta.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let tags = meta
            .and_then(|meta| meta.get("tags"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let favorite = meta.and_then(|meta| meta.get("favorite")) == Some(&json!(true));
        let archived = meta.and_then(|meta| meta.get("archived")) == Some(&json!(true));
        let snippets: Vec<Value> = entry
            .get("snippets")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|snippet| {
                        json!({
                            "role": snippet.get("role").cloned().unwrap_or(Value::Null),
                            "text": clean(
                                snippet.get("text").and_then(Value::as_str).unwrap_or(""),
                                SESSION_INDEX_SNIPPET_CHARS,
                            ),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        sessions.push(json!({
            "sessionKey": key,
            "id": id,
            "tool": entry_tool,
            "project": entry.get("project").cloned().unwrap_or(Value::Null),
            "createdAt": entry.get("createdAt").cloned().unwrap_or(Value::Null),
            "updatedAt": entry.get("updatedAt").cloned().unwrap_or(Value::Null),
            "title": title,
            "tags": tags,
            "favorite": favorite,
            "archived": archived,
            "continuation": session_continuation(entry_tool, id).unwrap_or(Value::Null),
            "snippets": snippets,
            "score": entry.get("score").cloned().unwrap_or(json!(0)),
        }));
    }
    let mut providers = Vec::with_capacity(SESSION_INDEX_TOOLS.len());
    for name in SESSION_INDEX_TOOLS {
        let session_count = candidates
            .iter()
            .filter(|session| session.tool == name)
            .count();
        let indexed_count = index
            .as_ref()
            .and_then(|index| index.get("entries"))
            .and_then(Value::as_object)
            .map(|entries| {
                entries
                    .values()
                    .filter(|entry| {
                        entry.get("tool").and_then(Value::as_str) == Some(name)
                            && entry
                                .get("project")
                                .and_then(Value::as_str)
                                .is_some_and(|project| session_project_key(project) == project_key)
                    })
                    .count()
            })
            .unwrap_or(0);
        providers.push(json!({
            "tool": name,
            "sessions": session_count,
            "indexed": indexed_count,
        }));
    }
    Ok(json!({
        "query": q,
        "project": cwd_text,
        "terms": terms,
        "sessions": sessions,
        "providers": providers,
        "limitations": limitations(),
        "index": summary,
        "limited": summary["limited"] == json!(true),
        "truncated": summary["truncated"].as_f64().unwrap_or(0.0) > 0.0,
    }))
}

fn handle_metadata(
    cwd: &Path,
    env: &SessionUsageEnv,
    home: Option<&Path>,
    body: &Value,
) -> ApiResult<Value> {
    let raw_id = body
        .get("id")
        .filter(|value| value_truthy(value))
        .map(js_string)
        .unwrap_or_default();
    let id = clean(&raw_id, 200);
    let tool = body.get("tool").and_then(Value::as_str).unwrap_or("");
    if id.is_empty() || !valid_tool(tool) {
        return Err(ApiError::new(400, "INVALID_ARGUMENTS", "无效会话标识"));
    }
    let sessions = project_sessions(cwd, env);
    if !sessions
        .iter()
        .any(|session| session.tool == tool && session.id == id)
    {
        return Err(ApiError::new(
            404,
            "SESSION_NOT_FOUND",
            "会话不存在或不属于当前工程",
        ));
    }
    let mut patch = Map::new();
    if let Some(value) = body.get("favorite") {
        patch.insert("favorite".into(), Value::Bool(value_truthy(value)));
    }
    if let Some(value) = body.get("archived") {
        patch.insert("archived".into(), Value::Bool(value_truthy(value)));
    }
    if let Some(Value::Array(tags)) = body.get("tags") {
        let cleaned: Vec<Value> = tags
            .iter()
            .take(20)
            .map(|tag| clean(&js_string(tag), 40))
            .filter(|tag| !tag.is_empty())
            .map(Value::String)
            .collect();
        patch.insert("tags".into(), Value::Array(cleaned));
    }
    if let Some(value) = body.get("title") {
        patch.insert("title".into(), Value::String(clean(&js_string(value), 120)));
    }
    let key = format!("{tool}:{id}");
    update_metadata(home, &key, &patch)
}

fn validate_project_path(path: &str) -> ApiResult<PathBuf> {
    if !is_absolute_like_js(path) {
        return Err(ApiError::new(
            400,
            "INVALID_PROJECT_PATH",
            "必须指定当前工程绝对路径",
        ));
    }
    let resolved = resolve_path(Path::new(path));
    match fs::metadata(&resolved) {
        Ok(metadata) if metadata.is_dir() => Ok(resolved),
        _ => Err(ApiError::new(400, "INVALID_PROJECT_PATH", "工程目录不可用")),
    }
}

fn handle_blocking(
    config_home_path: &Path,
    default_cwd: &Path,
    env: &SessionUsageEnv,
    method: &str,
    endpoint: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> ApiResult<Value> {
    let requested = query
        .get("path")
        .map(String::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if endpoint == "/recall" && method == "GET" {
                default_cwd.to_string_lossy().to_string()
            } else {
                String::new()
            }
        });
    let cwd = validate_project_path(&requested)?;
    let home = config_home(config_home_path);
    match (endpoint, method) {
        ("/", "GET") => handle_list(&cwd, env, home, query),
        ("/detail", "GET") => handle_detail(&cwd, env, home, query),
        ("/recall", "GET") => handle_recall(&cwd, env, home, query),
        ("/metadata", "POST") => handle_metadata(&cwd, env, home, body),
        _ => Err(ApiError::new(404, "NOT_FOUND", "不支持的会话历史操作")),
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> Option<ApiResult<Value>> {
    if path != "/api/session-history" && !path.starts_with("/api/session-history/") {
        return None;
    }
    let raw_endpoint = path.strip_prefix("/api/session-history").unwrap_or("");
    if raw_endpoint == "/usage" {
        return None;
    }
    let endpoint = if raw_endpoint.is_empty() {
        "/".to_string()
    } else {
        raw_endpoint.to_string()
    };
    let home = state.config.home.clone();
    let default_cwd = state.config.cwd.clone();
    let env = state.session_usage.clone();
    let method = method.as_str().to_string();
    let query = query.clone();
    let body = body.clone();
    match tokio::task::spawn_blocking(move || {
        handle_blocking(&home, &default_cwd, &env, &method, &endpoint, &query, &body)
    })
    .await
    {
        Ok(result) => Some(result),
        Err(error) => Some(Err(ApiError::from(error))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_removes_controls_and_redacts_secrets() {
        assert_eq!(clean("a\u{0001}b\u{007f}c", 100), "abc");
        let redacted = clean("token=supersecret12345", 100);
        assert_eq!(redacted, "[已隐藏敏感值]");
        assert_eq!(clean("sk-1234567890abcdefghij", 5), "[已隐藏敏");
    }

    #[test]
    fn parse_conversation_reads_roles_and_caps_rows() {
        let lines = [
            json!({"type":"user","message":{"content":[{"type":"text","text":"hello"}]}})
                .to_string(),
            json!({"type":"assistant","message":{"role":"assistant","content":"world"}})
                .to_string(),
            json!({"type":"event_msg","payload":{"message":{"content":"event text"}}}).to_string(),
            json!({"type":"system","message":{"role":"system","content":"skip"}}).to_string(),
        ]
        .join("\n");
        let rows = parse_conversation(&lines);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["role"], "user");
        assert_eq!(rows[0]["text"], "hello");
        assert_eq!(rows[1]["role"], "assistant");
        assert_eq!(rows[2]["role"], "assistant");
        assert_eq!(rows[2]["text"], "event text");
    }

    #[test]
    fn metadata_store_merges_and_recovers_corrupt_file() {
        let temp = tempfile::tempdir().unwrap();
        let mut patch = Map::new();
        patch.insert("title".into(), json!("first"));
        let updated = update_metadata(Some(temp.path()), "Claude:s1", &patch).unwrap();
        assert_eq!(updated["title"], "first");
        let mut patch = Map::new();
        patch.insert("favorite".into(), json!(true));
        let updated = update_metadata(Some(temp.path()), "Claude:s1", &patch).unwrap();
        assert_eq!(updated["title"], "first");
        assert_eq!(updated["favorite"], true);

        fs::write(metadata_file(temp.path()), b"not json").unwrap();
        let mut patch = Map::new();
        patch.insert("archived".into(), json!(true));
        let recovered = update_metadata(Some(temp.path()), "Pi:s2", &patch).unwrap();
        assert_eq!(recovered["archived"], true);
        let all = load_metadata(Some(temp.path()));
        assert_eq!(all["Pi:s2"]["archived"], true);
    }

    #[test]
    fn index_sessions_reuses_unchanged_files_and_recall_finds_terms() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let project = project.canonicalize().unwrap();
        let pi_dir = temp.path().join("pi");
        let sessions_dir = pi_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        let project_text = project.to_string_lossy().to_string();
        let file = sessions_dir.join("s1.jsonl");
        fs::write(
            &file,
            [
                json!({"cwd": project_text}).to_string(),
                json!({"type":"message","timestamp":now,"message":{"role":"user","timestamp":now,"content":"fix parser bug"}}).to_string(),
                json!({"type":"message","timestamp":now,"message":{"role":"assistant","timestamp":now,"content":[{"type":"text","text":"parser fixed"}]}}).to_string(),
            ]
            .join("\n"),
        )
        .unwrap();
        let env = SessionUsageEnv::for_home(temp.path()).with_pi_coding_agent_dir(&pi_dir);
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let cwd_text = project.to_string_lossy().to_string();
        let sessions = project_sessions(&project, &env);
        assert_eq!(sessions.len(), 1);
        let (summary, index) = index_sessions(
            &sessions,
            &cwd_text,
            &env,
            Some(&home),
            INDEX_RECALL_SCAN_BYTES,
        );
        assert_eq!(summary["scanned"], 1);
        assert_eq!(summary["indexed"], 1);
        assert!(index.is_some());
        let stored = SessionIndex::new(&home);
        assert!(stored.index().is_none());
        let mut reload = SessionIndex::new(&home);
        assert!(reload.load().is_ok());
        assert!(reload.load().unwrap().get("entries").is_some());
        let (summary2, _) = index_sessions(
            &sessions,
            &cwd_text,
            &env,
            Some(&home),
            INDEX_RECALL_SCAN_BYTES,
        );
        assert_eq!(summary2["reused"], 1);
        assert_eq!(summary2["indexed"], 0);

        let loaded = load_metadata(Some(&home));
        assert!(loaded.is_object());
        let mut index_store = SessionIndex::new(&home);
        index_store.load().unwrap();
        let (terms, found) =
            search_session_index(index_store.index(), &cwd_text, "", "parser fixed", 8, 3);
        assert_eq!(terms, vec!["parser", "fixed"]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["id"], "s1");
        assert_eq!(found[0]["tool"], "Pi");
        assert_eq!(found[0]["snippets"].as_array().unwrap().len(), 2);
    }
}
