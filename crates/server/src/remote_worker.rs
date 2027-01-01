//! `/api/remote-worker`: headless remote worker capabilities, runs, status, logs, cancel and list.
//!
//! Legacy reference: `src/remote-worker.js` and the worker route in
//! `src/features/remote-exec.js`.
use crate::remote_command::{
    MAX_BACKGROUND_TIMEOUT_MS, clean_command, clean_cwd, clean_queue_timeout,
    clean_timeout_with_fallback, describe_remote_workspace, prepare_remote_execution,
};
use crate::remote_jobs::{
    RemoteJobSettled, cancel_remote_job, get_remote_job, get_remote_job_log, list_remote_jobs,
    start_remote_job,
};
use crate::remote_probe::probe_remote_workspace;
use crate::remote_ssh::RemoteRunner;
use crate::remote_sync::{
    DestinationLease, SyncOptions, acquire_destination_lock, clean_remote_project_path,
    clean_sync_source, sync_remote_workspace,
};
use crate::remote_workspace_select::{normalize_selector, select_remote_workspace};
use crate::routes::{Output, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use serde_json::{Value, json};
use std::collections::HashMap;

pub(crate) const REMOTE_WORKER_PROTOCOL: &str = "agentsplit-remote-worker/v1";

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn js_number(value: Option<&Value>) -> Option<f64> {
    match value {
        None => None,
        Some(Value::Null) => Some(0.0),
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::Bool(flag)) => Some(if *flag { 1.0 } else { 0.0 }),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|value| value.is_finite())
            }
        }
        Some(Value::Array(_) | Value::Object(_)) => None,
    }
}

fn job_id_of(body: &Value) -> &str {
    body.get("jobId").and_then(Value::as_str).unwrap_or("")
}

fn stream_of(body: &Value) -> String {
    match body.get("stream") {
        None | Some(Value::Null) => "both".into(),
        Some(Value::Bool(false)) => "both".into(),
        Some(Value::Bool(true)) => "true".into(),
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => "both".into(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::String(text)) if text.is_empty() => "both".into(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

async fn load_and_select(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<(Value, Value)> {
    if state.config.home.as_os_str().is_empty() {
        return Err(error(400, "INVALID_ARGUMENTS", "未配置数据目录"));
    }
    let data = crate::remote_workspaces::read_workspace_data(state)?;
    let workspaces: Vec<Value> = data
        .get("workspaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let selector = normalize_selector(body.get("workspaceId"), body.get("role"), body.get("name"))?;
    let selection =
        select_remote_workspace(&workspaces, &selector, env, Some(state), 8000, runner).await?;
    Ok((
        selection.get("workspace").cloned().unwrap_or(Value::Null),
        selection.get("selectedBy").cloned().unwrap_or(Value::Null),
    ))
}

async fn worker_capabilities(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let (workspace, selected_by) = load_and_select(state, body, env, runner).await?;
    let health = probe_remote_workspace(
        &workspace,
        env,
        12_000,
        true,
        true,
        runner,
        Some(crate::automation::event_sink(state)),
    )
    .await?;
    let ok = health.get("status").and_then(Value::as_str) == Some("healthy");
    let capabilities = health
        .get("capabilities")
        .cloned()
        .unwrap_or_else(|| json!({}));
    Ok(json!({
        "ok": ok,
        "protocol": REMOTE_WORKER_PROTOCOL,
        "workspace": describe_remote_workspace(&workspace),
        "capabilities": capabilities,
        "health": health,
        "selectedBy": selected_by,
    }))
}

async fn worker_run(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let (workspace, _) = load_and_select(state, body, env, runner).await?;
    let command = clean_command(body.get("command"))?;
    let requested_cwd = clean_cwd(body.get("cwd"))?;
    let timeout_ms =
        clean_timeout_with_fallback(body.get("timeoutMs"), MAX_BACKGROUND_TIMEOUT_MS, 600_000)?;
    let queue_timeout_ms = clean_queue_timeout(body.get("queueTimeoutMs"))?;
    // Validate the command and target before syncing so policy/type failures
    // cannot mutate the remote checkout first.
    prepare_remote_execution(&workspace, &command, &requested_cwd, env)?;
    let local_value = body
        .get("localPath")
        .filter(|value| js_truthy(Some(value)))
        .cloned();
    let mut sync_value: Option<Value> = None;
    let mut cwd = requested_cwd;
    let mut remaining_ms = queue_timeout_ms;
    let mut destination: Option<DestinationLease> = None;
    if let Some(local_value) = local_value {
        let remote_value = body.get("remotePath").cloned().unwrap_or(Value::Null);
        let fallback = workspace
            .get("remoteProjectPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let destination_path = clean_remote_project_path(Some(&remote_value), fallback)?;
        let lease =
            acquire_destination_lock(&workspace, &destination_path, queue_timeout_ms).await?;
        remaining_ms = queue_timeout_ms.saturating_sub(lease.wait_ms());
        let source = clean_sync_source(body.get("source"))?;
        let destination_value = Value::String(destination_path);
        let local_text = local_value.as_str().unwrap_or("");
        let sync = sync_remote_workspace(SyncOptions {
            state,
            env,
            workspace: &workspace,
            local_path: local_text,
            remote_path: Some(&destination_value),
            source: &source,
            incremental: body.get("incremental") != Some(&Value::Bool(false)),
            queue_timeout_ms: remaining_ms,
            destination_locked: true,
        })
        .await?;
        if sync.get("ok").and_then(Value::as_bool) != Some(true) {
            return Ok(json!({
                "ok": false,
                "protocol": REMOTE_WORKER_PROTOCOL,
                "phase": "sync",
                "sync": sync,
            }));
        }
        let sync_queue_wait = sync.get("queueWaitMs").and_then(Value::as_u64).unwrap_or(0);
        remaining_ms = remaining_ms.saturating_sub(sync_queue_wait);
        if cwd.is_empty()
            && let Some(remote_path) = sync.get("remotePath").and_then(Value::as_str)
        {
            cwd = remote_path.to_string();
        }
        sync_value = Some(sync);
        destination = Some(lease);
    }
    let on_settled: Option<RemoteJobSettled> = destination
        .map(|lease| Box::new(move || drop(lease)) as Box<dyn FnOnce() + Send + 'static>);
    let causation_depth = body
        .get("causationDepth")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && value.fract() == 0.0 && *value > 0.0)
        .map(|value| json!(value as i64));
    let started = start_remote_job(
        &state.config.home,
        env,
        &workspace,
        &command,
        &cwd,
        timeout_ms,
        remaining_ms,
        causation_depth,
        on_settled,
        Some(crate::automation::event_sink(state)),
    )
    .await?;
    let mut response = started.as_object().cloned().unwrap_or_default();
    response.insert("protocol".into(), json!(REMOTE_WORKER_PROTOCOL));
    response.insert("workspace".into(), describe_remote_workspace(&workspace));
    if let Some(sync) = sync_value {
        response.insert("sync".into(), sync);
    }
    Ok(Value::Object(response))
}

fn worker_status(state: &AppState, body: &Value) -> ApiResult<Value> {
    let job = get_remote_job(&state.config.home, job_id_of(body))?;
    Ok(json!({"ok": true, "protocol": REMOTE_WORKER_PROTOCOL, "job": job}))
}

fn worker_logs(state: &AppState, body: &Value) -> ApiResult<Value> {
    let stream = stream_of(body);
    let offset = js_number(body.get("offset"));
    let limit = js_number(body.get("limit"));
    let value = get_remote_job_log(
        &state.config.home,
        job_id_of(body),
        Some(stream.as_str()),
        offset,
        limit,
    )?;
    let mut response = value.as_object().cloned().unwrap_or_default();
    response.insert("protocol".into(), json!(REMOTE_WORKER_PROTOCOL));
    Ok(Value::Object(response))
}

fn worker_cancel(state: &AppState, body: &Value) -> ApiResult<Value> {
    let value = cancel_remote_job(&state.config.home, job_id_of(body))?;
    let mut response = value.as_object().cloned().unwrap_or_default();
    response.insert("protocol".into(), json!(REMOTE_WORKER_PROTOCOL));
    Ok(Value::Object(response))
}

fn worker_list(state: &AppState, body: &Value) -> ApiResult<Value> {
    let limit = js_number(body.get("limit"));
    let workspace_id = match body.get("workspaceId") {
        Some(Value::String(text)) => Some(text.as_str()),
        value if !js_truthy(value) => Some(""),
        _ => None,
    };
    let jobs = match workspace_id {
        Some(workspace_id) => list_remote_jobs(&state.config.home, workspace_id, limit)?,
        None => {
            let _ = list_remote_jobs(&state.config.home, "", limit)?;
            Vec::new()
        }
    };
    Ok(json!({
        "ok": true,
        "protocol": REMOTE_WORKER_PROTOCOL,
        "jobs": jobs,
    }))
}

async fn dispatch_worker(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-worker" {
        return None;
    }
    if *method != Method::POST {
        return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
    }
    let action = match body.get("action") {
        None | Some(Value::Null) => "capabilities".to_string(),
        Some(Value::Bool(false)) => "capabilities".to_string(),
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => "capabilities".to_string(),
        Some(Value::String(text)) if text.trim().is_empty() => "capabilities".to_string(),
        Some(Value::String(text)) => text.trim().to_lowercase(),
        Some(other) => other.to_string().trim().to_lowercase(),
    };
    let result = match action.as_str() {
        "capabilities" | "probe" => worker_capabilities(state, body, env, runner).await,
        "run" | "start" => worker_run(state, body, env, runner).await,
        "status" => worker_status(state, body),
        "logs" => worker_logs(state, body),
        "cancel" => worker_cancel(state, body),
        "list" => worker_list(state, body),
        _ => Err(error(
            400,
            "INVALID_ARGUMENTS",
            "action 必须是 capabilities / run / status / logs / cancel / list",
        )),
    };
    Some(result.map(ok))
}

pub(crate) async fn automation_run(state: &AppState, body: &Value) -> ApiResult<Value> {
    let env: HashMap<String, String> = std::env::vars().collect();
    worker_run(state, body, &env, &RemoteRunner::Default).await
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let env: HashMap<String, String> = std::env::vars().collect();
    dispatch_worker(state, method, path, body, &env, &RemoteRunner::Default).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use crate::remote_runtime::{lock_test_runtime, reset_remote_runtime};
    use crate::remote_ssh::RemoteOutcome;
    use axum::Json;
    use std::fs;

    fn test_state(temp: &tempfile::TempDir) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let workspace = json!({
            "id": "rw_one", "name": "Box", "role": "build", "maxConcurrent": 2,
            "remote": {"kind": "ssh", "host": "example.com", "user": "deploy", "port": null, "identityFile": "", "cwd": "/srv/app"},
            "createdAt": 1, "updatedAt": 1
        });
        fs::write(
            home.join("remote-workspaces.json"),
            serde_json::to_vec(&json!({"version": 1, "revision": 1, "workspaces": [workspace]}))
                .unwrap(),
        )
        .unwrap();
        let config = ServerConfig {
            cwd: project,
            home,
            ..ServerConfig::default()
        };
        AppState::new(config).unwrap()
    }

    async fn call<F>(state: &AppState, method: Method, body: Value, runner: &F) -> ApiResult<Value>
    where
        F: Fn(&Value, &str, Option<&str>, u64, usize) -> RemoteOutcome + Sync,
    {
        let env = HashMap::new();
        let runner = RemoteRunner::Fake(runner);
        dispatch_worker(state, &method, "/api/remote-worker", &body, &env, &runner)
            .await
            .expect("handled")
            .map(|(_, Json(value))| value)
    }

    #[tokio::test]
    async fn worker_capabilities_probe_and_action_validation() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let probe = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| RemoteOutcome {
            ok: true,
            code: Some(0),
            stdout:
                "hostname=box\nkernel=Linux 6\ncpus=8\nload=0.1 0.2 0.3\ncap.tar=/usr/bin/tar\n"
                    .into(),
            stderr: String::new(),
            message: String::new(),
            too_large: false,
            timed_out: false,
            stdout_bytes: Vec::new(),
        };
        let value = call(
            &state,
            Method::POST,
            json!({"workspaceId": "rw_one"}),
            &probe,
        )
        .await
        .unwrap();
        assert_eq!(value["ok"], true);
        assert_eq!(value["protocol"], REMOTE_WORKER_PROTOCOL);
        assert_eq!(value["workspace"]["id"], "rw_one");
        assert_eq!(value["capabilities"]["tar"], "/usr/bin/tar");
        assert_eq!(value["selectedBy"], "exact");

        let invalid = call(&state, Method::POST, json!({"action": "bogus"}), &probe)
            .await
            .unwrap_err();
        assert_eq!(invalid.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        let wrong_method = call(&state, Method::GET, json!({}), &probe)
            .await
            .unwrap_err();
        assert_eq!(wrong_method.status.as_u16(), 405);
    }

    #[tokio::test]
    async fn worker_list_status_errors_and_list_shape() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let never = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("runner should not be called")
        };
        let listed = call(&state, Method::POST, json!({"action": "list"}), &never)
            .await
            .unwrap();
        assert_eq!(listed["protocol"], REMOTE_WORKER_PROTOCOL);
        assert_eq!(listed["jobs"], json!([]));
        let missing = call(
            &state,
            Method::POST,
            json!({"action": "status", "jobId": "rj_missing_12345678"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.status.as_u16(), 404);
        let bad_id = call(
            &state,
            Method::POST,
            json!({"action": "cancel", "jobId": "bad"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_id.body.error, "jobId 不合法");
    }
}
