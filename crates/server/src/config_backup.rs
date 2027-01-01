//! Config export / import.
//!
//! Legacy reference: `src/config-backup.js`, `src/features/settings-routes.js`.
use crate::routes::preferences::merge;
use crate::routes::{snippets, templates};
use crate::settings::normalize_settings;
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const CONFIG_EXPORT_VERSION: u64 = 1;
const MAX_IMPORT_SNIPPETS: usize = 200;
const MAX_IMPORT_TEMPLATES: usize = 50;
const SETTINGS_FILE: &str = "settings.json";
const SNIPPETS_FILE: &str = "snippets.json";
const TEMPLATES_FILE: &str = "templates.json";

fn import_error(message: impl Into<String>) -> ApiError {
    ApiError::new(400, "INVALID_CONFIG_IMPORT", message)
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

fn js_display(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                Value::Bool(flag) => flag.to_string(),
                Value::Number(number) => number.to_string(),
                Value::String(text) => text.clone(),
                _ => "[object Object]".to_string(),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn settings_defaults() -> Value {
    serde_json::from_str(include_str!("../data/settings.json"))
        .expect("bundled default settings must be valid JSON")
}

#[derive(Debug, Clone)]
struct ParsedImport {
    settings: Option<Value>,
    has_settings: bool,
    has_snippets: bool,
    has_templates: bool,
    snippets: Vec<Value>,
    templates: Vec<Value>,
    invalid_snippets: usize,
    invalid_templates: usize,
}

fn parse_config_import(raw: &Value, now: i64) -> ApiResult<ParsedImport> {
    let Some(object) = raw.as_object() else {
        return Err(import_error("导入内容必须是 JSON 对象"));
    };
    if let Some(app) = object.get("app")
        && js_truthy(app)
        && app.as_str() != Some("AgentSplit")
    {
        return Err(ApiError::new(
            400,
            "UNSUPPORTED_CONFIG_APP",
            "这不是 AgentSplit 的配置文件",
        ));
    }
    if let Some(version) = object.get("version")
        && version != &json!(CONFIG_EXPORT_VERSION)
    {
        return Err(ApiError::new(
            400,
            "UNSUPPORTED_CONFIG_VERSION",
            format!("不支持的配置文件版本：{}", js_display(version)),
        ));
    }
    let settings_raw = object.get("settings").filter(|value| value.is_object());
    let snippets_raw = object.get("snippets").filter(|value| value.is_array());
    let templates_raw = object.get("templates").filter(|value| value.is_array());
    if settings_raw.is_none() && snippets_raw.is_none() && templates_raw.is_none() {
        return Err(import_error(
            "导入内容中没有 settings / snippets / templates",
        ));
    }
    let settings = settings_raw.map(|raw_settings| {
        let mut normalized = normalize_settings(raw_settings);
        let raw_url_truthy = raw_settings
            .get("webhookUrl")
            .map(js_truthy)
            .unwrap_or(false);
        let normalized_url_empty = normalized
            .get("webhookUrl")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty);
        if (!raw_url_truthy || normalized_url_empty)
            && let Some(map) = normalized.as_object_mut()
        {
            map.remove("webhookUrl");
        }
        normalized
    });
    let mut invalid_snippets = 0usize;
    let snippets = if let Some(raw_snippets) = snippets_raw {
        let list = raw_snippets.as_array().expect("checked array");
        let sliced: Vec<Value> = list.iter().take(MAX_IMPORT_SNIPPETS).cloned().collect();
        let normalized = snippets::normalize_snippets(&Value::Array(sliced));
        invalid_snippets = list.len().saturating_sub(normalized.len());
        normalized
    } else {
        Vec::new()
    };
    let mut invalid_templates = 0usize;
    let templates = if let Some(raw_templates) = templates_raw {
        let list = raw_templates.as_array().expect("checked array");
        let mut out = Vec::new();
        for (index, item) in list.iter().take(MAX_IMPORT_TEMPLATES).enumerate() {
            match templates::normalize_imported_template(item, index, now) {
                Some(template) => out.push(template),
                None => invalid_templates += 1,
            }
        }
        out
    } else {
        Vec::new()
    };
    Ok(ParsedImport {
        has_settings: settings.is_some(),
        has_snippets: snippets_raw.is_some(),
        has_templates: templates_raw.is_some(),
        settings,
        snippets,
        templates,
        invalid_snippets,
        invalid_templates,
    })
}

fn build_export(settings: Value, snippets: Vec<Value>, templates: Vec<Value>, now: i64) -> Value {
    let mut settings = settings;
    let had_webhook = settings
        .get("webhookUrl")
        .and_then(Value::as_str)
        .is_some_and(|url| !url.is_empty());
    let mut redacted: Vec<&str> = Vec::new();
    if had_webhook {
        settings["webhookUrl"] = json!("");
        redacted.push("settings.webhookUrl");
    }
    let exported_at = chrono::DateTime::from_timestamp_millis(now)
        .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default();
    json!({
        "app": "AgentSplit",
        "version": CONFIG_EXPORT_VERSION,
        "exportedAt": exported_at,
        "redacted": redacted,
        "settings": settings,
        "snippets": snippets,
        "templates": templates,
    })
}

fn settings_store_spec(file: PathBuf) -> StoreSpec {
    let mut spec = StoreSpec::new(file, settings_defaults());
    spec.quarantine = false;
    spec
}

fn map_settings_store_error(file: &Path, error: StoreError) -> ApiError {
    if error.code == "STORE_CORRUPT" || error.code == "STORE_TOO_LARGE" {
        ApiError::new(
            500,
            "SETTINGS_CORRUPT",
            format!("设置文件已损坏，请修复或移走后重试：{}", file.display()),
        )
    } else {
        ApiError::from(error)
    }
}

fn strict_read_settings(file: &Path) -> ApiResult<()> {
    let store = JsonStore::new(settings_store_spec(file.to_path_buf()))
        .map_err(|error| map_settings_store_error(file, error))?;
    store
        .read()
        .map_err(|error| map_settings_store_error(file, error))?;
    Ok(())
}

fn write_imported_settings(file: &Path, patch: Value) -> ApiResult<Value> {
    let store = JsonStore::new(settings_store_spec(file.to_path_buf()))
        .map_err(|error| map_settings_store_error(file, error))?;
    let defaults = settings_defaults();
    let mut next_value = Value::Null;
    let result = store.update(|current| {
        let mut base = defaults.clone();
        merge(&mut base, &current);
        let mut merged = normalize_settings(&base);
        if let Some(patch_object) = patch.as_object()
            && let Some(target) = merged.as_object_mut()
        {
            for (key, value) in patch_object {
                if matches!(key.as_str(), "shortcuts" | "embitDefault")
                    && let Some(patch_part) = value.as_object()
                {
                    if !target.get(key).is_some_and(Value::is_object) {
                        target.insert(key.clone(), json!({}));
                    }
                    if let Some(part) = target.get_mut(key).and_then(Value::as_object_mut) {
                        for (part_key, part_value) in patch_part {
                            part.insert(part_key.clone(), part_value.clone());
                        }
                    }
                } else {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
        let next = normalize_settings(&merged);
        next_value = next.clone();
        let mut disk = next;
        let reference = patch
            .get("webhookUrlRef")
            .or_else(|| current.get("webhookUrlRef"));
        if let Some(reference) =
            reference.filter(|r| r.as_str().is_some_and(crate::secret_store::is_secret_ref))
        {
            disk["webhookUrlRef"] = reference.clone();
            disk["webhookUrl"] = json!("");
        }
        Ok(disk)
    });
    match result {
        Ok(_) => Ok(next_value),
        Err(error) => Err(map_settings_store_error(file, error)),
    }
}

fn read_bytes_optional(path: &Path) -> ApiResult<Option<Vec<u8>>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

struct Snapshot {
    path: PathBuf,
    before: Option<Vec<u8>>,
    written: Option<Vec<u8>>,
}

fn rollback(snapshots: &[Snapshot]) -> Vec<String> {
    let mut skipped = Vec::new();
    for snapshot in snapshots {
        let current = read_bytes_optional(&snapshot.path).ok().flatten();
        if current != snapshot.written {
            skipped.push(snapshot.path.to_string_lossy().to_string());
            continue;
        }
        match &snapshot.before {
            Some(bytes) => {
                let _ = std::fs::write(&snapshot.path, bytes);
            }
            None => {
                let _ = std::fs::remove_file(&snapshot.path);
            }
        }
    }
    skipped
}

fn wrap_import_error(error: ApiError, skipped: Vec<String>) -> ApiError {
    let message = error.body.error.clone();
    let status = error.status.as_u16();
    let code = error
        .body
        .code
        .clone()
        .unwrap_or_else(|| "INTERNAL_ERROR".to_string());
    if skipped.is_empty() {
        ApiError::new(status, &code, format!("配置导入失败，已回滚：{message}"))
    } else {
        ApiError::new(
            status,
            &code,
            format!(
                "配置导入失败；以下文件已被并发修改，未回滚：{}。{message}",
                skipped.join("、")
            ),
        )
    }
}

fn run_import(
    home: &Path,
    max_panes: usize,
    parsed: &ParsedImport,
    mode: &str,
    now: i64,
) -> ApiResult<(Option<Value>, Option<Value>, Option<Value>)> {
    let settings_file = home.join(SETTINGS_FILE);
    let snippets_file = home.join(SNIPPETS_FILE);
    let templates_file = home.join(TEMPLATES_FILE);
    let mut snapshots: Vec<Snapshot> = Vec::new();
    let mut settings_result = None;
    let mut snippets_result = None;
    let mut templates_result = None;
    let mut run = || -> ApiResult<()> {
        if let Some(settings_patch) = parsed.settings.clone() {
            let before = read_bytes_optional(&settings_file)?;
            let next = write_imported_settings(&settings_file, settings_patch)?;
            let written = read_bytes_optional(&settings_file)?;
            snapshots.push(Snapshot {
                path: settings_file.clone(),
                before,
                written,
            });
            settings_result = Some(next);
        }
        if parsed.has_snippets {
            let before = read_bytes_optional(&snippets_file)?;
            let summary = snippets::import_snippets(snippets_file.clone(), &parsed.snippets, mode)?;
            let written = read_bytes_optional(&snippets_file)?;
            snapshots.push(Snapshot {
                path: snippets_file.clone(),
                before,
                written,
            });
            snippets_result = Some(summary);
        }
        if parsed.has_templates {
            let before = read_bytes_optional(&templates_file)?;
            let summary =
                templates::import_templates(templates_file.clone(), &parsed.templates, mode, now)?;
            let written = read_bytes_optional(&templates_file)?;
            snapshots.push(Snapshot {
                path: templates_file.clone(),
                before,
                written,
            });
            templates_result = Some(summary);
        }
        let _ = max_panes;
        Ok(())
    };
    match run() {
        Ok(()) => Ok((settings_result, snippets_result, templates_result)),
        Err(error) => {
            let skipped = rollback(&snapshots);
            Err(wrap_import_error(error, skipped))
        }
    }
}

async fn export(state: &AppState) -> ApiResult<Value> {
    let defaults = settings_defaults();
    let mut stored = state.read_store(SETTINGS_FILE, defaults.clone()).await?;
    crate::settings::resolve_settings_webhook(&state.config.home, &mut stored, true).await?;
    let mut merged = defaults;
    merge(&mut merged, &stored);
    let settings = normalize_settings(&merged);
    let home = state.config.home.clone();
    let max_panes = state.config.max_panes;
    let (snippets, templates) = tokio::task::spawn_blocking(move || {
        let snippet_list = snippets::read_snippets_for_export(home.join(SNIPPETS_FILE));
        let template_list =
            templates::list_templates(home.join(TEMPLATES_FILE), max_panes).unwrap_or_default();
        (snippet_list, template_list)
    })
    .await?;
    let now = chrono::Utc::now().timestamp_millis();
    Ok(build_export(settings, snippets, templates, now))
}

async fn import(state: &AppState, body: Value) -> ApiResult<Value> {
    let payload = body
        .get("config")
        .filter(|value| value.is_object())
        .unwrap_or(&body)
        .clone();
    let mode = if body.get("mode").and_then(Value::as_str) == Some("replace") {
        "replace"
    } else {
        "merge"
    };
    let now = chrono::Utc::now().timestamp_millis();
    let parsed = parse_config_import(&payload, now)?;
    let _guard = state.settings_lock.lock().await;
    let home = state.config.home.clone();
    let max_panes = state.config.max_panes;
    // Validate every affected store before the first write so a corrupt or
    // unreadable later store cannot leave a partial import behind.
    let validate_home = home.clone();
    let validate_settings = parsed.has_settings;
    let validate_snippets = parsed.has_snippets;
    let validate_templates = parsed.has_templates;
    tokio::task::spawn_blocking(move || -> ApiResult<()> {
        if validate_settings {
            strict_read_settings(&validate_home.join(SETTINGS_FILE))?;
        }
        if validate_snippets {
            snippets::strict_read_snippets(&validate_home.join(SNIPPETS_FILE))?;
        }
        if validate_templates {
            templates::strict_list_templates(validate_home.join(TEMPLATES_FILE), max_panes)?;
        }
        Ok(())
    })
    .await??;
    let mut parsed_owned = parsed.clone();
    let previous = if let Some(patch) = parsed_owned.settings.as_mut()
        && let Some(url) = patch["webhookUrl"].as_str().filter(|url| !url.is_empty())
    {
        let old = crate::secret_store::get_stored_secret(&home, "settings.webhookUrl").await?;
        let reference =
            crate::secret_store::store_secret(&home, "settings.webhookUrl", url).await?;
        patch["webhookUrlRef"] = json!(reference);
        Some(old)
    } else {
        None
    };
    let imported =
        tokio::task::spawn_blocking(move || run_import(&home, max_panes, &parsed_owned, mode, now))
            .await
            .map_err(ApiError::from)
            .and_then(|result| result);
    let (settings_result, snippets_result, templates_result) = match imported {
        Ok(result) => result,
        Err(e) => {
            if let Some(old) = previous {
                if let Some(url) = old {
                    crate::secret_store::store_secret(
                        &state.config.home,
                        "settings.webhookUrl",
                        &url,
                    )
                    .await?;
                } else {
                    crate::secret_store::delete_secret(&state.config.home, "settings.webhookUrl")
                        .await?;
                }
            }
            return Err(e);
        }
    };
    if let Some(next) = settings_result.as_ref() {
        state.apply_pane_settings(next);
    }
    Ok(json!({
        "ok": true,
        "mode": mode,
        "settings": settings_result,
        "settingsUpdated": parsed.has_settings,
        "snippets": snippets_result,
        "templates": templates_result,
        "invalidSnippets": parsed.invalid_snippets,
        "invalidTemplates": parsed.invalid_templates,
    }))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> ApiResult<Value> {
    match (method.as_str(), path) {
        ("GET", "/api/config/export") => export(state).await,
        ("POST", "/api/config/import") => import(state, body.clone()).await,
        _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_import_payloads_and_reports_invalid_entries() {
        assert_eq!(
            parse_config_import(&Value::Null, 1)
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_CONFIG_IMPORT")
        );
        assert_eq!(
            parse_config_import(&json!({"app": "Other", "settings": {}}), 1)
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("UNSUPPORTED_CONFIG_APP")
        );
        assert_eq!(
            parse_config_import(
                &json!({"app": "AgentSplit", "version": 99, "settings": {}}),
                1
            )
            .unwrap_err()
            .body
            .code
            .as_deref(),
            Some("UNSUPPORTED_CONFIG_VERSION")
        );
        assert_eq!(
            parse_config_import(&json!({"app": "AgentSplit", "version": 1}), 1)
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("INVALID_CONFIG_IMPORT")
        );
        let parsed = parse_config_import(
            &json!({
                "version": 1,
                "settings": {"notificationsEnabled": false, "webhookUrl": {"bad": true}},
                "snippets": [
                    {"id": "sn_1", "title": "Echo", "command": "echo hi"},
                    {"id": "sn_bad", "title": "", "command": ""}
                ],
                "templates": [
                    {"name": "ok", "layout": {"type": "leaf", "adapterId": "shell"}},
                    {"name": "bad", "layout": {"type": "nope"}},
                    "invalid"
                ]
            }),
            1000,
        )
        .unwrap();
        assert!(parsed.has_settings && parsed.has_snippets && parsed.has_templates);
        assert_eq!(
            parsed.settings.as_ref().unwrap()["notificationsEnabled"],
            false
        );
        assert!(
            parsed
                .settings
                .as_ref()
                .unwrap()
                .get("webhookUrl")
                .is_none()
        );
        assert_eq!(parsed.snippets.len(), 1);
        assert_eq!(parsed.invalid_snippets, 1);
        assert_eq!(parsed.templates.len(), 1);
        assert_eq!(parsed.invalid_templates, 2);
        assert_eq!(parsed.templates[0]["id"], "tpl_import_rs_0");

        let explicit = parse_config_import(
            &json!({
                "settings": {"webhookUrl": "http://example.com/hook"},
                "snippets": [{"id": "sn_1", "title": "Echo", "command": "echo hi"}],
                "templates": [{"id": "tpl_1", "name": "ok", "layout": {"type": "leaf", "adapterId": "shell"}}]
            }),
            1000,
        )
        .unwrap();
        assert!(
            explicit
                .settings
                .as_ref()
                .unwrap()
                .get("webhookUrl")
                .is_none()
        );
        assert_eq!(explicit.templates[0]["id"], "tpl_1");
        assert_eq!(explicit.templates[0]["createdAt"], 1000);
    }

    #[test]
    fn exports_redact_webhook_urls() {
        let settings = normalize_settings(&json!({
            "webhookEnabled": true,
            "webhookUrl": "https://example.com/hook",
            "notificationsEnabled": false
        }));
        let exported = build_export(settings, Vec::new(), Vec::new(), 0);
        assert_eq!(exported["settings"]["webhookUrl"], "");
        assert_eq!(exported["settings"]["webhookEnabled"], true);
        assert_eq!(exported["settings"]["notificationsEnabled"], false);
        assert_eq!(exported["redacted"], json!(["settings.webhookUrl"]));
        assert_eq!(exported["exportedAt"], "1970-01-01T00:00:00.000Z");
        let plain = build_export(normalize_settings(&json!({})), Vec::new(), Vec::new(), 0);
        assert_eq!(plain["redacted"], json!([]));
    }
}
