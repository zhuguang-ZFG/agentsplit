use crate::{ApiError, ApiResult, AppState, routes};
use axum::http::Method;
use serde_json::{Value, json};
use std::collections::HashMap;

fn query_from(pairs: &[(&str, String)]) -> routes::Query {
    let mut q = HashMap::new();
    for (k, v) in pairs {
        q.insert((*k).to_string(), v.clone());
    }
    q
}

async fn call_tasks(
    state: &AppState,
    method: Method,
    path: &str,
    query: routes::Query,
    body: Value,
) -> ApiResult<Value> {
    let out = crate::tasks::handle(state, &method, path, &query, &body).await?;
    Ok(out.1.0)
}

pub(crate) async fn get_board(state: &AppState) -> ApiResult<Value> {
    call_tasks(state, Method::GET, "/api/tasks", HashMap::new(), json!({})).await
}

pub(crate) async fn create_task(state: &AppState, body: Value) -> ApiResult<Value> {
    call_tasks(state, Method::POST, "/api/tasks", HashMap::new(), body).await
}

pub(crate) async fn patch_task(state: &AppState, task_id: &str, body: Value) -> ApiResult<Value> {
    call_tasks(
        state,
        Method::PATCH,
        &format!("/api/tasks/{task_id}"),
        HashMap::new(),
        body,
    )
    .await
}

pub(crate) async fn delete_task(
    state: &AppState,
    task_id: &str,
    revision: u64,
) -> ApiResult<Value> {
    call_tasks(
        state,
        Method::DELETE,
        &format!("/api/tasks/{task_id}"),
        query_from(&[("revision", revision.to_string())]),
        json!({}),
    )
    .await
}

pub(crate) async fn dispatch(state: &AppState, body: Value) -> ApiResult<Value> {
    call_tasks(
        state,
        Method::POST,
        "/api/tasks/dispatch",
        HashMap::new(),
        body,
    )
    .await
}

fn task<'a>(board: &'a Value, id: &str) -> Option<&'a Value> {
    board["tasks"].as_array()?.iter().find(|t| t["id"] == id)
}
fn missing(id: &str) -> ApiError {
    ApiError::new(409, "TASK_NOT_FOUND", format!("任务不存在：{id}"))
}
pub(super) async fn set_status(state: &AppState, id: &str, status: &str) -> ApiResult<()> {
    let board = get_board(state).await?;
    let task = task(&board, id).ok_or_else(|| missing(id))?;
    if task["status"] != status {
        patch_task(
            state,
            id,
            json!({"revision":board["revision"],"status":status}),
        )
        .await?;
    }
    Ok(())
}
pub(super) async fn ensure(
    state: &AppState,
    goal: &Value,
    step: &Value,
    ids: &mut Value,
) -> ApiResult<()> {
    let sid = step["id"].as_str().unwrap();
    let mut board = get_board(state).await?;
    let tid = if let Some(id) = ids[sid].as_str().filter(|s| !s.is_empty()) {
        id.to_owned()
    } else {
        let mut body = super::orchestrator::task_create_body(goal, step, ids);
        body["revision"] = board["revision"].clone();
        board = create_task(state, body).await?;
        let id = board["task"]["id"]
            .as_str()
            .ok_or_else(|| ApiError::internal("创建任务未返回 id"))?
            .to_owned();
        ids[sid] = json!(id);
        id
    };
    let stored = task(&board, &tid).ok_or_else(|| missing(&tid))?;
    if step["isolation"] == "worktree" {
        let branch = step["branch"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| stored["branch"].as_str().filter(|s| !s.is_empty()))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!(
                    "agentsplit/{}/{sid}",
                    goal["id"].as_str().unwrap_or_default()
                )
            });
        if let Some(path) = stored["worktreePath"].as_str().filter(|s| !s.is_empty()) {
            let path = std::path::Path::new(path);
            if !path.is_absolute() || !path.is_dir() {
                return Err(ApiError::new(409, "WORKTREE_INVALID", "任务工作区已不存在"));
            }
            if stored["branch"] != branch {
                return Err(ApiError::new(
                    409,
                    "WORKTREE_BRANCH_MISMATCH",
                    "任务分支已变化",
                ));
            }
        } else {
            patch_task(state,&tid,json!({"revision":board["revision"],"allocateWorktree":{"branch":branch,"base":"HEAD"}})).await?;
        }
    }
    Ok(())
}
pub(super) async fn release(state: &AppState, run: &Value) -> ApiResult<Vec<String>> {
    let board = get_board(state).await?;
    let mut revision = board["revision"].clone();
    let mut warnings = Vec::new();
    for step in run["steps"]
        .as_object()
        .into_iter()
        .flat_map(|s| s.values())
        .filter(|s| s["status"] != "done")
    {
        let Some(id) = step["taskId"].as_str() else {
            continue;
        };
        let Some(t) = task(&board, id) else {
            continue;
        };
        if t["status"] == "done" || t["workspaceReleased"] == true {
            continue;
        }
        let active = t["paneId"]
            .as_str()
            .and_then(|id| state.panes.get(id).ok())
            .is_some_and(|p| {
                p["running"] == true && matches!(p["status"].as_str(), Some("working" | "blocked"))
            });
        match patch_task(
            state,
            id,
            json!({"revision":revision,"status":"blocked","workspaceReleased":!active}),
        )
        .await
        {
            Ok(result) => {
                revision = result["revision"].clone();
                if active {
                    warnings.push(format!("任务 {id} 仍有活动 Agent，保留工作区占用"));
                }
            }
            Err(e) => warnings.push(format!("任务 {id} 取消同步失败：{e}")),
        }
    }
    Ok(warnings)
}
pub(super) async fn retire(state: &AppState, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let board = get_board(state).await?;
    let mut revision = board["revision"].as_u64().unwrap_or_default();
    for id in ids.iter().rev() {
        if let Some(t) = task(&board, id)
            && t["status"] != "done"
        {
            let result = if t["worktreePath"].as_str().is_some_and(|p| !p.is_empty())
                || t["status"] == "in_progress"
            {
                patch_task(state, id, json!({"status":"blocked","revision":revision})).await?
            } else {
                delete_task(state, id, revision).await?
            };
            revision = result["revision"].as_u64().unwrap_or(revision + 1);
        }
    }
    Ok(())
}
