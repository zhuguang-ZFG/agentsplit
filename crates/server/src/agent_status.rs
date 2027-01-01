//! Read-only status for OMP / Pi and planner provider discovery.
use crate::routes::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, UNIX_EPOCH},
};

static OMP_PROFILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("omp profile"));
static VERSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d+\.\d+\.\d+)").expect("version pattern"));
static SEMVER_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+\.\d+\.\d+").expect("semver prefix"));
static SHIM_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)%~?dp0%?\\([^"\r\n]+\.(?:js|cjs|mjs))"#).expect("shim target pattern")
});
static SHEBANG_NODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^#!.*\bnode\b").expect("shebang node"));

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

fn expand_home(value: &str) -> String {
    let text = value.trim();
    if text.is_empty() {
        return String::new();
    }
    let expanded = if text == "~" || text.starts_with("~/") || text.starts_with("~\\") {
        let rest = text[1..].trim_start_matches(['/', '\\']);
        home_dir().join(rest)
    } else {
        PathBuf::from(text)
    };
    if expanded.is_absolute() {
        expanded.to_string_lossy().to_string()
    } else {
        std::path::absolute(&expanded)
            .unwrap_or(expanded)
            .to_string_lossy()
            .to_string()
    }
}

fn read_text_capped(file: &Path, max_bytes: u64) -> Option<String> {
    let metadata = fs::metadata(file).ok()?;
    if !metadata.is_file() || metadata.len() > max_bytes {
        return None;
    }
    fs::read_to_string(file).ok()
}

fn read_json_file(file: &Path, max_bytes: u64) -> Option<Value> {
    let text = read_text_capped(file, max_bytes)?;
    serde_json::from_str(&text).ok()
}

fn is_extension_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.contains(".bak") {
        return false;
    }
    [".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".cts", ".mts"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

fn extension_file_names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            let name = entry.file_name().to_string_lossy().to_string();
            if is_extension_file(&name) {
                names.push(name);
            }
        }
    }
    names
}

fn count_extension_files(dir: &Path) -> usize {
    extension_file_names(dir).len()
}

fn count_directory_entries(dir: &Path, predicate: impl Fn(&fs::DirEntry) -> bool) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            !name.starts_with('.') && predicate(entry)
        })
        .count()
}

fn strip_yaml_comment(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut quote: Option<char> = None;
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if let Some(active) = quote {
            if ch == '\\' && active == '"' {
                index += 2;
                continue;
            }
            if ch == active {
                quote = None;
            }
            index += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            index += 1;
            continue;
        }
        if ch == '#' && (index == 0 || chars[index - 1].is_whitespace()) {
            return chars[..index].iter().collect();
        }
        index += 1;
    }
    line.to_string()
}

fn parse_yaml_scalar(raw: &str) -> String {
    let text = strip_yaml_comment(raw).trim().to_string();
    if text.is_empty() {
        return text;
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() >= 2 && chars[0] == '"' && chars[chars.len() - 1] == '"' {
        let inner: String = chars[1..chars.len() - 1].iter().collect();
        return inner.replace("\\\"", "\"").replace("\\\\", "\\");
    }
    if chars.len() >= 2 && chars[0] == '\'' && chars[chars.len() - 1] == '\'' {
        let inner: String = chars[1..chars.len() - 1].iter().collect();
        return inner.replace("''", "'");
    }
    text
}

fn parse_inline_yaml_list(raw: &str) -> Option<Vec<String>> {
    let text = strip_yaml_comment(raw).trim().to_string();
    if !text.starts_with('[') || !text.ends_with(']') {
        return None;
    }
    let inner: Vec<char> = text
        .chars()
        .skip(1)
        .take(text.chars().count() - 2)
        .collect();
    let mut items = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut index = 0usize;
    while index < inner.len() {
        let ch = inner[index];
        if let Some(active) = quote {
            current.push(ch);
            if ch == '\\' && active == '"' && index + 1 < inner.len() {
                index += 1;
                current.push(inner[index]);
            } else if ch == active {
                quote = None;
            }
            index += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            current.push(ch);
            index += 1;
            continue;
        }
        if ch == ',' {
            let value = parse_yaml_scalar(&current);
            if !value.is_empty() {
                items.push(value);
            }
            current.clear();
            index += 1;
            continue;
        }
        current.push(ch);
        index += 1;
    }
    let last = parse_yaml_scalar(&current);
    if !last.is_empty() {
        items.push(last);
    }
    Some(items)
}

fn yaml_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

fn top_level_match<'a>(lines: &[&'a str], key: &str) -> Option<(usize, &'a str)> {
    let pattern = Regex::new(&format!("^{}:\\s*(.*)$", regex::escape(key))).ok()?;
    for (index, line) in lines.iter().enumerate() {
        if let Some(captures) = pattern.captures(line)
            && let Some(rest) = captures.get(1)
        {
            return Some((index, rest.as_str()));
        }
    }
    None
}

fn indented_block<'a>(lines: &[&'a str], start: usize) -> Vec<&'a str> {
    let mut block = Vec::new();
    for line in lines.iter().skip(start + 1) {
        if line.trim().is_empty() {
            block.push(*line);
            continue;
        }
        if !line.starts_with([' ', '\t']) {
            break;
        }
        block.push(*line);
    }
    block
}

fn leading_indent(line: &str) -> usize {
    line.chars()
        .take_while(|ch| *ch == ' ' || *ch == '\t')
        .count()
}

fn parse_yaml_field(text: &str, key: &str) -> String {
    let lines = yaml_lines(text);
    let Some((_, rest)) = top_level_match(&lines, key) else {
        return String::new();
    };
    if rest.trim().is_empty() {
        return String::new();
    }
    parse_yaml_scalar(rest)
}

fn parse_yaml_map(text: &str, key: &str) -> Map<String, Value> {
    let lines = yaml_lines(text);
    let Some((index, rest)) = top_level_match(&lines, key) else {
        return Map::new();
    };
    let mut out = Map::new();
    if parse_inline_yaml_list(rest).is_some() {
        return out;
    }
    let trimmed = rest.trim();
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        let inner: String = trimmed
            .chars()
            .skip(1)
            .take(trimmed.chars().count().saturating_sub(2))
            .collect();
        let pattern = Regex::new(r"^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$").ok();
        if let Some(pattern) = pattern {
            for part in inner.split(',') {
                if let Some(captures) = pattern.captures(part) {
                    let name = captures[1].to_string();
                    let value = captures.get(2).map_or("", |value| value.as_str());
                    out.insert(name, json!(parse_yaml_scalar(value)));
                }
            }
        }
        return out;
    }
    let pattern = Regex::new(r"^[ \t]+([A-Za-z0-9_.-]+):\s*(.*)$").ok();
    let Some(pattern) = pattern else {
        return out;
    };
    let mut child_indent: Option<usize> = None;
    for line in indented_block(&lines, index) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = leading_indent(line);
        if child_indent.is_none() {
            child_indent = Some(indent);
        }
        if Some(indent) != child_indent {
            continue;
        }
        if let Some(captures) = pattern.captures(line) {
            let name = captures[1].to_string();
            let value = captures.get(2).map_or("", |value| value.as_str());
            out.insert(name, json!(parse_yaml_scalar(value)));
        }
    }
    out
}

fn parse_yaml_list(text: &str, key: &str) -> Vec<String> {
    let lines = yaml_lines(text);
    let Some((index, rest)) = top_level_match(&lines, key) else {
        return Vec::new();
    };
    let trimmed = rest.trim();
    if trimmed.starts_with('[') {
        return parse_inline_yaml_list(trimmed).unwrap_or_default();
    }
    let pattern = Regex::new(r"^[ \t]+-\s*(.*)$").ok();
    let Some(pattern) = pattern else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for line in indented_block(&lines, index) {
        if let Some(captures) = pattern.captures(line) {
            let value = parse_yaml_scalar(captures.get(1).map_or("", |value| value.as_str()));
            if !value.is_empty() {
                items.push(value);
            }
        }
    }
    items
}

struct OmpConfig {
    model_roles: Map<String, Value>,
    default_model: String,
    default_thinking_level: String,
    theme_name: String,
    providers: Map<String, Value>,
    extensions: Vec<String>,
    disabled_extensions: Vec<String>,
}

fn parse_omp_config(text: &str) -> OmpConfig {
    if text.trim().is_empty() {
        return OmpConfig {
            model_roles: Map::new(),
            default_model: String::new(),
            default_thinking_level: String::new(),
            theme_name: String::new(),
            providers: Map::new(),
            extensions: Vec::new(),
            disabled_extensions: Vec::new(),
        };
    }
    let model_roles = parse_yaml_map(text, "modelRoles");
    let default_model = parse_yaml_field(text, "defaultModel");
    let theme_scalar = parse_yaml_field(text, "theme");
    let theme_map = parse_yaml_map(text, "theme");
    let theme_name = if !theme_scalar.is_empty() {
        theme_scalar
    } else {
        ["dark", "light"]
            .iter()
            .find_map(|key| {
                theme_map
                    .get(*key)
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_default()
    };
    OmpConfig {
        model_roles,
        default_model,
        default_thinking_level: parse_yaml_field(text, "defaultThinkingLevel"),
        theme_name,
        providers: parse_yaml_map(text, "providers"),
        extensions: parse_yaml_list(text, "extensions"),
        disabled_extensions: parse_yaml_list(text, "disabledExtensions"),
    }
}

fn omp_profile_name() -> String {
    env_value("OMP_PROFILE")
        .map(|value| value.trim().to_string())
        .filter(|value| OMP_PROFILE_RE.is_match(value))
        .unwrap_or_default()
}

fn config_dir_for(agent: &str) -> PathBuf {
    let coding_dir = env_value("PI_CODING_AGENT_DIR")
        .map(|value| expand_home(&value))
        .unwrap_or_default();
    if agent == "omp" {
        let profile = omp_profile_name();
        if !profile.is_empty() {
            return home_dir()
                .join(".omp")
                .join("profiles")
                .join(profile)
                .join("agent");
        }
        if !coding_dir.is_empty() {
            return PathBuf::from(coding_dir);
        }
        return home_dir().join(".omp").join("agent");
    }
    if !coding_dir.is_empty() {
        return PathBuf::from(coding_dir);
    }
    home_dir().join(".pi").join("agent")
}

fn has_herdr_extension(agent_id: &str, project_path: Option<&Path>) -> bool {
    let config_dir = config_dir_for(agent_id);
    if agent_id == "pi" {
        return config_dir
            .join("extensions")
            .join("herdr-agent-state.ts")
            .exists();
    }
    if agent_id == "omp" {
        let config_text =
            read_text_capped(&config_dir.join("config.yml"), 512 * 1024).unwrap_or_default();
        let config = parse_omp_config(&config_text);
        let project_config = project_path
            .map(|path| {
                let text = read_text_capped(&path.join(".omp").join("config.yml"), 512 * 1024)
                    .unwrap_or_default();
                parse_omp_config(&text)
            })
            .unwrap_or_else(|| parse_omp_config(""));
        let local = extension_file_names(&config_dir.join("extensions"));
        let candidates: Vec<String> = local
            .into_iter()
            .chain(config.extensions.iter().cloned())
            .chain(project_config.extensions.iter().cloned())
            .map(|entry| entry.replace('\\', "/"))
            .collect();
        let active = candidates
            .iter()
            .any(|entry| entry.to_lowercase().contains("herdr-omp-agent-state"));
        if !active {
            return false;
        }
        let disabled = |list: &[String]| {
            list.iter()
                .any(|entry| entry.to_lowercase().contains("herdr-omp-agent-state"))
        };
        return !disabled(&config.disabled_extensions)
            && !disabled(&project_config.disabled_extensions);
    }
    false
}

fn has_agentsplit_extension(agent_id: &str) -> bool {
    config_dir_for(agent_id)
        .join("extensions")
        .join("agentsplit-state-extension.ts")
        .exists()
}

struct McpCount {
    total: usize,
    active: usize,
    disabled: usize,
}

fn mcp_server_count(config_dir: &Path, project_path: &Path) -> McpCount {
    let mut servers: HashSet<String> = HashSet::new();
    let mut disabled: HashSet<String> = HashSet::new();
    for file in [
        config_dir.join("mcp.json"),
        project_path.join(".omp").join("mcp.json"),
    ] {
        let Some(doc) = read_json_file(&file, 2 * 1024 * 1024) else {
            continue;
        };
        if let Some(object) = doc.as_object() {
            if let Some(mcp_servers) = object.get("mcpServers").and_then(Value::as_object) {
                for name in mcp_servers.keys() {
                    servers.insert(name.clone());
                }
            }
            if let Some(list) = object.get("disabledServers").and_then(Value::as_array) {
                for name in list {
                    if let Some(name) = name.as_str() {
                        disabled.insert(name.to_string());
                    }
                }
            }
        }
    }
    let active = servers
        .iter()
        .filter(|name| !disabled.contains(*name))
        .count();
    McpCount {
        total: servers.len(),
        active,
        disabled: servers.len() - active,
    }
}

fn lsp_server_count(config_dir: &Path) -> usize {
    let Some(doc) = read_json_file(&config_dir.join("lsp.json"), 2 * 1024 * 1024) else {
        return 0;
    };
    let Some(servers) = doc.get("servers") else {
        return 0;
    };
    if let Some(list) = servers.as_array() {
        return list.len();
    }
    if let Some(object) = servers.as_object() {
        return object.len();
    }
    0
}

fn omp_profile_list() -> Vec<String> {
    let Ok(entries) = fs::read_dir(home_dir().join(".omp").join("profiles")) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

static OMP_VERSION_CACHE: LazyLock<Mutex<HashMap<String, Option<String>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

async fn detect_omp_version(executable: &str, root: &Path) -> Option<String> {
    let metadata = fs::metadata(executable).ok()?;
    let mtime_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    let key = format!("{executable}|{mtime_ms}|{}", metadata.len());
    if let Ok(cache) = OMP_VERSION_CACHE.lock()
        && let Some(cached) = cache.get(&key)
    {
        return cached.clone();
    }
    let version = if cfg!(windows) && !executable.to_ascii_lowercase().ends_with(".exe") {
        None
    } else {
        let args: Vec<String> = vec!["--version".into()];
        match tokio::time::timeout(
            Duration::from_millis(1500),
            crate::process::capture(executable, &args, root, None, 5),
        )
        .await
        {
            Ok(Ok(captured)) if captured.code == 0 => VERSION_RE
                .captures(&captured.stdout)
                .and_then(|captures| captures.get(1))
                .map(|value| value.as_str().to_string()),
            _ => None,
        }
    };
    if let Ok(mut cache) = OMP_VERSION_CACHE.lock() {
        let prefix = format!("{executable}|");
        cache.retain(|existing, _| existing == &key || !existing.starts_with(&prefix));
        cache.insert(key, version.clone());
    }
    version
}

fn same_directory(left: &Path, right: &Path) -> bool {
    let left = std::path::absolute(left).unwrap_or_else(|_| left.to_path_buf());
    let right = std::path::absolute(right).unwrap_or_else(|_| right.to_path_buf());
    if cfg!(windows) {
        left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
    } else {
        left == right
    }
}

fn non_empty(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn resolve_executable(raw: Option<&str>) -> Option<PathBuf> {
    let raw = raw.map(str::trim).filter(|value| !value.is_empty())?;
    let path = PathBuf::from(raw);
    Some(std::path::absolute(&path).unwrap_or(path))
}

fn describe_pi(executable_raw: Option<&str>, project_path: &Path) -> Value {
    let project_text = project_path.to_string_lossy().to_string();
    let Some(executable) = resolve_executable(executable_raw) else {
        return json!({
            "installed": false,
            "id": "pi",
            "name": "Pi",
            "projectPath": project_text,
            "herdrExtension": false,
        });
    };
    let config_dir = config_dir_for("pi");
    let mut candidates = vec![config_dir.clone()];
    if let Some(parent) = executable.parent().and_then(Path::parent) {
        candidates.push(parent.to_path_buf());
    }
    let mut version: Option<String> = None;
    for dir in &candidates {
        if let Some(current) = read_text_capped(&dir.join("install").join("current-version"), 128) {
            let trimmed = current.trim();
            if SEMVER_PREFIX_RE.is_match(trimmed) {
                version = trimmed.split_whitespace().next().map(str::to_string);
                break;
            }
        }
    }
    if version.is_none()
        && let Some(package) = read_json_file(&config_dir.join("package.json"), 128 * 1024)
    {
        version = non_empty(package.get("version"));
    }
    let settings_file = config_dir.join("settings.json");
    let settings = read_json_file(&settings_file, 2 * 1024 * 1024).unwrap_or(Value::Null);
    let auth =
        read_json_file(&config_dir.join("auth.json"), 2 * 1024 * 1024).unwrap_or(Value::Null);
    let provider = non_empty(settings.get("defaultProvider"));
    let model = non_empty(settings.get("defaultModel"));
    let packages = settings
        .get("packages")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let local_extensions = count_extension_files(&config_dir.join("extensions"));
    let credential_providers = auth.as_object().map_or(0, serde_json::Map::len);
    let herdr_extension = has_herdr_extension("pi", None);
    let mcp = mcp_server_count(&config_dir, project_path);
    let model_label = match (provider.as_deref(), model.as_deref()) {
        (Some(provider), Some(model)) if !provider.is_empty() && !model.is_empty() => {
            Some(format!("{provider}/{model}"))
        }
        (_, Some(model)) if !model.is_empty() => Some(model.to_string()),
        (Some(provider), _) if !provider.is_empty() => Some(provider.to_string()),
        _ => None,
    };
    let executable_text = executable.to_string_lossy().to_string();
    let config_text = config_dir.to_string_lossy().to_string();
    json!({
        "installed": true,
        "id": "pi",
        "name": "Pi",
        "path": executable_text,
        "version": version,
        "projectPath": project_text,
        "configDir": config_text,
        "configExists": settings_file.exists(),
        "modelLabel": model_label,
        "provider": provider,
        "model": model,
        "credentialsPresent": credential_providers > 0,
        "credentialProviders": credential_providers,
        "extensionCount": packages + local_extensions,
        "extensionPackages": packages,
        "localExtensions": local_extensions,
        "herdrExtension": herdr_extension,
        "mcpServers": mcp.active,
        "mcpTotal": mcp.total,
        "isHomeDir": same_directory(project_path, &home_dir()),
    })
}

fn configured_extension_count(config_dir: &Path, configured: &[String]) -> usize {
    let local_names: HashSet<String> = extension_file_names(&config_dir.join("extensions"))
        .into_iter()
        .map(|name| name.to_lowercase())
        .collect();
    let mut seen = HashSet::new();
    let mut extra = 0usize;
    for entry in configured {
        let normalized = entry.trim();
        if normalized.is_empty() {
            continue;
        }
        let key = normalized.to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        let base = normalized
            .replace('\\', "/")
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_lowercase();
        if !local_names.contains(&base) {
            extra += 1;
        }
    }
    extra
}

fn build_omp_description(executable: &Path, project_path: &Path, version: Option<String>) -> Value {
    let config_dir = config_dir_for("omp");
    let config_file = config_dir.join("config.yml");
    let project_config_file = project_path.join(".omp").join("config.yml");
    let global_text = read_text_capped(&config_file, 512 * 1024).unwrap_or_default();
    let project_text = read_text_capped(&project_config_file, 512 * 1024).unwrap_or_default();
    let global_config = parse_omp_config(&global_text);
    let project_config = parse_omp_config(&project_text);

    let mut model_roles = global_config.model_roles.clone();
    for (key, value) in &project_config.model_roles {
        model_roles.insert(key.clone(), value.clone());
    }
    let model_label = model_roles
        .get("default")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            (!project_config.default_model.is_empty()).then(|| project_config.default_model.clone())
        })
        .or_else(|| {
            (!global_config.default_model.is_empty()).then(|| global_config.default_model.clone())
        });

    let mut configured_extensions: Vec<String> = Vec::new();
    let mut seen_extensions: HashSet<String> = HashSet::new();
    for entry in global_config
        .extensions
        .iter()
        .chain(project_config.extensions.iter())
    {
        if seen_extensions.insert(entry.clone()) {
            configured_extensions.push(entry.clone());
        }
    }
    let mut disabled_extensions: Vec<String> = Vec::new();
    let mut seen_disabled: HashSet<String> = HashSet::new();
    for entry in global_config
        .disabled_extensions
        .iter()
        .chain(project_config.disabled_extensions.iter())
    {
        if seen_disabled.insert(entry.clone()) {
            disabled_extensions.push(entry.clone());
        }
    }
    let local_extensions = count_extension_files(&config_dir.join("extensions"));
    let configured_extra = configured_extension_count(&config_dir, &configured_extensions);
    let herdr_extension = has_herdr_extension("omp", Some(project_path));
    let mcp = mcp_server_count(&config_dir, project_path);
    let models_present =
        config_dir.join("models.yml").exists() || config_dir.join("models.json").exists();
    let profiles = omp_profile_list();
    let profile_name = omp_profile_name();
    let profile = if profile_name.is_empty() {
        "default".to_string()
    } else {
        profile_name.clone()
    };
    let profile_source = if !profile_name.is_empty() {
        "OMP_PROFILE"
    } else if env_value("PI_CODING_AGENT_DIR").is_some() {
        "PI_CODING_AGENT_DIR"
    } else {
        "default"
    };
    let project_config_exists = project_config_file.exists();
    let default_thinking_level = if !project_config.default_thinking_level.is_empty() {
        Some(project_config.default_thinking_level.clone())
    } else if !global_config.default_thinking_level.is_empty() {
        Some(global_config.default_thinking_level.clone())
    } else {
        None
    };
    let theme_name = if !project_config.theme_name.is_empty() {
        Some(project_config.theme_name.clone())
    } else if !global_config.theme_name.is_empty() {
        Some(global_config.theme_name.clone())
    } else {
        None
    };
    let mut provider_names: HashSet<&str> = HashSet::new();
    for key in global_config
        .providers
        .keys()
        .chain(project_config.providers.keys())
    {
        provider_names.insert(key.as_str());
    }
    let agents_count = count_directory_entries(&config_dir.join("agents"), |entry| {
        entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
            && entry
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".md")
    });
    let builtin_agents_count =
        count_directory_entries(&config_dir.join("agents-builtin"), |entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
                && entry
                    .file_name()
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with(".md")
        });
    let hooks_count = count_directory_entries(&config_dir.join("hooks"), |entry| {
        entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
    });
    json!({
        "installed": true,
        "id": "omp",
        "name": "Oh My Pi",
        "path": executable.to_string_lossy(),
        "version": version,
        "projectPath": project_path.to_string_lossy(),
        "configDir": config_dir.to_string_lossy(),
        "configFile": config_file.to_string_lossy(),
        "configExists": config_file.exists(),
        "profile": profile,
        "profileSource": profile_source,
        "profiles": profiles,
        "projectConfigExists": project_config_exists,
        "projectConfigFile": project_config_file.to_string_lossy(),
        "modelLabel": model_label,
        "modelRoles": Value::Object(model_roles.clone()),
        "modelRoleCount": model_roles.len(),
        "defaultThinkingLevel": default_thinking_level,
        "themeName": theme_name,
        "providersCount": provider_names.len(),
        "modelsPresent": models_present,
        "extensionCount": local_extensions + configured_extra,
        "localExtensions": local_extensions,
        "configuredExtensions": configured_extensions,
        "disabledExtensions": disabled_extensions,
        "herdrExtension": herdr_extension,
        "agentSplitExtension": has_agentsplit_extension("omp"),
        "stateChannelMode": if herdr_extension { "bridge" } else { "full" },
        "mcpServers": mcp.active,
        "mcpTotal": mcp.total,
        "mcpDisabled": mcp.disabled,
        "lspServers": lsp_server_count(&config_dir),
        "skillsCount": count_directory_entries(&config_dir.join("skills"), |_| true),
        "agentsCount": agents_count,
        "builtinAgentsCount": builtin_agents_count,
        "hooksCount": hooks_count,
        "isHomeDir": same_directory(project_path, &home_dir()),
    })
}

async fn describe_omp(executable_raw: Option<&str>, project_path: &Path) -> Value {
    let project_text = project_path.to_string_lossy().to_string();
    let Some(executable) = resolve_executable(executable_raw) else {
        return json!({
            "installed": false,
            "id": "omp",
            "name": "Oh My Pi",
            "projectPath": project_text,
            "herdrExtension": false,
        });
    };
    let executable_text = executable.to_string_lossy().to_string();
    let version = detect_omp_version(&executable_text, project_path).await;
    build_omp_description(&executable, project_path, version)
}

fn is_file(path: &Path) -> bool {
    path.is_file()
}

fn is_node_script(file: &Path) -> bool {
    let lower = file
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(lower.as_str(), "js" | "cjs" | "mjs") {
        return true;
    }
    let Ok(bytes) = fs::read(file) else {
        return false;
    };
    let head = &bytes[..bytes.len().min(64)];
    let text = String::from_utf8_lossy(head);
    let line = text.split('\n').next().unwrap_or("");
    SHEBANG_NODE_RE.is_match(line)
}

fn resolve_shim_target(file: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(file).ok()?;
    let captures = SHIM_TARGET_RE.captures(&text)?;
    let relative = captures.get(1)?.as_str().replace('/', "\\");
    let target = file.parent()?.join(relative);
    let target = std::path::absolute(&target).unwrap_or(target);
    is_file(&target).then_some(target)
}

fn invocation_valid(file: &Path) -> bool {
    if !is_file(file) {
        return false;
    }
    if is_node_script(file) {
        return true;
    }
    if cfg!(windows) {
        let lower = file
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(lower.as_str(), "cmd" | "bat") {
            return resolve_shim_target(file).is_some();
        }
    }
    true
}

fn find_executable_in_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let extensions = if cfg!(windows) {
        ["exe", "cmd", "bat", ""]
    } else {
        ["", "", "", ""]
    };
    for directory in std::env::split_paths(&path) {
        for extension in extensions {
            let candidate = if extension.is_empty() {
                directory.join(name)
            } else {
                directory.join(format!("{name}.{extension}"))
            };
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn natural_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    let mut left_chars = left.chars().peekable();
    let mut right_chars = right.chars().peekable();
    loop {
        match (left_chars.peek().copied(), right_chars.peek().copied()) {
            (Some(a), Some(b)) if a.is_ascii_digit() && b.is_ascii_digit() => {
                let mut a_num = String::new();
                while let Some(ch) = left_chars.peek().copied().filter(char::is_ascii_digit) {
                    a_num.push(ch);
                    left_chars.next();
                }
                let mut b_num = String::new();
                while let Some(ch) = right_chars.peek().copied().filter(char::is_ascii_digit) {
                    b_num.push(ch);
                    right_chars.next();
                }
                let a_trimmed = a_num.trim_start_matches('0');
                let b_trimmed = b_num.trim_start_matches('0');
                let order = a_trimmed
                    .len()
                    .cmp(&b_trimmed.len())
                    .then_with(|| a_trimmed.cmp(b_trimmed));
                if order != std::cmp::Ordering::Equal {
                    return order;
                }
            }
            (Some(a), Some(b)) => {
                left_chars.next();
                right_chars.next();
                let order = a.cmp(&b);
                if order != std::cmp::Ordering::Equal {
                    return order;
                }
            }
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, None) => return std::cmp::Ordering::Equal,
        }
    }
}

struct ExternalResolution {
    display_name: &'static str,
    source: String,
}

fn workbuddy_candidates() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(value) = env_value("AGENTSPLIT_WORKBUDDY_CLI") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    for name in ["codebuddy", "cbc"] {
        if let Some(found) = find_executable_in_path(name) {
            candidates.push(found);
        }
    }
    if cfg!(windows) {
        let mut roots: Vec<PathBuf> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for key in ["ProgramFiles", "ProgramW6432"] {
            if let Some(value) = env_value(key) {
                let root = PathBuf::from(value);
                if seen.insert(root.to_string_lossy().to_lowercase()) {
                    roots.push(root);
                }
            }
        }
        if let Some(local) = env_value("LOCALAPPDATA") {
            let root = PathBuf::from(local).join("Programs");
            if seen.insert(root.to_string_lossy().to_lowercase()) {
                roots.push(root);
            }
        }
        for root in roots {
            let versions_dir = root.join("WorkBuddyAI").join("versions");
            let mut versions: Vec<String> = fs::read_dir(&versions_dir)
                .map(|entries| {
                    entries
                        .flatten()
                        .map(|entry| entry.file_name().to_string_lossy().to_string())
                        .collect()
                })
                .unwrap_or_default();
            versions.sort_by(|left, right| natural_cmp(right, left));
            for version in versions {
                candidates.push(
                    versions_dir
                        .join(version)
                        .join("resources")
                        .join("app.asar.unpacked")
                        .join("cli")
                        .join("bin")
                        .join("codebuddy"),
                );
            }
            candidates.push(
                root.join("WorkBuddyAI")
                    .join("resources")
                    .join("app.asar.unpacked")
                    .join("cli")
                    .join("bin")
                    .join("codebuddy"),
            );
        }
    }
    candidates
}

fn resolve_workbuddy() -> Result<ExternalResolution, (String, String)> {
    for candidate in workbuddy_candidates() {
        if invocation_valid(&candidate) {
            return Ok(ExternalResolution {
                display_name: "WorkBuddy AI (CodeBuddy CLI)",
                source: candidate.to_string_lossy().to_string(),
            });
        }
    }
    Err((
        "未找到 WorkBuddy AI 的 CodeBuddy CLI".to_string(),
        "请安装 WorkBuddy AI，或设置 AGENTSPLIT_WORKBUDDY_CLI 指向 codebuddy 入口（.../cli/bin/codebuddy）。"
            .to_string(),
    ))
}

fn copy_if_changed(source: &Path, target: &Path) {
    let Ok(source_stat) = fs::metadata(source) else {
        return;
    };
    let target_stat = fs::metadata(target).ok();
    if let Some(target_stat) = target_stat {
        let target_mtime = target_stat
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok());
        let source_mtime = source_stat
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok());
        if target_stat.len() == source_stat.len()
            && target_mtime.is_some()
            && source_mtime.is_some()
            && target_mtime >= source_mtime
        {
            return;
        }
    }
    if let Some(parent) = target.parent()
        && fs::create_dir_all(parent).is_err()
    {
        return;
    }
    let _ = fs::copy(source, target);
}

fn materialize_zcode_runtime(config_dir: &Path) -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let root = env_value("ProgramFiles")
        .or_else(|| env_value("ProgramW6432"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Program Files"))
        .join("ZCode")
        .join("resources");
    let script = root.join("glm").join("zcode.cjs");
    if !is_file(&script) {
        return None;
    }
    let runtime_dir = config_dir.join("agent-runtimes").join("zcode");
    let target_script = runtime_dir.join("zcode.cjs");
    copy_if_changed(&script, &target_script);
    let provider = root
        .join("config")
        .join("provider")
        .join("zcode-builtin.json");
    if is_file(&provider) {
        copy_if_changed(
            &provider,
            &runtime_dir.join("provider").join("zcode-builtin.json"),
        );
    }
    is_file(&target_script).then_some(script)
}

fn resolve_zcode(config_dir: &Path) -> Result<ExternalResolution, (String, String)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(value) = env_value("AGENTSPLIT_ZCODE_CLI") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(found) = find_executable_in_path("zcode") {
        candidates.push(found);
    }
    for candidate in candidates {
        if invocation_valid(&candidate) {
            return Ok(ExternalResolution {
                display_name: "ZCode CLI",
                source: candidate.to_string_lossy().to_string(),
            });
        }
    }
    if let Some(source) = materialize_zcode_runtime(config_dir) {
        return Ok(ExternalResolution {
            display_name: "ZCode CLI",
            source: source.to_string_lossy().to_string(),
        });
    }
    Err((
        "未找到 ZCode CLI（zcode.cjs 或 zcode 命令）".to_string(),
        "请安装 ZCode 桌面版，或设置 AGENTSPLIT_ZCODE_CLI 指向 zcode.cjs / zcode 可执行文件。"
            .to_string(),
    ))
}

pub(crate) fn describe_external_agents(config_dir: &Path) -> Value {
    let mut result = Map::new();
    let workbuddy = match resolve_workbuddy() {
        Ok(resolved) => json!({
            "available": true,
            "displayName": resolved.display_name,
            "source": resolved.source,
        }),
        Err((error, hint)) => json!({"available": false, "error": error, "hint": hint}),
    };
    result.insert("workbuddy".into(), workbuddy);
    let zcode = match resolve_zcode(config_dir) {
        Ok(resolved) => json!({
            "available": true,
            "displayName": resolved.display_name,
            "source": resolved.source,
        }),
        Err((error, hint)) => json!({"available": false, "error": error, "hint": hint}),
    };
    result.insert("zcode".into(), zcode);
    Value::Object(result)
}

fn planner_status(config_dir: &Path) -> Value {
    let all = describe_external_agents(config_dir);
    let default_provider =
        env_value("AGENTSPLIT_LLM_PLANNER").unwrap_or_else(|| "workbuddy".to_string());
    let mut providers = Map::new();
    for name in ["workbuddy", "zcode"] {
        providers.insert(
            name.to_string(),
            all.get(name)
                .cloned()
                .unwrap_or_else(|| json!({"available": false})),
        );
    }
    json!({
        "defaultProvider": default_provider,
        "providers": Value::Object(providers),
    })
}

fn adapter_executable(state: &AppState, id: &str) -> Option<String> {
    let catalog = state.catalog();
    let adapters = catalog.get("adapters")?.as_array()?;
    let adapter = adapters
        .iter()
        .find(|adapter| adapter.get("id") == Some(&json!(id)))?;
    adapter
        .get("path")
        .and_then(Value::as_str)
        .or_else(|| adapter.get("executablePath").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
) -> Option<ApiResult<Output>> {
    if !["/api/planner/status", "/api/omp/status", "/api/pi/status"].contains(&path) {
        return None;
    }
    Some(handle_inner(state, method, path, query).await)
}

async fn handle_inner(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
) -> ApiResult<Output> {
    if method != Method::GET {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    if path == "/api/planner/status" {
        return Ok(ok(planner_status(&state.config.home)));
    }
    let raw = query.get("path").map(String::as_str).unwrap_or("");
    let resolved = agentsplit_projects::resolve_directory(
        if raw.is_empty() { "" } else { raw },
        &state.config.cwd,
    )?;
    let target = PathBuf::from(agentsplit_projects::display_path(&resolved));
    let value = if path == "/api/omp/status" {
        let executable = adapter_executable(state, "omp");
        describe_omp(executable.as_deref(), &target).await
    } else {
        let executable = adapter_executable(state, "pi");
        describe_pi(executable.as_deref(), &target)
    };
    Ok(ok(value))
}
