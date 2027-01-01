//! GitHub CLI operations. Arguments and JSON payloads never pass through a shell.
use crate::{
    ApiError, ApiResult, AppState, process,
    routes::{Output, Query, created, text},
};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

static NOTIFICATION_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^https://api\.github\.com/repos/([^/]+)/([^/]+)/(issues|pulls|commits|discussions|releases)/([^/?#]+)$",
    )
    .unwrap()
});
fn gh_program() -> String {
    std::env::var("AGENTSPLIT_GH").unwrap_or_else(|_| "gh".into())
}
fn read_gh_program(override_program: Option<&str>) -> String {
    override_program
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(gh_program)
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn clamp_limit(raw: Option<&str>, default: usize, cap: usize) -> usize {
    let value = raw
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite());
    match value {
        Some(value) if value != 0.0 => value.trunc().clamp(1.0, cap as f64) as usize,
        _ => default,
    }
}
fn failure_detail(stderr: &str, stdout: &str) -> String {
    let text = if !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let tail: Vec<&str> = lines.iter().rev().take(4).rev().copied().collect();
    let detail = if tail.is_empty() {
        "未知错误".to_string()
    } else {
        tail.join(" | ")
    };
    detail.chars().take(600).collect()
}
fn rate_limited(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("abuse detection")
}
async fn rate_limit_reset(root: &Path, program: &str) -> Value {
    let Ok(result) = process::capture(
        program,
        &["api".into(), "rate_limit".into()],
        root,
        None,
        10,
    )
    .await
    else {
        return Value::Null;
    };
    if result.code != 0 {
        return Value::Null;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&result.stdout) else {
        return Value::Null;
    };
    for resource in [
        &parsed["resources"]["graphql"],
        &parsed["resources"]["core"],
        &parsed["rate"],
    ] {
        if let Some(reset) = resource
            .get("reset")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
        {
            let millis = if reset < 1e12 { reset * 1000.0 } else { reset };
            return json!(millis as i64);
        }
    }
    Value::Null
}
async fn github_failure(
    root: &Path,
    program: &str,
    stderr: &str,
    stdout: &str,
    fallback: &str,
) -> (String, bool, Value) {
    let detail = failure_detail(stderr, stdout);
    let detail = if detail == "未知错误" && !fallback.is_empty() {
        fallback.chars().take(600).collect()
    } else {
        detail
    };
    let combined = format!("{stderr}\n{stdout}\n{fallback}");
    let limited = rate_limited(&combined);
    let reset = if limited {
        rate_limit_reset(root, program).await
    } else {
        Value::Null
    };
    (detail, limited, reset)
}
fn github_failure_text(detail: &str, limited: bool, reset: &Value) -> String {
    if !limited {
        return detail.to_string();
    }
    let hint = reset.as_f64().map(|reset| {
        let remaining = ((reset - now_ms() as f64) / 1000.0).ceil().max(0.0) as i64;
        format!("，约 {remaining} 秒后重置")
    });
    format!(
        "GitHub API 已触发限流，请稍后重试{}（{detail}）",
        hint.unwrap_or_default()
    )
}
fn string_or(value: Option<&Value>, default: &str) -> String {
    value
        .filter(|value| crate::task_execution::js_truthy(value))
        .and_then(|value| crate::task_execution::js_string(Some(value)))
        .unwrap_or_else(|| default.into())
}
fn nullable_string(value: Option<&Value>) -> Value {
    value
        .filter(|value| crate::task_execution::js_truthy(value))
        .and_then(|value| crate::task_execution::js_string(Some(value)))
        .map(Value::String)
        .unwrap_or(Value::Null)
}
fn finite_number(value: Option<&Value>) -> Option<f64> {
    let parsed = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        Value::Bool(value) => f64::from(u8::from(*value)),
        Value::Null => 0.0,
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}
fn json_number(value: f64) -> Value {
    if value.fract() == 0.0 && value >= i64::MIN as f64 && value <= i64::MAX as f64 {
        json!(value as i64)
    } else {
        json!(value)
    }
}
fn valid_repo_name(full_name: &str) -> bool {
    let mut parts = full_name.split('/');
    let owner = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    !owner.is_empty()
        && !name.is_empty()
        && parts.next().is_none()
        && !owner.chars().any(char::is_whitespace)
        && !name.chars().any(char::is_whitespace)
}
fn normalize_repo_item(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let full_name = string_or(object.get("nameWithOwner"), "")
        .trim()
        .to_string();
    if !valid_repo_name(&full_name) {
        return None;
    }
    let (owner, name) = full_name.split_once('/')?;
    let language = object
        .get("primaryLanguage")
        .and_then(|value| value.get("name"))
        .filter(|value| crate::task_execution::js_truthy(value))
        .and_then(|value| crate::task_execution::js_string(Some(value)))
        .map(Value::String)
        .unwrap_or(Value::Null);
    let updated_at = object
        .get("updatedAt")
        .and_then(Value::as_str)
        .map(|value| Value::String(value.to_string()))
        .unwrap_or(Value::Null);
    let url = object
        .get("url")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("https://github.com/{full_name}"));
    Some(json!({
        "fullName": full_name,
        "owner": owner,
        "name": name,
        "description": object.get("description").and_then(Value::as_str).unwrap_or(""),
        "private": object.get("isPrivate").is_some_and(crate::task_execution::js_truthy),
        "language": language,
        "updatedAt": updated_at,
        "url": url,
    }))
}
fn normalize_search_repo_item(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let full_name = string_or(object.get("fullName"), "").trim().to_string();
    if !valid_repo_name(&full_name) {
        return None;
    }
    let (fallback_owner, fallback_name) = full_name.split_once('/')?;
    let language = object
        .get("language")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            object
                .get("primaryLanguage")
                .and_then(|value| value.get("name"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
        .map(|value| Value::String(value.to_string()))
        .unwrap_or(Value::Null);
    let owner = object
        .get("owner")
        .and_then(|value| value.get("login"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback_owner);
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback_name);
    let updated_at = object
        .get("updatedAt")
        .and_then(Value::as_str)
        .map(|value| Value::String(value.to_string()))
        .unwrap_or(Value::Null);
    let url = object
        .get("url")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("https://github.com/{full_name}"));
    let stars = finite_number(object.get("stargazersCount")).unwrap_or(0.0);
    Some(json!({
        "fullName": full_name,
        "owner": owner,
        "name": name,
        "description": object.get("description").and_then(Value::as_str).unwrap_or(""),
        "private": object.get("isPrivate").is_some_and(crate::task_execution::js_truthy),
        "language": language,
        "stars": json_number(stars),
        "updatedAt": updated_at,
        "url": url,
    }))
}
fn notification_html_url(subject: &Value, repository: &Value) -> String {
    let api_url = subject.get("url").and_then(Value::as_str).unwrap_or("");
    let full_name = repository
        .get("full_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let repository_url = repository
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if full_name.is_empty() {
                "https://github.com/notifications".into()
            } else {
                format!("https://github.com/{full_name}")
            }
        });
    let Some(captures) = NOTIFICATION_URL.captures(api_url) else {
        return repository_url;
    };
    let owner = captures.get(1).map(|value| value.as_str()).unwrap_or("");
    let name = captures.get(2).map(|value| value.as_str()).unwrap_or("");
    let kind = captures.get(3).map(|value| value.as_str()).unwrap_or("");
    let id = captures.get(4).map(|value| value.as_str()).unwrap_or("");
    if kind == "releases" {
        return format!("https://github.com/{owner}/{name}/releases");
    }
    let segment = match kind {
        "issues" => "issues",
        "pulls" => "pull",
        "commits" => "commit",
        "discussions" => "discussions",
        other => other,
    };
    format!("https://github.com/{owner}/{name}/{segment}/{id}")
}
fn normalize_notification(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let id = string_or(object.get("id"), "");
    if id.is_empty() {
        return None;
    }
    let subject = object
        .get("subject")
        .filter(|value| value.is_object())
        .unwrap_or(&Value::Null);
    let repository = object
        .get("repository")
        .filter(|value| value.is_object())
        .unwrap_or(&Value::Null);
    let updated_at = if object
        .get("updated_at")
        .is_some_and(crate::task_execution::js_truthy)
    {
        nullable_string(object.get("updated_at"))
    } else {
        nullable_string(object.get("last_read_at"))
    };
    let repository_name = repository
        .get("full_name")
        .filter(|value| crate::task_execution::js_truthy(value))
        .or_else(|| {
            repository
                .get("name")
                .filter(|value| crate::task_execution::js_truthy(value))
        });
    let repository_text = string_or(repository_name, "");
    let repository_url_default = if repository_text.is_empty() {
        String::new()
    } else {
        format!("https://github.com/{repository_text}")
    };
    Some(json!({
        "id": id,
        "unread": object.get("unread").is_some_and(crate::task_execution::js_truthy),
        "reason": string_or(object.get("reason"), ""),
        "updatedAt": updated_at,
        "title": string_or(subject.get("title"), "(无标题)"),
        "type": string_or(subject.get("type"), ""),
        "repository": repository_text,
        "repositoryUrl": string_or(repository.get("html_url"), &repository_url_default),
        "url": notification_html_url(subject, repository),
    }))
}
struct GhAuth {
    available: bool,
    authenticated: bool,
    reason: String,
}
async fn gh_auth(root: &Path, program: &str) -> GhAuth {
    match process::capture(
        program,
        &["auth".into(), "status".into()],
        root,
        None,
        10,
    )
    .await
    {
        Ok(result) if result.code == 0 => GhAuth {
            available: true,
            authenticated: true,
            reason: String::new(),
        },
        Ok(_) => GhAuth {
            available: true,
            authenticated: false,
            reason: "GitHub CLI 未登录。运行 gh auth login 后可列出并克隆私有仓库；公开仓库仍可直接输入地址通过 git clone 打开。".into(),
        },
        Err(error) if error.body.code.as_deref() == Some("COMMAND_UNAVAILABLE") => GhAuth {
            available: false,
            authenticated: false,
            reason: "未检测到 GitHub CLI（gh）。可安装并运行 gh auth login 后列出/克隆私有仓库，或直接输入任意公开仓库地址通过 git clone 打开。".into(),
        },
        Err(_) => GhAuth {
            available: true,
            authenticated: false,
            reason: "GitHub CLI 未登录。运行 gh auth login 后可列出并克隆私有仓库；公开仓库仍可直接输入地址通过 git clone 打开。".into(),
        },
    }
}
struct ProjectGithubContext {
    git_root: std::path::PathBuf,
    repo: Value,
}

async fn project_github_context(
    state: &AppState,
    raw_path: Option<&str>,
) -> ApiResult<ProjectGithubContext> {
    let raw = raw_path.map(str::trim).filter(|value| !value.is_empty());
    let target = match raw {
        Some(raw) => {
            let path = Path::new(raw);
            if path.is_absolute() {
                std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
            } else {
                std::path::absolute(state.config.cwd.join(path))
                    .unwrap_or_else(|_| state.config.cwd.join(path))
            }
        }
        None => state.config.cwd.clone(),
    };
    let metadata = std::fs::metadata(&target).map_err(|_| {
        invalid(
            "INVALID_DIR",
            &format!("目录不存在：{}", target.to_string_lossy()),
        )
    })?;
    if !metadata.is_dir() {
        return Err(invalid(
            "INVALID_DIR",
            &format!("不是目录：{}", target.to_string_lossy()),
        ));
    }
    let git_root = crate::git::root(&target).await?;
    let git = std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into());
    let remote = process::capture(
        &git,
        &["remote".into(), "get-url".into(), "origin".into()],
        &git_root,
        None,
        10,
    )
    .await;
    let remote = match remote {
        Ok(result) if result.code == 0 => result.stdout.trim().to_string(),
        _ => String::new(),
    };
    if remote.is_empty() {
        return Err(invalid("NO_ORIGIN", "当前工程没有 origin 远程仓库"));
    }
    let repo_value =
        repo(&remote).map_err(|_| invalid("NOT_GITHUB", "origin 不是 github.com 仓库"))?;
    Ok(ProjectGithubContext {
        git_root,
        repo: repo_value,
    })
}

fn parse_detail_number(raw: Option<&String>, code: &str, message: &str) -> ApiResult<String> {
    let raw = raw.map(|value| value.trim()).unwrap_or("");
    let parsed = raw
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && value.fract() == 0.0 && *value > 0.0 && *value <= 1e9);
    match parsed {
        Some(value) => Ok(format!("{}", value as u64)),
        None => Err(invalid(code, message)),
    }
}

fn pick_names(value: Option<&Value>, limit: usize) -> Vec<String> {
    let mut names = Vec::new();
    for item in value.and_then(Value::as_array).into_iter().flatten() {
        let name = match item {
            Value::String(text) => Some(text.clone()),
            Value::Object(object) => object
                .get("login")
                .and_then(Value::as_str)
                .or_else(|| object.get("name").and_then(Value::as_str))
                .map(str::to_string),
            _ => None,
        };
        if let Some(name) = name.filter(|name| !name.is_empty()) {
            names.push(name);
            if names.len() >= limit {
                break;
            }
        }
    }
    names
}

fn normalize_comment(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let author = object
        .get("author")
        .and_then(|author| author.get("login"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let body = string_or(object.get("body"), "");
    let body: String = body.chars().take(4000).collect();
    let created_at = object
        .get("createdAt")
        .filter(|value| crate::task_execution::js_truthy(value))
        .or_else(|| {
            object
                .get("submittedAt")
                .filter(|value| crate::task_execution::js_truthy(value))
        })
        .cloned()
        .unwrap_or(Value::Null);
    let url = nullable_string(object.get("url"));
    let state = nullable_string(object.get("state"));
    Some(json!({
        "author": author,
        "body": body,
        "createdAt": created_at,
        "url": url,
        "state": state,
    }))
}

fn truncate_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

async fn fetch_github_rest_list(
    root: &Path,
    program: &str,
    endpoint: &str,
) -> Result<(Vec<Value>, bool), String> {
    let mut items: Vec<Value> = Vec::new();
    let mut page = 1usize;
    let mut truncated = false;
    loop {
        let separator = if endpoint.contains('?') { '&' } else { '?' };
        let url = format!("{endpoint}{separator}per_page=100&page={page}");
        let args: Vec<String> = vec!["api".into(), url];
        let result = process::capture(program, &args, root, None, 20)
            .await
            .map_err(|error| error.body.error.clone())?;
        if result.code != 0 {
            return Err(failure_detail(&result.stderr, &result.stdout));
        }
        let parsed: Value =
            serde_json::from_str(&result.stdout).map_err(|error| error.to_string())?;
        let page_items = parsed.as_array().cloned().unwrap_or_default();
        let count = page_items.len();
        items.extend(page_items);
        if count < 100 {
            break;
        }
        if page >= 50 {
            truncated = true;
            break;
        }
        page += 1;
    }
    Ok((items, truncated))
}

fn resolve_target_path(state: &AppState, raw_path: Option<&str>) -> std::path::PathBuf {
    let raw = raw_path.map(str::trim).filter(|value| !value.is_empty());
    let base = state.config.cwd.clone();
    let candidate = match raw {
        Some(raw) => {
            let home = dirs::home_dir().unwrap_or_else(|| base.clone());
            if raw == "~" {
                home
            } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
                home.join(rest)
            } else {
                let path = Path::new(raw);
                if path.is_absolute() {
                    path.to_path_buf()
                } else {
                    base.join(path)
                }
            }
        }
        None => base,
    };
    std::path::absolute(&candidate).unwrap_or(candidate)
}

fn sanitize_remote_url(raw: &str) -> String {
    let value = raw.trim();
    if value.is_empty() {
        return String::new();
    }
    if !value.contains("://") {
        if let Some(captures) = SCP_REMOTE_RE.captures(value) {
            let user = captures.get(1).map(|m| m.as_str()).unwrap_or("");
            let host = captures.get(2).map(|m| m.as_str()).unwrap_or("");
            let rest = captures.get(3).map(|m| m.as_str()).unwrap_or("");
            let rest = rest.split(['?', '#']).next().unwrap_or("");
            let prefix = if matches!(user.to_lowercase().as_str(), "git" | "ssh" | "hg") {
                format!("{user}@")
            } else {
                String::new()
            };
            return format!("{prefix}{host}{rest}");
        }
        return value.to_string();
    }
    if let Ok(parsed) = url::Url::parse(value) {
        let host = parsed.host_str().unwrap_or("");
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        let host = match parsed.port() {
            Some(port) => format!("{host}:{port}"),
            None => host,
        };
        return format!("{}://{}{}", parsed.scheme(), host, parsed.path());
    }
    let without_query = value.split(['?', '#']).next().unwrap_or("");
    CREDENTIAL_PREFIX_RE
        .replace(without_query, "$1")
        .to_string()
}

fn parse_git_status(stdout: &str) -> Value {
    let lines: Vec<&str> = stdout.lines().filter(|line| !line.is_empty()).collect();
    if lines.is_empty() || !lines[0].starts_with("## ") {
        let changed = lines.len();
        return json!({
            "name": "",
            "ahead": 0,
            "behind": 0,
            "dirty": changed > 0,
            "changedFiles": changed,
        });
    }
    let header = lines[0][3..].trim();
    let mut name = String::new();
    let mut ahead = 0i64;
    let mut behind = 0i64;
    if let Some(captures) = GIT_TRACKING_RE.captures(header) {
        name = captures
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .to_string();
        let extra = captures.get(3).map(|m| m.as_str()).unwrap_or("");
        if let Some(found) = GIT_AHEAD_RE.captures(extra) {
            ahead = found[1].parse().unwrap_or(0);
        }
        if let Some(found) = GIT_BEHIND_RE.captures(extra) {
            behind = found[1].parse().unwrap_or(0);
        }
    } else if let Some(rest) = header.strip_prefix("No commits yet on ") {
        name = rest.to_string();
    } else if let Some(rest) = header.strip_prefix("Initial commit on ") {
        name = rest.to_string();
    } else if header != "HEAD (no branch)" {
        name = header.to_string();
    }
    let changed = lines.len().saturating_sub(1);
    json!({
        "name": name,
        "ahead": ahead,
        "behind": behind,
        "dirty": changed > 0,
        "changedFiles": changed,
    })
}

fn parse_git_log(stdout: &str) -> Value {
    let raw = stdout.trim_end_matches(['\r', '\n']);
    if raw.trim().is_empty() {
        return Value::Null;
    }
    let parts: Vec<&str> = raw.split('\0').collect();
    if parts.len() < 4 {
        return Value::Null;
    }
    json!({
        "shortHash": parts[0].trim(),
        "subject": parts[1].trim(),
        "author": parts[2].trim(),
        "date": parts[3].trim(),
    })
}

fn normalize_label_names(raw: Option<&Value>, limit: usize) -> Vec<String> {
    raw.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|label| match label {
            Value::String(text) if !text.is_empty() => Some(text.clone()),
            Value::Object(object) => object
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(str::to_string),
            _ => None,
        })
        .take(limit)
        .collect()
}

fn normalize_login_names(raw: Option<&Value>, limit: usize) -> Vec<String> {
    raw.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|person| match person {
            Value::String(text) if !text.is_empty() => Some(text.clone()),
            Value::Object(object) => object
                .get("login")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .or_else(|| {
                    object
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())
                })
                .map(str::to_string),
            _ => None,
        })
        .take(limit)
        .collect()
}

fn non_negative_count(value: Option<&Value>) -> Value {
    match finite_number(value) {
        Some(number) if number >= 0.0 => json!(number.floor() as i64),
        _ => json!(0),
    }
}

fn normalize_pull_request(item: &Value) -> Option<Value> {
    let number = finite_number(item.get("number"))?;
    if number <= 0.0 {
        return None;
    }
    let author = item
        .get("author")
        .and_then(|author| author.get("login"))
        .and_then(Value::as_str)
        .unwrap_or("");
    Some(json!({
        "number": json_number(number),
        "title": string_or(item.get("title"), ""),
        "url": string_or(item.get("url"), ""),
        "draft": item.get("isDraft").is_some_and(crate::task_execution::js_truthy),
        "author": author,
        "headBranch": nullable_string_or_empty(item.get("headRefName")),
        "labels": normalize_label_names(item.get("labels"), 6),
        "reviewDecision": string_or(item.get("reviewDecision"), "").trim().to_lowercase(),
        "additions": non_negative_count(item.get("additions")),
        "deletions": non_negative_count(item.get("deletions")),
        "changedFiles": non_negative_count(item.get("changedFiles")),
        "mergeable": string_or(item.get("mergeable"), "").trim().to_lowercase(),
        "updatedAt": item.get("updatedAt").filter(|v| crate::task_execution::js_truthy(v)).cloned().unwrap_or(Value::Null),
    }))
}

fn nullable_string_or_empty(value: Option<&Value>) -> String {
    value
        .filter(|v| crate::task_execution::js_truthy(v))
        .and_then(|v| crate::task_execution::js_string(Some(v)))
        .unwrap_or_default()
}

fn normalize_issue(item: &Value) -> Option<Value> {
    let number = finite_number(item.get("number"))?;
    if number <= 0.0 {
        return None;
    }
    let author = item
        .get("author")
        .and_then(|author| author.get("login"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let milestone = match item.get("milestone") {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(value) => value
            .get("title")
            .filter(|v| crate::task_execution::js_truthy(v))
            .and_then(|v| crate::task_execution::js_string(Some(v)))
            .unwrap_or_default()
            .trim()
            .to_string(),
        None => String::new(),
    };
    Some(json!({
        "number": json_number(number),
        "title": string_or(item.get("title"), ""),
        "url": string_or(item.get("url"), ""),
        "author": author,
        "labels": normalize_label_names(item.get("labels"), 6),
        "assignees": normalize_login_names(item.get("assignees"), 6),
        "milestone": milestone,
        "updatedAt": item.get("updatedAt").filter(|v| crate::task_execution::js_truthy(v)).cloned().unwrap_or(Value::Null),
    }))
}

fn normalize_workflow_run(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let workflow_source = object
        .get("workflowName")
        .filter(|value| crate::task_execution::js_truthy(value))
        .or_else(|| {
            object
                .get("name")
                .filter(|value| crate::task_execution::js_truthy(value))
        });
    let workflow = workflow_source
        .and_then(|value| crate::task_execution::js_string(Some(value)))
        .unwrap_or_else(|| "Workflow".to_string());
    let id = object
        .get("databaseId")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    let conclusion = object
        .get("conclusion")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    Some(json!({
        "id": id,
        "workflow": workflow,
        "title": string_or(object.get("displayTitle"), ""),
        "status": string_or(object.get("status"), ""),
        "conclusion": conclusion,
        "branch": nullable_string_or_empty(object.get("headBranch")),
        "event": nullable_string_or_empty(object.get("event")),
        "createdAt": object.get("createdAt").filter(|v| crate::task_execution::js_truthy(v)).cloned().unwrap_or(Value::Null),
        "url": nullable_string_or_empty(object.get("url")),
    }))
}

fn normalize_rest_workflow_run(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    normalize_workflow_run(&json!({
        "databaseId": object.get("id").cloned().unwrap_or(Value::Null),
        "workflowName": object.get("name").cloned().unwrap_or(Value::Null),
        "displayTitle": object.get("display_title").cloned().unwrap_or(Value::Null),
        "status": object.get("status").cloned().unwrap_or(Value::Null),
        "conclusion": object.get("conclusion").cloned().unwrap_or(Value::Null),
        "headBranch": object.get("head_branch").cloned().unwrap_or(Value::Null),
        "event": object.get("event").cloned().unwrap_or(Value::Null),
        "createdAt": object.get("created_at").cloned().unwrap_or(Value::Null),
        "url": object.get("html_url").cloned().unwrap_or(Value::Null),
    }))
}

fn normalize_run_status(raw: Option<&str>) -> &'static str {
    match raw {
        Some("success") => "success",
        Some("failure") => "failure",
        Some("in_progress") => "in_progress",
        Some("cancelled") => "cancelled",
        _ => "all",
    }
}

fn normalize_list_kind(raw: Option<&str>) -> ApiResult<&'static str> {
    match raw.filter(|value| !value.is_empty()).unwrap_or("prs") {
        "prs" => Ok("prs"),
        "issues" => Ok("issues"),
        "runs" => Ok("runs"),
        _ => Err(invalid("INVALID_LIST_KIND", "列表类型不合法")),
    }
}

fn clean_list_search(raw: Option<&str>) -> ApiResult<String> {
    let text = raw.unwrap_or("").trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.chars().count() > 200
        || text
            .chars()
            .any(|ch| (ch as u32) <= 0x1f || ch as u32 == 0x7f)
    {
        return Err(invalid("INVALID_SEARCH", "搜索内容不合法"));
    }
    Ok(text.to_string())
}

fn number_or_default(raw: Option<&str>, default: f64) -> f64 {
    raw.and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .filter(|value| *value != 0.0)
        .unwrap_or(default)
}

fn normalize_list_paging(offset_raw: Option<&str>, limit_raw: Option<&str>) -> (usize, usize) {
    let page_limit = number_or_default(limit_raw, 20.0).floor().clamp(1.0, 50.0) as usize;
    let start = number_or_default(offset_raw, 0.0).floor().clamp(0.0, 500.0) as usize;
    (page_limit, start)
}

fn pr_matches_review_filter(pr: &Value, filter: &str) -> bool {
    match filter {
        "all" => true,
        "draft" => pr
            .get("draft")
            .is_some_and(crate::task_execution::js_truthy),
        "conflicting" => pr
            .get("mergeable")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("conflicting"),
        other => pr
            .get("reviewDecision")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case(other),
    }
}

fn issue_matches_quick_filter(issue: &Value, filter: &str) -> bool {
    let has_assignees = issue
        .get("assignees")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    let has_labels = issue
        .get("labels")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    let has_milestone = issue
        .get("milestone")
        .and_then(Value::as_str)
        .is_some_and(|text| !text.trim().is_empty());
    match filter {
        "assigned" => has_assignees,
        "unassigned" => !has_assignees,
        "milestone" => has_milestone,
        "labeled" => has_labels,
        "unlabeled" => !has_labels,
        _ => true,
    }
}

fn run_matches_search(run: &Value, needle_lower: &str) -> bool {
    let haystack = [
        "title",
        "workflow",
        "branch",
        "id",
        "status",
        "conclusion",
        "url",
    ]
    .iter()
    .filter_map(|key| run.get(*key))
    .filter(|value| !value.is_null())
    .filter_map(|value| crate::task_execution::js_string(Some(value)))
    .filter(|text| !text.trim().is_empty())
    .collect::<Vec<_>>()
    .join(" ")
    .to_lowercase();
    haystack.contains(needle_lower)
}

fn capture_failure(error: &ApiError) -> String {
    error.body.error.clone()
}

fn capture_failure_detail(result: &process::Captured) -> String {
    failure_detail(&result.stderr, &result.stdout)
}

async fn fetch_list_json(
    root: &Path,
    program: &str,
    args: &[String],
    label: &str,
) -> ApiResult<Vec<Value>> {
    match process::capture(program, args, root, None, 20).await {
        Ok(result) if result.code == 0 => match serde_json::from_str::<Value>(&result.stdout) {
            Ok(Value::Array(items)) => Ok(items),
            _ => Err(ApiError::new(
                502,
                "GITHUB_LIST_FAILED",
                format!("无法解析{label}"),
            )),
        },
        Ok(result) => Err(ApiError::new(
            502,
            "GITHUB_LIST_FAILED",
            format!("读取{label}失败：{}", capture_failure_detail(&result)),
        )),
        Err(error) => Err(ApiError::new(
            502,
            "GITHUB_LIST_FAILED",
            format!("读取{label}失败：{}", capture_failure(&error)),
        )),
    }
}

const GITHUB_GRAPHQL_MAX_PAGE_SIZE: usize = 100;
const GITHUB_GRAPHQL_PAGES_PER_LIST: usize = 5;
const RUN_PAGE_CURSOR_PREFIX: &str = "runpage:";
const RUN_SEARCH_CURSOR_PREFIX: &str = "runsearch:";
const RUN_OFFSET_CURSOR_PREFIX: &str = "runoffset:";

#[derive(Clone, Debug, PartialEq, Eq)]
enum RunCursor {
    Offset(usize),
    Page(usize),
    Search { page: usize, index: usize },
}

struct GithubListPage {
    items: Vec<Value>,
    has_more: bool,
    next_cursor: Option<String>,
    scanned: usize,
}

struct ActionsRestPage {
    runs: Vec<Value>,
    raw_count: usize,
    total: f64,
}

const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn base64url_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64URL[((triple >> 18) & 63) as usize] as char);
        out.push(B64URL[((triple >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64URL[((triple >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(B64URL[(triple & 63) as usize] as char);
        }
    }
    out
}

pub(crate) fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    let mut values = Vec::with_capacity(text.len());
    for ch in text.bytes() {
        let value = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a' + 26,
            b'0'..=b'9' => ch - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => continue,
            _ => return None,
        };
        values.push(value as u32);
    }
    if values.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(values.len() / 4 * 3 + 2);
    for chunk in values.chunks(4) {
        let mut triple = 0u32;
        for (index, value) in chunk.iter().enumerate() {
            triple |= value << (18 - 6 * index);
        }
        out.push((triple >> 16) as u8);
        if chunk.len() > 2 {
            out.push((triple >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(triple as u8);
        }
    }
    Some(out)
}

fn cursor_number(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let number = if trimmed.is_empty() {
        0.0
    } else {
        trimmed.parse::<f64>().ok()?
    };
    number.is_finite().then_some(number)
}

fn decode_run_cursor(cursor: &str) -> Option<RunCursor> {
    if let Some(rest) = cursor.strip_prefix(RUN_OFFSET_CURSOR_PREFIX) {
        let offset = cursor_number(rest)?.floor();
        return (offset >= 0.0 && offset <= usize::MAX as f64)
            .then_some(RunCursor::Offset(offset as usize));
    }
    if let Some(rest) = cursor.strip_prefix(RUN_PAGE_CURSOR_PREFIX) {
        let page = cursor_number(rest)?.floor();
        return (page > 0.0 && page <= usize::MAX as f64).then_some(RunCursor::Page(page as usize));
    }
    if let Some(rest) = cursor.strip_prefix(RUN_SEARCH_CURSOR_PREFIX) {
        let bytes = base64url_decode(rest)?;
        let value: Value = serde_json::from_slice(&bytes).ok()?;
        let page = finite_number(value.get("page"))?.floor();
        let index = finite_number(value.get("index"))?.floor();
        if page > 0.0 && page <= usize::MAX as f64 && index >= 0.0 && index <= usize::MAX as f64 {
            return Some(RunCursor::Search {
                page: page as usize,
                index: index as usize,
            });
        }
    }
    None
}

fn encode_run_search_cursor(page: usize, index: usize) -> String {
    let payload = json!({"page": page, "index": index}).to_string();
    format!(
        "{RUN_SEARCH_CURSOR_PREFIX}{}",
        base64url_encode(payload.as_bytes())
    )
}

const GITHUB_PR_SEARCH_QUERY: &str = "query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){pageInfo{hasNextPage endCursor} edges{cursor node{... on PullRequest{__typename number title url isDraft author{login} headRefName updatedAt labels(first:20){nodes{name}} reviewDecision additions deletions changedFiles mergeable}}}}}";
const GITHUB_ISSUE_SEARCH_QUERY: &str = "query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){pageInfo{hasNextPage endCursor} edges{cursor node{... on Issue{__typename number title url author{login} labels(first:20){nodes{name}} assignees(first:20){nodes{login}} milestone{title} updatedAt}}}}}";

fn github_pr_connection_query(states: &str) -> String {
    let states_arg = if states.is_empty() {
        String::new()
    } else {
        format!(",states:[{states}]")
    };
    [
        "query($owner:String!,$name:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){pullRequests(first:$first,after:$after",
        &states_arg,
        ",orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} edges{cursor node{__typename number title url isDraft author{login} headRefName updatedAt labels(first:20){nodes{name}} reviewDecision additions deletions changedFiles mergeable}}}}}",
    ]
    .concat()
}

fn github_issue_connection_query(states: &str) -> String {
    let states_arg = if states.is_empty() {
        String::new()
    } else {
        format!(",states:[{states}]")
    };
    [
        "query($owner:String!,$name:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){issues(first:$first,after:$after",
        &states_arg,
        ",orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} edges{cursor node{__typename number title url author{login} labels(first:20){nodes{name}} assignees(first:20){nodes{login}} milestone{title} updatedAt}}}}}",
    ]
    .concat()
}

async fn run_github_graphql(
    root: &Path,
    program: &str,
    query: &str,
    variables: &[(&str, Value)],
) -> Result<Value, String> {
    let mut args: Vec<String> = vec![
        "api".into(),
        "graphql".into(),
        "-f".into(),
        format!("query={query}"),
    ];
    for (key, value) in variables {
        match value {
            Value::Null => continue,
            Value::String(text) if text.is_empty() => continue,
            Value::Number(_) | Value::Bool(_) => {
                args.push("-F".into());
                args.push(format!("{key}={value}"));
            }
            Value::String(text) => {
                args.push("-f".into());
                args.push(format!("{key}={text}"));
            }
            _ => continue,
        }
    }
    let captured = process::capture(program, &args, root, None, 20)
        .await
        .map_err(|error| error.body.error.clone())?;
    if captured.code != 0 {
        return Err(failure_detail(&captured.stderr, &captured.stdout));
    }
    let parsed: Value =
        serde_json::from_str(&captured.stdout).map_err(|_| "无法解析 GraphQL 响应".to_string())?;
    if let Some(errors) = parsed
        .get("errors")
        .and_then(Value::as_array)
        .filter(|errors| !errors.is_empty())
    {
        let message = errors
            .iter()
            .filter_map(|error| error.get("message").and_then(Value::as_str))
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .collect::<Vec<_>>()
            .join("；");
        return Err(if message.is_empty() {
            "GraphQL 请求失败".to_string()
        } else {
            message
        });
    }
    parsed
        .get("data")
        .filter(|data| !data.is_null())
        .cloned()
        .ok_or_else(|| "GraphQL 响应缺少 data".to_string())
}

#[allow(clippy::too_many_arguments)]
async fn fetch_github_graphql_connection(
    kind: &str,
    root: &Path,
    program: &str,
    full_name: &str,
    cursor: Option<&str>,
    first: usize,
    state: &str,
    search: &str,
) -> Result<Value, String> {
    let (owner, name) = full_name
        .split_once('/')
        .filter(|(owner, name)| !owner.is_empty() && !name.is_empty())
        .ok_or_else(|| "仓库名不合法".to_string())?;
    let after_value = cursor.map(|cursor| json!(cursor));
    let data = if !search.is_empty() {
        let mut q = format!(
            "repo:{full_name} is:{}",
            if kind == "prs" { "pr" } else { "issue" }
        );
        match state {
            "closed" => q.push_str(" is:closed"),
            "all" => {}
            _ => q.push_str(" is:open"),
        }
        q.push(' ');
        q.push_str(search);
        let query = if kind == "prs" {
            GITHUB_PR_SEARCH_QUERY
        } else {
            GITHUB_ISSUE_SEARCH_QUERY
        };
        run_github_graphql(
            root,
            program,
            query,
            &[
                ("q", json!(q)),
                ("first", json!(first)),
                ("after", after_value.unwrap_or(Value::Null)),
            ],
        )
        .await?
    } else if kind == "prs" {
        let states = match state {
            "closed" => "CLOSED,MERGED",
            "all" => "",
            _ => "OPEN",
        };
        run_github_graphql(
            root,
            program,
            &github_pr_connection_query(states),
            &[
                ("owner", json!(owner)),
                ("name", json!(name)),
                ("first", json!(first)),
                ("after", after_value.unwrap_or(Value::Null)),
            ],
        )
        .await?
    } else {
        let states = match state {
            "closed" => "CLOSED",
            "all" => "",
            _ => "OPEN",
        };
        run_github_graphql(
            root,
            program,
            &github_issue_connection_query(states),
            &[
                ("owner", json!(owner)),
                ("name", json!(name)),
                ("first", json!(first)),
                ("after", after_value.unwrap_or(Value::Null)),
            ],
        )
        .await?
    };
    let connection = if !search.is_empty() {
        data.get("search").cloned().unwrap_or(Value::Null)
    } else if kind == "prs" {
        data.get("repository")
            .and_then(|repository| repository.get("pullRequests"))
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        data.get("repository")
            .and_then(|repository| repository.get("issues"))
            .cloned()
            .unwrap_or(Value::Null)
    };
    if connection.get("edges").and_then(Value::as_array).is_none() {
        let message = if !search.is_empty() {
            "无效的 GraphQL 搜索响应"
        } else if kind == "prs" {
            "无效的 GraphQL PR 响应"
        } else {
            "无效的 GraphQL Issue 响应"
        };
        return Err(message.to_string());
    }
    Ok(connection)
}

fn normalize_graphql_node(kind: &str, node: &Value) -> Option<Value> {
    let expected = if kind == "prs" {
        "PullRequest"
    } else {
        "Issue"
    };
    if node.get("__typename").and_then(Value::as_str) != Some(expected) {
        return None;
    }
    let mut prepared = node.clone();
    let labels = normalize_graphql_names(node.get("labels"), "name");
    prepared["labels"] = json!(labels);
    if kind == "issues" {
        prepared["assignees"] = json!(normalize_graphql_names(node.get("assignees"), "login"));
        normalize_issue(&prepared)
    } else {
        normalize_pull_request(&prepared)
    }
}

fn normalize_graphql_names(connection: Option<&Value>, field: &str) -> Vec<String> {
    connection
        .and_then(|value| value.get("nodes"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|node| node.get(field).and_then(Value::as_str))
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect()
}

fn graphql_has_next_page(page_info: &Value) -> bool {
    page_info
        .get("hasNextPage")
        .is_some_and(crate::task_execution::js_truthy)
}

fn graphql_cursor_text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|cursor| !cursor.is_empty())
        .map(str::to_string)
}

#[allow(clippy::too_many_arguments)]
async fn list_github_graphql_items(
    kind: &str,
    root: &Path,
    program: &str,
    full_name: &str,
    page_limit: usize,
    start: usize,
    cursor: &str,
    state: &str,
    search: &str,
    filter: &str,
) -> Result<GithubListPage, String> {
    let filter_active = filter != "all";
    let request_size = if filter_active {
        GITHUB_GRAPHQL_MAX_PAGE_SIZE
    } else {
        page_limit
    };
    if cursor.starts_with(RUN_PAGE_CURSOR_PREFIX)
        || cursor.starts_with(RUN_SEARCH_CURSOR_PREFIX)
        || cursor.starts_with(RUN_OFFSET_CURSOR_PREFIX)
    {
        return Err("Actions 游标不能用于 PR / Issue 列表".to_string());
    }
    let mut after: Option<String> = if cursor.is_empty() {
        None
    } else {
        Some(cursor.to_string())
    };
    let mut skip = if after.is_some() { 0 } else { start };
    let mut first = request_size;
    if after.is_none() && skip > 0 {
        if filter_active {
            first = GITHUB_GRAPHQL_MAX_PAGE_SIZE;
        } else {
            if skip + page_limit > GITHUB_GRAPHQL_MAX_PAGE_SIZE {
                return Err("offset 超出游标引导范围".to_string());
            }
            first = skip + page_limit;
        }
    }
    let mut items: Vec<Value> = Vec::new();
    let mut scanned = 0usize;
    let mut pages = 0usize;
    while pages < GITHUB_GRAPHQL_PAGES_PER_LIST {
        let connection = fetch_github_graphql_connection(
            kind,
            root,
            program,
            full_name,
            after.as_deref(),
            first,
            state,
            search,
        )
        .await?;
        let edges = connection
            .get("edges")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let page_info = connection.get("pageInfo").cloned().unwrap_or(Value::Null);
        scanned += edges.len();
        for (index, edge) in edges.iter().enumerate() {
            if skip > 0 {
                skip -= 1;
                continue;
            }
            let item = normalize_graphql_node(kind, edge.get("node").unwrap_or(&Value::Null));
            let Some(item) = item else {
                continue;
            };
            if kind == "prs" && !pr_matches_review_filter(&item, filter) {
                continue;
            }
            if kind == "issues" && !issue_matches_quick_filter(&item, filter) {
                continue;
            }
            items.push(item);
            if items.len() >= page_limit {
                let remaining = index + 1 < edges.len() || graphql_has_next_page(&page_info);
                let next_cursor = if remaining {
                    graphql_cursor_text(edge.get("cursor"))
                        .or_else(|| graphql_cursor_text(page_info.get("endCursor")))
                } else {
                    None
                };
                if remaining && next_cursor.is_none() {
                    return Err("GraphQL 响应缺少游标".to_string());
                }
                return Ok(GithubListPage {
                    items,
                    has_more: remaining && next_cursor.is_some(),
                    next_cursor,
                    scanned,
                });
            }
        }
        let next_after = page_info
            .get("endCursor")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if graphql_has_next_page(&page_info)
            && !next_after.is_empty()
            && after.as_deref() != Some(next_after.as_str())
        {
            after = Some(next_after);
            pages += 1;
            first = request_size;
            if pages >= GITHUB_GRAPHQL_PAGES_PER_LIST {
                return Ok(GithubListPage {
                    items,
                    has_more: true,
                    next_cursor: after,
                    scanned,
                });
            }
            continue;
        }
        return Ok(GithubListPage {
            items,
            has_more: false,
            next_cursor: None,
            scanned,
        });
    }
    Ok(GithubListPage {
        items,
        has_more: false,
        next_cursor: None,
        scanned,
    })
}

async fn fetch_actions_rest_page(
    root: &Path,
    program: &str,
    full_name: &str,
    page: usize,
    per_page: usize,
    action_status: &str,
) -> Result<ActionsRestPage, String> {
    let mut endpoint = format!("repos/{full_name}/actions/runs?per_page={per_page}&page={page}");
    if action_status != "all" {
        endpoint.push_str(&format!("&status={action_status}"));
    }
    let args: Vec<String> = vec!["api".into(), endpoint];
    let captured = process::capture(program, &args, root, None, 20)
        .await
        .map_err(|error| error.body.error.clone())?;
    if captured.code != 0 {
        return Err(failure_detail(&captured.stderr, &captured.stdout));
    }
    let parsed: Value = serde_json::from_str(&captured.stdout)
        .map_err(|_| "无法解析 Actions REST 响应".to_string())?;
    let Some(workflow_runs) = parsed.get("workflow_runs").and_then(Value::as_array) else {
        return Err("无效的 Actions REST 响应".to_string());
    };
    let runs: Vec<Value> = workflow_runs
        .iter()
        .filter_map(normalize_rest_workflow_run)
        .collect();
    let raw_count = workflow_runs.len();
    let total = finite_number(parsed.get("total_count"))
        .unwrap_or(0.0)
        .max(0.0);
    Ok(ActionsRestPage {
        runs,
        raw_count,
        total,
    })
}

#[allow(clippy::too_many_arguments)]
async fn list_github_actions_rest(
    full_name: &str,
    root: &Path,
    program: &str,
    page_limit: usize,
    start: usize,
    cursor: &str,
    run_status: &str,
    search: &str,
) -> Result<GithubListPage, String> {
    let action_status = normalize_run_status(Some(run_status));
    let search_text = search.trim();
    let decoded = if cursor.is_empty() {
        None
    } else {
        match decode_run_cursor(cursor) {
            Some(decoded) => Some(decoded),
            None => return Err("无效的 Actions 游标".to_string()),
        }
    };
    if search_text.is_empty() {
        let legacy_page = match decoded {
            Some(RunCursor::Page(page)) => Some(page),
            _ => None,
        };
        let effective_start = if let Some(page) = legacy_page {
            (page - 1).saturating_mul(GITHUB_GRAPHQL_MAX_PAGE_SIZE)
        } else {
            match decoded {
                Some(RunCursor::Offset(offset)) => offset,
                _ => start,
            }
        };
        let page =
            legacy_page.unwrap_or_else(|| effective_start / GITHUB_GRAPHQL_MAX_PAGE_SIZE + 1);
        let per_page = GITHUB_GRAPHQL_MAX_PAGE_SIZE;
        let skip_in_page = effective_start.saturating_sub(
            page.saturating_sub(1)
                .saturating_mul(GITHUB_GRAPHQL_MAX_PAGE_SIZE),
        );
        let data = fetch_actions_rest_page(root, program, full_name, page, per_page, action_status)
            .await?;
        let items: Vec<Value> = data
            .runs
            .iter()
            .skip(skip_in_page)
            .take(page_limit)
            .cloned()
            .collect();
        let consumed_end = effective_start.saturating_add(items.len());
        let has_more = data.raw_count > 0 && (consumed_end as f64) < data.total;
        let next_cursor = has_more.then(|| format!("{RUN_OFFSET_CURSOR_PREFIX}{consumed_end}"));
        return Ok(GithubListPage {
            items,
            has_more,
            next_cursor,
            scanned: data.raw_count,
        });
    }
    let mut page = 1usize;
    let mut index = 0usize;
    if let Some(RunCursor::Search {
        page: decoded_page,
        index: decoded_index,
    }) = decoded
    {
        page = decoded_page;
        index = decoded_index;
    }
    if decoded.is_none() && start > 0 {
        page = start / GITHUB_GRAPHQL_MAX_PAGE_SIZE + 1;
        index = start % GITHUB_GRAPHQL_MAX_PAGE_SIZE;
    }
    let mut items: Vec<Value> = Vec::new();
    let mut scanned = 0usize;
    let mut pages = 0usize;
    let needle = search_text.to_lowercase();
    while pages < GITHUB_GRAPHQL_PAGES_PER_LIST {
        let data = fetch_actions_rest_page(
            root,
            program,
            full_name,
            page,
            GITHUB_GRAPHQL_MAX_PAGE_SIZE,
            action_status,
        )
        .await?;
        scanned += data.raw_count;
        let mut cursor_index = index;
        while cursor_index < data.runs.len() {
            let item = &data.runs[cursor_index];
            if run_matches_search(item, &needle) {
                items.push(item.clone());
                if items.len() >= page_limit {
                    let next_index = cursor_index + 1;
                    let has_more = next_index < data.runs.len()
                        || (page as f64 * GITHUB_GRAPHQL_MAX_PAGE_SIZE as f64) < data.total;
                    let next_cursor = has_more.then(|| encode_run_search_cursor(page, next_index));
                    return Ok(GithubListPage {
                        items,
                        has_more,
                        next_cursor,
                        scanned,
                    });
                }
            }
            cursor_index += 1;
        }
        let more_pages =
            (page as f64 * GITHUB_GRAPHQL_MAX_PAGE_SIZE as f64) < data.total && data.raw_count > 0;
        page = page.saturating_add(1);
        index = 0;
        pages += 1;
        if !more_pages {
            return Ok(GithubListPage {
                items,
                has_more: false,
                next_cursor: None,
                scanned,
            });
        }
        if pages >= GITHUB_GRAPHQL_PAGES_PER_LIST {
            return Ok(GithubListPage {
                items,
                has_more: true,
                next_cursor: Some(encode_run_search_cursor(page, 0)),
                scanned,
            });
        }
    }
    Ok(GithubListPage {
        items,
        has_more: false,
        next_cursor: None,
        scanned,
    })
}

async fn fetch_project_lists_cursor(
    full_name: &str,
    root: &Path,
    program: &str,
    count: usize,
    list_state: &str,
    action_status: &str,
) -> Result<Value, String> {
    let (prs, issues, runs) = tokio::join!(
        list_github_graphql_items(
            "prs", root, program, full_name, count, 0, "", list_state, "", "all"
        ),
        list_github_graphql_items(
            "issues", root, program, full_name, count, 0, "", list_state, "", "all"
        ),
        list_github_actions_rest(full_name, root, program, count, 0, "", action_status, ""),
    );
    let prs = prs?;
    let issues = issues?;
    let runs = runs?;
    Ok(json!({
        "prs": prs.items,
        "issues": issues.items,
        "runs": runs.items,
        "hasMore": {
            "prs": prs.has_more,
            "issues": issues.has_more,
            "runs": runs.has_more,
        },
        "cursors": {
            "prs": prs.next_cursor,
            "issues": issues.next_cursor,
            "runs": runs.next_cursor,
        },
    }))
}

async fn list_github_items(state: &AppState, query: &Query) -> ApiResult<Value> {
    let kind = normalize_list_kind(query.get("kind").map(String::as_str))?;
    let search = clean_list_search(query.get("search").map(String::as_str))?;
    let (page_limit, start) = normalize_list_paging(
        query.get("offset").map(String::as_str),
        query.get("limit").map(String::as_str),
    );
    let list_state = match query.get("state").map(String::as_str) {
        Some("closed") => "closed",
        Some("all") => "all",
        _ => "open",
    };
    let action_status = normalize_run_status(query.get("runStatus").map(String::as_str));
    let raw_filter = query.get("filter").map(String::as_str).unwrap_or("all");
    let filter_value = match kind {
        "prs"
            if [
                "all",
                "review_required",
                "changes_requested",
                "approved",
                "draft",
                "conflicting",
            ]
            .contains(&raw_filter) =>
        {
            raw_filter
        }
        "issues"
            if [
                "all",
                "assigned",
                "unassigned",
                "milestone",
                "labeled",
                "unlabeled",
            ]
            .contains(&raw_filter) =>
        {
            raw_filter
        }
        _ => "all",
    };
    let cursor_text = query.get("cursor").map(|value| value.trim()).unwrap_or("");
    if cursor_text.chars().count() > 4096 {
        return Err(invalid("INVALID_CURSOR", "分页游标不合法"));
    }
    let context = project_github_context(state, query.get("path").map(String::as_str)).await?;
    let program = read_gh_program(state.config.gh_program.as_deref());
    let auth = gh_auth(&context.git_root, &program).await;
    if !auth.authenticated {
        return Err(ApiError::new(
            401,
            "GH_AUTH_REQUIRED",
            if auth.reason.is_empty() {
                "未登录 GitHub CLI".to_string()
            } else {
                auth.reason
            },
        ));
    }
    let full_name = context
        .repo
        .get("fullName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !cursor_text.is_empty() || start + page_limit <= GITHUB_GRAPHQL_MAX_PAGE_SIZE {
        let attempt = if kind == "runs" {
            list_github_actions_rest(
                &full_name,
                &context.git_root,
                &program,
                page_limit,
                start,
                cursor_text,
                action_status,
                &search,
            )
            .await
        } else {
            list_github_graphql_items(
                kind,
                &context.git_root,
                &program,
                &full_name,
                page_limit,
                start,
                cursor_text,
                list_state,
                &search,
                filter_value,
            )
            .await
        };
        match attempt {
            Ok(page) => {
                let next_cursor = page.next_cursor.map(Value::String).unwrap_or(Value::Null);
                return Ok(json!({
                    "kind": kind,
                    "items": page.items,
                    "engine": if kind == "runs" { "rest" } else { "graphql" },
                    "offset": start,
                    "limit": page_limit,
                    "nextOffset": next_cursor,
                    "nextCursor": next_cursor,
                    "hasMore": page.has_more,
                    "scanned": page.scanned,
                    "scanLimit": Value::Null,
                    "scanLimited": false,
                    "search": search,
                    "filter": filter_value,
                }));
            }
            Err(message) => {
                if !cursor_text.is_empty() {
                    return Err(ApiError::new(
                        502,
                        "GITHUB_LIST_FAILED",
                        format!("读取列表失败：{message}"),
                    ));
                }
            }
        }
    }
    if kind == "runs" && !search.is_empty() {
        let mut args: Vec<String> = vec!["run".into(), "list".into(), "-R".into(), full_name];
        if action_status != "all" {
            args.extend(["--status".into(), action_status.into()]);
        }
        args.extend([
            "--limit".into(),
            "500".into(),
            "--json".into(),
            "databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,url"
                .into(),
        ]);
        let raw = fetch_list_json(&context.git_root, &program, &args, " Actions 运行记录").await?;
        let normalized: Vec<Value> = raw.iter().filter_map(normalize_workflow_run).collect();
        let needle = search.to_lowercase();
        let matched: Vec<Value> = normalized
            .iter()
            .filter(|run| run_matches_search(run, &needle))
            .cloned()
            .collect();
        let page: Vec<Value> = matched
            .iter()
            .skip(start)
            .take(page_limit)
            .cloned()
            .collect();
        let end = start + page_limit;
        let has_more = matched.len() > end;
        let next_offset = if has_more { end } else { start + page.len() };
        let scanned = normalized.len();
        return Ok(json!({
            "kind": kind,
            "items": page,
            "offset": start,
            "limit": page_limit,
            "nextOffset": next_offset,
            "hasMore": has_more,
            "scanned": scanned,
            "scanLimit": 500,
            "scanLimited": scanned >= 500,
            "search": search,
            "filter": "all",
        }));
    }
    let fetch_limit = 500usize.min(start + page_limit + 1);
    let mut args: Vec<String> = match kind {
        "prs" => {
            let mut args = vec![
                "pr".to_string(),
                "list".to_string(),
                "-R".to_string(),
                full_name.clone(),
                "--state".to_string(),
                list_state.to_string(),
            ];
            if !search.is_empty() {
                args.extend(["--search".into(), search.clone()]);
            }
            args.extend([
                "--limit".into(),
                fetch_limit.to_string(),
                "--json".into(),
                "number,title,url,isDraft,author,headRefName,updatedAt,labels,reviewDecision,additions,deletions,changedFiles,mergeable".into(),
            ]);
            args
        }
        "issues" => {
            let mut args = vec![
                "issue".to_string(),
                "list".to_string(),
                "-R".to_string(),
                full_name.clone(),
                "--state".to_string(),
                list_state.to_string(),
            ];
            if !search.is_empty() {
                args.extend(["--search".into(), search.clone()]);
            }
            args.extend([
                "--limit".into(),
                fetch_limit.to_string(),
                "--json".into(),
                "number,title,url,author,labels,assignees,milestone,updatedAt".into(),
            ]);
            args
        }
        _ => {
            let mut args = vec![
                "run".to_string(),
                "list".to_string(),
                "-R".to_string(),
                full_name.clone(),
            ];
            if action_status != "all" {
                args.extend(["--status".into(), action_status.into()]);
            }
            args.extend([
                "--limit".into(),
                fetch_limit.to_string(),
                "--json".into(),
                "databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,url".into(),
            ]);
            args
        }
    };
    let _ = &mut args;
    let label = match kind {
        "prs" => " PR 列表",
        "issues" => " Issue 列表",
        _ => " Actions 运行记录",
    };
    let raw = fetch_list_json(&context.git_root, &program, &args, label).await?;
    let normalized: Vec<Value> = match kind {
        "prs" => raw.iter().filter_map(normalize_pull_request).collect(),
        "issues" => raw.iter().filter_map(normalize_issue).collect(),
        _ => raw.iter().filter_map(normalize_workflow_run).collect(),
    };
    let window: Vec<Value> = normalized
        .iter()
        .skip(start)
        .take(page_limit)
        .cloned()
        .collect();
    let filtered: Vec<Value> = match kind {
        "prs" => window
            .into_iter()
            .filter(|pr| pr_matches_review_filter(pr, filter_value))
            .collect(),
        "issues" => window
            .into_iter()
            .filter(|issue| issue_matches_quick_filter(issue, filter_value))
            .collect(),
        _ => window,
    };
    let consumed = if normalized.len() > start {
        page_limit.min(normalized.len() - start)
    } else {
        0
    };
    let end = start + page_limit;
    let has_more = end < 500 && normalized.len() > end;
    let next_offset = if has_more {
        end
    } else {
        500usize.min(start + consumed)
    };
    Ok(json!({
        "kind": kind,
        "items": filtered,
        "engine": "cli",
        "offset": start,
        "limit": page_limit,
        "nextOffset": next_offset,
        "hasMore": has_more,
        "scanned": normalized.len(),
        "scanLimit": 500,
        "scanLimited": false,
        "search": search,
        "filter": filter_value,
    }))
}

async fn project_github(state: &AppState, query: &Query) -> ApiResult<Value> {
    let target = resolve_target_path(state, query.get("path").map(String::as_str));
    let metadata = std::fs::metadata(&target).map_err(|_| {
        invalid(
            "INVALID_DIR",
            &format!("目录不存在：{}", target.to_string_lossy()),
        )
    })?;
    if !metadata.is_dir() {
        return Err(invalid(
            "INVALID_DIR",
            &format!("不是目录：{}", target.to_string_lossy()),
        ));
    }
    let project_path = crate::state::display_path(&target);
    let git_root = match crate::git::root(&target).await {
        Ok(root) => root,
        Err(_) => {
            return Ok(json!({
                "projectPath": project_path,
                "gitRoot": Value::Null,
                "isGit": false,
                "github": false,
                "reason": "当前工程不是 Git 仓库",
                "branch": Value::Null,
                "latestCommit": Value::Null,
                "checkedAt": now_ms(),
            }));
        }
    };
    let git = std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into());
    let program = read_gh_program(state.config.gh_program.as_deref());
    let count = number_or_default(query.get("limit").map(String::as_str), 5.0)
        .floor()
        .clamp(1.0, 50.0) as usize;
    let probe_more = query.get("probe").map(String::as_str) == Some("1");
    let fetch_count = if probe_more {
        (count + 1).min(51)
    } else {
        count
    };
    let list_state = match query.get("state").map(String::as_str) {
        Some("closed") => "closed",
        Some("all") => "all",
        _ => "open",
    };
    let action_status = normalize_run_status(query.get("runStatus").map(String::as_str));
    let remote_args: Vec<String> = vec!["remote".into(), "get-url".into(), "origin".into()];
    let status_args: Vec<String> = vec!["status".into(), "--porcelain=v1".into(), "-b".into()];
    let log_args: Vec<String> = vec![
        "log".into(),
        "-1".into(),
        "--format=%h%x00%s%x00%an%x00%aI".into(),
    ];
    let (remote_res, status_res, log_res) = tokio::join!(
        process::capture(&git, &remote_args, &git_root, None, 10),
        process::capture(&git, &status_args, &git_root, None, 15),
        process::capture(&git, &log_args, &git_root, None, 10),
    );
    let branch = match status_res {
        Ok(result) if result.code == 0 => parse_git_status(&result.stdout),
        _ => Value::Null,
    };
    let latest_commit = match log_res {
        Ok(result) if result.code == 0 => parse_git_log(&result.stdout),
        _ => Value::Null,
    };
    let raw_remote = match remote_res {
        Ok(result) if result.code == 0 => result.stdout.trim().to_string(),
        _ => String::new(),
    };
    let git_root_text = crate::state::display_path(&git_root);
    if raw_remote.is_empty() {
        return Ok(json!({
            "projectPath": project_path,
            "gitRoot": git_root_text,
            "isGit": true,
            "github": false,
            "remoteUrl": "",
            "reason": "Git 仓库没有 origin 远程地址",
            "branch": branch,
            "latestCommit": latest_commit,
            "checkedAt": now_ms(),
        }));
    }
    let remote_url = sanitize_remote_url(&raw_remote);
    let parsed = match parse_github_repo(&raw_remote) {
        Ok(repo) => repo,
        Err(_) => {
            return Ok(json!({
                "projectPath": project_path,
                "gitRoot": git_root_text,
                "isGit": true,
                "github": false,
                "remoteUrl": remote_url,
                "reason": "origin 不是 github.com 仓库",
                "branch": branch,
                "latestCommit": latest_commit,
                "checkedAt": now_ms(),
            }));
        }
    };
    let mut repo_info = json!({
        "owner": parsed["owner"],
        "name": parsed["name"],
        "fullName": parsed["fullName"],
        "url": parsed["url"],
        "cloneUrl": parsed["cloneUrl"],
        "description": "",
        "private": false,
        "archived": false,
        "defaultBranch": Value::Null,
        "pushedAt": Value::Null,
        "viewerPermission": Value::Null,
    });
    let mut result = json!({
        "projectPath": project_path,
        "gitRoot": git_root_text,
        "isGit": true,
        "github": true,
        "remoteUrl": remote_url,
        "repo": repo_info,
        "branch": branch,
        "latestCommit": latest_commit,
        "authenticated": false,
        "authReason": Value::Null,
        "prs": [],
        "issues": [],
        "runs": [],
        "hasMore": {"prs": false, "issues": false, "runs": false},
        "cursors": {"prs": Value::Null, "issues": Value::Null, "runs": Value::Null},
        "error": Value::Null,
        "checkedAt": now_ms(),
    });
    let auth = gh_auth(&git_root, &program).await;
    if !auth.authenticated {
        result["authReason"] = json!(if auth.reason.is_empty() {
            "未登录 GitHub CLI".to_string()
        } else {
            auth.reason
        });
        return Ok(result);
    }
    result["authenticated"] = json!(true);
    let full_name = parsed["fullName"].as_str().unwrap_or("").to_string();
    let repo_args: Vec<String> = vec![
        "repo".into(),
        "view".into(),
        full_name.clone(),
        "--json".into(),
        "nameWithOwner,description,url,isPrivate,isArchived,defaultBranchRef,pushedAt,viewerPermission".into(),
    ];
    let (repo_res, cursor_res) = tokio::join!(
        process::capture(&program, &repo_args, &git_root, None, 20),
        fetch_project_lists_cursor(
            &full_name,
            &git_root,
            &program,
            count,
            list_state,
            action_status
        ),
    );
    let cursor_lists = cursor_res.ok();
    let mut errors: Vec<String> = Vec::new();
    match repo_res {
        Ok(captured) if captured.code == 0 => match serde_json::from_str::<Value>(&captured.stdout)
        {
            Ok(info) => {
                let full_name_value = info
                    .get("nameWithOwner")
                    .filter(|value| crate::task_execution::js_truthy(value))
                    .cloned()
                    .unwrap_or_else(|| parsed["fullName"].clone());
                let url_value = info
                    .get("url")
                    .filter(|value| crate::task_execution::js_truthy(value))
                    .cloned()
                    .unwrap_or_else(|| parsed["url"].clone());
                let description = match info.get("description") {
                    Some(Value::String(text)) => text.clone(),
                    _ => String::new(),
                };
                let default_branch = info
                    .get("defaultBranchRef")
                    .and_then(|value| value.get("name"))
                    .filter(|value| crate::task_execution::js_truthy(value))
                    .cloned()
                    .unwrap_or(Value::Null);
                let pushed_at = info
                    .get("pushedAt")
                    .filter(|value| crate::task_execution::js_truthy(value))
                    .cloned()
                    .unwrap_or(Value::Null);
                let viewer_permission = info
                    .get("viewerPermission")
                    .filter(|value| crate::task_execution::js_truthy(value))
                    .cloned()
                    .unwrap_or(Value::Null);
                repo_info = json!({
                    "owner": parsed["owner"],
                    "name": parsed["name"],
                    "fullName": full_name_value,
                    "url": url_value,
                    "cloneUrl": parsed["cloneUrl"],
                    "description": description,
                    "private": info.get("isPrivate").is_some_and(crate::task_execution::js_truthy),
                    "archived": info.get("isArchived").is_some_and(crate::task_execution::js_truthy),
                    "defaultBranch": default_branch,
                    "pushedAt": pushed_at,
                    "viewerPermission": viewer_permission,
                });
                result["repo"] = repo_info;
            }
            Err(_) => errors.push("无法解析仓库信息".to_string()),
        },
        Ok(captured) => errors.push(format!(
            "读取仓库信息失败：{}",
            capture_failure_detail(&captured)
        )),
        Err(error) => errors.push(format!("读取仓库信息失败：{}", capture_failure(&error))),
    }
    if let Some(cursor_lists) = cursor_lists {
        result["prs"] = cursor_lists["prs"].clone();
        result["issues"] = cursor_lists["issues"].clone();
        result["runs"] = cursor_lists["runs"].clone();
        result["hasMore"] = cursor_lists["hasMore"].clone();
        result["cursors"] = cursor_lists["cursors"].clone();
    } else {
        let pr_args: Vec<String> = vec![
            "pr".into(),
            "list".into(),
            "-R".into(),
            full_name.clone(),
            "--state".into(),
            list_state.into(),
            "--limit".into(),
            fetch_count.to_string(),
            "--json".into(),
            "number,title,url,isDraft,author,headRefName,updatedAt,labels,reviewDecision,additions,deletions,changedFiles,mergeable".into(),
        ];
        let issue_args: Vec<String> = vec![
            "issue".into(),
            "list".into(),
            "-R".into(),
            full_name.clone(),
            "--state".into(),
            list_state.into(),
            "--limit".into(),
            fetch_count.to_string(),
            "--json".into(),
            "number,title,url,author,labels,assignees,milestone,updatedAt".into(),
        ];
        let mut run_args: Vec<String> =
            vec!["run".into(), "list".into(), "-R".into(), full_name.clone()];
        if action_status != "all" {
            run_args.extend(["--status".into(), action_status.into()]);
        }
        run_args.extend([
            "--limit".into(),
            fetch_count.to_string(),
            "--json".into(),
            "databaseId,workflowName,displayTitle,status,conclusion,headBranch,event,createdAt,url"
                .into(),
        ]);
        let (pr_res, issue_res, run_res) = tokio::join!(
            process::capture(&program, &pr_args, &git_root, None, 20),
            process::capture(&program, &issue_args, &git_root, None, 20),
            process::capture(&program, &run_args, &git_root, None, 20),
        );
        let mut apply_list = |value: Result<process::Captured, ApiError>,
                              key: &str,
                              error_label: &str,
                              parse_error: &str,
                              normalize: fn(&Value) -> Option<Value>| {
            match value {
                Ok(captured) if captured.code == 0 => {
                    match serde_json::from_str::<Value>(&captured.stdout) {
                        Ok(Value::Array(items)) => {
                            let has_more = probe_more && items.len() > count;
                            let normalized: Vec<Value> =
                                items.iter().take(count).filter_map(normalize).collect();
                            result[key] = json!(normalized);
                            result["hasMore"][key] = json!(has_more);
                        }
                        _ => errors.push(parse_error.to_string()),
                    }
                }
                Ok(captured) => errors.push(format!(
                    "{error_label}：{}",
                    capture_failure_detail(&captured)
                )),
                Err(error) => errors.push(format!("{error_label}：{}", capture_failure(&error))),
            }
        };
        apply_list(
            pr_res,
            "prs",
            "读取 PR 失败",
            "无法解析 PR 列表",
            normalize_pull_request,
        );
        apply_list(
            issue_res,
            "issues",
            "读取 Issue 失败",
            "无法解析 Issue 列表",
            normalize_issue,
        );
        apply_list(
            run_res,
            "runs",
            "读取 Actions 运行记录失败",
            "无法解析 Actions 运行记录",
            normalize_workflow_run,
        );
    }
    if !errors.is_empty() {
        result["error"] = json!(errors.join("；"));
    }
    Ok(result)
}

#[derive(Clone)]
struct GhFailure {
    rate_limited: bool,
    reset_at: Value,
    message: String,
}

fn gh_failure(message: impl Into<String>) -> GhFailure {
    GhFailure {
        rate_limited: false,
        reset_at: Value::Null,
        message: message.into(),
    }
}

async fn failure_from_capture(
    root: &Path,
    program: &str,
    result: Result<process::Captured, ApiError>,
    fallback: &str,
) -> GhFailure {
    match result {
        Ok(captured) => {
            let (detail, limited, reset) =
                github_failure(root, program, &captured.stderr, &captured.stdout, fallback).await;
            GhFailure {
                rate_limited: limited,
                reset_at: reset,
                message: detail,
            }
        }
        Err(error) => {
            let source = error.body.error.clone();
            let (detail, limited, reset) = github_failure(root, program, "", "", &source).await;
            GhFailure {
                rate_limited: limited,
                reset_at: reset,
                message: detail,
            }
        }
    }
}

fn gh_failure_text(failure: &GhFailure) -> String {
    github_failure_text(&failure.message, failure.rate_limited, &failure.reset_at)
}

fn gh_failure_object(failure: &GhFailure, area: &str, label: &str) -> Value {
    json!({
        "area": area,
        "label": label,
        "message": gh_failure_text(failure),
        "code": if failure.rate_limited { "RATE_LIMITED" } else { "GITHUB_API_FAILED" },
        "rateLimited": failure.rate_limited,
        "resetAt": if failure.reset_at.is_null() { Value::Null } else { failure.reset_at.clone() },
    })
}

async fn fetch_pr_diff(
    root: &Path,
    program: &str,
    number: &str,
    max_bytes: usize,
) -> Result<(String, bool), GhFailure> {
    let args: Vec<String> = vec!["pr".into(), "diff".into(), number.into()];
    match process::capture(program, &args, root, None, 20).await {
        Ok(captured) if captured.code == 0 => {
            let (text, truncated) = truncate_utf8(&captured.stdout, max_bytes);
            Ok((text, truncated))
        }
        other => Err(failure_from_capture(root, program, other, "").await),
    }
}

async fn fetch_rest_list_failure(
    root: &Path,
    program: &str,
    endpoint: &str,
) -> Result<(Vec<Value>, bool), GhFailure> {
    let mut items: Vec<Value> = Vec::new();
    let mut page = 1usize;
    let mut truncated = false;
    loop {
        let separator = if endpoint.contains('?') { '&' } else { '?' };
        let url = format!("{endpoint}{separator}per_page=100&page={page}");
        let args: Vec<String> = vec!["api".into(), url];
        let captured = match process::capture(program, &args, root, None, 20).await {
            Ok(captured) if captured.code == 0 => captured,
            other => return Err(failure_from_capture(root, program, other, "").await),
        };
        let parsed: Value = serde_json::from_str(&captured.stdout)
            .map_err(|_| gh_failure("GitHub API 返回了无法解析的数据"))?;
        let Some(page_items) = parsed.as_array().cloned() else {
            return Err(gh_failure("GitHub API 返回了非列表数据"));
        };
        let count = page_items.len();
        items.extend(page_items);
        if count < 100 {
            break;
        }
        if page >= 50 {
            truncated = true;
            break;
        }
        page += 1;
    }
    Ok((items, truncated))
}

async fn fetch_review_threads(
    root: &Path,
    program: &str,
    owner: &str,
    name: &str,
    number: &str,
) -> Result<(Vec<Value>, bool), GhFailure> {
    let mut nodes: Vec<Value> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut page_count = 0usize;
    let mut truncated = false;
    loop {
        let with_after = cursor.is_some();
        let mut query = String::from("query($owner:String!,$name:String!,$number:Int!");
        if with_after {
            query.push_str(",$after:String");
        }
        query.push_str(
            "){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100",
        );
        if with_after {
            query.push_str(",after:$after");
        }
        query.push_str(
            "){nodes{id isResolved isOutdated path line originalLine diffSide startLine startDiffSide comments(first:1){nodes{databaseId}}} pageInfo{hasNextPage endCursor}}}}}",
        );
        let mut args: Vec<String> = vec![
            "api".into(),
            "graphql".into(),
            "-f".into(),
            format!("owner={owner}"),
            "-f".into(),
            format!("name={name}"),
            "-F".into(),
            format!("number={number}"),
        ];
        if let Some(after) = &cursor {
            args.extend(["-f".into(), format!("after={after}")]);
        }
        args.extend(["-f".into(), format!("query={query}")]);
        let captured = match process::capture(program, &args, root, None, 20).await {
            Ok(captured) if captured.code == 0 => captured,
            other => return Err(failure_from_capture(root, program, other, "").await),
        };
        let parsed: Value = serde_json::from_str(&captured.stdout)
            .map_err(|_| gh_failure("GitHub GraphQL 返回了无法解析的数据"))?;
        if let Some(errors) = parsed
            .get("errors")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
        {
            let message = errors
                .iter()
                .filter_map(|item| item.get("message").and_then(Value::as_str))
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("; ");
            let message = if message.is_empty() {
                "GitHub GraphQL 返回错误".to_string()
            } else {
                message
            };
            let limited = rate_limited(&message);
            return Err(GhFailure {
                rate_limited: limited,
                reset_at: Value::Null,
                message,
            });
        }
        let threads = parsed.pointer("/data/repository/pullRequest/reviewThreads");
        if let Some(page_nodes) = threads
            .and_then(|value| value.get("nodes"))
            .and_then(Value::as_array)
        {
            nodes.extend(
                page_nodes
                    .iter()
                    .filter(|node| crate::task_execution::js_truthy(node))
                    .cloned(),
            );
        }
        page_count += 1;
        let page_info = threads.and_then(|value| value.get("pageInfo"));
        let has_next = page_info
            .and_then(|value| value.get("hasNextPage"))
            .is_some_and(crate::task_execution::js_truthy);
        let end_cursor = page_info
            .and_then(|value| value.get("endCursor"))
            .filter(|value| crate::task_execution::js_truthy(value))
            .and_then(|value| crate::task_execution::js_string(Some(value)))
            .filter(|value| !value.is_empty());
        if !has_next || end_cursor.is_none() {
            break;
        }
        if page_count >= 25 {
            truncated = true;
            break;
        }
        cursor = end_cursor;
    }
    Ok((nodes, truncated))
}

fn js_numeric(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|value| value.is_finite())
                    .unwrap_or(f64::NAN)
            }
        }
        _ => f64::NAN,
    }
}

fn slice_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn tail_chars(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        text.to_string()
    } else {
        text.chars().skip(count - max).collect()
    }
}

fn normalize_inline_comment(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let active_line = match object.get("line") {
        None | Some(Value::Null) => f64::NAN,
        value => js_numeric(value),
    };
    let original_line = match object.get("original_line") {
        None | Some(Value::Null) => f64::NAN,
        value => js_numeric(value),
    };
    let line = if active_line.is_finite() {
        active_line
    } else {
        original_line
    };
    let body = string_or(object.get("body"), "").trim().to_string();
    let file_path = string_or(object.get("path"), "").trim().to_string();
    if body.is_empty() || file_path.is_empty() || !line.is_finite() {
        return None;
    }
    let raw_start = object
        .get("start_line")
        .filter(|value| !value.is_null())
        .or_else(|| {
            object
                .get("original_start_line")
                .filter(|value| !value.is_null())
        });
    let start_line = raw_start
        .map(|value| js_numeric(Some(value)))
        .filter(|value| value.is_finite())
        .map(json_number)
        .unwrap_or(Value::Null);
    let side = if string_or(object.get("side"), "RIGHT").to_uppercase() == "LEFT" {
        "LEFT"
    } else {
        "RIGHT"
    };
    let start_side = match object
        .get("start_side")
        .filter(|value| crate::task_execution::js_truthy(value))
    {
        Some(value) => Some(
            if string_or(Some(value), "RIGHT").to_uppercase() == "LEFT" {
                "LEFT"
            } else {
                "RIGHT"
            },
        ),
        None => None,
    };
    let id = object
        .get("id")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    let in_reply_to = object
        .get("in_reply_to_id")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    let author = object
        .get("user")
        .and_then(|user| user.get("login"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let diff_hunk = object
        .get("diff_hunk")
        .and_then(Value::as_str)
        .map(|text| tail_chars(text, 1200))
        .unwrap_or_default();
    let created_at = object
        .get("created_at")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    let url = object
        .get("html_url")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    Some(json!({
        "id": id,
        "inReplyToId": in_reply_to,
        "author": author,
        "body": slice_chars(&body, 4000),
        "path": slice_chars(&file_path, 500),
        "line": json_number(line),
        "originalLine": if original_line.is_finite() { json_number(original_line) } else { Value::Null },
        "outdated": !active_line.is_finite() && original_line.is_finite(),
        "startLine": start_line,
        "startSide": start_side,
        "side": side,
        "diffHunk": diff_hunk,
        "createdAt": created_at,
        "url": url,
    }))
}

fn build_review_threads(inline_comments: &[Value], graphql_threads: &[Value]) -> Vec<Value> {
    let mut meta_by_root: std::collections::HashMap<String, Value> =
        std::collections::HashMap::new();
    let mut unmatched: Vec<Value> = Vec::new();
    for node in graphql_threads {
        if !node.is_object() {
            continue;
        }
        let root_db = node.pointer("/comments/nodes/0/databaseId");
        match root_db.filter(|value| !value.is_null()) {
            Some(value) => {
                let key = crate::task_execution::js_string(Some(value)).unwrap_or_default();
                meta_by_root.insert(key, node.clone());
            }
            None => unmatched.push(node.clone()),
        }
    }
    let mut groups: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for (index, comment) in inline_comments.iter().enumerate() {
        if !comment.is_object() {
            continue;
        }
        let root_key = match comment.get("inReplyToId").filter(|value| !value.is_null()) {
            Some(value) => format!(
                "id:{}",
                crate::task_execution::js_string(Some(value)).unwrap_or_default()
            ),
            None => match comment.get("id").filter(|value| !value.is_null()) {
                Some(value) => format!(
                    "id:{}",
                    crate::task_execution::js_string(Some(value)).unwrap_or_default()
                ),
                None => format!("idx:{index}"),
            },
        };
        if !groups.contains_key(&root_key) {
            order.push(root_key.clone());
            groups.insert(root_key.clone(), Vec::new());
        }
        if let Some(list) = groups.get_mut(&root_key) {
            list.push(comment.clone());
        }
    }
    let mut threads = Vec::new();
    for (index, key) in order.iter().enumerate() {
        let Some(mut thread_comments) = groups.remove(key) else {
            continue;
        };
        let created = |comment: &Value| {
            comment
                .get("createdAt")
                .filter(|value| crate::task_execution::js_truthy(value))
                .and_then(|value| crate::task_execution::js_string(Some(value)))
                .unwrap_or_default()
        };
        thread_comments.sort_by_key(|comment| created(comment));
        let Some(root) = thread_comments.first().cloned() else {
            continue;
        };
        let root_id = root
            .get("inReplyToId")
            .filter(|value| !value.is_null())
            .cloned()
            .or_else(|| root.get("id").filter(|value| !value.is_null()).cloned())
            .unwrap_or(Value::Null);
        let mut meta = if !root_id.is_null() {
            meta_by_root
                .get(&crate::task_execution::js_string(Some(&root_id)).unwrap_or_default())
                .cloned()
        } else {
            None
        };
        if meta.is_none() && !unmatched.is_empty() {
            let root_path = root
                .get("path")
                .map(|value| string_or(Some(value), ""))
                .unwrap_or_default();
            let root_line = js_numeric(root.get("line"));
            let root_side = root
                .get("side")
                .map(|value| string_or(Some(value), "RIGHT"))
                .unwrap_or_else(|| "RIGHT".into());
            if let Some(position) = unmatched.iter().position(|node| {
                let node_path = node
                    .get("path")
                    .map(|value| string_or(Some(value), ""))
                    .unwrap_or_default();
                let node_line = js_numeric(
                    node.get("line")
                        .filter(|v| !v.is_null())
                        .or_else(|| node.get("originalLine")),
                );
                let node_side = node
                    .get("diffSide")
                    .filter(|value| crate::task_execution::js_truthy(value))
                    .map(|value| string_or(Some(value), "RIGHT").to_uppercase())
                    .unwrap_or_else(|| "RIGHT".to_string());
                node_path == root_path
                    && node_line == root_line
                    && node_side == root_side.to_uppercase()
            }) {
                meta = Some(unmatched.remove(position));
            }
        }
        let thread_id = meta
            .as_ref()
            .and_then(|node| node.get("id"))
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_string);
        let outdated = meta
            .as_ref()
            .and_then(|node| node.get("isOutdated"))
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                root.get("outdated")
                    .is_some_and(crate::task_execution::js_truthy)
            });
        let resolved = meta
            .as_ref()
            .and_then(|node| node.get("isResolved"))
            .is_some_and(crate::task_execution::js_truthy);
        let key_out = if let Some(thread_id) = &thread_id {
            thread_id.clone()
        } else if !root_id.is_null() {
            format!(
                "comment-{}",
                crate::task_execution::js_string(Some(&root_id)).unwrap_or_default()
            )
        } else {
            format!("thread-{index}")
        };
        let root_comment_id = if !root_id.is_null() {
            let numeric = js_numeric(Some(&root_id));
            if numeric.is_finite() && numeric.fract() == 0.0 {
                json_number(numeric)
            } else {
                Value::Null
            }
        } else {
            Value::Null
        };
        let start_line = match root.get("startLine").filter(|value| !value.is_null()) {
            Some(value) => value.clone(),
            None => meta
                .as_ref()
                .and_then(|node| node.get("startLine"))
                .map(|value| js_numeric(Some(value)))
                .filter(|value| value.is_finite())
                .map(json_number)
                .unwrap_or(Value::Null),
        };
        let start_side = match root
            .get("startSide")
            .filter(|value| crate::task_execution::js_truthy(value))
        {
            Some(value) => Some(value.clone()),
            None => meta
                .as_ref()
                .and_then(|node| node.get("startDiffSide"))
                .filter(|value| crate::task_execution::js_truthy(value))
                .map(|value| {
                    if string_or(Some(value), "RIGHT").to_uppercase() == "LEFT" {
                        json!("LEFT")
                    } else {
                        json!("RIGHT")
                    }
                }),
        };
        let diff_hunk = root
            .get("diffHunk")
            .filter(|value| crate::task_execution::js_truthy(value))
            .cloned()
            .unwrap_or_else(|| json!(""));
        let root_path = root.get("path").cloned().unwrap_or_else(|| json!(""));
        let root_line = root.get("line").cloned().unwrap_or(Value::Null);
        let root_original_line = root.get("originalLine").cloned().unwrap_or(Value::Null);
        let root_side = root
            .get("side")
            .filter(|value| crate::task_execution::js_truthy(value))
            .cloned()
            .unwrap_or_else(|| json!("RIGHT"));
        threads.push(json!({
            "key": key_out,
            "threadId": thread_id,
            "rootCommentId": root_comment_id,
            "path": root_path,
            "line": root_line,
            "originalLine": root_original_line,
            "side": root_side,
            "startLine": start_line,
            "startSide": start_side,
            "outdated": outdated,
            "resolved": resolved,
            "canResolve": thread_id.is_some(),
            "diffHunk": diff_hunk,
            "comments": thread_comments,
        }));
    }
    threads
}

static COMMIT_SHA_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-fA-F]{7,64}$").expect("commit sha pattern"));

fn normalize_pr_check(item: &Value) -> Option<Value> {
    let object = item.as_object()?;
    let name_source = ["name", "context", "workflowName"].iter().find_map(|key| {
        object
            .get(*key)
            .filter(|value| crate::task_execution::js_truthy(value))
    });
    let name = crate::task_execution::js_string(name_source)
        .unwrap_or_default()
        .trim()
        .to_string();
    if name.is_empty() {
        return None;
    }
    let workflow = match object.get("workflowName") {
        Some(Value::String(text)) => slice_chars(text, 120),
        _ => String::new(),
    };
    let lower_opt = |key: &str| {
        object
            .get(key)
            .filter(|value| crate::task_execution::js_truthy(value))
            .and_then(|value| crate::task_execution::js_string(Some(value)))
            .map(|text| text.to_lowercase())
    };
    let url = object
        .get("detailsUrl")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            object
                .get("targetUrl")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
        })
        .map(|text| json!(text))
        .unwrap_or(Value::Null);
    Some(json!({
        "name": slice_chars(&name, 200),
        "workflow": workflow,
        "status": lower_opt("status").unwrap_or_default(),
        "conclusion": lower_opt("conclusion").map(Value::String).unwrap_or(Value::Null),
        "state": lower_opt("state").map(Value::String).unwrap_or(Value::Null),
        "url": url,
    }))
}

fn normalize_pr_commit(item: &Value, full_name: &str) -> Option<Value> {
    let object = item.as_object()?;
    let sha_source = object
        .get("oid")
        .filter(|value| crate::task_execution::js_truthy(value))
        .or_else(|| {
            object
                .get("sha")
                .filter(|value| crate::task_execution::js_truthy(value))
        });
    let sha = crate::task_execution::js_string(sha_source)
        .unwrap_or_default()
        .trim()
        .to_string();
    if !COMMIT_SHA_RE.is_match(&sha) {
        return None;
    }
    let mut authors: Vec<String> = Vec::new();
    if let Some(list) = object.get("authors").and_then(Value::as_array) {
        for author in list {
            let text = ["login", "name", "email"]
                .iter()
                .find_map(|key| {
                    author
                        .get(*key)
                        .filter(|value| crate::task_execution::js_truthy(value))
                })
                .and_then(|value| crate::task_execution::js_string(Some(value)))
                .unwrap_or_default()
                .trim()
                .to_string();
            if !text.is_empty() {
                authors.push(text);
            }
        }
    }
    let head_line = crate::task_execution::js_string(
        object
            .get("messageHeadline")
            .filter(|value| crate::task_execution::js_truthy(value)),
    )
    .unwrap_or_default()
    .trim()
    .to_string();
    let headline = if !head_line.is_empty() {
        head_line
    } else {
        crate::task_execution::js_string(
            object
                .get("messageBody")
                .filter(|value| crate::task_execution::js_truthy(value)),
        )
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string()
    };
    let short_sha: String = sha.chars().take(7).collect();
    let title_source = if headline.is_empty() {
        short_sha.clone()
    } else {
        headline
    };
    let date = object
        .get("authoredDate")
        .filter(|value| crate::task_execution::js_truthy(value))
        .or_else(|| {
            object
                .get("committedDate")
                .filter(|value| crate::task_execution::js_truthy(value))
        })
        .cloned()
        .unwrap_or(Value::Null);
    Some(json!({
        "sha": sha,
        "shortSha": short_sha,
        "title": slice_chars(&title_source, 500),
        "author": authors.first().cloned().unwrap_or_default(),
        "date": date,
        "url": if full_name.is_empty() { Value::Null } else { json!(format!("https://github.com/{full_name}/commit/{sha}")) },
    }))
}

async fn pr_details(state: &AppState, query: &Query) -> ApiResult<Value> {
    let number = parse_detail_number(query.get("number"), "INVALID_PR", "Pull Request 编号不合法")?;
    let context = project_github_context(state, query.get("path").map(String::as_str)).await?;
    let full_name = context
        .repo
        .get("fullName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let owner = context
        .repo
        .get("owner")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let name = context
        .repo
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let program = read_gh_program(state.config.gh_program.as_deref());
    let view_args: Vec<String> = vec![
        "pr".into(),
        "view".into(),
        number.clone(),
        "--json".into(),
        "number,title,body,url,state,isDraft,author,baseRefName,headRefName,headRefOid,additions,deletions,changedFiles,mergeable,mergeStateStatus,reviewDecision,createdAt,updatedAt,comments,reviews,files,commits,labels,reviewRequests,statusCheckRollup".into(),
    ];
    let captured = match process::capture(&program, &view_args, &context.git_root, None, 30).await {
        Ok(captured) if captured.code == 0 => captured,
        other => {
            let failure = failure_from_capture(&context.git_root, &program, other, "").await;
            return Err(ApiError::new(
                502,
                if failure.rate_limited {
                    "RATE_LIMITED"
                } else {
                    "PR_VIEW_FAILED"
                },
                format!("读取 Pull Request 失败：{}", gh_failure_text(&failure)),
            ));
        }
    };
    let info: Value = serde_json::from_str(&captured.stdout).map_err(|error| {
        ApiError::new(
            502,
            "PR_VIEW_FAILED",
            format!("读取 Pull Request 失败：{error}"),
        )
    })?;
    let inline_endpoint = format!("repos/{full_name}/pulls/{number}/comments");
    let labels_endpoint = format!("repos/{full_name}/labels");
    let (diff_res, inline_res, labels_res, threads_res) = tokio::join!(
        fetch_pr_diff(&context.git_root, &program, &number, 512 * 1024),
        fetch_rest_list_failure(&context.git_root, &program, &inline_endpoint),
        fetch_rest_list_failure(&context.git_root, &program, &labels_endpoint),
        fetch_review_threads(&context.git_root, &program, &owner, &name, &number),
    );
    let mut diff = String::new();
    let mut truncated = false;
    let mut diff_failure: Option<GhFailure> = None;
    let mut failures: Vec<(&str, &str, GhFailure)> = Vec::new();
    match diff_res {
        Ok((text, cut)) => {
            diff = text;
            truncated = cut;
        }
        Err(failure) => {
            diff_failure = Some(failure.clone());
            failures.push(("diff", "Diff", failure));
        }
    }
    let mut inline_comments: Vec<Value> = Vec::new();
    let mut inline_comments_truncated = false;
    match inline_res {
        Ok((items, cut)) => {
            inline_comments_truncated = cut;
            inline_comments = items.iter().filter_map(normalize_inline_comment).collect();
        }
        Err(failure) => failures.push(("inlineComments", "行内评论", failure)),
    }
    let mut graphql_threads: Vec<Value> = Vec::new();
    let mut review_threads_truncated = false;
    match threads_res {
        Ok((nodes, cut)) => {
            graphql_threads = nodes;
            review_threads_truncated = cut;
        }
        Err(failure) => failures.push(("reviewThreads", "审阅线程", failure)),
    }
    let review_threads = build_review_threads(&inline_comments, &graphql_threads);
    let mut repo_labels: Vec<String> = Vec::new();
    let mut repo_labels_truncated = false;
    match labels_res {
        Ok((items, cut)) => {
            repo_labels_truncated = cut;
            for item in &items {
                let name = match item {
                    Value::String(text) => Some(text.clone()),
                    Value::Object(object) => object
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    _ => None,
                };
                if let Some(name) = name.filter(|value| !value.is_empty()) {
                    repo_labels.push(name);
                }
            }
        }
        Err(failure) => failures.push(("labels", "仓库标签", failure)),
    }
    let api_errors: Vec<Value> = failures
        .iter()
        .map(|(area, label, failure)| gh_failure_object(failure, area, label))
        .collect();
    let rate_limited = api_errors.iter().any(|item| item["rateLimited"] == true);
    let rate_limit_reset_at = api_errors
        .iter()
        .find(|item| item["rateLimited"] == true && !item["resetAt"].is_null())
        .map(|item| item["resetAt"].clone())
        .unwrap_or(Value::Null);
    let diff_error = diff_failure
        .as_ref()
        .map(|failure| json!(gh_failure_text(failure)))
        .unwrap_or(Value::Null);
    let info_number = finite_number(info.get("number"));
    let pr_number = match info_number {
        Some(value) if value != 0.0 => json_number(value),
        _ => json!(number.parse::<u64>().unwrap_or(0)),
    };
    let count_or_zero = |key: &str| match finite_number(info.get(key)) {
        Some(value) if value != 0.0 => json_number(value),
        _ => json!(0),
    };
    let truthy_or_null = |key: &str| {
        info.get(key)
            .filter(|value| crate::task_execution::js_truthy(value))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let checks: Vec<Value> = info
        .get("statusCheckRollup")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(normalize_pr_check)
        .take(50)
        .collect();
    let labels: Vec<String> = info
        .get("labels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|label| match label {
            Value::String(text) if !text.is_empty() => Some(text.clone()),
            Value::Object(object) => object
                .get("name")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(str::to_string),
            _ => None,
        })
        .take(30)
        .collect();
    let review_requests: Vec<String> = info
        .get("reviewRequests")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| match item {
            Value::String(text) if !text.is_empty() => Some(text.clone()),
            Value::Object(object) => {
                if let Some(login) = object
                    .get("login")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                {
                    return Some(login.to_string());
                }
                let slug = object
                    .get("slug")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty());
                let name = object
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty());
                if let Some(org) = object
                    .get("organization")
                    .and_then(|org| org.get("login"))
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                    && let Some(name) = slug.or(name)
                {
                    return Some(format!("{org}/{name}"));
                }
                slug.or(name).map(str::to_string)
            }
            _ => None,
        })
        .take(30)
        .collect();
    let comments: Vec<Value> = info
        .get("comments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(normalize_comment)
        .take(50)
        .collect();
    let reviews: Vec<Value> = info
        .get("reviews")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(normalize_comment)
        .take(50)
        .collect();
    let files: Vec<Value> = info
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|file| {
            let object = file.as_object()?;
            let path = string_or(object.get("path"), "");
            if path.is_empty() {
                return None;
            }
            let count = |key: &str| match finite_number(object.get(key)) {
                Some(value) if value != 0.0 => json_number(value),
                _ => json!(0),
            };
            Some(json!({
                "path": path,
                "additions": count("additions"),
                "deletions": count("deletions"),
            }))
        })
        .take(100)
        .collect();
    let commits: Vec<Value> = info
        .get("commits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|commit| normalize_pr_commit(commit, &full_name))
        .take(50)
        .collect();
    let pr = json!({
        "number": pr_number,
        "title": string_or(info.get("title"), ""),
        "body": slice_chars(&string_or(info.get("body"), ""), 20000),
        "url": string_or(info.get("url"), ""),
        "state": string_or(info.get("state"), ""),
        "draft": info.get("isDraft").is_some_and(crate::task_execution::js_truthy),
        "author": info.get("author").and_then(|value| value.get("login")).and_then(Value::as_str).unwrap_or(""),
        "baseBranch": nullable_string_or_empty(info.get("baseRefName")),
        "headBranch": nullable_string_or_empty(info.get("headRefName")),
        "headSha": string_or(info.get("headRefOid"), ""),
        "additions": count_or_zero("additions"),
        "deletions": count_or_zero("deletions"),
        "changedFiles": count_or_zero("changedFiles"),
        "mergeable": truthy_or_null("mergeable"),
        "mergeStateStatus": truthy_or_null("mergeStateStatus"),
        "reviewDecision": truthy_or_null("reviewDecision"),
        "checks": checks,
        "labels": labels,
        "reviewRequests": review_requests,
        "createdAt": truthy_or_null("createdAt"),
        "updatedAt": truthy_or_null("updatedAt"),
        "comments": comments,
        "reviews": reviews,
        "files": files,
        "commits": commits,
    });
    Ok(json!({
        "repo": context.repo,
        "gitRoot": crate::state::display_path(&context.git_root),
        "number": number.parse::<u64>().unwrap_or(0),
        "pr": pr,
        "diff": diff,
        "truncated": truncated,
        "diffError": diff_error,
        "inlineComments": inline_comments,
        "reviewThreads": review_threads,
        "repoLabels": repo_labels,
        "apiErrors": api_errors,
        "rateLimited": rate_limited,
        "rateLimitResetAt": rate_limit_reset_at,
        "inlineCommentsTruncated": inline_comments_truncated,
        "repoLabelsTruncated": repo_labels_truncated,
        "reviewThreadsTruncated": review_threads_truncated,
    }))
}

async fn issue_details(state: &AppState, query: &Query) -> ApiResult<Value> {
    let number = parse_detail_number(query.get("number"), "INVALID_ISSUE", "Issue 编号不合法")?;
    let context = project_github_context(state, query.get("path").map(String::as_str)).await?;
    let full_name = context
        .repo
        .get("fullName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let program = read_gh_program(state.config.gh_program.as_deref());
    let args: Vec<String> = vec![
        "issue".into(),
        "view".into(),
        number.clone(),
        "-R".into(),
        full_name.clone(),
        "--json".into(),
        "number,title,state,stateReason,author,labels,assignees,body,createdAt,updatedAt,url,comments"
            .into(),
    ];
    let labels_endpoint = format!("repos/{full_name}/labels");
    let (issue_result, labels_result) = tokio::join!(
        process::capture(&program, &args, &context.git_root, None, 30),
        fetch_github_rest_list(&context.git_root, &program, &labels_endpoint)
    );
    let captured = match issue_result {
        Ok(result) if result.code == 0 => result,
        Ok(result) => {
            let (detail, limited, reset) = github_failure(
                &context.git_root,
                &program,
                &result.stderr,
                &result.stdout,
                "",
            )
            .await;
            return Err(ApiError::new(
                502,
                if limited {
                    "RATE_LIMITED"
                } else {
                    "ISSUE_VIEW_FAILED"
                },
                format!(
                    "读取 Issue 失败：{}",
                    github_failure_text(&detail, limited, &reset)
                ),
            ));
        }
        Err(error) => {
            let source = error.body.error.clone();
            let (detail, limited, reset) =
                github_failure(&context.git_root, &program, "", "", &source).await;
            return Err(ApiError::new(
                502,
                if limited {
                    "RATE_LIMITED"
                } else {
                    "ISSUE_VIEW_FAILED"
                },
                format!(
                    "读取 Issue 失败：{}",
                    github_failure_text(&detail, limited, &reset)
                ),
            ));
        }
    };
    let info: Value = serde_json::from_str(&captured.stdout).map_err(|_| {
        ApiError::new(
            502,
            "ISSUE_VIEW_FAILED",
            "读取 Issue 失败：无法解析 gh 输出",
        )
    })?;
    let (repo_labels, repo_labels_truncated) = match labels_result {
        Ok((items, truncated)) => (
            pick_names(Some(&Value::Array(items)), usize::MAX),
            truncated,
        ),
        Err(_) => (Vec::new(), false),
    };
    let issue_number = info
        .get("number")
        .and_then(|value| finite_number(Some(value)))
        .map(|value| json!(value as i64))
        .unwrap_or_else(|| json!(number.parse::<u64>().unwrap_or(0)));
    let issue = json!({
        "number": issue_number,
        "title": string_or(info.get("title"), ""),
        "state": string_or(info.get("state"), ""),
        "stateReason": nullable_string(info.get("stateReason")),
        "author": info.get("author").and_then(|value| value.get("login")).and_then(Value::as_str).unwrap_or(""),
        "authorName": info.get("author").and_then(|value| value.get("name")).and_then(Value::as_str).unwrap_or(""),
        "labels": pick_names(info.get("labels"), 30),
        "assignees": pick_names(info.get("assignees"), 20),
        "body": string_or(info.get("body"), "").chars().take(30000).collect::<String>(),
        "createdAt": nullable_string(info.get("createdAt")),
        "updatedAt": nullable_string(info.get("updatedAt")),
        "url": string_or(info.get("url"), ""),
        "comments": info.get("comments").and_then(Value::as_array).into_iter().flatten().filter_map(normalize_comment).take(50).collect::<Vec<_>>(),
    });
    Ok(json!({
        "repo": context.repo,
        "gitRoot": crate::state::display_path(&context.git_root),
        "number": number.parse::<u64>().unwrap_or(0),
        "issue": issue,
        "repoLabels": repo_labels,
        "repoLabelsTruncated": repo_labels_truncated,
    }))
}

fn normalize_workflow_job(job: &Value) -> Option<Value> {
    let object = job.as_object()?;
    let steps: Vec<Value> = object
        .get("steps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|step| {
            let number = step
                .get("number")
                .and_then(|value| finite_number(Some(value)))
                .unwrap_or(0.0);
            json!({
                "number": json_number(number),
                "name": string_or(step.get("name"), ""),
                "status": string_or(step.get("status"), ""),
                "conclusion": step.get("conclusion").cloned().unwrap_or(Value::Null),
                "startedAt": nullable_string(step.get("startedAt")),
                "completedAt": nullable_string(step.get("completedAt")),
            })
        })
        .filter(|step| {
            step.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| !name.is_empty())
        })
        .take(100)
        .collect();
    Some(json!({
        "id": object.get("databaseId").cloned().unwrap_or(Value::Null),
        "name": string_or(object.get("name"), ""),
        "status": string_or(object.get("status"), ""),
        "conclusion": object.get("conclusion").cloned().unwrap_or(Value::Null),
        "startedAt": nullable_string(object.get("startedAt")),
        "completedAt": nullable_string(object.get("completedAt")),
        "steps": steps,
    }))
}

async fn run_details(state: &AppState, query: &Query) -> ApiResult<Value> {
    let id = query
        .get("id")
        .map(|value| value.trim())
        .unwrap_or("")
        .to_string();
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid("INVALID_RUN", "Actions 运行 ID 不合法"));
    }
    let context = project_github_context(state, query.get("path").map(String::as_str)).await?;
    let full_name = context
        .repo
        .get("fullName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let program = read_gh_program(state.config.gh_program.as_deref());
    let args: Vec<String> = vec![
        "run".into(),
        "view".into(),
        id.clone(),
        "-R".into(),
        full_name.clone(),
        "--json".into(),
        "databaseId,name,workflowName,displayTitle,status,conclusion,headBranch,headSha,event,createdAt,updatedAt,url,jobs"
            .into(),
    ];
    let captured = match process::capture(&program, &args, &context.git_root, None, 45).await {
        Ok(result) if result.code == 0 => result,
        Ok(result) => {
            let (detail, limited, reset) = github_failure(
                &context.git_root,
                &program,
                &result.stderr,
                &result.stdout,
                "",
            )
            .await;
            return Err(ApiError::new(
                502,
                if limited {
                    "RATE_LIMITED"
                } else {
                    "RUN_VIEW_FAILED"
                },
                format!(
                    "读取 Actions 运行失败：{}",
                    github_failure_text(&detail, limited, &reset)
                ),
            ));
        }
        Err(error) => {
            let source = error.body.error.clone();
            let (detail, limited, reset) =
                github_failure(&context.git_root, &program, "", "", &source).await;
            return Err(ApiError::new(
                502,
                if limited {
                    "RATE_LIMITED"
                } else {
                    "RUN_VIEW_FAILED"
                },
                format!(
                    "读取 Actions 运行失败：{}",
                    github_failure_text(&detail, limited, &reset)
                ),
            ));
        }
    };
    let info: Value = serde_json::from_str(&captured.stdout).map_err(|_| {
        ApiError::new(
            502,
            "RUN_VIEW_FAILED",
            "读取 Actions 运行失败：无法解析 gh 输出",
        )
    })?;
    let jobs: Vec<Value> = info
        .get("jobs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(normalize_workflow_job)
        .take(50)
        .collect();
    let conclusion = info.get("conclusion").and_then(Value::as_str).unwrap_or("");
    let failed_conclusion = matches!(
        conclusion,
        "failure" | "timed_out" | "startup_failure" | "action_required"
    );
    let failed_job = jobs.iter().any(|job| {
        matches!(
            job.get("conclusion").and_then(Value::as_str),
            Some("failure" | "timed_out" | "cancelled")
        )
    });
    let mut failed_log = String::new();
    let mut log_truncated = false;
    let mut log_error: Option<String> = None;
    if failed_conclusion || failed_job {
        let log_args: Vec<String> = vec![
            "run".into(),
            "view".into(),
            id.clone(),
            "-R".into(),
            full_name.clone(),
            "--log-failed".into(),
        ];
        match process::capture(&program, &log_args, &context.git_root, None, 60).await {
            Ok(result) if result.code == 0 => {
                let (text, truncated) = truncate_utf8(&result.stdout, 256 * 1024);
                failed_log = text;
                log_truncated = truncated;
            }
            Ok(result) => {
                log_error = Some(failure_detail(&result.stderr, &result.stdout));
            }
            Err(error) => {
                log_error = Some(error.body.error.clone());
            }
        }
    }
    let run_id = info.get("databaseId").cloned().unwrap_or_else(|| json!(id));
    let workflow = {
        let workflow = info
            .get("workflowName")
            .and_then(Value::as_str)
            .unwrap_or("");
        if workflow.is_empty() {
            let name = info.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() {
                "Workflow".to_string()
            } else {
                name.to_string()
            }
        } else {
            workflow.to_string()
        }
    };
    let action_run = json!({
        "id": run_id,
        "workflow": workflow,
        "name": string_or(info.get("name"), ""),
        "title": string_or(info.get("displayTitle"), ""),
        "status": string_or(info.get("status"), ""),
        "conclusion": nullable_string(info.get("conclusion")),
        "branch": string_or(info.get("headBranch"), ""),
        "sha": string_or(info.get("headSha"), ""),
        "event": string_or(info.get("event"), ""),
        "createdAt": nullable_string(info.get("createdAt")),
        "updatedAt": nullable_string(info.get("updatedAt")),
        "url": string_or(info.get("url"), ""),
        "jobs": jobs,
    });
    let log_available = !failed_log.trim().is_empty();
    Ok(json!({
        "repo": context.repo,
        "gitRoot": crate::state::display_path(&context.git_root),
        "id": id,
        "run": action_run,
        "failedLog": failed_log,
        "logTruncated": log_truncated,
        "logError": log_error,
        "logAvailable": log_available,
    }))
}

async fn notifications(state: &AppState, query: &Query) -> ApiResult<Value> {
    let count = clamp_limit(query.get("limit").map(String::as_str), 20, 50);
    let root = state.config.cwd.as_path();
    let program = read_gh_program(state.config.gh_program.as_deref());
    let auth = gh_auth(root, &program).await;
    if !auth.authenticated {
        return Ok(json!({
            "available": auth.available,
            "authenticated": false,
            "reason": if auth.reason.is_empty() { "未登录 GitHub CLI".into() } else { auth.reason },
            "notifications": [],
            "unreadCount": 0,
            "error": Value::Null,
            "checkedAt": now_ms(),
        }));
    }
    let args = vec![
        "api".to_string(),
        format!("notifications?all=false&per_page={count}"),
    ];
    match process::capture(&program, &args, root, None, 20).await {
        Ok(result) if result.code == 0 => match serde_json::from_str::<Value>(&result.stdout) {
            Ok(value) => {
                let notifications: Vec<Value> = value
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(normalize_notification)
                    .take(count)
                    .collect();
                let unread = notifications
                    .iter()
                    .filter(|item| item["unread"] == true)
                    .count();
                Ok(json!({
                    "available": true,
                    "authenticated": true,
                    "notifications": notifications,
                    "unreadCount": unread,
                    "error": Value::Null,
                    "checkedAt": now_ms(),
                }))
            }
            Err(error) => {
                let (detail, limited, reset) = github_failure(
                    root,
                    &program,
                    "",
                    "",
                    &format!("读取 GitHub 通知失败：{error}"),
                )
                .await;
                Ok(json!({
                    "available": true,
                    "authenticated": true,
                    "notifications": [],
                    "unreadCount": 0,
                    "error": format!("读取 GitHub 通知失败：{}", github_failure_text(&detail, limited, &reset)),
                    "code": if limited { "RATE_LIMITED" } else { "GITHUB_API_FAILED" },
                    "rateLimited": limited,
                    "rateLimitResetAt": reset,
                    "checkedAt": now_ms(),
                }))
            }
        },
        Ok(result) => {
            let (detail, limited, reset) =
                github_failure(root, &program, &result.stderr, &result.stdout, "未知错误").await;
            Ok(json!({
                "available": true,
                "authenticated": true,
                "notifications": [],
                "unreadCount": 0,
                "error": format!("读取 GitHub 通知失败：{}", github_failure_text(&detail, limited, &reset)),
                "code": if limited { "RATE_LIMITED" } else { "GITHUB_API_FAILED" },
                "rateLimited": limited,
                "rateLimitResetAt": reset,
                "checkedAt": now_ms(),
            }))
        }
        Err(error) => {
            let source = error.body.error.clone();
            let (detail, limited, reset) = github_failure(root, &program, "", "", &source).await;
            Ok(json!({
                "available": true,
                "authenticated": true,
                "notifications": [],
                "unreadCount": 0,
                "error": format!("读取 GitHub 通知失败：{}", github_failure_text(&detail, limited, &reset)),
                "code": if limited { "RATE_LIMITED" } else { "GITHUB_API_FAILED" },
                "rateLimited": limited,
                "rateLimitResetAt": reset,
                "checkedAt": now_ms(),
            }))
        }
    }
}
async fn repositories(state: &AppState, query: &Query) -> ApiResult<Value> {
    let root = state.config.cwd.as_path();
    let program = read_gh_program(state.config.gh_program.as_deref());
    let search_query = query.get("q").map(|value| value.trim()).unwrap_or("");
    if !search_query.is_empty() {
        if search_query.chars().count() > 200
            || search_query
                .chars()
                .any(|character| (character as u32) <= 0x1f || character == '\u{7f}')
        {
            return Err(invalid(
                "INVALID_QUERY",
                "搜索关键词不能为空且最多 200 个字符",
            ));
        }
        let sort = query.get("sort").map(|value| value.trim()).unwrap_or("");
        if !sort.is_empty() && !["stars", "updated"].contains(&sort) {
            return Err(invalid("INVALID_SORT", "不支持的 GitHub 仓库排序方式"));
        }
        let auth = gh_auth(root, &program).await;
        let sort_label = if sort.is_empty() { "best-match" } else { sort };
        if !auth.authenticated {
            return Ok(json!({
                "available": auth.available,
                "authenticated": false,
                "reason": auth.reason,
                "query": search_query,
                "sort": sort_label,
                "repos": [],
            }));
        }
        let count = clamp_limit(query.get("limit").map(String::as_str), 30, 50);
        let mut args: Vec<String> = vec![
            "search".into(),
            "repos".into(),
            "--limit".into(),
            count.to_string(),
            "--json".into(),
            "fullName,description,isPrivate,updatedAt,language,url,stargazersCount,owner,name"
                .into(),
        ];
        if !sort.is_empty() {
            args.extend([
                "--sort".into(),
                sort.into(),
                "--order".into(),
                "desc".into(),
            ]);
        }
        args.extend(["--".into(), search_query.to_string()]);
        let response = match process::capture(&program, &args, root, None, 30).await {
            Ok(result) if result.code == 0 => match serde_json::from_str::<Value>(&result.stdout) {
                Ok(value) => {
                    let repos: Vec<Value> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(normalize_search_repo_item)
                        .collect();
                    json!({
                        "available": true,
                        "authenticated": true,
                        "query": search_query,
                        "sort": sort_label,
                        "repos": repos,
                    })
                }
                Err(_) => json!({
                    "available": true,
                    "authenticated": true,
                    "query": search_query,
                    "sort": sort_label,
                    "repos": [],
                    "error": "无法解析 GitHub 仓库搜索结果",
                }),
            },
            Ok(result) => {
                let detail = failure_detail(&result.stderr, &result.stdout);
                json!({
                    "available": true,
                    "authenticated": true,
                    "query": search_query,
                    "sort": sort_label,
                    "repos": [],
                    "error": format!("搜索 GitHub 仓库失败：{detail}"),
                })
            }
            Err(error) => json!({
                "available": true,
                "authenticated": true,
                "query": search_query,
                "sort": sort_label,
                "repos": [],
                "error": format!("搜索 GitHub 仓库失败：{}", error.body.error),
            }),
        };
        return Ok(response);
    }
    let auth = gh_auth(root, &program).await;
    if !auth.authenticated {
        return Ok(json!({
            "available": auth.available,
            "authenticated": false,
            "reason": auth.reason,
            "repos": [],
        }));
    }
    let count = clamp_limit(query.get("limit").map(String::as_str), 60, 100);
    let args: Vec<String> = vec![
        "repo".into(),
        "list".into(),
        "--limit".into(),
        count.to_string(),
        "--json".into(),
        "nameWithOwner,description,isPrivate,updatedAt,primaryLanguage,url".into(),
    ];
    let response = match process::capture(&program, &args, root, None, 30).await {
        Ok(result) if result.code == 0 => match serde_json::from_str::<Value>(&result.stdout) {
            Ok(value) => {
                let mut repos: Vec<Value> = value
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(normalize_repo_item)
                    .collect();
                repos.sort_by(|left, right| {
                    let left = left["updatedAt"].as_str().unwrap_or("");
                    let right = right["updatedAt"].as_str().unwrap_or("");
                    right.cmp(left)
                });
                json!({"available": true, "authenticated": true, "repos": repos})
            }
            Err(_) => json!({
                "available": true,
                "authenticated": true,
                "repos": [],
                "error": "无法解析 GitHub CLI 返回的仓库列表",
            }),
        },
        Ok(result) => {
            let detail = failure_detail(&result.stderr, &result.stdout);
            json!({
                "available": true,
                "authenticated": true,
                "repos": [],
                "error": format!("读取 GitHub 仓库失败：{detail}"),
            })
        }
        Err(error) => json!({
            "available": true,
            "authenticated": true,
            "repos": [],
            "error": format!("读取 GitHub 仓库失败：{}", error.body.error),
        }),
    };
    Ok(response)
}

fn invalid(code: &str, message: &str) -> ApiError {
    ApiError::new(400, code, message)
}
fn repo(raw: &str) -> ApiResult<Value> {
    if raw.len() > 512 || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid("INVALID_REPO", "GitHub 仓库地址无效"));
    }
    let raw = raw.trim_end_matches('/');
    let parts = if let Some(raw) = raw
        .strip_prefix("git@github.com:")
        .or_else(|| raw.strip_prefix("ssh://git@github.com/"))
    {
        raw.to_string()
    } else if raw.contains("://")
        || raw.starts_with("github.com/")
        || raw.starts_with("www.github.com/")
    {
        let url = url::Url::parse(&if raw.contains("://") {
            raw.to_string()
        } else {
            format!("https://{raw}")
        })
        .map_err(|_| invalid("INVALID_REPO", "GitHub 仓库地址无效"))?;
        if !matches!(url.host_str(), Some("github.com" | "www.github.com"))
            || !matches!(url.scheme(), "https" | "http" | "ssh")
            || url.password().is_some()
        {
            return Err(invalid("NOT_GITHUB", "仅支持 github.com 仓库"));
        }
        url.path().trim_matches('/').to_string()
    } else {
        raw.to_string()
    };
    let parts: Vec<_> = parts.split('/').collect();
    if parts.len() != 2 {
        return Err(invalid("INVALID_REPO", "仓库地址应为 owner/repo"));
    }
    let (owner, name) = (parts[0], parts[1]);
    let name = if name.to_lowercase().ends_with(".git") {
        &name[..name.len() - 4]
    } else {
        name
    };
    if owner.is_empty()
        || owner.len() > 39
        || !owner.as_bytes()[0].is_ascii_alphanumeric()
        || !owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || name.is_empty()
        || name.len() > 100
        || matches!(name, "." | "..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(invalid("INVALID_REPO", "GitHub 仓库名称无效"));
    }
    let full = format!("{owner}/{name}");
    Ok(
        json!({"owner":owner,"name":name,"fullName":full,"url":format!("https://github.com/{full}"),"cloneUrl":format!("https://github.com/{full}.git")}),
    )
}
fn content(body: &Value, key: &str, required: bool, max: usize) -> ApiResult<String> {
    let value = text(body, key)?.unwrap_or("").trim();
    if (required && value.is_empty())
        || value.chars().count() > max
        || value.contains('\0')
        || (key == "title" && value.contains(['\r', '\n']))
    {
        return Err(invalid(
            "INVALID_BODY",
            &format!("{key} 内容无效或超过长度限制"),
        ));
    }
    Ok(value.into())
}
fn boolean(body: &Value, key: &str) -> ApiResult<bool> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        _ => Err(invalid("INVALID_ARGUMENTS", &format!("{key} 必须为布尔值"))),
    }
}
fn number(body: &Value, key: &str, max_digits: usize) -> ApiResult<String> {
    let value = match body.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    if value.is_empty()
        || value.len() > max_digits
        || !value.bytes().all(|b| b.is_ascii_digit())
        || value.bytes().all(|b| b == b'0')
    {
        return Err(invalid("INVALID_ARGUMENTS", &format!("{key} 编号无效")));
    }
    if max_digits == 10 && value.parse::<u64>().unwrap_or(u64::MAX) > 1_000_000_000 {
        return Err(invalid("INVALID_ARGUMENTS", "编号过大"));
    }
    Ok(value)
}
fn names(body: &Value, key: &str) -> ApiResult<Vec<String>> {
    let values = match body.get(key) {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(s)) => s.split(',').map(|s| json!(s)).collect(),
        Some(Value::Array(a)) => a.clone(),
        _ => return Err(invalid("INVALID_ARGUMENTS", "列表格式无效")),
    };
    let mut clean = Vec::new();
    for value in values {
        let value = value
            .as_str()
            .ok_or_else(|| invalid("INVALID_ARGUMENTS", "列表成员必须为字符串"))?
            .trim();
        if value.is_empty() {
            continue;
        }
        if value.len() > 100 || value.chars().any(char::is_control) {
            return Err(invalid("INVALID_ARGUMENTS", "列表成员无效"));
        }
        if key.contains("Assignees") {
            if value != "@me"
                && (value.len() > 39
                    || value.starts_with('-')
                    || value.ends_with('-')
                    || value.contains("--")
                    || !value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-'))
            {
                return Err(invalid("INVALID_ASSIGNEE", "指派人无效"));
            }
        } else if key.contains("Reviewers")
            && value != "@copilot"
            && (value.starts_with('-')
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b)))
        {
            return Err(invalid("INVALID_REVIEWER", "审查人无效"));
        }
        if !clean.iter().any(|s| s == value) {
            clean.push(value.to_string());
        }
    }
    if clean.len() > if key.contains("Assignees") { 10 } else { 20 } {
        return Err(invalid("INVALID_ARGUMENTS", "列表成员过多"));
    }
    Ok(clean)
}
struct Invocation {
    args: Vec<String>,
    input: Option<Value>,
    result: Value,
}
fn invocation(action: &str, body: &Value, repository: &str) -> ApiResult<Invocation> {
    let mut args = Vec::<String>::new();
    let mut input = None;
    let mut result = json!({"ok":true,"repo":repository});
    if action == "pr/thread/resolve" {
        let thread = content(body, "threadId", true, 128)?;
        if thread.len() < 4
            || !thread
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_=-".contains(&b))
            || !body["resolved"].is_boolean()
        {
            return Err(invalid("INVALID_THREAD", "审阅线程参数无效"));
        }
        let resolved = boolean(body, "resolved")?;
        let mutation = if resolved {
            "resolveReviewThread"
        } else {
            "unresolveReviewThread"
        };
        let query = format!(
            "mutation($threadId:ID!){{{mutation}(input:{{threadId:$threadId}}){{thread{{id isResolved}}}}}}"
        );
        args = vec!["api".into(), "graphql".into(), "--input".into(), "-".into()];
        input = Some(json!({"query":query,"variables":{"threadId":thread}}));
        result["threadId"] = json!(thread);
        result["resolved"] = json!(resolved);
    } else if action == "pr/comment/reply" {
        let pr = number(body, "number", 10)?;
        let comment = number(body, "commentId", 16)?;
        if comment.parse::<u64>().unwrap_or(u64::MAX) > 1_000_000_000_000_000 {
            return Err(invalid("INVALID_COMMENT", "评论 ID 无效"));
        }
        args = vec![
            "api".into(),
            "--method".into(),
            "POST".into(),
            format!("repos/{repository}/pulls/{pr}/comments/{comment}/replies"),
            "--input".into(),
            "-".into(),
        ];
        input = Some(json!({"body":content(body,"body",true,10000)?}));
        result["number"] = json!(pr.parse::<u64>().unwrap());
        result["commentId"] = json!(comment.parse::<u64>().unwrap());
    } else if action.starts_with("run/") {
        let id = number(body, "id", 20)?;
        args.extend([
            "run".into(),
            if action == "run/cancel" {
                "cancel"
            } else if action == "run/rerun" {
                "rerun"
            } else {
                return Err(ApiError::not_found());
            }
            .into(),
            id.clone(),
        ]);
        result["id"] = json!(id);
        if action == "run/cancel" {
            let force = boolean(body, "force")?;
            if force {
                args.push("--force".into());
            }
            result["forced"] = json!(force);
        } else {
            let failed = boolean(body, "failedOnly")?;
            if failed {
                args.push("--failed".into());
            }
            result["failedOnly"] = json!(failed);
        }
    } else {
        let (kind, operation) = action.split_once('/').ok_or_else(ApiError::not_found)?;
        if !matches!(kind, "pr" | "issue") {
            return Err(ApiError::not_found());
        }
        let id = if operation == "create" {
            String::new()
        } else {
            number(body, "number", 10)?
        };
        if !id.is_empty() {
            result["number"] = json!(id.parse::<u64>().unwrap());
        }
        args.push(kind.into());
        match operation {
            "create" => {
                args.extend([
                    "create".into(),
                    "--title".into(),
                    content(body, "title", true, 256)?,
                    "--body".into(),
                    content(body, "body", false, 20000)?,
                ]);
                if kind == "pr" {
                    let base = content(body, "base", false, 200)?;
                    if !base.is_empty() {
                        if base.starts_with('-')
                            || base.contains("..")
                            || !base
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
                        {
                            return Err(invalid("INVALID_BRANCH", "目标分支无效"));
                        }
                        args.extend(["--base".into(), base]);
                    }
                    if boolean(body, "draft")? {
                        args.push("--draft".into());
                    }
                }
            }
            "comment" if kind == "pr" => {
                let mut draft = body.clone();
                draft["path"] = body["file"].clone();
                let mut comment = review_comment(&draft)?;
                let commit = content(body, "commitId", false, 40)?;
                if !commit.is_empty()
                    && (commit.len() < 7 || !commit.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err(invalid("INVALID_COMMIT", "commitId 无效"));
                }
                comment["commit_id"] = json!(commit);
                result["path"] = comment["path"].clone();
                result["line"] = comment["line"].clone();
                result["side"] = comment["side"].clone();
                if let Some(start) = comment.get("start_line") {
                    result["startLine"] = start.clone();
                    result["startSide"] = comment["start_side"].clone();
                }
                args = vec![
                    "api".into(),
                    "--method".into(),
                    "POST".into(),
                    format!("repos/{repository}/pulls/{id}/comments"),
                    "--input".into(),
                    "-".into(),
                ];
                input = Some(comment);
            }
            "comment" if kind == "issue" => {
                args.extend([
                    "comment".into(),
                    id,
                    "--body".into(),
                    content(body, "body", true, 20000)?,
                ]);
            }
            "state" => {
                let state = text(body, "state")?.unwrap_or("");
                let action = match state {
                    "close" | "closed" => "close",
                    "reopen" | "open" => "reopen",
                    _ => return Err(invalid("INVALID_STATE", "状态操作无效")),
                };
                let delete = boolean(body, "deleteBranch")?;
                if delete && action == "reopen" {
                    return Err(invalid("INVALID_DELETE_BRANCH", "重新打开时不能删除分支"));
                }
                args.extend([action.into(), id]);
                if kind == "pr" {
                    if delete {
                        args.push("--delete-branch".into());
                    }
                    result["deleteBranch"] = json!(delete);
                } else {
                    let comment = content(body, "comment", false, 20000)?;
                    if !comment.is_empty() {
                        args.extend(["--comment".into(), comment]);
                    }
                }
                result["state"] = json!(if action == "close" { "closed" } else { "open" });
            }
            "draft" if kind == "pr" => {
                if !body["draft"].is_boolean() {
                    return Err(invalid("INVALID_DRAFT", "draft 必须为布尔值"));
                }
                let draft = boolean(body, "draft")?;
                args.extend(["ready".into(), id]);
                if draft {
                    args.push("--undo".into());
                }
                result["draft"] = json!(draft);
            }
            "checkout" if kind == "pr" => {
                args.extend(["checkout".into(), id]);
            }
            "merge" if kind == "pr" => {
                let method = text(body, "method")?
                    .filter(|s| !s.is_empty())
                    .unwrap_or("merge");
                if !["merge", "squash", "rebase"].contains(&method) {
                    return Err(invalid("INVALID_MERGE_METHOD", "合并方式无效"));
                }
                args.extend(["merge".into(), id, format!("--{method}")]);
                let delete = boolean(body, "deleteBranch")?;
                if delete {
                    args.push("--delete-branch".into());
                }
                result["method"] = json!(method);
                result["deleteBranch"] = json!(delete);
            }
            "edit" => {
                args.extend(["edit".into(), id]);
                let mut operations = json!({});
                let mut changed = false;
                if kind == "issue" {
                    for (key, max) in [("title", 256), ("body", 20000)] {
                        if body.get(key).is_some() {
                            let value = content(body, key, key == "title", max)?;
                            args.extend([format!("--{key}"), value.clone()]);
                            result[key] = json!(value);
                            changed = true;
                        }
                    }
                }
                let keys = if kind == "issue" {
                    [
                        "addLabels",
                        "removeLabels",
                        "addAssignees",
                        "removeAssignees",
                    ]
                } else {
                    [
                        "addLabels",
                        "removeLabels",
                        "addReviewers",
                        "removeReviewers",
                    ]
                };
                for key in keys {
                    let values = names(body, key)?;
                    let flag = match key {
                        "addLabels" => "--add-label",
                        "removeLabels" => "--remove-label",
                        "addAssignees" => "--add-assignee",
                        "removeAssignees" => "--remove-assignee",
                        "addReviewers" => "--add-reviewer",
                        _ => "--remove-reviewer",
                    };
                    for value in &values {
                        args.extend([flag.into(), value.clone()]);
                        changed = true;
                    }
                    operations[key] = json!(values);
                }
                if !changed {
                    return Err(invalid("INVALID_EDIT", "没有指定修改内容"));
                }
                result["operations"] = operations;
            }
            "review" if kind == "pr" => {
                let action = text(body, "action")?.unwrap_or("");
                let event = match action {
                    "comment" => "COMMENT",
                    "approve" => "APPROVE",
                    "request-changes" => "REQUEST_CHANGES",
                    _ => return Err(invalid("INVALID_ACTION", "审查操作无效")),
                };
                let review_body = content(body, "body", false, 20000)?;
                let comments = match body.get("comments") {
                    None => Vec::new(),
                    Some(Value::Array(a)) if a.len() <= 50 => a
                        .iter()
                        .map(review_comment)
                        .collect::<ApiResult<Vec<_>>>()?,
                    _ => return Err(invalid("INVALID_COMMENTS", "行内评论无效")),
                };
                if comments.is_empty() && action != "approve" && review_body.is_empty() {
                    return Err(invalid("INVALID_BODY", "审查内容不能为空"));
                }
                result["action"] = json!(action);
                result["commentCount"] = json!(comments.len());
                if comments.is_empty() {
                    args.extend(["review".into(), id, format!("--{action}")]);
                    if !review_body.is_empty() {
                        args.extend(["--body".into(), review_body]);
                    }
                } else {
                    let mut payload = json!({"event":event,"body":review_body,"comments":comments});
                    let commit = content(body, "commitId", false, 64)?;
                    if !commit.is_empty() {
                        if commit.len() < 7 || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return Err(invalid("INVALID_COMMIT", "commitId 无效"));
                        }
                        payload["commit_id"] = json!(commit);
                    }
                    args = vec![
                        "api".into(),
                        "--method".into(),
                        "POST".into(),
                        format!("repos/{repository}/pulls/{id}/reviews"),
                        "--input".into(),
                        "-".into(),
                    ];
                    input = Some(payload);
                }
            }
            _ => return Err(ApiError::not_found()),
        }
    }
    if input.is_none() {
        args.extend(["-R".into(), repository.into()]);
    }
    Ok(Invocation {
        args,
        input,
        result,
    })
}
fn review_comment(body: &Value) -> ApiResult<Value> {
    let path = content(body, "path", true, 4096)?;
    if path.starts_with(['/', '\\'])
        || path.contains('\\')
        || path.contains(':')
        || path.split('/').any(|p| matches!(p, "" | "." | ".."))
        || path.chars().any(char::is_control)
    {
        return Err(invalid("INVALID_FILE", "评论文件路径无效"));
    }
    let line = body["line"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 1_000_000)
        .ok_or_else(|| invalid("INVALID_LINE", "评论行号无效"))?;
    let side = text(body, "side")?.unwrap_or("RIGHT");
    if !["LEFT", "RIGHT"].contains(&side) {
        return Err(invalid("INVALID_SIDE", "评论侧无效"));
    }
    let mut comment =
        json!({"path":path,"line":line,"side":side,"body":content(body,"body",true,20000)?});
    if let Some(start) = body.get("startLine").filter(|v| !v.is_null()) {
        let start = start
            .as_u64()
            .filter(|s| *s > 0 && *s <= line)
            .ok_or_else(|| invalid("INVALID_LINE", "起始行号无效"))?;
        let start_side = text(body, "startSide")?.unwrap_or(side);
        if !["LEFT", "RIGHT"].contains(&start_side) {
            return Err(invalid("INVALID_SIDE", "评论侧无效"));
        }
        comment["start_line"] = json!(start);
        comment["start_side"] = json!(start_side);
    }
    Ok(comment)
}
async fn gh(root: &Path, args: &[String], input: Option<&Value>) -> ApiResult<String> {
    let input = input.map(Value::to_string);
    let result = process::capture(
        &std::env::var("AGENTSPLIT_GH").unwrap_or_else(|_| "gh".into()),
        args,
        root,
        input.as_deref(),
        90,
    )
    .await?;
    if result.code != 0 {
        let detail = result.stderr.chars().take(1500).collect::<String>();
        let auth = detail.contains("gh auth login") || detail.contains("not logged");
        return Err(ApiError::new(
            if auth { 401 } else { 502 },
            if auth {
                "GH_AUTH_REQUIRED"
            } else {
                "GITHUB_COMMAND_FAILED"
            },
            detail,
        ));
    }
    Ok(result.stdout)
}
static OWNER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$").unwrap());
static NAME_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,100}$").unwrap());
static SSH_REMOTE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:ssh://)?git@github\.com[:/]([^/]+)/([^/]+)/?$").unwrap());
static URL_SCHEME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").unwrap());
static GITHUB_HOST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:www\.)?github\.com/").unwrap());
static AUTH_HINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)auth|login|permission|401|403").unwrap());
static GIT_TRACKING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.+?)\.\.\.(\S+)(?: \[(.+)\])?$").expect("git tracking header pattern")
});
static GIT_AHEAD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"ahead (\d+)").expect("git ahead pattern"));
static GIT_BEHIND_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"behind (\d+)").expect("git behind pattern"));
static SCP_REMOTE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([^@\s]+)@([^:\s]+:)(.*)$").expect("scp remote pattern"));
static CREDENTIAL_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^([a-z][a-z0-9+.-]*://)[^/]*@").expect("credential prefix pattern")
});

fn normalize_repo_parts(owner: &str, raw_name: &str) -> ApiResult<Value> {
    let clean_owner = owner.trim();
    let mut clean_name = raw_name.trim().to_string();
    if clean_name.to_lowercase().ends_with(".git") {
        clean_name.truncate(clean_name.len() - 4);
    }
    if !OWNER_RE.is_match(clean_owner) {
        return Err(invalid(
            "INVALID_REPO",
            &format!(
                "GitHub 用户名不合法：{}",
                if clean_owner.is_empty() {
                    "（空）"
                } else {
                    clean_owner
                }
            ),
        ));
    }
    if !NAME_RE.is_match(&clean_name) || matches!(clean_name.as_str(), "." | "..") {
        return Err(invalid(
            "INVALID_REPO",
            &format!(
                "GitHub 仓库名不合法：{}",
                if clean_name.is_empty() {
                    "（空）"
                } else {
                    &clean_name
                }
            ),
        ));
    }
    let full = format!("{clean_owner}/{clean_name}");
    Ok(json!({
        "owner": clean_owner,
        "name": clean_name,
        "fullName": full,
        "url": format!("https://github.com/{full}"),
        "cloneUrl": format!("https://github.com/{full}.git"),
    }))
}

/// Parse https(s)/ssh GitHub URLs, `git@github.com:owner/repo.git`, `github.com/owner/repo`
/// or the `owner/repo` shorthand. Only the repository root is accepted.
pub(crate) fn parse_github_repo(input: &str) -> ApiResult<Value> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err(invalid(
            "INVALID_REPO",
            "请输入 GitHub 仓库地址或 owner/repo",
        ));
    }
    if raw.encode_utf16().count() > 512
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(invalid("INVALID_REPO", "GitHub 仓库地址格式不正确"));
    }
    if let Some(captures) = SSH_REMOTE_RE.captures(raw) {
        let owner = captures.get(1).map(|value| value.as_str()).unwrap_or("");
        let name = captures.get(2).map(|value| value.as_str()).unwrap_or("");
        return normalize_repo_parts(owner, name);
    }
    if URL_SCHEME_RE.is_match(raw) || GITHUB_HOST_RE.is_match(raw) {
        let parsed = url::Url::parse(&if raw.contains("://") {
            raw.to_string()
        } else {
            format!("https://{raw}")
        })
        .map_err(|_| invalid("INVALID_REPO", "GitHub 仓库地址格式不正确"))?;
        let host = parsed.host_str().unwrap_or("").to_lowercase();
        if host != "github.com" && host != "www.github.com" {
            return Err(invalid("INVALID_REPO", "仅支持 github.com 仓库"));
        }
        let trimmed = parsed.path().trim_matches('/');
        let parts: Vec<&str> = trimmed.split('/').collect();
        if parts.len() != 2 || parts.iter().any(|part| part.is_empty()) {
            return Err(invalid(
                "INVALID_REPO",
                "仓库地址应形如 https://github.com/owner/repo（不支持子路径）",
            ));
        }
        return normalize_repo_parts(parts[0], parts[1]);
    }
    if raw.contains(':') || raw.contains('@') {
        return Err(invalid("INVALID_REPO", "GitHub 仓库地址格式不正确"));
    }
    let parts: Vec<&str> = raw.trim_matches('/').split('/').collect();
    if parts.len() != 2 {
        return Err(invalid(
            "INVALID_REPO",
            "请输入 owner/repo 或完整 GitHub 仓库地址",
        ));
    }
    normalize_repo_parts(parts[0], parts[1])
}

fn string_field(body: &Value, key: &str) -> String {
    match body.get(key) {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => crate::task_execution::js_string(Some(other)).unwrap_or_default(),
    }
}

fn expand_home(raw: &str, home: &Path) -> String {
    let value = raw.trim();
    if value.is_empty() {
        return String::new();
    }
    if value == "~" {
        return home.to_string_lossy().to_string();
    }
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        return crate::session_usage::resolve_path(&home.join(rest))
            .to_string_lossy()
            .to_string();
    }
    crate::session_usage::resolve_path(Path::new(value))
        .to_string_lossy()
        .to_string()
}

fn target_exists_error(target: &Path) -> ApiError {
    let mut error = ApiError::new(
        409,
        "TARGET_EXISTS",
        format!("目标目录已存在：{}", target.display()),
    );
    error.body.details = Some(json!({"existingPath": target.to_string_lossy()}));
    error
}

fn clone_failure_detail(stderr: &str, stdout: &str) -> String {
    let raw = if !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let lines: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let detail = if lines.is_empty() {
        "未知错误".to_string()
    } else {
        lines[lines.len().saturating_sub(4)..].join(" | ")
    };
    detail.chars().take(600).collect()
}

async fn gh_authenticated(state: &AppState) -> bool {
    match process::capture(
        &gh_program(),
        &["auth".into(), "status".into()],
        &state.config.cwd,
        None,
        10,
    )
    .await
    {
        Ok(result) => result.code == 0,
        Err(_) => false,
    }
}

async fn clone_repo(state: &AppState, body: &Value) -> ApiResult<Value> {
    let repo = parse_github_repo(&string_field(body, "repo"))?;
    let home = dirs::home_dir().unwrap_or_else(|| state.config.home.clone());
    let raw_dir = string_field(body, "dir").trim().to_string();
    let parent = if raw_dir.is_empty() {
        crate::session_usage::resolve_path(&home.join("projects"))
    } else {
        let expanded = expand_home(&raw_dir, &home);
        crate::session_usage::resolve_path(Path::new(&expanded))
    };
    let raw_name = string_field(body, "name").trim().to_string();
    let folder = if raw_name.is_empty() {
        repo["name"].as_str().unwrap_or("").to_string()
    } else {
        raw_name
    };
    if !NAME_RE.is_match(&folder) || matches!(folder.as_str(), "." | "..") {
        return Err(invalid(
            "INVALID_NAME",
            &format!("目标文件夹名不合法：{folder}"),
        ));
    }
    let target = crate::session_usage::resolve_path(&parent.join(&folder));
    if target.parent() != Some(parent.as_path()) {
        return Err(invalid("INVALID_DIR", "目标目录不合法"));
    }
    if let Err(error) = tokio::fs::create_dir_all(&parent).await {
        return Err(invalid(
            "INVALID_DIR",
            &format!("无法创建克隆目录 {}：{error}", parent.display()),
        ));
    }
    match std::fs::symlink_metadata(&target) {
        Ok(_) => return Err(target_exists_error(&target)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(invalid(
                "INVALID_DIR",
                &format!("无法检查目标目录 {}：{error}", target.display()),
            ));
        }
    }
    let mut suffix = uuid::Uuid::new_v4().simple().to_string();
    suffix.truncate(8);
    let staging = parent.join(format!(".{folder}.agentsplit-clone-{suffix}"));
    let authenticated = gh_authenticated(state).await;
    let git = std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into());
    let (method, command, args): (&str, String, Vec<String>) = if authenticated {
        (
            "gh",
            gh_program(),
            vec![
                "repo".into(),
                "clone".into(),
                repo["fullName"].as_str().unwrap_or("").into(),
                staging.to_string_lossy().to_string(),
            ],
        )
    } else {
        (
            "git",
            git,
            vec![
                "clone".into(),
                "--".into(),
                repo["cloneUrl"].as_str().unwrap_or("").into(),
                staging.to_string_lossy().to_string(),
            ],
        )
    };
    match process::capture(&command, &args, &state.config.cwd, None, 180).await {
        Ok(captured) if captured.code == 0 => {}
        Ok(captured) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            let detail = clone_failure_detail(&captured.stderr, &captured.stdout);
            let hint = if method == "gh" && AUTH_HINT_RE.is_match(&detail) {
                "（可运行 gh auth login 检查登录状态）"
            } else {
                ""
            };
            return Err(ApiError::new(
                502,
                "CLONE_FAILED",
                format!("克隆失败：{detail}{hint}"),
            ));
        }
        Err(error) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            match error.body.code.as_deref() {
                Some("COMMAND_UNAVAILABLE") => {
                    let missing = if method == "gh" { "gh" } else { "git" };
                    return Err(ApiError::new(
                        500,
                        "COMMAND_MISSING",
                        format!(
                            "未找到 {missing} 命令，无法克隆仓库。请安装 Git，或安装 GitHub CLI（gh）并运行 gh auth login。"
                        ),
                    ));
                }
                Some("COMMAND_TIMEOUT") => {
                    return Err(ApiError::new(
                        504,
                        "CLONE_TIMEOUT",
                        "克隆超时（180 秒），已清理临时目录",
                    ));
                }
                _ => {
                    return Err(ApiError::new(
                        502,
                        "CLONE_FAILED",
                        format!("克隆失败：{}", error.body.error),
                    ));
                }
            }
        }
    }
    match tokio::fs::metadata(&staging).await {
        Ok(metadata) if metadata.is_dir() => {}
        _ => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(ApiError::new(
                502,
                "CLONE_FAILED",
                "克隆命令已结束，但没有生成仓库目录",
            ));
        }
    }
    match std::fs::symlink_metadata(&target) {
        Ok(_) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(target_exists_error(&target));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(invalid(
                "INVALID_DIR",
                &format!("无法检查目标目录 {}：{error}", target.display()),
            ));
        }
    }
    if let Err(error) = tokio::fs::rename(&staging, &target).await {
        let _ = tokio::fs::remove_dir_all(&staging).await;
        let raw_code = error.raw_os_error();
        if error.kind() == std::io::ErrorKind::AlreadyExists
            || error.kind() == std::io::ErrorKind::PermissionDenied
            || matches!(
                raw_code,
                Some(17) | Some(39) | Some(183) | Some(145) | Some(5)
            )
        {
            return Err(target_exists_error(&target));
        }
        return Err(ApiError::new(
            500,
            "CLONE_FAILED",
            format!("无法将克隆结果移动到 {}：{error}", target.display()),
        ));
    }
    Ok(json!({
        "project": {"name": folder, "path": target.to_string_lossy(), "isGit": true},
        "repo": repo,
        "method": method,
    }))
}

pub(crate) async fn clone_route(
    state: &AppState,
    method: &Method,
    body: &Value,
) -> ApiResult<Output> {
    if *method != Method::POST {
        return Err(ApiError::method_not_allowed("POST"));
    }
    clone_repo(state, body).await.map(created)
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let action = path
        .strip_prefix("/api/github/")
        .ok_or_else(ApiError::not_found)?;
    match (method.as_str(), action) {
        ("GET", "notifications") => return notifications(state, query).await,
        ("GET", "repos") => return repositories(state, query).await,
        ("GET", "issue") => return issue_details(state, query).await,
        ("GET", "run") => return run_details(state, query).await,
        ("GET", "list") => return list_github_items(state, query).await,
        ("GET", "project") => return project_github(state, query).await,
        ("GET", "pr") => return pr_details(state, query).await,
        (_, "notifications" | "repos" | "issue" | "run" | "list" | "project" | "pr") => {
            return Err(ApiError::method_not_allowed("GET"));
        }
        (
            _,
            "notifications/read" | "run/cancel" | "run/rerun" | "pr/comment/reply"
            | "pr/thread/resolve" | "pr/checkout" | "pr/comment" | "pr/create" | "pr/draft"
            | "pr/edit" | "pr/merge" | "pr/review" | "pr/state" | "issue/create" | "issue/comment"
            | "issue/edit" | "issue/state",
        ) => {
            if *method != Method::POST {
                return Err(ApiError::method_not_allowed("POST"));
            }
        }
        _ => return Err(ApiError::not_found()),
    }
    if action == "notifications/read" {
        let id = match body.get("id") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.trim().into(),
            Some(Value::Number(n)) => n.to_string(),
            _ => return Err(invalid("INVALID_NOTIFICATION", "通知 ID 无效")),
        };
        if id.len() > 100
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return Err(invalid("INVALID_NOTIFICATION", "通知 ID 无效"));
        }
        let endpoint = if id.is_empty() {
            "notifications".to_string()
        } else {
            format!("notifications/threads/{id}")
        };
        let output = gh(
            &state.config.cwd,
            &["api".into(), "--method".into(), "PUT".into(), endpoint],
            None,
        )
        .await?;
        return Ok(
            json!({"ok":true,"all":id.is_empty(),"id":if id.is_empty(){Value::Null}else{json!(id)},"output":output.trim().chars().take(1000).collect::<String>()}),
        );
    }
    // Validate the complete mutation before running Git or GitHub processes.
    invocation(action, body, "validation/repository")?;
    let raw = text(body, "path")?
        .or_else(|| query.get("path").map(String::as_str))
        .unwrap_or("");
    let project = agentsplit_projects::resolve_directory(raw, &state.config.cwd)?;
    let root = crate::git::root(&project).await?;
    let mutex = {
        state
            .repository_locks
            .lock()
            .unwrap()
            .entry(root.clone())
            .or_default()
            .clone()
    };
    let _guard = mutex.lock().await;
    let remote = process::capture(
        &std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into()),
        &["remote".into(), "get-url".into(), "origin".into()],
        &root,
        None,
        10,
    )
    .await?;
    if remote.code != 0 {
        return Err(invalid("NO_ORIGIN", "当前工程没有 origin 远程仓库"));
    }
    let repository = repo(remote.stdout.trim())?;
    let mut command = invocation(action, body, repository["fullName"].as_str().unwrap())?;
    if action == "pr/create" {
        let branch = process::capture(
            &std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into()),
            &["branch".into(), "--show-current".into()],
            &root,
            None,
            10,
        )
        .await?;
        if branch.code != 0 || branch.stdout.trim().is_empty() {
            return Err(invalid("DETACHED_HEAD", "当前处于游离 HEAD"));
        }
        command.result["branch"] = json!(branch.stdout.trim());
    }
    if action == "pr/comment" && command.input.as_ref().is_some_and(|p| p["commit_id"] == "") {
        let id = number(body, "number", 10)?;
        let output = gh(
            &root,
            &[
                "pr".into(),
                "view".into(),
                id,
                "-R".into(),
                repository["fullName"].as_str().unwrap().into(),
                "--json".into(),
                "headRefOid".into(),
            ],
            None,
        )
        .await?;
        let parsed: Value = serde_json::from_str(&output)
            .map_err(|_| ApiError::new(502, "PR_HEAD_FAILED", "无法解析 PR 头提交"))?;
        let commit = parsed["headRefOid"]
            .as_str()
            .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| ApiError::new(502, "PR_HEAD_FAILED", "无法获取 PR 头提交"))?;
        command.input.as_mut().unwrap()["commit_id"] = json!(commit);
    }
    let output = gh(&root, &command.args, command.input.as_ref()).await?;
    if action.ends_with("/create") {
        let url = output
            .split_whitespace()
            .find(|s| s.starts_with("https://github.com/"));
        command.result["url"] = url.map(|s| json!(s)).unwrap_or(Value::Null);
    }
    if command.input.is_some() {
        let parsed: Value = serde_json::from_str(&output).map_err(|_| {
            ApiError::new(
                502,
                "GITHUB_INVALID_RESPONSE",
                "GitHub 未返回有效 JSON，操作状态需要核实",
            )
        })?;
        if action == "pr/thread/resolve" {
            if parsed["errors"]
                .as_array()
                .is_some_and(|errors| !errors.is_empty())
            {
                return Err(ApiError::new(
                    502,
                    "PR_THREAD_RESOLVE_FAILED",
                    "GitHub 拒绝了审阅线程变更",
                ));
            }
            let mutation = if body["resolved"] == true {
                "resolveReviewThread"
            } else {
                "unresolveReviewThread"
            };
            let resolved = parsed["data"][mutation]["thread"]["isResolved"]
                .as_bool()
                .ok_or_else(|| {
                    ApiError::new(502, "PR_THREAD_RESOLVE_FAILED", "GitHub 未确认审阅线程变更")
                })?;
            command.result["resolved"] = json!(resolved);
        } else {
            command.result["id"] = parsed["id"].clone();
            command.result["url"] = parsed["html_url"].clone();
        }
    }
    command.result["output"] = json!(output.trim().chars().take(2000).collect::<String>());
    Ok(command.result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn github_read_normalizers_keep_expected_shapes_and_urls() {
        let repo = normalize_repo_item(&json!({
            "nameWithOwner": "octo/demo",
            "description": "demo",
            "isPrivate": false,
            "primaryLanguage": {"name": "Rust"},
            "updatedAt": "2026-01-02T03:04:05Z",
            "url": ""
        }))
        .unwrap();
        assert_eq!(repo["fullName"], "octo/demo");
        assert_eq!(repo["language"], "Rust");
        assert_eq!(repo["url"], "https://github.com/octo/demo");
        assert!(normalize_repo_item(&json!({"nameWithOwner": "bad name/repo"})).is_none());

        let search = normalize_search_repo_item(&json!({
            "fullName": "octo/found",
            "owner": {"login": "octo"},
            "name": "found",
            "description": "found repo",
            "isPrivate": true,
            "language": "Go",
            "stargazersCount": "12",
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(search["stars"], 12);
        assert_eq!(search["language"], "Go");
        assert_eq!(search["private"], true);

        let notification = normalize_notification(&json!({
            "id": "42",
            "unread": true,
            "reason": "review_requested",
            "updated_at": "2026-01-03T00:00:00Z",
            "subject": {
                "title": "Fix bug",
                "type": "PullRequest",
                "url": "https://api.github.com/repos/octo/demo/pulls/7"
            },
            "repository": {
                "full_name": "octo/demo",
                "html_url": "https://github.com/octo/demo"
            }
        }))
        .unwrap();
        assert_eq!(notification["url"], "https://github.com/octo/demo/pull/7");
        assert_eq!(notification["title"], "Fix bug");
        assert_eq!(notification["unread"], true);
        assert_eq!(
            notification["repositoryUrl"],
            "https://github.com/octo/demo"
        );
        assert!(normalize_notification(&json!({"id": ""})).is_none());
        let release = normalize_notification(&json!({
            "id": 9,
            "subject": {"title": "v1", "url": "https://api.github.com/repos/octo/demo/releases/3"},
            "repository": {"full_name": "octo/demo"}
        }))
        .unwrap();
        assert_eq!(release["url"], "https://github.com/octo/demo/releases");
        assert_eq!(release["title"], "v1");
    }
    #[test]
    fn remote_parser_restricts_repository_identity() {
        for input in [
            "git@github.com:owner/repo.git",
            "https://github.com/owner/repo",
            "owner/repo",
        ] {
            assert_eq!(repo(input).unwrap()["fullName"], "owner/repo");
        }
        for input in [
            "https://evil.example/owner/repo",
            "owner/repo/extra",
            "--evil/repo",
            "a/..",
            "a/b\n",
        ] {
            assert!(repo(input).is_err(), "{input}");
        }
    }
    #[test]
    fn mutations_keep_user_text_as_single_arguments_and_validate_before_execution() {
        let body = json!({"title":"--evil $(echo secret)","body":"中文\nbody"});
        let create = invocation("issue/create", &body, "owner/repo").unwrap();
        assert_eq!(
            create.args,
            vec![
                "issue",
                "create",
                "--title",
                "--evil $(echo secret)",
                "--body",
                "中文\nbody",
                "-R",
                "owner/repo"
            ]
        );
        assert!(invocation("pr/merge", &json!({"number":"--all"}), "owner/repo").is_err());
        assert!(invocation("issue/edit", &json!({"number":1}), "owner/repo").is_err());
        assert!(
            invocation(
                "pr/state",
                &json!({"number":1,"state":"open","deleteBranch":true}),
                "owner/repo"
            )
            .is_err()
        );
        let edit = invocation(
            "issue/edit",
            &json!({"number":1,"addLabels":["a","a","--label"]}),
            "owner/repo",
        )
        .unwrap();
        assert_eq!(
            edit.result["operations"]["addLabels"],
            json!(["a", "--label"])
        );
    }
    #[test]
    fn parses_github_clone_references() {
        for (input, full) in [
            ("octo/demo", "octo/demo"),
            ("https://github.com/octo/demo", "octo/demo"),
            ("https://github.com/octo/demo.git", "octo/demo"),
            ("https://www.github.com/octo/demo/", "octo/demo"),
            ("github.com/octo/demo", "octo/demo"),
            ("git@github.com:octo/demo.git", "octo/demo"),
            ("ssh://git@github.com/octo/demo", "octo/demo"),
        ] {
            let parsed = parse_github_repo(input).unwrap();
            assert_eq!(parsed["fullName"], full, "{input}");
            assert_eq!(
                parsed["cloneUrl"],
                format!("https://github.com/{full}.git"),
                "{input}"
            );
        }
        for input in [
            "",
            "octo",
            "octo/demo/extra",
            "https://gitlab.com/octo/demo",
            "https://github.com/octo/demo/tree/main",
            "-bad/demo",
            "octo/..",
            "octo/demo name",
            "github.com/octo",
        ] {
            let error = parse_github_repo(input).unwrap_err();
            assert_eq!(error.status.as_u16(), 400, "{input}");
            assert_eq!(error.body.code.as_deref(), Some("INVALID_REPO"), "{input}");
        }
    }

    #[tokio::test]
    async fn clone_validates_targets_before_running_processes() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let cwd = temp.path().join("project");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        let state = AppState::new(crate::config::ServerConfig {
            cwd,
            home,
            ..Default::default()
        })
        .unwrap();
        let missing = clone_repo(&state, &json!({})).await.unwrap_err();
        assert_eq!(missing.status.as_u16(), 400);
        assert_eq!(missing.body.code.as_deref(), Some("INVALID_REPO"));

        let bad_name = clone_repo(
            &state,
            &json!({"repo":"octo/demo","dir":temp.path().join("clones").to_string_lossy(),"name":"../bad"}),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_name.body.code.as_deref(), Some("INVALID_NAME"));

        let existing_dir = temp.path().join("clones");
        std::fs::create_dir_all(existing_dir.join("demo")).unwrap();
        let exists = clone_repo(
            &state,
            &json!({"repo":"octo/demo","dir":existing_dir.to_string_lossy()}),
        )
        .await
        .unwrap_err();
        assert_eq!(exists.status.as_u16(), 409);
        assert_eq!(exists.body.code.as_deref(), Some("TARGET_EXISTS"));
        assert!(
            exists.body.details.as_ref().unwrap()["existingPath"]
                .as_str()
                .unwrap()
                .ends_with("demo")
        );
    }

    #[test]
    fn inline_review_uses_json_stdin_and_bounds_paths_and_lines() {
        let body = json!({"number":12,"action":"request-changes","comments":[{"path":"src/main.rs","line":3,"body":"fix this"}]});
        let call = invocation("pr/review", &body, "owner/repo").unwrap();
        assert_eq!(
            call.args,
            vec![
                "api",
                "--method",
                "POST",
                "repos/owner/repo/pulls/12/reviews",
                "--input",
                "-"
            ]
        );
        assert_eq!(call.input.unwrap()["event"], "REQUEST_CHANGES");
        assert!(review_comment(&json!({"path":"../escape","line":1,"body":"x"})).is_err());
        assert!(review_comment(&json!({"path":"src/a.rs","line":0,"body":"x"})).is_err());
    }

    fn fake_gh_script() -> &'static str {
        r#"const fs = require('node:fs');
const path = require('node:path');
const root = __dirname;
const args = process.argv.slice(2);
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
if (args[0] === 'auth' && args[1] === 'status') {
  if (fs.existsSync(path.join(root, 'auth-fail'))) process.exit(1);
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'view') {
  process.stdout.write(read('repo.json'));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(read('pr-view.json'));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'diff') {
  if (fs.existsSync(path.join(root, 'diff-fail'))) {
    process.stderr.write('diff failed');
    process.exit(1);
  }
  process.stdout.write(read('pr-diff.txt'));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  process.stdout.write(read('prs.json'));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1] || '').includes('/pulls/')) {
  process.stdout.write(read('pr-inline.json'));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  const query = args.find((arg) => arg.startsWith('query=')) || '';
  const file = query.includes('pullRequests(first:')
    ? 'graphql-prs.json'
    : query.includes('issues(first:')
      ? 'graphql-issues.json'
      : query.includes('search(query:')
        ? 'graphql-search.json'
        : 'threads.json';
  process.stdout.write(read(fs.existsSync(path.join(root, file)) ? file : 'threads.json'));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1] || '').startsWith('repos/') && String(args[1] || '').includes('/actions/runs')) {
  process.stdout.write(read(fs.existsSync(path.join(root, 'actions-runs.json')) ? 'actions-runs.json' : 'labels.json'));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'list') {
  process.stdout.write(read('issues.json'));
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'list') {
  process.stdout.write(read('runs.json'));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'view') {
  process.stdout.write(read('issue.json'));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1] || '').startsWith('repos/')) {
  process.stdout.write(read('labels.json'));
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'view') {
  if (args.includes('--log-failed')) {
    if (fs.existsSync(path.join(root, 'run-fail.log'))) {
      process.stdout.write(read('run-fail.log'));
      process.exit(0);
    }
    process.stderr.write('::error::no failed log available');
    process.exit(1);
  }
  process.stdout.write(read('run.json'));
  process.exit(0);
}
process.stderr.write('unexpected gh ' + args.join(' '));
process.exit(1);
"#
    }

    fn install_fake_gh(dir: &Path) -> String {
        std::fs::write(dir.join("fake-gh.js"), fake_gh_script()).unwrap();
        #[cfg(windows)]
        {
            let path = dir.join("fake-gh.cmd");
            std::fs::write(&path, "@echo off\r\nnode \"%~dp0fake-gh.js\" %*\r\n").unwrap();
            path.to_string_lossy().to_string()
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join("fake-gh");
            std::fs::write(
                &path,
                "#!/bin/sh\nexec node \"$(dirname \"$0\")/fake-gh.js\" \"$@\"\n",
            )
            .unwrap();
            let mut permissions = std::fs::metadata(&path).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&path, permissions).unwrap();
            path.to_string_lossy().to_string()
        }
    }

    fn fake_repo(
        temp: &tempfile::TempDir,
        remote: &str,
        gh_program: Option<String>,
    ) -> (AppState, Query) {
        let repo = temp.path().join(format!(
            "repo-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir_all(&repo).unwrap();
        let git = if cfg!(windows) { "git.exe" } else { "git" };
        let run = |args: &[&str]| {
            let output = std::process::Command::new(git)
                .args(args)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init", "-q"]);
        run(&["remote", "add", "origin", remote]);
        let home = temp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let state = AppState::new(crate::config::ServerConfig {
            cwd: repo.clone(),
            home,
            gh_program,
            ..Default::default()
        })
        .unwrap();
        let mut query = Query::new();
        query.insert("path".into(), repo.to_string_lossy().to_string());
        (state, query)
    }

    #[tokio::test]
    async fn issue_and_run_details_read_fixtures_through_fake_gh() {
        let temp = tempfile::tempdir().unwrap();
        let fixtures = temp.path().join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("issue.json"),
            serde_json::to_vec(&json!({
                "number": 7,
                "title": "Fix bug",
                "state": "OPEN",
                "stateReason": null,
                "author": {"login": "octo", "name": "Octo"},
                "labels": [{"name": "bug"}, "priority"],
                "assignees": [{"login": "bob"}],
                "body": "hello",
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-02T00:00:00Z",
                "url": "https://github.com/octo/demo/issues/7",
                "comments": [
                    {"author": {"login": "ann"}, "body": "hi", "createdAt": "2026-01-01T01:00:00Z", "url": "https://x", "state": "COMMENTED"}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("labels.json"),
            serde_json::to_vec(&json!([{"name": "bug"}, {"name": "docs"}])).unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("run.json"),
            serde_json::to_vec(&json!({
                "databaseId": 123,
                "name": "CI",
                "workflowName": "Build",
                "displayTitle": "main build",
                "status": "completed",
                "conclusion": "failure",
                "headBranch": "main",
                "headSha": "abcdef",
                "event": "push",
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:05:00Z",
                "url": "https://github.com/octo/demo/actions/runs/123",
                "jobs": [{
                    "databaseId": 1,
                    "name": "test",
                    "status": "completed",
                    "conclusion": "failure",
                    "startedAt": "2026-01-01T00:01:00Z",
                    "completedAt": "2026-01-01T00:02:00Z",
                    "steps": [
                        {"number": 1, "name": "run tests", "status": "completed", "conclusion": "failure", "startedAt": "2026-01-01T00:01:00Z", "completedAt": "2026-01-01T00:02:00Z"},
                        {"number": 2, "name": "", "status": "completed"}
                    ]
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let gh_program = install_fake_gh(&fixtures);
        let (state, base_query) =
            fake_repo(&temp, "https://github.com/octo/demo.git", Some(gh_program));

        let mut query = base_query.clone();
        query.insert("number".into(), "7".into());
        let issue = issue_details(&state, &query).await.unwrap();
        assert_eq!(issue["number"], 7);
        assert_eq!(issue["repo"]["fullName"], "octo/demo");
        assert_eq!(issue["issue"]["title"], "Fix bug");
        assert_eq!(issue["issue"]["author"], "octo");
        assert_eq!(issue["issue"]["authorName"], "Octo");
        assert_eq!(issue["issue"]["labels"], json!(["bug", "priority"]));
        assert_eq!(issue["issue"]["assignees"], json!(["bob"]));
        assert_eq!(issue["issue"]["comments"].as_array().unwrap().len(), 1);
        assert_eq!(issue["issue"]["comments"][0]["author"], "ann");
        assert_eq!(issue["repoLabels"], json!(["bug", "docs"]));
        assert_eq!(issue["repoLabelsTruncated"], false);
        assert!(issue["gitRoot"].as_str().unwrap().contains("repo-"));

        for bad in ["", "0", "-1", "abc", "1.5", "1000000001"] {
            query.insert("number".into(), bad.into());
            let error = issue_details(&state, &query).await.unwrap_err();
            assert_eq!(error.body.code.as_deref(), Some("INVALID_ISSUE"), "{bad}");
        }
        let mut bad_query = Query::new();
        bad_query.insert("number".into(), "7".into());
        bad_query.insert(
            "path".into(),
            temp.path().join("missing").to_string_lossy().to_string(),
        );
        assert_eq!(
            issue_details(&state, &bad_query)
                .await
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_DIR")
        );

        // Run details: failed job triggers --log-failed and truncates to 256 KiB.
        let big_log = "x".repeat(300 * 1024);
        std::fs::write(fixtures.join("run-fail.log"), &big_log).unwrap();
        let mut query = base_query.clone();
        query.insert("id".into(), "123".into());
        let run = run_details(&state, &query).await.unwrap();
        assert_eq!(run["id"], "123");
        assert_eq!(run["repo"]["fullName"], "octo/demo");
        assert_eq!(run["run"]["id"], 123);
        assert_eq!(run["run"]["workflow"], "Build");
        assert_eq!(run["run"]["title"], "main build");
        assert_eq!(run["run"]["conclusion"], "failure");
        assert_eq!(run["run"]["jobs"].as_array().unwrap().len(), 1);
        assert_eq!(run["run"]["jobs"][0]["steps"].as_array().unwrap().len(), 1);
        assert_eq!(run["run"]["jobs"][0]["steps"][0]["name"], "run tests");
        assert_eq!(run["failedLog"].as_str().unwrap().len(), 256 * 1024);
        assert_eq!(run["logTruncated"], true);
        assert_eq!(run["logAvailable"], true);
        assert!(run["logError"].is_null());

        // Failed log command is captured as logError without failing the response.
        std::fs::remove_file(fixtures.join("run-fail.log")).unwrap();
        let run = run_details(&state, &query).await.unwrap();
        assert_eq!(run["failedLog"], "");
        assert_eq!(run["logAvailable"], false);
        assert_eq!(run["logError"], "::error::no failed log available");

        for bad in ["", "abc", "123456789012345678901"] {
            query.insert("id".into(), bad.into());
            let error = run_details(&state, &query).await.unwrap_err();
            assert_eq!(error.body.code.as_deref(), Some("INVALID_RUN"), "{bad}");
        }

        // Missing gh fixture triggers a 502 with the capability-specific code.
        std::fs::remove_file(fixtures.join("issue.json")).unwrap();
        let mut query = base_query.clone();
        query.insert("number".into(), "7".into());
        let error = issue_details(&state, &query).await.unwrap_err();
        assert_eq!(error.status.as_u16(), 502);
        assert_eq!(error.body.code.as_deref(), Some("ISSUE_VIEW_FAILED"));

        // Non-GitHub origin is refused before running gh.
        let (other_state, other_query) = fake_repo(&temp, "https://gitlab.com/octo/demo.git", None);
        let mut query = other_query;
        query.insert("number".into(), "7".into());
        let error = issue_details(&other_state, &query).await.unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("NOT_GITHUB"));
    }

    #[test]
    fn git_status_log_remote_and_list_normalizers_match_legacy_shapes() {
        let status =
            parse_git_status("## main...origin/main [ahead 2, behind 1]\n M a.txt\n?? b.txt\n");
        assert_eq!(status["name"], "main");
        assert_eq!(status["ahead"], 2);
        assert_eq!(status["behind"], 1);
        assert_eq!(status["dirty"], true);
        assert_eq!(status["changedFiles"], 2);
        let detached = parse_git_status("## HEAD (no branch)\n");
        assert_eq!(detached["name"], "");
        assert_eq!(detached["dirty"], false);
        let initial = parse_git_status("## No commits yet on master\n");
        assert_eq!(initial["name"], "master");
        let no_header = parse_git_status("M a.txt\n");
        assert_eq!(no_header["name"], "");
        assert_eq!(no_header["changedFiles"], 1);
        assert_eq!(no_header["dirty"], true);

        let log = parse_git_log("abc123\0subject here\0Octo\0\x32\x30\x32\x36-01-01T00:00:00Z\n");
        assert_eq!(log["shortHash"], "abc123");
        assert_eq!(log["subject"], "subject here");
        assert_eq!(log["author"], "Octo");
        assert!(parse_git_log("").is_null());

        assert_eq!(
            sanitize_remote_url("https://user:token@github.com/octo/demo.git?x=1#frag"),
            "https://github.com/octo/demo.git"
        );
        assert_eq!(
            sanitize_remote_url("git@github.com:octo/demo.git"),
            "git@github.com:octo/demo.git"
        );
        assert_eq!(
            sanitize_remote_url("other@github.com:octo/demo.git?token=1"),
            "github.com:octo/demo.git"
        );
        assert_eq!(
            sanitize_remote_url("https://user:pass@bad host/repo"),
            "https://bad host/repo"
        );

        let pr = normalize_pull_request(&json!({
            "number": "12",
            "title": "Fix PR",
            "url": "https://github.com/octo/demo/pull/12",
            "isDraft": true,
            "author": {"login": "octo"},
            "headRefName": "feature",
            "labels": [{"name": "bug"}, "docs", {"name": ""}],
            "reviewDecision": " REVIEW_REQUIRED ",
            "additions": "5",
            "deletions": -1,
            "changedFiles": 2.9,
            "mergeable": "CONFLICTING",
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(pr["number"], 12);
        assert_eq!(pr["draft"], true);
        assert_eq!(pr["labels"], json!(["bug", "docs"]));
        assert_eq!(pr["reviewDecision"], "review_required");
        assert_eq!(pr["additions"], 5);
        assert_eq!(pr["deletions"], 0);
        assert_eq!(pr["changedFiles"], 2);
        assert_eq!(pr["mergeable"], "conflicting");
        assert!(normalize_pull_request(&json!({"number": 0})).is_none());

        let issue = normalize_issue(&json!({
            "number": 4,
            "title": "Bug",
            "url": "https://github.com/octo/demo/issues/4",
            "author": {"login": "octo"},
            "labels": ["bug"],
            "assignees": [{"login": "bob"}, "ann"],
            "milestone": {"title": "v1"},
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(issue["assignees"], json!(["bob", "ann"]));
        assert_eq!(issue["milestone"], "v1");

        let run = normalize_workflow_run(&json!({
            "databaseId": 7,
            "workflowName": "",
            "name": "Fallback",
            "displayTitle": "title",
            "status": "completed",
            "conclusion": "",
            "headBranch": "main",
            "event": "push",
            "createdAt": "2026-01-01T00:00:00Z",
            "url": "https://github.com/octo/demo/actions/runs/7"
        }))
        .unwrap();
        assert_eq!(run["id"], 7);
        assert_eq!(run["workflow"], "Fallback");
        assert!(run["conclusion"].is_null());

        assert!(pr_matches_review_filter(&pr, "review_required"));
        assert!(pr_matches_review_filter(&pr, "draft"));
        assert!(pr_matches_review_filter(&pr, "conflicting"));
        assert!(!pr_matches_review_filter(&pr, "approved"));
        assert!(issue_matches_quick_filter(&issue, "assigned"));
        assert!(issue_matches_quick_filter(&issue, "milestone"));
        assert!(issue_matches_quick_filter(&issue, "labeled"));
        assert!(!issue_matches_quick_filter(&issue, "unassigned"));
        assert!(run_matches_search(&run, "fallback"));
        assert!(run_matches_search(&run, "main"));
        assert!(!run_matches_search(&run, "missing"));
        assert_eq!(normalize_run_status(Some("in_progress")), "in_progress");
        assert_eq!(normalize_run_status(Some("bogus")), "all");
    }

    #[tokio::test]
    async fn project_and_list_read_cli_lists_through_fake_gh() {
        let temp = tempfile::tempdir().unwrap();
        let fixtures = temp.path().join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("repo.json"),
            serde_json::to_vec(&json!({
                "nameWithOwner": "octo/demo",
                "description": "Demo repo",
                "url": "https://github.com/octo/demo",
                "isPrivate": true,
                "isArchived": false,
                "defaultBranchRef": {"name": "main"},
                "pushedAt": "2026-01-02T00:00:00Z",
                "viewerPermission": "ADMIN"
            }))
            .unwrap(),
        )
        .unwrap();
        let prs = json!([
            {"number": 1, "title": "First", "url": "https://github.com/octo/demo/pull/1", "isDraft": false, "author": {"login": "a"}, "headRefName": "one", "updatedAt": "2026-01-03T00:00:00Z", "labels": ["bug"], "reviewDecision": "REVIEW_REQUIRED", "additions": 1, "deletions": 2, "changedFiles": 3, "mergeable": "MERGEABLE"},
            {"number": 2, "title": "Second", "url": "https://github.com/octo/demo/pull/2", "isDraft": true, "author": {"login": "b"}, "headRefName": "two", "updatedAt": "2026-01-02T00:00:00Z", "labels": [], "reviewDecision": "APPROVED", "additions": 0, "deletions": 0, "changedFiles": 0, "mergeable": "CONFLICTING"},
            {"number": 3, "title": "Third", "url": "https://github.com/octo/demo/pull/3", "isDraft": false, "author": {"login": "c"}, "headRefName": "three", "updatedAt": "2026-01-01T00:00:00Z", "labels": [], "reviewDecision": "", "additions": 0, "deletions": 0, "changedFiles": 0, "mergeable": ""}
        ]);
        std::fs::write(fixtures.join("prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
        let issues = json!([
            {"number": 10, "title": "Issue ten", "url": "https://github.com/octo/demo/issues/10", "author": {"login": "a"}, "labels": ["bug"], "assignees": [{"login": "bob"}], "milestone": {"title": "v1"}, "updatedAt": "2026-01-01T00:00:00Z"},
            {"number": 11, "title": "Issue eleven", "url": "https://github.com/octo/demo/issues/11", "author": {"login": "b"}, "labels": [], "assignees": [], "milestone": null, "updatedAt": "2026-01-01T00:00:00Z"},
            {"number": 12, "title": "Issue twelve", "url": "https://github.com/octo/demo/issues/12", "author": {"login": "c"}, "labels": ["docs"], "assignees": [], "milestone": {"title": ""}, "updatedAt": "2026-01-01T00:00:00Z"}
        ]);
        std::fs::write(
            fixtures.join("issues.json"),
            serde_json::to_vec(&issues).unwrap(),
        )
        .unwrap();
        let runs = json!([
            {"databaseId": 100, "workflowName": "Build", "displayTitle": "main build", "status": "completed", "conclusion": "failure", "headBranch": "main", "event": "push", "createdAt": "2026-01-01T00:00:00Z", "url": "https://github.com/octo/demo/actions/runs/100"},
            {"databaseId": 101, "workflowName": "Test", "displayTitle": "test run", "status": "completed", "conclusion": "success", "headBranch": "dev", "event": "pull_request", "createdAt": "2026-01-01T00:00:00Z", "url": "https://github.com/octo/demo/actions/runs/101"},
            {"databaseId": 102, "workflowName": "Lint", "displayTitle": "lint", "status": "in_progress", "conclusion": null, "headBranch": "main", "event": "push", "createdAt": "2026-01-01T00:00:00Z", "url": "https://github.com/octo/demo/actions/runs/102"}
        ]);
        std::fs::write(
            fixtures.join("runs.json"),
            serde_json::to_vec(&runs).unwrap(),
        )
        .unwrap();

        let gh_program = install_fake_gh(&fixtures);
        let (state, base_query) =
            fake_repo(&temp, "https://github.com/octo/demo.git", Some(gh_program));
        // Commit one file so branch/log parsing is exercised.
        let git = if cfg!(windows) { "git.exe" } else { "git" };
        let repo_dir = base_query.get("path").unwrap();
        let run_git = |args: &[&str]| {
            let output = std::process::Command::new(git)
                .args(args)
                .current_dir(repo_dir)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        std::fs::write(std::path::Path::new(repo_dir).join("README.md"), "hi\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-q",
            "-m",
            "initial commit",
        ]);

        let mut query = base_query.clone();
        query.insert("limit".into(), "2".into());
        query.insert("probe".into(), "1".into());
        query.insert("state".into(), "all".into());
        query.insert("runStatus".into(), "failure".into());
        let project = project_github(&state, &query).await.unwrap();
        assert_eq!(project["isGit"], true);
        assert_eq!(project["github"], true);
        assert_eq!(project["authenticated"], true);
        assert_eq!(project["remoteUrl"], "https://github.com/octo/demo.git");
        assert_eq!(project["repo"]["fullName"], "octo/demo");
        assert_eq!(project["repo"]["description"], "Demo repo");
        assert_eq!(project["repo"]["private"], true);
        assert_eq!(project["repo"]["archived"], false);
        assert_eq!(project["repo"]["defaultBranch"], "main");
        assert_eq!(project["repo"]["viewerPermission"], "ADMIN");
        assert!(project["branch"]["name"].as_str().is_some());
        assert_eq!(project["latestCommit"]["subject"], "initial commit");
        assert_eq!(project["latestCommit"]["author"], "Test");
        assert_eq!(project["prs"].as_array().unwrap().len(), 2);
        assert_eq!(project["prs"][0]["reviewDecision"], "review_required");
        assert_eq!(project["issues"].as_array().unwrap().len(), 2);
        assert_eq!(project["issues"][0]["milestone"], "v1");
        assert_eq!(project["runs"].as_array().unwrap().len(), 2);
        assert_eq!(project["runs"][0]["workflow"], "Build");
        assert_eq!(
            project["hasMore"],
            json!({"prs": true, "issues": true, "runs": true})
        );
        assert_eq!(
            project["cursors"],
            json!({"prs": null, "issues": null, "runs": null})
        );
        assert!(project["error"].is_null());

        // List PRs with review filter inside the first window and offset paging.
        let mut query = base_query.clone();
        query.insert("kind".into(), "prs".into());
        query.insert("limit".into(), "2".into());
        query.insert("filter".into(), "review_required".into());
        let list = list_github_items(&state, &query).await.unwrap();
        assert_eq!(list["kind"], "prs");
        assert_eq!(list["engine"], "cli");
        assert_eq!(list["items"].as_array().unwrap().len(), 1);
        assert_eq!(list["items"][0]["number"], 1);
        assert_eq!(list["hasMore"], true);
        assert_eq!(list["nextOffset"], 2);
        assert_eq!(list["filter"], "review_required");
        query.insert("offset".into(), "2".into());
        query.insert("filter".into(), "all".into());
        let second = list_github_items(&state, &query).await.unwrap();
        assert_eq!(second["items"][0]["number"], 3);
        assert_eq!(second["hasMore"], false);
        assert_eq!(second["nextOffset"], 3);

        // Runs search scans the CLI list.
        let mut query = base_query.clone();
        query.insert("kind".into(), "runs".into());
        query.insert("search".into(), "main".into());
        let runs = list_github_items(&state, &query).await.unwrap();
        assert_eq!(runs["items"].as_array().unwrap().len(), 2);
        assert_eq!(runs["scanLimit"], 500);
        assert_eq!(runs["filter"], "all");

        for (field, value, code) in [
            ("kind", "bogus", "INVALID_LIST_KIND"),
            ("search", "bad\nsearch", "INVALID_SEARCH"),
        ] {
            let mut query = base_query.clone();
            query.insert(field.into(), value.into());
            let error = list_github_items(&state, &query).await.unwrap_err();
            assert_eq!(error.body.code.as_deref(), Some(code));
        }
        let mut query = base_query.clone();
        query.insert("cursor".into(), "x".repeat(4097));
        assert_eq!(
            list_github_items(&state, &query)
                .await
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_CURSOR")
        );
        query.insert("cursor".into(), "runpage:1".into());
        assert_eq!(
            list_github_items(&state, &query)
                .await
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("GITHUB_LIST_FAILED")
        );

        // Missing auth returns 401 for list and unauthenticated summary for project.
        std::fs::write(fixtures.join("auth-fail"), "1").unwrap();
        let error = list_github_items(&state, &base_query).await.unwrap_err();
        assert_eq!(error.status.as_u16(), 401);
        assert_eq!(error.body.code.as_deref(), Some("GH_AUTH_REQUIRED"));
        let project = project_github(&state, &base_query).await.unwrap();
        assert_eq!(project["authenticated"], false);
        assert!(project["authReason"].as_str().is_some());
        assert!(project["prs"].as_array().unwrap().is_empty());
        std::fs::remove_file(fixtures.join("auth-fail")).unwrap();

        // Non-git project returns the local non-GitHub summary.
        let plain = temp.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        let mut query = Query::new();
        query.insert("path".into(), plain.to_string_lossy().to_string());
        let summary = project_github(&state, &query).await.unwrap();
        assert_eq!(summary["isGit"], false);
        assert_eq!(summary["github"], false);
        assert_eq!(summary["reason"], "当前工程不是 Git 仓库");
    }

    #[tokio::test]
    async fn list_and_project_use_graphql_and_actions_rest_cursors() {
        let temp = tempfile::tempdir().unwrap();
        let fixtures = temp.path().join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("repo.json"),
            serde_json::to_vec(&json!({
                "nameWithOwner": "octo/demo",
                "description": "Demo repo",
                "url": "https://github.com/octo/demo",
                "isPrivate": true,
                "isArchived": false,
                "defaultBranchRef": {"name": "main"},
                "pushedAt": "2026-01-02T00:00:00Z",
                "viewerPermission": "ADMIN"
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("graphql-prs.json"),
            serde_json::to_vec(&json!({
                "data": {"repository": {"pullRequests": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null},
                    "edges": [
                        {"cursor": "cursor-1", "node": {
                            "__typename": "PullRequest", "number": 1, "title": "First PR",
                            "url": "https://github.com/octo/demo/pull/1", "isDraft": false,
                            "author": {"login": "a"}, "headRefName": "one",
                            "updatedAt": "2026-01-03T00:00:00Z",
                            "labels": {"nodes": [{"name": "bug"}]},
                            "reviewDecision": "REVIEW_REQUIRED", "additions": 1,
                            "deletions": 2, "changedFiles": 3, "mergeable": "MERGEABLE"
                        }},
                        {"cursor": "cursor-2", "node": {
                            "__typename": "PullRequest", "number": 2, "title": "Second PR",
                            "url": "https://github.com/octo/demo/pull/2", "isDraft": true,
                            "author": {"login": "b"}, "headRefName": "two",
                            "updatedAt": "2026-01-02T00:00:00Z",
                            "labels": {"nodes": []},
                            "reviewDecision": "APPROVED", "additions": 0,
                            "deletions": 0, "changedFiles": 0, "mergeable": "CONFLICTING"
                        }}
                    ]
                }}}
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("graphql-issues.json"),
            serde_json::to_vec(&json!({
                "data": {"repository": {"issues": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null},
                    "edges": [
                        {"cursor": "issue-cursor-1", "node": {
                            "__typename": "Issue", "number": 10, "title": "Issue ten",
                            "url": "https://github.com/octo/demo/issues/10",
                            "author": {"login": "a"},
                            "labels": {"nodes": [{"name": "bug"}]},
                            "assignees": {"nodes": [{"login": "bob"}]},
                            "milestone": {"title": "v1"},
                            "updatedAt": "2026-01-01T00:00:00Z"
                        }},
                        {"cursor": "issue-cursor-2", "node": {
                            "__typename": "Issue", "number": 11, "title": "Issue eleven",
                            "url": "https://github.com/octo/demo/issues/11",
                            "author": {"login": "b"},
                            "labels": {"nodes": []}, "assignees": {"nodes": []},
                            "milestone": null, "updatedAt": "2026-01-01T00:00:00Z"
                        }}
                    ]
                }}}
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("graphql-search.json"),
            serde_json::to_vec(&json!({
                "data": {"search": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null},
                    "edges": [
                        {"cursor": "search-1", "node": {
                            "__typename": "PullRequest", "number": 5, "title": "Fix bug",
                            "url": "https://github.com/octo/demo/pull/5", "isDraft": false,
                            "author": {"login": "c"}, "headRefName": "fix",
                            "updatedAt": "2026-01-01T00:00:00Z",
                            "labels": {"nodes": []}, "reviewDecision": "",
                            "additions": 0, "deletions": 0, "changedFiles": 1,
                            "mergeable": "MERGEABLE"
                        }}
                    ]
                }}
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("actions-runs.json"),
            serde_json::to_vec(&json!({
                "total_count": 3,
                "workflow_runs": [
                    {"id": 100, "name": "Build", "display_title": "main build", "status": "completed", "conclusion": "failure", "head_branch": "main", "event": "push", "created_at": "2026-01-01T00:00:00Z", "html_url": "https://github.com/octo/demo/actions/runs/100"},
                    {"id": 101, "name": "Test", "display_title": "test run", "status": "completed", "conclusion": "success", "head_branch": "dev", "event": "pull_request", "created_at": "2026-01-01T00:00:00Z", "html_url": "https://github.com/octo/demo/actions/runs/101"},
                    {"id": 102, "name": "Lint", "display_title": "lint main", "status": "in_progress", "conclusion": null, "head_branch": "main", "event": "push", "created_at": "2026-01-01T00:00:00Z", "html_url": "https://github.com/octo/demo/actions/runs/102"}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        let gh_program = install_fake_gh(&fixtures);
        let (state, base_query) =
            fake_repo(&temp, "https://github.com/octo/demo.git", Some(gh_program));

        let mut query = base_query.clone();
        query.insert("kind".into(), "prs".into());
        query.insert("limit".into(), "1".into());
        let list = list_github_items(&state, &query).await.unwrap();
        assert_eq!(list["engine"], "graphql");
        assert_eq!(list["items"].as_array().unwrap().len(), 1);
        assert_eq!(list["items"][0]["number"], 1);
        assert_eq!(list["items"][0]["labels"], json!(["bug"]));
        assert_eq!(list["nextCursor"], "cursor-1");
        assert_eq!(list["nextOffset"], "cursor-1");
        assert_eq!(list["hasMore"], true);
        assert_eq!(list["scanned"], 2);
        assert!(list["scanLimit"].is_null());
        assert_eq!(list["filter"], "all");

        query.insert("offset".into(), "1".into());
        let second = list_github_items(&state, &query).await.unwrap();
        assert_eq!(second["engine"], "graphql");
        assert_eq!(second["items"][0]["number"], 2);
        assert_eq!(second["hasMore"], false);
        assert!(second["nextCursor"].is_null());

        let _ = query.remove("offset");
        query.insert("filter".into(), "review_required".into());
        let filtered = list_github_items(&state, &query).await.unwrap();
        assert_eq!(filtered["items"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["items"][0]["number"], 1);
        assert_eq!(filtered["hasMore"], true);

        let mut query = base_query.clone();
        query.insert("kind".into(), "prs".into());
        query.insert("search".into(), "fix".into());
        query.insert("limit".into(), "1".into());
        let searched = list_github_items(&state, &query).await.unwrap();
        assert_eq!(searched["engine"], "graphql");
        assert_eq!(searched["items"][0]["number"], 5);
        assert_eq!(searched["hasMore"], false);

        let mut query = base_query.clone();
        query.insert("kind".into(), "issues".into());
        query.insert("limit".into(), "1".into());
        let issues = list_github_items(&state, &query).await.unwrap();
        assert_eq!(issues["engine"], "graphql");
        assert_eq!(issues["items"][0]["number"], 10);
        assert_eq!(issues["items"][0]["assignees"], json!(["bob"]));
        assert_eq!(issues["nextCursor"], "issue-cursor-1");
        assert_eq!(issues["hasMore"], true);

        let mut query = base_query.clone();
        query.insert("kind".into(), "runs".into());
        query.insert("limit".into(), "1".into());
        let runs = list_github_items(&state, &query).await.unwrap();
        assert_eq!(runs["engine"], "rest");
        assert_eq!(runs["items"].as_array().unwrap().len(), 1);
        assert_eq!(runs["items"][0]["id"], 100);
        assert_eq!(runs["items"][0]["title"], "main build");
        assert_eq!(runs["nextCursor"], "runoffset:1");
        assert_eq!(runs["hasMore"], true);
        assert_eq!(runs["scanned"], 3);
        query.insert("cursor".into(), "runoffset:1".into());
        let next_runs = list_github_items(&state, &query).await.unwrap();
        assert_eq!(next_runs["items"][0]["id"], 101);
        assert_eq!(next_runs["nextCursor"], "runoffset:2");
        assert_eq!(next_runs["hasMore"], true);

        let _ = query.remove("cursor");
        query.insert("search".into(), "main".into());
        let searched_runs = list_github_items(&state, &query).await.unwrap();
        assert_eq!(searched_runs["items"].as_array().unwrap().len(), 1);
        assert_eq!(searched_runs["items"][0]["id"], 100);
        let cursor = searched_runs["nextCursor"].as_str().unwrap().to_string();
        assert_eq!(
            decode_run_cursor(&cursor),
            Some(RunCursor::Search { page: 1, index: 1 })
        );
        query.insert("cursor".into(), cursor);
        let searched_next = list_github_items(&state, &query).await.unwrap();
        assert_eq!(searched_next["items"].as_array().unwrap().len(), 1);
        assert_eq!(searched_next["items"][0]["id"], 102);
        assert_eq!(searched_next["hasMore"], false);
        assert!(searched_next["nextCursor"].is_null());

        let mut query = base_query.clone();
        query.insert("limit".into(), "1".into());
        query.insert("probe".into(), "1".into());
        let project = project_github(&state, &query).await.unwrap();
        assert_eq!(project["prs"].as_array().unwrap().len(), 1);
        assert_eq!(project["prs"][0]["number"], 1);
        assert_eq!(project["issues"].as_array().unwrap().len(), 1);
        assert_eq!(project["issues"][0]["number"], 10);
        assert_eq!(project["runs"].as_array().unwrap().len(), 1);
        assert_eq!(project["runs"][0]["id"], 100);
        assert_eq!(
            project["hasMore"],
            json!({"prs": true, "issues": true, "runs": true})
        );
        assert_eq!(
            project["cursors"],
            json!({"prs": "cursor-1", "issues": "issue-cursor-1", "runs": "runoffset:1"})
        );
        assert!(project["error"].is_null());

        assert_eq!(
            decode_run_cursor("runoffset:12"),
            Some(RunCursor::Offset(12))
        );
        assert_eq!(decode_run_cursor("runpage:2"), Some(RunCursor::Page(2)));
        assert_eq!(decode_run_cursor("runpage:0"), None);
        assert_eq!(decode_run_cursor("runoffset:-1"), None);
        assert_eq!(decode_run_cursor("runsearch:@@@"), None);
        let cursor = encode_run_search_cursor(2, 3);
        assert_eq!(
            decode_run_cursor(&cursor),
            Some(RunCursor::Search { page: 2, index: 3 })
        );
    }

    #[tokio::test]
    async fn pull_request_details_combine_view_diff_comments_and_threads() {
        let temp = tempfile::tempdir().unwrap();
        let fixtures = temp.path().join("fixtures");
        std::fs::create_dir_all(&fixtures).unwrap();
        std::fs::write(
            fixtures.join("pr-view.json"),
            serde_json::to_vec(&json!({
                "number": 12,
                "title": "Add feature",
                "body": "PR body",
                "url": "https://github.com/octo/demo/pull/12",
                "state": "OPEN",
                "isDraft": false,
                "author": {"login": "octo"},
                "baseRefName": "main",
                "headRefName": "feature",
                "headRefOid": "abcdef1234567890",
                "additions": 10,
                "deletions": 4,
                "changedFiles": 2,
                "mergeable": "MERGEABLE",
                "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED",
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-02T00:00:00Z",
                "comments": [
                    {"author": {"login": "ann"}, "body": "PR comment", "createdAt": "2026-01-01T01:00:00Z", "url": "https://x", "state": "COMMENTED"}
                ],
                "reviews": [
                    {"author": {"login": "bob"}, "body": "LGTM", "submittedAt": "2026-01-01T02:00:00Z", "url": null, "state": "APPROVED"}
                ],
                "files": [
                    {"path": "src/a.rs", "additions": 8, "deletions": 2},
                    {"path": "", "additions": 1, "deletions": 1}
                ],
                "commits": [
                    {"oid": "abcdef1234567890", "authors": [{"login": "octo"}], "messageHeadline": "Headline", "committedDate": "2026-01-01T00:00:00Z"},
                    {"oid": "1234567", "authors": [], "messageBody": "first line\nsecond line"},
                    {"oid": "short"}
                ],
                "labels": [{"name": "bug"}, "docs"],
                "reviewRequests": [
                    {"login": "carol"},
                    {"organization": {"login": "octo"}, "name": "team"},
                    {"slug": "solo"}
                ],
                "statusCheckRollup": [
                    {"name": "ci", "workflowName": "Build", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example/1"},
                    {"context": "legacy", "state": "PENDING", "targetUrl": "https://ci.example/2".to_string()}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(fixtures.join("pr-diff.txt"), "diff --git a/x b/x\n+line\n").unwrap();
        std::fs::write(
            fixtures.join("pr-inline.json"),
            serde_json::to_vec(&json!([
                {
                    "id": 501,
                    "line": 10,
                    "original_line": 10,
                    "side": "RIGHT",
                    "body": " root comment ",
                    "path": "src/a.rs",
                    "user": {"login": "alice"},
                    "created_at": "2026-01-01T01:00:00Z",
                    "html_url": "https://github.com/octo/demo/pull/12#discussion_r501",
                    "diff_hunk": "@@ -1 +1 @@\n-old\n+new"
                },
                {
                    "id": 502,
                    "in_reply_to_id": 501,
                    "line": null,
                    "original_line": 10,
                    "side": "RIGHT",
                    "body": "reply comment",
                    "path": "src/a.rs",
                    "user": {"login": "bob"},
                    "created_at": "2026-01-01T02:00:00Z"
                },
                {"id": 503, "line": 3, "side": "LEFT", "body": "", "path": "src/b.rs"}
            ]))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("threads.json"),
            serde_json::to_vec(&json!({
                "data": {"repository": {"pullRequest": {"reviewThreads": {
                    "nodes": [{
                        "id": "PRRT_1",
                        "isResolved": true,
                        "isOutdated": false,
                        "path": "src/a.rs",
                        "line": 10,
                        "originalLine": 10,
                        "diffSide": "RIGHT",
                        "startLine": null,
                        "startDiffSide": null,
                        "comments": {"nodes": [{"databaseId": 501}]}
                    }],
                    "pageInfo": {"hasNextPage": false, "endCursor": null}
                }}}}
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            fixtures.join("labels.json"),
            serde_json::to_vec(&json!([{"name": "bug"}, "docs", {"name": ""}])).unwrap(),
        )
        .unwrap();

        let gh_program = install_fake_gh(&fixtures);
        let (state, base_query) =
            fake_repo(&temp, "https://github.com/octo/demo.git", Some(gh_program));

        let mut query = base_query.clone();
        query.insert("number".into(), "12".into());
        let detail = pr_details(&state, &query).await.unwrap();
        assert_eq!(detail["number"], 12);
        assert_eq!(detail["repo"]["fullName"], "octo/demo");
        let pr = &detail["pr"];
        assert_eq!(pr["title"], "Add feature");
        assert_eq!(pr["author"], "octo");
        assert_eq!(pr["baseBranch"], "main");
        assert_eq!(pr["headBranch"], "feature");
        assert_eq!(pr["headSha"], "abcdef1234567890");
        assert_eq!(pr["additions"], 10);
        assert_eq!(pr["deletions"], 4);
        assert_eq!(pr["changedFiles"], 2);
        assert_eq!(pr["mergeable"], "MERGEABLE");
        assert_eq!(pr["mergeStateStatus"], "CLEAN");
        assert_eq!(pr["reviewDecision"], "APPROVED");
        assert_eq!(pr["labels"], json!(["bug", "docs"]));
        assert_eq!(pr["reviewRequests"], json!(["carol", "octo/team", "solo"]));
        assert_eq!(pr["checks"].as_array().unwrap().len(), 2);
        assert_eq!(pr["checks"][0]["name"], "ci");
        assert_eq!(pr["checks"][0]["workflow"], "Build");
        assert_eq!(pr["checks"][0]["status"], "completed");
        assert_eq!(pr["checks"][0]["conclusion"], "success");
        assert_eq!(pr["checks"][0]["url"], "https://ci.example/1");
        assert_eq!(pr["checks"][1]["name"], "legacy");
        assert_eq!(pr["checks"][1]["state"], "pending");
        assert_eq!(pr["comments"].as_array().unwrap().len(), 1);
        assert_eq!(pr["comments"][0]["author"], "ann");
        assert_eq!(pr["reviews"][0]["author"], "bob");
        assert_eq!(pr["reviews"][0]["createdAt"], "2026-01-01T02:00:00Z");
        assert_eq!(pr["files"].as_array().unwrap().len(), 1);
        assert_eq!(pr["files"][0]["path"], "src/a.rs");
        assert_eq!(pr["commits"].as_array().unwrap().len(), 2);
        assert_eq!(pr["commits"][0]["shortSha"], "abcdef1");
        assert_eq!(pr["commits"][0]["title"], "Headline");
        assert_eq!(pr["commits"][0]["author"], "octo");
        assert_eq!(
            pr["commits"][0]["url"],
            "https://github.com/octo/demo/commit/abcdef1234567890"
        );
        assert_eq!(pr["commits"][1]["title"], "first line");
        assert_eq!(detail["diff"], "diff --git a/x b/x\n+line\n");
        assert_eq!(detail["truncated"], false);
        assert!(detail["diffError"].is_null());
        assert_eq!(detail["inlineComments"].as_array().unwrap().len(), 2);
        assert_eq!(detail["inlineComments"][0]["author"], "alice");
        assert_eq!(detail["inlineComments"][0]["outdated"], false);
        assert_eq!(detail["inlineComments"][1]["outdated"], true);
        assert_eq!(detail["inlineComments"][1]["inReplyToId"], 501);
        let threads = detail["reviewThreads"].as_array().unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0]["key"], "PRRT_1");
        assert_eq!(threads[0]["threadId"], "PRRT_1");
        assert_eq!(threads[0]["rootCommentId"], 501);
        assert_eq!(threads[0]["resolved"], true);
        assert_eq!(threads[0]["canResolve"], true);
        assert_eq!(threads[0]["comments"].as_array().unwrap().len(), 2);
        assert_eq!(threads[0]["comments"][0]["author"], "alice");
        assert_eq!(threads[0]["comments"][1]["author"], "bob");
        assert_eq!(detail["repoLabels"], json!(["bug", "docs"]));
        assert_eq!(detail["apiErrors"], json!([]));
        assert_eq!(detail["rateLimited"], false);
        assert!(detail["rateLimitResetAt"].is_null());
        assert_eq!(detail["inlineCommentsTruncated"], false);
        assert_eq!(detail["repoLabelsTruncated"], false);
        assert_eq!(detail["reviewThreadsTruncated"], false);

        // Diff and inline-comment failures are reported without failing the PR view.
        std::fs::write(fixtures.join("diff-fail"), "1").unwrap();
        std::fs::remove_file(fixtures.join("pr-inline.json")).unwrap();
        let partial = pr_details(&state, &query).await.unwrap();
        assert_eq!(partial["diff"], "");
        assert_eq!(partial["diffError"], "diff failed");
        let errors = partial["apiErrors"].as_array().unwrap();
        assert_eq!(errors.len(), 2);
        assert_eq!(errors[0]["area"], "diff");
        assert_eq!(errors[0]["code"], "GITHUB_API_FAILED");
        assert_eq!(errors[1]["area"], "inlineComments");
        assert_eq!(partial["inlineComments"], json!([]));
        assert_eq!(partial["rateLimited"], false);
        std::fs::remove_file(fixtures.join("diff-fail")).unwrap();
        std::fs::write(fixtures.join("pr-inline.json"), "[]").unwrap();

        for bad in ["", "0", "abc", "1.5"] {
            let mut bad_query = base_query.clone();
            bad_query.insert("number".into(), bad.into());
            let error = pr_details(&state, &bad_query).await.unwrap_err();
            assert_eq!(error.body.code.as_deref(), Some("INVALID_PR"), "{bad}");
        }
        std::fs::remove_file(fixtures.join("pr-view.json")).unwrap();
        let error = pr_details(&state, &query).await.unwrap_err();
        assert_eq!(error.status.as_u16(), 502);
        assert_eq!(error.body.code.as_deref(), Some("PR_VIEW_FAILED"));
    }
}
