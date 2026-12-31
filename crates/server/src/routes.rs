mod audit;
mod code_intel;
mod collab;
mod inbox;
mod model;
mod panes;
pub(crate) mod preferences;
mod projects;
pub(crate) mod snippets;
pub(crate) mod templates;
mod workbench;
pub(crate) mod workspaces;

use crate::{ApiError, ApiResult, AppState};
use axum::{
    Json,
    body::to_bytes,
    extract::{Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::collections::HashMap;
pub(super) type Query = HashMap<String, String>;
pub(super) type Output = (StatusCode, Json<Value>);
pub(super) fn ok(value: Value) -> Output {
    (StatusCode::OK, Json(value))
}
pub(super) fn created(value: Value) -> Output {
    (StatusCode::CREATED, Json(value))
}
pub(super) fn text<'a>(body: &'a Value, key: &str) -> ApiResult<Option<&'a str>> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        _ => Err(ApiError::invalid(format!("{key} must be a string"))),
    }
}
pub(super) fn integer(body: &Value, key: &str, default: u16) -> ApiResult<u16> {
    body.get(key).map_or(Ok(default), |value| {
        value
            .as_u64()
            .and_then(|value| u16::try_from(value).ok())
            .ok_or_else(|| ApiError::invalid(format!("{key} must be an integer")))
    })
}

pub(crate) async fn dispatch(State(state): State<AppState>, request: Request) -> Response {
    let raw_path = request.uri().path();
    let normalized = raw_path.strip_prefix("/api/v1").unwrap_or(raw_path);
    let normalized = if normalized.starts_with("/api/") {
        normalized.to_string()
    } else {
        format!("/api{normalized}")
    };
    if normalized.starts_with("/api/panes/") && normalized.ends_with("/export-cast") {
        if *request.method() == Method::GET {
            if let Some(response) = panes::export_cast(&state, &normalized).await {
                return response;
            }
        } else {
            return ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法").into_response();
        }
    }
    match handle(state, request).await {
        Ok(response) => response.into_response(),
        Err(error) => error.into_response(),
    }
}
async fn handle(state: AppState, request: Request) -> ApiResult<Output> {
    let path = request
        .uri()
        .path()
        .strip_prefix("/api/v1")
        .unwrap_or(request.uri().path())
        .to_string();
    let path = if path.starts_with("/api/") {
        path
    } else {
        format!("/api{path}")
    };
    let method = request.method().clone();
    let mcp = request
        .headers()
        .get("x-agentsplit-client")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("mcp"));
    let query: Query = url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
        .into_owned()
        .collect();
    if method == Method::OPTIONS {
        return Ok(ok(json!({"ok":true})));
    }
    let body_limit = if path == "/api/project/file" {
        8 * 1024 * 1024
    } else if path == "/api/apply-patch" {
        16 * 1024 * 1024
    } else if path == "/api/clipboard/image" {
        12 * 1024 * 1024
    } else if path == "/api/config/import" {
        2 * 1024 * 1024
    } else {
        1024 * 1024
    };
    let raw = to_bytes(request.into_body(), body_limit)
        .await
        .map_err(|_| {
            ApiError::new(
                413,
                "BODY_TOO_LARGE",
                "Request body exceeds the route limit",
            )
        })?;
    let body = if raw.is_empty() {
        json!({})
    } else {
        let value: Value =
            serde_json::from_slice(&raw).map_err(|_| ApiError::invalid("请求正文不是有效 JSON"))?;
        if !value.is_object() {
            return Err(ApiError::invalid("请求正文必须是对象"));
        }
        value
    };
    if let Some(action) = path.strip_prefix("/api/desktop/") {
        if method != Method::POST {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        return Ok(ok(crate::desktop::call(&state, action, body).await?));
    }
    if path == "/api/root-groups" {
        return match method.as_str() {
            "GET" => Ok(ok(crate::root_groups::list(&state).await?)),
            "POST" => Ok(created(
                crate::root_groups::mutate(&state, "create", "", &body).await?,
            )),
            _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        };
    }
    if let Some(suffix) = path.strip_prefix("/api/root-groups/") {
        let parts: Vec<_> = suffix.split('/').collect();
        return match (method.as_str(), parts.as_slice()) {
            ("PATCH", [id]) => Ok(ok(
                crate::root_groups::mutate(&state, "update", id, &body).await?
            )),
            ("DELETE", [id]) => Ok(ok(
                crate::root_groups::mutate(&state, "delete", id, &body).await?
            )),
            ("GET", [id, "search"]) => Ok(ok(
                crate::root_groups::search_group(&state, id, &query).await?
            )),
            _ => Err(ApiError::not_found()),
        };
    }
    if path == "/api/config/export" || path == "/api/config/import" {
        return crate::config_backup::handle(&state, &method, &path, &body)
            .await
            .map(ok);
    }
    if path == "/api/adapters/mcp-injection" {
        return crate::mcp_injection::handle(&state, &method, &body).map(ok);
    }
    if path == "/api/secrets/status" {
        return crate::secret_store::handle_status(&state, &method)
            .await
            .map(ok);
    }
    if path == "/api/daemon/shutdown" {
        if method != Method::POST {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        let clear_panes = matches!(
            query.get("clearPanes").map(String::as_str),
            Some("1" | "true")
        );
        let signal = state.shutdown_signal.clone();
        let manager = state.panes.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            if clear_panes {
                manager.close_all();
            }
            signal.notify_one();
        });
        return Ok(ok(json!({"ok": true, "clearPanes": clear_panes})));
    }
    if path == "/api/webhook/outbox" || path == "/api/webhook/test" {
        return crate::webhook::handle(&state, &method, &path, &query, &body).await;
    }
    if path.starts_with("/api/adapters/manifests")
        && let Some(result) = crate::manifests::handle(&state, &method, &path, &body)
    {
        return result;
    }
    if let Some(result) = crate::agent_status::handle(&state, &method, &path, &query).await {
        return result;
    }
    if let Some(result) = crate::embit::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = crate::agents::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = crate::agent_probe::handle(&state, &method, &path, &query) {
        return result;
    }
    if let Some(result) =
        crate::agent_resources::handle(&state, &method, &path, &query, &body).await
    {
        return result;
    }
    if let Some(result) = crate::comparison::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = crate::remote_workspaces::handle(&state, &method, &path, &query, &body) {
        return result;
    }
    if let Some(result) = crate::remote_files::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = crate::remote_node_import::handle(&state, &method, &path, &body) {
        return result;
    }
    if let Some(result) = crate::remote_probe::handle(&state, &method, &path, &query).await {
        return result;
    }
    if let Some(result) = crate::remote_jobs::handle(&state, &method, &path, &query) {
        return result;
    }
    if let Some(result) = crate::remote_exec::handle(&state, &method, &path, &body).await {
        return result;
    }
    if let Some(result) = crate::remote_sync::handle(&state, &method, &path, &body).await {
        return result;
    }
    if let Some(result) = crate::remote_fetch::handle(&state, &method, &path, &body).await {
        return result;
    }
    if let Some(result) = crate::remote_worker::handle(&state, &method, &path, &body).await {
        return result;
    }
    if (path == "/api/magpie/quota"
        || path == "/api/magpie/usage"
        || path == "/api/magpie/select-model"
        || path == "/api/magpie/plugins"
        || path == "/api/magpie/plugin"
        || path == "/api/magpie/providers"
        || path == "/api/magpie/provider"
        || path == "/api/magpie/profiles"
        || path == "/api/magpie/profile"
        || path == "/api/magpie/profile/apply")
        && let Some(result) = crate::magpie_cli::handle(&state, &method, &path, &query, &body).await
    {
        return result.map(ok);
    }
    if let Some(result) = crate::team_sync::handle(&state, &method, &path, &body).await {
        return result.map(ok);
    }
    if let Some(result) = crate::magpie_manager::handle(&state, &method, &path, &query).await {
        return result.map(ok);
    }
    if (path == "/api/ccs/status"
        || path == "/api/ccs/providers"
        || path == "/api/ccs/import"
        || path == "/api/ccs/rollback"
        || path == "/api/ccs/backup")
        && let Some(result) = crate::ccs::handle(&state, &method, &path, &query, &body).await
    {
        return result;
    }
    if path == "/api/newapi/channels" || path == "/api/newapi/channel" {
        return crate::newapi::handle(&method, &path, &body).await.map(ok);
    }
    if path == "/api/experience" {
        if method != Method::POST {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        return crate::experience::handle_outcome(&state, &body)
            .await
            .map(ok);
    }
    if path == "/api/verify" {
        return crate::verify::handle(&state, &method, &body).await.map(ok);
    }
    if path == "/api/agent-metrics" || path.starts_with("/api/agent-metrics/") {
        return crate::agent_metrics::handle(&state, &method, &path, &query, &body)
            .await
            .map(ok);
    }
    if path == "/api/clipboard/image" {
        return crate::clipboard_image::handle(&state, &method, &body)
            .await
            .map(created);
    }
    if path == "/api/files/open" {
        return crate::open_file::handle_open(&state, &method, &body)
            .await
            .map(ok);
    }
    if path == "/api/files/reveal" {
        return crate::open_file::handle_reveal(&state, &method, &body)
            .await
            .map(ok);
    }
    if path == "/api/diagnostics" {
        return crate::diagnostics::handle(&state, &method, &body)
            .await
            .map(ok);
    }
    if path == "/api/diagnostics/bundle" {
        return crate::bundle::handle(&state, &method).await.map(ok);
    }
    if path == "/api/apply-patch" {
        return crate::patch::handle(&state, &method, &body).await.map(ok);
    }
    if path == "/api/repo-map" {
        return crate::repo_map::handle(&state, &method, &query)
            .await
            .map(ok);
    }
    if path.starts_with("/api/merge-desk/") {
        return crate::merge_desk::handle(&state, &method, &path, &query, &body)
            .await
            .map(ok);
    }
    if let Some(result) = panes::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = preferences::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = projects::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if path.starts_with("/api/git/") {
        return crate::git::handle(&state, &method, &path, &query, &body)
            .await
            .map(ok);
    }
    if path == "/api/github/clone" {
        return crate::github::clone_route(&state, &method, &body).await;
    }
    if path.starts_with("/api/github/") {
        return crate::github::handle(&state, &method, &path, &query, &body)
            .await
            .map(ok);
    }
    if let Some(result) =
        crate::automation::handle(&state, &method, &path, &query, &body, mcp).await
    {
        return result;
    }
    if path == "/api/tasks" || path.starts_with("/api/tasks/") {
        return crate::tasks::handle(&state, &method, &path, &query, &body).await;
    }
    if let Some(result) =
        crate::session_usage::session_usage_route(&state, &method, &path, &query).await
    {
        return result.map(ok);
    }
    if let Some(result) =
        crate::session_history::handle(&state, &method, &path, &query, &body).await
    {
        return result.map(ok);
    }
    if let Some(result) = crate::project_budgets::route(&state, &method, &path, &query, &body).await
    {
        return result.map(ok);
    }
    if path == "/api/memory" || path.starts_with("/api/memory/") {
        return crate::memory::handle(&state, &method, &path, &query, &body)
            .await
            .map(ok);
    }
    if let Some(result) = [
        snippets::handle(&state, &method, &path, &query, &body).await,
        templates::handle(&state, &method, &path, &query, &body).await,
    ]
    .into_iter()
    .flatten()
    .next()
    {
        return result;
    }
    if let Some(result) = workbench::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = workspaces::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = collab::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = model::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = inbox::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = audit::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if let Some(result) = code_intel::handle(&state, &method, &path, &query, &body).await {
        return result;
    }
    if path == "/api/knowledge" || path.starts_with("/api/knowledge/") {
        if mcp && method != Method::GET {
            return Err(ApiError::new(
                403,
                "KNOWLEDGE_READ_ONLY",
                "MCP 工具对个人知识库保持只读",
            ));
        }
        return crate::knowledge::handle(&state, &method, &path, &query, &body)
            .await
            .map(ok);
    }
    Err(ApiError::not_found())
}
