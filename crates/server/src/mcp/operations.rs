use super::{ApiError, ApiResult, Client, Duration, Value, json, req_str};
use crate::task_dispatch::{comparison_target, is_available_agent};
use std::time::Instant;

fn legacy_optional_string(args: &Value, key: &str, max: usize) -> ApiResult<Option<String>> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(text) = value.as_str() else {
        return Err(ApiError::invalid(format!("{key} 必须是字符串")));
    };
    if text.encode_utf16().count() > max {
        return Err(ApiError::invalid(format!("{key} 超过 {max} 字符")));
    }
    Ok(Some(text.to_string()))
}

fn legacy_required_string(args: &Value, key: &str, max: usize) -> ApiResult<String> {
    let Some(text) = legacy_optional_string(args, key, max)? else {
        return Err(ApiError::invalid(format!("{key} 必须是非空字符串")));
    };
    if text.is_empty() {
        return Err(ApiError::invalid(format!("{key} 必须是非空字符串")));
    }
    Ok(text)
}

fn legacy_optional_integer(args: &Value, key: &str, min: i64, max: i64) -> ApiResult<Option<i64>> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(number) = value.as_f64() else {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 {min}–{max} 的整数"
        )));
    };
    if !number.is_finite() || number.fract() != 0.0 || number < min as f64 || number > max as f64 {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 {min}–{max} 的整数"
        )));
    }
    Ok(Some(number as i64))
}

fn legacy_required_integer(args: &Value, key: &str, min: i64, max: i64) -> ApiResult<i64> {
    legacy_optional_integer(args, key, min, max)?
        .ok_or_else(|| ApiError::invalid(format!("{key} 必须是整数")))
}

fn legacy_required_string_array(
    args: &Value,
    key: &str,
    min: usize,
    max: usize,
) -> ApiResult<Vec<String>> {
    let Some(Value::Array(values)) = args.get(key) else {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 {min}–{max} 项的数组"
        )));
    };
    if values.len() < min || values.len() > max {
        return Err(ApiError::invalid(format!(
            "{key} 必须是 {min}–{max} 项的数组"
        )));
    }
    let mut result = Vec::with_capacity(values.len());
    for value in values {
        let Some(text) = value.as_str() else {
            return Err(ApiError::invalid(format!("{key} 只能包含非空字符串")));
        };
        if text.is_empty() {
            return Err(ApiError::invalid(format!("{key} 只能包含非空字符串")));
        }
        result.push(text.to_string());
    }
    Ok(result)
}

fn extra_trimmed_string(args: &Value, key: &str, max: usize) -> String {
    let text = args.get(key).and_then(Value::as_str).unwrap_or("").trim();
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

fn extra_trimmed_if_truthy(args: &Value, key: &str, max: usize) -> Option<String> {
    let raw = args.get(key).and_then(Value::as_str)?;
    if raw.is_empty() {
        return None;
    }
    Some(extra_trimmed_string(args, key, max))
}

pub(super) fn pane_summary(pane: &Value) -> Value {
    if !pane.is_object() {
        return Value::Null;
    }
    let text_or_null = |key: &str| {
        pane[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(|value| json!(value))
            .unwrap_or(Value::Null)
    };
    let agent = &pane["agent"];
    let session = &pane["agentSession"];
    let mut out = json!({
        "id": pane["id"],
        "title": pane["title"],
        "cwd": pane["cwd"],
        "projectPath": text_or_null("projectPath"),
        "agent": if agent.is_object() {
            json!({"id":agent["id"],"name":agent["name"],"source":agent["source"],"via":agent["via"]})
        } else {
            Value::Null
        },
        "status": pane["status"],
        "statusSource": text_or_null("statusSource"),
        "statusMessage": text_or_null("statusMessage"),
        "programStatus": if pane["programStatus"].is_null() || pane["programStatus"] == "" {
            Value::Null
        } else {
            pane["programStatus"].clone()
        },
        "programStatusChildren": pane["programStatusChildren"]
            .as_array()
            .map(|value| json!(value))
            .unwrap_or_else(|| json!([])),
        "running": pane["running"],
        "exitCode": pane["exitCode"],
        "inputLocked": pane["inputLocked"] == true,
        "mcpWarning": text_or_null("mcpWarning"),
        "remote": if pane["remote"].is_null() || pane["remote"] == "" {
            Value::Null
        } else {
            pane["remote"].clone()
        },
        "session": if session.is_object() {
            json!({
                "id": session["id"].as_str().filter(|value| !value.is_empty()),
                "path": session["path"].as_str().filter(|value| !value.is_empty()),
            })
        } else {
            Value::Null
        },
        "pid": pane["pid"],
        "createdAt": pane["createdAt"],
        "restarts": pane["restarts"],
        "stateChangedAt": pane["stateChangedAt"],
        "commandFailure": text_or_null("commandFailure"),
    });
    if agent.is_object() {
        out["target"] = comparison_target(pane);
    } else {
        out["target"] = Value::Null;
    }
    out["idleAgent"] = json!(is_available_agent(pane));
    out
}
fn program_error(pane: &Value) -> bool {
    pane["statusSource"] == "program-status" && pane["programStatus"]["state"] == "error"
}
fn blocked_kind(pane: &Value) -> &str {
    if pane["statusSource"] == "program-status"
        && let Some(kind @ ("error" | "auth" | "permission" | "question" | "blocked")) =
            pane["programStatus"]["kind"].as_str()
    {
        return kind;
    }
    let reason = format!("{} {}", pane["statusRule"], pane["statusMessage"]).to_lowercase();
    for (kind, keywords) in [
        (
            "auth",
            &[
                "login",
                "sign in",
                "sign-in",
                "authenticat",
                "登录",
                "令牌失效",
            ][..],
        ),
        (
            "permission",
            &["approval", "permission", "trust_prompt", "审批", "权限"],
        ),
        ("question", &["question", "ask", "提问"]),
        (
            "error",
            &[
                "error",
                "failed",
                "retry",
                "rate limit",
                "失败",
                "错误",
                "超时",
            ],
        ),
    ] {
        if keywords.iter().any(|&s| reason.contains(s)) {
            return kind;
        }
    }
    "blocked"
}
pub(super) fn attention(pane: &Value) -> Value {
    let mut detail = pane["statusMessage"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mut since = &pane["stateChangedAt"];
    let kind = if pane["running"] != true {
        let Some(code) = pane["exitCode"].as_i64().filter(|n| *n != 0) else {
            return Value::Null;
        };
        detail = format!("窗格已退出 · 退出码 {code}");
        "error"
    } else if pane["status"] == "blocked" {
        blocked_kind(pane)
    } else if program_error(pane) {
        "error"
    } else if pane["agent"].is_null() && pane["commandFailure"].is_object() {
        since = &pane["commandFailure"]["endedAt"];
        detail = format!(
            "Shell 命令失败 · 退出码 {}",
            pane["commandFailure"]["exitCode"]
        );
        "error"
    } else {
        return Value::Null;
    };
    json!({"paneId":pane["id"],"createdAt":pane["createdAt"],"restarts":pane["restarts"],"since":since,"kind":kind,"detail":detail,"agent":pane["agent"]["name"].as_str().or(pane["title"].as_str()).or(pane["id"].as_str()),"project":pane["projectPath"].as_str().or(pane["cwd"].as_str())})
}
impl Client {
    pub(super) async fn wait_pane(&self, args: &Value) -> ApiResult<Value> {
        let id = Self::route_segment(&req_str(args, "paneId", 200)?, "paneId")?;
        let path = format!("/api/panes/{id}/wait");
        let until = req_str(args, "until", 40)?;
        let timeout = args["timeoutMs"].as_u64().unwrap_or(60000);
        let start = Instant::now();
        let mut query = json!({"timeoutMs":0});
        let mut first_poll = true;
        let mut initial = None;
        loop {
            let request_timeout = if first_poll {
                Duration::from_secs(30)
            } else {
                Duration::from_millis(
                    timeout.saturating_sub(start.elapsed().as_millis() as u64) + 15000,
                )
            };
            first_poll = false;
            let response = self
                .api_with_timeout("GET", &path, &query, request_timeout)
                .await?;
            let pane = &response["pane"];
            if !pane.is_object() {
                return Err(ApiError::new(404, "PANE_NOT_FOUND", "窗格不存在"));
            }
            let signature = json!([pane["status"], pane["stateChangedAt"], pane["running"]]);
            let changed = *initial.get_or_insert_with(|| signature.clone()) != signature;
            let matched = match until.as_str() {
                "stopped" => pane["running"] != true,
                "attention" => !attention(pane).is_null(),
                _ => {
                    pane["running"] == true
                        && pane["status"] == until
                        && !(until == "idle" && program_error(pane))
                }
            } && (changed || args["requireChange"] != true);
            let elapsed = start.elapsed().as_millis() as u64;
            if matched || elapsed >= timeout {
                return Ok(
                    json!({"matched":matched,"until":until,"changed":changed,"elapsedMs":elapsed,"pane":pane_summary(pane),"attention":attention(pane)}),
                );
            }
            query =
                json!({"since":response["version"],"timeoutMs":timeout.saturating_sub(elapsed)});
        }
    }
    pub(super) async fn list_attention(&self, args: &Value) -> ApiResult<Value> {
        let timeout = args["timeoutMs"].as_u64().unwrap_or(0);
        let project = args["projectPath"].as_str().unwrap_or_default();
        let start = Instant::now();
        loop {
            let state = self.api("GET", "/api/state", &json!({})).await?;
            let mut items = Vec::new();
            for pane in state["panes"].as_array().into_iter().flatten() {
                if !project.is_empty()
                    && !crate::task_execution::pane_belongs_to_project(pane, project)
                {
                    continue;
                }
                let mut event = attention(pane);
                if !event.is_null() {
                    event["pane"] = pane_summary(pane);
                    items.push(event);
                }
            }
            items.sort_by_key(|v| (v["kind"] != "error", v["since"].as_u64().unwrap_or(0)));
            let elapsed = start.elapsed().as_millis() as u64;
            if !items.is_empty() || elapsed >= timeout {
                return Ok(
                    json!({"items":items,"timedOut":timeout>0&&items.is_empty(),"elapsedMs":elapsed}),
                );
            }
            self.api_with_timeout("GET","/api/state/wait",&json!({"attention":1,"since":state["attentionVersion"],"timeoutMs":timeout-elapsed}),Duration::from_millis(timeout-elapsed+15000)).await?;
        }
    }
    pub(super) async fn extra_tool(&self, name: &str, args: &Value) -> ApiResult<Value> {
        match name {
            "wait_for_pane" => self.wait_pane(args).await,
            "list_attention" => self.list_attention(args).await,
            "delegate_prompt" | "delegate_batch" | "call_agent" => {
                self.delegate_tool(name, args).await
            }
            "agent_comparison" => {
                let snapshot = self.api("GET", "/api/state", &json!({})).await?;
                let mut targets = Vec::new();
                for id in args["paneIds"].as_array().into_iter().flatten() {
                    let pane = snapshot["panes"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|p| p["id"] == *id && p["agent"].is_object())
                        .ok_or_else(|| {
                            ApiError::new(
                                404,
                                "PANE_NOT_FOUND",
                                format!(
                                    "窗格不存在或不是 Agent：{}",
                                    id.as_str().unwrap_or_default()
                                ),
                            )
                        })?;
                    targets.push(comparison_target(pane));
                }
                self.api("POST","/api/agent-comparison",&json!({"projectPath":args["projectPath"],"prompt":args["prompt"],"targets":targets,"overrideBudget":args["overrideBudget"]==true})).await
            }
            "comparison_archive" | "delegation_history" => {
                let project_path = legacy_required_string(args, "projectPath", 2048)?;
                let action = legacy_optional_string(args, "action", 20)?
                    .unwrap_or_else(|| "list".to_string());
                if action != "list" && action != "clear" {
                    return Err(ApiError::invalid("action 必须是 list 或 clear"));
                }
                let path = if name == "comparison_archive" {
                    "/api/agent-comparison/archive"
                } else {
                    "/api/delegation-archive"
                };
                if action == "clear" {
                    return self
                        .api("DELETE", path, &json!({"projectPath": project_path}))
                        .await;
                }
                let limit = if name == "comparison_archive" {
                    legacy_optional_integer(args, "limit", 1, 8)?
                } else {
                    legacy_optional_integer(args, "limit", 1, 100)?
                };
                let mut query = json!({"projectPath": project_path});
                if let Some(limit) = limit {
                    query["limit"] = json!(limit);
                }
                self.api("GET", path, &query).await
            }
            "remote_workspaces" => {
                let path = "/api/remote-workspaces";
                let action = legacy_optional_string(args, "action", 40)?
                    .unwrap_or_else(|| "list".to_string());
                if !matches!(action.as_str(), "list" | "save" | "remove" | "open") {
                    return Err(ApiError::invalid(
                        "action 必须是 list / save / remove / open",
                    ));
                }
                match action.as_str() {
                    "list" => self.api("GET", path, &json!({})).await,
                    "save" => {
                        if !args["remote"].is_object() {
                            return Err(ApiError::invalid("remote 必须是对象"));
                        }
                        let mut body = json!({"remote":args["remote"]});
                        for (key, max) in [
                            ("id", 200),
                            ("name", 80),
                            ("role", 40),
                            ("localProjectPath", 2048),
                            ("remoteProjectPath", 4096),
                        ] {
                            if let Some(value) = legacy_optional_string(args, key, max)? {
                                body[key] = json!(value);
                            }
                        }
                        if let Some(value) = args.get("maxConcurrent") {
                            body["maxConcurrent"] = value.clone();
                        }
                        self.api("POST", path, &body).await
                    }
                    "remove" => {
                        let id = legacy_required_string(args, "id", 200)?;
                        self.api("DELETE", path, &json!({"id":id})).await
                    }
                    "open" => {
                        let id = legacy_required_string(args, "id", 200)?;
                        let result = self.api("GET", path, &json!({})).await?;
                        let w = result["workspaces"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .find(|w| w["id"] == id)
                            .ok_or_else(|| {
                                ApiError::new(
                                    404,
                                    "WORKSPACE_NOT_FOUND",
                                    format!("远程工作区不存在：{id}"),
                                )
                            })?;
                        let mut body =
                            json!({"adapterId":"shell","title":w["name"],"remote":w["remote"]});
                        if let Some(project_path) =
                            legacy_optional_string(args, "projectPath", 2048)?
                                .filter(|path| !path.is_empty())
                        {
                            body["projectPath"] = json!(&project_path);
                            body["cwd"] = json!(project_path);
                        }
                        self.api("POST", "/api/panes", &body).await
                    }
                    _ => Err(ApiError::invalid("无效工作区操作")),
                }
            }
            "preview_dispatch" => {
                let task_ids = legacy_required_string_array(args, "taskIds", 1, 6)?;
                let board = self.api("GET", "/api/tasks", &json!({})).await?;
                let items = task_ids
                    .into_iter()
                    .map(|id| json!({"id":id}))
                    .collect::<Vec<_>>();
                self.api(
                    "POST",
                    "/api/tasks/dispatch",
                    &json!({"action":"preview","revision":board["revision"].clone(),"items":items}),
                )
                .await
            }
            "dispatch_tasks" => {
                let revision = legacy_required_integer(args, "revision", 0, 9_007_199_254_740_991)?;
                let raw_items = match args.get("items") {
                    Some(Value::Array(items)) if (1..=6).contains(&items.len()) => items,
                    _ => {
                        return Err(ApiError::invalid("items 必须是 1–6 项的数组"));
                    }
                };
                let prompts = match args.get("prompts") {
                    None => None,
                    Some(Value::Object(map)) => Some(map),
                    _ => {
                        return Err(ApiError::invalid("prompts 必须是任务 ID 到提示文本的对象"));
                    }
                };
                let mut items = Vec::with_capacity(raw_items.len());
                for item in raw_items {
                    let Some(object) = item.as_object() else {
                        return Err(ApiError::invalid("items 每项必须包含任务 id"));
                    };
                    let Some(id) = object
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                    else {
                        return Err(ApiError::invalid("items 每项必须包含任务 id"));
                    };
                    let mut next = serde_json::Map::new();
                    next.insert("id".into(), json!(id));
                    for key in ["target", "root", "branch", "head"] {
                        if let Some(value) = object.get(key) {
                            next.insert(key.into(), value.clone());
                        }
                    }
                    if let Some(prompts) = prompts
                        && let Some(prompt) = prompts.get(id)
                    {
                        let Some(text) = prompt.as_str() else {
                            return Err(ApiError::invalid(format!("prompts[{id}] 必须是字符串")));
                        };
                        next.insert("prompt".into(), json!(text));
                    }
                    items.push(Value::Object(next));
                }
                let mut body = json!({
                    "action": if args.get("send") == Some(&Value::Bool(true)) { "send" } else { "assign" },
                    "revision": revision,
                    "items": items,
                });
                if args.get("overrideBudget") == Some(&Value::Bool(true)) {
                    body["overrideBudget"] = json!(true);
                }
                self.api("POST", "/api/tasks/dispatch", &body).await
            }
            "checkpoint_diff" => {
                let path = legacy_required_string(args, "path", 2048)?;
                let id = legacy_required_string(args, "id", 200)?;
                let compare_to = legacy_optional_string(args, "compareTo", 200)?;
                let mut query = json!({"path": path, "id": id});
                if let Some(compare_to) = compare_to.filter(|value| !value.is_empty()) {
                    query["compare"] = json!(compare_to);
                    self.api("GET", "/api/checkpoints/compare", &query).await
                } else {
                    self.api("GET", "/api/checkpoints/diff", &query).await
                }
            }
            "restore_checkpoint" => {
                let path = legacy_required_string(args, "path", 2048)?;
                let id = legacy_required_string(args, "id", 200)?;
                let files = legacy_required_string_array(args, "files", 1, 500)?;
                let diff = self
                    .api(
                        "GET",
                        "/api/checkpoints/diff",
                        &json!({"path": &path, "id": &id}),
                    )
                    .await?;
                let mut preview = serde_json::Map::new();
                for change in diff["changes"].as_array().into_iter().flatten() {
                    if let Some(change_path) = change["path"].as_str() {
                        preview.insert(
                            change_path.to_string(),
                            change.get("currentHash").cloned().unwrap_or(Value::Null),
                        );
                    }
                }
                let mut body = json!({
                    "path": path,
                    "id": id,
                    "files": files,
                    "preview": Value::Object(preview),
                });
                if let Some(confirm_remove) = args.get("confirmRemove") {
                    let Some(confirm_remove) = confirm_remove.as_bool() else {
                        return Err(ApiError::invalid("confirmRemove 必须是布尔值"));
                    };
                    body["confirmRemove"] = json!(confirm_remove);
                }
                if let Some(hunk) = legacy_optional_integer(args, "hunk", 0, 100000)? {
                    body["hunk"] = json!(hunk);
                }
                self.api("POST", "/api/checkpoints/restore", &body).await
            }
            "webhook_outbox" => {
                let action = legacy_optional_string(args, "action", 40)?
                    .unwrap_or_else(|| "list".to_string());
                if !matches!(action.as_str(), "list" | "drain" | "retry" | "purge-dead") {
                    return Err(ApiError::invalid(
                        "action 必须是 list / drain / retry / purge-dead",
                    ));
                }
                if action == "list" {
                    return self.api("GET", "/api/webhook/outbox", &json!({})).await;
                }
                if action == "retry" {
                    let id = legacy_required_string(args, "id", 200)?;
                    return self
                        .api(
                            "POST",
                            "/api/webhook/outbox",
                            &json!({"action": "retry", "id": id}),
                        )
                        .await;
                }
                self.api("POST", "/api/webhook/outbox", &json!({"action": action}))
                    .await
            }
            "remote_job" => {
                let action = extra_trimmed_string(args, "action", 20);
                let action = if action.is_empty() {
                    "status".to_string()
                } else {
                    action
                };
                if !matches!(action.as_str(), "status" | "logs" | "cancel" | "list") {
                    return Err(ApiError::invalid(
                        "action 必须是 status / logs / cancel / list",
                    ));
                }
                if action == "list" {
                    let mut query = json!({});
                    let workspace_id = extra_trimmed_string(args, "workspaceId", 200);
                    if !workspace_id.is_empty() {
                        query["workspaceId"] = json!(workspace_id);
                    }
                    if let Some(limit) = args.get("limit").filter(|value| !value.is_null()) {
                        query["limit"] = limit.clone();
                    }
                    return self.api("GET", "/api/remote-jobs", &query).await;
                }
                let job_id = extra_trimmed_string(args, "jobId", 80);
                if job_id.is_empty() {
                    return Err(ApiError::invalid("jobId 必须是非空字符串"));
                }
                let id = Self::route_segment(&job_id, "jobId")?;
                match action.as_str() {
                    "cancel" => {
                        self.api("POST", &format!("/api/remote-jobs/{id}/cancel"), &json!({}))
                            .await
                    }
                    "logs" => {
                        let mut query = json!({});
                        for key in ["stream", "offset", "limit"] {
                            if let Some(value) = args.get(key).filter(|value| !value.is_null()) {
                                query[key] = value.clone();
                            }
                        }
                        self.api("GET", &format!("/api/remote-jobs/{id}/logs"), &query)
                            .await
                    }
                    _ => {
                        self.api("GET", &format!("/api/remote-jobs/{id}"), &json!({}))
                            .await
                    }
                }
            }
            "remote_exec" => {
                let command = args.get("command").and_then(Value::as_str).unwrap_or("");
                if command.trim().is_empty() {
                    return Err(ApiError::invalid("command 必须是非空字符串"));
                }
                if command.encode_utf16().count() > 20000 {
                    return Err(ApiError::invalid("command 超过 20000 字符"));
                }
                let workspace_id = extra_trimmed_string(args, "workspaceId", 200);
                let role = extra_trimmed_string(args, "role", 40);
                let name = extra_trimmed_string(args, "name", 80);
                if workspace_id.is_empty() && role.is_empty() && name.is_empty() {
                    return Err(ApiError::invalid("必须提供 workspaceId、role 或 name 之一"));
                }
                let background = args.get("background") == Some(&Value::Bool(true));
                let max_timeout = if background { 3_600_000 } else { 600_000 };
                let timeout_ms = legacy_optional_integer(args, "timeoutMs", 1000, max_timeout)?
                    .unwrap_or(120_000);
                let queue_ms =
                    legacy_optional_integer(args, "queueTimeoutMs", 0, 600_000)?.unwrap_or(30_000);
                let mut body = serde_json::Map::new();
                body.insert("command".into(), json!(command));
                body.insert("timeoutMs".into(), json!(timeout_ms));
                body.insert("queueTimeoutMs".into(), json!(queue_ms));
                if !workspace_id.is_empty() {
                    body.insert("workspaceId".into(), json!(workspace_id));
                }
                if !role.is_empty() {
                    body.insert("role".into(), json!(role));
                }
                if !name.is_empty() {
                    body.insert("name".into(), json!(name));
                }
                if let Some(cwd) = args.get("cwd").and_then(Value::as_str)
                    && !cwd.is_empty()
                {
                    body.insert("cwd".into(), json!(extra_trimmed_string(args, "cwd", 4096)));
                }
                if background {
                    body.insert("background".into(), json!(true));
                }
                let request_timeout = if background {
                    queue_ms + 30_000
                } else {
                    queue_ms + timeout_ms + 30_000
                } as u64;
                self.api_with_timeout(
                    "POST",
                    "/api/remote-exec",
                    &Value::Object(body),
                    Duration::from_millis(request_timeout),
                )
                .await
            }
            "remote_probe" => {
                let mut query = serde_json::Map::new();
                for (key, max) in [("workspaceId", 200), ("role", 40), ("name", 80)] {
                    let value = extra_trimmed_string(args, key, max);
                    if !value.is_empty() {
                        query.insert(key.into(), json!(value));
                    }
                }
                if let Some(timeout) = args.get("timeoutMs").filter(|value| !value.is_null()) {
                    query.insert("timeoutMs".into(), timeout.clone());
                }
                self.api_with_timeout(
                    "GET",
                    "/api/remote-probe",
                    &Value::Object(query),
                    Duration::from_secs(600),
                )
                .await
            }
            "remote_sync" => {
                let mut body = serde_json::Map::new();
                for (key, max) in [("workspaceId", 200), ("role", 40), ("name", 80)] {
                    let value = extra_trimmed_string(args, key, max);
                    if !value.is_empty() {
                        body.insert(key.into(), json!(value));
                    }
                }
                for (key, max) in [("localPath", 2048), ("remotePath", 4096)] {
                    if let Some(value) = extra_trimmed_if_truthy(args, key, max) {
                        body.insert(key.into(), json!(value));
                    }
                }
                if let Some(source) = args.get("source").and_then(Value::as_str)
                    && !source.is_empty()
                {
                    body.insert("source".into(), json!(source));
                }
                if let Some(queue_timeout) = args.get("queueTimeoutMs") {
                    body.insert("queueTimeoutMs".into(), queue_timeout.clone());
                }
                if args.get("incremental").is_some() {
                    body.insert(
                        "incremental".into(),
                        json!(args.get("incremental") == Some(&Value::Bool(true))),
                    );
                }
                let queue_ms = args
                    .get("queueTimeoutMs")
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
                    .map(|value| value.min(600_000.0) as u64)
                    .unwrap_or(30_000);
                self.api_with_timeout(
                    "POST",
                    "/api/remote-sync",
                    &Value::Object(body),
                    Duration::from_millis(queue_ms + 300_000),
                )
                .await
            }
            "remote_worker" => {
                let action = extra_trimmed_string(args, "action", 20);
                let action = if action.is_empty() {
                    "capabilities".to_string()
                } else {
                    action
                };
                let mut body = serde_json::Map::new();
                body.insert("action".into(), json!(action));
                for (key, max) in [
                    ("workspaceId", 200),
                    ("role", 40),
                    ("name", 80),
                    ("cwd", 4096),
                    ("localPath", 2048),
                    ("remotePath", 4096),
                    ("jobId", 80),
                ] {
                    let value = extra_trimmed_string(args, key, max);
                    if !value.is_empty() {
                        body.insert(key.into(), json!(value));
                    }
                }
                if let Some(command) = extra_trimmed_if_truthy(args, "command", 20_000) {
                    body.insert("command".into(), json!(command));
                }
                for key in [
                    "timeoutMs",
                    "queueTimeoutMs",
                    "source",
                    "incremental",
                    "stream",
                    "offset",
                    "limit",
                ] {
                    if let Some(value) = args.get(key) {
                        body.insert(key.into(), value.clone());
                    }
                }
                let queue_ms = args
                    .get("queueTimeoutMs")
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
                    .unwrap_or(30_000.0);
                let request_ms = match action.as_str() {
                    "capabilities" => 60_000,
                    "run" => (queue_ms + 300_000.0).min(1_200_000.0) as u64,
                    _ => 30_000,
                };
                self.api_with_timeout(
                    "POST",
                    "/api/remote-worker",
                    &Value::Object(body),
                    Duration::from_millis(request_ms),
                )
                .await
            }
            "remote_fetch" => {
                let mut body = serde_json::Map::new();
                for (key, max) in [("workspaceId", 200), ("role", 40), ("name", 80)] {
                    let value = extra_trimmed_string(args, key, max);
                    if !value.is_empty() {
                        body.insert(key.into(), json!(value));
                    }
                }
                for (key, max) in [("remotePath", 4096), ("localPath", 2048)] {
                    if let Some(value) = extra_trimmed_if_truthy(args, key, max) {
                        body.insert(key.into(), json!(value));
                    }
                }
                if let Some(queue_timeout) = args.get("queueTimeoutMs") {
                    body.insert("queueTimeoutMs".into(), queue_timeout.clone());
                }
                let queue_ms = args
                    .get("queueTimeoutMs")
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0)
                    .unwrap_or(30_000.0);
                self.api_with_timeout(
                    "POST",
                    "/api/remote-fetch",
                    &Value::Object(body),
                    Duration::from_millis(queue_ms as u64 + 300_000),
                )
                .await
            }
            "review_diff" => {
                let timeout_ms = args
                    .get("timeoutMs")
                    .and_then(Value::as_f64)
                    .unwrap_or(180_000.0);
                let request_ms = (timeout_ms + 15_000.0).clamp(10_000.0, 600_000.0) as u64;
                self.api_with_timeout(
                    "POST",
                    "/api/review-diff",
                    args,
                    Duration::from_millis(request_ms),
                )
                .await
            }
            _ => Err(ApiError::invalid("未知工具")),
        }
    }
}
