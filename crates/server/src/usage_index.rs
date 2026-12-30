//! Session usage index cache (`session-usage-index.json`).
//!
//! Legacy reference: `src/usage-index.js` (cache storage, reuse and merge rules).
use crate::session_usage::{js_number, resolve_path};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;
use std::sync::Arc;

pub(crate) const USAGE_INDEX_VERSION: u32 = 1;
pub(crate) const USAGE_INDEX_FILE: &str = "session-usage-index.json";
pub(crate) const USAGE_INDEX_MAX_ENTRIES: usize = 500;
pub(crate) const USAGE_INDEX_MAX_KEYS_PER_ENTRY: usize = 5000;
pub(crate) const MAX_INDEX_BYTES: usize = 8 * 1024 * 1024;
const MAX_ENTRY_ROWS: usize = 5000;
const MAX_DEDUPE_KEY_LENGTH: usize = 600;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const USAGE_TOOLS: [&str; 4] = ["Claude", "Codex", "Pi", "OMP"];

fn empty_index() -> Value {
    json!({"version": USAGE_INDEX_VERSION, "revision": 0, "entries": {}})
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn valid_tool(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|tool| USAGE_TOOLS.contains(&tool))
}

fn safe_uint(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    if !number.is_finite() || number < 0.0 || number.fract() != 0.0 || number > MAX_SAFE_INTEGER {
        return None;
    }
    Some(number as u64)
}

fn finite_non_negative(value: &Value) -> Option<f64> {
    let number = value.as_f64()?;
    if number.is_finite() && number >= 0.0 {
        Some(number)
    } else {
        None
    }
}

fn normalize_row(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    if !valid_tool(raw.get("tool")?) {
        return None;
    }
    let tool = raw.get("tool")?.as_str()?.to_string();
    let id = raw.get("id")?.as_str()?.to_string();
    if id.encode_utf16().count() > 200 {
        return None;
    }
    let day = raw.get("day")?.as_str()?.to_string();
    if day.encode_utf16().count() > 20 {
        return None;
    }
    let model = raw.get("model")?.as_str()?.to_string();
    if model.encode_utf16().count() > 256 {
        return None;
    }
    let mut counts = Map::new();
    for field in [
        "input",
        "output",
        "cacheRead",
        "cacheWrite",
        "events",
        "reported",
        "estimated",
    ] {
        counts.insert(field.to_string(), json!(safe_uint(object.get(field)?)?));
    }
    let reported_usd = finite_non_negative(object.get("reportedUsd")?)?;
    let estimated_usd = finite_non_negative(object.get("estimatedUsd")?)?;
    Some(json!({
        "tool": tool,
        "id": id,
        "day": day,
        "model": model,
        "input": counts["input"],
        "output": counts["output"],
        "cacheRead": counts["cacheRead"],
        "cacheWrite": counts["cacheWrite"],
        "events": counts["events"],
        "reportedUsd": js_number(reported_usd),
        "estimatedUsd": js_number(estimated_usd),
        "reported": counts["reported"],
        "estimated": counts["estimated"],
    }))
}

fn normalize_entry(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    if !valid_tool(object.get("tool")?) {
        return None;
    }
    let tool = raw.get("tool")?.as_str()?.to_string();
    let size = safe_uint(object.get("size")?)?;
    let bytes_read = safe_uint(object.get("bytesRead")?)?;
    if bytes_read > size {
        return None;
    }
    let mtime_ms = object
        .get("mtimeMs")?
        .as_f64()
        .filter(|value| value.is_finite())?;
    let updated_at = object
        .get("updatedAt")?
        .as_f64()
        .filter(|value| value.is_finite())?;
    let truncated = bytes_read < size;
    if let Some(raw_truncated) = object.get("truncated")
        && raw_truncated.as_bool() != Some(truncated)
    {
        return None;
    }
    let raw_rows = object.get("rows")?.as_array()?;
    if raw_rows.len() > MAX_ENTRY_ROWS {
        return None;
    }
    let raw_keys = object.get("keys")?.as_array()?;
    if raw_keys.len() > USAGE_INDEX_MAX_KEYS_PER_ENTRY {
        return None;
    }
    let mut rows = Vec::with_capacity(raw_rows.len());
    for raw_row in raw_rows {
        let row = normalize_row(raw_row)?;
        if row.get("tool").and_then(Value::as_str) != Some(tool.as_str()) {
            return None;
        }
        rows.push(row);
    }
    let mut keys = Vec::with_capacity(raw_keys.len());
    for raw_key in raw_keys {
        let key = raw_key.as_str()?;
        if key.encode_utf16().count() > MAX_DEDUPE_KEY_LENGTH {
            return None;
        }
        keys.push(Value::String(key.to_string()));
    }
    Some(json!({
        "tool": tool,
        "size": size,
        "mtimeMs": mtime_ms,
        "bytesRead": bytes_read,
        "truncated": truncated,
        "rows": rows,
        "keys": keys,
        "updatedAt": updated_at,
    }))
}

fn normalize_index(raw: &Value) -> Result<Value, StoreError> {
    let Some(object) = raw.as_object() else {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "usage index 结构不合法",
        ));
    };
    if object.get("version").and_then(Value::as_u64) != Some(USAGE_INDEX_VERSION as u64)
        || !object.get("entries").is_some_and(Value::is_object)
    {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "usage index 结构不合法",
        ));
    }
    let revision = object.get("revision").and_then(safe_uint).unwrap_or(0);
    let mut entries = Map::new();
    if let Some(source) = object.get("entries").and_then(Value::as_object) {
        for (key, raw_entry) in source {
            if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                continue;
            }
            if key.bytes().any(|byte| byte.is_ascii_uppercase()) {
                continue;
            }
            if let Some(entry) = normalize_entry(raw_entry) {
                entries.insert(key.clone(), entry);
            }
        }
    }
    Ok(json!({"version": USAGE_INDEX_VERSION, "revision": revision, "entries": entries}))
}

pub(crate) fn usage_cache_key(tool: &str, file_path: &Path) -> String {
    let resolved = resolve_path(file_path).to_string_lossy().to_string();
    let canonical = if cfg!(windows) {
        resolved.to_lowercase()
    } else {
        resolved
    };
    let digest = Sha256::digest(format!("{tool}\0{canonical}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn is_usage_cache_reusable(
    entry: &Value,
    tool: &str,
    size: u64,
    mtime_ms: f64,
    limit: u64,
) -> bool {
    let Some(object) = entry.as_object() else {
        return false;
    };
    if object.get("tool").and_then(Value::as_str) != Some(tool) {
        return false;
    }
    let Some(entry_size) = object.get("size").and_then(safe_uint) else {
        return false;
    };
    let Some(entry_mtime) = object
        .get("mtimeMs")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
    else {
        return false;
    };
    let Some(bytes_read) = object.get("bytesRead").and_then(safe_uint) else {
        return false;
    };
    if entry_size != size || (entry_mtime - mtime_ms).abs() > 1e-3 || bytes_read > entry_size {
        return false;
    }
    if bytes_read == 0 && entry_size > 0 {
        return false;
    }
    if bytes_read > limit {
        return false;
    }
    let truncated = bytes_read < entry_size;
    if object.get("truncated").and_then(Value::as_bool) != Some(truncated) {
        return false;
    }
    if truncated && limit > bytes_read {
        return false;
    }
    true
}

pub(crate) fn cached_keys(entry: &Value) -> Vec<String> {
    entry
        .get("keys")
        .and_then(Value::as_array)
        .map(|keys| {
            keys.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn cached_rows(entry: &Value) -> Vec<Value> {
    entry
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub(crate) struct UsageIndex {
    store: JsonStore,
    index: Value,
    dirty: bool,
}

impl UsageIndex {
    pub(crate) fn open(config_dir: &Path) -> Option<Self> {
        if config_dir.as_os_str().is_empty() {
            return None;
        }
        let file = config_dir.join(USAGE_INDEX_FILE);
        if let Ok(metadata) = fs::symlink_metadata(&file)
            && (!metadata.is_file() || metadata.len() > MAX_INDEX_BYTES as u64)
        {
            let mut name = file
                .file_name()
                .map(|name| name.to_os_string())
                .unwrap_or_default();
            name.push(format!(".corrupt-{}", now_ms()));
            let _ = fs::rename(&file, config_dir.join(name));
        }
        let mut spec = StoreSpec::new(file, empty_index());
        spec.version = Some(USAGE_INDEX_VERSION);
        spec.max_bytes = MAX_INDEX_BYTES;
        spec.quarantine = true;
        spec.validate = Some(Arc::new(|raw| normalize_index(&raw)));
        let store = JsonStore::new(spec).ok()?;
        let index = store.read().ok()?;
        Some(Self {
            store,
            index,
            dirty: false,
        })
    }

    pub(crate) fn entry(&self, key: &str) -> Option<&Value> {
        self.index
            .get("entries")
            .and_then(|entries| entries.get(key))
    }

    pub(crate) fn set(&mut self, key: &str, raw_entry: Value) -> bool {
        if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return false;
        }
        let Some(next) = normalize_entry(&raw_entry) else {
            return false;
        };
        let previous = self
            .index
            .get("entries")
            .and_then(|entries| entries.get(key))
            .cloned();
        if let Some(previous) = previous.as_ref()
            && previous.get("size") == next.get("size")
            && previous.get("mtimeMs") == next.get("mtimeMs")
            && next["bytesRead"].as_u64() < previous["bytesRead"].as_u64()
        {
            return false;
        }
        let previous_updated = previous
            .as_ref()
            .and_then(|entry| entry.get("updatedAt"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let updated_at = (now_ms() as f64).max(previous_updated + 1.0);
        let mut normalized = next;
        if let Some(object) = normalized.as_object_mut() {
            object.insert("updatedAt".into(), js_number(updated_at));
            self.index
                .as_object_mut()
                .and_then(|index| index.get_mut("entries"))
                .and_then(Value::as_object_mut)
                .map(|entries| entries.insert(key.to_string(), normalized));
        }
        self.dirty = true;
        true
    }

    pub(crate) fn save(self) {
        if !self.dirty {
            return;
        }
        let incoming = self.index;
        let _ = self.store.update(move |current| {
            let current_revision = current.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let incoming_revision = incoming
                .get("revision")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let mut entries: Map<String, Value> = current
                .get("entries")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(incoming_entries) = incoming.get("entries").and_then(Value::as_object) {
                for (key, entry) in incoming_entries {
                    let previous_updated = entries
                        .get(key)
                        .and_then(|previous| previous.get("updatedAt"))
                        .and_then(Value::as_f64)
                        .unwrap_or(f64::NEG_INFINITY);
                    let next_updated = entry
                        .get("updatedAt")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    if next_updated >= previous_updated {
                        entries.insert(key.clone(), entry.clone());
                    }
                }
            }
            if entries.len() > USAGE_INDEX_MAX_ENTRIES {
                let mut keys: Vec<String> = entries.keys().cloned().collect();
                keys.sort_by(|left, right| {
                    let left_updated = entries[left]["updatedAt"].as_f64().unwrap_or(0.0);
                    let right_updated = entries[right]["updatedAt"].as_f64().unwrap_or(0.0);
                    right_updated
                        .partial_cmp(&left_updated)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                let mut capped = Map::new();
                for key in keys.into_iter().take(USAGE_INDEX_MAX_ENTRIES) {
                    if let Some(entry) = entries.get(&key) {
                        capped.insert(key, entry.clone());
                    }
                }
                entries = capped;
            }
            Ok(json!({
                "version": USAGE_INDEX_VERSION,
                "revision": current_revision.max(incoming_revision) + 1,
                "entries": entries,
            }))
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_reuse_and_never_shrinks_complete_entries() {
        let entry = json!({
            "tool": "Claude", "size": 100, "mtimeMs": 5, "bytesRead": 100,
            "truncated": false, "rows": [], "keys": [], "updatedAt": 1,
        });
        assert!(is_usage_cache_reusable(&entry, "Claude", 100, 5.0, 100));
        assert!(is_usage_cache_reusable(&entry, "Claude", 100, 5.0, 200));
        assert!(!is_usage_cache_reusable(&entry, "Claude", 100, 5.0, 50));
        assert!(!is_usage_cache_reusable(&entry, "Claude", 100, 6.0, 200));
        assert!(!is_usage_cache_reusable(&entry, "Codex", 100, 5.0, 200));
        let empty = json!({
            "tool": "Claude", "size": 0, "mtimeMs": 5, "bytesRead": 0,
            "truncated": false, "rows": [], "keys": [], "updatedAt": 1,
        });
        assert!(is_usage_cache_reusable(&empty, "Claude", 0, 5.0, 10));

        let temp = tempfile::tempdir().unwrap();
        let index_file = temp.path().join(USAGE_INDEX_FILE);
        let mut cache = UsageIndex::open(temp.path()).unwrap();
        let key = "a".repeat(64);
        let entry = json!({
            "tool": "Claude", "size": 400, "mtimeMs": 9, "bytesRead": 400,
            "truncated": false, "rows": [], "keys": [], "updatedAt": 0,
        });
        assert!(cache.set(&key, entry.clone()));
        let stamp = cache.entry(&key).unwrap()["updatedAt"].clone();
        assert!(!cache.set(
            &key,
            json!({
                "tool": "Claude", "size": 400, "mtimeMs": 9, "bytesRead": 100,
                "truncated": true, "rows": [], "keys": [], "updatedAt": 0,
            })
        ));
        assert_eq!(cache.entry(&key).unwrap()["bytesRead"], 400);
        assert_eq!(cache.entry(&key).unwrap()["updatedAt"], stamp);
        assert!(cache.set(
            &key,
            json!({
                "tool": "Claude", "size": 400, "mtimeMs": 9, "bytesRead": 400,
                "truncated": false, "rows": [], "keys": [], "updatedAt": 0,
            })
        ));
        assert_ne!(cache.entry(&key).unwrap()["updatedAt"], stamp);
        cache.save();
        let reloaded_store = UsageIndex::open(temp.path()).unwrap();
        assert_eq!(reloaded_store.index["revision"], 1);
        assert_eq!(reloaded_store.entry(&key).unwrap()["bytesRead"], 400);
        let _ = index_file;
    }
}
