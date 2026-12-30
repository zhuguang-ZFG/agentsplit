//! Inbox rule, history and event routes.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState, audit};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};

const HISTORY_LIMIT: usize = 500;
const RULES_LIMIT: usize = 120;
const KINDS: &[&str] = &["error", "auth", "permission", "question", "blocked"];

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    match (method, path) {
        (&Method::GET, "/api/inbox/rules") => Some(list_rules(state).await),
        (&Method::POST, "/api/inbox/rules") => Some(create_rule(state, body).await),
        (&Method::GET, "/api/inbox/history") => Some(list_history(state, query).await),
        (&Method::POST, "/api/inbox/history/read-all") => Some(mark_all_read(state).await),
        (&Method::POST, "/api/inbox/events") => Some(ingest_event(state, body).await),
        _ => {
            if let Some(id) = path.strip_prefix("/api/inbox/rules/") {
                if id.is_empty() || id.contains('/') {
                    return None;
                }
                return Some(match *method {
                    Method::PATCH => update_rule(state, id, body).await,
                    Method::DELETE => delete_rule(state, id).await,
                    _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
                });
            }
            if let Some(id) = path.strip_prefix("/api/inbox/history/") {
                if id.is_empty() || id.contains('/') {
                    return None;
                }
                return Some(match *method {
                    Method::POST => mark_history(state, id, body).await,
                    _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
                });
            }
            None
        }
    }
}

fn store_path(state: &AppState) -> PathBuf {
    state.config.home.join("inbox-rules.json")
}

fn defaults() -> Value {
    json!({ "rules": [], "history": [] })
}

fn store(state: &AppState) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(store_path(state), defaults());
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|data| {
        if !data.is_object()
            || !data.get("rules").is_some_and(Value::is_array)
            || !data.get("history").is_some_and(Value::is_array)
        {
            return Err(StoreError::new(
                "STORE_CORRUPT",
                500,
                "收件箱规则文件结构不合法",
            ));
        }
        let mut value = data;
        let rules = value["rules"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|item| item.get("id").and_then(Value::as_str).is_some())
            .collect::<Vec<_>>();
        let history = value["history"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|item| item.get("id").and_then(Value::as_str).is_some())
            .collect::<Vec<_>>();
        let rules = if rules.len() > RULES_LIMIT {
            rules[rules.len() - RULES_LIMIT..].to_vec()
        } else {
            rules
        };
        let history = if history.len() > HISTORY_LIMIT {
            history[..HISTORY_LIMIT].to_vec()
        } else {
            history
        };
        value["rules"] = json!(rules);
        value["history"] = json!(history);
        Ok(value)
    }));
    Ok(JsonStore::new(spec)?)
}

fn clean(value: Option<&str>, max: usize) -> String {
    value.unwrap_or("").trim().chars().take(max).collect()
}

fn make_id(prefix: &str) -> String {
    format!(
        "{prefix}_{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    )
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn invalid(message: &str) -> ApiError {
    ApiError::invalid(message)
}

fn not_found_rule(id: &str) -> ApiError {
    ApiError::new(404, "NOT_FOUND", format!("规则不存在：{id}"))
}

fn not_found_entry(id: &str) -> ApiError {
    ApiError::new(404, "NOT_FOUND", format!("记录不存在：{id}"))
}

fn normalize_rule_input(input: &Value, base: Option<&Value>) -> ApiResult<Value> {
    if !input.is_object() || input.is_array() {
        return Err(invalid("规则格式无效"));
    }
    let source = if let Some(base) = base {
        let mut merged = base.clone();
        if let (Some(dst), Some(src)) = (merged.as_object_mut(), input.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        merged
    } else {
        input.clone()
    };

    let name = clean(source.get("name").and_then(Value::as_str), 120);
    if name.is_empty() {
        return Err(invalid("规则名称不能为空"));
    }

    let match_input = source.get("match").filter(|v| v.is_object());
    let match_obj = match_input.cloned().unwrap_or_else(|| json!({}));
    let kind_raw = clean(match_obj.get("kind").and_then(Value::as_str), 40);
    let kind = if KINDS.iter().any(|value| *value == kind_raw) {
        kind_raw
    } else {
        String::new()
    };
    let match_value = json!({
        "agent": clean(match_obj.get("agent").and_then(Value::as_str), 120),
        "project": clean(match_obj.get("project").and_then(Value::as_str), 2048),
        "keyword": clean(match_obj.get("keyword").and_then(Value::as_str), 200),
        "kind": kind,
    });

    let actions_input = source.get("actions").filter(|v| v.is_object());
    let actions_obj = actions_input.cloned().unwrap_or_else(|| json!({}));
    let mute = actions_obj
        .get("mute")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let system = actions_obj
        .get("system")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let webhook = actions_obj
        .get("webhook")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let actions = json!({ "mute": mute, "system": system, "webhook": webhook });

    if match_value["agent"].as_str().unwrap_or("").is_empty()
        && match_value["project"].as_str().unwrap_or("").is_empty()
        && match_value["keyword"].as_str().unwrap_or("").is_empty()
        && match_value["kind"].as_str().unwrap_or("").is_empty()
    {
        return Err(invalid("至少填写一个匹配条件（Agent、工程、关键词或状态）"));
    }

    let enabled = source
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    Ok(json!({
        "name": name,
        "enabled": enabled,
        "match": match_value,
        "actions": actions,
    }))
}

fn contains_case_insensitive(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

fn matches_rule(rule: &Value, event: &Value) -> bool {
    if !rule
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return false;
    }
    let m = rule.get("match").cloned().unwrap_or_else(|| json!({}));
    let kind = m.get("kind").and_then(Value::as_str).unwrap_or("");
    if !kind.is_empty() && kind != event.get("kind").and_then(Value::as_str).unwrap_or("") {
        return false;
    }
    let agent = m.get("agent").and_then(Value::as_str).unwrap_or("");
    if !agent.is_empty()
        && !contains_case_insensitive(
            event.get("agent").and_then(Value::as_str).unwrap_or(""),
            agent,
        )
    {
        return false;
    }
    let project = m.get("project").and_then(Value::as_str).unwrap_or("");
    if !project.is_empty()
        && !contains_case_insensitive(
            event.get("project").and_then(Value::as_str).unwrap_or(""),
            project,
        )
    {
        return false;
    }
    let keyword = m.get("keyword").and_then(Value::as_str).unwrap_or("");
    if !keyword.is_empty() {
        let haystack = format!(
            "{} {} {} {}",
            event.get("detail").and_then(Value::as_str).unwrap_or(""),
            event.get("agent").and_then(Value::as_str).unwrap_or(""),
            event.get("project").and_then(Value::as_str).unwrap_or(""),
            event.get("kind").and_then(Value::as_str).unwrap_or("")
        );
        if !contains_case_insensitive(&haystack, keyword) {
            return false;
        }
    }
    true
}

fn event_key(raw: &Value) -> String {
    if let Some(key) = raw.get("key").and_then(Value::as_str) {
        let cleaned = clean(Some(key), 400);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    [
        clean(raw.get("paneId").and_then(Value::as_str), 100),
        raw.get("createdAt")
            .and_then(Value::as_i64)
            .map(|v| v.to_string())
            .unwrap_or_else(|| clean(raw.get("createdAt").and_then(Value::as_str), 100)),
        raw.get("restarts")
            .and_then(Value::as_i64)
            .map(|v| v.to_string())
            .unwrap_or_else(|| clean(raw.get("restarts").and_then(Value::as_str), 100)),
        raw.get("since")
            .and_then(Value::as_i64)
            .map(|v| v.to_string())
            .unwrap_or_else(|| clean(raw.get("since").and_then(Value::as_str), 100)),
        clean(raw.get("kind").and_then(Value::as_str), 100),
        clean(raw.get("agent").and_then(Value::as_str), 160),
        clean(raw.get("project").and_then(Value::as_str), 300),
        clean(raw.get("detail").and_then(Value::as_str), 300),
    ]
    .join("|")
}

async fn read_store_data(state: &AppState) -> ApiResult<Value> {
    let store = store(state)?;
    tokio::task::spawn_blocking(move || store.read())
        .await?
        .map_err(ApiError::from)
}

async fn list_rules(state: &AppState) -> ApiResult<Output> {
    let data = read_store_data(state).await?;
    Ok(ok(
        json!({ "rules": data.get("rules").cloned().unwrap_or_else(|| json!([])) }),
    ))
}

async fn create_rule(state: &AppState, body: &Value) -> ApiResult<Output> {
    let normalized = normalize_rule_input(body, None)?;
    let store = store(state)?;
    let created_rule = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let mut created_value = Value::Null;
        store.update(|mut data| {
            let rules = data
                .get_mut("rules")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "收件箱规则文件结构不合法"))?;
            let mut rule = normalized.clone();
            let timestamp = now_iso();
            rule["id"] = json!(make_id("inbox"));
            rule["createdAt"] = json!(timestamp.clone());
            rule["updatedAt"] = json!(timestamp);
            rules.push(rule.clone());
            if rules.len() > RULES_LIMIT {
                let drain = rules.len() - RULES_LIMIT;
                rules.drain(0..drain);
            }
            created_value = rule;
            Ok(data)
        })?;
        Ok(created_value)
    })
    .await??;
    Ok(super::created(json!({ "rule": created_rule })))
}

async fn update_rule(state: &AppState, id: &str, body: &Value) -> ApiResult<Output> {
    let id_owned = id.to_string();
    let body_owned = body.clone();
    let store = store(state)?;
    let updated = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let mut updated_value: Option<Value> = None;
        let result = store.update(|mut data| {
            let rules = data
                .get_mut("rules")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "收件箱规则文件结构不合法"))?;
            let Some(index) = rules
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            else {
                return Err(StoreError::new(
                    "NOT_FOUND",
                    404,
                    format!("规则不存在：{id_owned}"),
                ));
            };
            let existing = rules[index].clone();
            let mut next = normalize_rule_input(&body_owned, Some(&existing)).map_err(|error| {
                StoreError::new("INVALID_ARGUMENTS", error.status.as_u16(), error.body.error)
            })?;
            next["id"] = json!(id_owned.clone());
            next["createdAt"] = existing
                .get("createdAt")
                .cloned()
                .unwrap_or_else(|| json!(now_iso()));
            next["updatedAt"] = json!(now_iso());
            rules[index] = next.clone();
            updated_value = Some(next);
            Ok(data)
        });
        match result {
            Ok(_) => Ok(updated_value.unwrap_or(Value::Null)),
            Err(error) if error.code == "NOT_FOUND" => Err(not_found_rule(&id_owned)),
            Err(error) => Err(ApiError::from(error)),
        }
    })
    .await??;
    Ok(ok(json!({ "rule": updated })))
}

async fn delete_rule(state: &AppState, id: &str) -> ApiResult<Output> {
    let id_owned = id.to_string();
    let store = store(state)?;
    let removed = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let mut removed_value: Option<Value> = None;
        let result = store.update(|mut data| {
            let rules = data
                .get_mut("rules")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "收件箱规则文件结构不合法"))?;
            let Some(index) = rules
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            else {
                return Err(StoreError::new(
                    "NOT_FOUND",
                    404,
                    format!("规则不存在：{id_owned}"),
                ));
            };
            removed_value = Some(rules.remove(index));
            Ok(data)
        });
        match result {
            Ok(_) => Ok(removed_value.unwrap_or(Value::Null)),
            Err(error) if error.code == "NOT_FOUND" => Err(not_found_rule(&id_owned)),
            Err(error) => Err(ApiError::from(error)),
        }
    })
    .await??;
    Ok(ok(json!({ "ok": true, "rule": removed })))
}

async fn list_history(state: &AppState, query: &Query) -> ApiResult<Output> {
    let data = read_store_data(state).await?;
    let status = query.get("status").map(String::as_str).unwrap_or("");
    let history = data
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| match status {
            "unread" => !item.get("read").and_then(Value::as_bool).unwrap_or(false),
            "unresolved" => !item
                .get("resolved")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            "resolved" => item
                .get("resolved")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            _ => true,
        })
        .collect::<Vec<_>>();
    Ok(ok(json!({ "history": history })))
}

async fn mark_history(state: &AppState, id: &str, body: &Value) -> ApiResult<Output> {
    let id_owned = id.to_string();
    let body_owned = body.clone();
    let store = store(state)?;
    let updated = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let mut updated_value: Option<Value> = None;
        let result = store.update(|mut data| {
            let history = data
                .get_mut("history")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "收件箱规则文件结构不合法"))?;
            let Some(item) = history
                .iter_mut()
                .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            else {
                return Err(StoreError::new(
                    "NOT_FOUND",
                    404,
                    format!("记录不存在：{id_owned}"),
                ));
            };
            if let Some(read) = body_owned.get("read").and_then(Value::as_bool) {
                item["read"] = json!(read);
            }
            if let Some(resolved) = body_owned.get("resolved").and_then(Value::as_bool) {
                item["resolved"] = json!(resolved);
                if resolved {
                    item["resolvedAt"] = json!(now_iso());
                } else {
                    item["resolvedAt"] = json!("");
                }
            }
            updated_value = Some(item.clone());
            Ok(data)
        });
        match result {
            Ok(_) => Ok(updated_value.unwrap_or(Value::Null)),
            Err(error) if error.code == "NOT_FOUND" => Err(not_found_entry(&id_owned)),
            Err(error) => Err(ApiError::from(error)),
        }
    })
    .await??;
    Ok(ok(json!({ "entry": updated })))
}

async fn mark_all_read(state: &AppState) -> ApiResult<Output> {
    let store = store(state)?;
    let updated = tokio::task::spawn_blocking(move || -> ApiResult<i64> {
        let mut count: i64 = 0;
        store.update(|mut data| {
            let history = data
                .get_mut("history")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "收件箱规则文件结构不合法"))?;
            for item in history.iter_mut() {
                if !item.get("read").and_then(Value::as_bool).unwrap_or(false) {
                    item["read"] = json!(true);
                    count += 1;
                }
            }
            Ok(data)
        })?;
        Ok(count)
    })
    .await??;
    Ok(ok(json!({ "updated": updated })))
}

fn normalize_event(raw: &Value) -> Value {
    let raw = if raw.is_object() { raw } else { &Value::Null };
    let kind = raw.get("kind").and_then(Value::as_str).unwrap_or("");
    let kind = if KINDS.contains(&kind) {
        kind.to_string()
    } else {
        "blocked".to_string()
    };
    let created_at = raw
        .get("createdAt")
        .and_then(Value::as_i64)
        .or_else(|| {
            raw.get("createdAt")
                .and_then(Value::as_u64)
                .and_then(|v| i64::try_from(v).ok())
        })
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let restarts = raw
        .get("restarts")
        .and_then(Value::as_i64)
        .or_else(|| {
            raw.get("restarts")
                .and_then(Value::as_u64)
                .and_then(|v| i64::try_from(v).ok())
        })
        .unwrap_or(0);
    let since = raw
        .get("since")
        .and_then(Value::as_i64)
        .or_else(|| {
            raw.get("since")
                .and_then(Value::as_u64)
                .and_then(|v| i64::try_from(v).ok())
        })
        .unwrap_or(0);
    json!({
        "key": event_key(raw),
        "paneId": clean(raw.get("paneId").and_then(Value::as_str), 100),
        "kind": kind,
        "agent": clean(raw.get("agent").and_then(Value::as_str), 160),
        "project": clean(raw.get("project").and_then(Value::as_str), 2048),
        "detail": clean(raw.get("detail").and_then(Value::as_str), 1000),
        "createdAt": created_at,
        "restarts": restarts,
        "since": since,
    })
}

async fn ingest_event(state: &AppState, body: &Value) -> ApiResult<Output> {
    let event = normalize_event(body);
    let store = store(state)?;
    let event_for_store = event.clone();
    let inserted = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let mut outcome = json!({ "duplicate": false, "matched": 0 });
        store.update(|mut data| {
            let history = data
                .get("history")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if history.iter().any(|item| item.get("key").and_then(Value::as_str) == event_for_store.get("key").and_then(Value::as_str)) {
                outcome = json!({ "duplicate": true, "matched": 0 });
                return Ok(data);
            }
            let rules = data.get("rules").and_then(Value::as_array).cloned().unwrap_or_default();
            let matched = rules.into_iter().filter(|rule| matches_rule(rule, &event_for_store)).collect::<Vec<_>>();
            if matched.is_empty() {
                outcome = json!({ "duplicate": false, "matched": 0 });
                // preserve any prior fast-path semantic? legacy writes nothing; so no change.
                return Ok(data);
            }
            let muted = matched.iter().any(|rule| rule.get("actions").and_then(|v| v.get("mute")).and_then(Value::as_bool).unwrap_or(false));
            let system = !muted && matched.iter().any(|rule| rule.get("actions").and_then(|v| v.get("system")).and_then(Value::as_bool).unwrap_or(true));
            let webhook = !muted && matched.iter().any(|rule| rule.get("actions").and_then(|v| v.get("webhook")).and_then(Value::as_bool).unwrap_or(false));
            let entry = json!({
                "id": make_id("inboxevt"),
                "key": event_for_store.get("key").cloned().unwrap_or(Value::Null),
                "paneId": event_for_store.get("paneId").cloned().unwrap_or(Value::Null),
                "kind": event_for_store.get("kind").cloned().unwrap_or(Value::Null),
                "agent": event_for_store.get("agent").cloned().unwrap_or(Value::Null),
                "project": event_for_store.get("project").cloned().unwrap_or(Value::Null),
                "detail": event_for_store.get("detail").cloned().unwrap_or(Value::Null),
                "createdAt": event_for_store.get("createdAt").cloned().unwrap_or(Value::Null),
                "restarts": event_for_store.get("restarts").cloned().unwrap_or(Value::Null),
                "since": event_for_store.get("since").cloned().unwrap_or(Value::Null),
                "ruleIds": matched.iter().map(|rule| rule.get("id").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(),
                "ruleNames": matched.iter().map(|rule| rule.get("name").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(),
                "muted": muted,
                "system": system,
                "webhook": webhook,
                "read": muted,
                "resolved": false,
                "at": now_iso(),
                "resolvedAt": "",
            });
            let mut new_history = Vec::with_capacity(history.len() + 1);
            new_history.push(entry.clone());
            new_history.extend(history);
            if new_history.len() > HISTORY_LIMIT {
                new_history.truncate(HISTORY_LIMIT);
            }
            data["history"] = json!(new_history);
            outcome = json!({
                "duplicate": false,
                "matched": matched.len(),
                "muted": muted,
                "system": system,
                "webhook": webhook,
                "event": entry,
            });
            Ok(data)
        })?;
        Ok(outcome)
    })
    .await??;

    if let Some(entry) = inserted.get("event").cloned() {
        let muted = inserted
            .get("muted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let system = inserted
            .get("system")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !muted {
            // Best effort: publish to pane listeners.
            state.panes.publish_event(json!({
                "type": "inbox-rule",
                "system": system,
                "event": entry.clone(),
            }));
        }
        let target = entry
            .get("ruleNames")
            .and_then(Value::as_array)
            .map(|names| {
                names
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_default();
        let target = target.chars().take(120).collect::<String>();
        let summary = format!(
            "{} · {}{}",
            entry.get("kind").and_then(Value::as_str).unwrap_or(""),
            entry
                .get("agent")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .or_else(|| entry.get("paneId").and_then(Value::as_str))
                .unwrap_or(""),
            if muted { " · muted" } else { "" }
        );
        let project = entry
            .get("project")
            .and_then(Value::as_str)
            .map(str::to_string);
        audit::append(
            state,
            json!({
                "actor": "system",
                "method": "INBOX_RULE",
                "route": "inbox:event",
                "status": 200,
                "result": "ok",
                "project": project,
                "target": target,
                "summary": summary,
            }),
        )
        .await;
    }

    Ok(ok(inserted))
}
