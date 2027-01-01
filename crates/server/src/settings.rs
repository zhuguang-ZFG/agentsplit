//! Settings normalization shared by the settings route and config backup/import.
//!
//! Legacy reference: `src/settings.js`.
use crate::routes::workspaces::normalize_remote_target;
use crate::webhook::{normalize_webhook_format, validate_webhook_url};
use crate::{ApiError, ApiResult};
use serde_json::{Map, Value, json};
use std::{path::Path, sync::LazyLock};

const TERMINAL_CURSOR_STYLES: [&str; 3] = ["bar", "block", "underline"];
const TERMINAL_THEMES: [&str; 6] = [
    "dark",
    "midnight",
    "solarized-dark",
    "light",
    "high-contrast",
    "custom",
];
const UI_THEMES: [&str; 3] = ["light", "dark", "system"];
const CUSTOM_THEME_COLOR_KEYS: &[&str] = &[
    "background",
    "foreground",
    "cursor",
    "cursorAccent",
    "selectionBackground",
    "selectionInactiveBackground",
    "scrollbarSliderBackground",
    "scrollbarSliderHoverBackground",
    "scrollbarSliderActiveBackground",
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
    "searchMatchBackground",
    "searchMatchBorder",
    "searchOverviewRuler",
    "searchActiveBackground",
    "searchActiveBorder",
    "searchActiveColorOverviewRuler",
];
const MAX_SSH_HOSTS: usize = 30;
const EMBIT_PROVIDERS: [&str; 4] = ["openai", "openai_responses", "kimi", "anthropic"];
const SHORTCUT_ACTIONS: [(&str, &str); 16] = [
    ("commandPalette", "Ctrl+Shift+P"),
    ("projectSearch", "Ctrl+Shift+S"),
    ("quickOpen", "Ctrl+Shift+O"),
    ("newPane", "Ctrl+Shift+N"),
    ("newShell", "Ctrl+Shift+T"),
    ("nextPane", "Ctrl+Shift+ArrowRight"),
    ("nextAttention", "Ctrl+Shift+Y"),
    ("prevPane", "Ctrl+Shift+ArrowLeft"),
    ("paneSearch", "Ctrl+Shift+F"),
    ("toggleBroadcast", "Ctrl+Shift+U"),
    ("closePane", "Ctrl+Shift+X"),
    ("restartPane", "Ctrl+Shift+E"),
    ("maximizePane", "Ctrl+Shift+M"),
    ("toggleSidebar", "Ctrl+Shift+B"),
    ("prevCommand", "Ctrl+Shift+ArrowUp"),
    ("nextCommand", "Ctrl+Shift+ArrowDown"),
];

static THEME_COLOR_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$",
    )
    .expect("theme color pattern")
});
static EMBIT_MODEL_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^[A-Za-z0-9_.@+:/\[\]-]{1,200}$").expect("embit model pattern")
});
static EMBIT_KEY_ENV_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Z_][A-Z0-9_]{1,60}$").expect("embit key env pattern"));

pub(crate) fn to_number(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    match value {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(f64::from(u8::from(*flag))),
        Value::Number(number) => number.as_f64().filter(|number| number.is_finite()),
        Value::String(text) => parse_number_text(text),
        Value::Array(items) => parse_number_text(&array_to_js_string(items)),
        Value::Object(_) => None,
    }
}

pub(crate) fn parse_number_text(text: &str) -> Option<f64> {
    let text = text.trim();
    let number = if text.is_empty() {
        0.0
    } else if let Some(number) = parse_radix_number(text) {
        number
    } else {
        text.parse::<f64>().ok()?
    };
    number.is_finite().then_some(number)
}

fn array_to_js_string(items: &[Value]) -> String {
    items
        .iter()
        .map(|item| match item {
            Value::Null => String::new(),
            Value::Bool(value) => value.to_string(),
            Value::Number(value) => value.to_string(),
            Value::String(value) => value.clone(),
            Value::Array(values) => array_to_js_string(values),
            Value::Object(_) => "[object Object]".into(),
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// Parse a JavaScript-style `0x`/`0b`/`0o` integer string, returning `None` for
/// non-radix or malformed inputs so decimal parsing can handle the former.
fn parse_radix_number(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'0' {
        return None;
    }
    let (radix, width) = match bytes[1] {
        b'x' | b'X' => (16, 4),
        b'b' | b'B' => (2, 1),
        b'o' | b'O' => (8, 3),
        _ => return None,
    };
    let mut started = false;
    let mut length = 0usize;
    let mut top = 0u64;
    let mut round_bit = false;
    let mut sticky = false;
    for &byte in &bytes[2..] {
        let digit = match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            b'A'..=b'F' => byte - b'A' + 10,
            _ => return None,
        };
        if digit >= radix {
            return None;
        }
        for shift in (0..width).rev() {
            let bit = (digit >> shift) & 1 == 1;
            if !started {
                if !bit {
                    continue;
                }
                started = true;
            }
            if length < 53 {
                top = (top << 1) | bit as u64;
            } else if length == 53 {
                round_bit = bit;
            } else if bit {
                sticky = true;
            }
            length += 1;
        }
    }
    if !started {
        return Some(0.0);
    }
    if length <= 53 {
        return Some(top as f64);
    }
    let mut exponent = (length - 1) as u64;
    if exponent > 1023 {
        return Some(f64::INFINITY);
    }
    let mut mantissa = top;
    if round_bit && (sticky || mantissa & 1 == 1) {
        mantissa += 1;
        if mantissa == 1u64 << 53 {
            mantissa >>= 1;
            exponent += 1;
        }
    }
    if exponent > 1023 {
        return Some(f64::INFINITY);
    }
    let bits = ((exponent + 1023) << 52) | (mantissa & ((1u64 << 52) - 1));
    Some(f64::from_bits(bits))
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn bool_field(input: &Map<String, Value>, key: &str, default: bool) -> bool {
    input.get(key).map(js_truthy).unwrap_or(default)
}

fn normalize_terminal_font_family(value: Option<&Value>) -> String {
    let Some(Value::String(text)) = value else {
        return String::new();
    };
    let cleaned: String = text
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code <= 0x1f || code == 0x7f)
        })
        .collect();
    cleaned.trim().chars().take(240).collect()
}

fn normalize_terminal_line_height(value: Option<&Value>) -> f64 {
    match to_number(value) {
        Some(number) => (number.clamp(1.0, 2.0) * 100.0).round() / 100.0,
        None => 1.2,
    }
}

fn normalize_command_notify_threshold_ms(value: Option<&Value>) -> f64 {
    match to_number(value) {
        Some(number) => number.clamp(1000.0, 3_600_000.0).round(),
        None => 10000.0,
    }
}

fn normalize_shortcut_value(value: Option<&Value>, fallback: &str) -> String {
    let raw = match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    };
    let text = raw.trim();
    if text.is_empty() {
        return fallback.to_string();
    }
    let raw_parts: Vec<&str> = text.split('+').map(str::trim).collect();
    if raw_parts.iter().any(|part| part.is_empty()) || raw_parts.len() < 2 {
        return fallback.to_string();
    }
    let (key, modifier_parts) = raw_parts.split_last().expect("checked non-empty");
    let mut modifiers: Vec<&str> = Vec::new();
    for part in modifier_parts {
        let mapped = match part.to_lowercase().as_str() {
            "ctrl" | "control" => "Ctrl",
            "alt" | "option" => "Alt",
            "shift" => "Shift",
            "meta" | "cmd" | "command" => "Meta",
            _ => return fallback.to_string(),
        };
        if !modifiers.contains(&mapped) {
            modifiers.push(mapped);
        }
    }
    let ordered: Vec<&str> = ["Ctrl", "Alt", "Shift", "Meta"]
        .into_iter()
        .filter(|name| modifiers.contains(name))
        .collect();
    let key_lower = key.to_lowercase();
    let key_text = match key_lower.as_str() {
        "esc" | "escape" => "Escape".to_string(),
        "enter" | "return" => "Enter".to_string(),
        "space" => "Space".to_string(),
        "tab" => "Tab".to_string(),
        "backspace" => "Backspace".to_string(),
        "delete" | "del" => "Delete".to_string(),
        "insert" => "Insert".to_string(),
        "up" | "arrowup" => "ArrowUp".to_string(),
        "down" | "arrowdown" => "ArrowDown".to_string(),
        "left" | "arrowleft" => "ArrowLeft".to_string(),
        "right" | "arrowright" => "ArrowRight".to_string(),
        _ => {
            let is_f_key = (key_lower.starts_with('f')
                && key_lower.len() >= 2
                && key_lower.len() <= 3
                && key_lower[1..].chars().all(|c| c.is_ascii_digit()))
                && key_lower[1..]
                    .parse::<u32>()
                    .is_ok_and(|number| (1..=12).contains(&number));
            if is_f_key
                || (key.chars().count() == 1
                    && key
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_alphanumeric()))
            {
                key.to_uppercase()
            } else {
                return fallback.to_string();
            }
        }
    };
    let normalized = ordered
        .into_iter()
        .chain(std::iter::once(key_text.as_str()))
        .collect::<Vec<_>>()
        .join("+");
    if valid_shortcut(&normalized) {
        normalized
    } else {
        fallback.to_string()
    }
}

fn valid_shortcut(text: &str) -> bool {
    let mut parts: Vec<&str> = text.split('+').collect();
    if parts.len() < 2 || parts.len() > 5 {
        return false;
    }
    let Some(key) = parts.pop() else {
        return false;
    };
    if parts.is_empty()
        || parts.len() > 4
        || parts
            .iter()
            .any(|part| !matches!(*part, "Ctrl" | "Alt" | "Shift" | "Meta"))
    {
        return false;
    }
    matches!(
        key,
        "Enter" | "Escape" | "Tab" | "Space" | "Backspace" | "Delete" | "Insert"
    ) || matches!(key, "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight")
        || (key.chars().count() == 1
            && key
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()))
        || (key.starts_with('F')
            && key.len() >= 2
            && key.len() <= 3
            && key[1..].parse::<u32>().is_ok_and(|n| (1..=12).contains(&n)))
}

pub(crate) fn normalize_shortcuts(raw: Option<&Value>) -> Value {
    let input = raw.and_then(Value::as_object);
    let mut result = Map::new();
    for (action, fallback) in SHORTCUT_ACTIONS {
        let value = input
            .and_then(|obj| obj.get(action))
            .map(|value| normalize_shortcut_value(Some(value), fallback))
            .unwrap_or_else(|| fallback.to_string());
        result.insert(action.to_string(), Value::String(value));
    }
    Value::Object(result)
}

fn normalize_embit_default(raw: Option<&Value>) -> Value {
    let empty = Map::new();
    let input = raw.and_then(Value::as_object).unwrap_or(&empty);
    let model = input
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| EMBIT_MODEL_RE.is_match(text))
        .unwrap_or("")
        .to_string();
    let mut base_url = input
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !base_url.is_empty() {
        match url::Url::parse(&base_url) {
            Ok(parsed)
                if matches!(parsed.scheme(), "http" | "https")
                    && parsed.username().is_empty()
                    && parsed.password().is_none() => {}
            _ => base_url.clear(),
        }
    }
    let provider_type = input
        .get("providerType")
        .and_then(Value::as_str)
        .filter(|value| EMBIT_PROVIDERS.contains(value))
        .unwrap_or("openai");
    let api_key_env = input
        .get("apiKeyEnv")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| EMBIT_KEY_ENV_RE.is_match(text))
        .unwrap_or("EMBIT_API_KEY");
    let source_project = input
        .get("sourceProject")
        .and_then(Value::as_str)
        .map(|text| text.trim().chars().take(1024).collect::<String>())
        .unwrap_or_default();
    json!({
        "model": model,
        "baseUrl": base_url,
        "providerType": provider_type,
        "apiKeyEnv": api_key_env,
        "sourceProject": source_project,
    })
}

fn normalize_custom_terminal_theme(raw: Option<&Value>) -> Value {
    let Some(root) = raw.and_then(Value::as_object) else {
        return Value::Null;
    };
    let label = match root.get("label").and_then(Value::as_str) {
        Some(text) => {
            let cleaned: String = text.trim().chars().take(60).collect();
            if cleaned.is_empty() {
                "自定义".to_string()
            } else {
                cleaned
            }
        }
        None => "自定义".to_string(),
    };
    let source = root
        .get("colors")
        .and_then(Value::as_object)
        .unwrap_or(root);
    let mut colors = Map::new();
    for key in CUSTOM_THEME_COLOR_KEYS {
        let Some(Value::String(value)) = source.get(*key) else {
            continue;
        };
        let trimmed = value.trim();
        if THEME_COLOR_RE.is_match(trimmed) {
            colors.insert(key.to_string(), Value::String(trimmed.to_string()));
        }
    }
    if colors.is_empty() {
        return Value::Null;
    }
    json!({"label": label, "colors": Value::Object(colors)})
}

fn normalize_ssh_hosts(raw: Option<&Value>) -> Vec<Value> {
    let list = raw.and_then(Value::as_array).cloned().unwrap_or_default();
    let mut result: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for item in list.iter().take(MAX_SSH_HOSTS * 2) {
        if result.len() >= MAX_SSH_HOSTS {
            break;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        let candidate = json!({
            "kind": "ssh",
            "host": obj.get("host").cloned().unwrap_or(Value::Null),
            "user": obj.get("user").cloned().unwrap_or(Value::Null),
            "port": obj.get("port").cloned().unwrap_or(Value::Null),
            "identityFile": obj.get("identityFile").cloned().unwrap_or(Value::Null),
            "cwd": obj.get("cwd").cloned().unwrap_or(Value::Null),
        });
        let Ok(target) = normalize_remote_target(&candidate) else {
            continue;
        };
        let host = target
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let user = target
            .get("user")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let port = target.get("port").cloned().unwrap_or(Value::Null);
        let port_text = port
            .as_u64()
            .map(|number| format!(":{number}"))
            .unwrap_or_default();
        let id = format!(
            "{}{}{}",
            if user.is_empty() {
                String::new()
            } else {
                format!("{user}@")
            },
            host,
            port_text
        );
        if seen.contains(&id) {
            continue;
        }
        seen.push(id.clone());
        let name = match obj.get("name").and_then(Value::as_str) {
            Some(text) => {
                let cleaned: String = text
                    .chars()
                    .filter(|ch| {
                        let code = *ch as u32;
                        !(code <= 0x1f || code == 0x7f)
                    })
                    .collect();
                cleaned.trim().chars().take(60).collect()
            }
            None => String::new(),
        };
        let name = if name.is_empty() { id.clone() } else { name };
        let identity_file = target
            .get("identityFile")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let cwd = target
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut entry = Map::new();
        entry.insert("id".into(), Value::String(id));
        entry.insert("name".into(), Value::String(name));
        entry.insert("host".into(), Value::String(host));
        entry.insert("user".into(), Value::String(user));
        entry.insert("port".into(), port);
        entry.insert("identityFile".into(), Value::String(identity_file));
        if !cwd.is_empty() {
            entry.insert("cwd".into(), Value::String(cwd));
        }
        result.push(Value::Object(entry));
    }
    result
}

/// Resolve a vault-backed webhook URL on a stored settings object.
pub(crate) async fn resolve_settings_webhook(
    home: &Path,
    stored: &mut Value,
    tolerate_errors: bool,
) -> ApiResult<()> {
    let reference = stored
        .get("webhookUrlRef")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if reference.is_empty() {
        return Ok(());
    }
    match crate::secret_store::resolve_secret(home, &reference).await {
        Ok(url) => {
            if let Some(object) = stored.as_object_mut() {
                object.insert("webhookUrl".to_string(), Value::String(url));
            }
        }
        Err(_error) if tolerate_errors => {
            if let Some(object) = stored.as_object_mut() {
                object.insert("webhookUrl".to_string(), Value::String(String::new()));
            }
        }
        Err(error) => return Err(error),
    }
    Ok(())
}

/// Migrate legacy plaintext `webhookUrl` values into the encrypted vault.
pub(crate) async fn migrate_settings_secrets(home: &Path) -> ApiResult<bool> {
    let file = home.join("settings.json");
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(ApiError::internal(error.to_string())),
    };
    let mut parsed: Value = serde_json::from_str(&text).map_err(|_| {
        ApiError::new(
            500,
            "SETTINGS_CORRUPT",
            format!("设置文件已损坏，请修复或移走后重试：{}", file.display()),
        )
    })?;
    let legacy = parsed
        .get("webhookUrl")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    let has_ref = parsed
        .get("webhookUrlRef")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty());
    if legacy.is_empty() || has_ref {
        return Ok(false);
    }
    let reference = crate::secret_store::store_secret(home, "settings.webhookUrl", &legacy).await?;
    if let Some(object) = parsed.as_object_mut() {
        object.insert("webhookUrl".to_string(), Value::String(String::new()));
        object.insert("webhookUrlRef".to_string(), Value::String(reference));
    }
    let rendered = format!(
        "{}\n",
        serde_json::to_string_pretty(&parsed).unwrap_or_default()
    );
    let temporary = file.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&temporary, rendered.as_bytes())
        .map_err(|error| ApiError::internal(error.to_string()))?;
    if let Err(error) = std::fs::rename(&temporary, &file) {
        let _ = std::fs::remove_file(&temporary);
        return Err(ApiError::internal(error.to_string()));
    }
    Ok(true)
}

/// Normalize raw settings using the same rules as the legacy JS implementation.
pub(crate) fn normalize_settings(raw: &Value) -> Value {
    let empty = Map::new();
    let input = raw.as_object().unwrap_or(&empty);
    let font_size = to_number(input.get("terminalFontSize"));
    let scrollback = to_number(input.get("terminalScrollback"));
    let custom_theme = normalize_custom_terminal_theme(input.get("terminalCustomTheme"));
    let theme_input = input
        .get("terminalTheme")
        .and_then(Value::as_str)
        .filter(|theme| TERMINAL_THEMES.contains(theme))
        .unwrap_or("dark");
    let terminal_theme = if theme_input == "custom" && custom_theme.is_null() {
        "dark"
    } else {
        theme_input
    };
    let webhook_url = validate_webhook_url(input.get("webhookUrl")).unwrap_or_default();
    let ui_theme = input
        .get("uiTheme")
        .and_then(Value::as_str)
        .filter(|theme| UI_THEMES.contains(theme))
        .unwrap_or("light");
    let terminal_cursor_style = input
        .get("terminalCursorStyle")
        .and_then(Value::as_str)
        .filter(|style| TERMINAL_CURSOR_STYLES.contains(style))
        .unwrap_or("bar");
    let font_size = match font_size {
        Some(value) => json!(value.clamp(10.0, 22.0).round() as i64),
        None => json!(13),
    };
    let scrollback = match scrollback {
        Some(value) => json!(value.clamp(1000.0, 50000.0).round() as i64),
        None => json!(8000),
    };
    let line_height = normalize_terminal_line_height(input.get("terminalLineHeight"));
    let threshold = normalize_command_notify_threshold_ms(input.get("commandNotifyThresholdMs"));
    json!({
        "uiTheme": ui_theme,
        "notificationsEnabled": bool_field(input, "notificationsEnabled", true),
        "notifyOnlyWhenUnfocused": bool_field(input, "notifyOnlyWhenUnfocused", true),
        "notificationSound": bool_field(input, "notificationSound", true),
        "commandNotifyEnabled": bool_field(input, "commandNotifyEnabled", true),
        "commandNotifyThresholdMs": crate::session_usage::js_number(threshold),
        "webhookEnabled": bool_field(input, "webhookEnabled", false),
        "webhookUrl": webhook_url,
        "webhookFormat": normalize_webhook_format(input.get("webhookFormat")),
        "sshHosts": normalize_ssh_hosts(input.get("sshHosts")),
        "restorePaneHistory": bool_field(input, "restorePaneHistory", false),
        "terminalFontSize": font_size,
        "terminalFontFamily": normalize_terminal_font_family(input.get("terminalFontFamily")),
        "terminalLineHeight": crate::session_usage::js_number(line_height),
        "terminalTheme": terminal_theme,
        "terminalThemeFollowUi": bool_field(input, "terminalThemeFollowUi", true),
        "terminalCustomTheme": custom_theme,
        "terminalCursorStyle": terminal_cursor_style,
        "terminalCursorBlink": bool_field(input, "terminalCursorBlink", true),
        "terminalScreenReaderMode": bool_field(input, "terminalScreenReaderMode", false),
        "terminalBell": bool_field(input, "terminalBell", true),
        "terminalBellNotify": bool_field(input, "terminalBellNotify", false),
        "terminalScrollback": scrollback,
        "confirmMultilinePaste": bool_field(input, "confirmMultilinePaste", true),
        "copyOnSelect": bool_field(input, "copyOnSelect", false),
        "magpieAutoStart": bool_field(input, "magpieAutoStart", true),
        "shellAutoIntegration": bool_field(input, "shellAutoIntegration", false),
        "autoRestartPanes": bool_field(input, "autoRestartPanes", false),
        "shortcuts": normalize_shortcuts(input.get("shortcuts")),
        "embitDefault": normalize_embit_default(input.get("embitDefault")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn defaults() -> Value {
        serde_json::from_str(include_str!("../data/settings.json")).unwrap()
    }

    #[test]
    fn normalizes_defaults_and_clamps_values() {
        assert_eq!(normalize_settings(&Value::Null), defaults());
        let normalized = normalize_settings(&json!({
            "notificationsEnabled": false,
            "notifyOnlyWhenUnfocused": 0,
            "notificationSound": 0,
            "commandNotifyEnabled": 0,
            "commandNotifyThresholdMs": 500,
            "terminalFontSize": 99,
            "terminalThemeFollowUi": false,
            "magpieAutoStart": 0,
        }));
        assert_eq!(normalized["notificationsEnabled"], false);
        assert_eq!(normalized["notifyOnlyWhenUnfocused"], false);
        assert_eq!(normalized["notificationSound"], false);
        assert_eq!(normalized["commandNotifyEnabled"], false);
        assert_eq!(normalized["commandNotifyThresholdMs"], 1000);
        assert_eq!(normalized["terminalFontSize"], 22);
        assert_eq!(normalized["terminalThemeFollowUi"], false);
        assert_eq!(normalized["magpieAutoStart"], false);
        assert_eq!(normalized["shortcuts"], defaults()["shortcuts"]);
        assert_eq!(normalized["embitDefault"], defaults()["embitDefault"]);
        assert_eq!(normalized["sshHosts"], json!([]));
        assert_eq!(
            normalize_settings(&json!({"commandNotifyThresholdMs": 99999999}))["commandNotifyThresholdMs"],
            3600000
        );
        assert_eq!(
            normalize_settings(&json!({"commandNotifyThresholdMs": "bad"}))["commandNotifyThresholdMs"],
            10000
        );
        assert_eq!(
            normalize_settings(&json!({"restorePaneHistory": 1}))["restorePaneHistory"],
            true
        );
        assert_eq!(
            normalize_settings(&json!({"terminalFontSize": 2}))["terminalFontSize"],
            10
        );
        assert_eq!(
            normalize_settings(&json!({"terminalFontSize": "bad"}))["terminalFontSize"],
            13
        );
        assert_eq!(
            normalize_settings(&json!({"terminalFontFamily": "  JetBrains Mono\n  "}))["terminalFontFamily"],
            "JetBrains Mono"
        );
        assert_eq!(
            normalize_settings(&json!({"terminalFontFamily": 123}))["terminalFontFamily"],
            ""
        );
    }

    #[test]
    fn normalizes_themes_shortcuts_embit_and_ssh_hosts() {
        assert_eq!(
            normalize_settings(&json!({"terminalLineHeight": 0.5}))["terminalLineHeight"],
            1.0
        );
        assert_eq!(
            normalize_settings(&json!({"terminalLineHeight": 9}))["terminalLineHeight"],
            2.0
        );
        assert_eq!(
            normalize_settings(&json!({"terminalLineHeight": 1.45}))["terminalLineHeight"],
            1.45
        );
        assert_eq!(
            normalize_settings(&json!({"terminalLineHeight": "bad"}))["terminalLineHeight"],
            1.2
        );
        assert_eq!(
            normalize_settings(&json!({"terminalTheme": "solarized-dark"}))["terminalTheme"],
            "solarized-dark"
        );
        assert_eq!(
            normalize_settings(&json!({"terminalTheme": "bogus"}))["terminalTheme"],
            "dark"
        );
        let custom = normalize_settings(&json!({
            "terminalTheme": "custom",
            "terminalCustomTheme": {
                "label": " My Theme ",
                "colors": {
                    "background": "#ffffff",
                    "foreground": "#111111",
                    "red": "javascript:alert(1)",
                    "unknown": "#000000",
                    "searchMatchBackground": "#ffee00"
                }
            }
        }));
        assert_eq!(custom["terminalTheme"], "custom");
        assert_eq!(custom["terminalCustomTheme"]["label"], "My Theme");
        assert_eq!(
            custom["terminalCustomTheme"]["colors"],
            json!({"background": "#ffffff", "foreground": "#111111", "searchMatchBackground": "#ffee00"})
        );
        assert_eq!(
            normalize_settings(&json!({"terminalTheme": "custom"}))["terminalTheme"],
            "dark"
        );
        assert_eq!(
            normalize_settings(&json!({
                "terminalTheme": "custom",
                "terminalCustomTheme": {"colors": {"red": "not-a-color"}}
            }))["terminalTheme"],
            "dark"
        );
        assert_eq!(
            normalize_settings(&json!({"terminalCursorStyle": "block"}))["terminalCursorStyle"],
            "block"
        );
        assert_eq!(
            normalize_settings(&json!({"terminalCursorStyle": "bogus"}))["terminalCursorStyle"],
            "bar"
        );
        assert_eq!(
            normalize_settings(&json!({"terminalCursorBlink": 0}))["terminalCursorBlink"],
            false
        );
        assert_eq!(
            normalize_settings(&json!({"terminalScrollback": 10}))["terminalScrollback"],
            1000
        );
        assert_eq!(
            normalize_settings(&json!({"terminalScrollback": 999999}))["terminalScrollback"],
            50000
        );
        assert_eq!(
            normalize_settings(&json!({"terminalScrollback": "bad"}))["terminalScrollback"],
            8000
        );
        assert_eq!(
            normalize_settings(&json!({"confirmMultilinePaste": 0}))["confirmMultilinePaste"],
            false
        );
        assert_eq!(
            normalize_settings(&json!({"copyOnSelect": 1}))["copyOnSelect"],
            true
        );
        assert_eq!(
            normalize_settings(&json!({"shellAutoIntegration": 1}))["shellAutoIntegration"],
            true
        );
        assert_eq!(
            normalize_settings(&json!({"terminalScreenReaderMode": 1}))["terminalScreenReaderMode"],
            true
        );
        assert_eq!(
            normalize_settings(&json!({"terminalBell": 0}))["terminalBell"],
            false
        );
        assert_eq!(
            normalize_settings(&json!({"terminalBellNotify": 1}))["terminalBellNotify"],
            true
        );

        let shortcuts = normalize_settings(&json!({
            "shortcuts": {"commandPalette": "ctrl+alt+p", "projectSearch": "bad", "extra": "Ctrl+K"}
        }));
        assert_eq!(shortcuts["shortcuts"]["commandPalette"], "Ctrl+Alt+P");
        assert_eq!(
            shortcuts["shortcuts"]["projectSearch"],
            defaults()["shortcuts"]["projectSearch"]
        );
        assert_eq!(
            shortcuts["shortcuts"]["newShell"],
            defaults()["shortcuts"]["newShell"]
        );
        assert!(shortcuts["shortcuts"].get("extra").is_none());

        let embit = normalize_settings(&json!({
            "embitDefault": {
                "model": " deepseek-v4.1-flash ",
                "baseUrl": "http://127.0.0.1:3002/v1",
                "providerType": "anthropic",
                "apiKeyEnv": "CUSTOM_KEY",
                "sourceProject": "D:/Users/kimi"
            }
        }));
        assert_eq!(embit["embitDefault"]["model"], "deepseek-v4.1-flash");
        assert_eq!(embit["embitDefault"]["providerType"], "anthropic");
        let bad_embit = normalize_settings(&json!({
            "embitDefault": {
                "model": "bad model",
                "baseUrl": "ftp://user:pass@example.com",
                "providerType": "bogus",
                "apiKeyEnv": "bad-key",
                "sourceProject": 123
            }
        }));
        assert_eq!(bad_embit["embitDefault"], defaults()["embitDefault"]);

        let ssh = normalize_settings(&json!({
            "sshHosts": [
                {"host": "box.local", "user": "dev", "port": 2222, "name": "Bad\u{0007}Host"},
                {"host": "box.local", "user": "dev", "port": 2222},
                {"host": "example.com", "user": "deploy", "port": "2222", "identityFile": "/home/u/.ssh/id_ed25519"},
                {"host": "bad host"},
                {"host": "box.local", "user": "", "port": ""}
            ]
        }));
        let hosts = ssh["sshHosts"].as_array().unwrap();
        assert_eq!(hosts.len(), 3);
        assert_eq!(hosts[0]["id"], "dev@box.local:2222");
        assert_eq!(hosts[0]["name"], "BadHost");
        assert_eq!(hosts[0]["port"], 2222);
        assert_eq!(hosts[1]["id"], "deploy@example.com:2222");
        assert_eq!(hosts[1]["name"], "deploy@example.com:2222");
        assert_eq!(hosts[1]["identityFile"], "/home/u/.ssh/id_ed25519");
        assert_eq!(hosts[2]["id"], "box.local");
        assert_eq!(hosts[2]["name"], "box.local");
        assert_eq!(hosts[2]["port"], Value::Null);

        let webhook = normalize_settings(&json!({
            "webhookEnabled": true,
            "webhookUrl": "https://example.com/hook",
            "webhookFormat": "dingtalk"
        }));
        assert_eq!(webhook["webhookUrl"], "https://example.com/hook");
        assert_eq!(webhook["webhookFormat"], "dingtalk");
        assert_eq!(
            normalize_settings(&json!({"webhookUrl": "http://example.com/hook"}))["webhookUrl"],
            ""
        );
    }
}
