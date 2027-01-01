mod integration;
mod llm;
mod orchestrator;
mod plan;
mod replan;
mod schema;
mod store;
mod tasks_bridge;
mod verify;

use crate::{ApiError, ApiResult, AppState, routes};
use axum::{
    body::Bytes,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::stream;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::mpsc;

pub(crate) use orchestrator::Orchestrator;

fn ok(value: Value) -> routes::Output {
    (StatusCode::OK, axum::Json(value))
}

fn created(value: Value) -> routes::Output {
    (StatusCode::CREATED, axum::Json(value))
}

fn invalid_action() -> ApiError {
    ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &routes::Query,
    body: &Value,
    mcp: bool,
) -> Option<ApiResult<routes::Output>> {
    if !matches!(path.split('/').nth(2), Some("goals" | "decisions" | "runs")) {
        return None;
    }
    let service = state.autonomy.clone();

    if path == "/api/goals" {
        return Some(match *method {
            Method::GET => service
                .list_goals(state)
                .await
                .map(|goals| ok(json!({ "goals": goals }))),
            Method::POST => service.create_goal(state, body.clone()).await.map(created),
            _ => Err(invalid_action()),
        });
    }
    if let Some(rest) = path.strip_prefix("/api/goals/") {
        let mut parts = rest.split('/').filter(|p| !p.is_empty());
        let id = match parts.next() {
            Some(v) => v.to_string(),
            None => return Some(Err(ApiError::not_found())),
        };
        let tail: Vec<&str> = parts.collect();
        return Some(match (method.as_str(), tail.as_slice()) {
            ("GET", []) => service.get_goal(state, &id).await.map(ok),
            ("POST", ["plan"]) => service
                .plan_goal(state, &id, body.clone(), None)
                .await
                .map(ok),
            ("POST", ["plan", "approve"]) => {
                service.approve_plan(state, &id, body.clone()).await.map(ok)
            }
            ("GET", ["runs"]) => service
                .list_runs(state, Some(id.as_str()))
                .await
                .map(|runs| ok(json!({ "runs": runs }))),
            ("POST", ["runs"]) => service.start_run(state, &id, body.clone()).await.map(ok),
            _ => Err(routes::unmatched(method, path)),
        });
    }

    if path == "/api/runs" {
        return Some(match *method {
            Method::GET => service
                .list_runs(state, query.get("goalId").map(String::as_str))
                .await
                .map(|runs| ok(json!({ "runs": runs }))),
            _ => Err(invalid_action()),
        });
    }
    if let Some(rest) = path.strip_prefix("/api/runs/") {
        let mut parts = rest.split('/').filter(|p| !p.is_empty());
        let id = match parts.next() {
            Some(v) => v.to_string(),
            None => return Some(Err(ApiError::not_found())),
        };
        let tail: Vec<&str> = parts.collect();
        return Some(match (method.as_str(), tail.as_slice()) {
            ("GET", []) => service.get_run(state, &id).await.map(ok),
            ("GET", ["events"]) => service.get_run(state, &id).await.map(|run| {
                ok(json!({ "events": run.get("events").cloned().unwrap_or_else(|| json!([])) }))
            }),
            ("GET", ["context"]) => service.get_run_context(state, &id).await.map(ok),
            ("POST", ["context"]) => service
                .append_run_context(
                    state,
                    &id,
                    body.get("text").and_then(Value::as_str).unwrap_or(""),
                )
                .await
                .map(ok),
            ("POST", ["report"]) => service
                .report_step_result(state, &id, body.clone())
                .await
                .map(ok),
            ("POST", ["escalate"]) => service.escalate_run(state, &id, body.clone()).await.map(ok),
            ("POST", [action]) => {
                if *action == "replan"
                    && mcp
                    && body.get("mode").and_then(Value::as_str) == Some("auto")
                {
                    Err(ApiError::new(
                        403,
                        "INSUFFICIENT_SCOPE",
                        "MCP 客户端不能直接应用自动重规划，请使用 propose 模式等待人工批准",
                    ))
                } else {
                    service
                        .run_action(state, &id, action, body.clone())
                        .await
                        .map(ok)
                }
            }
            _ => Err(routes::unmatched(method, path)),
        });
    }

    if path == "/api/decisions" {
        return Some(match *method {
            Method::GET => service
                .list_decisions(state, query.get("status").map(String::as_str).unwrap_or(""))
                .await
                .map(|decisions| ok(json!({ "decisions": decisions }))),
            _ => Err(invalid_action()),
        });
    }
    if let Some(rest) = path.strip_prefix("/api/decisions/") {
        let mut parts = rest.split('/').filter(|p| !p.is_empty());
        let id = match parts.next() {
            Some(v) => v.to_string(),
            None => return Some(Err(ApiError::not_found())),
        };
        let tail: Vec<&str> = parts.collect();
        return Some(match (method.as_str(), tail.as_slice()) {
            ("POST", ["answer"]) => {
                if mcp {
                    Err(ApiError::new(
                        403,
                        "INSUFFICIENT_SCOPE",
                        "MCP 客户端不能替人工处理升级决策",
                    ))
                } else {
                    let mut payload = body.clone();
                    if payload
                        .get("actor")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .is_empty()
                    {
                        payload["actor"] = json!("user");
                    }
                    service.answer_decision(state, &id, payload).await.map(ok)
                }
            }
            _ => Err(routes::unmatched(method, path)),
        });
    }

    None
}

pub(crate) async fn plan_stream(
    state: &AppState,
    goal_id: &str,
    body: &Value,
) -> ApiResult<Response> {
    let service = state.autonomy.clone();
    let goal_id = goal_id.to_string();
    let body = body.clone();
    let state = state.clone();
    let (tx, rx) = mpsc::unbounded_channel::<Value>();

    let progress_tx = tx.clone();
    let on_progress: orchestrator::ProgressSink = Arc::new(move |text: String| {
        let _ = progress_tx.send(json!({ "type": "progress", "text": text }));
    });
    tokio::spawn(async move {
        let result = tokio::select! {
            _ = tx.closed() => return,
            result = service.plan_goal(&state, &goal_id, body, Some(on_progress)) => result,
        };
        let event = match result {
            Ok(value) => json!({ "type": "result", "data": value }),
            Err(err) => json!({ "type": "error", "error": err.body.error, "code": err.body.code }),
        };
        let _ = tx.send(event);
    });

    let out = stream::unfold(rx, |mut rx| async move {
        let msg = rx.recv().await?;
        let line = format!(
            "{}\n",
            serde_json::to_string(&msg)
                .unwrap_or_else(|_| "{\"type\":\"error\",\"error\":\"serialize\"}".into())
        );
        Some((Ok::<Bytes, std::convert::Infallible>(Bytes::from(line)), rx))
    });
    let mut response = axum::body::Body::from_stream(out).into_response();
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    headers.insert(
        "x-accel-buffering",
        axum::http::HeaderValue::from_static("no"),
    );
    Ok(response)
}

pub(crate) async fn tick(state: &AppState) {
    let service = state.autonomy.clone();
    if let Err(err) = service.tick(state).await {
        eprintln!(
            "[autonomy] tick failed: {} {}",
            err.body.code.as_deref().unwrap_or(""),
            err
        );
    }
}
