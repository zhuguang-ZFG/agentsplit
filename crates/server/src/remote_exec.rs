//! `/api/remote-exec`: synchronous remote commands and background jobs.
//!
//! Legacy reference: `src/features/remote-exec.js` (exec route).
use crate::remote_command::{
    MAX_BACKGROUND_TIMEOUT_MS, MAX_SYNC_TIMEOUT_MS, clean_command, clean_cwd, clean_queue_timeout,
    clean_timeout, describe_remote_workspace, prepare_remote_execution,
};
use crate::remote_jobs::start_remote_job;
use crate::remote_runtime::{
    acquire_remote_slot, begin_remote_activity, finish_remote_activity, set_remote_health,
};
use crate::remote_ssh::{
    MAX_REMOTE_OUTPUT_BYTES, RemoteRunner, classify_remote_outcome, run_invocation,
};
use crate::remote_workspace_select::{normalize_selector, select_remote_workspace};
use crate::routes::{Output, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn workspace_id(workspace: &Value) -> &str {
    workspace.get("id").and_then(Value::as_str).unwrap_or("")
}

async fn execute_command(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Value> {
    let command = clean_command(body.get("command"))?;
    let requested_cwd = clean_cwd(body.get("cwd"))?;
    let background = body.get("background") == Some(&Value::Bool(true));
    let timeout_ms = clean_timeout(
        body.get("timeoutMs"),
        if background {
            MAX_BACKGROUND_TIMEOUT_MS
        } else {
            MAX_SYNC_TIMEOUT_MS
        },
    )?;
    let queue_timeout_ms = clean_queue_timeout(body.get("queueTimeoutMs"))?;
    if state.config.home.as_os_str().is_empty() {
        return Err(error(
            503,
            "INVALID_ARGUMENTS",
            "未配置数据目录，无法读取远程工作区",
        ));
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
    let workspace = selection.get("workspace").cloned().unwrap_or(Value::Null);
    let remote_kind = workspace
        .get("remote")
        .and_then(|remote| remote.get("kind"))
        .and_then(Value::as_str);
    if !matches!(remote_kind, Some("ssh" | "docker")) {
        return Err(error(
            400,
            "REMOTE_TYPE_UNSUPPORTED",
            "remote_exec 仅支持 SSH 或 Linux Docker 工作区",
        ));
    }
    let selected_by = selection.get("selectedBy").cloned().unwrap_or(Value::Null);
    if background {
        let started = start_remote_job(
            &state.config.home,
            env,
            &workspace,
            &command,
            &requested_cwd,
            timeout_ms,
            queue_timeout_ms,
            None,
            None,
            Some(crate::automation::event_sink(state)),
        )
        .await?;
        let mut response = started.as_object().cloned().unwrap_or_default();
        response.insert("workspace".into(), describe_remote_workspace(&workspace));
        response.insert("selectedBy".into(), selected_by);
        return Ok(Value::Object(response));
    }
    let mut lease = acquire_remote_slot(
        workspace_id(&workspace),
        workspace.get("maxConcurrent"),
        Some(queue_timeout_ms as f64),
    )
    .await?;
    let activity = begin_remote_activity(
        workspace_id(&workspace),
        "exec",
        false,
        None,
        workspace.get("role").and_then(Value::as_str),
    );
    let activity_id = activity
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let started_at = now_ms();
    let prepared = match prepare_remote_execution(&workspace, &command, &requested_cwd, env) {
        Ok(prepared) => prepared,
        Err(failure) => {
            finish_remote_activity(
                workspace_id(&workspace),
                &activity_id,
                &json!({
                    "ok": false,
                    "exitCode": null,
                    "error": failure.body.error,
                }),
            );
            lease.release();
            return Err(failure);
        }
    };
    let result = run_invocation(
        &prepared.executable,
        &prepared.args,
        env,
        timeout_ms,
        MAX_REMOTE_OUTPUT_BYTES,
    )
    .await;
    let duration_ms = (now_ms() - started_at).max(0);
    let mut workspace_info = describe_remote_workspace(&workspace);
    if let Some(object) = workspace_info.as_object_mut() {
        object.insert(
            "runtimeCwd".into(),
            if prepared.cwd.is_empty() {
                Value::Null
            } else {
                json!(prepared.cwd)
            },
        );
    }
    let mut response = Map::new();
    response.insert("ok".into(), json!(result.ok));
    response.insert("workspace".into(), workspace_info);
    response.insert("command".into(), json!(command));
    response.insert(
        "cwd".into(),
        if prepared.cwd.is_empty() {
            Value::Null
        } else {
            json!(prepared.cwd)
        },
    );
    response.insert(
        "exitCode".into(),
        if result.ok {
            json!(0)
        } else {
            result.code.map_or(Value::Null, |value| json!(value))
        },
    );
    response.insert("stdout".into(), json!(result.stdout));
    response.insert("stderr".into(), json!(result.stderr));
    response.insert("timedOut".into(), json!(result.timed_out));
    response.insert("truncated".into(), json!(result.too_large));
    response.insert("durationMs".into(), json!(duration_ms));
    response.insert("queueWaitMs".into(), json!(lease.queued_ms()));
    response.insert("selectedBy".into(), selected_by);
    let mut error_message: Option<String> = None;
    if !result.ok {
        let failure_kind = classify_remote_outcome(&result);
        response.insert("failureKind".into(), json!(failure_kind));
        if result.timed_out {
            error_message = Some(format!("远程命令超过 {timeout_ms} ms 已终止"));
        } else if result.too_large {
            error_message = Some(format!(
                "远程命令输出超过 {MAX_REMOTE_OUTPUT_BYTES} 字节上限，已终止"
            ));
        } else if result.code.is_none() {
            error_message = Some(result.message.clone());
        }
        if let Some(message) = &error_message {
            response.insert("error".into(), json!(message));
        }
        if matches!(failure_kind, "auth" | "network" | "hostkey") {
            let health_error = error_message
                .clone()
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    if result.stderr.is_empty() {
                        None
                    } else {
                        Some(result.stderr.clone())
                    }
                })
                .unwrap_or_else(|| failure_kind.to_string());
            set_remote_health(
                workspace_id(&workspace),
                &json!({
                    "status": "unhealthy",
                    "error": health_error,
                    "failureKind": failure_kind,
                }),
            );
        }
    }
    let mut activity_result = Map::new();
    activity_result.insert("ok".into(), json!(result.ok));
    activity_result.insert(
        "exitCode".into(),
        if result.ok {
            json!(0)
        } else {
            result.code.map_or(Value::Null, |value| json!(value))
        },
    );
    activity_result.insert("timedOut".into(), json!(result.timed_out));
    activity_result.insert("truncated".into(), json!(result.too_large));
    if let Some(message) = &error_message {
        activity_result.insert("error".into(), json!(message));
    }
    finish_remote_activity(
        workspace_id(&workspace),
        &activity_id,
        &Value::Object(activity_result),
    );
    lease.release();
    Ok(Value::Object(response))
}

async fn handle_with_runner(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-exec" {
        return None;
    }
    if *method != Method::POST {
        return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
    }
    Some(execute_command(state, body, env, runner).await.map(ok))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let env: HashMap<String, String> = std::env::vars().collect();
    handle_with_runner(state, method, path, body, &env, &RemoteRunner::Default).await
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

    async fn call<F>(
        state: &AppState,
        method: Method,
        path: &str,
        body: Value,
        runner: &F,
    ) -> ApiResult<Value>
    where
        F: Fn(&Value, &str, Option<&str>, u64, usize) -> RemoteOutcome + Sync,
    {
        let env = HashMap::new();
        let runner = RemoteRunner::Fake(runner);
        handle_with_runner(state, &method, path, &body, &env, &runner)
            .await
            .expect("handled")
            .map(|(_, Json(value))| value)
    }

    #[tokio::test]
    async fn validates_exec_arguments_and_security_policy() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let never = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("runner should not be called")
        };
        let missing_command = call(
            &state,
            Method::POST,
            "/api/remote-exec",
            json!({"workspaceId": "rw_one"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_command.status.as_u16(), 400);
        assert_eq!(missing_command.body.error, "command 必须是非空字符串");
        let bad_cwd = call(
            &state,
            Method::POST,
            "/api/remote-exec",
            json!({"workspaceId": "rw_one", "command": "echo ok", "cwd": "relative"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_cwd.status.as_u16(), 400);
        let bad_timeout = call(
            &state,
            Method::POST,
            "/api/remote-exec",
            json!({"workspaceId": "rw_one", "command": "echo ok", "timeoutMs": 1}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_timeout.status.as_u16(), 400);
        let missing_selector = call(
            &state,
            Method::POST,
            "/api/remote-exec",
            json!({"command": "echo ok"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_selector.status.as_u16(), 400);
        assert_eq!(
            missing_selector.body.code.as_deref(),
            Some("INVALID_ARGUMENTS")
        );
        let unknown_selector = call(
            &state,
            Method::POST,
            "/api/remote-exec",
            json!({"workspaceId": "rw_nope", "command": "echo ok"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(unknown_selector.status.as_u16(), 404);
        assert_eq!(
            unknown_selector.body.code.as_deref(),
            Some("REMOTE_WORKSPACE_NOT_FOUND")
        );
        let dangerous = call(
            &state,
            Method::POST,
            "/api/remote-exec",
            json!({"workspaceId": "rw_one", "command": "rm -rf /"}),
            &never,
        )
        .await
        .unwrap_err();
        assert_eq!(dangerous.status.as_u16(), 403);
        assert_eq!(
            dangerous.body.code.as_deref(),
            Some("DANGEROUS_COMMAND_BLOCKED")
        );
        let wrong_method = call(&state, Method::GET, "/api/remote-exec", json!({}), &never)
            .await
            .unwrap_err();
        assert_eq!(wrong_method.status.as_u16(), 405);
        let env = HashMap::new();
        let runner = RemoteRunner::Fake(&never);
        assert!(
            handle_with_runner(
                &state,
                &Method::POST,
                "/api/other",
                &json!({}),
                &env,
                &runner,
            )
            .await
            .is_none()
        );
        reset_remote_runtime();
    }
}
