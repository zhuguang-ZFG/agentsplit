use crate::{
    ApiError, ApiResult, AppState,
    routes::{Query, text},
    task_execution::{js_string, js_truthy},
};
use axum::http::Method;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Live project + global memory entries for prompt enrichment, newest first.
pub(crate) async fn dispatch_entries(state: &AppState, project: &str) -> Vec<Value> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut entries = Vec::new();
    for scope in ["project", "global"] {
        if scope == "project" && project.is_empty() {
            continue;
        }
        let Ok(data) = state
            .read_store(&file(project, scope), defaults(project, scope))
            .await
        else {
            continue;
        };
        if validate(&data).is_err() {
            continue;
        }
        for entry in data["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| alive(entry, now))
        {
            let mut entry = entry.clone();
            entry["scope"] = json!(scope);
            entries.push(entry);
        }
    }
    entries.sort_by(|a, b| {
        let a = a["updatedAt"]
            .as_str()
            .filter(|value| !value.is_empty())
            .or_else(|| a["createdAt"].as_str())
            .unwrap_or("");
        let b = b["updatedAt"]
            .as_str()
            .filter(|value| !value.is_empty())
            .or_else(|| b["createdAt"].as_str())
            .unwrap_or("");
        b.cmp(a)
    });
    entries
}
pub(crate) fn contains_secret(text: &str) -> bool {
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    PATTERN.get_or_init(||regex::Regex::new(r#"(?i)sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{16,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}|(?:api[_-]?key|secret|token|password)\s*[:=]\s*['\"]?[^\s'\"\x60]{12,}"#).unwrap()).is_match(text)
}
fn file(project: &str, scope: &str) -> String {
    if scope == "global" {
        return "memory/global.json".into();
    }
    let key = project.trim().replace('\\', "/").to_lowercase();
    let key = if key.is_empty() { "default" } else { &key };
    let digest = format!("{:x}", Sha256::digest(key.as_bytes()));
    format!("memory/{}.json", &digest[..16])
}
fn defaults(project: &str, scope: &str) -> Value {
    json!({"version":1,"projectPath":if scope=="global"{""}else{project},"entries":[]})
}
fn alive(entry: &Value, now: i64) -> bool {
    entry["expiresAt"]
        .as_i64()
        .is_none_or(|v| v <= 0 || v > now)
}
pub(crate) struct RememberInput {
    pub project: String,
    pub scope: String,
    pub kind: String,
    pub text: String,
    pub source: Option<Value>,
    pub confidence: f64,
    pub ttl_ms: i64,
    pub verification: Option<Value>,
}

fn to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            if text.is_empty() {
                0.0
            } else {
                text.trim().parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        _ => f64::NAN,
    }
}

pub(crate) fn confidence_value(value: Option<&Value>, default: f64) -> f64 {
    let Some(value) = value else {
        return default;
    };
    if value.is_null() || value.as_str() == Some("") {
        return 1.0;
    }
    let parsed = to_number(Some(value));
    if parsed.is_finite() {
        parsed.clamp(0.0, 1.0)
    } else {
        1.0
    }
}

pub(crate) fn ttl_value(value: Option<&Value>, max: i64) -> i64 {
    let parsed = to_number(value);
    if !parsed.is_finite() || parsed <= 0.0 {
        return 0;
    }
    if max > 0 {
        parsed.min(max as f64) as i64
    } else {
        parsed.min(i64::MAX as f64) as i64
    }
}

pub(crate) async fn remember_entry(
    state: &AppState,
    input: RememberInput,
) -> ApiResult<(Value, usize)> {
    let now = chrono::Utc::now().timestamp_millis();
    let timestamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let has_verification = input.verification.is_some();
    let clean = if has_verification {
        input.text.trim().to_string()
    } else {
        input.text.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    if clean.is_empty() || clean.chars().count() > 2000 {
        return Err(ApiError::invalid("记忆内容须为 1–2000 字符"));
    }
    if contains_secret(&clean) {
        return Err(ApiError::new(
            400,
            "MEMORY_SECRET",
            "记忆不能包含密钥或凭据",
        ));
    }
    if input.scope != "project" && input.scope != "global" {
        return Err(ApiError::invalid("记忆 scope 只能是 project 或 global"));
    }
    let kind = if [
        "convention",
        "pitfall",
        "command",
        "decision",
        "failed-attempt",
        "fact",
    ]
    .contains(&input.kind.as_str())
    {
        input.kind.clone()
    } else {
        "fact".to_string()
    };
    let confidence = if input.confidence.is_finite() {
        input.confidence.clamp(0.0, 1.0)
    } else {
        1.0
    };
    let expires = if input.ttl_ms > 0 {
        now.saturating_add(input.ttl_ms)
    } else {
        0
    };
    let project = input.project.clone();
    let scope = input.scope.clone();
    let verification = input.verification.clone();
    let verification_key = verification
        .as_ref()
        .and_then(|value| value.get("key"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let clean_key = clean.to_lowercase();
    let update_key = clean_key.clone();
    let source = input.source.clone();
    let lookup_key = verification_key.clone();
    let data = state
        .update_store(
            &file(&project, &scope),
            defaults(&project, &scope),
            move |mut data| {
                validate(&data)?;
                let entries = data["entries"].as_array_mut().unwrap();
                entries.retain(|e| alive(e, now));
                let existing = if let Some(key) = verification_key.as_deref() {
                    entries.iter().position(|e| {
                        e.get("verification")
                            .and_then(|value| value.get("key"))
                            .and_then(Value::as_str)
                            == Some(key)
                    })
                } else {
                    entries.iter().position(|e| {
                        e.get("verification").is_none()
                            && e["text"]
                                .as_str()
                                .is_some_and(|s| s.to_lowercase() == update_key)
                    })
                };
                if let Some(index) = existing {
                    let entry = &mut entries[index];
                    let previous = entry["confidence"].as_f64().unwrap_or(1.0);
                    entry["confidence"] = json!(previous.max(confidence).clamp(0.0, 1.0));
                    entry["updatedAt"] = json!(timestamp);
                    entry["expiresAt"] = json!(expires);
                    if let Some(source) = source.as_ref()
                        && js_truthy(source)
                    {
                        entry["source"] = source.clone();
                    }
                    if let Some(verification) = verification.as_ref() {
                        let started = verification
                            .get("startedAt")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0);
                        if let Some(previous) = entry
                            .get("verification")
                            .and_then(|value| value.get("startedAt"))
                            .and_then(Value::as_f64)
                            && previous > started
                        {
                            return Err(agentsplit_persistence::StoreError::new(
                                "INVALID_ARGUMENTS",
                                409,
                                "已记录更新的验收结果",
                            ));
                        }
                        entry["verification"] = verification.clone();
                        entry["text"] = json!(clean);
                        entry["kind"] = json!(kind);
                        entry["confidence"] = json!(confidence);
                    }
                } else {
                    let mut entry = json!({
                        "id": format!("m_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
                        "kind": kind,
                        "text": clean,
                        "confidence": confidence,
                        "createdAt": timestamp,
                        "updatedAt": timestamp,
                        "expiresAt": expires,
                        "projectPath": if scope == "global" { "" } else { &project },
                    });
                    if let Some(object) = source.as_ref().and_then(Value::as_object) {
                        let part = |key: &str, max: usize| {
                            object
                                .get(key)
                                .filter(|value| js_truthy(value))
                                .and_then(|value| js_string(Some(value)))
                                .unwrap_or_default()
                                .chars()
                                .take(max)
                                .collect::<String>()
                        };
                        entry["source"] = json!({
                            "agentId": part("agentId", 120),
                            "paneId": part("paneId", 120),
                            "sessionId": part("sessionId", 200),
                        });
                    }
                    if let Some(verification) = verification.as_ref() {
                        entry["verification"] = verification.clone();
                    }
                    entries.push(entry);
                }
                entries.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
                entries.truncate(500);
                Ok(data)
            },
        )
        .await?;
    let list = data["entries"].as_array().unwrap();
    let entry = if let Some(key) = lookup_key.as_deref() {
        list.iter()
            .find(|e| {
                e.get("verification")
                    .and_then(|value| value.get("key"))
                    .and_then(Value::as_str)
                    == Some(key)
            })
            .cloned()
    } else {
        list.iter()
            .find(|e| {
                e.get("verification").is_none()
                    && e["text"]
                        .as_str()
                        .is_some_and(|s| s.to_lowercase() == clean_key)
            })
            .cloned()
    };
    Ok((entry.unwrap_or(Value::Null), list.len()))
}

fn validate(value: &Value) -> Result<(), agentsplit_persistence::StoreError> {
    if value["version"].as_u64().is_some_and(|v| v > 1) {
        return Err(agentsplit_persistence::StoreError::new(
            "STORE_VERSION",
            409,
            "记忆版本高于当前程序",
        ));
    }
    if !value["entries"].is_array() {
        return Err(agentsplit_persistence::StoreError::new(
            "STORE_CORRUPT",
            500,
            "记忆文件结构不合法",
        ));
    }
    Ok(())
}
pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let q = |key: &str| query.get(key).map(String::as_str).unwrap_or("");
    let now = chrono::Utc::now().timestamp_millis();
    let project = if method == Method::POST {
        text(body, "projectPath")?.unwrap_or("")
    } else {
        q("projectPath")
    };
    if method == Method::GET && ["/api/memory", "/api/memory/entries"].contains(&path) {
        let mut entries = Vec::new();
        let mut counts = json!({"project":0,"global":0});
        for scope in ["project", "global"] {
            if scope == "project" && project.is_empty() {
                continue;
            }
            let data = state
                .read_store(&file(project, scope), defaults(project, scope))
                .await?;
            validate(&data)?;
            for entry in data["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| alive(e, now))
            {
                let mut entry = entry.clone();
                entry["scope"] = json!(scope);
                entries.push(entry);
                counts[scope] = json!(counts[scope].as_u64().unwrap_or(0) + 1);
            }
        }
        if path == "/api/memory/entries" {
            entries.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
            return Ok(json!({"projectPath":project,"entries":entries,"counts":counts}));
        }
        let query = q("q")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        let terms: Vec<_> = query
            .split(|c: char| !c.is_alphanumeric() && !"_.-".contains(c))
            .filter(|s| s.chars().count() >= 2)
            .take(20)
            .collect();
        let limit = q("limit").parse::<usize>().unwrap_or(20).clamp(1, 100);
        let mut ranked = Vec::new();
        let mut ids = std::collections::HashSet::new();
        for mut entry in entries {
            if !q("kind").is_empty() && entry["kind"] != q("kind") {
                continue;
            }
            let text = entry["text"].as_str().unwrap_or("").to_lowercase();
            let mut score: f64 = if !query.is_empty() && text.contains(&query) {
                30.0
            } else {
                0.0
            };
            for term in &terms {
                if text.contains(term) {
                    score += if term.chars().count() >= 4 { 6.0 } else { 3.0 };
                }
            }
            let age = entry["updatedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|t| (now - t.timestamp_millis()) as f64 / 86400000.0)
                .unwrap_or(0.0)
                .max(0.0);
            score += (3.0 - age / 30.0).max(0.0);
            score *= 0.5 + entry["confidence"].as_f64().unwrap_or(1.0) * 0.5;
            if !query.is_empty() && score <= 4.0 {
                continue;
            }
            if !ids.insert(entry["id"].as_str().unwrap_or("").to_string()) {
                continue;
            }
            let object = entry.as_object_mut().unwrap();
            object.remove("verification");
            object.remove("scope");
            entry["score"] = json!((score * 10.0).round() / 10.0);
            ranked.push((score, entry));
        }
        ranked.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| b.1["updatedAt"].as_str().cmp(&a.1["updatedAt"].as_str()))
        });
        ranked.truncate(limit);
        return Ok(json!({"entries":ranked.into_iter().map(|(_,e)|e).collect::<Vec<_>>()}));
    }
    let scope = if method == Method::POST {
        text(body, "scope")?.unwrap_or("project")
    } else {
        query.get("scope").map(String::as_str).unwrap_or("project")
    };
    if !["project", "global"].contains(&scope) {
        return Err(ApiError::invalid("记忆 scope 只能是 project 或 global"));
    }
    if method == Method::POST && path == "/api/memory" {
        let kind = text(body, "kind")?.unwrap_or("fact").to_string();
        let confidence = confidence_value(body.get("confidence"), 1.0);
        let ttl_ms = ttl_value(body.get("ttlMs"), 0);
        let (entry, count) = remember_entry(
            state,
            RememberInput {
                project: project.to_string(),
                scope: scope.to_string(),
                kind,
                text: text(body, "text")?.unwrap_or("").to_string(),
                source: body.get("source").cloned(),
                confidence,
                ttl_ms,
                verification: None,
            },
        )
        .await?;
        return Ok(json!({"entry": entry, "count": count}));
    }
    if method == Method::DELETE
        && let Some(id) = path.strip_prefix("/api/memory/entries/")
    {
        if id.is_empty() || id.len() > 120 || id.contains('/') {
            return Err(ApiError::invalid("记忆 ID 无效"));
        }
        let id = id.to_string();
        let removed = std::sync::Arc::new(std::sync::Mutex::new(false));
        let receipt = removed.clone();
        let data = state
            .update_store(
                &file(project, scope),
                defaults(project, scope),
                move |mut data| {
                    validate(&data)?;
                    let entries = data["entries"].as_array_mut().unwrap();
                    entries.retain(|e| alive(e, now));
                    let size = entries.len();
                    entries.retain(|e| e["id"] != id);
                    *receipt.lock().unwrap() = entries.len() != size;
                    Ok(data)
                },
            )
            .await?;
        return Ok(
            json!({"deleted":*removed.lock().unwrap(),"count":data["entries"].as_array().unwrap().len(),"scope":scope}),
        );
    }
    Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
}
