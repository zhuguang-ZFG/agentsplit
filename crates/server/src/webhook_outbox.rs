//! Durable webhook retry outbox stored in webhook-outbox.json.
use crate::webhook::send_webhook;
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use serde_json::{Map, Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex as AsyncMutex;

const VERSION: u32 = 1;
const MAX_ENTRIES: usize = 500;
const MAX_ATTEMPTS: i64 = 5;
const BASE_MS: i64 = 30_000;
const MAX_MS: i64 = 300_000;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const TEXT_LIMITS: [(&str, usize); 9] = [
    ("type", 60),
    ("paneId", 200),
    ("paneTitle", 300),
    ("agent", 200),
    ("projectPath", 2048),
    ("cwd", 2048),
    ("title", 160),
    ("body", 1000),
    ("timestamp", 64),
];
static DRAIN_LOCK: LazyLock<AsyncMutex<()>> = LazyLock::new(|| AsyncMutex::new(()));

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn file_path(home: &Path) -> PathBuf {
    home.join("webhook-outbox.json")
}

fn number_json(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64 {
        json!(value as i64)
    } else if value.is_finite() {
        json!(value)
    } else {
        Value::Null
    }
}

fn integer_value(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    if let Some(number) = value.as_i64() {
        return Some(number);
    }
    if let Some(number) = value.as_u64() {
        return i64::try_from(number).ok();
    }
    value
        .as_f64()
        .filter(|number| {
            number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64
        })
        .map(|number| number as i64)
}

fn safe_integer(value: Option<&Value>, minimum: i64, fallback: i64) -> i64 {
    match value.and_then(|value| value.as_f64()) {
        Some(number)
            if number.is_finite()
                && number.fract() == 0.0
                && number >= minimum as f64
                && number <= MAX_SAFE_INTEGER as f64 =>
        {
            number as i64
        }
        _ => fallback,
    }
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
}

fn sanitize_event(raw: &Value) -> Value {
    let mut event = Map::new();
    if raw.is_object() {
        for (key, limit) in TEXT_LIMITS {
            if let Some(text) = raw
                .get(key)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                event.insert(
                    key.to_string(),
                    json!(text.chars().take(limit).collect::<String>()),
                );
            }
        }
        if let Some(exit_code) = integer_value(raw.get("exitCode")) {
            event.insert("exitCode".into(), json!(exit_code));
        }
    }
    Value::Object(event)
}

fn normalize_entry(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?;
    let event = sanitize_event(object.get("event").unwrap_or(&Value::Null));
    let enqueued_at = finite_number(object.get("enqueuedAt")).unwrap_or(0.0);
    let attempts = safe_integer(object.get("attempts"), 0, 0);
    let max_attempts = safe_integer(object.get("maxAttempts"), 1, 1);
    let next_attempt_at = finite_number(object.get("nextAttemptAt")).unwrap_or(enqueued_at);
    let state = if object.get("state").and_then(Value::as_str) == Some("dead") {
        "dead"
    } else {
        "pending"
    };
    let last_error = object
        .get("lastError")
        .and_then(Value::as_str)
        .map(|text| text.chars().take(500).collect::<String>());
    let last_attempt_at = finite_number(object.get("lastAttemptAt"));
    let last_status = integer_value(object.get("lastStatus"));
    Some(json!({
        "id": id,
        "event": event,
        "enqueuedAt": number_json(enqueued_at),
        "attempts": attempts,
        "maxAttempts": max_attempts,
        "nextAttemptAt": number_json(next_attempt_at),
        "state": state,
        "lastError": last_error.map(Value::String).unwrap_or(Value::Null),
        "lastAttemptAt": last_attempt_at.map(number_json).unwrap_or(Value::Null),
        "lastStatus": last_status.map(|value| json!(value)).unwrap_or(Value::Null),
    }))
}

fn store_spec(home: &Path) -> StoreSpec {
    let mut spec = StoreSpec::new(
        file_path(home),
        json!({"version": 1, "revision": 0, "entries": []}),
    );
    spec.version = Some(VERSION);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|value| {
        let object = value
            .as_object()
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "outbox 结构不合法"))?;
        let entries = object
            .get("entries")
            .and_then(Value::as_array)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "outbox 结构不合法"))?;
        let normalized: Vec<Value> = entries.iter().filter_map(normalize_entry).collect();
        let keep = normalized.len().saturating_sub(MAX_ENTRIES);
        let entries: Vec<Value> = normalized.into_iter().skip(keep).collect();
        let revision = safe_integer(object.get("revision"), 0, 0);
        Ok(json!({"version": 1, "revision": revision, "entries": entries}))
    }));
    spec
}

fn quarantine(home: &Path) {
    let file = file_path(home);
    let stamp = chrono::Utc::now()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .replace([':', '.'], "-");
    let target = format!(
        "{}.corrupt-{}-{}",
        file.to_string_lossy(),
        stamp,
        std::process::id()
    );
    let _ = fs::rename(&file, target);
}

pub(crate) fn list_entries(home: &Path) -> Vec<Value> {
    let Ok(store) = JsonStore::new(store_spec(home)) else {
        return Vec::new();
    };
    match store.read() {
        Ok(value) => value["entries"].as_array().cloned().unwrap_or_default(),
        Err(error)
            if error.code == "STORE_CORRUPT"
                || error.code == "STORE_VERSION_AHEAD"
                || error.code == "STORE_TOO_LARGE" =>
        {
            quarantine(home);
            Vec::new()
        }
        Err(_) => Vec::new(),
    }
}

fn mutate<F>(home: &Path, change: F) -> Result<Value, StoreError>
where
    F: Fn(Value) -> Result<Value, StoreError>,
{
    let store = JsonStore::new(store_spec(home))?;
    match store.update(&change) {
        Ok(value) => Ok(value),
        Err(error) if error.code == "STORE_CORRUPT" || error.code == "STORE_VERSION_AHEAD" => {
            quarantine(home);
            store.update(&change)
        }
        Err(error) => Err(error),
    }
}

fn bump_revision(current: &mut Value) {
    let revision = current["revision"].as_i64().unwrap_or(0);
    current["revision"] = json!(revision + 1);
}

pub(crate) fn retry(home: &Path, id: &str) -> Result<Value, StoreError> {
    let at = now_ms();
    let id = id.to_string();
    let data = mutate(home, |mut current| {
        let Some(entries) = current["entries"].as_array_mut() else {
            return Ok(current);
        };
        if let Some(entry) = entries
            .iter_mut()
            .find(|entry| entry["id"].as_str() == Some(id.as_str()))
        {
            entry["state"] = json!("pending");
            entry["attempts"] = json!(0);
            entry["nextAttemptAt"] = number_json(at as f64);
            let stored = entry["maxAttempts"].as_i64().unwrap_or(0);
            let max_attempts = if stored == 0 {
                MAX_ATTEMPTS
            } else {
                stored.max(1)
            };
            entry["maxAttempts"] = json!(max_attempts);
            bump_revision(&mut current);
        }
        Ok(current)
    })?;
    let entry = data["entries"]
        .as_array()
        .and_then(|entries| {
            entries
                .iter()
                .find(|entry| entry["id"].as_str() == Some(id.as_str()))
        })
        .cloned();
    Ok(match entry {
        Some(entry) => json!({"retried": true, "entry": entry}),
        None => json!({"retried": false, "reason": "not-found"}),
    })
}

pub(crate) fn purge_dead(home: &Path) -> Result<Value, StoreError> {
    let removed = Arc::new(std::sync::atomic::AtomicI64::new(0));
    let removed_flag = removed.clone();
    mutate(home, move |mut current| {
        let before = current["entries"].as_array().map(Vec::len).unwrap_or(0);
        if let Some(entries) = current["entries"].as_array_mut() {
            entries.retain(|entry| entry["state"] != "dead");
        }
        let after = current["entries"].as_array().map(Vec::len).unwrap_or(0);
        let diff = before.saturating_sub(after) as i64;
        removed_flag.store(diff, Ordering::SeqCst);
        if diff > 0 {
            bump_revision(&mut current);
        }
        Ok(current)
    })?;
    Ok(json!({"removed": removed.load(Ordering::SeqCst)}))
}

fn backoff_delay_ms(attempts: i64) -> i64 {
    let count = attempts.max(1);
    let exponent = (count - 1).min(30) as u32;
    let delay = BASE_MS.saturating_mul(1i64 << exponent);
    delay.min(MAX_MS)
}

fn find_due(home: &Path) -> Option<Value> {
    let now = now_ms() as f64;
    list_entries(home).into_iter().find(|entry| {
        entry["state"] == "pending" && entry["nextAttemptAt"].as_f64().unwrap_or(0.0) <= now
    })
}

fn remove_entry(home: &Path, id: &str) {
    let id = id.to_string();
    let _ = mutate(home, move |mut current| {
        let before = current["entries"].as_array().map(Vec::len).unwrap_or(0);
        if let Some(entries) = current["entries"].as_array_mut() {
            entries.retain(|entry| entry["id"].as_str() != Some(id.as_str()));
        }
        let after = current["entries"].as_array().map(Vec::len).unwrap_or(0);
        if after != before {
            bump_revision(&mut current);
        }
        Ok(current)
    });
}

fn record_attempt(
    home: &Path,
    id: &str,
    attempt_at: i64,
    error_text: Option<String>,
    status: Option<i64>,
) -> bool {
    let became_dead = Arc::new(AtomicBool::new(false));
    let dead_flag = became_dead.clone();
    let id = id.to_string();
    let _ = mutate(home, move |mut current| {
        dead_flag.store(false, Ordering::SeqCst);
        let Some(entries) = current["entries"].as_array_mut() else {
            return Ok(current);
        };
        let Some(entry) = entries
            .iter_mut()
            .find(|entry| entry["id"].as_str() == Some(id.as_str()))
        else {
            return Ok(current);
        };
        if entry["state"] != "pending" {
            return Ok(current);
        }
        let attempts = entry["attempts"].as_i64().unwrap_or(0) + 1;
        let max_attempts = entry["maxAttempts"].as_i64().unwrap_or(1).max(1);
        entry["attempts"] = json!(attempts);
        entry["lastAttemptAt"] = number_json(attempt_at as f64);
        entry["lastError"] = match &error_text {
            Some(text) => json!(text),
            None => Value::Null,
        };
        entry["lastStatus"] = status.map(|value| json!(value)).unwrap_or(Value::Null);
        if attempts >= max_attempts {
            entry["state"] = json!("dead");
            dead_flag.store(true, Ordering::SeqCst);
        } else {
            let next = attempt_at.saturating_add(backoff_delay_ms(attempts));
            entry["nextAttemptAt"] = number_json(next as f64);
        }
        bump_revision(&mut current);
        Ok(current)
    });
    became_dead.load(Ordering::SeqCst)
}

fn bump_count(summary: &mut Value, key: &str) {
    let value = summary[key].as_i64().unwrap_or(0) + 1;
    summary[key] = json!(value);
}

/// Drain due pending entries using the given settings-shaped webhook config.
pub(crate) async fn drain_with(home: &Path, config: &Value) -> Value {
    let _guard = DRAIN_LOCK.lock().await;
    let mut summary = json!({
        "processed": 0,
        "delivered": 0,
        "failed": 0,
        "skipped": 0,
        "dead": 0,
    });
    loop {
        let home_step = home.to_path_buf();
        let due = match tokio::task::spawn_blocking(move || find_due(&home_step)).await {
            Ok(due) => due,
            Err(_) => break,
        };
        let Some(entry) = due else {
            break;
        };
        let id = entry["id"].as_str().unwrap_or("").to_string();
        let event = entry["event"].clone();
        let result = send_webhook(config, &event, None).await;
        bump_count(&mut summary, "processed");
        if result["ok"] == true {
            let home_remove = home.to_path_buf();
            let id_remove = id.clone();
            let _ =
                tokio::task::spawn_blocking(move || remove_entry(&home_remove, &id_remove)).await;
            bump_count(&mut summary, "delivered");
        } else if result
            .get("skipped")
            .is_some_and(crate::task_execution::js_truthy)
        {
            let attempt_at = now_ms();
            let reason: String = result["reason"]
                .as_str()
                .unwrap_or("skipped")
                .chars()
                .take(500)
                .collect();
            let home_attempt = home.to_path_buf();
            let id_attempt = id.clone();
            let became_dead = tokio::task::spawn_blocking(move || {
                record_attempt(&home_attempt, &id_attempt, attempt_at, Some(reason), None)
            })
            .await
            .unwrap_or(false);
            bump_count(&mut summary, "skipped");
            if became_dead {
                bump_count(&mut summary, "dead");
            }
        } else {
            let attempt_at = now_ms();
            let status = result.get("status").and_then(|value| {
                value
                    .as_i64()
                    .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
            });
            let error_text = match result.get("error").and_then(Value::as_str) {
                Some(text) if !text.is_empty() => text.to_string(),
                _ => match status {
                    Some(code) => format!("HTTP {code}"),
                    None => "未知错误".to_string(),
                },
            };
            let error_text: String = error_text.chars().take(500).collect();
            let home_attempt = home.to_path_buf();
            let id_attempt = id.clone();
            let became_dead = tokio::task::spawn_blocking(move || {
                record_attempt(
                    &home_attempt,
                    &id_attempt,
                    attempt_at,
                    Some(error_text),
                    status,
                )
            })
            .await
            .unwrap_or(false);
            bump_count(&mut summary, "failed");
            if became_dead {
                bump_count(&mut summary, "dead");
            }
        }
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_outbox(home: &Path, entries: Vec<Value>) {
        fs::write(
            file_path(home),
            serde_json::to_vec(&json!({"version": 1, "revision": 1, "entries": entries})).unwrap(),
        )
        .unwrap();
    }

    fn temp_home(temp: &tempfile::TempDir) -> PathBuf {
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        home
    }

    #[test]
    fn lists_normalizes_retries_and_purges_outbox_entries() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp_home(&temp);
        write_outbox(
            &home,
            vec![
                json!({
                    "id": "whk_dead",
                    "event": {"type": "test", "title": "dead", "body": "b", "extra": "dropped"},
                    "enqueuedAt": 1000,
                    "attempts": 5,
                    "maxAttempts": 5,
                    "nextAttemptAt": 1000,
                    "state": "dead",
                    "lastError": "timeout",
                    "lastAttemptAt": 2000,
                    "lastStatus": null,
                }),
                json!({
                    "id": "whk_live",
                    "event": {"type": "test", "title": "live"},
                    "enqueuedAt": 3000,
                    "attempts": 2,
                    "maxAttempts": 3,
                    "nextAttemptAt": 9999999999999.0,
                    "state": "pending",
                }),
                json!({"id": ""}),
            ],
        );
        let entries = list_entries(&home);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["event"]["extra"], Value::Null);
        assert_eq!(entries[0]["state"], "dead");
        assert_eq!(entries[1]["id"], "whk_live");

        let retried = retry(&home, "whk_dead").unwrap();
        assert_eq!(retried["retried"], true);
        assert_eq!(retried["entry"]["state"], "pending");
        assert_eq!(retried["entry"]["attempts"], 0);
        assert_eq!(retried["entry"]["maxAttempts"], 5);
        let missing = retry(&home, "whk_missing").unwrap();
        assert_eq!(missing["retried"], false);
        assert_eq!(missing["reason"], "not-found");
        let entries = list_entries(&home);
        assert!(entries.iter().all(|entry| entry["state"] == "pending"));

        // Make one entry dead again and purge it.
        let _ = mutate(&home, |mut current| {
            current["entries"][0]["state"] = json!("dead");
            Ok(current)
        });
        let purged = purge_dead(&home).unwrap();
        assert_eq!(purged["removed"], 1);
        assert_eq!(list_entries(&home).len(), 1);
        let purged_again = purge_dead(&home).unwrap();
        assert_eq!(purged_again["removed"], 0);
    }

    #[test]
    fn corrupt_outbox_is_quarantined_and_treated_as_empty() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp_home(&temp);
        fs::write(file_path(&home), "{not json").unwrap();
        assert!(list_entries(&home).is_empty());
        let quarantined = fs::read_dir(&home).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("webhook-outbox.json.corrupt-")
        });
        assert!(quarantined);
        assert!(
            !retry(&home, "whk_any").unwrap()["retried"]
                .as_bool()
                .unwrap_or(true)
        );
        let after = filename_entries(&home);
        assert!(after >= 2, "quarantined file plus new empty store: {after}");
        assert!(file_path(&home).exists());
    }

    fn filename_entries(home: &Path) -> usize {
        fs::read_dir(home).unwrap().flatten().count()
    }

    #[tokio::test]
    async fn drain_marks_skipped_entries_dead_after_max_attempts() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp_home(&temp);
        write_outbox(
            &home,
            vec![json!({
                "id": "whk_one",
                "event": {"type": "test", "title": "one"},
                "enqueuedAt": 1,
                "attempts": 0,
                "maxAttempts": 2,
                "nextAttemptAt": 1,
                "state": "pending",
            })],
        );
        let config = json!({"webhookEnabled": false, "webhookUrl": ""});
        let first = drain_with(&home, &config).await;
        assert_eq!(first["processed"], 1);
        assert_eq!(first["skipped"], 1);
        assert_eq!(first["dead"], 0);
        let entries = list_entries(&home);
        assert_eq!(entries[0]["attempts"], 1);
        assert_eq!(entries[0]["state"], "pending");
        assert_eq!(entries[0]["lastError"], "disabled");
        // Next attempt is backed off by 30s; force it due and drain again.
        let _ = mutate(&home, |mut current| {
            current["entries"][0]["nextAttemptAt"] = json!(1);
            Ok(current)
        });
        let second = drain_with(&home, &config).await;
        assert_eq!(second["processed"], 1);
        assert_eq!(second["skipped"], 1);
        assert_eq!(second["dead"], 1);
        let entries = list_entries(&home);
        assert_eq!(entries[0]["state"], "dead");
        assert_eq!(entries[0]["attempts"], 2);
        // No due entries left.
        let third = drain_with(&home, &config).await;
        assert_eq!(third["processed"], 0);
    }

    #[test]
    fn backoff_grows_and_caps() {
        assert_eq!(backoff_delay_ms(0), 30_000);
        assert_eq!(backoff_delay_ms(1), 30_000);
        assert_eq!(backoff_delay_ms(2), 60_000);
        assert_eq!(backoff_delay_ms(4), 240_000);
        assert_eq!(backoff_delay_ms(5), 300_000);
        assert_eq!(backoff_delay_ms(50), 300_000);
    }
}
