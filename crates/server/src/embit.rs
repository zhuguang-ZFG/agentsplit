//! Embit project configuration, credentials, diagnostics and model endpoint checks.
//!
//! Legacy reference: `src/embit.js` and the Embit routes in `src/features/magpie-routes.js`.
use crate::routes::Query;
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    fs,
    future::Future,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

const PROVIDER_TYPES: &[&str] = &["openai", "openai_responses", "kimi", "anthropic"];
const MAX_CREDENTIAL_BYTES: u64 = 128 * 1024;
const CREDENTIAL_ENTROPY: &str = "Embit.credentials.v1";
const RUNTIME_LAYOUTS: &[&str] = &["embit", "kimi-code"];
const DEFAULT_MAGPIE_URL: &str = "http://127.0.0.1:3425";
const MODEL_RESPONSE_LIMIT: usize = 1024 * 1024;
const MAX_SESSION_INDEX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SESSION_INDEX_READ: u64 = 512 * 1024;
static SESSION_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.:-]{1,200}$").expect("embit session id pattern"));

static MODEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9_.@+:/\[\]][A-Za-z0-9_.@+:/\[\]-]{0,199}$")
        .expect("embit model pattern")
});
static API_KEY_ENV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z_][A-Z0-9_]{1,60}$").expect("embit key env pattern"));
static CREDENTIAL_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z_][A-Z0-9_]*$").expect("embit credential key pattern"));
static BASE64_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9+/]+={0,2}$").expect("base64 pattern"));
static TOML_TABLE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*\[{1,2}[^\[\]]+\]{1,2}\s*(?:#.*)?$").expect("toml header pattern")
});
static TOML_SECTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*\[([^\[\]]+)\]\s*(?:#.*)?$").expect("toml section pattern"));
static DEFAULT_MODEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*default_model\s*=").expect("default model pattern"));
static IDF_INCLUDE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)\binclude\s*\(\s*"?(?:\$ENV\{IDF_PATH\}|\$\{IDF_PATH\})[\\/]tools[\\/]cmake[\\/]project\.cmake"?\s*\)"#,
    )
    .expect("idf include pattern")
});
static PROJECT_DECL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\bproject\s*\(\s*(?:"([^"\r\n]+)"|([^\s)]+))"#).expect("project declaration")
});
static CMAKE_CACHE_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^IDF_TARGET(?::[^=\r\n]+)?=([^\s\r\n]+)").expect("cmake cache target")
});
static SDKCONFIG_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^CONFIG_IDF_TARGET="([^"\r\n]+)""#).expect("sdkconfig target")
});
static VERSION_NUMBER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"v?(\d+\.\d+(?:\.\d+)?)").expect("idf version pattern"));
static MINOR_VERSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d+\.\d+)").expect("minor version pattern"));
static PYTHON_ENV_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^idf[^/\\]+_env$").expect("python env name pattern"));
static SERIAL_PORT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^COM\d{1,3}$").expect("serial port pattern"));
static ESP32_RISCV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^esp32(c2|c3|c5|c6|h2|h4|p4)").expect("esp32 riscv pattern"));
static UNIX_SERIAL_DEV_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:ttyUSB|ttyACM|ttyAMA|ttyS\d|cu\.usb|tty\.usb)").expect("serial device pattern")
});
static MUTATION_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn env_value<'a>(env: &'a HashMap<String, String>, key: &str) -> &'a str {
    env.get(key).map(String::as_str).unwrap_or("")
}

fn env_truthy(env: &HashMap<String, String>, key: &str) -> bool {
    env.get(key).is_some_and(|value| !value.is_empty())
}

fn env_snapshot() -> HashMap<String, String> {
    std::env::vars().collect()
}

fn home_dir() -> PathBuf {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .ok()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn display(path: &Path) -> String {
    crate::state::display_path(path)
}

fn resolve_path(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|v| v != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn project_home(executable: &Path, cwd: &Path, env: &HashMap<String, String>) -> PathBuf {
    crate::mcp_injection::embit_project_home(executable, &display(cwd), env)
}

fn index_link_count(path: &Path, metadata: &fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.nlink()
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = metadata;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        match std::process::Command::new("fsutil")
            .args(["hardlink", "list"])
            .arg(path)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter(|line| !line.trim().is_empty())
                .count() as u64,
            _ => 0,
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (path, metadata);
        1
    }
}

pub(crate) fn read_embit_sessions(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    limit: usize,
) -> Vec<Value> {
    if executable.as_os_str().is_empty() {
        return Vec::new();
    }
    let project_path = if cwd.as_os_str().is_empty() {
        resolve_path(Path::new("."))
    } else {
        resolve_path(cwd)
    };
    let project = project_home(executable, &project_path, env);
    let file = project.join("session_index.jsonl");
    let Ok(stat) = fs::symlink_metadata(&file) else {
        return Vec::new();
    };
    if !stat.is_file()
        || stat.file_type().is_symlink()
        || index_link_count(&file, &stat) != 1
        || stat.len() > MAX_SESSION_INDEX_BYTES
    {
        return Vec::new();
    }
    let mut partial_first_line = false;
    let text = if stat.len() <= MAX_SESSION_INDEX_READ {
        match fs::read(&file) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) => return Vec::new(),
        }
    } else {
        let Ok(mut handle) = fs::File::open(&file) else {
            return Vec::new();
        };
        let start = stat.len() - MAX_SESSION_INDEX_READ;
        let mut previous = [0u8; 1];
        if handle.seek(SeekFrom::Start(start - 1)).is_err()
            || handle.read_exact(&mut previous).is_err()
        {
            return Vec::new();
        }
        partial_first_line = previous[0] != b'\n';
        let mut buffer = vec![0u8; MAX_SESSION_INDEX_READ as usize];
        let Ok(bytes) = handle.read(&mut buffer) else {
            return Vec::new();
        };
        buffer.truncate(bytes);
        String::from_utf8_lossy(&buffer).into_owned()
    };
    let mut lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    if partial_first_line && !lines.is_empty() {
        lines.remove(0);
    }
    let project_key = comparable_path_key(&display(&project_path));
    let mut seen = HashSet::new();
    let mut sessions = Vec::new();
    let max = if limit == 0 { 20 } else { limit.clamp(1, 200) };
    for line in lines.iter().rev() {
        if sessions.len() >= max {
            break;
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(session_id) = entry.get("sessionId").and_then(Value::as_str) else {
            continue;
        };
        let session_id = session_id.trim();
        if !SESSION_ID_RE.is_match(session_id) || seen.contains(session_id) {
            continue;
        }
        let work_dir = entry.get("workDir").and_then(Value::as_str).unwrap_or("");
        if work_dir.is_empty() || comparable_path_key(work_dir) != project_key {
            continue;
        }
        seen.insert(session_id.to_string());
        let session_dir = entry
            .get("sessionDir")
            .and_then(Value::as_str)
            .filter(|value| {
                Path::new(value).is_absolute()
                    || (cfg!(windows) && (value.starts_with('/') || value.starts_with('\\')))
            })
            .map(str::to_string);
        let updated_at = session_dir
            .as_deref()
            .and_then(|dir| fs::metadata(dir).ok())
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        sessions.push(json!({
            "sessionId": session_id,
            "sessionDir": session_dir,
            "workDir": work_dir,
            "clientKind": entry.get("clientKind").and_then(Value::as_str),
            "updatedAt": updated_at
        }));
    }
    sessions
}

fn agent_root(executable: &Path) -> PathBuf {
    crate::mcp_injection::resolve_embit_root(executable).unwrap_or_else(|| {
        resolve_path(executable)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default()
    })
}

fn state_root(agent_root: &Path, project_path: &Path, env: &HashMap<String, String>) -> PathBuf {
    let raw = env_value(env, "EMBIT_HOME");
    let base = if raw.is_empty() {
        agent_root.join(".embit")
    } else {
        PathBuf::from(raw)
    };
    resolve_path(&project_path.join(base))
}

fn has_url_scheme(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    let mut index = 1;
    while index < bytes.len()
        && (bytes[index].is_ascii_alphanumeric() || matches!(bytes[index], b'+' | b'.' | b'-'))
    {
        index += 1;
    }
    bytes[index..].starts_with(b"://")
}

fn strip_http_scheme(value: &str) -> &str {
    if value.len() >= 7 && value[..7].eq_ignore_ascii_case("http://") {
        &value[7..]
    } else if value.len() >= 8 && value[..8].eq_ignore_ascii_case("https://") {
        &value[8..]
    } else {
        value
    }
}

fn resolve_magpie_url_for_env(env: &HashMap<String, String>) -> String {
    let explicit = env_value(env, "AGENTSPLIT_MAGPIE_URL").trim();
    if !explicit.is_empty() {
        let normalized = if has_url_scheme(explicit) {
            explicit.to_string()
        } else {
            format!("http://{explicit}")
        };
        return normalized.trim_end_matches('/').to_string();
    }
    let addr = env_value(env, "MAGPIE_ADDR").trim();
    if !addr.is_empty() {
        let mut text = strip_http_scheme(addr);
        if text.starts_with("0.0.0.0:") {
            text = &text["0.0.0.0".len()..];
            let normalized = format!("127.0.0.1{text}");
            return format!("http://{normalized}")
                .trim_end_matches('/')
                .to_string();
        }
        if text.starts_with("[::]:") {
            let rest = &text["[::]".len()..];
            return format!("http://127.0.0.1{rest}")
                .trim_end_matches('/')
                .to_string();
        }
        return format!("http://{text}").trim_end_matches('/').to_string();
    }
    DEFAULT_MAGPIE_URL.to_string()
}

fn url_origin(url: &url::Url) -> Option<(String, String, Option<u16>)> {
    Some((
        url.scheme().to_string(),
        url.host_str()?.to_ascii_lowercase(),
        url.port_or_known_default(),
    ))
}

fn is_magpie_base_url(base_url: &str, env: &HashMap<String, String>) -> bool {
    if base_url.is_empty() {
        return false;
    }
    let Ok(target) = url::Url::parse(base_url) else {
        return false;
    };
    let Ok(magpie) = url::Url::parse(&resolve_magpie_url_for_env(env)) else {
        return false;
    };
    url_origin(&target).is_some() && url_origin(&target) == url_origin(&magpie)
}

fn within_directory(root: &Path, candidate: &Path) -> bool {
    candidate.starts_with(root)
}

fn read_project_file(project_root: &Path, relative: &str, max_bytes: u64) -> Option<String> {
    let root = fs::canonicalize(project_root).ok()?;
    let candidate = root.join(relative);
    if !within_directory(&root, &candidate) {
        return None;
    }
    let real = fs::canonicalize(&candidate).ok()?;
    if !within_directory(&root, &real) {
        return None;
    }
    let metadata = fs::metadata(&real).ok()?;
    if !metadata.is_file() || metadata.len() > max_bytes {
        return None;
    }
    fs::read_to_string(&real).ok()
}

fn without_cmake_comments(source: &str) -> String {
    // Strip CMake bracket comments and line comments outside quoted strings.
    let chars: Vec<char> = source.chars().collect();
    let mut uncommented = String::with_capacity(source.len());
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '#' && chars.get(index + 1) == Some(&'[') {
            let mut cursor = index + 2;
            let mut equals = 0;
            while chars.get(cursor) == Some(&'=') {
                equals += 1;
                cursor += 1;
            }
            if chars.get(cursor) == Some(&'[') {
                let mut close = String::from("]");
                for _ in 0..equals {
                    close.push('=');
                }
                close.push(']');
                let close_chars: Vec<char> = close.chars().collect();
                let remaining: Vec<char> = chars[cursor + 1..].to_vec();
                if let Some(position) = remaining
                    .windows(close_chars.len())
                    .position(|window| window == close_chars.as_slice())
                {
                    index = cursor + 1 + position + close_chars.len();
                    continue;
                }
            }
        }
        uncommented.push(chars[index]);
        index += 1;
    }
    let mut quoted = false;
    let mut output = String::with_capacity(uncommented.len());
    let mut iter = uncommented.chars().peekable();
    while let Some(ch) = iter.next() {
        if ch == '\\' && quoted {
            output.push(ch);
            if let Some(next) = iter.next() {
                output.push(next);
            }
        } else if ch == '"' {
            quoted = !quoted;
            output.push(ch);
        } else if ch == '#' && !quoted {
            for next in iter.by_ref() {
                if next == '\n' {
                    output.push('\n');
                    break;
                }
            }
        } else {
            output.push(ch);
        }
    }
    output
}

fn inspect_embit_project(project_path: &Path) -> Value {
    let root = resolve_path(project_path);
    let base_name = root
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut result = json!({
        "profile": "unknown",
        "name": base_name,
        "manifest": Value::Null,
    });
    let Ok(metadata) = fs::metadata(&root) else {
        return result;
    };
    if !metadata.is_dir() {
        return result;
    }
    let manifest_text = read_project_file(&root, "CMakeLists.txt", 1024 * 1024);
    let source = without_cmake_comments(manifest_text.as_deref().unwrap_or(""));
    let idf_include = IDF_INCLUDE_RE.is_match(&source);
    let declaration = PROJECT_DECL_RE.captures(&source);
    let declared = declaration.as_ref().and_then(|captures| {
        captures
            .get(1)
            .or_else(|| captures.get(2))
            .map(|matched| matched.as_str().to_string())
    });
    if let Some(name) = declared.as_ref()
        && !name.contains('$')
    {
        result["name"] = json!(name);
    }
    if idf_include && declaration.is_some() {
        result["profile"] = json!("esp-idf");
    }
    result["manifest"] = if manifest_text.is_none() {
        Value::Null
    } else {
        json!(display(&root.join("CMakeLists.txt")))
    };
    let mut targets: Vec<(String, String)> = Vec::new();
    for relative in ["sdkconfig", "build/CMakeCache.txt", "sdkconfig.defaults"] {
        let Some(text) = read_project_file(&root, relative, 1024 * 1024) else {
            continue;
        };
        let pattern = if relative.ends_with("CMakeCache.txt") {
            &CMAKE_CACHE_TARGET_RE
        } else {
            &SDKCONFIG_TARGET_RE
        };
        if let Some(captures) = pattern.captures(&text)
            && let Some(matched) = captures.get(1)
        {
            targets.push((matched.as_str().to_string(), relative.to_string()));
        }
    }
    if !targets.is_empty() {
        result["target"] = json!(targets[0].0);
        result["targetSource"] = json!(targets[0].1);
        let configured: Vec<&(String, String)> = targets
            .iter()
            .filter(|(_, source)| source != "sdkconfig.defaults")
            .collect();
        let distinct: HashSet<&str> = configured
            .iter()
            .map(|(target, _)| target.as_str())
            .collect();
        if distinct.len() > 1 {
            result["targetConflicts"] = json!(
                configured
                    .iter()
                    .map(|(target, source)| json!({"target": target, "source": source}))
                    .collect::<Vec<_>>()
            );
        }
    }
    result
}

fn read_gateway_summary(state_root: &Path) -> Option<Value> {
    let data =
        crate::mcp_injection::read_json_file(&state_root.join("gateway-client.json"), 128 * 1024)?;
    let object = data.as_object()?;
    let url_text = object.get("url").and_then(Value::as_str)?;
    let parsed = url::Url::parse(url_text).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        (None, _) => return None,
    };
    let tunneled = object.get("sshTunnel").is_some_and(js_truthy);
    let fallbacks = object
        .get("fallbacks")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Some(json!({
        "configured": true,
        "host": host,
        "tunneled": tunneled,
        "fallbacks": fallbacks,
    }))
}

fn embit_project_mcp_configured(project_home: &Path) -> bool {
    let Some(data) =
        crate::mcp_injection::read_json_file(&project_home.join("mcp.json"), 128 * 1024)
    else {
        return false;
    };
    data.get("mcpServers")
        .filter(|servers| servers.is_object())
        .and_then(|servers| servers.get("embit"))
        .is_some_and(js_truthy)
}

#[derive(Clone)]
struct EmbitConfig {
    initialized: bool,
    config_file: Option<PathBuf>,
    default_model_key: Option<String>,
    model: Option<String>,
    provider_type: Option<String>,
    base_url: Option<String>,
    api_key_env: Option<String>,
    uses_magpie: bool,
    model_configured: bool,
}

fn toml_to_json(value: &toml::Value) -> Value {
    match value {
        toml::Value::String(text) => Value::String(text.clone()),
        toml::Value::Integer(number) => json!(number),
        toml::Value::Float(number) => json!(number),
        toml::Value::Boolean(flag) => Value::Bool(*flag),
        toml::Value::Datetime(datetime) => Value::String(datetime.to_string()),
        toml::Value::Array(items) => Value::Array(items.iter().map(toml_to_json).collect()),
        toml::Value::Table(table) => {
            let mut map = Map::new();
            for (key, item) in table {
                map.insert(key.clone(), toml_to_json(item));
            }
            Value::Object(map)
        }
    }
}

fn regex_string_field(text: &str, key: &str) -> Option<String> {
    let pattern = format!(r#"(?m)^\s*{}\s*=\s*"([^"]*)""#, regex::escape(key));
    Regex::new(&pattern)
        .ok()
        .and_then(|regex| regex.captures(text))
        .and_then(|captures| captures.get(1))
        .map(|matched| matched.as_str().to_string())
}

pub(crate) fn embit_project_model(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> Option<String> {
    let config = read_embit_config(executable, cwd, env);
    if !config.initialized {
        return None;
    }
    config.model.filter(|model| !model.trim().is_empty())
}

pub(crate) fn needs_init(executable: &Path, cwd: &Path, env: &HashMap<String, String>) -> bool {
    project_home(executable, cwd, env)
        .join("config.toml")
        .try_exists()
        .is_ok_and(|exists| !exists)
}

pub(crate) async fn prepare_launch(
    state: &AppState,
    body: &Value,
    options: &mut agentsplit_terminal::SpawnOptions,
) -> ApiResult<()> {
    let executable = adapter_embit_executable(state)
        .ok_or_else(|| ApiError::new(400, "EMBIT_UNAVAILABLE", "未检测到 Embit 可执行文件"))?;
    let cwd = &options.cwd;
    let env = env_snapshot();
    let lock = file_lock(&project_home(&executable, cwd, &env).join("config.toml"));
    let _guard = lock.lock().await;
    if let Some(model) = json_path_field(body, "magpieModel") {
        let request = ConfigRequest {
            model: Some(model),
            base_url: None,
            provider_type: Some("openai"),
            api_key_env: Some("EMBIT_API_KEY"),
        };
        if needs_init(&executable, cwd, &env) {
            let values = validate_embit_config_values(&env, &request)?;
            options.env.insert("EMBIT_MODEL".into(), values.model);
            options.env.insert("EMBIT_BASE_URL".into(), values.base_url);
        } else {
            configure_embit_project(&executable, cwd, &env, &request)?;
        }
        options.magpie_model = Some(model.to_owned());
        options.env.insert(
            "EMBIT_API_KEY".into(),
            crate::magpie_manager::resolve_api_key_for(&env),
        );
    } else if needs_init(&executable, cwd, &env) {
        let defaults = crate::settings::normalize_settings(
            &state.read_store("settings.json", json!({})).await?,
        );
        let preset = &defaults["embitDefault"];
        if let (Some(model), Some(url)) = (
            json_path_field(preset, "model"),
            json_path_field(preset, "baseUrl"),
        ) {
            let request = InitializeRequest {
                model: Some(model),
                base_url: Some(url),
                provider_type: json_path_field(preset, "providerType"),
                api_key_env: json_path_field(preset, "apiKeyEnv"),
                api_key: "",
                credential_source_project: json_path_field(preset, "sourceProject").unwrap_or(""),
                credential_store: None,
            };
            if initialize_and_configure_embit_project(
                &executable,
                cwd,
                &env,
                &request,
                InitRunner::Default,
            )
            .await
            .is_err()
            {
                state.log("warn", "无法应用 Embit 默认配置，保留交互式初始化");
            }
        }
    }
    Ok(())
}

pub(crate) fn embit_magpie_runtime_env(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> Option<(String, String)> {
    let config = read_embit_config(executable, cwd, env);
    if !config.initialized || !config.uses_magpie {
        return None;
    }
    let key_name = config
        .api_key_env
        .as_deref()
        .filter(|name| API_KEY_ENV_RE.is_match(name))
        .unwrap_or("EMBIT_API_KEY")
        .to_string();
    Some((key_name, crate::magpie_manager::resolve_api_key_for(env)))
}

fn read_embit_config(executable: &Path, cwd: &Path, env: &HashMap<String, String>) -> EmbitConfig {
    let project_path = resolve_path(cwd);
    let home = project_home(executable, &project_path, env);
    let config_file = home.join("config.toml");
    let mut text: Option<String> = None;
    if let Ok(metadata) = fs::metadata(&config_file)
        && metadata.is_file()
        && metadata.len() <= 512 * 1024
        && let Ok(content) = fs::read_to_string(&config_file)
    {
        text = Some(content);
    }
    let Some(text) = text else {
        return EmbitConfig {
            initialized: false,
            config_file: Some(config_file),
            default_model_key: None,
            model: None,
            provider_type: None,
            base_url: None,
            api_key_env: None,
            uses_magpie: false,
            model_configured: false,
        };
    };
    let parsed = toml::from_str::<toml::Value>(&text)
        .ok()
        .map(|value| toml_to_json(&value));
    let default_model_key = parsed
        .as_ref()
        .and_then(|value| value.get("default_model"))
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .map(str::to_string)
        .or_else(|| {
            Regex::new(r#"(?m)^\s*default_model\s*=\s*"([^"]+)""#)
                .ok()
                .and_then(|regex| regex.captures(&text))
                .and_then(|captures| captures.get(1))
                .map(|matched| matched.as_str().to_string())
        });
    let model_block = default_model_key
        .as_deref()
        .and_then(|key| {
            parsed
                .as_ref()
                .and_then(|value| value.get("models"))
                .and_then(|models| models.get(key))
        })
        .filter(|value| value.is_object());
    let provider_key = model_block
        .and_then(|block| block.get("provider"))
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .unwrap_or("embit");
    let provider_block = parsed
        .as_ref()
        .and_then(|value| value.get("providers"))
        .and_then(|providers| {
            providers
                .get(provider_key)
                .or_else(|| providers.get("embit"))
        })
        .filter(|value| value.is_object());
    let model = model_block
        .and_then(|block| block.get("model"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| regex_string_field(&text, "model"));
    let provider_type = provider_block
        .and_then(|block| block.get("type"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| regex_string_field(&text, "type"));
    let base_url = provider_block
        .and_then(|block| block.get("base_url"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| regex_string_field(&text, "base_url"));
    let api_key_env = provider_block
        .and_then(|block| block.get("api_key_env"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| regex_string_field(&text, "api_key_env"));
    let uses_magpie = base_url
        .as_deref()
        .is_some_and(|url| is_magpie_base_url(url, env));
    EmbitConfig {
        initialized: true,
        config_file: Some(config_file),
        default_model_key: default_model_key.clone(),
        model,
        provider_type,
        base_url,
        api_key_env,
        uses_magpie,
        model_configured: default_model_key.is_some(),
    }
}

struct EmbitRuntimeInfo {
    layout: Option<&'static str>,
    dir: Option<PathBuf>,
    engine_present: bool,
    engine_version: Option<String>,
}

fn embit_runtime_info(root: &Path) -> EmbitRuntimeInfo {
    for layout in RUNTIME_LAYOUTS {
        let dir = root.join("runtime").join(layout);
        let main = dir.join("dist").join("main.mjs");
        let meta =
            crate::mcp_injection::read_json_file(&dir.join("embit-runtime.json"), 256 * 1024);
        if !dir.exists() && !main.exists() && meta.is_none() {
            continue;
        }
        let engine_version = meta
            .as_ref()
            .and_then(|value| value.get("engineVersion"))
            .and_then(Value::as_str)
            .map(str::to_string);
        return EmbitRuntimeInfo {
            layout: Some(layout),
            dir: Some(dir),
            engine_present: main.exists(),
            engine_version,
        };
    }
    EmbitRuntimeInfo {
        layout: None,
        dir: None,
        engine_present: false,
        engine_version: None,
    }
}

fn read_package_version(dir: &Path) -> Option<String> {
    crate::mcp_injection::read_json_file(&dir.join("package.json"), 256 * 1024).and_then(|value| {
        value
            .get("version")
            .and_then(Value::as_str)
            .filter(|version| !version.is_empty())
            .map(str::to_string)
    })
}

fn node_executable_name() -> &'static str {
    if cfg!(windows) { "node.exe" } else { "node" }
}

// --- Credential store ---

fn invalid_credentials() -> ApiError {
    ApiError::new(
        400,
        "INVALID_CREDENTIALS",
        "Embit 凭据文件不合法或无法解锁（保持原文件不变）",
    )
}

fn lock_key(file: &Path) -> String {
    let text = display(&resolve_path(file));
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn file_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = lock_key(path);
    let mut locks = MUTATION_LOCKS
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    locks
        .entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

async fn with_file_lock<T, F, Fut>(path: &Path, operation: F) -> T
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = T>,
{
    let lock = file_lock(path);
    let _guard = lock.lock().await;
    operation().await
}

fn hard_link_count(metadata: &fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.nlink()
    }
    // Windows std exposes no stable link-count accessor; symlink and reparse
    // checks below still guard the credential path on that platform.
    #[cfg(not(unix))]
    {
        let _ = metadata;
        1
    }
}

fn validate_credential_data(value: &Value) -> Option<Map<String, Value>> {
    let object = value.as_object()?;
    for (name, entry) in object {
        if !CREDENTIAL_KEY_RE.is_match(name) || !entry.is_string() {
            return None;
        }
    }
    Some(object.clone())
}

async fn run_windows_dpapi(input_base64: &str, action: &str) -> Result<String, String> {
    if !cfg!(windows) || !matches!(action, "Protect" | "Unprotect") {
        return Err("Windows DPAPI credential protection is unavailable.".to_string());
    }
    let script = format!(
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $entropy = [Text.Encoding]::UTF8.GetBytes('{CREDENTIAL_ENTROPY}'); $result = [Security.Cryptography.ProtectedData]::{action}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))"
    );
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:/Windows".to_string());
    let powershell = PathBuf::from(root)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let args: Vec<String> = vec![
        "-NoLogo".into(),
        "-NoProfile".into(),
        "-NonInteractive".into(),
        "-Command".into(),
        script,
    ];
    let captured = crate::process::capture(
        &powershell.to_string_lossy(),
        &args,
        Path::new("."),
        Some(input_base64),
        15,
    )
    .await;
    let failure =
        || "Windows DPAPI credential operation failed; the existing file has been preserved.";
    let output = match captured {
        Ok(value)
            if value.code == 0
                && value.stdout.len() <= 256 * 1024
                && !value.stdout.trim().is_empty() =>
        {
            value.stdout.trim().to_string()
        }
        _ => return Err(failure().to_string()),
    };
    if !BASE64_RE.is_match(&output) {
        return Err(failure().to_string());
    }
    Ok(output)
}

async fn protect_credential_value(value: &str) -> Result<String, String> {
    let encoded = crate::secret_store::encode_base64(value.as_bytes());
    run_windows_dpapi(&encoded, "Protect").await
}

async fn unprotect_credential_value(ciphertext: &str) -> Result<String, String> {
    let encoded = run_windows_dpapi(ciphertext, "Unprotect").await?;
    let bytes = crate::secret_store::decode_base64(&encoded)
        .ok_or_else(|| "invalid dpapi payload".to_string())?;
    String::from_utf8(bytes).map_err(|_| "invalid utf-8 payload".to_string())
}

struct CredentialStore {
    data: Option<Map<String, Value>>,
    source: Option<&'static str>,
}

impl CredentialStore {
    fn failed() -> Self {
        Self {
            data: None,
            source: None,
        }
    }
}

async fn read_credential_store(home: &Path, strict: bool) -> ApiResult<CredentialStore> {
    let file = home.join("credentials.json");
    let metadata = match fs::symlink_metadata(&file) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CredentialStore {
                data: Some(Map::new()),
                source: Some("missing"),
            });
        }
        Err(_) => {
            if strict {
                return Err(ApiError::new(
                    400,
                    "INVALID_CREDENTIALS",
                    "Embit 凭据文件不可读",
                ));
            }
            return Ok(CredentialStore::failed());
        }
    };
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || hard_link_count(&metadata) != 1
        || metadata.len() > MAX_CREDENTIAL_BYTES
    {
        if strict {
            return Err(invalid_credentials());
        }
        return Ok(CredentialStore::failed());
    }
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(_) => {
            if strict {
                return Err(ApiError::new(
                    400,
                    "INVALID_CREDENTIALS",
                    "Embit 凭据文件不可读",
                ));
            }
            return Ok(CredentialStore::failed());
        }
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => {
            if strict {
                return Err(ApiError::new(
                    400,
                    "INVALID_CREDENTIALS",
                    "Embit 凭据文件不是合法 JSON",
                ));
            }
            return Ok(CredentialStore::failed());
        }
    };
    let Some(object) = parsed.as_object() else {
        if strict {
            return Err(invalid_credentials());
        }
        return Ok(CredentialStore::failed());
    };
    if object.contains_key("storage") {
        let valid_envelope = object.get("storage").and_then(Value::as_str) == Some("windows-dpapi")
            && object
                .get("schemaVersion")
                .is_some_and(|value| value.as_u64() == Some(1) || value.as_f64() == Some(1.0))
            && object
                .get("ciphertext")
                .and_then(Value::as_str)
                .is_some_and(|ciphertext| BASE64_RE.is_match(ciphertext));
        if !valid_envelope {
            if strict {
                return Err(invalid_credentials());
            }
            return Ok(CredentialStore::failed());
        }
        let ciphertext = object
            .get("ciphertext")
            .and_then(Value::as_str)
            .unwrap_or("");
        let plain = match unprotect_credential_value(ciphertext).await {
            Ok(plain) => plain,
            Err(_) => {
                if strict {
                    return Err(invalid_credentials());
                }
                return Ok(CredentialStore::failed());
            }
        };
        let decoded: Value = match serde_json::from_str(&plain) {
            Ok(value) => value,
            Err(_) => {
                if strict {
                    return Err(invalid_credentials());
                }
                return Ok(CredentialStore::failed());
            }
        };
        let Some(data) = validate_credential_data(&decoded) else {
            if strict {
                return Err(invalid_credentials());
            }
            return Ok(CredentialStore::failed());
        };
        return Ok(CredentialStore {
            data: Some(data),
            source: Some("windows-dpapi"),
        });
    }
    let Some(data) = validate_credential_data(&parsed) else {
        if strict {
            return Err(invalid_credentials());
        }
        return Ok(CredentialStore::failed());
    };
    Ok(CredentialStore {
        data: Some(data),
        source: Some("local-file"),
    })
}

fn resolve_credential_store(
    existing_source: Option<&str>,
    explicit: Option<&str>,
) -> ApiResult<&'static str> {
    if let Some(choice) = explicit.filter(|value| !value.is_empty()) {
        match choice {
            "file" => return Ok("file"),
            "windows-dpapi" => {
                if !cfg!(windows) {
                    return Err(ApiError::new(
                        400,
                        "INVALID_CREDENTIAL_STORE",
                        "Windows DPAPI 仅在 Windows 上可用",
                    ));
                }
                return Ok("windows-dpapi");
            }
            _ => {
                return Err(ApiError::new(
                    400,
                    "INVALID_CREDENTIAL_STORE",
                    "不支持的 Embit 凭据存储类型",
                ));
            }
        }
    }
    match existing_source {
        Some("local-file") => Ok("local-file"),
        Some("windows-dpapi") => Ok("windows-dpapi"),
        _ if cfg!(windows) => Ok("windows-dpapi"),
        _ => Ok("file"),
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

fn write_credential_file(file: &Path, payload: &Value) -> Result<(), String> {
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(payload).map_err(|e| e.to_string())?
    );
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temporary = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        file.to_string_lossy(),
        std::process::id(),
        &random[..12]
    ));
    let result: Result<(), std::io::Error> = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut handle = options.open(&temporary)?;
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

async fn write_credential_store(
    home: &Path,
    store: &Map<String, Value>,
    storage: &str,
) -> ApiResult<()> {
    let file = home.join("credentials.json");
    let keys: Vec<&String> = store
        .iter()
        .filter_map(|(key, value)| {
            (CREDENTIAL_KEY_RE.is_match(key) && value.as_str().is_some_and(|text| !text.is_empty()))
                .then_some(key)
        })
        .collect();
    match fs::symlink_metadata(home) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(ApiError::new(
                    400,
                    "INVALID_CREDENTIALS",
                    "Credential directory must be a real directory.",
                ));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            return Err(ApiError::new(
                400,
                "INVALID_CREDENTIALS",
                "Credential directory is invalid.",
            ));
        }
    }
    if keys.is_empty() {
        if let Err(error) = fs::remove_file(&file)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(ApiError::new(
                500,
                "CREDENTIAL_WRITE_FAILED",
                format!("写入 Embit 凭据失败：{error}"),
            ));
        }
        return Ok(());
    }
    fs::create_dir_all(home).map_err(|error| {
        ApiError::new(
            500,
            "CREDENTIAL_WRITE_FAILED",
            format!("写入 Embit 凭据失败：{error}"),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(home, fs::Permissions::from_mode(0o700));
    }
    match fs::symlink_metadata(home) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(ApiError::new(
                400,
                "INVALID_CREDENTIALS",
                "Embit 凭据目录不合法",
            ));
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(ApiError::new(
                400,
                "INVALID_CREDENTIALS",
                "Embit 凭据目录不合法",
            ));
        }
        _ => {}
    }
    let mut values = Map::new();
    for key in &keys {
        if let Some(value) = store.get(*key) {
            values.insert((*key).clone(), value.clone());
        }
    }
    let payload = if storage == "windows-dpapi" {
        let serialized = serde_json::to_string(&Value::Object(values)).map_err(|error| {
            ApiError::new(
                500,
                "CREDENTIAL_WRITE_FAILED",
                format!("写入 Embit 凭据失败：{error}"),
            )
        })?;
        let protected = protect_credential_value(&serialized)
            .await
            .map_err(|message| {
                ApiError::new(
                    500,
                    "CREDENTIAL_WRITE_FAILED",
                    format!("写入 Embit 凭据失败：{message}"),
                )
            })?;
        json!({
            "schemaVersion": 1,
            "storage": "windows-dpapi",
            "ciphertext": protected,
        })
    } else {
        Value::Object(values)
    };
    write_credential_file(&file, &payload).map_err(|message| {
        ApiError::new(
            500,
            "CREDENTIAL_WRITE_FAILED",
            format!("写入 Embit 凭据失败：{message}"),
        )
    })
}

struct LocalCredentialState {
    present: bool,
    source: Option<&'static str>,
    error: bool,
}

async fn local_credential_state(home: &Path, api_key_env: &str) -> LocalCredentialState {
    if !API_KEY_ENV_RE.is_match(api_key_env) {
        return LocalCredentialState {
            present: false,
            source: None,
            error: false,
        };
    }
    let store = read_credential_store(home, false).await;
    let Ok(store) = store else {
        return LocalCredentialState {
            present: false,
            source: None,
            error: true,
        };
    };
    let Some(data) = store.data else {
        return LocalCredentialState {
            present: false,
            source: None,
            error: true,
        };
    };
    let present = data
        .get(api_key_env)
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty());
    LocalCredentialState {
        present,
        source: if present { store.source } else { None },
        error: false,
    }
}

async fn describe_embit(
    executable: Option<&Path>,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> Value {
    let project_path = resolve_path(cwd);
    let Some(executable) = executable else {
        return json!({
            "installed": false,
            "name": "Embit",
            "projectPath": display(&project_path),
            "initialized": false,
        });
    };
    let executable = resolve_path(executable);
    let root = agent_root(&executable);
    let runtime = embit_runtime_info(&root);
    let version = read_package_version(&root).or_else(|| {
        runtime
            .dir
            .as_ref()
            .and_then(|dir| read_package_version(dir))
    });
    let config = read_embit_config(&executable, &project_path, env);
    let model_env = env_truthy(env, "EMBIT_MODEL");
    let base_url_env = env_truthy(env, "EMBIT_BASE_URL");
    let api_key_env = config
        .api_key_env
        .as_deref()
        .filter(|name| API_KEY_ENV_RE.is_match(name))
        .unwrap_or("EMBIT_API_KEY");
    let env_key_present = env_truthy(env, api_key_env);
    let home = config
        .config_file
        .as_ref()
        .and_then(|file| file.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| project_home(&executable, &project_path, env));
    let state = state_root(&root, &project_path, env);
    let local_key = if env_key_present {
        LocalCredentialState {
            present: false,
            source: None,
            error: false,
        }
    } else {
        local_credential_state(&home, api_key_env).await
    };
    let local_source = local_key.source;
    let api_key_present = env_key_present || local_key.present;
    let model_ready = config
        .model
        .as_deref()
        .is_some_and(|value| !value.is_empty())
        && config
            .provider_type
            .as_deref()
            .is_some_and(|value| !value.is_empty())
        && config
            .base_url
            .as_deref()
            .is_some_and(|value| !value.is_empty());
    let managed_model = config.default_model_key.as_deref() == Some("embit-default");
    let launch_ready = config.initialized
        && config.default_model_key.is_some()
        && (!managed_model || (model_ready && api_key_present));
    let gateway = read_gateway_summary(&state);
    let mcp_configured = embit_project_mcp_configured(&home);
    let agent_present = root.join("agents").join("embedded.md").exists();
    let node_present = (env_truthy(env, "EMBIT_NODE")
        && Path::new(env_value(env, "EMBIT_NODE")).exists())
        || root.join("tools").join(node_executable_name()).exists();
    let gateway_host = gateway
        .as_ref()
        .and_then(|value| value.get("host"))
        .cloned()
        .unwrap_or(Value::Null);
    let gateway_tunneled = gateway
        .as_ref()
        .and_then(|value| value.get("tunneled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let gateway_fallbacks = gateway
        .as_ref()
        .and_then(|value| value.get("fallbacks"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    json!({
        "installed": true,
        "name": "Embit",
        "path": display(&executable),
        "root": display(&root),
        "version": version,
        "engineVersion": runtime.engine_version,
        "enginePresent": runtime.engine_present,
        "runtimeLayout": runtime.layout,
        "agentPresent": agent_present,
        "nodePresent": node_present,
        "projectPath": display(&project_path),
        "projectInfo": inspect_embit_project(&project_path),
        "configHome": display(&home),
        "configFile": config.config_file.as_ref().map(|path| display(path)),
        "initialized": config.initialized,
        "modelConfigured": config.model_configured,
        "modelReady": model_ready,
        "managedModel": managed_model,
        "launchReady": launch_ready,
        "defaultModelKey": config.default_model_key,
        "model": config.model,
        "providerType": config.provider_type,
        "baseUrl": config.base_url,
        "apiKeyEnv": api_key_env,
        "usesMagpie": config.uses_magpie,
        "apiKeyPresent": api_key_present,
        "apiKeySource": if env_key_present { "environment" } else { local_source.unwrap_or("missing") },
        "credentialStore": if env_key_present { Value::Null } else { json!(local_source) },
        "credentialError": local_key.error,
        "mcpConfigured": mcp_configured,
        "gatewayConfigured": gateway.is_some(),
        "gatewayHost": gateway_host,
        "gatewayTunneled": gateway_tunneled,
        "gatewayFallbacks": gateway_fallbacks,
        "modelEnvConfigured": model_env && base_url_env,
        "modelEnvMismatch": model_env != base_url_env,
    })
}

// --- Config validation and TOML editing ---

struct EmbitConfigValues {
    model: String,
    base_url: String,
    provider: String,
    api_key_env: String,
}

struct ConfigRequest<'a> {
    model: Option<&'a str>,
    base_url: Option<&'a str>,
    provider_type: Option<&'a str>,
    api_key_env: Option<&'a str>,
}

fn validate_embit_config_values(
    env: &HashMap<String, String>,
    request: &ConfigRequest<'_>,
) -> ApiResult<EmbitConfigValues> {
    let model = request.model.unwrap_or("").trim().to_string();
    if !MODEL_RE.is_match(&model) {
        return Err(ApiError::new(400, "INVALID_MODEL", "模型 ID 不合法"));
    }
    let base_url = match request.base_url {
        Some(raw) => raw.trim().to_string(),
        None => format!(
            "{}/v1",
            resolve_magpie_url_for_env(env).trim_end_matches('/')
        ),
    };
    let parsed = url::Url::parse(&base_url)
        .map_err(|_| ApiError::new(400, "INVALID_BASE_URL", "Base URL 不合法"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(ApiError::new(
            400,
            "INVALID_BASE_URL",
            "Base URL 必须是 HTTP(S) 地址且不能包含凭据",
        ));
    }
    let provider = match request.provider_type {
        Some(value) if !value.is_empty() => value.trim().to_string(),
        _ => "openai".to_string(),
    };
    if !PROVIDER_TYPES.contains(&provider.as_str()) {
        return Err(ApiError::new(
            400,
            "INVALID_PROVIDER",
            "不支持的 Embit provider 类型",
        ));
    }
    let raw_key_env = match request.api_key_env {
        Some(value) if !value.is_empty() => value,
        _ => "EMBIT_API_KEY",
    };
    let api_key_env = raw_key_env.trim().to_string();
    if !API_KEY_ENV_RE.is_match(&api_key_env) {
        return Err(ApiError::new(
            400,
            "INVALID_KEY_ENV",
            "API Key 环境变量名不合法",
        ));
    }
    Ok(EmbitConfigValues {
        model,
        base_url,
        provider,
        api_key_env,
    })
}

fn validate_embit_api_key(api_key: &str) -> ApiResult<String> {
    let clean = api_key.trim();
    if clean.is_empty()
        || clean.encode_utf16().count() > 4096
        || clean
            .chars()
            .any(|ch| (ch as u32) <= 0x1f || (ch as u32) == 0x7f)
    {
        return Err(ApiError::new(
            400,
            "INVALID_API_KEY",
            "API Key 不能为空且不能包含控制字符",
        ));
    }
    Ok(clean.to_string())
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn split_toml_inline_comment(line: &str) -> (&str, &str) {
    let mut quote: Option<char> = None;
    let mut iter = line.char_indices().peekable();
    while let Some((index, ch)) = iter.next() {
        if let Some(active) = quote {
            if ch == '\\' && active == '"' {
                iter.next();
                continue;
            }
            if ch == active {
                quote = None;
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch == '#' {
            return (&line[..index], &line[index..]);
        }
    }
    (line, "")
}

fn normalized_lines(text: &str) -> Vec<String> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
        .collect()
}

fn is_toml_table_header(line: &str) -> bool {
    TOML_TABLE_HEADER_RE.is_match(line)
}

fn toml_section_name(line: &str) -> Option<String> {
    TOML_SECTION_RE
        .captures(line)
        .and_then(|captures| captures.get(1))
        .map(|matched| matched.as_str().trim().to_string())
}

fn upsert_toml_section(
    text: &str,
    section: &str,
    pairs: &[(&str, String)],
    extra_pairs: &[(&str, String)],
) -> String {
    let mut lines = normalized_lines(text);
    let header = format!("[{section}]");
    let header_index = lines
        .iter()
        .position(|line| toml_section_name(line).as_deref() == Some(section));
    let Some(header_index) = header_index else {
        while lines.last().is_some_and(String::is_empty) {
            lines.pop();
        }
        lines.push(String::new());
        lines.push(header);
        for (key, value) in pairs.iter().chain(extra_pairs.iter()) {
            lines.push(format!("{key} = {value}"));
        }
        lines.push(String::new());
        return lines.join("\n");
    };
    let mut end = lines.len();
    for (index, line) in lines.iter().enumerate().skip(header_index + 1) {
        if is_toml_table_header(line) {
            end = index;
            break;
        }
    }
    for (key, value) in pairs {
        let pattern =
            Regex::new(&format!(r"^\s*{}\s*=", regex::escape(key))).expect("toml key pattern");
        let mut replaced = false;
        for line in lines.iter_mut().take(end).skip(header_index + 1) {
            if pattern.is_match(line) {
                let (_, comment) = split_toml_inline_comment(line);
                let comment = comment.to_string();
                *line = if comment.is_empty() {
                    format!("{key} = {value}")
                } else {
                    format!("{key} = {value} {comment}")
                };
                replaced = true;
                break;
            }
        }
        if !replaced {
            lines.insert(end, format!("{key} = {value}"));
            end += 1;
        }
    }
    for (key, value) in extra_pairs {
        let pattern =
            Regex::new(&format!(r"^\s*{}\s*=", regex::escape(key))).expect("toml key pattern");
        let present = ((header_index + 1)..end).any(|index| pattern.is_match(&lines[index]));
        if !present {
            lines.insert(end, format!("{key} = {value}"));
            end += 1;
        }
    }
    lines.join("\n")
}

fn ensure_default_model(text: &str, model_key: &str) -> String {
    let mut lines = normalized_lines(text);
    let first_section = lines
        .iter()
        .position(|line| is_toml_table_header(line))
        .unwrap_or(lines.len());
    let index = (0..first_section).find(|&index| DEFAULT_MODEL_RE.is_match(&lines[index]));
    let assignment = format!("default_model = {}", json_string(model_key));
    if let Some(index) = index {
        let (_, comment) = split_toml_inline_comment(&lines[index]);
        lines[index] = if comment.is_empty() {
            assignment
        } else {
            format!("{assignment} {comment}")
        };
    } else if first_section < lines.len() {
        lines.insert(first_section, assignment);
        lines.insert(first_section + 1, String::new());
    } else {
        lines.push(assignment);
    }
    lines.join("\n")
}

fn config_failure(error: impl std::fmt::Display) -> ApiError {
    ApiError::new(
        400,
        "EMBIT_CONFIG_FAILED",
        format!("配置 Embit 失败：{error}"),
    )
}

fn configure_embit_project(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    request: &ConfigRequest<'_>,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let values = validate_embit_config_values(env, request)?;
    let current = read_embit_config(&executable, &project_path, env);
    if !current.initialized {
        return Err(ApiError::new(
            409,
            "EMBIT_NOT_INITIALIZED",
            "Embit 工程尚未初始化，请先启动一次 Embit（首次启动会自动初始化）或运行 embit-agent init",
        ));
    }
    let Some(config_file) = current.config_file.clone() else {
        return Err(ApiError::new(
            409,
            "EMBIT_NOT_INITIALIZED",
            "Embit 工程尚未初始化，请先启动一次 Embit（首次启动会自动初始化）或运行 embit-agent init",
        ));
    };
    let text = fs::read_to_string(&config_file).map_err(config_failure)?;
    let mut text = ensure_default_model(&text, "embit-default");
    text = upsert_toml_section(
        &text,
        "providers.embit",
        &[
            ("type", json_string(&values.provider)),
            ("base_url", json_string(&values.base_url)),
            ("api_key_env", json_string(&values.api_key_env)),
        ],
        &[],
    );
    text = upsert_toml_section(
        &text,
        "models.embit-default",
        &[
            ("provider", "\"embit\"".to_string()),
            ("model", json_string(&values.model)),
        ],
        &[
            ("max_context_size", "131072".to_string()),
            ("capabilities", "[\"tool_use\"]".to_string()),
        ],
    );
    if !text.ends_with('\n') {
        text.push('\n');
    }
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temporary = PathBuf::from(format!(
        "{}.{}.tmp",
        config_file.to_string_lossy(),
        &random[..12]
    ));
    let backup = PathBuf::from(format!("{}.bak", config_file.to_string_lossy()));
    let result: Result<(), std::io::Error> = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        let mut handle = options.open(&temporary)?;
        handle.write_all(text.as_bytes())?;
        handle.flush()?;
        drop(handle);
        let _ = fs::copy(&config_file, &backup);
        rename_with_retry(&temporary, &config_file)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(config_failure(error));
    }
    Ok(json!({
        "ok": true,
        "configFile": display(&config_file),
        "modelKey": "embit-default",
        "model": values.model,
        "baseUrl": values.base_url,
        "providerType": values.provider,
        "apiKeyEnv": values.api_key_env,
    }))
}

// --- Initialization ---

struct InitInvocation {
    command: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
}

#[cfg_attr(not(test), allow(dead_code))]
enum InitRunner<'a> {
    Default,
    Fake(&'a (dyn Fn(&InitInvocation) -> Result<(), String> + Sync)),
}

struct InitializeRequest<'a> {
    model: Option<&'a str>,
    base_url: Option<&'a str>,
    provider_type: Option<&'a str>,
    api_key_env: Option<&'a str>,
    api_key: &'a str,
    credential_source_project: &'a str,
    credential_store: Option<&'a str>,
}

fn resolve_init_invocation(executable: &Path) -> InitInvocation {
    let root = agent_root(executable);
    let entry = root.join("bin").join("embit-agent.mjs");
    if entry.exists() {
        let bundled_node = root.join("tools").join(node_executable_name());
        let command = if bundled_node.exists() {
            bundled_node
        } else {
            crate::state::find_executable("node")
                .unwrap_or_else(|| PathBuf::from(node_executable_name()))
        };
        return InitInvocation {
            command,
            args: vec![display(&entry)],
            cwd: root,
        };
    }
    InitInvocation {
        command: resolve_path(executable),
        args: Vec::new(),
        cwd: root,
    }
}

async fn default_init_run(
    invocation: &InitInvocation,
    env: &HashMap<String, String>,
) -> Result<(), String> {
    let command_text = invocation.command.to_string_lossy().to_string();
    let lower = command_text.to_ascii_lowercase();
    let captured = if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let comspec = env
            .get("ComSpec")
            .map(String::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("cmd.exe");
        let mut args: Vec<String> = vec![
            "/d".into(),
            "/s".into(),
            "/e:ON".into(),
            "/v:OFF".into(),
            "/c".into(),
            command_text,
        ];
        args.extend(invocation.args.iter().cloned());
        crate::process::capture(comspec, &args, &invocation.cwd, None, 30).await
    } else {
        crate::process::capture(&command_text, &invocation.args, &invocation.cwd, None, 30).await
    };
    match captured {
        Ok(value) if value.code == 0 => Ok(()),
        Ok(value) => {
            let text = if !value.stderr.trim().is_empty() {
                value.stderr
            } else if !value.stdout.trim().is_empty() {
                value.stdout
            } else {
                String::new()
            };
            Err(text)
        }
        Err(error) => Err(error.body.error),
    }
}

fn command_failure(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let tail = lines
        .iter()
        .rev()
        .take(3)
        .rev()
        .copied()
        .collect::<Vec<_>>()
        .join(" | ");
    if tail.is_empty() {
        "未知错误".to_string()
    } else {
        tail.chars().take(500).collect()
    }
}

async fn initialize_and_configure_embit_project(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    request: &InitializeRequest<'_>,
    runner: InitRunner<'_>,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let values = validate_embit_config_values(
        env,
        &ConfigRequest {
            model: request.model,
            base_url: request.base_url,
            provider_type: request.provider_type,
            api_key_env: request.api_key_env,
        },
    )?;
    let api_key = if request.api_key.is_empty() {
        String::new()
    } else {
        validate_embit_api_key(request.api_key)?
    };
    if !api_key.is_empty() || !request.credential_source_project.is_empty() {
        resolve_credential_store(Some("missing"), request.credential_store)?;
    }
    let current = read_embit_config(&executable, &project_path, env);
    let mut initialized_now = false;
    if !current.initialized {
        let mut invocation = resolve_init_invocation(&executable);
        invocation.args.push("init".to_string());
        invocation.args.push("--project".to_string());
        invocation.args.push(display(&project_path));
        invocation.args.push("--model".to_string());
        invocation.args.push(values.model.clone());
        invocation.args.push("--base-url".to_string());
        invocation.args.push(values.base_url.clone());
        invocation.args.push("--provider".to_string());
        invocation.args.push(values.provider.clone());
        let outcome = match &runner {
            InitRunner::Default => default_init_run(&invocation, env).await,
            InitRunner::Fake(function) => function(&invocation),
        };
        if let Err(raw) = outcome {
            return Err(ApiError::new(
                502,
                "EMBIT_INIT_FAILED",
                format!("初始化 Embit 工程失败：{}", command_failure(&raw)),
            ));
        }
        let after_init = read_embit_config(&executable, &project_path, env);
        if !after_init.initialized {
            return Err(ApiError::new(
                502,
                "EMBIT_INIT_FAILED",
                "初始化 Embit 工程失败：未生成 config.toml",
            ));
        }
        initialized_now = true;
    }
    let mut result = configure_embit_project(
        &executable,
        &project_path,
        env,
        &ConfigRequest {
            model: Some(&values.model),
            base_url: Some(&values.base_url),
            provider_type: Some(&values.provider),
            api_key_env: Some(&values.api_key_env),
        },
    )?;
    let mut credential_saved = false;
    let mut credential_copied = false;
    if !api_key.is_empty() {
        save_embit_project_credential(
            &executable,
            &project_path,
            env,
            &values.api_key_env,
            &api_key,
            request.credential_store,
        )
        .await?;
        credential_saved = true;
    } else if !request.credential_source_project.is_empty() {
        credential_copied = copy_embit_project_credential(
            &executable,
            Path::new(request.credential_source_project),
            &project_path,
            env,
            &values.api_key_env,
            request.credential_store,
        )
        .await?;
    }
    if let Some(object) = result.as_object_mut() {
        object.insert("initializedNow".into(), json!(initialized_now));
        object.insert("credentialSaved".into(), json!(credential_saved));
        object.insert("credentialCopied".into(), json!(credential_copied));
    }
    Ok(result)
}

// --- Credential operations ---

fn clean_key_env_or_default(api_key_env: &str) -> ApiResult<String> {
    let raw = if api_key_env.is_empty() {
        "EMBIT_API_KEY"
    } else {
        api_key_env
    };
    let clean = raw.trim();
    if !API_KEY_ENV_RE.is_match(clean) {
        return Err(ApiError::new(
            400,
            "INVALID_KEY_ENV",
            "API Key 环境变量名不合法",
        ));
    }
    Ok(clean.to_string())
}

async fn save_embit_project_credential(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    api_key_env: &str,
    api_key: &str,
    explicit_store: Option<&str>,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    let clean_key_env = clean_key_env_or_default(api_key_env)?;
    let clean_key = validate_embit_api_key(api_key)?;
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let home = project_home(&executable, &project_path, env);
    let file = home.join("credentials.json");
    with_file_lock(&file, || async {
        let existing = read_credential_store(&home, true).await?;
        let storage = resolve_credential_store(existing.source, explicit_store)?;
        let mut store = existing.data.unwrap_or_default();
        store.insert(clean_key_env.clone(), json!(clean_key));
        write_credential_store(&home, &store, storage).await?;
        Ok(json!({
            "ok": true,
            "apiKeyEnv": clean_key_env,
            "apiKeyPresent": true,
            "credentialStore": storage,
        }))
    })
    .await
}

async fn clear_embit_project_credential(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    api_key_env: &str,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    let clean_key_env = clean_key_env_or_default(api_key_env)?;
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let home = project_home(&executable, &project_path, env);
    let file = home.join("credentials.json");
    let env_present = env_truthy(env, &clean_key_env);
    with_file_lock(&file, || async {
        let existing = read_credential_store(&home, true).await?;
        let mut store = existing.data.unwrap_or_default();
        let removed = store.remove(&clean_key_env).is_some();
        if removed {
            let storage = resolve_credential_store(existing.source, None)?;
            write_credential_store(&home, &store, storage).await?;
        }
        Ok(json!({
            "ok": true,
            "removed": removed,
            "apiKeyEnv": clean_key_env,
            "apiKeyPresent": env_present,
        }))
    })
    .await
}

async fn secure_embit_project_credential(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    if !cfg!(windows) {
        return Err(ApiError::new(
            400,
            "INVALID_CREDENTIAL_STORE",
            "Windows DPAPI 仅在 Windows 上可用",
        ));
    }
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let home = project_home(&executable, &project_path, env);
    let file = home.join("credentials.json");
    with_file_lock(&file, || async {
        let existing = read_credential_store(&home, true).await?;
        match existing.source {
            Some("missing") => {
                return Ok(json!({
                    "ok": true,
                    "migrated": false,
                    "credentialStore": "missing",
                }));
            }
            Some("windows-dpapi") => {
                return Ok(json!({
                    "ok": true,
                    "migrated": false,
                    "credentialStore": "windows-dpapi",
                }));
            }
            _ => {}
        }
        let store = existing.data.unwrap_or_default();
        write_credential_store(&home, &store, "windows-dpapi").await?;
        Ok(json!({
            "ok": true,
            "migrated": true,
            "credentialStore": "windows-dpapi",
        }))
    })
    .await
}

async fn copy_embit_project_credential(
    executable: &Path,
    from_cwd: &Path,
    to_cwd: &Path,
    env: &HashMap<String, String>,
    api_key_env: &str,
    explicit_store: Option<&str>,
) -> ApiResult<bool> {
    if executable.as_os_str().is_empty()
        || from_cwd.as_os_str().is_empty()
        || to_cwd.as_os_str().is_empty()
    {
        return Ok(false);
    }
    let clean_key_env = if API_KEY_ENV_RE.is_match(api_key_env) {
        api_key_env
    } else {
        "EMBIT_API_KEY"
    };
    let executable = resolve_path(executable);
    let from_path = resolve_path(from_cwd);
    let to_path = resolve_path(to_cwd);
    let from_home = project_home(&executable, &from_path, env);
    let to_home = project_home(&executable, &to_path, env);
    if from_home == to_home {
        return Ok(false);
    }
    let source = read_credential_store(&from_home, false).await?;
    let value = source
        .data
        .as_ref()
        .and_then(|data| data.get(clean_key_env))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let Some(value) = value else {
        return Ok(false);
    };
    let target_file = to_home.join("credentials.json");
    with_file_lock(&target_file, || async {
        let target = read_credential_store(&to_home, true).await?;
        if target
            .data
            .as_ref()
            .and_then(|data| data.get(clean_key_env))
            .and_then(Value::as_str)
            .is_some_and(|existing| !existing.is_empty())
        {
            return Ok(false);
        }
        let existing_source = if target.source == Some("missing") {
            source.source
        } else {
            target.source
        };
        let storage = resolve_credential_store(existing_source, explicit_store)?;
        let mut store = target.data.unwrap_or_default();
        store.insert(clean_key_env.to_string(), json!(value));
        write_credential_store(&to_home, &store, storage).await?;
        Ok(true)
    })
    .await
}

// --- Toolchain, hardware and doctor ---

fn existing_directory(candidate: &Path) -> Option<PathBuf> {
    let text = candidate.to_string_lossy();
    if text.is_empty() || text.contains('\0') {
        return None;
    }
    let resolved = resolve_path(candidate);
    fs::metadata(&resolved).ok()?.is_dir().then_some(resolved)
}

fn existing_file(candidate: &Path) -> Option<PathBuf> {
    let text = candidate.to_string_lossy();
    if text.is_empty() || text.contains('\0') {
        return None;
    }
    let resolved = resolve_path(candidate);
    let metadata = fs::metadata(&resolved).ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(resolved)
}

fn comparable_path_key(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let target = fs::canonicalize(trimmed).unwrap_or_else(|_| resolve_path(Path::new(trimmed)));
    let mut text = display(&target).replace('\\', "/");
    while text.ends_with('/') {
        text.pop();
    }
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn natural_compare(left: &str, right: &str) -> Ordering {
    fn tokens(text: &str) -> Vec<(bool, String)> {
        let mut tokens = Vec::new();
        let mut current = String::new();
        let mut digit = false;
        for ch in text.chars() {
            let is_digit = ch.is_ascii_digit();
            if !current.is_empty() && is_digit != digit {
                tokens.push((digit, std::mem::take(&mut current)));
            }
            digit = is_digit;
            current.push(ch.to_ascii_lowercase());
        }
        if !current.is_empty() {
            tokens.push((digit, current));
        }
        tokens
    }
    let left_tokens = tokens(left);
    let right_tokens = tokens(right);
    for (l, r) in left_tokens.iter().zip(right_tokens.iter()) {
        let order = match (l.0, r.0) {
            (true, true) => {
                let ln = l.1.trim_start_matches('0');
                let rn = r.1.trim_start_matches('0');
                ln.len()
                    .cmp(&rn.len())
                    .then_with(|| ln.cmp(rn))
                    .then_with(|| l.1.len().cmp(&r.1.len()))
            }
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => l.1.cmp(&r.1),
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    left_tokens.len().cmp(&right_tokens.len())
}

struct EmbitToolchain {
    available: bool,
    idf_path: Option<String>,
    python: Option<String>,
    tools_path: String,
    python_env_path: Option<String>,
    version: Option<String>,
    missing: Vec<String>,
}

impl EmbitToolchain {
    fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("available".into(), json!(self.available));
        if let Some(idf_path) = &self.idf_path {
            map.insert("idfPath".into(), json!(idf_path));
        }
        if let Some(python) = &self.python {
            map.insert("python".into(), json!(python));
        }
        map.insert("toolsPath".into(), json!(self.tools_path));
        if let Some(python_env_path) = &self.python_env_path {
            map.insert("pythonEnvPath".into(), json!(python_env_path));
        }
        if let Some(version) = &self.version {
            map.insert("version".into(), json!(version));
        }
        map.insert("missing".into(), json!(self.missing));
        map.insert("warnings".into(), json!([]));
        map.insert("verification".into(), json!("paths-only"));
        Value::Object(map)
    }
}

fn python_candidates(dir: &Path) -> Vec<PathBuf> {
    if cfg!(windows) {
        vec![
            dir.join("Scripts").join("python.exe"),
            dir.join("python.exe"),
        ]
    } else {
        vec![
            dir.join("bin").join("python"),
            dir.join("bin").join("python3"),
        ]
    }
}

fn is_idf_directory(candidate: &Path) -> Option<PathBuf> {
    let dir = existing_directory(candidate)?;
    existing_file(&dir.join("tools").join("idf.py"))?;
    Some(dir)
}

fn inspect_embit_toolchain(env: &HashMap<String, String>) -> EmbitToolchain {
    let mut missing: Vec<String> = Vec::new();
    let home = [env_value(env, "USERPROFILE"), env_value(env, "HOME")]
        .into_iter()
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(home_dir);
    let tools_raw = env_value(env, "IDF_TOOLS_PATH");
    let tools_path = resolve_path(&if tools_raw.is_empty() {
        home.join(".espressif")
    } else {
        PathBuf::from(tools_raw)
    });
    let metadata =
        crate::mcp_injection::read_json_file(&tools_path.join("idf-env.json"), 4 * 1024 * 1024);
    let mut installations: Vec<(String, Value)> = metadata
        .as_ref()
        .and_then(|value| value.get("idfInstalled"))
        .and_then(Value::as_object)
        .map(|object| {
            object
                .iter()
                .filter(|(_, value)| value.is_object())
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default();
    let selected = metadata
        .as_ref()
        .and_then(|value| {
            value
                .get("idfSelectedId")
                .filter(|entry| js_truthy(entry))
                .or_else(|| value.get("idfSelected").filter(|entry| js_truthy(entry)))
        })
        .and_then(Value::as_str)
        .map(str::to_string);
    installations.sort_by_key(|(id, _)| {
        if selected.as_deref() == Some(id.as_str()) {
            0
        } else {
            1
        }
    });
    let raw_idf = env_value(env, "IDF_PATH");
    let mut idf_path: Option<PathBuf> = if !raw_idf.is_empty() {
        is_idf_directory(Path::new(raw_idf))
    } else {
        None
    };
    if idf_path.is_none() && raw_idf.is_empty() {
        let mut candidates: Vec<PathBuf> = installations
            .iter()
            .filter_map(|(_, value)| value.get("path").and_then(Value::as_str).map(PathBuf::from))
            .collect();
        candidates.push(home.join("esp").join("esp-idf"));
        candidates.push(home.join("esp-idf"));
        candidates.push(tools_path.join("esp-idf"));
        for candidate in candidates {
            idf_path = is_idf_directory(&candidate);
            if idf_path.is_some() {
                break;
            }
        }
    }
    if idf_path.is_none() {
        missing.push("IDF_PATH".to_string());
    }
    let entry = idf_path.as_ref().and_then(|resolved| {
        let target_key = comparable_path_key(&display(resolved));
        installations
            .iter()
            .find(|(_, value)| {
                value
                    .get("path")
                    .and_then(Value::as_str)
                    .is_some_and(|candidate| comparable_path_key(candidate) == target_key)
            })
            .map(|(_, value)| value.clone())
    });
    let mut version: Option<String> = None;
    if let Some(dir) = &idf_path
        && let Ok(text) = fs::read_to_string(dir.join("version.txt"))
        && let Some(captures) = VERSION_NUMBER_RE.captures(&text)
    {
        version = captures.get(1).map(|matched| matched.as_str().to_string());
    }
    if version.is_none()
        && let Some(entry) = &entry
        && let Some(found) = entry.get("version").and_then(Value::as_str)
    {
        version = Some(found.to_string());
    }
    let mut python: Option<PathBuf> = None;
    let mut python_env_path: Option<PathBuf> = None;
    let raw_python_env = env_value(env, "IDF_PYTHON_ENV_PATH");
    if !raw_python_env.is_empty() {
        python_env_path = existing_directory(Path::new(raw_python_env));
        if let Some(dir) = &python_env_path {
            python = python_candidates(dir)
                .iter()
                .find_map(|path| existing_file(path));
        }
    } else {
        python = entry.as_ref().and_then(|entry| {
            let raw = match entry.get("python") {
                Some(value) if !value.is_null() => Some(value),
                _ => entry.get("pythonPath"),
            };
            raw.and_then(Value::as_str)
                .and_then(|text| existing_file(Path::new(text)))
        });
        if let Some(python_path) = &python {
            let parent_name = python_path
                .parent()
                .and_then(Path::file_name)
                .map(|name| name.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if parent_name == "scripts" || parent_name == "bin" {
                python_env_path = python_path
                    .parent()
                    .and_then(Path::parent)
                    .and_then(existing_directory);
            }
        } else {
            let base = tools_path.join("python_env");
            let branch = MINOR_VERSION_RE
                .captures(version.as_deref().unwrap_or(""))
                .and_then(|captures| captures.get(1))
                .map(|matched| matched.as_str().to_string());
            let mut names: Vec<String> = Vec::new();
            if let Ok(entries) = fs::read_dir(&base) {
                for entry in entries.flatten() {
                    let Ok(file_type) = entry.file_type() else {
                        continue;
                    };
                    if !file_type.is_dir() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().to_string();
                    let matches = match &branch {
                        Some(prefix) => name.starts_with(&format!("idf{prefix}_")),
                        None => PYTHON_ENV_NAME_RE.is_match(&name),
                    };
                    if matches {
                        names.push(name);
                    }
                }
            }
            names.sort_by(|a, b| natural_compare(b, a));
            for name in names {
                let dir = base.join(&name);
                let executable = python_candidates(&dir)
                    .into_iter()
                    .find_map(|path| existing_file(&path));
                if let Some(executable) = executable {
                    python = Some(executable);
                    python_env_path = existing_directory(&dir);
                    break;
                }
            }
        }
    }
    if python.is_none() {
        missing.push("IDF_PYTHON_ENV_PATH".to_string());
    }
    EmbitToolchain {
        available: missing.is_empty(),
        idf_path: idf_path.as_ref().map(|path| display(path)),
        python: python.as_ref().map(|path| display(path)),
        tools_path: display(&tools_path),
        python_env_path: python_env_path.as_ref().map(|path| display(path)),
        version,
        missing,
    }
}

fn path_lookup(
    name: &str,
    env: &HashMap<String, String>,
    extra_dirs: &[Option<PathBuf>],
) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    if name.contains('/') || name.contains('\\') {
        return existing_file(Path::new(name));
    }
    let path_value = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("path"))
        .map(|(_, value)| value.as_str())
        .unwrap_or("");
    let extensions: Vec<String> = if cfg!(windows) {
        let raw = match env.get("PATHEXT") {
            Some(value) if !value.is_empty() => value.clone(),
            _ => ".EXE;.CMD;.BAT;.COM".to_string(),
        };
        raw.split(';')
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .collect()
    } else {
        vec![String::new()]
    };
    let mut directories: Vec<PathBuf> = extra_dirs.iter().flatten().cloned().collect();
    let separator = if cfg!(windows) { ';' } else { ':' };
    for directory in path_value
        .split(separator)
        .filter(|value| !value.is_empty())
    {
        directories.push(PathBuf::from(directory));
    }
    let has_extension = Path::new(name).extension().is_some();
    for directory in directories {
        for extension in &extensions {
            let file_name = if has_extension {
                name.to_string()
            } else {
                format!("{name}{extension}")
            };
            if let Some(found) = existing_file(&directory.join(file_name)) {
                return Some(found);
            }
        }
    }
    None
}

struct SerialEnumeration {
    ports: Vec<String>,
    warning: Option<&'static str>,
}

async fn enumerate_serial_ports(
    env: &HashMap<String, String>,
    override_ports: Option<&[String]>,
) -> SerialEnumeration {
    if let Some(ports) = override_ports {
        let mut unique: Vec<String> = Vec::new();
        for raw in ports {
            let cleaned = raw.trim().to_string();
            if !cleaned.is_empty() && !unique.contains(&cleaned) {
                unique.push(cleaned);
            }
        }
        return SerialEnumeration {
            ports: unique,
            warning: None,
        };
    }
    if cfg!(windows) {
        let root = [env_value(env, "SystemRoot"), env_value(env, "WINDIR")]
            .into_iter()
            .find(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| "C:\\Windows".to_string());
        let powershell = PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if existing_file(&powershell).is_none() {
            return SerialEnumeration {
                ports: Vec::new(),
                warning: Some(
                    "Windows PowerShell was not found; serial port enumeration is unavailable.",
                ),
            };
        }
        let script = "[Console]::Out.WriteLine(([System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object -Unique) -join \"`n\")";
        let args: Vec<String> = vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            script.into(),
        ];
        let captured = crate::process::capture(
            &powershell.to_string_lossy(),
            &args,
            Path::new("."),
            None,
            10,
        )
        .await;
        return match captured {
            Ok(value) if value.code == 0 && value.stdout.len() <= 64 * 1024 => {
                let mut ports: Vec<String> = Vec::new();
                for line in value.stdout.split(['\r', '\n']) {
                    let upper = line.trim().to_ascii_uppercase();
                    if SERIAL_PORT_RE.is_match(&upper) && !ports.contains(&upper) {
                        ports.push(upper);
                    }
                }
                SerialEnumeration {
                    ports,
                    warning: None,
                }
            }
            _ => SerialEnumeration {
                ports: Vec::new(),
                warning: Some("Serial port enumeration failed."),
            },
        };
    }
    let mut ports: Vec<String> = Vec::new();
    if let Ok(entries) = fs::read_dir("/dev") {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if UNIX_SERIAL_DEV_RE.is_match(&name) {
                ports.push(format!("/dev/{name}"));
            }
        }
    }
    ports.sort();
    SerialEnumeration {
        ports,
        warning: None,
    }
}

fn platform_name() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        "arm" => "arm",
        other => other,
    }
}

async fn inspect_embit_hardware(
    env: &HashMap<String, String>,
    project_info: &Value,
    summary: &EmbitToolchain,
    override_ports: Option<&[String]>,
) -> Value {
    let serial = enumerate_serial_ports(env, override_ports).await;
    let python_bin_dir = summary
        .python_env_path
        .as_ref()
        .map(|dir| Path::new(dir).join(if cfg!(windows) { "Scripts" } else { "bin" }));
    let esptool = {
        let mut value = None;
        if env_truthy(env, "EMBIT_ESPTOOL_PATH")
            && let Some(explicit) = existing_file(Path::new(env_value(env, "EMBIT_ESPTOOL_PATH")))
        {
            value = Some(json!({
                "available": true,
                "executable": display(&explicit),
                "args": [],
                "source": "EMBIT_ESPTOOL_PATH",
            }));
        }
        if value.is_none() {
            let default_name = if cfg!(windows) {
                "esptool.exe"
            } else {
                "esptool"
            };
            if let Some(found) =
                path_lookup(default_name, env, std::slice::from_ref(&python_bin_dir))
            {
                value = Some(json!({
                    "available": true,
                    "executable": display(&found),
                    "args": [],
                    "source": "PATH",
                }));
            } else if let Some(python) = &summary.python {
                value = Some(json!({
                    "available": true,
                    "executable": python,
                    "args": ["-m", "esptool"],
                    "source": "python -m esptool",
                }));
            } else {
                value = Some(json!({"available": false}));
            }
        }
        value.unwrap_or_else(|| json!({"available": false}))
    };
    let openocd = {
        let mut value = None;
        if env_truthy(env, "EMBIT_OPENOCD_PATH")
            && let Some(explicit) = existing_file(Path::new(env_value(env, "EMBIT_OPENOCD_PATH")))
        {
            value = Some(json!({
                "available": true,
                "path": display(&explicit),
                "source": "EMBIT_OPENOCD_PATH",
            }));
        }
        if value.is_none() {
            let base = Path::new(&summary.tools_path)
                .join("tools")
                .join("openocd-esp32");
            let binary = if cfg!(windows) {
                "openocd.exe"
            } else {
                "openocd"
            };
            if let Ok(entries) = fs::read_dir(&base) {
                let mut versions: Vec<String> = entries
                    .flatten()
                    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                    .map(|entry| entry.file_name().to_string_lossy().to_string())
                    .collect();
                versions.sort_by(|a, b| natural_compare(b, a));
                for version in versions {
                    let candidate = base
                        .join(&version)
                        .join("openocd-esp32")
                        .join("bin")
                        .join(binary);
                    if let Some(found) = existing_file(&candidate) {
                        value = Some(json!({
                            "available": true,
                            "path": display(&found),
                            "source": "newest-toolchain",
                        }));
                        break;
                    }
                }
            }
        }
        if value.is_none() {
            let default_name = if cfg!(windows) {
                "openocd.exe"
            } else {
                "openocd"
            };
            if let Some(found) =
                path_lookup(default_name, env, std::slice::from_ref(&python_bin_dir))
            {
                value = Some(json!({
                    "available": true,
                    "path": display(&found),
                    "source": "PATH",
                }));
            } else {
                value = Some(json!({"available": false}));
            }
        }
        value.unwrap_or_else(|| json!({"available": false}))
    };
    let gdb = {
        let mut value = None;
        if env_truthy(env, "EMBIT_GDB_PATH")
            && let Some(explicit) = existing_file(Path::new(env_value(env, "EMBIT_GDB_PATH")))
        {
            value = Some(json!({
                "available": true,
                "path": display(&explicit),
                "source": "EMBIT_GDB_PATH",
            }));
        }
        if value.is_none() {
            let target = project_info
                .get("target")
                .and_then(Value::as_str)
                .unwrap_or("");
            let riscv = ESP32_RISCV_RE.is_match(target);
            let names: Vec<&str> = if cfg!(windows) {
                if target == "esp32" {
                    vec!["xtensa-esp32-elf-gdb.exe"]
                } else if riscv {
                    vec!["riscv32-esp-elf-gdb.exe"]
                } else {
                    vec![
                        "xtensa-esp32s3-elf-gdb.exe",
                        "xtensa-esp32-elf-gdb.exe",
                        "riscv32-esp-elf-gdb.exe",
                        "gdb.exe",
                    ]
                }
            } else if riscv {
                vec!["riscv32-esp-elf-gdb", "gdb"]
            } else {
                vec!["xtensa-esp32-elf-gdb", "riscv32-esp-elf-gdb", "gdb"]
            };
            for name in names {
                if let Some(found) = path_lookup(name, env, std::slice::from_ref(&python_bin_dir)) {
                    value = Some(json!({
                        "available": true,
                        "path": display(&found),
                        "source": "toolchain-or-PATH",
                    }));
                    break;
                }
            }
            if value.is_none() {
                value = Some(json!({"available": false}));
            }
        }
        value.unwrap_or_else(|| json!({"available": false}))
    };
    let idf = if summary.available {
        json!({
            "available": true,
            "version": summary.version,
            "python": summary.python,
            "idfPath": summary.idf_path,
        })
    } else {
        json!({"available": false})
    };
    let mut remediation: Vec<Value> = Vec::new();
    if !summary.available {
        remediation.push(json!({
            "tool": "idf",
            "code": "IDF_UNAVAILABLE",
            "message": "Install ESP-IDF or set IDF_TOOLS_PATH / IDF_PATH / IDF_PYTHON_ENV_PATH.",
        }));
    }
    let tool_available = |tool: &Value| {
        tool.get("available")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    if !tool_available(&esptool) {
        remediation.push(json!({
            "tool": "esptool",
            "code": "ESPTOOL_UNAVAILABLE",
            "message": "Install ESP-IDF Python tools or set EMBIT_ESPTOOL_PATH.",
        }));
    }
    if !tool_available(&openocd) {
        remediation.push(json!({
            "tool": "openocd",
            "code": "OPENOCD_UNAVAILABLE",
            "message": "Install ESP-IDF OpenOCD or set EMBIT_OPENOCD_PATH.",
        }));
    }
    if !tool_available(&gdb) {
        remediation.push(json!({
            "tool": "gdb",
            "code": "GDB_UNAVAILABLE",
            "message": "Install ESP-IDF GDB or set EMBIT_GDB_PATH.",
        }));
    }
    if serial.ports.is_empty() {
        remediation.push(json!({
            "tool": "serial",
            "code": "NO_SERIAL_PORTS",
            "message": "No serial ports were enumerated; connect the board and check its USB cable/driver.",
        }));
    }
    let mut result = Map::new();
    result.insert("platform".into(), json!(platform_name()));
    result.insert("arch".into(), json!(node_arch()));
    result.insert("serialPorts".into(), json!(serial.ports));
    if let Some(warning) = serial.warning {
        result.insert("warnings".into(), json!([warning]));
    }
    result.insert(
        "tools".into(),
        json!({"idf": idf, "esptool": esptool, "openocd": openocd, "gdb": gdb}),
    );
    if !remediation.is_empty() {
        result.insert("remediation".into(), Value::Array(remediation));
    }
    Value::Object(result)
}

fn model_ready(config: &EmbitConfig) -> bool {
    config
        .model
        .as_deref()
        .is_some_and(|value| !value.is_empty())
        && config
            .provider_type
            .as_deref()
            .is_some_and(|value| !value.is_empty())
        && config
            .base_url
            .as_deref()
            .is_some_and(|value| !value.is_empty())
}

async fn inspect_embit_doctor(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    override_ports: Option<&[String]>,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let root = agent_root(&executable);
    let runtime = embit_runtime_info(&root);
    let version = read_package_version(&root).or_else(|| {
        runtime
            .dir
            .as_ref()
            .and_then(|dir| read_package_version(dir))
    });
    let config = read_embit_config(&executable, &project_path, env);
    let api_key_env = config
        .api_key_env
        .as_deref()
        .filter(|name| API_KEY_ENV_RE.is_match(name))
        .unwrap_or("EMBIT_API_KEY");
    let env_key_present = env_truthy(env, api_key_env);
    let home = config
        .config_file
        .as_ref()
        .and_then(|file| file.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| project_home(&executable, &project_path, env));
    let state = state_root(&root, &project_path, env);
    let local = if env_key_present {
        LocalCredentialState {
            present: false,
            source: None,
            error: false,
        }
    } else {
        local_credential_state(&home, api_key_env).await
    };
    let local_source = local.source;
    let api_key_present = env_key_present || local.present;
    let ready = model_ready(&config);
    let project_info = inspect_embit_project(&project_path);
    let toolchain = inspect_embit_toolchain(env);
    let hardware = inspect_embit_hardware(env, &project_info, &toolchain, override_ports).await;
    let gateway = read_gateway_summary(&state);
    let node_present = (env_truthy(env, "EMBIT_NODE")
        && Path::new(env_value(env, "EMBIT_NODE")).exists())
        || root.join("tools").join(node_executable_name()).exists();
    let agent_present = root.join("agents").join("embedded.md").exists();
    let logo_present = root.join("assets").join("embit-256.png").exists();
    let mcp_configured = embit_project_mcp_configured(&home);
    let checks = json!({
        "node": node_present,
        "engine": runtime.engine_present,
        "agent": agent_present,
        "logo": logo_present,
        "config": config.initialized,
        "modelConfig": config.model_configured && ready,
        "apiKey": api_key_present,
        "mcpBridge": mcp_configured,
        "gateway": gateway.is_some(),
        "toolchain": toolchain.available,
    });
    let ok = checks
        .as_object()
        .is_some_and(|object| object.values().all(|value| value.as_bool() == Some(true)));
    let managed_model = config.default_model_key.as_deref() == Some("embit-default");
    let model_json = json!({
        "initialized": config.initialized,
        "configured": config.model_configured,
        "modelReady": ready,
        "managedModel": managed_model,
        "provider": config.provider_type,
        "baseUrl": config.base_url,
        "model": config.model,
        "apiKeyEnv": api_key_env,
        "apiKeyPresent": api_key_present,
        "apiKeySource": if env_key_present { "environment" } else { local_source.unwrap_or("missing") },
        "credentialStore": if env_key_present { Value::Null } else { json!(local_source) },
        "credentialError": local.error,
        "usesMagpie": config.uses_magpie,
    });
    Ok(json!({
        "ok": ok,
        "name": "Embit",
        "version": version,
        "engineVersion": runtime.engine_version,
        "runtimeLayout": runtime.layout,
        "projectPath": display(&project_path),
        "projectInfo": project_info,
        "home": display(&home),
        "configFile": config.config_file.as_ref().map(|path| display(path)),
        "checks": checks,
        "model": model_json,
        "toolchain": toolchain.to_json(),
        "hardware": hardware,
    }))
}

// --- Model endpoint test ---

fn redact_secret(value: &str, secret: &str) -> String {
    if secret.is_empty() {
        value.to_string()
    } else {
        value.replace(secret, "[redacted]")
    }
}

fn model_base_fields(config: &EmbitConfig) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("provider".into(), json!(config.provider_type));
    map.insert("baseUrl".into(), json!(config.base_url));
    map.insert("model".into(), json!(config.model));
    map
}

fn with_model_error(mut map: Map<String, Value>, code: &str, message: impl Into<String>) -> Value {
    map.insert("ok".into(), json!(false));
    map.insert(
        "error".into(),
        json!({"code": code, "message": message.into()}),
    );
    Value::Object(map)
}

fn model_request_error(
    mut map: Map<String, Value>,
    api_key_source: &str,
    api_key: &str,
    duration_ms: u64,
    code: &str,
    message: &str,
) -> Value {
    map.insert("ok".into(), json!(false));
    map.insert("apiKeySource".into(), json!(api_key_source));
    map.insert("durationMs".into(), json!(duration_ms));
    map.insert(
        "error".into(),
        json!({"code": code, "message": redact_secret(message, api_key)}),
    );
    Value::Object(map)
}

async fn test_embit_model(
    executable: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> ApiResult<Value> {
    if executable.as_os_str().is_empty() {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    }
    let executable = resolve_path(executable);
    let project_path = resolve_path(cwd);
    let config = read_embit_config(&executable, &project_path, env);
    let api_key_env = config
        .api_key_env
        .as_deref()
        .filter(|name| API_KEY_ENV_RE.is_match(name))
        .unwrap_or("EMBIT_API_KEY");
    let base = model_base_fields(&config);
    if !config.initialized || !model_ready(&config) {
        return Ok(with_model_error(
            base,
            "MODEL_NOT_CONFIGURED",
            "Run embit-agent init with --model and --base-url, or embit-agent model configure.",
        ));
    }
    let home = config
        .config_file
        .as_ref()
        .and_then(|file| file.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| project_home(&executable, &project_path, env));
    let mut api_key = env
        .get(api_key_env)
        .filter(|value| !value.is_empty())
        .cloned()
        .unwrap_or_default();
    let mut api_key_source = if api_key.is_empty() {
        "missing"
    } else {
        "environment"
    };
    if api_key.is_empty() {
        let store = read_credential_store(&home, false).await?;
        let Some(data) = store.data else {
            return Ok(with_model_error(
                base,
                "API_KEY_MISSING",
                format!("{api_key_env} is missing or the local credential file is invalid."),
            ));
        };
        if let Some(local) = data
            .get(api_key_env)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            api_key = local.to_string();
            api_key_source = store.source.unwrap_or("missing");
        }
    }
    if api_key.is_empty() {
        return Ok(with_model_error(
            base,
            "API_KEY_MISSING",
            format!("Set {api_key_env} in the environment or run embit-agent model configure."),
        ));
    }
    let base_url = config.base_url.as_deref().unwrap_or("");
    let provider_type = config.provider_type.as_deref().unwrap_or("");
    let mut parsed = match url::Url::parse(base_url) {
        Ok(parsed) => parsed,
        Err(_) => {
            let mut map = base;
            map.insert("apiKeySource".into(), json!(api_key_source));
            return Ok(with_model_error(
                map,
                "INVALID_BASE_URL",
                "Base URL is invalid.",
            ));
        }
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        let mut map = base;
        map.insert("apiKeySource".into(), json!(api_key_source));
        return Ok(with_model_error(
            map,
            "INVALID_BASE_URL",
            "Base URL must be an HTTP(S) endpoint without embedded credentials.",
        ));
    }
    let url = if provider_type == "anthropic" {
        let pathname = parsed.path().trim_end_matches('/').to_string();
        let next = if pathname.is_empty() {
            "/v1/models".to_string()
        } else {
            format!("{pathname}/models")
        };
        parsed.set_path(&next);
        parsed
    } else {
        let build = (|| -> Result<url::Url, ()> {
            let trimmed = base_url.trim_end_matches('/');
            let base = url::Url::parse(&format!("{trimmed}/")).map_err(|_| ())?;
            base.join("models").map_err(|_| ())
        })();
        match build {
            Ok(url) => url,
            Err(()) => {
                let mut map = base;
                map.insert("apiKeySource".into(), json!(api_key_source));
                return Ok(with_model_error(
                    map,
                    "INVALID_BASE_URL",
                    "Base URL is invalid.",
                ));
            }
        }
    };
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(15000))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return Ok(model_request_error(
                base,
                api_key_source,
                &api_key,
                0,
                "MODEL_REQUEST_FAILED",
                &error.to_string(),
            ));
        }
    };
    let mut request = client.get(url).header("accept", "application/json");
    if provider_type == "anthropic" {
        request = request
            .header("x-api-key", &api_key)
            .header("anthropic-version", "2023-06-01");
    } else {
        request = request.header("authorization", format!("Bearer {api_key}"));
    }
    let started = Instant::now();
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            let duration = started.elapsed().as_millis() as u64;
            if error.is_timeout() {
                return Ok(model_request_error(
                    base,
                    api_key_source,
                    &api_key,
                    duration,
                    "MODEL_TIMEOUT",
                    "Model endpoint did not respond within 15000 ms.",
                ));
            }
            return Ok(model_request_error(
                base,
                api_key_source,
                &api_key,
                duration,
                "MODEL_REQUEST_FAILED",
                &error.to_string(),
            ));
        }
    };
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|length| length > MODEL_RESPONSE_LIMIT as u64)
    {
        let duration = started.elapsed().as_millis() as u64;
        return Ok(model_request_error(
            base,
            api_key_source,
            &api_key,
            duration,
            "MODEL_RESPONSE_TOO_LARGE",
            "Model endpoint response exceeds the 1 MiB limit.",
        ));
    }
    let mut stream = response.bytes_stream();
    let mut bytes: Vec<u8> = Vec::new();
    let mut total: usize = 0;
    let mut too_large = false;
    let mut read_error: Option<reqwest::Error> = None;
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(data) => {
                total += data.len();
                if total > MODEL_RESPONSE_LIMIT {
                    too_large = true;
                    break;
                }
                bytes.extend_from_slice(&data);
            }
            Err(error) => {
                read_error = Some(error);
                break;
            }
        }
    }
    if too_large {
        let duration = started.elapsed().as_millis() as u64;
        return Ok(model_request_error(
            base,
            api_key_source,
            &api_key,
            duration,
            "MODEL_RESPONSE_TOO_LARGE",
            "Model endpoint response exceeds the 1 MiB limit.",
        ));
    }
    if let Some(error) = read_error {
        let duration = started.elapsed().as_millis() as u64;
        if error.is_timeout() {
            return Ok(model_request_error(
                base,
                api_key_source,
                &api_key,
                duration,
                "MODEL_TIMEOUT",
                "Model endpoint did not respond within 15000 ms.",
            ));
        }
        return Ok(model_request_error(
            base,
            api_key_source,
            &api_key,
            duration,
            "MODEL_REQUEST_FAILED",
            &error.to_string(),
        ));
    }
    let text = String::from_utf8_lossy(&bytes).to_string();
    let data: Option<Value> = serde_json::from_str(&text).ok();
    let entries: Option<&Vec<Value>> = data.as_ref().and_then(|value| {
        if let Some(items) = value.get("data").and_then(Value::as_array) {
            Some(items)
        } else {
            value.as_array()
        }
    });
    let mut listed: Option<Vec<String>> = None;
    if let Some(entries) = entries {
        let mut values: Vec<String> = Vec::with_capacity(entries.len());
        let mut valid = true;
        for entry in entries {
            let id = if let Some(text) = entry.as_str() {
                Some(text.to_string())
            } else {
                entry.get("id").and_then(Value::as_str).map(str::to_string)
            };
            match id {
                Some(text) if !text.is_empty() => values.push(text),
                _ => {
                    valid = false;
                    break;
                }
            }
        }
        if valid {
            listed = Some(values);
        }
    }
    let mut result = base;
    result.insert("ok".into(), json!(false));
    result.insert("status".into(), json!(status.as_u16()));
    result.insert("apiKeySource".into(), json!(api_key_source));
    result.insert(
        "modelCount".into(),
        json!(listed.as_ref().map_or(0, Vec::len)),
    );
    let models: Vec<String> = listed
        .as_ref()
        .map(|items| {
            items
                .iter()
                .take(50)
                .map(|id| redact_secret(id, &api_key))
                .collect()
        })
        .unwrap_or_default();
    result.insert("models".into(), json!(models));
    result.insert(
        "durationMs".into(),
        json!(started.elapsed().as_millis() as u64),
    );
    if !status.is_success() {
        let detail = data
            .as_ref()
            .and_then(|value| value.get("error"))
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .map(|message| {
                format!(
                    ": {}",
                    redact_secret(message, &api_key)
                        .chars()
                        .take(200)
                        .collect::<String>()
                )
            })
            .unwrap_or_default();
        let message = redact_secret(
            &format!("Model endpoint returned HTTP {}{detail}", status.as_u16()),
            &api_key,
        );
        result.insert(
            "error".into(),
            json!({"code": "MODEL_ENDPOINT_HTTP", "message": message}),
        );
    } else if let Some(items) = &listed {
        let configured_model = config.model.clone().unwrap_or_default();
        let available = items.iter().any(|id| id == &configured_model);
        result.insert("configuredModelAvailable".into(), json!(available));
        result.insert("ok".into(), json!(available));
        if !available {
            result.insert(
                "error".into(),
                json!({
                    "code": "MODEL_NOT_AVAILABLE",
                    "message": "The configured model was not found in the endpoint model catalog.",
                }),
            );
        }
    } else {
        result.insert(
            "error".into(),
            json!({
                "code": "MODEL_INVALID_RESPONSE",
                "message": "Model endpoint did not return a valid model catalog.",
            }),
        );
    }
    Ok(Value::Object(result))
}

// --- Routes ---

fn adapter_embit_executable(state: &AppState) -> Option<PathBuf> {
    let catalog = state.catalog();
    catalog
        .get("adapters")
        .and_then(Value::as_array)?
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some("embit"))
        .and_then(|adapter| adapter.get("path").and_then(Value::as_str))
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

fn resolve_target(state: &AppState, raw: &str) -> ApiResult<PathBuf> {
    agentsplit_projects::resolve_directory(raw, &state.config.cwd).map_err(ApiError::from)
}

fn body_path(body: &Value) -> &str {
    body.get("path").and_then(Value::as_str).unwrap_or("")
}

fn json_path_field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn body_credential_store(body: &Value) -> Option<&'static str> {
    match body.get("credentialStore").and_then(Value::as_str) {
        Some("file") => Some("file"),
        Some("windows-dpapi") => Some("windows-dpapi"),
        _ => None,
    }
}

async fn status_route(state: &AppState, query: &Query) -> ApiResult<Value> {
    let target = resolve_target(state, query.get("path").map(String::as_str).unwrap_or(""))?;
    let executable = adapter_embit_executable(state);
    let env = env_snapshot();
    Ok(describe_embit(executable.as_deref(), &target, &env).await)
}

async fn configure_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let target = resolve_target(state, body_path(body))?;
    let Some(executable) = adapter_embit_executable(state) else {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    };
    let env = env_snapshot();
    let base_url = match body
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => raw.to_string(),
        None => format!(
            "{}/v1",
            resolve_magpie_url_for_env(&env).trim_end_matches('/')
        ),
    };
    let request = InitializeRequest {
        model: body.get("model").and_then(Value::as_str),
        base_url: Some(&base_url),
        provider_type: body
            .get("providerType")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty()),
        api_key_env: body
            .get("apiKeyEnv")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty()),
        api_key: body.get("apiKey").and_then(Value::as_str).unwrap_or(""),
        credential_source_project: body
            .get("credentialSourceProject")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or(""),
        credential_store: body_credential_store(body),
    };
    let lock = file_lock(&project_home(&executable, &target, &env).join("config.toml"));
    let _guard = lock.lock().await;
    let mut data = initialize_and_configure_embit_project(
        &executable,
        &target,
        &env,
        &request,
        InitRunner::Default,
    )
    .await?;
    let info = describe_embit(Some(&executable), &target, &env).await;
    if let Some(object) = data.as_object_mut() {
        object.insert("info".into(), info);
    }
    Ok(data)
}

async fn credential_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let target = resolve_target(state, body_path(body))?;
    let Some(executable) = adapter_embit_executable(state) else {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    };
    let env = env_snapshot();
    let action = body
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let api_key_env = json_path_field(body, "apiKeyEnv").unwrap_or("EMBIT_API_KEY");
    let mut data = match action {
        "save" => {
            let api_key = body.get("apiKey").and_then(Value::as_str).unwrap_or("");
            save_embit_project_credential(
                &executable,
                &target,
                &env,
                api_key_env,
                api_key,
                body_credential_store(body),
            )
            .await?
        }
        "clear" => clear_embit_project_credential(&executable, &target, &env, api_key_env).await?,
        "secure" => secure_embit_project_credential(&executable, &target, &env).await?,
        _ => {
            return Err(ApiError::new(
                400,
                "INVALID_CREDENTIAL_ACTION",
                "不支持的 Embit 凭据操作",
            ));
        }
    };
    let info = describe_embit(Some(&executable), &target, &env).await;
    if let Some(object) = data.as_object_mut() {
        object.insert("info".into(), info);
    }
    Ok(data)
}

async fn doctor_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let target = resolve_target(state, body_path(body))?;
    let Some(executable) = adapter_embit_executable(state) else {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    };
    let env = env_snapshot();
    inspect_embit_doctor(&executable, &target, &env, None).await
}

async fn test_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let target = resolve_target(state, body_path(body))?;
    let Some(executable) = adapter_embit_executable(state) else {
        return Err(ApiError::new(
            400,
            "EMBIT_UNAVAILABLE",
            "未检测到 Embit 可执行文件",
        ));
    };
    let env = env_snapshot();
    test_embit_model(&executable, &target, &env).await
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<crate::routes::Output>> {
    let route = path.strip_prefix("/api")?;
    let result = match (method.as_str(), route) {
        ("GET", "/embit/status") => status_route(state, query).await,
        ("POST", "/embit/configure") => configure_route(state, body).await,
        ("POST", "/embit/credential") => credential_route(state, body).await,
        ("POST", "/embit/doctor") => doctor_route(state, body).await,
        ("POST", "/embit/test") => test_route(state, body).await,
        (_, "/embit/status") => Err(ApiError::method_not_allowed("GET")),
        (_, "/embit/configure" | "/embit/credential" | "/embit/doctor" | "/embit/test") => {
            Err(ApiError::method_not_allowed("POST"))
        }
        _ => return None,
    };
    Some(result.map(crate::routes::ok))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

    const BASE_CONFIG: &str = r#"telemetry = false
auto_session_title = false
builtin_product_skills = false
default_permission_mode = "manual"
default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "https://old.example/v1"
api_key_env = "EMBIT_API_KEY"

[models.embit-default]
provider = "embit"
model = "old-model"
max_context_size = 65536
capabilities = ["tool_use"]

[[permission.rules]]
decision = "allow"
pattern = "mcp__embit__project_inspect"
"#;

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

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions).unwrap();
    }

    #[cfg(not(unix))]
    fn make_executable(_path: &Path) {}

    fn session_index_fixture() -> (
        tempfile::TempDir,
        PathBuf,
        PathBuf,
        HashMap<String, String>,
        PathBuf,
    ) {
        let root = tempfile::tempdir().unwrap();
        let executable = root.path().join("bin").join("embit");
        let work = root.path().join("work");
        let home = root.path().join("home");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&home).unwrap();
        let env = env_with(&[("EMBIT_HOME", home.to_str().unwrap())]);
        let project = crate::mcp_injection::embit_project_home(&executable, &display(&work), &env);
        (root, executable, work, env, project)
    }

    #[test]
    fn reads_newest_matching_embit_sessions() {
        let (root, executable, work, env, project) = session_index_fixture();
        let session_one = root.path().join("sessions").join("one");
        let session_two = root.path().join("sessions").join("two");
        fs::create_dir_all(&session_one).unwrap();
        fs::create_dir_all(&session_two).unwrap();
        let work_text = display(&work);
        let entries = [
            json!({
                "sessionId": "session-one",
                "workDir": work_text,
                "sessionDir": display(&session_one),
                "clientKind": "ui"
            }),
            json!({"sessionId": "session-one", "workDir": root.path().join("elsewhere"), "sessionDir": display(&session_two)}),
            json!({
                "sessionId": "session-two",
                "workDir": work_text,
                "sessionDir": display(&session_two),
                "clientKind": "cli"
            }),
            json!({"sessionId": "session-two", "workDir": work_text, "sessionDir": display(&session_one)}),
            json!({"sessionId": "../escape", "workDir": work_text, "sessionDir": display(&session_one)}),
        ];
        let mut lines: Vec<String> = entries.iter().map(ToString::to_string).collect();
        lines.insert(2, "not json".to_string());
        write_file(
            &project.join("session_index.jsonl"),
            &format!("{}\n", lines.join("\n")),
        );
        let sessions = read_embit_sessions(&executable, &work, &env, 10);
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0]["sessionId"], "session-two");
        assert_eq!(sessions[0]["clientKind"], Value::Null);
        assert_eq!(sessions[0]["sessionDir"], display(&session_one));
        assert!(sessions[0]["updatedAt"].as_u64().unwrap() > 0);
        assert_eq!(sessions[1]["sessionId"], "session-one");
        assert_eq!(sessions[1]["clientKind"], "ui");
        assert_eq!(sessions[1]["sessionDir"], display(&session_one));
        let limited = read_embit_sessions(&executable, &work, &env, 1);
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0]["sessionId"], "session-two");
    }

    #[test]
    fn embit_session_index_tail_skips_partial_line() {
        let (_root, executable, work, env, project) = session_index_fixture();
        let session_dir = project.join("session-final");
        fs::create_dir_all(&session_dir).unwrap();
        let mut content = "x".repeat(MAX_SESSION_INDEX_READ as usize + 4096);
        content.push('\n');
        content.push_str(
            &json!({
                "sessionId": "final-session",
                "workDir": display(&work),
                "sessionDir": display(&session_dir)
            })
            .to_string(),
        );
        content.push('\n');
        write_file(&project.join("session_index.jsonl"), &content);
        let sessions = read_embit_sessions(&executable, &work, &env, 10);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "final-session");
    }

    #[test]
    fn embit_session_index_rejects_hardlinks() {
        let (root, executable, work, env, project) = session_index_fixture();
        let session_dir = root.path().join("hardlink-session");
        fs::create_dir_all(&session_dir).unwrap();
        let index = project.join("session_index.jsonl");
        write_file(
            &index,
            &format!(
                "{}\n",
                json!({
                    "sessionId": "linked-session",
                    "workDir": display(&work),
                    "sessionDir": display(&session_dir)
                })
            ),
        );
        let sibling = project.join("session_index_copy.jsonl");
        fs::hard_link(&index, &sibling).unwrap();
        assert!(read_embit_sessions(&executable, &work, &env, 10).is_empty());
    }

    #[test]
    fn embit_session_index_lossy_decodes_invalid_utf8() {
        let (root, executable, work, env, project) = session_index_fixture();
        let session_dir = root.path().join("lossy-session");
        fs::create_dir_all(&session_dir).unwrap();
        let mut bytes = vec![0xff, b'\n'];
        bytes.extend_from_slice(
            json!({
                "sessionId": "lossy-session",
                "workDir": display(&work),
                "sessionDir": display(&session_dir)
            })
            .to_string()
            .as_bytes(),
        );
        bytes.push(b'\n');
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("session_index.jsonl"), bytes).unwrap();
        let sessions = read_embit_sessions(&executable, &work, &env, 10);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "lossy-session");
    }

    struct Fixture {
        _temp: tempfile::TempDir,
        root: PathBuf,
        executable: PathBuf,
        project: PathBuf,
        env: HashMap<String, String>,
        home: PathBuf,
    }

    fn setup(initial_config: Option<&str>) -> Fixture {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let agent_root = root.join("agent");
        let executable = agent_root.join(if cfg!(windows) {
            "embit-agent.cmd"
        } else {
            "embit-agent"
        });
        write_file(&executable, "");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let embit_home = root.join("embit-home");
        let env = env_with(&[("EMBIT_HOME", embit_home.to_str().unwrap())]);
        let home = project_home(&executable, &project, &env);
        fs::create_dir_all(&home).unwrap();
        if let Some(config) = initial_config {
            write_file(&home.join("config.toml"), config);
        }
        Fixture {
            _temp: temp,
            root,
            executable,
            project,
            env,
            home,
        }
    }

    fn default_request<'a>(model: &'a str, base_url: &'a str) -> ConfigRequest<'a> {
        ConfigRequest {
            model: Some(model),
            base_url: Some(base_url),
            provider_type: None,
            api_key_env: None,
        }
    }

    #[test]
    fn parses_toml_fields_and_config_errors_distinguish_codes() {
        let fixture = setup(Some(BASE_CONFIG));
        let config = read_embit_config(&fixture.executable, &fixture.project, &fixture.env);
        assert!(config.initialized);
        assert_eq!(config.default_model_key.as_deref(), Some("embit-default"));
        assert_eq!(config.model.as_deref(), Some("old-model"));
        assert_eq!(config.provider_type.as_deref(), Some("openai"));
        assert_eq!(config.base_url.as_deref(), Some("https://old.example/v1"));
        assert_eq!(config.api_key_env.as_deref(), Some("EMBIT_API_KEY"));
        assert!(!config.uses_magpie);
        let missing = read_embit_config(
            &fixture.executable,
            &fixture.root.join("other-project"),
            &fixture.env,
        );
        assert!(!missing.initialized);
        assert!(missing.config_file.is_some());

        let bad_model = configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &default_request("bad model", "http://127.0.0.1:3425/v1"),
        )
        .unwrap_err();
        assert_eq!(bad_model.status.as_u16(), 400);
        assert_eq!(bad_model.body.code.as_deref(), Some("INVALID_MODEL"));
        let bad_url = configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &default_request("group/daily", "ftp://example.com"),
        )
        .unwrap_err();
        assert_eq!(bad_url.body.code.as_deref(), Some("INVALID_BASE_URL"));
        let bad_provider = configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &ConfigRequest {
                model: Some("group/daily"),
                base_url: Some("http://127.0.0.1:3425/v1"),
                provider_type: Some("bogus"),
                api_key_env: None,
            },
        )
        .unwrap_err();
        assert_eq!(bad_provider.body.code.as_deref(), Some("INVALID_PROVIDER"));
        let bad_key_env = configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &ConfigRequest {
                model: Some("group/daily"),
                base_url: Some("http://127.0.0.1:3425/v1"),
                provider_type: None,
                api_key_env: Some("not-valid"),
            },
        )
        .unwrap_err();
        assert_eq!(bad_key_env.body.code.as_deref(), Some("INVALID_KEY_ENV"));

        let uninitialized = setup(None);
        let error = configure_embit_project(
            &uninitialized.executable,
            &uninitialized.project,
            &uninitialized.env,
            &default_request("group/daily", "http://127.0.0.1:3425/v1"),
        )
        .unwrap_err();
        assert_eq!(error.status.as_u16(), 409);
        assert_eq!(error.body.code.as_deref(), Some("EMBIT_NOT_INITIALIZED"));
    }

    #[test]
    fn configure_preserves_toml_comments_and_backup() {
        let original = r#"telemetry = false # keep me
default_model = "embit-default" # chosen model

[providers.embit] # embit provider
type = "openai" # protocol
base_url = "https://old.example/v1" # old endpoint
api_key_env = "EMBIT_API_KEY"

[models.embit-default] # model block
provider = "embit"
model = "old-model" # previous model
"#;
        let fixture = setup(Some(original));
        let result = configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &default_request("deepseek/deepseek-chat", "http://127.0.0.1:3425/v1"),
        )
        .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["modelKey"], "embit-default");
        let config_file = fixture.home.join("config.toml");
        let text = fs::read_to_string(&config_file).unwrap();
        assert_eq!(text.matches("[providers.embit]").count(), 1);
        assert_eq!(text.matches("[models.embit-default]").count(), 1);
        assert!(text.contains("telemetry = false # keep me"));
        assert!(text.contains("default_model = \"embit-default\" # chosen model"));
        assert!(text.contains("[providers.embit] # embit provider"));
        assert!(text.contains("base_url = \"http://127.0.0.1:3425/v1\" # old endpoint"));
        assert!(text.contains("[models.embit-default] # model block"));
        assert!(text.contains("model = \"deepseek/deepseek-chat\" # previous model"));
        assert!(text.contains("max_context_size = 131072"));
        assert!(text.contains("capabilities = [\"tool_use\"]"));
        let backup = fs::read_to_string(format!("{}.bak", config_file.to_string_lossy())).unwrap();
        assert_eq!(backup, original);
        let config = read_embit_config(&fixture.executable, &fixture.project, &fixture.env);
        assert_eq!(config.model.as_deref(), Some("deepseek/deepseek-chat"));
        assert_eq!(config.base_url.as_deref(), Some("http://127.0.0.1:3425/v1"));
        assert!(config.uses_magpie);
    }

    #[test]
    fn configure_fills_missing_defaults_and_normalizes_default_model() {
        let partial = r#"telemetry = false
default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "https://old.example/v1"
api_key_env = "EMBIT_API_KEY"

[models.embit-default]
provider = "embit"
model = "old-model"
"#;
        let fixture = setup(Some(partial));
        configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &default_request("deepseek/deepseek-chat", "http://127.0.0.1:3425/v1"),
        )
        .unwrap();
        let text = fs::read_to_string(fixture.home.join("config.toml")).unwrap();
        assert_eq!(text.matches("[models.embit-default]").count(), 1);
        assert!(text.contains("max_context_size = 131072"));
        assert!(text.contains("capabilities = [\"tool_use\"]"));

        let custom = BASE_CONFIG
            .replace(
                "default_model = \"embit-default\"",
                "default_model = \"legacy-model\"",
            )
            .replace("[models.embit-default]", "[models.legacy-model]");
        let legacy = setup(Some(&custom));
        let result = configure_embit_project(
            &legacy.executable,
            &legacy.project,
            &legacy.env,
            &default_request("new-model", "http://127.0.0.1:3425/v1"),
        )
        .unwrap();
        assert_eq!(result["modelKey"], "embit-default");
        let text = fs::read_to_string(legacy.home.join("config.toml")).unwrap();
        assert!(text.contains("default_model = \"embit-default\""));
        assert!(text.contains("[models.legacy-model]"));
        assert!(text.contains("[models.embit-default]"));
        let config = read_embit_config(&legacy.executable, &legacy.project, &legacy.env);
        assert_eq!(config.default_model_key.as_deref(), Some("embit-default"));
        assert_eq!(config.model.as_deref(), Some("new-model"));
    }

    #[tokio::test]
    async fn describe_reports_project_gateway_mcp_and_launch_readiness() {
        let fixture = setup(Some(BASE_CONFIG));
        write_file(
            &fixture.project.join("CMakeLists.txt"),
            "include(\"$ENV{IDF_PATH}/tools/cmake/project.cmake\")\nproject(MyFirmware)\n",
        );
        write_file(
            &fixture.project.join("sdkconfig"),
            "CONFIG_IDF_TARGET=\"esp32s3\"\n",
        );
        write_file(
            &fixture.home.join("mcp.json"),
            r#"{"mcpServers":{"embit":{}}}"#,
        );
        let state = fixture
            .home
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let token = format!("embit_{}", "a".repeat(64));
        write_file(
            &state.join("gateway-client.json"),
            &json!({
                "schemaVersion": 1,
                "url": "https://embit.example",
                "token": token,
                "sshTunnel": {},
                "fallbacks": [{"url": "https://fallback.example"}],
            })
            .to_string(),
        );
        let info = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(info["installed"], true);
        assert_eq!(info["initialized"], true);
        assert_eq!(info["modelConfigured"], true);
        assert_eq!(info["projectInfo"]["profile"], "esp-idf");
        assert_eq!(info["projectInfo"]["name"], "MyFirmware");
        assert_eq!(info["projectInfo"]["target"], "esp32s3");
        assert_eq!(info["projectInfo"]["targetSource"], "sdkconfig");
        assert_eq!(info["mcpConfigured"], true);
        assert_eq!(info["gatewayConfigured"], true);
        assert_eq!(info["gatewayHost"], "embit.example");
        assert_eq!(info["gatewayTunneled"], true);
        assert_eq!(info["gatewayFallbacks"], 1);
        assert_eq!(info["managedModel"], true);
        assert_eq!(info["modelReady"], true);
        assert_eq!(info["launchReady"], false);
        assert_eq!(info["apiKeyPresent"], false);
        assert_eq!(info["apiKeySource"], "missing");
        assert!(!info.to_string().contains(&token));

        let mut ready_env = fixture.env.clone();
        ready_env.insert("EMBIT_API_KEY".into(), "test-key".into());
        let ready = describe_embit(Some(&fixture.executable), &fixture.project, &ready_env).await;
        assert_eq!(ready["apiKeyPresent"], true);
        assert_eq!(ready["apiKeySource"], "environment");
        assert_eq!(ready["launchReady"], true);

        write_file(
            &fixture.home.join("credentials.json"),
            r#"{"EMBIT_API_KEY":"local-key"}"#,
        );
        let local = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(local["apiKeyPresent"], true);
        assert_eq!(local["apiKeySource"], "local-file");
        assert_eq!(local["credentialStore"], "local-file");

        let missing = describe_embit(None, &fixture.project, &fixture.env).await;
        assert_eq!(missing["installed"], false);
        assert_eq!(missing["name"], "Embit");
        assert_eq!(missing["initialized"], false);
    }

    #[tokio::test]
    async fn credentials_save_copy_clear_and_validate_file_store() {
        let fixture = setup(Some(BASE_CONFIG));
        let target_project = fixture.root.join("project-target");
        fs::create_dir_all(&target_project).unwrap();
        let saved = save_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
            " secret-token ",
            Some("file"),
        )
        .await
        .unwrap();
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["apiKeyPresent"], true);
        assert_eq!(saved["credentialStore"], "file");
        let file = fixture.home.join("credentials.json");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(raw["EMBIT_API_KEY"], "secret-token");
        let info = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(info["apiKeySource"], "local-file");

        let copied = copy_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &target_project,
            &fixture.env,
            "EMBIT_API_KEY",
            Some("file"),
        )
        .await
        .unwrap();
        assert!(copied);
        let target_info =
            describe_embit(Some(&fixture.executable), &target_project, &fixture.env).await;
        assert_eq!(target_info["apiKeySource"], "local-file");
        let duplicate = copy_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &target_project,
            &fixture.env,
            "EMBIT_API_KEY",
            None,
        )
        .await
        .unwrap();
        assert!(!duplicate);

        let cleared = clear_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
        )
        .await
        .unwrap();
        assert_eq!(cleared["removed"], true);
        assert!(!file.exists());

        let invalid_key = save_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
            "",
            Some("file"),
        )
        .await
        .unwrap_err();
        assert_eq!(invalid_key.status.as_u16(), 400);
        assert_eq!(invalid_key.body.code.as_deref(), Some("INVALID_API_KEY"));
        let invalid_env = save_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "bad-key",
            "value",
            Some("file"),
        )
        .await
        .unwrap_err();
        assert_eq!(invalid_env.body.code.as_deref(), Some("INVALID_KEY_ENV"));

        fs::create_dir_all(&file).unwrap();
        let directory = save_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
            "value",
            Some("file"),
        )
        .await
        .unwrap_err();
        assert_eq!(directory.status.as_u16(), 400);
        assert_eq!(directory.body.code.as_deref(), Some("INVALID_CREDENTIALS"));
        fs::remove_dir(&file).unwrap();
    }

    #[tokio::test]
    async fn initialize_with_runner_creates_project_and_rejects_bad_credentials_first() {
        let fixture = setup(None);
        let agent_root = fixture.root.join("agent");
        let entry = agent_root.join("bin").join("embit-agent.mjs");
        let bundled_node = agent_root.join("tools").join(node_executable_name());
        write_file(&entry, "");
        write_file(&bundled_node, "");
        let seen_args = Mutex::new(Vec::new());
        let fake = |invocation: &InitInvocation| -> Result<(), String> {
            let args = invocation.args.clone();
            let project_arg = args
                .iter()
                .position(|arg| arg == "--project")
                .and_then(|index| args.get(index + 1))
                .cloned()
                .unwrap_or_default();
            let model = args
                .iter()
                .position(|arg| arg == "--model")
                .and_then(|index| args.get(index + 1))
                .cloned()
                .unwrap_or_default();
            let base_url = args
                .iter()
                .position(|arg| arg == "--base-url")
                .and_then(|index| args.get(index + 1))
                .cloned()
                .unwrap_or_default();
            let project_path = PathBuf::from(&project_arg);
            let home = project_home(&fixture.executable, &project_path, &fixture.env);
            write_file(
                &home.join("config.toml"),
                &format!(
                    "telemetry = false\ndefault_model = \"embit-default\"\n\n[providers.embit]\ntype = \"openai\"\nbase_url = {}\napi_key_env = \"EMBIT_API_KEY\"\n\n[models.embit-default]\nprovider = \"embit\"\nmodel = {}\n",
                    json_string(&base_url),
                    json_string(&model),
                ),
            );
            *seen_args.lock().unwrap() = args;
            Ok(())
        };
        let request = InitializeRequest {
            model: Some("deepseek-v4.1-flash"),
            base_url: Some("http://127.0.0.1:3002/v1"),
            provider_type: Some("openai"),
            api_key_env: Some("EMBIT_API_KEY"),
            api_key: "local-token",
            credential_source_project: "",
            credential_store: Some("file"),
        };
        let result = initialize_and_configure_embit_project(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            &request,
            InitRunner::Fake(&fake),
        )
        .await
        .unwrap();
        assert_eq!(result["initializedNow"], true);
        assert_eq!(result["credentialSaved"], true);
        assert_eq!(result["credentialCopied"], false);
        let args = seen_args.lock().unwrap().clone();
        assert_eq!(
            fs::canonicalize(&args[0]).unwrap(),
            fs::canonicalize(display(&entry)).unwrap()
        );
        assert!(args.contains(&"init".to_string()));
        assert!(args.contains(&"--project".to_string()));
        assert_eq!(args[1], "init");
        let config = read_embit_config(&fixture.executable, &fixture.project, &fixture.env);
        assert_eq!(config.model.as_deref(), Some("deepseek-v4.1-flash"));
        assert_eq!(config.base_url.as_deref(), Some("http://127.0.0.1:3002/v1"));
        let info = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(info["apiKeySource"], "local-file");

        let spawned = AtomicBool::new(false);
        let never = |_invocation: &InitInvocation| -> Result<(), String> {
            spawned.store(true, AtomicOrdering::SeqCst);
            Ok(())
        };
        let invalid_model = initialize_and_configure_embit_project(
            &fixture.executable,
            &fixture.root.join("fresh-project"),
            &fixture.env,
            &InitializeRequest {
                model: Some("bad model"),
                base_url: Some("http://127.0.0.1:3002/v1"),
                provider_type: None,
                api_key_env: None,
                api_key: "",
                credential_source_project: "",
                credential_store: None,
            },
            InitRunner::Fake(&never),
        )
        .await
        .unwrap_err();
        assert_eq!(invalid_model.body.code.as_deref(), Some("INVALID_MODEL"));
        assert!(!spawned.load(AtomicOrdering::SeqCst));

        let fresh = fixture.root.join("fresh-project");
        fs::create_dir_all(&fresh).unwrap();
        for (api_key, credential_store, code) in [
            ("invalid\nkey", Some("file"), "INVALID_API_KEY"),
            ("valid-key", Some("unsupported"), "INVALID_CREDENTIAL_STORE"),
        ] {
            let error = initialize_and_configure_embit_project(
                &fixture.executable,
                &fresh,
                &fixture.env,
                &InitializeRequest {
                    model: Some("replacement-model"),
                    base_url: Some("https://replacement.example/v1"),
                    provider_type: None,
                    api_key_env: None,
                    api_key,
                    credential_source_project: "",
                    credential_store,
                },
                InitRunner::Fake(&never),
            )
            .await
            .unwrap_err();
            assert_eq!(error.body.code.as_deref(), Some(code));
            assert!(!spawned.load(AtomicOrdering::SeqCst));
        }
        let fresh_home = project_home(&fixture.executable, &fresh, &fixture.env);
        assert!(!fresh_home.join("config.toml").exists());
        assert!(!fresh_home.join("config.toml.bak").exists());

        let failing = |_invocation: &InitInvocation| -> Result<(), String> {
            Err("init failed detail".into())
        };
        let failure = initialize_and_configure_embit_project(
            &fixture.executable,
            &fresh,
            &fixture.env,
            &InitializeRequest {
                model: Some("deepseek-v4.1-flash"),
                base_url: Some("http://127.0.0.1:3002/v1"),
                provider_type: None,
                api_key_env: None,
                api_key: "",
                credential_source_project: "",
                credential_store: None,
            },
            InitRunner::Fake(&failing),
        )
        .await
        .unwrap_err();
        assert_eq!(failure.status.as_u16(), 502);
        assert_eq!(failure.body.code.as_deref(), Some("EMBIT_INIT_FAILED"));
        assert!(failure.body.error.contains("init failed detail"));
    }

    async fn spawn_model_server() -> (String, tokio::task::JoinHandle<()>) {
        async fn v1_models(
            headers: axum::http::HeaderMap,
        ) -> (axum::http::StatusCode, axum::Json<Value>) {
            use axum::http::StatusCode;
            let auth = headers
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            match auth {
                "Bearer env-secret-key" => (
                    StatusCode::OK,
                    axum::Json(json!({"data": [{"id": "old-model"}, {"id": "other-model"}]})),
                ),
                "Bearer local-secret-key" => (
                    StatusCode::OK,
                    axum::Json(json!({"data": [{"id": "old-model"}]})),
                ),
                "Bearer missing-model-key" => (
                    StatusCode::OK,
                    axum::Json(json!({"data": [{"id": "other-model"}]})),
                ),
                "Bearer http-error-key" => (
                    StatusCode::UNAUTHORIZED,
                    axum::Json(json!({"error": {"message": "invalid http-error-key"}})),
                ),
                "Bearer too-large-key" => (
                    StatusCode::OK,
                    axum::Json(json!({"data": "x".repeat(1024 * 1024)})),
                ),
                _ => (
                    StatusCode::UNAUTHORIZED,
                    axum::Json(json!({"error": {"message": "unknown"}})),
                ),
            }
        }
        async fn anthropic_models(
            headers: axum::http::HeaderMap,
        ) -> (axum::http::StatusCode, axum::Json<Value>) {
            use axum::http::StatusCode;
            let key = headers
                .get("x-api-key")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            let version = headers
                .get("anthropic-version")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            if key == "anthropic-key" && version == "2023-06-01" {
                (
                    StatusCode::OK,
                    axum::Json(json!({"data": [{"id": "old-model"}]})),
                )
            } else {
                (
                    StatusCode::UNAUTHORIZED,
                    axum::Json(json!({"error": {"message": "bad headers"}})),
                )
            }
        }
        let app = axum::Router::new()
            .route("/v1/models", axum::routing::get(v1_models))
            .route("/api/models", axum::routing::get(anthropic_models));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{address}"), handle)
    }

    #[tokio::test]
    async fn test_model_checks_catalog_redacts_keys_and_reports_errors() {
        let (base_url, server) = spawn_model_server().await;
        let config = BASE_CONFIG.replace("https://old.example/v1", &format!("{base_url}/v1"));
        let fixture = setup(Some(&config));
        let mut env = fixture.env.clone();
        env.insert("EMBIT_API_KEY".into(), "env-secret-key".into());
        let result = test_embit_model(&fixture.executable, &fixture.project, &env)
            .await
            .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["configuredModelAvailable"], true);
        assert_eq!(result["modelCount"], 2);
        assert_eq!(result["apiKeySource"], "environment");
        assert!(!result.to_string().contains("env-secret-key"));

        write_file(
            &fixture.home.join("credentials.json"),
            r#"{"EMBIT_API_KEY":"local-secret-key"}"#,
        );
        let local = test_embit_model(&fixture.executable, &fixture.project, &fixture.env)
            .await
            .unwrap();
        assert_eq!(local["ok"], true);
        assert_eq!(local["apiKeySource"], "local-file");
        assert_eq!(local["configuredModelAvailable"], true);
        assert!(!local.to_string().contains("local-secret-key"));

        let mut unavailable_env = fixture.env.clone();
        unavailable_env.insert("EMBIT_API_KEY".into(), "missing-model-key".into());
        let unavailable = test_embit_model(&fixture.executable, &fixture.project, &unavailable_env)
            .await
            .unwrap();
        assert_eq!(unavailable["ok"], false);
        assert_eq!(unavailable["configuredModelAvailable"], false);
        assert_eq!(unavailable["error"]["code"], "MODEL_NOT_AVAILABLE");

        fs::remove_file(fixture.home.join("credentials.json")).unwrap();
        let missing = test_embit_model(&fixture.executable, &fixture.project, &fixture.env)
            .await
            .unwrap();
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["error"]["code"], "API_KEY_MISSING");

        let mut http_env = fixture.env.clone();
        http_env.insert("EMBIT_API_KEY".into(), "http-error-key".into());
        let http_error = test_embit_model(&fixture.executable, &fixture.project, &http_env)
            .await
            .unwrap();
        assert_eq!(http_error["ok"], false);
        assert_eq!(http_error["error"]["code"], "MODEL_ENDPOINT_HTTP");
        let message = http_error["error"]["message"].as_str().unwrap();
        assert!(message.contains("[redacted]"));
        assert!(!message.contains("http-error-key"));

        let mut large_env = fixture.env.clone();
        large_env.insert("EMBIT_API_KEY".into(), "too-large-key".into());
        let too_large = test_embit_model(&fixture.executable, &fixture.project, &large_env)
            .await
            .unwrap();
        assert_eq!(too_large["ok"], false);
        assert_eq!(too_large["error"]["code"], "MODEL_RESPONSE_TOO_LARGE");

        let anthropic_config = BASE_CONFIG
            .replace("type = \"openai\"", "type = \"anthropic\"")
            .replace("https://old.example/v1", &format!("{base_url}/api"));
        let anthropic = setup(Some(&anthropic_config));
        let mut anthropic_env = anthropic.env.clone();
        anthropic_env.insert("EMBIT_API_KEY".into(), "anthropic-key".into());
        let checked = test_embit_model(&anthropic.executable, &anthropic.project, &anthropic_env)
            .await
            .unwrap();
        assert_eq!(checked["ok"], true);
        assert_eq!(checked["configuredModelAvailable"], true);

        let unconfigured = setup(None);
        let not_configured = test_embit_model(
            &unconfigured.executable,
            &unconfigured.project,
            &unconfigured.env,
        )
        .await
        .unwrap();
        assert_eq!(not_configured["error"]["code"], "MODEL_NOT_CONFIGURED");
        server.abort();
    }

    #[tokio::test]
    async fn doctor_reports_checks_toolchain_hardware_and_remediation() {
        let fixture = setup(Some(BASE_CONFIG));
        let agent_root = fixture.root.join("agent");
        write_file(
            &agent_root.join("package.json"),
            r#"{"name":"embit-embedded-agent","version":"0.7.0"}"#,
        );
        write_file(&agent_root.join("bin").join("embit-agent.mjs"), "");
        write_file(&agent_root.join("tools").join(node_executable_name()), "");
        write_file(&agent_root.join("agents").join("embedded.md"), "");
        write_file(&agent_root.join("assets").join("embit-256.png"), "");
        write_file(
            &agent_root
                .join("runtime")
                .join("embit")
                .join("embit-runtime.json"),
            r#"{"engineVersion":"2.10.1"}"#,
        );
        write_file(
            &agent_root
                .join("runtime")
                .join("embit")
                .join("dist")
                .join("main.mjs"),
            "",
        );
        write_file(
            &fixture.home.join("mcp.json"),
            r#"{"mcpServers":{"embit":{}}}"#,
        );
        let state = fixture
            .home
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let gateway_token = format!("embit_{}", "b".repeat(64));
        write_file(
            &state.join("gateway-client.json"),
            &json!({
                "schemaVersion": 1,
                "url": "https://gw.example",
                "token": gateway_token,
            })
            .to_string(),
        );
        let idf_root = fixture.root.join("esp-idf");
        let idf_py = idf_root.join("tools").join("idf.py");
        write_file(&idf_py, "");
        make_executable(&idf_py);
        write_file(&idf_root.join("version.txt"), "v5.5.1\n");
        let python_env = fixture.root.join("idf-python-env");
        let python_bin = if cfg!(windows) {
            python_env.join("Scripts").join("python.exe")
        } else {
            python_env.join("bin").join("python")
        };
        write_file(&python_bin, "");
        make_executable(&python_bin);
        let bin_dir = fixture.root.join("bin");
        let esptool = bin_dir.join(if cfg!(windows) {
            "esptool.exe"
        } else {
            "esptool"
        });
        let openocd = bin_dir.join(if cfg!(windows) {
            "openocd.exe"
        } else {
            "openocd"
        });
        let gdb = bin_dir.join(if cfg!(windows) { "gdb.exe" } else { "gdb" });
        for file in [&esptool, &openocd, &gdb] {
            write_file(file, "");
            make_executable(file);
        }
        let mut env = fixture.env.clone();
        env.insert("EMBIT_API_KEY".into(), "secret-doctor-key".into());
        env.insert("IDF_PATH".into(), idf_root.to_string_lossy().to_string());
        env.insert(
            "IDF_PYTHON_ENV_PATH".into(),
            python_env.to_string_lossy().to_string(),
        );
        env.insert(
            "EMBIT_ESPTOOL_PATH".into(),
            esptool.to_string_lossy().to_string(),
        );
        env.insert(
            "EMBIT_OPENOCD_PATH".into(),
            openocd.to_string_lossy().to_string(),
        );
        env.insert("EMBIT_GDB_PATH".into(), gdb.to_string_lossy().to_string());
        let doctor = inspect_embit_doctor(
            &fixture.executable,
            &fixture.project,
            &env,
            Some(&["COM8".to_string()]),
        )
        .await
        .unwrap();
        assert_eq!(doctor["ok"], true);
        assert_eq!(doctor["version"], "0.7.0");
        assert_eq!(doctor["checks"]["engine"], true);
        assert_eq!(doctor["checks"]["logo"], true);
        assert_eq!(doctor["checks"]["mcpBridge"], true);
        assert_eq!(doctor["checks"]["gateway"], true);
        assert_eq!(doctor["checks"]["modelConfig"], true);
        assert_eq!(doctor["model"]["modelReady"], true);
        assert_eq!(doctor["model"]["apiKeyPresent"], true);
        assert_eq!(doctor["model"]["apiKeySource"], "environment");
        assert_eq!(doctor["toolchain"]["available"], true);
        assert_eq!(doctor["toolchain"]["version"], "5.5.1");
        assert_eq!(doctor["toolchain"]["missing"], json!([]));
        assert_eq!(doctor["hardware"]["serialPorts"], json!(["COM8"]));
        assert_eq!(doctor["hardware"]["tools"]["idf"]["available"], true);
        assert_eq!(doctor["hardware"]["tools"]["esptool"]["available"], true);
        assert_eq!(doctor["hardware"]["tools"]["openocd"]["available"], true);
        assert_eq!(doctor["hardware"]["tools"]["gdb"]["available"], true);
        let serialized = doctor.to_string();
        assert!(!serialized.contains("secret-doctor-key"));
        assert!(!serialized.contains(&"b".repeat(64)));

        let empty_home = fixture.root.join("empty-home");
        let bare_env = env_with(&[
            ("EMBIT_HOME", env_value(&fixture.env, "EMBIT_HOME")),
            ("USERPROFILE", empty_home.to_str().unwrap()),
            ("HOME", empty_home.to_str().unwrap()),
            ("PATH", ""),
        ]);
        let missing =
            inspect_embit_doctor(&fixture.executable, &fixture.project, &bare_env, Some(&[]))
                .await
                .unwrap();
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["model"]["apiKeyPresent"], false);
        assert_eq!(missing["toolchain"]["available"], false);
        let codes: Vec<&str> = missing["hardware"]["remediation"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["code"].as_str())
            .collect();
        for expected in [
            "IDF_UNAVAILABLE",
            "ESPTOOL_UNAVAILABLE",
            "OPENOCD_UNAVAILABLE",
            "GDB_UNAVAILABLE",
            "NO_SERIAL_PORTS",
        ] {
            assert!(codes.contains(&expected), "missing {expected}: {codes:?}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn dpapi_credentials_roundtrip_and_secure_migration() {
        let fixture = setup(Some(BASE_CONFIG));
        let saved = save_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
            "dpapi-secret",
            Some("windows-dpapi"),
        )
        .await
        .unwrap();
        assert_eq!(saved["credentialStore"], "windows-dpapi");
        let file = fixture.home.join("credentials.json");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        let mut keys: Vec<&str> = raw
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["ciphertext", "schemaVersion", "storage"]);
        assert_eq!(raw["storage"], "windows-dpapi");
        assert_eq!(raw["schemaVersion"], 1);
        assert!(!fs::read_to_string(&file).unwrap().contains("dpapi-secret"));
        let info = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(info["apiKeyPresent"], true);
        assert_eq!(info["apiKeySource"], "windows-dpapi");
        assert_eq!(info["credentialStore"], "windows-dpapi");
        assert!(!info.to_string().contains("dpapi-secret"));
        let cleared = clear_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
        )
        .await
        .unwrap();
        assert_eq!(cleared["removed"], true);
        assert!(!file.exists());

        write_file(&file, r#"{"EMBIT_API_KEY":"plain-key"}"#);
        let migrated =
            secure_embit_project_credential(&fixture.executable, &fixture.project, &fixture.env)
                .await
                .unwrap();
        assert_eq!(migrated["migrated"], true);
        assert_eq!(migrated["credentialStore"], "windows-dpapi");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(raw["storage"], "windows-dpapi");
        assert!(!fs::read_to_string(&file).unwrap().contains("plain-key"));
        let info = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(info["apiKeySource"], "windows-dpapi");
        let again =
            secure_embit_project_credential(&fixture.executable, &fixture.project, &fixture.env)
                .await
                .unwrap();
        assert_eq!(again["migrated"], false);
        assert_eq!(again["credentialStore"], "windows-dpapi");
        let _ = fixture.root;
    }

    #[test]
    fn embit_magpie_runtime_env_uses_configured_key_name_and_env_key() {
        let (_root, executable, work, mut env, project) = session_index_fixture();
        write_file(
            &project.join("config.toml"),
            r#"default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "http://127.0.0.1:3425/v1"
api_key_env = "CUSTOM_EMBIT_KEY"

[models.embit-default]
provider = "embit"
model = "m"
"#,
        );
        env.insert(
            "AGENTSPLIT_MAGPIE_KEY".to_string(),
            "secret-key".to_string(),
        );
        assert_eq!(
            embit_magpie_runtime_env(&executable, &work, &env),
            Some(("CUSTOM_EMBIT_KEY".to_string(), "secret-key".to_string()))
        );
        write_file(
            &project.join("config.toml"),
            r#"default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "https://other.example/v1"
api_key_env = "invalid name"

[models.embit-default]
provider = "embit"
model = "m"
"#,
        );
        assert_eq!(embit_magpie_runtime_env(&executable, &work, &env), None);
        write_file(
            &project.join("config.toml"),
            r#"default_model = "embit-default"

[providers.embit]
type = "openai"
base_url = "http://127.0.0.1:3425/v1"
api_key_env = "invalid name"

[models.embit-default]
provider = "embit"
model = "m"
"#,
        );
        assert_eq!(
            embit_magpie_runtime_env(&executable, &work, &env),
            Some(("EMBIT_API_KEY".to_string(), "secret-key".to_string()))
        );
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn dpapi_credentials_rejected_on_non_windows() {
        let fixture = setup(Some(BASE_CONFIG));
        let save = save_embit_project_credential(
            &fixture.executable,
            &fixture.project,
            &fixture.env,
            "EMBIT_API_KEY",
            "value",
            Some("windows-dpapi"),
        )
        .await
        .unwrap_err();
        assert_eq!(save.body.code.as_deref(), Some("INVALID_CREDENTIAL_STORE"));
        let secure =
            secure_embit_project_credential(&fixture.executable, &fixture.project, &fixture.env)
                .await
                .unwrap_err();
        assert_eq!(
            secure.body.code.as_deref(),
            Some("INVALID_CREDENTIAL_STORE")
        );
        write_file(
            &fixture.home.join("credentials.json"),
            r#"{"schemaVersion":1,"storage":"windows-dpapi","ciphertext":"AAAA"}"#,
        );
        let info = describe_embit(Some(&fixture.executable), &fixture.project, &fixture.env).await;
        assert_eq!(info["apiKeyPresent"], false);
        assert_eq!(info["credentialError"], true);
    }
}
