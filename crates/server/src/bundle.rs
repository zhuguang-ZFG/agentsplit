//! Redacted diagnostics bundle: versions, settings, data inventory, pane summaries,
//! process-scan health, adapters, recent audit entries and bounded service logs.
use crate::{
    ApiError, ApiResult, AppState,
    audit::{read_audit_log, sanitize_audit_text},
    task_execution::js_truthy,
};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{fs, path::Path, sync::LazyLock, time::SystemTime};
use url::Url;

const MAX_DEPTH: usize = 6;
const MAX_STRING: usize = 500;
const MAX_ARRAY: usize = 100;
const KNOWN_DATA_FILES: &[&str] = &[
    "settings.json",
    "panes.json",
    "native-panes.json",
    "task-board.json",
    "project-budgets.json",
    "webhook-outbox.json",
    "agent-comparison.json",
    "delegation-archive.json",
    "client-prefs.json",
    "remote-workspaces.json",
    "snippets.json",
    "templates.json",
    "session-history.json",
    "audit.jsonl",
];

static SECRET_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key|session[_-]?key)",
    )
    .expect("secret key pattern")
});
static URL_QUERY_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(token|key|secret|password|sig|signature|auth)").expect("url query secret")
});

fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn iso_from_system_time(time: SystemTime) -> String {
    let datetime: chrono::DateTime<chrono::Utc> = time.into();
    datetime.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn redact_url_like(value: &str) -> String {
    let Ok(mut url) = Url::parse(value) else {
        return value.to_string();
    };
    let mut changed = false;
    if !url.username().is_empty() || url.password().is_some() {
        let _ = url.set_username("");
        let _ = url.set_password(None);
        changed = true;
    }
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    let mut matched_seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut next_pairs: Vec<(String, String)> = Vec::new();
    let mut query_changed = false;
    for (key, value) in pairs {
        if URL_QUERY_SECRET_RE.is_match(&key) {
            query_changed = true;
            if matched_seen.insert(key.clone()) {
                next_pairs.push((key, "[redacted]".to_string()));
            }
        } else {
            next_pairs.push((key, value));
        }
    }
    if query_changed {
        url.set_query(None);
        {
            let mut serializer = url.query_pairs_mut();
            for (key, value) in &next_pairs {
                serializer.append_pair(key, value);
            }
        }
        changed = true;
    }
    if changed {
        url.to_string()
    } else {
        value.to_string()
    }
}

pub(crate) fn redact_for_diagnostics(value: &Value, depth: usize) -> Value {
    if depth > MAX_DEPTH {
        return json!("[truncated]");
    }
    match value {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(MAX_ARRAY)
                .map(|item| redact_for_diagnostics(item, depth + 1))
                .collect(),
        ),
        Value::Object(object) => {
            let mut output = Map::new();
            for (key, item) in object {
                if SECRET_KEY_RE.is_match(key) {
                    let keep = item.is_boolean() || item.is_null();
                    output.insert(
                        key.clone(),
                        if keep {
                            item.clone()
                        } else {
                            json!("[redacted]")
                        },
                    );
                } else {
                    output.insert(key.clone(), redact_for_diagnostics(item, depth + 1));
                }
            }
            Value::Object(output)
        }
        Value::String(text) => {
            let lower = text.to_ascii_lowercase();
            if lower.starts_with("http://") || lower.starts_with("https://") {
                let redacted = redact_url_like(text);
                Value::String(redacted.chars().take(MAX_STRING).collect())
            } else {
                Value::String(sanitize_audit_text(text, MAX_STRING))
            }
        }
        other => other.clone(),
    }
}

fn falsy_to_null(value: Option<&Value>) -> Value {
    match value {
        Some(value) if js_truthy(value) => value.clone(),
        _ => Value::Null,
    }
}

fn summarize_pane(pane: &Value) -> Value {
    let title = pane
        .get("title")
        .and_then(Value::as_str)
        .map(|title| title.chars().take(120).collect::<String>())
        .unwrap_or_default();
    let agent = pane.get("agent").and_then(Value::as_object);
    let agent_id = falsy_to_null(agent.and_then(|agent| agent.get("id")));
    let identity_source = falsy_to_null(agent.and_then(|agent| agent.get("source")));
    let remote = match pane.get("remote") {
        Some(Value::Object(remote)) => {
            json!({"kind": falsy_to_null(remote.get("kind")).as_str().unwrap_or("remote")})
        }
        Some(value) if js_truthy(value) => json!({"kind": "remote"}),
        _ => Value::Null,
    };
    let exit_code = match pane.get("exitCode") {
        Some(value) if value.as_i64().is_some() || value.as_u64().is_some() => value.clone(),
        _ => Value::Null,
    };
    json!({
        "id": pane.get("id").cloned().unwrap_or(Value::Null),
        "title": title,
        "cwd": falsy_to_null(pane.get("cwd")),
        "projectPath": falsy_to_null(pane.get("projectPath")),
        "agentId": agent_id,
        "identitySource": identity_source,
        "status": falsy_to_null(pane.get("status")),
        "statusSource": falsy_to_null(pane.get("statusSource")),
        "running": pane.get("running") == Some(&Value::Bool(true)),
        "exitCode": exit_code,
        "inputLocked": pane.get("inputLocked") == Some(&Value::Bool(true)),
        "delegatePending": pane.get("delegatePending") == Some(&Value::Bool(true)),
        "remote": remote,
        "stateChangedAt": falsy_to_null(pane.get("stateChangedAt")),
        "mcpWarning": falsy_to_null(pane.get("mcpWarning")),
    })
}

fn list_data_files(config_dir: &Path) -> Vec<Value> {
    let mut files = Vec::new();
    for name in KNOWN_DATA_FILES {
        let file = config_dir.join(name);
        match fs::metadata(&file) {
            Ok(metadata) => {
                let updated = metadata
                    .modified()
                    .map(iso_from_system_time)
                    .unwrap_or_else(|_| iso_now());
                files.push(json!({
                    "name": name,
                    "exists": true,
                    "size": metadata.len(),
                    "updatedAt": updated,
                }));
            }
            Err(_) => files.push(json!({"name": name, "exists": false})),
        }
    }
    files
}

fn read_settings(home: &Path) -> Value {
    let Ok(text) = fs::read_to_string(home.join("settings.json")) else {
        return json!({});
    };
    serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({}))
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

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

fn env_flag_disabled(key: &str) -> bool {
    std::env::var(key)
        .map(|value| value == "0")
        .unwrap_or(false)
}

fn adapter_summaries(catalog: &Value) -> Vec<Value> {
    catalog["adapters"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|adapter| {
            let installed = adapter
                .get("installed")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || adapter.get("path").is_some_and(|path| path.is_string());
            let manifest = adapter
                .get("hasManifest")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || adapter
                    .get("manifest")
                    .is_some_and(|value| value.is_string());
            json!({
                "id": adapter.get("id").cloned().unwrap_or(Value::Null),
                "name": adapter.get("name").cloned().unwrap_or(Value::Null),
                "installed": installed,
                "manifest": manifest,
            })
        })
        .collect()
}

pub(crate) async fn build_bundle(state: &AppState) -> Value {
    let home = state.config.home.clone();
    let panes: Vec<Value> = state.panes.list().iter().map(summarize_pane).collect();
    let audit = read_audit_log(&home, None, None, None, Some(100)).await;
    let config_dir = crate::state::display_path(&home);
    let bundle = json!({
        "generatedAt": iso_now(),
        "app": {
            "version": env!("CARGO_PKG_VERSION"),
            "platform": platform_name(),
            "arch": arch_name(),
            "node": Value::Null,
            "electron": Value::Null,
        },
        "configDir": if config_dir.is_empty() { Value::Null } else { json!(config_dir) },
        "env": {
            "processScanDisabled": !state.process_scan_enabled(),
            "herdrBridgeDisabled": env_flag_disabled("AGENTSPLIT_HERDR_BRIDGE"),
            "logLevel": std::env::var("AGENTSPLIT_LOG_LEVEL").ok(),
        },
        "settings": read_settings(&home),
        "files": list_data_files(&home),
        "processScan": state.scan_health.lock().unwrap().clone(),
        "panes": panes,
        "adapters": adapter_summaries(&state.catalog()),
        "audit": audit,
        "logs": state.logs.lock().unwrap().iter().rev().take(MAX_ARRAY).rev().cloned().collect::<Vec<_>>(),
        "clientErrors": state.client_errors(),
    });
    redact_for_diagnostics(&bundle, 0)
}

pub(crate) async fn handle(state: &AppState, method: &Method) -> ApiResult<Value> {
    if *method != Method::GET {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    Ok(build_bundle(state).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secrets_urls_and_bounds_values() {
        let value = json!({
            "apiKey": "sk-secret12345678",
            "token": 123,
            "password": null,
            "debug": true,
            "notes": "contact admin@example.com Bearer abc.def.ghi sk-abcdefgh12345678",
            "url": "https://user:pass@example.com/path?token=abc&keep=1&api_key=zzz",
            "nested": {"cookie": "session=abc", "safe": "value"},
        });
        let redacted = redact_for_diagnostics(&value, 0);
        assert_eq!(redacted["apiKey"], "[redacted]");
        assert_eq!(redacted["token"], "[redacted]");
        assert_eq!(redacted["password"], Value::Null);
        assert_eq!(redacted["debug"], true);
        let notes = redacted["notes"].as_str().unwrap();
        assert!(!notes.contains("sk-abcdefgh12345678"), "{notes}");
        assert!(notes.contains("Bearer [redacted]"), "{notes}");
        let url = redacted["url"].as_str().unwrap();
        assert!(!url.contains("user"), "{url}");
        assert!(!url.contains("pass@"), "{url}");
        assert!(!url.contains("abc&"), "{url}");
        assert!(url.contains("keep=1"), "{url}");
        assert!(
            url.contains("token=%5Bredacted%5D") || url.contains("token=[redacted]"),
            "{url}"
        );
        assert_eq!(redacted["nested"]["cookie"], "[redacted]");
        assert_eq!(redacted["nested"]["safe"], "value");
        assert_eq!(
            redact_url_like("https://example.com/a?x=1"),
            "https://example.com/a?x=1"
        );
        let deeply_nested = json!({"a": {"b": {"c": {"d": {"e": {"f": {"g": "deep"}}}}}}});
        assert_eq!(
            redact_for_diagnostics(&deeply_nested, 0)["a"]["b"]["c"]["d"]["e"]["f"]["g"],
            "[truncated]"
        );
        let wide: Vec<Value> = (0..150).map(|i| json!(i)).collect();
        let clipped = redact_for_diagnostics(&json!(wide), 0);
        assert_eq!(clipped.as_array().unwrap().len(), 100);
        let long = "x".repeat(900);
        let short = redact_for_diagnostics(&json!({"text": long}), 0);
        assert_eq!(short["text"].as_str().unwrap().chars().count(), 500);
    }

    #[tokio::test]
    async fn builds_redacted_bundle_for_state() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let cwd = temp.path().join("project");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        fs::write(
            home.join("settings.json"),
            r#"{"theme":"dark","apiToken":"sk-supersecret12345678","nested":{"password":"hunter2","size":12}}"#,
        )
        .unwrap();
        fs::write(home.join("audit.jsonl"), "").unwrap();
        let config = crate::config::ServerConfig {
            cwd,
            home,
            ..Default::default()
        };
        let state = AppState::new(config).unwrap();
        let bundle = build_bundle(&state).await;
        assert_eq!(bundle["app"]["platform"], platform_name());
        assert!(bundle["generatedAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(bundle["settings"]["theme"], "dark");
        assert_eq!(bundle["settings"]["apiToken"], "[redacted]");
        assert_eq!(bundle["settings"]["nested"]["password"], "[redacted]");
        assert_eq!(bundle["settings"]["nested"]["size"], 12);
        let files = bundle["files"].as_array().unwrap();
        let settings = files
            .iter()
            .find(|item| item["name"] == "settings.json")
            .unwrap();
        assert_eq!(settings["exists"], true);
        assert!(settings["size"].as_u64().unwrap() > 0);
        assert!(settings["updatedAt"].as_str().unwrap().ends_with('Z'));
        let missing = files
            .iter()
            .find(|item| item["name"] == "templates.json")
            .unwrap();
        assert_eq!(missing["exists"], false);
        assert_eq!(bundle["panes"], json!([]));
        let adapters = bundle["adapters"].as_array().unwrap();
        assert!(!adapters.is_empty());
        assert!(adapters.iter().any(|adapter| adapter["id"] == "claude"));
        assert!(bundle["audit"].is_array());
        assert_eq!(bundle["logs"], json!([]));
        assert_eq!(bundle["clientErrors"], json!([]));
    }
}
