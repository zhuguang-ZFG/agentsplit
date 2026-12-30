//! NewAPI channel management client (`/api/newapi/channels`, `/api/newapi/channel`).
use crate::{ApiError, ApiResult};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};

const DEFAULT_PAGE_SIZE: u64 = 100;
const MAX_CHANNELS: u64 = 2000;
const MODEL_SAMPLE_SIZE: usize = 5;
const MAX_MODEL_MAPPING_LENGTH: usize = 4000;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const CHANNEL_WRITABLE_FIELDS: [&str; 23] = [
    "id",
    "name",
    "type",
    "base_url",
    "key",
    "models",
    "model_mapping",
    "group",
    "priority",
    "weight",
    "auto_ban",
    "test_model",
    "tag",
    "remark",
    "setting",
    "settings",
    "status_code_mapping",
    "param_override",
    "header_override",
    "channel_info",
    "other",
    "other_info",
    "openai_organization",
];

struct Redaction {
    pattern: Regex,
    replacement: &'static str,
}

static REDACTIONS: LazyLock<Vec<Redaction>> = LazyLock::new(|| {
    [
        (
            r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+",
            "$1[REDACTED]",
        ),
        (r"\bsk-[A-Za-z0-9_-]{8,}\b", "[REDACTED]"),
        (r"(?i)(https?://)[^/\s@]+@", "$1[REDACTED]@"),
        (
            r"(?i)([?&](?:key|api[_-]?key|token|access[_-]?token|password|secret)=)[^&\s]+",
            "$1[REDACTED]",
        ),
        (
            r#"(?i)((?:api[_-]?key|access[_-]?token|password|secret|token|\bkey)\b[^:\n]{0,40}[:=]\s*["']?)[^\s"',;]+"#,
            "$1[REDACTED]",
        ),
        (
            r"(?i)((?:api[_-]?key|access[_-]?token|password|secret|token|\bkey)\b(?:\s+\w+){0,4}\s+)([A-Za-z0-9._-]{16,})",
            "$1[REDACTED]",
        ),
    ]
    .into_iter()
    .filter_map(|(pattern, replacement)| {
        Regex::new(pattern)
            .ok()
            .map(|pattern| Redaction {
                pattern,
                replacement,
            })
    })
    .collect()
});

fn fail(status: u16, message: impl Into<String>, code: &str) -> ApiError {
    ApiError::new(status, code, message.into())
}

fn clean_string(value: &str) -> String {
    value.trim().to_string()
}

fn value_clean_string(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => clean_string(text),
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .map(|value| value.to_string())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn js_number(value: Option<&Value>) -> Option<f64> {
    let number = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().ok()?
            }
        }
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Null => 0.0,
        _ => return None,
    };
    number.is_finite().then_some(number)
}

fn json_num(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 && value.abs() <= i64::MAX as f64 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    js_number(value).filter(|value| value.is_finite())
}

fn safe_integer(value: f64) -> Option<i64> {
    (value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER)
        .then_some(value as i64)
}

fn redact_message(value: Option<&Value>) -> String {
    let raw = value_clean_string(value);
    if raw.is_empty() {
        return String::new();
    }
    let mut text = raw;
    for redaction in REDACTIONS.iter() {
        text = redaction
            .pattern
            .replace_all(&text, redaction.replacement)
            .into_owned();
    }
    if text.chars().count() > 500 {
        let mut shortened: String = text.chars().take(500).collect();
        shortened.push('…');
        return shortened;
    }
    text
}

fn redact_text(value: &str) -> String {
    redact_message(Some(&json!(value)))
}

fn channel_id(value: Option<&Value>) -> ApiResult<u64> {
    let parsed = match value {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.chars().all(|ch| ch.is_ascii_digit()) && !trimmed.is_empty() {
                trimmed.parse::<f64>().ok()
            } else {
                None
            }
        }
        _ => None,
    };
    match parsed.and_then(safe_integer) {
        Some(id) if id > 0 => Ok(id as u64),
        _ => Err(fail(400, "请选择有效的 NewAPI 渠道", "INVALID_CHANNEL_ID")),
    }
}

fn strict_u32(value: Option<&Value>) -> Option<u32> {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .filter(|value| *value <= u32::MAX as u64)
            .map(|value| value as u32),
        _ => None,
    }
}

fn parse_models(value: Option<&Value>) -> Vec<String> {
    let raw: Vec<Value> = match value {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(text)) => text
            .split(['\n', ','])
            .map(|part| Value::String(part.to_string()))
            .collect(),
        _ => Vec::new(),
    };
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for item in raw {
        let text: String = value_clean_string(Some(&item)).chars().take(200).collect();
        if !text.is_empty() && seen.insert(text.clone()) {
            models.push(text);
        }
    }
    models
}

fn host_of(value: &str) -> String {
    let raw = clean_string(value);
    if raw.is_empty() {
        return String::new();
    }
    let Ok(url) = url::Url::parse(&raw) else {
        return String::new();
    };
    let Some(host) = url.host_str() else {
        return String::new();
    };
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    }
}

fn safe_display_base_url(value: &str) -> String {
    let raw = clean_string(value);
    if raw.is_empty() || raw.chars().count() > 2048 {
        return String::new();
    }
    let Ok(url) = url::Url::parse(&raw) else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https") {
        return String::new();
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return String::new();
    }
    raw
}

fn validate_channel_base_url(value: Option<&Value>) -> ApiResult<String> {
    let raw = value_clean_string(value);
    if raw.is_empty() {
        return Err(fail(400, "请输入 Base URL", "INVALID_CHANNEL_BASE_URL"));
    }
    if raw.chars().count() > 2048 || raw.chars().any(|ch| (ch as u32) <= 0x1f || ch == '\u{7f}') {
        return Err(fail(400, "Base URL 无效", "INVALID_CHANNEL_BASE_URL"));
    }
    let Ok(url) = url::Url::parse(&raw) else {
        return Err(fail(400, "Base URL 无效", "INVALID_CHANNEL_BASE_URL"));
    };
    if !matches!(url.scheme(), "http" | "https") {
        return Err(fail(
            400,
            "Base URL 必须使用 http 或 https",
            "INVALID_CHANNEL_BASE_URL",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(fail(
            400,
            "Base URL 不能包含凭据",
            "INVALID_CHANNEL_BASE_URL",
        ));
    }
    Ok(raw)
}

fn normalize_channel_editable(input: &Value, creating: bool) -> ApiResult<Map<String, Value>> {
    let Some(object) = input.as_object() else {
        return Err(fail(400, "渠道参数格式无效", "INVALID_CHANNEL_INPUT"));
    };
    let mut result = Map::new();
    let has = |key: &str| object.contains_key(key);
    let get = |key: &str| object.get(key);
    if creating || has("name") {
        let name = value_clean_string(get("name"));
        if name.is_empty() {
            return Err(fail(400, "请输入渠道名称", "INVALID_CHANNEL_NAME"));
        }
        if name.chars().count() > 200 {
            return Err(fail(400, "渠道名称过长", "INVALID_CHANNEL_NAME"));
        }
        result.insert("name".into(), json!(name));
    }
    if creating || has("type") {
        let raw = get("type");
        let parsed = match raw {
            None | Some(Value::Null) if creating => 1.0,
            None => 1.0,
            Some(Value::Null) => 0.0,
            Some(value) => match js_number(Some(value)) {
                Some(number) => number,
                None => {
                    return Err(fail(400, "渠道类型无效", "INVALID_CHANNEL_TYPE"));
                }
            },
        };
        let Some(value) = safe_integer(parsed).filter(|value| (1..=999).contains(value)) else {
            return Err(fail(400, "渠道类型无效", "INVALID_CHANNEL_TYPE"));
        };
        result.insert("type".into(), json!(value));
    }
    if creating || has("baseUrl") {
        let base_url = validate_channel_base_url(get("baseUrl"))?;
        result.insert("base_url".into(), json!(base_url));
    }
    if creating || (has("key") && !clean_string(&value_clean_string(get("key"))).is_empty()) {
        let key = value_clean_string(get("key"));
        if key.is_empty() {
            return Err(fail(400, "请输入 API Key", "INVALID_CHANNEL_KEY"));
        }
        if key.chars().count() > 4096 {
            return Err(fail(400, "API Key 过长", "INVALID_CHANNEL_KEY"));
        }
        result.insert("key".into(), json!(key));
    }
    if creating || has("models") {
        let raw = get("models");
        let raw_models: Vec<Value> = match raw {
            Some(Value::Array(items)) => items.clone(),
            Some(Value::String(text)) => text
                .split(['\n', ','])
                .map(|part| Value::String(part.to_string()))
                .collect(),
            _ => {
                return Err(fail(400, "模型格式无效", "INVALID_CHANNEL_MODELS"));
            }
        };
        let mut seen = std::collections::HashSet::new();
        let mut models = Vec::new();
        for item in raw_models {
            let text = value_clean_string(Some(&item));
            if !text.is_empty() && seen.insert(text.clone()) {
                models.push(text);
            }
        }
        if models.len() > 200 {
            return Err(fail(
                400,
                "模型数量不能超过 200 个",
                "INVALID_CHANNEL_MODELS",
            ));
        }
        if models.iter().any(|model| model.chars().count() > 200) {
            return Err(fail(400, "模型名称过长", "INVALID_CHANNEL_MODELS"));
        }
        if creating && models.is_empty() {
            return Err(fail(400, "请至少填写一个模型", "INVALID_CHANNEL_MODELS"));
        }
        result.insert("models".into(), json!(models.join(",")));
    }
    if creating || has("group") {
        let group = value_clean_string(get("group"));
        let group = if group.is_empty() {
            "default".to_string()
        } else {
            group
        };
        if group.chars().count() > 160 {
            return Err(fail(400, "分组名称过长", "INVALID_CHANNEL_GROUP"));
        }
        result.insert("group".into(), json!(group));
    }
    if creating || has("priority") {
        let parsed = match get("priority") {
            None | Some(Value::Null) => 0.0,
            Some(Value::String(text)) if text.trim().is_empty() => 0.0,
            Some(value) => js_number(Some(value)).unwrap_or(f64::NAN),
        };
        let Some(value) = safe_integer(parsed).filter(|value| (-100000..=100000).contains(value))
        else {
            return Err(fail(400, "优先级必须是整数", "INVALID_CHANNEL_PRIORITY"));
        };
        result.insert("priority".into(), json!(value));
    }
    if creating || has("weight") {
        let parsed = match get("weight") {
            None | Some(Value::Null) => 1.0,
            Some(Value::String(text)) if text.trim().is_empty() => 1.0,
            Some(value) => js_number(Some(value)).unwrap_or(f64::NAN),
        };
        let Some(value) = safe_integer(parsed).filter(|value| (0..=100000).contains(value)) else {
            return Err(fail(400, "权重必须是非负整数", "INVALID_CHANNEL_WEIGHT"));
        };
        result.insert("weight".into(), json!(value));
    }
    if creating || has("autoBan") {
        let auto_ban = match get("autoBan") {
            None => true,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => {
                return Err(fail(400, "自动封禁参数无效", "INVALID_CHANNEL_AUTO_BAN"));
            }
        };
        result.insert("auto_ban".into(), json!(if auto_ban { 1 } else { 0 }));
    }
    if creating || has("testModel") {
        let test_model = value_clean_string(get("testModel"));
        if test_model.chars().count() > 200 {
            return Err(fail(400, "测试模型名称过长", "INVALID_CHANNEL_TEST_MODEL"));
        }
        result.insert("test_model".into(), json!(test_model));
    }
    if creating || has("tag") {
        let tag = value_clean_string(get("tag"));
        if tag.chars().count() > 120 {
            return Err(fail(400, "标签过长", "INVALID_CHANNEL_TAG"));
        }
        result.insert("tag".into(), json!(tag));
    }
    if creating || has("modelMapping") {
        let mapping = value_clean_string(get("modelMapping"));
        if mapping.chars().count() > MAX_MODEL_MAPPING_LENGTH {
            return Err(fail(400, "模型映射过长", "INVALID_MODEL_MAPPING"));
        }
        if !mapping.is_empty() {
            let valid = matches!(
                serde_json::from_str::<Value>(&mapping),
                Ok(Value::Object(_))
            );
            if !valid {
                return Err(fail(
                    400,
                    "模型映射必须是 JSON 对象",
                    "INVALID_MODEL_MAPPING",
                ));
            }
        }
        result.insert("model_mapping".into(), json!(mapping));
    }
    Ok(result)
}

fn parse_newapi_base(raw: &str) -> ApiResult<String> {
    let value = clean_string(raw);
    if value.is_empty() {
        return Err(fail(400, "未配置 NewAPI Base URL", "NEWAPI_BASE_MISSING"));
    }
    let Ok(url) = url::Url::parse(&value) else {
        return Err(fail(400, "NewAPI Base URL 无效", "NEWAPI_BASE_INVALID"));
    };
    if !matches!(url.scheme(), "http" | "https") {
        return Err(fail(
            400,
            "NewAPI Base URL 必须使用 http 或 https",
            "NEWAPI_BASE_INVALID",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(fail(
            400,
            "NewAPI Base URL 不能包含凭据",
            "NEWAPI_BASE_INVALID",
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(fail(
            400,
            "NewAPI Base URL 不能包含查询参数或片段",
            "NEWAPI_BASE_INVALID",
        ));
    }
    let mut pathname = url.path().trim_end_matches('/').to_string();
    if pathname.to_ascii_lowercase().ends_with("/v1") {
        pathname.truncate(pathname.len() - 3);
        pathname = pathname.trim_end_matches('/').to_string();
    }
    Ok(format!(
        "{}{}",
        url.origin().ascii_serialization(),
        pathname
    ))
}

fn env_home() -> PathBuf {
    for key in ["USERPROFILE", "HOME"] {
        if let Ok(value) = std::env::var(key)
            && !value.trim().is_empty()
        {
            return PathBuf::from(value);
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn resolve_secrets_file() -> PathBuf {
    let override_value = std::env::var("AGENTSPLIT_NEWAPI_SECRETS_FILE")
        .ok()
        .map(|value| clean_string(&value))
        .unwrap_or_default();
    if !override_value.is_empty() {
        let raw = PathBuf::from(override_value);
        return std::path::absolute(&raw).unwrap_or(raw);
    }
    env_home()
        .join(".omp")
        .join("guardian")
        .join("secrets.json")
}

fn read_guardian_secrets(file: &Path) -> (Map<String, Value>, String) {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return (Map::new(), String::new());
        }
        Err(_) => return (Map::new(), "读取 Guardian secrets 失败".to_string()),
    };
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(&text);
    match serde_json::from_str::<Value>(stripped) {
        Ok(Value::Object(map)) => (map, String::new()),
        _ => (Map::new(), "Guardian secrets 格式无效".to_string()),
    }
}

struct NewapiConfig {
    configured: bool,
    base: String,
    base_error: String,
    token: String,
    user_id: String,
    missing: Vec<&'static str>,
    secrets_file: String,
    secrets_error: String,
    base_source: &'static str,
    credential_source: &'static str,
}

fn resolve_config() -> NewapiConfig {
    let file = resolve_secrets_file();
    let (secrets, secrets_error) = read_guardian_secrets(&file);
    let env_value = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|value| clean_string(&value))
            .unwrap_or_default()
    };
    let env_base = {
        let primary = env_value("AGENTSPLIT_NEWAPI_BASE");
        if primary.is_empty() {
            env_value("NEWAPI_BASE")
        } else {
            primary
        }
    };
    let env_token = {
        let primary = env_value("AGENTSPLIT_NEWAPI_TOKEN");
        if primary.is_empty() {
            env_value("NEWAPI_TOKEN")
        } else {
            primary
        }
    };
    let env_user = {
        let primary = env_value("AGENTSPLIT_NEWAPI_USER");
        if primary.is_empty() {
            env_value("NEWAPI_USER")
        } else {
            primary
        }
    };
    let file_value = |key: &str| {
        secrets
            .get(key)
            .map(|value| value_clean_string(Some(value)))
            .unwrap_or_default()
    };
    let file_base = file_value("newapi_base");
    let file_token = file_value("newapi_token");
    let file_user = file_value("newapi_user");
    let use_env = !env_base.is_empty() && !env_token.is_empty();
    let raw_base = if use_env { env_base } else { file_base };
    let token = if use_env { env_token } else { file_token };
    let user_value = if use_env { env_user } else { file_user };
    let user_id = if user_value.is_empty() {
        "1".to_string()
    } else {
        user_value
    };
    let mut base = String::new();
    let mut base_error = String::new();
    if !raw_base.is_empty()
        && let Err(error) = parse_newapi_base(&raw_base)
    {
        base_error = error.body.error;
    } else if !raw_base.is_empty() && base_error.is_empty() {
        base = parse_newapi_base(&raw_base).unwrap_or_default();
    }
    let mut missing = Vec::new();
    if raw_base.is_empty() {
        missing.push("base");
    }
    if token.is_empty() {
        missing.push("token");
    }
    let credential_source = if token.is_empty() {
        ""
    } else if use_env {
        "env"
    } else {
        "guardian-secrets"
    };
    NewapiConfig {
        configured: !base.is_empty() && !token.is_empty() && base_error.is_empty(),
        base,
        base_error,
        token,
        user_id,
        missing,
        secrets_file: file.to_string_lossy().to_string(),
        secrets_error,
        base_source: if raw_base.is_empty() {
            ""
        } else if use_env {
            "env"
        } else {
            "guardian-secrets"
        },
        credential_source,
    }
}

fn public_config(config: &NewapiConfig) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("configured".into(), json!(config.configured));
    map.insert("base".into(), json!(config.base));
    map.insert("baseError".into(), json!(config.base_error));
    map.insert("baseSource".into(), json!(config.base_source));
    map.insert("credentialSource".into(), json!(config.credential_source));
    map.insert("missing".into(), json!(config.missing));
    map.insert("secretsFile".into(), json!(config.secrets_file));
    map.insert("secretsError".into(), json!(config.secrets_error));
    map
}

fn require_config() -> ApiResult<NewapiConfig> {
    let config = resolve_config();
    if !config.configured {
        let reason = if !config.base_error.is_empty() {
            config.base_error.clone()
        } else if !config.secrets_error.is_empty() {
            config.secrets_error.clone()
        } else {
            "未配置 NewAPI 管理凭据（~/.omp/guardian/secrets.json 的 newapi_base / newapi_token，或 NEWAPI_BASE / NEWAPI_TOKEN）".to_string()
        };
        return Err(fail(400, reason, "NEWAPI_NOT_CONFIGURED"));
    }
    Ok(config)
}

async fn request_json(
    config: &NewapiConfig,
    pathname: &str,
    method: &str,
    body: Option<&Value>,
    timeout_ms: u64,
) -> ApiResult<Value> {
    let client = reqwest::Client::new();
    let url = format!("{}{}", config.base, pathname);
    let request = client
        .request(
            reqwest::Method::from_bytes(method.as_bytes()).map_err(|error| {
                fail(
                    500,
                    format!("NewAPI 请求组件不可用：{error}"),
                    "NEWAPI_UNAVAILABLE",
                )
            })?,
            &url,
        )
        .header("Authorization", format!("Bearer {}", config.token))
        .header("New-Api-User", &config.user_id)
        .header("Accept", "application/json")
        .timeout(Duration::from_millis(timeout_ms.max(1)));
    let request = if let Some(body) = body {
        request
            .header("Content-Type", "application/json")
            .body(body.to_string())
    } else {
        request
    };
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            fail(504, "NewAPI 请求超时", "NEWAPI_TIMEOUT")
        } else {
            fail(502, "无法连接 NewAPI", "NEWAPI_UNREACHABLE")
        }
    })?;
    let status = response.status();
    let raw = response.text().await.unwrap_or_default();
    let payload: Value = if raw.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&raw).unwrap_or(Value::Null)
    };
    if !status.is_success() {
        let message = redact_message(payload.get("message"));
        if matches!(status.as_u16(), 401 | 403) {
            return Err(fail(
                502,
                format!("NewAPI 鉴权失败（HTTP {}）", status.as_u16()),
                "NEWAPI_AUTH_FAILED",
            ));
        }
        return Err(fail(
            502,
            format!(
                "NewAPI 请求失败（HTTP {}）{}",
                status.as_u16(),
                if message.is_empty() {
                    String::new()
                } else {
                    format!("：{message}")
                }
            ),
            "NEWAPI_HTTP_ERROR",
        ));
    }
    if !payload.is_object() {
        return Err(fail(502, "NewAPI 返回了无效响应", "NEWAPI_BAD_RESPONSE"));
    }
    Ok(payload)
}

fn ensure_success(payload: &Value, fallback: &str) -> ApiResult<()> {
    if payload.get("success") == Some(&Value::Bool(true)) {
        return Ok(());
    }
    let message = redact_message(payload.get("message"));
    Err(fail(
        502,
        if message.is_empty() {
            fallback.to_string()
        } else {
            message
        },
        "NEWAPI_REQUEST_FAILED",
    ))
}

fn sanitize_channel(channel: &Value) -> Option<Value> {
    let object = channel.as_object()?;
    let id = js_number(object.get("id")).and_then(safe_integer)?;
    if id <= 0 {
        return None;
    }
    let models = parse_models(object.get("models"));
    let raw_base_url = value_clean_string(object.get("base_url"));
    let safe_base_url = safe_display_base_url(&raw_base_url);
    let raw_mapping = value_clean_string(object.get("model_mapping"));
    let status = js_number(object.get("status"));
    let status = if status.is_some_and(|value| [1.0, 2.0, 3.0].contains(&value)) {
        status.unwrap_or(0.0)
    } else {
        0.0
    };
    let channel_type = finite_number(object.get("type")).unwrap_or(0.0);
    let priority = finite_number(object.get("priority")).unwrap_or(0.0);
    let weight = finite_number(object.get("weight")).unwrap_or(0.0);
    let auto_ban = object.get("auto_ban") == Some(&Value::Bool(true))
        || js_number(object.get("auto_ban")) == Some(1.0);
    let name = value_clean_string(object.get("name"));
    let name: String = if name.is_empty() {
        format!("#{id}")
    } else {
        name
    }
    .chars()
    .take(240)
    .collect();
    let test_model = {
        let configured = value_clean_string(object.get("test_model"));
        if configured.is_empty() {
            models.first().cloned().unwrap_or_default()
        } else {
            configured
        }
    };
    let response_time = finite_number(object.get("response_time"));
    Some(json!({
        "id": id,
        "name": name,
        "type": json_num(channel_type),
        "status": json_num(status),
        "group": value_clean_string(object.get("group")).chars().take(160).collect::<String>(),
        "priority": json_num(priority),
        "weight": json_num(weight),
        "autoBan": auto_ban,
        "tag": value_clean_string(object.get("tag")).chars().take(120).collect::<String>(),
        "baseHost": host_of(&raw_base_url).chars().take(200).collect::<String>(),
        "baseUrl": safe_base_url,
        "baseUrlEditable": raw_base_url.is_empty() || !safe_base_url.is_empty(),
        "modelCount": models.len(),
        "models": models.iter().take(100).cloned().collect::<Vec<_>>(),
        "modelsEditable": models.len() <= 100,
        "modelMapping": if raw_mapping.chars().count() <= MAX_MODEL_MAPPING_LENGTH { raw_mapping.clone() } else { String::new() },
        "modelMappingEditable": raw_mapping.chars().count() <= MAX_MODEL_MAPPING_LENGTH,
        "sampleModels": models.iter().take(MODEL_SAMPLE_SIZE).cloned().collect::<Vec<_>>(),
        "testModel": test_model.chars().take(200).collect::<String>(),
        "responseTime": response_time.map(json_num).unwrap_or(Value::Null),
    }))
}

async fn list_channels_with_config(
    config: &NewapiConfig,
    page_size: u64,
    max_channels: u64,
    timeout_ms: u64,
    overall_timeout_ms: u64,
) -> ApiResult<Value> {
    let mut summary = public_config(config);
    if !config.configured {
        summary.insert("channels".into(), json!([]));
        summary.insert("total".into(), json!(0));
        summary.insert("fetched".into(), json!(0));
        summary.insert("truncated".into(), json!(false));
        summary.insert("fetchedAt".into(), json!(crate::processes::now_ms()));
        return Ok(Value::Object(summary));
    }
    let per_page_timeout = timeout_ms.max(1);
    let total_budget = overall_timeout_ms.max(1);
    let deadline = Instant::now() + Duration::from_millis(total_budget);
    let size = page_size.clamp(1, 100);
    let limit = max_channels.max(1);
    let max_pages = limit.div_ceil(size);
    let mut items: Vec<Value> = Vec::new();
    let mut total: Option<u64> = None;
    let mut exhausted = false;
    for page in 1..=max_pages {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if remaining == 0 {
            break;
        }
        let payload = request_json(
            config,
            &format!("/api/channel/?p={page}&page_size={size}"),
            "GET",
            None,
            per_page_timeout.min(remaining),
        )
        .await?;
        ensure_success(&payload, "读取 NewAPI 渠道失败")?;
        let data = payload.get("data").cloned().unwrap_or(Value::Null);
        let page_items: Vec<Value> = if let Some(items) = data.as_array() {
            items.clone()
        } else if let Some(items) = data.get("items").and_then(Value::as_array) {
            items.clone()
        } else {
            return Err(fail(502, "NewAPI 渠道响应格式无效", "NEWAPI_BAD_RESPONSE"));
        };
        if let Some(object) = data.as_object()
            && let Some(raw_total) = object.get("total")
        {
            let reported = match raw_total {
                Value::Null | Value::String(_)
                    if value_clean_string(Some(raw_total)).is_empty() =>
                {
                    None
                }
                value => js_number(Some(value)),
            };
            if let Some(reported) = reported
                && let Some(integer) = safe_integer(reported).filter(|value| *value >= 0)
            {
                total = Some(integer as u64);
            }
        }
        for item in &page_items {
            if let Some(clean) = sanitize_channel(item) {
                items.push(clean);
            }
        }
        if page_items.is_empty() {
            exhausted = true;
            break;
        }
        if let Some(total) = total
            && items.len() as u64 >= total
        {
            exhausted = true;
            break;
        }
        if items.len() as u64 >= limit {
            break;
        }
    }
    let mut by_id: std::collections::BTreeMap<u64, Value> = std::collections::BTreeMap::new();
    for item in items {
        if let Some(id) = item.get("id").and_then(Value::as_u64) {
            by_id.insert(id, item);
        }
    }
    let channels: Vec<Value> = by_id.into_values().collect();
    let reported_total = total.unwrap_or(channels.len() as u64);
    let truncated = match total {
        Some(total) => (channels.len() as u64) < total,
        None => !exhausted,
    };
    summary.insert("channels".into(), json!(channels));
    summary.insert("total".into(), json!(reported_total));
    summary.insert("fetched".into(), json!(channels.len()));
    summary.insert("truncated".into(), json!(truncated));
    summary.insert("fetchedAt".into(), json!(crate::processes::now_ms()));
    Ok(Value::Object(summary))
}

async fn list_channels(config: &NewapiConfig) -> ApiResult<Value> {
    list_channels_with_config(config, DEFAULT_PAGE_SIZE, MAX_CHANNELS, 15_000, 55_000).await
}

fn encode_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(byte) {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

async fn test_channel(config: &NewapiConfig, id: u64, model: Option<&Value>) -> ApiResult<Value> {
    let request_timeout = 60_000u64;
    let total_budget = request_timeout;
    let deadline = Instant::now() + Duration::from_millis(total_budget);
    let mut selected_model: String = value_clean_string(model).chars().take(200).collect();
    if selected_model.is_empty() {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if remaining == 0 {
            return Err(fail(504, "NewAPI 请求超时", "NEWAPI_TIMEOUT"));
        }
        let listed = list_channels_with_config(
            config,
            DEFAULT_PAGE_SIZE,
            MAX_CHANNELS,
            15_000.min(remaining),
            remaining,
        )
        .await?;
        let channel = listed
            .get("channels")
            .and_then(Value::as_array)
            .and_then(|channels| {
                channels
                    .iter()
                    .find(|item| item.get("id").and_then(Value::as_u64) == Some(id))
            })
            .cloned();
        let Some(channel) = channel else {
            return Err(fail(404, "未找到 NewAPI 渠道", "NEWAPI_CHANNEL_NOT_FOUND"));
        };
        let configured = channel
            .get("testModel")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        selected_model = if !configured.is_empty() {
            configured
        } else {
            channel
                .get("sampleModels")
                .and_then(Value::as_array)
                .and_then(|models| models.first())
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        if selected_model.is_empty() {
            return Err(fail(
                400,
                "该渠道没有可用于测试的模型",
                "NEWAPI_TEST_MODEL_REQUIRED",
            ));
        }
    }
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .as_millis() as u64;
    if remaining == 0 {
        return Err(fail(504, "NewAPI 请求超时", "NEWAPI_TIMEOUT"));
    }
    let payload = request_json(
        config,
        &format!(
            "/api/channel/test/{id}?model={}",
            encode_component(&selected_model)
        ),
        "GET",
        None,
        request_timeout.min(remaining),
    )
    .await?;
    let ok = payload.get("success") == Some(&Value::Bool(true));
    let time_ms =
        finite_number(payload.get("time")).map(|seconds| (seconds * 1000.0).round() as i64);
    let fallback = if ok { "测试通过" } else { "测试失败" };
    let message = if let Some(message) = payload.get("message").and_then(Value::as_str) {
        redact_text(message)
    } else if payload.get("message").is_some() {
        redact_message(payload.get("message"))
    } else {
        fallback.to_string()
    };
    Ok(json!({
        "ok": ok,
        "id": id,
        "model": selected_model,
        "message": message,
        "timeMs": time_ms.map(|value| json_num(value as f64)).unwrap_or(Value::Null),
    }))
}

async fn set_channel_status(
    config: &NewapiConfig,
    id: u64,
    status_value: Option<&Value>,
) -> ApiResult<Value> {
    let Some(status) = strict_u32(status_value).filter(|value| matches!(value, 1 | 2)) else {
        return Err(fail(
            400,
            "仅支持启用（1）或停用（2）渠道",
            "INVALID_CHANNEL_STATUS",
        ));
    };
    let payload = request_json(
        config,
        &format!("/api/channel/{id}/status"),
        "POST",
        Some(&json!({"status": status})),
        15_000,
    )
    .await?;
    ensure_success(&payload, "修改 NewAPI 渠道状态失败")?;
    Ok(json!({
        "ok": true,
        "id": id,
        "status": status,
        "message": redact_message(payload.get("message")),
    }))
}

async fn create_channel(config: &NewapiConfig, channel: Option<&Value>) -> ApiResult<Value> {
    let fields = normalize_channel_editable(channel.unwrap_or(&Value::Null), true)?;
    let name = fields.get("name").cloned().unwrap_or(Value::Null);
    let mut payload = fields;
    payload.insert("status".into(), json!(2));
    let response = request_json(
        config,
        "/api/channel/",
        "POST",
        Some(&json!({"mode": "single", "channel": Value::Object(payload)})),
        20_000,
    )
    .await?;
    ensure_success(&response, "创建 NewAPI 渠道失败")?;
    let mut id = response
        .get("data")
        .and_then(|data| data.get("id"))
        .and_then(Value::as_f64)
        .and_then(safe_integer)
        .filter(|value| *value > 0);
    if id.is_none()
        && let Ok(listed) =
            list_channels_with_config(config, DEFAULT_PAGE_SIZE, MAX_CHANNELS, 15_000, 15_000).await
        && let Some(channels) = listed.get("channels").and_then(Value::as_array)
    {
        let mut best: Option<i64> = None;
        for item in channels {
            if item.get("name") == Some(&name)
                && let Some(item_id) = item.get("id").and_then(Value::as_i64)
            {
                best = Some(best.map_or(item_id, |current| current.max(item_id)));
            }
        }
        id = best;
    }
    Ok(json!({
        "ok": true,
        "id": id.map(|value| json!(value)).unwrap_or(Value::Null),
        "name": name,
        "disabled": true,
        "message": redact_message(response.get("message")),
    }))
}

async fn update_channel(
    config: &NewapiConfig,
    id: u64,
    channel: Option<&Value>,
) -> ApiResult<Value> {
    let changes = normalize_channel_editable(channel.unwrap_or(&Value::Null), false)?;
    if changes.is_empty() {
        return Err(fail(400, "没有需要保存的渠道修改", "NO_CHANNEL_CHANGES"));
    }
    let detail = request_json(config, &format!("/api/channel/{id}"), "GET", None, 25_000).await?;
    ensure_success(&detail, "读取 NewAPI 渠道详情失败")?;
    let current = detail.get("data").cloned().unwrap_or(Value::Null);
    let Some(current_object) = current.as_object() else {
        return Err(fail(404, "未找到 NewAPI 渠道", "NEWAPI_CHANNEL_NOT_FOUND"));
    };
    if js_number(current_object.get("id")).and_then(safe_integer) != Some(id as i64) {
        return Err(fail(404, "未找到 NewAPI 渠道", "NEWAPI_CHANNEL_NOT_FOUND"));
    }
    let mut payload = Map::new();
    for field in CHANNEL_WRITABLE_FIELDS {
        if let Some(value) = current_object.get(field) {
            payload.insert(field.to_string(), value.clone());
        }
    }
    if !payload.contains_key("id") {
        payload.insert("id".into(), json!(id));
    }
    for (key, value) in &changes {
        payload.insert(key.clone(), value.clone());
    }
    let response = request_json(
        config,
        "/api/channel/",
        "PUT",
        Some(&Value::Object(payload)),
        25_000,
    )
    .await?;
    ensure_success(&response, "更新 NewAPI 渠道失败")?;
    let name = changes
        .get("name")
        .cloned()
        .filter(|value| value.as_str().is_some_and(|text| !text.is_empty()))
        .unwrap_or_else(|| json!(value_clean_string(current_object.get("name"))));
    Ok(json!({
        "ok": true,
        "id": id,
        "name": name,
        "message": redact_message(response.get("message")),
    }))
}

async fn delete_channel(config: &NewapiConfig, id: u64) -> ApiResult<Value> {
    let response = request_json(
        config,
        &format!("/api/channel/{id}"),
        "DELETE",
        None,
        15_000,
    )
    .await?;
    ensure_success(&response, "删除 NewAPI 渠道失败")?;
    Ok(json!({
        "ok": true,
        "id": id,
        "message": redact_message(response.get("message")),
    }))
}

async fn fix_channels(config: &NewapiConfig) -> ApiResult<Value> {
    let response =
        request_json(config, "/api/channel/fix", "POST", Some(&json!({})), 60_000).await?;
    ensure_success(&response, "修复 NewAPI 模型路由失败")?;
    Ok(json!({
        "ok": true,
        "message": redact_message(response.get("message")),
    }))
}

pub(crate) async fn handle(
    method: &axum::http::Method,
    path: &str,
    body: &Value,
) -> ApiResult<Value> {
    match (method.as_str(), path) {
        ("GET", "/api/newapi/channels") => {
            let config = resolve_config();
            list_channels(&config).await
        }
        ("POST", "/api/newapi/channel") => {
            let action = value_clean_string(body.get("action"));
            match action.as_str() {
                "test" => {
                    let id = channel_id(body.get("id"))?;
                    let config = require_config()?;
                    test_channel(&config, id, body.get("model")).await
                }
                "set-status" => {
                    let id = channel_id(body.get("id"))?;
                    let config = require_config()?;
                    set_channel_status(&config, id, body.get("status")).await
                }
                "create" => {
                    let config = require_config()?;
                    create_channel(&config, body.get("channel")).await
                }
                "update" => {
                    let id = channel_id(body.get("id"))?;
                    let config = require_config()?;
                    update_channel(&config, id, body.get("channel")).await
                }
                "remove" => {
                    let id = channel_id(body.get("id"))?;
                    let config = require_config()?;
                    delete_channel(&config, id).await
                }
                "fix" => {
                    let config = require_config()?;
                    fix_channels(&config).await
                }
                _ => Err(fail(400, "不支持的 NewAPI 操作", "INVALID_NEWAPI_ACTION")),
            }
        }
        _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
    }
}
