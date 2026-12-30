//! Agent version status, update checks and the managed catalog endpoint.
//!
//! Legacy reference: `src/agent-versions.js` and `listManagedAgents` in
//! `src/agent-management.js`.
use crate::routes::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use futures_util::future::join_all;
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

const VERSION_TIMEOUT_MS: u64 = 4000;
const SELF_CHECK_TIMEOUT_MS: u64 = 15000;
const UPDATE_TIMEOUT_MS: u64 = 8000;
const VERSION_TTL_MS: i64 = 10 * 60 * 1000;
const UPDATE_TTL_MS: i64 = 12 * 60 * 60 * 1000;
const MAX_VERSION_LENGTH: usize = 80;
const MAX_ERROR_LENGTH: usize = 240;
const VERSION_PROBE_CONCURRENCY: usize = 4;
const UPDATE_CHECK_CONCURRENCY: usize = 3;
const ACTION_TIMEOUT_MS: u64 = 180000;
const MAX_OUTPUT_CHARS: usize = 4000;
const SKILL_AGENTS: &[&str] = &["claude", "omp", "pi", "opencode"];
const MCP_AGENTS: &[&str] = &["claude", "omp", "pi", "opencode", "cursor", "codex"];
const PLUGIN_AGENTS: &[&str] = &["claude", "codex", "qodercli", "omp", "agy"];
static NPM_PACKAGE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$").expect("npm package pattern")
});
static SELF_CHECK_ARG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^-{0,2}[A-Za-z0-9][A-Za-z0-9._:=/\-]*$").expect("self check arg pattern")
});
static VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"\bv?({})\b",
        r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?"
    ))
    .expect("version pattern")
});
static SELF_VERSION_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let semver = r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?";
    [
        format!(r"(?i)new version(?:\s+available)?\s*[:=]\s*v?({semver})"),
        format!(r"(?i)update available[^\n]*?(?:->|→)\s*v?({semver})"),
        format!(r"(?i)latest(?:\s+version)?\s*[:=]\s*v?({semver})"),
    ]
    .into_iter()
    .map(|pattern| Regex::new(&pattern).expect("self version pattern"))
    .collect()
});
static UP_TO_DATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:up to date|already (?:on )?(?:the )?latest|no updates? available|已是最新)")
        .expect("up to date pattern")
});
static CACHE: LazyLock<Mutex<HashMap<String, CacheState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ACTIVE_ACTIONS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
static ANSI_OSC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)\x1b\][^\x07]*(?:\x07|\x1b\\)").expect("ansi osc pattern"));
static ANSI_CSI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("ansi csi pattern"));
static CONTROL_CLEAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]").expect("clean control pattern")
});

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn display(path: &Path) -> String {
    crate::state::display_path(path)
}

fn env_snapshot() -> HashMap<String, String> {
    std::env::vars().collect()
}

fn extract_version(text: &str) -> Option<String> {
    let captures = VERSION_RE.captures(text)?;
    let version = captures.get(1)?.as_str();
    if version.len() <= MAX_VERSION_LENGTH {
        Some(version.to_string())
    } else {
        Some(version.chars().take(MAX_VERSION_LENGTH).collect())
    }
}

struct ParsedVersion {
    core: [i64; 3],
    prerelease: Vec<String>,
}

fn parse_version_parts(value: &str) -> ParsedVersion {
    let trimmed = value.trim();
    let trimmed = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = trimmed.split('+').next().unwrap_or("");
    let (core_text, prerelease_text) = match without_build.find('-') {
        Some(index) => (&without_build[..index], Some(&without_build[index + 1..])),
        None => (without_build, None),
    };
    let mut core = [0i64; 3];
    for (index, part) in core_text.split('.').take(3).enumerate() {
        core[index] = part.trim().parse::<i64>().unwrap_or(0);
    }
    let prerelease = prerelease_text
        .map(|text| text.split('.').map(str::to_string).collect())
        .unwrap_or_default();
    ParsedVersion { core, prerelease }
}

fn compare_versions(left: &str, right: &str) -> i32 {
    let a = parse_version_parts(left);
    let b = parse_version_parts(right);
    for index in 0..3 {
        if a.core[index] != b.core[index] {
            return if a.core[index] > b.core[index] { 1 } else { -1 };
        }
    }
    if a.prerelease.is_empty() && b.prerelease.is_empty() {
        return 0;
    }
    if a.prerelease.is_empty() {
        return 1;
    }
    if b.prerelease.is_empty() {
        return -1;
    }
    let length = a.prerelease.len().max(b.prerelease.len());
    for index in 0..length {
        let Some(x) = a.prerelease.get(index) else {
            return -1;
        };
        let Some(y) = b.prerelease.get(index) else {
            return 1;
        };
        let x_num = if x.chars().all(|ch| ch.is_ascii_digit()) {
            x.parse::<i64>().ok()
        } else {
            None
        };
        let y_num = if y.chars().all(|ch| ch.is_ascii_digit()) {
            y.parse::<i64>().ok()
        } else {
            None
        };
        match (x_num, y_num) {
            (Some(xn), Some(yn)) => {
                if xn != yn {
                    return if xn > yn { 1 } else { -1 };
                }
            }
            (Some(_), None) => return -1,
            (None, Some(_)) => return 1,
            (None, None) => {
                if x != y {
                    return if x > y { 1 } else { -1 };
                }
            }
        }
    }
    0
}

fn parse_self_update_output(text: &str, current_version: Option<&str>) -> Option<String> {
    for pattern in SELF_VERSION_PATTERNS.iter() {
        if let Some(captures) = pattern.captures(text)
            && let Some(matched) = captures.get(1)
        {
            return Some(matched.as_str().to_string());
        }
    }
    if let Some(current) = current_version
        && UP_TO_DATE_RE.is_match(text)
    {
        let stripped = current
            .strip_prefix('v')
            .or_else(|| current.strip_prefix('V'))
            .unwrap_or(current);
        return Some(stripped.to_string());
    }
    None
}

fn path_matches(candidate: &str, prefix: &str) -> bool {
    candidate == prefix
        || candidate.starts_with(&format!("{prefix}/"))
        || candidate.ends_with(&format!("/{prefix}"))
        || candidate.contains(&format!("/{prefix}/"))
}

fn detect_install_source(executable_path: &str) -> &'static str {
    let target = executable_path.trim();
    if target.is_empty() {
        return "path";
    }
    let real = fs::canonicalize(target)
        .map(|path| display(&path))
        .unwrap_or_else(|_| target.to_string());
    let candidates = [
        target.replace('\\', "/").to_lowercase(),
        real.replace('\\', "/").to_lowercase(),
    ];
    let matches = |prefix: &str| {
        candidates
            .iter()
            .any(|candidate| path_matches(candidate, prefix))
    };
    if matches(".bun") {
        return "bun";
    }
    if matches(".pnpm") {
        return "pnpm";
    }
    if matches(".yarn") {
        return "yarn";
    }
    if matches("appdata/roaming/npm") || matches("lib/node_modules") {
        return "npm";
    }
    let npm_bin_patterns = [
        "/npm/bin/",
        "/npm/lib/node_modules/",
        "/pnpm/bin/",
        "/pnpm/lib/node_modules/",
        "/yarn/bin/",
        "/yarn/lib/node_modules/",
    ];
    if candidates.iter().any(|candidate| {
        npm_bin_patterns
            .iter()
            .any(|pattern| candidate.contains(pattern))
    }) {
        return "npm";
    }
    let vendor_prefixes = ["appdata/local", ".local", ".pi", ".qoder", ".omp"];
    if vendor_prefixes.iter().any(|prefix| matches(prefix)) {
        return "vendor";
    }
    "path"
}

#[derive(Clone)]
struct UpdateMeta {
    kind: &'static str,
    package: Option<String>,
    check_args: Vec<String>,
}

fn builtin_update_meta(agent_id: &str) -> Option<UpdateMeta> {
    let npm = |package: &str| {
        Some(UpdateMeta {
            kind: "npm",
            package: Some(package.to_string()),
            check_args: Vec::new(),
        })
    };
    let check_args = |args: &[&str]| {
        Some(UpdateMeta {
            kind: "self",
            package: None,
            check_args: args.iter().map(|arg| (*arg).to_string()).collect(),
        })
    };
    match agent_id {
        "claude" => npm("@anthropic-ai/claude-code"),
        "codex" => npm("@openai/codex"),
        "gemini" => npm("@google/gemini-cli"),
        "opencode" => npm("opencode-ai"),
        "copilot" => npm("@github/copilot"),
        "amp" => npm("@sourcegraph/amp"),
        "cline" => npm("cline"),
        "qwen" => npm("@qwen-code/qwen-code"),
        "kilo" => npm("@kilocode/cli"),
        "letta" => npm("@letta-ai/letta-code"),
        "continue" => npm("@continuedev/cli"),
        "omp" | "qodercli" => check_args(&["update", "--check"]),
        "cursor" | "pi" | "antigravity" => check_args(&[]),
        _ => None,
    }
}

fn normalize_update_meta(raw: &Value) -> Option<UpdateMeta> {
    let object = raw.as_object()?;
    match object.get("kind").and_then(Value::as_str) {
        Some("npm") => {
            let package = object
                .get("package")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if package.is_empty() || package.len() > 100 || !NPM_PACKAGE_RE.is_match(package) {
                return None;
            }
            Some(UpdateMeta {
                kind: "npm",
                package: Some(package.to_string()),
                check_args: Vec::new(),
            })
        }
        Some("self") => {
            let raw_args = object
                .get("checkArgs")
                .or_else(|| object.get("check_args"))
                .and_then(Value::as_array);
            let check_args = raw_args
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|arg| arg.len() <= 80 && SELF_CHECK_ARG_RE.is_match(arg))
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            Some(UpdateMeta {
                kind: "self",
                package: None,
                check_args,
            })
        }
        _ => None,
    }
}

fn update_meta_for(adapter: &Value) -> Option<UpdateMeta> {
    let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
    match adapter.get("update") {
        Some(value) if !value.is_null() => normalize_update_meta(value),
        _ => builtin_update_meta(id),
    }
}

fn cache_key_for(agent_id: &str, meta: Option<&UpdateMeta>) -> String {
    match meta {
        None => String::new(),
        Some(meta) if meta.kind == "npm" => {
            format!("npm:{}", meta.package.as_deref().unwrap_or(""))
        }
        Some(_) => format!("self:{agent_id}"),
    }
}

fn self_update_args(agent_id: &str) -> Option<Vec<&'static str>> {
    match agent_id {
        "omp" | "qodercli" | "cursor" | "antigravity" => Some(vec!["update"]),
        "opencode" => Some(vec!["upgrade"]),
        _ => None,
    }
}

fn self_uninstall_args(agent_id: &str) -> Option<Vec<&'static str>> {
    match agent_id {
        "opencode" => Some(vec!["uninstall"]),
        _ => None,
    }
}

fn npm_available(env: &HashMap<String, String>) -> bool {
    crate::state::find_executable_in_env("npm", env).is_some()
}

fn adapter_installed(adapter: &Value) -> Option<&str> {
    if adapter.get("installed").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    adapter
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
}

fn managed_agents_for_adapters(adapters: &[Value], npm_found: bool) -> Vec<Value> {
    adapters
        .iter()
        .map(|adapter| {
            let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
            let installed_path = adapter_installed(adapter);
            let installed = installed_path.is_some();
            let meta = update_meta_for(adapter);
            let npm_package = meta
                .as_ref()
                .filter(|meta| meta.kind == "npm")
                .and_then(|meta| meta.package.clone());
            let update_args = self_update_args(id);
            let uninstall_args = self_uninstall_args(id);
            let source = installed_path.map(detect_install_source);
            let can_manage_with_npm = source == Some("npm") && npm_package.is_some() && npm_found;
            let skills_supported = SKILL_AGENTS.contains(&id);
            let mcp_supported = MCP_AGENTS.contains(&id) && (id != "codex" || installed);
            let plugins_supported = PLUGIN_AGENTS.contains(&id) && installed;
            let command = adapter
                .get("command")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            json!({
                "id": id,
                "name": adapter.get("name").cloned().unwrap_or(Value::Null),
                "glyph": adapter.get("glyph").cloned().unwrap_or(Value::Null),
                "color": adapter.get("color").cloned().unwrap_or(Value::Null),
                "command": command,
                "tagline": adapter.get("tagline").and_then(Value::as_str).unwrap_or(""),
                "installed": installed,
                "path": installed_path,
                "source": source,
                "package": npm_package,
                "capabilities": {
                    "install": npm_package.is_some() && npm_found,
                    "update": can_manage_with_npm || (update_args.is_some() && installed),
                    "uninstall": can_manage_with_npm || (uninstall_args.is_some() && installed),
                },
                "resourceSupport": {
                    "skills": skills_supported,
                    "mcp": mcp_supported,
                    "plugins": plugins_supported,
                },
                "canUpdateBySelf": update_args.is_some() && installed,
            })
        })
        .collect()
}

// --- Version and update-check caches ---

#[derive(Clone)]
struct VersionEntry {
    path: String,
    stat_key: String,
    version: Option<String>,
    raw: String,
    error: Option<String>,
    checked_at: i64,
}

#[derive(Clone)]
struct LatestEntry {
    kind: String,
    package: Option<String>,
    latest_version: String,
    checked_at: i64,
}

#[derive(Default)]
struct CacheState {
    loaded: bool,
    versions: HashMap<String, VersionEntry>,
    latest: HashMap<String, LatestEntry>,
    last_check_at: Option<i64>,
}

#[derive(Clone)]
pub(crate) struct RunOutcome {
    pub(crate) code: i32,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) error: Option<String>,
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum AgentRunner<'a> {
    Default,
    Fake(&'a (dyn Fn(&Path, &[String], u64) -> RunOutcome + Sync)),
}

#[cfg_attr(not(test), allow(dead_code))]
enum NpmClient<'a> {
    Default,
    Fake(&'a (dyn Fn(&str) -> Result<String, String> + Sync)),
}

fn resolve_path(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn cache_key_path(cache_file: &Path) -> String {
    let text = display(&resolve_path(cache_file));
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn value_to_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

fn load_cache(cache_file: &Path, state: &mut CacheState) {
    if state.loaded {
        return;
    }
    state.loaded = true;
    let Ok(text) = fs::read_to_string(cache_file) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let Some(entries) = parsed.get("entries").and_then(Value::as_object) else {
        return;
    };
    for (key, raw) in entries {
        let Some(object) = raw.as_object() else {
            continue;
        };
        let latest_version: String = object
            .get("latestVersion")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .chars()
            .take(MAX_VERSION_LENGTH)
            .collect();
        if latest_version.is_empty() {
            continue;
        }
        let checked_at = object
            .get("checkedAt")
            .and_then(value_to_number)
            .unwrap_or(0.0);
        if !checked_at.is_finite() || checked_at <= 0.0 {
            continue;
        }
        let checked_at = checked_at as i64;
        let kind = if object.get("kind").and_then(Value::as_str) == Some("self") {
            "self"
        } else {
            "npm"
        };
        let package = object
            .get("package")
            .and_then(Value::as_str)
            .map(str::to_string);
        state.latest.insert(
            key.clone(),
            LatestEntry {
                kind: kind.to_string(),
                package,
                latest_version,
                checked_at,
            },
        );
        state.last_check_at = Some(
            state
                .last_check_at
                .map_or(checked_at, |current| current.max(checked_at)),
        );
    }
}

fn retryable_rename_error(error: &std::io::Error) -> bool {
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
                if !retryable_rename_error(&error) || attempt >= DELAYS.len() {
                    return Err(error);
                }
                std::thread::sleep(Duration::from_millis(DELAYS[attempt]));
                attempt += 1;
            }
        }
    }
}

fn write_atomic_text(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temporary = PathBuf::from(format!("{}.{}.tmp", file.to_string_lossy(), &random[..12]));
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
        return Err(error);
    }
    Ok(())
}

fn save_cache(cache_file: &Path, latest: &HashMap<String, LatestEntry>) {
    let mut keys: Vec<&String> = latest.keys().collect();
    keys.sort();
    let mut entries = Map::new();
    for key in keys {
        let entry = &latest[key];
        entries.insert(
            key.clone(),
            json!({
                "kind": entry.kind,
                "package": entry.package,
                "latestVersion": entry.latest_version,
                "checkedAt": entry.checked_at,
            }),
        );
    }
    let payload = json!({"version": 1, "entries": entries});
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&payload).unwrap_or_default()
    );
    let _ = write_atomic_text(cache_file, &text);
}

fn cache_snapshot(cache_file: &Path) -> (HashMap<String, LatestEntry>, Option<i64>) {
    let key = cache_key_path(cache_file);
    let mut guard = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
    let state = guard.entry(key).or_default();
    load_cache(cache_file, state);
    (state.latest.clone(), state.last_check_at)
}

pub(crate) async fn run_command(
    executable: &Path,
    args: &[String],
    timeout_ms: u64,
    runner: &AgentRunner<'_>,
) -> RunOutcome {
    if let AgentRunner::Fake(function) = runner {
        return function(executable, args, timeout_ms);
    }
    let exe_text = executable.to_string_lossy().to_string();
    let lower = exe_text.to_ascii_lowercase();
    let seconds = timeout_ms.div_ceil(1000).max(1);
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let captured = if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let comspec = std::env::var("ComSpec")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "cmd.exe".to_string());
        let mut cmd_args: Vec<String> = vec![
            "/d".into(),
            "/s".into(),
            "/e:ON".into(),
            "/v:OFF".into(),
            "/c".into(),
            exe_text,
        ];
        cmd_args.extend(args.iter().cloned());
        crate::process::capture(&comspec, &cmd_args, &cwd, None, seconds).await
    } else {
        crate::process::capture(&exe_text, args, &cwd, None, seconds).await
    };
    match captured {
        Ok(value) => RunOutcome {
            code: value.code,
            error: if value.code == 0 {
                None
            } else {
                Some(format!("Command failed with exit code {}", value.code))
            },
            stdout: value.stdout,
            stderr: value.stderr,
        },
        Err(error) => {
            let message = if error.body.code.as_deref() == Some("COMMAND_TIMEOUT") {
                "命令超时".to_string()
            } else {
                error.body.error
            };
            RunOutcome {
                code: -1,
                stdout: String::new(),
                stderr: String::new(),
                error: Some(message),
            }
        }
    }
}

fn stat_key(executable: &Path) -> String {
    let Ok(metadata) = fs::metadata(executable) else {
        return String::new();
    };
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    format!("{mtime}:{}", metadata.len())
}

async fn probe_version_now(executable: &str, stat: &str, runner: &AgentRunner<'_>) -> VersionEntry {
    let outcome = run_command(
        Path::new(executable),
        &["--version".to_string()],
        VERSION_TIMEOUT_MS,
        runner,
    )
    .await;
    let checked_at = now_ms();
    if outcome.error.is_none() && outcome.code == 0 {
        let text = format!("{}\n{}", outcome.stdout, outcome.stderr);
        let trimmed = text.trim();
        let version = extract_version(trimmed);
        let raw = trimmed
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("")
            .chars()
            .take(MAX_VERSION_LENGTH * 2)
            .collect();
        VersionEntry {
            path: executable.to_string(),
            stat_key: stat.to_string(),
            version: version.clone(),
            raw,
            error: if version.is_some() {
                None
            } else {
                Some("无法从 --version 输出解析版本".to_string())
            },
            checked_at,
        }
    } else {
        let output = format!("{}\n{}", outcome.stdout, outcome.stderr);
        let trimmed = output.trim();
        let line = trimmed.lines().map(str::trim).find(|line| !line.is_empty());
        let message = line
            .map(str::to_string)
            .or(outcome.error)
            .unwrap_or_else(|| "版本探测失败".to_string());
        VersionEntry {
            path: executable.to_string(),
            stat_key: stat.to_string(),
            version: None,
            raw: String::new(),
            error: Some(message.chars().take(MAX_ERROR_LENGTH).collect()),
            checked_at,
        }
    }
}

struct InstalledAdapter {
    id: String,
    adapter: Value,
    executable: String,
    meta: Option<UpdateMeta>,
}

struct CollectedVersion {
    adapter: Value,
    meta: Option<UpdateMeta>,
    probe: VersionEntry,
}

fn installed_adapters(adapters: &[Value]) -> Vec<InstalledAdapter> {
    adapters
        .iter()
        .filter_map(|adapter| {
            let executable = adapter_installed(adapter)?;
            let id = adapter.get("id").and_then(Value::as_str)?.to_string();
            Some(InstalledAdapter {
                id,
                adapter: adapter.clone(),
                executable: executable.to_string(),
                meta: update_meta_for(adapter),
            })
        })
        .collect()
}

async fn collect_versions(
    adapters: &[Value],
    refresh: bool,
    cache_file: &Path,
    runner: &AgentRunner<'_>,
) -> Vec<CollectedVersion> {
    let installed = installed_adapters(adapters);
    let now = now_ms();
    let (cached_versions, _) = {
        let key = cache_key_path(cache_file);
        let mut guard = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
        let state = guard.entry(key).or_default();
        load_cache(cache_file, state);
        (state.versions.clone(), state.last_check_at)
    };
    let mut probes: Vec<Option<VersionEntry>> = vec![None; installed.len()];
    let mut pending: Vec<usize> = Vec::new();
    for (index, item) in installed.iter().enumerate() {
        let stat = stat_key(Path::new(&item.executable));
        let reusable = cached_versions.get(&item.id).filter(|cached| {
            !refresh
                && cached.path == item.executable
                && cached.stat_key == stat
                && now - cached.checked_at < VERSION_TTL_MS
        });
        match reusable {
            Some(cached) => probes[index] = Some(cached.clone()),
            None => pending.push(index),
        }
    }
    for chunk in pending.chunks(VERSION_PROBE_CONCURRENCY) {
        let futures = chunk.iter().map(|&index| {
            let item = &installed[index];
            let stat = stat_key(Path::new(&item.executable));
            async move {
                let entry = probe_version_now(&item.executable, &stat, runner).await;
                (index, entry)
            }
        });
        for (index, entry) in join_all(futures).await {
            probes[index] = Some(entry);
        }
    }
    {
        let key = cache_key_path(cache_file);
        let mut guard = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
        let state = guard.entry(key).or_default();
        load_cache(cache_file, state);
        for (index, item) in installed.iter().enumerate() {
            if let Some(entry) = &probes[index]
                && pending.contains(&index)
            {
                state.versions.insert(item.id.clone(), entry.clone());
            }
        }
    }
    installed
        .into_iter()
        .enumerate()
        .filter_map(|(index, item)| {
            probes[index].clone().map(|probe| CollectedVersion {
                adapter: item.adapter,
                meta: item.meta,
                probe,
            })
        })
        .collect()
}

fn updates_enabled(env: &HashMap<String, String>) -> bool {
    env.get("AGENTSPLIT_AGENT_UPDATE_CHECK")
        .map(String::as_str)
        .unwrap_or("1")
        .trim()
        != "0"
}

fn update_check_json(enabled: bool, last_check_at: Option<i64>) -> Value {
    let mut map = Map::new();
    map.insert("enabled".into(), json!(enabled));
    map.insert("ttlMs".into(), json!(UPDATE_TTL_MS));
    map.insert("checkedAt".into(), json!(last_check_at));
    if !enabled {
        map.insert("reason".into(), json!("disabled"));
    }
    Value::Object(map)
}

fn build_agent(
    adapter: &Value,
    meta: Option<&UpdateMeta>,
    probe: &VersionEntry,
    cached_entry: Option<&LatestEntry>,
    error: Option<&str>,
    updates_enabled: bool,
) -> Value {
    let kind = match meta {
        Some(meta) if meta.kind == "npm" => "npm",
        Some(meta) if meta.kind == "self" => "self",
        _ => "manual",
    };
    let can_check =
        kind == "npm" || (kind == "self" && meta.is_some_and(|meta| !meta.check_args.is_empty()));
    let effective = if updates_enabled { cached_entry } else { None };
    let latest_version = effective.map(|entry| entry.latest_version.clone());
    let current_version = probe.version.clone();
    let update_available = match (&latest_version, &current_version) {
        (Some(latest), Some(current)) if !latest.is_empty() && !current.is_empty() => {
            Some(compare_versions(latest, current) > 0)
        }
        _ => None,
    };
    let package = meta
        .filter(|meta| meta.kind == "npm")
        .and_then(|meta| meta.package.clone());
    let latest_checked_at = effective.map(|entry| entry.checked_at);
    let checked_at = if probe.checked_at > 0 {
        Some(probe.checked_at)
    } else {
        None
    };
    json!({
        "id": adapter.get("id").cloned().unwrap_or(Value::Null),
        "name": adapter.get("name").cloned().unwrap_or(Value::Null),
        "glyph": adapter.get("glyph").cloned().unwrap_or(Value::Null),
        "color": adapter.get("color").cloned().unwrap_or(Value::Null),
        "command": adapter.get("command").and_then(Value::as_str).filter(|value| !value.is_empty()),
        "installed": true,
        "path": probe.path.clone(),
        "source": detect_install_source(&probe.path),
        "version": current_version,
        "versionRaw": probe.raw.clone(),
        "versionError": probe.error.clone(),
        "versionCheckedAt": checked_at,
        "update": {
            "kind": kind,
            "package": package,
            "canCheck": can_check,
            "latestVersion": latest_version,
            "latestCheckedAt": latest_checked_at,
            "updateAvailable": update_available,
            "error": error.map(|text| text.chars().take(MAX_ERROR_LENGTH).collect::<String>()),
        },
    })
}

async fn fetch_npm_latest(package: &str, client: &NpmClient<'_>) -> Result<String, String> {
    if let NpmClient::Fake(function) = client {
        return function(package);
    }
    let encoded = package.replace('/', "%2f");
    let url = format!("https://registry.npmjs.org/{encoded}/latest");
    let http = reqwest::Client::builder()
        .timeout(Duration::from_millis(UPDATE_TIMEOUT_MS))
        .build()
        .map_err(|error| error.to_string())?;
    let response = http
        .get(&url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "检查超时".to_string()
            } else {
                error.to_string()
            }
        })?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    let data: Value = response.json().await.map_err(|error| {
        if error.is_timeout() {
            "检查超时".to_string()
        } else {
            error.to_string()
        }
    })?;
    let raw = data
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let latest =
        extract_version(raw).unwrap_or_else(|| raw.chars().take(MAX_VERSION_LENGTH).collect());
    if latest.is_empty() {
        return Err("registry 响应缺少版本号".to_string());
    }
    Ok(latest)
}

async fn status_for(
    adapters: &[Value],
    refresh: bool,
    home: &Path,
    env: &HashMap<String, String>,
    runner: &AgentRunner<'_>,
) -> Value {
    let cache_file = home.join("agent-updates.json");
    let items = collect_versions(adapters, refresh, &cache_file, runner).await;
    let (latest, last_check_at) = cache_snapshot(&cache_file);
    let enabled = updates_enabled(env);
    let agents: Vec<Value> = items
        .iter()
        .map(|item| {
            let id = item.adapter.get("id").and_then(Value::as_str).unwrap_or("");
            let key = cache_key_for(id, item.meta.as_ref());
            let cached = if key.is_empty() {
                None
            } else {
                latest.get(&key).cloned()
            };
            build_agent(
                &item.adapter,
                item.meta.as_ref(),
                &item.probe,
                cached.as_ref(),
                None,
                enabled,
            )
        })
        .collect();
    json!({
        "checkedAt": now_ms(),
        "updateCheck": update_check_json(enabled, last_check_at),
        "agents": agents,
    })
}

struct UpdateResult {
    key: String,
    cached: Option<LatestEntry>,
    error: Option<String>,
    fresh: bool,
}

async fn check_updates_for(
    adapters: &[Value],
    refresh: bool,
    home: &Path,
    env: &HashMap<String, String>,
    runner: &AgentRunner<'_>,
    npm_client: &NpmClient<'_>,
) -> Value {
    let cache_file = home.join("agent-updates.json");
    let items = collect_versions(adapters, refresh, &cache_file, runner).await;
    let enabled = updates_enabled(env);
    let (latest_snapshot, mut last_check_at) = cache_snapshot(&cache_file);
    if !enabled {
        let agents: Vec<Value> = items
            .iter()
            .map(|item| {
                let id = item.adapter.get("id").and_then(Value::as_str).unwrap_or("");
                let key = cache_key_for(id, item.meta.as_ref());
                let cached = if key.is_empty() {
                    None
                } else {
                    latest_snapshot.get(&key).cloned()
                };
                build_agent(
                    &item.adapter,
                    item.meta.as_ref(),
                    &item.probe,
                    cached.as_ref(),
                    None,
                    false,
                )
            })
            .collect();
        return json!({
            "checkedAt": now_ms(),
            "updateCheck": update_check_json(false, last_check_at),
            "agents": agents,
        });
    }
    let mut results: Vec<Option<UpdateResult>> = (0..items.len()).map(|_| None).collect();
    for chunk in (0..items.len())
        .collect::<Vec<_>>()
        .chunks(UPDATE_CHECK_CONCURRENCY)
    {
        let futures = chunk.iter().map(|&index| {
            let item = &items[index];
            let id = item
                .adapter
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let latest_snapshot = &latest_snapshot;
            async move {
                let Some(meta) = item.meta.as_ref() else {
                    return (
                        index,
                        UpdateResult {
                            key: String::new(),
                            cached: None,
                            error: None,
                            fresh: false,
                        },
                    );
                };
                if meta.kind == "npm" {
                    let package = meta.package.clone().unwrap_or_default();
                    let key = format!("npm:{package}");
                    let cached = latest_snapshot.get(&key).cloned();
                    if !refresh
                        && cached
                            .as_ref()
                            .is_some_and(|entry| now_ms() - entry.checked_at < UPDATE_TTL_MS)
                    {
                        return (
                            index,
                            UpdateResult {
                                key,
                                cached,
                                error: None,
                                fresh: false,
                            },
                        );
                    }
                    return match fetch_npm_latest(&package, npm_client).await {
                        Ok(version) => (
                            index,
                            UpdateResult {
                                key,
                                cached: Some(LatestEntry {
                                    kind: "npm".to_string(),
                                    package: Some(package),
                                    latest_version: version,
                                    checked_at: now_ms(),
                                }),
                                error: None,
                                fresh: true,
                            },
                        ),
                        Err(message) => (
                            index,
                            UpdateResult {
                                key,
                                cached,
                                error: Some(message.chars().take(MAX_ERROR_LENGTH).collect()),
                                fresh: false,
                            },
                        ),
                    };
                }
                if meta.kind == "self" && !meta.check_args.is_empty() {
                    let key = format!("self:{id}");
                    let cached = latest_snapshot.get(&key).cloned();
                    if !refresh
                        && cached
                            .as_ref()
                            .is_some_and(|entry| now_ms() - entry.checked_at < UPDATE_TTL_MS)
                    {
                        return (
                            index,
                            UpdateResult {
                                key,
                                cached,
                                error: None,
                                fresh: false,
                            },
                        );
                    }
                    let outcome = run_command(
                        Path::new(&item.probe.path),
                        &meta.check_args,
                        SELF_CHECK_TIMEOUT_MS,
                        runner,
                    )
                    .await;
                    let text = format!("{}\n{}", outcome.stdout, outcome.stderr);
                    if let Some(latest) =
                        parse_self_update_output(text.trim(), item.probe.version.as_deref())
                    {
                        return (
                            index,
                            UpdateResult {
                                key,
                                cached: Some(LatestEntry {
                                    kind: "self".to_string(),
                                    package: None,
                                    latest_version: latest,
                                    checked_at: now_ms(),
                                }),
                                error: None,
                                fresh: true,
                            },
                        );
                    }
                    let message = outcome
                        .error
                        .unwrap_or_else(|| "无法解析更新检查输出".to_string());
                    return (
                        index,
                        UpdateResult {
                            key,
                            cached,
                            error: Some(message.chars().take(MAX_ERROR_LENGTH).collect()),
                            fresh: false,
                        },
                    );
                }
                (
                    index,
                    UpdateResult {
                        key: String::new(),
                        cached: None,
                        error: None,
                        fresh: false,
                    },
                )
            }
        });
        for (index, result) in join_all(futures).await {
            results[index] = Some(result);
        }
    }
    {
        let key = cache_key_path(&cache_file);
        let mut guard = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
        let state = guard.entry(key).or_default();
        load_cache(&cache_file, state);
        for result in results.iter().flatten() {
            if result.fresh
                && !result.key.is_empty()
                && let Some(entry) = &result.cached
            {
                state.latest.insert(result.key.clone(), entry.clone());
                last_check_at = Some(
                    last_check_at.map_or(entry.checked_at, |current| current.max(entry.checked_at)),
                );
            }
        }
        state.last_check_at = last_check_at;
        save_cache(&cache_file, &state.latest);
    }
    let agents: Vec<Value> = items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let result = results[index].as_ref()?;
            Some(build_agent(
                &item.adapter,
                item.meta.as_ref(),
                &item.probe,
                result.cached.as_ref(),
                result.error.as_deref(),
                true,
            ))
        })
        .collect();
    json!({
        "checkedAt": now_ms(),
        "updateCheck": update_check_json(true, last_check_at),
        "agents": agents,
    })
}

// --- Lifecycle actions ---

#[derive(Debug)]
struct ActionGuard {
    key: String,
}

impl Drop for ActionGuard {
    fn drop(&mut self) {
        ACTIVE_ACTIONS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(&self.key);
    }
}

fn acquire_action_lock(key: &str) -> ApiResult<ActionGuard> {
    let mut active = ACTIVE_ACTIONS
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if !active.insert(key.to_string()) {
        return Err(ApiError::new(
            409,
            "OPERATION_IN_PROGRESS",
            "该 Agent 或资源正在执行其他操作，请稍后再试",
        ));
    }
    Ok(ActionGuard {
        key: key.to_string(),
    })
}

fn strip_ansi(text: &str) -> String {
    let without_osc = ANSI_OSC_RE.replace_all(text, "");
    ANSI_CSI_RE.replace_all(&without_osc, "").into_owned()
}

pub(crate) fn clean_output_from(stdout: &str, stderr: &str) -> String {
    let combined = match (stdout.is_empty(), stderr.is_empty()) {
        (true, true) => String::new(),
        (false, true) => stdout.to_string(),
        (true, false) => stderr.to_string(),
        (false, false) => format!("{stdout}\n{stderr}"),
    };
    let without_ansi = strip_ansi(&combined);
    let cleaned = CONTROL_CLEAN_RE.replace_all(&without_ansi, "");
    let trimmed = cleaned.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() > MAX_OUTPUT_CHARS {
        chars[chars.len() - MAX_OUTPUT_CHARS..].iter().collect()
    } else {
        trimmed.to_string()
    }
}

async fn run_agent_action(
    adapters: &[Value],
    agent_id: &str,
    action: &str,
    env: &HashMap<String, String>,
    runner: &AgentRunner<'_>,
) -> ApiResult<Value> {
    let id = agent_id.trim();
    let act = action.trim().to_ascii_lowercase();
    let adapter = adapters
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some(id))
        .cloned();
    let Some(adapter) = adapter.filter(|_| id != "shell") else {
        return Err(ApiError::new(
            404,
            "UNKNOWN_AGENT",
            format!("未知的 Agent：{id}"),
        ));
    };
    if !matches!(act.as_str(), "install" | "update" | "uninstall") {
        return Err(ApiError::new(400, "INVALID_ACTION", "不支持的操作"));
    }
    let _guard = acquire_action_lock(&format!("agent:{id}"))?;
    let name = adapter
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(id)
        .to_string();
    let installed_path = adapter_installed(&adapter).map(str::to_string);
    let installed = installed_path.is_some();
    let meta = update_meta_for(&adapter);
    let npm_package = meta
        .as_ref()
        .filter(|meta| meta.kind == "npm")
        .and_then(|meta| meta.package.clone());
    let source = installed_path.as_deref().map(detect_install_source);
    let npm = crate::state::find_executable_in_env("npm", env).map(|path| display(&path));
    let executable = installed_path.clone().unwrap_or_default();
    let pkg_spec = npm_package
        .as_ref()
        .map(|package| format!("{package}@latest"));
    let (command, args, label, use_npm): (String, Vec<String>, String, bool) = match act.as_str() {
        "install" => {
            if installed {
                return Err(ApiError::new(
                    409,
                    "ALREADY_INSTALLED",
                    format!("{name} 已安装，请使用更新"),
                ));
            }
            let Some(pkg_spec) = pkg_spec else {
                return Err(ApiError::new(
                    400,
                    "ACTION_UNSUPPORTED",
                    "该 Agent 未提供可自动安装的来源",
                ));
            };
            let Some(npm) = npm.clone() else {
                return Err(ApiError::new(
                    400,
                    "NPM_UNAVAILABLE",
                    "未找到 npm，无法安装 Agent",
                ));
            };
            (
                npm,
                vec!["install".into(), "-g".into(), pkg_spec],
                format!("安装 {name}"),
                true,
            )
        }
        "update" => {
            if !installed {
                return Err(ApiError::new(
                    400,
                    "NOT_INSTALLED",
                    "Agent 未安装，无法升级",
                ));
            }
            let self_args = self_update_args(id);
            let prefer_self = self_args.is_some()
                && (meta.as_ref().map(|meta| meta.kind) != Some("npm") || source != Some("npm"));
            if prefer_self {
                if executable.is_empty() {
                    return Err(ApiError::new(
                        400,
                        "NOT_INSTALLED",
                        "Agent 未安装，无法升级",
                    ));
                }
                (
                    executable,
                    self_args
                        .unwrap_or_default()
                        .into_iter()
                        .map(str::to_string)
                        .collect(),
                    format!("升级 {name}"),
                    false,
                )
            } else if let (Some(pkg_spec), Some(npm)) = (pkg_spec.clone(), npm.clone())
                && source == Some("npm")
            {
                (
                    npm,
                    vec!["install".into(), "-g".into(), pkg_spec],
                    format!("升级 {name}"),
                    true,
                )
            } else if self_args.is_some() {
                if executable.is_empty() {
                    return Err(ApiError::new(
                        400,
                        "NOT_INSTALLED",
                        "Agent 未安装，无法升级",
                    ));
                }
                (
                    executable,
                    self_args
                        .unwrap_or_default()
                        .into_iter()
                        .map(str::to_string)
                        .collect(),
                    format!("升级 {name}"),
                    false,
                )
            } else {
                return Err(ApiError::new(
                    400,
                    "ACTION_UNSUPPORTED",
                    "该 Agent 暂不支持自动升级",
                ));
            }
        }
        _ => {
            if !installed {
                return Err(ApiError::new(
                    400,
                    "NOT_INSTALLED",
                    "Agent 未安装，无法卸载",
                ));
            }
            let self_args = self_uninstall_args(id);
            if let (Some(npm_package), Some(npm)) = (npm_package.clone(), npm.clone())
                && source == Some("npm")
            {
                (
                    npm,
                    vec!["uninstall".into(), "-g".into(), npm_package],
                    format!("卸载 {name}"),
                    true,
                )
            } else if self_args.is_some() {
                if executable.is_empty() {
                    return Err(ApiError::new(
                        400,
                        "NOT_INSTALLED",
                        "Agent 未安装，无法卸载",
                    ));
                }
                (
                    executable,
                    self_args
                        .unwrap_or_default()
                        .into_iter()
                        .map(str::to_string)
                        .collect(),
                    format!("卸载 {name}"),
                    false,
                )
            } else {
                return Err(ApiError::new(
                    400,
                    "ACTION_UNSUPPORTED",
                    "该 Agent 未提供可自动卸载的来源",
                ));
            }
        }
    };
    let outcome = run_command(Path::new(&command), &args, ACTION_TIMEOUT_MS, runner).await;
    if outcome.error.is_some() {
        let cleaned = clean_output_from(&outcome.stdout, &outcome.stderr);
        let detail = if cleaned.is_empty() {
            outcome.error.unwrap_or_else(|| "未知错误".to_string())
        } else {
            cleaned
        };
        let message = format!("{label}失败：{detail}");
        return Err(ApiError::new(
            500,
            "COMMAND_FAILED",
            message.chars().take(1200).collect::<String>(),
        ));
    }
    let output = clean_output_from(&outcome.stdout, &outcome.stderr);
    Ok(json!({
        "ok": true,
        "agentId": id,
        "action": act,
        "output": output,
        "usedNpm": use_npm,
    }))
}

fn invalidate_agent_cache(agent_id: &str, home: &Path, adapters: &[Value]) {
    let id = agent_id.trim();
    if id.is_empty() {
        return;
    }
    let cache_file = home.join("agent-updates.json");
    let key = cache_key_path(&cache_file);
    let meta = adapters
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some(id))
        .and_then(update_meta_for);
    let mut guard = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
    let state = guard.entry(key).or_default();
    load_cache(&cache_file, state);
    state.versions.remove(id);
    state.latest.remove(&format!("self:{id}"));
    if let Some(package) = meta
        .filter(|meta| meta.kind == "npm")
        .and_then(|meta| meta.package)
    {
        state.latest.remove(&format!("npm:{package}"));
    }
    save_cache(&cache_file, &state.latest);
}

// --- Routes ---

fn catalog_value(state: &AppState) -> Value {
    let env = env_snapshot();
    let agents = managed_agents_for_adapters(&state.adapters_value(), npm_available(&env));
    json!({"agents": agents})
}

async fn action_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let env = env_snapshot();
    let adapters = state.adapters_value();
    let agent_id = body.get("agentId").and_then(Value::as_str).unwrap_or("");
    let action = body.get("action").and_then(Value::as_str).unwrap_or("");
    let mut result =
        run_agent_action(&adapters, agent_id, action, &env, &AgentRunner::Default).await?;
    state.refresh_adapters();
    let refreshed = state.adapters_value();
    invalidate_agent_cache(agent_id, &state.config.home, &refreshed);
    let agents = managed_agents_for_adapters(&refreshed, npm_available(&env));
    if let Some(object) = result.as_object_mut() {
        object.insert("agents".into(), json!(agents));
        object.insert("adapters".into(), Value::Array(refreshed));
    }
    Ok(result)
}

async fn status_route(state: &AppState, query: &Query) -> ApiResult<Value> {
    let refresh = query.get("refresh").map(String::as_str) == Some("1");
    let adapters = state.adapters_value();
    let env = env_snapshot();
    Ok(status_for(
        &adapters,
        refresh,
        &state.config.home,
        &env,
        &AgentRunner::Default,
    )
    .await)
}

async fn check_updates_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let refresh = body.get("refresh").and_then(Value::as_bool) == Some(true);
    let adapters = state.adapters_value();
    let env = env_snapshot();
    Ok(check_updates_for(
        &adapters,
        refresh,
        &state.config.home,
        &env,
        &AgentRunner::Default,
        &NpmClient::Default,
    )
    .await)
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let result = match (method.as_str(), path) {
        ("GET", "/api/agents/status") => status_route(state, query).await,
        ("POST", "/api/agents/check-updates") => check_updates_route(state, body).await,
        ("GET", "/api/agents/catalog") => Ok(catalog_value(state)),
        ("POST", "/api/agents/action") => action_route(state, body).await,
        (
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
            "/api/agents/status"
            | "/api/agents/check-updates"
            | "/api/agents/catalog"
            | "/api/agents/action",
        ) => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        _ => return None,
    };
    Some(result.map(ok))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    fn env_with(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn helpers_parse_versions_and_install_sources() {
        assert_eq!(
            extract_version("2.1.351 (Claude Code)"),
            Some("2.1.351".into())
        );
        assert_eq!(extract_version("codex-cli 0.178.0"), Some("0.178.0".into()));
        assert_eq!(extract_version("opencode v2.5.1"), Some("2.5.1".into()));
        assert_eq!(extract_version("omp/19.8.0"), Some("19.8.0".into()));
        assert_eq!(extract_version("Embit 0.7.0"), Some("0.7.0".into()));
        assert_eq!(
            extract_version("cursor 2026.12.04-3564be9"),
            Some("2026.12.04-3564be9".into())
        );
        assert_eq!(extract_version("no version here"), None);

        assert_eq!(compare_versions("2.1.352", "2.1.351"), 1);
        assert_eq!(compare_versions("2.1.351", "2.1.351"), 0);
        assert_eq!(compare_versions("1.0.0", "1.0.0-beta.1"), 1);
        assert_eq!(compare_versions("1.0.0-beta.2", "1.0.0-beta.10"), -1);

        assert_eq!(
            parse_self_update_output(
                "Current version: 19.8.0\nNew version available: 19.8.1",
                None
            ),
            Some("19.8.1".into())
        );
        assert_eq!(
            parse_self_update_output("Update available: 1.1.108 -> 1.2.0", None),
            Some("1.2.0".into())
        );
        assert_eq!(
            parse_self_update_output("Already up to date", Some("1.2.3")),
            Some("1.2.3".into())
        );
        assert_eq!(parse_self_update_output("nothing useful", None), None);

        assert_eq!(
            detect_install_source(r"C:\Users\me\AppData\Roaming\npm\claude.cmd"),
            "npm"
        );
        assert_eq!(
            detect_install_source("/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
            "npm"
        );
        assert_eq!(
            detect_install_source("/work/project/node_modules/@anthropic-ai/claude-code/cli.js"),
            "path"
        );
        assert_eq!(
            detect_install_source(r"C:\Users\me\.bun\bin\omp.exe"),
            "bun"
        );
        assert_eq!(
            detect_install_source(r"C:\Users\me\AppData\Local\cursor-agent\cursor-agent.cmd"),
            "vendor"
        );
        assert_eq!(detect_install_source("/opt/tools/foo"), "path");
    }

    #[tokio::test]
    async fn status_uses_cache_refresh_and_reports_probe_errors() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().to_path_buf();
        let adapters = vec![
            json!({"id":"claude","name":"Claude Code","glyph":"C","color":"#fff","command":"claude","installed":true,"path":"/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"}),
            json!({"id":"omp","name":"Oh My Pi","glyph":"O","color":"#fff","command":"omp","installed":true,"path":"/home/me/.omp/bin/omp"}),
            json!({"id":"manual","name":"Manual Tool","glyph":"M","color":"#fff","command":"manual","installed":true,"path":"/opt/manual"}),
            json!({"id":"embit","name":"Embit","glyph":"E","color":"#fff","command":"embit-agent","installed":false,"path":null}),
        ];
        let calls: Mutex<Vec<(String, Vec<String>, u64)>> = Mutex::new(Vec::new());
        let fake = |command: &Path, args: &[String], timeout_ms: u64| -> RunOutcome {
            let text = command.to_string_lossy().to_string();
            calls
                .lock()
                .unwrap()
                .push((text.clone(), args.to_vec(), timeout_ms));
            if text.contains("claude-code") {
                RunOutcome {
                    code: 0,
                    stdout: "2.1.351 (Claude Code)\n".into(),
                    stderr: String::new(),
                    error: None,
                }
            } else if text.ends_with("omp") {
                RunOutcome {
                    code: 0,
                    stdout: "omp/19.8.0\n".into(),
                    stderr: String::new(),
                    error: None,
                }
            } else if text.ends_with("manual") {
                RunOutcome {
                    code: 0,
                    stdout: "manual 1.0.0\n".into(),
                    stderr: String::new(),
                    error: None,
                }
            } else {
                RunOutcome {
                    code: 1,
                    stdout: String::new(),
                    stderr: "boom message\nmore\n".into(),
                    error: Some("Command failed with exit code 1".into()),
                }
            }
        };
        let runner = AgentRunner::Fake(&fake);
        let env: HashMap<String, String> = HashMap::new();
        let status = status_for(&adapters, false, &home, &env, &runner).await;
        assert!(status["checkedAt"].as_i64().unwrap() > 0);
        assert_eq!(status["updateCheck"]["enabled"], true);
        assert_eq!(status["updateCheck"]["ttlMs"], 43200000);
        assert_eq!(status["updateCheck"]["checkedAt"], Value::Null);
        assert!(status["updateCheck"].get("reason").is_none());
        let agents = status["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 3);
        assert_eq!(agents[0]["id"], "claude");
        assert_eq!(agents[0]["version"], "2.1.351");
        assert_eq!(agents[0]["source"], "npm");
        assert_eq!(agents[0]["versionError"], Value::Null);
        assert_eq!(agents[0]["update"]["kind"], "npm");
        assert_eq!(agents[0]["update"]["package"], "@anthropic-ai/claude-code");
        assert_eq!(agents[0]["update"]["canCheck"], true);
        assert_eq!(agents[0]["update"]["latestVersion"], Value::Null);
        assert_eq!(agents[0]["update"]["updateAvailable"], Value::Null);
        assert_eq!(agents[1]["id"], "omp");
        assert_eq!(agents[1]["version"], "19.8.0");
        assert_eq!(agents[1]["source"], "vendor");
        assert_eq!(agents[1]["update"]["kind"], "self");
        assert_eq!(agents[1]["update"]["package"], Value::Null);
        assert_eq!(agents[2]["update"]["kind"], "manual");
        assert_eq!(agents[2]["update"]["canCheck"], false);
        {
            let recorded = calls.lock().unwrap();
            assert_eq!(recorded.len(), 3);
            assert_eq!(recorded[0].1, vec!["--version".to_string()]);
            assert_eq!(recorded[0].2, VERSION_TIMEOUT_MS);
        }
        let _ = status_for(&adapters, false, &home, &env, &runner).await;
        assert_eq!(calls.lock().unwrap().len(), 3);
        let _ = status_for(&adapters, true, &home, &env, &runner).await;
        assert_eq!(calls.lock().unwrap().len(), 6);

        let mut with_broken = adapters.clone();
        with_broken
            .push(json!({"id":"broken","name":"Broken","installed":true,"path":"/opt/broken"}));
        let status = status_for(&with_broken, true, &home, &env, &runner).await;
        let broken = status["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["id"] == "broken")
            .unwrap();
        assert_eq!(broken["version"], Value::Null);
        assert_eq!(broken["versionRaw"], "");
        assert_eq!(broken["versionError"], "boom message");
        assert!(broken["versionCheckedAt"].as_i64().unwrap() > 0);

        let disabled_env = env_with(&[("AGENTSPLIT_AGENT_UPDATE_CHECK", "0")]);
        let disabled = status_for(&adapters, false, &home, &disabled_env, &runner).await;
        assert_eq!(disabled["updateCheck"]["enabled"], false);
        assert_eq!(disabled["updateCheck"]["reason"], "disabled");
    }

    #[tokio::test]
    async fn check_updates_handles_npm_self_errors_cache_and_disabled() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().to_path_buf();
        let adapters = vec![
            json!({"id":"claude","name":"Claude Code","installed":true,"path":"/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"}),
            json!({"id":"omp","name":"Oh My Pi","installed":true,"path":"/home/me/.omp/bin/omp"}),
            json!({"id":"manual","name":"Manual Tool","installed":true,"path":"/opt/manual"}),
        ];
        let version_calls = AtomicUsize::new(0);
        let update_calls = AtomicUsize::new(0);
        let self_mode = AtomicUsize::new(0);
        let fake = |command: &Path, args: &[String], _timeout_ms: u64| -> RunOutcome {
            let text = command.to_string_lossy().to_string();
            if args == ["update", "--check"] {
                update_calls.fetch_add(1, AtomicOrdering::SeqCst);
                return match self_mode.load(AtomicOrdering::SeqCst) {
                    1 => RunOutcome {
                        code: 1,
                        stdout: "Update available: 1.1.108 -> 1.2.0".into(),
                        stderr: String::new(),
                        error: Some("Command failed with exit code 1".into()),
                    },
                    2 => RunOutcome {
                        code: 0,
                        stdout: "nothing useful".into(),
                        stderr: String::new(),
                        error: None,
                    },
                    _ => RunOutcome {
                        code: 0,
                        stdout: "Current version: 19.8.0\nNew version available: 19.8.1\n".into(),
                        stderr: String::new(),
                        error: None,
                    },
                };
            }
            version_calls.fetch_add(1, AtomicOrdering::SeqCst);
            let stdout = if text.contains("claude-code") {
                "2.1.351 (Claude Code)\n"
            } else if text.ends_with("omp") {
                "omp/19.8.0\n"
            } else {
                "manual 1.0.0\n"
            };
            RunOutcome {
                code: 0,
                stdout: stdout.into(),
                stderr: String::new(),
                error: None,
            }
        };
        let runner = AgentRunner::Fake(&fake);
        let npm_calls = AtomicUsize::new(0);
        let npm_fail = AtomicUsize::new(0);
        let npm_fake = |package: &str| -> Result<String, String> {
            assert_eq!(package, "@anthropic-ai/claude-code");
            npm_calls.fetch_add(1, AtomicOrdering::SeqCst);
            if npm_fail.load(AtomicOrdering::SeqCst) == 1 {
                Err("HTTP 500".into())
            } else {
                Ok("2.2.0".into())
            }
        };
        let npm_client = NpmClient::Fake(&npm_fake);
        let env: HashMap<String, String> = HashMap::new();
        let checked = check_updates_for(&adapters, false, &home, &env, &runner, &npm_client).await;
        let agents = checked["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 3);
        assert_eq!(agents[0]["update"]["latestVersion"], "2.2.0");
        assert_eq!(agents[0]["update"]["updateAvailable"], true);
        assert_eq!(agents[0]["update"]["canCheck"], true);
        assert_eq!(agents[0]["update"]["error"], Value::Null);
        assert_eq!(agents[1]["update"]["latestVersion"], "19.8.1");
        assert_eq!(agents[1]["update"]["updateAvailable"], true);
        assert_eq!(agents[1]["update"]["error"], Value::Null);
        assert_eq!(agents[2]["update"]["latestVersion"], Value::Null);
        assert_eq!(checked["updateCheck"]["enabled"], true);
        assert!(checked["updateCheck"]["checkedAt"].as_i64().unwrap() > 0);
        assert_eq!(npm_calls.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(update_calls.load(AtomicOrdering::SeqCst), 1);

        let cache_file = home.join("agent-updates.json");
        let cache: Value = serde_json::from_str(&fs::read_to_string(&cache_file).unwrap()).unwrap();
        assert_eq!(cache["version"], 1);
        assert_eq!(
            cache["entries"]["npm:@anthropic-ai/claude-code"]["latestVersion"],
            "2.2.0"
        );
        assert_eq!(cache["entries"]["self:omp"]["latestVersion"], "19.8.1");
        assert_eq!(cache["entries"]["self:omp"]["kind"], "self");

        let cached = check_updates_for(&adapters, false, &home, &env, &runner, &npm_client).await;
        assert_eq!(cached["agents"][0]["update"]["latestVersion"], "2.2.0");
        assert_eq!(cached["agents"][1]["update"]["latestVersion"], "19.8.1");
        assert_eq!(npm_calls.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(update_calls.load(AtomicOrdering::SeqCst), 1);

        npm_fail.store(1, AtomicOrdering::SeqCst);
        self_mode.store(2, AtomicOrdering::SeqCst);
        let refresh = check_updates_for(&adapters, true, &home, &env, &runner, &npm_client).await;
        assert_eq!(refresh["agents"][0]["update"]["latestVersion"], "2.2.0");
        assert_eq!(refresh["agents"][0]["update"]["error"], "HTTP 500");
        assert_eq!(refresh["agents"][1]["update"]["latestVersion"], "19.8.1");
        assert_eq!(
            refresh["agents"][1]["update"]["error"],
            "无法解析更新检查输出"
        );
        let cache: Value = serde_json::from_str(&fs::read_to_string(&cache_file).unwrap()).unwrap();
        assert_eq!(
            cache["entries"]["npm:@anthropic-ai/claude-code"]["latestVersion"],
            "2.2.0"
        );
        assert_eq!(cache["entries"]["self:omp"]["latestVersion"], "19.8.1");

        self_mode.store(1, AtomicOrdering::SeqCst);
        let parsed = check_updates_for(&adapters, true, &home, &env, &runner, &npm_client).await;
        assert_eq!(parsed["agents"][1]["update"]["latestVersion"], "1.2.0");
        assert_eq!(parsed["agents"][1]["update"]["error"], Value::Null);

        CACHE.lock().unwrap().remove(&cache_key_path(&cache_file));
        let persisted = status_for(&adapters, false, &home, &env, &runner).await;
        assert_eq!(persisted["agents"][0]["update"]["latestVersion"], "2.2.0");
        assert_eq!(persisted["agents"][1]["update"]["latestVersion"], "1.2.0");

        let temp_disabled = tempfile::tempdir().unwrap();
        let disabled_env = env_with(&[("AGENTSPLIT_AGENT_UPDATE_CHECK", "0")]);
        let npm_before = npm_calls.load(AtomicOrdering::SeqCst);
        let update_before = update_calls.load(AtomicOrdering::SeqCst);
        let disabled = check_updates_for(
            &adapters,
            false,
            temp_disabled.path(),
            &disabled_env,
            &runner,
            &npm_client,
        )
        .await;
        assert_eq!(disabled["updateCheck"]["enabled"], false);
        assert_eq!(disabled["updateCheck"]["reason"], "disabled");
        assert_eq!(
            disabled["agents"][0]["update"]["latestVersion"],
            Value::Null
        );
        assert_eq!(
            disabled["agents"][1]["update"]["latestVersion"],
            Value::Null
        );
        assert_eq!(npm_calls.load(AtomicOrdering::SeqCst), npm_before);
        assert_eq!(update_calls.load(AtomicOrdering::SeqCst), update_before);
        assert!(!temp_disabled.path().join("agent-updates.json").exists());
    }

    #[test]
    fn catalog_reports_capabilities_and_resource_support() {
        let adapters = vec![
            json!({"id":"claude","name":"Claude Code","glyph":"C","color":"#fff","command":"claude","tagline":"Anthropic","installed":true,"path":"/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"}),
            json!({"id":"omp","name":"Oh My Pi","glyph":"O","color":"#fff","command":"omp","tagline":"","installed":true,"path":"/home/me/.omp/bin/omp"}),
            json!({"id":"codex","name":"Codex","glyph":"K","color":"#fff","command":"codex","installed":false,"path":null}),
            json!({"id":"embit","name":"Embit","glyph":"E","color":"#fff","command":"embit-agent","installed":true,"path":"/opt/embit/embit-agent"}),
            json!({"id":"opencode","name":"OpenCode","glyph":"O","color":"#fff","command":"opencode","installed":true,"path":"/appdata/local/opencode/bin/opencode"}),
            json!({"id":"qodercli","name":"Qoder","glyph":"Q","color":"#fff","command":"qodercli","installed":true,"path":"/opt/qodercli"}),
        ];
        let agents = managed_agents_for_adapters(&adapters, true);
        let find = |id: &str| {
            agents
                .iter()
                .find(|agent| agent["id"] == id)
                .unwrap()
                .clone()
        };
        let claude = find("claude");
        assert_eq!(claude["installed"], true);
        assert_eq!(claude["source"], "npm");
        assert_eq!(claude["package"], "@anthropic-ai/claude-code");
        assert_eq!(claude["capabilities"]["install"], true);
        assert_eq!(claude["capabilities"]["update"], true);
        assert_eq!(claude["capabilities"]["uninstall"], true);
        assert_eq!(claude["resourceSupport"]["skills"], true);
        assert_eq!(claude["resourceSupport"]["mcp"], true);
        assert_eq!(claude["resourceSupport"]["plugins"], true);
        assert_eq!(claude["canUpdateBySelf"], false);

        let omp = find("omp");
        assert_eq!(omp["source"], "vendor");
        assert_eq!(omp["package"], Value::Null);
        assert_eq!(omp["capabilities"]["install"], false);
        assert_eq!(omp["capabilities"]["update"], true);
        assert_eq!(omp["capabilities"]["uninstall"], false);
        assert_eq!(omp["resourceSupport"]["plugins"], true);
        assert_eq!(omp["canUpdateBySelf"], true);

        let codex = find("codex");
        assert_eq!(codex["installed"], false);
        assert_eq!(codex["path"], Value::Null);
        assert_eq!(codex["source"], Value::Null);
        assert_eq!(codex["capabilities"]["install"], true);
        assert_eq!(codex["capabilities"]["update"], false);
        assert_eq!(codex["resourceSupport"]["skills"], false);
        assert_eq!(codex["resourceSupport"]["mcp"], false);
        assert_eq!(codex["resourceSupport"]["plugins"], false);

        let embit = find("embit");
        assert_eq!(embit["source"], "path");
        assert_eq!(
            embit["capabilities"],
            json!({"install": false, "update": false, "uninstall": false})
        );
        assert_eq!(
            embit["resourceSupport"],
            json!({"skills": false, "mcp": false, "plugins": false})
        );

        let opencode = find("opencode");
        assert_eq!(opencode["source"], "vendor");
        assert_eq!(opencode["package"], "opencode-ai");
        assert_eq!(opencode["capabilities"]["update"], true);
        assert_eq!(opencode["capabilities"]["uninstall"], true);
        assert_eq!(opencode["canUpdateBySelf"], true);
        assert_eq!(opencode["resourceSupport"]["skills"], true);
        assert_eq!(opencode["resourceSupport"]["mcp"], true);
        assert_eq!(opencode["resourceSupport"]["plugins"], false);

        let qoder = find("qodercli");
        assert_eq!(qoder["canUpdateBySelf"], true);
        assert_eq!(qoder["resourceSupport"]["plugins"], true);
        assert_eq!(qoder["resourceSupport"]["mcp"], false);

        let without_npm = managed_agents_for_adapters(&adapters[..1], false);
        assert_eq!(without_npm[0]["capabilities"]["install"], false);
        assert_eq!(without_npm[0]["capabilities"]["update"], false);
        assert_eq!(without_npm[0]["capabilities"]["uninstall"], false);
    }

    fn write_fake_bin(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(path).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(path, permissions).unwrap();
        }
    }

    #[tokio::test]
    async fn actions_follow_install_source_and_validate_errors() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("bin");
        let npm_path = bin.join("npm");
        write_fake_bin(&npm_path);
        let mut env: HashMap<String, String> = HashMap::new();
        env.insert("PATH".into(), bin.to_string_lossy().to_string());
        let adapters = vec![
            json!({"id":"claude","name":"Claude Code","installed":true,"path":"/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"}),
            json!({"id":"omp","name":"Oh My Pi","installed":true,"path":"/home/me/.omp/bin/omp"}),
            json!({"id":"opencode","name":"OpenCode","installed":true,"path":"/home/me/.local/bin/opencode"}),
            json!({"id":"codex","name":"Codex","installed":false,"path":null}),
            json!({"id":"embit","name":"Embit","installed":false,"path":null}),
        ];
        let calls: Mutex<Vec<(String, Vec<String>)>> = Mutex::new(Vec::new());
        let fake = |command: &Path, args: &[String], timeout_ms: u64| -> RunOutcome {
            calls
                .lock()
                .unwrap()
                .push((command.to_string_lossy().to_string(), args.to_vec()));
            assert_eq!(timeout_ms, ACTION_TIMEOUT_MS);
            RunOutcome {
                code: 0,
                stdout: "\x1b[32mupdated\x1b[0m\n\x07second line\n".into(),
                stderr: "err line".into(),
                error: None,
            }
        };
        let runner = AgentRunner::Fake(&fake);

        let updated = run_agent_action(&adapters, "claude", "update", &env, &runner)
            .await
            .unwrap();
        assert_eq!(updated["ok"], true);
        assert_eq!(updated["agentId"], "claude");
        assert_eq!(updated["action"], "update");
        assert_eq!(updated["usedNpm"], true);
        assert_eq!(updated["output"], "updated\nsecond line\n\nerr line");
        {
            let recorded = calls.lock().unwrap();
            assert_eq!(recorded[0].0, display(&npm_path));
            assert_eq!(
                recorded[0].1,
                vec![
                    "install".to_string(),
                    "-g".to_string(),
                    "@anthropic-ai/claude-code@latest".to_string()
                ]
            );
        }

        let already = run_agent_action(&adapters, "claude", "install", &env, &runner)
            .await
            .unwrap_err();
        assert_eq!(already.status.as_u16(), 409);
        assert_eq!(already.body.code.as_deref(), Some("ALREADY_INSTALLED"));

        let installed = run_agent_action(&adapters, "codex", "install", &env, &runner)
            .await
            .unwrap();
        assert_eq!(installed["usedNpm"], true);
        {
            let recorded = calls.lock().unwrap();
            assert_eq!(
                recorded.last().unwrap().1,
                vec![
                    "install".to_string(),
                    "-g".to_string(),
                    "@openai/codex@latest".to_string()
                ]
            );
        }

        let omp_update = run_agent_action(&adapters, "omp", "update", &env, &runner)
            .await
            .unwrap();
        assert_eq!(omp_update["usedNpm"], false);
        {
            let recorded = calls.lock().unwrap();
            assert_eq!(recorded.last().unwrap().0, "/home/me/.omp/bin/omp");
            assert_eq!(recorded.last().unwrap().1, vec!["update".to_string()]);
        }

        let opencode_update = run_agent_action(&adapters, "opencode", "update", &env, &runner)
            .await
            .unwrap();
        assert_eq!(opencode_update["usedNpm"], false);
        assert_eq!(
            calls.lock().unwrap().last().unwrap().1,
            vec!["upgrade".to_string()]
        );
        let _ = run_agent_action(&adapters, "opencode", "uninstall", &env, &runner)
            .await
            .unwrap();
        assert_eq!(
            calls.lock().unwrap().last().unwrap().1,
            vec!["uninstall".to_string()]
        );

        let embit_install = run_agent_action(&adapters, "embit", "install", &env, &runner)
            .await
            .unwrap_err();
        assert_eq!(
            embit_install.body.code.as_deref(),
            Some("ACTION_UNSUPPORTED")
        );

        let vendor = vec![json!({
            "id": "claude",
            "name": "Claude Code",
            "installed": true,
            "path": "/home/user/.local/bin/claude"
        })];
        let vendor_calls = AtomicUsize::new(0);
        let noop = |_command: &Path, _args: &[String], _timeout_ms: u64| -> RunOutcome {
            vendor_calls.fetch_add(1, AtomicOrdering::SeqCst);
            RunOutcome {
                code: 0,
                stdout: String::new(),
                stderr: String::new(),
                error: None,
            }
        };
        let noop_runner = AgentRunner::Fake(&noop);
        let vendor_update = run_agent_action(&vendor, "claude", "update", &env, &noop_runner)
            .await
            .unwrap_err();
        assert_eq!(
            vendor_update.body.code.as_deref(),
            Some("ACTION_UNSUPPORTED")
        );
        let vendor_uninstall = run_agent_action(&vendor, "claude", "uninstall", &env, &noop_runner)
            .await
            .unwrap_err();
        assert_eq!(
            vendor_uninstall.body.code.as_deref(),
            Some("ACTION_UNSUPPORTED")
        );
        assert_eq!(vendor_calls.load(AtomicOrdering::SeqCst), 0);

        let empty_env: HashMap<String, String> = HashMap::new();
        let no_npm = run_agent_action(&adapters, "codex", "install", &empty_env, &runner)
            .await
            .unwrap_err();
        assert_eq!(no_npm.status.as_u16(), 400);
        assert_eq!(no_npm.body.code.as_deref(), Some("NPM_UNAVAILABLE"));

        let unknown = run_agent_action(&adapters, "missing", "update", &env, &runner)
            .await
            .unwrap_err();
        assert_eq!(unknown.status.as_u16(), 404);
        assert_eq!(unknown.body.code.as_deref(), Some("UNKNOWN_AGENT"));
        let shell = run_agent_action(&adapters, "shell", "update", &env, &runner)
            .await
            .unwrap_err();
        assert_eq!(shell.body.code.as_deref(), Some("UNKNOWN_AGENT"));
        let invalid = run_agent_action(&adapters, "claude", "explode", &env, &runner)
            .await
            .unwrap_err();
        assert_eq!(invalid.body.code.as_deref(), Some("INVALID_ACTION"));

        let failing = |_command: &Path, _args: &[String], _timeout_ms: u64| -> RunOutcome {
            RunOutcome {
                code: 2,
                stdout: String::new(),
                stderr: "failed detail\n".into(),
                error: Some("Command failed with exit code 2".into()),
            }
        };
        let failing_runner = AgentRunner::Fake(&failing);
        let failure = run_agent_action(&adapters, "claude", "update", &env, &failing_runner)
            .await
            .unwrap_err();
        assert_eq!(failure.status.as_u16(), 500);
        assert_eq!(failure.body.code.as_deref(), Some("COMMAND_FAILED"));
        assert_eq!(failure.body.error, "升级 Claude Code失败：failed detail");
    }

    #[test]
    fn action_locks_and_update_cache_invalidation() {
        let first = acquire_action_lock("agent:lock-test").unwrap();
        let conflict = acquire_action_lock("agent:lock-test").unwrap_err();
        assert_eq!(conflict.status.as_u16(), 409);
        assert_eq!(conflict.body.code.as_deref(), Some("OPERATION_IN_PROGRESS"));
        drop(first);
        assert!(acquire_action_lock("agent:lock-test").is_ok());

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().to_path_buf();
        let cache_file = home.join("agent-updates.json");
        let cache = json!({
            "version": 1,
            "entries": {
                "self:omp": {"kind": "self", "package": null, "latestVersion": "9.9.9", "checkedAt": 1700000000000i64},
                "npm:@openai/codex": {"kind": "npm", "package": "@openai/codex", "latestVersion": "1.2.3", "checkedAt": 1700000000000i64}
            }
        });
        fs::write(&cache_file, serde_json::to_string_pretty(&cache).unwrap()).unwrap();
        let adapters = vec![
            json!({"id":"omp","installed":true,"path":"/home/me/.omp/bin/omp"}),
            json!({"id":"codex","installed":false,"path":null}),
        ];
        invalidate_agent_cache("omp", &home, &adapters);
        let after: Value = serde_json::from_str(&fs::read_to_string(&cache_file).unwrap()).unwrap();
        assert!(after["entries"].get("self:omp").is_none());
        assert_eq!(
            after["entries"]["npm:@openai/codex"]["latestVersion"],
            "1.2.3"
        );
        invalidate_agent_cache("codex", &home, &adapters);
        let after: Value = serde_json::from_str(&fs::read_to_string(&cache_file).unwrap()).unwrap();
        assert!(after["entries"].as_object().unwrap().is_empty());
    }
}
