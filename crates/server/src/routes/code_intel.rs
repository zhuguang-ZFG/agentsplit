//! Code intelligence and failure diagnosis routes.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState, process};
use agentsplit_projects::{
    code_index::{CodeIndex, load as load_index},
    resolve_directory, test_impact,
};
use axum::http::Method;
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

const ROUTES: &[&str] = &[
    "/api/code-index/summary",
    "/api/code-index/outline",
    "/api/code-index/symbols",
    "/api/code-index/references",
    "/api/code-index/impact",
    "/api/code-index/search",
    "/api/test-impact",
    "/api/diagnose-failure",
];

fn query_value<'a>(query: &'a Query, key: &str) -> &'a str {
    query.get(key).map(String::as_str).unwrap_or("")
}
fn js_number(raw: &str) -> Option<f64> {
    let text = raw.trim();
    if text.is_empty() {
        return Some(0.0);
    }
    text.parse::<f64>().ok().filter(|value| value.is_finite())
}
fn clamp_query(raw: Option<&str>, default: usize, cap: usize) -> usize {
    let value = raw.and_then(js_number);
    let selected = match value {
        Some(value) if value != 0.0 => value,
        _ => default as f64,
    };
    selected.trunc().clamp(1.0, cap as f64) as usize
}
fn clamp_depth(raw: Option<&str>) -> usize {
    let value = raw
        .filter(|value| !value.is_empty())
        .and_then(js_number)
        .unwrap_or(2.0);
    value.trunc().clamp(0.0, 5.0) as usize
}
fn body_number(value: Option<&Value>) -> Option<f64> {
    match value {
        None | Some(Value::Null) => Some(0.0),
        Some(Value::Bool(value)) => Some(if *value { 1.0 } else { 0.0 }),
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) => js_number(text),
        Some(_) => None,
    }
}
fn clamp_body(value: Option<&Value>, default: usize, cap: usize) -> usize {
    let value = body_number(value).filter(|value| value.is_finite());
    let selected = match value {
        Some(value) if value != 0.0 => value,
        _ => default as f64,
    };
    selected.trunc().clamp(1.0, cap as f64) as usize
}
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(false) => String::new(),
        Value::Number(number) if number.as_f64() == Some(0.0) => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(true) => "true".into(),
        Value::Number(number) => number.to_string(),
        other => other.to_string(),
    }
}
fn string_list(value: Option<&Value>) -> Option<Vec<String>> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().map(js_string).collect())
}

async fn resolve_root(state: &AppState, raw: &str) -> ApiResult<PathBuf> {
    let base = state.config.cwd.clone();
    let raw = raw.to_string();
    let root = tokio::task::spawn_blocking(move || resolve_directory(&raw, &base)).await??;
    Ok(root)
}

async fn index_task<T, F>(root: PathBuf, task: F) -> ApiResult<T>
where
    T: Send + 'static,
    F: FnOnce(&CodeIndex) -> agentsplit_projects::Result<T> + Send + 'static,
{
    let result = tokio::task::spawn_blocking(move || -> agentsplit_projects::Result<T> {
        let index = load_index(&root)?;
        task(&index)
    })
    .await??;
    Ok(result)
}

async fn git_names(root: &Path, args: &[&str]) -> Option<String> {
    let program = std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into());
    let args: Vec<String> = args.iter().map(|value| (*value).into()).collect();
    let result = process::capture(&program, &args, root, None, 10)
        .await
        .ok()?;
    (result.code == 0).then_some(result.stdout)
}

async fn detect_changed_files(root: &Path) -> Vec<String> {
    let mut outputs = Vec::new();
    if let Some(output) = git_names(root, &["diff", "--name-only", "HEAD", "-z"]).await {
        outputs.push(output);
    } else {
        let Some(staged) = git_names(root, &["diff", "--name-only", "-z"]).await else {
            return Vec::new();
        };
        let Some(cached) = git_names(root, &["diff", "--cached", "--name-only", "-z"]).await else {
            return Vec::new();
        };
        outputs.push(staged);
        outputs.push(cached);
    }
    let Some(untracked) =
        git_names(root, &["ls-files", "--others", "--exclude-standard", "-z"]).await
    else {
        return Vec::new();
    };
    outputs.push(untracked);
    let mut changed = Vec::new();
    let mut seen = HashSet::new();
    for part in outputs.iter().flat_map(|output| output.split('\0')) {
        for file in test_impact::normalize_files(&[part.to_string()]) {
            if seen.insert(file.clone()) {
                changed.push(file);
            }
        }
    }
    changed.truncate(500);
    changed
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if !ROUTES.contains(&path) {
        return None;
    }
    let expected = if matches!(
        path,
        "/api/code-index/summary"
            | "/api/code-index/outline"
            | "/api/code-index/symbols"
            | "/api/code-index/references"
            | "/api/code-index/impact"
            | "/api/code-index/search"
    ) {
        Method::GET
    } else {
        Method::POST
    };
    if method != expected {
        return Some(Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "不支持的请求方法",
        )));
    }
    let result = match path {
        "/api/code-index/summary" => summary(state, query_value(query, "path")).await,
        "/api/code-index/outline" => {
            let file = query_value(query, "file").to_string();
            index_rooted(state, query_value(query, "path"), move |index| {
                index.outline(&file)
            })
            .await
        }
        "/api/code-index/symbols" => {
            let query_term = {
                let first = query_value(query, "query");
                if first.is_empty() {
                    query_value(query, "q")
                } else {
                    first
                }
            }
            .to_string();
            let kind = query_value(query, "kind").to_string();
            let limit = clamp_query(query.get("limit").map(String::as_str), 40, 200);
            index_rooted(state, query_value(query, "path"), move |index| {
                index.symbols(&query_term, &kind, limit)
            })
            .await
        }
        "/api/code-index/references" => {
            let symbol = query_value(query, "symbol").to_string();
            let limit = clamp_query(query.get("limit").map(String::as_str), 80, 500);
            index_rooted(state, query_value(query, "path"), move |index| {
                index.references(&symbol, limit)
            })
            .await
        }
        "/api/code-index/impact" => {
            let file = query_value(query, "file").to_string();
            let symbol = query_value(query, "symbol").to_string();
            let depth = clamp_depth(query.get("depth").map(String::as_str));
            index_rooted(state, query_value(query, "path"), move |index| {
                index.impact(&file, &symbol, depth)
            })
            .await
        }
        "/api/code-index/search" => {
            let term = {
                let first = query_value(query, "q");
                if first.is_empty() {
                    query_value(query, "query")
                } else {
                    first
                }
            }
            .to_string();
            let limit = clamp_query(query.get("limit").map(String::as_str), 20, 100);
            index_rooted(state, query_value(query, "path"), move |index| {
                index.search(&term, limit)
            })
            .await
        }
        "/api/test-impact" => test_impact(state, body).await,
        "/api/diagnose-failure" => diagnose_failure(state, body).await,
        _ => return None,
    };
    Some(result.map(ok))
}

async fn summary(state: &AppState, raw: &str) -> ApiResult<Value> {
    let root = resolve_root(state, raw).await?;
    index_task(root, |index| Ok(index.summary())).await
}

async fn index_rooted<F>(state: &AppState, raw: &str, task: F) -> ApiResult<Value>
where
    F: FnOnce(&CodeIndex) -> agentsplit_projects::Result<Value> + Send + 'static,
{
    let root = resolve_root(state, raw).await?;
    index_task(root, task).await
}

async fn test_impact(state: &AppState, body: &Value) -> ApiResult<Value> {
    let raw = body.get("path").and_then(Value::as_str).unwrap_or("");
    let root = resolve_root(state, raw).await?;
    let mut files = string_list(body.get("changedFiles"))
        .or_else(|| string_list(body.get("files")))
        .unwrap_or_default();
    if files.is_empty() {
        files = detect_changed_files(&root).await;
    }
    let max_tests = clamp_body(body.get("maxTests"), 25, 100);
    let root_for_task = root;
    index_task(root_for_task, move |index| {
        Ok(test_impact::related_tests(index, &files, max_tests))
    })
    .await
}

async fn diagnose_failure(state: &AppState, body: &Value) -> ApiResult<Value> {
    let raw = body.get("path").and_then(Value::as_str).unwrap_or("");
    let root = resolve_root(state, raw).await?;
    let output = body
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let (changed, fallback) =
        if let Some(items) = body.get("changedFiles").and_then(Value::as_array) {
            let list: Vec<String> = items.iter().map(js_string).collect();
            let fallback = if test_impact::normalize_files(&list).is_empty() {
                detect_changed_files(&root).await
            } else {
                Vec::new()
            };
            (list, fallback)
        } else {
            (detect_changed_files(&root).await, Vec::new())
        };
    let max_attempts = clamp_body(body.get("maxAttempts"), 3, 5);
    index_task(root, move |index| {
        Ok(test_impact::diagnose(
            index,
            &output,
            &changed,
            &fallback,
            max_attempts,
        ))
    })
    .await
}
