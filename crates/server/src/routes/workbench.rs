//! Personal workbench preferences and per-project notes.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, Result as StoreResult, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::sync::{Arc, LazyLock};

static TOOL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9._-]{1,100}\z").unwrap());

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn invalid(message: &str) -> StoreError {
    StoreError::new("INVALID_ARGUMENTS", 400, message)
}

fn pref_changed() -> StoreError {
    StoreError::new(
        "PREF_CHANGED",
        409,
        "工作台偏好已被其他窗口修改，请刷新后重试",
    )
}

fn day_changed() -> StoreError {
    StoreError::new("DAY_CHANGED", 409, "日期已变化，请刷新工作台")
}

fn today() -> String {
    chrono::Local::now().format("%a %b %d %Y").to_string()
}

fn valid_task_id(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    !text.is_empty()
        && text.chars().count() <= 100
        && !text.chars().any(|value| {
            let code = value as u32;
            value.is_whitespace() || code <= 0x1f || (0x7f..=0x9f).contains(&code)
        })
}

fn same_id_list(left: &Value, right: &Value) -> bool {
    let (Some(left), Some(right)) = (left.as_array(), right.as_array()) else {
        return false;
    };
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(a, b)| a.as_str().is_some() && a == b)
}

fn read_tasks(home: &std::path::Path) -> StoreResult<Vec<Value>> {
    let bytes = match std::fs::read(home.join("task-board.json")) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(StoreError::new("STORE_IO", 500, err.to_string())),
    };
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|err| StoreError::new("STORE_CORRUPT", 500, err.to_string()))?;
    if !value.is_object()
        || !value.get("tasks").is_some_and(Value::is_array)
        || !value.get("templates").is_some_and(Value::is_array)
    {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "任务板文件结构不合法",
        ));
    }
    if value
        .get("version")
        .and_then(Value::as_u64)
        .is_some_and(|version| version > 2)
    {
        return Err(StoreError::new(
            "STORE_VERSION",
            409,
            "任务板版本高于当前程序",
        ));
    }
    Ok(value["tasks"]
        .as_array()
        .map(|tasks| {
            tasks
                .iter()
                .filter(|task| task.get("id").and_then(Value::as_str).is_some())
                .cloned()
                .collect()
        })
        .unwrap_or_default())
}

fn task_statuses(home: &std::path::Path) -> StoreResult<Vec<(String, String)>> {
    Ok(read_tasks(home)?
        .into_iter()
        .map(|task| {
            (
                task["id"].as_str().unwrap_or("").to_string(),
                task["status"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect())
}

fn valid_ids(value: Option<&Value>) -> Vec<Value> {
    let mut ids = Vec::new();
    for item in value.and_then(Value::as_array).into_iter().flatten() {
        if valid_task_id(item) && !ids.contains(item) {
            ids.push(item.clone());
        }
    }
    ids
}

fn reconcile_previous_focus(home: &std::path::Path, previous: Option<&Value>) -> Vec<Value> {
    let ids = valid_ids(previous);
    if ids.is_empty() {
        return Vec::new();
    }
    match read_tasks(home) {
        Ok(tasks) => {
            let open: std::collections::HashSet<String> = tasks
                .iter()
                .filter(|task| task["status"].as_str() != Some("done"))
                .filter_map(|task| task["id"].as_str().map(str::to_string))
                .collect();
            ids.into_iter()
                .filter(|id| id.as_str().is_some_and(|value| open.contains(value)))
                .take(3)
                .collect()
        }
        Err(_) => ids.into_iter().take(3).collect(),
    }
}

fn focus_add_blocked(home: &std::path::Path, focus: &Value, task_id: &str) -> &'static str {
    let focus = focus.as_array().cloned().unwrap_or_default();
    let statuses = match task_statuses(home) {
        Ok(statuses) => statuses,
        Err(_) => return if focus.len() >= 3 { "limit" } else { "" },
    };
    let Some((_, status)) = statuses.iter().find(|(id, _)| id == task_id) else {
        return "missing";
    };
    if status == "done" {
        return "done";
    }
    let unfinished = focus
        .iter()
        .filter(|id| {
            id.as_str().is_some_and(|id| {
                statuses
                    .iter()
                    .find(|(candidate, _)| candidate == id)
                    .is_some_and(|(_, status)| status != "done")
            })
        })
        .count();
    if unfinished >= 3 { "limit" } else { "" }
}

fn roll_over(prefs: &Value, day: &str, bump: bool) -> Value {
    let mut next = prefs.as_object().cloned().unwrap_or_default();
    let previous = valid_ids(prefs.get("focus"));
    next.insert("day".into(), json!(day));
    next.insert("focus".into(), json!([]));
    next.insert("previousFocus".into(), json!(previous));
    let revision = prefs["revision"].as_u64().unwrap_or(0);
    next.insert(
        "revision".into(),
        json!(if bump { revision + 1 } else { revision }),
    );
    Value::Object(next)
}

fn bump(prefs: &mut Value) {
    let revision = prefs["revision"].as_u64().unwrap_or(0);
    prefs["revision"] = json!(revision + 1);
}

fn workbench_store(state: &AppState) -> StoreResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("workbench.json"),
        json!({
            "openOnStart": false,
            "pins": [],
            "revision": 0,
            "day": today(),
            "focus": [],
            "previousFocus": [],
        }),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|value| {
        let Some(mut object) = value.as_object().cloned() else {
            return Err(StoreError::new("STORE_CORRUPT", 500, "工作台偏好格式无效"));
        };
        if !object.get("openOnStart").is_some_and(Value::is_boolean)
            || !object
                .get("pins")
                .and_then(Value::as_array)
                .is_some_and(|pins| pins.iter().all(Value::is_string))
        {
            return Err(StoreError::new("STORE_CORRUPT", 500, "工作台偏好格式无效"));
        }
        if let Some(day) = object.get("day")
            && !day.is_string()
        {
            return Err(StoreError::new("STORE_CORRUPT", 500, "工作台日期格式无效"));
        }
        let revision = object
            .get("revision")
            .and_then(Value::as_i64)
            .filter(|value| *value >= 0)
            .map(|value| value as u64)
            .unwrap_or(0);
        let day = match object.get("day").and_then(Value::as_str) {
            Some(value) if !value.is_empty() => value.to_string(),
            _ => today(),
        };
        if let Some(focus) = object.get("focus")
            && (!focus.is_array() || !focus.as_array().unwrap().iter().all(valid_task_id))
        {
            return Err(StoreError::new("STORE_CORRUPT", 500, "今日重点格式无效"));
        }
        if let Some(previous) = object.get("previousFocus")
            && (!previous.is_array() || !previous.as_array().unwrap().iter().all(valid_task_id))
        {
            return Err(StoreError::new("STORE_CORRUPT", 500, "上次重点格式无效"));
        }
        let focus = object.get("focus").cloned().unwrap_or_else(|| json!([]));
        let previous = object
            .get("previousFocus")
            .cloned()
            .unwrap_or_else(|| json!([]));
        object.insert("day".into(), json!(day));
        object.insert("focus".into(), focus);
        object.insert("previousFocus".into(), previous);
        object.insert("revision".into(), json!(revision));
        Ok(Value::Object(object))
    }));
    JsonStore::new(spec)
}

fn read_workbench(state: &AppState, store: &JsonStore) -> StoreResult<Value> {
    let today = today();
    let mut prefs = store.read()?;
    if prefs["day"].as_str() != Some(today.as_str()) {
        prefs = store.update(|stored| {
            if stored["day"].as_str() == Some(today.as_str()) {
                Ok(stored)
            } else {
                Ok(roll_over(&stored, &today, true))
            }
        })?;
    }
    let reconciled = reconcile_previous_focus(&state.config.home, prefs.get("previousFocus"));
    prefs["previousFocus"] = json!(reconciled);
    Ok(prefs)
}

fn change_workbench(state: &AppState, body: &Value) -> StoreResult<Value> {
    let store = workbench_store(state)?;
    let home = state.config.home.clone();
    let change = body.clone();
    store.update(move |mut prefs| {
        let base = change.get("baseRevision").and_then(Value::as_i64);
        if base.is_none() || base != prefs["revision"].as_i64() {
            return Err(pref_changed());
        }
        let today = today();
        if prefs["day"].as_str() != Some(today.as_str()) {
            prefs = roll_over(&prefs, &today, false);
        }
        let reconciled = reconcile_previous_focus(&home, prefs.get("previousFocus"));
        prefs["previousFocus"] = json!(reconciled);
        if change.as_object().unwrap().contains_key("expectedFocus")
            && !same_id_list(&change["expectedFocus"], &prefs["focus"])
        {
            return Err(pref_changed());
        }
        if change
            .as_object()
            .unwrap()
            .contains_key("expectedPreviousFocus")
        {
            let expected = change["expectedPreviousFocus"].clone();
            let expected = if expected.is_array() {
                json!(reconcile_previous_focus(&home, Some(&expected)))
            } else {
                expected
            };
            if !same_id_list(&expected, &prefs["previousFocus"]) {
                return Err(pref_changed());
            }
        }
        if let Some(open) = change.get("openOnStart").and_then(Value::as_bool) {
            prefs["openOnStart"] = json!(open);
            bump(&mut prefs);
            return Ok(prefs);
        }
        if change.get("clearPreviousFocus") == Some(&json!(true)) {
            if change["day"].as_str() != prefs["day"].as_str() {
                return Err(day_changed());
            }
            prefs["previousFocus"] = json!([]);
            bump(&mut prefs);
            return Ok(prefs);
        }
        if let Some(ids) = change.get("restorePreviousFocus").and_then(Value::as_array) {
            if change["day"].as_str() != prefs["day"].as_str() {
                return Err(day_changed());
            }
            if ids.len() > 3 || !ids.iter().all(valid_task_id) {
                return Err(invalid("请选择有效任务"));
            }
            let tasks = read_tasks(&home)?;
            let open: std::collections::HashSet<String> = tasks
                .iter()
                .filter(|task| task["status"].as_str() != Some("done"))
                .filter_map(|task| task["id"].as_str().map(str::to_string))
                .collect();
            let mut next = prefs["previousFocus"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for id in ids {
                let Some(text) = id.as_str() else { continue };
                if !open.contains(text) || next.contains(id) {
                    continue;
                }
                if next.len() >= 3 {
                    return Err(invalid("上次重点最多 3 项"));
                }
                next.push(id.clone());
            }
            prefs["previousFocus"] = json!(next);
            bump(&mut prefs);
            return Ok(prefs);
        }
        if let Some(focused) = change.get("focused").and_then(Value::as_bool) {
            if change["day"].as_str() != prefs["day"].as_str() {
                return Err(day_changed());
            }
            let task_id = &change["taskId"];
            if !valid_task_id(task_id) {
                return Err(invalid("请选择有效任务"));
            }
            let was_focused = prefs["focus"]
                .as_array()
                .is_some_and(|focus| focus.contains(task_id));
            let mut focus = prefs["focus"].as_array().cloned().unwrap_or_default();
            let mut previous = prefs["previousFocus"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if !focused {
                if !was_focused {
                    return Ok(prefs);
                }
                previous.retain(|id| id != task_id);
                focus.retain(|id| id != task_id);
                if change.get("returnToPrevious") == Some(&json!(true)) {
                    if previous.len() >= 3 {
                        return Err(invalid("上次重点最多 3 项"));
                    }
                    previous.insert(0, task_id.clone());
                }
                prefs["focus"] = json!(focus);
                prefs["previousFocus"] = json!(previous);
                bump(&mut prefs);
                return Ok(prefs);
            }
            previous.retain(|id| id != task_id);
            if !was_focused {
                let blocked = focus_add_blocked(&home, &prefs["focus"], task_id.as_str().unwrap());
                if blocked == "missing" {
                    return Err(invalid("请选择有效任务"));
                }
                if blocked == "done" {
                    return Err(invalid("已完成任务不能加入今日重点"));
                }
                if blocked == "limit" {
                    return Err(invalid("今日重点最多 3 项未完成任务，请先完成或移除一项"));
                }
                focus.push(task_id.clone());
            }
            prefs["focus"] = json!(focus);
            prefs["previousFocus"] = json!(previous);
            bump(&mut prefs);
            return Ok(prefs);
        }
        let pinned = change.get("pinned").and_then(Value::as_bool);
        let tool_id = change.get("toolId").and_then(Value::as_str);
        let Some(pinned) = pinned else {
            return Err(invalid("请选择有效的工作台工具"));
        };
        let Some(tool_id) = tool_id.filter(|value| TOOL_RE.is_match(value)) else {
            return Err(invalid("请选择有效的工作台工具"));
        };
        let mut pins = prefs["pins"].as_array().cloned().unwrap_or_default();
        if !pinned {
            pins.retain(|id| id.as_str() != Some(tool_id));
        } else if !pins.iter().any(|id| id.as_str() == Some(tool_id)) {
            if pins.len() >= 8 {
                return Err(invalid("最多固定 8 个工具，请先取消一个固定"));
            }
            pins.push(json!(tool_id));
        }
        prefs["pins"] = json!(pins);
        bump(&mut prefs);
        Ok(prefs)
    })
}

fn is_absolute_path(value: &str) -> bool {
    if cfg!(windows) {
        let bytes = value.as_bytes();
        value.starts_with('/')
            || value.starts_with('\\')
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && (bytes[2] == b'/' || bytes[2] == b'\\'))
    } else {
        value.starts_with('/')
    }
}

fn note_key(project: Option<&Value>) -> ApiResult<String> {
    let Some(Value::String(project)) = project else {
        return Err(error(400, "INVALID_ARGUMENTS", "请选择有效工程目录"));
    };
    if !is_absolute_path(project.trim()) || project.chars().count() > 4096 || project.contains('\0')
    {
        return Err(error(400, "INVALID_ARGUMENTS", "请选择有效工程目录"));
    }
    Ok(super::workspaces::workspace_key(project))
}

fn note_store(state: &AppState) -> StoreResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("workbench-notes.json"),
        json!({"notes": {}}),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|value| {
        if !value.get("notes").is_some_and(Value::is_object) {
            return Err(StoreError::new("STORE_CORRUPT", 500, "工程便笺格式无效"));
        }
        Ok(value)
    }));
    JsonStore::new(spec)
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    match path {
        "/api/workbench" => {
            let result = match *method {
                Method::GET => match workbench_store(state) {
                    Ok(store) => read_workbench(state, &store).map_err(ApiError::from),
                    Err(failure) => Err(ApiError::from(failure)),
                },
                Method::PUT => change_workbench(state, body).map_err(ApiError::from),
                _ => Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
            };
            Some(result.map(ok))
        }
        "/api/workbench/note" => {
            let result = match *method {
                Method::GET => {
                    let project = query.get("path").map(|path| Value::String(path.clone()));
                    let key = match note_key(project.as_ref()) {
                        Ok(key) => key,
                        Err(error) => return Some(Err(error)),
                    };
                    let store = match note_store(state) {
                        Ok(store) => store,
                        Err(error) => return Some(Err(error.into())),
                    };
                    store
                        .read()
                        .map(|value| {
                            let text = value["notes"].get(&key).cloned().unwrap_or(json!(""));
                            ok(json!({"text": text}))
                        })
                        .map_err(ApiError::from)
                }
                Method::PUT => {
                    let key = match note_key(body.get("path")) {
                        Ok(key) => key,
                        Err(error) => return Some(Err(error)),
                    };
                    let text = body.get("text").and_then(Value::as_str);
                    let previous = body.get("previous").and_then(Value::as_str);
                    let (Some(text), Some(previous)) = (text, previous) else {
                        return Some(Err(error(
                            400,
                            "INVALID_ARGUMENTS",
                            "便笺最多 10000 个字符",
                        )));
                    };
                    if text.chars().count() > 10000 {
                        return Some(Err(error(
                            400,
                            "INVALID_ARGUMENTS",
                            "便笺最多 10000 个字符",
                        )));
                    }
                    let store = match note_store(state) {
                        Ok(store) => store,
                        Err(error) => return Some(Err(error.into())),
                    };
                    let text_owned = text.to_string();
                    let previous_owned = previous.to_string();
                    let updated = store.update(move |mut value| {
                        let current = value["notes"]
                            .get(&key)
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if current != previous_owned && current != text_owned {
                            return Err(StoreError::new(
                                "NOTE_CHANGED",
                                409,
                                "其他窗口已修改便笺，请先复制草稿再重新载入",
                            ));
                        }
                        if text_owned.is_empty() {
                            if let Some(notes) = value["notes"].as_object_mut() {
                                notes.remove(&key);
                            }
                        } else {
                            value["notes"][&key] = json!(text_owned);
                        }
                        Ok(value)
                    });
                    updated
                        .map(|_| ok(json!({"text": text})))
                        .map_err(ApiError::from)
                }
                _ => Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
            };
            Some(result)
        }
        _ => None,
    }
}
