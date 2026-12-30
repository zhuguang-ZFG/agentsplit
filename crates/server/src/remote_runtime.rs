//! In-process remote node runtime: execution slots, activity, health and queue state.
//!
//! Legacy reference: `src/remote-node-runtime.js`.
#![cfg_attr(not(test), allow(dead_code))]
use crate::{ApiError, ApiResult};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

pub(crate) const REMOTE_HEALTH_TTL_MS: i64 = 60_000;
const DEFAULT_MAX_CONCURRENT: usize = 1;
const MAX_CONCURRENT_LIMIT: usize = 16;
const MAX_RECENT: usize = 20;

type QueueSignal = Result<(), (u16, String, Option<Value>)>;

struct QueueEntry {
    id: u64,
    tx: oneshot::Sender<QueueSignal>,
    deadline: Instant,
}

struct RuntimeState {
    active: usize,
    limit: usize,
    queue: VecDeque<QueueEntry>,
    current: Vec<Value>,
    last_run: Option<Value>,
    recent: Vec<Value>,
    health: Option<Value>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            active: 0,
            limit: DEFAULT_MAX_CONCURRENT,
            queue: VecDeque::new(),
            current: Vec::new(),
            last_run: None,
            recent: Vec::new(),
            health: None,
        }
    }
}

static RUNTIME: LazyLock<Mutex<HashMap<String, RuntimeState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_QUEUE_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn lock_runtime() -> std::sync::MutexGuard<'static, HashMap<String, RuntimeState>> {
    RUNTIME.lock().unwrap_or_else(|poison| poison.into_inner())
}

fn js_number_value(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        Value::Array(items) => {
            if items.is_empty() {
                Some(0.0)
            } else if items.len() == 1 {
                js_number_value(items.first())
            } else {
                None
            }
        }
        Value::Object(_) => None,
    }
}

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn js_string_value(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                Value::String(text) => text.clone(),
                Value::Bool(flag) => flag.to_string(),
                Value::Number(number) => number.to_string(),
                _ => "[object Object]".into(),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

fn truncate_utf16(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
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

fn clean_text_value(value: Option<&Value>, max: usize) -> String {
    let text = js_string_value(value);
    let cleaned: String = text
        .chars()
        .map(|ch| {
            if matches!(ch as u32, 0x00..=0x1f | 0x7f) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    truncate_utf16(cleaned.trim(), max)
}

fn json_number(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn normalize_limit(max_concurrent: Option<&Value>) -> usize {
    let Some(parsed) = js_number_value(max_concurrent) else {
        return DEFAULT_MAX_CONCURRENT;
    };
    if !parsed.is_finite() || parsed.fract() != 0.0 || parsed < 1.0 {
        return DEFAULT_MAX_CONCURRENT;
    }
    (parsed as usize).min(MAX_CONCURRENT_LIMIT)
}

fn busy_error(workspace_id: &str, state: &RuntimeState) -> ApiError {
    let mut error = ApiError::new(
        429,
        "REMOTE_NODE_BUSY",
        format!(
            "远程节点繁忙：{}/{} 正在运行，{} 个排队",
            state.active,
            state.limit,
            state.queue.len()
        ),
    );
    error.body.details = Some(json!({
        "workspaceId": workspace_id,
        "active": state.active,
        "maxConcurrent": state.limit,
        "queued": state.queue.len(),
    }));
    error
}

fn drain_queue(state: &mut RuntimeState) {
    while state.active < state.limit && !state.queue.is_empty() {
        let entry = state.queue.pop_front().expect("queue entry");
        if Instant::now() >= entry.deadline {
            let _ = entry.tx.send(Err((
                429,
                format!(
                    "远程节点繁忙：{}/{} 正在运行，{} 个排队",
                    state.active,
                    state.limit,
                    state.queue.len()
                ),
                Some(json!({
                    "active": state.active,
                    "maxConcurrent": state.limit,
                    "queued": state.queue.len(),
                })),
            )));
            continue;
        }
        if entry.tx.send(Ok(())).is_ok() {
            state.active += 1;
        }
    }
}

pub(crate) struct RemoteLease {
    workspace_id: String,
    queued_ms: u64,
    released: bool,
}

impl RemoteLease {
    pub(crate) fn queued_ms(&self) -> u64 {
        self.queued_ms
    }

    pub(crate) fn add_queued_ms(&mut self, extra: u64) {
        self.queued_ms = self.queued_ms.saturating_add(extra);
    }

    pub(crate) fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        let mut runtime = lock_runtime();
        if let Some(state) = runtime.get_mut(&self.workspace_id) {
            state.active = state.active.saturating_sub(1);
            drain_queue(state);
        }
    }
}

impl Drop for RemoteLease {
    fn drop(&mut self) {
        self.release();
    }
}

/// Acquire one execution slot for a workspace; waiting calls are FIFO and bounded.
pub(crate) async fn acquire_remote_slot(
    workspace_id: &str,
    max_concurrent: Option<&Value>,
    queue_timeout_ms: Option<f64>,
) -> ApiResult<RemoteLease> {
    let next_limit = normalize_limit(max_concurrent);
    let wait_ms = queue_timeout_ms
        .filter(|value| value.is_finite())
        .map(|value| value.clamp(0.0, 600_000.0).round() as u64)
        .unwrap_or(30_000);
    let queued_at = Instant::now();
    let (rx, entry_id) = {
        let mut runtime = lock_runtime();
        let state = runtime
            .entry(workspace_id.to_string())
            .or_insert_with(RuntimeState::new);
        if next_limit > state.limit {
            state.limit = next_limit;
            drain_queue(state);
        } else {
            state.limit = next_limit;
        }
        if state.active < state.limit {
            state.active += 1;
            return Ok(RemoteLease {
                workspace_id: workspace_id.to_string(),
                queued_ms: 0,
                released: false,
            });
        }
        if wait_ms == 0 {
            return Err(busy_error(workspace_id, state));
        }
        let (tx, rx) = oneshot::channel();
        let id = NEXT_QUEUE_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        state.queue.push_back(QueueEntry {
            id,
            tx,
            deadline: queued_at + Duration::from_millis(wait_ms),
        });
        (rx, id)
    };
    let deadline = queued_at + Duration::from_millis(wait_ms);
    let mut rx = rx;
    let result = tokio::select! {
        message = &mut rx => Some(message),
        _ = tokio::time::sleep_until(deadline.into()) => None,
    };
    match result {
        Some(Ok(Ok(()))) => Ok(RemoteLease {
            workspace_id: workspace_id.to_string(),
            queued_ms: queued_at.elapsed().as_millis() as u64,
            released: false,
        }),
        Some(Ok(Err((status, message, details)))) => {
            let mut error = ApiError::new(status, "REMOTE_NODE_BUSY", message);
            error.body.details = details;
            Err(error)
        }
        Some(Err(_)) => Err(ApiError::new(408, "CANCELLED", "等待远程节点时已取消")),
        None => {
            let mut runtime = lock_runtime();
            if let Some(state) = runtime.get_mut(workspace_id)
                && let Some(index) = state.queue.iter().position(|entry| entry.id == entry_id)
            {
                state.queue.remove(index);
                return Err(busy_error(workspace_id, state));
            }
            drop(runtime);
            match rx.try_recv() {
                Ok(Ok(())) => Ok(RemoteLease {
                    workspace_id: workspace_id.to_string(),
                    queued_ms: queued_at.elapsed().as_millis() as u64,
                    released: false,
                }),
                Ok(Err((status, message, details))) => {
                    let mut error = ApiError::new(status, "REMOTE_NODE_BUSY", message);
                    error.body.details = details;
                    Err(error)
                }
                Err(oneshot::error::TryRecvError::Closed) => {
                    Err(ApiError::new(408, "CANCELLED", "等待远程节点时已取消"))
                }
                Err(oneshot::error::TryRecvError::Empty) => {
                    Err(ApiError::new(408, "CANCELLED", "等待远程节点时已取消"))
                }
            }
        }
    }
}

pub(crate) fn begin_remote_activity(
    workspace_id: &str,
    kind: &str,
    background: bool,
    job_id: Option<&str>,
    role: Option<&str>,
) -> Value {
    let run_id = format!("rr_{}", uuid::Uuid::new_v4());
    let kind_clean = truncate_utf16(kind.trim(), 32);
    let mut activity = Map::new();
    activity.insert("id".into(), json!(run_id));
    activity.insert(
        "kind".into(),
        json!(if kind_clean.is_empty() {
            "exec"
        } else {
            kind_clean.as_str()
        }),
    );
    activity.insert("background".into(), json!(background));
    activity.insert("startedAt".into(), json!(now_ms()));
    if let Some(job_id) = job_id.filter(|value| !value.is_empty()) {
        activity.insert("jobId".into(), json!(truncate_utf16(job_id, 80)));
    }
    if let Some(role) = role.filter(|value| !value.is_empty()) {
        activity.insert("role".into(), json!(truncate_utf16(role, 40)));
    }
    let activity = Value::Object(activity);
    let mut runtime = lock_runtime();
    let state = runtime
        .entry(workspace_id.to_string())
        .or_insert_with(RuntimeState::new);
    state.current.push(activity.clone());
    activity
}

pub(crate) fn finish_remote_activity(workspace_id: &str, run_id: &str, result: &Value) -> Value {
    let mut runtime = lock_runtime();
    let state = runtime
        .entry(workspace_id.to_string())
        .or_insert_with(RuntimeState::new);
    let activity = state
        .current
        .iter()
        .position(|item| item.get("id").and_then(Value::as_str) == Some(run_id))
        .map(|index| state.current.remove(index));
    let finished_at = now_ms();
    let started_at = activity
        .as_ref()
        .and_then(|item| item.get("startedAt"))
        .and_then(Value::as_i64)
        .unwrap_or(finished_at);
    let mut summary = Map::new();
    summary.insert("id".into(), json!(run_id));
    let kind = result
        .get("kind")
        .and_then(Value::as_str)
        .or_else(|| {
            activity
                .as_ref()
                .and_then(|item| item.get("kind"))
                .and_then(Value::as_str)
        })
        .unwrap_or("exec");
    summary.insert("kind".into(), json!(kind));
    let background = result
        .get("background")
        .map(|value| js_truthy(Some(value)))
        .unwrap_or_else(|| {
            activity
                .as_ref()
                .and_then(|item| item.get("background"))
                .map(|value| js_truthy(Some(value)))
                .unwrap_or(false)
        });
    summary.insert("background".into(), json!(background));
    summary.insert("startedAt".into(), json!(started_at));
    summary.insert("finishedAt".into(), json!(finished_at));
    summary.insert(
        "durationMs".into(),
        json!((finished_at - started_at).max(0)),
    );
    summary.insert(
        "ok".into(),
        json!(
            result
                .get("ok")
                .map(|value| js_truthy(Some(value)))
                .unwrap_or(false)
        ),
    );
    let exit_code = result
        .get("exitCode")
        .and_then(Value::as_i64)
        .filter(|value| (i32::MIN as i64..=i32::MAX as i64).contains(value));
    summary.insert(
        "exitCode".into(),
        exit_code.map_or(Value::Null, |value| json!(value)),
    );
    summary.insert(
        "timedOut".into(),
        json!(
            result
                .get("timedOut")
                .map(|value| js_truthy(Some(value)))
                .unwrap_or(false)
        ),
    );
    summary.insert(
        "truncated".into(),
        json!(
            result
                .get("truncated")
                .map(|value| js_truthy(Some(value)))
                .unwrap_or(false)
        ),
    );
    let job_id = result
        .get("jobId")
        .filter(|value| js_truthy(Some(value)))
        .cloned()
        .or_else(|| {
            activity
                .as_ref()
                .and_then(|item| item.get("jobId"))
                .cloned()
        });
    if let Some(job_id) = job_id {
        summary.insert("jobId".into(), job_id);
    }
    if let Some(error) = result.get("error")
        && js_truthy(Some(error))
    {
        summary.insert("error".into(), json!(clean_text_value(Some(error), 200)));
    }
    let summary = Value::Object(summary);
    state.last_run = Some(summary.clone());
    state.recent.insert(0, summary.clone());
    state.recent.truncate(MAX_RECENT);
    summary
}

pub(crate) fn get_remote_health(workspace_id: &str) -> Value {
    let health = {
        let runtime = lock_runtime();
        runtime
            .get(workspace_id)
            .and_then(|state| state.health.clone())
    };
    match health {
        None => json!({"status": "unknown"}),
        Some(Value::Object(mut object)) => {
            let checked = object
                .get("checkedAt")
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN);
            let stale = (now_ms() as f64 - checked) > REMOTE_HEALTH_TTL_MS as f64;
            object.insert("stale".into(), json!(stale));
            Value::Object(object)
        }
        Some(other) => other,
    }
}

pub(crate) fn is_remote_health_fresh(health: &Value) -> bool {
    let status = health.get("status").and_then(Value::as_str);
    if !matches!(status, Some("healthy" | "unhealthy")) {
        return false;
    }
    let Some(checked) = health
        .get("checkedAt")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
    else {
        return false;
    };
    (now_ms() as f64 - checked) <= REMOTE_HEALTH_TTL_MS as f64
}

pub(crate) fn set_remote_health(workspace_id: &str, health: &Value) -> Value {
    let status = match health.get("status").and_then(Value::as_str) {
        Some("healthy") => "healthy",
        Some("unhealthy") => "unhealthy",
        _ if health.get("ok").is_some_and(|value| js_truthy(Some(value))) => "healthy",
        _ => "unhealthy",
    };
    let checked_at = js_number_value(health.get("checkedAt"))
        .filter(|value| value.is_finite())
        .unwrap_or_else(|| now_ms() as f64);
    let latency_ms = js_number_value(health.get("latencyMs"))
        .filter(|value| value.is_finite())
        .map(|value| value.max(0.0).round() as i64);
    let mut record = Map::new();
    record.insert("status".into(), json!(status));
    record.insert("checkedAt".into(), json_number(checked_at));
    record.insert(
        "latencyMs".into(),
        latency_ms.map_or(Value::Null, |value| json!(value)),
    );
    for (key, max) in [("hostname", 120usize), ("kernel", 120usize)] {
        let value = health.get(key);
        if js_truthy(value) {
            record.insert(key.into(), json!(clean_text_value(value, max)));
        }
    }
    for key in [
        "cpus",
        "load1",
        "load5",
        "load15",
        "diskFreeBytes",
        "diskTotalBytes",
        "diskFreePct",
    ] {
        if let Some(value) = js_number_value(health.get(key))
            && value.is_finite()
        {
            record.insert(key.into(), json_number(value));
        }
    }
    if let Some(Value::Object(map)) = health.get("capabilities") {
        let mut capabilities = Map::new();
        for (key, value) in map.iter().take(40) {
            let clean_key = clean_text_value(Some(&json!(key)), 40);
            let clean_value = clean_text_value(Some(value), 240);
            capabilities.insert(clean_key, json!(clean_value));
        }
        record.insert("capabilities".into(), Value::Object(capabilities));
    }
    for (key, max) in [("error", 240usize), ("failureKind", 32usize)] {
        let value = health.get(key);
        if js_truthy(value) {
            record.insert(key.into(), json!(clean_text_value(value, max)));
        }
    }
    let record = Value::Object(record);
    let mut runtime = lock_runtime();
    let state = runtime
        .entry(workspace_id.to_string())
        .or_insert_with(RuntimeState::new);
    state.health = Some(record.clone());
    let mut response = record;
    if let Value::Object(map) = &mut response {
        map.insert("stale".into(), json!(false));
    }
    response
}

pub(crate) fn remote_runtime_status(workspace: &Value) -> Value {
    let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
    let limit = normalize_limit(workspace.get("maxConcurrent"));
    let runtime = lock_runtime();
    let state = runtime.get(id);
    let active = state.map(|value| value.active).unwrap_or(0);
    let queued = state.map(|value| value.queue.len()).unwrap_or(0);
    let current = state.map(|value| value.current.clone()).unwrap_or_default();
    let last_run = state.and_then(|value| value.last_run.clone());
    let mut status = Map::new();
    status.insert("busy".into(), json!(active >= limit));
    status.insert("active".into(), json!(active));
    status.insert("maxConcurrent".into(), json!(limit));
    status.insert("queued".into(), json!(queued));
    status.insert("current".into(), Value::Array(current));
    if let Some(last_run) = last_run {
        status.insert("lastRun".into(), last_run);
    }
    Value::Object(status)
}

pub(crate) fn decorate_remote_workspace(workspace: &Value) -> Value {
    let mut decorated = workspace.as_object().cloned().unwrap_or_default();
    decorated.insert("runtime".into(), remote_runtime_status(workspace));
    let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
    decorated.insert("health".into(), get_remote_health(id));
    Value::Object(decorated)
}

#[cfg(test)]
pub(crate) fn reset_remote_runtime() {
    lock_runtime().clear();
}

#[cfg(test)]
static TEST_RUNTIME_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

#[cfg(test)]
pub(crate) async fn lock_test_runtime() -> tokio::sync::MutexGuard<'static, ()> {
    TEST_RUNTIME_LOCK.lock().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn health_records_normalize_cache_and_expire() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        assert_eq!(get_remote_health("rw_a"), json!({"status": "unknown"}));
        let stored = set_remote_health(
            "rw_a",
            &json!({
                "status": "healthy",
                "latencyMs": 12.6,
                "hostname": " box\n",
                "kernel": "Linux 6",
                "cpus": "8",
                "load1": 0.5,
                "load5": null,
                "diskFreeBytes": 1024,
                "capabilities": {"node": "/usr/bin/node", "git": "/usr/bin/git"},
                "extra": "ignored"
            }),
        );
        assert_eq!(stored["status"], "healthy");
        assert_eq!(stored["latencyMs"], 13);
        assert_eq!(stored["hostname"], "box");
        assert_eq!(stored["cpus"], 8);
        assert_eq!(stored["load5"], 0);
        assert_eq!(stored["capabilities"]["node"], "/usr/bin/node");
        assert!(stored.get("extra").is_none());
        assert_eq!(stored["stale"], false);
        assert!(is_remote_health_fresh(&stored));
        let fetched = get_remote_health("rw_a");
        assert_eq!(fetched["status"], "healthy");
        assert_eq!(fetched["stale"], false);
        let stale = set_remote_health(
            "rw_a",
            &json!({"ok": false, "error": "boom", "failureKind": "network", "checkedAt": 1}),
        );
        assert_eq!(stale["status"], "unhealthy");
        assert!(!is_remote_health_fresh(&get_remote_health("rw_a")));
        reset_remote_runtime();
    }

    #[tokio::test]
    async fn slots_queue_fifo_and_enforce_limits() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let mut first = acquire_remote_slot("rw_slots", Some(&json!(1)), Some(100.0))
            .await
            .unwrap();
        let status = remote_runtime_status(&json!({"id": "rw_slots", "maxConcurrent": 1}));
        assert_eq!(status["busy"], true);
        assert_eq!(status["active"], 1);
        let busy = acquire_remote_slot("rw_slots", Some(&json!(1)), Some(0.0))
            .await
            .err()
            .unwrap();
        assert_eq!(busy.status.as_u16(), 429);
        assert_eq!(busy.body.code.as_deref(), Some("REMOTE_NODE_BUSY"));
        let timed_out = acquire_remote_slot("rw_slots", Some(&json!(1)), Some(30.0))
            .await
            .err()
            .unwrap();
        assert_eq!(timed_out.status.as_u16(), 429);
        first.release();
        let second = acquire_remote_slot("rw_slots", Some(&json!(2)), Some(100.0))
            .await
            .unwrap();
        let status = remote_runtime_status(&json!({"id": "rw_slots", "maxConcurrent": 2}));
        assert_eq!(status["active"], 1);
        assert_eq!(status["maxConcurrent"], 2);
        drop(second);
        assert_eq!(
            remote_runtime_status(&json!({"id": "rw_slots"})).get("active"),
            Some(&json!(0))
        );
        reset_remote_runtime();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn waiting_slots_are_admitted_when_a_slot_releases() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let holder = acquire_remote_slot("rw_wait", Some(&json!(1)), Some(1000.0))
            .await
            .unwrap();
        let waiting = tokio::spawn(async move {
            acquire_remote_slot("rw_wait", Some(&json!(1)), Some(3000.0)).await
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        let status = remote_runtime_status(&json!({"id": "rw_wait", "maxConcurrent": 1}));
        assert_eq!(status["queued"], 1);
        drop(holder);
        let lease = waiting.await.unwrap().unwrap();
        assert!(lease.queued_ms() >= 30);
        drop(lease);
        reset_remote_runtime();
    }

    #[tokio::test]
    async fn activity_records_last_run_without_command_bodies() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let activity = begin_remote_activity("rw_activity", "exec", false, None, Some("build"));
        let summary = finish_remote_activity(
            "rw_activity",
            activity["id"].as_str().unwrap(),
            &json!({"ok": false, "exitCode": 7, "timedOut": false, "truncated": false, "error": "failed"}),
        );
        assert_eq!(summary["ok"], false);
        assert_eq!(summary["exitCode"], 7);
        let status = remote_runtime_status(&json!({"id": "rw_activity", "maxConcurrent": 1}));
        assert_eq!(status["lastRun"]["id"], summary["id"]);
        assert_eq!(status["lastRun"]["ok"], false);
        assert!(status["lastRun"].get("command").is_none());
        assert_eq!(status["current"], json!([]));
        reset_remote_runtime();
    }
}
