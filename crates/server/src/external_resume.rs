//! External Claude / Codex / OpenCode session resume discovery.
use crate::routes::Query;
use crate::sessions::is_path_inside_project;
use crate::{ApiResult, AppState};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

static SESSION_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$").expect("session id"));
const MAX_META_BYTES: u64 = 512 * 1024;
const MAX_CLAUDE_HEAD_BYTES: u64 = 256 * 1024;
const MAX_SESSION_FILES: usize = 500;
const MAX_DAY_DIR: usize = 500;
const MAX_CODEX_DAY_DIRS: usize = 120;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn env_value(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}

fn home_dir() -> PathBuf {
    for key in ["USERPROFILE", "HOME"] {
        if let Some(value) = env_value(key) {
            return PathBuf::from(value);
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn resolve_path(value: &str) -> PathBuf {
    let raw = PathBuf::from(value);
    std::path::absolute(&raw).unwrap_or(raw)
}

fn metadata_ms(time: std::io::Result<SystemTime>) -> f64 {
    time.ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn mtime_ms(metadata: &fs::Metadata) -> f64 {
    metadata_ms(metadata.modified())
}

fn created_ms(metadata: &fs::Metadata) -> f64 {
    metadata_ms(metadata.created())
}

fn json_num(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        return json!(value as i64);
    }
    json!(value)
}

fn encode_claude_project_dir(cwd: &str) -> String {
    cwd.trim()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect()
}

fn comparable_path_key(value: &str) -> String {
    let text = value.trim();
    if text.is_empty() {
        return String::new();
    }
    let resolved = resolve_path(text);
    let mut key = resolved.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        key = key.trim_end_matches(['\\', '/']).to_lowercase();
    } else {
        key = key.trim_end_matches('/').to_string();
    }
    key
}

fn parse_js_date(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some(parsed.timestamp_millis() as f64);
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f%:z",
        "%Y-%m-%dT%H:%M:%S%.fZ",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
    ] {
        if let Ok(parsed) = chrono::NaiveDateTime::parse_from_str(trimmed, format) {
            return Some(parsed.and_utc().timestamp_millis() as f64);
        }
    }
    None
}

fn read_head(file: &Path, max_bytes: u64) -> String {
    let Ok(handle) = fs::File::open(file) else {
        return String::new();
    };
    let mut buffer = Vec::new();
    if handle.take(max_bytes).read_to_end(&mut buffer).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buffer).into_owned()
}

#[derive(Clone, Debug)]
struct SessionEntry {
    session_id: String,
    path: Option<String>,
    created_at: f64,
    updated_at: f64,
    title: String,
}

fn sort_recent(sessions: &mut [SessionEntry]) {
    sessions.sort_by(|left, right| {
        right
            .updated_at
            .total_cmp(&left.updated_at)
            .then_with(|| right.created_at.total_cmp(&left.created_at))
    });
}

fn valid_session_id(id: &str) -> bool {
    SESSION_ID_RE.is_match(id)
}

fn parse_claude_session_head(head: &str, target_key: &str) -> Option<(String, f64)> {
    if head.is_empty() {
        return None;
    }
    let mut session_cwd = String::new();
    let mut first_timestamp = 0.0f64;
    for raw_line in head.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !record.is_object() {
            continue;
        }
        if session_cwd.is_empty()
            && let Some(cwd) = record.get("cwd").and_then(Value::as_str)
            && !cwd.is_empty()
        {
            session_cwd = cwd.to_string();
        }
        if first_timestamp <= 0.0
            && let Some(timestamp) = record.get("timestamp").and_then(Value::as_str)
            && let Some(parsed) = parse_js_date(timestamp)
            && parsed > 0.0
        {
            first_timestamp = parsed;
        }
        if !session_cwd.is_empty() && first_timestamp > 0.0 {
            break;
        }
    }
    if session_cwd.is_empty() || comparable_path_key(&session_cwd) != target_key {
        return None;
    }
    Some((session_cwd, first_timestamp))
}

fn claude_config_dir() -> PathBuf {
    env_value("CLAUDE_CONFIG_DIR")
        .map(|value| resolve_path(&value))
        .unwrap_or_else(|| home_dir().join(".claude"))
}

fn read_claude_sessions(cwd: &str, since_ms: f64, limit: usize) -> Vec<SessionEntry> {
    let target_key = comparable_path_key(cwd);
    if target_key.is_empty() {
        return Vec::new();
    }
    let resolved_cwd = resolve_path(cwd);
    let resolved_text = resolved_cwd.to_string_lossy().to_string();
    let dir = claude_config_dir()
        .join("projects")
        .join(encode_claude_project_dir(&resolved_text));
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut files: Vec<(PathBuf, fs::Metadata)> = Vec::new();
    for entry in entries.flatten() {
        if !entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".jsonl") {
            continue;
        }
        let file = entry.path();
        let Ok(metadata) = fs::metadata(&file) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let modified = mtime_ms(&metadata);
        if since_ms > 0.0 && modified > 0.0 && modified < since_ms - 5000.0 {
            continue;
        }
        files.push((file, metadata));
    }
    files.sort_by(|left, right| mtime_ms(&right.1).total_cmp(&mtime_ms(&left.1)));
    let mut sessions = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (file, metadata) in files.into_iter().take(MAX_SESSION_FILES) {
        let name = file
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let Some(session_id) = name.strip_suffix(".jsonl").map(str::to_string) else {
            continue;
        };
        if !valid_session_id(&session_id) || seen.contains(&session_id) {
            continue;
        }
        let size = metadata.len();
        let max_bytes = if size > 0 {
            size.clamp(1, MAX_CLAUDE_HEAD_BYTES)
        } else {
            MAX_CLAUDE_HEAD_BYTES
        };
        let head = read_head(&file, max_bytes);
        let Some((_session_cwd, first_timestamp)) = parse_claude_session_head(&head, &target_key)
        else {
            continue;
        };
        seen.insert(session_id.clone());
        let modified = mtime_ms(&metadata);
        let created = if first_timestamp > 0.0 {
            first_timestamp
        } else {
            let birth = created_ms(&metadata);
            if birth > 0.0 {
                birth
            } else if modified > 0.0 {
                modified
            } else {
                0.0
            }
        };
        sessions.push(SessionEntry {
            session_id,
            path: Some(file.to_string_lossy().to_string()),
            created_at: created,
            updated_at: if modified > 0.0 { modified } else { created },
            title: String::new(),
        });
    }
    sort_recent(&mut sessions);
    sessions.truncate(limit);
    sessions
}

fn codex_home_dir() -> PathBuf {
    env_value("CODEX_HOME")
        .map(|value| resolve_path(&value))
        .unwrap_or_else(|| home_dir().join(".codex"))
}

fn list_codex_day_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let Ok(years) = fs::read_dir(root) else {
        return Vec::new();
    };
    for year in years.flatten() {
        if !year.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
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
            if !month.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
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
                if !day.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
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

fn read_first_json_line(file: &Path, size: u64) -> Option<Value> {
    let max_bytes = if size > 0 {
        size.clamp(1, MAX_META_BYTES)
    } else {
        MAX_META_BYTES
    };
    let text = read_head(file, max_bytes);
    if text.is_empty() {
        return None;
    }
    let line = text.split('\n').next().unwrap_or("").trim_end_matches('\r');
    if line.is_empty() {
        return None;
    }
    serde_json::from_str::<Value>(line).ok()
}

fn codex_session_from_meta(
    target_key: &str,
    file: &Path,
    metadata: &fs::Metadata,
    meta: &Value,
) -> Option<SessionEntry> {
    if meta.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let payload = meta.get("payload")?.as_object()?;
    let raw_id = payload
        .get("session_id")
        .and_then(Value::as_str)
        .or_else(|| payload.get("id").and_then(Value::as_str))
        .unwrap_or("");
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
        .or_else(|| meta.get("timestamp").and_then(Value::as_str))
        .unwrap_or("");
    let parsed_created = parse_js_date(created_text).filter(|value| *value > 0.0);
    let modified = mtime_ms(metadata);
    let birth = created_ms(metadata);
    let fallback = if birth > 0.0 {
        birth
    } else if modified > 0.0 {
        modified
    } else {
        0.0
    };
    let created_at = parsed_created.unwrap_or(fallback);
    Some(SessionEntry {
        session_id,
        path: Some(file.to_string_lossy().to_string()),
        created_at,
        updated_at: if modified > 0.0 { modified } else { created_at },
        title: String::new(),
    })
}

fn read_codex_sessions_for_process(cwd: &str, started_at: f64, limit: usize) -> Vec<SessionEntry> {
    let target_key = comparable_path_key(cwd);
    if target_key.is_empty() {
        return Vec::new();
    }
    let root = codex_home_dir().join("sessions");
    let has_start = started_at.is_finite() && started_at > 0.0;
    let min_mtime = if has_start { started_at } else { 0.0 };
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut files: Vec<(PathBuf, fs::Metadata)> = Vec::new();
    for dir in list_codex_day_dirs(&root) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut count = 0usize;
        for entry in entries.flatten() {
            if !entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
            {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(".jsonl") {
                continue;
            }
            let file = entry.path();
            let key = file.to_string_lossy().to_string();
            if !seen_files.insert(key) {
                continue;
            }
            let Ok(metadata) = fs::metadata(&file) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let modified = mtime_ms(&metadata);
            if min_mtime > 0.0 && modified > 0.0 && modified < min_mtime - 5000.0 {
                continue;
            }
            files.push((file, metadata));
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
    let mut seen_ids: HashSet<String> = HashSet::new();
    for (file, metadata) in files {
        let Some(meta) = read_first_json_line(&file, metadata.len()) else {
            continue;
        };
        let Some(session) = codex_session_from_meta(&target_key, &file, &metadata, &meta) else {
            continue;
        };
        if !seen_ids.insert(session.session_id.clone()) {
            continue;
        }
        sessions.push(session);
    }
    sort_recent(&mut sessions);
    sessions.truncate(limit);
    sessions
}

fn select_session_for_process(
    sessions: Vec<SessionEntry>,
    started_at: f64,
    claimed: &HashSet<String>,
) -> Option<SessionEntry> {
    let mut candidates: Vec<SessionEntry> = sessions
        .into_iter()
        .filter(|session| !claimed.contains(&session.session_id))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    sort_recent(&mut candidates);
    if !started_at.is_finite() || started_at <= 0.0 {
        return candidates.into_iter().next();
    }
    let mut scored: Vec<(SessionEntry, f64)> = candidates
        .into_iter()
        .map(|session| {
            let mut deltas = Vec::new();
            if session.created_at > 0.0 {
                deltas.push((session.created_at - started_at).abs());
            }
            if session.updated_at > 0.0 {
                deltas.push((session.updated_at - started_at).abs());
            }
            let score = deltas
                .into_iter()
                .reduce(f64::min)
                .unwrap_or(MAX_SAFE_INTEGER);
            (session, score)
        })
        .collect();
    scored.sort_by(|left, right| left.1.total_cmp(&right.1));
    scored.into_iter().next().map(|(session, _)| session)
}

async fn run_opencode(executable: &Path, args: &[String], cwd: &Path) -> Option<String> {
    let exe_text = executable.to_string_lossy().to_string();
    let lower = exe_text.to_ascii_lowercase();
    let invoked = if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let command = env_value("ComSpec").unwrap_or_else(|| "cmd.exe".to_string());
        let mut cmd_args: Vec<String> = vec![
            "/d".into(),
            "/s".into(),
            "/e:ON".into(),
            "/v:OFF".into(),
            "/c".into(),
            exe_text,
        ];
        cmd_args.extend(args.iter().cloned());
        crate::process::capture(&command, &cmd_args, cwd, None, 20).await
    } else {
        let command_args: Vec<String> = args.to_vec();
        crate::process::capture(&exe_text, &command_args, cwd, None, 20).await
    };
    let captured = invoked.ok()?;
    if captured.code != 0 {
        return None;
    }
    Some(captured.stdout)
}

fn resolve_opencode_executable(state: &AppState) -> Option<PathBuf> {
    let configured = env_value("AGENTSPLIT_OPENCODE")
        .or_else(|| {
            let catalog = state.catalog();
            catalog["adapters"]
                .as_array()
                .and_then(|adapters| adapters.iter().find(|adapter| adapter["id"] == "opencode"))
                .and_then(|adapter| {
                    adapter
                        .get("path")
                        .and_then(Value::as_str)
                        .or_else(|| adapter.get("command").and_then(Value::as_str))
                })
                .map(str::to_string)
        })
        .unwrap_or_else(|| "opencode".to_string());
    let configured = configured.trim().to_string();
    if configured.contains('/') || configured.contains('\\') || Path::new(&configured).is_absolute()
    {
        let path = PathBuf::from(&configured);
        if path.is_absolute() && path.is_file() {
            return Some(path);
        }
        return None;
    }
    crate::state::find_executable(&configured)
}

async fn read_opencode_sessions(state: &AppState, cwd: &str) -> Vec<SessionEntry> {
    let raw_cwd = cwd.trim();
    if raw_cwd.is_empty() {
        return Vec::new();
    }
    let Some(executable) = resolve_opencode_executable(state) else {
        return Vec::new();
    };
    let args: Vec<String> = vec![
        "session".into(),
        "list".into(),
        "-n".into(),
        "50".into(),
        "--format".into(),
        "json".into(),
    ];
    let target = PathBuf::from(raw_cwd);
    let Some(stdout) = run_opencode(&executable, &args, &target).await else {
        return Vec::new();
    };
    let trimmed = stdout.trim();
    let text = if trimmed.is_empty() { "[]" } else { trimmed };
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    let mut sessions = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        let Some(object) = item.as_object() else {
            continue;
        };
        let session_id = object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if !valid_session_id(&session_id) || !seen.insert(session_id.clone()) {
            continue;
        }
        let created = object
            .get("created")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(0.0);
        let updated = object
            .get("updated")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(created);
        if created == 0.0 && updated == 0.0 {
            continue;
        }
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(120)
            .collect();
        sessions.push(SessionEntry {
            session_id,
            path: None,
            created_at: created,
            updated_at: updated,
            title,
        });
    }
    sort_recent(&mut sessions);
    sessions.truncate(50);
    sessions
}

fn claimed_session_ids(state: &AppState) -> HashSet<String> {
    let mut claimed = HashSet::new();
    for pane in state.panes.list() {
        for key in ["agentSession", "resumeSession"] {
            if let Some(id) = pane
                .get(key)
                .and_then(|session| session.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| valid_session_id(id))
            {
                claimed.insert(id.to_string());
            }
        }
    }
    claimed
}

fn unavailable(reason: &str) -> Value {
    json!({"available": false, "reason": reason})
}

pub(crate) async fn handle(state: &AppState, query: &Query) -> ApiResult<Value> {
    let agent = query
        .get("agent")
        .map(|value| value.trim())
        .unwrap_or("")
        .to_string();
    if !matches!(agent.as_str(), "claude" | "codex" | "opencode") {
        return Ok(unavailable("unsupported-agent"));
    }
    let raw_cwd = query.get("cwd").map(|value| value.trim()).unwrap_or("");
    let target = agentsplit_projects::resolve_directory(raw_cwd, &state.config.cwd)?;
    let target_display = PathBuf::from(agentsplit_projects::display_path(&target));
    let target_text = target_display.to_string_lossy().to_string();
    let project_raw = query.get("path").map(|value| value.trim()).unwrap_or("");
    if !project_raw.is_empty()
        && let Ok(project) = agentsplit_projects::resolve_directory(project_raw, &state.config.cwd)
    {
        let project_text = agentsplit_projects::display_path(&project);
        if !is_path_inside_project(&target_text, &project_text) {
            return Ok(unavailable("outside-project"));
        }
    }
    let started_raw = query
        .get("startedAt")
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .unwrap_or(0.0);
    let started_at = if started_raw > 0.0 { started_raw } else { 0.0 };
    let has_start = started_at > 0.0;
    let claimed = claimed_session_ids(state);
    if agent == "opencode" {
        let sessions = read_opencode_sessions(state, &target_text).await;
        let active: Vec<SessionEntry> = if has_start {
            sessions
                .into_iter()
                .filter(|session| {
                    (session.created_at > 0.0 && session.created_at >= started_at - 5000.0)
                        || (session.updated_at > 0.0 && session.updated_at >= started_at - 5000.0)
                })
                .collect()
        } else {
            sessions
        };
        let fresh: Vec<SessionEntry> = if has_start {
            active
                .iter()
                .filter(|session| {
                    !claimed.contains(&session.session_id)
                        && session.created_at > 0.0
                        && session.created_at >= started_at - 5000.0
                })
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        let pool = if !fresh.is_empty() { fresh } else { active };
        let Some(chosen) =
            select_session_for_process(pool, if has_start { started_at } else { 0.0 }, &claimed)
        else {
            return Ok(json!({"available": false}));
        };
        return Ok(json!({
            "available": true,
            "resumeSession": {
                "agent": "opencode",
                "id": chosen.session_id,
                "path": Value::Null,
                "source": "opencode:session-list",
            },
            "session": {
                "createdAt": json_num(chosen.created_at),
                "updatedAt": json_num(chosen.updated_at),
                "title": chosen.title,
            },
        }));
    }
    let sessions = if agent == "claude" {
        read_claude_sessions(&target_text, if has_start { started_at } else { 0.0 }, 50)
    } else {
        read_codex_sessions_for_process(&target_text, if has_start { started_at } else { 0.0 }, 50)
    };
    let Some(chosen) =
        select_session_for_process(sessions, if has_start { started_at } else { 0.0 }, &claimed)
    else {
        return Ok(json!({"available": false}));
    };
    Ok(json!({
        "available": true,
        "resumeSession": {
            "agent": agent,
            "id": chosen.session_id,
            "path": chosen.path.map(Value::String).unwrap_or(Value::Null),
            "source": format!("{agent}:external"),
        },
        "session": {
            "createdAt": json_num(chosen.created_at),
            "updatedAt": json_num(chosen.updated_at),
        },
    }))
}
