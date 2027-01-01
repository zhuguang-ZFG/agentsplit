use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use serde_json::{Value, json};

pub(super) async fn handle(
    state: &AppState,
    method: &axum::http::Method,
    path: &str,
    _query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let result = match path {
        "/api/settings" => settings(state, method, body).await,
        "/api/client-prefs" => client_prefs(state, method, body).await,
        _ => return None,
    };
    Some(result)
}
async fn settings(
    state: &AppState,
    method: &axum::http::Method,
    body: &Value,
) -> ApiResult<Output> {
    let defaults: Value = serde_json::from_str(include_str!("../../data/settings.json")).unwrap();
    let _guard = state.settings_lock.lock().await;
    let settings = match method.as_str() {
        "GET" => {
            let mut stored = state.read_store("settings.json", defaults.clone()).await?;
            crate::settings::resolve_settings_webhook(&state.config.home, &mut stored, true)
                .await?;
            let mut settings = defaults;
            merge(&mut settings, &stored);
            crate::settings::normalize_settings(&settings)
        }
        "POST" | "PUT" | "PATCH" => {
            if let Some(field) = body.get("webhookUrl")
                && !field.is_null()
                && !matches!(field, Value::String(text) if text.is_empty())
            {
                crate::webhook::validate_webhook_url(Some(field))
                    .map_err(|reason| ApiError::new(400, "INVALID_WEBHOOK_URL", reason))?;
            }
            validate_settings(body)?;
            let patch = body.clone();
            let defaults_merge = defaults.clone();
            let mut current = state.read_store("settings.json", defaults.clone()).await?;
            crate::settings::resolve_settings_webhook(&state.config.home, &mut current, false)
                .await?;
            let mut merged = defaults_merge;
            merge(&mut merged, &current);
            merge(&mut merged, &patch);
            let next = crate::settings::normalize_settings(&merged);
            let webhook = next
                .get("webhookUrl")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut disk = next.clone();
            if webhook.is_empty() {
                let _ =
                    crate::secret_store::delete_secret(&state.config.home, "settings.webhookUrl")
                        .await;
                if let Some(object) = disk.as_object_mut() {
                    object.remove("webhookUrlRef");
                }
            } else {
                let reference = crate::secret_store::store_secret(
                    &state.config.home,
                    "settings.webhookUrl",
                    &webhook,
                )
                .await?;
                disk["webhookUrl"] = json!("");
                disk["webhookUrlRef"] = json!(reference);
            }
            state
                .update_store("settings.json", defaults, move |_| Ok(disk))
                .await?;
            state.apply_pane_settings(&next);
            next
        }
        _ => return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
    };
    Ok(ok(json!({"settings":settings})))
}
fn validate_settings(value: &Value) -> ApiResult<()> {
    for (key, field) in value.as_object().unwrap() {
        let valid = match key.as_str() {
            "uiTheme" => field
                .as_str()
                .is_some_and(|value| ["light", "dark", "system"].contains(&value)),
            "webhookUrl" => field.is_string() || field.is_null(),
            "webhookFormat" => field
                .as_str()
                .is_some_and(|v| v == crate::webhook::normalize_webhook_format(Some(field))),
            "terminalTheme" => field.as_str().is_some_and(|value| {
                matches!(
                    value,
                    "dark" | "midnight" | "solarized-dark" | "light" | "high-contrast" | "custom"
                )
            }),
            "terminalCursorStyle" => field
                .as_str()
                .is_some_and(|value| matches!(value, "bar" | "block" | "underline")),
            _ => true,
        };
        if !valid {
            return Err(ApiError::invalid(format!("Invalid setting: {key}")));
        }
    }
    Ok(())
}
async fn client_prefs(
    state: &AppState,
    method: &axum::http::Method,
    body: &Value,
) -> ApiResult<Output> {
    let defaults = json!({"version":1,"projectPath":"","recentCwds":[]});
    let value = match method.as_str() {
        "GET" => state
            .read_store("client-prefs.json", defaults.clone())
            .await
            .unwrap_or(defaults),
        "PUT" | "POST" => {
            let patch = normalize_client_prefs(body)?;
            state
                .update_store("client-prefs.json", defaults, move |mut value| {
                    merge(&mut value, &patch);
                    value["version"] = 1.into();
                    Ok(value)
                })
                .await?
        }
        _ => return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
    };
    Ok(ok(json!({"prefs":normalize_client_prefs(&value)?})))
}
fn normalize_client_prefs(value: &Value) -> ApiResult<Value> {
    fn clean(value: &Value) -> String {
        value
            .as_str()
            .unwrap_or("")
            .chars()
            .filter(|value| {
                !value.is_control() || *value == '\t' || *value == '\n' || *value == '\r'
            })
            .collect::<String>()
            .trim()
            .chars()
            .take(1024)
            .collect()
    }
    let mut recent = Vec::new();
    for item in value["recentCwds"].as_array().into_iter().flatten() {
        let path = clean(item);
        if path.is_empty() {
            continue;
        }
        if recent.iter().any(|existing: &String| {
            if cfg!(windows) {
                existing.to_lowercase() == path.to_lowercase()
            } else {
                existing == &path
            }
        }) {
            continue;
        }
        recent.push(path);
        if recent.len() >= 8 {
            break;
        }
    }
    Ok(json!({"projectPath":clean(&value["projectPath"]),"recentCwds":recent}))
}
pub(crate) fn merge(target: &mut Value, patch: &Value) {
    if let (Some(target), Some(patch)) = (target.as_object_mut(), patch.as_object()) {
        for (key, value) in patch {
            if value.is_object() && target.get(key).is_some_and(Value::is_object) {
                merge(target.get_mut(key).unwrap(), value);
            } else {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}
