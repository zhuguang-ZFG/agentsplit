//! Agent Skills / MCP / Plugins resource listing and actions.
//!
//! Legacy reference: `src/agent-management.js` (MCP providers, skills, plugins).
use crate::agents::{AgentRunner, clean_output_from, run_command};
use crate::routes::{Output, Query, ok};
use crate::session_usage::resolve_path;
use crate::task_execution::js_truthy;
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, UNIX_EPOCH},
};

const DEFAULT_ACTION_TIMEOUT_MS: u64 = 180000;
const DEFAULT_RESOURCE_TIMEOUT_MS: u64 = 30000;
const MAX_OUTPUT_CHARS: usize = 4000;
const STALE_SKILL_ARTIFACT_AGE_MS: i64 = 60 * 60 * 1000;

static SKILL_ARTIFACT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\.agentsplit-(old|tmp)-(.+)-([0-9a-f]{8})$").expect("skill artifact")
});
static SKILL_ARTIFACT_LOCK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(\.agentsplit-(?:old|tmp)-.+-[0-9a-f]{8})\.lock$").expect("artifact lock")
});
static NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("resource name pattern")
});
static MCP_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("mcp name pattern"));
static ENV_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("env key pattern"));
static HEADER_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$").expect("header key pattern"));
static URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^https?://[^\s]+$").expect("http url pattern"));
static OMP_PROFILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,64}$").expect("omp profile"));
static GITHUB_SLUG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$").expect("github slug"));
static REMOTE_SOURCE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:https?://|ssh://|git://|git@)").expect("remote source"));
static ACTIVE_SKILL_ARTIFACTS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
static ACTIVE_RESOURCES: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn display(path: &Path) -> String {
    crate::state::display_path(path)
}

fn env_value<'a>(env: &'a HashMap<String, String>, key: &str) -> &'a str {
    env.get(key).map(String::as_str).unwrap_or("")
}

fn env_lookup_name<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name)
        .or_else(|| env.get(&name.to_uppercase()))
        .or_else(|| env.get(&name.to_lowercase()))
        .map(String::as_str)
}

fn home_dir(env: &HashMap<String, String>) -> PathBuf {
    [env_value(env, "USERPROFILE"), env_value(env, "HOME")]
        .into_iter()
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn expand_percent(text: &str, env: &HashMap<String, String>) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        output.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let name = &after[..end];
            if let Some(found) = env_lookup_name(env, name) {
                output.push_str(found);
            } else {
                output.push('%');
                output.push_str(name);
                output.push('%');
            }
            rest = &after[end + 1..];
        } else {
            output.push('%');
            output.push_str(after);
            rest = "";
        }
    }
    output.push_str(rest);
    output
}

fn expand_home_path(value: &str, env: &HashMap<String, String>) -> String {
    let text = value.trim();
    if text.is_empty() {
        return String::new();
    }
    let expanded = expand_percent(text, env);
    let path = if expanded == "~" {
        home_dir(env)
    } else if let Some(rest) = expanded
        .strip_prefix("~/")
        .or_else(|| expanded.strip_prefix("~\\"))
    {
        home_dir(env).join(rest)
    } else {
        PathBuf::from(&expanded)
    };
    display(&resolve_path(&path))
}

fn xdg_config_base(env: &HashMap<String, String>) -> PathBuf {
    let explicit = env_value(env, "XDG_CONFIG_HOME");
    if !explicit.is_empty() {
        return resolve_path(Path::new(explicit));
    }
    home_dir(env).join(".config")
}

fn omp_profile_name(env: &HashMap<String, String>) -> String {
    let raw = env_value(env, "OMP_PROFILE").trim();
    if OMP_PROFILE_RE.is_match(raw) {
        raw.to_string()
    } else {
        String::new()
    }
}

fn omp_pi_config_dir(agent_id: &str, env: &HashMap<String, String>) -> PathBuf {
    let home = home_dir(env);
    if agent_id == "omp" {
        let profile = omp_profile_name(env);
        if !profile.is_empty() {
            return home
                .join(".omp")
                .join("profiles")
                .join(profile)
                .join("agent");
        }
        let expanded = expand_home_path(env_value(env, "PI_CODING_AGENT_DIR"), env);
        if !expanded.is_empty() {
            return PathBuf::from(expanded);
        }
        return home.join(".omp").join("agent");
    }
    let expanded = expand_home_path(env_value(env, "PI_CODING_AGENT_DIR"), env);
    if !expanded.is_empty() {
        return PathBuf::from(expanded);
    }
    home.join(".pi").join("agent")
}

fn skills_dir_for(agent_id: &str, env: &HashMap<String, String>) -> Option<PathBuf> {
    let home = home_dir(env);
    match agent_id {
        "claude" => Some(home.join(".claude").join("skills")),
        "omp" => Some(omp_pi_config_dir("omp", env).join("skills")),
        "pi" => Some(omp_pi_config_dir("pi", env).join("skills")),
        "opencode" => Some(xdg_config_base(env).join("opencode").join("skills")),
        _ => None,
    }
}

fn retryable_rename(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    const DELAYS: [u64; 4] = [10, 25, 50, 100];
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if !retryable_rename(&error) || attempt >= DELAYS.len() {
                    return Err(error);
                }
                std::thread::sleep(Duration::from_millis(DELAYS[attempt]));
                attempt += 1;
            }
        }
    }
}

fn write_json_atomic(file: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(value).map_err(|error| error.to_string())?
    );
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temporary = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        file.to_string_lossy(),
        std::process::id(),
        &random[..12]
    ));
    let result: std::io::Result<()> = (|| {
        let mut handle = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        handle.write_all(text.as_bytes())?;
        handle.flush()?;
        drop(handle);
        rename_with_retry(&temporary, file)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    Ok(())
}

fn mtime_ms(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn inside_dir(parent: &Path, child: &Path) -> bool {
    let parent = resolve_path(parent);
    let child = resolve_path(child);
    child != parent && child.strip_prefix(&parent).is_ok()
}

// --- Skill artifact recovery and cleanup ---

pub(crate) fn process_alive(pid: u32) -> bool {
    if pid == std::process::id() {
        return true;
    }
    #[cfg(unix)]
    {
        let Ok(output) = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .output()
        else {
            return false;
        };
        if output.status.success() {
            return true;
        }
        let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
        stderr.contains("not permitted")
    }
    #[cfg(windows)]
    {
        let Ok(output) = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
        else {
            return false;
        };
        String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

fn artifact_lock_is_live(lock_file: &Path) -> bool {
    let (raw, locked_at) = match fs::read_to_string(lock_file) {
        Ok(text) => {
            let mtime = fs::metadata(lock_file).map(|m| mtime_ms(&m)).unwrap_or(0);
            (text.trim().to_string(), mtime)
        }
        Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
    };
    let mut locked_at = locked_at;
    let mut pid: Option<f64> = raw.parse::<f64>().ok();
    if raw.starts_with('{') {
        let parsed = serde_json::from_str::<Value>(&raw).ok();
        pid = parsed
            .as_ref()
            .and_then(|value| value.get("pid"))
            .and_then(|value| match value {
                Value::Number(number) => number.as_f64(),
                Value::String(text) => text.trim().parse::<f64>().ok(),
                _ => None,
            });
        if let Some(created) = parsed
            .as_ref()
            .and_then(|value| value.get("createdAt"))
            .and_then(|value| match value {
                Value::Number(number) => number.as_f64(),
                Value::String(text) => text.trim().parse::<f64>().ok(),
                _ => None,
            })
            .filter(|value| value.is_finite() && *value > 0.0)
        {
            locked_at = locked_at.max(created as i64);
        }
    }
    let stale = locked_at > 0 && now_ms() - locked_at > STALE_SKILL_ARTIFACT_AGE_MS;
    let Some(pid) = pid.filter(|value| value.is_finite() && value.fract() == 0.0 && *value > 0.0)
    else {
        return !stale;
    };
    if stale {
        return false;
    }
    pid <= u32::MAX as f64 && process_alive(pid as u32)
}

fn cleanup_stale_skill_artifacts(dir: &Path, name_filter: Option<&str>) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    let name_key = |value: &str| {
        if cfg!(windows) {
            value.to_lowercase()
        } else {
            value.to_string()
        }
    };
    let now = now_ms();
    let mut backup_counts: HashMap<String, usize> = HashMap::new();
    for name in &names {
        if let Some(captures) = SKILL_ARTIFACT_RE.captures(name)
            && captures
                .get(1)
                .is_some_and(|kind| kind.as_str().eq_ignore_ascii_case("old"))
            && let Some(artifact_name) = captures.get(2)
        {
            *backup_counts
                .entry(name_key(artifact_name.as_str()))
                .or_default() += 1;
        }
    }
    let mut removed = 0usize;
    for name in &names {
        let artifact = SKILL_ARTIFACT_RE.captures(name);
        let lock = SKILL_ARTIFACT_LOCK_RE.captures(name);
        let artifact_name = artifact
            .as_ref()
            .and_then(|captures| captures.get(2))
            .map(|matched| matched.as_str().to_string())
            .or_else(|| {
                lock.as_ref()
                    .and_then(|captures| captures.get(1))
                    .and_then(|matched| SKILL_ARTIFACT_RE.captures(matched.as_str()))
                    .and_then(|inner| inner.get(2))
                    .map(|matched| matched.as_str().to_string())
            });
        if artifact.is_none() && lock.is_none() {
            continue;
        }
        if let Some(filter) = name_filter
            && artifact_name.as_deref() != Some(filter)
        {
            continue;
        }
        let Some(artifact_name) = artifact_name else {
            continue;
        };
        let entry_path = dir.join(name);
        let (full, lock_file) = if artifact.is_some() {
            (
                entry_path.clone(),
                PathBuf::from(format!("{}.lock", entry_path.to_string_lossy())),
            )
        } else {
            let full = lock
                .as_ref()
                .and_then(|captures| captures.get(1))
                .map(|matched| matched.as_str().to_string())
                .unwrap_or_default();
            let path = dir.join(&full);
            (
                path.clone(),
                PathBuf::from(format!("{}.lock", path.to_string_lossy())),
            )
        };
        let key = display(&resolve_path(&full));
        if ACTIVE_SKILL_ARTIFACTS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .contains(&key)
            || artifact_lock_is_live(&lock_file)
        {
            continue;
        }
        let Ok(stat) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if let Some(captures) = &artifact {
            let is_old = captures
                .get(1)
                .is_some_and(|kind| kind.as_str().eq_ignore_ascii_case("old"));
            if is_old {
                if !NAME_RE.is_match(&artifact_name) {
                    continue;
                }
                let destination = dir.join(&artifact_name);
                let destination_stat = match fs::symlink_metadata(&destination) {
                    Ok(metadata) => Some(metadata),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                    Err(_) => continue,
                };
                if destination_stat.is_none() {
                    if backup_counts
                        .get(&name_key(&artifact_name))
                        .copied()
                        .unwrap_or(0)
                        != 1
                        || !stat.is_dir()
                        || stat.file_type().is_symlink()
                    {
                        continue;
                    }
                    if !fs::metadata(full.join("SKILL.md")).is_ok_and(|metadata| metadata.is_file())
                    {
                        continue;
                    }
                    if rename_with_retry(&full, &destination).is_ok() {
                        let _ = fs::remove_file(&lock_file);
                    }
                    continue;
                }
                if let Some(destination_stat) = destination_stat {
                    if !destination_stat.is_dir() || destination_stat.file_type().is_symlink() {
                        continue;
                    }
                    if !fs::metadata(destination.join("SKILL.md"))
                        .is_ok_and(|metadata| metadata.is_file())
                    {
                        continue;
                    }
                }
            }
            if mtime_ms(&stat) > 0 && now - mtime_ms(&stat) < STALE_SKILL_ARTIFACT_AGE_MS {
                continue;
            }
            let result = if stat.is_dir() {
                fs::remove_dir_all(&full)
            } else {
                fs::remove_file(&full)
            };
            if result.is_ok() {
                let _ = fs::remove_file(&lock_file);
                removed += 1;
            }
        } else {
            if mtime_ms(&stat) > 0 && now - mtime_ms(&stat) < STALE_SKILL_ARTIFACT_AGE_MS {
                continue;
            }
            let _ = fs::remove_file(&entry_path);
            let _ = fs::remove_file(&lock_file);
        }
    }
    removed
}

// --- Resource source registry ---

fn sources_file(config_home: &Path) -> PathBuf {
    config_home.join("agent-resource-sources.json")
}

fn default_sources() -> Value {
    json!({"version": 1, "sources": {}})
}

fn read_sources(config_home: &Path, strict: bool) -> Option<Value> {
    let file = sources_file(config_home);
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Some(default_sources());
        }
        Err(_) => {
            return if strict {
                None
            } else {
                Some(default_sources())
            };
        }
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(parsed)
            if parsed
                .get("sources")
                .is_some_and(|sources| sources.is_object()) =>
        {
            Some(parsed)
        }
        _ => {
            if strict {
                None
            } else {
                Some(default_sources())
            }
        }
    }
}

fn source_for(config_home: &Path, agent_id: &str, kind: &str, name: &str) -> String {
    read_sources(config_home, false)
        .and_then(|registry| {
            registry
                .get("sources")?
                .get(agent_id)?
                .get(kind)?
                .get(name)?
                .as_str()
                .map(str::to_string)
        })
        .unwrap_or_default()
}

fn set_source_for(
    config_home: &Path,
    agent_id: &str,
    kind: &str,
    name: &str,
    source: Option<&str>,
) -> Result<(), String> {
    let file = sources_file(config_home);
    let Some(mut registry) = read_sources(config_home, true) else {
        return Err(format!(
            "resource source registry is unreadable: {}",
            display(&file)
        ));
    };
    if !registry
        .get("sources")
        .is_some_and(|sources| sources.is_object())
    {
        registry["sources"] = json!({});
    }
    for key in [agent_id, kind] {
        if !registry["sources"][key].is_object() {
            registry["sources"][key] = json!({});
        }
    }
    if let Some(source) = source.filter(|value| !value.is_empty()) {
        registry["sources"][agent_id][kind][name] = json!(source);
    } else if let Some(map) = registry["sources"][agent_id][kind].as_object_mut() {
        map.remove(name);
    }
    write_json_atomic(&file, &registry)
}

fn persist_skill_source(
    config_home: &Path,
    agent_id: &str,
    name: &str,
    source: Option<&str>,
    label: &str,
) -> Option<String> {
    set_source_for(config_home, agent_id, "skills", name, source)
        .err()
        .map(|error| format!("{label}，但来源元数据未保存：{error}"))
}

// --- Skills ---

fn parse_skill_manifest(file: &Path) -> (String, String) {
    let Ok(text) = fs::read_to_string(file) else {
        return (String::new(), String::new());
    };
    let text: String = text.chars().take(16384).collect();
    let Ok(frontmatter_re) = Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---") else {
        return (String::new(), String::new());
    };
    let Some(captures) = frontmatter_re.captures(&text) else {
        return (String::new(), String::new());
    };
    let block = captures
        .get(1)
        .map(|matched| matched.as_str())
        .unwrap_or("");
    let Ok(line_re) = Regex::new(r"(?i)^\s*(name|description)\s*:\s*(.*)$") else {
        return (String::new(), String::new());
    };
    let mut name = String::new();
    let mut description = String::new();
    for line in block.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(captures) = line_re.captures(line) else {
            continue;
        };
        let key = captures
            .get(1)
            .map(|matched| matched.as_str().to_lowercase())
            .unwrap_or_default();
        let value = captures
            .get(2)
            .map(|matched| matched.as_str().trim())
            .unwrap_or("")
            .trim_matches(|ch| ch == '"' || ch == '\'');
        if key == "name" {
            name = value.chars().take(120).collect();
        } else {
            description = value.chars().take(300).collect();
        }
    }
    (name, description)
}

fn validate_skill_name(name: &str) -> ApiResult<String> {
    let text = name.trim();
    if !NAME_RE.is_match(text) {
        return Err(ApiError::new(
            400,
            "INVALID_NAME",
            "Skill 名称需为 1–64 位字母、数字、点、下划线或连字符",
        ));
    }
    Ok(text.to_string())
}

fn list_skills(agent_id: &str, env: &HashMap<String, String>, config_home: &Path) -> Value {
    let Some(dir) = skills_dir_for(agent_id, env) else {
        return json!({
            "supported": false,
            "items": [],
            "reason": "尚未适配该 Agent 的 Skills 管理",
        });
    };
    cleanup_stale_skill_artifacts(&dir, None);
    let mut items: Vec<Value> = Vec::new();
    match fs::read_dir(&dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                let full = entry.path();
                let manifest_file = full.join("SKILL.md");
                let has_manifest =
                    fs::metadata(&manifest_file).is_ok_and(|metadata| metadata.is_file());
                let (_, description) = if has_manifest {
                    parse_skill_manifest(&manifest_file)
                } else {
                    (String::new(), String::new())
                };
                let updated_at = fs::metadata(&full)
                    .ok()
                    .map(|metadata| mtime_ms(&metadata))
                    .map_or(Value::Null, |value| json!(value));
                let source = source_for(config_home, agent_id, "skills", &name);
                items.push(json!({
                    "name": name,
                    "description": description,
                    "path": display(&full),
                    "hasManifest": has_manifest,
                    "updatedAt": updated_at,
                    "source": source,
                }));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return json!({
                "supported": true,
                "dir": display(&dir),
                "items": [],
                "error": error.to_string(),
            });
        }
    }
    items.sort_by(|left, right| {
        left["name"]
            .as_str()
            .unwrap_or("")
            .cmp(right["name"].as_str().unwrap_or(""))
    });
    json!({
        "supported": true,
        "dir": display(&dir),
        "items": items,
    })
}

fn is_remote_skill_source(source: &str) -> bool {
    REMOTE_SOURCE_RE.is_match(source) || source.to_ascii_lowercase().starts_with("github:")
}

fn normalize_remote_url(source: &str) -> ApiResult<String> {
    if source.to_ascii_lowercase().starts_with("github:") {
        let slug = source["github:".len()..].trim().trim_matches('/');
        if !GITHUB_SLUG_RE.is_match(slug) {
            return Err(ApiError::new(
                400,
                "INVALID_SOURCE",
                "GitHub 仓库格式应为 github:owner/repo",
            ));
        }
        return Ok(format!("https://github.com/{slug}.git"));
    }
    Ok(source.to_string())
}

fn find_skill_root(root: &Path) -> Option<PathBuf> {
    if fs::metadata(root.join("SKILL.md")).is_ok_and(|metadata| metadata.is_file()) {
        return Some(root.to_path_buf());
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let candidate = entry.path();
            if fs::metadata(candidate.join("SKILL.md")).is_ok_and(|metadata| metadata.is_file()) {
                candidates.push(candidate);
            }
        }
    }
    if candidates.len() == 1 {
        candidates.into_iter().next()
    } else {
        None
    }
}

fn copy_dir_recursive(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_string_lossy() == ".git" {
            continue;
        }
        let from = entry.path();
        let to = destination.join(&name);
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            #[cfg(unix)]
            {
                let target = fs::read_link(&from)?;
                std::os::unix::fs::symlink(target, &to)?;
            }
            #[cfg(windows)]
            {
                let target = fs::read_link(&from)?;
                let metadata = fs::metadata(&from);
                if metadata.is_ok_and(|value| value.is_dir()) {
                    let _ = std::os::windows::fs::symlink_dir(target, &to);
                } else {
                    let _ = std::os::windows::fs::symlink_file(target, &to);
                }
            }
            #[cfg(not(any(unix, windows)))]
            {
                fs::copy(&from, &to)?;
            }
        } else if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

struct SkillCleanup {
    temp_clone: Option<PathBuf>,
    temp_root: Option<PathBuf>,
    locks: Vec<PathBuf>,
    keys: Vec<String>,
}

impl SkillCleanup {
    fn protect(&mut self, dir: &Path, artifact: &Path) -> std::io::Result<()> {
        let key = display(&resolve_path(artifact));
        let lock_file = PathBuf::from(format!("{key}.lock"));
        let payload = format!(
            "{}\n",
            json!({"pid": std::process::id(), "createdAt": now_ms()})
        );
        let mut handle = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_file)?;
        handle.write_all(payload.as_bytes())?;
        handle.flush()?;
        drop(handle);
        ACTIVE_SKILL_ARTIFACTS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(key.clone());
        self.keys.push(key);
        self.locks.push(lock_file);
        let _ = dir;
        Ok(())
    }
}

impl Drop for SkillCleanup {
    fn drop(&mut self) {
        if let Some(path) = self.temp_clone.take() {
            let _ = fs::remove_dir_all(&path);
        }
        if let Some(path) = self.temp_root.take() {
            let _ = fs::remove_dir_all(&path);
        }
        {
            let mut active = ACTIVE_SKILL_ARTIFACTS
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            for key in &self.keys {
                active.remove(key);
            }
        }
        for lock in &self.locks {
            let _ = fs::remove_file(lock);
        }
    }
}

fn command_failure_detail(stdout: &str, stderr: &str, error: &Option<String>) -> String {
    let cleaned = clean_output_from(stdout, stderr);
    if cleaned.is_empty() {
        error.clone().unwrap_or_else(|| "未知错误".to_string())
    } else {
        cleaned
    }
}

async fn run_checked(
    executable: &Path,
    args: &[String],
    timeout_ms: u64,
    label: &str,
    runner: &AgentRunner<'_>,
) -> ApiResult<(String, String)> {
    let outcome = run_command(executable, args, timeout_ms, runner).await;
    if outcome.error.is_some() || outcome.code != 0 {
        let detail = command_failure_detail(&outcome.stdout, &outcome.stderr, &outcome.error);
        let message = format!("{label}失败：{detail}");
        return Err(ApiError::new(
            500,
            "COMMAND_FAILED",
            message.chars().take(1200).collect::<String>(),
        ));
    }
    Ok((outcome.stdout, outcome.stderr))
}

async fn install_or_update_skill(
    agent_id: &str,
    action: &str,
    name: Option<&str>,
    source: Option<&str>,
    env: &HashMap<String, String>,
    config_home: &Path,
    runner: &AgentRunner<'_>,
) -> ApiResult<Value> {
    let Some(dir) = skills_dir_for(agent_id, env) else {
        return Err(ApiError::new(
            400,
            "SKILLS_UNSUPPORTED",
            "该 Agent 暂不支持 Skills 管理",
        ));
    };
    let raw_name = name.unwrap_or("");
    let clean_name_input = if raw_name.is_empty() {
        String::new()
    } else {
        validate_skill_name(raw_name)?
    };
    let update = action == "update";
    let mut raw_source = source.unwrap_or("").trim().to_string();
    if raw_source.is_empty() {
        raw_source = source_for(config_home, agent_id, "skills", &clean_name_input);
    }
    if raw_source.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_SOURCE",
            "请填写本地目录 / SKILL.md 路径或 Git 仓库地址",
        ));
    }
    if raw_source.encode_utf16().count() > 2048
        || raw_source
            .chars()
            .any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
    {
        return Err(ApiError::new(400, "INVALID_SOURCE", "Skill 来源不合法"));
    }
    let mut cleanup = SkillCleanup {
        temp_clone: None,
        temp_root: None,
        locks: Vec::new(),
        keys: Vec::new(),
    };
    let mut source_file: Option<PathBuf> = None;
    let source_root: PathBuf;
    if is_remote_skill_source(&raw_source) {
        let git = crate::state::find_executable_in_env("git.exe", env)
            .or_else(|| crate::state::find_executable_in_env("git", env))
            .ok_or_else(|| {
                ApiError::new(400, "GIT_UNAVAILABLE", "未找到 git，无法从仓库安装 Skill")
            })?;
        let random = uuid::Uuid::new_v4().simple().to_string();
        let temp_root = std::env::temp_dir().join(format!("agentsplit-skill-{}", &random[..12]));
        fs::create_dir_all(&temp_root)
            .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
        cleanup.temp_root = Some(temp_root.clone());
        let temp_clone = temp_root.join("repo");
        let url = normalize_remote_url(&raw_source)?;
        run_checked(
            &git,
            &[
                "clone".to_string(),
                "--depth".to_string(),
                "1".to_string(),
                "--".to_string(),
                url,
                display(&temp_clone),
            ],
            120000,
            "克隆 Skill 仓库",
            runner,
        )
        .await?;
        let Some(found) = find_skill_root(&temp_clone) else {
            return Err(ApiError::new(
                400,
                "SKILL_MANIFEST_MISSING",
                "仓库中未找到根目录或唯一子目录下的 SKILL.md",
            ));
        };
        source_root = found;
        cleanup.temp_clone = Some(temp_clone);
    } else {
        let local_path = PathBuf::from(expand_home_path(&raw_source, env));
        let metadata = fs::metadata(&local_path).map_err(|_| {
            ApiError::new(
                400,
                "SKILL_NOT_FOUND",
                format!("本地 Skill 路径不存在：{}", display(&local_path)),
            )
        })?;
        if metadata.is_dir() {
            if !fs::metadata(local_path.join("SKILL.md")).is_ok_and(|meta| meta.is_file()) {
                return Err(ApiError::new(
                    400,
                    "SKILL_MANIFEST_MISSING",
                    "Skill 目录需包含 SKILL.md",
                ));
            }
            source_root = local_path;
        } else if metadata.is_file()
            && local_path
                .extension()
                .is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case("md"))
        {
            source_file = Some(local_path.clone());
            source_root = local_path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_default();
        } else {
            return Err(ApiError::new(
                400,
                "INVALID_SOURCE",
                "Skill 来源需为目录或 SKILL.md 文件",
            ));
        }
    }
    let manifest = if let Some(file) = &source_file {
        parse_skill_manifest(file)
    } else {
        parse_skill_manifest(&source_root.join("SKILL.md"))
    };
    let derived_name = if let Some(file) = &source_file {
        file.file_stem()
            .map(|stem| stem.to_string_lossy().to_string())
            .unwrap_or_default()
    } else if cleanup
        .temp_clone
        .as_ref()
        .is_some_and(|clone| *clone == source_root)
    {
        let trimmed = raw_source.trim_end_matches(['/', '\\']);
        let base = trimmed
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(trimmed)
            .to_string();
        if base.to_ascii_lowercase().ends_with(".git") {
            base[..base.len() - 4].to_string()
        } else {
            base
        }
    } else {
        source_root
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default()
    };
    let chosen_name = if !clean_name_input.is_empty() {
        clean_name_input
    } else if !manifest.0.is_empty() {
        manifest.0
    } else {
        derived_name
    };
    let clean_name = validate_skill_name(&chosen_name)?;
    let destination = dir.join(&clean_name);
    if !inside_dir(&dir, &destination) {
        return Err(ApiError::new(400, "INVALID_NAME", "Skill 名称不合法"));
    }
    fs::create_dir_all(&dir)
        .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
    cleanup_stale_skill_artifacts(&dir, Some(&clean_name));
    if !update && destination.exists() {
        return Err(ApiError::new(
            409,
            "RESOURCE_EXISTS",
            format!("Skill「{clean_name}」已存在，请使用更新"),
        ));
    }
    if update && !destination.exists() {
        return Err(ApiError::new(
            404,
            "RESOURCE_NOT_FOUND",
            format!("Skill「{clean_name}」不存在"),
        ));
    }
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temp_clone = dir.join(format!(".agentsplit-tmp-{clean_name}-{}", &random[..8]));
    cleanup
        .protect(&dir, &temp_clone)
        .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
    cleanup.temp_clone = Some(temp_clone.clone());
    if let Some(file) = &source_file {
        fs::create_dir_all(&temp_clone)
            .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
        fs::copy(file, temp_clone.join("SKILL.md"))
            .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
    } else {
        copy_dir_recursive(&source_root, &temp_clone)
            .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
    }
    let mut backup: Option<PathBuf> = None;
    if update {
        let backup_path = dir.join(format!(".agentsplit-old-{clean_name}-{}", &random[8..16]));
        cleanup
            .protect(&dir, &backup_path)
            .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
        rename_with_retry(&destination, &backup_path)
            .map_err(|error| ApiError::new(500, "SKILL_INSTALL_FAILED", error.to_string()))?;
        backup = Some(backup_path);
    }
    if let Err(error) = rename_with_retry(&temp_clone, &destination) {
        let mut message = error.to_string();
        if let Some(backup_path) = backup.take() {
            if rename_with_retry(&backup_path, &destination).is_ok() {
                // Restored; backup path no longer exists.
            } else {
                let recovery = dir.join(format!(
                    ".agentsplit-recovery-{clean_name}-{}",
                    &random[16..24]
                ));
                let kept = if rename_with_retry(&backup_path, &recovery).is_ok() {
                    recovery
                } else {
                    backup_path
                };
                message = format!(
                    "{message}；旧版本未能恢复到原位置，已保留在 {}",
                    display(&kept)
                );
            }
        }
        return Err(ApiError::new(500, "SKILL_INSTALL_FAILED", message));
    }
    cleanup.temp_clone = None;
    if let Some(backup_path) = backup {
        let _ = fs::remove_dir_all(&backup_path);
    }
    let label = if update {
        "Skill 已更新"
    } else {
        "Skill 已安装"
    };
    let warning =
        persist_skill_source(config_home, agent_id, &clean_name, Some(&raw_source), label);
    let mut result = Map::new();
    result.insert("name".into(), json!(clean_name));
    result.insert("action".into(), json!(action));
    result.insert("source".into(), json!(raw_source));
    if let Some(warning) = warning {
        result.insert("sourceWarning".into(), json!(warning));
    }
    Ok(Value::Object(result))
}

fn uninstall_skill(
    agent_id: &str,
    name: &str,
    env: &HashMap<String, String>,
    config_home: &Path,
) -> ApiResult<Value> {
    let Some(dir) = skills_dir_for(agent_id, env) else {
        return Err(ApiError::new(
            400,
            "SKILLS_UNSUPPORTED",
            "该 Agent 暂不支持 Skills 管理",
        ));
    };
    let clean_name = validate_skill_name(name)?;
    let destination = dir.join(&clean_name);
    if !inside_dir(&dir, &destination) {
        return Err(ApiError::new(400, "INVALID_NAME", "Skill 名称不合法"));
    }
    if !destination.exists() {
        return Err(ApiError::new(
            404,
            "RESOURCE_NOT_FOUND",
            format!("Skill「{clean_name}」不存在"),
        ));
    }
    let real_dir = fs::canonicalize(&dir).map_err(|error| {
        ApiError::new(400, "INVALID_PATH", format!("无法校验 Skill 路径：{error}"))
    })?;
    let real_destination = fs::canonicalize(&destination).map_err(|error| {
        ApiError::new(400, "INVALID_PATH", format!("无法校验 Skill 路径：{error}"))
    })?;
    if !inside_dir(&real_dir, &real_destination) {
        return Err(ApiError::new(
            400,
            "INVALID_PATH",
            "Skill 路径指向技能目录之外，已拒绝删除",
        ));
    }
    fs::remove_dir_all(&destination)
        .map_err(|error| ApiError::new(500, "SKILL_UNINSTALL_FAILED", error.to_string()))?;
    let warning = persist_skill_source(config_home, agent_id, &clean_name, None, "Skill 已卸载");
    let mut result = Map::new();
    result.insert("name".into(), json!(clean_name));
    if let Some(warning) = warning {
        result.insert("sourceWarning".into(), json!(warning));
    }
    Ok(Value::Object(result))
}

// --- MCP providers ---

#[derive(Clone, Copy, PartialEq, Eq)]
enum McpProvider {
    Claude,
    OmpPi,
    OpenCode,
    Cursor,
    Codex,
}

fn mcp_provider_for(agent_id: &str) -> Option<McpProvider> {
    match agent_id {
        "claude" => Some(McpProvider::Claude),
        "omp" | "pi" => Some(McpProvider::OmpPi),
        "opencode" => Some(McpProvider::OpenCode),
        "cursor" => Some(McpProvider::Cursor),
        "codex" => Some(McpProvider::Codex),
        _ => None,
    }
}

fn loose_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| loose_string(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn validate_mcp_name(name: &str) -> ApiResult<String> {
    let text = name.trim();
    if !MCP_NAME_RE.is_match(text) {
        return Err(ApiError::new(
            400,
            "INVALID_NAME",
            "MCP 名称需为 1–64 位字母、数字、点、下划线或连字符",
        ));
    }
    Ok(text.to_string())
}

fn read_json_object(file: &Path) -> ApiResult<Map<String, Value>> {
    match fs::read_to_string(file) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Ok(map),
            Ok(_) => Err(ApiError::new(
                400,
                "CONFIG_INVALID",
                format!("配置文件根节点应为对象：{}", display(file)),
            )),
            Err(error) => Err(ApiError::new(
                400,
                "CONFIG_INVALID",
                format!("配置文件不是合法 JSON：{}（{error}）", display(file)),
            )),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(ApiError::new(
            400,
            "CONFIG_READ_FAILED",
            format!("无法读取配置文件 {}：{error}", display(file)),
        )),
    }
}

fn write_json_object(file: &Path, doc: &Map<String, Value>) -> ApiResult<()> {
    write_json_atomic(file, &Value::Object(doc.clone())).map_err(|error| {
        ApiError::new(
            500,
            "CONFIG_WRITE_FAILED",
            format!("写入配置文件失败 {}：{error}", display(file)),
        )
    })
}

fn normalize_mcp_entries(map: Option<&Map<String, Value>>) -> Vec<Value> {
    let Some(map) = map else {
        return Vec::new();
    };
    map.iter()
        .map(|(name, raw)| {
            let empty = Map::new();
            let entry = raw.as_object().unwrap_or(&empty);
            let cmd_array = entry.get("command").and_then(Value::as_array).map(|items| {
                items
                    .iter()
                    .map(|item| loose_string(Some(item)))
                    .collect::<Vec<_>>()
            });
            let command = match (&cmd_array, entry.get("command")) {
                (Some(items), _) => items
                    .first()
                    .filter(|value| !value.is_empty())
                    .map_or(Value::Null, |value| json!(value)),
                (None, Some(Value::String(text))) => json!(text),
                _ => Value::Null,
            };
            let args: Vec<String> = match (&cmd_array, entry.get("args")) {
                (Some(items), _) => items.iter().skip(1).cloned().collect(),
                (None, Some(Value::Array(items))) => {
                    items.iter().map(|item| loose_string(Some(item))).collect()
                }
                _ => Vec::new(),
            };
            let url = entry
                .get("url")
                .and_then(Value::as_str)
                .map_or(Value::Null, |text| json!(text));
            let type_lower = entry
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            let is_http = matches!(
                entry.get("url"),
                Some(Value::String(text)) if !text.is_empty()
            ) || matches!(
                type_lower.as_str(),
                "http" | "sse" | "remote" | "streamable-http" | "streamable_http"
            );
            let env = entry
                .get("env")
                .and_then(Value::as_object)
                .or_else(|| entry.get("environment").and_then(Value::as_object));
            let env_keys: Vec<String> = env
                .map(|map| map.keys().cloned().collect())
                .unwrap_or_default();
            let header_keys: Vec<String> = entry
                .get("headers")
                .and_then(Value::as_object)
                .map(|map| map.keys().cloned().collect())
                .unwrap_or_default();
            let enabled = entry.get("enabled") != Some(&Value::Bool(false))
                && entry.get("disabled") != Some(&Value::Bool(true));
            json!({
                "name": name,
                "transport": if is_http { "http" } else { "stdio" },
                "command": command,
                "args": args,
                "url": url,
                "envKeys": env_keys,
                "headerKeys": header_keys,
                "enabled": enabled,
            })
        })
        .collect()
}

fn existing_mcp_map(raw: Option<&Value>) -> (Map<String, Value>, Map<String, Value>) {
    let Some(object) = raw.and_then(Value::as_object) else {
        return (Map::new(), Map::new());
    };
    let env = object
        .get("env")
        .and_then(Value::as_object)
        .or_else(|| object.get("environment").and_then(Value::as_object))
        .cloned()
        .unwrap_or_default();
    let headers = object
        .get("headers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    (env, headers)
}

fn parse_args_input(value: Option<&Value>) -> ApiResult<Vec<String>> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let items: Vec<Value> = match value {
        Value::Array(items) => items.clone(),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(Vec::new());
            }
            if trimmed.starts_with('[') {
                let parsed: Value = serde_json::from_str(trimmed)
                    .map_err(|_| ApiError::new(400, "INVALID_ARGS", "参数数组不是合法 JSON"))?;
                let Some(items) = parsed.as_array() else {
                    return Err(ApiError::new(400, "INVALID_ARGS", "参数需为数组"));
                };
                items.clone()
            } else {
                trimmed
                    .split('\n')
                    .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
                    .filter(|line| !line.is_empty())
                    .map(Value::String)
                    .collect()
            }
        }
        _ => {
            return Err(ApiError::new(400, "INVALID_ARGS", "参数需为数组或字符串"));
        }
    };
    if items.len() > 100 {
        return Err(ApiError::new(400, "INVALID_ARGS", "参数数量过多"));
    }
    let mut result = Vec::with_capacity(items.len());
    for item in items {
        let text = loose_string(Some(&item));
        if text.encode_utf16().count() > 4000
            || text
                .chars()
                .any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
        {
            return Err(ApiError::new(400, "INVALID_ARGS", "参数包含非法字符或过长"));
        }
        result.push(text);
    }
    Ok(result)
}

fn parse_string_map_input(
    value: Option<&Value>,
    env_mode: bool,
    label: &str,
) -> ApiResult<Option<Map<String, Value>>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(Some(Map::new()));
    }
    let source: Value = match value {
        Value::String(text) if text.is_empty() => return Ok(Some(Map::new())),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(Some(Map::new()));
            }
            if trimmed.starts_with('{') {
                serde_json::from_str::<Value>(trimmed)
                    .map_err(|_| ApiError::new(400, "INVALID_MAP", format!("{label} JSON 无效")))?
            } else {
                let mut map = Map::new();
                for line in trimmed.split('\n') {
                    let line = line.strip_suffix('\r').unwrap_or(line).trim();
                    if line.is_empty() {
                        continue;
                    }
                    let Some(index) = line.find('=') else {
                        return Err(ApiError::new(
                            400,
                            "INVALID_MAP",
                            format!("{label} 每行需为 KEY=VALUE"),
                        ));
                    };
                    if index == 0 {
                        return Err(ApiError::new(
                            400,
                            "INVALID_MAP",
                            format!("{label} 每行需为 KEY=VALUE"),
                        ));
                    }
                    map.insert(
                        line[..index].trim().to_string(),
                        Value::String(line[index + 1..].to_string()),
                    );
                }
                Value::Object(map)
            }
        }
        other => other.clone(),
    };
    let Some(object) = source.as_object() else {
        return Err(ApiError::new(
            400,
            "INVALID_MAP",
            format!("{label}需为对象或 KEY=VALUE 文本"),
        ));
    };
    if object.len() > 100 {
        return Err(ApiError::new(
            400,
            "INVALID_MAP",
            format!("{label}条目过多"),
        ));
    }
    let mut result = Map::new();
    for (raw_key, raw_value) in object {
        let key = raw_key.trim().to_string();
        let val = loose_string(Some(raw_value));
        let valid_key = if env_mode {
            ENV_KEY_RE.is_match(&key)
        } else {
            HEADER_KEY_RE.is_match(&key)
        };
        if !valid_key || key.encode_utf16().count() > 128 {
            return Err(ApiError::new(
                400,
                "INVALID_MAP",
                format!("{label}键名不合法：{key}"),
            ));
        }
        if val.encode_utf16().count() > 8000
            || val.chars().any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
        {
            return Err(ApiError::new(
                400,
                "INVALID_MAP",
                format!("{label}值包含非法字符或过长"),
            ));
        }
        result.insert(key, Value::String(val));
    }
    Ok(Some(result))
}

#[derive(Debug)]
enum McpTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        env: Map<String, Value>,
    },
    Http {
        url: String,
        headers: Map<String, Value>,
    },
}

#[derive(Debug)]
struct ValidatedMcp {
    name: String,
    transport: McpTransport,
}

fn validate_mcp_input(
    name: &str,
    payload: &Value,
    existing_raw: Option<&Value>,
) -> ApiResult<ValidatedMcp> {
    let clean_name = validate_mcp_name(name)?;
    let Some(payload) = payload.as_object() else {
        return Err(ApiError::new(400, "INVALID_MCP", "缺少 MCP 配置参数"));
    };
    let transport_raw = match payload.get("transport") {
        Some(value) if js_truthy(value) => loose_string(Some(value)).to_lowercase(),
        _ => "stdio".to_string(),
    };
    if !matches!(transport_raw.as_str(), "stdio" | "http" | "url" | "sse") {
        return Err(ApiError::new(
            400,
            "INVALID_TRANSPORT",
            "MCP 传输类型仅支持 stdio 或 http",
        ));
    }
    let is_http = transport_raw != "stdio";
    let (existing_env, existing_headers) = existing_mcp_map(existing_raw);
    let env = parse_string_map_input(payload.get("env"), true, "环境变量")?;
    let headers = parse_string_map_input(payload.get("headers"), false, "请求头")?;
    if !is_http {
        let command = loose_string(payload.get("command")).trim().to_string();
        if command.is_empty()
            || command.encode_utf16().count() > 1024
            || command
                .chars()
                .any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
        {
            return Err(ApiError::new(
                400,
                "INVALID_MCP",
                "stdio MCP 需要填写启动命令",
            ));
        }
        let args = parse_args_input(payload.get("args"))?;
        return Ok(ValidatedMcp {
            name: clean_name,
            transport: McpTransport::Stdio {
                command,
                args,
                env: env.unwrap_or(existing_env),
            },
        });
    }
    let url = loose_string(payload.get("url")).trim().to_string();
    if url.encode_utf16().count() > 2048 || !URL_RE.is_match(&url) {
        return Err(ApiError::new(
            400,
            "INVALID_MCP",
            "HTTP MCP 需要填写合法的 http(s) URL",
        ));
    }
    Ok(ValidatedMcp {
        name: clean_name,
        transport: McpTransport::Http {
            url,
            headers: headers.unwrap_or(existing_headers),
        },
    })
}

fn build_standard_mcp_entry(input: &ValidatedMcp) -> Value {
    let mut out = Map::new();
    match &input.transport {
        McpTransport::Http { url, headers } => {
            out.insert("type".into(), json!("http"));
            out.insert("url".into(), json!(url));
            if !headers.is_empty() {
                out.insert("headers".into(), Value::Object(headers.clone()));
            }
        }
        McpTransport::Stdio { command, args, env } => {
            out.insert("type".into(), json!("stdio"));
            out.insert("command".into(), json!(command));
            out.insert("args".into(), json!(args));
            if !env.is_empty() {
                out.insert("env".into(), Value::Object(env.clone()));
            }
        }
    }
    Value::Object(out)
}

fn build_cursor_mcp_entry(input: &ValidatedMcp) -> Value {
    let mut out = Map::new();
    match &input.transport {
        McpTransport::Http { url, headers } => {
            out.insert("url".into(), json!(url));
            if !headers.is_empty() {
                out.insert("headers".into(), Value::Object(headers.clone()));
            }
        }
        McpTransport::Stdio { command, args, env } => {
            out.insert("command".into(), json!(command));
            out.insert("args".into(), json!(args));
            if !env.is_empty() {
                out.insert("env".into(), Value::Object(env.clone()));
            }
        }
    }
    Value::Object(out)
}

fn build_opencode_mcp_entry(input: &ValidatedMcp) -> Value {
    let mut out = Map::new();
    match &input.transport {
        McpTransport::Http { url, headers } => {
            out.insert("type".into(), json!("remote"));
            out.insert("url".into(), json!(url));
            if !headers.is_empty() {
                out.insert("headers".into(), Value::Object(headers.clone()));
            }
        }
        McpTransport::Stdio { command, args, env } => {
            out.insert("type".into(), json!("local"));
            let mut full = vec![command.clone()];
            full.extend(args.iter().cloned());
            out.insert("command".into(), json!(full));
            if !env.is_empty() {
                out.insert("environment".into(), Value::Object(env.clone()));
            }
        }
    }
    Value::Object(out)
}

fn mcp_file_for(
    agent_id: &str,
    provider: McpProvider,
    env: &HashMap<String, String>,
) -> Option<PathBuf> {
    match provider {
        McpProvider::Claude => Some(home_dir(env).join(".claude.json")),
        McpProvider::OmpPi => Some(omp_pi_config_dir(agent_id, env).join("mcp.json")),
        McpProvider::OpenCode => Some(xdg_config_base(env).join("opencode").join("opencode.json")),
        McpProvider::Cursor => Some(home_dir(env).join(".cursor").join("mcp.json")),
        McpProvider::Codex => None,
    }
}

fn opencode_maps(
    doc: &Map<String, Value>,
) -> (Map<String, Value>, Map<String, Value>, Map<String, Value>) {
    let mcp = doc
        .get("mcp")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let servers = mcp
        .get("servers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut legacy = Map::new();
    for (key, value) in &mcp {
        if key == "servers" || key == "timeout" {
            continue;
        }
        let Some(object) = value.as_object() else {
            continue;
        };
        let type_lower = object
            .get("type")
            .map(|value| loose_string(Some(value)).to_lowercase())
            .unwrap_or_default();
        if matches!(type_lower.as_str(), "local" | "remote")
            || object.get("command").is_some_and(Value::is_array)
            || object.get("command").is_some_and(Value::is_string)
            || object.get("url").is_some_and(Value::is_string)
        {
            legacy.insert(key.clone(), value.clone());
        }
    }
    (mcp, servers, legacy)
}

fn filter_disabled_server(doc: &mut Map<String, Value>, name: &str) {
    let Some(Value::Array(items)) = doc.get_mut("disabledServers") else {
        return;
    };
    items.retain(|item| item.as_str() != Some(name));
}

async fn list_mcp(
    agent_id: &str,
    provider: McpProvider,
    env: &HashMap<String, String>,
    executable: Option<&str>,
    runner: &AgentRunner<'_>,
) -> ApiResult<(Vec<Value>, Option<PathBuf>)> {
    if provider == McpProvider::Codex {
        let items = raw_list_codex(executable, runner).await?;
        let mapped: Vec<Value> = items
            .iter()
            .map(|item| {
                let empty = Map::new();
                let transport = item
                    .get("transport")
                    .and_then(Value::as_object)
                    .unwrap_or(&empty);
                let env_map = transport
                    .get("env")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let env_vars: Vec<String> = transport
                    .get("env_vars")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(|item| loose_string(Some(item))).collect())
                    .unwrap_or_default();
                let type_lower = transport
                    .get("type")
                    .map(|value| loose_string(Some(value)).to_lowercase())
                    .unwrap_or_default();
                let url_truthy = transport.get("url").is_some_and(js_truthy);
                let is_http = matches!(type_lower.as_str(), "http" | "streamable-http" | "sse")
                    || url_truthy;
                let mut env_keys: Vec<String> = env_map.keys().cloned().collect();
                for key in env_vars {
                    if !env_keys.contains(&key) {
                        env_keys.push(key);
                    }
                }
                let command = if is_http {
                    Value::Null
                } else {
                    transport
                        .get("command")
                        .and_then(Value::as_str)
                        .map_or(Value::Null, |value| json!(value))
                };
                let args: Vec<String> = transport
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(|item| loose_string(Some(item))).collect())
                    .unwrap_or_default();
                json!({
                    "name": loose_string(item.get("name")),
                    "transport": if is_http { "http" } else { "stdio" },
                    "command": command,
                    "args": args,
                    "url": if is_http {
                        transport.get("url").and_then(Value::as_str).map_or(Value::Null, |value| json!(value))
                    } else {
                        Value::Null
                    },
                    "envKeys": env_keys,
                    "headerKeys": [],
                    "enabled": item.get("enabled") != Some(&Value::Bool(false)),
                })
            })
            .collect();
        return Ok((mapped, None));
    }
    let file = mcp_file_for(agent_id, provider, env).expect("file provider");
    let doc = read_json_object(&file)?;
    let items = match provider {
        McpProvider::OpenCode => {
            let (_, servers, legacy) = opencode_maps(&doc);
            let mut merged = Map::new();
            for (key, value) in legacy {
                merged.insert(key, value);
            }
            for (key, value) in servers {
                merged.insert(key, value);
            }
            normalize_mcp_entries(Some(&merged))
        }
        _ => normalize_mcp_entries(doc.get("mcpServers").and_then(Value::as_object)),
    };
    Ok((items, Some(file)))
}

async fn save_mcp(
    agent_id: &str,
    provider: McpProvider,
    raw_name: &str,
    payload: &Value,
    env: &HashMap<String, String>,
    executable: Option<&str>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Option<String>> {
    if provider == McpProvider::Codex {
        return save_mcp_codex(raw_name, payload, env, executable, runner).await;
    }
    let file = mcp_file_for(agent_id, provider, env).expect("file provider");
    let mut doc = read_json_object(&file)?;
    if provider == McpProvider::OpenCode {
        let (mcp, servers, legacy) = opencode_maps(&doc);
        let existing = servers
            .get(raw_name)
            .or_else(|| legacy.get(raw_name))
            .cloned();
        let input = validate_mcp_input(raw_name, payload, existing.as_ref())?;
        let mut next_mcp = mcp;
        next_mcp.remove(&input.name);
        let mut next_servers = servers;
        next_servers.insert(input.name.clone(), build_opencode_mcp_entry(&input));
        next_mcp.insert("servers".into(), Value::Object(next_servers));
        doc.insert("mcp".into(), Value::Object(next_mcp));
        write_json_object(&file, &doc)?;
        return Ok(None);
    }
    let mut map = doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let existing = map.get(raw_name).cloned();
    let input = validate_mcp_input(raw_name, payload, existing.as_ref())?;
    let entry = if provider == McpProvider::Cursor {
        build_cursor_mcp_entry(&input)
    } else {
        build_standard_mcp_entry(&input)
    };
    map.insert(input.name.clone(), entry);
    doc.insert("mcpServers".into(), Value::Object(map));
    if provider == McpProvider::OmpPi {
        filter_disabled_server(&mut doc, &input.name);
    }
    write_json_object(&file, &doc)?;
    Ok(None)
}

async fn remove_mcp(
    agent_id: &str,
    provider: McpProvider,
    name: &str,
    env: &HashMap<String, String>,
    executable: Option<&str>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Option<String>> {
    if provider == McpProvider::Codex {
        return remove_mcp_codex(name, executable, runner).await;
    }
    let clean = validate_mcp_name(name)?;
    let file = mcp_file_for(agent_id, provider, env).expect("file provider");
    let mut doc = read_json_object(&file)?;
    if provider == McpProvider::OpenCode {
        let (mcp, servers, legacy) = opencode_maps(&doc);
        let in_servers = servers.contains_key(&clean);
        let in_legacy = legacy.contains_key(&clean);
        if !in_servers && !in_legacy {
            return Err(ApiError::new(
                404,
                "MCP_NOT_FOUND",
                format!("未找到 MCP 服务器：{clean}"),
            ));
        }
        let mut next_mcp = mcp;
        if in_legacy {
            next_mcp.remove(&clean);
        }
        if in_servers {
            let mut next_servers = servers;
            next_servers.remove(&clean);
            if next_servers.is_empty() {
                next_mcp.remove("servers");
            } else {
                next_mcp.insert("servers".into(), Value::Object(next_servers));
            }
        }
        doc.insert("mcp".into(), Value::Object(next_mcp));
        write_json_object(&file, &doc)?;
        return Ok(None);
    }
    let mut map = doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if !map.contains_key(&clean) {
        return Err(ApiError::new(
            404,
            "MCP_NOT_FOUND",
            format!("未找到 MCP 服务器：{clean}"),
        ));
    }
    map.remove(&clean);
    doc.insert("mcpServers".into(), Value::Object(map));
    if provider == McpProvider::OmpPi {
        filter_disabled_server(&mut doc, &clean);
    }
    write_json_object(&file, &doc)?;
    Ok(None)
}

fn codex_config_file(env: &HashMap<String, String>) -> PathBuf {
    let explicit = env_value(env, "CODEX_HOME");
    let home = if explicit.is_empty() {
        home_dir(env).join(".codex")
    } else {
        resolve_path(Path::new(explicit))
    };
    home.join("config.toml")
}

fn parse_json_text(text: &str) -> Result<Value, String> {
    let raw = text.trim();
    if raw.is_empty() {
        return Err("命令没有返回 JSON 数据".to_string());
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(value) => Ok(value),
        Err(error) => {
            if let Some(index) = raw.find(['[', '{'])
                && index > 0
                && let Ok(parsed) = serde_json::from_str::<Value>(&raw[index..])
            {
                return Ok(parsed);
            }
            Err(error.to_string())
        }
    }
}

async fn raw_list_codex(
    executable: Option<&str>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Vec<Value>> {
    let Some(executable) = executable.filter(|value| !value.is_empty()) else {
        return Err(ApiError::new(
            400,
            "NOT_INSTALLED",
            "Codex 未安装，无法管理 MCP",
        ));
    };
    let args: Vec<String> = ["mcp", "list", "--json"]
        .iter()
        .map(|value| (*value).to_string())
        .collect();
    let (stdout, _) = run_checked(
        Path::new(executable),
        &args,
        DEFAULT_RESOURCE_TIMEOUT_MS,
        "读取 Codex MCP 列表",
        runner,
    )
    .await?;
    let data = parse_json_text(&stdout).map_err(|_| {
        ApiError::new(
            500,
            "INVALID_RESPONSE",
            "Codex MCP 列表返回了无法解析的数据",
        )
    })?;
    let items = if let Some(items) = data.as_array() {
        items.clone()
    } else if let Some(items) = data.get("servers").and_then(Value::as_array) {
        items.clone()
    } else {
        Vec::new()
    };
    Ok(items)
}

fn not_null(value: Option<&Value>) -> bool {
    matches!(value, Some(value) if !value.is_null())
}

fn build_codex_restore_args(existing: &Value, clean_name: &str) -> Result<Vec<String>, String> {
    let empty = Map::new();
    let transport = existing
        .get("transport")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let type_lower = transport
        .get("type")
        .map(|value| loose_string(Some(value)).to_lowercase())
        .unwrap_or_default();
    let is_http = matches!(type_lower.as_str(), "http" | "streamable-http" | "sse")
        || transport.get("url").is_some_and(js_truthy);
    let mut args: Vec<String> = vec!["mcp".into(), "add".into(), clean_name.to_string()];
    if is_http {
        let Some(url) = transport
            .get("url")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            return Err("previous HTTP URL is unavailable".to_string());
        };
        args.push("--url".into());
        args.push(url.to_string());
        if let Some(token_env) = transport
            .get("bearer_token_env_var")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            args.push("--bearer-token-env-var".into());
            args.push(token_env.to_string());
        }
        return Ok(args);
    }
    let Some(command) = transport
        .get("command")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    else {
        return Err("previous command is unavailable".to_string());
    };
    if let Some(env_map) = transport.get("env").and_then(Value::as_object) {
        for (key, value) in env_map {
            args.push("--env".into());
            args.push(format!("{key}={}", loose_string(Some(value))));
        }
    }
    args.push("--".into());
    args.push(command.to_string());
    if let Some(extra) = transport.get("args").and_then(Value::as_array) {
        for item in extra {
            args.push(loose_string(Some(item)));
        }
    }
    Ok(args)
}

async fn save_mcp_codex(
    raw_name: &str,
    payload: &Value,
    env: &HashMap<String, String>,
    executable: Option<&str>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Option<String>> {
    let Some(executable) = executable.filter(|value| !value.is_empty()) else {
        return Err(ApiError::new(
            400,
            "NOT_INSTALLED",
            "Codex 未安装，无法管理 MCP",
        ));
    };
    let exe_path = Path::new(executable);
    let clean_name = validate_mcp_name(raw_name)?;
    let existing_raw = raw_list_codex(Some(executable), runner)
        .await?
        .iter()
        .find(|item| item.get("name").and_then(Value::as_str) == Some(clean_name.as_str()))
        .cloned();
    let raw_transport = existing_raw
        .as_ref()
        .and_then(|item| item.get("transport"))
        .and_then(Value::as_object)
        .cloned();
    let existing_env = raw_transport
        .as_ref()
        .and_then(|transport| transport.get("env"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let existing_for_preserve = raw_transport
        .as_ref()
        .map(|_| json!({"env": existing_env.clone()}));
    if let Some(transport) = &raw_transport {
        let env_object = transport.get("env").and_then(Value::as_object);
        let mut env_names: Vec<String> = env_object
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        if let Some(items) = transport.get("env_vars").and_then(Value::as_array) {
            for key in items.iter().map(|item| loose_string(Some(item))) {
                if !env_names.contains(&key) {
                    env_names.push(key);
                }
            }
        }
        let unsafe_env = env_names
            .iter()
            .any(|key| env_object.is_none_or(|map| !map.contains_key(key)));
        if unsafe_env {
            return Err(ApiError::new(
                400,
                "MCP_ENV_REQUIRED",
                "Codex MCP 含有无法安全保留的环境变量，已取消更新",
            ));
        }
    }
    if existing_raw.as_ref().and_then(|item| item.get("enabled")) == Some(&Value::Bool(false)) {
        return Err(ApiError::new(
            400,
            "MCP_DISABLED_UPDATE_UNSUPPORTED",
            "Codex CLI 无法安全替换已禁用的 MCP 项，请先启用后再更新",
        ));
    }
    if let Some(existing) = &existing_raw {
        let empty = Map::new();
        let transport = existing
            .get("transport")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        let env_http_headers = transport
            .get("env_http_headers")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        let helper_env_vars = transport
            .get("http_headers_helper_env_vars")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        let unsupported = not_null(existing.get("startup_timeout_sec"))
            || not_null(existing.get("tool_timeout_sec"))
            || not_null(transport.get("cwd"))
            || not_null(transport.get("http_headers"))
            || env_http_headers
            || helper_env_vars
            || not_null(transport.get("http_headers_helper"));
        if unsupported {
            return Err(ApiError::new(
                400,
                "MCP_ADVANCED_UPDATE_UNSUPPORTED",
                "此 Codex MCP 含有当前界面无法安全保留的高级配置，已取消更新",
            ));
        }
    }
    let input = validate_mcp_input(&clean_name, payload, existing_for_preserve.as_ref())?;
    if let McpTransport::Http { headers, .. } = &input.transport
        && !headers.is_empty()
    {
        return Err(ApiError::new(
            400,
            "MCP_HEADERS_UNSUPPORTED",
            "Codex CLI 不支持通过本界面管理 MCP 请求头",
        ));
    }
    let config_file = codex_config_file(env);
    let config_snapshot = if existing_raw.is_some() {
        fs::read_to_string(&config_file).ok()
    } else {
        None
    };
    let removed_existing = existing_raw.is_some();
    if existing_raw.is_some() {
        let remove_args: Vec<String> = vec!["mcp".into(), "remove".into(), clean_name.clone()];
        if run_checked(
            exe_path,
            &remove_args,
            DEFAULT_RESOURCE_TIMEOUT_MS,
            "更新 Codex MCP",
            runner,
        )
        .await
        .is_err()
        {
            let still_there = raw_list_codex(Some(executable), runner)
                .await
                .unwrap_or_default()
                .iter()
                .any(|item| item.get("name").and_then(Value::as_str) == Some(clean_name.as_str()));
            if still_there {
                return Err(ApiError::new(
                    500,
                    "MCP_REPLACE_REMOVE_FAILED",
                    "Could not remove existing Codex MCP entry; original was kept",
                ));
            }
        }
    }
    let mut args: Vec<String> = vec!["mcp".into(), "add".into(), clean_name.clone()];
    match &input.transport {
        McpTransport::Http { url, .. } => {
            args.push("--url".into());
            args.push(url.clone());
            if let Some(token_env) = raw_transport
                .as_ref()
                .and_then(|transport| transport.get("bearer_token_env_var"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                args.push("--bearer-token-env-var".into());
                args.push(token_env.to_string());
            }
        }
        McpTransport::Stdio {
            command,
            args: cmd_args,
            env: env_map,
        } => {
            for (key, value) in env_map {
                args.push("--env".into());
                args.push(format!("{key}={}", loose_string(Some(value))));
            }
            args.push("--".into());
            args.push(command.clone());
            args.extend(cmd_args.iter().cloned());
        }
    }
    match run_checked(
        exe_path,
        &args,
        DEFAULT_RESOURCE_TIMEOUT_MS,
        "保存 Codex MCP",
        runner,
    )
    .await
    {
        Ok((stdout, stderr)) => Ok(Some(clean_output_from(&stdout, &stderr))),
        Err(save_error) => {
            if existing_raw.is_none() || !removed_existing {
                return Err(save_error);
            }
            let mut restored = false;
            if let Some(snapshot) = config_snapshot
                && fs::write(&config_file, snapshot).is_ok()
            {
                restored = true;
            }
            if !restored {
                let restore_args = match build_codex_restore_args(
                    existing_raw.as_ref().unwrap_or(&Value::Null),
                    &clean_name,
                ) {
                    Ok(args) => args,
                    Err(message) => {
                        return Err(ApiError::new(
                            500,
                            "MCP_RESTORE_FAILED",
                            format!("Codex MCP 保存失败，且无法恢复原配置：{message}"),
                        ));
                    }
                };
                if let Err(restore_error) = run_checked(
                    exe_path,
                    &restore_args,
                    DEFAULT_RESOURCE_TIMEOUT_MS,
                    "恢复旧 Codex MCP",
                    runner,
                )
                .await
                {
                    return Err(ApiError::new(
                        500,
                        "MCP_RESTORE_FAILED",
                        format!(
                            "Codex MCP 保存失败，且无法恢复原配置：{}",
                            restore_error.body.error
                        ),
                    ));
                }
            }
            Err(save_error)
        }
    }
}

async fn remove_mcp_codex(
    name: &str,
    executable: Option<&str>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Option<String>> {
    let Some(executable) = executable.filter(|value| !value.is_empty()) else {
        return Err(ApiError::new(
            400,
            "NOT_INSTALLED",
            "Codex 未安装，无法管理 MCP",
        ));
    };
    let clean = validate_mcp_name(name)?;
    let args: Vec<String> = vec!["mcp".into(), "remove".into(), clean];
    let (stdout, stderr) = run_checked(
        Path::new(executable),
        &args,
        DEFAULT_RESOURCE_TIMEOUT_MS,
        "删除 Codex MCP",
        runner,
    )
    .await?;
    Ok(Some(clean_output_from(&stdout, &stderr)))
}

// --- Plugins ---

fn plugin_supported(agent_id: &str) -> bool {
    matches!(agent_id, "claude" | "codex" | "qodercli" | "omp" | "agy")
}

fn plugin_list_args(agent_id: &str) -> Vec<String> {
    let args: &[&str] = if agent_id == "qodercli" {
        &["plugins", "list", "--json"]
    } else {
        &["plugin", "list", "--json"]
    };
    args.iter().map(|value| (*value).to_string()).collect()
}

fn plugin_install_args(agent_id: &str, spec: &str) -> Option<Vec<String>> {
    let mut args: Vec<String> = match agent_id {
        "claude" | "omp" | "agy" => vec!["plugin".into(), "install".into()],
        "codex" => vec!["plugin".into(), "add".into()],
        "qodercli" => vec!["plugins".into(), "install".into()],
        _ => return None,
    };
    args.push(spec.to_string());
    Some(args)
}

fn plugin_remove_args(agent_id: &str, name: &str) -> Option<Vec<String>> {
    let mut args: Vec<String> = match agent_id {
        "claude" | "omp" | "agy" => vec!["plugin".into(), "uninstall".into()],
        "codex" => vec!["plugin".into(), "remove".into()],
        "qodercli" => vec!["plugins".into(), "uninstall".into()],
        _ => return None,
    };
    args.push(name.to_string());
    Some(args)
}

fn plugin_update_args(agent_id: &str, name: &str) -> Option<Vec<String>> {
    let mut args: Vec<String> = match agent_id {
        "claude" => vec!["plugin".into(), "update".into()],
        "omp" => vec!["plugin".into(), "upgrade".into()],
        "qodercli" => vec!["plugins".into(), "update".into()],
        _ => return None,
    };
    args.push(name.to_string());
    Some(args)
}

fn first_truthy_string(candidates: &[Option<&Value>]) -> String {
    for candidate in candidates.iter().flatten() {
        if js_truthy(candidate) {
            return loose_string(Some(candidate));
        }
    }
    String::new()
}

fn string_field(object: &Map<String, Value>, key: &str) -> Value {
    object
        .get(key)
        .and_then(Value::as_str)
        .map_or(Value::Null, |value| json!(value))
}

fn plugin_parse(agent_id: &str, data: &Value) -> Vec<Value> {
    let empty = Map::new();
    let object = data.as_object().unwrap_or(&empty);
    let list = match agent_id {
        "codex" => object
            .get("installed")
            .and_then(Value::as_array)
            .or_else(|| data.as_array())
            .cloned()
            .unwrap_or_default(),
        "omp" => {
            let mut entries: Vec<Value> = object
                .get("npm")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .map(|item| {
                            let empty = Map::new();
                            let item = item.as_object().unwrap_or(&empty);
                            let raw_name = item.get("name");
                            let name_text = if raw_name.is_some_and(js_truthy) {
                                loose_string(raw_name)
                            } else {
                                String::new()
                            };
                            json!({
                                "id": name_text,
                                "name": name_text,
                                "version": string_field(item, "version"),
                                "enabled": item.get("enabled") != Some(&Value::Bool(false)),
                                "path": string_field(item, "path"),
                                "updatedAt": Value::Null,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            if let Some(marketplaces) = object.get("marketplace").and_then(Value::as_array) {
                for market in marketplaces {
                    let market_obj = market.as_object().unwrap_or(&empty);
                    let first = market_obj
                        .get("entries")
                        .and_then(Value::as_array)
                        .and_then(|entries| entries.first())
                        .and_then(Value::as_object)
                        .unwrap_or(&empty);
                    let raw_id = market_obj.get("id");
                    let id = if raw_id.is_some_and(js_truthy) {
                        loose_string(raw_id)
                    } else {
                        String::new()
                    };
                    if id.is_empty() {
                        continue;
                    }
                    entries.push(json!({
                        "id": id,
                        "name": id,
                        "version": string_field(first, "version"),
                        "enabled": true,
                        "path": string_field(first, "installPath"),
                        "updatedAt": string_field(first, "lastUpdated"),
                    }));
                }
            }
            return entries;
        }
        _ => object
            .get("plugins")
            .and_then(Value::as_array)
            .or_else(|| data.as_array())
            .cloned()
            .unwrap_or_default(),
    };

    list.iter()
        .map(|item| {
            let item = item.as_object().unwrap_or(&empty);
            match agent_id {
                "codex" => {
                    let source_path = item
                        .get("source")
                        .and_then(Value::as_object)
                        .and_then(|source| source.get("path"))
                        .and_then(Value::as_str)
                        .map_or(Value::Null, |value| json!(value));
                    json!({
                        "id": first_truthy_string(&[item.get("pluginId"), item.get("id"), item.get("name")]),
                        "name": first_truthy_string(&[item.get("name"), item.get("pluginId")]),
                        "version": string_field(item, "version"),
                        "enabled": item.get("enabled") != Some(&Value::Bool(false)),
                        "path": source_path,
                        "updatedAt": Value::Null,
                    })
                }
                "qodercli" => json!({
                    "id": first_truthy_string(&[item.get("id"), item.get("name")]),
                    "name": first_truthy_string(&[item.get("name"), item.get("id")]),
                    "version": string_field(item, "version"),
                    "enabled": item.get("enabled") != Some(&Value::Bool(false)),
                    "path": string_field(item, "installPath"),
                    "updatedAt": string_field(item, "installedAt"),
                }),
                "agy" => {
                    let path = if item.get("path").is_some_and(Value::is_string) {
                        string_field(item, "path")
                    } else {
                        string_field(item, "installPath")
                    };
                    json!({
                        "id": first_truthy_string(&[item.get("id"), item.get("name")]),
                        "name": first_truthy_string(&[item.get("name"), item.get("id")]),
                        "version": string_field(item, "version"),
                        "enabled": item.get("enabled") != Some(&Value::Bool(false)),
                        "path": path,
                        "updatedAt": Value::Null,
                    })
                }
                _ => json!({
                    "id": first_truthy_string(&[item.get("id"), item.get("name")]),
                    "name": first_truthy_string(&[item.get("name"), item.get("id")]),
                    "version": string_field(item, "version"),
                    "enabled": item.get("enabled") != Some(&Value::Bool(false)),
                    "path": string_field(item, "installPath"),
                    "updatedAt": string_field(item, "lastUpdated"),
                }),
            }
        })
        .collect()
}

async fn list_plugins(agent_id: &str, executable: Option<&str>, runner: &AgentRunner<'_>) -> Value {
    if !plugin_supported(agent_id) {
        return json!({
            "supported": false,
            "items": [],
            "reason": "尚未适配该 Agent 的插件管理",
        });
    }
    let can_install = plugin_install_args(agent_id, "x").is_some();
    let can_update = plugin_update_args(agent_id, "x").is_some();
    let can_uninstall = plugin_remove_args(agent_id, "x").is_some();
    let Some(executable) = executable.filter(|value| !value.is_empty()) else {
        return json!({
            "supported": false,
            "items": [],
            "reason": "Agent 未安装",
        });
    };
    match run_checked(
        Path::new(executable),
        &plugin_list_args(agent_id),
        20000,
        "读取插件列表",
        runner,
    )
    .await
    {
        Ok((stdout, _)) => match parse_json_text(&stdout) {
            Ok(data) => json!({
                "supported": true,
                "items": plugin_parse(agent_id, &data),
                "canInstall": can_install,
                "canUpdate": can_update,
                "canUninstall": can_uninstall,
            }),
            Err(error) => json!({
                "supported": true,
                "items": [],
                "error": error,
                "canInstall": can_install,
                "canUpdate": can_update,
                "canUninstall": can_uninstall,
            }),
        },
        Err(error) => json!({
            "supported": true,
            "items": [],
            "error": error.body.error,
            "canInstall": can_install,
            "canUpdate": can_update,
            "canUninstall": can_uninstall,
        }),
    }
}

fn sanitize_plugin_spec(value: Option<&Value>, label: &str) -> ApiResult<String> {
    let text = loose_string(value).trim().to_string();
    if text.is_empty()
        || text.encode_utf16().count() > 400
        || text.starts_with('-')
        || text
            .chars()
            .any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
    {
        return Err(ApiError::new(
            400,
            "INVALID_PLUGIN_SPEC",
            format!("{label}不合法"),
        ));
    }
    Ok(text)
}

fn clean_output_string(text: &str) -> String {
    let cleaned = clean_output_from(text, "");
    let chars: Vec<char> = cleaned.chars().collect();
    if chars.len() > MAX_OUTPUT_CHARS {
        chars[chars.len() - MAX_OUTPUT_CHARS..].iter().collect()
    } else {
        cleaned
    }
}

// --- Service operations ---

fn adapter_executable(adapter: &Value, env: &HashMap<String, String>) -> Option<PathBuf> {
    if let Some(path) = adapter
        .get("path")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return Some(PathBuf::from(path));
    }
    crate::state::resolve_adapter_executable(adapter, env)
}

async fn get_agent_resources(
    state: &AppState,
    agent_id: &str,
    env: &HashMap<String, String>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Value> {
    let id = agent_id.trim();
    let adapters = state.adapters_value();
    let adapter = adapters
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
        .filter(|_| id != "shell");
    let Some(adapter) = adapter else {
        return Err(ApiError::new(
            404,
            "UNKNOWN_AGENT",
            format!("未知的 Agent：{id}"),
        ));
    };
    let installed_path = adapter
        .get("path")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let installed =
        adapter.get("installed").and_then(Value::as_bool) == Some(true) && installed_path.is_some();
    let executable = adapter_executable(&adapter, env)
        .map(|path| display(&path))
        .filter(|value| !value.is_empty());
    let skills = list_skills(id, env, &state.config.home);
    let mcp = if mcp_provider_for(id).is_none() {
        json!({
            "supported": false,
            "items": [],
            "reason": "尚未适配该 Agent 的 MCP 管理",
        })
    } else if id == "codex" && !installed {
        json!({
            "supported": false,
            "items": [],
            "reason": "Agent 未安装",
        })
    } else {
        match list_mcp(
            id,
            mcp_provider_for(id).expect("provider"),
            env,
            executable.as_deref(),
            runner,
        )
        .await
        {
            Ok((items, file)) => {
                let mut payload = Map::new();
                payload.insert("supported".into(), json!(true));
                payload.insert("items".into(), json!(items));
                if let Some(file) = file {
                    payload.insert("file".into(), json!(display(&file)));
                }
                Value::Object(payload)
            }
            Err(error) => json!({
                "supported": true,
                "items": [],
                "error": error.body.error,
            }),
        }
    };
    let plugins = list_plugins(id, executable.as_deref(), runner).await;
    Ok(json!({
        "agentId": id,
        "name": adapter.get("name").cloned().unwrap_or(json!(id)),
        "installed": installed,
        "path": if installed { json!(installed_path) } else { Value::Null },
        "skills": skills,
        "mcp": mcp,
        "plugins": plugins,
    }))
}

#[derive(Debug)]
struct ResourceGuard {
    key: String,
}

impl Drop for ResourceGuard {
    fn drop(&mut self) {
        ACTIVE_RESOURCES
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(&self.key);
    }
}

fn acquire_resource_lock(key: &str) -> ApiResult<ResourceGuard> {
    let mut active = ACTIVE_RESOURCES
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if !active.insert(key.to_string()) {
        return Err(ApiError::new(
            409,
            "OPERATION_IN_PROGRESS",
            "该 Agent 或资源正在执行其他操作，请稍后再试",
        ));
    }
    Ok(ResourceGuard {
        key: key.to_string(),
    })
}

async fn run_resource_action(
    state: &AppState,
    body: &Value,
    env: &HashMap<String, String>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Value> {
    let agent_id = body
        .get("agentId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let kind = body
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let action = body
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let adapters = state.adapters_value();
    let adapter = adapters
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some(agent_id.as_str()))
        .cloned()
        .filter(|_| agent_id != "shell");
    let Some(adapter) = adapter else {
        return Err(ApiError::new(
            404,
            "UNKNOWN_AGENT",
            format!("未知的 Agent：{agent_id}"),
        ));
    };
    if !matches!(kind.as_str(), "skills" | "mcp" | "plugins") {
        return Err(ApiError::new(400, "INVALID_KIND", "不支持的资源类型"));
    }
    if !matches!(
        action.as_str(),
        "install" | "update" | "uninstall" | "save" | "remove"
    ) {
        return Err(ApiError::new(400, "INVALID_ACTION", "不支持的操作"));
    }
    let _guard = acquire_resource_lock(&format!("resource:{agent_id}:{kind}"))?;
    match kind.as_str() {
        "skills" => {
            if matches!(action.as_str(), "uninstall" | "remove") {
                let name = loose_string(body.get("name"));
                let result = uninstall_skill(&agent_id, &name, env, &state.config.home)?;
                let mut merged = Map::new();
                merged.insert("ok".into(), json!(true));
                if let Value::Object(map) = result {
                    for (key, value) in map {
                        merged.insert(key, value);
                    }
                }
                return Ok(Value::Object(merged));
            }
            if matches!(action.as_str(), "install" | "update") {
                let name = body.get("name").and_then(Value::as_str).map(str::to_string);
                let source = body
                    .get("source")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let result = install_or_update_skill(
                    &agent_id,
                    &action,
                    name.as_deref(),
                    source.as_deref(),
                    env,
                    &state.config.home,
                    runner,
                )
                .await?;
                let mut merged = Map::new();
                merged.insert("ok".into(), json!(true));
                if let Value::Object(map) = result {
                    for (key, value) in map {
                        merged.insert(key, value);
                    }
                }
                return Ok(Value::Object(merged));
            }
            Err(ApiError::new(
                400,
                "INVALID_ACTION",
                "Skills 仅支持 install / update / uninstall",
            ))
        }
        "mcp" => {
            let Some(provider) = mcp_provider_for(&agent_id) else {
                return Err(ApiError::new(
                    400,
                    "MCP_UNSUPPORTED",
                    "该 Agent 暂不支持 MCP 管理",
                ));
            };
            let raw_name = loose_string(body.get("name"));
            let name = validate_mcp_name(&raw_name)?;
            let executable = adapter_executable(&adapter, env)
                .map(|path| display(&path))
                .filter(|value| !value.is_empty());
            if matches!(action.as_str(), "uninstall" | "remove") {
                let output = remove_mcp(
                    &agent_id,
                    provider,
                    &name,
                    env,
                    executable.as_deref(),
                    runner,
                )
                .await?;
                return Ok(json!({
                    "ok": true,
                    "name": name,
                    "output": output.map_or(String::new(), |text| clean_output_string(&text)),
                }));
            }
            if matches!(action.as_str(), "install" | "update" | "save") {
                let output = save_mcp(
                    &agent_id,
                    provider,
                    &name,
                    body,
                    env,
                    executable.as_deref(),
                    runner,
                )
                .await?;
                return Ok(json!({
                    "ok": true,
                    "name": name,
                    "output": output.map_or(String::new(), |text| clean_output_string(&text)),
                }));
            }
            Err(ApiError::new(
                400,
                "INVALID_ACTION",
                "MCP 仅支持 save / remove",
            ))
        }
        _ => {
            if !plugin_supported(&agent_id) {
                return Err(ApiError::new(
                    400,
                    "PLUGINS_UNSUPPORTED",
                    "该 Agent 暂不支持插件管理",
                ));
            }
            let executable = adapter_executable(&adapter, env)
                .map(|path| display(&path))
                .filter(|value| !value.is_empty());
            let Some(executable) = executable else {
                return Err(ApiError::new(
                    400,
                    "NOT_INSTALLED",
                    "Agent 未安装，无法管理插件",
                ));
            };
            let exe_path = Path::new(&executable);
            if matches!(action.as_str(), "install" | "update") {
                if action == "install" {
                    let raw_spec = body
                        .get("spec")
                        .filter(|value| js_truthy(value))
                        .or_else(|| body.get("name"));
                    let spec = sanitize_plugin_spec(raw_spec, "插件标识")?;
                    let Some(args) = plugin_install_args(&agent_id, &spec) else {
                        return Err(ApiError::new(
                            400,
                            "ACTION_UNSUPPORTED",
                            "该 Agent 不支持安装插件",
                        ));
                    };
                    let (stdout, stderr) = run_checked(
                        exe_path,
                        &args,
                        DEFAULT_ACTION_TIMEOUT_MS,
                        "安装插件",
                        runner,
                    )
                    .await?;
                    return Ok(json!({
                        "ok": true,
                        "action": "install",
                        "spec": spec,
                        "output": clean_output_from(&stdout, &stderr),
                    }));
                }
                let name = sanitize_plugin_spec(body.get("name"), "插件名称")?;
                let Some(args) = plugin_update_args(&agent_id, &name) else {
                    return Err(ApiError::new(
                        400,
                        "ACTION_UNSUPPORTED",
                        "该 Agent 不支持更新插件",
                    ));
                };
                let (stdout, stderr) = run_checked(
                    exe_path,
                    &args,
                    DEFAULT_ACTION_TIMEOUT_MS,
                    "更新插件",
                    runner,
                )
                .await?;
                return Ok(json!({
                    "ok": true,
                    "action": "update",
                    "name": name,
                    "output": clean_output_from(&stdout, &stderr),
                }));
            }
            if matches!(action.as_str(), "uninstall" | "remove") {
                let name = sanitize_plugin_spec(body.get("name"), "插件名称")?;
                let Some(args) = plugin_remove_args(&agent_id, &name) else {
                    return Err(ApiError::new(
                        400,
                        "ACTION_UNSUPPORTED",
                        "该 Agent 不支持卸载插件",
                    ));
                };
                let (stdout, stderr) = run_checked(
                    exe_path,
                    &args,
                    DEFAULT_ACTION_TIMEOUT_MS,
                    "卸载插件",
                    runner,
                )
                .await?;
                return Ok(json!({
                    "ok": true,
                    "action": "uninstall",
                    "name": name,
                    "output": clean_output_from(&stdout, &stderr),
                }));
            }
            Err(ApiError::new(
                400,
                "INVALID_ACTION",
                "插件仅支持 install / update / uninstall",
            ))
        }
    }
}

// --- Routes ---

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    match path {
        "/api/agents/resources" => {
            if *method != Method::GET {
                return Some(Err(ApiError::new(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "不支持的请求方法",
                )));
            }
            let env: HashMap<String, String> = std::env::vars().collect();
            let runner = AgentRunner::Default;
            Some(
                get_agent_resources(
                    state,
                    query.get("agentId").map(String::as_str).unwrap_or(""),
                    &env,
                    &runner,
                )
                .await
                .map(ok),
            )
        }
        "/api/agents/resources/action" => {
            if *method != Method::POST {
                return Some(Err(ApiError::new(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "不支持的请求方法",
                )));
            }
            let env: HashMap<String, String> = std::env::vars().collect();
            let runner = AgentRunner::Default;
            Some(
                run_resource_action(state, body, &env, &runner)
                    .await
                    .map(ok),
            )
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::RunOutcome;
    use crate::config::ServerConfig;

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

    fn set_old_mtime(path: &Path) {
        #[cfg(windows)]
        {
            let escaped = path.to_string_lossy().replace('\'', "''");
            let script = format!(
                "(Get-Item -LiteralPath '{escaped}').LastWriteTime = (Get-Date).AddHours(-2)"
            );
            let status = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .status()
                .unwrap();
            assert!(status.success());
        }
        #[cfg(not(windows))]
        {
            let old = std::time::SystemTime::now() - Duration::from_secs(2 * 60 * 60);
            let handle = fs::File::open(path).unwrap();
            handle.set_modified(old).unwrap();
        }
    }

    fn artifact(dir: &Path, name: &str, text: &str, stale: bool) -> PathBuf {
        let full = dir.join(name);
        write_file(&full.join("SKILL.md"), text);
        if stale {
            set_old_mtime(&full);
        }
        full
    }

    fn skills_fixture() -> (tempfile::TempDir, PathBuf, HashMap<String, String>) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let dir = root.join(".claude").join("skills");
        fs::create_dir_all(&dir).unwrap();
        let env = env_with(&[
            ("USERPROFILE", root.to_str().unwrap()),
            ("HOME", root.to_str().unwrap()),
            ("PATH", ""),
        ]);
        (temp, dir, env)
    }

    fn app_state(temp: &tempfile::TempDir) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let config = ServerConfig {
            cwd: project,
            home: temp.path().join("home"),
            ..ServerConfig::default()
        };
        fs::create_dir_all(&config.home).unwrap();
        AppState::new(config).unwrap()
    }

    #[test]
    fn skills_listing_recovers_single_backup_and_keeps_ambiguous_or_live_artifacts() {
        let (_temp, dir, env) = skills_fixture();
        let home = Path::new(env.get("HOME").unwrap());
        artifact(
            &dir,
            ".agentsplit-old-example-1234abcd",
            "original skill",
            false,
        );
        let temp_artifact = artifact(
            &dir,
            ".agentsplit-tmp-example-5678abcd",
            "incomplete update",
            true,
        );
        let listed = list_skills("claude", &env, home);
        let names: Vec<&str> = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["example"]);
        assert_eq!(
            fs::read_to_string(dir.join("example").join("SKILL.md")).unwrap(),
            "original skill"
        );
        assert!(!temp_artifact.exists());

        let (_temp2, dir2, env2) = skills_fixture();
        let first = artifact(&dir2, ".agentsplit-old-example-1234abcd", "first", true);
        let second = artifact(&dir2, ".agentsplit-old-example-5678abcd", "second", true);
        let live = artifact(&dir2, ".agentsplit-old-live-1234abcd", "live", true);
        fs::write(
            format!("{}.lock", live.to_string_lossy()),
            std::process::id().to_string(),
        )
        .unwrap();
        let listed = list_skills("claude", &env2, Path::new(env2.get("HOME").unwrap()));
        assert_eq!(listed["items"], json!([]));
        for backup in [&first, &second, &live] {
            assert!(backup.exists());
        }
        assert!(!dir2.join("example").exists());
        assert!(!dir2.join("live").exists());
    }

    #[test]
    fn skill_cleanup_keeps_backups_until_replacement_is_complete() {
        let (_temp, dir, env) = skills_fixture();
        let home = Path::new(env.get("HOME").unwrap());
        let backup = artifact(&dir, ".agentsplit-old-example-1234abcd", "backup", true);
        let destination = dir.join("example");
        fs::create_dir_all(&destination).unwrap();
        let _ = list_skills("claude", &env, home);
        assert!(backup.exists());
        fs::write(destination.join("SKILL.md"), "complete replacement").unwrap();
        let listed = list_skills("claude", &env, home);
        assert!(!backup.exists());
        assert_eq!(
            fs::read_to_string(destination.join("SKILL.md")).unwrap(),
            "complete replacement"
        );
        assert_eq!(listed["items"][0]["name"], "example");
        assert_eq!(listed["items"][0]["hasManifest"], true);
    }

    #[tokio::test]
    async fn skill_install_update_uninstall_actions_and_source_registry() {
        let (_temp, dir, env) = skills_fixture();
        let home = Path::new(env.get("HOME").unwrap());
        let runner = AgentRunner::Default;
        let source = home.join("source-skill");
        write_file(&source.join("SKILL.md"), "updated skill");
        artifact(&dir, ".agentsplit-old-example-1234abcd", "old", true);
        let updated = install_or_update_skill(
            "claude",
            "update",
            Some("example"),
            Some(source.to_str().unwrap()),
            &env,
            home,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(updated["name"], "example");
        assert_eq!(updated["action"], "update");
        assert_eq!(
            fs::read_to_string(dir.join("example").join("SKILL.md")).unwrap(),
            "updated skill"
        );
        assert_eq!(
            source_for(home, "claude", "skills", "example"),
            source.to_str().unwrap()
        );

        let new_source = home.join("new-skill");
        write_file(
            &new_source.join("SKILL.md"),
            "---\nname: \"custom-name\"\ndescription: 'Demo skill'\n---\n# Body\n",
        );
        let installed = install_or_update_skill(
            "claude",
            "install",
            None,
            Some(new_source.to_str().unwrap()),
            &env,
            home,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(installed["name"], "custom-name");
        let listed = list_skills("claude", &env, home);
        let custom = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == "custom-name")
            .unwrap();
        assert_eq!(custom["description"], "Demo skill");
        assert_eq!(custom["hasManifest"], true);
        assert_eq!(custom["source"], new_source.to_str().unwrap());

        let duplicate = install_or_update_skill(
            "claude",
            "install",
            Some("custom-name"),
            Some(new_source.to_str().unwrap()),
            &env,
            home,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(duplicate.status.as_u16(), 409);
        assert_eq!(duplicate.body.code.as_deref(), Some("RESOURCE_EXISTS"));
        let missing_update = install_or_update_skill(
            "claude",
            "update",
            Some("missing-skill"),
            Some(new_source.to_str().unwrap()),
            &env,
            home,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_update.status.as_u16(), 404);
        assert_eq!(
            missing_update.body.code.as_deref(),
            Some("RESOURCE_NOT_FOUND")
        );
        let invalid_source = install_or_update_skill(
            "claude",
            "install",
            Some("bad"),
            Some("   "),
            &env,
            home,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(invalid_source.body.code.as_deref(), Some("INVALID_SOURCE"));

        let removed = uninstall_skill("claude", "custom-name", &env, home).unwrap();
        assert_eq!(removed["name"], "custom-name");
        assert!(!dir.join("custom-name").exists());
        assert_eq!(source_for(home, "claude", "skills", "custom-name"), "");
        let missing_remove = uninstall_skill("claude", "custom-name", &env, home).unwrap_err();
        assert_eq!(
            missing_remove.body.code.as_deref(),
            Some("RESOURCE_NOT_FOUND")
        );

        write_file(&sources_file(home), "{not json");
        let saved = install_or_update_skill(
            "claude",
            "install",
            Some("warn-skill"),
            Some(new_source.to_str().unwrap()),
            &env,
            home,
            &runner,
        )
        .await
        .unwrap();
        assert!(
            saved["sourceWarning"]
                .as_str()
                .unwrap()
                .contains("来源元数据未保存")
        );
    }

    #[test]
    fn plugin_parsers_cover_all_supported_agents() {
        let claude = plugin_parse(
            "claude",
            &json!([{"id": "p1", "name": "Plugin One", "version": "1.0.0", "enabled": false, "installPath": "/a", "lastUpdated": "2026-01-01"}]),
        );
        assert_eq!(claude[0]["id"], "p1");
        assert_eq!(claude[0]["enabled"], false);
        assert_eq!(claude[0]["path"], "/a");
        assert_eq!(claude[0]["updatedAt"], "2026-01-01");

        let codex = plugin_parse(
            "codex",
            &json!({"installed": [{"pluginId": "cp", "name": "Codex Plugin", "source": {"path": "/src"}}]}),
        );
        assert_eq!(codex[0]["id"], "cp");
        assert_eq!(codex[0]["path"], "/src");
        assert_eq!(codex[0]["updatedAt"], Value::Null);

        let qoder = plugin_parse(
            "qodercli",
            &json!({"plugins": [{"name": "Q", "installedAt": "t"}]}),
        );
        assert_eq!(qoder[0]["id"], "Q");
        assert_eq!(qoder[0]["updatedAt"], "t");

        let omp = plugin_parse(
            "omp",
            &json!({
                "npm": [{"name": "npm-plugin", "version": "2.0.0", "path": "/np"}],
                "marketplace": [{"id": "market", "entries": [{"version": "3.0.0", "installPath": "/mp", "lastUpdated": "u"}]}]
            }),
        );
        assert_eq!(omp.len(), 2);
        assert_eq!(omp[0]["name"], "npm-plugin");
        assert_eq!(omp[1]["id"], "market");
        assert_eq!(omp[1]["version"], "3.0.0");
        assert_eq!(omp[1]["path"], "/mp");

        let agy = plugin_parse("agy", &json!([{"id": "A", "path": "/p"}]));
        assert_eq!(agy[0]["path"], "/p");
    }

    #[test]
    fn mcp_validation_handles_args_maps_and_transports() {
        assert_eq!(
            parse_args_input(Some(&json!(["a", 1, null]))).unwrap(),
            vec!["a".to_string(), "1".to_string(), String::new()]
        );
        assert_eq!(
            parse_args_input(Some(&json!("--flag\nvalue"))).unwrap(),
            vec!["--flag".to_string(), "value".to_string()]
        );
        assert_eq!(
            parse_args_input(Some(&json!("[\"--x\",\"y\"]"))).unwrap(),
            vec!["--x".to_string(), "y".to_string()]
        );
        assert_eq!(
            parse_args_input(Some(&json!("not-json"))).unwrap(),
            vec!["not-json".to_string()]
        );
        assert_eq!(
            parse_args_input(Some(&json!("[1,2")))
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_ARGS")
        );
        assert_eq!(
            parse_args_input(Some(&json!(42)))
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_ARGS")
        );

        let map = parse_string_map_input(Some(&json!({"A": "1", "B": 2})), true, "环境变量")
            .unwrap()
            .unwrap();
        assert_eq!(map["A"], "1");
        assert_eq!(map["B"], "2");
        let text_map = parse_string_map_input(Some(&json!("K1=v1\nK2=v2")), true, "环境变量")
            .unwrap()
            .unwrap();
        assert_eq!(text_map["K1"], "v1");
        assert_eq!(text_map["K2"], "v2");
        assert!(
            parse_string_map_input(None, true, "环境变量")
                .unwrap()
                .is_none()
        );
        assert!(
            parse_string_map_input(Some(&json!(null)), true, "环境变量")
                .unwrap()
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            parse_string_map_input(Some(&json!({"bad key": "v"})), true, "环境变量")
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_MAP")
        );
        assert_eq!(
            parse_string_map_input(Some(&json!("novalue")), true, "环境变量")
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_MAP")
        );

        let stdio = validate_mcp_input(
            "srv",
            &json!({"transport": "stdio", "command": "node", "args": ["a.js"]}),
            None,
        )
        .unwrap();
        assert_eq!(stdio.name, "srv");
        let bad_transport =
            validate_mcp_input("srv", &json!({"transport": "ws", "command": "node"}), None)
                .unwrap_err();
        assert_eq!(
            bad_transport.body.code.as_deref(),
            Some("INVALID_TRANSPORT")
        );
        let bad_command = validate_mcp_input("srv", &json!({"command": "  "}), None).unwrap_err();
        assert_eq!(bad_command.body.code.as_deref(), Some("INVALID_MCP"));
        let bad_url = validate_mcp_input(
            "srv",
            &json!({"transport": "http", "url": "ftp://example.com"}),
            None,
        )
        .unwrap_err();
        assert_eq!(bad_url.body.code.as_deref(), Some("INVALID_MCP"));
        let missing_payload = validate_mcp_input("srv", &json!("nope"), None).unwrap_err();
        assert_eq!(missing_payload.body.code.as_deref(), Some("INVALID_MCP"));
    }

    #[tokio::test]
    async fn opencode_mcp_reads_both_layouts_and_writes_servers() {
        let temp = tempfile::tempdir().unwrap();
        let xdg = temp.path().join("xdg");
        let file = xdg.join("opencode").join("opencode.json");
        write_file(
            &file,
            &json!({
                "model": "x/y",
                "mcp": {
                    "timeout": {"catalog": 5000},
                    "servers": {
                        "playwright": {"type": "local", "command": ["bunx", "@playwright/mcp"]},
                        "paused": {"type": "remote", "url": "https://example.com/mcp", "disabled": true}
                    },
                    "legacy": {"type": "local", "command": ["node", "legacy.js"], "enabled": false}
                }
            })
            .to_string(),
        );
        let env = env_with(&[
            ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
            ("HOME", temp.path().to_str().unwrap()),
            ("USERPROFILE", temp.path().to_str().unwrap()),
        ]);
        let runner = AgentRunner::Default;
        let (items, listed_file) = list_mcp("opencode", McpProvider::OpenCode, &env, None, &runner)
            .await
            .unwrap();
        assert_eq!(listed_file, Some(file.clone()));
        let by_name: HashMap<String, Value> = items
            .iter()
            .map(|item| (item["name"].as_str().unwrap().to_string(), item.clone()))
            .collect();
        assert_eq!(by_name.len(), 3);
        assert_eq!(by_name["playwright"]["command"], "bunx");
        assert_eq!(by_name["playwright"]["enabled"], true);
        assert_eq!(by_name["paused"]["transport"], "http");
        assert_eq!(by_name["paused"]["enabled"], false);
        assert_eq!(by_name["legacy"]["enabled"], false);

        let saved = save_mcp(
            "opencode",
            McpProvider::OpenCode,
            "fresh",
            &json!({"transport": "stdio", "command": "node", "args": ["server.js"], "env": {"TOKEN": "t"}}),
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        assert!(saved.is_none());
        let mut doc: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(doc["model"], "x/y");
        assert_eq!(doc["mcp"]["timeout"], json!({"catalog": 5000}));
        assert_eq!(
            doc["mcp"]["servers"]["fresh"],
            json!({"type": "local", "command": ["node", "server.js"], "environment": {"TOKEN": "t"}})
        );
        assert!(doc["mcp"]["servers"]["fresh"].get("enabled").is_none());

        save_mcp(
            "opencode",
            McpProvider::OpenCode,
            "legacy",
            &json!({"transport": "http", "url": "https://example.com/legacy"}),
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        doc = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert!(doc["mcp"].get("legacy").is_none());
        assert_eq!(
            doc["mcp"]["servers"]["legacy"],
            json!({"type": "remote", "url": "https://example.com/legacy"})
        );

        remove_mcp(
            "opencode",
            McpProvider::OpenCode,
            "fresh",
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        doc = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert!(doc["mcp"]["servers"].get("fresh").is_none());
        assert_eq!(doc["mcp"]["servers"]["playwright"]["type"], "local");
        let missing = remove_mcp(
            "opencode",
            McpProvider::OpenCode,
            "fresh",
            &env,
            None,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.status.as_u16(), 404);
        assert_eq!(missing.body.code.as_deref(), Some("MCP_NOT_FOUND"));
    }

    #[tokio::test]
    async fn claude_cursor_and_pi_mcp_files_roundtrip() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let env = env_with(&[
            ("HOME", root.to_str().unwrap()),
            ("USERPROFILE", root.to_str().unwrap()),
            (
                "PI_CODING_AGENT_DIR",
                root.join("pi-agent").to_str().unwrap(),
            ),
        ]);
        let runner = AgentRunner::Default;
        save_mcp(
            "claude",
            McpProvider::Claude,
            "local",
            &json!({"command": "node", "args": ["server.js"], "env": {"TOKEN": "t"}}),
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        save_mcp(
            "claude",
            McpProvider::Claude,
            "remote",
            &json!({"transport": "http", "url": "https://example.com/mcp", "headers": {"X-Key": "v"}}),
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        let doc: Value =
            serde_json::from_str(&fs::read_to_string(root.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(
            doc["mcpServers"]["local"],
            json!({"type": "stdio", "command": "node", "args": ["server.js"], "env": {"TOKEN": "t"}})
        );
        assert_eq!(
            doc["mcpServers"]["remote"],
            json!({"type": "http", "url": "https://example.com/mcp", "headers": {"X-Key": "v"}})
        );
        let (items, _) = list_mcp("claude", McpProvider::Claude, &env, None, &runner)
            .await
            .unwrap();
        assert_eq!(items.len(), 2);
        remove_mcp("claude", McpProvider::Claude, "local", &env, None, &runner)
            .await
            .unwrap();
        let doc: Value =
            serde_json::from_str(&fs::read_to_string(root.join(".claude.json")).unwrap()).unwrap();
        assert!(doc["mcpServers"].get("local").is_none());

        save_mcp(
            "cursor",
            McpProvider::Cursor,
            "cur",
            &json!({"command": "node", "args": ["c.js"]}),
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        let doc: Value = serde_json::from_str(
            &fs::read_to_string(root.join(".cursor").join("mcp.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            doc["mcpServers"]["cur"],
            json!({"command": "node", "args": ["c.js"]})
        );

        write_file(
            &root.join("pi-agent").join("mcp.json"),
            &json!({"disabledServers": ["pi-srv", "other"], "otherKey": true}).to_string(),
        );
        save_mcp(
            "pi",
            McpProvider::OmpPi,
            "pi-srv",
            &json!({"command": "node", "args": []}),
            &env,
            None,
            &runner,
        )
        .await
        .unwrap();
        let doc: Value = serde_json::from_str(
            &fs::read_to_string(root.join("pi-agent").join("mcp.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(doc["disabledServers"], json!(["other"]));
        assert_eq!(doc["otherKey"], true);
        assert_eq!(doc["mcpServers"]["pi-srv"]["command"], "node");
    }

    #[tokio::test]
    async fn codex_mcp_replacement_restores_and_rejects_unsafe_updates() {
        struct FakeCodex {
            entry: std::sync::Mutex<Option<Value>>,
            calls: std::sync::Mutex<Vec<Vec<String>>>,
            fail_restore: bool,
            before_restore: Option<Box<dyn Fn() + Send + Sync>>,
        }
        impl FakeCodex {
            fn new(entry: Option<Value>, fail_restore: bool) -> Self {
                Self {
                    entry: std::sync::Mutex::new(entry),
                    calls: std::sync::Mutex::new(Vec::new()),
                    fail_restore,
                    before_restore: None,
                }
            }
            fn run(&self, _command: &Path, args: &[String], _timeout: u64) -> RunOutcome {
                self.calls.lock().unwrap().push(args.to_vec());
                let action = args.get(1).map(String::as_str).unwrap_or("");
                let ok = |stdout: String| RunOutcome {
                    code: 0,
                    stdout,
                    stderr: String::new(),
                    error: None,
                };
                let fail = |message: &str| RunOutcome {
                    code: -1,
                    stdout: String::new(),
                    stderr: String::new(),
                    error: Some(message.to_string()),
                };
                match action {
                    "list" => ok(serde_json::to_string(
                        &self
                            .entry
                            .lock()
                            .unwrap()
                            .clone()
                            .map_or_else(|| json!([]), |item| json!([item])),
                    )
                    .unwrap()),
                    "remove" => {
                        *self.entry.lock().unwrap() = None;
                        ok("removed".into())
                    }
                    "add" => {
                        if args.iter().any(|arg| arg == "new-server") {
                            if let Some(hook) = &self.before_restore {
                                hook();
                            }
                            return fail("simulated replacement failure");
                        }
                        if self.fail_restore {
                            return fail("simulated restore failure");
                        }
                        let separator = args.iter().position(|arg| arg == "--").unwrap_or(3);
                        let mut env_map = Map::new();
                        let mut index = 3;
                        while index < separator {
                            if args[index] == "--env" && index + 1 < separator {
                                if let Some((key, value)) = args[index + 1].split_once('=') {
                                    env_map.insert(key.to_string(), json!(value));
                                }
                                index += 2;
                            } else {
                                index += 1;
                            }
                        }
                        let command = args.get(separator + 1).cloned().unwrap_or_default();
                        let extra: Vec<Value> = args
                            .iter()
                            .skip(separator + 2)
                            .map(|arg| json!(arg))
                            .collect();
                        *self.entry.lock().unwrap() = Some(json!({
                            "name": args.get(2).cloned().unwrap_or_default(),
                            "enabled": true,
                            "transport": {
                                "type": "stdio",
                                "command": command,
                                "args": extra,
                                "env": env_map,
                            }
                        }));
                        ok("added".into())
                    }
                    _ => fail("unexpected command"),
                }
            }
        }

        let original = json!({
            "name": "existing",
            "enabled": true,
            "transport": {
                "type": "stdio",
                "command": "old-server",
                "args": ["--keep"],
                "env": {"TOKEN": "old-secret"}
            }
        });
        let payload = json!({"transport": "stdio", "command": "new-server", "args": []});
        let isolated_home = tempfile::tempdir().unwrap();
        let env = env_with(&[
            ("HOME", isolated_home.path().to_str().unwrap()),
            ("USERPROFILE", isolated_home.path().to_str().unwrap()),
        ]);

        let fake = FakeCodex::new(Some(original.clone()), false);
        let runner = AgentRunner::Fake(&|command, args, timeout| fake.run(command, args, timeout));
        let error = save_mcp_codex("existing", &payload, &env, Some("/fake/codex"), &runner)
            .await
            .unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("COMMAND_FAILED"));
        assert_eq!(*fake.entry.lock().unwrap(), Some(original.clone()));
        let calls: Vec<String> = fake
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|args| args[1].clone())
            .collect();
        assert_eq!(calls, ["list", "remove", "add", "add"]);
        assert_eq!(
            fake.calls.lock().unwrap()[3],
            vec![
                "mcp",
                "add",
                "existing",
                "--env",
                "TOKEN=old-secret",
                "--",
                "old-server",
                "--keep"
            ]
        );

        let temp = tempfile::tempdir().unwrap();
        let codex_home = temp.path().join("codex-home");
        let original_toml = "model = \"x\"\n\n[mcp_servers.existing]\ncommand = \"old-server\"\nargs = [\"--keep\"]\n";
        write_file(&codex_home.join("config.toml"), original_toml);
        let mut fake2 = FakeCodex::new(Some(original.clone()), true);
        let config_path = codex_home.join("config.toml");
        fake2.before_restore = Some(Box::new(move || {
            fs::write(&config_path, "model = \"x\"\n").unwrap();
        }));
        let mut env2 = HashMap::new();
        env2.insert(
            "CODEX_HOME".into(),
            codex_home.to_string_lossy().to_string(),
        );
        let runner2 =
            AgentRunner::Fake(&|command, args, timeout| fake2.run(command, args, timeout));
        let error = save_mcp_codex("existing", &payload, &env2, Some("/fake/codex"), &runner2)
            .await
            .unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("COMMAND_FAILED"));
        assert_eq!(
            fs::read_to_string(codex_home.join("config.toml")).unwrap(),
            original_toml
        );
        let calls2: Vec<String> = fake2
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|args| args[1].clone())
            .collect();
        assert_eq!(calls2, ["list", "remove", "add"]);

        let fake3 = FakeCodex::new(Some(original.clone()), true);
        let runner3 =
            AgentRunner::Fake(&|command, args, timeout| fake3.run(command, args, timeout));
        let error = save_mcp_codex("existing", &payload, &env, Some("/fake/codex"), &runner3)
            .await
            .unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("MCP_RESTORE_FAILED"));

        let advanced = json!({
            "name": "existing",
            "enabled": true,
            "startup_timeout_sec": 45,
            "transport": {"type": "stdio", "command": "old-server", "args": [], "env": {}}
        });
        let fake4 = FakeCodex::new(Some(advanced.clone()), false);
        let runner4 =
            AgentRunner::Fake(&|command, args, timeout| fake4.run(command, args, timeout));
        let error = save_mcp_codex("existing", &payload, &env, Some("/fake/codex"), &runner4)
            .await
            .unwrap_err();
        assert_eq!(
            error.body.code.as_deref(),
            Some("MCP_ADVANCED_UPDATE_UNSUPPORTED")
        );
        assert_eq!(*fake4.entry.lock().unwrap(), Some(advanced));
        let calls4: Vec<String> = fake4
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|args| args[1].clone())
            .collect();
        assert_eq!(calls4, ["list"]);

        let (items, file) = list_mcp(
            "codex",
            McpProvider::Codex,
            &env,
            Some("/fake/codex"),
            &runner4,
        )
        .await
        .unwrap();
        assert!(file.is_none());
        assert_eq!(items[0]["name"], "existing");
        assert_eq!(items[0]["command"], "old-server");
        assert_eq!(items[0]["args"], json!([]));
        assert_eq!(items[0]["envKeys"], json!([]));
    }

    #[tokio::test]
    async fn resources_get_and_actions_for_plugins_and_skills_via_state() {
        let temp = tempfile::tempdir().unwrap();
        let state = app_state(&temp);
        {
            let mut catalog = state.catalog.write().unwrap();
            for adapter in catalog["adapters"].as_array_mut().unwrap() {
                if adapter["id"] == "omp" {
                    adapter["installed"] = json!(true);
                    adapter["path"] = json!("/fake/omp");
                }
                if adapter["id"] == "claude" {
                    adapter["installed"] = json!(true);
                    adapter["path"] = json!("/fake/claude");
                }
            }
        }
        let env = env_with(&[
            ("HOME", temp.path().to_str().unwrap()),
            ("USERPROFILE", temp.path().to_str().unwrap()),
            ("PATH", ""),
        ]);
        let fake = |command: &Path, args: &[String], _timeout: u64| -> RunOutcome {
            let program = command.to_string_lossy().to_string();
            if program == "/fake/omp" && args.first().map(String::as_str) == Some("plugin") {
                if args.get(1).map(String::as_str) == Some("list") {
                    return RunOutcome {
                        code: 0,
                        stdout: json!({"npm": [{"name": "pkg", "version": "1.0.0"}]}).to_string(),
                        stderr: String::new(),
                        error: None,
                    };
                }
                return RunOutcome {
                    code: 0,
                    stdout: format!(
                        "\u{001b}[32m{}\u{001b}[0m done",
                        args.get(1).map(String::as_str).unwrap_or("")
                    ),
                    stderr: String::new(),
                    error: None,
                };
            }
            RunOutcome {
                code: 1,
                stdout: String::new(),
                stderr: "unexpected".into(),
                error: Some("unexpected command".into()),
            }
        };
        let runner = AgentRunner::Fake(&fake);
        let resources = get_agent_resources(&state, "omp", &env, &runner)
            .await
            .unwrap();
        assert_eq!(resources["agentId"], "omp");
        assert_eq!(resources["installed"], true);
        assert_eq!(resources["path"], "/fake/omp");
        assert_eq!(resources["skills"]["supported"], true);
        assert_eq!(resources["mcp"]["supported"], true);
        assert_eq!(resources["mcp"]["items"], json!([]));
        assert!(
            resources["mcp"]["file"]
                .as_str()
                .unwrap()
                .ends_with("mcp.json")
        );
        let gemini = get_agent_resources(&state, "gemini", &env, &runner)
            .await
            .unwrap();
        assert_eq!(gemini["mcp"]["supported"], false);
        assert_eq!(gemini["mcp"]["reason"], "尚未适配该 Agent 的 MCP 管理");
        assert_eq!(gemini["skills"]["supported"], false);
        assert_eq!(gemini["plugins"]["supported"], false);
        assert_eq!(resources["plugins"]["supported"], true);
        assert_eq!(resources["plugins"]["items"][0]["name"], "pkg");
        assert_eq!(resources["plugins"]["canUpdate"], true);
        assert_eq!(resources["plugins"]["canInstall"], true);

        let unknown = get_agent_resources(&state, "shell", &env, &runner)
            .await
            .unwrap_err();
        assert_eq!(unknown.status.as_u16(), 404);
        assert_eq!(unknown.body.code.as_deref(), Some("UNKNOWN_AGENT"));

        let installed_plugin = run_resource_action(
            &state,
            &json!({"agentId": "omp", "kind": "plugins", "action": "install", "spec": "npm:tool"}),
            &env,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(installed_plugin["action"], "install");
        assert_eq!(installed_plugin["spec"], "npm:tool");
        assert_eq!(installed_plugin["output"], "install done");
        let updated_plugin = run_resource_action(
            &state,
            &json!({"agentId": "omp", "kind": "plugins", "action": "update", "name": "tool"}),
            &env,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(updated_plugin["output"], "upgrade done");
        let removed_plugin = run_resource_action(
            &state,
            &json!({"agentId": "omp", "kind": "plugins", "action": "remove", "name": "tool"}),
            &env,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(removed_plugin["action"], "uninstall");
        assert_eq!(removed_plugin["output"], "uninstall done");
        let bad_spec = run_resource_action(
            &state,
            &json!({"agentId": "omp", "kind": "plugins", "action": "install", "spec": "-bad"}),
            &env,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_spec.body.code.as_deref(), Some("INVALID_PLUGIN_SPEC"));

        let source = temp.path().join("skill-src");
        write_file(&source.join("SKILL.md"), "skills body");
        let installed_skill = run_resource_action(
            &state,
            &json!({"agentId": "claude", "kind": "skills", "action": "install", "name": "demo", "source": source.to_string_lossy()}),
            &env,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(installed_skill["ok"], true);
        assert_eq!(installed_skill["name"], "demo");
        assert_eq!(
            fs::read_to_string(temp.path().join(".claude/skills/demo/SKILL.md")).unwrap(),
            "skills body"
        );
        let removed_skill = run_resource_action(
            &state,
            &json!({"agentId": "claude", "kind": "skills", "action": "uninstall", "name": "demo"}),
            &env,
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(removed_skill["ok"], true);
        assert_eq!(removed_skill["name"], "demo");
        let invalid_kind = run_resource_action(
            &state,
            &json!({"agentId": "claude", "kind": "unknown", "action": "install"}),
            &env,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(invalid_kind.body.code.as_deref(), Some("INVALID_KIND"));
        let invalid_action = run_resource_action(
            &state,
            &json!({"agentId": "claude", "kind": "skills", "action": "save"}),
            &env,
            &runner,
        )
        .await
        .unwrap_err();
        assert_eq!(invalid_action.body.code.as_deref(), Some("INVALID_ACTION"));
        let lock = acquire_resource_lock("resource:claude:mcp").unwrap();
        let conflict = acquire_resource_lock("resource:claude:mcp").unwrap_err();
        assert_eq!(conflict.status.as_u16(), 409);
        assert_eq!(conflict.body.code.as_deref(), Some("OPERATION_IN_PROGRESS"));
        drop(lock);
        assert!(acquire_resource_lock("resource:claude:mcp").is_ok());
    }
}
