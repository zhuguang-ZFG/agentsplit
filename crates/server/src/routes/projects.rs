use super::{Output, Query, created, integer, ok, text};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_projects::{files, scripts, search};
use axum::http::Method;
use serde_json::{Value, json};

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    route: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if !matches!(route, |"/api/fs/list"| "/api/projects"
        | "/api/projects/sessions"
        | "/api/projects/sessions/external-resume"
        | "/api/project/tree"
        | "/api/project/file"
        | "/api/project/search"
        | "/api/project/scripts"
        | "/api/project/run-script"
        | "/api/project/ports")
    {
        return None;
    }
    Some(run(state, method, route, query, body).await)
}
async fn run(
    state: &AppState,
    method: &Method,
    route: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Output> {
    let write = matches!(method.as_str(), "POST" | "PUT");
    if (method != Method::GET && !write)
        || (write && !["/api/project/file", "/api/project/run-script"].contains(&route))
        || (method == Method::GET && route == "/api/project/run-script")
    {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let raw = if write {
        text(body, "path")?.unwrap_or("")
    } else {
        query.get("path").map(String::as_str).unwrap_or("")
    };
    if route == "/api/projects/sessions/external-resume" {
        return crate::external_resume::handle(state, query).await.map(ok);
    }
    let root = agentsplit_projects::resolve_directory(raw, &state.config.cwd)?;
    if route == "/api/projects/sessions" {
        return crate::sessions::discover_route(state, &root).await.map(ok);
    }
    if route == "/api/project/ports" {
        return crate::ports::list_route(state, query, &root).await.map(ok);
    }
    if route == "/api/project/run-script" {
        let name = text(body, "name")?.unwrap_or("").to_string();
        let cwd = root.clone();
        let resolved = tokio::task::spawn_blocking(move || scripts::resolve(&cwd, &name)).await??;
        let mut options = agentsplit_terminal::SpawnOptions::shell(root);
        options.project_path = Some(
            text(body, "projectPath")?
                .map(str::to_string)
                .unwrap_or_else(|| agentsplit_projects::display_path(&options.cwd)),
        );
        options.title = format!(
            "脚本: {}",
            resolved["script"]["name"].as_str().unwrap_or("")
        )
        .chars()
        .take(80)
        .collect();
        options.cols = integer(body, "cols", 100)?;
        options.rows = integer(body, "rows", 30)?;
        options.initial_command = resolved["command"].as_str().map(str::to_string);
        let backend = state.clone();
        let pane = tokio::task::spawn_blocking(move || {
            crate::shell::configure(&backend, &mut options)?;
            backend.start_pane(options, |options| backend.panes.spawn(options))
        })
        .await??;
        return Ok(created(
            json!({"pane":pane,"packageManager":resolved["packageManager"],"runner":resolved["script"]["runner"],"script":resolved["script"]}),
        ));
    }
    let diagnostics_route = route.to_string();
    let diagnostics_root = root.clone();
    let diagnostics_file = if route == "/api/project/file" && write {
        text(body, "file")?.map(str::to_string)
    } else {
        None
    };
    let auto_check = body["autoCheck"] == true;
    let query = query.clone();
    let body = body.clone();
    let route = route.to_string();
    let default = state.config.cwd.clone();
    let mut response = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let get = |name: &str| query.get(name).map(String::as_str).unwrap_or("");
        let number = |name: &str, default| {
            query
                .get(name)
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(default)
        };
        let flag = |name: &str| matches!(get(name), "1" | "true");
        Ok(match route.as_str() {
            "/api/fs/list" => agentsplit_projects::list_directories(
                &agentsplit_projects::display_path(&root),
                &default,
            )?,
            "/api/projects" => agentsplit_projects::discover_projects(&default)?,
            "/api/project/tree" => files::tree(&root, get("dir"), number("limit", 200))?,
            "/api/project/file" if write => files::write(
                &root,
                text(&body, "file")?.unwrap_or(""),
                text(&body, "content")?.unwrap_or(""),
                text(&body, "expectedHash")?.unwrap_or(""),
                body["force"] == true,
            )?,
            "/api/project/file" => {
                files::read(&root, get("file"), number("maxBytes", 2 * 1024 * 1024))?
            }
            "/api/project/scripts" => scripts::read(&root)?,
            "/api/project/search" => search::search(
                &root,
                get("q"),
                &search::Options {
                    case_sensitive: flag("case"),
                    regex: flag("regex"),
                    include: get("include").into(),
                    exclude: get("exclude").into(),
                    file_type: get("type").into(),
                    offset: number("offset", 0),
                    limit: number("limit", 100),
                },
            )?,
            _ => return Err(ApiError::not_found()),
        })
    })
    .await??;
    if diagnostics_route == "/api/project/file"
        && write
        && auto_check
        && let Some(file) = diagnostics_file
    {
        let diagnostics =
            crate::diagnostics::after_write(&diagnostics_root, vec![file], Some(12_000.0)).await;
        if let Some(object) = response.as_object_mut() {
            object.insert("diagnostics".into(), diagnostics);
        }
    }
    Ok(ok(response))
}
