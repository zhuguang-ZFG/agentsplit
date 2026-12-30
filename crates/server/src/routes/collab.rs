//! Agent collaboration message routes.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::{Method, StatusCode};
use serde_json::{Map, Value, json};
use std::sync::Arc;

const MAX_MESSAGES: usize = 500;
const KINDS: &[&str] = &[
    "handoff", "question", "answer", "result", "blocker", "cancel", "note",
];

fn store(state: &AppState) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("agent-collab.json"),
        json!({"version":1,"revision":0,"messages":[]}),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|mut raw| {
        if !raw.is_object() || !raw["messages"].is_array() {
            return Err(StoreError::new(
                "STORE_CORRUPT",
                500,
                "协作消息文件结构不合法",
            ));
        }
        let revision = raw["revision"].as_u64().unwrap_or(0);
        let messages = raw["messages"].as_array().cloned().unwrap_or_default();
        let filtered: Vec<Value> = messages
            .into_iter()
            .filter(|item| item.get("id").and_then(Value::as_str).is_some())
            .collect();
        let start = filtered.len().saturating_sub(MAX_MESSAGES);
        let messages = filtered[start..].to_vec();
        raw["version"] = json!(1);
        raw["revision"] = json!(revision);
        raw["messages"] = Value::Array(messages);
        Ok(raw)
    }));
    Ok(JsonStore::new(spec)?)
}

fn sanitize_text(value: &Value, max: usize) -> String {
    let text = match value {
        Value::String(s) => s.as_str(),
        Value::Number(n) => return n.to_string().chars().take(max.max(1)).collect(),
        Value::Bool(b) => return if *b { "true".into() } else { "false".into() },
        _ => return String::new(),
    };
    let mut out = String::with_capacity(text.len().min(max));
    for ch in text.chars() {
        if out.chars().count() >= max.max(1) {
            break;
        }
        if ch.is_control() && ch != '\n' && ch != '\r' && ch != '\t' {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    // JS replaces control chars (incl \n\r\t in regex [\u0000-\u001f\u007f]) with space then trims.
    let cleaned: String = out
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cleaned.trim().chars().take(max.max(1)).collect()
}

fn clean_opt(value: Option<&Value>, max: usize) -> String {
    value.map(|v| sanitize_text(v, max)).unwrap_or_default()
}

fn clean_list(value: Option<&Value>, max_items: usize, max_len: usize) -> Vec<String> {
    let Some(arr) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .map(|item| sanitize_text(item, max_len))
        .filter(|s| !s.is_empty())
        .take(max_items)
        .collect()
}

fn clean_artifacts(value: Option<&Value>) -> Vec<Value> {
    let Some(arr) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr.iter().take(20) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let name = clean_opt(obj.get("name"), 160);
        let reference = clean_opt(obj.get("path").or(obj.get("url")).or(obj.get("ref")), 1000);
        if name.is_empty() && reference.is_empty() {
            continue;
        }
        out.push(json!({
            "name": name,
            "ref": reference,
            "description": clean_opt(obj.get("description"), 300),
        }));
    }
    out
}

fn normalize_message(raw: &Value) -> ApiResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| ApiError::invalid("消息格式无效"))?;
    let kind_raw = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    let kind = if KINDS.contains(&kind_raw) {
        kind_raw
    } else {
        "handoff"
    };
    let to = clean_opt(obj.get("to"), 120);
    let from = {
        let f = clean_opt(obj.get("from"), 120);
        if f.is_empty() { "agent".to_string() } else { f }
    };
    let goal = clean_opt(obj.get("goal"), 600);
    let summary = clean_opt(obj.get("summary").or(obj.get("text")), 3000);
    if to.is_empty() {
        return Err(ApiError::invalid("缺少接收方 to"));
    }
    if goal.is_empty() && summary.is_empty() {
        return Err(ApiError::invalid("消息需要 goal 或 summary"));
    }
    let now = chrono::Utc::now();
    let at = now.timestamp_millis();
    let created_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let id = format!("msg_{}", hex16());
    let reply_to = clean_opt(obj.get("replyTo"), 80);
    let mut msg = Map::new();
    msg.insert("id".into(), Value::String(id));
    msg.insert("createdAt".into(), Value::String(created_at));
    msg.insert("at".into(), json!(at));
    msg.insert("from".into(), Value::String(from));
    msg.insert("to".into(), Value::String(to));
    msg.insert("kind".into(), Value::String(kind.to_string()));
    msg.insert("goal".into(), Value::String(goal));
    msg.insert("summary".into(), Value::String(summary));
    msg.insert(
        "files".into(),
        Value::Array(
            clean_list(obj.get("files"), 80, 400)
                .into_iter()
                .map(Value::String)
                .collect(),
        ),
    );
    msg.insert(
        "acceptance".into(),
        Value::Array(
            clean_list(obj.get("acceptance"), 20, 300)
                .into_iter()
                .map(Value::String)
                .collect(),
        ),
    );
    msg.insert(
        "artifacts".into(),
        Value::Array(clean_artifacts(obj.get("artifacts"))),
    );
    msg.insert(
        "blockers".into(),
        Value::Array(
            clean_list(obj.get("blockers"), 20, 300)
                .into_iter()
                .map(Value::String)
                .collect(),
        ),
    );
    msg.insert(
        "replyTo".into(),
        if reply_to.is_empty() {
            Value::Null
        } else {
            Value::String(reply_to)
        },
    );
    msg.insert("status".into(), Value::String("unread".into()));
    Ok(Value::Object(msg))
}

fn hex16() -> String {
    let id = uuid::Uuid::new_v4();
    let bytes = id.as_bytes();
    bytes[..8].iter().map(|b| format!("{b:02x}")).collect()
}

fn limit_of(query: &Query, fallback: usize, max: usize) -> usize {
    query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .map(|v| v.clamp(1, max))
        .unwrap_or(fallback)
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if path == "/api/agent-collab/messages" {
        return Some(match *method {
            Method::POST => send_message(state, body)
                .await
                .map(|v| (StatusCode::CREATED, axum::Json(v))),
            Method::GET => list_messages(state, query).await.map(ok),
            Method::DELETE => clear_messages(state, query).await.map(ok),
            _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        });
    }
    if let Some(id) = path
        .strip_prefix("/api/agent-collab/messages/")
        .and_then(|s| s.strip_suffix("/ack"))
        && !id.is_empty()
        && !id.contains('/')
    {
        return Some(match *method {
            Method::POST => ack_message(state, id).await.map(ok),
            _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        });
    }
    None
}

async fn send_message(state: &AppState, body: &Value) -> ApiResult<Value> {
    let message = normalize_message(body)?;
    let store = store(state)?;
    let msg_clone = message.clone();
    let data = tokio::task::spawn_blocking(move || {
        store.update(|mut current| {
            let revision = current["revision"].as_u64().unwrap_or(0) + 1;
            let arr = current["messages"]
                .as_array_mut()
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "协作消息文件结构不合法"))?;
            arr.push(msg_clone.clone());
            if arr.len() > MAX_MESSAGES {
                let drain = arr.len() - MAX_MESSAGES;
                arr.drain(0..drain);
            }
            current["revision"] = json!(revision);
            Ok(current)
        })
    })
    .await??;
    Ok(json!({"ok": true, "message": message, "revision": data["revision"].as_u64().unwrap_or(0)}))
}

async fn list_messages(state: &AppState, query: &Query) -> ApiResult<Value> {
    let to = query.get("to").cloned().unwrap_or_default();
    let from = query.get("from").cloned().unwrap_or_default();
    let status = query.get("status").cloned().unwrap_or_default();
    let cap = limit_of(query, 50, 200);
    let store = store(state)?;
    let data = tokio::task::spawn_blocking(move || store.read()).await??;
    let messages = data["messages"].as_array().cloned().unwrap_or_default();
    let unread = messages
        .iter()
        .filter(|item| item.get("status").and_then(Value::as_str) == Some("unread"))
        .count();
    let mut filtered: Vec<Value> = messages
        .into_iter()
        .filter(|item| {
            (to.is_empty() || item.get("to").and_then(Value::as_str) == Some(to.as_str()))
                && (from.is_empty()
                    || item.get("from").and_then(Value::as_str) == Some(from.as_str()))
                && (status.is_empty()
                    || item.get("status").and_then(Value::as_str) == Some(status.as_str()))
        })
        .collect();
    let start = filtered.len().saturating_sub(cap);
    filtered = filtered[start..].to_vec();
    filtered.reverse();
    Ok(
        json!({"ok": true, "revision": data["revision"].as_u64().unwrap_or(0), "messages": filtered, "unread": unread}),
    )
}

async fn ack_message(state: &AppState, id: &str) -> ApiResult<Value> {
    let target = clean_opt(Some(&Value::String(id.to_string())), 80);
    if target.is_empty() {
        return Err(ApiError::invalid("缺少消息 id"));
    }
    let store = store(state)?;
    let target2 = target.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut found: Option<Value> = None;
        let data = store.update(|mut current| {
            let revision = current["revision"].as_u64().unwrap_or(0);
            let arr = current["messages"]
                .as_array_mut()
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "协作消息文件结构不合法"))?;
            let mut hit = None;
            for item in arr.iter_mut() {
                if item.get("id").and_then(Value::as_str) == Some(target2.as_str()) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("status".into(), Value::String("acked".into()));
                        obj.insert(
                            "ackedAt".into(),
                            Value::String(
                                chrono::Utc::now()
                                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                            ),
                        );
                    }
                    hit = Some(item.clone());
                    break;
                }
            }
            if let Some(msg) = hit {
                found = Some(msg);
                current["revision"] = json!(revision + 1);
            }
            Ok(current)
        })?;
        Ok::<_, StoreError>((found, data))
    })
    .await??;
    let (found, data) = result;
    let Some(message) = found else {
        return Err(ApiError::new(
            404,
            "MESSAGE_NOT_FOUND",
            format!("消息不存在：{target}"),
        ));
    };
    Ok(json!({"ok": true, "message": message, "revision": data["revision"].as_u64().unwrap_or(0)}))
}

async fn clear_messages(state: &AppState, query: &Query) -> ApiResult<Value> {
    let to = query.get("to").cloned().unwrap_or_default();
    let store = store(state)?;
    let result = tokio::task::spawn_blocking(move || {
        let mut removed: usize = 0;
        let data = store.update(|mut current| {
            let revision = current["revision"].as_u64().unwrap_or(0);
            let arr = current["messages"].as_array().cloned().unwrap_or_default();
            let next: Vec<Value> = arr
                .into_iter()
                .filter(|item| {
                    let acked = item.get("status").and_then(Value::as_str) == Some("acked");
                    let to_match = to.is_empty()
                        || item.get("to").and_then(Value::as_str) == Some(to.as_str());
                    !(acked && to_match)
                })
                .collect();
            let old_len = current["messages"].as_array().map(|a| a.len()).unwrap_or(0);
            removed = old_len.saturating_sub(next.len());
            if removed > 0 {
                current["messages"] = Value::Array(next);
                current["revision"] = json!(revision + 1);
            }
            Ok(current)
        })?;
        Ok::<_, StoreError>((removed, data))
    })
    .await??;
    let (removed, data) = result;
    Ok(json!({"ok": true, "removed": removed, "revision": data["revision"].as_u64().unwrap_or(0)}))
}
