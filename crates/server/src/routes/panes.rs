use super::{Output, Query, created, integer, ok, text};
use crate::{
    ApiError, ApiResult, AppState,
    state::{display_path, find_executable},
    task_dispatch::{comparison_target, is_available_agent, matches_target},
    task_dispatch_route::enrich_prompts,
    task_execution::js_truthy,
};
use agentsplit_terminal::SpawnOptions;
use axum::{
    body::Body,
    http::Method,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use std::{path::PathBuf, time::Duration};

pub(super) async fn export_cast(state: &AppState, path: &str) -> Option<Response> {
    let parts: Vec<_> = path.trim_start_matches("/api/panes/").split('/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1] != "export-cast" {
        return None;
    }
    Some(match cast_response(state, parts[0]) {
        Ok(response) => response,
        Err(error) => error.into_response(),
    })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn safe_cast_string(value: &str, max_len: usize) -> String {
    let cleaned: String = value
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code <= 0x08
                || code == 0x0b
                || code == 0x0c
                || (0x0e..=0x1f).contains(&code)
                || code == 0x7f)
        })
        .collect();
    cleaned.chars().take(max_len).collect()
}

fn asciicast_filename(
    title: &str,
    pane_id: &str,
    exported_at: chrono::DateTime<chrono::Utc>,
) -> String {
    let stamp = exported_at
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .replace([':', '.'], "-");
    let raw_title = if title.is_empty() { pane_id } else { title };
    let base_raw = safe_cast_string(raw_title, 80);
    let base_raw = if base_raw.is_empty() {
        "terminal".to_string()
    } else {
        base_raw
    };
    let mut replaced = String::new();
    for ch in base_raw.chars() {
        let code = ch as u32;
        if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || code <= 0x1f {
            replaced.push('-');
        } else {
            replaced.push(ch);
        }
    }
    let mut collapsed = String::new();
    let mut prev_space = false;
    for ch in replaced.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                collapsed.push('-');
                prev_space = true;
            }
        } else {
            collapsed.push(ch);
            prev_space = false;
        }
    }
    let mut single_dash = String::new();
    let mut prev_dash = false;
    for ch in collapsed.chars() {
        if ch == '-' {
            if !prev_dash {
                single_dash.push('-');
                prev_dash = true;
            }
        } else {
            single_dash.push(ch);
            prev_dash = false;
        }
    }
    let base = single_dash.trim_matches('-');
    let base = if base.is_empty() { "terminal" } else { base };
    format!("{base}-{stamp}.cast")
}

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for &byte in value.as_bytes() {
        let ch = byte as char;
        if ch.is_ascii_alphanumeric()
            || matches!(ch, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')')
        {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn cast_response(state: &AppState, pane_id: &str) -> crate::ApiResult<Response> {
    let recording = state.panes.recording(pane_id)?;
    let pane = state.panes.get(pane_id).unwrap_or_else(|_| json!({}));
    let frames = recording
        .get("frames")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let width = recording
        .get("width")
        .and_then(Value::as_u64)
        .filter(|value| (2..=1000).contains(value))
        .or_else(|| {
            pane.get("cols")
                .and_then(Value::as_u64)
                .filter(|value| *value > 0)
        })
        .map(|value| value.clamp(2, 1000))
        .unwrap_or(80);
    let height = recording
        .get("height")
        .and_then(Value::as_u64)
        .filter(|value| (2..=500).contains(value))
        .or_else(|| {
            pane.get("rows")
                .and_then(Value::as_u64)
                .filter(|value| *value > 0)
        })
        .map(|value| value.clamp(2, 500))
        .unwrap_or(24);
    let started_at_ms = recording
        .get("startedAtMs")
        .and_then(Value::as_u64)
        .unwrap_or_else(now_ms);
    let pane_title = pane
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let recorded_title = recording
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let title_source = if !recorded_title.is_empty() {
        recorded_title
    } else if !pane_title.is_empty() {
        pane_title.clone()
    } else {
        pane_id.to_string()
    };
    let title = safe_cast_string(&title_source, 1024);
    let recorded_command = recording
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let fallback_command = pane
        .get("scriptCommand")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let command = safe_cast_string(
        if !recorded_command.is_empty() {
            &recorded_command
        } else {
            &fallback_command
        },
        1024,
    );
    let mut header = Map::new();
    header.insert("version".into(), json!(2));
    header.insert("width".into(), json!(width));
    header.insert("height".into(), json!(height));
    header.insert("timestamp".into(), json!(started_at_ms / 1000));
    if !title.is_empty() {
        header.insert("title".into(), json!(title));
    }
    if !command.is_empty() {
        header.insert("command".into(), json!(command));
    }
    header.insert("env".into(), json!({"TERM": "xterm-256color"}));
    let mut lines = vec![serde_json::to_string(&Value::Object(header)).unwrap_or_default()];
    for frame in &frames {
        let data = frame.get("data").and_then(Value::as_str).unwrap_or("");
        if data.is_empty() {
            continue;
        }
        let time = frame
            .get("t")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
            .unwrap_or(0.0);
        let event = json!([crate::session_usage::js_number(time), "o", data]);
        lines.push(serde_json::to_string(&event).unwrap_or_default());
    }
    let body = format!("{}\n", lines.join("\n"));
    let frame_count = frames.len();
    let truncated = recording
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let filename = asciicast_filename(
        if pane_title.is_empty() {
            pane_id
        } else {
            &pane_title
        },
        pane_id,
        chrono::Utc::now(),
    );
    let disposition = format!(
        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
        filename.replace('"', ""),
        encode_uri_component(&filename)
    );
    let response = Response::builder()
        .status(200)
        .header("content-type", "application/x-asciicast; charset=utf-8")
        .header("content-length", body.len().to_string())
        .header("cache-control", "no-store")
        .header("content-disposition", disposition)
        .header("x-agentsplit-cast-frames", frame_count.to_string())
        .header(
            "x-agentsplit-cast-truncated",
            if truncated { "1" } else { "0" },
        )
        .body(Body::from(body))
        .map_err(|error| crate::ApiError::internal(error.to_string()))?;
    Ok(response)
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let result = match (method.as_str(), path) {
        ("GET", "/api/state") => Ok(ok(state.snapshot())),
        ("GET", "/api/state/wait") => wait(state, None, query).await,
        ("GET", "/api/panes/resources") => panes_resources(state, query).await,
        ("POST", "/api/panes") => spawn(state, body).await,
        ("GET", "/api/adapters") => {
            let shell_adapter = state.catalog()["shellAdapter"].clone();
            Ok(ok(
                json!({"adapters":state.adapters_value(),"shellAdapter":shell_adapter}),
            ))
        }
        _ if path.starts_with("/api/panes/") => pane_action(state, method, path, query, body).await,
        _ => return None,
    };
    Some(result)
}
async fn patch_pane(state: &AppState, id: &str, body: &Value) -> ApiResult<Output> {
    let _ = state.panes.get(id)?;
    if let Some(raw) = body.get("agentOverride") {
        let next = match raw {
            Value::Null => None,
            Value::String(text) if text.is_empty() || text == "auto" => None,
            Value::String(text) => Some(text.clone()),
            Value::Number(number) => Some(number.to_string()),
            Value::Bool(flag) => Some(flag.to_string()),
            other => Some(other.to_string()),
        };
        if let Some(value) = &next {
            let catalog = state.catalog();
            let known = catalog["adapters"].as_array().is_some_and(|adapters| {
                adapters
                    .iter()
                    .any(|adapter| adapter["id"].as_str() == Some(value.as_str()))
            });
            if !known {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    format!("未知的智能体：{value}"),
                ));
            }
        }
        let override_value = next.map(Value::String).unwrap_or(Value::Null);
        state.panes.update_runtime(
            id,
            &json!({
                "agentOverride": override_value,
                "manualAgentId": override_value,
            }),
        )?;
        crate::pane_identity::refresh_after_override(state, id).await?;
    }
    let pane = state.panes.patch(id, body)?;
    Ok(ok(json!({"pane": pane})))
}
async fn panes_resources(state: &AppState, query: &Query) -> ApiResult<Output> {
    let panes = state.panes.list();
    let signature = panes
        .iter()
        .map(|pane| {
            format!(
                "{}:{}:{}",
                pane["id"].as_str().unwrap_or(""),
                pane["pid"].as_u64().unwrap_or(0),
                pane["status"].as_str().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join("|");
    let now = crate::processes::now_ms();
    let force = query.get("fresh").map(String::as_str) == Some("1");
    {
        let store = state.resources.lock().unwrap();
        if !force
            && store.cache.is_some()
            && store.cache_signature == signature
            && now.saturating_sub(store.cache_at) < 2000
            && let Some(cached) = &store.cache
        {
            return Ok(ok(cached.clone()));
        }
    }
    let root = state.config.cwd.clone();
    let snapshot = crate::processes::snapshot(&root).await.unwrap_or_default();
    let children = crate::processes::children_index(&snapshot);
    let mut pids: Vec<u32> = Vec::new();
    for pane in &panes {
        let root_pid = pane
            .get("pid")
            .and_then(Value::as_u64)
            .map(|value| value as u32);
        for pid in crate::processes::pane_tree_pids(&snapshot, &children, root_pid) {
            pids.push(pid);
        }
    }
    let usage = crate::processes::query_usage(&root, &pids).await;
    let cpu_count = std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(1);
    let aggregated_at = crate::processes::now_ms();
    let mut store = state.resources.lock().unwrap();
    let payload = crate::processes::aggregate_resources(
        &panes,
        &snapshot,
        &usage,
        &mut store,
        aggregated_at,
        cpu_count,
    );
    store.cache_at = aggregated_at;
    store.cache_signature = signature;
    store.cache = Some(payload.clone());
    Ok(ok(payload))
}
async fn spawn(state: &AppState, body: &Value) -> ApiResult<Output> {
    let cwd = text(body, "cwd")?
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| state.config.cwd.clone());
    let mut options = SpawnOptions::shell(cwd);
    options.cols = integer(body, "cols", 100)?;
    options.rows = integer(body, "rows", 30)?;
    options.title = text(body, "title")?
        .unwrap_or("Shell")
        .chars()
        .take(128)
        .collect();
    options.project_path = text(body, "projectPath")?.map(str::to_string);
    options.adapter_id = text(body, "adapterId")?.unwrap_or("shell").to_string();
    options.initial_command = text(body, "initialCommand")?.map(str::to_string);
    if options.adapter_id != "shell" {
        let adapter = state.catalog()["adapters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|adapter| adapter["id"] == options.adapter_id)
            .cloned()
            .ok_or_else(|| ApiError::invalid("未知 Agent"))?;
        let executable = adapter
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .or_else(|| find_executable(adapter["command"].as_str().unwrap_or("")))
            .ok_or_else(|| ApiError::new(400, "AGENT_UNAVAILABLE", "未检测到 Agent 可执行文件"))?;
        let mut command = if cfg!(windows) {
            format!("& {}", quote(&display_path(&executable)))
        } else {
            quote(&display_path(&executable))
        };
        for argument in adapter["launchArgs"].as_array().into_iter().flatten() {
            if let Some(argument) = argument.as_str() {
                command.push(' ');
                command.push_str(&quote(argument));
            }
        }
        options.initial_command = Some(command);
        if body.get("title").is_none() {
            options.title = adapter["name"].as_str().unwrap_or("Agent").into();
        }
    }
    if options.adapter_id == "embit" {
        options.embit_session_baseline = crate::pane_identity::embit_baseline(state, &options.cwd);
    }
    let manager = state.panes.clone();
    let pane = tokio::task::spawn_blocking(move || manager.spawn(options)).await??;
    Ok(created(json!({"pane":pane})))
}
fn quote(value: &str) -> String {
    if cfg!(windows) {
        format!("'{}'", value.replace('\'', "''"))
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}
async fn pane_action(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Output> {
    let parts: Vec<_> = path.trim_start_matches("/api/panes/").split('/').collect();
    if parts.len() > 2 || parts[0].is_empty() {
        return Err(ApiError::not_found());
    }
    let id = parts[0];
    match (method.as_str(), parts.get(1).copied().unwrap_or("")) {
        ("GET", "") => Ok(ok(json!({"pane":state.panes.get(id)?}))),
        ("DELETE", "") => {
            state.panes.remove(id)?;
            Ok(ok(json!({"ok":true})))
        }
        ("PATCH", "") => patch_pane(state, id, body).await,
        ("POST", "input") => {
            let raw_data = body.get("data").and_then(Value::as_str).unwrap_or("");
            if raw_data.is_empty() || raw_data.encode_utf16().count() > 100000 {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    "输入内容须为 1–100000 字符",
                ));
            }
            let meta = state.panes.get(id)?;
            if meta.get("running") != Some(&json!(true)) {
                return Err(ApiError::new(409, "PANE_NOT_RUNNING", "窗格未在运行"));
            }
            if meta.get("inputLocked") == Some(&json!(true)) {
                return Err(ApiError::new(409, "INPUT_LOCKED", "窗格输入已锁定"));
            }
            let submit = body.get("submit") == Some(&Value::Bool(true));
            let require_idle = body.get("requireIdleAgent") == Some(&Value::Bool(true));
            let mut data = raw_data.to_string();
            let mut claim_token: Option<String> = None;
            if require_idle {
                if !is_available_agent(&meta) {
                    return Err(ApiError::new(
                        409,
                        "PANE_NOT_READY",
                        "窗格当前不可委派（忙碌、已锁定或已被其他委派占用）",
                    ));
                }
                let project_path = meta
                    .get("projectPath")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .or_else(|| meta.get("cwd").and_then(Value::as_str))
                    .unwrap_or("")
                    .to_string();
                let remote = meta.get("remote").is_some_and(js_truthy);
                if submit
                    && !remote
                    && !project_path.is_empty()
                    && data.encode_utf16().count() < 6000
                    && !data.contains(['\r', '\n'])
                {
                    let target = comparison_target(&meta);
                    let enriched = enrich_prompts(
                        state,
                        &[json!({"projectPath": project_path})],
                        &[json!({"prompt": data})],
                    )
                    .await;
                    if let Some(first) = enriched.into_iter().next() {
                        data = first;
                    }
                    let live = state.panes.get(id)?;
                    if !is_available_agent(&live)
                        || live.get("remote").is_some_and(js_truthy)
                        || !matches_target(&live, &target)
                    {
                        return Err(ApiError::new(
                            409,
                            "PANE_NOT_READY",
                            "检索期间委派目标已变化，请重新选择",
                        ));
                    }
                }
                let ttl = body.get("claimTtlMs").and_then(Value::as_f64);
                let mut issued = format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                );
                issued.truncate(48);
                match state.panes.claim_idle_agent(id, ttl, &issued) {
                    Some(token) => claim_token = Some(token),
                    None => {
                        return Err(ApiError::new(409, "PANE_BUSY", "窗格已被其他委派占用"));
                    }
                }
            }
            let payload = if submit && !data.ends_with('\r') {
                format!("{data}\r")
            } else {
                data
            };
            let bytes = payload.len();
            let manager = state.panes.clone();
            let pane_id = id.to_string();
            let generation = body["processGeneration"].as_u64();
            let write_result =
                tokio::task::spawn_blocking(move || manager.write(&pane_id, &payload, generation))
                    .await?;
            if let Err(error) = write_result {
                if let Some(token) = claim_token.as_deref() {
                    let _ = state.panes.release_delegate_claim(id, Some(token));
                }
                return Err(ApiError::from(error));
            }
            let mut response = json!({"ok":true,"paneId":id,"bytes":bytes});
            if let Some(token) = claim_token {
                response["claimToken"] = json!(token);
            }
            Ok(ok(response))
        }
        ("POST", "restart") => {
            let current = state.panes.get(id)?;
            let baseline =
                if current.get("requestedAdapterId").and_then(Value::as_str) == Some("embit") {
                    current
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(|cwd| {
                            crate::pane_identity::embit_baseline(state, std::path::Path::new(cwd))
                        })
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
            let manager = state.panes.clone();
            let id = id.to_string();
            let pane =
                tokio::task::spawn_blocking(move || manager.restart(&id, baseline)).await??;
            Ok(ok(json!({"pane":pane})))
        }
        ("POST", "resize") => {
            state
                .panes
                .resize(id, integer(body, "cols", 100)?, integer(body, "rows", 30)?)?;
            Ok(ok(json!({"ok":true})))
        }
        ("GET", "screen") => Ok(ok(state.panes.screen(
            id,
            query
                .get("lines")
                .and_then(|value| value.parse().ok())
                .unwrap_or(120),
        )?)),
        ("GET", "replay") => Ok(ok(serde_json::to_value(state.panes.replay(
            id,
            query.get("afterSeq").and_then(|value| value.parse().ok()),
        )?)
        .unwrap())),
        ("GET", "wait") => wait(state, Some(id), query).await,
        ("POST", "lock") => Ok(ok(
            json!({"pane":state.panes.patch(id,&json!({"inputLocked":body.get("locked").cloned().unwrap_or(json!(true))}))?}),
        )),
        ("POST" | "PUT" | "PATCH", "input-lock") => {
            let locked = body.get("locked") == Some(&Value::Bool(true));
            let pane = state.panes.set_input_lock(id, locked)?;
            Ok(ok(json!({"pane":pane})))
        }
        ("POST", "release-claim") => {
            let token = body.get("claimToken").and_then(Value::as_str);
            let released = state.panes.release_delegate_claim(id, token)?;
            Ok(ok(json!({"ok":true,"paneId":id,"released":released})))
        }
        _ => Err(ApiError::not_found()),
    }
}
async fn wait(state: &AppState, id: Option<&str>, query: &Query) -> ApiResult<Output> {
    let mut version = state.panes.watch_version();
    let since = query
        .get("since")
        .and_then(|value| value.parse::<u64>().ok());
    let timeout = query
        .get("timeoutMs")
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0)
        .min(600000);
    let mut timed_out = false;
    let exists = id.is_none_or(|id| state.panes.get(id).is_ok());
    if exists && since == Some(*version.borrow_and_update()) && timeout > 0 {
        timed_out = tokio::time::timeout(Duration::from_millis(timeout), version.changed())
            .await
            .is_err();
    }
    let current = *version.borrow();
    let mut response = json!({"version":current,"changed":since.is_some_and(|since|since!=current),"timedOut":timed_out});
    if let Some(id) = id {
        let pane = state.panes.get(id).ok();
        response["paneId"] = id.into();
        response["exists"] = pane.is_some().into();
        response["pane"] = pane.unwrap_or(Value::Null);
    }
    Ok(ok(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_asciicast_filenames_and_uri_components() {
        let exported_at = chrono::DateTime::parse_from_rfc3339("2026-12-30T01:02:03.456Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(
            asciicast_filename("My: Pane / Test?", "p1", exported_at),
            "My-Pane-Test-2026-12-30T01-02-03-456Z.cast"
        );
        assert_eq!(
            asciicast_filename("", "pane id", exported_at),
            "pane-id-2026-12-30T01-02-03-456Z.cast"
        );
        assert_eq!(
            asciicast_filename("   ", "p1", exported_at),
            "terminal-2026-12-30T01-02-03-456Z.cast"
        );
        assert_eq!(
            asciicast_filename("中文 标题", "p1", exported_at),
            "中文-标题-2026-12-30T01-02-03-456Z.cast"
        );
        assert_eq!(encode_uri_component("a b/c.d'e"), "a%20b%2Fc.d'e");
        assert_eq!(encode_uri_component("中文.cast"), "%E4%B8%AD%E6%96%87.cast");
        assert_eq!(safe_cast_string("a\u{0007}b\tc", 4), "ab\tc");
    }
}
