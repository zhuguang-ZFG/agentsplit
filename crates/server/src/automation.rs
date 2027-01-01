//! Automation rules service, action execution and REST routes.
//!
//! Legacy reference: `src/automation.js`, `src/automation-reporting.js`,
//! `src/notification.js` and `src/features/schedules.js`.
use crate::{
    ApiError, ApiResult, AppState, audit, automation_store,
    automation_store::{
        ACTION_TYPES, AUTOMATION_CRON_MAX_DAYS, AUTOMATION_DEFAULT_DELIVERY_LIMIT,
        AUTOMATION_DEFAULT_RULE_LIMIT, AUTOMATION_DEFAULT_RUN_LIMIT, AutomationStore, event_key,
        event_matches_rule, next_cron_occurrence, normalize_event, normalize_rule_input,
        parse_cron, require_absolute_path,
    },
    github, process, project_budgets, remote_worker,
    routes::{Output, Query, created, ok},
    settings, task_dispatch_route, tasks, verify, webhook,
};
use axum::http::Method;
use chrono::{DateTime, SecondsFormat, TimeZone, Utc};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::task::JoinHandle;

pub(crate) type EventSink = Arc<dyn Fn(Value) + Send + Sync>;

pub(crate) fn event_sink(state: &AppState) -> EventSink {
    let state = state.clone();
    Arc::new(move |event| {
        let state = state.clone();
        tokio::spawn(async move {
            let _ = state.automation.ingest_event(&state, &event).await;
        });
    })
}

pub(crate) const AUTOMATION_DEFAULT_TICK_MS: u64 = 15_000;
const AUTOMATION_DEFAULT_TASK_POLL_MS: u64 = 2_000;
const AUTOMATION_DEFAULT_CLAIM_TIMEOUT_MS: i64 = 10 * 60 * 1000;
const AUTOMATION_DEFAULT_FILE_POLL_MS: u64 = 1_000;
const AUTOMATION_DEFAULT_PR_POLL_MS: u64 = 60_000;
const MAX_SCRIPT_OUTPUT_SECONDS: u64 = 600;

static CONTROL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\u{0000}-\u{0008}\u{000b}\u{000c}\u{000e}-\u{001f}\u{007f}]")
        .expect("control pattern")
});
static FORBIDDEN_SCRIPT_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?:^|[\s;&|])rm\s+(?:-[a-zA-Z]+\s+)*/(?:\s|$|[;&|])",
        r"\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*[fd])",
        r"\b(?:mkfs|diskpart|bcdedit|shutdown|reboot|poweroff|halt)\b",
        r"\bformat\s+[A-Za-z]:",
        r"\bdd\s+if=",
        r"curl\b[^|]*\|\s*(?:sh|bash|zsh|powershell|pwsh)",
        r":\(\)\s*\{",
        r"\b(?:del|erase)\s+/[a-z]*[fsq]",
        r"\brd\s+/[a-z]*s",
        r"\bRemove-Item\b[^\n]*-(?:Recurse|Force)",
    ]
    .into_iter()
    .map(|pattern| Regex::new(&format!("(?i){pattern}")).expect("script pattern"))
    .collect()
});

const IGNORED_SEGMENTS: [&str; 15] = [
    "node_modules",
    ".git",
    "dist",
    "release",
    "build",
    ".cache",
    ".next",
    "coverage",
    "target",
    "venv",
    ".venv",
    "__pycache__",
    ".workbuddy-ai",
    ".workbuddy",
    "tmp",
];

fn clip_chars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

fn error_with_details(
    status: u16,
    code: &str,
    message: impl Into<String>,
    details: Option<Value>,
) -> ApiError {
    let mut error = ApiError::new(status, code, message);
    error.body.details = details;
    error
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn iso_from_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_time_ms(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    match value {
        Value::String(text) => DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|value| value.timestamp_millis()),
        Value::Number(number) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .map(|value| value.trunc() as i64),
        _ => None,
    }
}

fn resolve_now(value: Option<&Value>) -> ApiResult<DateTime<Utc>> {
    match value {
        None | Some(Value::Null) => Ok(Utc::now()),
        Some(Value::String(text)) => {
            if text.trim().is_empty() {
                return Err(automation_store::automation_error(
                    400,
                    "now 不是有效时间",
                    "AUTOMATION_INVALID_TIME",
                ));
            }
            let parsed = DateTime::parse_from_rfc3339(text)
                .or_else(|_| DateTime::parse_from_rfc3339(&format!("{text}T00:00:00Z")))
                .map_err(|_| {
                    automation_store::automation_error(
                        400,
                        "now 不是有效时间",
                        "AUTOMATION_INVALID_TIME",
                    )
                })?;
            Ok(parsed.with_timezone(&Utc))
        }
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .and_then(|value| Utc.timestamp_millis_opt(value.trunc() as i64).single())
            .ok_or_else(|| {
                automation_store::automation_error(
                    400,
                    "now 不是有效时间",
                    "AUTOMATION_INVALID_TIME",
                )
            }),
        Some(_) => Err(automation_store::automation_error(
            400,
            "now 不是有效时间",
            "AUTOMATION_INVALID_TIME",
        )),
    }
}

pub(crate) fn normalize_notification_payload(payload: &Value) -> Value {
    let title_raw = payload
        .get("title")
        .filter(|value| crate::task_execution::js_truthy(value))
        .map(|value| crate::task_execution::js_string(Some(value)).unwrap_or_default())
        .unwrap_or_else(|| "AgentSplit".to_string());
    let body_raw = payload
        .get("body")
        .filter(|value| crate::task_execution::js_truthy(value))
        .map(|value| crate::task_execution::js_string(Some(value)).unwrap_or_default())
        .unwrap_or_default();
    let pane_id = payload
        .get("paneId")
        .and_then(Value::as_str)
        .filter(|value| {
            value.len() >= 2
                && value.len() <= 7
                && value.starts_with('p')
                && value[1..].bytes().all(|byte| byte.is_ascii_digit())
        })
        .unwrap_or("");
    json!({
        "title": clip_chars(&title_raw, 120),
        "body": clip_chars(&body_raw, 500),
        "paneId": pane_id,
        "silent": payload.get("silent") == Some(&Value::Bool(true)),
    })
}

pub(crate) fn summarize_result(result: &Value) -> Value {
    if result.is_null() {
        return Value::Null;
    }
    if !result.is_object() {
        let text = crate::task_execution::js_string(Some(result)).unwrap_or_default();
        return json!({"value": clip_chars(&text, 200)});
    }
    let mut summary = Map::new();
    for key in [
        "id",
        "taskId",
        "ok",
        "exitCode",
        "timedOut",
        "durationMs",
        "status",
        "sent",
        "deliveries",
        "warning",
    ] {
        let Some(value) = result.get(key) else {
            continue;
        };
        let clipped = match value {
            Value::String(text) => Value::String(clip_chars(text, 500)),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .take(10)
                    .map(|item| match item {
                        Value::String(text) => Value::String(clip_chars(text, 100)),
                        other => other.clone(),
                    })
                    .collect(),
            ),
            other => other.clone(),
        };
        summary.insert(key.to_string(), clipped);
    }
    if summary.is_empty() {
        json!({"ok": true})
    } else {
        Value::Object(summary)
    }
}

pub(crate) fn describe_event_sources(task_watch: bool, file_watch: bool, pr_watch: bool) -> Value {
    json!([
        {
            "type": "task.completed",
            "label": "任务完成",
            "automatic": task_watch,
            "mode": if task_watch { "watch" } else { "explicit" },
            "reason": if task_watch { "内置轮询 task-board.json，检测任务状态迁移到 done" } else { "未启用任务看板轮询；仅接受显式 ingestEvent" }
        },
        {
            "type": "project.file.changed",
            "label": "工程文件变更",
            "automatic": file_watch,
            "mode": if file_watch { "watch" } else { "explicit" },
            "reason": if file_watch { "内置文件监听规则引用的工程目录，忽略 node_modules/.git 等噪声目录" } else { "未启用文件监听；仅接受显式 ingestEvent" }
        },
        {
            "type": "pr.updated",
            "label": "PR 更新",
            "automatic": pr_watch,
            "mode": if pr_watch { "poll" } else { "explicit" },
            "reason": if pr_watch { "内置轮询注入的 listPullRequests 回调" } else { "未提供 listPullRequests 回调；仅接受显式 ingestEvent" }
        },
        {"type": "verify.failed", "label": "验证失败", "automatic": true, "mode": "hook", "reason": "验证接口与自主运行步骤失败时由宿主注入"},
        {"type": "remote.job.failed", "label": "远程作业失败", "automatic": true, "mode": "hook", "reason": "后台远程作业失败、超时或取消时由宿主注入"},
        {"type": "remote.node.unhealthy", "label": "远程节点不可用", "automatic": true, "mode": "hook", "reason": "健康探测失败时由宿主注入（5 分钟去重）"},
        {"type": "ci.failed", "label": "CI 失败", "automatic": false, "mode": "explicit", "reason": "由外部 webhook / 显式 ingestEvent 注入"}
    ])
}

#[derive(Clone)]
struct QueuedItem {
    rule_id: String,
    delivery_key: String,
    event: Value,
}

struct EngineState {
    running: bool,
    started_at: String,
    last_tick_at: String,
    active: HashSet<String>,
    queues: HashMap<String, VecDeque<QueuedItem>>,
    queued_keys: HashSet<String>,
    queue_epochs: HashMap<String, u64>,
    stop_epoch: u64,
}

#[derive(Clone)]
pub(crate) struct AutomationService {
    pub(crate) store: AutomationStore,
    config_dir: PathBuf,
    engine: Arc<Mutex<EngineState>>,
    background_started: Arc<AtomicBool>,
}

fn lock_engine(engine: &Mutex<EngineState>) -> std::sync::MutexGuard<'_, EngineState> {
    engine.lock().unwrap_or_else(|poison| poison.into_inner())
}

impl AutomationService {
    pub(crate) fn open(config_dir: &Path) -> ApiResult<Self> {
        let store = AutomationStore::open(
            config_dir,
            None,
            AUTOMATION_DEFAULT_RULE_LIMIT,
            AUTOMATION_DEFAULT_RUN_LIMIT,
            AUTOMATION_DEFAULT_DELIVERY_LIMIT,
        )?;
        Ok(Self {
            store,
            config_dir: config_dir.to_path_buf(),
            engine: Arc::new(Mutex::new(EngineState {
                running: true,
                started_at: iso_from_ms(now_ms()),
                last_tick_at: String::new(),
                active: HashSet::new(),
                queues: HashMap::new(),
                queued_keys: HashSet::new(),
                queue_epochs: HashMap::new(),
                stop_epoch: 0,
            })),
            background_started: Arc::new(AtomicBool::new(false)),
        })
    }

    fn file_path(&self) -> String {
        self.config_dir
            .join("automation.json")
            .to_string_lossy()
            .to_string()
    }

    fn is_running(&self) -> bool {
        lock_engine(&self.engine).running
    }

    fn has_rule(rule: &Value, event_type: &str) -> bool {
        rule.get("enabled") == Some(&json!(true))
            && rule.pointer("/trigger/type") == Some(&json!("event"))
            && rule.pointer("/trigger/event") == Some(&json!(event_type))
    }

    fn has_rule_in(rules: &[Value], event_type: &str) -> bool {
        rules.iter().any(|rule| Self::has_rule(rule, event_type))
    }

    fn event_sources_for(&self, rules: &[Value]) -> Value {
        let running = self.is_running();
        let task_watch = running && Self::has_rule_in(rules, "task.completed");
        let file_watch = running && Self::has_rule_in(rules, "project.file.changed");
        let pr_watch = running && Self::has_rule_in(rules, "pr.updated");
        describe_event_sources(task_watch, file_watch, pr_watch)
    }

    pub(crate) fn list_event_sources(&self) -> ApiResult<Value> {
        let rules = self.store.list_rules(None)?;
        Ok(self.event_sources_for(&rules))
    }

    pub(crate) fn status(&self) -> ApiResult<Value> {
        let data = self.store.read()?;
        let rules = data["rules"].as_array().cloned().unwrap_or_default();
        let schedule_rules: Vec<String> = rules
            .iter()
            .filter(|rule| {
                rule["enabled"] == json!(true)
                    && rule.pointer("/trigger/type") == Some(&json!("schedule"))
                    && rule
                        .get("nextRunAt")
                        .and_then(Value::as_str)
                        .is_some_and(|value| !value.is_empty())
            })
            .filter_map(|rule| rule["nextRunAt"].as_str().map(str::to_string))
            .collect();
        let next_run_at = schedule_rules
            .iter()
            .min()
            .cloned()
            .map(Value::String)
            .unwrap_or(Value::Null);
        let last_run_at = rules
            .iter()
            .filter_map(|rule| rule.get("lastRunAt").and_then(Value::as_str))
            .filter(|value| !value.is_empty())
            .max()
            .map(str::to_string)
            .map(Value::String)
            .unwrap_or(Value::Null);
        let engine = lock_engine(&self.engine);
        let mut active: Vec<String> = engine.active.iter().cloned().collect();
        active.sort();
        let pending_events: usize = engine.queues.values().map(VecDeque::len).sum();
        let file_roots = file_watch_roots(&rules);
        let task_watch = engine.running && Self::has_rule_in(&rules, "task.completed");
        let file_watch = engine.running && Self::has_rule_in(&rules, "project.file.changed");
        let pr_watch = engine.running && Self::has_rule_in(&rules, "pr.updated");
        Ok(json!({
            "running": engine.running,
            "startedAt": engine.started_at,
            "tickMs": AUTOMATION_DEFAULT_TICK_MS,
            "file": self.file_path(),
            "configDir": self.config_dir.to_string_lossy(),
            "rules": rules.len(),
            "enabled": rules.iter().filter(|rule| rule["enabled"] == json!(true)).count(),
            "activeRules": active,
            "nextRunAt": next_run_at,
            "lastRunAt": last_run_at,
            "lastTickAt": engine.last_tick_at,
            "pendingEvents": pending_events,
            "actionTypes": ACTION_TYPES,
            "eventSources": describe_event_sources(task_watch, file_watch, pr_watch),
            "watchers": {
                "scheduler": engine.running,
                "taskBoard": task_watch,
                "files": if file_watch { Value::Array(file_roots.into_iter().map(Value::String).collect()) } else { json!([]) },
                "pullRequests": pr_watch,
            }
        }))
    }

    fn cancel_queued_events(&self, rule_id: Option<&str>, reason: &str) {
        let removed: Vec<QueuedItem> = {
            let mut engine = lock_engine(&self.engine);
            let ids: Vec<String> = match rule_id {
                Some(id) => vec![id.to_string()],
                None => engine
                    .queues
                    .keys()
                    .chain(engine.active.iter())
                    .cloned()
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect(),
            };
            for id in &ids {
                let next = engine.queue_epochs.get(id).copied().unwrap_or(0) + 1;
                engine.queue_epochs.insert(id.clone(), next);
            }
            let mut items = Vec::new();
            match rule_id {
                Some(id) => {
                    if let Some(queue) = engine.queues.remove(id) {
                        items.extend(queue);
                    }
                }
                None => {
                    for (_, queue) in engine.queues.drain() {
                        items.extend(queue);
                    }
                }
            }
            for item in &items {
                engine.queued_keys.remove(&item.delivery_key);
            }
            items
        };
        let at = now_ms();
        for item in removed {
            let _ = self
                .store
                .finish_delivery(&item.delivery_key, "interrupted", at, reason);
        }
    }

    pub(crate) fn create_rule(&self, input: &Value, now: i64) -> ApiResult<Value> {
        self.store.create_rule(input, now)
    }

    pub(crate) fn update_rule(&self, id: &str, patch: &Value, now: i64) -> ApiResult<Value> {
        let rule = self.store.update_rule(id, patch, now)?;
        self.cancel_queued_events(Some(id), "自动化规则已修改，排队事件已取消");
        Ok(rule)
    }

    pub(crate) fn delete_rule(&self, id: &str) -> ApiResult<Value> {
        let rule = self.store.delete_rule(id)?;
        self.cancel_queued_events(Some(id), "自动化规则已删除，排队事件已取消");
        Ok(rule)
    }

    fn try_start(&self, rule_id: &str) -> bool {
        let mut engine = lock_engine(&self.engine);
        if engine.active.contains(rule_id) {
            return false;
        }
        engine.active.insert(rule_id.to_string());
        true
    }

    fn queue_busy(&self, rule_id: &str, delivery_key: &str, event: &Value) -> bool {
        let mut engine = lock_engine(&self.engine);
        if !engine.queued_keys.insert(delivery_key.to_string()) {
            return false;
        }
        engine
            .queues
            .entry(rule_id.to_string())
            .or_default()
            .push_back(QueuedItem {
                rule_id: rule_id.to_string(),
                delivery_key: delivery_key.to_string(),
                event: event.clone(),
            });
        true
    }

    fn epoch(&self, rule_id: &str) -> u64 {
        lock_engine(&self.engine)
            .queue_epochs
            .get(rule_id)
            .copied()
            .unwrap_or(0)
    }

    fn pop_queue_or_release(&self, rule_id: &str) -> Option<QueuedItem> {
        let mut engine = lock_engine(&self.engine);
        let item = match engine.queues.get_mut(rule_id).and_then(VecDeque::pop_front) {
            Some(item) => item,
            None => {
                engine.queues.remove(rule_id);
                engine.active.remove(rule_id);
                return None;
            }
        };
        engine.queued_keys.remove(&item.delivery_key);
        if engine.queues.get(rule_id).is_some_and(VecDeque::is_empty) {
            engine.queues.remove(rule_id);
        }
        Some(item)
    }

    fn release_active(&self, rule_id: &str) {
        lock_engine(&self.engine).active.remove(rule_id);
    }

    async fn drain_after_active(&self, state: &AppState, rule_id: &str) {
        'outer: loop {
            let epoch = self.epoch(rule_id);
            loop {
                if self.epoch(rule_id) != epoch {
                    continue 'outer;
                }
                let Some(item) = self.pop_queue_or_release(rule_id) else {
                    return;
                };
                let record = self.store.get_rule(rule_id).ok().flatten();
                if self.epoch(rule_id) != epoch {
                    let _ = self.store.finish_delivery(
                        &item.delivery_key,
                        "interrupted",
                        now_ms(),
                        "排队事件已取消",
                    );
                    continue 'outer;
                }
                let Some(record) = record.filter(|record| {
                    record.get("enabled") == Some(&json!(true))
                        && event_matches_rule(record, &item.event)
                }) else {
                    let _ = self.store.finish_delivery(
                        &item.delivery_key,
                        "skipped",
                        now_ms(),
                        "规则已修改、停用或不再匹配该事件",
                    );
                    continue;
                };
                let at = Utc::now();
                let outcome = match self
                    .run_rule_once(
                        state,
                        &item.rule_id,
                        "event",
                        Some(&item.event),
                        at,
                        Some(record),
                    )
                    .await
                {
                    Ok(outcome) => outcome,
                    Err(error) => json!({
                        "ok": false,
                        "status": "failed",
                        "error": error.body.error,
                        "run": Value::Null
                    }),
                };
                let status = if outcome.pointer("/run/status").and_then(Value::as_str) == Some("ok")
                {
                    "done"
                } else if outcome["status"] == json!("skipped") {
                    "skipped"
                } else {
                    "failed"
                };
                let error = outcome
                    .pointer("/run/error")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .or_else(|| outcome.get("error").and_then(Value::as_str))
                    .or_else(|| outcome.get("reason").and_then(Value::as_str))
                    .unwrap_or("");
                let _ = self
                    .store
                    .finish_delivery(&item.delivery_key, status, now_ms(), error);
            }
        }
    }

    pub(crate) async fn run_rule(
        &self,
        state: &AppState,
        rule_id: &str,
        now: Option<&Value>,
    ) -> ApiResult<Value> {
        let at = resolve_now(now)?;
        if !self.try_start(rule_id) {
            return Ok(json!({
                "ok": false,
                "status": "skipped",
                "reason": "already-running",
                "run": Value::Null
            }));
        }
        let result = self
            .run_rule_once(state, rule_id, "manual", None, at, None)
            .await;
        self.drain_after_active(state, rule_id).await;
        result
    }

    pub(crate) async fn tick(&self, state: &AppState, now: Option<&Value>) -> ApiResult<Value> {
        let at = resolve_now(now)?;
        let at_ms = at.timestamp_millis();
        let at_iso = at.to_rfc3339_opts(SecondsFormat::Millis, true);
        {
            let mut engine = lock_engine(&self.engine);
            engine.last_tick_at = at_iso.clone();
        }
        let mut summary = json!({
            "at": at_iso,
            "ran": [],
            "skipped": [],
            "invalid": [],
            "rescheduled": []
        });
        let rules = self.store.list_rules(None)?;
        let mut due: Vec<(String, i64)> = Vec::new();
        for record in rules {
            if record.get("enabled") != Some(&json!(true)) {
                continue;
            }
            let id = record["id"].as_str().unwrap_or("").to_string();
            let input = rule_input_from(&record);
            let rule = match normalize_rule_input(&input, at_ms) {
                Ok(rule) => rule,
                Err(error) => {
                    let message = error.body.error.clone();
                    let _ = self.store.set_rule_state(
                        &id,
                        &json!({"enabled": false, "lastStatus": "invalid", "lastError": message}),
                    );
                    summary["invalid"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"id": id, "error": message}));
                    continue;
                }
            };
            if rule.pointer("/trigger/type") != Some(&json!("schedule")) {
                continue;
            }
            let next_ms = parse_time_ms(record.get("nextRunAt"));
            if next_ms.is_none() {
                let parsed = parse_cron(
                    rule.pointer("/trigger/cron")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                )?;
                let next = next_cron_occurrence(&parsed, at, AUTOMATION_CRON_MAX_DAYS);
                let next_run_at = next
                    .map(|value| Value::String(value.to_rfc3339_opts(SecondsFormat::Millis, true)))
                    .unwrap_or(Value::Null);
                let _ = self
                    .store
                    .set_rule_state(&id, &json!({"nextRunAt": next_run_at}));
                summary["rescheduled"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"id": id, "nextRunAt": next_run_at}));
                continue;
            }
            if next_ms.unwrap() <= at_ms {
                due.push((id, next_ms.unwrap()));
            }
        }
        due.sort_by(|left, right| left.1.cmp(&right.1).then(left.0.cmp(&right.0)));
        for (id, _) in due {
            if !self.is_running() {
                break;
            }
            if !self.try_start(&id) {
                summary["skipped"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"id": id, "reason": "already-running"}));
                continue;
            }
            let outcome = self
                .run_rule_once(state, &id, "schedule", None, at, None)
                .await;
            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(error) => json!({
                    "ok": false,
                    "status": "failed",
                    "error": error.body.error,
                    "run": Value::Null
                }),
            };
            self.drain_after_active(state, &id).await;
            if !outcome["run"].is_null() {
                summary["ran"]
                    .as_array_mut()
                    .unwrap()
                    .push(outcome["run"].clone());
            } else {
                summary["skipped"].as_array_mut().unwrap().push(json!({
                    "id": id,
                    "reason": outcome
                        .get("reason")
                        .or_else(|| outcome.get("error"))
                        .or_else(|| outcome.get("status"))
                        .cloned()
                        .unwrap_or(Value::Null)
                }));
            }
        }
        Ok(summary)
    }

    pub(crate) async fn ingest_event(
        &self,
        state: &AppState,
        raw_event: &Value,
    ) -> ApiResult<Value> {
        let event = normalize_event(raw_event)?;
        let at = Utc::now();
        let at_ms = at.timestamp_millis();
        let epoch = {
            let engine = lock_engine(&self.engine);
            engine.stop_epoch
        };
        let key = event_key(&event)?;
        let rules = self.store.list_rules(None)?;
        let matched: Vec<Value> = rules
            .into_iter()
            .filter(|rule| rule["enabled"] == json!(true) && event_matches_rule(rule, &event))
            .collect();
        let mut results = Vec::with_capacity(matched.len());
        for rule in &matched {
            let running_epoch = lock_engine(&self.engine).stop_epoch;
            if running_epoch != epoch {
                break;
            }
            let rule_id = rule["id"].as_str().unwrap_or("").to_string();
            let rule_name = rule["name"].as_str().unwrap_or("").to_string();
            let event_type = event["type"].as_str().unwrap_or("");
            let delivery_key = format!("{rule_id}|{event_type}|{key}");
            let claim = match self.store.claim_delivery(
                &delivery_key,
                &rule_id,
                event_type,
                &key,
                at_ms,
                AUTOMATION_DEFAULT_CLAIM_TIMEOUT_MS,
            ) {
                Ok(claim) => claim,
                Err(error) => {
                    results.push(json!({
                        "ruleId": rule_id,
                        "ruleName": rule_name,
                        "ok": false,
                        "status": "failed",
                        "error": error.body.error
                    }));
                    continue;
                }
            };
            if claim["claimed"] != json!(true) {
                results.push(json!({
                    "ruleId": rule_id,
                    "ruleName": rule_name,
                    "duplicate": true,
                    "reason": claim.get("reason").cloned().unwrap_or(Value::Null),
                    "entry": claim.get("entry").cloned().unwrap_or(Value::Null)
                }));
                continue;
            }
            if lock_engine(&self.engine).stop_epoch != epoch {
                let _ = self.store.finish_delivery(
                    &delivery_key,
                    "interrupted",
                    at_ms,
                    "自动化服务已停止",
                );
                results.push(json!({
                    "ruleId": rule_id,
                    "ruleName": rule_name,
                    "ok": false,
                    "status": "interrupted",
                    "reason": "stopped"
                }));
                break;
            }
            let busy = {
                let engine = lock_engine(&self.engine);
                engine.active.contains(&rule_id)
                    || engine
                        .queues
                        .get(&rule_id)
                        .is_some_and(|queue| !queue.is_empty())
            };
            if busy {
                let queued = self.queue_busy(&rule_id, &delivery_key, &event);
                results.push(json!({
                    "ruleId": rule_id,
                    "ruleName": rule_name,
                    "duplicate": !queued,
                    "ok": false,
                    "status": "queued",
                    "reason": "already-running",
                    "queued": queued,
                    "run": Value::Null
                }));
                continue;
            }
            if !self.try_start(&rule_id) {
                let queued = self.queue_busy(&rule_id, &delivery_key, &event);
                results.push(json!({
                    "ruleId": rule_id,
                    "ruleName": rule_name,
                    "duplicate": !queued,
                    "ok": false,
                    "status": "queued",
                    "reason": "already-running",
                    "queued": queued,
                    "run": Value::Null
                }));
                continue;
            }
            let outcome = match self
                .run_rule_once(state, &rule_id, "event", Some(&event), at, None)
                .await
            {
                Ok(outcome) => outcome,
                Err(error) => {
                    let message = error.body.error;
                    let _ = self
                        .store
                        .finish_delivery(&delivery_key, "failed", at_ms, &message);
                    results.push(json!({
                        "ruleId": rule_id,
                        "ruleName": rule_name,
                        "ok": false,
                        "status": "failed",
                        "error": message
                    }));
                    self.release_active(&rule_id);
                    continue;
                }
            };
            let status = if outcome.pointer("/run/status").and_then(Value::as_str) == Some("ok") {
                "done"
            } else if outcome["status"] == json!("skipped") {
                "skipped"
            } else {
                "failed"
            };
            let error = outcome
                .pointer("/run/error")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| outcome.get("error").and_then(Value::as_str))
                .or_else(|| outcome.get("reason").and_then(Value::as_str))
                .unwrap_or("");
            let _ = self
                .store
                .finish_delivery(&delivery_key, status, at_ms, error);
            self.drain_after_active(state, &rule_id).await;
            let mut result = Map::new();
            result.insert("ruleId".into(), json!(rule_id));
            result.insert("ruleName".into(), json!(rule_name));
            result.insert("duplicate".into(), json!(false));
            if let Value::Object(outcome) = outcome {
                for (key, value) in outcome {
                    result.insert(key, value);
                }
            }
            results.push(Value::Object(result));
        }
        let mut event_summary = Map::new();
        event_summary.insert("type".into(), event["type"].clone());
        event_summary.insert("key".into(), json!(key));
        for field in [
            "taskId",
            "prNumber",
            "path",
            "projectPath",
            "workspaceId",
            "role",
            "jobId",
            "status",
        ] {
            if let Some(value) = event.get(field).filter(|value| !value.is_null()) {
                event_summary.insert(field.into(), value.clone());
            }
        }
        Ok(json!({
            "event": Value::Object(event_summary),
            "matched": matched.len(),
            "results": results
        }))
    }

    async fn run_rule_once(
        &self,
        state: &AppState,
        rule_id: &str,
        trigger: &str,
        event: Option<&Value>,
        at: DateTime<Utc>,
        queued_record: Option<Value>,
    ) -> ApiResult<Value> {
        let at_ms = at.timestamp_millis();
        let stop_epoch = lock_engine(&self.engine).stop_epoch;
        let record = match queued_record {
            Some(record) => record,
            None => self.store.get_rule(rule_id)?.ok_or_else(|| {
                automation_store::automation_error(
                    404,
                    format!("自动化规则不存在：{rule_id}"),
                    "AUTOMATION_RULE_NOT_FOUND",
                )
            })?,
        };
        if trigger != "manual" && lock_engine(&self.engine).stop_epoch != stop_epoch {
            return Ok(skipped("stopped"));
        }
        if trigger != "manual" && record.get("enabled") != Some(&json!(true)) {
            return Ok(skipped("disabled"));
        }
        let input = rule_input_from(&record);
        let rule = match normalize_rule_input(&input, at_ms) {
            Ok(rule) => rule,
            Err(error) => {
                let message = error.body.error.clone();
                let _ = self.store.set_rule_state(
                    rule_id,
                    &json!({"enabled": false, "lastStatus": "invalid", "lastError": message}),
                );
                return Ok(json!({
                    "ok": false,
                    "status": "invalid-rule",
                    "error": message,
                    "run": Value::Null
                }));
            }
        };
        if trigger == "schedule" && rule.pointer("/trigger/type") != Some(&json!("schedule")) {
            return Ok(skipped("trigger-mismatch"));
        }
        if trigger == "schedule" {
            let next = parse_time_ms(record.get("nextRunAt"));
            if next.is_none_or(|next| next > at_ms) {
                return Ok(skipped("not-due"));
            }
        }
        if trigger == "event" {
            let Some(event) = event else {
                return Ok(skipped("trigger-mismatch"));
            };
            if !event_matches_rule(&rule, event) {
                return Ok(skipped("trigger-mismatch"));
            }
        }
        let rule_name = rule["name"].as_str().unwrap_or("").to_string();
        let started_at = at.to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut actions_result = Vec::new();
        let mut failure: Option<(String, String, u16)> = None;
        let actions = rule["actions"].as_array().cloned().unwrap_or_default();
        for (index, action) in actions.iter().enumerate() {
            let action_type = action["type"].as_str().unwrap_or("");
            match execute_action(state, rule_id, &rule_name, event, action).await {
                Ok(result) => actions_result.push(json!({
                    "type": action_type,
                    "status": "ok",
                    "result": summarize_result(&result)
                })),
                Err(error) => {
                    let code = error
                        .body
                        .code
                        .clone()
                        .unwrap_or_else(|| "AUTOMATION_ACTION_FAILED".into());
                    let status = if code == "AUTOMATION_BUDGET_EXCEEDED" {
                        "skipped"
                    } else {
                        "failed"
                    };
                    actions_result.push(json!({
                        "type": action_type,
                        "status": status,
                        "error": clip_chars(&error.body.error, 1000),
                        "code": code
                    }));
                    failure = Some((
                        error.body.error.clone(),
                        status.to_string(),
                        error.status.as_u16(),
                    ));
                    for rest in &actions[index + 1..] {
                        actions_result.push(json!({
                            "type": rest["type"].as_str().unwrap_or(""),
                            "status": "skipped",
                            "error": "前序动作未成功"
                        }));
                    }
                    break;
                }
            }
        }
        let finished = Utc::now();
        let duration_ms = (finished.timestamp_millis() - at_ms).max(0);
        let (status, error_text) = match &failure {
            Some((message, status, _)) => (status.clone(), clip_chars(message, 1000)),
            None => ("ok".to_string(), String::new()),
        };
        let next_run_at = if trigger == "schedule"
            && rule.pointer("/trigger/type") == Some(&json!("schedule"))
        {
            let cron = rule
                .pointer("/trigger/cron")
                .and_then(Value::as_str)
                .unwrap_or("");
            let parsed = parse_cron(cron)?;
            Some(
                next_cron_occurrence(&parsed, at, AUTOMATION_CRON_MAX_DAYS)
                    .map(|value| Value::String(value.to_rfc3339_opts(SecondsFormat::Millis, true)))
                    .unwrap_or(Value::Null),
            )
        } else {
            None
        };
        let mut run = json!({
            "id": format!("run_{}", uuid::Uuid::new_v4()),
            "ruleId": rule_id,
            "ruleName": rule_name,
            "trigger": trigger,
            "eventType": event.and_then(|value| value.get("type")).and_then(Value::as_str).unwrap_or(""),
            "eventKey": match event {
                Some(event) => event_key(event)?,
                None => String::new(),
            },
            "startedAt": started_at,
            "finishedAt": finished.to_rfc3339_opts(SecondsFormat::Millis, true),
            "durationMs": duration_ms,
            "status": status,
            "error": error_text,
            "actions": actions_result
        });
        let expected_next = record.get("nextRunAt").cloned();
        let recorded = self
            .store
            .record_run(&run, next_run_at.as_ref(), expected_next.as_ref());
        if let Err(error) = recorded {
            run["warning"] = json!(format!("运行已完成，但记录写入失败：{}", error.body.error));
        }
        let project_path = rule
            .pointer("/trigger/filters/projectPath")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                rule["actions"].as_array().and_then(|actions| {
                    actions
                        .iter()
                        .find_map(|action| action.get("projectPath").and_then(Value::as_str))
                        .filter(|value| !value.is_empty())
                })
            })
            .unwrap_or("");
        let action_summary = run["actions"]
            .as_array()
            .map(|actions| {
                actions
                    .iter()
                    .map(|item| {
                        format!(
                            "{}:{}",
                            item["type"].as_str().unwrap_or(""),
                            item["status"].as_str().unwrap_or("")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        let mut entry = json!({
            "actor": "system",
            "method": "AUTOMATION",
            "route": format!("automation:{trigger}"),
            "status": if status == "ok" { 200 } else if status == "skipped" { 409 } else { 500 },
            "result": if status == "ok" { "ok" } else if status == "skipped" { "denied" } else { "error" },
            "target": format!("{rule_name} ({rule_id})"),
            "summary": format!("{rule_name} · {status} · {action_summary}")
        });
        if !project_path.is_empty() {
            entry["project"] = json!(project_path);
        }
        audit::append(state, entry).await;
        Ok(json!({
            "ok": status == "ok",
            "status": status,
            "run": run
        }))
    }

    pub(crate) fn spawn_background(&self, state: AppState) -> Option<JoinHandle<()>> {
        if self.background_started.swap(true, Ordering::SeqCst) {
            return None;
        }
        let _ = self
            .store
            .recover_inflight(now_ms(), AUTOMATION_DEFAULT_CLAIM_TIMEOUT_MS);
        let service = self.clone();
        let tick_state = state.clone();
        let task_state = state.clone();
        let file_state = state.clone();
        let pr_state = state.clone();
        let autonomy_state = state.clone();
        let monitor_state = state.clone();
        let pane_state = state.clone();
        Some(tokio::spawn(async move {
            let tick = async {
                let _ = service.tick(&tick_state, None).await;
                let mut interval =
                    tokio::time::interval(Duration::from_millis(AUTOMATION_DEFAULT_TICK_MS));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let _ = service.tick(&tick_state, None).await;
                }
            };
            let tasks = async {
                let mut interval =
                    tokio::time::interval(Duration::from_millis(AUTOMATION_DEFAULT_TASK_POLL_MS));
                let mut baseline: Option<HashMap<String, String>> = None;
                loop {
                    interval.tick().await;
                    let rules = service.store.list_rules(None).unwrap_or_default();
                    if !service.is_running() || !Self::has_rule_in(&rules, "task.completed") {
                        baseline = None;
                        continue;
                    }
                    let path = service.config_dir.join("task-board.json");
                    let parsed = tokio::fs::read_to_string(&path)
                        .await
                        .ok()
                        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
                    let Some(parsed) = parsed else {
                        baseline = None;
                        continue;
                    };
                    let mut next = HashMap::new();
                    let mut completed = Vec::new();
                    if let Some(items) = parsed.get("tasks").and_then(Value::as_array) {
                        for task in items {
                            let Some(id) = task.get("id").and_then(Value::as_str) else {
                                continue;
                            };
                            let status = task.get("status").and_then(Value::as_str).unwrap_or("");
                            next.insert(id.to_string(), status.to_string());
                            if status == "done"
                                && baseline
                                    .as_ref()
                                    .and_then(|baseline| baseline.get(id))
                                    .is_some_and(|previous| previous != "done")
                            {
                                completed.push(task.clone());
                            }
                        }
                    }
                    let was_primed = baseline.is_some();
                    baseline = Some(next);
                    if !was_primed {
                        continue;
                    }
                    for task in completed {
                        let id = task["id"].as_str().unwrap_or("");
                        let mut event = json!({
                            "type": "task.completed",
                            "taskId": id,
                            "payload": {
                                "taskId": id,
                                "title": clip_chars(task["title"].as_str().unwrap_or(""), 200),
                                "status": "done"
                            }
                        });
                        if let Some(finished) = task
                            .get("finishedAt")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                        {
                            event["finishedAt"] = json!(finished);
                        }
                        if let Some(project) = task
                            .get("projectPath")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                        {
                            event["projectPath"] = json!(project);
                        }
                        let _ = service.ingest_event(&task_state, &event).await;
                    }
                }
            };
            let pull_requests = async {
                let mut interval =
                    tokio::time::interval(Duration::from_millis(AUTOMATION_DEFAULT_PR_POLL_MS));
                let mut cursor_offset = 0usize;
                let mut cache: HashMap<String, Vec<Value>> = HashMap::new();
                let mut baseline: HashMap<String, Value> = HashMap::new();
                let mut primed = false;
                loop {
                    interval.tick().await;
                    let rules = service.store.list_rules(None).unwrap_or_default();
                    if !service.is_running() || !Self::has_rule_in(&rules, "pr.updated") {
                        cursor_offset = 0;
                        cache.clear();
                        baseline.clear();
                        primed = false;
                        continue;
                    }
                    let all_projects = pr_project_paths(&pr_state);
                    let projects = rotate_pr_projects(&all_projects, &mut cursor_offset);
                    let results: Vec<(String, Option<Vec<Value>>)> =
                        futures_util::stream::iter(projects.iter().cloned())
                            .map(|project| {
                                let state = pr_state.clone();
                                async move {
                                    let mut query = HashMap::new();
                                    query.insert("kind".to_string(), "prs".to_string());
                                    query.insert("path".to_string(), project.clone());
                                    query.insert("limit".to_string(), "20".to_string());
                                    query.insert("state".to_string(), "open".to_string());
                                    let items = match github::handle(
                                        &state,
                                        &Method::GET,
                                        "/api/github/list",
                                        &query,
                                        &json!({}),
                                    )
                                    .await
                                    {
                                        Ok(value) => {
                                            Some(normalize_pr_poll_items(&project, &value))
                                        }
                                        Err(_) => None,
                                    };
                                    (project, items)
                                }
                            })
                            .buffer_unordered(4)
                            .collect()
                            .await;
                    let all_set: HashSet<String> = all_projects.iter().cloned().collect();
                    cache.retain(|project, _| all_set.contains(project));
                    let mut baseline_only = HashSet::new();
                    for (project, items) in results {
                        if let Some(items) = items {
                            if !cache.contains_key(&project) {
                                baseline_only.insert(project.clone());
                            }
                            cache.insert(project, items);
                        }
                    }
                    let next_items: Vec<Value> = cache.values().flatten().cloned().collect();
                    let (changes, next_baseline) =
                        pr_poll_changes(&baseline, &next_items, &baseline_only, primed);
                    baseline = next_baseline;
                    primed = true;
                    for entry in changes {
                        let mut event = json!({
                            "type": "pr.updated",
                            "prNumber": entry["number"],
                            "projectPath": entry["projectPath"],
                        });
                        for key in ["repo", "headSha", "updatedAt"] {
                            if let Some(value) = entry
                                .get(key)
                                .and_then(Value::as_str)
                                .filter(|value| !value.is_empty())
                            {
                                event[key] = json!(value);
                            }
                        }
                        let _ = service.ingest_event(&pr_state, &event).await;
                    }
                }
            };
            let files = async {
                let mut interval =
                    tokio::time::interval(Duration::from_millis(AUTOMATION_DEFAULT_FILE_POLL_MS));
                let mut snapshots: HashMap<String, HashMap<String, (i64, i64)>> = HashMap::new();
                loop {
                    interval.tick().await;
                    let rules = service.store.list_rules(None).unwrap_or_default();
                    if !service.is_running() || !Self::has_rule_in(&rules, "project.file.changed") {
                        snapshots.clear();
                        continue;
                    }
                    let roots = file_watch_roots(&rules);
                    let mut active_roots = HashSet::new();
                    for root in roots {
                        active_roots.insert(root.clone());
                        let next = snapshot_root(&root);
                        let previous = snapshots.insert(root.clone(), next.clone());
                        let Some(previous) = previous else {
                            continue;
                        };
                        let mut changed: Vec<&String> = next.keys().collect();
                        changed.extend(previous.keys().filter(|key| !next.contains_key(*key)));
                        changed.sort();
                        changed.dedup();
                        for relative in changed {
                            let event = match next.get(relative) {
                                Some((mtime, size)) => json!({
                                    "type": "project.file.changed",
                                    "projectPath": root,
                                    "path": relative,
                                    "mtimeMs": *mtime,
                                    "size": *size,
                                    "changeType": "change"
                                }),
                                None => json!({
                                    "type": "project.file.changed",
                                    "projectPath": root,
                                    "path": relative,
                                    "changeType": "deleted"
                                }),
                            };
                            let _ = service.ingest_event(&file_state, &event).await;
                        }
                    }
                    snapshots.retain(|root, _| active_roots.contains(root));
                }
            };
            let autonomy = async {
                let mut interval = tokio::time::interval(Duration::from_millis(5_000));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    crate::autonomy::tick(&autonomy_state).await;
                }
            };
            let monitor = async {
                let mut tracks = crate::pane_identity::MonitorState::default();
                loop {
                    tokio::time::sleep(Duration::from_millis(1_200)).await;
                    crate::pane_identity::refresh_all_panes(&monitor_state, &mut tracks).await;
                }
            };
            let panes = async {
                pane_state.watch_panes().await;
            };
            tokio::join!(tick, tasks, files, pull_requests, autonomy, monitor, panes);
        }))
    }
}

fn skipped(reason: &str) -> Value {
    json!({
        "ok": false,
        "status": "skipped",
        "reason": reason,
        "run": Value::Null
    })
}

fn rule_input_from(record: &Value) -> Value {
    json!({
        "name": record.get("name").cloned().unwrap_or(Value::Null),
        "description": record.get("description").cloned().unwrap_or(Value::Null),
        "enabled": record.get("enabled").cloned().unwrap_or(Value::Null),
        "trigger": record.get("trigger").cloned().unwrap_or(Value::Null),
        "actions": record.get("actions").cloned().unwrap_or(Value::Null),
    })
}

fn pr_project_paths(state: &AppState) -> Vec<String> {
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |value: &str| {
        if value.is_empty() || !Path::new(value).is_absolute() {
            return;
        }
        let resolved = crate::session_usage::resolve_path(Path::new(value))
            .to_string_lossy()
            .to_string();
        let key = comparable_path(Path::new(&resolved));
        if seen.insert(key) {
            paths.push(resolved);
        }
    };
    add(&state.config.cwd.to_string_lossy());
    for pane in state.panes.list() {
        if let Some(value) = pane.get("projectPath").and_then(Value::as_str) {
            add(value);
        }
        if let Some(value) = pane.get("cwd").and_then(Value::as_str) {
            add(value);
        }
    }
    paths
}

fn rotate_pr_projects(projects: &[String], offset: &mut usize) -> Vec<String> {
    *offset %= projects.len().max(1);
    let take = projects.len().min(12);
    let mut rotated = Vec::with_capacity(take);
    for index in 0..take {
        rotated.push(projects[(*offset + index) % projects.len()].clone());
    }
    *offset = (*offset + take) % projects.len().max(1);
    rotated
}

fn normalize_pr_poll_items(project: &str, value: &Value) -> Vec<Value> {
    let mut entries = Vec::new();
    for item in value
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(number) = item
            .get("number")
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite() && number.fract() == 0.0 && *number > 0.0)
            .map(|number| number as i64)
        else {
            continue;
        };
        let repo = item
            .get("repository")
            .and_then(|repository| {
                repository
                    .get("nameWithOwner")
                    .or_else(|| repository.get("fullName"))
                    .and_then(Value::as_str)
                    .or_else(|| repository.as_str())
            })
            .or_else(|| item.get("repo").and_then(Value::as_str))
            .unwrap_or("")
            .chars()
            .take(200)
            .collect::<String>();
        let head_sha = item
            .get("headRefOid")
            .or_else(|| item.get("headSha"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(100)
            .collect::<String>();
        let updated_at = item
            .get("updatedAt")
            .or_else(|| item.get("updated_at"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(100)
            .collect::<String>();
        let state = item
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(100)
            .collect::<String>();
        let stamp = if !head_sha.is_empty() {
            head_sha.clone()
        } else if !updated_at.is_empty() {
            updated_at.clone()
        } else {
            state
        };
        entries.push(json!({
            "number": number,
            "projectPath": project,
            "repo": repo,
            "headSha": head_sha,
            "updatedAt": updated_at,
            "stamp": stamp
        }));
    }
    entries
}

fn pr_poll_changes(
    previous: &HashMap<String, Value>,
    items: &[Value],
    baseline_only: &HashSet<String>,
    primed: bool,
) -> (Vec<Value>, HashMap<String, Value>) {
    let mut next = HashMap::new();
    for entry in items {
        let project = entry["projectPath"].as_str().unwrap_or("");
        let number = entry["number"].as_i64().unwrap_or(0);
        if project.is_empty() || number <= 0 {
            continue;
        }
        next.insert(format!("{project}:{number}"), entry.clone());
    }
    let mut changes = Vec::new();
    if primed {
        let mut keys: Vec<&String> = next.keys().collect();
        keys.sort();
        for key in keys {
            let entry = &next[key];
            let project = entry["projectPath"].as_str().unwrap_or("");
            if baseline_only.contains(project) {
                continue;
            }
            let changed = previous
                .get(key)
                .is_none_or(|old| old.get("stamp") != entry.get("stamp"));
            if changed {
                changes.push(entry.clone());
            }
        }
    }
    (changes, next)
}

fn file_watch_roots(rules: &[Value]) -> Vec<String> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    for rule in rules {
        if !AutomationService::has_rule(rule, "project.file.changed") {
            continue;
        }
        let mut candidates = Vec::new();
        if let Some(path) = rule
            .pointer("/trigger/filters/projectPath")
            .and_then(Value::as_str)
        {
            candidates.push(path.to_string());
        }
        if let Some(actions) = rule.get("actions").and_then(Value::as_array) {
            for action in actions {
                if let Some(path) = action.get("projectPath").and_then(Value::as_str) {
                    candidates.push(path.to_string());
                }
            }
        }
        for path in candidates {
            if path.is_empty() {
                continue;
            }
            let normalized = crate::session_usage::resolve_path(Path::new(&path))
                .to_string_lossy()
                .to_string();
            if seen.insert(normalized.clone()) {
                roots.push(normalized);
            }
        }
    }
    roots
}

fn snapshot_root(root: &str) -> HashMap<String, (i64, i64)> {
    fn walk(base: &Path, directory: &Path, output: &mut HashMap<String, (i64, i64)>) {
        if output.len() >= 5000 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(directory) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if IGNORED_SEGMENTS.contains(&name.as_str()) {
                continue;
            }
            let path = entry.path();
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_dir() {
                walk(base, &path, output);
            } else if metadata.is_file() {
                let Ok(relative) = path.strip_prefix(base) else {
                    continue;
                };
                let relative = relative.to_string_lossy().replace('\\', "/");
                let mtime = metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| duration.as_millis() as i64)
                    .unwrap_or(0);
                output.insert(relative, (mtime, metadata.len() as i64));
            }
        }
    }
    let mut output = HashMap::new();
    walk(Path::new(root), Path::new(root), &mut output);
    output
}

fn comparable_path(path: &Path) -> String {
    let resolved =
        std::fs::canonicalize(path).unwrap_or_else(|_| crate::session_usage::resolve_path(path));
    let text = resolved.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    if cfg!(windows) {
        text.replace('/', "\\").to_lowercase()
    } else {
        text.to_string()
    }
}

fn inside_root(root: &Path, target: &Path) -> bool {
    let root = comparable_path(root);
    let target = comparable_path(target);
    Path::new(&target) == Path::new(&root) || Path::new(&target).starts_with(Path::new(&root))
}

fn allowed_roots(state: &AppState) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = vec![state.config.cwd.clone()];
    if let Some(home) = dirs::home_dir() {
        roots.push(home);
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for root in roots {
        let key = comparable_path(&root);
        if seen.insert(key) {
            result.push(root);
        }
    }
    result
}

fn assert_declared_scope(state: &AppState, project_path: &str, label: &str) -> ApiResult<String> {
    let target = require_absolute_path(Some(&json!(project_path)), label)?;
    let roots = allowed_roots(state);
    if !roots.is_empty()
        && !roots
            .iter()
            .any(|root| inside_root(root, Path::new(&target)))
    {
        return Err(error_with_details(
            403,
            "AUTOMATION_PATH_OUT_OF_SCOPE",
            format!("{label} 超出允许的工程根目录"),
            Some(json!({
                "projectPath": target,
                "roots": roots.iter().map(|root| root.to_string_lossy().to_string()).collect::<Vec<_>>()
            })),
        ));
    }
    Ok(target)
}

async fn assert_runtime_scope(
    state: &AppState,
    project_path: &str,
    label: &str,
) -> ApiResult<String> {
    let declared = require_absolute_path(Some(&json!(project_path)), label)?;
    let roots = allowed_roots(state);
    if roots.is_empty() {
        return Err(error_with_details(
            403,
            "AUTOMATION_SCOPE_REQUIRED",
            "未配置 allowedProjectRoots，派发/脚本动作已拒绝",
            None,
        ));
    }
    let real = tokio::fs::canonicalize(&declared).await.map_err(|_| {
        error_with_details(
            400,
            "AUTOMATION_PROJECT_NOT_FOUND",
            format!("工程目录不存在：{declared}"),
            Some(json!({"projectPath": declared})),
        )
    })?;
    let metadata = tokio::fs::metadata(&real).await.ok();
    if !metadata.is_some_and(|metadata| metadata.is_dir()) {
        return Err(error_with_details(
            400,
            "AUTOMATION_PROJECT_NOT_FOUND",
            format!("不是目录：{declared}"),
            Some(json!({"projectPath": declared})),
        ));
    }
    for root in &roots {
        if inside_root(root, &real) {
            return Ok(real.to_string_lossy().to_string());
        }
    }
    Err(error_with_details(
        403,
        "AUTOMATION_PATH_OUT_OF_SCOPE",
        format!("工程路径超出允许范围：{declared}"),
        Some(json!({
            "projectPath": declared,
            "roots": roots.iter().map(|root| root.to_string_lossy().to_string()).collect::<Vec<_>>()
        })),
    ))
}

fn assert_automation_command(command: &str, label: &str) -> ApiResult<()> {
    let value = command.trim();
    if value.is_empty() {
        return Ok(());
    }
    if value.encode_utf16().count() > 4000 || CONTROL_RE.is_match(value) {
        return Err(error_with_details(
            403,
            "AUTOMATION_COMMAND_FORBIDDEN",
            format!("{label} 包含非法控制字符或长度超限"),
            Some(json!({"command": clip_chars(value, 200)})),
        ));
    }
    for pattern in FORBIDDEN_SCRIPT_PATTERNS.iter() {
        if pattern.is_match(value) {
            return Err(error_with_details(
                403,
                "AUTOMATION_COMMAND_FORBIDDEN",
                format!("{label} 包含不允许的破坏性操作"),
                Some(json!({"command": clip_chars(value, 200)})),
            ));
        }
    }
    if let Some(reason) = verify::find_unsafe_shell_command(value, true) {
        return Err(error_with_details(
            403,
            "AUTOMATION_COMMAND_FORBIDDEN",
            format!("{label} 包含不允许的破坏性操作：{reason}"),
            Some(json!({"command": clip_chars(value, 200)})),
        ));
    }
    Ok(())
}

async fn execute_action(
    state: &AppState,
    rule_id: &str,
    rule_name: &str,
    event: Option<&Value>,
    action: &Value,
) -> ApiResult<Value> {
    match action["type"].as_str().unwrap_or("") {
        "notify" => execute_notify(state, rule_name, rule_id, action).await,
        "create_task" => execute_create_task(state, rule_name, rule_id, event, action).await,
        "dispatch_task" => execute_dispatch_task(state, action).await,
        "remote_worker" => execute_remote_worker(state, rule_name, rule_id, event, action).await,
        _ => execute_run_script(state, action).await,
    }
}

async fn execute_notify(
    state: &AppState,
    rule_name: &str,
    rule_id: &str,
    action: &Value,
) -> ApiResult<Value> {
    let title = action
        .get("title")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(rule_name);
    let payload = normalize_notification_payload(&json!({
        "title": title,
        "body": action.get("body").cloned().unwrap_or(json!("")),
        "silent": action.get("silent").cloned().unwrap_or(json!(false)),
    }));
    let defaults: Value =
        serde_json::from_str(include_str!("../data/settings.json")).unwrap_or_else(|_| json!({}));
    let stored = state
        .read_store("settings.json", defaults.clone())
        .await
        .unwrap_or_else(|_| defaults.clone());
    let mut merged = defaults;
    merge(&mut merged, &stored);
    let _ = settings::resolve_settings_webhook(&state.config.home, &mut merged, true).await;
    let normalized = settings::normalize_settings(&merged);
    let config = json!({
        "webhookEnabled": normalized.get("webhookEnabled").cloned().unwrap_or(json!(false)),
        "webhookUrl": normalized.get("webhookUrl").cloned().unwrap_or(json!("")),
        "webhookFormat": normalized.get("webhookFormat").cloned().unwrap_or(json!("auto")),
    });
    let event = json!({
        "type": "automation",
        "title": payload["title"],
        "body": payload["body"],
        "silent": payload["silent"],
        "ruleId": rule_id,
        "ruleName": rule_name,
    });
    let webhook_result = webhook::send_webhook(&config, &event, None).await;
    state.panes.publish_event(json!({
        "type": "automation-notification",
        "payload": {
            "title": payload["title"],
            "body": payload["body"],
            "silent": payload["silent"],
            "ruleId": rule_id,
        }
    }));
    Ok(json!({"ok": true, "webhook": webhook_result}))
}

async fn execute_create_task(
    state: &AppState,
    rule_name: &str,
    rule_id: &str,
    event: Option<&Value>,
    action: &Value,
) -> ApiResult<Value> {
    let project_path = match action.get("projectPath").and_then(Value::as_str) {
        Some(path) if !path.is_empty() => {
            assert_declared_scope(state, path, "actions.projectPath")?
        }
        _ => state.config.cwd.to_string_lossy().to_string(),
    };
    let body = json!({
        "title": action["title"],
        "description": action["description"],
        "priority": action["priority"],
        "projectPath": project_path,
        "source": "automation",
        "ruleId": rule_id,
        "ruleName": rule_name,
        "event": event.cloned().unwrap_or(Value::Null),
    });
    let (_, axum::Json(result)) =
        tasks::handle(state, &Method::POST, "/api/tasks", &HashMap::new(), &body).await?;
    Ok(result.get("task").cloned().unwrap_or(result))
}

async fn get_task_value(state: &AppState, task_id: &str) -> ApiResult<(Option<Value>, Value)> {
    let (_, axum::Json(result)) = tasks::handle(
        state,
        &Method::GET,
        "/api/tasks",
        &HashMap::new(),
        &json!({}),
    )
    .await?;
    let task = result["tasks"]
        .as_array()
        .and_then(|tasks| tasks.iter().find(|task| task["id"] == task_id))
        .cloned();
    Ok((task, result))
}

async fn execute_dispatch_task(state: &AppState, action: &Value) -> ApiResult<Value> {
    let task_id = action["taskId"].as_str().unwrap_or("");
    let (task, current) = get_task_value(state, task_id).await?;
    let Some(task) = task.filter(|task| task.is_object()) else {
        return Err(error_with_details(
            404,
            "AUTOMATION_TASK_NOT_FOUND",
            format!("任务不存在：{task_id}"),
            Some(json!({"taskId": task_id})),
        ));
    };
    let task_status = task["status"].as_str().unwrap_or("");
    if task_status != "todo" {
        return Err(error_with_details(
            409,
            "AUTOMATION_TASK_NOT_APPROVED",
            format!(
                "任务未处于待开工状态（{}）",
                if task_status.is_empty() {
                    "未知"
                } else {
                    task_status
                }
            ),
            Some(json!({"taskId": task_id, "status": task_status})),
        ));
    }
    let dependencies_met = task.get("dependenciesMet") != Some(&json!(false))
        && task["dependencies"].as_array().is_none_or(|dependencies| {
            dependencies.iter().all(|dependency| {
                let Some(id) = dependency.as_str() else {
                    return false;
                };
                current["tasks"].as_array().is_some_and(|tasks| {
                    tasks
                        .iter()
                        .any(|task| task["id"] == id && task["status"] == json!("done"))
                })
            })
        });
    if !dependencies_met {
        return Err(error_with_details(
            409,
            "AUTOMATION_TASK_NOT_APPROVED",
            format!("任务依赖尚未完成：{task_id}"),
            Some(json!({"taskId": task_id})),
        ));
    }
    let project_path_raw = task["projectPath"].as_str().unwrap_or("");
    if project_path_raw.is_empty() {
        return Err(error_with_details(
            400,
            "AUTOMATION_TASK_NOT_APPROVED",
            format!("任务缺少工程目录：{task_id}"),
            Some(json!({"taskId": task_id})),
        ));
    }
    let project_path = assert_runtime_scope(state, project_path_raw, "task.projectPath").await?;
    let budget_table =
        project_budgets::check_projects(state, std::slice::from_ref(&project_path)).await?;
    let budget = budget_table["projects"]
        .as_array()
        .and_then(|projects| projects.first())
        .cloned()
        .unwrap_or(Value::Null);
    if budget["exceeded"] == json!(true) {
        return Err(error_with_details(
            409,
            "AUTOMATION_BUDGET_EXCEEDED",
            task_dispatch_route::exceeded_message(&budget),
            Some(json!({"budget": budget})),
        ));
    }
    if budget["indeterminate"] == json!(true) {
        return Err(error_with_details(
            409,
            "AUTOMATION_BUDGET_INDETERMINATE",
            task_dispatch_route::indeterminate_message(&budget),
            Some(json!({"budget": budget})),
        ));
    }
    let raw_prompt = action["prompt"].as_str().unwrap_or("");
    let prompt_source = if !raw_prompt.is_empty() {
        raw_prompt
    } else if task["description"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
    {
        task["description"].as_str().unwrap_or("")
    } else {
        task["title"].as_str().unwrap_or("")
    };
    let prompt = clip_chars(prompt_source.trim(), 6000);
    if prompt.is_empty() {
        return Err(ApiError::invalid("自动派发缺少提示词"));
    }
    let items = vec![json!({"id": task_id, "prompt": prompt})];
    let preview = tasks::handle(
        state,
        &Method::POST,
        "/api/tasks/dispatch",
        &HashMap::new(),
        &json!({
            "action": "preview",
            "revision": current["revision"],
            "items": items
        }),
    )
    .await
    .map(|(_, axum::Json(value))| value);
    let preview = match preview {
        Ok(preview) => preview,
        Err(error) => {
            if error.body.code.as_deref() == Some("INVALID_ARGUMENTS") {
                return Err(error_with_details(
                    409,
                    "PANE_NOT_READY",
                    format!(
                        "任务「{}」没有可用的空闲 Agent",
                        task["title"].as_str().unwrap_or(task_id)
                    ),
                    None,
                ));
            }
            return Err(error);
        }
    };
    let Some(entry) = preview["plan"]
        .as_array()
        .and_then(|plan| plan.first())
        .cloned()
    else {
        return Err(error_with_details(
            409,
            "PANE_NOT_READY",
            format!(
                "任务「{}」没有可用的空闲 Agent",
                task["title"].as_str().unwrap_or(task_id)
            ),
            None,
        ));
    };
    let mut send_item = entry.as_object().cloned().unwrap_or_default();
    send_item.insert("prompt".into(), json!(prompt));
    let sent = tasks::handle(
        state,
        &Method::POST,
        "/api/tasks/dispatch",
        &HashMap::new(),
        &json!({
            "action": "send",
            "revision": preview["revision"],
            "items": [Value::Object(send_item)]
        }),
    )
    .await
    .map(|(_, axum::Json(value))| value)?;
    let wrote = sent["sent"]
        .as_array()
        .is_some_and(|sent| sent.iter().any(|item| item == task_id));
    if !wrote {
        return Err(error_with_details(
            502,
            "DISPATCH_FAILED",
            format!(
                "任务「{}」写入 Agent 失败，保留为待办",
                task["title"].as_str().unwrap_or(task_id)
            ),
            Some(sent),
        ));
    }
    Ok(sent)
}

async fn execute_run_script(state: &AppState, action: &Value) -> ApiResult<Value> {
    let project_path = assert_runtime_scope(
        state,
        action["projectPath"].as_str().unwrap_or(""),
        "actions.projectPath",
    )
    .await?;
    let script = action["script"].as_str().unwrap_or("");
    let resolved = agentsplit_projects::scripts::resolve(Path::new(&project_path), script)
        .map_err(ApiError::from)?;
    let command = resolved["command"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if command.is_empty() {
        return Err(error_with_details(
            400,
            "AUTOMATION_SCRIPT_NOT_FOUND",
            format!("脚本没有可执行命令：{script}"),
            Some(json!({"script": script})),
        ));
    }
    if let Err(error) = verify::assert_safe_verify_command(&command) {
        return Err(error_with_details(
            403,
            "AUTOMATION_COMMAND_FORBIDDEN",
            format!("脚本命令被拒绝：{}", error.body.error),
            Some(json!({"command": clip_chars(&command, 200)})),
        ));
    }
    let body = resolved["script"]["command"].as_str().unwrap_or("");
    assert_automation_command(body, "脚本内容")?;
    let timeout_ms = action["timeoutMs"].as_f64().unwrap_or(120_000.0);
    let timeout_secs =
        ((timeout_ms.max(1000.0) / 1000.0).ceil() as u64).clamp(1, MAX_SCRIPT_OUTPUT_SECONDS);
    let mut parts = command.split(' ');
    let program = parts.next().unwrap_or("");
    let args: Vec<String> = parts.map(str::to_string).collect();
    let executable = crate::state::find_executable(program)
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|| program.to_string());
    let (program, args) = spawn_invocation(&executable, &args);
    match process::capture(
        &program,
        &args,
        Path::new(&project_path),
        None,
        timeout_secs,
    )
    .await
    {
        Ok(captured) if captured.code == 0 => Ok(json!({
            "ok": true,
            "command": command,
            "exitCode": 0
        })),
        Ok(captured) => Err(automation_store::automation_error(
            500,
            format!("工程脚本执行失败，退出码或原因 {}", captured.code),
            "AUTOMATION_SCRIPT_FAILED",
        )),
        Err(error) if error.body.code.as_deref() == Some("COMMAND_TIMEOUT") => {
            Err(automation_store::automation_error(
                408,
                "工程脚本超时，已请求终止进程树",
                "AUTOMATION_TIMEOUT",
            ))
        }
        Err(error) => Err(automation_store::automation_error(
            500,
            format!("工程脚本执行失败，退出码或原因 {}", error.body.error),
            "AUTOMATION_SCRIPT_FAILED",
        )),
    }
}

fn spawn_invocation(program: &str, args: &[String]) -> (String, Vec<String>) {
    if cfg!(windows)
        && (program.to_ascii_lowercase().ends_with(".cmd")
            || program.to_ascii_lowercase().ends_with(".bat"))
    {
        let shell = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
        let mut invocation = vec!["/d".into(), "/c".into(), program.to_string()];
        invocation.extend(args.iter().cloned());
        return (shell, invocation);
    }
    (program.to_string(), args.to_vec())
}

async fn execute_remote_worker(
    state: &AppState,
    rule_name: &str,
    rule_id: &str,
    event: Option<&Value>,
    action: &Value,
) -> ApiResult<Value> {
    let event_depth = event
        .and_then(|event| event.get("causationDepth"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if event
        .and_then(|event| event.get("type"))
        .and_then(Value::as_str)
        == Some("remote.job.failed")
        && event_depth >= 1
    {
        return Err(error_with_details(
            409,
            "AUTOMATION_CAUSATION_LIMIT",
            "远程失败补救链已达到上限，拒绝再次启动 worker",
            Some(json!({"causationDepth": event_depth})),
        ));
    }
    let project_path = match action.get("projectPath").and_then(Value::as_str) {
        Some(path) if !path.is_empty() => {
            assert_runtime_scope(state, path, "actions.projectPath").await?
        }
        _ => String::new(),
    };
    let sync = action.get("sync") == Some(&json!(true));
    if sync && project_path.is_empty() {
        return Err(ApiError::invalid(
            "远程 worker 的 sync=true 需要 projectPath",
        ));
    }
    let mut body = json!({
        "workspaceId": action["workspaceId"],
        "role": action["role"],
        "name": action["name"],
        "command": action["command"],
        "cwd": action["cwd"],
        "remotePath": action["remotePath"],
        "timeoutMs": action["timeoutMs"],
        "queueTimeoutMs": action["queueTimeoutMs"],
    });
    let causation = if event
        .and_then(|event| event.get("type"))
        .and_then(Value::as_str)
        == Some("remote.job.failed")
    {
        event_depth + 1
    } else {
        0
    };
    if causation > 0 {
        body["causationDepth"] = json!(causation);
    }
    if sync && !project_path.is_empty() {
        body["localPath"] = json!(project_path);
        body["source"] = json!("auto");
        body["incremental"] = json!(true);
    }
    let result = remote_worker::automation_run(state, &body).await?;
    if result.get("ok") == Some(&json!(false)) {
        let message = result
            .get("error")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                if result["phase"] == json!("sync") {
                    "远程 worker 同步失败"
                } else {
                    "远程 worker 启动失败"
                }
            });
        return Err(error_with_details(
            502,
            "AUTOMATION_REMOTE_WORKER_FAILED",
            message,
            Some(json!({"result": result})),
        ));
    }
    let mut response = result.as_object().cloned().unwrap_or_default();
    response.insert("ruleId".into(), json!(rule_id));
    response.insert("ruleName".into(), json!(rule_name));
    Ok(Value::Object(response))
}

fn merge(target: &mut Value, patch: &Value) {
    if let (Some(target), Some(patch)) = (target.as_object_mut(), patch.as_object()) {
        for (key, value) in patch {
            if value.is_object() && target.get(key).is_some_and(Value::is_object) {
                merge(target.get_mut(key).unwrap(), value);
            } else {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
    mcp: bool,
) -> Option<ApiResult<Output>> {
    if path != "/api/automation" && !path.starts_with("/api/automation/") {
        return None;
    }
    let result = handle_route(state, method, path, query, body, mcp).await;
    Some(result)
}

async fn handle_route(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
    mcp: bool,
) -> ApiResult<Output> {
    let service = &state.automation;
    let require_ui = |action: &str| -> ApiResult<()> {
        if mcp {
            return Err(ApiError::new(
                403,
                "INSUFFICIENT_SCOPE",
                format!("MCP 客户端不能{action}自动化规则"),
            ));
        }
        Ok(())
    };
    let method_name = method.as_str();
    if path == "/api/automation/rules" {
        match method_name {
            "GET" => {
                let rules = service.store.list_rules(None)?;
                let status = service.status()?;
                let event_sources = service.list_event_sources()?;
                return Ok(ok(json!({
                    "rules": rules,
                    "status": status,
                    "eventSources": event_sources
                })));
            }
            "POST" => {
                require_ui("创建")?;
                let rule = service.create_rule(body, now_ms())?;
                return Ok(created(json!({"rule": rule})));
            }
            _ => return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        }
    }
    if let Some(rest) = path.strip_prefix("/api/automation/rules/") {
        if rest.is_empty() || rest.contains('/') {
            if let Some(id) = rest.strip_suffix("/run")
                && !id.is_empty()
                && !id.contains('/')
            {
                if method_name != "POST" {
                    return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
                }
                require_ui("立即执行")?;
                return service.run_rule(state, id, body.get("now")).await.map(ok);
            }
            return Err(ApiError::not_found());
        }
        match method_name {
            "PATCH" => {
                require_ui("修改")?;
                let rule = service.update_rule(rest, body, now_ms())?;
                return Ok(ok(json!({"rule": rule})));
            }
            "DELETE" => {
                require_ui("删除")?;
                let rule = service.delete_rule(rest)?;
                return Ok(ok(json!({"ok": true, "rule": rule})));
            }
            _ => return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        }
    }
    if path == "/api/automation/runs" {
        if method_name != "GET" {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        let rule_id = query
            .get("ruleId")
            .map(String::as_str)
            .filter(|value| !value.is_empty());
        let limit = query
            .get("limit")
            .and_then(|value| value.trim().parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value != 0.0);
        return Ok(ok(
            json!({"runs": service.store.list_runs(rule_id, limit)?}),
        ));
    }
    if path == "/api/automation/status" {
        if method_name != "GET" {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        let mut status = service.status()?;
        status["eventSources"] = service.list_event_sources()?;
        return Ok(ok(status));
    }
    if path == "/api/automation/events" {
        if method_name != "POST" {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        require_ui("注入事件到")?;
        return service.ingest_event(state, body).await.map(ok);
    }
    if path == "/api/automation/tick" {
        if method_name != "POST" {
            return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
        }
        require_ui("触发")?;
        return service.tick(state, body.get("now")).await.map(ok);
    }
    Err(ApiError::not_found())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_payload_is_sanitized() {
        let payload = normalize_notification_payload(&json!({
            "title": "t".repeat(200),
            "body": "b".repeat(700),
            "paneId": "p12",
            "silent": true
        }));
        assert_eq!(payload["title"].as_str().unwrap().len(), 120);
        assert_eq!(payload["body"].as_str().unwrap().len(), 500);
        assert_eq!(payload["paneId"], "p12");
        assert_eq!(payload["silent"], true);
        let defaults = normalize_notification_payload(&Value::Null);
        assert_eq!(
            defaults,
            json!({"title":"AgentSplit","body":"","paneId":"","silent":false})
        );
        assert_eq!(
            normalize_notification_payload(&json!({"paneId":"p1234567"}))["paneId"],
            ""
        );
        assert_eq!(
            normalize_notification_payload(&json!({"silent":"yes"}))["silent"],
            false
        );
    }

    #[test]
    fn result_summary_keeps_only_report_fields() {
        let summary = summarize_result(&json!({
            "id": "r1",
            "taskId": 7,
            "ok": true,
            "extra": "drop",
            "warning": "w".repeat(700),
            "sent": ["a".repeat(120), "b"]
        }));
        assert_eq!(summary["id"], "r1");
        assert_eq!(summary["taskId"], 7);
        assert_eq!(summary["warning"].as_str().unwrap().len(), 500);
        assert_eq!(summary["sent"][0].as_str().unwrap().len(), 100);
        assert!(summary.get("extra").is_none());
        assert_eq!(summarize_result(&json!({})), json!({"ok": true}));
        assert_eq!(summarize_result(&Value::Null), Value::Null);
    }

    #[test]
    fn event_sources_describe_automatic_and_explicit_modes() {
        let sources = describe_event_sources(true, false, false);
        assert_eq!(sources[0]["mode"], "watch");
        assert_eq!(sources[0]["automatic"], true);
        assert_eq!(sources[1]["mode"], "explicit");
        assert_eq!(sources[4]["mode"], "hook");
        assert_eq!(sources[6]["type"], "ci.failed");
        let poll = describe_event_sources(false, false, true);
        assert_eq!(poll[2]["type"], "pr.updated");
        assert_eq!(poll[2]["mode"], "poll");
        assert_eq!(poll[2]["automatic"], true);
    }

    #[test]
    fn pr_poll_baselines_and_detects_updates_and_new_pull_requests() {
        let value = json!({
            "items": [{
                "number": 5,
                "repository": {"nameWithOwner": "octo/demo"},
                "headRefOid": "abc123",
                "updatedAt": "2026-01-01T00:00:00Z"
            }]
        });
        let items = normalize_pr_poll_items("/repo", &value);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["repo"], "octo/demo");
        assert_eq!(items[0]["stamp"], "abc123");
        let (first_changes, baseline) =
            pr_poll_changes(&HashMap::new(), &items, &HashSet::new(), false);
        assert!(first_changes.is_empty());
        let (same_changes, baseline2) = pr_poll_changes(&baseline, &items, &HashSet::new(), true);
        assert!(same_changes.is_empty());
        let changed = normalize_pr_poll_items(
            "/repo",
            &json!({
                "items": [
                    {"number": 5, "headRefOid": "def456"},
                    {"number": 6, "updatedAt": "2026-01-02T00:00:00Z"}
                ]
            }),
        );
        let (changes, _) = pr_poll_changes(&baseline2, &changed, &HashSet::new(), true);
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0]["number"], 5);
        assert_eq!(changes[1]["number"], 6);
        let baseline_only = HashSet::from(["/repo".to_string()]);
        let (skipped, _) = pr_poll_changes(&HashMap::new(), &changed, &baseline_only, true);
        assert!(skipped.is_empty());
    }

    #[test]
    fn pr_project_rotation_covers_more_than_twelve_projects() {
        let projects: Vec<String> = (0..13).map(|index| format!("/p{index}")).collect();
        let mut offset = 0;
        let first = rotate_pr_projects(&projects, &mut offset);
        assert_eq!(first.len(), 12);
        let second = rotate_pr_projects(&projects, &mut offset);
        assert_eq!(second[0], "/p12");
        assert_eq!(second[1], "/p0");
        assert_eq!(second.len(), 12);
    }
}
