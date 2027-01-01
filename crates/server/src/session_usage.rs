//! Native local session usage collection for Claude, Codex, Pi/OMP and OpenCode.
//!
//! Mirrors the legacy aggregation contract without exposing transcript text:
//! only aggregated per-day/per-model token and cost rows leave this module.
use crate::usage_index::{
    USAGE_INDEX_MAX_KEYS_PER_ENTRY, UsageIndex, cached_keys, cached_rows, is_usage_cache_reusable,
    usage_cache_key,
};
use crate::{ApiError, ApiResult, AppState};
use chrono::{Datelike, Local, TimeZone};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

pub(crate) const MAX_SESSIONS: usize = 80;
const USAGE_FILE_BYTES: u64 = 2 * 1024 * 1024;
const USAGE_SCAN_BYTES: u64 = 32 * 1024 * 1024;
const MAX_MODEL_LENGTH: usize = 256;
const MAX_SESSION_FILES: usize = 500;
const MAX_DAY_DIR: usize = 500;
const MAX_CODEX_DAY_DIRS: usize = 120;
const MAX_META_BYTES: u64 = 512 * 1024;
const MAX_CLAUDE_HEAD_BYTES: u64 = 256 * 1024;
const PI_HEADER_BYTES: u64 = 16 * 1024;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const MAX_DATE_MS: f64 = 8.64e15;
const FILE_USAGE_TOOLS: [&str; 4] = ["Claude", "Codex", "Pi", "OMP"];
const EXCLUDED_USAGE_TOOLS: [&str; 1] = ["Embit"];

/// Environment inputs for locating local session history. Constructed once
/// from the process environment in production and directly in tests.
#[derive(Clone, Debug)]
pub struct SessionUsageEnv {
    home: PathBuf,
    claude_config_dir: Option<PathBuf>,
    codex_home: Option<PathBuf>,
    pi_coding_agent_dir: Option<PathBuf>,
    omp_profile: Option<String>,
    opencode_db: Option<PathBuf>,
    xdg_data_home: Option<PathBuf>,
}

impl SessionUsageEnv {
    pub fn from_process() -> Self {
        let home = std::env::var_os("USERPROFILE")
            .filter(|value| !value.is_empty())
            .or_else(|| std::env::var_os("HOME").filter(|value| !value.is_empty()))
            .map(PathBuf::from)
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        let path_from = |name: &str| {
            std::env::var_os(name)
                .filter(|value| !value.is_empty())
                .map(|value| resolve_path(&PathBuf::from(value)))
        };
        Self {
            home: resolve_path(&home),
            claude_config_dir: path_from("CLAUDE_CONFIG_DIR"),
            codex_home: path_from("CODEX_HOME"),
            pi_coding_agent_dir: path_from("PI_CODING_AGENT_DIR"),
            omp_profile: std::env::var("OMP_PROFILE").ok(),
            opencode_db: path_from("OPENCODE_DB"),
            xdg_data_home: path_from("XDG_DATA_HOME"),
        }
    }

    pub fn for_home(home: impl Into<PathBuf>) -> Self {
        Self {
            home: resolve_path(&home.into()),
            claude_config_dir: None,
            codex_home: None,
            pi_coding_agent_dir: None,
            omp_profile: None,
            opencode_db: None,
            xdg_data_home: None,
        }
    }

    pub fn with_claude_config_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.claude_config_dir = Some(resolve_path(&path.into()));
        self
    }

    pub fn with_codex_home(mut self, path: impl Into<PathBuf>) -> Self {
        self.codex_home = Some(resolve_path(&path.into()));
        self
    }

    pub fn with_pi_coding_agent_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.pi_coding_agent_dir = Some(resolve_path(&path.into()));
        self
    }

    pub fn with_omp_profile(mut self, profile: impl Into<String>) -> Self {
        self.omp_profile = Some(profile.into());
        self
    }

    pub fn with_opencode_db(mut self, path: impl Into<PathBuf>) -> Self {
        self.opencode_db = Some(resolve_path(&path.into()));
        self
    }

    pub fn with_xdg_data_home(mut self, path: impl Into<PathBuf>) -> Self {
        self.xdg_data_home = Some(resolve_path(&path.into()));
        self
    }

    fn claude_config_dir(&self) -> PathBuf {
        self.claude_config_dir
            .clone()
            .unwrap_or_else(|| self.home.join(".claude"))
    }

    fn codex_home(&self) -> PathBuf {
        self.codex_home
            .clone()
            .unwrap_or_else(|| self.home.join(".codex"))
    }

    fn pi_dir(&self) -> PathBuf {
        self.pi_coding_agent_dir
            .clone()
            .unwrap_or_else(|| self.home.join(".pi").join("agent"))
    }

    fn omp_dir(&self) -> PathBuf {
        if let Some(dir) = &self.pi_coding_agent_dir {
            return dir.clone();
        }
        if let Some(profile) = self
            .omp_profile
            .as_deref()
            .filter(|value| valid_omp_profile(value))
        {
            return self
                .home
                .join(".omp")
                .join("profiles")
                .join(profile)
                .join("agent");
        }
        self.home.join(".omp").join("agent")
    }

    fn history_roots(&self) -> Vec<(&'static str, PathBuf)> {
        vec![
            ("Pi", self.pi_dir().join("sessions")),
            ("OMP", self.omp_dir().join("sessions")),
        ]
    }

    fn opencode_database_path(&self) -> PathBuf {
        if let Some(path) = &self.opencode_db {
            return path.clone();
        }
        let data_home = self
            .xdg_data_home
            .clone()
            .unwrap_or_else(|| self.home.join(".local").join("share"));
        data_home.join("opencode").join("opencode.db")
    }
}

/// Collect aggregated usage rows for one project. Runs synchronous filesystem
/// work and is expected to be invoked from a blocking worker by HTTP routes.
#[cfg(test)]
pub(crate) fn collect_project_usage(project_path: &str, env: &SessionUsageEnv) -> Value {
    collect_project_usage_with_cache(project_path, env, None)
}

pub(crate) fn collect_project_usage_with_cache(
    project_path: &str,
    env: &SessionUsageEnv,
    config_dir: Option<&Path>,
) -> Value {
    let cwd = resolve_path(Path::new(project_path));
    let sessions = project_sessions(&cwd, env);
    let mut usage = project_usage(&sessions, env, config_dir);
    let open_code = collect_open_code_usage(project_path, env);
    if let Some(rows) = open_code["rows"].as_array()
        && !rows.is_empty()
        && let Some(target) = usage["rows"].as_array_mut()
    {
        target.extend(rows.iter().cloned());
    }
    usage["coverage"] = usage_coverage(&open_code);
    if open_code["incomplete"] == json!(true) {
        usage["incomplete"] = json!(true);
    }
    usage
}

pub(crate) async fn session_usage_route(
    state: &AppState,
    method: &axum::http::Method,
    path: &str,
    query: &HashMap<String, String>,
) -> Option<ApiResult<Value>> {
    if path != "/api/session-history/usage" {
        return None;
    }
    if method != axum::http::Method::GET {
        return Some(Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "不支持的请求方法",
        )));
    }
    let project = query.get("path").map(String::as_str).unwrap_or("");
    if !is_absolute_like_js(project) {
        return Some(Err(ApiError::new(
            400,
            "INVALID_PROJECT_PATH",
            "必须指定当前工程绝对路径",
        )));
    }
    let resolved = resolve_path(Path::new(project));
    match fs::metadata(&resolved) {
        Ok(metadata) if metadata.is_dir() => {}
        _ => {
            return Some(Err(ApiError::new(
                400,
                "INVALID_PROJECT_PATH",
                "工程目录不可用",
            )));
        }
    }
    let env = state.session_usage.clone();
    let cache_dir = state.config.home.clone();
    let path = resolved.to_string_lossy().to_string();
    match tokio::task::spawn_blocking(move || {
        collect_project_usage_with_cache(&path, &env, Some(&cache_dir))
    })
    .await
    {
        Ok(usage) => Some(Ok(usage)),
        Err(error) => Some(Err(ApiError::from(error))),
    }
}

fn valid_omp_profile(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        && value.chars().count() <= 64
}

fn parse_usage_number(value: Option<&Value>) -> Option<f64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number >= 0.0).then_some(number)
}

pub(crate) fn js_number(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        return Value::from(value as i64);
    }
    Value::from(value)
}

fn safe_count(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_f64()?;
    if !number.is_finite() || number < 0.0 || number.fract() != 0.0 || number > MAX_SAFE_INTEGER {
        return None;
    }
    Some(number as u64)
}

fn count_or_zero(value: Option<&Value>) -> u64 {
    safe_count(value).unwrap_or(0)
}

fn model_name(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(|text| text.chars().take(MAX_MODEL_LENGTH).collect())
        .unwrap_or_default()
}

fn parse_date_ms(text: &str) -> Option<f64> {
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(parsed.timestamp_millis() as f64);
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f") {
        let local = Local.from_local_datetime(&naive).earliest()?;
        return Some(local.timestamp_millis() as f64);
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        let naive = date.and_hms_opt(0, 0, 0)?;
        let local = Local.from_local_datetime(&naive).earliest()?;
        return Some(local.timestamp_millis() as f64);
    }
    None
}

fn epoch(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => {
            let ms = number.as_f64()?;
            (ms.is_finite() && ms.abs() <= MAX_DATE_MS).then_some(ms)
        }
        Value::String(text) => parse_date_ms(text),
        _ => None,
    }
}

fn local_day(ms: f64) -> String {
    if !ms.is_finite() || ms.abs() > MAX_DATE_MS {
        return String::new();
    }
    let millis = ms.trunc() as i64;
    match Local.timestamp_millis_opt(millis) {
        chrono::LocalResult::Single(value) => value.format("%Y-%m-%d").to_string(),
        chrono::LocalResult::Ambiguous(first, _) => first.format("%Y-%m-%d").to_string(),
        chrono::LocalResult::None => String::new(),
    }
}

fn usage_day(at: Option<f64>) -> String {
    at.map(local_day).unwrap_or_default()
}

fn current_local_day() -> String {
    let now = chrono::Local::now();
    format!("{}-{:02}-{:02}", now.year(), now.month(), now.day())
}

#[derive(Clone, Debug, Default)]
struct TokenTotals {
    input: u64,
    output: u64,
    cached: u64,
}

#[derive(Default)]
struct UsageProbe {
    keys: Vec<String>,
    skipped: usize,
}

impl UsageProbe {
    fn has(&mut self, seen: &HashSet<String>, key: &str) -> bool {
        if seen.contains(key) {
            self.skipped += 1;
            true
        } else {
            false
        }
    }

    fn add(&mut self, seen: &mut HashSet<String>, key: String) {
        self.keys.push(key.clone());
        seen.insert(key);
    }
}

#[derive(Clone, Debug)]
struct UsageEvent {
    at: Option<f64>,
    model: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    cost_usd: Option<f64>,
    estimated: bool,
}

fn claude_usage(usage: Option<&Value>) -> Option<(u64, u64, u64, u64)> {
    let object = usage?.as_object()?;
    let fields = [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ];
    if !fields
        .iter()
        .any(|field| safe_count(object.get(*field)).is_some())
    {
        return None;
    }
    Some((
        count_or_zero(object.get("input_tokens")),
        count_or_zero(object.get("output_tokens")),
        count_or_zero(object.get("cache_read_input_tokens")),
        count_or_zero(object.get("cache_creation_input_tokens")),
    ))
}

fn pi_usage(usage: Option<&Value>) -> Option<(u64, u64, u64, u64, Option<f64>, bool)> {
    let object = usage?.as_object()?;
    let fields = ["input", "output", "cacheRead", "cacheWrite"];
    if !fields
        .iter()
        .any(|field| safe_count(object.get(*field)).is_some())
    {
        return None;
    }
    let cost = object.get("cost").and_then(Value::as_object);
    let total = cost.and_then(|cost| parse_usage_number(cost.get("total")));
    let estimated = cost
        .and_then(|cost| cost.get("totalFromProvider"))
        .and_then(Value::as_bool)
        != Some(true);
    Some((
        count_or_zero(object.get("input")),
        count_or_zero(object.get("output")),
        count_or_zero(object.get("cacheRead")),
        count_or_zero(object.get("cacheWrite")),
        total,
        estimated,
    ))
}

fn codex_totals(value: Option<&Value>) -> Option<TokenTotals> {
    let object = value?.as_object()?;
    let input = safe_count(object.get("input_tokens"))?;
    let output = safe_count(object.get("output_tokens"))?;
    Some(TokenTotals {
        input,
        output,
        cached: count_or_zero(object.get("cached_input_tokens")).min(input),
    })
}

fn codex_delta(
    total: Option<TokenTotals>,
    baseline: Option<&TokenTotals>,
    last: Option<TokenTotals>,
    truncated: bool,
) -> Option<TokenTotals> {
    if total.is_none() {
        return last;
    }
    let total = total.unwrap();
    let Some(baseline) = baseline else {
        return if truncated { last } else { Some(total) };
    };
    if total.input < baseline.input || total.output < baseline.output {
        return last.or(Some(total));
    }
    Some(TokenTotals {
        input: total.input - baseline.input,
        output: total.output - baseline.output,
        cached: total.cached.saturating_sub(baseline.cached),
    })
}

fn parse_session_usage(
    tool: &str,
    text: &str,
    truncated: bool,
    seen: &mut HashSet<String>,
    probe: &mut UsageProbe,
) -> Vec<UsageEvent> {
    if !matches!(tool, "Claude" | "Codex" | "Pi" | "OMP") {
        return Vec::new();
    }
    let mut events = Vec::new();

    if tool == "Codex" {
        let mut baseline: Option<TokenTotals> = None;
        let mut model = String::new();
        for line in text.split('\n') {
            let Ok(row) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let Some(object) = row.as_object() else {
                continue;
            };
            if object.get("type").and_then(Value::as_str) == Some("turn_context") {
                let next = model_name(
                    object
                        .get("payload")
                        .and_then(Value::as_object)
                        .and_then(|payload| payload.get("model")),
                );
                if !next.is_empty() {
                    model = next;
                }
            }
            if object.get("type").and_then(Value::as_str) != Some("event_msg") {
                continue;
            }
            let Some(payload) = object.get("payload").and_then(Value::as_object) else {
                continue;
            };
            if payload.get("type").and_then(Value::as_str) != Some("token_count") {
                continue;
            }
            let Some(info) = payload.get("info").and_then(Value::as_object) else {
                continue;
            };
            let total = codex_totals(info.get("total_token_usage"));
            let last = codex_totals(info.get("last_token_usage"));
            let delta = codex_delta(total.clone(), baseline.as_ref(), last.clone(), truncated);
            if let Some(total) = total {
                baseline = Some(total);
            } else if let Some(last) = last
                && (baseline.is_some() || !truncated)
            {
                let base = baseline.get_or_insert_with(TokenTotals::default);
                base.input = base.input.saturating_add(last.input);
                base.output = base.output.saturating_add(last.output);
                base.cached = base.cached.saturating_add(last.cached);
            }
            let Some(delta) = delta else {
                continue;
            };
            if delta.input == 0 && delta.output == 0 {
                continue;
            }
            let cached = delta.cached.min(delta.input);
            events.push(UsageEvent {
                at: epoch(object.get("timestamp")),
                model: model.clone(),
                input: delta.input - cached,
                output: delta.output,
                cache_read: cached,
                cache_write: 0,
                cost_usd: None,
                estimated: false,
            });
        }
        return events;
    }

    let mut latest_by_id: Vec<(String, bool, UsageEvent)> = Vec::new();
    let mut latest_index: HashMap<String, usize> = HashMap::new();
    for line in text.split('\n') {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(object) = row.as_object() else {
            continue;
        };
        if tool == "Claude" {
            if object.get("type").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let Some(message) = object.get("message").and_then(Value::as_object) else {
                continue;
            };
            let Some((input, output, cache_read, cache_write)) = claude_usage(message.get("usage"))
            else {
                continue;
            };
            let request_id = object
                .get("requestId")
                .and_then(Value::as_str)
                .map(|value| value.chars().take(256).collect::<String>())
                .unwrap_or_default();
            let message_id = message
                .get("id")
                .and_then(Value::as_str)
                .map(|value| value.chars().take(256).collect::<String>())
                .unwrap_or_default();
            let key = serde_json::to_string(&(request_id.as_str(), message_id.as_str()))
                .unwrap_or_default();
            if probe.has(seen, &key) {
                continue;
            }
            let timestamp = message
                .get("timestamp")
                .filter(|value| !value.is_null())
                .or_else(|| object.get("timestamp"));
            let normalized = UsageEvent {
                at: epoch(timestamp),
                model: model_name(message.get("model")),
                input,
                output,
                cache_read,
                cache_write,
                cost_usd: None,
                estimated: false,
            };
            if !message_id.is_empty() || !request_id.is_empty() {
                let shared = !message_id.is_empty() && !request_id.is_empty();
                if let Some(index) = latest_index.get(&key) {
                    latest_by_id[*index].1 = shared;
                    latest_by_id[*index].2 = normalized;
                } else {
                    latest_index.insert(key.clone(), latest_by_id.len());
                    latest_by_id.push((key, shared, normalized));
                }
            } else {
                events.push(normalized);
            }
            continue;
        }

        if object.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(message) = object.get("message").and_then(Value::as_object) else {
            continue;
        };
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some((input, output, cache_read, cache_write, cost_usd, estimated)) =
            pi_usage(message.get("usage"))
        else {
            continue;
        };
        let timestamp = message
            .get("timestamp")
            .filter(|value| !value.is_null())
            .or_else(|| object.get("timestamp"));
        let model = message
            .get("model")
            .filter(|value| !value.is_null())
            .or_else(|| object.get("model"));
        events.push(UsageEvent {
            at: epoch(timestamp),
            model: model_name(model),
            input,
            output,
            cache_read,
            cache_write,
            cost_usd,
            estimated,
        });
    }

    for (key, shared, value) in latest_by_id {
        if shared {
            probe.add(seen, key);
        }
        events.push(value);
    }
    events
}

#[derive(Default)]
struct UsageRow {
    tool: String,
    id: String,
    day: String,
    model: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    events: u64,
    reported_usd: f64,
    estimated_usd: f64,
    reported: u64,
    estimated: u64,
}

impl UsageRow {
    fn into_value(self) -> Value {
        json!({
            "tool": self.tool,
            "id": self.id,
            "day": self.day,
            "model": self.model,
            "input": self.input,
            "output": self.output,
            "cacheRead": self.cache_read,
            "cacheWrite": self.cache_write,
            "events": self.events,
            "reportedUsd": js_number(self.reported_usd),
            "estimatedUsd": js_number(self.estimated_usd),
            "reported": self.reported,
            "estimated": self.estimated,
        })
    }
}

fn usage_rows_from_events(tool: &str, id: &str, events: &[UsageEvent]) -> Vec<Value> {
    let mut rows: Vec<UsageRow> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for event in events {
        let day = usage_day(event.at);
        let key = format!("{day}:{}", event.model);
        let position = if let Some(position) = index.get(&key) {
            *position
        } else {
            let position = rows.len();
            index.insert(key, position);
            rows.push(UsageRow {
                tool: tool.to_string(),
                id: id.to_string(),
                day,
                model: event.model.clone(),
                ..UsageRow::default()
            });
            position
        };
        let row = &mut rows[position];
        row.events += 1;
        row.input = row.input.saturating_add(event.input);
        row.output = row.output.saturating_add(event.output);
        row.cache_read = row.cache_read.saturating_add(event.cache_read);
        row.cache_write = row.cache_write.saturating_add(event.cache_write);
        if let Some(cost) = event.cost_usd {
            if event.estimated {
                row.estimated += 1;
                row.estimated_usd += cost;
            } else {
                row.reported += 1;
                row.reported_usd += cost;
            }
        }
    }
    rows.into_iter().map(UsageRow::into_value).collect()
}

#[derive(Clone)]
pub(crate) struct Session {
    pub(crate) tool: &'static str,
    pub(crate) id: String,
    pub(crate) path: PathBuf,
    pub(crate) created_ms: f64,
    pub(crate) updated_ms: f64,
}

pub(crate) struct Tail {
    pub(crate) text: String,
    pub(crate) bytes_read: u64,
    pub(crate) truncated: bool,
    pub(crate) size: u64,
    pub(crate) mtime_ms: f64,
}

pub(crate) fn resolve_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let cleaned = if cfg!(windows) {
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{rest}")
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            raw.to_string()
        }
    } else {
        raw.to_string()
    };
    let path = Path::new(&cleaned);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    normalize_path(&absolute)
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => output.push(prefix.as_os_str()),
            Component::RootDir => output.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                output.pop();
            }
            Component::Normal(value) => output.push(value),
        }
    }
    if output.as_os_str().is_empty() {
        output.push(Component::CurDir.as_os_str());
    }
    output
}

pub(crate) fn is_absolute_like_js(value: &str) -> bool {
    let path = Path::new(value);
    path.is_absolute() || (cfg!(windows) && path.has_root())
}

pub(crate) fn comparable_path_key(value: &str) -> String {
    let resolved = resolve_path(Path::new(value));
    let mut text = resolved.to_string_lossy().to_string();
    if cfg!(windows) {
        text = text.replace('/', "\\");
    }
    let trimmed = text.trim_end_matches(['/', '\\']).to_string();
    let base = if trimmed.is_empty() {
        text.clone()
    } else {
        trimmed
    };
    if cfg!(windows) {
        base.to_lowercase()
    } else {
        base
    }
}

fn same_or_child(root: &Path, candidate: &Path) -> bool {
    if candidate == root {
        return true;
    }
    match candidate.strip_prefix(root) {
        Ok(_) => true,
        Err(_) if cfg!(windows) => {
            let root = root.to_string_lossy().to_lowercase();
            let candidate = candidate.to_string_lossy().to_lowercase();
            if candidate == root {
                true
            } else {
                let prefix = if root.ends_with('\\') {
                    root
                } else {
                    format!("{root}\\")
                };
                candidate.starts_with(&prefix)
            }
        }
        Err(_) => false,
    }
}

fn encode_claude_project_dir(cwd: &str) -> String {
    cwd.trim()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect()
}

pub(crate) fn valid_session_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && id.chars().count() <= 200
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
}

pub(crate) fn mtime_ms(metadata: &fs::Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn created_ms(metadata: &fs::Metadata) -> f64 {
    let created = metadata
        .created()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    if created > 0.0 {
        created
    } else {
        mtime_ms(metadata)
    }
}

fn sort_recent_first(sessions: &mut [Session]) {
    sessions.sort_by(|left, right| {
        right
            .updated_ms
            .partial_cmp(&left.updated_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                right
                    .created_ms
                    .partial_cmp(&left.created_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
}

fn read_head(path: &Path, max_bytes: u64) -> String {
    let Ok(file) = File::open(path) else {
        return String::new();
    };
    let mut buffer = Vec::with_capacity(max_bytes as usize);
    if file.take(max_bytes).read_to_end(&mut buffer).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buffer).into_owned()
}

fn bounded_head_max(size: u64, cap: u64) -> u64 {
    let selected = if size == 0 { cap } else { size.min(cap) };
    selected.max(1)
}

fn read_first_json_line(path: &Path, size: u64) -> Option<Value> {
    let text = read_head(path, bounded_head_max(size, MAX_META_BYTES));
    if text.is_empty() {
        return None;
    }
    let end = text.find('\n').unwrap_or(text.len());
    let line = text[..end].trim_end_matches('\r');
    if line.is_empty() {
        return None;
    }
    serde_json::from_str(line).ok()
}

fn parse_claude_session_head(head: &str, target_key: &str) -> Option<f64> {
    if head.is_empty() {
        return None;
    }
    let mut session_cwd: Option<String> = None;
    let mut first_timestamp = 0.0;
    for line in head.split('\n') {
        if line.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(object) = record.as_object() else {
            continue;
        };
        if session_cwd.is_none()
            && let Some(cwd) = object.get("cwd").and_then(Value::as_str)
            && !cwd.is_empty()
        {
            session_cwd = Some(cwd.to_string());
        }
        if first_timestamp == 0.0
            && let Some(parsed) = object
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(parse_date_ms)
            && parsed > 0.0
        {
            first_timestamp = parsed;
        }
        if session_cwd.is_some() && first_timestamp > 0.0 {
            break;
        }
    }
    let cwd = session_cwd?;
    (comparable_path_key(&cwd) == target_key).then_some(first_timestamp)
}

pub(crate) fn read_claude_sessions(
    cwd: &Path,
    env: &SessionUsageEnv,
    limit: usize,
) -> Vec<Session> {
    let target_key = comparable_path_key(&cwd.to_string_lossy());
    let dir = env
        .claude_config_dir()
        .join("projects")
        .join(encode_claude_project_dir(&cwd.to_string_lossy()));
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        let is_jsonl = path
            .file_name()
            .map(|name| name.to_string_lossy().ends_with(".jsonl"))
            .unwrap_or(false);
        if !is_jsonl {
            continue;
        }
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        files.push((
            path,
            metadata.len(),
            mtime_ms(&metadata),
            created_ms(&metadata),
        ));
    }
    files.sort_by(|left, right| {
        right
            .2
            .partial_cmp(&left.2)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();
    for (path, size, updated_ms, fallback_created_ms) in files.into_iter().take(MAX_SESSION_FILES) {
        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(session_id) = file_name.strip_suffix(".jsonl") else {
            continue;
        };
        if !valid_session_id(session_id) || seen.contains(session_id) {
            continue;
        }
        let head = read_head(&path, bounded_head_max(size, MAX_CLAUDE_HEAD_BYTES));
        let Some(first_timestamp) = parse_claude_session_head(&head, &target_key) else {
            continue;
        };
        seen.insert(session_id.to_string());
        sessions.push(Session {
            tool: "Claude",
            id: session_id.to_string(),
            path,
            created_ms: if first_timestamp > 0.0 {
                first_timestamp
            } else {
                fallback_created_ms
            },
            updated_ms,
        });
    }
    sort_recent_first(&mut sessions);
    sessions.truncate(limit);
    sessions
}

fn list_codex_day_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let Ok(years) = fs::read_dir(root) else {
        return Vec::new();
    };
    for year in years.flatten() {
        let Ok(year_type) = year.file_type() else {
            continue;
        };
        let year_name = year.file_name().to_string_lossy().to_string();
        if !year_type.is_dir() || !is_digits(&year_name, 4) {
            continue;
        }
        let Ok(months) = fs::read_dir(year.path()) else {
            continue;
        };
        for month in months.flatten() {
            let Ok(month_type) = month.file_type() else {
                continue;
            };
            let month_name = month.file_name().to_string_lossy().to_string();
            if !month_type.is_dir() || !is_digits(&month_name, 2) {
                continue;
            }
            let Ok(days) = fs::read_dir(month.path()) else {
                continue;
            };
            for day in days.flatten() {
                let Ok(day_type) = day.file_type() else {
                    continue;
                };
                let day_name = day.file_name().to_string_lossy().to_string();
                if !day_type.is_dir() || !is_digits(&day_name, 2) {
                    continue;
                }
                dirs.push((format!("{year_name}/{month_name}/{day_name}"), day.path()));
            }
        }
    }
    dirs.sort_by(|left, right| right.0.cmp(&left.0));
    dirs.into_iter()
        .take(MAX_CODEX_DAY_DIRS)
        .map(|(_, path)| path)
        .collect()
}

fn is_digits(value: &str, count: usize) -> bool {
    value.len() == count && value.chars().all(|ch| ch.is_ascii_digit())
}

fn codex_session_from_meta(
    target_key: &str,
    meta: Option<&Value>,
    fallback_created_ms: f64,
) -> Option<(String, f64)> {
    let object = meta?.as_object()?;
    if object.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let payload = object.get("payload")?.as_object()?;
    let raw_id = if let Some(value) = payload.get("session_id").and_then(Value::as_str) {
        value.to_string()
    } else if let Some(value) = payload.get("id").and_then(Value::as_str) {
        value.to_string()
    } else {
        String::new()
    };
    let session_id = raw_id.trim().to_string();
    if !valid_session_id(&session_id) {
        return None;
    }
    let session_cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
    if session_cwd.is_empty() || comparable_path_key(session_cwd) != target_key {
        return None;
    }
    let created_text = payload
        .get("timestamp")
        .and_then(Value::as_str)
        .or_else(|| meta?.get("timestamp").and_then(Value::as_str))
        .unwrap_or("");
    let parsed_created = parse_date_ms(created_text)
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(0.0);
    let created_ms = if parsed_created > 0.0 {
        parsed_created
    } else {
        fallback_created_ms
    };
    Some((session_id, created_ms))
}

pub(crate) fn read_codex_history(cwd: &Path, env: &SessionUsageEnv, limit: usize) -> Vec<Session> {
    let target_key = comparable_path_key(&cwd.to_string_lossy());
    let root = env.codex_home().join("sessions");
    let mut seen_files = HashSet::new();
    let mut files = Vec::new();
    for dir in list_codex_day_dirs(&root) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut count = 0usize;
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_file() {
                continue;
            }
            let path = entry.path();
            let is_jsonl = path
                .file_name()
                .map(|name| name.to_string_lossy().ends_with(".jsonl"))
                .unwrap_or(false);
            if !is_jsonl || !seen_files.insert(path.clone()) {
                continue;
            }
            let Ok(metadata) = fs::metadata(&path) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            files.push((
                path,
                metadata.len(),
                mtime_ms(&metadata),
                created_ms(&metadata),
            ));
            count += 1;
            if count >= MAX_DAY_DIR || files.len() >= MAX_SESSION_FILES {
                break;
            }
        }
        if files.len() >= MAX_SESSION_FILES {
            break;
        }
    }
    let mut sessions = Vec::new();
    let mut seen_ids = HashSet::new();
    for (path, size, updated_ms, fallback_created_ms) in files {
        let meta = read_first_json_line(&path, size);
        let Some((session_id, created_ms)) =
            codex_session_from_meta(&target_key, meta.as_ref(), fallback_created_ms)
        else {
            continue;
        };
        if !seen_ids.insert(session_id.clone()) {
            continue;
        }
        sessions.push(Session {
            tool: "Codex",
            id: session_id,
            path,
            created_ms,
            updated_ms,
        });
    }
    sort_recent_first(&mut sessions);
    sessions.truncate(limit);
    sessions
}

fn value_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|value| value != 0.0 && !value.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn session_cwd_from_text(text: &str) -> Option<String> {
    for line in text.split('\n') {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(object) = row.as_object() else {
            continue;
        };
        let candidates = [
            object.get("cwd"),
            object
                .get("payload")
                .and_then(Value::as_object)
                .and_then(|payload| payload.get("cwd")),
            object
                .get("session")
                .and_then(Value::as_object)
                .and_then(|session| session.get("cwd")),
        ];
        for candidate in candidates.into_iter().flatten() {
            if value_truthy(candidate) {
                return candidate.as_str().map(str::to_string);
            }
        }
    }
    None
}

fn pi_project_dir_names(cwd: &Path) -> HashSet<String> {
    let mut names = HashSet::new();
    let raw = cwd.to_string_lossy().to_string();
    for value in [raw.clone(), resolve_path(cwd).to_string_lossy().to_string()] {
        let single = value
            .chars()
            .map(|ch| {
                if matches!(ch, ':' | '\\' | '/') {
                    '-'
                } else {
                    ch
                }
            })
            .collect::<String>();
        let mut collapsed = String::new();
        let mut previous_separator = false;
        for ch in value.chars() {
            if matches!(ch, ':' | '\\' | '/') {
                if !previous_separator {
                    collapsed.push('-');
                }
                previous_separator = true;
            } else {
                collapsed.push(ch);
                previous_separator = false;
            }
        }
        names.insert(format!("--{}--", single.to_lowercase()));
        names.insert(format!("--{}--", collapsed.to_lowercase()));
    }
    names
}

fn read_pi_omp(cwd: &Path, env: &SessionUsageEnv) -> Vec<Session> {
    let mut sessions = Vec::new();
    let project_dirs = pi_project_dir_names(cwd);
    let mut roots = HashSet::new();
    let cwd_key = comparable_path_key(&cwd.to_string_lossy());
    for (tool, root) in env.history_roots() {
        let Ok(real_root) = fs::canonicalize(&root) else {
            continue;
        };
        if !roots.insert(real_root.clone()) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&real_root) else {
            continue;
        };
        let mut project_entries = Vec::new();
        let mut other_entries = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if project_dirs.contains(&name) {
                project_entries.push(entry.path());
            } else {
                other_entries.push(entry.path());
            }
        }
        project_entries.extend(other_entries);
        let mut candidates = Vec::new();
        for path in project_entries.into_iter().take(400) {
            let Ok(file_type) = fs::symlink_metadata(&path).map(|meta| meta.file_type()) else {
                continue;
            };
            if file_type.is_file()
                && path
                    .file_name()
                    .is_some_and(|name| name.to_string_lossy().ends_with(".jsonl"))
            {
                candidates.push(path);
            } else if file_type.is_dir() {
                let Ok(nested) = fs::read_dir(&path) else {
                    continue;
                };
                for child in nested.flatten() {
                    let Ok(child_type) = child.file_type() else {
                        continue;
                    };
                    if child_type.is_file()
                        && child.file_name().to_string_lossy().ends_with(".jsonl")
                    {
                        candidates.push(child.path());
                    }
                }
            }
        }
        candidates.truncate(2000);
        let mut files = Vec::new();
        for candidate in candidates {
            let Ok(real_file) = fs::canonicalize(&candidate) else {
                continue;
            };
            if !same_or_child(&real_root, &real_file) {
                continue;
            }
            let Ok(metadata) = fs::metadata(&real_file) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            files.push((
                real_file,
                metadata.len(),
                mtime_ms(&metadata),
                created_ms(&metadata),
            ));
        }
        files.sort_by(|left, right| {
            right
                .2
                .partial_cmp(&left.2)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut matched = 0usize;
        for chunk in files.chunks(8) {
            if matched >= MAX_SESSIONS {
                break;
            }
            for (path, size, updated_ms, fallback_created_ms) in chunk {
                let head = read_head(path, (*size).min(PI_HEADER_BYTES));
                let Some(row_cwd) = session_cwd_from_text(&head) else {
                    continue;
                };
                if !is_absolute_like_js(&row_cwd) || comparable_path_key(&row_cwd) != cwd_key {
                    continue;
                }
                if matched >= MAX_SESSIONS {
                    break;
                }
                matched += 1;
                let session_id = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .and_then(|name| name.strip_suffix(".jsonl"))
                    .unwrap_or("")
                    .to_string();
                sessions.push(Session {
                    tool,
                    id: session_id,
                    path: path.clone(),
                    created_ms: *fallback_created_ms,
                    updated_ms: *updated_ms,
                });
            }
        }
    }
    sessions
}

pub(crate) fn project_sessions(cwd: &Path, env: &SessionUsageEnv) -> Vec<Session> {
    let mut sessions = Vec::new();
    sessions.extend(read_claude_sessions(cwd, env, MAX_SESSIONS));
    sessions.extend(read_codex_history(cwd, env, MAX_SESSIONS));
    sessions.extend(read_pi_omp(cwd, env));
    sort_recent_first(&mut sessions);
    sessions
}

fn history_root_for(tool: &str, env: &SessionUsageEnv) -> Option<PathBuf> {
    match tool {
        "Claude" => Some(env.claude_config_dir().join("projects")),
        "Codex" => Some(env.codex_home().join("sessions")),
        "Pi" | "OMP" => env
            .history_roots()
            .into_iter()
            .find(|(name, _)| *name == tool)
            .map(|(_, path)| path),
        _ => None,
    }
}

pub(crate) fn session_tail(session: &Session, env: &SessionUsageEnv, limit: u64) -> Option<Tail> {
    let root = history_root_for(session.tool, env)?;
    let real_root = fs::canonicalize(root).ok()?;
    let real_file = fs::canonicalize(&session.path).ok()?;
    if !same_or_child(&real_root, &real_file) {
        return None;
    }
    let mut file = File::open(&real_file).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let size = metadata.len();
    let file_mtime_ms = mtime_ms(&metadata);
    let wanted = size.min(limit);
    let mut buffer = vec![0u8; wanted as usize];
    file.seek(SeekFrom::Start(size - wanted)).ok()?;
    let mut bytes_read = 0usize;
    while bytes_read < buffer.len() {
        match file.read(&mut buffer[bytes_read..]) {
            Ok(0) => break,
            Ok(count) => bytes_read += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
    buffer.truncate(bytes_read);
    Some(Tail {
        text: String::from_utf8_lossy(&buffer).into_owned(),
        bytes_read: bytes_read as u64,
        truncated: (bytes_read as u64) < size,
        size,
        mtime_ms: file_mtime_ms,
    })
}

fn project_usage(sessions: &[Session], env: &SessionUsageEnv, config_dir: Option<&Path>) -> Value {
    let mut remaining = USAGE_SCAN_BYTES;
    let mut scanned = 0usize;
    let mut truncated = 0usize;
    let mut unreadable = 0usize;
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    let mut cache = config_dir.and_then(UsageIndex::open);
    for session in sessions.iter().take(MAX_SESSIONS) {
        if remaining == 0 {
            break;
        }
        let limit = USAGE_FILE_BYTES.min(remaining);
        let cache_key = cache
            .as_ref()
            .map(|_| usage_cache_key(session.tool, &session.path));
        if let (Some(store), Some(cache_key)) = (cache.as_ref(), cache_key.as_deref())
            && let Some(entry) = store.entry(cache_key)
        {
            let metadata = fs::metadata(&session.path).ok();
            let reusable = metadata.as_ref().is_some_and(|meta| {
                meta.is_file()
                    && is_usage_cache_reusable(
                        entry,
                        session.tool,
                        meta.len(),
                        mtime_ms(meta),
                        limit,
                    )
            }) && !cached_keys(entry).iter().any(|key| seen.contains(key));
            if reusable {
                let cached_size = entry["size"].as_u64().unwrap_or(0);
                remaining = remaining.saturating_sub(cached_size.min(limit));
                scanned += 1;
                if entry["truncated"] == json!(true) {
                    truncated += 1;
                }
                for key in cached_keys(entry) {
                    seen.insert(key);
                }
                rows.extend(cached_rows(entry));
                continue;
            }
        }
        let Some(tail) = session_tail(session, env, limit) else {
            unreadable += 1;
            continue;
        };
        remaining -= tail.bytes_read.min(remaining);
        scanned += 1;
        if tail.truncated {
            truncated += 1;
        }
        let mut probe = UsageProbe::default();
        let events = parse_session_usage(
            session.tool,
            &tail.text,
            tail.truncated,
            &mut seen,
            &mut probe,
        );
        let file_rows = usage_rows_from_events(session.tool, &session.id, &events);
        rows.extend(file_rows.iter().cloned());
        if let (Some(store), Some(cache_key)) = (cache.as_mut(), cache_key.as_deref())
            && probe.skipped == 0
            && probe.keys.len() <= USAGE_INDEX_MAX_KEYS_PER_ENTRY
        {
            store.set(
                cache_key,
                json!({
                    "tool": session.tool,
                    "size": tail.size,
                    "mtimeMs": tail.mtime_ms,
                    "bytesRead": tail.bytes_read,
                    "truncated": tail.truncated,
                    "rows": file_rows,
                    "keys": probe.keys,
                    "updatedAt": 0,
                }),
            );
        }
    }
    if let Some(store) = cache {
        store.save();
    }
    let limited = scanned + unreadable < sessions.len() || sessions.len() >= MAX_SESSIONS;
    json!({
        "rows": rows,
        "scanned": scanned,
        "truncated": truncated,
        "unreadable": unreadable,
        "limited": limited,
        "today": current_local_day(),
    })
}

const OPENCODE_MAX_MESSAGE_ROWS: usize = 20_000;
const OPENCODE_MESSAGE_CHUNK: usize = 100;
const OPENCODE_SESSION_REQUIRED: [&str; 10] = [
    "id",
    "directory",
    "model",
    "cost",
    "tokens_input",
    "tokens_output",
    "tokens_cache_read",
    "tokens_cache_write",
    "time_created",
    "time_updated",
];
const OPENCODE_MESSAGE_REQUIRED: [&str; 3] = ["session_id", "time_created", "data"];

fn clip_utf16(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let mut used = 0usize;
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

fn opencode_comparable_path(value: &str) -> String {
    let resolved = resolve_path(Path::new(value)).to_string_lossy().to_string();
    if cfg!(windows) {
        resolved.replace('/', "\\").to_lowercase()
    } else {
        resolved
    }
}

fn opencode_non_negative(value: f64) -> u64 {
    if value.is_finite() && value > 0.0 {
        value.trunc() as u64
    } else {
        0
    }
}

fn opencode_cost(value: f64) -> Option<f64> {
    if value.is_finite() && value > 0.0 {
        Some(value)
    } else {
        None
    }
}

fn opencode_model_name(raw: &str) -> String {
    let text = raw.trim();
    if text.is_empty() {
        return "unknown".to_string();
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(text)
        && let Some(object) = parsed.as_object()
    {
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if !id.is_empty() {
            return clip_utf16(id, 100);
        }
        let provider = object
            .get("providerID")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if !provider.is_empty() {
            return clip_utf16(provider, 100);
        }
    }
    clip_utf16(text, 100)
}

fn opencode_message_model(data: &Value, fallback: &str) -> String {
    let id = data
        .get("modelID")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if id.is_empty() {
        fallback.to_string()
    } else {
        clip_utf16(id, 100)
    }
}

fn opencode_table_columns(conn: &Connection, table: &str) -> HashSet<String> {
    let mut columns = HashSet::new();
    let Ok(mut statement) = conn.prepare(&format!("PRAGMA table_info({table})")) else {
        return columns;
    };
    let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(1)) else {
        return columns;
    };
    for name in rows.flatten() {
        columns.insert(name);
    }
    columns
}

#[derive(Clone)]
struct OpenCodeSession {
    id: String,
    directory: String,
    model: String,
    cost: f64,
    tokens_input: f64,
    tokens_output: f64,
    tokens_reasoning: f64,
    tokens_cache_read: f64,
    tokens_cache_write: f64,
    time_created: f64,
    time_updated: f64,
}

fn opencode_session_event(session: &OpenCodeSession) -> Option<UsageEvent> {
    let input = opencode_non_negative(session.tokens_input);
    let output = opencode_non_negative(session.tokens_output)
        .saturating_add(opencode_non_negative(session.tokens_reasoning));
    let cache_read = opencode_non_negative(session.tokens_cache_read);
    let cache_write = opencode_non_negative(session.tokens_cache_write);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    let at = if session.time_updated.is_finite() && session.time_updated > 0.0 {
        Some(session.time_updated)
    } else if session.time_created.is_finite() && session.time_created > 0.0 {
        Some(session.time_created)
    } else {
        None
    };
    Some(UsageEvent {
        at,
        model: opencode_model_name(&session.model),
        input,
        output,
        cache_read,
        cache_write,
        cost_usd: opencode_cost(session.cost),
        estimated: true,
    })
}

fn opencode_message_event(raw: &str, session: &OpenCodeSession) -> Option<UsageEvent> {
    let Ok(data) = serde_json::from_str::<Value>(raw) else {
        return None;
    };
    if data.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let tokens = data.get("tokens")?.as_object()?;
    let cache = tokens.get("cache").and_then(Value::as_object);
    let token_value = |key: &str| tokens.get(key).and_then(Value::as_f64);
    let input = opencode_non_negative(token_value("input").unwrap_or(0.0));
    let output = opencode_non_negative(token_value("output").unwrap_or(0.0)).saturating_add(
        opencode_non_negative(token_value("reasoning").unwrap_or(0.0)),
    );
    let cache_read = opencode_non_negative(
        cache
            .and_then(|value| value.get("read"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
    );
    let cache_write = opencode_non_negative(
        cache
            .and_then(|value| value.get("write"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
    );
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    let completed = data
        .get("time")
        .and_then(|time| time.get("completed"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let created = data
        .get("time")
        .and_then(|time| time.get("created"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let at = if completed.is_finite() && completed > 0.0 {
        Some(completed)
    } else if created.is_finite() && created > 0.0 {
        Some(created)
    } else {
        None
    };
    let fallback = opencode_model_name(&session.model);
    let model = opencode_message_model(&data, &fallback);
    let cost_usd = opencode_cost(data.get("cost").and_then(Value::as_f64).unwrap_or(0.0));
    Some(UsageEvent {
        at,
        model,
        input,
        output,
        cache_read,
        cache_write,
        cost_usd,
        estimated: true,
    })
}

enum OpenCodeReadError {
    UnexpectedSchema,
    ReadFailed,
}

fn collect_open_code_usage_inner(
    path: &Path,
    project_path: &str,
) -> Result<Value, OpenCodeReadError> {
    let target = opencode_comparable_path(project_path);
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| OpenCodeReadError::ReadFailed)?;
    let session_columns = opencode_table_columns(&conn, "session");
    if !OPENCODE_SESSION_REQUIRED
        .iter()
        .all(|column| session_columns.contains(*column))
    {
        return Err(OpenCodeReadError::UnexpectedSchema);
    }
    let mut selected = OPENCODE_SESSION_REQUIRED.to_vec();
    if session_columns.contains("tokens_reasoning") {
        selected.push("tokens_reasoning");
    }
    let select_list = selected
        .iter()
        .map(|column| format!("\"{column}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let has_reasoning = selected.len() > OPENCODE_SESSION_REQUIRED.len();
    let map_session = |row: &rusqlite::Row<'_>| -> rusqlite::Result<OpenCodeSession> {
        Ok(OpenCodeSession {
            id: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
            directory: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
            model: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            cost: row.get::<_, Option<f64>>(3)?.unwrap_or(0.0),
            tokens_input: row.get::<_, Option<f64>>(4)?.unwrap_or(0.0),
            tokens_output: row.get::<_, Option<f64>>(5)?.unwrap_or(0.0),
            tokens_reasoning: if has_reasoning {
                row.get::<_, Option<f64>>(10)?.unwrap_or(0.0)
            } else {
                0.0
            },
            tokens_cache_read: row.get::<_, Option<f64>>(6)?.unwrap_or(0.0),
            tokens_cache_write: row.get::<_, Option<f64>>(7)?.unwrap_or(0.0),
            time_created: row.get::<_, Option<f64>>(8)?.unwrap_or(0.0),
            time_updated: row.get::<_, Option<f64>>(9)?.unwrap_or(0.0),
        })
    };
    let mut sessions = Vec::new();
    {
        let mut statement = conn
            .prepare(&format!("SELECT {select_list} FROM session"))
            .map_err(|_| OpenCodeReadError::ReadFailed)?;
        let rows = statement
            .query_map([], map_session)
            .map_err(|_| OpenCodeReadError::ReadFailed)?;
        for row in rows {
            let session = row.map_err(|_| OpenCodeReadError::ReadFailed)?;
            if !session.id.is_empty()
                && !session.directory.is_empty()
                && opencode_comparable_path(&session.directory) == target
            {
                sessions.push(session);
            }
        }
    }
    let message_columns = opencode_table_columns(&conn, "message");
    let message_ready = OPENCODE_MESSAGE_REQUIRED
        .iter()
        .all(|column| message_columns.contains(*column));
    let mut events_by_session: HashMap<String, Vec<UsageEvent>> = HashMap::new();
    let mut scanned_messages = 0usize;
    let mut incomplete = false;
    let mut partial_session = String::new();
    if message_ready && !sessions.is_empty() {
        'chunks: for chunk in sessions.chunks(OPENCODE_MESSAGE_CHUNK) {
            if scanned_messages >= OPENCODE_MAX_MESSAGE_ROWS {
                incomplete = true;
                break;
            }
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let wanted: HashSet<&str> = chunk.iter().map(|session| session.id.as_str()).collect();
            let by_id: HashMap<&str, &OpenCodeSession> = chunk
                .iter()
                .map(|session| (session.id.as_str(), session))
                .collect();
            let mut statement = conn
                .prepare(&format!(
                    "SELECT session_id, time_created, data FROM message WHERE session_id IN ({placeholders}) ORDER BY session_id, time_created"
                ))
                .map_err(|_| OpenCodeReadError::ReadFailed)?;
            let params =
                rusqlite::params_from_iter(chunk.iter().map(|session| session.id.as_str()));
            let rows = statement
                .query_map(params, |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                        row.get::<_, Option<f64>>(1)?.unwrap_or(0.0),
                        row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    ))
                })
                .map_err(|_| OpenCodeReadError::ReadFailed)?;
            for row in rows {
                let (session_id, time_created, data) =
                    row.map_err(|_| OpenCodeReadError::ReadFailed)?;
                if scanned_messages >= OPENCODE_MAX_MESSAGE_ROWS {
                    incomplete = true;
                    partial_session = session_id;
                    break 'chunks;
                }
                if !wanted.contains(session_id.as_str()) {
                    continue;
                }
                scanned_messages += 1;
                let Some(session) = by_id.get(session_id.as_str()) else {
                    continue;
                };
                let Some(mut event) = opencode_message_event(&data, session) else {
                    continue;
                };
                if event.at.is_none() && time_created.is_finite() && time_created > 0.0 {
                    event.at = Some(time_created);
                }
                events_by_session.entry(session_id).or_default().push(event);
            }
        }
    }
    if !partial_session.is_empty() {
        events_by_session.remove(&partial_session);
    }
    let mut rows = Vec::new();
    for session in &sessions {
        if let Some(events) = events_by_session.get(&session.id)
            && !events.is_empty()
        {
            rows.extend(usage_rows_from_events("OpenCode", &session.id, events));
            continue;
        }
        if let Some(fallback) = opencode_session_event(session) {
            rows.extend(usage_rows_from_events("OpenCode", &session.id, &[fallback]));
        }
    }
    if incomplete {
        Ok(json!({"rows": rows, "available": true, "incomplete": true}))
    } else {
        Ok(json!({"rows": rows, "available": true}))
    }
}

fn collect_open_code_usage(project_path: &str, env: &SessionUsageEnv) -> Value {
    let path = env.opencode_database_path();
    let is_file = fs::metadata(&path)
        .map(|meta| meta.is_file())
        .unwrap_or(false);
    if !is_file {
        return json!({"rows": [], "available": false, "reason": "missing"});
    }
    match collect_open_code_usage_inner(&path, project_path) {
        Ok(value) => value,
        Err(OpenCodeReadError::UnexpectedSchema) => {
            json!({"rows": [], "available": false, "reason": "unexpected-schema"})
        }
        Err(OpenCodeReadError::ReadFailed) => {
            json!({"rows": [], "available": false, "reason": "read-failed"})
        }
    }
}

fn usage_coverage(open_code: &Value) -> Value {
    let available = open_code["available"] == json!(true);
    let mut counted: Vec<Value> = FILE_USAGE_TOOLS
        .iter()
        .map(|tool| Value::String((*tool).to_string()))
        .collect();
    if available {
        counted.push(Value::String("OpenCode".to_string()));
    }
    let excluded: Vec<Value> = EXCLUDED_USAGE_TOOLS
        .iter()
        .map(|tool| Value::String((*tool).to_string()))
        .collect();
    let open_code_status = if available {
        if open_code["incomplete"] == json!(true) {
            "partial"
        } else {
            "ok"
        }
    } else {
        open_code["reason"].as_str().unwrap_or("unavailable")
    };
    json!({
        "counted": counted,
        "excluded": excluded,
        "openCode": open_code_status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }

    fn pi_line(
        cwd: &str,
        at: &str,
        model: &str,
        input: u64,
        output: u64,
        cost: f64,
        provider: bool,
    ) -> String {
        json!({
            "cwd": cwd,
            "type": "message",
            "timestamp": at,
            "message": {
                "role": "assistant",
                "model": model,
                "timestamp": at,
                "usage": {
                    "input": input,
                    "output": output,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "cost": {"total": cost, "totalFromProvider": provider},
                },
            },
        })
        .to_string()
    }

    #[test]
    fn parses_claude_and_codex_usage_with_dedupe() {
        let claude = [
            json!({
                "type": "assistant",
                "requestId": "req-1",
                "message": {
                    "id": "msg-1",
                    "model": "claude-x",
                    "timestamp": "2026-02-03T04:05:06Z",
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 20,
                        "cache_read_input_tokens": 10,
                        "cache_creation_input_tokens": 5,
                    },
                },
            })
            .to_string(),
            "not json".to_string(),
        ]
        .join("\n");
        let mut seen = HashSet::new();
        let mut probe = UsageProbe::default();
        let first = parse_session_usage("Claude", &claude, false, &mut seen, &mut probe);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].input, 100);
        assert_eq!(first[0].output, 20);
        assert_eq!(first[0].cache_read, 10);
        assert_eq!(first[0].cache_write, 5);
        let replay = parse_session_usage("Claude", &claude, false, &mut seen, &mut probe);
        assert!(replay.is_empty());

        let codex = [
            json!({"type": "turn_context", "payload": {"model": "gpt-x"}}).to_string(),
            json!({
                "type": "event_msg",
                "timestamp": "2026-02-03T04:05:06Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 100,
                            "output_tokens": 40,
                            "cached_input_tokens": 30,
                        },
                        "last_token_usage": {
                            "input_tokens": 100,
                            "output_tokens": 40,
                            "cached_input_tokens": 30,
                        },
                    },
                },
            })
            .to_string(),
        ]
        .join("\n");
        let mut seen = HashSet::new();
        let mut probe = UsageProbe::default();
        let parsed = parse_session_usage("Codex", &codex, false, &mut seen, &mut probe);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].input, 70);
        assert_eq!(parsed[0].output, 40);
        assert_eq!(parsed[0].cache_read, 30);
        assert_eq!(parsed[0].model, "gpt-x");
    }

    #[test]
    fn aggregates_pi_usage_and_marks_truncation_and_limits() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let pi_dir = temp.path().join("pi");
        let file = pi_dir.join("sessions").join("project").join("s1.jsonl");
        let now = chrono::Utc::now();
        let at = now.to_rfc3339();
        let first = pi_line(&project.to_string_lossy(), &at, "m1", 10, 5, 1.25, true);
        let second = pi_line(&project.to_string_lossy(), &at, "m1", 2, 1, 0.5, false);
        write(&file, &format!("{first}\n{second}\n"));
        let env = SessionUsageEnv::for_home(temp.path()).with_pi_coding_agent_dir(&pi_dir);
        let usage = collect_project_usage(&project.to_string_lossy(), &env);
        assert_eq!(usage["scanned"], 1);
        assert_eq!(usage["unreadable"], 0);
        assert_eq!(usage["limited"], false);
        let rows = usage["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["input"], 12);
        assert_eq!(rows[0]["output"], 6);
        assert_eq!(rows[0]["events"], 2);
        assert_eq!(rows[0]["reportedUsd"], 1.25);
        assert_eq!(rows[0]["estimatedUsd"], 0.5);
        assert_eq!(rows[0]["reported"], 1);
        assert_eq!(rows[0]["estimated"], 1);
        assert_eq!(usage["coverage"]["openCode"], "missing");

        let big = pi_dir.join("sessions").join("project").join("big.jsonl");
        write(&big, &format!("{first}\n{}\n", "x".repeat(2 * 1024 * 1024)));
        let truncated = collect_project_usage(&project.to_string_lossy(), &env);
        assert_eq!(truncated["truncated"], 1);
        assert_eq!(truncated["limited"], false);
    }

    fn create_opencode_tables(conn: &Connection, with_messages: bool) {
        conn.execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY, directory TEXT, model TEXT, cost REAL,
                tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
                tokens_cache_read INTEGER, tokens_cache_write INTEGER,
                time_created INTEGER, time_updated INTEGER
            );",
        )
        .unwrap();
        if with_messages {
            conn.execute_batch(
                "CREATE TABLE message (
                    id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,
                    time_updated INTEGER, data TEXT
                );",
            )
            .unwrap();
        }
    }

    #[test]
    fn reads_opencode_sqlite_session_usage_and_coverage() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        let other = temp.path().join("other");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&other).unwrap();
        let db = temp.path().join("opencode.db");
        let conn = Connection::open(&db).unwrap();
        create_opencode_tables(&conn, false);
        let now = chrono::Utc::now().timestamp_millis() as f64;
        let slash = project.to_string_lossy().replace('\\', "/");
        let other_slash = other.to_string_lossy().replace('\\', "/");
        conn.execute(
            "INSERT INTO session VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                "ses_1",
                slash,
                r#"{"id":"gpt-x","providerID":"openai"}"#,
                0.75,
                100,
                50,
                0,
                20,
                5,
                now - 5000.0,
                now
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                "ses_2",
                project.to_string_lossy(),
                "plain-model",
                0.0,
                10,
                4,
                0,
                0,
                0,
                now - 1000.0,
                now - 500.0
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                "ses_other",
                other_slash,
                "gpt-x",
                9.0,
                999,
                999,
                0,
                0,
                0,
                now,
                now
            ],
        )
        .unwrap();
        drop(conn);
        let env = SessionUsageEnv::for_home(temp.path()).with_opencode_db(&db);
        let usage = collect_project_usage(&project.to_string_lossy(), &env);
        assert_eq!(usage["coverage"]["openCode"], "ok");
        assert_eq!(usage["coverage"]["excluded"], json!(["Embit"]));
        assert!(
            usage["coverage"]["counted"]
                .as_array()
                .unwrap()
                .contains(&json!("OpenCode"))
        );
        let rows = usage["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        let first = rows.iter().find(|row| row["id"] == "ses_1").unwrap();
        assert_eq!(first["tool"], "OpenCode");
        assert_eq!(first["model"], "gpt-x");
        assert_eq!(first["input"], 100);
        assert_eq!(first["output"], 50);
        assert_eq!(first["cacheRead"], 20);
        assert_eq!(first["cacheWrite"], 5);
        assert_eq!(first["events"], 1);
        assert_eq!(first["estimated"], 1);
        assert_eq!(first["estimatedUsd"], 0.75);
        assert_eq!(first["reported"], 0);
        let second = rows.iter().find(|row| row["id"] == "ses_2").unwrap();
        assert_eq!(second["model"], "plain-model");
        assert_eq!(second["events"], 1);
        assert_eq!(second["reported"], 0);
        assert_eq!(second["estimated"], 0);
        assert_eq!(second["estimatedUsd"], 0);
    }

    #[test]
    fn reads_opencode_sqlite_messages_and_degrades_missing_or_bad_database() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let db = temp.path().join("opencode.db");
        let conn = Connection::open(&db).unwrap();
        create_opencode_tables(&conn, true);
        let now = chrono::Utc::now().timestamp_millis() as f64;
        let yesterday = now - 86_400_000.0;
        let slash = project.to_string_lossy().replace('\\', "/");
        conn.execute(
            "INSERT INTO session VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                "ses_msg",
                slash,
                "fallback-model",
                0.0,
                0,
                0,
                0,
                0,
                0,
                yesterday as i64,
                now as i64
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                "ses_legacy",
                slash,
                "legacy",
                0.0,
                5,
                6,
                4,
                1,
                0,
                now as i64,
                now as i64
            ],
        )
        .unwrap();
        let message_a = json!({
            "role": "assistant", "modelID": "m-a", "providerID": "openai", "cost": 0.5,
            "time": {"created": yesterday as i64, "completed": yesterday as i64 + 1000},
            "tokens": {"input": 100, "output": 20, "reasoning": 30, "cache": {"read": 10, "write": 5}}
        });
        let message_b = json!({
            "role": "assistant", "modelID": "m-b", "cost": 0,
            "time": {"created": now as i64, "completed": now as i64 + 1000},
            "tokens": {"input": 7, "output": 3, "reasoning": 0, "cache": {"read": 0, "write": 0}}
        });
        let message_zero = json!({
            "role": "assistant", "modelID": "m-b", "cost": 0,
            "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}}
        });
        for (id, time, data) in [
            ("msg_1", yesterday as i64, message_a),
            ("msg_2", now as i64, message_b),
            ("msg_zero", now as i64, message_zero),
            (
                "msg_user",
                now as i64,
                json!({"role": "user", "text": "hi"}),
            ),
        ] {
            conn.execute(
                "INSERT INTO message VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![id, "ses_msg", time, time, data.to_string()],
            )
            .unwrap();
        }
        drop(conn);
        let env = SessionUsageEnv::for_home(temp.path()).with_opencode_db(&db);
        let usage = collect_project_usage(&project.to_string_lossy(), &env);
        let rows = usage["rows"].as_array().unwrap();
        let msg_rows: Vec<&Value> = rows.iter().filter(|row| row["id"] == "ses_msg").collect();
        assert_eq!(msg_rows.len(), 2);
        let row_a = msg_rows.iter().find(|row| row["model"] == "m-a").unwrap();
        assert_eq!(row_a["day"], usage_day(Some(yesterday)));
        assert_eq!(row_a["input"], 100);
        assert_eq!(row_a["output"], 50);
        assert_eq!(row_a["cacheRead"], 10);
        assert_eq!(row_a["cacheWrite"], 5);
        assert_eq!(row_a["estimated"], 1);
        assert_eq!(row_a["estimatedUsd"], 0.5);
        assert_eq!(row_a["reported"], 0);
        let row_b = msg_rows.iter().find(|row| row["model"] == "m-b").unwrap();
        assert_eq!(row_b["day"], usage_day(Some(now)));
        assert_eq!(row_b["events"], 1);
        assert_eq!(row_b["estimated"], 0);
        let legacy = rows.iter().find(|row| row["id"] == "ses_legacy").unwrap();
        assert_eq!(legacy["model"], "legacy");
        assert_eq!(legacy["output"], 10);
        assert_eq!(legacy["events"], 1);
        assert_eq!(legacy["estimated"], 0);

        let missing_env =
            SessionUsageEnv::for_home(temp.path()).with_opencode_db(temp.path().join("missing.db"));
        let missing = collect_project_usage(&project.to_string_lossy(), &missing_env);
        assert_eq!(missing["coverage"]["openCode"], "missing");
        assert_eq!(missing["rows"], json!([]));

        let bad = temp.path().join("bad.db");
        fs::write(&bad, b"not sqlite").unwrap();
        let bad_env = SessionUsageEnv::for_home(temp.path()).with_opencode_db(&bad);
        let failed = collect_project_usage(&project.to_string_lossy(), &bad_env);
        assert_eq!(failed["coverage"]["openCode"], "unexpected-schema");
        assert!(failed["incomplete"].is_null());
        assert_eq!(failed["rows"], json!([]));
    }

    #[test]
    fn usage_index_reuses_unchanged_entries_and_recovers_from_corruption() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let config_dir = temp.path().join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let pi_dir = temp.path().join("pi");
        let file = pi_dir.join("sessions").join("project").join("s1.jsonl");
        let now = chrono::Utc::now();
        let at = now.to_rfc3339();
        write(
            &file,
            &format!(
                "{}\n",
                pi_line(&project.to_string_lossy(), &at, "m1", 10, 5, 1.0, true)
            ),
        );
        let env = SessionUsageEnv::for_home(temp.path()).with_pi_coding_agent_dir(&pi_dir);
        let first =
            collect_project_usage_with_cache(&project.to_string_lossy(), &env, Some(&config_dir));
        assert_eq!(first["rows"][0]["input"], 10);
        let cache_file = config_dir.join("session-usage-index.json");
        let first_index: Value = serde_json::from_slice(&fs::read(&cache_file).unwrap()).unwrap();
        assert_eq!(first_index["version"], 1);
        assert_eq!(first_index["revision"], 1);
        let entries = first_index["entries"].as_object().unwrap();
        assert_eq!(entries.len(), 1);
        let key = entries.keys().next().unwrap();
        assert_eq!(key.len(), 64);
        assert_eq!(entries[key]["bytesRead"], entries[key]["size"]);
        assert_eq!(entries[key]["rows"].as_array().unwrap().len(), 1);
        assert_eq!(entries[key]["keys"], json!([]));
        assert!(entries[key]["updatedAt"].as_f64().unwrap() > 0.0);
        let stamp = entries[key]["updatedAt"].clone();

        let second =
            collect_project_usage_with_cache(&project.to_string_lossy(), &env, Some(&config_dir));
        assert_eq!(second, first);
        let second_index: Value = serde_json::from_slice(&fs::read(&cache_file).unwrap()).unwrap();
        assert_eq!(second_index["revision"], 1, "{second_index}");
        assert_eq!(second_index["entries"][key]["updatedAt"], stamp);

        let second_line = pi_line(&project.to_string_lossy(), &at, "m1", 2, 1, 0.5, false);
        let mut text = fs::read_to_string(&file).unwrap();
        text.push_str(&second_line);
        text.push('\n');
        write(&file, &text);
        let third =
            collect_project_usage_with_cache(&project.to_string_lossy(), &env, Some(&config_dir));
        assert_eq!(third["rows"][0]["input"], 12);
        assert_eq!(third["rows"][0]["events"], 2);
        let third_index: Value = serde_json::from_slice(&fs::read(&cache_file).unwrap()).unwrap();
        assert_eq!(third_index["revision"], 2);
        assert_ne!(third_index["entries"][key]["updatedAt"], stamp);

        fs::write(&cache_file, "{\"version\":1,\"entries\":").unwrap();
        let fourth =
            collect_project_usage_with_cache(&project.to_string_lossy(), &env, Some(&config_dir));
        assert_eq!(fourth["rows"][0]["input"], 12);
        let quarantined = fs::read_dir(&config_dir)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("session-usage-index.json.corrupt-")
            })
            .count();
        assert_eq!(quarantined, 1);
    }
}
