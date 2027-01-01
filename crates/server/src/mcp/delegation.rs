use super::{ApiError, ApiResult, Client};
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};

const SINGLE_LINE_CONTROL: fn(char) -> bool =
    |c: char| c == '\n' || c == '\r' || c.is_control() || c == '\u{2028}' || c == '\u{2029}';

fn tool_error(message: impl Into<String>, status: u16, code: &str) -> ApiError {
    ApiError::new(status, code, message)
}

fn contains_single_line_control(text: &str) -> bool {
    text.chars().any(SINGLE_LINE_CONTROL)
}

fn optional_string(args: &Value, key: &str, max: usize) -> ApiResult<Option<String>> {
    let Some(v) = args.get(key) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    let Some(s) = v.as_str() else {
        return Err(tool_error(
            format!("{key} 必须是字符串"),
            400,
            "INVALID_ARGUMENTS",
        ));
    };
    if s.encode_utf16().count() > max {
        return Err(tool_error(
            format!("{key} 超过 {max} 字符"),
            400,
            "INVALID_ARGUMENTS",
        ));
    }
    Ok(Some(s.to_string()))
}

fn require_string(args: &Value, key: &str, max: usize) -> ApiResult<String> {
    let s = optional_string(args, key, max)?;
    let Some(s) = s else {
        return Err(tool_error(
            format!("{key} 必须是非空字符串"),
            400,
            "INVALID_ARGUMENTS",
        ));
    };
    if s.is_empty() {
        return Err(tool_error(
            format!("{key} 必须是非空字符串"),
            400,
            "INVALID_ARGUMENTS",
        ));
    }
    Ok(s)
}

fn optional_integer(args: &Value, key: &str, min: i64, max: i64) -> ApiResult<Option<i64>> {
    let Some(v) = args.get(key) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    let Some(n) = v.as_f64() else {
        return Err(tool_error(
            format!("{key} 必须是 {min}–{max} 的整数"),
            400,
            "INVALID_ARGUMENTS",
        ));
    };
    if !n.is_finite() || n.fract() != 0.0 || n < min as f64 || n > max as f64 {
        return Err(tool_error(
            format!("{key} 必须是 {min}–{max} 的整数"),
            400,
            "INVALID_ARGUMENTS",
        ));
    }
    Ok(Some(n as i64))
}

fn budget_override_enabled() -> bool {
    std::env::var("AGENTSPLIT_ALLOW_BUDGET_OVERRIDE")
        .ok()
        .as_deref()
        == Some("1")
}

fn budget_exceeded_error(status: &Value) -> ApiError {
    let mut parts: Vec<String> = Vec::new();
    if let Some(periods) = status.get("periods").and_then(Value::as_array) {
        for item in periods {
            if item.get("exceeded").and_then(Value::as_bool) == Some(true) {
                let label = item.get("label").and_then(Value::as_str).unwrap_or("");
                let spent = item.get("spent").and_then(Value::as_f64).unwrap_or(0.0);
                let limit = item.get("limit").and_then(Value::as_f64).unwrap_or(0.0);
                parts.push(format!("{label}已用 ${spent:.6} / 预算 ${limit:.6}"));
            }
        }
    }
    let detail = if parts.is_empty() {
        "已超出预算".to_string()
    } else {
        parts.join("；")
    };
    tool_error(
        format!(
            "工程预算已达上限：{detail}。请由用户调整或清除预算；仅在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 后才允许 overrideBudget=true。"
        ),
        409,
        "BUDGET_EXCEEDED",
    )
}

fn budget_override_forbidden_error() -> ApiError {
    tool_error(
        "工程预算已达上限：overrideBudget 仅允许在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 后使用；请由用户调整或清除预算",
        409,
        "BUDGET_OVERRIDE_FORBIDDEN",
    )
}

fn budget_indeterminate_message(status: &Value) -> String {
    let reason = status
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    format!(
        "工程预算状态无法确认（{reason}），为避免超支已拒绝委派；仅在操作者设置 AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1 后才允许 overrideBudget=true。"
    )
}

fn is_available_agent(pane: &Value) -> bool {
    crate::task_dispatch::is_available_agent(pane)
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn same_path(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let la = std::path::absolute(a).unwrap_or_else(|_| std::path::PathBuf::from(a));
    let lb = std::path::absolute(b).unwrap_or_else(|_| std::path::PathBuf::from(b));
    if cfg!(windows) {
        la.to_string_lossy().to_lowercase() == lb.to_string_lossy().to_lowercase()
    } else {
        la == lb
    }
}
fn inside(parent: &str, child: &str) -> bool {
    if parent.is_empty() || child.is_empty() {
        return false;
    }
    let p = std::path::absolute(parent).unwrap_or_else(|_| std::path::PathBuf::from(parent));
    let c = std::path::absolute(child).unwrap_or_else(|_| std::path::PathBuf::from(child));
    let p = if cfg!(windows) {
        std::path::PathBuf::from(p.to_string_lossy().to_lowercase())
    } else {
        p
    };
    let c = if cfg!(windows) {
        std::path::PathBuf::from(c.to_string_lossy().to_lowercase())
    } else {
        c
    };
    c.starts_with(p)
}

#[derive(Clone)]
struct PaneWatcher {
    pane_id: String,
    legacy: bool,
    version: Option<i64>,
    poll_ms: u64,
}
impl PaneWatcher {
    fn new(pane_id: String, poll_ms: u64) -> Self {
        Self {
            pane_id,
            legacy: false,
            version: None,
            poll_ms,
        }
    }
    fn path(&self) -> String {
        format!("/api/panes/{}/wait", self.pane_id)
    }
}
impl Client {
    async fn watcher_initial(
        &self,
        w: &mut PaneWatcher,
        timeout_ms: u64,
    ) -> ApiResult<Option<Value>> {
        let opts_timeout = Duration::from_millis(timeout_ms.max(50));
        if !w.legacy {
            let res = self
                .api_with_timeout("GET", &w.path(), &json!({"timeoutMs": 0}), opts_timeout)
                .await;
            match res {
                Ok(data) => {
                    w.version = data.get("version").and_then(Value::as_i64).or(Some(0));
                    return Ok(data.get("pane").cloned().filter(|v| v.is_object()));
                }
                Err(e) => {
                    if e.status.as_u16() != 404 {
                        return Err(e);
                    }
                    w.legacy = true;
                }
            }
        }
        let state = self.api("GET", "/api/state", &json!({})).await?;
        let pane = state
            .get("panes")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|p| p.get("id").and_then(Value::as_str) == Some(w.pane_id.as_str()))
                    .cloned()
            });
        Ok(pane)
    }

    async fn watcher_next(
        &self,
        w: &mut PaneWatcher,
        wait_ms: u64,
    ) -> ApiResult<(Option<Value>, bool, bool)> {
        if w.legacy {
            sleep_ms(w.poll_ms.min(wait_ms.max(50))).await;
            let state = self.api("GET", "/api/state", &json!({})).await?;
            let pane = state
                .get("panes")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .find(|p| p.get("id").and_then(Value::as_str) == Some(w.pane_id.as_str()))
                        .cloned()
                });
            return Ok((pane, true, false));
        }
        let hold_ms = wait_ms.clamp(1, 600_000);
        let data = self
            .api_with_timeout(
                "GET",
                &w.path(),
                &json!({"since": w.version.unwrap_or(0), "timeoutMs": hold_ms}),
                Duration::from_millis(hold_ms + 1000),
            )
            .await?;
        w.version = data.get("version").and_then(Value::as_i64).or(w.version);
        Ok((
            data.get("pane").cloned().filter(|v| v.is_object()),
            data.get("changed")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            data.get("timedOut")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ))
    }

    async fn release_idle_agent_claim(&self, pane_id: &str, claim_token: Option<&str>) {
        let Some(token) = claim_token else {
            return;
        };
        if token.is_empty() {
            return;
        }
        let path = format!("/api/panes/{}/release-claim", pane_id);
        let _ = self
            .api_with_timeout(
                "POST",
                &path,
                &json!({"claimToken": token}),
                Duration::from_millis(1500),
            )
            .await;
    }

    async fn active_task_handoff_prefix(&self, pane_id: &str) -> String {
        let board = match self.api("GET", "/api/tasks", &json!({})).await {
            Ok(v) => v,
            Err(_) => return String::new(),
        };
        let tasks = board
            .get("tasks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let task = tasks.into_iter().find(|item| {
            item.get("paneId").and_then(Value::as_str) == Some(pane_id)
                && matches!(
                    item.get("status").and_then(Value::as_str),
                    Some("in_progress") | Some("running")
                )
        });
        let Some(task) = task else {
            return String::new();
        };
        let compact = |v: Option<&str>, max: usize| -> String {
            let mut s = v
                .unwrap_or("")
                .chars()
                .map(|c| {
                    if c.is_control() || c == '\u{2028}' || c == '\u{2029}' {
                        ' '
                    } else {
                        c
                    }
                })
                .collect::<String>();
            s = s.split_whitespace().collect::<Vec<_>>().join(" ");
            s.chars().take(max).collect()
        };
        let mut parts: Vec<String> = Vec::new();
        let title = compact(
            task.get("title")
                .and_then(Value::as_str)
                .or(task.get("id").and_then(Value::as_str)),
            160,
        );
        if title.is_empty() {
            return String::new();
        }
        parts.push(format!("任务：{title}"));
        if let Some(d) = task.get("description").and_then(Value::as_str) {
            let t = compact(Some(d), 600);
            if !t.is_empty() {
                parts.push(format!("说明：{t}"));
            }
        }
        if let Some(a) = task.get("acceptance").and_then(Value::as_str) {
            let t = compact(Some(a), 300);
            if !t.is_empty() {
                parts.push(format!("验收：{t}"));
            }
        }
        if let Some(p) = task.get("projectPath").and_then(Value::as_str) {
            let t = compact(Some(p), 260);
            if !t.is_empty() {
                parts.push(format!("工程：{t}"));
            }
        }
        if let Some(b) = task.get("branch").and_then(Value::as_str) {
            let t = compact(Some(b), 120);
            if !t.is_empty() {
                parts.push(format!("分支：{t}"));
            }
        }
        if let Some(w) = task.get("worktreePath").and_then(Value::as_str) {
            let t = compact(Some(w), 260);
            if !t.is_empty() {
                parts.push(format!("工作区：{t}"));
            }
        }
        let prefix = format!(
            "[AgentSplit 自动交接] {}。请按任务目标、范围与验收标准执行，并在完成后汇报结果。 ",
            parts.join("；")
        );
        if contains_single_line_control(&prefix) {
            String::new()
        } else {
            prefix
        }
    }
}
impl Client {
    pub(super) async fn delegate_tool(&self, name: &str, args: &Value) -> ApiResult<Value> {
        match name {
            "delegate_prompt" => self.delegate_prompt(args).await,
            "delegate_batch" => self.delegate_batch(args).await,
            "call_agent" => self.call_agent_tool(args).await,
            _ => Err(ApiError::invalid("未知委派工具")),
        }
    }

    async fn delegate_prompt(&self, args: &Value) -> ApiResult<Value> {
        let pane_id_raw = require_string(args, "paneId", 200)?;
        let pane_id = Self::route_segment(&pane_id_raw, "paneId")?;
        let prompt = require_string(args, "prompt", 6000)?;
        if prompt.trim().is_empty() {
            return Err(tool_error(
                "prompt 必须是非空字符串",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        if contains_single_line_control(&prompt) {
            return Err(tool_error(
                "prompt 必须是单行文本，不能包含换行或控制字符",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        let timeout_ms =
            optional_integer(args, "timeoutMs", 1000, 600000)?.unwrap_or(120000) as u64;
        let start_timeout_ms =
            optional_integer(args, "startTimeoutMs", 1000, 120000)?.unwrap_or(15000) as u64;
        let poll_ms = optional_integer(args, "pollMs", 100, 5000)?.unwrap_or(500) as u64;
        let lines = optional_integer(args, "lines", 1, 2000)?.unwrap_or(200);
        let override_budget = args
            .get("overrideBudget")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let state = self.api("GET", "/api/state", &json!({})).await?;
        let pane = state
            .get("panes")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|item| {
                        item.get("id").and_then(Value::as_str) == Some(pane_id_raw.as_str())
                    })
                    .cloned()
            })
            .ok_or_else(|| {
                tool_error(format!("窗格不存在：{pane_id_raw}"), 404, "PANE_NOT_FOUND")
            })?;
        if pane.get("running").and_then(Value::as_bool) != Some(true) {
            return Err(tool_error(
                format!("窗格未在运行：{pane_id_raw}"),
                409,
                "PANE_NOT_RUNNING",
            ));
        }
        if pane.get("inputLocked").and_then(Value::as_bool) == Some(true) {
            return Err(tool_error(
                format!("窗格输入已锁定：{pane_id_raw}"),
                409,
                "INPUT_LOCKED",
            ));
        }
        if !pane.get("agent").is_some_and(Value::is_object) {
            return Err(tool_error(
                format!("窗格不是 Agent：{pane_id_raw}"),
                409,
                "PANE_NOT_AGENT",
            ));
        }
        let remote = pane.get("remote").is_some() && !pane.get("remote").unwrap().is_null();
        let remote_trusted = pane
            .get("agent")
            .and_then(|a| a.get("source"))
            .and_then(Value::as_str)
            == Some("program-status")
            && matches!(
                pane.get("programStatus")
                    .and_then(|p| p.get("state"))
                    .and_then(Value::as_str),
                Some("idle") | Some("done")
            );
        if remote && !remote_trusted {
            return Err(tool_error(
                format!("远程窗格不支持委派：{pane_id_raw}"),
                409,
                "PANE_REMOTE",
            ));
        }
        let status = pane.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "idle" {
            return Err(tool_error(
                format!("窗格当前状态为 {status}，请先等待其空闲"),
                409,
                "PANE_BUSY",
            ));
        }
        if !is_available_agent(&pane) {
            return Err(tool_error(
                format!("窗格不是可委派的本地空闲 Agent（idleAgent=false）：{pane_id_raw}"),
                409,
                "PANE_NOT_READY",
            ));
        }
        let budget_path = pane
            .get("projectPath")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                pane.get("cwd")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("");
        if !budget_path.is_empty() {
            let budget = self
                .api(
                    "GET",
                    "/api/project-budgets/check",
                    &json!({"path": budget_path}),
                )
                .await?;
            let exceeded = budget
                .get("exceeded")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let indeterminate = budget
                .get("indeterminate")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if exceeded || indeterminate {
                if !override_budget {
                    if exceeded {
                        return Err(budget_exceeded_error(&budget));
                    }
                    return Err(tool_error(
                        budget_indeterminate_message(&budget),
                        409,
                        "BUDGET_INDETERMINATE",
                    ));
                }
                if !budget_override_enabled() {
                    return Err(budget_override_forbidden_error());
                }
            }
        }
        let initial_status = pane
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let initial_state_changed = pane.get("stateChangedAt").cloned().unwrap_or(Value::Null);
        let initial_running = pane
            .get("running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let initial_program_state = pane
            .get("programStatus")
            .and_then(|p| p.get("state"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let initial_program_updated = pane
            .get("programStatus")
            .and_then(|p| p.get("updatedAt"))
            .cloned()
            .unwrap_or(Value::Null);

        let handoff = self.active_task_handoff_prefix(&pane_id_raw).await;
        let wire_prompt = format!("{handoff}{prompt}");
        let sent = self
            .api(
                "POST",
                &format!("/api/panes/{pane_id}/input"),
                &json!({
                    "data": wire_prompt,
                    "submit": true,
                    "requireIdleAgent": true,
                    "claimTtlMs": start_timeout_ms as i64 + 5000
                }),
            )
            .await;
        let sent = sent?;
        let claim_token = sent
            .get("claimToken")
            .and_then(Value::as_str)
            .map(|s| s.to_string());

        let started = Instant::now();
        let mut watcher = PaneWatcher::new(pane_id_raw.clone(), poll_ms);
        let mut final_pane = match self.watcher_initial(&mut watcher, 0).await {
            Ok(v) => v,
            Err(e) => {
                self.release_idle_agent_claim(&pane_id_raw, claim_token.as_deref())
                    .await;
                return Err(e);
            }
        };

        let outcome = loop {
            let Some(cur) = final_pane.as_ref() else {
                break "closed";
            };
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let running = cur.get("running").and_then(Value::as_bool).unwrap_or(false);
            let cur_status = cur.get("status").and_then(Value::as_str).unwrap_or("");
            let cur_status_source = cur
                .get("statusSource")
                .and_then(Value::as_str)
                .unwrap_or("");
            let cur_program_state = if cur_status_source == "program-status" {
                cur.get("programStatus")
                    .and_then(|p| p.get("state"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
            } else {
                ""
            };
            let cur_program_updated = cur
                .get("programStatus")
                .and_then(|p| p.get("updatedAt"))
                .cloned()
                .unwrap_or(Value::Null);
            if !running {
                break "stopped";
            }
            if cur_status == "blocked" {
                break "attention";
            }
            if cur_program_state == "error" {
                break "attention";
            }
            let program_updated = cur_program_updated != initial_program_updated;
            let reported_done = cur_program_state == "done"
                && (cur_program_state != initial_program_state || program_updated);
            if reported_done {
                break "idle";
            }
            let changed = cur_status != initial_status
                || cur.get("stateChangedAt").cloned().unwrap_or(Value::Null)
                    != initial_state_changed
                || running != initial_running
                || program_updated;
            if changed {
                if cur_status == "idle" {
                    break "idle";
                }
            } else if elapsed_ms >= start_timeout_ms {
                break "unchanged";
            }
            if elapsed_ms >= timeout_ms {
                break "timeout";
            }
            let limit = if changed {
                timeout_ms
            } else {
                timeout_ms.min(start_timeout_ms)
            };
            let wait_ms = limit.saturating_sub(elapsed_ms).max(50);
            let step = match self.watcher_next(&mut watcher, wait_ms).await {
                Ok(v) => v,
                Err(e) => {
                    self.release_idle_agent_claim(&pane_id_raw, claim_token.as_deref())
                        .await;
                    return Err(e);
                }
            };
            final_pane = step.0;
        };

        if outcome == "unchanged" || outcome == "timeout" {
            self.release_idle_agent_claim(&pane_id_raw, claim_token.as_deref())
                .await;
        }
        let elapsed_ms = started.elapsed().as_millis() as i64;
        let mut screen: Option<Value> = None;
        if final_pane.is_some() {
            let screen_res = self
                .api(
                    "GET",
                    &format!("/api/panes/{pane_id}/screen"),
                    &json!({"lines": lines}),
                )
                .await;
            match screen_res {
                Ok(v) => screen = Some(v),
                Err(e) => {
                    if e.status.as_u16() != 404 {
                        return Err(e);
                    }
                }
            }
        }
        let final_pane_ref = screen
            .as_ref()
            .and_then(|s| s.get("pane"))
            .or(final_pane.as_ref());
        let attention_value = final_pane_ref.map(super::attention).unwrap_or(Value::Null);
        let output_text = screen
            .as_ref()
            .and_then(|s| s.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let total_lines = screen
            .as_ref()
            .and_then(|s| s.get("totalLines"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let truncated = screen
            .as_ref()
            .and_then(|s| s.get("truncated"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let bytes = sent.get("bytes").and_then(Value::as_i64).unwrap_or(0);

        let archive_project = final_pane_ref
            .and_then(|p| p.get("projectPath"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                final_pane_ref
                    .and_then(|p| p.get("cwd"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                pane.get("projectPath")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                pane.get("cwd")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("")
            .to_string();
        let mut archive_id: Value = Value::Null;
        let mut archive_error: Value = Value::Null;
        if !archive_project.is_empty() {
            let source_pane = final_pane_ref.unwrap_or(&pane);
            let finished_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let record = json!({
                "projectPath": archive_project,
                "record": {
                    "at": finished_at,
                    "projectPath": archive_project,
                    "prompt": prompt,
                    "outcome": outcome,
                    "ok": outcome == "idle",
                    "elapsedMs": elapsed_ms,
                    "bytes": bytes,
                    "output": output_text,
                    "truncated": truncated,
                    "pane": {
                        "id": pane_id_raw,
                        "title": source_pane.get("title").and_then(Value::as_str).unwrap_or(""),
                        "cwd": source_pane.get("cwd").and_then(Value::as_str).unwrap_or(""),
                        "projectPath": source_pane.get("projectPath").and_then(Value::as_str).unwrap_or(""),
                        "agentId": source_pane.get("agent").and_then(|a| a.get("id")).and_then(Value::as_str).unwrap_or(""),
                        "agentName": source_pane.get("agent").and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or(""),
                        "status": if final_pane_ref.is_some() { source_pane.get("status").and_then(Value::as_str).unwrap_or("") } else { "closed" },
                    },
                    "attention": attention_value,
                }
            });
            match self.api("POST", "/api/delegation-archive", &record).await {
                Ok(archived) => {
                    archive_id = archived
                        .get("record")
                        .and_then(|r| r.get("id"))
                        .cloned()
                        .unwrap_or(Value::Null);
                }
                Err(e) => {
                    archive_error = Value::String(e.to_string());
                }
            }
        }

        Ok(json!({
            "ok": outcome == "idle",
            "outcome": outcome,
            "elapsedMs": elapsed_ms,
            "bytes": bytes,
            "pane": final_pane_ref.map(super::pane_summary).unwrap_or(Value::Null),
            "attention": attention_value,
            "output": output_text,
            "totalLines": total_lines,
            "truncated": truncated,
            "archiveId": archive_id,
            "archiveError": archive_error,
        }))
    }
}
impl Client {
    async fn delegate_batch(&self, args: &Value) -> ApiResult<Value> {
        let tasks = args
            .get("tasks")
            .and_then(Value::as_array)
            .ok_or_else(|| tool_error("tasks 必须是 1–6 项的数组", 400, "INVALID_ARGUMENTS"))?;
        if tasks.is_empty() || tasks.len() > 6 {
            return Err(tool_error(
                "tasks 必须是 1–6 项的数组",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        let mut seen = std::collections::HashSet::new();
        let mut normalized: Vec<(String, String)> = Vec::new();
        for (index, task) in tasks.iter().enumerate() {
            let obj = task.as_object().ok_or_else(|| {
                tool_error(
                    format!("tasks[{index}] 必须是对象"),
                    400,
                    "INVALID_ARGUMENTS",
                )
            })?;
            let pane_id = require_string(task, "paneId", 200)?;
            if !seen.insert(pane_id.clone()) {
                return Err(tool_error(
                    format!("tasks 包含重复窗格：{pane_id}"),
                    400,
                    "INVALID_ARGUMENTS",
                ));
            }
            let prompt = require_string(task, "prompt", 6000)?;
            if prompt.trim().is_empty() {
                return Err(tool_error(
                    format!("tasks[{index}].prompt 必须是非空字符串"),
                    400,
                    "INVALID_ARGUMENTS",
                ));
            }
            if contains_single_line_control(&prompt) {
                return Err(tool_error(
                    format!("tasks[{index}].prompt 必须是单行文本，不能包含换行或控制字符"),
                    400,
                    "INVALID_ARGUMENTS",
                ));
            }
            let _ = obj; // silence
            normalized.push((pane_id, prompt));
        }
        let mut shared = Map::new();
        for key in ["timeoutMs", "startTimeoutMs", "pollMs", "lines"] {
            if let Some(v) = args.get(key)
                && !v.is_null()
            {
                shared.insert(key.to_string(), v.clone());
            }
        }
        if let Some(v) = args.get("overrideBudget") {
            if !v.is_boolean() && !v.is_null() {
                return Err(tool_error(
                    "overrideBudget 必须是布尔值",
                    400,
                    "INVALID_ARGUMENTS",
                ));
            }
            if !v.is_null() {
                shared.insert("overrideBudget".to_string(), v.clone());
            }
        }

        let mut futs = Vec::with_capacity(normalized.len());
        for (pane_id, prompt) in normalized.iter().cloned() {
            let mut call = Value::Object(shared.clone());
            if let Some(obj) = call.as_object_mut() {
                obj.insert("paneId".to_string(), Value::String(pane_id.clone()));
                obj.insert("prompt".to_string(), Value::String(prompt));
            }
            let this = self.clone();
            futs.push(async move {
                match this.delegate_prompt(&call).await {
                    Ok(result) => json!({
                        "paneId": pane_id,
                        "ok": result.get("ok").cloned().unwrap_or(Value::Bool(false)),
                        "outcome": result.get("outcome").cloned().unwrap_or(Value::Null),
                        "elapsedMs": result.get("elapsedMs").cloned().unwrap_or(Value::Null),
                        "pane": result.get("pane").cloned().unwrap_or(Value::Null),
                        "attention": result.get("attention").cloned().unwrap_or(Value::Null),
                        "output": result.get("output").cloned().unwrap_or(Value::Null),
                        "totalLines": result.get("totalLines").cloned().unwrap_or(Value::Null),
                        "truncated": result.get("truncated").cloned().unwrap_or(Value::Null),
                        "archiveId": result.get("archiveId").cloned().unwrap_or(Value::Null),
                        "archiveError": result.get("archiveError").cloned().unwrap_or(Value::Null),
                    }),
                    Err(e) => {
                        let mut out = json!({
                            "paneId": pane_id,
                            "ok": false,
                            "outcome": "error",
                            "error": e.to_string(),
                        });
                        if let Some(obj) = out.as_object_mut() {
                            obj.insert("status".to_string(), json!(e.status.as_u16()));
                            if let Some(code) = e.body.code.clone() {
                                obj.insert("code".to_string(), json!(code));
                            }
                        }
                        out
                    }
                }
            });
        }
        let results = futures_util::future::join_all(futs).await;
        let succeeded = results
            .iter()
            .filter(|r| r.get("ok").and_then(Value::as_bool) == Some(true))
            .count();
        Ok(json!({
            "count": results.len(),
            "succeeded": succeeded,
            "results": results,
        }))
    }
}
impl Client {
    async fn call_agent_tool(&self, args: &Value) -> ApiResult<Value> {
        let prompt = require_string(args, "prompt", 6000)?;
        if prompt.trim().is_empty() {
            return Err(tool_error(
                "prompt 必须是非空字符串",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        if contains_single_line_control(&prompt) {
            return Err(tool_error(
                "prompt 必须是单行文本，不能包含换行或控制字符",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        let pane_id_input = optional_string(args, "paneId", 200)?;
        let agent_id_input = optional_string(args, "agentId", 80)?;
        if pane_id_input.as_deref().unwrap_or("").is_empty()
            && agent_id_input.as_deref().unwrap_or("").is_empty()
        {
            return Err(tool_error(
                "需要提供 agentId 或 paneId",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        let cwd = optional_string(args, "cwd", 2048)?;
        let project_path = optional_string(args, "projectPath", 2048)?;
        if pane_id_input.as_deref().unwrap_or("").is_empty()
            && cwd.as_deref().unwrap_or("").is_empty()
            && project_path.as_deref().unwrap_or("").is_empty()
        {
            return Err(tool_error(
                "通过 agentId 调用时需要提供 cwd 或 projectPath（或改为指定 paneId），避免把提示发到错误的工程",
                400,
                "INVALID_ARGUMENTS",
            ));
        }
        let title = optional_string(args, "title", 80)?;
        let timeout_ms = optional_integer(args, "timeoutMs", 1000, 600000)?.unwrap_or(120000);
        let start_timeout_arg = optional_integer(args, "startTimeoutMs", 1000, 120000)?;
        let poll_ms = optional_integer(args, "pollMs", 100, 5000)?.unwrap_or(500);
        let lines = optional_integer(args, "lines", 1, 2000)?.unwrap_or(200);
        let keep_pane = args
            .get("keepPane")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if let Some(v) = args.get("overrideBudget")
            && !v.is_boolean()
            && !v.is_null()
        {
            return Err(tool_error(
                "overrideBudget 必须是布尔值",
                400,
                "INVALID_ARGUMENTS",
            ));
        }

        let probe_query = if pane_id_input.as_deref().unwrap_or("").is_empty() {
            let mut q = json!({});
            if let Some(p) = project_path.as_deref().or(cwd.as_deref()) {
                q["path"] = json!(p);
            }
            q
        } else {
            json!({})
        };
        let probe = self.api("GET", "/api/agents/probe", &probe_query).await?;
        let adapters = probe
            .get("adapters")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let panes = probe
            .get("panes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut pane_id = pane_id_input.clone().unwrap_or_default();
        let mut agent_id = agent_id_input.clone().unwrap_or_default();
        let mut spawned = false;

        if !pane_id.is_empty() {
            let entry = panes
                .iter()
                .find(|p| p.get("id").and_then(Value::as_str) == Some(pane_id.as_str()))
                .ok_or_else(|| {
                    tool_error(format!("窗格不存在：{pane_id}"), 404, "PANE_NOT_FOUND")
                })?;
            let entry_agent = entry.get("agentId").and_then(Value::as_str).unwrap_or("");
            if !agent_id.is_empty() && !entry_agent.is_empty() && entry_agent != agent_id {
                return Err(tool_error(
                    format!("窗格 {pane_id} 正在运行 {entry_agent}，不是请求的 {agent_id}"),
                    409,
                    "PANE_AGENT_MISMATCH",
                ));
            }
            if agent_id.is_empty() {
                agent_id = entry_agent.to_string();
            }
            let ready = entry
                .get("delegation")
                .and_then(|d| d.get("ready"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !ready {
                let reason = entry
                    .get("delegation")
                    .and_then(|d| d.get("reason"))
                    .and_then(Value::as_str)
                    .unwrap_or("not-ready");
                return Err(tool_error(
                    format!("窗格不是可委派的空闲 Agent：{pane_id}（{reason}）"),
                    409,
                    "PANE_NOT_READY",
                ));
            }
        } else {
            let adapter = adapters
                .iter()
                .find(|a| a.get("id").and_then(Value::as_str) == Some(agent_id.as_str()))
                .ok_or_else(|| {
                    tool_error(
                        format!("未知的 Agent 适配器：{agent_id}"),
                        404,
                        "AGENT_UNKNOWN",
                    )
                })?;
            let installed = adapter
                .get("capabilities")
                .and_then(|c| c.get("installed"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !installed {
                return Err(tool_error(
                    format!("Agent 未安装：{agent_id}"),
                    409,
                    "AGENT_NOT_INSTALLED",
                ));
            }
            let matches_scope = |entry: &Value| -> bool {
                if let Some(pp) = project_path.as_deref() {
                    let epp = entry
                        .get("projectPath")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let ecwd = entry.get("cwd").and_then(Value::as_str).unwrap_or("");
                    if !(same_path(epp, pp) || inside(pp, ecwd)) {
                        return false;
                    }
                }
                if let Some(cwdp) = cwd.as_deref() {
                    let ecwd = entry.get("cwd").and_then(Value::as_str).unwrap_or("");
                    if !same_path(ecwd, cwdp) {
                        return false;
                    }
                }
                true
            };
            let mut candidates: Vec<Value> = panes
                .iter()
                .filter(|entry| {
                    entry.get("agentId").and_then(Value::as_str) == Some(agent_id.as_str())
                        && entry
                            .get("delegation")
                            .and_then(|d| d.get("ready"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                        && matches_scope(entry)
                })
                .cloned()
                .collect();
            candidates.sort_by(|a, b| {
                a.get("stateChangedAt")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .cmp(&b.get("stateChangedAt").and_then(Value::as_i64).unwrap_or(0))
            });
            if let Some(c) = candidates.first() {
                pane_id = c
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            } else {
                let delegatable = adapter
                    .get("capabilities")
                    .and_then(|c| c.get("delegatable"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !delegatable {
                    let blocker = adapter
                        .get("capabilities")
                        .and_then(|c| c.get("delegationBlocker"))
                        .and_then(Value::as_str)
                        .unwrap_or("manifest missing");
                    return Err(tool_error(
                        format!(
                            "Agent {agent_id} 没有可自动检测的状态来源（{blocker}），无法安全等待空闲；请改用 probe_agents 中 delegatable=true 的 agent"
                        ),
                        409,
                        "AGENT_NOT_DELEGATABLE",
                    ));
                }
                let mut body = json!({"adapterId": agent_id});
                if let Some(cwdp) = cwd.as_deref() {
                    body["cwd"] = json!(cwdp);
                }
                if let Some(pp) = project_path.as_deref() {
                    body["projectPath"] = json!(pp);
                }
                if body.get("cwd").is_none()
                    && let Some(pp) = project_path.as_deref()
                {
                    body["cwd"] = json!(pp);
                }
                if let Some(t) = title.as_deref() {
                    body["title"] = json!(t);
                }
                let created = self.api("POST", "/api/panes", &body).await?;
                let spawned_meta = created.get("pane").unwrap_or(&created);
                pane_id = spawned_meta
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if pane_id.is_empty() {
                    return Err(tool_error(
                        "创建窗格失败：响应缺少窗格 id",
                        502,
                        "SPAWN_FAILED",
                    ));
                }
                spawned = true;

                let wait_limit = start_timeout_arg.unwrap_or(30000) as u64;
                let mut watcher = PaneWatcher::new(pane_id.clone(), poll_ms as u64);
                let started = Instant::now();
                let mut current = self
                    .watcher_initial(&mut watcher, wait_limit.min(30000))
                    .await
                    .unwrap_or(None);
                let mut screen_ready_polls = 0;
                let wait_outcome = loop {
                    let Some(cur) = current.as_ref() else {
                        break "closed";
                    };
                    let running = cur.get("running").and_then(Value::as_bool).unwrap_or(false);
                    let st = cur.get("status").and_then(Value::as_str).unwrap_or("");
                    let status_source = cur
                        .get("statusSource")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let prog_state = cur
                        .get("programStatus")
                        .and_then(|p| p.get("state"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !running {
                        break "stopped";
                    }
                    if st == "blocked" {
                        break "attention";
                    }
                    if status_source == "program-status" && prog_state == "error" {
                        break "attention";
                    }
                    if is_available_agent(cur) {
                        let mut has_screen = false;
                        let elapsed = started.elapsed().as_millis() as u64;
                        let left = wait_limit.saturating_sub(elapsed);
                        if left > 0 {
                            let screen = self
                                .api_with_timeout(
                                    "GET",
                                    &format!(
                                        "/api/panes/{}/screen",
                                        Self::route_segment(&pane_id, "paneId")?
                                    ),
                                    &json!({"lines": 80}),
                                    Duration::from_millis(left.clamp(25, 30000)),
                                )
                                .await;
                            if let Ok(sc) = screen {
                                has_screen = !sc
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim()
                                    .is_empty();
                            }
                        }
                        screen_ready_polls = if has_screen {
                            screen_ready_polls + 1
                        } else {
                            0
                        };
                        if screen_ready_polls >= 2 {
                            break "ready";
                        }
                        let elapsed = started.elapsed().as_millis() as u64;
                        let left = wait_limit.saturating_sub(elapsed);
                        if left == 0 {
                            break "timeout";
                        }
                        sleep_ms((poll_ms as u64).max(100).min(left)).await;
                        let elapsed = started.elapsed().as_millis() as u64;
                        let left = wait_limit.saturating_sub(elapsed);
                        if left == 0 {
                            break "timeout";
                        }
                        let stt = self
                            .api_with_timeout(
                                "GET",
                                "/api/state",
                                &json!({}),
                                Duration::from_millis(left.clamp(25, 30000)),
                            )
                            .await;
                        match stt {
                            Ok(state) => {
                                current =
                                    state
                                        .get("panes")
                                        .and_then(Value::as_array)
                                        .and_then(|arr| {
                                            arr.iter()
                                                .find(|p| {
                                                    p.get("id").and_then(Value::as_str)
                                                        == Some(pane_id.as_str())
                                                })
                                                .cloned()
                                        });
                            }
                            Err(_) => {
                                break "timeout";
                            }
                        }
                        continue;
                    }
                    screen_ready_polls = 0;
                    let elapsed = started.elapsed().as_millis() as u64;
                    let left = wait_limit.saturating_sub(elapsed);
                    if left == 0 {
                        break "timeout";
                    }
                    let step = self.watcher_next(&mut watcher, left.max(1)).await;
                    match step {
                        Ok((p, _, _)) => current = p,
                        Err(_) => {
                            break "timeout";
                        }
                    }
                };
                if wait_outcome != "ready" {
                    let elapsed_ms = started.elapsed().as_millis() as i64;
                    let note = match wait_outcome {
                        "attention" => {
                            "新窗格需要处理（登录/审批/错误），已保留窗格供检查".to_string()
                        }
                        "timeout" => {
                            let scan_note = if probe
                                .get("processScan")
                                .and_then(|p| p.get("enabled"))
                                .and_then(Value::as_bool)
                                == Some(false)
                            {
                                "；进程识别已关闭，无法确认 Agent 身份"
                            } else {
                                ""
                            };
                            format!("等待新窗格就绪超时（{}ms）{}", wait_limit, scan_note)
                        }
                        _ => "新窗格在就绪前退出".to_string(),
                    };
                    return Ok(json!({
                        "ok": false,
                        "outcome": wait_outcome,
                        "reason": note,
                        "agentId": agent_id,
                        "elapsedMs": elapsed_ms,
                        "spawned": true,
                        "closed": false,
                        "paneKept": true,
                        "pane": super::pane_summary(current.as_ref().unwrap_or(spawned_meta)),
                        "attention": current.as_ref().map(super::attention).unwrap_or(Value::Null),
                    }));
                }
            }
        }

        let mut delegate_args = json!({
            "paneId": pane_id,
            "prompt": prompt,
            "timeoutMs": timeout_ms,
            "startTimeoutMs": start_timeout_arg.unwrap_or(15000),
            "pollMs": poll_ms,
            "lines": lines,
        });
        if args.get("overrideBudget").and_then(Value::as_bool) == Some(true) {
            delegate_args["overrideBudget"] = json!(true);
        }
        let result = match self.delegate_prompt(&delegate_args).await {
            Ok(v) => v,
            Err(e) => {
                if spawned {
                    let status = e.status.as_u16();
                    if status == 400 || status == 404 || status == 409 {
                        let _ = self
                            .api(
                                "DELETE",
                                &format!("/api/panes/{}", Self::route_segment(&pane_id, "paneId")?),
                                &json!({}),
                            )
                            .await;
                    }
                }
                return Err(e);
            }
        };
        let mut model = Value::Null;
        if let Ok(probed) = self
            .api("GET", "/api/agents/probe", &json!({"paneId": pane_id}))
            .await
            && let Some(entry) = probed
                .get("panes")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .find(|p| p.get("id").and_then(Value::as_str) == Some(pane_id.as_str()))
                })
        {
            model = entry.get("model").cloned().unwrap_or(Value::Null);
        }
        let ok = result.get("ok").and_then(Value::as_bool) == Some(true);
        let closed = spawned
            && ok
            && !keep_pane
            && self
                .api(
                    "DELETE",
                    &format!("/api/panes/{}", Self::route_segment(&pane_id, "paneId")?),
                    &json!({}),
                )
                .await
                .is_ok();
        let mut out = result.as_object().cloned().unwrap_or_default();
        out.insert("agentId".to_string(), json!(agent_id));
        out.insert("model".to_string(), model);
        out.insert("spawned".to_string(), json!(spawned));
        out.insert("closed".to_string(), json!(closed));
        out.insert("paneKept".to_string(), json!(spawned && !closed));
        Ok(Value::Object(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_integer_accepts_integral_json_floats_and_rejects_fractions() {
        assert_eq!(
            optional_integer(&json!({"lines":2000.0}), "lines", 1, 2000).unwrap(),
            Some(2000)
        );
        assert!(optional_integer(&json!({"lines":1.5}), "lines", 1, 2000).is_err());
    }

    #[test]
    fn optional_string_counts_utf16_units_like_javascript() {
        assert_eq!(
            optional_string(&json!({"paneId":"abc"}), "paneId", 2)
                .unwrap_err()
                .body
                .error,
            "paneId 超过 2 字符"
        );
        assert!(optional_string(&json!({"paneId":"😀😀"}), "paneId", 3).is_err());
        assert_eq!(
            optional_string(&json!({"paneId":"😀"}), "paneId", 2).unwrap(),
            Some("😀".to_string())
        );
    }
}
