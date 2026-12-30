//! Task board v2: optimistic revisions, DAG validation, activity and review links.
use crate::{
    ApiError, ApiResult, AppState,
    routes::{Output, Query, created, ok},
    task_execution,
};
use agentsplit_persistence::{Result as StoreResult, StoreError};
use axum::http::Method;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

static TASK_MUTATIONS: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

pub(crate) fn defaults() -> Value {
    json!({"version":2,"revision":0,"tasks":[],"templates":[]})
}
pub(crate) fn invalid(message: &str) -> StoreError {
    StoreError::new("INVALID_ARGUMENTS", 400, message)
}
pub(crate) fn conflict(message: &str) -> StoreError {
    StoreError::new("TASK_CONFLICT", 409, message)
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub(crate) fn string(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or("").into()
}
pub(crate) fn activity(task: &mut Value, message: &str, now: &str) {
    if !task["activity"].is_array() {
        task["activity"] = json!([]);
    }
    let entries = task["activity"].as_array_mut().unwrap();
    entries.push(json!({"at":now,"text":message.chars().take(500).collect::<String>()}));
    if entries.len() > 100 {
        entries.drain(..entries.len() - 100);
    }
    task["updatedAt"] = json!(now);
}
pub(crate) fn validate_board(board: &Value) -> StoreResult<()> {
    if !board["tasks"].is_array() || !board["templates"].is_array() {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "任务板文件结构不合法",
        ));
    }
    if board["version"].as_u64().is_some_and(|v| v > 2) {
        return Err(StoreError::new(
            "STORE_VERSION",
            409,
            "任务板版本高于当前程序",
        ));
    }
    Ok(())
}
fn dag(tasks: &[Value]) -> StoreResult<()> {
    let by_id: HashMap<_, _> = tasks.iter().map(|t| (string(t, "id"), t)).collect();
    fn visit(
        key: &str,
        by_id: &HashMap<String, &Value>,
        visiting: &mut HashSet<String>,
        visited: &mut HashSet<String>,
    ) -> StoreResult<()> {
        if visited.contains(key) {
            return Ok(());
        }
        if !visiting.insert(key.into()) {
            return Err(invalid("任务依赖不能形成循环"));
        }
        if let Some(task) = by_id.get(key) {
            for dep in task["dependencies"].as_array().into_iter().flatten() {
                let dep = dep.as_str().ok_or_else(|| invalid("任务依赖 ID 无效"))?;
                if !by_id.contains_key(dep) {
                    return Err(invalid("依赖的任务不存在"));
                }
                visit(dep, by_id, visiting, visited)?;
            }
        }
        visiting.remove(key);
        visited.insert(key.into());
        Ok(())
    }
    let (mut visiting, mut visited) = (HashSet::new(), HashSet::new());
    for key in by_id.keys() {
        visit(key, &by_id, &mut visiting, &mut visited)?;
    }
    Ok(())
}
fn normalize(body: &Value, old: Option<&Value>, tasks: &[Value], now: &str) -> StoreResult<Value> {
    let mut task=old.cloned().unwrap_or_else(||json!({"id":id(),"createdAt":now,"updatedAt":now,"activity":[],"startedAt":"","finishedAt":"","elapsedMs":0,"status":"todo","priority":"normal","workspaceReleased":false,"dependencies":[]}));
    for (field, max) in [
        ("title", 300),
        ("description", 12000),
        ("projectPath", 2048),
        ("branch", 300),
        ("issue", 500),
        ("paneId", 200),
        ("paneCreatedAt", 40),
        ("sessionId", 300),
        ("agentId", 300),
        ("acceptance", 4000),
        ("model", 200),
        ("usage", 200),
        ("checkpointId", 200),
    ] {
        if let Some(value) = body.get(field) {
            let text = value
                .as_str()
                .ok_or_else(|| invalid("任务文本字段格式无效"))?;
            task[field] = json!(text.trim().chars().take(max).collect::<String>());
        } else if task.get(field).is_none() {
            task[field] = json!("");
        }
    }
    for key in ["status", "priority", "workspaceReleased"] {
        if let Some(v) = body.get(key) {
            task[key] = v.clone();
        }
    }
    if string(&task, "title").is_empty() {
        return Err(invalid("任务标题不能为空"));
    }
    if !["todo", "in_progress", "blocked", "done"].contains(&task["status"].as_str().unwrap_or(""))
    {
        return Err(invalid("任务状态无效"));
    }
    if !["low", "normal", "high", "urgent"].contains(&task["priority"].as_str().unwrap_or("")) {
        return Err(invalid("任务优先级无效"));
    }
    if !task["workspaceReleased"].is_boolean() {
        return Err(invalid("workspaceReleased 必须是布尔值"));
    }
    if let Some(deps) = body.get("dependencies") {
        let deps = deps.as_array().ok_or_else(|| invalid("任务依赖格式无效"))?;
        if deps.len() > 100 {
            return Err(invalid("依赖数量过多"));
        }
        let mut unique = Vec::new();
        for dep in deps {
            if !dep.is_string() {
                return Err(invalid("任务依赖 ID 无效"));
            }
            if !unique.contains(dep) {
                unique.push(dep.clone());
            }
        }
        task["dependencies"] = json!(unique);
    }
    if task["dependencies"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|d| *d == task["id"])
    {
        return Err(invalid("任务不能依赖自身"));
    }
    if let Some(old) = old {
        if !string(old, "worktreePath").is_empty()
            && (task["projectPath"] != old["projectPath"] || task["branch"] != old["branch"])
        {
            return Err(conflict("请先解除独立工作区关联，再修改工程或分支"));
        }
        if task["checkpointId"] != old["checkpointId"] {
            task["checkpointPath"] = if string(old, "worktreePath").is_empty() {
                old["projectPath"].clone()
            } else {
                old["worktreePath"].clone()
            };
        }
    }
    if task["status"] == "in_progress" {
        if task["dependencies"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|d| !tasks.iter().any(|t| t["id"] == *d && t["status"] == "done"))
        {
            return Err(conflict("前置任务尚未完成，无法开始"));
        }
        if string(&task, "startedAt").is_empty() {
            task["startedAt"] = json!(now);
        }
        if old.is_none_or(|o| o["status"] != "in_progress") {
            task["workspaceReleased"] = json!(false);
        }
    }
    if old.is_none_or(|o| o["status"] != task["status"]) {
        if task["status"] == "done" {
            task["finishedAt"] = if body["restoreFinishedAt"] == true
                && !string(&task, "previousFinishedAt").is_empty()
            {
                task["previousFinishedAt"].clone()
            } else {
                json!(now)
            };
            task.as_object_mut().unwrap().remove("previousFinishedAt");
        } else {
            if old.is_some_and(|o| o["status"] == "done") {
                task["previousFinishedAt"] = task["finishedAt"].clone();
            }
            task["finishedAt"] = json!("");
        }
        let label = old.map_or_else(
            || "创建任务".into(),
            |o| {
                format!(
                    "状态：{} → {}",
                    string(o, "status"),
                    string(&task, "status")
                )
            },
        );
        activity(&mut task, &label, now);
    }
    if let Ok(started) = chrono::DateTime::parse_from_rfc3339(&string(&task, "startedAt")) {
        let end = chrono::DateTime::parse_from_rfc3339(&string(&task, "finishedAt"))
            .or_else(|_| chrono::DateTime::parse_from_rfc3339(now))
            .unwrap();
        task["elapsedMs"] = json!(
            (end - started)
                .num_milliseconds()
                .clamp(0, 30 * 24 * 3600 * 1000)
        );
    }
    task["updatedAt"] = json!(now);
    Ok(task)
}
fn required(value: &Value, key: &str, max: usize) -> StoreResult<String> {
    let value = value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= max)
        .ok_or_else(|| invalid("审阅字段缺失或过长"))?;
    Ok(value.trim().into())
}
fn review(tasks: &mut Vec<Value>, index: usize, command: &Value, now: &str) -> StoreResult<()> {
    if !tasks[index]["reviews"].is_array() {
        tasks[index]["reviews"] = json!([]);
    }
    match command["action"].as_str().unwrap_or("") {
        "record" => {
            let reviewer = required(command, "reviewer", 200)?;
            let summary = required(command, "summary", 4000)?;
            let findings = command["findings"]
                .as_array()
                .filter(|a| a.len() <= 50)
                .ok_or_else(|| invalid("每次审阅最多记录 50 个问题"))?;
            let reviews = tasks[index]["reviews"].as_array().unwrap();
            if reviews.len() >= 100 {
                return Err(StoreError::new("TASK_LIMIT", 413, "审阅次数已达上限"));
            }
            if command
                .get("recheckDecisions")
                .is_some_and(|v| !v.is_array())
            {
                return Err(invalid("复审决定格式无效"));
            }
            let mut reviews = reviews.clone();
            let round = reviews.len() + 1;
            let mut seen = HashSet::new();
            for decision in command["recheckDecisions"].as_array().into_iter().flatten() {
                let fid = required(decision, "findingId", 120)?;
                if !seen.insert(fid.clone()) {
                    return Err(invalid("重复复审决定"));
                }
                let finding = reviews
                    .iter_mut()
                    .flat_map(|r| r["findings"].as_array_mut().unwrap())
                    .find(|f| f["id"] == fid && string(f, "resolvedAt").is_empty())
                    .ok_or_else(|| invalid("复审问题不存在"))?;
                let fix = tasks
                    .iter()
                    .position(|t| t["id"] == finding["fixTaskId"] && t["status"] == "done")
                    .ok_or_else(|| conflict("只有已完成的修复任务才能提交复审决定"))?;
                let verdict = decision["verdict"].as_str().unwrap_or("");
                if !["approved", "returned"].contains(&verdict) {
                    return Err(invalid("复审决定格式无效"));
                }
                let feedback = decision
                    .get("summary")
                    .and_then(Value::as_str)
                    .unwrap_or(&summary);
                if !finding["checks"].is_array() {
                    finding["checks"] = json!([]);
                }
                finding["checks"].as_array_mut().unwrap().push(json!({"round":round,"at":now,"reviewer":reviewer,"summary":feedback,"verdict":verdict,"fixTaskId":tasks[fix]["id"]}));
                if verdict == "approved" {
                    finding["resolvedAt"] = json!(now);
                } else {
                    tasks[fix]["status"] = json!("todo");
                    tasks[fix]["startedAt"] = json!("");
                    tasks[fix]["finishedAt"] = json!("");
                    tasks[fix]["elapsedMs"] = json!(0);
                    tasks[fix]["reviewFeedback"] = json!(feedback);
                    tasks[fix].as_object_mut().unwrap().remove("dispatch");
                    activity(&mut tasks[fix], "复审退回", now);
                }
            }
            let pending = reviews
                .iter()
                .flat_map(|r| r["findings"].as_array().into_iter().flatten())
                .any(|f| string(f, "resolvedAt").is_empty());
            let verdict = if pending || !findings.is_empty() {
                "changes_requested"
            } else {
                "approved"
            };
            if command["verdict"] != verdict {
                return Err(invalid("请先完成既有问题复审，或核对本轮审阅结论"));
            }
            let mut seen = HashSet::new();
            let mut normalized = Vec::new();
            for finding in findings {
                let text = required(finding, "text", 1000)?;
                if !seen.insert(text.clone())
                    || !["P0", "P1", "P2", "P3"]
                        .contains(&finding["severity"].as_str().unwrap_or(""))
                {
                    return Err(invalid("问题级别须为 P0–P3 且不能重复"));
                }
                normalized.push(json!({"id":id(),"severity":finding["severity"],"text":text,"fixTaskId":"","resolvedAt":"","checks":[]}));
            }
            reviews.push(json!({"id":id(),"round":round,"parentReviewId":reviews.last().map(|r|string(r,"id")).unwrap_or_default(),"at":now,"reviewer":reviewer,"summary":summary,"verdict":verdict,"findings":normalized}));
            tasks[index]["reviews"] = json!(reviews);
            activity(&mut tasks[index], "记录审阅", now);
        }
        "createFix" => {
            if tasks[index]["status"] != "done" {
                return Err(StoreError::new("SOURCE_NOT_DONE", 409, "来源任务尚未完成"));
            }
            let rid = required(command, "reviewId", 120)?;
            let fid = required(command, "findingId", 120)?;
            let reviews = tasks[index]["reviews"].as_array().unwrap();
            let ri = reviews
                .iter()
                .position(|r| r["id"] == rid)
                .ok_or_else(|| StoreError::new("NOT_FOUND", 404, "审阅不存在"))?;
            let fi = reviews[ri]["findings"]
                .as_array()
                .unwrap()
                .iter()
                .position(|f| f["id"] == fid)
                .ok_or_else(|| StoreError::new("NOT_FOUND", 404, "审阅问题不存在"))?;
            let finding = &reviews[ri]["findings"][fi];
            if !string(finding, "fixTaskId").is_empty() || !string(finding, "resolvedAt").is_empty()
            {
                return Err(conflict("该问题已有修复任务或已复审通过"));
            }
            if tasks.len() >= 5000 {
                return Err(StoreError::new("TASK_LIMIT", 413, "任务数量已达上限"));
            }
            let priority = match finding["severity"].as_str() {
                Some("P0") => "urgent",
                Some("P1") => "high",
                Some("P3") => "low",
                _ => "normal",
            };
            let input = json!({"title":format!("修复 [{}] {}",string(finding,"severity"),string(finding,"text")),"description":format!("来源任务：{}\n问题：{}",string(&tasks[index],"title"),string(finding,"text")),"priority":priority,"projectPath":if string(&tasks[index],"worktreePath").is_empty(){tasks[index]["projectPath"].clone()}else{tasks[index]["worktreePath"].clone()},"branch":tasks[index]["branch"],"dependencies":[tasks[index]["id"]]});
            let mut fix = normalize(&input, None, tasks, now)?;
            fix["reviewSource"] =
                json!({"taskId":tasks[index]["id"],"reviewId":rid,"findingId":fid});
            tasks[index]["reviews"][ri]["findings"][fi]["fixTaskId"] = fix["id"].clone();
            tasks.push(fix);
            activity(&mut tasks[index], "已创建修复任务", now);
        }
        _ => return Err(invalid("未知的审阅操作")),
    }
    Ok(())
}
fn bind_pane(
    task: &mut Value,
    old: Option<&Value>,
    body: &Value,
    panes: &agentsplit_terminal::PaneManager,
) -> StoreResult<()> {
    let pane_id = string(task, "paneId");
    if pane_id.is_empty() {
        task["paneCreatedAt"] = json!("");
        return Ok(());
    }
    let Some(pane) = panes.get(&pane_id).ok() else {
        return Err(conflict(
            "所选窗格已变化或不属于该工作区，请重新选择或取消关联。",
        ));
    };
    let expected = match body.get("paneCreatedAt") {
        Some(Value::String(value)) => value.clone(),
        _ => old
            .filter(|previous| string(previous, "paneId") == pane_id)
            .map(|previous| string(previous, "paneCreatedAt"))
            .unwrap_or_default(),
    };
    if !expected.is_empty()
        && task_execution::js_string(pane.get("createdAt")).as_deref() != Some(expected.as_str())
    {
        return Err(conflict(
            "所选窗格已变化或不属于该工作区，请重新选择或取消关联。",
        ));
    }
    let worktree = string(task, "worktreePath");
    let project = if worktree.is_empty() {
        string(task, "projectPath")
    } else {
        worktree
    };
    if !task_execution::pane_belongs_to_project(&pane, &project) {
        return Err(conflict(
            "所选窗格已变化或不属于该工作区，请重新选择或取消关联。",
        ));
    }
    task["paneCreatedAt"] = json!(
        task_execution::js_string(pane.get("createdAt")).unwrap_or_else(|| "undefined".into())
    );
    Ok(())
}
fn workbench_unavailable() -> StoreError {
    StoreError::new(
        "WORKBENCH_UNAVAILABLE",
        503,
        "工作台数据无法读取，请稍后重试",
    )
}
fn workbench_focus_ids(home: &Path) -> StoreResult<Vec<String>> {
    let file = home.join("workbench.json");
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(workbench_unavailable()),
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let data: Value = serde_json::from_str(text).map_err(|_| workbench_unavailable())?;
    let Some(object) = data.as_object() else {
        return Err(workbench_unavailable());
    };
    let today = chrono::Local::now().format("%a %b %d %Y").to_string();
    if object.get("day").and_then(Value::as_str) != Some(today.as_str()) {
        return Ok(Vec::new());
    }
    match object.get("focus") {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => Ok(items
            .iter()
            .filter_map(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .collect()),
        Some(_) => Err(workbench_unavailable()),
    }
}
fn check_focus_capacity(home: &Path, before: &[Value], after: &[Value]) -> StoreResult<()> {
    let reopened: Vec<&str> = before
        .iter()
        .filter_map(|previous| {
            if previous["status"] != "done" {
                return None;
            }
            let id = previous["id"].as_str()?;
            let current = after.iter().find(|task| task["id"] == id)?;
            (current["status"] != "done").then_some(id)
        })
        .collect();
    if reopened.is_empty() {
        return Ok(());
    }
    let focus = workbench_focus_ids(home)?;
    if !reopened
        .iter()
        .any(|task_id| focus.iter().any(|id| id == task_id))
    {
        return Ok(());
    }
    let unfinished = focus
        .iter()
        .filter(|id| {
            after
                .iter()
                .find(|task| task["id"] == id.as_str())
                .is_some_and(|task| task["status"] != "done")
        })
        .count();
    if unfinished > 3 {
        return Err(StoreError::new(
            "WORKBENCH_FOCUS_LIMIT",
            409,
            "今日重点已有 3 项未完成任务，请先完成或移除一项后再打开该任务",
        ));
    }
    Ok(())
}
const STARTER_TEMPLATES: &str = r#"[
  {
    "id": "parallel", "name": "前后端并行交付", "builtin": true,
    "steps": [
      { "title": "约定接口与验收范围", "priority": "high", "description": "列明请求、响应、错误分支和边界条件。", "acceptance": "前后端可依据同一份示例独立开发。", "dependencies": [] },
      { "title": "实现服务端", "priority": "normal", "description": "按接口约定实现数据处理与校验。", "acceptance": "正常和异常请求均有验证结果。", "dependencies": [0] },
      { "title": "实现客户端", "priority": "normal", "description": "按接口约定完成界面和交互。", "acceptance": "加载、空结果和失败状态可操作。", "dependencies": [0] },
      { "title": "联调与交叉审阅", "priority": "high", "description": "核对两端契约和集成结果，记录遗留问题。", "acceptance": "关键路径实测通过，审阅问题均已处理。", "dependencies": [1, 2] }
    ]
  },
  {
    "id": "repair", "name": "缺陷修复与复核", "builtin": true,
    "steps": [
      { "title": "定位根因", "priority": "high", "description": "整理触发条件、受影响范围和预期行为。", "acceptance": "有可重复的复现步骤和根因证据。", "dependencies": [] },
      { "title": "实施修复", "priority": "high", "description": "修复根因并覆盖相邻场景。", "acceptance": "复现步骤和相关回归检查通过。", "dependencies": [0] },
      { "title": "独立复核", "priority": "normal", "description": "由另一位 Agent 核对变更及验证证据。", "acceptance": "记录复核结论和待解决的问题。", "dependencies": [1] }
    ]
  }
]"#;

fn starter_templates() -> Value {
    serde_json::from_str(STARTER_TEMPLATES).unwrap()
}

fn is_absolute_path(value: &str) -> bool {
    if cfg!(windows) {
        let bytes = value.as_bytes();
        value.starts_with('/')
            || value.starts_with('\\')
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && (bytes[2] == b'/' || bytes[2] == b'\\'))
    } else {
        value.starts_with('/')
    }
}

fn workspace_key(project: &str) -> String {
    let text = project.trim();
    if text.is_empty() {
        return String::new();
    }
    if cfg!(windows) {
        let text = text.replace('/', "\\");
        let normalized = normalize_lexical(&text, '\\');
        normalized.to_lowercase()
    } else {
        normalize_lexical(text, '/')
    }
}

fn normalize_lexical(text: &str, separator: char) -> String {
    let (prefix, rooted, rest) = if cfg!(windows) {
        let bytes = text.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            (
                text[..2].to_string(),
                text[2..].starts_with(separator),
                &text[2..],
            )
        } else if text.starts_with(separator) {
            (String::new(), true, text)
        } else {
            (String::new(), false, text)
        }
    } else if text.starts_with(separator) {
        (String::new(), true, text)
    } else {
        (String::new(), false, text)
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split(separator) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !rooted {
                    parts.push("..");
                }
            }
            value => parts.push(value),
        }
    }
    let mut result = prefix;
    if rooted {
        result.push(separator);
    }
    result.push_str(&parts.join(&separator.to_string()));
    if result.is_empty() {
        separator.to_string()
    } else {
        result
    }
}

fn template_project(board: &Value, key: &str) -> Vec<Value> {
    let mut templates = starter_templates().as_array().cloned().unwrap_or_default();
    for item in board["templates"].as_array().into_iter().flatten() {
        if item["projectKey"].as_str() == Some(key) {
            templates.push(item.clone());
        }
    }
    templates
}

fn project_templates(board: &Value, key: &str) -> Value {
    json!({
        "revision": board["revision"],
        "templates": template_project(board, key),
    })
}

fn template_steps(raw: &Value) -> StoreResult<Vec<Value>> {
    let steps = raw
        .as_array()
        .filter(|steps| !steps.is_empty() && steps.len() <= 20)
        .ok_or_else(|| invalid("模板需要 1–20 项任务"))?;
    let count = steps.len();
    let mut result = Vec::with_capacity(count);
    for (index, step) in steps.iter().enumerate() {
        let priority = step
            .get("priority")
            .and_then(Value::as_str)
            .unwrap_or("normal");
        if !["low", "normal", "high", "urgent"].contains(&priority) {
            return Err(invalid("任务优先级无效"));
        }
        let dependencies = match step.get("dependencies") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => items.clone(),
            _ => return Err(invalid(&format!("第 {} 项任务的依赖无效", index + 1))),
        };
        if dependencies.len() >= count {
            return Err(invalid(&format!("第 {} 项任务的依赖无效", index + 1)));
        }
        let mut seen = HashSet::new();
        for dependency in &dependencies {
            let value = dependency
                .as_i64()
                .ok_or_else(|| invalid(&format!("第 {} 项任务的依赖无效", index + 1)))?;
            if value < 0 || value >= count as i64 || value == index as i64 || !seen.insert(value) {
                return Err(invalid(&format!("第 {} 项任务的依赖无效", index + 1)));
            }
        }
        let mut fields = serde_json::Map::new();
        for (key, limit) in [
            ("title", 200usize),
            ("agentId", 200),
            ("description", 4000),
            ("acceptance", 2000),
        ] {
            let value = match step.get(key) {
                None | Some(Value::Null) => "",
                Some(Value::String(value)) => value.as_str(),
                _ => {
                    return Err(invalid(&format!("第 {} 项任务的字段无效或过长", index + 1)));
                }
            };
            if value.chars().count() > limit {
                return Err(invalid(&format!("第 {} 项任务的字段无效或过长", index + 1)));
            }
            fields.insert(key.into(), json!(value.trim()));
        }
        if fields["title"].as_str().unwrap_or("").is_empty() {
            return Err(invalid(&format!("请填写第 {} 项任务的标题", index + 1)));
        }
        fields.insert("priority".into(), json!(priority));
        fields.insert("dependencies".into(), json!(dependencies));
        result.push(Value::Object(fields));
    }
    fn visit(
        index: usize,
        steps: &[Value],
        visiting: &mut HashSet<usize>,
        visited: &mut HashSet<usize>,
    ) -> StoreResult<()> {
        if visited.contains(&index) {
            return Ok(());
        }
        if !visiting.insert(index) {
            return Err(invalid("任务依赖不能形成循环"));
        }
        for dependency in steps[index]["dependencies"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_u64)
            .map(|value| value as usize)
        {
            visit(dependency, steps, visiting, visited)?;
        }
        visiting.remove(&index);
        visited.insert(index);
        Ok(())
    }
    let (mut visiting, mut visited) = (HashSet::new(), HashSet::new());
    for index in 0..result.len() {
        visit(index, &result, &mut visiting, &mut visited)?;
    }
    Ok(result)
}

fn change_templates(
    board: &mut Value,
    project: &str,
    body: &Value,
    now: &str,
) -> StoreResult<Value> {
    let key = workspace_key(project);
    let templates = template_project(board, &key);
    let action = body["action"].as_str().unwrap_or("");
    if !["create", "update", "delete", "apply"].contains(&action) {
        return Err(invalid("模板操作无效"));
    }
    let requested_id = body["id"].as_str().unwrap_or("");
    let current = templates
        .iter()
        .find(|item| item["id"].as_str() == Some(requested_id))
        .cloned();
    if action != "create" && current.is_none() {
        return Err(StoreError::new("NOT_FOUND", 404, "本工程中没有此模板"));
    }
    let current = current.unwrap_or(Value::Null);
    if action == "apply" {
        let goal = match body.get("goal") {
            None | Some(Value::Null) => "",
            Some(Value::String(value)) => value.as_str(),
            _ => return Err(invalid("本次目标最多 80 个字符")),
        };
        if goal.chars().count() > 80 {
            return Err(invalid("本次目标最多 80 个字符"));
        }
        let prefix = if goal.trim().is_empty() {
            String::new()
        } else {
            format!("{} · ", goal.trim())
        };
        let steps = template_steps(&current["steps"])?;
        let tasks = board["tasks"].as_array_mut().unwrap();
        if tasks.len() + steps.len() > 5000 {
            return Err(StoreError::new(
                "TASK_LIMIT",
                413,
                "任务数量已达上限，未创建任务",
            ));
        }
        let mut created = Vec::with_capacity(steps.len());
        for step in &steps {
            let title: String = format!("{}{}", prefix, step["title"].as_str().unwrap_or(""));
            let mut task = normalize(
                &json!({
                    "title": title,
                    "description": step["description"],
                    "acceptance": step["acceptance"],
                    "agentId": step["agentId"],
                    "priority": step["priority"],
                    "projectPath": project,
                    "dependencies": [],
                }),
                None,
                tasks,
                now,
            )?;
            activity(&mut task, "创建任务", now);
            created.push(task);
        }
        let ids: Vec<String> = created.iter().map(|task| string(task, "id")).collect();
        for (index, task) in created.iter_mut().enumerate() {
            let dependencies: Vec<String> = steps[index]["dependencies"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_u64)
                .filter_map(|value| ids.get(value as usize).cloned())
                .collect();
            task["dependencies"] = json!(dependencies);
        }
        tasks.extend(created);
        return Ok(json!({"createdIds": ids}));
    }
    if action != "create" && current["builtin"] == true {
        return Err(StoreError::new(
            "FORBIDDEN",
            403,
            "内置模板只能复制，不能修改或删除",
        ));
    }
    if action == "delete" {
        let templates = board["templates"].as_array_mut().unwrap();
        let before = templates.len();
        templates.retain(|item| {
            !(item["id"].as_str() == Some(requested_id)
                && item["projectKey"].as_str() == Some(key.as_str()))
        });
        if templates.len() == before {
            return Err(StoreError::new("NOT_FOUND", 404, "本工程中没有此模板"));
        }
        return Ok(json!({}));
    }
    let name = match body.get("name") {
        Some(Value::String(value)) => value.as_str(),
        _ => return Err(invalid("请填写 1–80 个字符的模板名称")),
    };
    if name.trim().is_empty() || name.chars().count() > 80 {
        return Err(invalid("请填写 1–80 个字符的模板名称"));
    }
    let trimmed = name.trim();
    let duplicate = templates.iter().any(|item| {
        item["name"].as_str() == Some(trimmed)
            && (action == "create" || item["id"].as_str() != Some(requested_id))
    });
    if duplicate {
        return Err(StoreError::new(
            "TEMPLATE_NAME_CONFLICT",
            409,
            "本工程已有同名模板",
        ));
    }
    let steps = template_steps(&body["steps"])?;
    if action == "update" {
        let entry = board["templates"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|item| {
                item["id"].as_str() == Some(requested_id)
                    && item["projectKey"].as_str() == Some(key.as_str())
            })
            .ok_or_else(|| StoreError::new("NOT_FOUND", 404, "本工程中没有此模板"))?;
        entry["name"] = json!(trimmed);
        entry["steps"] = json!(steps);
        return Ok(json!({"id": requested_id}));
    }
    let custom = board["templates"].as_array().unwrap();
    let project_count = custom
        .iter()
        .filter(|item| item["projectKey"].as_str() == Some(key.as_str()))
        .count();
    if project_count >= 30 || custom.len() >= 150 {
        return Err(StoreError::new(
            "TEMPLATE_LIMIT",
            413,
            "已达模板上限（每工程 30 个，本机共 150 个）",
        ));
    }
    let template_id = id();
    board["templates"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id": template_id, "projectKey": key, "name": trimmed, "steps": steps}));
    Ok(json!({"id": template_id}))
}

async fn templates(
    state: &AppState,
    method: &Method,
    query: &Query,
    body: &Value,
) -> ApiResult<Output> {
    let project = query.get("path").map(|value| value.trim()).unwrap_or("");
    if project.is_empty()
        || !is_absolute_path(project)
        || project.chars().count() > 2048
        || project.contains('\0')
    {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "请选择有效工程目录",
        ));
    }
    if method == Method::GET {
        let board = state.read_store("task-board.json", defaults()).await?;
        validate_board(&board)?;
        return Ok(ok(project_templates(&board, &workspace_key(project))));
    }
    if method != Method::POST {
        return Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "不支持的模板请求方法",
        ));
    }
    if !body.is_object() {
        return Err(ApiError::new(400, "INVALID_ARGUMENTS", "任务格式无效"));
    }
    let raw_revision = match body.get("revision") {
        Some(value) if !value.is_null() => Some(value.clone()),
        _ => query.get("revision").map(|value| {
            if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
                value
                    .parse::<u64>()
                    .map(Value::from)
                    .unwrap_or_else(|_| Value::String(value.clone()))
            } else {
                Value::String(value.clone())
            }
        }),
    };
    let Some(raw_revision) = raw_revision else {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "缺少任务版本号 revision",
        ));
    };
    let response = Arc::new(Mutex::new(None));
    let captured = response.clone();
    let project_owned = project.to_string();
    let body_owned = body.clone();
    let board = state
        .update_store("task-board.json", defaults(), move |mut board| {
            validate_board(&board)?;
            let revision = board["revision"].as_u64().unwrap_or(0);
            if raw_revision.as_u64() != Some(revision) {
                return Err(StoreError::new(
                    "TASK_REVISION",
                    409,
                    "任务列表已被其他窗口修改，请刷新后重试",
                ));
            }
            let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let result = change_templates(&mut board, &project_owned, &body_owned, &now)?;
            board["revision"] = json!(revision + 1);
            let payload = if body_owned["action"] == "apply" {
                json!({"revision": board["revision"], "createdIds": result["createdIds"]})
            } else {
                let mut output = project_templates(&board, &workspace_key(&project_owned));
                if let (Some(target), Some(extra)) = (output.as_object_mut(), result.as_object()) {
                    for (key, value) in extra {
                        target.insert(key.clone(), value.clone());
                    }
                }
                output
            };
            *captured.lock().unwrap() = Some(payload);
            Ok(board)
        })
        .await?;
    let _ = board;
    let payload = response
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| ApiError::new(500, "TASK_STORE_ERROR", "模板保存失败"))?;
    Ok(ok(payload))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Output> {
    let raw_suffix = path
        .strip_prefix("/api/tasks")
        .unwrap_or("")
        .trim_start_matches('/');
    let _task_guard = if *method != Method::GET {
        Some(TASK_MUTATIONS.lock().await)
    } else {
        None
    };
    if raw_suffix == "templates" {
        return templates(state, method, query, body).await;
    }
    if raw_suffix == "monitor" {
        if method != Method::GET {
            return Err(ApiError::new(
                405,
                "METHOD_NOT_ALLOWED",
                "执行监控只支持 GET",
            ));
        }
        let board = state.read_store("task-board.json", defaults()).await?;
        validate_board(&board)?;
        return Ok(ok(task_execution::monitor_snapshot(
            &board,
            query,
            &state.panes,
        )));
    }
    if raw_suffix == "dispatch" {
        if *method != Method::POST {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "调度仅支持 POST"));
        }
        return crate::task_dispatch_route::handle(state, body)
            .await
            .map(ok);
    }
    let worktree_route = raw_suffix.ends_with("/worktree")
        && raw_suffix.matches('/').count() == 1
        && !raw_suffix.starts_with('/');
    let suffix = if worktree_route {
        raw_suffix.strip_suffix("/worktree").unwrap_or("")
    } else {
        raw_suffix
    };
    if worktree_route && method != Method::POST {
        return Err(ApiError::new(404, "NOT_FOUND", "任务接口不存在"));
    }
    if !worktree_route && suffix.contains('/') {
        return Err(ApiError::new(
            501,
            "TASK_CAPABILITY_PENDING",
            "此任务能力尚未迁移",
        ));
    }
    if method == Method::GET {
        let board = state.read_store("task-board.json", defaults()).await?;
        validate_board(&board)?;
        return Ok(ok(
            json!({"revision":board["revision"],"tasks":board["tasks"]}),
        ));
    }
    if ![Method::POST, Method::PATCH, Method::PUT, Method::DELETE].contains(method) {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的方法"));
    }
    if (suffix.is_empty() && method != Method::POST)
        || (!suffix.is_empty() && method == Method::POST && !worktree_route)
    {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的方法"));
    }
    let mut body = body.clone();
    if body.get("revision").is_none()
        && let Some(revision) = query.get("revision")
    {
        body["revision"] = revision
            .parse::<u64>()
            .map(Value::from)
            .unwrap_or(Value::Null);
    }
    let create = suffix.is_empty();
    let allocation_value = if *method == Method::DELETE {
        None
    } else if worktree_route {
        Some(body.clone())
    } else {
        body.get("allocateWorktree")
            .filter(|value| task_execution::js_truthy(value))
            .cloned()
    };
    if let Some(value) = &allocation_value
        && !value.is_object()
    {
        return Err(ApiError::invalid("工作区参数格式无效"));
    }
    if allocation_value.is_some() && body.get("reviewAction").is_some() {
        return Err(ApiError::invalid("审阅请求格式无效"));
    }
    let mut allocated_worktree: Option<Value> = None;
    let mut created_worktree_path: Option<String> = None;
    if let Some(allocation) = allocation_value.as_ref() {
        if body.get("revision").is_none() || body["revision"].is_null() {
            return Err(ApiError::invalid("缺少任务版本号 revision"));
        }
        let board = state.read_store("task-board.json", defaults()).await?;
        validate_board(&board)?;
        let revision = board["revision"].as_u64().unwrap_or(0);
        if body["revision"].as_u64() != Some(revision) {
            return Err(ApiError::new(
                409,
                "TASK_REVISION",
                "任务列表已被其他窗口修改，请刷新后重试",
            ));
        }
        let tasks = board["tasks"].as_array().cloned().unwrap_or_default();
        let old = if create {
            None
        } else {
            tasks.iter().find(|task| task["id"] == suffix).cloned()
        };
        if !create && old.is_none() {
            return Err(ApiError::new(404, "NOT_FOUND", "任务不存在"));
        }
        if create && tasks.len() >= 5000 {
            return Err(ApiError::new(413, "TASK_LIMIT", "任务数量已达上限"));
        }
        if body.get("detachWorktree") == Some(&json!(true))
            && old
                .as_ref()
                .is_some_and(|previous| !string(previous, "worktreePath").is_empty())
        {
            return Err(ApiError::invalid("不能同时分配和解除工作区"));
        }
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let preflight_body = if worktree_route {
            json!({})
        } else {
            body.clone()
        };
        let mut prospective = normalize(&preflight_body, old.as_ref(), &tasks, &now)?;
        let pane_requested = preflight_body.get("paneId").is_some()
            || preflight_body.get("paneCreatedAt").is_some()
            || old.as_ref().is_some_and(|previous| {
                !string(previous, "paneId").is_empty()
                    && prospective["projectPath"] != previous["projectPath"]
            });
        if pane_requested {
            bind_pane(
                &mut prospective,
                old.as_ref(),
                &preflight_body,
                &state.panes,
            )?;
        }
        let mut prospective_tasks = tasks.clone();
        if let Some(index) = prospective_tasks
            .iter()
            .position(|task| task["id"] == prospective["id"])
        {
            prospective_tasks[index] = prospective.clone();
        } else if create {
            prospective_tasks.push(prospective.clone());
        }
        dag(&prospective_tasks)?;
        check_focus_capacity(&state.config.home, &tasks, &prospective_tasks)?;
        let status = string(&prospective, "status");
        if status != "todo" && status != "in_progress" {
            return Err(ApiError::invalid("请先将任务设为待办或进行中再分配工作区"));
        }
        let project_raw = string(&prospective, "projectPath");
        if project_raw.is_empty() || !std::path::Path::new(&project_raw).is_absolute() {
            return Err(ApiError::invalid("任务必须关联有效工程路径"));
        }
        let task_branch = string(&prospective, "branch");
        let requested_branch = allocation
            .get("branch")
            .filter(|value| task_execution::js_truthy(value))
            .and_then(|value| task_execution::js_string(Some(value)))
            .unwrap_or_else(|| task_branch.clone())
            .trim()
            .to_string();
        if requested_branch.is_empty() {
            return Err(ApiError::invalid("请输入分支名"));
        }
        let base = match allocation.get("base") {
            None | Some(Value::Null) => String::new(),
            Some(value) => task_execution::js_string(Some(value)).unwrap_or_default(),
        };
        let existing_worktree = string(&prospective, "worktreePath");
        let project_path = agentsplit_projects::resolve_directory(&project_raw, &state.config.cwd)?;
        if !existing_worktree.is_empty() {
            if requested_branch != task_branch {
                return Err(ApiError::new(
                    409,
                    "TASK_CONFLICT",
                    "关联工作区或分支已变化，请先检查并解除关联",
                ));
            }
            let listed = crate::git::worktrees_for(&project_path).await?;
            let linked = listed["worktrees"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|tree| {
                    tree["exists"] == json!(true)
                        && tree["isMain"] != json!(true)
                        && tree["prunable"] != json!(true)
                        && tree["branch"].as_str() == Some(task_branch.as_str())
                        && tree["path"]
                            .as_str()
                            .is_some_and(|path| task_execution::same_path(path, &existing_worktree))
                })
                .cloned();
            let Some(linked) = linked else {
                return Err(ApiError::new(
                    409,
                    "TASK_CONFLICT",
                    "关联工作区或分支已变化，请先检查并解除关联",
                ));
            };
            if worktree_route {
                let task_old = old.unwrap_or(Value::Null);
                return Ok(ok(json!({
                    "revision": revision,
                    "tasks": board["tasks"],
                    "task": task_old,
                    "worktree": linked,
                    "readyTasks": [],
                })));
            }
            allocated_worktree = Some(linked);
        } else {
            let created =
                crate::git::create_worktree(&project_path, &requested_branch, &base).await?;
            let created_path = string(&created, "projectPath");
            let target = created.get("worktree").cloned().unwrap_or(Value::Null);
            if target.is_null()
                || target["exists"] != json!(true)
                || target["isMain"] == json!(true)
                || target["branch"].as_str() != Some(requested_branch.as_str())
            {
                let shown = if created_path.is_empty() {
                    project_raw.as_str()
                } else {
                    created_path.as_str()
                };
                return Err(ApiError::invalid(format!(
                    "请检查 Git 工作区 {shown}，身份核对失败，未更改任务记录"
                )));
            }
            created_worktree_path = Some(created_path);
            allocated_worktree = Some(target);
        }
    }
    let task_body = if worktree_route {
        json!({})
    } else {
        body.clone()
    };
    let suffix = suffix.to_string();
    let response_id = suffix.clone();
    let method = method.clone();
    let create = suffix.is_empty();
    let changed_id = id();
    let marker = changed_id.clone();
    let ready = Arc::new(Mutex::new(Vec::new()));
    let receipt = ready.clone();
    let panes = state.panes.clone();
    let home = state.config.home.clone();
    let allocated_for_update = allocated_worktree.clone();
    let update=state.update_store("task-board.json",defaults(),move |mut board|{
        validate_board(&board)?;let revision=board["revision"].as_u64().unwrap_or(0);
        if (!create||body.get("revision").is_some())&&body["revision"].as_u64()!=Some(revision){return Err(StoreError::new("TASK_REVISION",409,"任务列表已被其他窗口修改，请刷新后重试"));}
        let tasks=board["tasks"].as_array_mut().unwrap();let index=tasks.iter().position(|t|t["id"]==suffix);
        let before=tasks.clone();
        if !create&&index.is_none(){return Err(StoreError::new("NOT_FOUND",404,"任务不存在"));}
        if tasks.len()>=5000&&create{return Err(StoreError::new("TASK_LIMIT",413,"任务数量已达上限"));}
        let now=chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true);
        if let Some(command)=body.get("reviewAction"){
            if method!=Method::PATCH||index.is_none(){return Err(invalid("审阅请求格式无效"));}review(tasks,index.unwrap(),command,&now)?;
        }else if method==Method::DELETE {
            let old=tasks[index.unwrap()].clone();
            if old["reviews"].as_array().into_iter().flatten().flat_map(|r|r["findings"].as_array().into_iter().flatten()).any(|f|!string(f,"fixTaskId").is_empty()){return Err(conflict("该任务仍关联修复任务"));}
            tasks.remove(index.unwrap());for task in tasks.iter_mut(){if let Some(deps)=task["dependencies"].as_array_mut(){let size=deps.len();deps.retain(|d|*d!=suffix);if deps.len()!=size{activity(task,"移除已删除的任务依赖",&now);}}}
        }else{
            let old=index.map(|i|tasks[i].clone());
            let mut task=normalize(&task_body,old.as_ref(),tasks,&now)?;
            let pane_requested=task_body.get("paneId").is_some()
                || task_body.get("paneCreatedAt").is_some()
                || old.as_ref().is_some_and(|previous|{
                    !string(previous,"paneId").is_empty()&&task["projectPath"]!=previous["projectPath"]
                });
            if pane_requested{
                bind_pane(&mut task,old.as_ref(),&task_body,&panes)?;
            }
            let pane_changed=old.as_ref().is_some_and(|previous|previous.get("paneId")!=task.get("paneId"));
            let drop_dispatch=task.get("dispatch").is_some_and(task_execution::js_truthy)
                &&old.as_ref().is_some_and(|previous|{
                    (string(&task,"status")=="todo"&&string(previous,"status")!="done")
                        ||task_body.get("detachWorktree")==Some(&json!(true))
                        ||["paneId","paneCreatedAt","agentId","sessionId","projectPath","branch"]
                            .iter()
                            .any(|key|task.get(*key)!=previous.get(*key))
                });
            if drop_dispatch{
                task.as_object_mut().unwrap().remove("dispatch");
            }
            if old.is_some()&&pane_changed{
                let message=if string(&task,"paneId").is_empty(){
                    "取消关联窗格".to_string()
                }else{
                    format!("关联窗格：{}",string(&task,"paneId"))
                };
                activity(&mut task,&message,&now);
            }
            if !worktree_route&&task_body.get("detachWorktree")==Some(&json!(true))
                &&let Some(previous)=old.as_ref()
                &&!string(previous,"worktreePath").is_empty()
            {
                let previous_path=string(previous,"worktreePath");
                task["worktreePath"]=json!("");
                task["paneId"]=json!("");
                task["paneCreatedAt"]=json!("");
                activity(&mut task,&format!("已解除工作区关联，保留目录：{previous_path}"),&now);
            }
            if create{task["id"]=json!(marker);tasks.push(task);}else{tasks[index.unwrap()]=task;}
        }
        dag(tasks)?;
        if let Some(old)=before.iter().find(|t|t["id"]==suffix) && old["reviewSource"].is_object(){
            let next=tasks.iter().find(|t|t["id"]==suffix).cloned();
            if next.as_ref().is_none_or(|t|t["status"]!=old["status"]){
                let link=&old["reviewSource"];
                if let Some(source)=tasks.iter_mut().find(|t|t["id"]==link["taskId"]){
                    if let Some(finding)=source["reviews"].as_array_mut().into_iter().flatten().filter(|r|r["id"]==link["reviewId"]).flat_map(|r|r["findings"].as_array_mut().unwrap()).find(|f|f["id"]==link["findingId"]){
                        if next.is_none(){finding["fixTaskId"]=json!("");}
                        if old["status"]=="done" || next.is_none(){finding["resolvedAt"]=json!("");}
                    }
                    activity(source,"修复任务状态更新，待复审",&now);
                }
            }
        }
        let after=tasks.clone();
        let is_ready=|t:&Value,all:&[Value]|t["status"]!="done"&&t["dependencies"].as_array().is_some_and(|d|!d.is_empty()&&d.iter().all(|id|all.iter().any(|t|t["id"]==*id&&t["status"]=="done")));
        let mut ready=Vec::new();
        for task in tasks.iter_mut(){
            if !is_ready(task,&after){if !string(task,"dependenciesReadyAt").is_empty(){task["dependenciesReadyAt"]=json!("");task["updatedAt"]=json!(now);}continue;}
            if before.iter().find(|t|t["id"]==task["id"]).is_some_and(|t|is_ready(t,&before)){continue;}
            task["dependenciesReadyAt"]=json!(now);activity(task,"所有前置任务均已完成，可以开始",&now);
            ready.push(json!({"id":task["id"],"title":task["title"],"projectPath":task["projectPath"],"dependenciesReadyAt":now}));
        }
        check_focus_capacity(&home,&before,tasks)?;
        if let Some(worktree)=allocated_for_update.as_ref(){
            let target_id=if create{marker.as_str()}else{suffix.as_str()};
            if let Some(entry)=tasks.iter_mut().find(|task|task["id"]==target_id)
                &&string(entry,"worktreePath").is_empty()
            {
                let branch=worktree["branch"].as_str().unwrap_or("").to_string();
                let path=worktree["path"].as_str().unwrap_or("").to_string();
                entry["branch"]=json!(branch);
                entry["worktreePath"]=json!(path);
                entry["paneId"]=json!("");
                entry["paneCreatedAt"]=json!("");
                if string(entry,"checkpointPath").is_empty(){
                    let project_path=entry["projectPath"].clone();
                    entry["checkpointPath"]=project_path;
                }
                activity(entry,&format!("已分配独立 Worktree：{branch} · {path}"),&now);
            }
        }
        *receipt.lock().unwrap()=ready;
        board["version"]=json!(2);board["revision"]=json!(revision+1);Ok(board)
    }).await;
    let board = match update {
        Ok(board) => board,
        Err(error) => {
            if let Some(path) = created_worktree_path.as_deref() {
                return Err(ApiError::new(
                    500,
                    "TASK_STORE_ERROR",
                    format!(
                        "工作区已创建在 {path}，但任务保存失败：{}",
                        error.body.error
                    ),
                ));
            }
            return Err(error);
        }
    };
    let task = board["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| {
            t["id"]
                == if create {
                    changed_id.as_str()
                } else {
                    response_id.as_str()
                }
        })
        .cloned();
    let mut response = json!({"revision":board["revision"],"tasks":board["tasks"],"task":task,"readyTasks":*ready.lock().unwrap()});
    if let Some(worktree) = allocated_worktree {
        response["worktree"] = worktree;
    }
    state
        .panes
        .publish_event(json!({"type":"tasks-changed","revision":board["revision"]}));
    Ok(if create {
        created(response)
    } else {
        ok(response)
    })
}
