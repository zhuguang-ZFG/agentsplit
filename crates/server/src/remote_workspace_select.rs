//! Match and select saved remote workspaces (exact, role, name or healthiest).
//!
//! Legacy reference: `src/remote-workspace-select.js`.
#![cfg_attr(not(test), allow(dead_code))]
use crate::remote_probe::probe_remote_workspaces;
use crate::remote_runtime::{get_remote_health, is_remote_health_fresh, remote_runtime_status};
use crate::remote_ssh::RemoteRunner;
use crate::{ApiError, ApiResult};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug, Default)]
pub(crate) struct WorkspaceSelector {
    pub(crate) workspace_id: String,
    pub(crate) role: String,
    pub(crate) name: String,
}

impl WorkspaceSelector {
    pub(crate) fn is_empty(&self) -> bool {
        self.workspace_id.is_empty() && self.role.is_empty() && self.name.is_empty()
    }
}

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn selector_text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

pub(crate) fn normalize_selector(
    workspace_id: Option<&Value>,
    role: Option<&Value>,
    name: Option<&Value>,
) -> ApiResult<WorkspaceSelector> {
    let selector = WorkspaceSelector {
        workspace_id: selector_text(workspace_id),
        role: selector_text(role),
        name: selector_text(name),
    };
    if utf16_len(&selector.workspace_id) > 200
        || utf16_len(&selector.role) > 40
        || utf16_len(&selector.name) > 80
    {
        return Err(error(400, "INVALID_ARGUMENTS", "远程工作区选择参数过长"));
    }
    Ok(selector)
}

fn workspace_string_or_empty(workspace: &Value, key: &str) -> String {
    match workspace.get(key).and_then(Value::as_str) {
        Some(text) => text.trim().to_lowercase(),
        None => String::new(),
    }
}

pub(crate) fn matches_workspace_selector(workspace: &Value, selector: &WorkspaceSelector) -> bool {
    if !selector.workspace_id.is_empty()
        && workspace.get("id").and_then(Value::as_str) != Some(selector.workspace_id.as_str())
    {
        return false;
    }
    if !selector.name.is_empty()
        && workspace_string_or_empty(workspace, "name") != selector.name.to_lowercase()
    {
        return false;
    }
    if !selector.role.is_empty()
        && workspace_string_or_empty(workspace, "role") != selector.role.to_lowercase()
    {
        return false;
    }
    true
}

pub(crate) fn matching_remote_workspaces(
    workspaces: &[Value],
    selector: &WorkspaceSelector,
) -> ApiResult<Vec<Value>> {
    if selector.is_empty() {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "必须提供 workspaceId、role 或 name 之一来指定远程工作区",
        ));
    }
    Ok(workspaces
        .iter()
        .filter(|workspace| matches_workspace_selector(workspace, selector))
        .cloned()
        .collect())
}

fn describe_available(workspaces: &[Value]) -> String {
    workspaces
        .iter()
        .map(|workspace| {
            let name = workspace.get("name").and_then(Value::as_str).unwrap_or("");
            let role = workspace.get("role").and_then(Value::as_str).unwrap_or("");
            let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
            if role.is_empty() {
                format!("{name} ({id})")
            } else {
                format!("{name} [role={role}] ({id})")
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn role_or_null(workspace: &Value) -> Value {
    workspace
        .get("role")
        .filter(|value| match value {
            Value::String(text) => !text.is_empty(),
            Value::Null => false,
            _ => true,
        })
        .cloned()
        .unwrap_or(Value::Null)
}

fn candidate_score(workspace: &Value, health: &Value) -> (u8, f64, f64, f64, String) {
    let status = remote_runtime_status(workspace);
    let limit = status
        .get("maxConcurrent")
        .and_then(Value::as_f64)
        .filter(|value| *value >= 1.0)
        .unwrap_or(1.0);
    let active = status.get("active").and_then(Value::as_f64).unwrap_or(0.0);
    let queued = status.get("queued").and_then(Value::as_f64).unwrap_or(0.0);
    let free_slot = if active < limit { 0 } else { 1 };
    let load = health
        .get("load1")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(f64::INFINITY);
    let name = workspace
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    (free_slot, active / limit, queued, load, name)
}

fn compare_candidates(
    left: &(Value, Value, Value),
    right: &(Value, Value, Value),
) -> std::cmp::Ordering {
    let left_score = candidate_score(&left.0, &left.1);
    let right_score = candidate_score(&right.0, &right.1);
    left_score
        .0
        .cmp(&right_score.0)
        .then_with(|| {
            left_score
                .1
                .partial_cmp(&right_score.1)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| {
            left_score
                .2
                .partial_cmp(&right_score.2)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| {
            left_score
                .3
                .partial_cmp(&right_score.3)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| left_score.4.cmp(&right_score.4))
}

pub(crate) async fn select_remote_workspace(
    workspaces: &[Value],
    selector: &WorkspaceSelector,
    env: &HashMap<String, String>,
    probe_state: Option<&crate::AppState>,
    timeout_ms: u64,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let matches = matching_remote_workspaces(workspaces, selector)?;
    if matches.is_empty() {
        let available = describe_available(workspaces);
        return Err(error(
            404,
            "REMOTE_WORKSPACE_NOT_FOUND",
            format!(
                "未找到匹配的远程工作区；请先调用 remote_workspaces(action=\"list\")。现有节点：{}",
                if available.is_empty() {
                    "无"
                } else {
                    &available
                }
            ),
        ));
    }
    if matches.len() == 1 {
        return Ok(json!({
            "workspace": matches[0],
            "candidates": matches,
            "selectedBy": "exact",
            "probed": false,
        }));
    }
    let needs_probe: Vec<Value> = matches
        .iter()
        .filter(|workspace| {
            let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
            probe_state.is_some() && !is_remote_health_fresh(&get_remote_health(id))
        })
        .cloned()
        .collect();
    if !needs_probe.is_empty() {
        probe_remote_workspaces(
            &needs_probe,
            env,
            timeout_ms,
            true,
            true,
            needs_probe.len().min(6),
            runner,
            probe_state.map(crate::automation::event_sink),
        )
        .await;
    }
    let mut healthy: Vec<(Value, Value, Value)> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for workspace in &matches {
        let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
        let health = get_remote_health(id);
        if health.get("status").and_then(Value::as_str) == Some("unhealthy")
            && is_remote_health_fresh(&health)
        {
            let name = workspace.get("name").cloned().unwrap_or(Value::Null);
            let failure_error = health
                .get("error")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("unhealthy");
            failed.push(json!({
                "workspaceId": workspace.get("id").cloned().unwrap_or(Value::Null),
                "name": name,
                "role": role_or_null(workspace),
                "error": failure_error,
            }));
            continue;
        }
        let status = remote_runtime_status(workspace);
        healthy.push((workspace.clone(), health, status));
    }
    if healthy.is_empty() {
        let details = failed
            .iter()
            .map(|item| {
                let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                let failure = item
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("unhealthy");
                format!("{name}: {failure}")
            })
            .collect::<Vec<_>>()
            .join("; ");
        let mut error = error(
            502,
            "REMOTE_NODES_UNAVAILABLE",
            format!("匹配到的远程节点都不可用：{details}"),
        );
        error.body.details = Some(json!({"candidates": failed}));
        return Err(error);
    }
    healthy.sort_by(compare_candidates);
    let selected = healthy[0].clone();
    let selected_by = if healthy.len() > 1 {
        "healthiest"
    } else {
        "failover"
    };
    let alternatives: Vec<Value> = healthy[1..]
        .iter()
        .map(|(workspace, health, runtime)| {
            json!({
                "workspaceId": workspace.get("id").cloned().unwrap_or(Value::Null),
                "name": workspace.get("name").cloned().unwrap_or(Value::Null),
                "role": role_or_null(workspace),
                "runtime": runtime,
                "health": health,
            })
        })
        .collect();
    let mut result = Map::new();
    result.insert("workspace".into(), selected.0);
    result.insert("candidates".into(), Value::Array(matches));
    result.insert("selectedBy".into(), json!(selected_by));
    result.insert("probed".into(), json!(!needs_probe.is_empty()));
    result.insert("alternatives".into(), Value::Array(alternatives));
    Ok(Value::Object(result))
}
