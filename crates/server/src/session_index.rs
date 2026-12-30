//! Local cross-session recall index.
//!
//! Entries store only bounded, secret-redacted snippets so recall never needs
//! to re-read a transcript. Raw file paths are hashed; the index lives in one
//! AgentSplit config directory.
use crate::session_usage::js_number;
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const SESSION_INDEX_VERSION: u32 = 1;
pub(crate) const SESSION_INDEX_FILE: &str = "session-recall-index.json";
const SESSION_INDEX_MAX_ENTRIES: usize = 300;
const SESSION_INDEX_MAX_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const SESSION_INDEX_MAX_SNIPPETS: usize = 40;
pub(crate) const SESSION_INDEX_SNIPPET_CHARS: usize = 500;
pub(crate) const SESSION_INDEX_TOOLS: [&str; 4] = ["Claude", "Codex", "Pi", "OMP"];
const MAX_ID_LENGTH: usize = 200;
const MAX_PROJECT_LENGTH: usize = 2048;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn empty_index() -> Value {
    json!({"version": SESSION_INDEX_VERSION, "revision": 0, "entries": {}})
}

pub(crate) fn session_index_file(home: &Path) -> PathBuf {
    home.join(SESSION_INDEX_FILE)
}

fn canonical_path(value: &str) -> String {
    let resolved = crate::session_usage::resolve_path(Path::new(value));
    let text = resolved.to_string_lossy().to_string();
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

/// Cache key for one session file: sha256 over tool and canonical path.
pub(crate) fn session_entry_key(tool: &str, file_path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(tool.as_bytes());
    hasher.update(b"\0");
    hasher.update(canonical_path(file_path).as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// Comparable project key; entries of another project never match a recall.
pub(crate) fn session_project_key(value: &str) -> String {
    if value.is_empty() {
        return String::new();
    }
    canonical_path(value)
}

/// Continuation metadata for providers whose resume flag accepts this session id.
pub(crate) fn session_continuation(tool: &str, id: &str) -> Option<Value> {
    let agent = match tool {
        "Claude" => "claude",
        "Codex" => "codex",
        "Pi" => "pi",
        "OMP" => "omp",
        _ => return None,
    };
    if id.is_empty() {
        return None;
    }
    Some(json!({
        "supported": true,
        "agent": agent,
        "id": id,
        "source": format!("{agent}:history"),
    }))
}

fn is_object(value: &Value) -> bool {
    value.is_object()
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn safe_count(value: Option<&Value>) -> Option<u64> {
    let number = finite_number(value)?;
    if number < 0.0 || number.fract() != 0.0 || number > MAX_SAFE_INTEGER {
        return None;
    }
    Some(number as u64)
}

fn text_length(value: &str) -> usize {
    value.encode_utf16().count()
}

fn normalize_snippet(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let role = object.get("role").and_then(Value::as_str)?;
    if role != "user" && role != "assistant" {
        return None;
    }
    let text = object.get("text").and_then(Value::as_str)?;
    let text: String = text.chars().take(SESSION_INDEX_SNIPPET_CHARS).collect();
    if text.is_empty() {
        return None;
    }
    let mut snippet = Map::new();
    snippet.insert("role".into(), Value::String(role.to_string()));
    snippet.insert("text".into(), Value::String(text));
    Some(Value::Object(snippet))
}

fn normalize_entry(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let tool = object.get("tool").and_then(Value::as_str)?;
    if !SESSION_INDEX_TOOLS.contains(&tool) {
        return None;
    }
    let id = object.get("id").and_then(Value::as_str)?;
    if id.is_empty() || text_length(id) > MAX_ID_LENGTH {
        return None;
    }
    let project = object.get("project").and_then(Value::as_str)?;
    if text_length(project) > MAX_PROJECT_LENGTH {
        return None;
    }
    let created_at = finite_number(object.get("createdAt"))?;
    let updated_at = finite_number(object.get("updatedAt"))?;
    if created_at < 0.0 || updated_at < 0.0 {
        return None;
    }
    let size = safe_count(object.get("size"))?;
    let bytes_read = safe_count(object.get("bytesRead"))?;
    if bytes_read > size {
        return None;
    }
    let mtime_ms = finite_number(object.get("mtimeMs"))?;
    let stored_at = finite_number(object.get("storedAt"))?;
    let truncated = bytes_read < size;
    if let Some(value) = object.get("truncated")
        && *value != Value::Bool(truncated)
    {
        return None;
    }
    let raw_snippets = object.get("snippets")?.as_array()?;
    if raw_snippets.len() > SESSION_INDEX_MAX_SNIPPETS {
        return None;
    }
    let mut snippets = Vec::with_capacity(raw_snippets.len());
    for raw in raw_snippets {
        snippets.push(normalize_snippet(raw)?);
    }
    let mut entry = Map::new();
    entry.insert("tool".into(), Value::String(tool.to_string()));
    entry.insert("id".into(), Value::String(id.to_string()));
    entry.insert("project".into(), Value::String(project.to_string()));
    entry.insert("createdAt".into(), js_number(created_at));
    entry.insert("updatedAt".into(), js_number(updated_at));
    entry.insert("size".into(), js_number(size as f64));
    entry.insert("mtimeMs".into(), js_number(mtime_ms));
    entry.insert("bytesRead".into(), js_number(bytes_read as f64));
    entry.insert("truncated".into(), Value::Bool(truncated));
    entry.insert("snippets".into(), Value::Array(snippets));
    entry.insert("storedAt".into(), js_number(stored_at));
    Some(Value::Object(entry))
}

fn normalize_index(value: &Value) -> Value {
    let mut index = empty_index();
    let Some(object) = value.as_object() else {
        return index;
    };
    let Some(raw_entries) = object.get("entries").and_then(Value::as_object) else {
        return index;
    };
    if let Some(revision) = safe_count(object.get("revision")) {
        index["revision"] = js_number(revision as f64);
    }
    let mut entries = Map::new();
    for (key, raw) in raw_entries {
        if key.len() != 64 || !key.chars().all(|ch| matches!(ch, '0'..='9' | 'a'..='f')) {
            continue;
        }
        if let Some(entry) = normalize_entry(raw) {
            entries.insert(key.clone(), entry);
        }
    }
    index["entries"] = Value::Object(entries);
    index
}

fn cap_entries(mut index: Value) -> Value {
    let Some(entries) = index.get("entries").and_then(Value::as_object) else {
        return index;
    };
    if entries.len() <= SESSION_INDEX_MAX_ENTRIES {
        return index;
    }
    let mut keys: Vec<(String, f64)> = entries
        .iter()
        .map(|(key, entry)| {
            (
                key.clone(),
                entry
                    .get("updatedAt")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0),
            )
        })
        .collect();
    keys.sort_by(|left, right| {
        right
            .1
            .partial_cmp(&left.1)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut capped = Map::new();
    for (key, _) in keys.into_iter().take(SESSION_INDEX_MAX_ENTRIES) {
        if let Some(entry) = entries.get(&key) {
            capped.insert(key, entry.clone());
        }
    }
    if let Some(object) = index.as_object_mut() {
        object.insert("entries".into(), Value::Object(capped));
    }
    index
}

fn validate_index(value: Value) -> agentsplit_persistence::Result<Value> {
    if !is_object(&value)
        || value.get("version").and_then(Value::as_u64) != Some(SESSION_INDEX_VERSION as u64)
        || !value.get("entries").is_some_and(Value::is_object)
    {
        return Err(StoreError::new(
            "STORE_CORRUPT",
            500,
            "会话召回索引结构不合法",
        ));
    }
    Ok(normalize_index(&value))
}

fn index_store(file: PathBuf) -> Result<JsonStore, StoreError> {
    let mut spec = StoreSpec::new(file, empty_index());
    spec.version = Some(SESSION_INDEX_VERSION);
    spec.quarantine = false;
    spec.max_bytes = SESSION_INDEX_MAX_BYTES;
    spec.validate = Some(Arc::new(validate_index));
    JsonStore::new(spec)
}

fn is_store_corruption(error: &StoreError) -> bool {
    matches!(
        error.code,
        "STORE_CORRUPT" | "STORE_VERSION_AHEAD" | "STORE_TOO_LARGE"
    )
}

fn quarantine_index_file(file: &Path) {
    let target = PathBuf::from(format!("{}.corrupt-{}", file.to_string_lossy(), now_ms()));
    let _ = fs::rename(file, target);
}

fn guard_index_file(file: &Path) -> Result<(), StoreError> {
    match fs::metadata(file) {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.len() > SESSION_INDEX_MAX_BYTES as u64 {
                quarantine_index_file(file);
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn read_index_file(file: &Path) -> Result<Value, StoreError> {
    guard_index_file(file)?;
    let store = index_store(file.to_path_buf())?;
    match store.read() {
        Ok(value) => Ok(value),
        Err(error) if is_store_corruption(&error) => {
            quarantine_index_file(file);
            Ok(empty_index())
        }
        Err(error) => Err(error),
    }
}

fn update_index_file(
    file: &Path,
    merge: impl Fn(Value) -> Result<Value, StoreError> + Send + Sync + 'static,
) -> Result<Value, StoreError> {
    guard_index_file(file)?;
    let store = index_store(file.to_path_buf())?;
    match store.update(&merge) {
        Ok(value) => Ok(value),
        Err(error) if matches!(error.code, "STORE_CORRUPT" | "STORE_VERSION_AHEAD") => {
            quarantine_index_file(file);
            let fallback = merge(empty_index())?;
            store.write(fallback)
        }
        Err(error) => Err(error),
    }
}

/// Merge `incoming` into the on-disk index and write it atomically under the file lock.
pub(crate) fn save_session_index(file: &Path, incoming: &Value) -> Result<Value, StoreError> {
    let incoming = normalize_index(incoming);
    update_index_file(file, move |current| {
        let mut entries = current
            .get("entries")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let incoming_entries = incoming
            .get("entries")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (key, entry) in incoming_entries {
            let previous = entries.get(&key);
            let previous_size = previous
                .and_then(|value| value.get("size"))
                .and_then(Value::as_f64);
            let previous_mtime = previous
                .and_then(|value| value.get("mtimeMs"))
                .and_then(Value::as_f64);
            let previous_bytes = previous
                .and_then(|value| value.get("bytesRead"))
                .and_then(Value::as_f64);
            let entry_size = entry.get("size").and_then(Value::as_f64);
            let entry_mtime = entry.get("mtimeMs").and_then(Value::as_f64);
            let entry_bytes = entry.get("bytesRead").and_then(Value::as_f64);
            if previous.is_some()
                && entry_size == previous_size
                && entry_mtime == previous_mtime
                && entry_bytes < previous_bytes
            {
                continue;
            }
            let entry_updated = entry
                .get("updatedAt")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let previous_updated = previous
                .and_then(|value| value.get("updatedAt"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            if previous.is_none() || entry_updated >= previous_updated {
                entries.insert(key, entry);
            }
        }
        let current_revision = current
            .get("revision")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let incoming_revision = incoming
            .get("revision")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let revision = current_revision.max(incoming_revision) + 1.0;
        let next = json!({
            "version": SESSION_INDEX_VERSION,
            "revision": js_number(revision),
            "entries": entries,
        });
        Ok(cap_entries(next))
    })
}

/// Per-request view of the recall index. `load()` is memoized, `set()` stores
/// one live-parsed entry without shrinking a newer read of the same file, and
/// `save()` merges into the file (skipped while clean).
pub(crate) struct SessionIndex {
    file: PathBuf,
    index: Option<Value>,
    dirty: bool,
}

impl SessionIndex {
    pub(crate) fn new(config_dir: &Path) -> Self {
        Self {
            file: session_index_file(config_dir),
            index: None,
            dirty: false,
        }
    }

    pub(crate) fn load(&mut self) -> Result<&Value, StoreError> {
        if self.index.is_none() {
            self.index = Some(read_index_file(&self.file)?);
        }
        Ok(self.index.as_ref().expect("index loaded"))
    }

    pub(crate) fn index(&self) -> Option<&Value> {
        self.index.as_ref()
    }

    /// Store one live-parsed entry. Returns true when the cache actually changed.
    pub(crate) fn set(&mut self, cache_key: &str, entry: Value) -> bool {
        if self.index.is_none() || !valid_entry_key(cache_key) {
            return false;
        }
        let Some(next) = normalize_entry(&entry) else {
            return false;
        };
        let previous = self
            .index
            .as_ref()
            .and_then(|index| index.get("entries"))
            .and_then(|entries| entries.get(cache_key))
            .cloned();
        let previous_size = previous
            .as_ref()
            .and_then(|value| value.get("size"))
            .and_then(Value::as_f64);
        let previous_mtime = previous
            .as_ref()
            .and_then(|value| value.get("mtimeMs"))
            .and_then(Value::as_f64);
        let previous_bytes = previous
            .as_ref()
            .and_then(|value| value.get("bytesRead"))
            .and_then(Value::as_f64);
        let next_size = next.get("size").and_then(Value::as_f64);
        let next_mtime = next.get("mtimeMs").and_then(Value::as_f64);
        let next_bytes = next.get("bytesRead").and_then(Value::as_f64);
        if previous.is_some()
            && next_size == previous_size
            && next_mtime == previous_mtime
            && next_bytes < previous_bytes
        {
            return false;
        }
        let previous_stored = previous
            .as_ref()
            .and_then(|value| value.get("storedAt"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let stored_at = (now_ms() as f64).max(previous_stored + 1.0);
        let mut next = next;
        if let Some(object) = next.as_object_mut() {
            object.insert("storedAt".into(), js_number(stored_at));
        }
        if let Some(entries) = self
            .index
            .as_mut()
            .and_then(|index| index.get_mut("entries"))
            .and_then(Value::as_object_mut)
        {
            entries.insert(cache_key.to_string(), next);
        }
        self.dirty = true;
        true
    }

    pub(crate) fn save(&mut self) -> Result<Option<Value>, StoreError> {
        let Some(index) = self.index.clone() else {
            return Ok(None);
        };
        if !self.dirty {
            return Ok(None);
        }
        let merged = save_session_index(&self.file, &index)?;
        self.index = Some(merged.clone());
        self.dirty = false;
        Ok(Some(merged))
    }
}

fn valid_entry_key(key: &str) -> bool {
    key.len() == 64 && key.chars().all(|ch| matches!(ch, '0'..='9' | 'a'..='f'))
}

fn query_terms(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for raw in query
        .to_lowercase()
        .split(|ch: char| ch.is_whitespace() || ch == ',' || ch == ';')
    {
        let term = raw.trim();
        if term.is_empty() || !seen.insert(term.to_string()) {
            continue;
        }
        terms.push(term.to_string());
        if terms.len() >= 8 {
            break;
        }
    }
    terms
}

/// Search indexed snippets of one project. A session matches only when every
/// query term appears somewhere in its indexed snippets (AND semantics); the
/// returned snippets are the best-matching ones, recency breaking ties.
pub(crate) fn search_session_index(
    index: Option<&Value>,
    project: &str,
    tool: &str,
    query: &str,
    limit: usize,
    max_snippets: usize,
) -> (Vec<String>, Vec<Value>) {
    let terms = query_terms(query);
    let max = limit.clamp(1, 20);
    let snippet_max = max_snippets.clamp(1, 5);
    let Some(entries) = index
        .and_then(|index| index.get("entries"))
        .and_then(Value::as_object)
    else {
        return (terms, Vec::new());
    };
    if terms.is_empty() {
        return (terms, Vec::new());
    }
    let project_key = if project.is_empty() {
        String::new()
    } else {
        session_project_key(project)
    };
    let mut found: Vec<(f64, f64, Value)> = Vec::new();
    for (key, entry) in entries {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let entry_tool = object.get("tool").and_then(Value::as_str).unwrap_or("");
        if !tool.is_empty() && entry_tool != tool {
            continue;
        }
        let entry_project = object.get("project").and_then(Value::as_str).unwrap_or("");
        if !project_key.is_empty() && session_project_key(entry_project) != project_key {
            continue;
        }
        let Some(snippets) = object.get("snippets").and_then(Value::as_array) else {
            continue;
        };
        let haystacks: Vec<String> = snippets
            .iter()
            .map(|snippet| {
                snippet
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_lowercase()
            })
            .collect();
        if terms.iter().any(|term| {
            !haystacks
                .iter()
                .any(|haystack| haystack.contains(term.as_str()))
        }) {
            continue;
        }
        let scores: Vec<usize> = haystacks
            .iter()
            .map(|haystack| {
                terms
                    .iter()
                    .map(|term| haystack.match_indices(term.as_str()).count())
                    .sum()
            })
            .collect();
        let mut matched: Vec<(usize, usize, Value)> = snippets
            .iter()
            .enumerate()
            .filter(|(position, _)| scores[*position] > 0)
            .map(|(position, snippet)| (scores[position], position, snippet.clone()))
            .collect();
        matched.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| right.1.cmp(&left.1)));
        let matched_snippets: Vec<Value> = matched
            .into_iter()
            .take(snippet_max)
            .map(|(_, _, snippet)| snippet)
            .collect();
        let score: usize = scores.iter().sum();
        let mut output = object.clone();
        output.insert("key".into(), Value::String(key.clone()));
        output.insert("score".into(), js_number(score as f64));
        output.insert("snippets".into(), Value::Array(matched_snippets));
        let updated_at = object
            .get("updatedAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        found.push((score as f64, updated_at, Value::Object(output)));
    }
    found.sort_by(|left, right| {
        right
            .0
            .partial_cmp(&left.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                right
                    .1
                    .partial_cmp(&left.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    let entries = found
        .into_iter()
        .take(max)
        .map(|(_, _, value)| value)
        .collect();
    (terms, entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snippet(role: &str, text: &str) -> Value {
        json!({"role": role, "text": text})
    }

    fn entry(tool: &str, id: &str, project: &str, updated: f64, snippets: Vec<Value>) -> Value {
        json!({
            "tool": tool,
            "id": id,
            "project": project,
            "createdAt": 1,
            "updatedAt": updated,
            "size": 100,
            "mtimeMs": 1,
            "bytesRead": 50,
            "truncated": true,
            "snippets": snippets,
            "storedAt": 2,
        })
    }

    #[test]
    fn entry_keys_hash_tool_and_canonical_path() {
        let first = session_entry_key("Claude", "C:/Repo/./a.jsonl");
        let second = session_entry_key("Claude", "C:\\Repo\\a.jsonl");
        assert_eq!(first.len(), 64);
        if cfg!(windows) {
            assert_eq!(first, second);
        }
        assert_ne!(first, session_entry_key("Codex", "C:/Repo/a.jsonl"));
    }

    #[test]
    fn normalizes_entries_and_drops_invalid_keys() {
        let valid = entry("Pi", "s1", "C:/repo", 5.0, vec![snippet("user", "hello")]);
        let mut entries = Map::new();
        entries.insert("a".repeat(64), valid);
        entries.insert("short".into(), json!({}));
        let mut invalid = entry("Pi", "s2", "C:/repo", 5.0, vec![snippet("user", "x")]);
        invalid["bytesRead"] = json!(200);
        entries.insert("b".repeat(64), invalid);
        let index = normalize_index(&json!({"revision": 3, "entries": entries}));
        assert_eq!(index["revision"], 3);
        assert_eq!(index["entries"].as_object().unwrap().len(), 1);
    }

    #[test]
    fn search_requires_all_terms_and_ranks_snippets() {
        let key_a = "a".repeat(64);
        let key_b = "b".repeat(64);
        let mut entries = Map::new();
        entries.insert(
            key_a.clone(),
            entry(
                "Claude",
                "s1",
                "C:/repo",
                10.0,
                vec![
                    snippet("user", "fix the parser"),
                    snippet("assistant", "parser parser fixed"),
                    snippet("user", "unrelated"),
                ],
            ),
        );
        entries.insert(
            key_b.clone(),
            entry(
                "Codex",
                "s2",
                "C:/repo",
                20.0,
                vec![snippet("user", "fix only this")],
            ),
        );
        let index = json!({"version": 1, "revision": 1, "entries": entries});
        let (terms, found) = search_session_index(Some(&index), "C:/repo", "", "FIX parser", 8, 3);
        assert_eq!(terms, vec!["fix", "parser"]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["id"], "s1");
        assert_eq!(found[0]["score"], 5);
        assert_eq!(found[0]["snippets"].as_array().unwrap().len(), 2);
        assert_eq!(found[0]["snippets"][0]["text"], "parser parser fixed");

        let (_, wrong_project) =
            search_session_index(Some(&index), "C:/other", "", "fix parser", 8, 3);
        assert!(wrong_project.is_empty());

        let (_, filtered) =
            search_session_index(Some(&index), "C:/repo", "Codex", "fix parser", 8, 3);
        assert!(filtered.is_empty());
    }
}
