//! Magpie CLI wrappers: quota, usage and agent model selection.
use crate::{ApiError, ApiResult, AppState};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::LazyLock,
};

const DEFAULT_URL: &str = "http://127.0.0.1:3425";
const ANSI_RE: &str = r"\x1b\[[0-9;]*m";
static ANSI_PATTERN: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(ANSI_RE).expect("ansi pattern"));
static AGENT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[a-z0-9][a-z0-9-]{0,40}$").expect("agent pattern"));
static MODEL_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^[A-Za-z0-9_.@+:/\[\]][A-Za-z0-9_.@+:/\[\]-]{0,199}$")
        .expect("model pattern")
});

fn env_value(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}

fn platform_folder() -> &'static str {
    if cfg!(windows) {
        "win32-x64"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "darwin-arm64"
        } else {
            "darwin-x64"
        }
    } else if cfg!(target_arch = "aarch64") {
        "linux-arm64"
    } else {
        "linux-x64"
    }
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "magpie.exe"
    } else {
        "magpie"
    }
}

fn bundled_roots(_state: &AppState) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(resources) = env_value("AGENTSPLIT_RESOURCES_PATH") {
        roots.push(PathBuf::from(resources).join("magpie"));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        roots.push(parent.join("magpie"));
        roots.push(parent.join("resources").join("magpie"));
    }
    roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets/magpie"));
    roots
}

pub(crate) struct MagpieExecutable {
    pub(crate) path: PathBuf,
    #[allow(dead_code)]
    pub(crate) bundled: bool,
}

pub(crate) fn resolve_magpie_executable(state: &AppState) -> Option<MagpieExecutable> {
    if let Some(override_value) = env_value("AGENTSPLIT_MAGPIE") {
        let cleaned = override_value.trim().trim_matches(['"', '\'']).to_string();
        if !cleaned.is_empty() {
            let raw = PathBuf::from(&cleaned);
            let candidate = if raw.is_absolute() {
                Some(raw.clone())
            } else {
                crate::state::find_executable(&cleaned).or_else(|| {
                    let relative = std::path::absolute(&raw).unwrap_or(raw);
                    relative.is_file().then_some(relative)
                })
            };
            if let Some(path) = candidate
                && path.is_file()
            {
                return Some(MagpieExecutable {
                    path,
                    bundled: false,
                });
            }
        }
    }
    for root in bundled_roots(state) {
        let candidate = root.join(platform_folder()).join(executable_name());
        if candidate.is_file() {
            return Some(MagpieExecutable {
                path: candidate,
                bundled: true,
            });
        }
    }
    crate::state::find_executable("magpie")
        .filter(|path| path.is_file())
        .map(|path| MagpieExecutable {
            path,
            bundled: false,
        })
}

#[allow(dead_code)]
pub(crate) fn resolve_magpie_url() -> String {
    if let Some(explicit) = env_value("AGENTSPLIT_MAGPIE_URL")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let normalized = if regex::Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://")
            .ok()
            .is_some_and(|pattern| pattern.is_match(&explicit))
        {
            explicit
        } else {
            format!("http://{explicit}")
        };
        return normalized.trim_end_matches('/').to_string();
    }
    if let Some(addr) = env_value("MAGPIE_ADDR")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let mut text = addr;
        for prefix in ["http://", "https://"] {
            if text.len() >= prefix.len() && text[..prefix.len()].eq_ignore_ascii_case(prefix) {
                text = text[prefix.len()..].to_string();
                break;
            }
        }
        if text.starts_with("0.0.0.0:") {
            text = format!("127.0.0.1:{}", &text["0.0.0.0:".len()..]);
        } else if text.starts_with("[::]:") {
            text = format!("127.0.0.1:{}", &text["[::]:".len()..]);
        }
        return format!("http://{text}").trim_end_matches('/').to_string();
    }
    DEFAULT_URL.to_string()
}

#[allow(dead_code)]
pub(crate) fn read_bundled_version(state: &AppState) -> Option<String> {
    for root in bundled_roots(state) {
        let Ok(text) = std::fs::read_to_string(root.join("version.json")) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(version) = parsed
            .get("version")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            return Some(version.to_string());
        }
    }
    None
}

#[allow(dead_code)]
pub(crate) fn parse_magpie_models(payload: &Value) -> Value {
    let list: Vec<Value> = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();
    let mut ids: Vec<String> = Vec::new();
    for entry in &list {
        let id = match entry {
            Value::String(text) => text.clone(),
            Value::Object(object) => object
                .get("id")
                .or_else(|| object.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            _ => String::new(),
        };
        if !id.is_empty() && !ids.contains(&id) {
            ids.push(id);
        }
    }
    let mut groups = Vec::new();
    let mut providers: Vec<String> = Vec::new();
    let mut plain = Vec::new();
    for id in &ids {
        if let Some((prefix, _)) = id.split_once('/')
            && !prefix.is_empty()
        {
            if prefix == "group" {
                groups.push(id.clone());
                continue;
            }
            if !providers.contains(&prefix.to_string()) {
                providers.push(prefix.to_string());
            }
        }
        plain.push(id.clone());
    }
    providers.sort();
    let mut sample: Vec<String> = groups.clone();
    sample.extend(plain);
    sample.truncate(24);
    json!({
        "count": ids.len(),
        "groups": groups,
        "providers": providers,
        "sample": sample,
        "ids": ids.iter().take(1000).collect::<Vec<_>>(),
    })
}

fn command_failure(detail: &str) -> String {
    let lines: Vec<&str> = detail
        .split('\n')
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .collect();
    let start = lines.len().saturating_sub(3);
    let joined = lines[start..].join(" | ");
    if joined.is_empty() {
        "未知错误".to_string()
    } else {
        joined.chars().take(500).collect()
    }
}

fn capture_failure_text(error: ApiError) -> String {
    let text = error.body.error;
    if text.trim().is_empty() {
        "未知错误".to_string()
    } else {
        text
    }
}

pub(crate) async fn run_cli(
    executable: &Path,
    args: &[String],
    cwd: &Path,
    timeout_seconds: u64,
) -> Result<String, String> {
    run_cli_with_input(executable, args, cwd, timeout_seconds, None).await
}

pub(crate) async fn run_cli_with_input(
    executable: &Path,
    args: &[String],
    cwd: &Path,
    timeout_seconds: u64,
    input: Option<&str>,
) -> Result<String, String> {
    let exe_text = executable.to_string_lossy().to_string();
    let lower = exe_text.to_ascii_lowercase();
    let outcome = if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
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
        crate::process::capture(&command, &cmd_args, cwd, input, timeout_seconds).await
    } else {
        crate::process::capture(&exe_text, args, cwd, input, timeout_seconds).await
    };
    match outcome {
        Ok(captured) if captured.code == 0 => Ok(captured.stdout),
        Ok(captured) => {
            let detail = if !captured.stderr.trim().is_empty() {
                captured.stderr
            } else if !captured.stdout.trim().is_empty() {
                captured.stdout
            } else {
                format!("CLI exited with code {}", captured.code)
            };
            Err(command_failure(&detail))
        }
        Err(error) => Err(command_failure(&capture_failure_text(error))),
    }
}

async fn quota(state: &AppState) -> Value {
    let Some(executable) = resolve_magpie_executable(state) else {
        return json!({
            "available": false,
            "entries": [],
            "error": "未找到内置 Magpie 可执行文件",
        });
    };
    let args: Vec<String> = vec!["quota".into(), "--json".into()];
    match run_cli(&executable.path, &args, &state.config.cwd, 25).await {
        Ok(stdout) => {
            let output = stdout.trim();
            let Ok(parsed) = serde_json::from_str::<Value>(output) else {
                return json!({
                    "available": true,
                    "entries": [],
                    "error": "无法解析 magpie quota --json 输出",
                });
            };
            let entries: Vec<Value> = parsed
                .as_array()
                .into_iter()
                .flatten()
                .take(50)
                .map(|entry| {
                    let provider = entry
                        .get("provider")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let name = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .unwrap_or(&provider)
                        .to_string();
                    let error = entry
                        .get("error")
                        .filter(|value| crate::task_execution::js_truthy(value))
                        .and_then(|value| crate::task_execution::js_string(Some(value)))
                        .map(|text| text.chars().take(300).collect::<String>())
                        .map(Value::String)
                        .unwrap_or(Value::Null);
                    let windows = entry
                        .get("windows")
                        .and_then(Value::as_array)
                        .map(|list| list.iter().take(8).cloned().collect::<Vec<_>>())
                        .unwrap_or_default();
                    let balance = match entry.get("balance") {
                        Some(value) if !value.is_null() => value.clone(),
                        _ => match entry.get("credits") {
                            Some(value) if !value.is_null() => value.clone(),
                            _ => Value::Null,
                        },
                    };
                    let pin = entry
                        .get("pin")
                        .filter(|value| crate::task_execution::js_truthy(value))
                        .and_then(|value| crate::task_execution::js_string(Some(value)))
                        .map(|text| text.chars().take(120).collect::<String>())
                        .map(Value::String)
                        .unwrap_or(Value::Null);
                    json!({
                        "provider": provider,
                        "name": name,
                        "kind": entry.get("kind").and_then(Value::as_str).unwrap_or(""),
                        "user": entry.get("user").and_then(Value::as_str).unwrap_or(""),
                        "error": error,
                        "windows": windows,
                        "balance": balance,
                        "pin": pin,
                    })
                })
                .collect();
            json!({"available": true, "entries": entries, "error": Value::Null})
        }
        Err(detail) => json!({
            "available": true,
            "entries": [],
            "error": format!("读取 Magpie 配额失败：{detail}"),
        }),
    }
}

async fn usage(state: &AppState, range: Option<&str>) -> Value {
    let clean_range = match range.unwrap_or("") {
        "today" | "7d" | "30d" | "all" => range.unwrap_or("7d"),
        _ => "7d",
    }
    .to_string();
    let Some(executable) = resolve_magpie_executable(state) else {
        return json!({
            "available": false,
            "range": clean_range,
            "text": "",
            "error": "未找到内置 Magpie 可执行文件",
        });
    };
    let args: Vec<String> = vec!["usage".into(), clean_range.clone()];
    match run_cli(&executable.path, &args, &state.config.cwd, 25).await {
        Ok(stdout) => {
            let text = ANSI_PATTERN
                .replace_all(&stdout, "")
                .trim()
                .chars()
                .take(4000)
                .collect::<String>();
            json!({"available": true, "range": clean_range, "text": text, "error": Value::Null})
        }
        Err(detail) => json!({
            "available": true,
            "range": clean_range,
            "text": "",
            "error": format!("读取 Magpie 用量失败：{detail}"),
        }),
    }
}

async fn select_model(state: &AppState, body: &Value) -> ApiResult<Value> {
    let agent = body
        .get("agent")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !AGENT_RE.is_match(&agent) {
        return Err(ApiError::new(400, "INVALID_AGENT", "智能体标识不合法"));
    }
    if !MODEL_RE.is_match(&model) {
        return Err(ApiError::new(400, "INVALID_MODEL", "模型 ID 不合法"));
    }
    let Some(executable) = resolve_magpie_executable(state) else {
        return Err(ApiError::new(
            400,
            "MAGPIE_UNAVAILABLE",
            "未找到内置 Magpie 可执行文件",
        ));
    };
    let args: Vec<String> = vec![agent.clone(), model.clone()];
    match run_cli(&executable.path, &args, &state.config.cwd, 30).await {
        Ok(stdout) => Ok(json!({
            "ok": true,
            "agent": agent,
            "model": model,
            "output": stdout.trim().chars().take(1000).collect::<String>(),
        })),
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_MODEL_FAILED",
            format!("Magpie 切换模型失败：{detail}"),
        )),
    }
}

static PLUGIN_SPEC_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^[A-Za-z0-9@][A-Za-z0-9@._/:+-]{0,180}$").expect("plugin spec")
});
static PLUGIN_SOURCE_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^[A-Za-z0-9@./][A-Za-z0-9@._/:%~+-]{0,200}$").expect("plugin source")
});
static PLUGIN_STATE_LINE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^(\S+)\s+(on|off)$").expect("plugin state line"));

struct RedactPattern {
    pattern: regex::Regex,
    replacement: &'static str,
}

static LOG_REDACTIONS: LazyLock<Vec<RedactPattern>> =
    LazyLock::new(|| {
        [
        (r"(?i)([?&](?:k|key|token|api[_-]?key|apikey)=)[^&\s]+", "$1<redacted>"),
        (r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+", "$1<redacted>"),
        (r"\bsk-[A-Za-z0-9_-]{8,}\b", "<redacted>"),
        (r"\bembit_[A-Za-z0-9_-]{8,}\b", "<redacted>"),
        (r"\bAIza[0-9A-Za-z_-]{16,}\b", "<redacted>"),
        (
            r#"(?i)((?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?)[^\s"',;]+"#,
            "$1<redacted>",
        ),
    ]
    .into_iter()
    .filter_map(|(source, replacement)| {
        regex::Regex::new(source).ok().map(|pattern| RedactPattern {
            pattern,
            replacement,
        })
    })
    .collect()
    });

static EXTRA_KEY_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?i)\b(key|api_key|apiKey)=([^\s'"<>]+)"#).expect("provider key")
});

pub(crate) fn redact_magpie_log_line(value: &str) -> String {
    let mut text = value.to_string();
    for redaction in LOG_REDACTIONS.iter() {
        text = redaction
            .pattern
            .replace_all(&text, redaction.replacement)
            .into_owned();
    }
    text.chars().take(600).collect()
}

fn scrub_provider_output(text: &str) -> String {
    let redacted = redact_magpie_log_line(text);
    EXTRA_KEY_RE
        .replace_all(&redacted, "$1=<redacted>")
        .trim()
        .to_string()
}

fn resolve_cli(state: &AppState) -> Option<PathBuf> {
    resolve_magpie_executable(state).map(|executable| executable.path)
}

async fn plugins_list(state: &AppState) -> Value {
    let Some(executable) = resolve_cli(state) else {
        return json!({
            "available": false,
            "installed": [],
            "providers": [],
            "builtins": [],
            "error": "未找到内置 Magpie 可执行文件",
        });
    };
    let cwd = &state.config.cwd;
    let list_args: Vec<String> = vec!["plugin".into(), "list".into(), "--json".into()];
    let dump_args: Vec<String> = vec!["plugin".into(), "dump".into(), "--json".into()];
    let state_args: Vec<String> = vec!["plugins".into()];
    let (list_result, dump_result, state_result) = tokio::join!(
        run_cli(&executable, &list_args, cwd, 25),
        run_cli(&executable, &dump_args, cwd, 25),
        run_cli(&executable, &state_args, cwd, 12),
    );
    let error_result = |detail: String| {
        json!({
            "available": true,
            "installed": [],
            "providers": [],
            "builtins": [],
            "error": format!("读取 Magpie 插件失败：{detail}"),
        })
    };
    let list_stdout = match list_result {
        Ok(stdout) => stdout,
        Err(detail) => return error_result(detail),
    };
    let Ok(list) = serde_json::from_str::<Value>(list_stdout.trim()) else {
        return error_result("无法解析 plugin list 输出".to_string());
    };
    let dump = match dump_result {
        Ok(stdout) => match serde_json::from_str::<Value>(stdout.trim()) {
            Ok(value) => Some(value),
            Err(_) => return error_result("无法解析 plugin dump 输出".to_string()),
        },
        Err(_) => None,
    };
    let mut state_map: HashMap<String, bool> = HashMap::new();
    if let Ok(stdout) = state_result {
        let cleaned = ANSI_PATTERN.replace_all(&stdout, "");
        for line in cleaned.split('\n') {
            let trimmed = line.trim();
            if let Some(captures) = PLUGIN_STATE_LINE_RE.captures(trimmed) {
                state_map.insert(captures[1].to_string(), &captures[2] == "on");
            }
        }
    }
    let loaded = list
        .get("loaded")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut loaded_specs: Vec<String> = Vec::new();
    let mut provides_map: HashMap<String, Vec<String>> = HashMap::new();
    for item in &loaded {
        let spec = item
            .get("spec")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !spec.is_empty() {
            loaded_specs.push(spec.clone());
        }
        let provides = item
            .get("provides")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|value| crate::task_execution::js_string(Some(value)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        provides_map.insert(spec, provides);
    }
    let mut installed = Vec::new();
    for plugin in list
        .get("plugins")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let spec = plugin
            .get("spec")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if spec.is_empty() {
            continue;
        }
        let is_loaded = loaded_specs.contains(&spec);
        let enabled = state_map.get(&spec).copied().unwrap_or(is_loaded);
        let added_at = plugin
            .get("addedAt")
            .filter(|value| crate::task_execution::js_truthy(value))
            .cloned()
            .unwrap_or(Value::Null);
        installed.push(json!({
            "spec": spec,
            "addedAt": added_at,
            "enabled": enabled,
            "loaded": is_loaded,
            "provides": provides_map.get(&spec).cloned().unwrap_or_default(),
        }));
        if installed.len() >= 100 {
            break;
        }
    }
    let mut providers = Vec::new();
    for provider in list
        .get("providers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = provider
            .get("id")
            .and_then(|value| crate::task_execution::js_string(Some(value)))
            .unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let name = provider
            .get("name")
            .filter(|value| crate::task_execution::js_truthy(value))
            .and_then(|value| crate::task_execution::js_string(Some(value)))
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| id.clone());
        let spec = provider
            .get("spec")
            .and_then(|value| crate::task_execution::js_string(Some(value)))
            .unwrap_or_default();
        let mut methods = Vec::new();
        for method in provider
            .get("methods")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let value = method
                .get("labels")
                .and_then(|labels| labels.get("zh"))
                .filter(|value| crate::task_execution::js_truthy(value))
                .or_else(|| {
                    method
                        .get("label")
                        .filter(|value| crate::task_execution::js_truthy(value))
                });
            if let Some(value) = value {
                methods.push(value.clone());
                if methods.len() >= 4 {
                    break;
                }
            }
        }
        providers.push(json!({
            "id": id,
            "name": name,
            "spec": spec,
            "methods": methods,
            "usage": provider.get("usage").is_some_and(crate::task_execution::js_truthy),
        }));
        if providers.len() >= 100 {
            break;
        }
    }
    let mut builtins = Vec::new();
    if let Some(dump) = &dump {
        for plugin in dump
            .get("plugins")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = plugin
                .get("id")
                .and_then(|value| crate::task_execution::js_string(Some(value)))
                .unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            builtins.push(json!({
                "id": id,
                "enabled": plugin.get("enabled").is_some_and(crate::task_execution::js_truthy),
                "state": plugin.get("state").and_then(|value| crate::task_execution::js_string(Some(value))).unwrap_or_default(),
                "source": plugin.get("source").and_then(|value| crate::task_execution::js_string(Some(value))).unwrap_or_default(),
            }));
        }
    }
    let file = dump
        .as_ref()
        .and_then(|dump| dump.get("file"))
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    let preset = dump
        .as_ref()
        .and_then(|dump| dump.get("preset"))
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    json!({
        "available": true,
        "installed": installed,
        "providers": providers,
        "builtins": builtins,
        "file": file,
        "preset": preset,
        "error": Value::Null,
    })
}

fn require_executable(state: &AppState) -> ApiResult<PathBuf> {
    resolve_cli(state)
        .ok_or_else(|| ApiError::new(400, "MAGPIE_UNAVAILABLE", "未找到内置 Magpie 可执行文件"))
}

fn body_string(body: &Value, key: &str) -> String {
    body.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

async fn plugin_set_state(state: &AppState, action: &str, spec: &str) -> ApiResult<Value> {
    let action = action.trim();
    if action != "on" && action != "off" {
        return Err(ApiError::new(
            400,
            "INVALID_PLUGIN_ACTION",
            "不支持的插件操作",
        ));
    }
    let spec = spec.trim();
    if !PLUGIN_SPEC_RE.is_match(spec) {
        return Err(ApiError::new(400, "INVALID_PLUGIN", "插件名称不合法"));
    }
    let executable = require_executable(state)?;
    let args: Vec<String> = vec!["plugin".into(), action.into(), spec.into()];
    match run_cli(&executable, &args, &state.config.cwd, 60).await {
        Ok(stdout) => Ok(json!({
            "ok": true,
            "action": action,
            "spec": spec,
            "output": stdout.trim().chars().take(1000).collect::<String>(),
        })),
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_PLUGIN_FAILED",
            format!("Magpie 插件操作失败：{detail}"),
        )),
    }
}

fn clean_plugin_spec(spec: &str) -> ApiResult<String> {
    let clean = spec.trim();
    if clean.is_empty() || clean.starts_with('-') || !PLUGIN_SOURCE_RE.is_match(clean) {
        return Err(ApiError::new(400, "INVALID_PLUGIN", "插件名称或来源不合法"));
    }
    Ok(clean.to_string())
}

async fn plugin_install(state: &AppState, spec: &str) -> ApiResult<Value> {
    let clean = clean_plugin_spec(spec)?;
    let executable = require_executable(state)?;
    let args: Vec<String> = vec!["plugin".into(), "add".into(), clean.clone()];
    match run_cli(&executable, &args, &state.config.cwd, 120).await {
        Ok(stdout) => Ok(json!({
            "ok": true,
            "action": "add",
            "spec": clean,
            "output": scrub_provider_output(&stdout).chars().take(2000).collect::<String>(),
        })),
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_PLUGIN_INSTALL_FAILED",
            format!(
                "安装 Magpie 插件失败：{}",
                scrub_provider_output(&detail)
                    .chars()
                    .take(500)
                    .collect::<String>()
            ),
        )),
    }
}

async fn plugin_remove(state: &AppState, spec: &str) -> ApiResult<Value> {
    let clean = clean_plugin_spec(spec)?;
    let executable = require_executable(state)?;
    let args: Vec<String> = vec!["plugin".into(), "rm".into(), clean.clone()];
    match run_cli(&executable, &args, &state.config.cwd, 120).await {
        Ok(stdout) => Ok(json!({
            "ok": true,
            "action": "rm",
            "spec": clean,
            "output": scrub_provider_output(&stdout).chars().take(2000).collect::<String>(),
        })),
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_PLUGIN_REMOVE_FAILED",
            format!(
                "卸载 Magpie 插件失败：{}",
                scrub_provider_output(&detail)
                    .chars()
                    .take(500)
                    .collect::<String>()
            ),
        )),
    }
}

async fn plugin_autoupdate(state: &AppState, spec: &str, mode: &str) -> ApiResult<Value> {
    let clean = clean_plugin_spec(spec)?;
    let mode = mode.trim();
    if !["on", "off", "default"].contains(&mode) {
        return Err(ApiError::new(
            400,
            "INVALID_PLUGIN_AUTOUPDATE",
            "不支持的插件自动更新选项",
        ));
    }
    let executable = require_executable(state)?;
    let args: Vec<String> = vec![
        "plugin".into(),
        "autoupdate".into(),
        clean.clone(),
        mode.into(),
    ];
    match run_cli(&executable, &args, &state.config.cwd, 60).await {
        Ok(stdout) => Ok(json!({
            "ok": true,
            "spec": clean,
            "mode": mode,
            "output": scrub_provider_output(&stdout).chars().take(1000).collect::<String>(),
        })),
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_PLUGIN_AUTOUPDATE_FAILED",
            format!(
                "设置插件自动更新失败：{}",
                scrub_provider_output(&detail)
                    .chars()
                    .take(500)
                    .collect::<String>()
            ),
        )),
    }
}

async fn plugin_update(state: &AppState) -> ApiResult<Value> {
    let executable = require_executable(state)?;
    let args: Vec<String> = vec!["plugin".into(), "update".into()];
    match run_cli(&executable, &args, &state.config.cwd, 120).await {
        Ok(stdout) => Ok(json!({
            "ok": true,
            "output": stdout.trim().chars().take(2000).collect::<String>(),
        })),
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_PLUGIN_UPDATE_FAILED",
            format!("更新 Magpie 插件失败：{detail}"),
        )),
    }
}

static PROVIDER_ID_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$").expect("provider id"));
static ALREADY_ADDED_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)already added|已经添加").expect("already added"));
const PROVIDER_PROTOCOLS: [&str; 4] = ["chat", "anthropic", "responses", "gemini"];
const PENDING_PROVIDER_KEY: &str = "__agentsplit_pending__";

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

fn providers_config_dir() -> PathBuf {
    if let Some(xdg) = env_value("XDG_CONFIG_HOME")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return resolve_path(&xdg).join("magpie");
    }
    home_dir().join(".config").join("magpie")
}

fn providers_file_path() -> PathBuf {
    providers_config_dir().join("providers.json")
}

fn body_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(value) => crate::task_execution::js_string(Some(value)).unwrap_or_default(),
    }
}

fn read_providers_file() -> (PathBuf, Vec<Value>, Option<String>) {
    let file = providers_file_path();
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return (file, Vec::new(), None);
        }
        Err(error) => {
            return (
                file,
                Vec::new(),
                Some(format!("无法读取 Magpie providers.json：{error}")),
            );
        }
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(parsed) => parsed,
        Err(error) => {
            return (
                file,
                Vec::new(),
                Some(format!("无法读取 Magpie providers.json：{error}")),
            );
        }
    };
    let records = parsed
        .get("providers")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.is_object())
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    (file, records, None)
}

fn require_readable_providers() -> ApiResult<(PathBuf, Vec<Value>)> {
    let (file, records, error) = read_providers_file();
    if let Some(error) = error {
        return Err(ApiError::new(500, "MAGPIE_PROVIDERS_UNREADABLE", error));
    }
    Ok((file, records))
}

fn public_provider_record(record: &Value) -> Value {
    let Some(object) = record.as_object() else {
        return json!({
            "id": "",
            "name": "",
            "protocols": [],
            "protocol": "chat",
            "urls": {},
            "baseUrl": "",
            "modelCount": 0,
            "models": [],
            "hasKey": false,
            "edited": Value::Null,
        });
    };
    let mut urls = Map::new();
    let mut protocols = Vec::new();
    for protocol in PROVIDER_PROTOCOLS {
        let field = if protocol == "chat" { "chat" } else { protocol };
        if let Some(Value::String(value)) = object.get(field)
            && !value.trim().is_empty()
        {
            urls.insert(protocol.to_string(), Value::String(value.clone()));
            protocols.push(protocol);
        }
    }
    let models: Vec<String> = object
        .get("models")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| crate::task_execution::js_string(Some(item)).unwrap_or_default())
                .filter(|item| !item.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let protocol = protocols.first().copied().unwrap_or("chat").to_string();
    let base_url = urls.get(&protocol).cloned().unwrap_or_else(|| json!(""));
    let id = object
        .get("id")
        .filter(|value| crate::task_execution::js_truthy(value))
        .and_then(|value| crate::task_execution::js_string(Some(value)))
        .unwrap_or_default();
    let name = object
        .get("name")
        .filter(|value| crate::task_execution::js_truthy(value))
        .and_then(|value| crate::task_execution::js_string(Some(value)))
        .or_else(|| {
            object
                .get("id")
                .filter(|value| crate::task_execution::js_truthy(value))
                .and_then(|value| crate::task_execution::js_string(Some(value)))
        })
        .unwrap_or_default();
    let edited = object
        .get("edited")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    json!({
        "id": id,
        "name": name,
        "protocols": protocols,
        "protocol": protocol,
        "urls": Value::Object(urls),
        "baseUrl": base_url,
        "modelCount": models.len(),
        "models": models.iter().take(100).cloned().collect::<Vec<_>>(),
        "hasKey": object.get("key").is_some_and(crate::task_execution::js_truthy),
        "edited": edited,
    })
}

fn write_providers_file(value: &Value) -> bool {
    let file = providers_file_path();
    if let Some(parent) = file.parent()
        && std::fs::create_dir_all(parent).is_err()
    {
        return false;
    }
    let Ok(text) = serde_json::to_string_pretty(value) else {
        return false;
    };
    let tmp = file.with_file_name(format!(
        "providers.json.tmp-{}-{}",
        std::process::id(),
        crate::processes::now_ms()
    ));
    if std::fs::write(&tmp, format!("{text}\n")).is_err() {
        return false;
    }
    if std::fs::rename(&tmp, &file).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    true
}

fn remove_provider_from_file(id: &str) -> bool {
    let file = providers_file_path();
    let Ok(text) = std::fs::read_to_string(&file) else {
        return false;
    };
    let Ok(mut parsed) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let Some(items) = parsed.get_mut("providers").and_then(Value::as_array_mut) else {
        return false;
    };
    let before = items.len();
    items.retain(|item| !(item.is_object() && body_text(item.get("id")) == id));
    if items.len() == before {
        return false;
    }
    write_providers_file(&parsed)
}

fn clean_provider_name(value: Option<&Value>) -> ApiResult<String> {
    let name = body_text(value).trim().to_string();
    if name.is_empty() || name.chars().count() > 80 || name.contains(['\r', '\n']) {
        return Err(ApiError::new(
            400,
            "INVALID_PROVIDER_NAME",
            "Provider 名称不能为空且最多 80 个字符",
        ));
    }
    Ok(name)
}

fn clean_provider_url(value: Option<&Value>) -> ApiResult<String> {
    let raw = body_text(value).trim().to_string();
    if raw.is_empty() {
        return Err(ApiError::new(400, "INVALID_BASE_URL", "请填写 Base URL"));
    }
    let Ok(url) = url::Url::parse(&raw) else {
        return Err(ApiError::new(400, "INVALID_BASE_URL", "Base URL 不合法"));
    };
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(ApiError::new(
            400,
            "INVALID_BASE_URL",
            "Base URL 必须是 HTTP(S) 地址且不能包含凭据",
        ));
    }
    Ok(url.to_string().trim_end_matches('/').to_string())
}

fn clean_provider_api_key(value: Option<&Value>, required: bool) -> ApiResult<String> {
    let key = body_text(value).trim().to_string();
    if key.is_empty() {
        if required {
            return Err(ApiError::new(400, "INVALID_API_KEY", "请填写 API Key"));
        }
        return Ok(key);
    }
    if key.chars().count() > 512 || key.chars().any(char::is_whitespace) {
        return Err(ApiError::new(400, "INVALID_API_KEY", "API Key 格式不合法"));
    }
    Ok(key)
}

fn clean_provider_protocol(value: Option<&Value>) -> ApiResult<String> {
    let raw = body_text(value);
    let protocol = raw.trim();
    let protocol = if protocol.is_empty() {
        "chat"
    } else {
        protocol
    };
    if !PROVIDER_PROTOCOLS.contains(&protocol) {
        return Err(ApiError::new(
            400,
            "INVALID_PROTOCOL",
            "不支持的 Provider 协议",
        ));
    }
    Ok(protocol.to_string())
}

fn clean_provider_models(value: Option<&Value>) -> ApiResult<Vec<String>> {
    let raw: Vec<String> = match value {
        Some(Value::Array(items)) => items.iter().map(|item| body_text(Some(item))).collect(),
        Some(Value::String(text)) => text.split(',').map(str::to_string).collect(),
        _ => Vec::new(),
    };
    let mut models: Vec<String> = Vec::new();
    for item in raw {
        let id = item.trim().to_string();
        if id.is_empty() {
            continue;
        }
        if id.chars().count() > 200 || id.contains(',') || id.contains(['\r', '\n']) {
            return Err(ApiError::new(
                400,
                "INVALID_MODELS",
                format!(
                    "模型 ID 不合法：{}",
                    id.chars().take(60).collect::<String>()
                ),
            ));
        }
        if !models.contains(&id) {
            models.push(id);
        }
        if models.len() > 200 {
            break;
        }
    }
    Ok(models)
}

fn provider_endpoint_field(protocol: &str) -> &str {
    if protocol == "chat" { "url" } else { protocol }
}

fn provider_record_protocol(record: &Value) -> String {
    for protocol in PROVIDER_PROTOCOLS {
        let field = if protocol == "chat" { "chat" } else { protocol };
        if let Some(value) = record.get(field).and_then(Value::as_str)
            && !value.trim().is_empty()
        {
            return protocol.to_string();
        }
    }
    String::new()
}

fn validate_provider_id(value: Option<&Value>) -> ApiResult<String> {
    let id = body_text(value).trim().to_string();
    if !PROVIDER_ID_RE.is_match(&id) {
        return Err(ApiError::new(
            400,
            "INVALID_PROVIDER_ID",
            "Provider ID 不合法",
        ));
    }
    Ok(id)
}

fn base36(mut value: u128) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_string();
    }
    let mut out = Vec::new();
    while value > 0 {
        out.push(DIGITS[(value % 36) as usize] as char);
        value /= 36;
    }
    out.iter().rev().collect()
}

fn make_ui_provider_id(name: &str, existing: &std::collections::HashSet<String>) -> String {
    let lowered = name.to_lowercase();
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in lowered.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    let slug = slug.trim_matches('-').chars().take(24).collect::<String>();
    let slug = if slug.is_empty() {
        "provider".to_string()
    } else {
        slug
    };
    for _ in 0..8 {
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let candidate = format!("ui-{slug}-{}", &suffix[..4]);
        if !existing.contains(&candidate) {
            return candidate;
        }
    }
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("ui-{slug}-{}", base36(timestamp))
}

fn provider_failure_text(detail: &str) -> String {
    scrub_provider_output(detail).chars().take(500).collect()
}

fn list_providers_value() -> Value {
    let (file, records, error) = read_providers_file();
    let providers: Vec<Value> = records
        .iter()
        .map(public_provider_record)
        .filter(|provider| {
            provider
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
        })
        .collect();
    json!({
        "available": true,
        "configFile": file.to_string_lossy(),
        "providers": providers,
        "error": error,
    })
}

async fn provider_add(state: &AppState, body: &Value) -> ApiResult<Value> {
    let executable = require_executable(state)?;
    let name = clean_provider_name(body.get("name"))?;
    let protocol = clean_provider_protocol(body.get("protocol"))?;
    let base_url = clean_provider_url(body.get("baseUrl"))?;
    let api_key = clean_provider_api_key(body.get("apiKey"), true)?;
    let models = clean_provider_models(body.get("models"))?;
    let (_file, records) = require_readable_providers()?;
    let existing: std::collections::HashSet<String> = records
        .iter()
        .map(|record| body_text(record.get("id")))
        .collect();
    let id = make_ui_provider_id(&name, &existing);
    let mut args: Vec<String> = vec![
        "provider".into(),
        "add".into(),
        id.clone(),
        format!("id={id}"),
        format!("name={name}"),
        format!("{}={base_url}", provider_endpoint_field(&protocol)),
    ];
    if !models.is_empty() {
        args.push(format!("models={}", models.join(",")));
    }
    args.push(format!("key={PENDING_PROVIDER_KEY}"));
    match run_cli(&executable, &args, &state.config.cwd, 60).await {
        Ok(stdout) => {
            let output = scrub_provider_output(&stdout);
            if ALREADY_ADDED_RE.is_match(&output) {
                return Err(ApiError::new(
                    409,
                    "PROVIDER_EXISTS",
                    "Magpie 中已存在同名 Provider，请重试",
                ));
            }
        }
        Err(detail) => {
            return Err(ApiError::new(
                502,
                "MAGPIE_PROVIDER_FAILED",
                format!("添加 Provider 失败：{}", provider_failure_text(&detail)),
            ));
        }
    }
    let key_input = format!("{api_key}\n");
    let key_args: Vec<String> = vec!["provider".into(), "key".into(), id.clone(), "-".into()];
    if let Err(detail) = run_cli_with_input(
        &executable,
        &key_args,
        &state.config.cwd,
        60,
        Some(&key_input),
    )
    .await
    {
        let rm_args: Vec<String> = vec!["provider".into(), "rm".into(), id.clone()];
        let cleaned = match run_cli(&executable, &rm_args, &state.config.cwd, 15).await {
            Ok(_) => true,
            Err(_) => remove_provider_from_file(&id),
        };
        let cleanup_text = if cleaned {
            "已清理占位 Provider".to_string()
        } else {
            format!("占位 Provider {id} 清理失败，请手动删除")
        };
        return Err(ApiError::new(
            502,
            "MAGPIE_PROVIDER_KEY_FAILED",
            format!(
                "Provider 已创建但设置 Key 失败（{cleanup_text}）：{}",
                provider_failure_text(&detail)
            ),
        ));
    }
    let (_file, refreshed, _) = read_providers_file();
    let record = refreshed
        .into_iter()
        .find(|record| body_text(record.get("id")) == id);
    let provider = if let Some(record) = record {
        public_provider_record(&record)
    } else {
        let mut fallback = Map::new();
        fallback.insert("id".into(), json!(id));
        fallback.insert("name".into(), json!(name));
        fallback.insert(provider_endpoint_field(&protocol).into(), json!(base_url));
        fallback.insert("models".into(), json!(models));
        fallback.insert("key".into(), json!(api_key));
        public_provider_record(&Value::Object(fallback))
    };
    Ok(json!({"ok": true, "provider": provider}))
}

async fn provider_update(state: &AppState, body: &Value) -> ApiResult<Value> {
    let executable = require_executable(state)?;
    let id = validate_provider_id(body.get("id"))?;
    let (_file, records) = require_readable_providers()?;
    let Some(record) = records
        .iter()
        .find(|record| body_text(record.get("id")) == id)
        .cloned()
    else {
        return Err(ApiError::new(404, "PROVIDER_NOT_FOUND", "Provider 不存在"));
    };
    let protocol = {
        let value = provider_record_protocol(&record);
        if value.is_empty() {
            "chat".to_string()
        } else {
            value
        }
    };
    let missing_name = body.get("name").is_none()
        || matches!(body.get("name"), Some(Value::String(text)) if text.is_empty());
    let clean_name = if missing_name {
        let current = body_text(record.get("name"));
        if current.is_empty() {
            body_text(record.get("id"))
        } else {
            current
        }
    } else {
        clean_provider_name(body.get("name"))?
    };
    let field = if protocol == "chat" {
        "chat"
    } else {
        protocol.as_str()
    };
    let existing_url = body_text(record.get(field));
    let missing_url = body.get("baseUrl").is_none()
        || matches!(body.get("baseUrl"), Some(Value::String(text)) if text.is_empty());
    let clean_url = if missing_url {
        existing_url
    } else {
        clean_provider_url(body.get("baseUrl"))?
    };
    if clean_url.is_empty() {
        return Err(ApiError::new(400, "INVALID_BASE_URL", "请填写 Base URL"));
    }
    let clean_key = clean_provider_api_key(body.get("apiKey"), false)?;
    let explicit_models = body
        .get("models")
        .filter(|value| !value.is_null())
        .map(|value| clean_provider_models(Some(value)))
        .transpose()?;
    let mut args: Vec<String> = vec![
        "provider".into(),
        "set".into(),
        id.clone(),
        format!("name={clean_name}"),
        format!("{}={clean_url}", provider_endpoint_field(&protocol)),
    ];
    if let Some(models) = &explicit_models {
        args.push(format!("models={}", models.join(",")));
    }
    if let Err(detail) = run_cli(&executable, &args, &state.config.cwd, 60).await {
        return Err(ApiError::new(
            502,
            "MAGPIE_PROVIDER_UPDATE_FAILED",
            format!("更新 Provider 失败：{}", provider_failure_text(&detail)),
        ));
    }
    if !clean_key.is_empty() {
        let key_input = format!("{clean_key}\n");
        let key_args: Vec<String> = vec!["provider".into(), "key".into(), id.clone(), "-".into()];
        if let Err(detail) = run_cli_with_input(
            &executable,
            &key_args,
            &state.config.cwd,
            60,
            Some(&key_input),
        )
        .await
        {
            return Err(ApiError::new(
                502,
                "MAGPIE_PROVIDER_KEY_FAILED",
                format!(
                    "Provider 其他设置已保存，但更新 Key 失败：{}",
                    provider_failure_text(&detail)
                ),
            ));
        }
    }
    let (_file, refreshed, _) = read_providers_file();
    let updated = refreshed
        .into_iter()
        .find(|record| body_text(record.get("id")) == id);
    Ok(json!({
        "ok": true,
        "provider": public_provider_record(updated.as_ref().unwrap_or(&record)),
    }))
}

async fn provider_remove(state: &AppState, body: &Value) -> ApiResult<Value> {
    let executable = require_executable(state)?;
    let id = validate_provider_id(body.get("id"))?;
    let (_file, records) = require_readable_providers()?;
    if !records
        .iter()
        .any(|record| body_text(record.get("id")) == id)
    {
        return Err(ApiError::new(404, "PROVIDER_NOT_FOUND", "Provider 不存在"));
    }
    let args: Vec<String> = vec!["provider".into(), "rm".into(), id.clone()];
    if let Err(detail) = run_cli(&executable, &args, &state.config.cwd, 30).await {
        return Err(ApiError::new(
            502,
            "MAGPIE_PROVIDER_DELETE_FAILED",
            format!("删除 Provider 失败：{}", provider_failure_text(&detail)),
        ));
    }
    Ok(json!({"ok": true, "id": id}))
}

async fn run_provider_test(
    executable: &Path,
    id: &str,
    cwd: &Path,
) -> Result<(bool, String), String> {
    let args: Vec<String> = vec!["provider".into(), "test".into(), id.to_string()];
    match run_cli(executable, &args, cwd, 60).await {
        Ok(stdout) => {
            let output: String = scrub_provider_output(&stdout).chars().take(4000).collect();
            let lower = output.to_lowercase();
            let ok = !output.is_empty()
                && !output.contains('✗')
                && !lower.contains("failed")
                && !lower.contains("error");
            Ok((ok, output))
        }
        Err(detail) => Err(format!(
            "测试 Provider 失败：{}",
            provider_failure_text(&detail)
        )),
    }
}

async fn provider_test(state: &AppState, body: &Value) -> ApiResult<Value> {
    let executable = require_executable(state)?;
    let id = validate_provider_id(body.get("id"))?;
    match run_provider_test(&executable, &id, &state.config.cwd).await {
        Ok((ok, output)) => Ok(json!({"ok": ok, "id": id, "output": output})),
        Err(message) => Err(ApiError::new(502, "MAGPIE_PROVIDER_TEST_FAILED", message)),
    }
}

async fn provider_test_all(state: &AppState) -> ApiResult<Value> {
    let Some(executable) = resolve_cli(state) else {
        return Ok(json!({
            "ok": false,
            "passed": 0,
            "failed": 0,
            "total": 0,
            "results": [],
            "error": "未找到内置 Magpie 可执行文件",
        }));
    };
    let (_file, records, error) = read_providers_file();
    if let Some(error) = error {
        return Ok(json!({
            "ok": false,
            "passed": 0,
            "failed": 0,
            "total": 0,
            "results": [],
            "error": error,
        }));
    }
    let providers: Vec<Value> = records
        .iter()
        .map(public_provider_record)
        .filter(|provider| {
            provider
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
        })
        .collect();
    let mut results = Vec::new();
    let mut passed = 0usize;
    for provider in &providers {
        let id = provider
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let name = provider
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match run_provider_test(&executable, &id, &state.config.cwd).await {
            Ok((ok, output)) => {
                if ok {
                    passed += 1;
                }
                results.push(json!({"id": id, "name": name, "ok": ok, "output": output}));
            }
            Err(message) => {
                results.push(json!({
                    "id": id,
                    "name": name,
                    "ok": false,
                    "output": message,
                    "error": message,
                }));
            }
        }
    }
    let total = results.len();
    let failed = total - passed;
    Ok(json!({
        "ok": failed == 0,
        "passed": passed,
        "failed": failed,
        "total": total,
        "results": results,
        "error": Value::Null,
    }))
}

fn profiles_file_path() -> PathBuf {
    providers_config_dir().join("profiles.json")
}

fn read_profiles_file() -> (PathBuf, Vec<String>, Option<String>) {
    let file = profiles_file_path();
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return (file, Vec::new(), None);
        }
        Err(error) => {
            return (
                file,
                Vec::new(),
                Some(format!("无法读取 Magpie profiles.json：{error}")),
            );
        }
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(parsed) => parsed,
        Err(error) => {
            return (
                file,
                Vec::new(),
                Some(format!("无法读取 Magpie profiles.json：{error}")),
            );
        }
    };
    let mut names: Vec<String> = parsed
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    names.sort();
    (file, names, None)
}

fn list_profiles_value() -> Value {
    let (file, names, error) = read_profiles_file();
    let profiles: Vec<Value> = names
        .into_iter()
        .map(|name| json!({"name": name}))
        .collect();
    json!({
        "available": true,
        "configFile": file.to_string_lossy(),
        "profiles": profiles,
        "error": error,
    })
}

fn clean_profile_name(value: Option<&Value>) -> ApiResult<String> {
    let name = body_text(value).trim().to_string();
    if name.is_empty()
        || name.chars().count() > 60
        || name.starts_with('-')
        || name.contains(['\r', '\n', '/', '\\'])
    {
        return Err(ApiError::new(
            400,
            "INVALID_PROFILE_NAME",
            "Profile 名称不合法（1–60 字符，不能以 - 开头或包含斜杠）",
        ));
    }
    Ok(name)
}

async fn profile_action(state: &AppState, body: &Value) -> ApiResult<Value> {
    let action = body_string(body, "action");
    if !["save", "use", "rm", "rename"].contains(&action.as_str()) {
        return Err(ApiError::new(
            400,
            "INVALID_PROFILE_ACTION",
            "不支持的 Profile 操作",
        ));
    }
    let name = clean_profile_name(body.get("name"))?;
    let new_name = if action == "rename" {
        let value = clean_profile_name(body.get("newName"))?;
        if value == name {
            return Err(ApiError::new(
                400,
                "INVALID_PROFILE_NAME",
                "新旧 Profile 名称不能相同",
            ));
        }
        Some(value)
    } else {
        None
    };
    let executable = require_executable(state)?;
    let args: Vec<String> = if action == "rename" {
        vec![
            "rename".into(),
            name.clone(),
            new_name.clone().unwrap_or_default(),
        ]
    } else {
        vec![action.clone(), name.clone()]
    };
    match run_cli(&executable, &args, &state.config.cwd, 60).await {
        Ok(stdout) => {
            let output: String = scrub_provider_output(&stdout).chars().take(2000).collect();
            let mut value = Map::new();
            value.insert("ok".into(), json!(true));
            value.insert("action".into(), json!(action));
            value.insert("name".into(), json!(name));
            if let Some(new_name) = new_name {
                value.insert("newName".into(), json!(new_name));
            }
            value.insert("output".into(), json!(output));
            Ok(Value::Object(value))
        }
        Err(detail) => Err(ApiError::new(
            502,
            "MAGPIE_PROFILE_FAILED",
            format!("Profile 操作失败：{}", provider_failure_text(&detail)),
        )),
    }
}

fn project_profiles_file(state: &AppState) -> PathBuf {
    state.config.home.join("project-profiles.json")
}

fn normalize_project_profile_key(project_path: &str) -> String {
    let raw = project_path.trim();
    let raw = if raw.is_empty() { "." } else { raw };
    let resolved = resolve_path(raw);
    let mut normalized = PathBuf::new();
    for component in resolved.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    let mut text = normalized.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        while text.len() > 3 && text.ends_with('\\') {
            text.pop();
        }
        text.to_lowercase()
    } else {
        text.trim_end_matches('/').to_string()
    }
}

fn read_profile_store(file: &Path, strict: bool) -> ApiResult<Map<String, Value>> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => {
            if !strict {
                return Ok(Map::new());
            }
            return Err(ApiError::new(
                503,
                "PROFILE_BINDINGS_UNREADABLE",
                format!("无法读取工程 Profile 绑定文件，已停止写入以免覆盖：{error}"),
            ));
        }
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(parsed) => parsed,
        Err(_) => {
            if !strict {
                return Ok(Map::new());
            }
            return Err(ApiError::new(
                500,
                "PROFILE_BINDINGS_CORRUPT",
                format!(
                    "工程 Profile 绑定文件已损坏，请修复或移走后重试：{}",
                    file.to_string_lossy()
                ),
            ));
        }
    };
    Ok(parsed
        .get("bindings")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default())
}

fn write_profile_store(file: &Path, bindings: &Map<String, Value>) -> ApiResult<()> {
    if let Some(parent) = file.parent()
        && std::fs::create_dir_all(parent).is_err()
    {
        return Err(ApiError::new(
            500,
            "PROFILE_BINDINGS_WRITE_FAILED",
            "无法写入工程 Profile 绑定文件",
        ));
    }
    let text = serde_json::to_string_pretty(&json!({"bindings": bindings}))
        .map_err(|error| ApiError::new(500, "PROFILE_BINDINGS_WRITE_FAILED", error.to_string()))?;
    let tmp = file.with_file_name(format!(
        "project-profiles.json.tmp-{}-{}",
        std::process::id(),
        crate::processes::now_ms()
    ));
    std::fs::write(&tmp, format!("{text}\n"))
        .and_then(|_| std::fs::rename(&tmp, file))
        .map_err(|error| {
            let _ = std::fs::remove_file(&tmp);
            ApiError::new(500, "PROFILE_BINDINGS_WRITE_FAILED", error.to_string())
        })
}

fn get_profile_binding(file: &Path, project_path: &str) -> Option<(String, Value)> {
    let key = normalize_project_profile_key(project_path);
    let bindings = read_profile_store(file, false).ok()?;
    let entry = bindings.get(&key)?.as_object()?;
    let profile = entry.get("profile").and_then(Value::as_str)?;
    let updated_at = entry
        .get("updatedAt")
        .filter(|value| crate::task_execution::js_truthy(value))
        .cloned()
        .unwrap_or(Value::Null);
    Some((profile.to_string(), updated_at))
}

fn set_profile_binding(file: &Path, project_path: &str, profile: Option<&str>) -> ApiResult<Value> {
    let key = normalize_project_profile_key(project_path);
    let mut bindings = read_profile_store(file, true)?;
    let Some(profile) = profile.filter(|value| !value.is_empty()) else {
        bindings.remove(&key);
        write_profile_store(file, &bindings)?;
        return Ok(json!({"profile": Value::Null}));
    };
    let clean = clean_profile_name(Some(&Value::String(profile.to_string())))?;
    let updated_at = crate::processes::now_ms();
    bindings.insert(key, json!({"profile": clean, "updatedAt": updated_at}));
    write_profile_store(file, &bindings)?;
    Ok(json!({"profile": clean, "updatedAt": updated_at}))
}

fn rename_project_bindings(file: &Path, old_name: &str, new_name: &str) -> ApiResult<usize> {
    let clean_old = clean_profile_name(Some(&Value::String(old_name.to_string())))?;
    let clean_new = clean_profile_name(Some(&Value::String(new_name.to_string())))?;
    let mut bindings = read_profile_store(file, true)?;
    let now = crate::processes::now_ms();
    let mut changed = 0usize;
    for entry in bindings.values_mut() {
        if let Some(object) = entry.as_object_mut()
            && object.get("profile").and_then(Value::as_str) == Some(clean_old.as_str())
        {
            object.insert("profile".into(), json!(clean_new));
            object.insert("updatedAt".into(), json!(now));
            changed += 1;
        }
    }
    if changed > 0 {
        write_profile_store(file, &bindings)?;
    }
    Ok(changed)
}

async fn apply_profile_binding(state: &AppState, body: &Value) -> ApiResult<Value> {
    let file = project_profiles_file(state);
    let project_path = body_text(body.get("path"));
    let Some((profile, _)) = get_profile_binding(&file, &project_path) else {
        return Ok(json!({"applied": false, "profile": Value::Null}));
    };
    let result = profile_action(state, &json!({"action": "use", "name": profile})).await?;
    Ok(json!({
        "applied": true,
        "profile": profile,
        "output": result.get("output").cloned().unwrap_or(Value::Null),
    }))
}

async fn profile_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let action = body_string(body, "action");
    match action.as_str() {
        "bind" => {
            let profiles = list_profiles_value();
            let target = body_text(body.get("name")).trim().to_string();
            let exists = profiles
                .get("profiles")
                .and_then(Value::as_array)
                .is_some_and(|profiles| {
                    profiles.iter().any(|item| {
                        item.get("name").and_then(Value::as_str) == Some(target.as_str())
                    })
                });
            if !exists {
                return Err(ApiError::new(
                    404,
                    "PROFILE_NOT_FOUND",
                    format!(
                        "Profile 不存在：{}",
                        if target.is_empty() {
                            "（空）"
                        } else {
                            target.as_str()
                        }
                    ),
                ));
            }
            let binding = set_profile_binding(
                &project_profiles_file(state),
                &body_text(body.get("path")),
                Some(&target),
            )?;
            Ok(json!({
                "ok": true,
                "action": "bind",
                "projectPath": body.get("path").cloned().unwrap_or(Value::Null),
                "boundProfile": binding.get("profile").cloned().unwrap_or(Value::Null),
            }))
        }
        "unbind" => {
            set_profile_binding(
                &project_profiles_file(state),
                &body_text(body.get("path")),
                None,
            )?;
            Ok(json!({
                "ok": true,
                "action": "unbind",
                "projectPath": body.get("path").cloned().unwrap_or(Value::Null),
                "boundProfile": Value::Null,
            }))
        }
        "save" | "use" | "rm" | "rename" => {
            let result = profile_action(state, body).await?;
            if action == "rename" {
                rename_project_bindings(
                    &project_profiles_file(state),
                    body_text(body.get("name")).trim(),
                    body_text(body.get("newName")).trim(),
                )?;
            }
            Ok(result)
        }
        _ => Err(ApiError::new(
            400,
            "INVALID_PROFILE_ACTION",
            "不支持的 Profile 操作",
        )),
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &axum::http::Method,
    path: &str,
    query: &crate::routes::Query,
    body: &Value,
) -> Option<ApiResult<Value>> {
    let result = match path {
        "/api/magpie/quota" => {
            if method != axum::http::Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(quota(state).await)
            }
        }
        "/api/magpie/usage" => {
            if method != axum::http::Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(usage(state, query.get("range").map(String::as_str)).await)
            }
        }
        "/api/magpie/select-model" => {
            if method != axum::http::Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                select_model(state, body).await
            }
        }
        "/api/magpie/profiles" => {
            if method != axum::http::Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                let project_path = query.get("path").map(String::as_str).unwrap_or("");
                let mut value = list_profiles_value();
                let bound = if project_path.is_empty() {
                    None
                } else {
                    get_profile_binding(&project_profiles_file(state), project_path)
                };
                let object = value.as_object_mut().expect("profile list object");
                object.insert(
                    "projectPath".into(),
                    if project_path.is_empty() {
                        Value::Null
                    } else {
                        json!(project_path)
                    },
                );
                object.insert(
                    "boundProfile".into(),
                    bound
                        .as_ref()
                        .map(|(profile, _)| json!(profile))
                        .unwrap_or(Value::Null),
                );
                object.insert(
                    "boundAt".into(),
                    bound
                        .map(|(_, updated_at)| updated_at)
                        .unwrap_or(Value::Null),
                );
                Ok(value)
            }
        }
        "/api/magpie/profile" => {
            if method != axum::http::Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                profile_route(state, body).await
            }
        }
        "/api/magpie/profile/apply" => {
            if method != axum::http::Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                apply_profile_binding(state, body).await
            }
        }
        "/api/magpie/providers" => {
            if method != axum::http::Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(list_providers_value())
            }
        }
        "/api/magpie/provider" => {
            if method != axum::http::Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                let action = body_string(body, "action");
                match action.as_str() {
                    "add" => provider_add(state, body).await,
                    "update" => provider_update(state, body).await,
                    "remove" => provider_remove(state, body).await,
                    "test" => provider_test(state, body).await,
                    "test-all" => provider_test_all(state).await,
                    _ => Err(ApiError::new(
                        400,
                        "INVALID_PROVIDER_ACTION",
                        "不支持的 Provider 操作",
                    )),
                }
            }
        }
        "/api/magpie/plugins" => {
            if method != axum::http::Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(plugins_list(state).await)
            }
        }
        "/api/magpie/plugin" => {
            if method != axum::http::Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                let action = body_string(body, "action");
                match action.as_str() {
                    "update" => plugin_update(state).await,
                    "on" | "off" => {
                        plugin_set_state(state, &action, &body_string(body, "spec")).await
                    }
                    "add" => plugin_install(state, &body_string(body, "spec")).await,
                    "rm" => plugin_remove(state, &body_string(body, "spec")).await,
                    "autoupdate" => {
                        plugin_autoupdate(
                            state,
                            &body_string(body, "spec"),
                            &body_string(body, "mode"),
                        )
                        .await
                    }
                    _ => Err(ApiError::new(
                        400,
                        "INVALID_PLUGIN_ACTION",
                        "不支持的插件操作",
                    )),
                }
            }
        }
        _ => return None,
    };
    Some(result)
}
