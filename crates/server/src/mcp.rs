//! Native stdio MCP and one-shot CLI, sharing the authenticated HTTP boundary.
mod delegation;
pub(crate) mod external;
mod operations;
use crate::{ApiError, ApiResult, config::ServerConfig, encode_uri_component};
use operations::{attention, pane_summary};
use serde_json::{Map, Value, json};
use std::{
    path::Path,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const SUPPORTED_VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2026-07-28",
];
const SERVER_INSTRUCTIONS: &str = include_str!(concat!(env!("OUT_DIR"), "/mcp-instructions.txt"));
const EXTRA_TOOLS: &[&str] = &[
    "apply_patch",
    "verify",
    "remember",
    "recall",
    "knowledge_search",
    "knowledge_read",
    "recall_sessions",
    "get_diagnostics",
    "review_diff",
    "repo_map",
    "replan_run",
    "create_goal",
    "plan_goal",
    "approve_plan",
    "start_run",
    "pause_run",
    "resume_run",
    "cancel_run",
    "run_status",
    "report_step_result",
    "ask_orchestrator",
    "get_run_context",
    "append_run_context",
    "list_decisions",
    "remote_exec",
    "remote_probe",
    "remote_job",
    "remote_sync",
    "remote_import",
    "code_intelligence",
    "reflect",
    "agent_collab",
    "agent_metrics",
    "model_route",
    "remote_worker",
    "remote_fetch",
];

const ROUTES: &[(&str, &str, &str)] = &[
    ("spawn_pane", "POST", "/api/panes"),
    ("agent_catalog", "GET", "/api/agents/catalog"),
    ("agent_resources", "GET", "/api/agents/resources"),
    ("probe_agents", "GET", "/api/agents/probe"),
    ("worktree_risks", "GET", "/api/worktree-risks"),
    ("merge_preflight", "GET", "/api/worktree-risks/preflight"),
    ("list_checkpoints", "GET", "/api/checkpoints"),
    ("create_checkpoint", "POST", "/api/checkpoints"),
    ("list_ports", "GET", "/api/project/ports"),
    ("worktree_remove", "DELETE", "/api/git/worktrees"),
    ("list_project_sessions", "GET", "/api/projects/sessions"),
    ("recall_sessions", "GET", "/api/session-history/recall"),
    ("remote_import", "POST", "/api/remote-import"),
    ("list_panes", "GET", "/api/state"),
    ("read_pane", "GET", "/api/panes/:paneId/screen"),
    ("send_input", "POST", "/api/panes/:paneId/input"),
    ("close_pane", "DELETE", "/api/panes/:paneId"),
    ("restart_pane", "POST", "/api/panes/:paneId/restart"),
    ("list_project_files", "GET", "/api/project/tree"),
    ("search_project", "GET", "/api/project/search"),
    ("read_file", "GET", "/api/project/file"),
    ("write_file", "PUT", "/api/project/file"),
    ("list_scripts", "GET", "/api/project/scripts"),
    ("run_script", "POST", "/api/project/run-script"),
    ("git_status", "GET", "/api/git/changes"),
    ("git_diff", "GET", "/api/git/diff"),
    ("git_log", "GET", "/api/git/commits"),
    ("git_branches", "GET", "/api/git/branches"),
    ("git_commit", "POST", "/api/git/commit"),
    ("git_stage", "POST", "/api/git/stage"),
    ("git_unstage", "POST", "/api/git/unstage"),
    ("git_stage_all", "POST", "/api/git/stage-all"),
    ("git_branch", "POST", "/api/git/branch"),
    ("git_switch", "POST", "/api/git/switch"),
    ("git_push", "POST", "/api/git/push"),
    ("git_fetch", "POST", "/api/git/fetch"),
    ("git_pull", "POST", "/api/git/pull"),
    ("git_merge", "POST", "/api/git/merge"),
    ("worktree_list", "GET", "/api/git/worktrees"),
    ("worktree_create", "POST", "/api/git/worktrees"),
    ("worktree_prune", "POST", "/api/git/worktrees/prune"),
    ("verify", "POST", "/api/verify"),
    ("get_diagnostics", "POST", "/api/diagnostics"),
    ("diagnostics_bundle", "GET", "/api/diagnostics/bundle"),
    ("apply_patch", "POST", "/api/apply-patch"),
    ("repo_map", "GET", "/api/repo-map"),
    ("list_tasks", "GET", "/api/tasks"),
    ("create_task", "POST", "/api/tasks"),
    ("update_task", "PATCH", "/api/tasks/:id"),
    ("delete_task", "DELETE", "/api/tasks/:id"),
    ("task_monitor", "GET", "/api/tasks/monitor"),
    ("remember", "POST", "/api/memory"),
    ("recall", "GET", "/api/memory"),
    ("reflect", "POST", "/api/experience"),
    ("knowledge_search", "GET", "/api/knowledge"),
    ("knowledge_read", "GET", "/api/knowledge/doc"),
    ("session_history", "GET", "/api/session-history"),
    ("session_detail", "GET", "/api/session-history/detail"),
    ("session_usage", "GET", "/api/session-history/usage"),
    ("code_intelligence", "POST", "/api/code-intelligence"),
    ("audit_log", "GET", "/api/audit"),
    ("agent_collab", "POST", "/api/agent-collab/messages"),
];

const CUSTOM_TOOLS: &[&str] = &[
    "wait_for_pane",
    "delegate_prompt",
    "delegate_batch",
    "call_agent",
    "list_attention",
    "agent_comparison",
    "comparison_archive",
    "delegation_history",
    "remote_workspaces",
    "preview_dispatch",
    "dispatch_tasks",
    "checkpoint_diff",
    "restore_checkpoint",
    "webhook_outbox",
    "run_workbuddy",
    "run_zcode",
    "review_diff",
    "remote_exec",
    "remote_probe",
    "remote_job",
    "remote_sync",
    "remote_worker",
    "remote_fetch",
    "project_budget",
    "model_route",
    "agent_metrics",
    "record_task_review",
    "create_task_fix",
    "recheck_task_findings",
    "list_task_findings",
    "replan_run",
    "create_goal",
    "plan_goal",
    "approve_plan",
    "start_run",
    "run_status",
    "pause_run",
    "resume_run",
    "cancel_run",
    "report_step_result",
    "ask_orchestrator",
    "get_run_context",
    "append_run_context",
    "list_decisions",
];
fn metadata() -> &'static Value {
    static DATA: OnceLock<Value> = OnceLock::new();
    DATA.get_or_init(|| {
        serde_json::from_str(include_str!("../data/mcp.json")).expect("Build-time MCP metadata")
    })
}
fn profile() -> String {
    normalize_profile(&std::env::var("AGENTSPLIT_MCP_PROFILE").unwrap_or_else(|_| "full".into()))
}
fn normalize_profile(profile: &str) -> String {
    let value = profile.trim().to_lowercase();
    if value.is_empty() {
        "full".into()
    } else if metadata()["profiles"].get(&value).is_some() {
        value
    } else {
        "unknown".into()
    }
}
fn allowed(name: &str, profile: &str) -> bool {
    let normalized = normalize_profile(profile);
    let Some(profile_value) = metadata()["profiles"].get(normalized.as_str()) else {
        return false;
    };
    profile_value["tools"] == "all"
        || profile_value["tools"]
            .as_array()
            .is_some_and(|a| a.iter().any(|n| n == name))
}
pub fn tools_for_profile(profile: &str) -> Vec<Value> {
    let normalized = normalize_profile(profile);
    metadata()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| {
            let name = t["name"].as_str().unwrap_or("");
            (ROUTES.iter().any(|r| r.0 == name) || CUSTOM_TOOLS.contains(&name))
                && allowed(name, &normalized)
        })
        .cloned()
        .collect()
}
fn validate(value: &Value, schema: &Value, path: &str) -> ApiResult<()> {
    let valid = match schema["type"].as_str() {
        Some("object") => value.is_object(),
        Some("string") => value.is_string(),
        Some("integer") => {
            value.as_i64().is_some()
                || value.as_u64().is_some()
                || value
                    .as_f64()
                    .is_some_and(|number| number.is_finite() && number.fract() == 0.0)
        }
        Some("number") => value.is_number(),
        Some("boolean") => value.is_boolean(),
        Some("array") => value.is_array(),
        _ => true,
    };
    if !valid {
        return Err(ApiError::invalid(format!("{path}: invalid type")));
    }
    if let Some(choices) = schema["enum"].as_array()
        && !choices.contains(value)
    {
        return Err(ApiError::invalid(format!("{path}: invalid value")));
    }
    if let Some(object) = value.as_object() {
        for key in schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !object.contains_key(key) {
                return Err(ApiError::invalid(format!("{path}.{key}: required")));
            }
        }
        for (key, field) in object {
            if let Some(child) = schema["properties"].get(key) {
                validate(field, child, &format!("{path}.{key}"))?;
            } else if schema["additionalProperties"] == false {
                return Err(ApiError::invalid(format!("{path}.{key}: unknown argument")));
            }
        }
    }
    let range = |number: f64, min: &str, max: &str| -> ApiResult<()> {
        if schema[min].as_f64().is_some_and(|v| number < v)
            || schema[max].as_f64().is_some_and(|v| number > v)
        {
            Err(ApiError::invalid(format!("{path}: out of range")))
        } else {
            Ok(())
        }
    };
    if let Some(n) = value.as_f64() {
        range(n, "minimum", "maximum")?;
    }
    if let Some(s) = value.as_str() {
        range(s.encode_utf16().count() as f64, "minLength", "maxLength")?;
    }
    if let Some(a) = value.as_array() {
        range(a.len() as f64, "minItems", "maxItems")?;
        for child in a {
            validate(child, &schema["items"], path)?;
        }
    }
    Ok(())
}
#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    base: url::Url,
    token: String,
    source: Option<String>,
}
fn clipped(value: &str, max: usize) -> String {
    let text = value.trim();
    let mut used = 0;
    let mut output = String::new();
    for ch in text.chars() {
        let units = ch.len_utf16();
        if used + units > max {
            break;
        }
        used += units;
        output.push(ch);
    }
    output
}
fn opt_str(args: &Value, key: &str, max: usize) -> Option<String> {
    let text = clipped(args.get(key).and_then(Value::as_str).unwrap_or(""), max);
    if text.is_empty() { None } else { Some(text) }
}
fn req_str(args: &Value, key: &str, max: usize) -> ApiResult<String> {
    let Some(text) = opt_str(args, key, max) else {
        return Err(ApiError::invalid(format!("{key} 不能为空")));
    };
    Ok(text)
}
fn extra_require_str(args: &Value, key: &str, max: usize) -> ApiResult<String> {
    let text = clipped(args.get(key).and_then(Value::as_str).unwrap_or(""), max);
    if text.is_empty() {
        let mut error = ApiError::invalid(format!("缺少必填参数 {key}"));
        error.body.details = Some(Value::Null);
        return Err(error);
    }
    Ok(text)
}
fn opt_bool(args: &Value, key: &str, default: bool) -> ApiResult<bool> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(v)) => Ok(*v),
        _ => Err(ApiError::invalid(format!("{key} 必须是布尔值"))),
    }
}
fn opt_u64(args: &Value, key: &str) -> ApiResult<Option<u64>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_f64()
            .filter(|number| {
                number.is_finite()
                    && *number >= 0.0
                    && number.fract() == 0.0
                    && *number <= u64::MAX as f64
            })
            .map(|number| Some(number as u64))
            .ok_or_else(|| ApiError::invalid(format!("{key} 必须是非负整数"))),
    }
}
fn req_u64(args: &Value, key: &str) -> ApiResult<u64> {
    opt_u64(args, key)?.ok_or_else(|| ApiError::invalid(format!("{key} 必须是非负整数")))
}
fn review_findings(value: Option<&Value>, label: &str) -> ApiResult<Vec<Value>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or_else(|| ApiError::invalid(format!("{label} 必须是 0–50 项的数组")))?;
    if items.len() > 50 {
        return Err(ApiError::invalid(format!("{label} 必须是 0–50 项的数组")));
    }
    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let obj = item
            .as_object()
            .ok_or_else(|| ApiError::invalid(format!("{label}[{index}] 必须是对象")))?;
        let severity = obj.get("severity").and_then(Value::as_str).unwrap_or("");
        if !["P0", "P1", "P2", "P3"].contains(&severity) {
            return Err(ApiError::invalid(format!(
                "{label}[{index}].severity 必须是 P0–P3"
            )));
        }
        let text = obj.get("text").and_then(Value::as_str).unwrap_or("");
        let trimmed = text.trim();
        if trimmed.is_empty() || text.encode_utf16().count() > 1000 {
            return Err(ApiError::invalid(format!(
                "{label}[{index}].text 必须是 1–1000 字符"
            )));
        }
        out.push(json!({"severity": severity, "text": text}));
    }
    Ok(out)
}
fn review_decisions(value: Option<&Value>, label: &str, required: bool) -> ApiResult<Vec<Value>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        if required {
            return Err(ApiError::invalid(format!("{label} 必须是 0–100 项的数组")));
        }
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or_else(|| ApiError::invalid(format!("{label} 必须是 0–100 项的数组")))?;
    if items.len() > 100 {
        return Err(ApiError::invalid(format!("{label} 必须是 0–100 项的数组")));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let obj = item
            .as_object()
            .ok_or_else(|| ApiError::invalid(format!("{label}[{index}] 必须是对象")))?;
        let finding_id = obj.get("findingId").and_then(Value::as_str).unwrap_or("");
        if finding_id.is_empty() || finding_id.encode_utf16().count() > 200 {
            return Err(ApiError::invalid(format!(
                "{label}[{index}].findingId 无效"
            )));
        }
        if !seen.insert(finding_id) {
            return Err(ApiError::invalid(format!("{label} 包含重复的问题 ID")));
        }
        let verdict = obj.get("verdict").and_then(Value::as_str).unwrap_or("");
        if !["approved", "returned"].contains(&verdict) {
            return Err(ApiError::invalid(format!(
                "{label}[{index}].verdict 必须是 approved 或 returned"
            )));
        }
        let mut decision = json!({"findingId": finding_id, "verdict": verdict});
        if let Some(summary) = obj.get("summary") {
            let Some(text) = summary.as_str() else {
                return Err(ApiError::invalid("summary 必须是字符串"));
            };
            if text.encode_utf16().count() > 1000 {
                return Err(ApiError::invalid("summary 超过 1000 字符"));
            }
            if text.trim().is_empty() {
                return Err(ApiError::invalid(format!(
                    "{label}[{index}].summary 不能为空"
                )));
            }
            decision["summary"] = json!(text);
        }
        out.push(decision);
    }
    Ok(out)
}
fn require_review_verdict(args: &Value, key: &str) -> ApiResult<String> {
    let value = opt_str(args, key, 40).unwrap_or_default();
    if !["approved", "changes_requested"].contains(&value.as_str()) {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 approved 或 changes_requested"
        )));
    }
    Ok(value)
}
fn review_rows(tasks: &[Value]) -> Vec<Value> {
    let by_id: std::collections::HashMap<&str, &Value> = tasks
        .iter()
        .filter_map(|task| task.get("id").and_then(Value::as_str).map(|id| (id, task)))
        .collect();
    let mut rows = Vec::new();
    for task in tasks {
        let task_id = task.get("id").and_then(Value::as_str).unwrap_or("");
        let task_title = task.get("title").and_then(Value::as_str).unwrap_or("");
        let reviews = task
            .get("reviews")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for review in reviews {
            let review_id = review.get("id").and_then(Value::as_str).unwrap_or("");
            let round = review.get("round").cloned().unwrap_or(Value::Null);
            let findings = review
                .get("findings")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for finding in findings {
                let fix_task_id = finding
                    .get("fixTaskId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let fix = if fix_task_id.is_empty() {
                    None
                } else {
                    by_id.get(fix_task_id).copied()
                };
                rows.push(json!({
                    "taskId": task_id,
                    "taskTitle": task_title,
                    "reviewId": review_id,
                    "round": round,
                    "findingId": finding.get("id").and_then(Value::as_str).unwrap_or(""),
                    "severity": finding.get("severity").cloned().unwrap_or(Value::Null),
                    "text": finding.get("text").cloned().unwrap_or(Value::Null),
                    "fixTaskId": fix_task_id,
                    "fixStatus": fix.and_then(|t| t.get("status")).and_then(Value::as_str).unwrap_or(""),
                    "resolvedAt": finding.get("resolvedAt").and_then(Value::as_str).unwrap_or(""),
                    "checks": finding.get("checks").and_then(Value::as_array).cloned().unwrap_or_default(),
                }));
            }
        }
    }
    rows
}
pub(crate) fn fix_task_for(
    data: &Value,
    task_id: &str,
    review_id: &str,
    finding_id: &str,
) -> Value {
    let tasks = data
        .get("tasks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let linked = |task: &&Value| {
        task.get("reviewSource")
            .and_then(|s| s.get("taskId"))
            .and_then(Value::as_str)
            == Some(task_id)
            && task
                .get("reviewSource")
                .and_then(|s| s.get("reviewId"))
                .and_then(Value::as_str)
                == Some(review_id)
            && task
                .get("reviewSource")
                .and_then(|s| s.get("findingId"))
                .and_then(Value::as_str)
                == Some(finding_id)
    };
    if let Some(task) = tasks.iter().find(linked) {
        return task.clone();
    }
    if let Some(task) = tasks.iter().find(|task| {
        task.get("id").and_then(Value::as_str) != Some(task_id)
            && task
                .get("reviewSource")
                .and_then(|s| s.get("findingId"))
                .and_then(Value::as_str)
                == Some(finding_id)
    }) {
        return task.clone();
    }
    Value::Null
}

impl Client {
    pub fn new(base: &str, token: String) -> ApiResult<Self> {
        let mut base =
            url::Url::parse(base).map_err(|_| ApiError::invalid("Invalid AgentSplit URL"))?;
        if !["http", "https"].contains(&base.scheme())
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
        {
            return Err(ApiError::invalid("Invalid AgentSplit URL"));
        }
        base.set_path("/");
        base.set_query(None);
        base.set_fragment(None);
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|_| ApiError::new(500, "CLIENT_ERROR", "Cannot initialize HTTP client"))?;
        Ok(Self {
            http,
            base,
            token,
            source: None,
        })
    }
    async fn api(&self, method: &str, path: &str, args: &Value) -> ApiResult<Value> {
        self.api_with_timeout(method, path, args, Duration::from_secs(30))
            .await
    }

    async fn api_with_timeout(
        &self,
        method: &str,
        path: &str,
        args: &Value,
        timeout: Duration,
    ) -> ApiResult<Value> {
        let mut url = self
            .base
            .join(path)
            .map_err(|_| ApiError::invalid("Invalid API path"))?;
        let read = method == "GET" || (method == "DELETE" && path != "/api/git/worktrees");
        if read {
            for (key, value) in args.as_object().into_iter().flatten() {
                if value.is_null() || value.as_str() == Some("") {
                    continue;
                }
                url.query_pairs_mut().append_pair(
                    key,
                    value
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| value.to_string())
                        .as_str(),
                );
            }
        }
        let mut request = self
            .http
            .request(method.parse().unwrap(), url)
            .bearer_auth(&self.token)
            .header("X-AgentSplit-Client", "mcp")
            .timeout(timeout);
        if !read {
            request = request.json(args);
        }
        let mut response = request.send().await.map_err(|_| {
            ApiError::new(502, "SERVER_UNREACHABLE", "Cannot reach AgentSplit service")
        })?;
        let status = response.status().as_u16();
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ApiError::new(502, "RESPONSE_ERROR", "Cannot read service response"))?
        {
            if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
                return Err(ApiError::new(
                    413,
                    "OUTPUT_TOO_LARGE",
                    "Service response exceeds limit",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| ApiError::new(502, "INVALID_RESPONSE", "Service returned invalid JSON"))?;
        if !(200..300).contains(&status) {
            let mut error = ApiError::new(
                status,
                value["code"].as_str().unwrap_or("API_ERROR"),
                value["error"].as_str().unwrap_or("Service request failed"),
            );
            error.body.details = Some(value);
            return Err(error);
        }
        Ok(value)
    }
    pub async fn discover(home: &Path) -> ApiResult<Self> {
        let mut candidates = Vec::new();
        if let Ok(base) =
            std::env::var("AGENTSPLIT_URL").or_else(|_| std::env::var("AGENTSPLIT_BASE_URL"))
        {
            candidates.push((
                base,
                std::env::var("AGENTSPLIT_TOKEN").unwrap_or_default(),
                "env".to_string(),
            ));
        }
        for (file, source) in [
            ("native-session.json", "native-session.json"),
            ("daemon.json", "daemon.json"),
            ("web-session.json", "web-session.json"),
        ] {
            if let Ok(file) = tokio::fs::File::open(home.join(file)).await
                && let Ok(raw) = bounded_read(file, 64 * 1024).await
                && let Ok(value) = serde_json::from_slice::<Value>(&raw)
                && let Some(base) = value["baseUrl"].as_str()
                && let Ok(url) = url::Url::parse(base)
                && url.scheme() == "http"
                && url.host_str().is_some_and(|h| {
                    h == "localhost"
                        || h.trim_matches(['[', ']'])
                            .parse::<std::net::IpAddr>()
                            .is_ok_and(|ip| ip.is_loopback())
                })
            {
                candidates.push((
                    base.into(),
                    value["token"].as_str().unwrap_or("").into(),
                    source.to_string(),
                ));
            }
        }
        for (base, token, source) in candidates {
            if let Ok(mut client) = Self::new(&base, token)
                && tokio::time::timeout(
                    Duration::from_millis(1500),
                    client.api("GET", "/api/state", &json!({})),
                )
                .await
                .is_ok_and(|r| r.is_ok())
            {
                client.source = Some(source);
                return Ok(client);
            }
        }
        Err(ApiError::new(
            503,
            "SERVER_UNREACHABLE",
            "未找到运行中的 AgentSplit 服务，请启动服务或设置 AGENTSPLIT_URL / AGENTSPLIT_TOKEN",
        ))
    }
    async fn call_agent_metrics(&self, args: &Value) -> ApiResult<Value> {
        let action = clipped(args.get("action").and_then(Value::as_str).unwrap_or(""), 20);
        let action = if action.is_empty() {
            "metrics"
        } else {
            action.as_str()
        };
        let path = clipped(args.get("path").and_then(Value::as_str).unwrap_or(""), 4096);
        match action {
            "snapshot" => {
                let mut body = Map::new();
                body.insert("path".into(), json!(path));
                body.insert(
                    "name".into(),
                    json!(clipped(
                        args.get("name").and_then(Value::as_str).unwrap_or(""),
                        120
                    )),
                );
                body.insert(
                    "pretty".into(),
                    json!(args.get("pretty") == Some(&Value::Bool(true))),
                );
                self.api("POST", "/api/agent-metrics/snapshots", &Value::Object(body))
                    .await
            }
            "list_snapshots" => {
                let mut query = Map::new();
                if let Some(limit) = args.get("limit").filter(|value| !value.is_null()) {
                    query.insert("limit".into(), limit.clone());
                }
                self.api("GET", "/api/agent-metrics/snapshots", &Value::Object(query))
                    .await
            }
            "compare" => {
                let mut query = Map::new();
                query.insert(
                    "a".into(),
                    json!(clipped(
                        args.get("a").and_then(Value::as_str).unwrap_or(""),
                        80
                    )),
                );
                query.insert(
                    "b".into(),
                    json!(clipped(
                        args.get("b").and_then(Value::as_str).unwrap_or(""),
                        80
                    )),
                );
                self.api("GET", "/api/agent-metrics/compare", &Value::Object(query))
                    .await
            }
            _ => {
                let mut query = Map::new();
                query.insert("path".into(), json!(path));
                if let Some(limit) = args.get("limit").filter(|value| !value.is_null()) {
                    query.insert("limit".into(), limit.clone());
                }
                self.api("GET", "/api/agent-metrics", &Value::Object(query))
                    .await
            }
        }
    }
    async fn call_project_budget(&self, args: &Value) -> ApiResult<Value> {
        let path = req_str(args, "path", 2048)?;
        match args.get("action").and_then(Value::as_str).unwrap_or("get") {
            "get" => {
                self.api("GET", "/api/project-budgets", &json!({"path": path}))
                    .await
            }
            "check" => {
                self.api("GET", "/api/project-budgets/check", &json!({"path": path}))
                    .await
            }
            _ => Err(ApiError::invalid(
                "action 必须是 get 或 check；预算只能由用户在界面或 API 中修改",
            )),
        }
    }
    async fn call_code_intelligence(&self, args: &Value) -> ApiResult<Value> {
        fn arg<'a>(args: &'a Value, key: &str) -> &'a str {
            args.get(key).and_then(Value::as_str).unwrap_or("")
        }
        let action = clipped(arg(args, "action"), 30);
        let action = if action.is_empty() {
            "summary"
        } else {
            action.as_str()
        };
        let path = clipped(arg(args, "path"), 4096);
        let mut query = Map::new();
        query.insert("path".into(), json!(path));
        let route = match action {
            "summary" => "/api/code-index/summary",
            "outline" => {
                query.insert("file".into(), json!(clipped(arg(args, "file"), 4096)));
                "/api/code-index/outline"
            }
            "symbols" => {
                query.insert("query".into(), json!(clipped(arg(args, "query"), 200)));
                query.insert("kind".into(), json!(clipped(arg(args, "kind"), 40)));
                if let Some(limit) = args.get("limit") {
                    query.insert("limit".into(), limit.clone());
                }
                "/api/code-index/symbols"
            }
            "references" => {
                query.insert("symbol".into(), json!(clipped(arg(args, "symbol"), 200)));
                if let Some(limit) = args.get("limit") {
                    query.insert("limit".into(), limit.clone());
                }
                "/api/code-index/references"
            }
            "impact" => {
                query.insert("file".into(), json!(clipped(arg(args, "file"), 4096)));
                query.insert("symbol".into(), json!(clipped(arg(args, "symbol"), 200)));
                if let Some(depth) = args.get("depth") {
                    query.insert("depth".into(), depth.clone());
                }
                "/api/code-index/impact"
            }
            "search" => {
                query.insert("q".into(), json!(clipped(arg(args, "query"), 500)));
                if let Some(limit) = args.get("limit") {
                    query.insert("limit".into(), limit.clone());
                }
                "/api/code-index/search"
            }
            "test_impact" => {
                let mut body = Map::new();
                body.insert("path".into(), json!(path));
                if let Some(changed) = args.get("changedFiles") {
                    body.insert("changedFiles".into(), changed.clone());
                }
                if let Some(limit) = args.get("limit") {
                    body.insert("maxTests".into(), limit.clone());
                }
                return self
                    .api("POST", "/api/test-impact", &Value::Object(body))
                    .await;
            }
            "diagnose" => {
                let mut body = Map::new();
                body.insert("path".into(), json!(path));
                body.insert(
                    "output".into(),
                    json!(
                        arg(args, "output")
                            .chars()
                            .take(100_000)
                            .collect::<String>()
                    ),
                );
                if let Some(changed) = args.get("changedFiles") {
                    body.insert("changedFiles".into(), changed.clone());
                }
                if let Some(attempts) = args.get("maxAttempts") {
                    body.insert("maxAttempts".into(), attempts.clone());
                }
                return self
                    .api_with_timeout(
                        "POST",
                        "/api/diagnose-failure",
                        &Value::Object(body),
                        Duration::from_secs(60),
                    )
                    .await;
            }
            _ => {
                return Err(ApiError::invalid(
                    "action 必须是 summary / outline / symbols / references / impact / search / test_impact / diagnose",
                ));
            }
        };
        self.api("GET", route, &Value::Object(query)).await
    }
    async fn call_agent_collab(&self, args: &Value) -> ApiResult<Value> {
        fn opt(value: Option<&Value>, max: usize) -> Option<String> {
            let text = clipped(value.and_then(Value::as_str).unwrap_or(""), max);
            if text.is_empty() { None } else { Some(text) }
        }
        let action = clipped(args.get("action").and_then(Value::as_str).unwrap_or(""), 20);
        let action = if action.is_empty() {
            "send"
        } else {
            action.as_str()
        };
        match action {
            "send" => {
                let mut body = Map::new();
                body.insert(
                    "to".into(),
                    json!(clipped(
                        args.get("to").and_then(Value::as_str).unwrap_or(""),
                        120
                    )),
                );
                if let Some(from) = opt(args.get("from"), 120) {
                    body.insert("from".into(), json!(from));
                }
                if let Some(kind) = args.get("kind") {
                    body.insert("kind".into(), kind.clone());
                }
                body.insert(
                    "goal".into(),
                    json!(clipped(
                        args.get("goal").and_then(Value::as_str).unwrap_or(""),
                        600
                    )),
                );
                body.insert(
                    "summary".into(),
                    json!(clipped(
                        args.get("summary").and_then(Value::as_str).unwrap_or(""),
                        3000
                    )),
                );
                if let Some(files) = args.get("files") {
                    body.insert("files".into(), files.clone());
                }
                if let Some(acceptance) = args.get("acceptance") {
                    body.insert("acceptance".into(), acceptance.clone());
                }
                if let Some(artifacts) = args.get("artifacts") {
                    body.insert("artifacts".into(), artifacts.clone());
                }
                if let Some(blockers) = args.get("blockers") {
                    body.insert("blockers".into(), blockers.clone());
                }
                if let Some(reply_to) = args.get("replyTo") {
                    body.insert("replyTo".into(), reply_to.clone());
                }
                self.api("POST", "/api/agent-collab/messages", &Value::Object(body))
                    .await
            }
            "inbox" => {
                let mut query = Map::new();
                query.insert(
                    "to".into(),
                    json!(clipped(
                        args.get("to").and_then(Value::as_str).unwrap_or(""),
                        120
                    )),
                );
                query.insert(
                    "status".into(),
                    json!(clipped(
                        args.get("status").and_then(Value::as_str).unwrap_or(""),
                        20
                    )),
                );
                if let Some(limit) = args.get("limit") {
                    query.insert("limit".into(), limit.clone());
                }
                self.api("GET", "/api/agent-collab/messages", &Value::Object(query))
                    .await
            }
            "ack" => {
                let id = clipped(args.get("id").and_then(Value::as_str).unwrap_or(""), 80);
                if id.is_empty() {
                    let mut error = ApiError::invalid("缺少必填参数 id");
                    error.body.details = Some(Value::Null);
                    return Err(error);
                }
                let encoded = encode_uri_component(&id);
                self.api(
                    "POST",
                    &format!("/api/agent-collab/messages/{encoded}/ack"),
                    &json!({}),
                )
                .await
            }
            "clear" => {
                let mut query = Map::new();
                query.insert(
                    "to".into(),
                    json!(clipped(
                        args.get("to").and_then(Value::as_str).unwrap_or(""),
                        120
                    )),
                );
                self.api(
                    "DELETE",
                    "/api/agent-collab/messages",
                    &Value::Object(query),
                )
                .await
            }
            _ => Err(ApiError::invalid(
                "action 必须是 send / inbox / ack / clear",
            )),
        }
    }
    async fn call_model_route(&self, args: &Value) -> ApiResult<Value> {
        let action = opt_str(args, "action", 20).unwrap_or_else(|| "route".into());
        match action.as_str() {
            "status" => {
                self.api("GET", "/api/adapters/model-policy", &json!({}))
                    .await
            }
            "outcome" => {
                let Some(ok) = args.get("ok").and_then(Value::as_bool) else {
                    return Err(ApiError::invalid("ok 必须是布尔值"));
                };
                let model = req_str(args, "model", 200)?;
                let role = opt_str(args, "role", 40).unwrap_or_else(|| "executor".into());
                let task_type = opt_str(args, "taskType", 80).unwrap_or_else(|| "general".into());
                let escalated = args
                    .get("escalate")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || args
                        .get("escalated")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                let mut body = json!({
                    "model": model,
                    "role": role,
                    "taskType": task_type,
                    "ok": ok,
                    "escalated": escalated,
                });
                if let Some(duration) = args.get("durationMs") {
                    let Some(number) = duration
                        .as_f64()
                        .filter(|value| value.is_finite() && *value >= 0.0 && value.fract() == 0.0)
                    else {
                        return Err(ApiError::invalid("durationMs 必须是非负整数"));
                    };
                    body["durationMs"] = if number <= u64::MAX as f64 {
                        json!(number as u64)
                    } else {
                        json!(number)
                    };
                }
                self.api("POST", "/api/model-outcome", &body).await
            }
            "route" => {
                let role = opt_str(args, "role", 40).unwrap_or_else(|| "executor".into());
                let adapter_id = opt_str(args, "adapterId", 80);
                let executor_model = clipped(
                    args.get("executorModel")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    200,
                );
                let task_type = opt_str(args, "taskType", 80).unwrap_or_else(|| "general".into());
                let escalate = args
                    .get("escalate")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let difficulty = opt_str(args, "difficulty", 20).unwrap_or_else(|| "auto".into());
                let exclude_models = args
                    .get("excludeModels")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut body = json!({
                    "role": role,
                    "taskType": task_type,
                    "escalate": escalate,
                    "difficulty": difficulty,
                    "excludeModels": exclude_models,
                });
                if let Some(adapter_id) = adapter_id {
                    body["adapterId"] = json!(adapter_id);
                } else {
                    body["adapterId"] = Value::Null;
                }
                body["executorModel"] = json!(executor_model);
                self.api_with_timeout("POST", "/api/model-route", &body, Duration::from_secs(60))
                    .await
            }
            _ => Err(ApiError::invalid("action 必须是 route / outcome / status")),
        }
    }

    async fn call_record_task_review(&self, args: &Value) -> ApiResult<Value> {
        let task_id = req_str(args, "taskId", 200)?;
        let reviewer = req_str(args, "reviewer", 200)?;
        let summary = req_str(args, "summary", 4000)?;
        let verdict = require_review_verdict(args, "verdict")?;
        let findings = review_findings(args.get("findings"), "findings")?;
        let decisions = review_decisions(args.get("recheckDecisions"), "recheckDecisions", false)?;
        let requested_revision = opt_u64(args, "revision")?;
        let auto_create_fix_tasks = opt_bool(args, "autoCreateFixTasks", true)?;
        let task_path = encode_uri_component(&task_id);
        let mut revision = if let Some(revision) = requested_revision {
            revision
        } else {
            let board = self.api("GET", "/api/tasks", &json!({})).await?;
            let exists = board
                .get("tasks")
                .and_then(Value::as_array)
                .is_some_and(|tasks| {
                    tasks.iter().any(|task| {
                        task.get("id").and_then(Value::as_str) == Some(task_id.as_str())
                    })
                });
            if !exists {
                return Err(ApiError::new(
                    404,
                    "TASK_NOT_FOUND",
                    format!("任务不存在：{task_id}"),
                ));
            }
            board
                .get("revision")
                .and_then(Value::as_u64)
                .ok_or_else(|| ApiError::new(502, "INVALID_RESPONSE", "任务列表缺少 revision"))?
        };
        let mut review_action = json!({
            "action": "record",
            "reviewer": reviewer,
            "summary": summary,
            "verdict": verdict,
            "findings": findings,
        });
        if !decisions.is_empty() {
            review_action["recheckDecisions"] = json!(decisions);
        }
        let recorded = self
            .api(
                "PATCH",
                &format!("/api/tasks/{task_path}"),
                &json!({"revision": revision, "reviewAction": review_action}),
            )
            .await?;
        let mut task = recorded.get("task").cloned().unwrap_or(Value::Null);
        let mut review = task
            .get("reviews")
            .and_then(Value::as_array)
            .and_then(|items| items.last())
            .cloned()
            .unwrap_or(Value::Null);
        revision = recorded
            .get("revision")
            .and_then(Value::as_u64)
            .unwrap_or(revision);
        let mut fix_tasks: Vec<Value> = Vec::new();
        let mut errors: Vec<Value> = Vec::new();
        let pending = if auto_create_fix_tasks {
            review
                .get("findings")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|finding| {
                    finding
                        .get("fixTaskId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .is_empty()
                })
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        for finding in pending {
            let finding_id = finding
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let review_id = review
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            match self
                .api(
                    "PATCH",
                    &format!("/api/tasks/{task_path}"),
                    &json!({
                        "revision": revision,
                        "reviewAction": {"action":"createFix","reviewId":review_id,"findingId":finding_id}
                    }),
                )
                .await
            {
                Ok(fixed) => {
                    revision = fixed.get("revision").and_then(Value::as_u64).unwrap_or(revision);
                    task = fixed.get("task").cloned().unwrap_or(task);
                    let fix_task = fix_task_for(&fixed, &task_id, review.get("id").and_then(Value::as_str).unwrap_or(""), &finding_id);
                    fix_tasks.push(json!({
                        "findingId": finding_id,
                        "taskId": fix_task.get("id").cloned().unwrap_or(Value::Null),
                        "task": fix_task,
                    }));
                    review = task
                        .get("reviews")
                        .and_then(Value::as_array)
                        .and_then(|items| items.iter().find(|entry| entry.get("id") == review.get("id")))
                        .cloned()
                        .unwrap_or(review);
                }
                Err(error) => {
                    errors.push(json!({
                        "findingId": finding_id,
                        "error": error.body.error,
                        "status": error.status.as_u16(),
                        "code": error.body.code,
                    }));
                    fix_tasks.push(json!({"findingId": finding_id, "error": error.body.error}));
                    break;
                }
            }
        }
        Ok(json!({
            "revision": revision,
            "task": task,
            "review": review,
            "reviewId": review.get("id").cloned().unwrap_or(Value::Null),
            "findings": review.get("findings").cloned().unwrap_or_else(|| json!([])),
            "fixTasks": fix_tasks,
            "errors": errors,
        }))
    }

    async fn call_create_task_fix(&self, args: &Value) -> ApiResult<Value> {
        let task_id = req_str(args, "taskId", 200)?;
        let revision = req_u64(args, "revision")?;
        let review_id = req_str(args, "reviewId", 200)?;
        let finding_id = req_str(args, "findingId", 200)?;
        let task_path = encode_uri_component(&task_id);
        let data = self.api(
            "PATCH",
            &format!("/api/tasks/{task_path}"),
                &json!({"revision": revision, "reviewAction": {"action":"createFix","reviewId":review_id,"findingId":finding_id}}),
            )
            .await?;
        let fix_task = fix_task_for(&data, &task_id, &review_id, &finding_id);
        Ok(json!({
            "revision": data.get("revision").cloned().unwrap_or(Value::Null),
            "task": data.get("task").cloned().unwrap_or(Value::Null),
            "fixTask": fix_task,
        }))
    }

    async fn call_recheck_task_findings(&self, args: &Value) -> ApiResult<Value> {
        let task_id = req_str(args, "taskId", 200)?;
        let reviewer = req_str(args, "reviewer", 200)?;
        let summary = req_str(args, "summary", 4000)?;
        let decisions = review_decisions(args.get("decisions"), "decisions", true)?;
        let findings = review_findings(args.get("findings"), "findings")?;
        let task_path = encode_uri_component(&task_id);
        let requested_revision = opt_u64(args, "revision")?;
        let board = self.api("GET", "/api/tasks", &json!({})).await?;
        let tasks = board
            .get("tasks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let Some(task) = tasks
            .iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(task_id.as_str()))
        else {
            return Err(ApiError::new(
                404,
                "TASK_NOT_FOUND",
                format!("任务不存在：{task_id}"),
            ));
        };
        let board_revision = board
            .get("revision")
            .and_then(Value::as_u64)
            .ok_or_else(|| ApiError::new(502, "INVALID_RESPONSE", "任务列表缺少 revision"))?;
        if let Some(requested) = requested_revision
            && requested != board_revision
        {
            return Err(ApiError::new(
                409,
                "TASK_REVISION",
                "任务列表已被其他窗口修改，请刷新后重试",
            ));
        }
        let open_ids: std::collections::HashSet<String> = review_rows(std::slice::from_ref(task))
            .into_iter()
            .filter(|row| {
                row.get("resolvedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty()
            })
            .filter_map(|row| {
                row.get("findingId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect();
        for decision in &decisions {
            let finding_id = decision
                .get("findingId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !open_ids.contains(finding_id) {
                return Err(ApiError::new(
                    409,
                    "FINDING_NOT_OPEN",
                    format!("问题不存在或不在待复审状态：{finding_id}"),
                ));
            }
        }
        let mut remaining = open_ids.clone();
        for decision in &decisions {
            if decision.get("verdict").and_then(Value::as_str) == Some("approved")
                && let Some(id) = decision.get("findingId").and_then(Value::as_str)
            {
                remaining.remove(id);
            }
        }
        let verdict = if !remaining.is_empty() || !findings.is_empty() {
            "changes_requested"
        } else {
            "approved"
        };
        let mut review_action = json!({
            "action":"record",
            "reviewer": reviewer,
            "summary": summary,
            "verdict": verdict,
            "findings": findings,
        });
        if !decisions.is_empty() {
            review_action["recheckDecisions"] = json!(decisions);
        }
        let data = self
            .api(
                "PATCH",
                &format!("/api/tasks/{task_path}"),
                &json!({"revision": board_revision, "reviewAction": review_action}),
            )
            .await?;
        let task = data.get("task").cloned().unwrap_or(Value::Null);
        let review = task
            .get("reviews")
            .and_then(Value::as_array)
            .and_then(|items| items.last())
            .cloned()
            .unwrap_or(Value::Null);
        let open_findings = review_rows(std::slice::from_ref(&task))
            .into_iter()
            .filter(|row| {
                row.get("resolvedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty()
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "revision": data.get("revision").cloned().unwrap_or(Value::Null),
            "task": task,
            "review": review,
            "verdict": verdict,
            "openFindings": open_findings,
        }))
    }

    async fn call_list_task_findings(&self, args: &Value) -> ApiResult<Value> {
        let project_path = opt_str(args, "projectPath", 2048);
        let task_id = opt_str(args, "taskId", 200);
        let status = opt_str(args, "status", 20).unwrap_or_else(|| "open".into());
        if !["open", "resolved", "all"].contains(&status.as_str()) {
            return Err(ApiError::invalid("status 必须是 open/resolved/all"));
        }
        let data = self.api("GET", "/api/tasks", &json!({})).await?;
        let mut tasks = data
            .get("tasks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(project_path) = project_path {
            tasks.retain(|task| {
                same_path(
                    task.get("projectPath")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    &project_path,
                )
            });
        }
        if let Some(task_id) = task_id {
            tasks.retain(|task| task.get("id").and_then(Value::as_str) == Some(task_id.as_str()));
        }
        let rows = review_rows(&tasks);
        let pending = rows
            .iter()
            .filter(|row| {
                row.get("resolvedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty()
            })
            .count();
        let findings = rows
            .into_iter()
            .filter(|row| match status.as_str() {
                "all" => true,
                "open" => row
                    .get("resolvedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty(),
                "resolved" => !row
                    .get("resolvedAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty(),
                _ => true,
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "revision": data.get("revision").cloned().unwrap_or(Value::Null),
            "status": status,
            "pending": pending,
            "findings": findings,
        }))
    }

    fn route_segment(value: &str, key: &str) -> ApiResult<String> {
        let id = value.trim();
        if id.is_empty()
            || matches!(id, "." | "..")
            || id.contains(['/', '?', '#', '\\'])
            || id.chars().any(char::is_control)
        {
            return Err(ApiError::invalid(format!("Invalid {key}")));
        }
        let encoded = encode_uri_component(id);
        Ok(encoded)
    }

    async fn call_goal_run_tool(&self, name: &str, args: &Value) -> ApiResult<Value> {
        match name {
            "create_goal" => {
                self.api_with_timeout("POST", "/api/goals", args, Duration::from_secs(60))
                    .await
            }
            "plan_goal" => {
                let goal_id =
                    Self::route_segment(&extra_require_str(args, "goalId", 200)?, "goalId")?;
                let llm = args.get("planner").and_then(Value::as_str) == Some("llm")
                    || args.get("useLlm").and_then(Value::as_bool) == Some(true);
                let mut body = Map::new();
                if let Some(plan) = args.get("plan") {
                    body.insert("plan".into(), plan.clone());
                }
                if let Some(steps) = args.get("steps") {
                    body.insert("steps".into(), steps.clone());
                }
                let planner = if llm {
                    "llm"
                } else if args.get("planner").and_then(Value::as_str) == Some("agent")
                    || args.get("plan").is_some()
                    || args.get("steps").is_some()
                {
                    "agent"
                } else {
                    "template"
                };
                body.insert("planner".into(), json!(planner));
                if llm {
                    body.insert("useLlm".into(), json!(true));
                }
                if let Some(provider) = args.get("provider") {
                    body.insert("provider".into(), provider.clone());
                }
                if let Some(model) = args.get("model") {
                    body.insert("model".into(), model.clone());
                }
                if let Some(fallback) = args.get("fallbackToTemplate") {
                    body.insert("fallbackToTemplate".into(), fallback.clone());
                }
                let requested_timeout = args
                    .get("timeoutMs")
                    .and_then(Value::as_f64)
                    .unwrap_or(180000.0);
                if let Some(timeout_value) = args.get("timeoutMs") {
                    body.insert("timeoutMs".into(), timeout_value.clone());
                }
                let timeout_ms = if llm {
                    (requested_timeout + 30_000.0).clamp(60_000.0, 600_000.0)
                } else {
                    60_000.0
                };
                let timeout = Duration::from_millis(timeout_ms as u64);
                self.api_with_timeout(
                    "POST",
                    &format!("/api/goals/{goal_id}/plan"),
                    &Value::Object(body),
                    timeout,
                )
                .await
            }
            "approve_plan" => {
                let goal_id =
                    Self::route_segment(&extra_require_str(args, "goalId", 200)?, "goalId")?;
                let mut body = Map::new();
                if let Some(policy) = args.get("policy") {
                    body.insert("policy".into(), policy.clone());
                }
                self.api_with_timeout(
                    "POST",
                    &format!("/api/goals/{goal_id}/plan/approve"),
                    &Value::Object(body),
                    Duration::from_secs(120),
                )
                .await
            }
            "start_run" => {
                let goal_id =
                    Self::route_segment(&extra_require_str(args, "goalId", 200)?, "goalId")?;
                let mut body = Map::new();
                if let Some(auto_approve) = args.get("autoApprove") {
                    body.insert("autoApprove".into(), auto_approve.clone());
                }
                if let Some(policy) = args.get("policy") {
                    body.insert("policy".into(), policy.clone());
                }
                self.api_with_timeout(
                    "POST",
                    &format!("/api/goals/{goal_id}/runs"),
                    &Value::Object(body),
                    Duration::from_secs(120),
                )
                .await
            }
            "run_status" => {
                if let Some(run_id) = opt_str(args, "runId", 200) {
                    let run_id = Self::route_segment(&run_id, "runId")?;
                    return self
                        .api("GET", &format!("/api/runs/{run_id}"), &json!({}))
                        .await;
                }
                let mut query = Map::new();
                if let Some(goal_id) = opt_str(args, "goalId", 200) {
                    query.insert("goalId".into(), json!(goal_id));
                }
                self.api("GET", "/api/runs", &Value::Object(query)).await
            }
            "pause_run" | "resume_run" | "cancel_run" => {
                let run_id = Self::route_segment(&extra_require_str(args, "runId", 200)?, "runId")?;
                let action = name.trim_end_matches("_run");
                self.api("POST", &format!("/api/runs/{run_id}/{action}"), &json!({}))
                    .await
            }
            "report_step_result" => {
                let run_id = Self::route_segment(&extra_require_str(args, "runId", 200)?, "runId")?;
                self.api_with_timeout(
                    "POST",
                    &format!("/api/runs/{run_id}/report"),
                    args,
                    Duration::from_secs(180),
                )
                .await
            }
            "ask_orchestrator" => {
                let run_id = Self::route_segment(&extra_require_str(args, "runId", 200)?, "runId")?;
                self.api("POST", &format!("/api/runs/{run_id}/escalate"), args)
                    .await
            }
            "replan_run" => {
                if args.get("mode").and_then(Value::as_str) == Some("auto") {
                    return Err(ApiError::new(
                        403,
                        "INSUFFICIENT_SCOPE",
                        "MCP 客户端不能直接应用自动重规划，请使用 propose 模式等待人工批准",
                    ));
                }
                let run_id = Self::route_segment(&extra_require_str(args, "runId", 200)?, "runId")?;
                let mut body = Map::new();
                for key in ["reason", "mode", "provider", "model"] {
                    if let Some(value) = args.get(key) {
                        body.insert(key.into(), value.clone());
                    }
                }
                self.api_with_timeout(
                    "POST",
                    &format!("/api/runs/{run_id}/replan"),
                    &Value::Object(body),
                    Duration::from_secs(300),
                )
                .await
            }
            "get_run_context" => {
                let run_id = Self::route_segment(&extra_require_str(args, "runId", 200)?, "runId")?;
                self.api("GET", &format!("/api/runs/{run_id}/context"), &json!({}))
                    .await
            }
            "append_run_context" => {
                let run_id = Self::route_segment(&extra_require_str(args, "runId", 200)?, "runId")?;
                let mut body = Map::new();
                if let Some(text) = args.get("text") {
                    body.insert("text".into(), text.clone());
                }
                self.api(
                    "POST",
                    &format!("/api/runs/{run_id}/context"),
                    &Value::Object(body),
                )
                .await
            }
            "list_decisions" => {
                let mut query = Map::new();
                if let Some(status) = opt_str(args, "status", 20) {
                    query.insert("status".into(), json!(status));
                }
                self.api("GET", "/api/decisions", &Value::Object(query))
                    .await
            }
            _ => Err(ApiError::invalid("未知目标或运行工具")),
        }
    }

    pub async fn call(&self, name: &str, args: &Value, profile: &str) -> ApiResult<Value> {
        let normalized = if args.is_object() {
            args.clone()
        } else {
            json!({})
        };
        let args = &normalized;
        if matches!(name, "run_workbuddy" | "run_zcode") {
            let tool = preflight_tool(name, profile)?;
            return run_standalone(
                name,
                args,
                &ServerConfig::default().home,
                &tool["inputSchema"],
            )
            .await;
        }
        authorize(name, args, profile)?;
        if name == "project_budget" {
            return self.call_project_budget(args).await;
        }
        if name == "agent_metrics" {
            return self.call_agent_metrics(args).await;
        }
        if name == "code_intelligence" {
            return self.call_code_intelligence(args).await;
        }
        if name == "agent_collab" {
            return self.call_agent_collab(args).await;
        }
        if name == "model_route" {
            return self.call_model_route(args).await;
        }
        if name == "record_task_review" {
            return self.call_record_task_review(args).await;
        }
        if name == "create_task_fix" {
            return self.call_create_task_fix(args).await;
        }
        if name == "recheck_task_findings" {
            return self.call_recheck_task_findings(args).await;
        }
        if name == "list_task_findings" {
            return self.call_list_task_findings(args).await;
        }
        if [
            "replan_run",
            "create_goal",
            "plan_goal",
            "approve_plan",
            "start_run",
            "run_status",
            "pause_run",
            "resume_run",
            "cancel_run",
            "report_step_result",
            "ask_orchestrator",
            "get_run_context",
            "append_run_context",
            "list_decisions",
        ]
        .contains(&name)
        {
            return self.call_goal_run_tool(name, args).await;
        }
        let Some((_, method, path)) = ROUTES.iter().find(|r| r.0 == name) else {
            return self.extra_tool(name, args).await;
        };
        let resource_id = args.get("id").cloned();
        let mut args = args.clone();
        let mut path = path.to_string();
        for key in ["id", "paneId"] {
            if path.contains(&format!(":{key}")) {
                let id = args[key]
                    .as_str()
                    .filter(|s| {
                        !s.is_empty() && !s.contains('/') && !s.contains('?') && !s.contains('#')
                    })
                    .ok_or_else(|| ApiError::invalid("Invalid resource id"))?;
                let encoded = encode_uri_component(id);
                path = path.replace(&format!(":{key}"), &encoded);
                args.as_object_mut().unwrap().remove(key);
            }
        }
        if name == "spawn_pane" && args.get("cwd").is_none() && args["projectPath"].is_string() {
            args["cwd"] = args["projectPath"].clone();
        }
        if name == "worktree_risks" && args["active"].is_boolean() {
            if args["active"] == true {
                args["active"] = json!(1);
            } else {
                args.as_object_mut().unwrap().remove("active");
            }
        }
        if name == "knowledge_read" {
            let path = extra_require_str(&args, "path", 500)?;
            args["path"] = json!(path);
        }
        if name == "recall_sessions" {
            let query = extra_require_str(&args, "query", 300)?;
            args["query"] = json!(query);
        }
        if name == "remote_import" {
            let file_path = extra_require_str(&args, "filePath", 2048)?;
            args["filePath"] = json!(file_path);
            if let Some(path) = args
                .get("sshConfigPath")
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
                .map(ToOwned::to_owned)
            {
                args["sshConfigPath"] = json!(clipped(&path, 2048));
            }
        }
        if name == "reflect" {
            let project_path = extra_require_str(&args, "projectPath", 2048)?;
            let text = clipped(args.get("text").and_then(Value::as_str).unwrap_or(""), 1800);
            let kind = args["kind"]
                .as_str()
                .filter(|kind| !kind.is_empty())
                .unwrap_or("fact");
            let confidence = args.get("confidence").cloned();
            let ttl_ms = args.get("ttlMs").cloned();
            args = json!({
                "projectPath": project_path,
                "text": text,
                "kind": kind,
            });
            if let Some(confidence) = confidence {
                args["confidence"] = confidence;
            }
            if let Some(ttl_ms) = ttl_ms {
                args["ttlMs"] = ttl_ms;
            }
        }
        if matches!(name, "list_project_sessions" | "list_ports") && args["refresh"].is_boolean() {
            if args["refresh"] == true {
                args["refresh"] = json!(1);
            } else {
                args.as_object_mut().unwrap().remove("refresh");
            }
        }
        if ["recall", "knowledge_search", "recall_sessions"].contains(&name)
            && let Some(query) = args.as_object_mut().unwrap().remove("query")
        {
            args["q"] = query;
        }
        if name == "search_project" {
            if let Some(case) = args.as_object_mut().unwrap().remove("caseSensitive")
                && case == true
            {
                args["case"] = json!(1);
            }
            if args.get("regex").is_some() {
                if args["regex"] == true {
                    args["regex"] = json!(1);
                } else {
                    args.as_object_mut().unwrap().remove("regex");
                }
            }
        }
        if name == "git_diff" && args.get("staged").is_some() {
            if args["staged"] == true {
                args["staged"] = json!(1);
            } else {
                args.as_object_mut().unwrap().remove("staged");
            }
        }
        let (list_task_status, list_task_project, list_task_include_activity) =
            if name == "list_tasks" {
                let object = args.as_object_mut().unwrap();
                let status = object.remove("status");
                let project = object.remove("projectPath");
                let include_activity = object.get("includeActivity") == Some(&Value::Bool(true));
                object.remove("includeActivity");
                (status, project, include_activity)
            } else {
                (None, None, false)
            };
        if name == "write_file" {
            args["autoCheck"] = json!(true);
        }
        if name == "task_monitor" {
            args["live"] = json!(1);
        }
        let extra_timeout = match name {
            "apply_patch" => Some(Duration::from_secs(60)),
            "verify" => Some(Duration::from_secs(600)),
            "knowledge_search" | "knowledge_read" => Some(Duration::from_secs(15)),
            "get_diagnostics" => {
                let timeout = args["timeoutMs"].as_f64().unwrap_or(30000.0);
                Some(Duration::from_millis(
                    (timeout + 10000.0).clamp(5000.0, 150000.0) as u64,
                ))
            }
            _ => None,
        };
        let mut value = if let Some(timeout) = extra_timeout {
            self.api_with_timeout(method, &path, &args, timeout).await?
        } else {
            self.api(method, &path, &args).await?
        };
        if name == "list_tasks" {
            let mut tasks = value["tasks"].as_array().cloned().unwrap_or_default();
            tasks.retain(|t| {
                list_task_status.as_ref().is_none_or(|s| t["status"] == *s)
                    && list_task_project.as_ref().is_none_or(|p| {
                        same_path(
                            t["projectPath"].as_str().unwrap_or(""),
                            p.as_str().unwrap_or(""),
                        )
                    })
            });
            if !list_task_include_activity {
                for task in &mut tasks {
                    task.as_object_mut().unwrap().remove("activity");
                }
            }
            value["tasks"] = json!(tasks);
        }
        if ["create_task", "update_task"].contains(&name) {
            let object = value.as_object_mut().unwrap();
            object.remove("tasks");
        }
        if name == "delete_task" {
            return Ok(json!({"revision":value["revision"],"deleted":resource_id}));
        }
        if name == "list_panes" {
            let project = args["projectPath"].as_str().unwrap_or("");
            let panes = value["panes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|pane| {
                    project.is_empty()
                        || pane["cwd"]
                            .as_str()
                            .is_some_and(|cwd| Path::new(cwd).starts_with(project))
                        || pane["projectPath"]
                            .as_str()
                            .is_some_and(|path| !project.is_empty() && same_path(path, project))
                })
                .map(pane_summary)
                .collect::<Vec<_>>();
            return Ok(json!({
                "version": value["version"],
                "platform": value["platform"],
                "defaultCwd": value["defaultCwd"],
                "configDir": value["configDir"],
                "maxPanes": value["maxPanes"],
                "panes": panes,
            }));
        }
        if name == "list_tasks" || name == "create_task" || name == "update_task" {
            let keys: &[&str] = match name {
                "list_tasks" => &["revision", "tasks"],
                "create_task" => &["revision", "task", "readyTasks"],
                "update_task" => &["revision", "task", "readyTasks", "worktree"],
                _ => unreachable!(),
            };
            let mut output = Map::new();
            for key in keys {
                if let Some(value) = value.get(*key) {
                    output.insert((*key).to_string(), value.clone());
                }
            }
            if name != "list_tasks" && output.get("readyTasks").is_none_or(Value::is_null) {
                output.insert("readyTasks".into(), json!([]));
            }
            return Ok(Value::Object(output));
        }
        Ok(value)
    }
}
fn tool_metadata(name: &str) -> Option<&'static Value> {
    metadata()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == name)
}
fn preflight_tool(name: &str, profile: &str) -> ApiResult<&'static Value> {
    let tool = tool_metadata(name)
        .ok_or_else(|| ApiError::new(400, "UNKNOWN_TOOL", format!("未知工具：{name}")))?;
    if !allowed(name, profile) {
        return Err(ApiError::new(
            403,
            "TOOL_NOT_IN_PROFILE",
            format!("工具 {name} 不在当前工具集（profile={profile}）内"),
        ));
    }
    Ok(tool)
}
fn legacy_string(args: &Value, key: &str, max: usize) -> ApiResult<String> {
    let Some(value) = args.get(key).filter(|value| !value.is_null()) else {
        return Err(ApiError::invalid(format!("{key} 必须是非空字符串")));
    };
    let Some(text) = value.as_str() else {
        return Err(ApiError::invalid(format!("{key} 必须是字符串")));
    };
    if text.encode_utf16().count() > max {
        return Err(ApiError::invalid(format!("{key} 超过 {max} 字符")));
    }
    if text.is_empty() {
        return Err(ApiError::invalid(format!("{key} 必须是非空字符串")));
    }
    Ok(text.to_string())
}
fn legacy_array(args: &Value, key: &str, min: usize, max: usize) -> ApiResult<()> {
    let valid_len = args
        .get(key)
        .and_then(Value::as_array)
        .is_some_and(|items| (min..=max).contains(&items.len()));
    if !valid_len {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 {min}–{max} 项的数组"
        )));
    }
    Ok(())
}
fn legacy_string_array(args: &Value, key: &str, min: usize, max: usize) -> ApiResult<()> {
    legacy_array(args, key, min, max)?;
    let invalid_item = args[key]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item.as_str().is_none_or(str::is_empty));
    if invalid_item {
        return Err(ApiError::invalid(format!("{key} 只能包含非空字符串")));
    }
    Ok(())
}
fn legacy_integer(args: &Value, key: &str, min: i64, max: i64) -> ApiResult<()> {
    let Some(value) = args.get(key).filter(|value| !value.is_null()) else {
        return Err(ApiError::invalid(format!("{key} 必须是整数")));
    };
    let valid = value.as_f64().is_some_and(|number| {
        number.is_finite() && number.fract() == 0.0 && number >= min as f64 && number <= max as f64
    });
    if !valid {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 {min}–{max} 的整数"
        )));
    }
    Ok(())
}
fn legacy_required_strings(args: &Value, fields: &[(&str, usize)]) -> ApiResult<()> {
    for &(key, max) in fields {
        legacy_string(args, key, max)?;
    }
    Ok(())
}
fn validate_required_legacy(name: &str, args: &Value) -> ApiResult<()> {
    const SAFE_INT: i64 = 9_007_199_254_740_991;
    match name {
        "read_pane" | "close_pane" | "restart_pane" => {
            legacy_required_strings(args, &[("paneId", 200)])
        }
        "send_input" => legacy_required_strings(args, &[("paneId", 200), ("data", 100000)]),
        "wait_for_pane" => {
            legacy_string(args, "paneId", 200)?;
            match args.get("until") {
                None | Some(Value::Null) => Err(ApiError::invalid(
                    "until 必须是 working / blocked / idle / stopped / attention 之一",
                )),
                Some(Value::String(value)) => {
                    if value.encode_utf16().count() > 40 {
                        return Err(ApiError::invalid("until 超过 40 字符"));
                    }
                    if !["working", "blocked", "idle", "stopped", "attention"]
                        .contains(&value.as_str())
                    {
                        return Err(ApiError::invalid(
                            "until 必须是 working / blocked / idle / stopped / attention 之一",
                        ));
                    }
                    Ok(())
                }
                Some(_) => Err(ApiError::invalid("until 必须是字符串")),
            }
        }
        "delegate_prompt" => legacy_required_strings(args, &[("paneId", 200), ("prompt", 6000)]),
        "delegate_batch" => legacy_array(args, "tasks", 1, 6),
        "call_agent" | "run_workbuddy" | "run_zcode" => {
            let max = if name == "call_agent" { 6000 } else { 8000 };
            legacy_string(args, "prompt", max).map(|_| ())
        }
        "agent_comparison" => {
            legacy_string(args, "projectPath", 2048)?;
            legacy_string(args, "prompt", 6000)?;
            legacy_string_array(args, "paneIds", 2, 6)
        }
        "comparison_archive" | "delegation_history" => {
            legacy_string(args, "projectPath", 2048).map(|_| ())
        }
        "project_budget"
        | "worktree_risks"
        | "worktree_prune"
        | "list_checkpoints"
        | "list_project_files"
        | "list_scripts"
        | "list_ports"
        | "git_status"
        | "git_log"
        | "git_branches"
        | "git_stage_all"
        | "git_push"
        | "git_fetch"
        | "git_pull"
        | "worktree_list"
        | "list_project_sessions"
        | "session_history"
        | "session_usage" => legacy_string(args, "path", 2048).map(|_| ()),
        "agent_resources" => legacy_string(args, "agentId", 80).map(|_| ()),
        "create_task" => legacy_string(args, "title", 300).map(|_| ()),
        "update_task" | "delete_task" => {
            legacy_string(args, "id", 200)?;
            legacy_integer(args, "revision", 0, SAFE_INT)
        }
        "preview_dispatch" => legacy_string_array(args, "taskIds", 1, 6),
        "dispatch_tasks" => {
            legacy_integer(args, "revision", 0, SAFE_INT)?;
            legacy_array(args, "items", 1, 6)
        }
        "record_task_review" => {
            legacy_required_strings(
                args,
                &[
                    ("taskId", 200),
                    ("reviewer", 200),
                    ("summary", 4000),
                    ("verdict", 40),
                ],
            )?;
            let verdict = args["verdict"].as_str().unwrap_or("");
            if !["approved", "changes_requested"].contains(&verdict) {
                return Err(ApiError::invalid(
                    "verdict 必须是 approved 或 changes_requested",
                ));
            }
            Ok(())
        }
        "create_task_fix" => {
            legacy_string(args, "taskId", 200)?;
            legacy_integer(args, "revision", 0, SAFE_INT)?;
            legacy_required_strings(args, &[("reviewId", 200), ("findingId", 200)])
        }
        "recheck_task_findings" => {
            legacy_required_strings(
                args,
                &[("taskId", 200), ("reviewer", 200), ("summary", 4000)],
            )?;
            match args.get("decisions") {
                Some(Value::Array(items)) if items.len() <= 100 => Ok(()),
                _ => Err(ApiError::invalid("decisions 必须是 0–100 项的数组")),
            }
        }
        "session_detail" => {
            legacy_required_strings(args, &[("path", 2048), ("id", 200), ("tool", 40)])
        }
        "create_checkpoint" => legacy_required_strings(args, &[("path", 2048), ("label", 80)]),
        "checkpoint_diff" => legacy_required_strings(args, &[("path", 2048), ("id", 200)]),
        "restore_checkpoint" => {
            legacy_required_strings(args, &[("path", 2048), ("id", 200)])?;
            legacy_string_array(args, "files", 1, 500)
        }
        "search_project" => legacy_required_strings(args, &[("path", 2048), ("q", 400)]),
        "read_file" => legacy_required_strings(args, &[("path", 2048), ("file", 1024)]),
        "write_file" => {
            if !args.get("content").is_some_and(Value::is_string) {
                return Err(ApiError::invalid("content 必须是字符串"));
            }
            legacy_required_strings(args, &[("path", 2048), ("file", 1024)])
        }
        "run_script" => legacy_required_strings(args, &[("path", 2048), ("name", 200)]),
        "git_diff" | "git_stage" | "git_unstage" => {
            legacy_required_strings(args, &[("path", 2048), ("file", 1024)])
        }
        "git_branch" | "git_switch" => {
            legacy_required_strings(args, &[("path", 2048), ("name", 300)])
        }
        "git_commit" => legacy_required_strings(args, &[("path", 2048), ("message", 5000)]),
        "git_merge" => legacy_required_strings(args, &[("path", 2048), ("source", 200)]),
        "worktree_create" => legacy_required_strings(args, &[("path", 2048), ("branch", 300)]),
        "worktree_remove" => {
            legacy_required_strings(args, &[("path", 2048), ("worktreePath", 2048)])
        }
        "merge_preflight" => legacy_required_strings(
            args,
            &[("path", 2048), ("source", 2048), ("destination", 2048)],
        ),
        _ => Ok(()),
    }
}
fn validate_runtime(name: &str, args: &Value, schema: &Value) -> ApiResult<()> {
    // Preserve legacy validation order: verify/review check cwd first, and
    // remote_workspaces validates by action, leaving port coercion and
    // forwarding rules to the same endpoint that normalizes saved targets.
    if matches!(name, "verify" | "review_diff" | "remote_workspaces") {
        return Ok(());
    }
    let extra = EXTRA_TOOLS.contains(&name);
    if !extra {
        validate_required_legacy(name, args)?;
    }
    let adjusted = if extra {
        let mut copy = schema.clone();
        if let Some(object) = copy.as_object_mut() {
            // Legacy extra handlers validate missing fields themselves (and
            // often distinguish API 400 responses from local tool errors).
            object.remove("required");
        }
        Some(copy)
    } else if name == "spawn_pane" {
        let mut copy = schema.clone();
        if let Some(remote) = copy
            .get_mut("properties")
            .and_then(|properties| properties.get_mut("remote"))
        {
            *remote = json!({"type":"object"});
        }
        Some(copy)
    } else if name == "list_panes" {
        let mut copy = schema.clone();
        if let Some(object) = copy.as_object_mut() {
            object.remove("additionalProperties");
        }
        Some(copy)
    } else {
        None
    };
    let checked = adjusted.as_ref().unwrap_or(schema);
    match validate(args, checked, "arguments") {
        Err(mut error)
            if extra
                && !matches!(
                    name,
                    "remote_exec"
                        | "agent_collab"
                        | "remote_job"
                        | "code_intelligence"
                        | "model_route"
                ) =>
        {
            error.body.details = Some(Value::Null);
            Err(error)
        }
        result => result,
    }
}
fn authorize(name: &str, args: &Value, profile: &str) -> ApiResult<()> {
    let tool = preflight_tool(name, profile)?;
    validate_runtime(name, args, &tool["inputSchema"])
}
async fn run_standalone(name: &str, args: &Value, home: &Path, schema: &Value) -> ApiResult<Value> {
    let started = std::time::Instant::now();
    let result = match validate_runtime(name, args, schema) {
        Ok(()) => external::run(name, args, home).await,
        Err(error) => Err(error),
    };
    external::record_standalone_audit(name, args, home, started.elapsed(), &result).await;
    result
}
async fn invoke(home: &Path, profile: &str, name: &str, args: &Value) -> ApiResult<Value> {
    let tool = preflight_tool(name, profile)?;
    let normalized = if args.is_object() {
        args.clone()
    } else {
        json!({})
    };
    let args = &normalized;
    if matches!(name, "run_workbuddy" | "run_zcode") {
        return run_standalone(name, args, home, &tool["inputSchema"]).await;
    }
    Client::discover(home)
        .await?
        .call(name, args, profile)
        .await
}
fn error_payload(error: &ApiError) -> Value {
    let code = error.body.code.as_deref();
    // Local argument errors mirror toolError(message) without a status. API
    // errors carry details and retain their HTTP status.
    let include_status = error.body.details.is_some()
        || !matches!(
            code,
            Some("INVALID_ARGUMENTS" | "UNKNOWN_TOOL" | "CANCELLED")
        );
    let mut payload = json!({"error":error.body.error.clone()});
    if include_status {
        payload["status"] = json!(error.status.as_u16());
    }
    if let Some(code) = code {
        payload["code"] = json!(code);
    }
    payload
}
fn tool_result(value: Value) -> Value {
    json!({"resultType":"complete","content":[{"type":"text","text":value.to_string()}],"structuredContent":value,"isError":false})
}
fn tool_error_result(error: &ApiError) -> Value {
    let payload = error_payload(error);
    json!({"resultType":"complete","content":[{"type":"text","text":payload.to_string()}],"isError":true})
}
async fn bounded_read(
    reader: impl tokio::io::AsyncRead + Unpin,
    limit: usize,
) -> ApiResult<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > limit {
        return Err(ApiError::new(413, "BODY_TOO_LARGE", "Input exceeds limit"));
    }
    Ok(bytes)
}
fn same_path(a: &str, b: &str) -> bool {
    let clean = |s: &str| {
        let s = s.replace('\\', "/").trim_end_matches('/').to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    clean(a) == clean(b)
}
fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
async fn handle(message: Value, home: &Path, profile: &str) -> Option<Value> {
    let id = message.get("id")?.clone();
    if message["jsonrpc"] != "2.0" || !message["method"].is_string() {
        return Some(rpc_error(id, -32600, "Invalid Request"));
    }
    let method = message["method"].as_str().unwrap();
    let result = match method {
        "initialize" => {
            let requested = message["params"]["protocolVersion"]
                .as_str()
                .unwrap_or("2025-11-25");
            let version = if SUPPORTED_VERSIONS.contains(&requested) {
                requested
            } else {
                "2025-11-25"
            };
            json!({"protocolVersion":version,"capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"agentsplit","version":env!("CARGO_PKG_VERSION")},"instructions":SERVER_INSTRUCTIONS})
        }
        "ping" => json!({}),
        "tools/list" => {
            json!({"resultType":"complete","ttlMs":0,"cacheScope":"private","tools":tools_for_profile(profile)})
        }
        "server/discover" => {
            json!({"resultType":"complete","ttlMs":0,"cacheScope":"private","supportedVersions":SUPPORTED_VERSIONS,"capabilities":{"tools":{}},"instructions":SERVER_INSTRUCTIONS})
        }
        "tools/call" => {
            let name = message["params"]["name"].as_str().unwrap_or("");
            if !metadata()["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == name)
            {
                let display = message["params"]["name"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| "undefined".into());
                return Some(rpc_error(id, -32602, &format!("Unknown tool: {display}")));
            }
            let args = message["params"]
                .get("arguments")
                .filter(|value| value.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let result = invoke(home, profile, name, &args).await;
            match result {
                Ok(value) => tool_result(value),
                Err(error) => tool_error_result(&error),
            }
        }
        _ => {
            return Some(rpc_error(
                id,
                -32601,
                &format!("Method not found: {method}"),
            ));
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
#[derive(Clone, PartialEq, Eq, Hash)]
enum RequestKey {
    Id(String),
    Internal(u64),
}
struct ActiveRequest {
    token: u64,
    cancel: Arc<AtomicBool>,
    abort: Option<tokio::task::AbortHandle>,
    poll: bool,
}
struct StdioState {
    output: Arc<tokio::sync::Mutex<tokio::io::Stdout>>,
    pending: tokio::sync::Mutex<std::collections::HashMap<RequestKey, ActiveRequest>>,
    next_token: std::sync::atomic::AtomicU64,
    changed: tokio::sync::Notify,
}
impl StdioState {
    fn new() -> Self {
        Self {
            output: Arc::new(tokio::sync::Mutex::new(tokio::io::stdout())),
            pending: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            next_token: std::sync::atomic::AtomicU64::new(1),
            changed: tokio::sync::Notify::new(),
        }
    }
    fn next_token(&self) -> u64 {
        self.next_token.fetch_add(1, Ordering::Relaxed)
    }
    async fn write(&self, value: &Value) {
        let mut output = self.output.lock().await;
        let _ = output.write_all(format!("{}\n", value).as_bytes()).await;
        let _ = output.flush().await;
    }
    async fn reserve(
        &self,
        key: RequestKey,
        cancel: Arc<AtomicBool>,
        poll: bool,
        enforce_limit: bool,
    ) -> Option<u64> {
        let mut pending = self.pending.lock().await;
        pending.retain(|_, active| {
            active
                .abort
                .as_ref()
                .is_none_or(|abort| !abort.is_finished())
        });
        if (enforce_limit && pending.len() >= 64) || pending.contains_key(&key) {
            return None;
        }
        let token = self.next_token();
        pending.insert(
            key,
            ActiveRequest {
                token,
                cancel,
                abort: None,
                poll,
            },
        );
        Some(token)
    }
    async fn attach(&self, key: RequestKey, token: u64, abort: tokio::task::AbortHandle) {
        let mut pending = self.pending.lock().await;
        let finished = abort.is_finished();
        if let Some(active) = pending.get_mut(&key)
            && active.token == token
        {
            if finished {
                pending.remove(&key);
            } else {
                active.abort = Some(abort);
            }
        }
        if finished {
            drop(pending);
            self.changed.notify_one();
        }
    }
    async fn cancel(&self, key: &RequestKey) {
        let active = {
            let mut pending = self.pending.lock().await;
            pending.retain(|_, active| {
                active
                    .abort
                    .as_ref()
                    .is_none_or(|abort| !abort.is_finished())
            });
            pending.remove(key)
        };
        if let Some(active) = active {
            active.cancel.store(true, Ordering::Release);
            if let Some(abort) = active.abort {
                abort.abort();
            }
            self.changed.notify_one();
        }
    }
    async fn finish(&self, key: &RequestKey, token: u64) {
        let mut pending = self.pending.lock().await;
        if pending.get(key).is_some_and(|active| active.token == token) {
            pending.remove(key);
            drop(pending);
            self.changed.notify_one();
        }
    }
    async fn cancel_polls(&self) {
        let cancelled = {
            let mut pending = self.pending.lock().await;
            pending.retain(|_, active| {
                active
                    .abort
                    .as_ref()
                    .is_none_or(|abort| !abort.is_finished())
            });
            let keys: Vec<RequestKey> = pending
                .iter()
                .filter(|(_, active)| active.poll)
                .map(|(key, _)| key.clone())
                .collect();
            keys.into_iter()
                .filter_map(|key| pending.remove(&key))
                .collect::<Vec<_>>()
        };
        for active in cancelled {
            active.cancel.store(true, Ordering::Release);
            if let Some(abort) = active.abort {
                abort.abort();
            }
        }
        self.changed.notify_one();
    }
    async fn wait_idle(&self, deadline: tokio::time::Instant) -> bool {
        loop {
            let empty = {
                let mut pending = self.pending.lock().await;
                pending.retain(|_, active| {
                    active
                        .abort
                        .as_ref()
                        .is_none_or(|abort| !abort.is_finished())
                });
                pending.is_empty()
            };
            if empty {
                return true;
            }
            let notified = self.changed.notified();
            let empty = {
                let mut pending = self.pending.lock().await;
                pending.retain(|_, active| {
                    active
                        .abort
                        .as_ref()
                        .is_none_or(|abort| !abort.is_finished())
                });
                pending.is_empty()
            };
            if empty {
                return true;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() || tokio::time::timeout(remaining, notified).await.is_err() {
                return false;
            }
        }
    }
    async fn abort_all(&self) {
        let drained = {
            let mut pending = self.pending.lock().await;
            pending
                .drain()
                .map(|(_, active)| active)
                .collect::<Vec<_>>()
        };
        for active in drained {
            active.cancel.store(true, Ordering::Release);
            if let Some(abort) = active.abort {
                abort.abort();
            }
        }
        self.changed.notify_one();
    }
}
enum Incoming {
    Cancel(Option<String>),
    Notification,
    Request {
        message: Value,
        id: Value,
        key: String,
    },
    Invalid(Value),
}
fn id_key(id: &Value) -> String {
    if let Some(number) = id.as_f64()
        && number.fract() == 0.0
        && number.abs() < 9_007_199_254_740_992.0
    {
        return format!("{}", number as i64);
    }
    id.to_string()
}
fn classify_message(message: Value) -> Incoming {
    if !message.is_object() {
        return Incoming::Invalid(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    if message["method"] == "notifications/cancelled" {
        return Incoming::Cancel(message["params"].get("requestId").map(id_key));
    }
    let valid_id = message
        .get("id")
        .is_none_or(|id| id.is_null() || id.is_string() || id.is_number());
    let valid = message["jsonrpc"] == "2.0"
        && message["method"].is_string()
        && valid_id
        && message
            .get("params")
            .is_none_or(|params| params.is_null() || params.is_object() || params.is_array());
    if !valid {
        let id = if valid_id {
            message.get("id").cloned().unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        return Incoming::Invalid(rpc_error(id, -32600, "Invalid Request"));
    }
    let Some(id) = message.get("id").cloned() else {
        return Incoming::Notification;
    };
    let key = id_key(&id);
    Incoming::Request { message, id, key }
}
fn is_poll_request(message: &Value) -> bool {
    message["method"] == "tools/call"
        && matches!(
            message["params"]["name"].as_str(),
            Some("list_attention" | "wait_for_pane")
        )
}
fn spawn_single(
    state: &Arc<StdioState>,
    message: Value,
    home: std::path::PathBuf,
    profile: String,
    id_key: String,
    cancel: Arc<AtomicBool>,
    token: u64,
) -> tokio::task::AbortHandle {
    let worker = state.clone();
    let handle = tokio::spawn(async move {
        let response = handle(message, &home, &profile).await;
        if !cancel.load(Ordering::Acquire)
            && let Some(response) = response
        {
            worker.write(&response).await;
        }
        worker.finish(&RequestKey::Id(id_key), token).await;
    });
    handle.abort_handle()
}
fn spawn_batch_child(
    state: &Arc<StdioState>,
    message: Value,
    home: std::path::PathBuf,
    profile: String,
    id_key: String,
    cancel: Arc<AtomicBool>,
    token: u64,
) -> tokio::task::JoinHandle<Option<Value>> {
    let worker = state.clone();
    tokio::spawn(async move {
        let response = handle(message, &home, &profile).await;
        let output = if cancel.load(Ordering::Acquire) {
            None
        } else {
            response
        };
        worker.finish(&RequestKey::Id(id_key), token).await;
        output
    })
}
async fn spawn_batch(
    state: &Arc<StdioState>,
    messages: Vec<Value>,
    home: std::path::PathBuf,
    profile: String,
) -> tokio::task::AbortHandle {
    let internal = RequestKey::Internal(state.next_token());
    let internal_task = internal.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    let token = state
        .reserve(internal.clone(), cancel.clone(), false, false)
        .await
        .expect("internal request keys are unique");
    let worker = state.clone();
    let task = tokio::spawn(async move {
        enum Slot {
            Ready(Option<Value>),
            Pending(tokio::task::JoinHandle<Option<Value>>),
        }
        let mut slots = Vec::with_capacity(messages.len());
        for message in messages {
            match classify_message(message) {
                Incoming::Cancel(key) => {
                    if let Some(key) = key {
                        worker.cancel(&RequestKey::Id(key)).await;
                    }
                }
                Incoming::Notification => {}
                Incoming::Invalid(response) => slots.push(Slot::Ready(Some(response))),
                Incoming::Request { message, id, key } => {
                    let child_cancel = Arc::new(AtomicBool::new(false));
                    let Some(child_token) = worker
                        .reserve(
                            RequestKey::Id(key.clone()),
                            child_cancel.clone(),
                            is_poll_request(&message),
                            true,
                        )
                        .await
                    else {
                        slots.push(Slot::Ready(Some(rpc_error(
                            id,
                            -32600,
                            "Too many requests or duplicate request id",
                        ))));
                        continue;
                    };
                    let child = spawn_batch_child(
                        &worker,
                        message,
                        home.clone(),
                        profile.clone(),
                        key.clone(),
                        child_cancel,
                        child_token,
                    );
                    worker
                        .attach(RequestKey::Id(key), child_token, child.abort_handle())
                        .await;
                    slots.push(Slot::Pending(child));
                }
            }
        }
        let mut responses = Vec::new();
        for slot in slots {
            match slot {
                Slot::Ready(Some(response)) => responses.push(response),
                Slot::Ready(None) => {}
                Slot::Pending(task) => {
                    if let Ok(Some(response)) = task.await {
                        responses.push(response);
                    }
                }
            }
        }
        if !responses.is_empty() && !cancel.load(Ordering::Acquire) {
            worker.write(&Value::Array(responses)).await;
        }
        worker.finish(&internal_task, token).await;
    });
    state.attach(internal, token, task.abort_handle()).await;
    task.abort_handle()
}
pub async fn stdio(home: std::path::PathBuf, profile: String) -> ApiResult<()> {
    let state = Arc::new(StdioState::new());
    let mut input = BufReader::new(tokio::io::stdin());
    let profile = normalize_profile(&profile);
    loop {
        let mut line = Vec::new();
        let length = (&mut input)
            .take(4 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut line)
            .await?;
        if length == 0 {
            break;
        }
        if line.len() > 4 * 1024 * 1024 {
            return Err(ApiError::new(
                413,
                "BODY_TOO_LARGE",
                "MCP request exceeds limit",
            ));
        }
        if line.iter().all(|byte| byte.is_ascii_whitespace()) {
            continue;
        }
        let message = match serde_json::from_slice::<Value>(&line) {
            Ok(value) => value,
            Err(_) => {
                state
                    .write(&rpc_error(Value::Null, -32700, "Parse error"))
                    .await;
                continue;
            }
        };
        if let Some(batch) = message.as_array() {
            if !batch.is_empty() {
                // Keep the batch task alive until its response array is written.
                let _ = spawn_batch(&state, batch.clone(), home.clone(), profile.clone()).await;
            }
            continue;
        }
        match classify_message(message) {
            Incoming::Cancel(key) => {
                if let Some(key) = key {
                    state.cancel(&RequestKey::Id(key)).await;
                }
            }
            Incoming::Notification => {}
            Incoming::Invalid(response) => {
                state.write(&response).await;
            }
            Incoming::Request { message, id, key } => {
                let poll = is_poll_request(&message);
                let cancel = Arc::new(AtomicBool::new(false));
                let Some(token) = state
                    .reserve(RequestKey::Id(key.clone()), cancel.clone(), poll, true)
                    .await
                else {
                    state
                        .write(&rpc_error(
                            id,
                            -32600,
                            "Too many requests or duplicate request id",
                        ))
                        .await;
                    continue;
                };
                let abort = spawn_single(
                    &state,
                    message,
                    home.clone(),
                    profile.clone(),
                    key.clone(),
                    cancel,
                    token,
                );
                state.attach(RequestKey::Id(key), token, abort).await;
            }
        }
    }
    // Long polls must not keep the process alive after stdin closes. Normal
    // requests may finish within a short tail so piped one-shot clients still
    // receive their responses.
    state.cancel_polls().await;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
    if !state.wait_idle(deadline).await {
        state.abort_all().await;
    }
    Ok(())
}
async fn cli_argument_bytes(raw: &str) -> Result<Vec<u8>, String> {
    if raw.is_empty() {
        return Ok(b"{}".to_vec());
    }
    if raw == "-" {
        let mut bytes = Vec::new();
        tokio::io::stdin()
            .take(4 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|error| error.to_string())?;
        return Ok(bytes);
    }
    if let Some(file) = raw.strip_prefix('@') {
        return bounded_read(
            tokio::fs::File::open(file)
                .await
                .map_err(|error| error.to_string())?,
            4 * 1024 * 1024,
        )
        .await
        .map_err(|error| error.to_string());
    }
    Ok(raw.as_bytes().to_vec())
}
pub async fn cli(args: Vec<String>) -> i32 {
    let config = ServerConfig::default();
    let profile = profile();
    let pretty =
        |value: &Value| serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    match args.first().map(String::as_str) {
        None | Some("serve") => match stdio(config.home, profile).await {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("{error}");
                1
            }
        },
        Some("--version" | "-v") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            0
        }
        Some("--help" | "-h") => {
            println!("agentsplit-mcp-native [serve | list | status | call <tool> <json|@file|->]");
            0
        }
        Some("list") => {
            println!("{}", pretty(&json!({"tools":tools_for_profile(&profile)})));
            0
        }
        Some("status") => {
            let external_agents = crate::agent_status::describe_external_agents(&config.home);
            let result = match Client::discover(&config.home).await {
                Ok(client) => client
                    .api("GET", "/api/state", &json!({}))
                    .await
                    .map(|state| {
                        json!({
                            "baseUrl": client.base.as_str().trim_end_matches('/'),
                            "source": client.source.as_deref(),
                            "version": state.get("version").cloned().unwrap_or(Value::Null),
                            "panes": state
                                .get("panes")
                                .and_then(Value::as_array)
                                .map(|panes| json!(panes.len()))
                                .unwrap_or(Value::Null),
                            "externalAgents": external_agents.clone(),
                        })
                    }),
                Err(error) => Err(error),
            };
            match result {
                Ok(output) => {
                    println!("{}", pretty(&output));
                    0
                }
                Err(error) => {
                    eprintln!(
                        "{}",
                        pretty(&json!({
                            "error": error.to_string(),
                            "externalAgents": external_agents,
                        }))
                    );
                    1
                }
            }
        }
        Some("call") => {
            let Some(name) = args.get(1) else {
                eprintln!("用法：agentsplit-mcp call <tool> [JSON 参数 | @file | -]");
                return 2;
            };
            let raw = args.get(2).map(String::as_str).unwrap_or("");
            let bytes = match cli_argument_bytes(raw).await {
                Ok(bytes) => bytes,
                Err(error) => {
                    eprintln!("{error}");
                    return 2;
                }
            };
            if bytes.len() > 4 * 1024 * 1024 {
                eprintln!("Arguments too large");
                return 2;
            }
            let value: Value = match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(error) => {
                    eprintln!("参数不是有效 JSON：{error}");
                    return 2;
                }
            };
            match invoke(&config.home, &profile, name, &value).await {
                Ok(result) => {
                    println!("{}", pretty(&result));
                    0
                }
                Err(error) => {
                    eprintln!("{}", pretty(&error_payload(&error)));
                    1
                }
            }
        }
        _ => {
            eprintln!("未知命令：{command}", command = args[0]);
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profiles_and_schema_fail_closed() {
        assert!(tools_for_profile("unknown").is_empty());
        assert!(
            tools_for_profile("reviewer")
                .iter()
                .all(|t| t["name"] != "write_file")
        );
        assert!(
            validate(
                &json!({"x":1}),
                &json!({"type":"object","required":["name"]}),
                "args"
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn remote_workspace_calls_preserve_legacy_ports_and_api_errors() {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let config = ServerConfig {
            port: addr.port(),
            cwd: dir.path().into(),
            home: dir.path().join("home"),
            token: "writer".into(),
            read_token: None,
            ..ServerConfig::default()
        };
        let client = Client::new(&format!("http://{addr}"), config.token.clone()).unwrap();
        let state = crate::AppState::new(config).unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, crate::build_app(state))
                .await
                .unwrap();
        });
        let mut args = json!({"action":"save","remote":{
            "kind":"ssh", "host":"example.invalid", "port":"0x16",
            "forwarding":[{"type":"dynamic","port":["4000"]}]
        }});
        let saved = client
            .call("remote_workspaces", &args, "full")
            .await
            .unwrap();
        let target = &saved["workspace"]["remote"];
        assert_eq!(target["port"], 22);
        assert_eq!(target["forwards"][0]["port"], 4000);
        args["remote"]["port"] = json!(65536);
        let invalid = client
            .call("remote_workspaces", &args, "full")
            .await
            .unwrap_err();
        assert_eq!(invalid.status, 400);
        assert_eq!(invalid.body.code.as_deref(), Some("INVALID_REMOTE"));
        server.abort();
    }

    #[test]
    fn schema_string_lengths_match_legacy_javascript_utf16_units() {
        let schema = json!({"type":"string","minLength":2,"maxLength":2});
        assert!(validate(&json!("😀"), &schema, "args").is_ok());
        assert!(validate(&json!("😀a"), &schema, "args").is_err());
    }

    #[test]
    fn schema_integer_accepts_integral_json_floats_like_javascript() {
        let schema = json!({"type":"integer","minimum":1,"maximum":2000});
        let integral_float: Value = serde_json::from_str("1.0").unwrap();
        let fractional: Value = serde_json::from_str("1.5").unwrap();
        assert!(validate(&integral_float, &schema, "args").is_ok());
        assert!(validate(&fractional, &schema, "args").is_err());
    }

    #[test]
    fn opt_u64_accepts_integral_json_floats_and_rejects_other_values() {
        assert_eq!(
            opt_u64(&json!({"revision":4.0}), "revision").unwrap(),
            Some(4)
        );
        assert!(opt_u64(&json!({"revision":4.5}), "revision").is_err());
        assert!(opt_u64(&json!({"revision":-1}), "revision").is_err());
    }

    #[test]
    fn clipped_uses_legacy_utf16_units_after_trim() {
        assert_eq!(clipped("  😀x  ", 2), "😀");
        assert_eq!(clipped("  😀x  ", 3), "😀x");
        assert_eq!(clipped("  abc  ", 2), "ab");
    }

    #[test]
    fn extra_require_str_matches_legacy_trim_and_message() {
        assert_eq!(
            extra_require_str(&json!({"key":"  hi  "}), "key", 10).unwrap(),
            "hi"
        );
        assert_eq!(
            extra_require_str(&json!({"key":"😀😀"}), "key", 2).unwrap(),
            "😀"
        );
        let error = extra_require_str(&json!({"key":"   "}), "key", 10).unwrap_err();
        assert_eq!(error.status.as_u16(), 400);
        assert_eq!(error.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        assert_eq!(error.body.error, "缺少必填参数 key");
    }

    #[test]
    fn review_decisions_preserve_legacy_text_and_utf16_limits() {
        let decisions = review_decisions(
            Some(&json!([{
                "findingId":" f1 ",
                "verdict":"approved",
                "summary":"  keep this  "
            }])),
            "recheckDecisions",
            false,
        )
        .unwrap();
        assert_eq!(
            Value::Array(decisions),
            json!([{
                "findingId":" f1 ",
                "verdict":"approved",
                "summary":"  keep this  "
            }])
        );
        assert!(
            review_decisions(
                Some(&json!([{"findingId":"f".repeat(201),"verdict":"approved"}])),
                "recheckDecisions",
                false,
            )
            .is_err()
        );
        assert!(
            review_findings(
                Some(&json!([{"severity":"P1","text":"😀".repeat(501)}])),
                "findings",
            )
            .is_err()
        );
    }
}
