//! Read-only probe of live pane models, delegation readiness and adapter capabilities.
//!
//! Legacy reference: `src/agent-probe.js` and the `/api/agents/probe` route.
use crate::routes::{Output, Query, ok};
use crate::session_usage::{is_absolute_like_js, resolve_path};
use crate::task_dispatch::is_available_agent;
use crate::task_execution::{is_path_inside_project, js_truthy, same_path};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::UNIX_EPOCH,
};

const EXTENSION_AGENTS: &[&str] = &["pi", "omp"];
pub(crate) const RESUMABLE_AGENTS: &[&str] = &["pi", "omp", "embit", "claude", "codex", "opencode"];
const SESSION_HISTORY_AGENTS: &[&str] = &["claude", "codex", "pi", "omp"];
const USAGE_AGENTS: &[&str] = &["claude", "codex", "pi", "omp", "opencode"];
const TAIL_BYTES: u64 = 256 * 1024;
const MAX_MODEL_CHARS: usize = 120;
const MAX_CODEX_FILES: usize = 500;
const MAX_CODEX_DAY_DIRS: usize = 120;
const MAX_PI_SUBDIRS: usize = 200;

static SESSION_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$").expect("session id"));
static OMP_PROFILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("omp profile"));

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn env_value<'a>(env: &'a HashMap<String, String>, key: &str) -> &'a str {
    env.get(key).map(String::as_str).unwrap_or("")
}

fn home_dir(env: &HashMap<String, String>) -> PathBuf {
    [env_value(env, "USERPROFILE"), env_value(env, "HOME")]
        .into_iter()
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn expand_home(value: &str, env: &HashMap<String, String>) -> String {
    let text = value.trim();
    if text.is_empty() {
        return String::new();
    }
    let expanded = if text == "~" {
        home_dir(env)
    } else if let Some(rest) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
        home_dir(env).join(rest)
    } else {
        PathBuf::from(text)
    };
    let resolved = if expanded.is_absolute() {
        expanded
    } else {
        resolve_path(&expanded)
    };
    crate::state::display_path(&resolved)
}

fn existing_file(candidate: Option<&str>) -> Option<PathBuf> {
    let text = candidate?.trim();
    if text.is_empty() || text.contains('\0') {
        return None;
    }
    let resolved = resolve_path(Path::new(text));
    fs::metadata(&resolved)
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|_| resolved)
}

fn model_value(value: Option<&Value>) -> String {
    let Some(text) = value.and_then(Value::as_str) else {
        return String::new();
    };
    text.trim().chars().take(MAX_MODEL_CHARS).collect()
}

fn unknown_model() -> Value {
    json!({"name": Value::Null, "source": Value::Null})
}

fn comparable_path_key(value: &str) -> String {
    let text = value.trim();
    if text.is_empty() {
        return String::new();
    }
    let resolved = resolve_path(Path::new(text));
    let mut display = crate::state::display_path(&resolved);
    if cfg!(windows) {
        display = display.replace('/', "\\").to_lowercase();
    }
    let trimmed = display.trim_end_matches(['/', '\\']).to_string();
    if trimmed.is_empty() { display } else { trimmed }
}

fn read_tail_lines(file: &Path, max_bytes: u64) -> Vec<String> {
    let Ok(metadata) = fs::metadata(file) else {
        return Vec::new();
    };
    if !metadata.is_file() || metadata.len() == 0 {
        return Vec::new();
    }
    let size = metadata.len();
    let read_len = size.min(max_bytes);
    let start = size - read_len;
    let mut bytes = vec![0u8; read_len as usize];
    let Ok(mut handle) = File::open(file) else {
        return Vec::new();
    };
    if handle.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let Ok(read) = handle.read(&mut bytes) else {
        return Vec::new();
    };
    bytes.truncate(read);
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<String> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
        .collect();
    if size > max_bytes && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

fn scan_json_lines_reversed<F>(lines: &[String], pick: F) -> Option<Value>
where
    F: Fn(&Value) -> Option<Value>,
{
    for line in lines.iter().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(found) = pick(&row) {
            return Some(found);
        }
    }
    None
}

// --- Session file discovery and model detection ---

fn claude_config_dir(env: &HashMap<String, String>) -> PathBuf {
    let override_dir = env_value(env, "CLAUDE_CONFIG_DIR");
    if !override_dir.is_empty() {
        return resolve_path(Path::new(override_dir));
    }
    home_dir(env).join(".claude")
}

fn encode_claude_project_dir(cwd: &str) -> String {
    cwd.trim()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect()
}

fn codex_home_dir(env: &HashMap<String, String>) -> PathBuf {
    let override_dir = env_value(env, "CODEX_HOME");
    if !override_dir.is_empty() {
        return resolve_path(Path::new(override_dir));
    }
    home_dir(env).join(".codex")
}

fn claude_session_file(pane: &Value, env: &HashMap<String, String>) -> Option<PathBuf> {
    let session = pane.get("agentSession");
    let direct = existing_file(
        session
            .and_then(|value| value.get("path"))
            .and_then(Value::as_str),
    );
    if direct.is_some() {
        return direct;
    }
    let id = session
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let cwd = pane.get("cwd").and_then(Value::as_str).unwrap_or("");
    if !SESSION_ID_RE.is_match(id) || cwd.is_empty() {
        return None;
    }
    let candidate = claude_config_dir(env)
        .join("projects")
        .join(encode_claude_project_dir(cwd))
        .join(format!("{id}.jsonl"));
    existing_file(Some(&candidate.to_string_lossy()))
}

fn codex_day_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let Ok(years) = fs::read_dir(root) else {
        return Vec::new();
    };
    for year in years.flatten() {
        if !year.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let year_name = year.file_name().to_string_lossy().to_string();
        if year_name.len() != 4 || !year_name.chars().all(|ch| ch.is_ascii_digit()) {
            continue;
        }
        let Ok(months) = fs::read_dir(year.path()) else {
            continue;
        };
        for month in months.flatten() {
            if !month.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let month_name = month.file_name().to_string_lossy().to_string();
            if month_name.len() != 2 || !month_name.chars().all(|ch| ch.is_ascii_digit()) {
                continue;
            }
            let Ok(days) = fs::read_dir(month.path()) else {
                continue;
            };
            for day in days.flatten() {
                if !day.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let day_name = day.file_name().to_string_lossy().to_string();
                if day_name.len() != 2 || !day_name.chars().all(|ch| ch.is_ascii_digit()) {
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

fn read_first_json_line(file: &Path) -> Option<Value> {
    let metadata = fs::metadata(file).ok()?;
    let limit = metadata.len().clamp(1, 512 * 1024) as usize;
    let mut handle = File::open(file).ok()?;
    let mut bytes = vec![0u8; limit];
    let read = handle.read(&mut bytes).ok()?;
    bytes.truncate(read);
    let text = String::from_utf8_lossy(&bytes);
    let line = text.split('\n').next().unwrap_or("").trim_end_matches('\r');
    if line.is_empty() {
        return None;
    }
    serde_json::from_str(line).ok()
}

fn codex_session_file(pane: &Value, env: &HashMap<String, String>) -> Option<PathBuf> {
    let session = pane.get("agentSession");
    let direct = existing_file(
        session
            .and_then(|value| value.get("path"))
            .and_then(Value::as_str),
    );
    if direct.is_some() {
        return direct;
    }
    let id = session
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let cwd = pane
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| pane.get("projectPath").and_then(Value::as_str))
        .unwrap_or("");
    if !SESSION_ID_RE.is_match(id) || cwd.is_empty() {
        return None;
    }
    let target_key = comparable_path_key(cwd);
    let root = codex_home_dir(env).join("sessions");
    let mut files: Vec<(PathBuf, i64)> = Vec::new();
    for dir in codex_day_dirs(&root) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut count = 0usize;
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(".jsonl") {
                continue;
            }
            let file = entry.path();
            let modified = fs::metadata(&file)
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            files.push((file, modified));
            count += 1;
            if count >= MAX_CODEX_FILES || files.len() >= MAX_CODEX_FILES {
                break;
            }
        }
        if files.len() >= MAX_CODEX_FILES {
            break;
        }
    }
    files.sort_by_key(|entry| std::cmp::Reverse(entry.1));
    for (file, _) in files.into_iter().take(MAX_CODEX_FILES) {
        let Some(meta) = read_first_json_line(&file) else {
            continue;
        };
        if meta.get("type").and_then(Value::as_str) != Some("session_meta") {
            continue;
        }
        let Some(payload) = meta.get("payload").and_then(Value::as_object) else {
            continue;
        };
        let session_id = payload
            .get("session_id")
            .and_then(Value::as_str)
            .or_else(|| payload.get("id").and_then(Value::as_str))
            .unwrap_or("")
            .trim();
        if session_id != id {
            continue;
        }
        let meta_cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
        if meta_cwd.is_empty() || comparable_path_key(meta_cwd) != target_key {
            continue;
        }
        if let Some(found) = existing_file(Some(&file.to_string_lossy())) {
            return Some(found);
        }
    }
    None
}

fn pi_omp_roots(env: &HashMap<String, String>) -> [(&'static str, PathBuf); 2] {
    let home = home_dir(env);
    let override_dir = env_value(env, "PI_CODING_AGENT_DIR");
    let override_path = if !override_dir.trim().is_empty() {
        Some(resolve_path(Path::new(override_dir.trim())))
    } else {
        None
    };
    let pi_dir = override_path
        .clone()
        .unwrap_or_else(|| home.join(".pi").join("agent"));
    let omp_dir = override_path.unwrap_or_else(|| {
        let profile = env_value(env, "OMP_PROFILE").trim();
        if OMP_PROFILE_RE.is_match(profile) {
            home.join(".omp")
                .join("profiles")
                .join(profile)
                .join("agent")
        } else {
            home.join(".omp").join("agent")
        }
    });
    [
        ("pi", pi_dir.join("sessions")),
        ("omp", omp_dir.join("sessions")),
    ]
}

fn locate_pi_omp_session_file(
    agent_id: &str,
    session_id: &str,
    env: &HashMap<String, String>,
) -> Option<PathBuf> {
    if !SESSION_ID_RE.is_match(session_id) {
        return None;
    }
    let root = pi_omp_roots(env)
        .into_iter()
        .find(|(id, _)| *id == agent_id)?
        .1;
    let real_root = fs::canonicalize(&root).ok()?;
    let mut candidates = vec![root.join(format!("{session_id}.jsonl"))];
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten().take(MAX_PI_SUBDIRS) {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                candidates.push(entry.path().join(format!("{session_id}.jsonl")));
            }
        }
    }
    for candidate in candidates {
        let Ok(real) = fs::canonicalize(&candidate) else {
            continue;
        };
        if !real.starts_with(&real_root) {
            continue;
        }
        if fs::metadata(&real).is_ok_and(|metadata| metadata.is_file()) {
            return Some(real);
        }
    }
    None
}

fn opencode_database_path(env: &HashMap<String, String>) -> PathBuf {
    let explicit = env_value(env, "OPENCODE_DB");
    if !explicit.is_empty() {
        return resolve_path(Path::new(explicit));
    }
    let data_home = env_value(env, "XDG_DATA_HOME");
    let base = if data_home.is_empty() {
        home_dir(env).join(".local").join("share")
    } else {
        resolve_path(Path::new(data_home))
    };
    base.join("opencode").join("opencode.db")
}

fn sqlite_columns(connection: &Connection, table: &str) -> Vec<String> {
    let Ok(mut statement) = connection.prepare(&format!("PRAGMA table_info({table})")) else {
        return Vec::new();
    };
    let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(1)) else {
        return Vec::new();
    };
    rows.filter_map(Result::ok).collect()
}

fn parse_stored_model(raw: &str) -> Option<Value> {
    if raw.trim().is_empty() {
        return None;
    }
    if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(raw) {
        let name = object
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !name.is_empty() {
            let mut map = Map::new();
            map.insert(
                "name".into(),
                json!(name.chars().take(MAX_MODEL_CHARS).collect::<String>()),
            );
            let provider = object
                .get("providerID")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| value.chars().take(80).collect::<String>());
            if let Some(provider) = provider {
                map.insert("provider".into(), json!(provider));
            }
            return Some(Value::Object(map));
        }
    }
    let plain = raw.trim();
    if plain.is_empty() {
        None
    } else {
        Some(json!({
            "name": plain.chars().take(MAX_MODEL_CHARS).collect::<String>(),
        }))
    }
}

fn read_opencode_session_model(session_id: &str, env: &HashMap<String, String>) -> Option<Value> {
    if session_id.is_empty() {
        return None;
    }
    let file = opencode_database_path(env);
    if !fs::metadata(&file).is_ok_and(|metadata| metadata.is_file()) {
        return None;
    }
    let connection = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let session_columns = sqlite_columns(&connection, "session");
    if session_columns.iter().any(|name| name == "id")
        && session_columns.iter().any(|name| name == "model")
    {
        let raw: Option<String> = connection
            .query_row(
                "SELECT model FROM session WHERE id = ?1",
                [session_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten();
        if let Some(raw) = raw
            && let Some(mut parsed) = parse_stored_model(&raw)
            && let Some(object) = parsed.as_object_mut()
        {
            object.insert("source".into(), json!("opencode-db"));
            return Some(parsed);
        }
    }
    let message_columns = sqlite_columns(&connection, "message");
    if message_columns.iter().any(|name| name == "session_id")
        && message_columns.iter().any(|name| name == "data")
    {
        let order = if message_columns.iter().any(|name| name == "time_updated") {
            " ORDER BY time_updated DESC"
        } else {
            ""
        };
        let sql = format!("SELECT data FROM message WHERE session_id = ?1{order} LIMIT 20");
        let Ok(mut statement) = connection.prepare(&sql) else {
            return None;
        };
        let Ok(rows) = statement.query_map([session_id], |row| row.get::<_, Option<String>>(0))
        else {
            return None;
        };
        for raw in rows.flatten().flatten() {
            let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if object.get("role").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let name = object
                .get("modelID")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let mut map = Map::new();
            map.insert(
                "name".into(),
                json!(name.chars().take(MAX_MODEL_CHARS).collect::<String>()),
            );
            let provider = object
                .get("providerID")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| value.chars().take(80).collect::<String>());
            if let Some(provider) = provider {
                map.insert("provider".into(), json!(provider));
            }
            map.insert("source".into(), json!("opencode-db"));
            return Some(Value::Object(map));
        }
    }
    None
}

fn detect_pane_model(
    pane: &Value,
    env: &HashMap<String, String>,
    adapter: Option<&Value>,
) -> Value {
    let adapter_id = adapter
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str);
    let has_session = pane.get("agentSession").is_some_and(js_truthy);
    if !has_session && adapter_id != Some("embit") {
        return unknown_model();
    }
    let agent_id = adapter_id
        .or_else(|| {
            pane.get("agent")
                .and_then(|agent| agent.get("id"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            pane.get("agentSession")
                .and_then(|session| session.get("agent"))
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    match agent_id {
        "claude" => {
            let Some(file) = claude_session_file(pane, env) else {
                return unknown_model();
            };
            let lines = read_tail_lines(&file, TAIL_BYTES);
            scan_json_lines_reversed(&lines, |row| {
                let message = row.get("message").filter(|value| value.is_object())?;
                let role = message.get("role").and_then(Value::as_str).unwrap_or("");
                if !role.is_empty() && role != "assistant" {
                    return None;
                }
                let name = model_value(message.get("model"));
                (!name.is_empty()).then(|| json!({"name": name, "source": "claude-session"}))
            })
            .unwrap_or_else(unknown_model)
        }
        "codex" => {
            let Some(file) = codex_session_file(pane, env) else {
                return unknown_model();
            };
            let lines = read_tail_lines(&file, TAIL_BYTES);
            scan_json_lines_reversed(&lines, |row| {
                let row_type = row.get("type").and_then(Value::as_str).unwrap_or("");
                let raw = match row_type {
                    "turn_context" => row.get("payload").and_then(|payload| payload.get("model")),
                    "token_usage_record" => row.get("model"),
                    "session_meta" => row.get("payload").and_then(|payload| payload.get("model")),
                    _ => None,
                };
                let name = model_value(raw);
                (!name.is_empty()).then(|| json!({"name": name, "source": "codex-session"}))
            })
            .unwrap_or_else(unknown_model)
        }
        "pi" | "omp" => {
            let session = pane.get("agentSession");
            let mut file = existing_file(
                session
                    .and_then(|value| value.get("path"))
                    .and_then(Value::as_str),
            );
            if file.is_none() {
                let session_id = session
                    .and_then(|value| value.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                file = locate_pi_omp_session_file(agent_id, session_id, env);
            }
            let Some(file) = file else {
                return unknown_model();
            };
            let lines = read_tail_lines(&file, TAIL_BYTES);
            let source = if agent_id == "pi" {
                "pi-session"
            } else {
                "omp-session"
            };
            scan_json_lines_reversed(&lines, |row| {
                if row.get("type").and_then(Value::as_str) == Some("model_change") {
                    let payload = row.get("payload");
                    let name = [
                        model_value(row.get("model")),
                        model_value(row.get("modelId")),
                        model_value(payload.and_then(|value| value.get("model"))),
                        model_value(payload.and_then(|value| value.get("modelId"))),
                    ]
                    .into_iter()
                    .find(|value| !value.is_empty());
                    if let Some(name) = name {
                        return Some(json!({"name": name, "source": source}));
                    }
                }
                let message = row.get("message").filter(|value| value.is_object());
                if message
                    .and_then(|value| value.get("role"))
                    .and_then(Value::as_str)
                    == Some("assistant")
                {
                    let name = [
                        model_value(message.and_then(|value| value.get("model"))),
                        model_value(row.get("model")),
                    ]
                    .into_iter()
                    .find(|value| !value.is_empty());
                    if let Some(name) = name {
                        return Some(json!({"name": name, "source": source}));
                    }
                }
                None
            })
            .unwrap_or_else(unknown_model)
        }
        "opencode" => {
            let session_id = pane
                .get("agentSession")
                .and_then(|value| value.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            read_opencode_session_model(session_id, env).unwrap_or_else(unknown_model)
        }
        "embit" => {
            let executable = adapter
                .and_then(|value| value.get("path"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            let cwd = pane
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            match (executable, cwd) {
                (Some(executable), Some(cwd)) => {
                    match crate::embit::embit_project_model(
                        Path::new(executable),
                        Path::new(cwd),
                        env,
                    ) {
                        Some(model) => {
                            json!({"name": model_value(Some(&json!(model))), "source": "embit-config"})
                        }
                        None => unknown_model(),
                    }
                }
                _ => unknown_model(),
            }
        }
        _ => unknown_model(),
    }
}

// --- Capabilities ---

struct McpState {
    available: bool,
    codex_profile: bool,
    merge: HashMap<String, Value>,
}

impl McpState {
    fn from_env(env: &HashMap<String, String>) -> Self {
        Self {
            available: true,
            codex_profile: codex_home_dir(env).is_dir(),
            merge: HashMap::new(),
        }
    }
}

fn mcp_injection_mode(adapter: &Value) -> &'static str {
    let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
    if let Some(value) = adapter.get("mcpInjection").and_then(Value::as_str)
        && matches!(value, "mcp" | "cli-hint" | "merge" | "none")
    {
        return match value {
            "mcp" => "mcp",
            "cli-hint" => "cli-hint",
            "merge" => "merge",
            _ => "none",
        };
    }
    match id {
        "claude" | "codex" | "opencode" => "mcp",
        "omp" => "cli-hint",
        "pi" | "embit" => "merge",
        _ => "none",
    }
}

fn adapter_status_source(adapter: &Value) -> String {
    if let Some(value) = adapter.get("statusSource").and_then(Value::as_str)
        && matches!(value, "manifest" | "extension" | "program-status" | "none")
    {
        return value.to_string();
    }
    let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
    if matches!(id, "pi" | "omp") {
        return "extension".to_string();
    }
    if adapter
        .get("manifest")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty())
    {
        "manifest".to_string()
    } else {
        "program-status".to_string()
    }
}

pub(crate) fn resume_spec(adapter: &Value) -> Value {
    if let Some(value) = adapter.get("resume").filter(|value| value.is_object()) {
        return value.clone();
    }
    let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
    match id {
        "pi" => json!({"pathFlag": "--session", "idFlag": "--session-id"}),
        "omp" => json!({"pathFlag": "--resume=", "idFlag": "--session-id="}),
        "embit" => json!({"idFlag": "--session"}),
        "claude" => json!({"idFlag": "--resume", "forkFlag": "--fork-session"}),
        "codex" => json!({"subcommand": "resume"}),
        "opencode" => json!({"idFlag": "--session"}),
        _ => Value::Null,
    }
}

fn adapter_mcp_injection(adapter: &Value, mcp: &McpState) -> Value {
    let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
    let mode = mcp_injection_mode(adapter);
    let merge = if mode == "merge" {
        mcp.merge.get(id)
    } else {
        None
    };
    let (active, detail, file, restored_at): (bool, Value, Value, Value) = match mode {
        "mcp" => {
            let detail = match id {
                "claude" => "--mcp-config claude.json",
                "codex" => "-p agentsplit-mcp (CODEX_HOME profile)",
                "opencode" => "OPENCODE_CONFIG_CONTENT (mcp.servers.agentsplit) + --standalone",
                _ => "MCP config injected",
            };
            (mcp.available, json!(detail), Value::Null, Value::Null)
        }
        "cli-hint" => (
            mcp.available,
            json!("--append-system-prompt tools-hint-<project>.md (agentsplit-mcp CLI wrapper)"),
            Value::Null,
            Value::Null,
        ),
        "merge" => {
            let active = merge
                .and_then(|value| value.get("active"))
                .is_some_and(js_truthy);
            let merge_file = merge
                .and_then(|value| value.get("file"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            let detail = merge_file
                .map(|value| format!("临时合并 {value}"))
                .unwrap_or_else(|| "启动时临时合并 mcp.json（备份/还原）".to_string());
            let file = merge_file.map_or(Value::Null, |value| json!(value));
            let restored = merge
                .and_then(|value| value.get("restoredAt"))
                .filter(|value| js_truthy(value))
                .cloned()
                .unwrap_or(Value::Null);
            (active, json!(detail), file, restored)
        }
        _ => (false, Value::Null, Value::Null, Value::Null),
    };
    json!({
        "mode": mode,
        "active": active,
        "detail": detail,
        "file": file,
        "restoredAt": restored_at,
    })
}

fn has_agentsplit_extension(agent_id: &str, env: &HashMap<String, String>) -> bool {
    let home = home_dir(env);
    let config_dir = if agent_id == "omp" {
        let profile = env_value(env, "OMP_PROFILE").trim();
        if OMP_PROFILE_RE.is_match(profile) {
            home.join(".omp")
                .join("profiles")
                .join(profile)
                .join("agent")
        } else {
            let override_dir = env_value(env, "PI_CODING_AGENT_DIR");
            if !override_dir.is_empty() {
                PathBuf::from(expand_home(override_dir, env))
            } else {
                home.join(".omp").join("agent")
            }
        }
    } else {
        let override_dir = env_value(env, "PI_CODING_AGENT_DIR");
        if !override_dir.is_empty() {
            PathBuf::from(expand_home(override_dir, env))
        } else {
            home.join(".pi").join("agent")
        }
    };
    config_dir
        .join("extensions")
        .join("agentsplit-state-extension.ts")
        .exists()
}

fn adapter_capabilities(adapter: &Value, mcp: &McpState, env: &HashMap<String, String>) -> Value {
    let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
    let executable = adapter
        .get("path")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let installed = executable.is_some();
    let manifest = adapter
        .get("manifestVersion")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty());
    let extension_capable = EXTENSION_AGENTS.contains(&id);
    let bridge_enabled = env_value(env, "AGENTSPLIT_HERDR_BRIDGE") != "0";
    let extension = extension_capable && (bridge_enabled || has_agentsplit_extension(id, env));

    let mut mode = "none";
    let mut detail: Option<String> = None;
    if id == "claude" && mcp.available {
        mode = "mcp";
        detail = Some("--mcp-config claude.json".to_string());
    } else if id == "codex" {
        if mcp.available {
            if mcp.codex_profile {
                mode = "mcp";
                detail = Some("-p agentsplit-mcp (CODEX_HOME profile)".to_string());
            } else {
                detail = Some("CODEX_HOME directory missing: profile not generated".to_string());
            }
        }
    } else if id == "opencode" && mcp.available {
        mode = "mcp";
        detail =
            Some("OPENCODE_CONFIG_CONTENT (mcp.servers.agentsplit) + --standalone".to_string());
    } else if id == "omp" && mcp.available {
        mode = "cli-hint";
        detail = Some(
            "--append-system-prompt tools-hint-<project>.md (agentsplit-mcp CLI wrapper)"
                .to_string(),
        );
    } else if (id == "pi" || id == "embit")
        && mcp.available
        && let Some(merge) = mcp.merge.get(id)
        && merge.get("active").is_some_and(js_truthy)
    {
        mode = "merge";
        let file = merge
            .get("file")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("mcp.json");
        detail = Some(format!("临时合并 {file}"));
    }

    let delegatable = manifest || extension;
    let delegation_blocker = if delegatable {
        Value::Null
    } else if extension_capable {
        json!("extension-not-enabled")
    } else {
        json!("no-status-detector")
    };
    let launch_args = adapter
        .get("launchArgs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    json!({
        "installed": installed,
        "executable": executable,
        "toolInjection": {
            "mode": mode,
            "mcp": mode == "mcp",
            "cliHint": mode == "cli-hint",
            "merge": mode == "merge",
            "detail": detail,
        },
        "mcpInjection": adapter_mcp_injection(adapter, mcp),
        "statusSource": adapter_status_source(adapter),
        "launchArgs": launch_args,
        "resume": resume_spec(adapter),
        "canSelfReport": mode != "none",
        "statusDetection": {
            "manifest": manifest,
            "extension": extension,
            "programStatus": true,
        },
        "delegatable": delegatable,
        "delegationBlocker": delegation_blocker,
        "resumable": RESUMABLE_AGENTS.contains(&id),
        "sessionHistory": SESSION_HISTORY_AGENTS.contains(&id),
        "usage": USAGE_AGENTS.contains(&id),
        "remote": false,
    })
}

fn describe_pane_delegation(pane: Option<&Value>, capabilities: Option<&Value>) -> Value {
    let Some(pane) = pane.filter(|value| js_truthy(value)) else {
        return json!({"ready": false, "reason": "missing"});
    };
    if !pane.get("running").is_some_and(js_truthy) {
        return json!({"ready": false, "reason": "not-running"});
    }
    if pane.get("inputLocked").is_some_and(js_truthy) {
        return json!({"ready": false, "reason": "input-locked"});
    }
    if pane.get("delegatePending").is_some_and(js_truthy) {
        return json!({"ready": false, "reason": "delegate-pending"});
    }
    let agent = pane.get("agent");
    let agent_id = agent.and_then(|value| value.get("id"));
    if !agent_id.is_some_and(js_truthy) {
        return json!({"ready": false, "reason": "not-an-agent"});
    }
    let source = agent
        .and_then(|value| value.get("source"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("none");
    let program_state = pane
        .get("programStatus")
        .and_then(|value| value.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let program_idle = matches!(program_state, "idle" | "done");
    if pane.get("remote").is_some_and(js_truthy) && !(source == "program-status" && program_idle) {
        return json!({"ready": false, "reason": "remote"});
    }
    let trusted =
        matches!(source, "process" | "extension") || (source == "program-status" && program_idle);
    if !trusted {
        let reason = if source == "signal" {
            "identity-signal-only".to_string()
        } else {
            format!("identity-{source}")
        };
        return json!({"ready": false, "reason": reason});
    }
    let status = pane.get("status").and_then(Value::as_str).unwrap_or("");
    if status != "idle" {
        if status == "unknown"
            && source != "program-status"
            && let Some(capabilities) = capabilities
            && capabilities.get("delegatable") != Some(&Value::Bool(true))
        {
            let blocker = capabilities
                .get("delegationBlocker")
                .and_then(Value::as_str)
                .unwrap_or("manifest missing");
            return json!({
                "ready": false,
                "reason": format!("no-status-detector ({blocker})"),
            });
        }
        return json!({"ready": false, "reason": format!("status-{status}")});
    }
    json!({"ready": true, "reason": Value::Null})
}

fn pane_in_project(pane: &Value, project_path: &str) -> bool {
    let pane_project = pane
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !pane_project.is_empty() && same_path(pane_project, project_path) {
        return true;
    }
    let cwd = pane.get("cwd").and_then(Value::as_str).unwrap_or("");
    is_path_inside_project(cwd, project_path)
}

fn process_scan_enabled(env: &HashMap<String, String>) -> bool {
    env.get("AGENTSPLIT_PROCESS_SCAN").map(String::as_str) != Some("0")
}

fn probe_agents(
    adapters: &[Value],
    panes: &[Value],
    env: &HashMap<String, String>,
    project_path: &str,
    pane_id: &str,
) -> Value {
    let mcp = McpState::from_env(env);
    let mut caps_by_id: HashMap<String, Value> = HashMap::new();
    let mut adapter_list: Vec<Value> = Vec::new();
    for adapter in adapters {
        let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
        let capabilities = adapter_capabilities(adapter, &mcp, env);
        caps_by_id.insert(id.to_string(), capabilities.clone());
        let name = adapter
            .get("name")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or(id);
        adapter_list.push(json!({
            "id": id,
            "name": name,
            "manifestVersion": adapter.get("manifestVersion").cloned().unwrap_or(Value::Null),
            "capabilities": capabilities,
        }));
    }
    adapter_list.sort_by(|left, right| {
        let left_installed = left["capabilities"]["installed"].as_bool().unwrap_or(false);
        let right_installed = right["capabilities"]["installed"]
            .as_bool()
            .unwrap_or(false);
        right_installed.cmp(&left_installed).then_with(|| {
            left["id"]
                .as_str()
                .unwrap_or("")
                .cmp(right["id"].as_str().unwrap_or(""))
        })
    });

    let filter_project = if project_path.is_empty() {
        String::new()
    } else {
        crate::state::display_path(&resolve_path(Path::new(project_path)))
    };
    let adapters_by_id: HashMap<&str, &Value> = adapters
        .iter()
        .filter_map(|adapter| {
            adapter
                .get("id")
                .and_then(Value::as_str)
                .map(|id| (id, adapter))
        })
        .collect();

    let mut pane_results: Vec<Value> = Vec::new();
    for pane in panes {
        let id = pane.get("id").and_then(Value::as_str).unwrap_or("");
        if !pane_id.is_empty() && id != pane_id {
            continue;
        }
        if !filter_project.is_empty() && !pane_in_project(pane, &filter_project) {
            continue;
        }
        let agent = pane.get("agent");
        let agent_id = agent
            .and_then(|value| value.get("id"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let adapter = agent_id.and_then(|id| adapters_by_id.get(id).copied());
        let capabilities = agent_id.and_then(|id| caps_by_id.get(id)).cloned();
        let model = match agent_id {
            Some(_) => detect_pane_model(pane, env, adapter),
            None => unknown_model(),
        };
        let session = match pane.get("agentSession") {
            Some(value) if js_truthy(value) => {
                let field = |key: &str| {
                    value
                        .get(key)
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                        .map_or(Value::Null, |text| json!(text))
                };
                json!({
                    "agent": field("agent"),
                    "id": field("id"),
                    "path": field("path"),
                })
            }
            _ => Value::Null,
        };
        let text_or_null = |key: &str| {
            pane.get(key)
                .filter(|value| js_truthy(value))
                .cloned()
                .unwrap_or(Value::Null)
        };
        pane_results.push(json!({
            "id": id,
            "title": pane.get("title").cloned().unwrap_or(Value::Null),
            "cwd": pane.get("cwd").cloned().unwrap_or(Value::Null),
            "projectPath": text_or_null("projectPath"),
            "agentId": agent_id.map_or(Value::Null, |value| json!(value)),
            "agentName": agent
                .and_then(|value| value.get("name"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map_or(Value::Null, |value| json!(value)),
            "identitySource": agent
                .and_then(|value| value.get("source"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map_or(Value::Null, |value| json!(value)),
            "status": pane.get("status").cloned().unwrap_or(Value::Null),
            "statusSource": text_or_null("statusSource"),
            "statusMessage": text_or_null("statusMessage"),
            "running": pane.get("running").is_some_and(js_truthy),
            "remote": pane.get("remote").is_some_and(js_truthy),
            "inputLocked": pane.get("inputLocked") == Some(&Value::Bool(true)),
            "delegatePending": pane.get("delegatePending") == Some(&Value::Bool(true)),
            "stateChangedAt": text_or_null("stateChangedAt"),
            "idleAgent": is_available_agent(pane),
            "delegation": describe_pane_delegation(Some(pane), capabilities.as_ref()),
            "session": session,
            "model": model,
            "capabilities": capabilities.unwrap_or(Value::Null),
        }));
    }

    json!({
        "probedAt": now_ms(),
        "projectPath": if filter_project.is_empty() { Value::Null } else { json!(filter_project) },
        "paneId": if pane_id.is_empty() { Value::Null } else { json!(pane_id) },
        "processScan": {"enabled": process_scan_enabled(env)},
        "panes": pane_results,
        "adapters": adapter_list,
    })
}

// --- Route ---

fn probe_query_params(query: &Query) -> ApiResult<(String, String)> {
    let project_path = query
        .get("path")
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    if !project_path.is_empty() && !is_absolute_like_js(&project_path) {
        return Err(ApiError::new(400, "INVALID_PATH", "path 必须是绝对路径"));
    }
    let pane_id: String = query
        .get("paneId")
        .map(|value| value.trim())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect();
    Ok((project_path, pane_id))
}

pub(crate) fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
) -> Option<ApiResult<Output>> {
    if path != "/api/agents/probe" {
        return None;
    }
    if *method != Method::GET {
        return Some(Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "不支持的请求方法",
        )));
    }
    let result = (|| {
        let (project_path, pane_id) = probe_query_params(query)?;
        let adapters = state.adapters_value();
        let panes = state.panes.list();
        let mut env: HashMap<String, String> = std::env::vars().collect();
        if !state.process_scan_enabled() {
            env.insert("AGENTSPLIT_PROCESS_SCAN".into(), "0".into());
        }
        Ok(ok(probe_agents(
            &adapters,
            &panes,
            &env,
            &project_path,
            &pane_id,
        )))
    })();
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_with(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn find_adapter<'a>(probe: &'a Value, id: &str) -> &'a Value {
        probe["adapters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|adapter| adapter["id"] == id)
            .unwrap()
    }

    #[test]
    fn capabilities_cover_mcp_modes_extensions_and_resume_specs() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let codex_home = temp.path().join("codex");
        fs::create_dir_all(&codex_home).unwrap();
        let env = env_with(&[
            ("USERPROFILE", home.to_str().unwrap()),
            ("HOME", home.to_str().unwrap()),
            ("CODEX_HOME", codex_home.to_str().unwrap()),
        ]);
        let adapters = vec![
            json!({"id":"claude","name":"Claude Code","installed":true,"path":"/usr/local/bin/claude","manifestVersion":"1.0.0","statusSource":"manifest","mcpInjection":"mcp","manifest":"claude.toml","resume":null,"launchArgs":["--foo"]}),
            json!({"id":"codex","name":"Codex","installed":true,"path":"/usr/local/bin/codex","manifestVersion":"1.0.0","statusSource":"manifest","mcpInjection":"mcp","manifest":"codex.toml","resume":null,"launchArgs":[]}),
            json!({"id":"omp","name":"Oh My Pi","installed":true,"path":"/home/me/.omp/bin/omp","manifestVersion":null,"statusSource":"extension","mcpInjection":"cli-hint","manifest":null,"resume":null,"launchArgs":[]}),
            json!({"id":"pi","name":"Pi","installed":false,"path":null,"manifestVersion":null,"statusSource":"extension","mcpInjection":"merge","manifest":null,"resume":null,"launchArgs":[]}),
            json!({"id":"embit","name":"Embit","installed":true,"path":"/opt/embit/embit-agent","manifestVersion":"0.7.0","statusSource":"manifest","mcpInjection":"merge","manifest":"embit.toml","resume":null,"launchArgs":[]}),
        ];
        let probe = probe_agents(&adapters, &[], &env, "", "");
        let ids: Vec<&str> = probe["adapters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|adapter| adapter["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["claude", "codex", "embit", "omp", "pi"]);

        let claude = find_adapter(&probe, "claude");
        assert_eq!(claude["manifestVersion"], "1.0.0");
        let caps = &claude["capabilities"];
        assert_eq!(caps["installed"], true);
        assert_eq!(caps["executable"], "/usr/local/bin/claude");
        assert_eq!(caps["toolInjection"]["mode"], "mcp");
        assert_eq!(caps["toolInjection"]["mcp"], true);
        assert_eq!(caps["toolInjection"]["detail"], "--mcp-config claude.json");
        assert_eq!(caps["mcpInjection"]["mode"], "mcp");
        assert_eq!(caps["mcpInjection"]["active"], true);
        assert_eq!(caps["mcpInjection"]["file"], Value::Null);
        assert_eq!(caps["statusSource"], "manifest");
        assert_eq!(caps["launchArgs"], json!(["--foo"]));
        assert_eq!(
            caps["resume"],
            json!({"idFlag": "--resume", "forkFlag": "--fork-session"})
        );
        assert_eq!(caps["canSelfReport"], true);
        assert_eq!(
            caps["statusDetection"],
            json!({"manifest": true, "extension": false, "programStatus": true})
        );
        assert_eq!(caps["delegatable"], true);
        assert_eq!(caps["delegationBlocker"], Value::Null);
        assert_eq!(caps["resumable"], true);
        assert_eq!(caps["sessionHistory"], true);
        assert_eq!(caps["usage"], true);
        assert_eq!(caps["remote"], false);

        let codex = find_adapter(&probe, "codex");
        assert_eq!(codex["capabilities"]["toolInjection"]["mode"], "mcp");
        assert_eq!(
            codex["capabilities"]["resume"],
            json!({"subcommand": "resume"})
        );
        let missing_codex = env_with(&[
            ("USERPROFILE", home.to_str().unwrap()),
            ("HOME", home.to_str().unwrap()),
            (
                "CODEX_HOME",
                temp.path().join("missing-codex").to_str().unwrap(),
            ),
        ]);
        let probe_missing = probe_agents(&adapters[..2], &[], &missing_codex, "", "");
        let codex_missing = &find_adapter(&probe_missing, "codex")["capabilities"];
        assert_eq!(codex_missing["toolInjection"]["mode"], "none");
        assert_eq!(
            codex_missing["toolInjection"]["detail"],
            "CODEX_HOME directory missing: profile not generated"
        );
        assert_eq!(codex_missing["mcpInjection"]["active"], true);

        let omp = find_adapter(&probe, "omp");
        assert_eq!(omp["capabilities"]["toolInjection"]["mode"], "cli-hint");
        assert_eq!(omp["capabilities"]["statusSource"], "extension");
        assert_eq!(omp["capabilities"]["statusDetection"]["extension"], true);
        assert_eq!(omp["capabilities"]["delegatable"], true);
        assert_eq!(
            omp["capabilities"]["resume"],
            json!({"pathFlag": "--resume=", "idFlag": "--session-id="})
        );

        let pi = find_adapter(&probe, "pi");
        assert_eq!(pi["capabilities"]["mcpInjection"]["mode"], "merge");
        assert_eq!(pi["capabilities"]["mcpInjection"]["active"], false);
        assert_eq!(
            pi["capabilities"]["mcpInjection"]["detail"],
            "启动时临时合并 mcp.json（备份/还原）"
        );
        assert_eq!(pi["capabilities"]["toolInjection"]["mode"], "none");
        assert_eq!(
            pi["capabilities"]["resume"],
            json!({"pathFlag": "--session", "idFlag": "--session-id"})
        );
        assert_eq!(pi["capabilities"]["delegatable"], true);

        let embit = find_adapter(&probe, "embit");
        assert_eq!(embit["capabilities"]["mcpInjection"]["mode"], "merge");
        assert_eq!(embit["capabilities"]["statusSource"], "manifest");
        assert_eq!(
            embit["capabilities"]["resume"],
            json!({"idFlag": "--session"})
        );
        assert_eq!(embit["capabilities"]["resumable"], true);
        assert_eq!(embit["capabilities"]["sessionHistory"], false);
        assert_eq!(embit["capabilities"]["usage"], false);
        assert_eq!(embit["capabilities"]["delegatable"], true);

        let bridge_off = env_with(&[
            ("USERPROFILE", home.to_str().unwrap()),
            ("HOME", home.to_str().unwrap()),
            ("AGENTSPLIT_HERDR_BRIDGE", "0"),
        ]);
        let probe_off = probe_agents(&adapters, &[], &bridge_off, "", "");
        let pi_off = find_adapter(&probe_off, "pi")["capabilities"].clone();
        assert_eq!(pi_off["statusDetection"]["extension"], false);
        assert_eq!(pi_off["delegatable"], false);
        assert_eq!(pi_off["delegationBlocker"], "extension-not-enabled");
        let ext_file = home
            .join(".pi")
            .join("agent")
            .join("extensions")
            .join("agentsplit-state-extension.ts");
        write_file(&ext_file, "");
        let probe_ext = probe_agents(&adapters, &[], &bridge_off, "", "");
        let pi_ext = find_adapter(&probe_ext, "pi")["capabilities"].clone();
        assert_eq!(pi_ext["statusDetection"]["extension"], true);
        assert_eq!(pi_ext["delegatable"], true);
    }

    #[test]
    fn detects_pane_models_from_session_files_and_embit_config() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let project = temp.path().join("project");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&project).unwrap();
        let project_text = project.to_string_lossy().to_string();
        let env = env_with(&[
            ("USERPROFILE", home.to_str().unwrap()),
            ("HOME", home.to_str().unwrap()),
        ]);

        let claude_file = home
            .join(".claude")
            .join("projects")
            .join(encode_claude_project_dir(&project_text))
            .join("sess1.jsonl");
        write_file(
            &claude_file,
            "{\"type\":\"summary\"}\n{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"model\":\"claude-sonnet-4\"}}\n",
        );
        let claude_pane = json!({
            "id": "p1",
            "agent": {"id": "claude"},
            "agentSession": {"id": "sess1"},
            "cwd": project_text,
        });
        let claude_adapter = json!({"id": "claude"});
        assert_eq!(
            detect_pane_model(&claude_pane, &env, Some(&claude_adapter)),
            json!({"name": "claude-sonnet-4", "source": "claude-session"})
        );

        let codex_home = temp.path().join("codex");
        write_file(
            &codex_home
                .join("sessions")
                .join("2026")
                .join("12")
                .join("30")
                .join("s1.jsonl"),
            &format!(
                "{}\n{}\n",
                json!({"type":"session_meta","payload":{"id":"cs1","cwd":project_text}}),
                json!({"type":"turn_context","payload":{"model":"gpt-5-codex"}})
            ),
        );
        let mut codex_env = env.clone();
        codex_env.insert(
            "CODEX_HOME".into(),
            codex_home.to_string_lossy().to_string(),
        );
        let codex_pane = json!({
            "id": "p2",
            "agent": {"id": "codex"},
            "agentSession": {"id": "cs1"},
            "cwd": project_text,
        });
        assert_eq!(
            detect_pane_model(&codex_pane, &codex_env, Some(&json!({"id": "codex"}))),
            json!({"name": "gpt-5-codex", "source": "codex-session"})
        );

        let pi_root = temp.path().join("pi-agent");
        write_file(
            &pi_root.join("sessions").join("wd_1").join("pid1.jsonl"),
            "{\"type\":\"model_change\",\"payload\":{\"modelId\":\"pi-model-a\"}}\n",
        );
        let mut pi_env = env.clone();
        pi_env.insert(
            "PI_CODING_AGENT_DIR".into(),
            pi_root.to_string_lossy().to_string(),
        );
        let pi_pane = json!({
            "id": "p3",
            "agent": {"id": "pi"},
            "agentSession": {"id": "pid1"},
            "cwd": project_text,
        });
        assert_eq!(
            detect_pane_model(&pi_pane, &pi_env, Some(&json!({"id": "pi"}))),
            json!({"name": "pi-model-a", "source": "pi-session"})
        );

        let omp_root = temp.path().join("omp-agent");
        write_file(
            &omp_root.join("sessions").join("oid1.jsonl"),
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"model\":\"omp-model\"}}\n",
        );
        let mut omp_env = env.clone();
        omp_env.insert(
            "PI_CODING_AGENT_DIR".into(),
            omp_root.to_string_lossy().to_string(),
        );
        let omp_pane = json!({
            "id": "p4",
            "agent": {"id": "omp"},
            "agentSession": {"id": "oid1"},
            "cwd": project_text,
        });
        assert_eq!(
            detect_pane_model(&omp_pane, &omp_env, Some(&json!({"id": "omp"}))),
            json!({"name": "omp-model", "source": "omp-session"})
        );

        let embit_home = temp.path().join("embit-home");
        let mut embit_env = env.clone();
        embit_env.insert(
            "EMBIT_HOME".into(),
            embit_home.to_string_lossy().to_string(),
        );
        let embit_exe = temp.path().join("embit").join("embit-agent");
        write_file(&embit_exe, "");
        let embit_project_home =
            crate::mcp_injection::embit_project_home(&embit_exe, &project_text, &embit_env);
        write_file(
            &embit_project_home.join("config.toml"),
            "default_model = \"embit-default\"\n\n[providers.embit]\ntype = \"openai\"\nbase_url = \"https://example.invalid/v1\"\napi_key_env = \"EMBIT_API_KEY\"\n\n[models.embit-default]\nprovider = \"embit\"\nmodel = \"embit-m1\"\n",
        );
        let embit_pane = json!({
            "id": "p5",
            "agent": {"id": "embit"},
            "cwd": project_text,
        });
        let embit_adapter = json!({"id": "embit", "path": embit_exe.to_string_lossy()});
        assert_eq!(
            detect_pane_model(&embit_pane, &embit_env, Some(&embit_adapter)),
            json!({"name": "embit-m1", "source": "embit-config"})
        );
        let other_project = temp.path().join("other");
        fs::create_dir_all(&other_project).unwrap();
        let other_pane = json!({
            "id": "p6",
            "agent": {"id": "embit"},
            "cwd": other_project.to_string_lossy(),
        });
        assert_eq!(
            detect_pane_model(&other_pane, &embit_env, Some(&embit_adapter)),
            json!({"name": null, "source": null})
        );

        let db_file = temp.path().join("opencode.db");
        {
            let connection = Connection::open(&db_file).unwrap();
            connection
                .execute("CREATE TABLE session (id TEXT, model TEXT)", [])
                .unwrap();
            connection
                .execute(
                    "INSERT INTO session (id, model) VALUES (?1, ?2)",
                    rusqlite::params![
                        "oc1",
                        json!({"id": "oc-model", "providerID": "prov"}).to_string()
                    ],
                )
                .unwrap();
        }
        let mut opencode_env = env.clone();
        opencode_env.insert("OPENCODE_DB".into(), db_file.to_string_lossy().to_string());
        let opencode_pane = json!({
            "id": "p7",
            "agent": {"id": "opencode"},
            "agentSession": {"id": "oc1"},
            "cwd": project_text,
        });
        assert_eq!(
            detect_pane_model(
                &opencode_pane,
                &opencode_env,
                Some(&json!({"id": "opencode"}))
            ),
            json!({"name": "oc-model", "provider": "prov", "source": "opencode-db"})
        );

        let db_file2 = temp.path().join("opencode2.db");
        {
            let connection = Connection::open(&db_file2).unwrap();
            connection
                .execute("CREATE TABLE session (id TEXT)", [])
                .unwrap();
            connection
                .execute(
                    "CREATE TABLE message (session_id TEXT, data TEXT, time_updated INTEGER)",
                    [],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO message (session_id, data, time_updated) VALUES (?1, ?2, ?3)",
                    rusqlite::params![
                        "oc2",
                        json!({"role": "assistant", "modelID": "msg-model", "providerID": "p2"})
                            .to_string(),
                        10
                    ],
                )
                .unwrap();
        }
        let mut opencode_env2 = env.clone();
        opencode_env2.insert("OPENCODE_DB".into(), db_file2.to_string_lossy().to_string());
        let opencode_pane2 = json!({
            "id": "p8",
            "agent": {"id": "opencode"},
            "agentSession": {"id": "oc2"},
            "cwd": project_text,
        });
        assert_eq!(
            detect_pane_model(
                &opencode_pane2,
                &opencode_env2,
                Some(&json!({"id": "opencode"}))
            ),
            json!({"name": "msg-model", "provider": "p2", "source": "opencode-db"})
        );
        let mut missing_env = env.clone();
        missing_env.insert(
            "OPENCODE_DB".into(),
            temp.path().join("missing.db").to_string_lossy().to_string(),
        );
        assert_eq!(
            detect_pane_model(
                &opencode_pane2,
                &missing_env,
                Some(&json!({"id": "opencode"}))
            ),
            json!({"name": null, "source": null})
        );
    }

    #[test]
    fn delegation_reasons_cover_all_states() {
        let ready = json!({
            "running": true,
            "agent": {"id": "omp", "source": "process"},
            "status": "idle",
        });
        assert_eq!(
            describe_pane_delegation(Some(&ready), None),
            json!({"ready": true, "reason": null})
        );
        assert_eq!(
            describe_pane_delegation(None, None),
            json!({"ready": false, "reason": "missing"})
        );
        let not_running = json!({"running": false, "agent": {"id": "omp", "source": "process"}, "status": "idle"});
        assert_eq!(
            describe_pane_delegation(Some(&not_running), None)["reason"],
            "not-running"
        );
        let locked = json!({"running": true, "inputLocked": true, "agent": {"id": "omp", "source": "process"}, "status": "idle"});
        assert_eq!(
            describe_pane_delegation(Some(&locked), None)["reason"],
            "input-locked"
        );
        let pending = json!({"running": true, "delegatePending": true, "agent": {"id": "omp", "source": "process"}, "status": "idle"});
        assert_eq!(
            describe_pane_delegation(Some(&pending), None)["reason"],
            "delegate-pending"
        );
        let no_agent = json!({"running": true, "status": "idle"});
        assert_eq!(
            describe_pane_delegation(Some(&no_agent), None)["reason"],
            "not-an-agent"
        );
        let remote = json!({"running": true, "remote": true, "agent": {"id": "omp", "source": "process"}, "status": "idle"});
        assert_eq!(
            describe_pane_delegation(Some(&remote), None)["reason"],
            "remote"
        );
        let remote_program = json!({
            "running": true,
            "remote": true,
            "programStatus": {"state": "idle"},
            "agent": {"id": "omp", "source": "program-status"},
            "status": "idle",
        });
        assert_eq!(
            describe_pane_delegation(Some(&remote_program), None),
            json!({"ready": true, "reason": null})
        );
        let signal =
            json!({"running": true, "agent": {"id": "omp", "source": "signal"}, "status": "idle"});
        assert_eq!(
            describe_pane_delegation(Some(&signal), None)["reason"],
            "identity-signal-only"
        );
        let working = json!({"running": true, "agent": {"id": "omp", "source": "process"}, "status": "working"});
        assert_eq!(
            describe_pane_delegation(Some(&working), None)["reason"],
            "status-working"
        );
        let unknown = json!({"running": true, "agent": {"id": "omp", "source": "process"}, "status": "unknown"});
        assert_eq!(
            describe_pane_delegation(Some(&unknown), None)["reason"],
            "status-unknown"
        );
        let blocked = json!({"delegatable": false, "delegationBlocker": "extension-not-enabled"});
        assert_eq!(
            describe_pane_delegation(Some(&unknown), Some(&blocked))["reason"],
            "no-status-detector (extension-not-enabled)"
        );
    }

    #[test]
    fn probe_filters_panes_and_reports_process_scan() {
        let temp = tempfile::tempdir().unwrap();
        let project_a = temp.path().join("project-a");
        let project_b = temp.path().join("project-b");
        fs::create_dir_all(&project_a).unwrap();
        fs::create_dir_all(&project_b).unwrap();
        let project_a_text = project_a.to_string_lossy().to_string();
        let project_b_text = project_b.to_string_lossy().to_string();
        let adapters = vec![json!({
            "id": "omp",
            "name": "Oh My Pi",
            "installed": true,
            "path": "/home/me/.omp/bin/omp",
            "manifestVersion": null,
            "statusSource": "extension",
            "mcpInjection": "cli-hint",
            "manifest": null,
            "resume": null,
            "launchArgs": [],
        })];
        let panes = vec![
            json!({
                "id": "p1",
                "title": "One",
                "cwd": project_a_text,
                "projectPath": project_a_text,
                "agent": {"id": "omp", "name": "Oh My Pi", "source": "process"},
                "status": "idle",
                "running": true,
                "remote": false,
                "inputLocked": false,
                "delegatePending": false,
                "stateChangedAt": 1234,
                "agentSession": null,
            }),
            json!({
                "id": "p2",
                "title": "Two",
                "cwd": project_b_text,
                "projectPath": project_b_text,
                "agent": {"id": "omp", "name": "Oh My Pi", "source": "process"},
                "status": "idle",
                "running": true,
                "remote": false,
                "inputLocked": false,
                "delegatePending": false,
                "agentSession": null,
            }),
            json!({
                "id": "p3",
                "title": "Three",
                "cwd": project_a_text,
                "projectPath": project_a_text,
                "agent": {"id": "omp", "name": "Oh My Pi", "source": "process"},
                "status": "working",
                "running": true,
                "remote": false,
                "inputLocked": false,
                "delegatePending": false,
                "agentSession": null,
            }),
        ];
        let env: HashMap<String, String> = HashMap::new();
        let probe = probe_agents(&adapters, &panes, &env, &project_a_text, "");
        assert!(probe["probedAt"].as_i64().unwrap() > 0);
        let expected_project = crate::state::display_path(&resolve_path(&project_a));
        assert_eq!(probe["projectPath"], expected_project);
        assert_eq!(probe["paneId"], Value::Null);
        assert_eq!(probe["processScan"]["enabled"], true);
        let filtered = probe["panes"].as_array().unwrap();
        assert_eq!(filtered.len(), 2);
        assert_eq!(filtered[0]["id"], "p1");
        assert_eq!(filtered[0]["title"], "One");
        assert_eq!(filtered[0]["agentId"], "omp");
        assert_eq!(filtered[0]["agentName"], "Oh My Pi");
        assert_eq!(filtered[0]["identitySource"], "process");
        assert_eq!(filtered[0]["status"], "idle");
        assert_eq!(filtered[0]["statusSource"], Value::Null);
        assert_eq!(filtered[0]["statusMessage"], Value::Null);
        assert_eq!(filtered[0]["running"], true);
        assert_eq!(filtered[0]["remote"], false);
        assert_eq!(filtered[0]["inputLocked"], false);
        assert_eq!(filtered[0]["delegatePending"], false);
        assert_eq!(filtered[0]["stateChangedAt"], 1234);
        assert_eq!(filtered[0]["idleAgent"], true);
        assert_eq!(
            filtered[0]["delegation"],
            json!({"ready": true, "reason": null})
        );
        assert_eq!(filtered[0]["session"], Value::Null);
        assert_eq!(filtered[0]["model"], json!({"name": null, "source": null}));
        assert_eq!(
            filtered[0]["capabilities"],
            probe["adapters"][0]["capabilities"]
        );
        assert_eq!(filtered[1]["id"], "p3");
        assert_eq!(filtered[1]["idleAgent"], false);
        assert_eq!(
            filtered[1]["delegation"],
            json!({"ready": false, "reason": "status-working"})
        );

        let by_pane = probe_agents(&adapters, &panes, &env, &project_a_text, "p3");
        assert_eq!(by_pane["paneId"], "p3");
        assert_eq!(by_pane["panes"].as_array().unwrap().len(), 1);
        assert_eq!(by_pane["panes"][0]["id"], "p3");

        let all = probe_agents(&adapters, &panes, &env, "", "");
        assert_eq!(all["projectPath"], Value::Null);
        assert_eq!(all["panes"].as_array().unwrap().len(), 3);

        let disabled_env = env_with(&[("AGENTSPLIT_PROCESS_SCAN", "0")]);
        let disabled = probe_agents(&adapters, &panes, &disabled_env, "", "");
        assert_eq!(disabled["processScan"]["enabled"], false);
    }

    #[test]
    fn probe_query_params_validates_path_and_clamps_pane_id() {
        let relative: Query = HashMap::from([("path".to_string(), "relative/dir".to_string())]);
        let error = probe_query_params(&relative).unwrap_err();
        assert_eq!(error.status.as_u16(), 400);
        assert_eq!(error.body.code.as_deref(), Some("INVALID_PATH"));
        let long_pane = "p".repeat(250);
        let valid: Query = HashMap::from([
            ("path".to_string(), " /abs/path ".to_string()),
            ("paneId".to_string(), format!("  {long_pane}  ")),
        ]);
        let (path, pane_id) = probe_query_params(&valid).unwrap();
        assert_eq!(path, "/abs/path");
        assert_eq!(pane_id.chars().count(), 200);
        let empty: Query = HashMap::new();
        assert_eq!(
            probe_query_params(&empty).unwrap(),
            (String::new(), String::new())
        );
    }
}
