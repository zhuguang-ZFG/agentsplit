//! Observability metrics and eval snapshots from audit, delegation archive and remote jobs.
use crate::{
    ApiError, ApiResult, AppState,
    audit::read_audit_log,
    routes::Query,
    session_usage::{js_number, resolve_path},
};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::Path,
    sync::{Arc, LazyLock},
};

const MAX_SNAPSHOTS: usize = 50;
const MAX_DELEGATION_PROJECT_RECORDS: usize = 100;
const REMOTE_JOBS_LIMIT: usize = 200;

static CONTROL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\x00-\x1f\x7f]").expect("control pattern"));
static ANSI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\u{001B}|\u{009B})[\[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u{0007})|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))")
        .expect("ansi pattern")
});
static CONTROL_CLEAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\u{009f}]").expect("clean control pattern")
});
static CONTROL_TEST_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\u{009f}]").expect("control test")
});

fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn clean_text(value: &str, max: usize) -> String {
    if value.is_empty() {
        return String::new();
    }
    let text = ANSI_RE.replace_all(value, "");
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.replace(['\u{2028}', '\u{2029}'], "\n");
    let text = CONTROL_CLEAN_RE.replace_all(&text, "");
    text.chars().take(max).collect()
}

fn is_absolute_project(text: &str) -> bool {
    let path = Path::new(text);
    path.is_absolute() || (cfg!(windows) && (text.starts_with('/') || text.starts_with('\\')))
}

fn resolve_absolute_project(raw: &str) -> String {
    let text = raw;
    if text.is_empty() || !is_absolute_project(text) {
        return String::new();
    }
    resolve_path(Path::new(text)).to_string_lossy().to_string()
}

fn archive_key(project: &str) -> String {
    let resolved = resolve_path(Path::new(project))
        .to_string_lossy()
        .to_string();
    let text = if cfg!(windows) {
        resolved.to_lowercase()
    } else {
        resolved
    };
    let trimmed = text.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        text
    } else {
        trimmed.to_string()
    }
}

fn to_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(f64::from(u8::from(*flag))),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            if text.is_empty() {
                Some(0.0)
            } else {
                text.trim().parse::<f64>().ok()
            }
        }
        _ => None,
    }
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    to_number(value).filter(|number| number.is_finite())
}

fn parse_js_number(text: &str) -> f64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn limit_of(value: Option<&str>, fallback: usize, max: usize) -> usize {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return fallback;
    };
    let parsed = parse_js_number(value);
    if parsed.is_finite() && parsed.fract() == 0.0 {
        (parsed as i64).clamp(1, max as i64) as usize
    } else {
        fallback
    }
}

fn optional_string(value: Option<&str>, max: usize) -> String {
    value.unwrap_or("").trim().chars().take(max).collect()
}

fn group_counts(items: &[Value], key: impl Fn(&Value) -> String) -> Value {
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    for item in items {
        let raw = key(item);
        let value = if raw.is_empty() {
            "unknown"
        } else {
            raw.as_str()
        };
        *counts.entry(value.to_string()).or_default() += 1;
    }
    let mut object = Map::new();
    for (key, count) in counts {
        object.insert(key, json!(count));
    }
    Value::Object(object)
}

fn safe_ratio(ok: usize, total: usize) -> Value {
    if total == 0 {
        Value::Null
    } else {
        json!(((ok as f64 / total as f64) * 1000.0).round() / 10.0)
    }
}

fn percentile(values: &[f64], p: f64) -> Value {
    if values.is_empty() {
        return Value::Null;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|left, right| left.total_cmp(right));
    let index = (((p / 100.0) * sorted.len() as f64).ceil() - 1.0)
        .max(0.0)
        .min((sorted.len() - 1) as f64) as usize;
    js_number(sorted[index])
}

fn mean_rounded(values: &[f64]) -> Value {
    if values.is_empty() {
        Value::Null
    } else {
        let sum: f64 = values.iter().sum();
        json!((sum / values.len() as f64).round() as i64)
    }
}

struct DelegationMetrics {
    total: usize,
    ok: usize,
    failed: usize,
    outcomes: Value,
    avg_elapsed_ms: Value,
    success_rate_pct: Value,
}

impl DelegationMetrics {
    fn empty() -> Self {
        Self {
            total: 0,
            ok: 0,
            failed: 0,
            outcomes: json!({}),
            avg_elapsed_ms: Value::Null,
            success_rate_pct: Value::Null,
        }
    }
    fn value(&self) -> Value {
        json!({
            "total": self.total,
            "ok": self.ok,
            "failed": self.failed,
            "outcomes": self.outcomes,
            "avgElapsedMs": self.avg_elapsed_ms,
            "successRatePct": self.success_rate_pct,
        })
    }
}

fn delegation_metrics(home: &Path, project: &str) -> DelegationMetrics {
    let fallback = DelegationMetrics::empty();
    if project.is_empty() {
        return fallback;
    }
    let Ok(text) = fs::read_to_string(home.join("delegation-archive.json")) else {
        return fallback;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return fallback;
    };
    let Some(projects) = parsed.get("projects").and_then(Value::as_object) else {
        return fallback;
    };
    let key = archive_key(project);
    let Some(entry) = projects.get(&key) else {
        return fallback;
    };
    if !entry.is_object() {
        return fallback;
    }
    let Some(project_path) = entry.get("projectPath").and_then(Value::as_str) else {
        return fallback;
    };
    let project_path = project_path.trim();
    if project_path.is_empty()
        || project_path.chars().count() > 4096
        || !is_absolute_project(project_path)
        || CONTROL_TEST_RE.is_match(project_path)
        || archive_key(project_path) != key
    {
        return fallback;
    }
    let mut records: Vec<Value> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    for raw in entry
        .get("records")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if !raw.is_object() {
            continue;
        }
        let prompt = raw.get("prompt").and_then(Value::as_str).unwrap_or("");
        if prompt.is_empty() || clean_text(prompt, 6000).trim().is_empty() {
            continue;
        }
        let Some(raw_project) = raw.get("projectPath").and_then(Value::as_str) else {
            continue;
        };
        let raw_project = raw_project.trim();
        if raw_project.is_empty()
            || raw_project.chars().count() > 4096
            || !is_absolute_project(raw_project)
            || CONTROL_TEST_RE.is_match(raw_project)
        {
            continue;
        }
        let id = {
            let raw_id = raw.get("id").and_then(Value::as_str).unwrap_or("");
            let cleaned = clean_text(raw_id, 128).trim().to_string();
            if cleaned.is_empty() {
                uuid::Uuid::new_v4().to_string()
            } else {
                cleaned
            }
        };
        if !ids.insert(id) {
            continue;
        }
        let outcome = {
            let raw_outcome = raw.get("outcome").and_then(Value::as_str).unwrap_or("");
            let cleaned = clean_text(raw_outcome, 40).trim().to_string();
            if cleaned.is_empty() {
                "unknown".to_string()
            } else {
                cleaned
            }
        };
        let elapsed = finite_number(raw.get("elapsedMs"))
            .map(|number| number.max(0.0).trunc() as i64)
            .unwrap_or(0);
        let ok = raw.get("ok") == Some(&Value::Bool(true));
        records.push(json!({"ok": ok, "outcome": outcome, "elapsedMs": elapsed}));
        if records.len() >= MAX_DELEGATION_PROJECT_RECORDS {
            break;
        }
    }
    let ok_count = records
        .iter()
        .filter(|item| item["ok"] == true || item["outcome"] == "idle")
        .count();
    let elapsed: Vec<f64> = records
        .iter()
        .filter_map(|item| finite_number(item.get("elapsedMs")))
        .collect();
    DelegationMetrics {
        total: records.len(),
        ok: ok_count,
        failed: records.len() - ok_count,
        outcomes: group_counts(&records, |item| {
            item.get("outcome")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        }),
        avg_elapsed_ms: mean_rounded(&elapsed),
        success_rate_pct: safe_ratio(ok_count, records.len()),
    }
}

fn valid_job_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("rj_") else {
        return false;
    };
    (8..=80).contains(&rest.len())
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn read_job_record(file: &Path, id: &str) -> Option<Value> {
    let pending_path = {
        let mut name = file.as_os_str().to_os_string();
        name.push(".pending");
        std::path::PathBuf::from(name)
    };
    if pending_path.exists()
        && let Ok(text) = fs::read_to_string(&pending_path)
        && let Ok(pending) = serde_json::from_str::<Value>(&text)
        && pending.get("id").and_then(Value::as_str) == Some(id)
        && matches!(
            pending.get("status").and_then(Value::as_str),
            Some("done" | "failed" | "cancelled" | "timeout")
        )
    {
        return Some(pending);
    }
    let text = fs::read_to_string(file).ok()?;
    serde_json::from_str(&text).ok()
}

fn remote_job_metrics(home: &Path) -> Value {
    let default =
        json!({"total": 0, "byStatus": {}, "avgDurationMs": Value::Null, "failureKinds": {}});
    let root = home.join("remote-jobs");
    let Ok(entries) = fs::read_dir(&root) else {
        return default;
    };
    let mut names: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let base = name.strip_suffix(".pending").unwrap_or(&name);
        names.insert(base.to_string());
    }
    let mut jobs: Vec<Value> = Vec::new();
    for name in names {
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if !valid_job_id(id) {
            continue;
        }
        let file = root.join(&name);
        let Some(mut job) = read_job_record(&file, id) else {
            continue;
        };
        if !job.is_object() || job.get("id").and_then(Value::as_str) != Some(id) {
            continue;
        }
        let status_raw = job.get("status").and_then(Value::as_str).unwrap_or("");
        let status = if status_raw == "running" || status_raw == "cancelling" {
            "interrupted"
        } else {
            status_raw
        };
        job["status"] = json!(status);
        jobs.push(job);
    }
    jobs.sort_by(|left, right| {
        let left = finite_number(left.get("startedAt")).unwrap_or(0.0);
        let right = finite_number(right.get("startedAt")).unwrap_or(0.0);
        right.total_cmp(&left)
    });
    jobs.truncate(REMOTE_JOBS_LIMIT);
    let finished: Vec<Value> = jobs
        .iter()
        .filter(|job| {
            matches!(
                job.get("status").and_then(Value::as_str),
                Some("done" | "failed" | "timeout" | "cancelled")
            )
        })
        .cloned()
        .collect();
    let durations: Vec<f64> = finished
        .iter()
        .filter_map(|job| finite_number(job.get("durationMs")))
        .collect();
    let failed_jobs: Vec<Value> = finished
        .iter()
        .filter(|job| job.get("status").and_then(Value::as_str) != Some("done"))
        .cloned()
        .collect();
    json!({
        "total": jobs.len(),
        "byStatus": group_counts(&jobs, |job| job.get("status").and_then(Value::as_str).unwrap_or("").to_string()),
        "avgDurationMs": mean_rounded(&durations),
        "failureKinds": group_counts(&failed_jobs, |job| {
            let kind = job.get("failureKind").and_then(Value::as_str).unwrap_or("");
            if kind.is_empty() {
                job.get("status").and_then(Value::as_str).unwrap_or("").to_string()
            } else {
                kind.to_string()
            }
        }),
    })
}

pub(crate) async fn build_agent_metrics(
    home: &Path,
    project_path: &str,
    limit: Option<f64>,
) -> ApiResult<Value> {
    let project = resolve_absolute_project(project_path);
    let cap = match limit.filter(|value| value.is_finite()) {
        Some(number) => (number.trunc() as i64).clamp(10, 1000) as usize,
        None => 500,
    };
    let entries = read_audit_log(home, None, None, None, Some(cap)).await;
    let by_result = group_counts(&entries, |entry| {
        entry
            .get("result")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    });
    let by_actor = group_counts(&entries, |entry| {
        entry
            .get("actor")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    });
    let by_route = group_counts(&entries, |entry| {
        entry
            .get("route")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    });
    let durations: Vec<f64> = entries
        .iter()
        .filter_map(|entry| to_number(entry.get("durationMs")))
        .filter(|value| value.is_finite())
        .collect();
    let failed: Vec<&Value> = entries
        .iter()
        .filter(|entry| {
            matches!(
                entry.get("result").and_then(Value::as_str),
                Some("error" | "denied")
            )
        })
        .collect();
    let mcp_writes = entries
        .iter()
        .filter(|entry| {
            entry.get("actor").and_then(Value::as_str) == Some("mcp")
                && entry.get("method").and_then(Value::as_str) != Some("GET")
        })
        .count();
    let remote_calls: Vec<&Value> = entries
        .iter()
        .filter(|entry| {
            entry
                .get("route")
                .and_then(Value::as_str)
                .is_some_and(|route| route.starts_with("/api/remote-"))
        })
        .collect();
    let remote_failures: Vec<&&Value> = remote_calls
        .iter()
        .filter(|entry| entry.get("result").and_then(Value::as_str) != Some("ok"))
        .collect();
    let top_failures: Vec<Value> = failed
        .iter()
        .take(10)
        .map(|entry| {
            json!({
                "route": entry.get("route").cloned().unwrap_or(Value::Null),
                "status": entry.get("status").cloned().unwrap_or(Value::Null),
                "result": entry.get("result").cloned().unwrap_or(Value::Null),
                "summary": entry.get("summary").and_then(Value::as_str).unwrap_or(""),
            })
        })
        .collect();
    let delegation = delegation_metrics(home, &project);
    let remote_jobs = remote_job_metrics(home);
    let remote_success = safe_ratio(
        remote_calls.len().saturating_sub(remote_failures.len()),
        remote_calls.len(),
    );
    let mcp_total = entries
        .iter()
        .filter(|entry| entry.get("actor").and_then(Value::as_str) == Some("mcp"))
        .count();
    let mcp_ok = entries
        .iter()
        .filter(|entry| {
            entry.get("actor").and_then(Value::as_str) == Some("mcp")
                && entry.get("result").and_then(Value::as_str) == Some("ok")
        })
        .count();
    Ok(json!({
        "generatedAt": iso_now(),
        "projectPath": if project.is_empty() { Value::Null } else { json!(project) },
        "audit": {
            "total": entries.len(),
            "byResult": by_result,
            "byActor": by_actor,
            "byRoute": by_route,
            "mcpWriteCalls": mcp_writes,
            "failedOrDenied": failed.len(),
            "avgDurationMs": mean_rounded(&durations),
            "p95DurationMs": percentile(&durations, 95.0),
            "topFailures": top_failures,
        },
        "remote": {
            "calls": remote_calls.len(),
            "failures": remote_failures.len(),
            "successRatePct": remote_success,
        },
        "delegation": delegation.value(),
        "remoteJobs": remote_jobs,
        "scores": {
            "remoteSuccessRatePct": remote_success,
            "delegationSuccessRatePct": delegation.success_rate_pct,
            "mcpSuccessRatePct": safe_ratio(mcp_ok, mcp_total),
        },
    }))
}

fn snapshot_spec(home: &Path) -> StoreSpec {
    let mut spec = StoreSpec::new(
        home.join("eval-snapshots.json"),
        json!({"version": 1, "snapshots": []}),
    );
    spec.version = Some(1);
    spec.validate = Some(Arc::new(|value| {
        let object = value
            .as_object()
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "评测快照文件结构不合法"))?;
        let snapshots = object
            .get("snapshots")
            .and_then(Value::as_array)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "评测快照文件结构不合法"))?;
        let mut kept: Vec<Value> = snapshots
            .iter()
            .filter(|item| {
                item.as_object()
                    .is_some_and(|object| object.get("id").is_some_and(Value::is_string))
            })
            .cloned()
            .collect();
        let keep = kept.len().saturating_sub(MAX_SNAPSHOTS);
        if keep > 0 {
            kept.drain(..keep);
        }
        Ok(json!({"version": 1, "snapshots": kept}))
    }));
    spec
}

fn snapshot_store(home: &Path) -> ApiResult<JsonStore> {
    JsonStore::new(snapshot_spec(home)).map_err(ApiError::from)
}

fn read_snapshots(home: &Path) -> ApiResult<Vec<Value>> {
    let store = snapshot_store(home)?;
    let data = store.read()?;
    Ok(data
        .get("snapshots")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

pub(crate) async fn save_eval_snapshot(
    home: &Path,
    name: &str,
    project_path: &str,
    pretty: bool,
) -> ApiResult<Value> {
    let metrics = build_agent_metrics(home, project_path, None).await?;
    let replaced: String = CONTROL_RE
        .replace_all(name.trim(), " ")
        .chars()
        .take(120)
        .collect();
    let clean_name = if replaced.is_empty() {
        format!("snapshot-{}", iso_now())
    } else {
        replaced
    };
    let snapshot = json!({
        "id": format!("ev_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
        "name": clean_name,
        "createdAt": iso_now(),
        "projectPath": metrics.get("projectPath").cloned().unwrap_or(Value::Null),
        "pretty": pretty,
        "summary": {
            "auditTotal": metrics["audit"]["total"],
            "failedOrDenied": metrics["audit"]["failedOrDenied"],
            "mcpSuccessRatePct": metrics["scores"]["mcpSuccessRatePct"],
            "remoteSuccessRatePct": metrics["scores"]["remoteSuccessRatePct"],
            "delegationSuccessRatePct": metrics["scores"]["delegationSuccessRatePct"],
            "remoteJobsTotal": metrics["remoteJobs"]["total"],
        },
        "metrics": metrics,
    });
    let home_owned = home.to_path_buf();
    let snapshot_owned = snapshot.clone();
    tokio::task::spawn_blocking(move || -> ApiResult<()> {
        let store = snapshot_store(&home_owned)?;
        store.update(|mut current| {
            let snapshots = current["snapshots"].as_array_mut().unwrap();
            snapshots.push(snapshot_owned);
            let keep = snapshots.len().saturating_sub(MAX_SNAPSHOTS);
            if keep > 0 {
                snapshots.drain(..keep);
            }
            Ok(current)
        })?;
        Ok(())
    })
    .await??;
    Ok(json!({"ok": true, "snapshot": snapshot}))
}

pub(crate) async fn list_eval_snapshots(home: &Path, limit: usize) -> ApiResult<Value> {
    let cap = if limit == 0 { 20 } else { limit }.clamp(1, MAX_SNAPSHOTS);
    let home_owned = home.to_path_buf();
    let mut snapshots = tokio::task::spawn_blocking(move || read_snapshots(&home_owned)).await??;
    let keep = snapshots.len().saturating_sub(cap);
    if keep > 0 {
        snapshots.drain(..keep);
    }
    snapshots.reverse();
    Ok(json!({"ok": true, "snapshots": snapshots}))
}

pub(crate) async fn compare_eval_snapshots(
    home: &Path,
    base_id: &str,
    target_id: &str,
) -> ApiResult<Value> {
    let home_owned = home.to_path_buf();
    let snapshots = tokio::task::spawn_blocking(move || read_snapshots(&home_owned)).await??;
    let find = |id: &str| {
        snapshots
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
            .cloned()
    };
    let (Some(base), Some(target)) = (find(base_id), find(target_id)) else {
        return Err(ApiError::new(404, "SNAPSHOT_NOT_FOUND", "评测快照不存在"));
    };
    let keys = [
        "auditTotal",
        "failedOrDenied",
        "mcpSuccessRatePct",
        "remoteSuccessRatePct",
        "delegationSuccessRatePct",
        "remoteJobsTotal",
    ];
    let mut delta = Map::new();
    for key in keys {
        let number = |snapshot: &Value| -> Option<f64> {
            snapshot
                .get("summary")
                .and_then(|summary| summary.get(key))
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
        };
        let value = match (number(&base), number(&target)) {
            (Some(before), Some(after)) => {
                let rounded = ((after - before) * 10.0 + 0.5).floor() / 10.0;
                js_number(rounded)
            }
            _ => Value::Null,
        };
        delta.insert(key.to_string(), value);
    }
    let describe = |snapshot: &Value| {
        let mut object = Map::new();
        for key in ["id", "name", "createdAt"] {
            if let Some(value) = snapshot.get(key).filter(|value| !value.is_null()) {
                object.insert(
                    match key {
                        "createdAt" => "at".to_string(),
                        other => other.to_string(),
                    },
                    value.clone(),
                );
            }
        }
        Value::Object(object)
    };
    Ok(json!({
        "ok": true,
        "base": describe(&base),
        "target": describe(&target),
        "delta": Value::Object(delta),
    }))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let home = &state.config.home;
    match path {
        "/api/agent-metrics" => {
            if *method != Method::GET {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            let project = query
                .get("path")
                .filter(|value| !value.is_empty())
                .or_else(|| query.get("projectPath"))
                .map(String::as_str)
                .unwrap_or("");
            let limit = limit_of(query.get("limit").map(String::as_str), 500, 1000);
            build_agent_metrics(home, project, Some(limit as f64)).await
        }
        "/api/agent-metrics/snapshots" => match method.as_str() {
            "POST" => {
                let name = body.get("name").and_then(Value::as_str).unwrap_or("");
                let project = body
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .or_else(|| body.get("projectPath").and_then(Value::as_str))
                    .unwrap_or("");
                let pretty = body.get("pretty") == Some(&Value::Bool(true));
                save_eval_snapshot(home, name, project, pretty).await
            }
            "GET" => {
                let limit = limit_of(query.get("limit").map(String::as_str), 20, 50);
                list_eval_snapshots(home, limit).await
            }
            _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        },
        "/api/agent-metrics/compare" => {
            if *method != Method::GET {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            let q = |key: &str| query.get(key).map(String::as_str).unwrap_or("");
            let base_id = {
                let raw = if q("a").is_empty() { q("base") } else { q("a") };
                optional_string(Some(raw), 80)
            };
            let target_id = {
                let raw = if q("b").is_empty() {
                    q("target")
                } else {
                    q("b")
                };
                optional_string(Some(raw), 80)
            };
            if base_id.is_empty() || target_id.is_empty() {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    "需要 a 与 b 两个快照 ID",
                ));
            }
            compare_eval_snapshots(home, &base_id, &target_id).await
        }
        _ => Err(ApiError::not_found()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_audit(home: &Path, entries: &[Value]) {
        let file = home.join("audit.jsonl");
        let mut output = fs::File::create(file).unwrap();
        for entry in entries {
            writeln!(output, "{}", entry).unwrap();
        }
    }

    fn temp_home(temp: &tempfile::TempDir) -> std::path::PathBuf {
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        home
    }

    #[tokio::test]
    async fn aggregates_audit_delegation_remote_jobs_and_scores() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp_home(&temp);
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let project_text = project.to_string_lossy().to_string();

        write_audit(
            &home,
            &[
                json!({"actor":"ui","method":"GET","route":"/api/state","status":200,"result":"ok","durationMs":10}),
                json!({"actor":"mcp","method":"POST","route":"/api/verify","status":200,"result":"ok","durationMs":30}),
                json!({"actor":"mcp","method":"GET","route":"/api/state","status":200,"result":"ok","durationMs":20}),
                json!({"actor":"ui","method":"POST","route":"/api/remote-exec","status":500,"result":"error","durationMs":40,"summary":"boom"}),
                json!({"actor":"ui","method":"GET","route":"/api/remote-jobs","status":403,"result":"denied"}),
                json!({"actor":"ui","method":"POST","route":"/api/verify","status":200,"result":"ok","durationMs":100}),
            ],
        );
        let key = archive_key(&project_text);
        fs::write(
            home.join("delegation-archive.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "revision": 1,
                "projects": {
                    key: {
                        "projectPath": project_text,
                        "records": [
                            {"id": "d1", "prompt": "do work", "projectPath": project_text, "outcome": "idle", "ok": false, "elapsedMs": 100},
                            {"id": "d2", "prompt": "do more", "projectPath": project_text, "outcome": "completed", "ok": true, "elapsedMs": 300},
                            {"id": "d1", "prompt": "duplicate", "projectPath": project_text, "outcome": "idle", "ok": true, "elapsedMs": 1},
                            {"id": "d3", "prompt": "", "projectPath": project_text, "outcome": "idle", "ok": true, "elapsedMs": 1},
                        ],
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let jobs = home.join("remote-jobs");
        fs::create_dir_all(&jobs).unwrap();
        fs::write(
            jobs.join("rj_abcdefgh1.json"),
            serde_json::to_vec(
                &json!({"id":"rj_abcdefgh1","status":"done","durationMs":250,"startedAt":3}),
            )
            .unwrap(),
        )
        .unwrap();
        fs::write(
            jobs.join("rj_abcdefgh2.json"),
            serde_json::to_vec(&json!({"id":"rj_abcdefgh2","status":"failed","durationMs":150,"startedAt":2,"failureKind":"ssh"})).unwrap(),
        )
        .unwrap();
        fs::write(
            jobs.join("rj_abcdefgh3.json"),
            serde_json::to_vec(&json!({"id":"rj_abcdefgh3","status":"running","startedAt":1}))
                .unwrap(),
        )
        .unwrap();
        fs::write(jobs.join("not-a-job.json"), "{}").unwrap();

        let metrics = build_agent_metrics(&home, &project_text, Some(500.0))
            .await
            .unwrap();
        assert_eq!(metrics["projectPath"], project_text);
        assert_eq!(metrics["audit"]["total"], 6);
        assert_eq!(metrics["audit"]["byResult"]["ok"], 4);
        assert_eq!(metrics["audit"]["byResult"]["error"], 1);
        assert_eq!(metrics["audit"]["byResult"]["denied"], 1);
        assert_eq!(metrics["audit"]["byActor"]["mcp"], 2);
        assert_eq!(metrics["audit"]["mcpWriteCalls"], 1);
        assert_eq!(metrics["audit"]["failedOrDenied"], 2);
        assert_eq!(metrics["audit"]["avgDurationMs"], 40);
        // durations [10,30,20,40,100] sorted [10,20,30,40,100]; ceil(0.95*5)-1 = 4 -> 100
        assert_eq!(metrics["audit"]["p95DurationMs"], 100);
        let failures = metrics["audit"]["topFailures"].as_array().unwrap();
        assert_eq!(failures.len(), 2);
        assert_eq!(failures[1]["route"], "/api/remote-exec");
        assert_eq!(failures[1]["summary"], "boom");

        assert_eq!(metrics["remote"]["calls"], 2);
        assert_eq!(metrics["remote"]["failures"], 2);
        assert_eq!(metrics["remote"]["successRatePct"], 0.0);

        assert_eq!(metrics["delegation"]["total"], 2);
        assert_eq!(metrics["delegation"]["ok"], 2);
        assert_eq!(metrics["delegation"]["failed"], 0);
        assert_eq!(metrics["delegation"]["outcomes"]["idle"], 1);
        assert_eq!(metrics["delegation"]["outcomes"]["completed"], 1);
        assert_eq!(metrics["delegation"]["avgElapsedMs"], 200);
        assert_eq!(metrics["delegation"]["successRatePct"], 100.0);

        assert_eq!(metrics["remoteJobs"]["total"], 3);
        assert_eq!(metrics["remoteJobs"]["byStatus"]["done"], 1);
        assert_eq!(metrics["remoteJobs"]["byStatus"]["failed"], 1);
        assert_eq!(metrics["remoteJobs"]["byStatus"]["interrupted"], 1);
        assert_eq!(metrics["remoteJobs"]["avgDurationMs"], 200);
        assert_eq!(metrics["remoteJobs"]["failureKinds"]["ssh"], 1);

        assert_eq!(metrics["scores"]["remoteSuccessRatePct"], 0.0);
        assert_eq!(metrics["scores"]["delegationSuccessRatePct"], 100.0);
        assert_eq!(metrics["scores"]["mcpSuccessRatePct"], 100.0);

        // Relative / missing project keeps projectPath null and zero delegation.
        let generic = build_agent_metrics(&home, "relative/path", None)
            .await
            .unwrap();
        assert_eq!(generic["projectPath"], Value::Null);
        assert_eq!(generic["delegation"]["total"], 0);
        assert_eq!(generic["remoteJobs"]["total"], 3);
    }

    #[tokio::test]
    async fn saves_lists_and_compares_snapshots() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp_home(&temp);
        write_audit(
            &home,
            &[
                json!({"actor":"ui","method":"GET","route":"/api/state","status":200,"result":"ok","durationMs":10}),
                json!({"actor":"ui","method":"POST","route":"/api/x","status":500,"result":"error","durationMs":20}),
            ],
        );
        let first = save_eval_snapshot(&home, "  first\nsnapshot  ", "", false)
            .await
            .unwrap();
        assert_eq!(first["ok"], true);
        assert!(first["snapshot"]["id"].as_str().unwrap().starts_with("ev_"));
        assert_eq!(first["snapshot"]["name"], "first snapshot");
        assert_eq!(first["snapshot"]["summary"]["auditTotal"], 2);
        assert_eq!(first["snapshot"]["summary"]["failedOrDenied"], 1);
        assert_eq!(first["snapshot"]["pretty"], false);

        let unnamed = save_eval_snapshot(&home, "   ", "", true).await.unwrap();
        assert!(
            unnamed["snapshot"]["name"]
                .as_str()
                .unwrap()
                .starts_with("snapshot-")
        );

        // Add more audit failures, then snapshot again to see deltas.
        write_audit(
            &home,
            &[
                json!({"actor":"ui","method":"GET","route":"/api/state","status":200,"result":"ok","durationMs":10}),
                json!({"actor":"ui","method":"POST","route":"/api/x","status":500,"result":"error","durationMs":20}),
                json!({"actor":"mcp","method":"POST","route":"/api/verify","status":200,"result":"ok","durationMs":30}),
                json!({"actor":"ui","method":"POST","route":"/api/y","status":500,"result":"error","durationMs":40}),
            ],
        );
        let second = save_eval_snapshot(&home, "second", "", false)
            .await
            .unwrap();

        let listed = list_eval_snapshots(&home, 20).await.unwrap();
        let snapshots = listed["snapshots"].as_array().unwrap();
        assert_eq!(snapshots.len(), 3);
        assert_eq!(snapshots[0]["name"], "second");
        assert_eq!(snapshots[1]["name"], unnamed["snapshot"]["name"]);

        let compared = compare_eval_snapshots(
            &home,
            first["snapshot"]["id"].as_str().unwrap(),
            second["snapshot"]["id"].as_str().unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(compared["ok"], true);
        assert_eq!(compared["delta"]["auditTotal"], 2);
        assert_eq!(compared["delta"]["failedOrDenied"], 1);
        assert_eq!(compared["delta"]["remoteJobsTotal"], 0);
        assert_eq!(compared["delta"]["mcpSuccessRatePct"], Value::Null);
        assert_eq!(compared["base"]["name"], "first snapshot");
        assert_eq!(compared["target"]["name"], "second");

        let missing = compare_eval_snapshots(&home, "ev_missing", "ev_x").await;
        let error = missing.unwrap_err();
        assert_eq!(error.status.as_u16(), 404);
        assert_eq!(error.body.code.as_deref(), Some("SNAPSHOT_NOT_FOUND"));

        let limited = list_eval_snapshots(&home, 1).await.unwrap();
        assert_eq!(limited["snapshots"].as_array().unwrap().len(), 1);
        assert_eq!(limited["snapshots"][0]["name"], "second");

        // Corrupt JSON is quarantined and replaced by defaults.
        fs::write(home.join("eval-snapshots.json"), "{not json").unwrap();
        let recovered = list_eval_snapshots(&home, 20).await.unwrap();
        assert_eq!(recovered["snapshots"], json!([]));
        let quarantined = fs::read_dir(&home).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("eval-snapshots.json.corrupt-")
        });
        assert!(quarantined);
    }
}
