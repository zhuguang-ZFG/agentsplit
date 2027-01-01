use crate::{
    ApiError, ApiResult, AppState, remote_command, remote_sync, remote_workspace_select, verify,
};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path, time::Instant};

pub(super) async fn suggest_verify_commands(project_path: &str) -> Vec<String> {
    let path = project_path.to_string();
    tokio::task::spawn_blocking(move || verify::suggest_verify_commands(Path::new(&path)))
        .await
        .unwrap_or_default()
}
async fn remote(
    state: &AppState,
    cwd: &str,
    run: &Value,
    step: &Value,
    commands: &[String],
) -> ApiResult<Value> {
    let env: HashMap<String, String> = std::env::vars().collect();
    let data = crate::remote_workspaces::read_workspace_data(state)?;
    let workspaces = data["workspaces"]
        .as_array()
        .ok_or_else(|| ApiError::internal("远程工作区格式无效"))?;
    let by_id = step["remoteWorkspaceId"]
        .as_str()
        .is_some_and(|v| !v.is_empty());
    let selector = remote_workspace_select::normalize_selector(
        step.get("remoteWorkspaceId"),
        if by_id { None } else { step.get("remoteRole") },
        None,
    )?;
    let selection = remote_workspace_select::select_remote_workspace(
        workspaces,
        &selector,
        &env,
        Some(state),
        8000,
        &crate::remote_ssh::RemoteRunner::Default,
    )
    .await?;
    let workspace = &selection["workspace"];
    let fallback = format!(
        "/tmp/agentsplit-runs/{}/{}",
        run["id"].as_str().unwrap_or_default(),
        step["id"].as_str().unwrap_or_default()
    );
    let path = remote_sync::clean_remote_project_path(
        step.get("remotePath")
            .filter(|p| p.as_str().is_some_and(|s| !s.is_empty())),
        workspace["remoteProjectPath"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&fallback),
    )?;
    for cmd in commands {
        remote_command::prepare_remote_execution(workspace, cmd, &path, &env)?;
    }
    let source = remote_sync::clean_sync_source(step.get("remoteSource"))?;
    let lease = remote_sync::acquire_destination_lock(workspace, &path, 30000).await?;
    let mut timeout = 30000u64.saturating_sub(lease.wait_ms());
    let start = Instant::now();
    let sync = remote_sync::sync_remote_workspace(remote_sync::SyncOptions {
        state,
        env: &env,
        workspace,
        local_path: cwd,
        remote_path: Some(&json!(path)),
        source: &source,
        incremental: true,
        queue_timeout_ms: timeout,
        destination_locked: true,
    })
    .await?;
    timeout = timeout.saturating_sub(sync["queueWaitMs"].as_u64().unwrap_or_default());
    let mut checks = Vec::new();
    if sync["ok"] == true {
        for cmd in commands {
            let body = json!({"workspaceId":workspace["id"],"command":cmd,"cwd":path,"timeoutMs":120000,"queueTimeoutMs":timeout});
            let mut result = crate::remote_exec::handle(
                state,
                &axum::http::Method::POST,
                "/api/remote-exec",
                &body,
            )
            .await
            .expect("remote-exec route")?
            .1
            .0;
            timeout = timeout.saturating_sub(result["queueWaitMs"].as_u64().unwrap_or_default());
            let stdout = result["stdout"].take();
            let stderr = result["stderr"].take();
            let output = format!(
                "{}\n{}",
                stdout.as_str().unwrap_or_default(),
                stderr.as_str().unwrap_or_default()
            );
            let first = output.char_indices().rev().nth(2999).map_or(0, |(i, _)| i);
            result["outputTail"] = json!(output[first..].trim());
            result["diagnostics"] = json!(verify::parse_command_diagnostics(&output));
            let passed = result["ok"] == true;
            checks.push(result);
            if !passed {
                break;
            }
        }
    }
    Ok(
        json!({"ok":sync["ok"]==true && checks.len()==commands.len()&&checks.iter().all(|v|v["ok"]==true),"mode":"remote","workspace":remote_command::describe_remote_workspace(workspace),"remotePath":path,"sync":{"ok":sync["ok"],"error":sync["error"],"source":sync["source"],"commit":sync["commit"],"skipped":sync["skipped"],"incremental":sync["incremental"]},"durationMs":start.elapsed().as_millis(),"checks":checks}),
    )
}
pub(super) async fn run(
    state: &AppState,
    run: &Value,
    step: &Value,
    task: &Value,
) -> ApiResult<Value> {
    let project = run["projectPath"]
        .as_str()
        .ok_or_else(|| ApiError::invalid("缺少工程路径"))?;
    let cwd = if step["isolation"] == "worktree" {
        task["worktreePath"]
            .as_str()
            .filter(|p| {
                Path::new(p).is_absolute()
                    && Path::new(p).is_dir()
                    && !crate::task_execution::same_path(project, p)
            })
            .ok_or_else(|| {
                ApiError::new(
                    409,
                    "WORKTREE_INVALID",
                    "缺少独立 Worktree，拒绝在主工程执行验收",
                )
            })?
    } else {
        project
    };
    let commands = command_list(step);
    if commands.is_empty() {
        return Err(ApiError::new(
            409,
            "MANUAL_GATE",
            "没有机器验收命令，请人工确认结果",
        ));
    }
    for command in &commands {
        verify::assert_safe_verify_command(command)?;
    }
    let started = chrono::Utc::now().timestamp_millis() as f64;
    let result = if ["remoteRole", "remoteWorkspaceId"]
        .iter()
        .any(|&k| step[k].as_str().is_some_and(|s| !s.is_empty()))
    {
        remote(state,cwd,run,step,&commands).await.unwrap_or_else(|e|json!({"ok":false,"mode":"remote","checks":[],"code":e.body.code,"error":e.body.error}))
    } else {
        verify::run_verification(Path::new(cwd), &commands, Some(120000.0)).await?
    };
    if result["ok"] == false {
        verify::emit_verify_failure(state, project, &result, None);
    }
    crate::experience::record_verification_experience(
        state,
        project,
        &result,
        &commands,
        "autonomy",
        step["title"].as_str(),
        started,
    )
    .await;
    Ok(result)
}
pub(crate) fn command_list(step_def: &Value) -> Vec<String> {
    step_def
        .pointer("/acceptance/commands")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect()
}
