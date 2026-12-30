//! Shared task execution projections used by monitor and later dispatch.
use crate::routes::Query;
use agentsplit_terminal::PaneManager;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, env};

pub(crate) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_integer(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return Some(number);
    }
    if let Some(number) = value.as_u64() {
        return i64::try_from(number).ok();
    }
    value
        .as_f64()
        .filter(|number| {
            number.is_finite()
                && number.fract() == 0.0
                && *number >= i64::MIN as f64
                && *number <= i64::MAX as f64
        })
        .map(|number| number as i64)
}

fn js_display(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(value) => value.to_string(),
    }
}

pub(crate) fn js_string(value: Option<&Value>) -> Option<String> {
    value.map(|value| match value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_display(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    })
}

pub(crate) fn js_strict_eq(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (None, Some(_)) | (Some(_), None) => false,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Null), _) | (_, Some(Value::Null)) => false,
        (Some(Value::Bool(left)), Some(Value::Bool(right))) => left == right,
        (Some(Value::Number(left)), Some(Value::Number(right))) => left.as_f64() == right.as_f64(),
        (Some(Value::String(left)), Some(Value::String(right))) => left == right,
        _ => false,
    }
}

pub(crate) fn delivery_needs_attention(delivery: Option<&str>) -> bool {
    matches!(delivery, Some("failed" | "skipped" | "unknown"))
}

fn pane_state(meta: Option<&Value>) -> Map<String, Value> {
    let mut state = Map::new();
    let Some(meta) = meta.filter(|value| js_truthy(value)) else {
        state.insert("tone".into(), json!("missing"));
        state.insert("label".into(), json!("窗格已关闭或关联已变化"));
        return state;
    };
    let running = meta.get("running").is_some_and(js_truthy);
    let status = meta.get("status").and_then(Value::as_str).unwrap_or("");
    if !running || status == "exited" {
        let code = meta
            .get("exitCode")
            .filter(|value| !value.is_null())
            .or_else(|| {
                meta.get("programStatus")
                    .and_then(|program| program.get("exitCode"))
                    .filter(|value| !value.is_null())
            })
            .and_then(js_integer);
        let (tone, label) = match code {
            Some(code) if code != 0 => ("error", format!("已退出 · 退出码 {code}")),
            _ => ("ended", "已退出（不代表成功）".into()),
        };
        state.insert("tone".into(), json!(tone));
        state.insert("label".into(), json!(label));
        return state;
    }
    if status == "blocked" {
        state.insert("tone".into(), json!("waiting"));
        state.insert("label".into(), json!("等待输入 / 审批"));
        return state;
    }
    let source = meta
        .get("statusSource")
        .and_then(Value::as_str)
        .unwrap_or("");
    let program_state = meta
        .get("programStatus")
        .and_then(|program| program.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if source == "program-status" && program_state == "error" {
        state.insert("tone".into(), json!("error"));
        state.insert("label".into(), json!("出现错误"));
        return state;
    }
    if !meta.get("agent").is_some_and(js_truthy)
        && meta.get("commandFailure").is_some_and(js_truthy)
    {
        let code = js_display(
            meta.get("commandFailure")
                .and_then(|failure| failure.get("exitCode")),
        );
        state.insert("tone".into(), json!("error"));
        state.insert("label".into(), json!(format!("命令失败 · 退出码 {code}")));
        return state;
    }
    if source == "program-status" && program_state == "done" {
        state.insert("tone".into(), json!("idle"));
        state.insert("label".into(), json!("程序报告完成，待核对"));
        return state;
    }
    if status == "idle" {
        state.insert("tone".into(), json!("idle"));
        state.insert("label".into(), json!("空闲（不代表完成）"));
        return state;
    }
    if status != "working" {
        state.insert("tone".into(), json!("unknown"));
        state.insert("label".into(), json!("状态未知"));
        return state;
    }
    state.insert("tone".into(), json!("running"));
    state.insert("label".into(), json!("运行中"));
    state
}

fn clean_path(value: &str) -> &str {
    let value = value.trim();
    let value = value.strip_prefix(['"', '\'']).unwrap_or(value);
    value.strip_suffix(['"', '\'']).unwrap_or(value)
}

fn platform_absolute(raw: &str) -> bool {
    if cfg!(windows) {
        let bytes = raw.as_bytes();
        raw.starts_with(['/', '\\'])
            || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    } else {
        raw.starts_with('/')
    }
}

fn lexical_parts(raw: &str) -> Option<(String, Vec<String>)> {
    let mut text = raw.to_string();
    if !platform_absolute(&text) {
        let current = env::current_dir().ok()?.to_string_lossy().into_owned();
        text = format!("{current}/{text}");
    }
    #[cfg(windows)]
    {
        text = text.replace('\\', "/");
    }
    if cfg!(windows) {
        text = text.strip_prefix("//?/").unwrap_or(&text).to_string();
    }
    let bytes = text.as_bytes();
    let (prefix, rest) = if cfg!(windows)
        && bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
    {
        (text[..2].to_string(), &text[2..])
    } else if text.starts_with('/') {
        ("/".to_string(), text.as_str())
    } else {
        (String::new(), text.as_str())
    };
    let mut parts = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            value => parts.push(if cfg!(windows) {
                value.to_lowercase()
            } else {
                value.to_string()
            }),
        }
    }
    let prefix = if cfg!(windows) {
        prefix.to_lowercase()
    } else {
        prefix
    };
    Some((prefix, parts))
}

pub(crate) fn is_path_inside_project(child: &str, parent: &str) -> bool {
    let child = clean_path(child);
    let parent = clean_path(parent);
    if child.is_empty() || parent.is_empty() {
        return false;
    }
    let (Some((child_prefix, child_parts)), Some((parent_prefix, parent_parts))) =
        (lexical_parts(child), lexical_parts(parent))
    else {
        return false;
    };
    child_prefix == parent_prefix
        && child_parts.len() >= parent_parts.len()
        && child_parts
            .iter()
            .zip(parent_parts.iter())
            .all(|(left, right)| left == right)
}

pub(crate) fn same_path(left: &str, right: &str) -> bool {
    crate::routes::workspaces::workspace_key(left)
        == crate::routes::workspaces::workspace_key(right)
}

pub(crate) fn pane_belongs_to_project(pane: &Value, project: &str) -> bool {
    if project.is_empty() {
        return true;
    }
    if let Some(project_path) = pane
        .get("projectPath")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return same_path(project_path, project);
    }
    let cwd = pane.get("cwd").and_then(Value::as_str).unwrap_or("");
    is_path_inside_project(cwd, project)
}

pub(crate) fn task_pane<'a>(task: &Value, pane: Option<&'a Value>) -> Option<&'a Value> {
    let pane = pane.filter(|value| js_truthy(value))?;
    let task_pane_id = task.get("paneId").and_then(Value::as_str)?;
    if pane.get("id").and_then(Value::as_str) != Some(task_pane_id) {
        return None;
    }
    let created = task.get("paneCreatedAt").filter(|value| js_truthy(value))?;
    let created = js_string(Some(created))?;
    if js_string(pane.get("createdAt")).as_deref() != Some(created.as_str()) {
        return None;
    }
    let project = ["worktreePath", "projectPath"]
        .iter()
        .find_map(|key| {
            task.get(*key)
                .filter(|value| js_truthy(value))
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    if !pane_belongs_to_project(pane, project) {
        return None;
    }
    if let Some(run) = task.get("dispatch").filter(|value| js_truthy(value)) {
        if pane.get("remote").is_some_and(js_truthy) {
            return None;
        }
        if !js_strict_eq(pane.get("restarts"), run.get("restarts")) {
            return None;
        }
        let pane_cwd = pane.get("cwd").and_then(Value::as_str).unwrap_or("");
        if !same_path(pane_cwd, project) {
            return None;
        }
        if pane.get("running").is_some_and(js_truthy) {
            let pane_agent = pane.get("agent").and_then(|agent| agent.get("id"));
            if !js_strict_eq(pane_agent, task.get("agentId")) {
                return None;
            }
            if let Some(pid) = run.get("pid").filter(|value| !value.is_null()) {
                let pane_pid = pane
                    .get("agent")
                    .and_then(|agent| agent.get("process"))
                    .and_then(|process| process.get("pid"));
                if !js_strict_eq(pane_pid, Some(pid)) {
                    return None;
                }
            }
            if task.get("sessionId").is_some_and(js_truthy) {
                let pane_session = pane
                    .get("agentSession")
                    .and_then(|session| session.get("id"));
                if !js_strict_eq(pane_session, task.get("sessionId")) {
                    return None;
                }
            }
        }
    }
    Some(pane)
}

pub(crate) fn task_signal(task: &Value, pane: Option<&Value>, online: bool) -> Value {
    let status = task.get("status").and_then(Value::as_str).unwrap_or("");
    if status == "done" {
        return json!({"tone":"done","label":"看板已完成","needsAction":false});
    }
    if !task.get("paneId").is_some_and(js_truthy) {
        return json!({"tone":"missing","label":"未关联窗格","needsAction":true});
    }
    if !online {
        return json!({"tone":"unknown","label":"实时连接已断开","needsAction":true});
    }
    let mut state = pane_state(pane);
    let input_locked = pane
        .and_then(|value| value.get("inputLocked"))
        .is_some_and(js_truthy);
    if input_locked {
        let label = format!(
            "{} · 输入已锁定",
            state.get("label").and_then(Value::as_str).unwrap_or("")
        );
        state.insert("label".into(), json!(label));
    }
    let tone = state
        .get("tone")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let delivery = task
        .get("dispatch")
        .and_then(|dispatch| dispatch.get("delivery"))
        .and_then(Value::as_str);
    let needs_action = status == "blocked"
        || delivery_needs_attention(delivery)
        || input_locked
        || (tone != "running" && tone != "idle");
    state.insert("needsAction".into(), json!(needs_action));
    if let Some(pane) = pane {
        let running = pane.get("running").is_some_and(js_truthy);
        let program_status = pane.get("programStatus");
        let progress = program_status.and_then(|program| program.get("progress"));
        if running
            && pane.get("statusSource").and_then(Value::as_str) == Some("program-status")
            && progress.is_some_and(|value| js_integer(value).is_some())
            && let Some(progress) = progress
        {
            state.insert("progress".into(), progress.clone());
        }
    }
    Value::Object(state)
}

const SUMMARY_FIELDS: &[&str] = &[
    "id",
    "title",
    "status",
    "projectPath",
    "worktreePath",
    "agentId",
    "sessionId",
    "paneId",
    "paneCreatedAt",
    "dispatch",
    "startedAt",
    "finishedAt",
];

fn task_summary(task: &Value) -> Value {
    let mut summary = Map::new();
    for field in SUMMARY_FIELDS {
        if let Some(value) = task.get(*field) {
            summary.insert((*field).into(), value.clone());
        }
    }
    Value::Object(summary)
}

pub(crate) fn monitor_snapshot(board: &Value, query: &Query, manager: &PaneManager) -> Value {
    let revision = board.get("revision").cloned().unwrap_or(Value::Null);
    let revision_text = match &revision {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    };
    let include_tasks = revision_text.is_none()
        || query.get("revision").map(String::as_str) != revision_text.as_deref();
    let live = query.get("live").map(String::as_str) == Some("1");
    let mut result = Map::new();
    result.insert("revision".into(), revision);
    if !include_tasks && !live {
        return Value::Object(result);
    }
    let mut tasks = Vec::new();
    let mut signals = Vec::new();
    let mut pane_cache: HashMap<String, Option<Value>> = HashMap::new();
    for task in board
        .get("tasks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let status = task.get("status").and_then(Value::as_str).unwrap_or("");
        let dispatch = task.get("dispatch");
        if !dispatch.is_some_and(js_truthy) && status != "in_progress" && status != "blocked" {
            continue;
        }
        if include_tasks {
            tasks.push(task_summary(task));
        }
        if !live || status == "done" {
            continue;
        }
        let pane_id = task
            .get("paneId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty());
        let pane = if let Some(id) = pane_id {
            if !pane_cache.contains_key(id) {
                pane_cache.insert(id.to_string(), manager.get(id).ok());
            }
            pane_cache.get(id).and_then(Option::as_ref)
        } else {
            None
        };
        let valid_pane = task_pane(task, pane);
        let signal = task_signal(task, valid_pane, true);
        let mut entry = Map::new();
        if let Some(id) = task.get("id") {
            entry.insert("id".into(), id.clone());
        }
        if let Some(delivery) = dispatch.and_then(|dispatch| dispatch.get("delivery")) {
            entry.insert("delivery".into(), delivery.clone());
        }
        if let Value::Object(fields) = signal {
            for (key, value) in fields {
                entry.insert(key, value);
            }
        }
        signals.push(Value::Object(entry));
    }
    if include_tasks {
        result.insert("tasks".into(), Value::Array(tasks));
    }
    if live {
        result.insert("signals".into(), Value::Array(signals));
    }
    Value::Object(result)
}
