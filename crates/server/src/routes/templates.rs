//! Template routes.
//!
//! Legacy reference: `src/templates.js`, `src/features/core-routes.js`.
use super::{Output, Query, created, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const STORAGE_MAX_PANES: usize = 32;
const MAX_TEMPLATE_DEPTH: usize = 8;
const MAX_TEMPLATES: usize = 50;
const FILE_NAME: &str = "templates.json";

fn http_error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn clamp_ratio(value: &Value) -> f64 {
    let n = value.as_f64().unwrap_or(f64::NAN);
    if !n.is_finite() {
        return 0.5;
    }
    n.clamp(0.12, 0.88)
}

fn is_id_like(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn clean_control_chars(s: &str) -> String {
    s.chars()
        .filter(|c| {
            let code = *c as u32;
            !(code <= 0x08
                || (0x0b..=0x0c).contains(&code)
                || (0x0e..=0x1f).contains(&code)
                || code == 0x7f)
        })
        .collect()
}

#[derive(Clone)]
struct NormalizeOpts {
    allowed_adapters: Option<HashSet<String>>,
    allowed_shell_profiles: Option<HashSet<String>>,
    max_panes: usize,
}

fn normalize_template_layout(
    node: &Value,
    opts: &NormalizeOpts,
    depth: usize,
    leaves: &mut usize,
) -> Result<Value, ApiError> {
    let obj = node
        .as_object()
        .ok_or_else(|| http_error(400, "INVALID_TEMPLATE", "模板布局不合法"))?;
    let pane_limit = opts.max_panes.clamp(1, 32);
    let depth_limit = MAX_TEMPLATE_DEPTH.max(pane_limit);
    if depth > depth_limit {
        return Err(http_error(
            400,
            "INVALID_TEMPLATE",
            format!("模板分屏层级过深（最多 {depth_limit} 层），请合并部分分屏后再保存"),
        ));
    }
    let node_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match node_type {
        "leaf" => {
            *leaves += 1;
            if *leaves > pane_limit {
                return Err(http_error(
                    400,
                    "INVALID_TEMPLATE",
                    format!("模板最多包含 {pane_limit} 个窗格"),
                ));
            }
            let adapter_id = obj
                .get("adapterId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("shell")
                .to_string();
            if !is_id_like(&adapter_id) {
                return Err(http_error(
                    400,
                    "INVALID_TEMPLATE",
                    "模板中的智能体标识不合法",
                ));
            }
            if let Some(allowed) = &opts.allowed_adapters
                && !allowed.contains(&adapter_id)
            {
                return Err(http_error(
                    400,
                    "INVALID_TEMPLATE",
                    format!("模板包含未知智能体：{adapter_id}"),
                ));
            }
            let cwd = obj
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(1024)
                .collect::<String>();
            let title = obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(120)
                .collect::<String>();

            let mut shell_profile_id = String::new();
            if let Some(sp) = obj.get("shellProfileId").and_then(Value::as_str) {
                let trimmed = sp.trim();
                if !trimmed.is_empty() {
                    shell_profile_id = trimmed.to_string();
                    if !is_id_like(&shell_profile_id) {
                        return Err(http_error(
                            400,
                            "INVALID_TEMPLATE",
                            "模板中的 Shell 类型标识不合法",
                        ));
                    }
                    if let Some(allowed) = &opts.allowed_shell_profiles
                        && !allowed.contains(&shell_profile_id)
                    {
                        return Err(http_error(
                            400,
                            "INVALID_TEMPLATE",
                            format!("模板包含未知的 Shell 类型：{shell_profile_id}"),
                        ));
                    }
                }
            }

            let initial_command = if adapter_id == "shell" {
                obj.get("initialCommand")
                    .and_then(Value::as_str)
                    .map(|s| {
                        clean_control_chars(s)
                            .trim()
                            .chars()
                            .take(2000)
                            .collect::<String>()
                    })
                    .unwrap_or_default()
            } else {
                String::new()
            };

            let mut leaf = json!({
                "type": "leaf",
                "adapterId": adapter_id,
                "cwd": cwd,
                "title": title,
            });
            if !shell_profile_id.is_empty() {
                leaf["shellProfileId"] = Value::String(shell_profile_id);
            }
            if !initial_command.is_empty() {
                leaf["initialCommand"] = Value::String(initial_command);
            }
            Ok(leaf)
        }
        "split" => {
            let dir = obj.get("dir").and_then(Value::as_str).unwrap_or("");
            if dir != "row" && dir != "col" {
                return Err(http_error(400, "INVALID_TEMPLATE", "模板分屏方向不合法"));
            }
            let ratio = clamp_ratio(obj.get("ratio").unwrap_or(&Value::Null));
            let a = obj
                .get("a")
                .ok_or_else(|| http_error(400, "INVALID_TEMPLATE", "模板布局不合法"))?;
            let b = obj
                .get("b")
                .ok_or_else(|| http_error(400, "INVALID_TEMPLATE", "模板布局不合法"))?;
            let a_norm = normalize_template_layout(a, opts, depth + 1, leaves)?;
            let b_norm = normalize_template_layout(b, opts, depth + 1, leaves)?;
            Ok(json!({
                "type": "split",
                "dir": dir,
                "ratio": ratio,
                "a": a_norm,
                "b": b_norm,
            }))
        }
        _ => Err(http_error(
            400,
            "INVALID_TEMPLATE",
            "模板布局节点类型不合法",
        )),
    }
}

fn normalize_template_name(name: Option<&Value>) -> Result<String, ApiError> {
    let raw = name.and_then(Value::as_str).unwrap_or("");
    // collapse whitespace like JS: trim().replace(/\s+/g, ' ')
    let mut out = String::new();
    let mut prev_space = false;
    for ch in raw.trim().chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.is_empty() {
        return Err(http_error(400, "INVALID_TEMPLATE", "模板名称不能为空"));
    }
    let char_count = out.chars().count();
    if char_count > 60 {
        return Err(http_error(
            400,
            "INVALID_TEMPLATE",
            "模板名称最多 60 个字符",
        ));
    }
    if out.chars().any(|c| {
        let code = c as u32;
        code <= 0x1f || code == 0x7f
    }) {
        return Err(http_error(400, "INVALID_TEMPLATE", "模板名称包含非法字符"));
    }
    Ok(out)
}

fn sanitize_stored_template(raw: &Value, max_panes: usize) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = obj.get("id")?.as_str()?;
    let name = obj.get("name")?.as_str()?;
    if id.is_empty() || name.is_empty() {
        return None;
    }
    let layout_raw = obj.get("layout")?;
    let opts = NormalizeOpts {
        allowed_adapters: None,
        allowed_shell_profiles: None,
        max_panes,
    };
    let mut leaves = 0usize;
    let layout = normalize_template_layout(layout_raw, &opts, 0, &mut leaves).ok()?;
    let created_at = obj
        .get("createdAt")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(0.0);
    let updated_at = obj
        .get("updatedAt")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(0.0);
    // JS: createdAt/updatedAt Number.isFinite ? raw : 0 (keeps numeric type as-is in JS; ints in JSON become numbers)
    let created_at_v = if created_at.fract() == 0.0 {
        json!(created_at as i64)
    } else {
        json!(created_at)
    };
    let updated_at_v = if updated_at.fract() == 0.0 {
        json!(updated_at as i64)
    } else {
        json!(updated_at)
    };
    Some(json!({
        "id": id,
        "name": name.chars().take(60).collect::<String>(),
        "layout": layout,
        "createdAt": created_at_v,
        "updatedAt": updated_at_v,
    }))
}

fn store_spec(file: PathBuf, max_panes: usize) -> StoreSpec {
    let mut spec = StoreSpec::new(file, json!({"version": 1, "templates": []}));
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(std::sync::Arc::new(move |value| {
        let obj = value
            .as_object()
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模板文件结构不合法"))?;
        let templates = obj
            .get("templates")
            .and_then(Value::as_array)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模板文件结构不合法"))?;
        let mut normalized: Vec<Value> = templates
            .iter()
            .filter_map(|item| sanitize_stored_template(item, max_panes))
            .collect();
        normalized.sort_by(|a, b| {
            let au = a.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            let bu = b.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            bu.cmp(&au)
        });
        let version = obj.get("version").and_then(Value::as_i64).unwrap_or(1);
        Ok(json!({"version": version, "templates": normalized}))
    }));
    spec
}

fn file_path(state: &AppState) -> PathBuf {
    state.config.home.join(FILE_NAME)
}

fn corrupt_error(file: &Path) -> ApiError {
    http_error(
        500,
        "TEMPLATES_CORRUPT",
        format!("模板文件已损坏，请修复或移走后重试：{}", file.display()),
    )
}

fn unreadable_write_error(file: &Path, error: &StoreError) -> ApiError {
    if error.code == "TEMPLATES_CORRUPT" || error.code == "TEMPLATES_UNREADABLE" {
        return ApiError::new(error.status, error.code, error.to_string());
    }
    if error.code == "STORE_CORRUPT" {
        return corrupt_error(file);
    }
    if error.code.starts_with("STORE_") {
        return http_error(
            503,
            "TEMPLATES_UNREADABLE",
            format!("无法写入模板文件，已保留原文件：{error}"),
        );
    }
    if error.status < 500 {
        return ApiError::new(error.status, error.code, error.to_string());
    }
    http_error(
        503,
        "TEMPLATES_UNREADABLE",
        format!("无法写入模板文件，已保留原文件：{error}"),
    )
}

pub(crate) fn list_templates(file: PathBuf, max_panes: usize) -> Result<Vec<Value>, ApiError> {
    let store = match JsonStore::new(store_spec(file.clone(), max_panes)) {
        Ok(store) => store,
        Err(_) => return Ok(Vec::new()),
    };
    match store.read() {
        Ok(value) => Ok(value
            .get("templates")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
        Err(_) => Ok(Vec::new()),
    }
}

pub(crate) fn strict_list_templates(
    file: PathBuf,
    max_panes: usize,
) -> Result<Vec<Value>, ApiError> {
    let store = JsonStore::new(store_spec(file.clone(), max_panes)).map_err(ApiError::from)?;
    match store.read() {
        Ok(value) => Ok(value
            .get("templates")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
        Err(error) if error.code == "STORE_CORRUPT" => Err(corrupt_error(&file)),
        Err(error) => Err(http_error(
            503,
            "TEMPLATES_UNREADABLE",
            format!("无法读取模板文件，已停止写入以免覆盖：{error}"),
        )),
    }
}

fn is_import_id_like(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 80
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn base36(mut value: u64) -> String {
    if value == 0 {
        return "0".to_string();
    }
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while value > 0 {
        out.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn positive_number(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    let number = match value {
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            if text.trim().is_empty() {
                0.0
            } else {
                text.trim().parse::<f64>().ok()?
            }
        }
        _ => return None,
    };
    (number.is_finite() && number > 0.0).then_some(number)
}

pub(crate) fn normalize_imported_template(raw: &Value, index: usize, now: i64) -> Option<Value> {
    let obj = raw.as_object()?;
    let name = normalize_template_name(obj.get("name")).ok()?;
    let layout_raw = obj.get("layout")?;
    let opts = NormalizeOpts {
        allowed_adapters: None,
        allowed_shell_profiles: None,
        max_panes: STORAGE_MAX_PANES,
    };
    let mut leaves = 0usize;
    let layout = normalize_template_layout(layout_raw, &opts, 0, &mut leaves).ok()?;
    let raw_id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let id = if is_import_id_like(raw_id) {
        raw_id.to_string()
    } else {
        format!("tpl_import_{}_{index}", base36(now.max(0) as u64))
    };
    let created_at = positive_number(obj.get("createdAt")).unwrap_or(now as f64);
    let updated_at = positive_number(obj.get("updatedAt")).unwrap_or(created_at);
    Some(json!({
        "id": id,
        "name": name,
        "layout": layout,
        "createdAt": crate::session_usage::js_number(created_at),
        "updatedAt": crate::session_usage::js_number(updated_at),
    }))
}

pub(crate) fn import_templates(
    file: PathBuf,
    incoming: &[Value],
    mode: &str,
    now: i64,
) -> Result<Value, ApiError> {
    let store =
        JsonStore::new(store_spec(file.clone(), STORAGE_MAX_PANES)).map_err(ApiError::from)?;
    let incoming = incoming.to_vec();
    let replace = mode == "replace";
    let mut summary = Value::Null;
    let result = store.update(|current| {
        let version = current.get("version").cloned().unwrap_or(json!(1));
        let existing: Vec<Value> = if replace {
            Vec::new()
        } else {
            current
                .get("templates")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        let mut prepared = Vec::new();
        for (index, item) in incoming.iter().enumerate() {
            if let Some(template) = normalize_imported_template(item, index, now) {
                prepared.push(template);
            }
        }
        let same = |a: &Value, b: &Value| -> bool {
            let same_id = matches!(
                (a.get("id").and_then(Value::as_str), b.get("id").and_then(Value::as_str)),
                (Some(left), Some(right)) if left == right
            );
            let same_name = matches!(
                (
                    a.get("name").and_then(Value::as_str),
                    b.get("name").and_then(Value::as_str)
                ),
                (Some(left), Some(right)) if left == right
            );
            same_id || same_name
        };
        let mut merged: Vec<Value> = existing
            .iter()
            .filter(|old| !prepared.iter().any(|item| same(item, old)))
            .cloned()
            .collect();
        let mut updated = 0usize;
        let mut added = 0usize;
        for item in &prepared {
            if existing.iter().any(|old| same(item, old)) {
                updated += 1;
            } else {
                added += 1;
            }
            merged.insert(0, item.clone());
        }
        let total_before = merged.len();
        let capped: Vec<Value> = merged.into_iter().take(MAX_TEMPLATES).collect();
        let dropped = total_before.saturating_sub(capped.len());
        summary = json!({
            "added": added,
            "updated": updated,
            "total": capped.len(),
            "dropped": dropped,
        });
        Ok(json!({"version": version, "templates": capped}))
    });
    match result {
        Ok(_) => Ok(summary),
        Err(err) => Err(unreadable_write_error(&file, &err)),
    }
}

/// Resolve allowed shell profiles for template validation.
/// Native has no shell-profile registry yet; legacy defaults come from
/// `src/shell-profiles.js`. We mirror the platform defaults: on Windows
/// allow default/pwsh/windows-powershell/cmd/git-bash/wsl; on POSIX
/// allow default/bash/zsh/fish. The "default" profile is always allowed.
fn default_shell_profile_ids() -> HashSet<String> {
    let mut set = HashSet::new();
    set.insert("default".to_string());
    if cfg!(windows) {
        for id in ["pwsh", "windows-powershell", "cmd", "git-bash", "wsl"] {
            set.insert(id.to_string());
        }
    } else {
        for id in ["bash", "zsh", "fish"] {
            set.insert(id.to_string());
        }
    }
    set
}

fn allowed_adapter_ids(state: &AppState) -> HashSet<String> {
    let mut set = HashSet::new();
    set.insert("shell".to_string());
    let catalog = state.catalog();
    if let Some(arr) = catalog.get("adapters").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                let trimmed = id.trim();
                if !trimmed.is_empty() {
                    set.insert(trimmed.to_string());
                }
            }
        }
    }
    set
}

fn save_template(
    file: PathBuf,
    name: Option<&Value>,
    layout: Option<&Value>,
    allowed_adapters: HashSet<String>,
    allowed_shell_profiles: HashSet<String>,
    max_panes: usize,
) -> Result<Value, ApiError> {
    let clean_name = normalize_template_name(name)?;
    let mut leaves = 0usize;
    let opts = NormalizeOpts {
        allowed_adapters: Some(allowed_adapters),
        allowed_shell_profiles: Some(allowed_shell_profiles),
        max_panes,
    };
    let layout_value =
        layout.ok_or_else(|| http_error(400, "INVALID_TEMPLATE", "模板布局不合法"))?;
    let clean_layout = normalize_template_layout(layout_value, &opts, 0, &mut leaves)?;

    let store =
        JsonStore::new(store_spec(file.clone(), STORAGE_MAX_PANES)).map_err(ApiError::from)?;
    let now = now_ms();
    let mut saved: Option<Value> = None;
    let result = store.update(|mut current| {
        let version = current.get("version").cloned().unwrap_or(json!(1));
        let templates = current
            .get_mut("templates")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模板文件结构不合法"))?;
        let existing_index = templates
            .iter()
            .position(|item| item.get("name").and_then(Value::as_str) == Some(clean_name.as_str()));
        if let Some(index) = existing_index {
            let mut item = templates[index].clone();
            item["layout"] = clean_layout.clone();
            item["updatedAt"] = json!(now);
            // keep id/createdAt/name
            templates[index] = item.clone();
            saved = Some(item);
        } else {
            let item = json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "name": clean_name,
                "layout": clean_layout.clone(),
                "createdAt": now,
                "updatedAt": now,
            });
            templates.push(item.clone());
            saved = Some(item);
        }
        templates.sort_by(|a, b| {
            let au = a.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            let bu = b.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            bu.cmp(&au)
        });
        if templates.len() > MAX_TEMPLATES {
            templates.truncate(MAX_TEMPLATES);
        }
        let templates_out = templates.clone();
        Ok(json!({
            "version": version,
            "templates": templates_out
        }))
    });
    match result {
        Ok(_) => saved.ok_or_else(|| ApiError::internal("template save produced no result")),
        Err(err) => Err(unreadable_write_error(&file, &err)),
    }
}

fn delete_template(file: PathBuf, id: &str) -> Result<bool, ApiError> {
    let store =
        JsonStore::new(store_spec(file.clone(), STORAGE_MAX_PANES)).map_err(ApiError::from)?;
    let mut removed = false;
    let mut not_found = false;
    let result = store.update(|mut current| {
        let version = current.get("version").cloned().unwrap_or(json!(1));
        let templates = current
            .get_mut("templates")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模板文件结构不合法"))?;
        let index = templates
            .iter()
            .position(|item| item.get("id").and_then(Value::as_str) == Some(id));
        let Some(index) = index else {
            // No-op delete must not create or rewrite the file (matches JS NO_TEMPLATE_MATCH).
            not_found = true;
            return Err(StoreError::new(
                "NO_TEMPLATE_MATCH",
                404,
                "__no_template_match__",
            ));
        };
        templates.remove(index);
        removed = true;
        let templates_out = templates.clone();
        Ok(json!({
            "version": version,
            "templates": templates_out
        }))
    });
    match result {
        Ok(_) => Ok(removed),
        Err(err) if err.code == "NO_TEMPLATE_MATCH" && not_found => Ok(false),
        Err(err) => Err(unreadable_write_error(&file, &err)),
    }
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    _query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let file = file_path(state);
    let max_panes = state.config.max_panes;
    let allowed_adapters = allowed_adapter_ids(state);
    let allowed_shell_profiles = default_shell_profile_ids();

    if path == "/api/templates" {
        let method = method.clone();
        let body = body.clone();
        return Some(
            tokio::task::spawn_blocking(move || match method {
                Method::GET => {
                    let templates = list_templates(file, max_panes)?;
                    Ok(ok(json!({"templates": templates})))
                }
                Method::POST => {
                    let saved = save_template(
                        file,
                        body.get("name"),
                        body.get("layout"),
                        allowed_adapters,
                        allowed_shell_profiles,
                        max_panes,
                    )?;
                    Ok(created(json!({"template": saved})))
                }
                _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
            })
            .await
            .unwrap_or_else(|e| Err(ApiError::internal(format!("task join error: {e}")))),
        );
    }

    if let Some(id) = path.strip_prefix("/api/templates/") {
        if id.is_empty() || id.contains('/') {
            return Some(Err(ApiError::not_found()));
        }
        let method = method.clone();
        let id = id.to_string();
        return Some(
            tokio::task::spawn_blocking(move || match method {
                Method::DELETE => {
                    let removed = delete_template(file, &id)?;
                    if !removed {
                        return Err(http_error(404, "NOT_FOUND", "模板不存在"));
                    }
                    Ok(ok(json!({"ok": true})))
                }
                _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
            })
            .await
            .unwrap_or_else(|e| Err(ApiError::internal(format!("task join error: {e}")))),
        );
    }

    None
}
