//! Audit log route.
use super::{Output, Query, ok};
use crate::{ApiResult, AppState, audit};
use axum::http::Method;
use serde_json::{Value, json};

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    _body: &Value,
) -> Option<ApiResult<Output>> {
    match (method, path) {
        (&Method::GET, "/api/audit") => Some(list(state, query).await),
        _ => None,
    }
}

async fn list(state: &AppState, query: &Query) -> ApiResult<Output> {
    let since = query.get("since");
    let project = query.get("project");
    let actor = query.get("actor");
    let limit = query
        .get("limit")
        .and_then(|value| value.parse::<usize>().ok());
    let entries = audit::read_audit_log(&state.config.home, since, project, actor, limit).await;
    Ok(ok(json!({ "entries": entries })))
}
