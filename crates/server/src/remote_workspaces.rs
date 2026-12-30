//! Saved remote development workspaces (SSH hosts and Docker containers).
//!
//! Legacy reference: `src/remote-workspaces.js` and the remote target
//! normalization in `src/remote-terminals.js`.
use crate::routes::workspaces::normalize_remote_target;
use crate::routes::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, Result as StoreResult, StoreError, StoreSpec};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    path::Path,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

const REMOTE_WORKSPACES_VERSION: u64 = 1;
const MAX_REMOTE_WORKSPACES: usize = 100;
const MAX_NAME_LENGTH: usize = 80;
const MAX_ROLE_LENGTH: usize = 40;
const MAX_CONCURRENT_LIMIT: u64 = 16;
const MAX_STORE_BYTES: usize = 16 * 1024 * 1024;

static WORKSPACE_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^rw_[A-Za-z0-9_-]{1,80}\z").expect("workspace id pattern"));
static ROLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*\z").expect("workspace role pattern"));

fn api_error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn store_error(status: u16, code: &'static str, message: impl Into<String>) -> StoreError {
    StoreError::new(code, status, message)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn truncate_utf16(text: &str, max: usize) -> String {
    if utf16_len(text) <= max {
        return text.to_string();
    }
    let mut used = 0;
    let mut output = String::new();
    for ch in text.chars() {
        let units = ch.len_utf16();
        if used + units > max {
            break;
        }
        used += units;
        output.push(ch);
    }
    output
}

fn has_control(text: &str) -> bool {
    text.chars()
        .any(|ch| matches!(ch as u32, 0x00..=0x1f | 0x7f))
}

fn strip_first_control(text: &str) -> String {
    let mut removed = false;
    text.chars()
        .filter(|ch| {
            if !removed && matches!(*ch as u32, 0x00..=0x1f | 0x7f) {
                removed = true;
                false
            } else {
                true
            }
        })
        .collect()
}

fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        Value::Bool(value) => Some(if *value { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        Value::Array(items) => match items.as_slice() {
            [] => Some(0.0),
            [item] => js_number(item),
            _ => None,
        },
        Value::Object(_) => None,
    }
}

fn integer_number(value: &Value) -> Option<i64> {
    let number = js_number(value)?;
    if number.is_finite() && number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 {
        Some(number as i64)
    } else {
        None
    }
}

fn default_remote_title(remote: &Value) -> String {
    match remote.get("kind").and_then(Value::as_str) {
        Some("ssh") => {
            let host = remote.get("host").and_then(Value::as_str).unwrap_or("");
            let user = remote.get("user").and_then(Value::as_str).unwrap_or("");
            let prefix = if user.is_empty() {
                String::new()
            } else {
                format!("{user}@")
            };
            truncate_utf16(&format!("SSH · {prefix}{host}"), MAX_NAME_LENGTH)
        }
        Some("docker") => {
            let container = remote
                .get("container")
                .and_then(Value::as_str)
                .unwrap_or("");
            truncate_utf16(&format!("Docker · {container}"), MAX_NAME_LENGTH)
        }
        _ => "远程终端".into(),
    }
}

fn clean_name(value: Option<&Value>, remote: &Value) -> ApiResult<String> {
    if let Some(value) = value
        && !value.is_null()
        && !value.is_string()
    {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_NAME",
            "工作区名称必须是字符串",
        ));
    }
    let raw = value.and_then(Value::as_str).unwrap_or("");
    let name = truncate_utf16(strip_first_control(raw).trim(), MAX_NAME_LENGTH);
    if name.is_empty() {
        Ok(default_remote_title(remote))
    } else {
        Ok(name)
    }
}

fn clean_role(value: Option<&Value>) -> ApiResult<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(text) = value.as_str() else {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_ROLE",
            "远程工作区角色必须是字符串",
        ));
    };
    let role = text.trim();
    if role.is_empty() {
        return Ok(Some(String::new()));
    }
    if utf16_len(role) > MAX_ROLE_LENGTH || !ROLE_RE.is_match(role) {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_ROLE",
            format!("远程工作区角色不合法（1-{MAX_ROLE_LENGTH} 位字母、数字、点、下划线或连字符）"),
        ));
    }
    Ok(Some(role.to_string()))
}

enum OptionalValue {
    Leave,
    Clear,
    Set(Value),
}

fn clean_max_concurrent(value: Option<&Value>) -> ApiResult<OptionalValue> {
    let Some(value) = value else {
        return Ok(OptionalValue::Leave);
    };
    if value.is_null() {
        return Ok(OptionalValue::Leave);
    }
    if value.as_str() == Some("") {
        return Ok(OptionalValue::Clear);
    }
    let valid =
        integer_number(value).filter(|number| (1..=MAX_CONCURRENT_LIMIT as i64).contains(number));
    match valid {
        Some(number) => Ok(OptionalValue::Set(json!(number))),
        None => Err(api_error(
            400,
            "INVALID_MAX_CONCURRENT",
            format!("maxConcurrent 必须是 1–{MAX_CONCURRENT_LIMIT} 的整数"),
        )),
    }
}

fn is_absolute_workspace_path(text: &str, posix: bool) -> bool {
    if posix {
        return text.starts_with('/');
    }
    if text.starts_with('/') || text.starts_with("\\\\") {
        return true;
    }
    let bytes = text.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn posix_normalize(text: &str) -> String {
    let trailing_slash = text.len() > 1 && text.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in text.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            value => parts.push(value),
        }
    }
    let mut output = String::from("/");
    output.push_str(&parts.join("/"));
    if trailing_slash && !output.ends_with('/') {
        output.push('/');
    }
    output
}

fn clean_path_field(value: Option<&Value>, label: &str, posix: bool) -> ApiResult<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(text) = value.as_str() else {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_PATH",
            format!("{label}必须是字符串"),
        ));
    };
    let text = text.trim();
    if text.is_empty() {
        return Ok(Some(String::new()));
    }
    if utf16_len(text) > 1024 || has_control(text) {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_PATH",
            format!("{label}过长或包含非法字符"),
        ));
    }
    if !is_absolute_workspace_path(text, posix) {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_PATH",
            format!("{label}必须是绝对路径"),
        ));
    }
    Ok(Some(if posix {
        posix_normalize(text)
    } else {
        text.to_string()
    }))
}

fn empty_data() -> Value {
    json!({
        "version": REMOTE_WORKSPACES_VERSION,
        "revision": 0,
        "workspaces": [],
    })
}

fn corrupt_error() -> StoreError {
    store_error(500, "STORE_CORRUPT", "远程工作区文件结构或版本不合法")
}

fn normalize_stored_workspace(raw: &Value, now: i64) -> StoreResult<Option<Value>> {
    let Some(raw) = raw.as_object() else {
        return Ok(None);
    };
    let Some(remote_raw) = raw.get("remote") else {
        return Ok(None);
    };
    let Ok(remote) = normalize_remote_target(remote_raw) else {
        return Ok(None);
    };
    let id = raw
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| WORKSPACE_ID_RE.is_match(id))
        .map(str::to_string)
        .unwrap_or_else(|| format!("rw_{}", uuid::Uuid::new_v4()));
    let created_at = raw
        .get("createdAt")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.trunc() as i64)
        .unwrap_or(now);
    let updated_at = raw
        .get("updatedAt")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.trunc() as i64)
        .unwrap_or(created_at);
    let name = clean_name(raw.get("name"), &remote)
        .map_err(|error| store_error(400, "INVALID_WORKSPACE_NAME", error.body.error))?;
    let mut workspace = Map::new();
    workspace.insert("id".into(), json!(id));
    workspace.insert("name".into(), json!(name));
    workspace.insert("remote".into(), remote);
    workspace.insert("createdAt".into(), json!(created_at));
    workspace.insert("updatedAt".into(), json!(updated_at));
    if let Some(role) = raw.get("role").and_then(Value::as_str) {
        let role = role.trim();
        if !role.is_empty() && utf16_len(role) <= MAX_ROLE_LENGTH && ROLE_RE.is_match(role) {
            workspace.insert("role".into(), json!(role));
        }
    }
    if let Some(limit) = raw.get("maxConcurrent").and_then(integer_number)
        && (1..=MAX_CONCURRENT_LIMIT as i64).contains(&limit)
    {
        workspace.insert("maxConcurrent".into(), json!(limit));
    }
    if let Some(value) = raw.get("localProjectPath").and_then(Value::as_str)
        && let Ok(Some(path)) = clean_path_field(Some(&json!(value)), "本地项目路径", false)
        && !path.is_empty()
    {
        workspace.insert("localProjectPath".into(), json!(path));
    }
    if let Some(value) = raw.get("remoteProjectPath").and_then(Value::as_str)
        && let Ok(Some(path)) = clean_path_field(Some(&json!(value)), "远端项目路径", true)
        && !path.is_empty()
    {
        workspace.insert("remoteProjectPath".into(), json!(path));
    }
    Ok(Some(Value::Object(workspace)))
}

fn normalize_data(raw: Value) -> StoreResult<Value> {
    let Some(object) = raw.as_object() else {
        return Err(corrupt_error());
    };
    match object.get("version") {
        Some(Value::Number(number)) => {
            let value = number.as_f64().unwrap_or(f64::NAN);
            if value.is_finite() && value.fract() == 0.0 && value > REMOTE_WORKSPACES_VERSION as f64
            {
                return Err(store_error(
                    409,
                    "STORE_VERSION_AHEAD",
                    format!("数据版本 {number} 高于当前支持的 {REMOTE_WORKSPACES_VERSION}"),
                ));
            }
            if !(value.is_finite() && value == REMOTE_WORKSPACES_VERSION as f64) {
                return Err(corrupt_error());
            }
        }
        _ => return Err(corrupt_error()),
    }
    let Some(raw_workspaces) = object.get("workspaces").and_then(Value::as_array) else {
        return Err(corrupt_error());
    };
    let revision = object
        .get("revision")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value.floor() as i64)
        .unwrap_or(0);
    let now = now_ms();
    let mut seen = std::collections::HashSet::new();
    let mut workspaces = Vec::new();
    for raw_workspace in raw_workspaces {
        if workspaces.len() >= MAX_REMOTE_WORKSPACES {
            break;
        }
        let Some(workspace) = normalize_stored_workspace(raw_workspace, now)? else {
            continue;
        };
        let id = workspace["id"].as_str().unwrap_or("").to_string();
        if !seen.insert(id) {
            continue;
        }
        workspaces.push(workspace);
    }
    Ok(json!({
        "version": REMOTE_WORKSPACES_VERSION,
        "revision": revision,
        "workspaces": workspaces,
    }))
}

fn workspace_store(home: &Path) -> StoreResult<JsonStore> {
    let mut spec = StoreSpec::new(home.join("remote-workspaces.json"), empty_data());
    spec.version = None;
    spec.quarantine = false;
    spec.max_bytes = MAX_STORE_BYTES;
    spec.validate = Some(Arc::new(normalize_data));
    JsonStore::new(spec)
}

fn quarantine(file: &Path) {
    let timestamp = now_ms();
    let mut target = format!("{}.corrupt-{timestamp}", file.to_string_lossy());
    if Path::new(&target).exists() {
        target.push_str(&format!(
            "-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
    }
    let _ = std::fs::rename(file, target);
}

fn store_refusal(failure: &StoreError) -> Option<ApiError> {
    if failure.code == "STORE_VERSION_AHEAD" {
        return Some(api_error(
            409,
            "STORE_VERSION_AHEAD",
            format!("远程工作区文件来自较新版本，当前版本拒绝覆盖：{failure}"),
        ));
    }
    if failure.code == "STORE_TOO_LARGE" {
        return Some(api_error(
            413,
            "STORE_TOO_LARGE",
            format!("远程工作区文件超过大小上限，当前版本拒绝覆盖：{failure}"),
        ));
    }
    None
}

pub(crate) fn read_workspace_data(state: &AppState) -> ApiResult<Value> {
    read_data(state)
}

fn read_data(state: &AppState) -> ApiResult<Value> {
    let home = &state.config.home;
    let file = home.join("remote-workspaces.json");
    let store = workspace_store(home).map_err(ApiError::from)?;
    match store.read() {
        Ok(value) => Ok(value),
        Err(failure) => {
            if let Some(refusal) = store_refusal(&failure) {
                return Err(refusal);
            }
            if failure.code == "STORE_CORRUPT" {
                quarantine(&file);
                return Ok(empty_data());
            }
            if failure.status < 500 {
                return Err(api_error(failure.status, failure.code, failure.to_string()));
            }
            Err(api_error(
                503,
                "WORKSPACES_UNREADABLE",
                format!("无法读取远程工作区：{failure}"),
            ))
        }
    }
}

fn mutate_data(state: &AppState, task: impl Fn(Value) -> StoreResult<Value>) -> ApiResult<Value> {
    let home = &state.config.home;
    let file = home.join("remote-workspaces.json");
    let store = workspace_store(home).map_err(ApiError::from)?;
    match store.update(&task) {
        Ok(value) => Ok(value),
        Err(failure) => {
            if let Some(refusal) = store_refusal(&failure) {
                return Err(refusal);
            }
            if failure.code == "STORE_CORRUPT" {
                quarantine(&file);
                return store.update(&task).map_err(|failure| {
                    api_error(failure.status, failure.code, failure.to_string())
                });
            }
            Err(api_error(failure.status, failure.code, failure.to_string()))
        }
    }
}

fn decorate_workspace(workspace: &Value) -> Value {
    crate::remote_runtime::decorate_remote_workspace(workspace)
}

pub(crate) fn decorate_workspaces(workspaces: &Value) -> Value {
    let list = workspaces
        .as_array()
        .map(|items| items.iter().map(decorate_workspace).collect())
        .unwrap_or_default();
    Value::Array(list)
}

struct PreparedWorkspace {
    remote: Value,
    name: String,
    role: Option<String>,
    max_concurrent: OptionalValue,
    local_project_path: Option<String>,
    remote_project_path: Option<String>,
    requested_id: String,
}

impl Clone for OptionalValue {
    fn clone(&self) -> Self {
        match self {
            OptionalValue::Leave => OptionalValue::Leave,
            OptionalValue::Clear => OptionalValue::Clear,
            OptionalValue::Set(value) => OptionalValue::Set(value.clone()),
        }
    }
}

impl Clone for PreparedWorkspace {
    fn clone(&self) -> Self {
        Self {
            remote: self.remote.clone(),
            name: self.name.clone(),
            role: self.role.clone(),
            max_concurrent: self.max_concurrent.clone(),
            local_project_path: self.local_project_path.clone(),
            remote_project_path: self.remote_project_path.clone(),
            requested_id: self.requested_id.clone(),
        }
    }
}

fn prepare_workspace(input: &Value) -> ApiResult<PreparedWorkspace> {
    if !input.is_object() {
        return Err(api_error(400, "INVALID_WORKSPACE", "远程工作区参数不合法"));
    }
    let remote = normalize_remote_target(input.get("remote").unwrap_or(&Value::Null))
        .map_err(ApiError::from)?;
    let name = clean_name(input.get("name"), &remote)?;
    let role = clean_role(input.get("role"))?;
    let max_concurrent = clean_max_concurrent(input.get("maxConcurrent"))?;
    let local_project_path =
        clean_path_field(input.get("localProjectPath"), "本地项目路径", false)?;
    let remote_project_path =
        clean_path_field(input.get("remoteProjectPath"), "远端项目路径", true)?;
    let requested_id = input
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| WORKSPACE_ID_RE.is_match(id))
        .unwrap_or("")
        .to_string();
    Ok(PreparedWorkspace {
        remote,
        name,
        role,
        max_concurrent,
        local_project_path,
        remote_project_path,
        requested_id,
    })
}

fn apply_optional_field(record: &mut Map<String, Value>, key: &str, value: &OptionalValue) {
    match value {
        OptionalValue::Leave => {}
        OptionalValue::Clear => {
            record.remove(key);
        }
        OptionalValue::Set(value) => {
            record.insert(key.into(), value.clone());
        }
    }
}

fn apply_optional_path(record: &mut Map<String, Value>, key: &str, value: &Option<String>) {
    if let Some(path) = value {
        if path.is_empty() {
            record.remove(key);
        } else {
            record.insert(key.into(), json!(path));
        }
    }
}

pub(crate) fn apply_workspace_input(
    snapshot: &mut Value,
    input: &Value,
    now: i64,
) -> ApiResult<Value> {
    let prepared = prepare_workspace(input)?;
    apply_prepared(snapshot, &prepared, now).map_err(ApiError::from)
}

pub(crate) fn publish_workspace_snapshot(
    state: &AppState,
    expected_revision: i64,
    snapshot: Value,
) -> ApiResult<()> {
    mutate_data(state, move |current| {
        if current.get("revision").and_then(Value::as_i64).unwrap_or(0) != expected_revision {
            return Err(store_error(
                409,
                "WORKSPACE_CHANGED",
                "节点配置已更改，请重新预览",
            ));
        }
        Ok(snapshot.clone())
    })
    .map(|_| ())
}

fn apply_prepared(
    current: &mut Value,
    prepared: &PreparedWorkspace,
    now: i64,
) -> StoreResult<Value> {
    let Some(current_object) = current.as_object_mut() else {
        return Err(corrupt_error());
    };
    let signature = serde_json::to_string(&prepared.remote).unwrap_or_default();
    let mut existing_index: Option<usize> = None;
    if let Some(list) = current_object.get("workspaces").and_then(Value::as_array) {
        for (index, item) in list.iter().enumerate() {
            let matched = if !prepared.requested_id.is_empty() {
                item.get("id").and_then(Value::as_str) == Some(prepared.requested_id.as_str())
            } else {
                item.get("remote")
                    .and_then(|remote| serde_json::to_string(remote).ok())
                    .is_some_and(|item_signature| item_signature == signature)
            };
            if matched {
                existing_index = Some(index);
                break;
            }
        }
    }
    let workspace = if let Some(index) = existing_index {
        let list = current_object
            .get_mut("workspaces")
            .and_then(Value::as_array_mut)
            .ok_or_else(corrupt_error)?;
        let item = list
            .get_mut(index)
            .and_then(Value::as_object_mut)
            .ok_or_else(corrupt_error)?;
        item.insert("name".into(), json!(prepared.name));
        item.insert("remote".into(), prepared.remote.clone());
        if let Some(role) = &prepared.role {
            if role.is_empty() {
                item.remove("role");
            } else {
                item.insert("role".into(), json!(role));
            }
        }
        apply_optional_field(item, "maxConcurrent", &prepared.max_concurrent);
        apply_optional_path(item, "localProjectPath", &prepared.local_project_path);
        apply_optional_path(item, "remoteProjectPath", &prepared.remote_project_path);
        item.insert("updatedAt".into(), json!(now));
        Value::Object(item.clone())
    } else {
        let list = current_object
            .get_mut("workspaces")
            .and_then(Value::as_array_mut)
            .ok_or_else(corrupt_error)?;
        if list.len() >= MAX_REMOTE_WORKSPACES {
            return Err(store_error(
                413,
                "WORKSPACE_LIMIT",
                format!("远程工作区最多保存 {MAX_REMOTE_WORKSPACES} 个"),
            ));
        }
        let mut record = Map::new();
        record.insert("id".into(), json!(format!("rw_{}", uuid::Uuid::new_v4())));
        record.insert("name".into(), json!(prepared.name));
        if let Some(role) = &prepared.role
            && !role.is_empty()
        {
            record.insert("role".into(), json!(role));
        }
        if let OptionalValue::Set(limit) = &prepared.max_concurrent {
            record.insert("maxConcurrent".into(), limit.clone());
        }
        if let Some(path) = &prepared.local_project_path
            && !path.is_empty()
        {
            record.insert("localProjectPath".into(), json!(path));
        }
        if let Some(path) = &prepared.remote_project_path
            && !path.is_empty()
        {
            record.insert("remoteProjectPath".into(), json!(path));
        }
        record.insert("remote".into(), prepared.remote.clone());
        record.insert("createdAt".into(), json!(now));
        record.insert("updatedAt".into(), json!(now));
        let workspace = Value::Object(record);
        list.push(workspace.clone());
        workspace
    };
    let revision = current_object
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .saturating_add(1);
    current_object.insert("revision".into(), json!(revision));
    Ok(workspace)
}

fn save_remote_workspace(state: &AppState, input: &Value) -> ApiResult<Value> {
    let now = now_ms();
    let prepared = Arc::new(prepare_workspace(input)?);
    let saved = Arc::new(Mutex::new(Value::Null));
    let data = mutate_data(state, {
        let prepared = Arc::clone(&prepared);
        let saved = Arc::clone(&saved);
        move |mut current| {
            let workspace = apply_prepared(&mut current, prepared.as_ref(), now)?;
            if let Ok(mut slot) = saved.lock() {
                *slot = workspace;
            }
            Ok(current)
        }
    })?;
    let workspace = saved.lock().map(|slot| slot.clone()).unwrap_or(Value::Null);
    Ok(json!({
        "revision": data["revision"].clone(),
        "workspace": decorate_workspace(&workspace),
        "workspaces": decorate_workspaces(&data["workspaces"]),
    }))
}

pub(crate) fn find_workspace(state: &AppState, id: &str) -> Option<Value> {
    let data = read_data(state).ok()?;
    data.get("workspaces")?
        .as_array()?
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

fn list_remote_workspaces(state: &AppState) -> ApiResult<Value> {
    let data = read_data(state)?;
    Ok(json!({
        "revision": data["revision"].clone(),
        "workspaces": decorate_workspaces(&data["workspaces"]),
    }))
}

fn remove_remote_workspace(state: &AppState, raw_id: &str) -> ApiResult<Value> {
    let target = raw_id.trim();
    if target.is_empty() || !WORKSPACE_ID_RE.is_match(target) {
        return Err(api_error(
            400,
            "INVALID_WORKSPACE_ID",
            "远程工作区 ID 不合法",
        ));
    }
    let deleted = Arc::new(AtomicBool::new(false));
    let data = mutate_data(state, {
        let deleted = Arc::clone(&deleted);
        let target = target.to_string();
        move |mut current| {
            let Some(object) = current.as_object_mut() else {
                return Err(corrupt_error());
            };
            let Some(list) = object.get_mut("workspaces").and_then(Value::as_array_mut) else {
                return Err(corrupt_error());
            };
            let before = list.len();
            list.retain(|item| item.get("id").and_then(Value::as_str) != Some(target.as_str()));
            let was_deleted = list.len() != before;
            deleted.store(was_deleted, Ordering::SeqCst);
            if was_deleted {
                let revision = object
                    .get("revision")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    .saturating_add(1);
                object.insert("revision".into(), json!(revision));
            }
            Ok(current)
        }
    })?;
    Ok(json!({
        "revision": data["revision"].clone(),
        "deleted": deleted.load(Ordering::SeqCst),
        "workspaces": decorate_workspaces(&data["workspaces"]),
    }))
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = hex_value(*bytes.get(index + 1)?)?;
            let low = hex_value(*bytes.get(index + 2)?)?;
            output.push((high << 4) | low);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}

pub(crate) fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-workspaces" && !path.starts_with("/api/remote-workspaces/") {
        return None;
    }
    if state.config.home.as_os_str().is_empty() {
        return Some(Err(api_error(
            503,
            "WORKSPACES_UNAVAILABLE",
            "未配置数据目录，无法保存远程工作区",
        )));
    }
    let result = if path == "/api/remote-workspaces" {
        match method.as_str() {
            "GET" => list_remote_workspaces(state).map(ok),
            "POST" => save_remote_workspace(state, body).map(ok),
            "DELETE" => {
                let id = query.get("id").map(String::as_str).unwrap_or("");
                remove_remote_workspace(state, id).map(ok)
            }
            _ => Err(api_error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        }
    } else {
        let suffix = &path["/api/remote-workspaces/".len()..];
        if !suffix.is_empty() && !suffix.contains('/') {
            if method == Method::DELETE {
                match percent_decode(suffix) {
                    Some(id) => remove_remote_workspace(state, &id).map(ok),
                    None => Err(api_error(
                        400,
                        "INVALID_WORKSPACE_ID",
                        "远程工作区 ID 不合法",
                    )),
                }
            } else {
                Err(api_error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            }
        } else {
            Err(api_error(404, "NOT_FOUND", "远程工作区接口不存在"))
        }
    };
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use axum::Json;
    use std::fs;

    fn test_state(temp: &tempfile::TempDir) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let config = ServerConfig {
            cwd: project,
            home,
            ..ServerConfig::default()
        };
        AppState::new(config).unwrap()
    }

    fn call(
        state: &AppState,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Value,
    ) -> ApiResult<Value> {
        let query = query
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect();
        handle(state, &method, path, &query, &body)
            .expect("handled")
            .map(|(_, Json(value))| value)
    }

    #[test]
    fn saves_dedupes_updates_removes_and_decorates_workspaces() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let listed = call(
            &state,
            Method::GET,
            "/api/remote-workspaces",
            &[],
            json!({}),
        )
        .unwrap();
        assert_eq!(listed["revision"], 0);
        assert_eq!(listed["workspaces"], json!([]));

        let ssh = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({
                "name": "Backend",
                "role": " build ",
                "maxConcurrent": 2,
                "localProjectPath": "C:\\work\\app",
                "remoteProjectPath": "/srv//app/../app/",
                "remote": {
                    "kind": "ssh",
                    "host": "example.com",
                    "user": "deploy",
                    "cwd": "/srv/app",
                    "port": "2222"
                }
            }),
        )
        .unwrap();
        assert_eq!(ssh["revision"], 1);
        let ssh_id = ssh["workspace"]["id"].as_str().unwrap().to_string();
        assert!(ssh_id.starts_with("rw_"));
        assert_eq!(ssh["workspace"]["name"], "Backend");
        assert_eq!(ssh["workspace"]["role"], "build");
        assert_eq!(ssh["workspace"]["maxConcurrent"], 2);
        assert_eq!(ssh["workspace"]["localProjectPath"], "C:\\work\\app");
        assert_eq!(ssh["workspace"]["remoteProjectPath"], "/srv/app/");
        assert_eq!(ssh["workspace"]["remote"]["port"], 2222);
        assert_eq!(ssh["workspace"]["remote"]["cwd"], "/srv/app");
        assert_eq!(ssh["workspace"]["runtime"]["maxConcurrent"], 2);
        assert_eq!(ssh["workspace"]["runtime"]["busy"], false);
        assert_eq!(ssh["workspace"]["health"], json!({"status": "unknown"}));

        let renamed = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({
                "name": "Backend renamed",
                "role": "",
                "maxConcurrent": "",
                "localProjectPath": "",
                "remoteProjectPath": "/srv/new",
                "remote": {
                    "kind": "ssh",
                    "host": "example.com",
                    "user": "deploy",
                    "cwd": "/srv/app",
                    "port": "2222"
                }
            }),
        )
        .unwrap();
        assert_eq!(renamed["workspace"]["id"], ssh_id);
        assert_eq!(renamed["workspace"]["name"], "Backend renamed");
        assert!(renamed["workspace"].get("role").is_none());
        assert!(renamed["workspace"].get("maxConcurrent").is_none());
        assert!(renamed["workspace"].get("localProjectPath").is_none());
        assert_eq!(renamed["workspace"]["remoteProjectPath"], "/srv/new");
        assert_eq!(renamed["workspaces"].as_array().unwrap().len(), 1);

        let docker = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({
                "remote": {
                    "kind": "docker",
                    "container": "dev-box",
                    "workdir": "/workspace",
                    "shell": "/bin/bash",
                    "user": "root"
                }
            }),
        )
        .unwrap();
        assert_eq!(docker["workspace"]["name"], "Docker · dev-box");
        assert_eq!(docker["workspace"]["runtime"]["maxConcurrent"], 1);
        assert_eq!(docker["workspaces"].as_array().unwrap().len(), 2);

        let bad = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({"remote": {"kind": "ssh", "host": "bad host"}}),
        )
        .unwrap_err();
        assert_eq!(bad.status.as_u16(), 400);
        assert_eq!(bad.body.code.as_deref(), Some("INVALID_REMOTE"));

        let bad_role = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({
                "role": "bad role",
                "remote": {"kind": "ssh", "host": "example.com"}
            }),
        )
        .unwrap_err();
        assert_eq!(
            bad_role.body.code.as_deref(),
            Some("INVALID_WORKSPACE_ROLE")
        );

        let removed = call(
            &state,
            Method::DELETE,
            "/api/remote-workspaces",
            &[("id", &ssh_id)],
            json!({}),
        )
        .unwrap();
        assert_eq!(removed["deleted"], true);
        assert_eq!(removed["workspaces"].as_array().unwrap().len(), 1);
        let removed_again = call(
            &state,
            Method::DELETE,
            "/api/remote-workspaces",
            &[("id", &ssh_id)],
            json!({}),
        )
        .unwrap();
        assert_eq!(removed_again["deleted"], false);
        assert_eq!(removed_again["revision"], removed["revision"]);

        let docker_id = docker["workspace"]["id"].as_str().unwrap();
        let removed_by_path = call(
            &state,
            Method::DELETE,
            &format!("/api/remote-workspaces/{docker_id}"),
            &[],
            json!({}),
        )
        .unwrap();
        assert_eq!(removed_by_path["workspaces"], json!([]));

        let stored: Value = serde_json::from_slice(
            &fs::read(state.config.home.join("remote-workspaces.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(stored["version"], 1);
        assert_eq!(stored["revision"], 5);
        assert_eq!(stored["workspaces"], json!([]));
    }

    #[test]
    fn quarantines_corrupt_storage_and_recovers_on_mutation() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let file = state.config.home.join("remote-workspaces.json");
        fs::write(&file, "corrupt").unwrap();
        let listed = call(
            &state,
            Method::GET,
            "/api/remote-workspaces",
            &[],
            json!({}),
        )
        .unwrap();
        assert_eq!(listed["revision"], 0);
        assert_eq!(listed["workspaces"], json!([]));
        let entries: Vec<String> = fs::read_dir(&state.config.home)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert!(
            entries
                .iter()
                .any(|name| name.starts_with("remote-workspaces.json.corrupt-"))
        );

        fs::write(&file, "{").unwrap();
        let saved = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({"name": "Persisted", "remote": {"kind": "ssh", "host": "box.local", "cwd": "/work"}}),
        )
        .unwrap();
        assert_eq!(saved["revision"], 1);
        assert_eq!(saved["workspace"]["name"], "Persisted");
        let reread = call(
            &state,
            Method::GET,
            "/api/remote-workspaces",
            &[],
            json!({}),
        )
        .unwrap();
        assert_eq!(reread["workspaces"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn refuses_future_and_oversized_files_without_modifying_them() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let file = state.config.home.join("remote-workspaces.json");
        let future = format!(
            "{}\n",
            json!({"version": REMOTE_WORKSPACES_VERSION + 1, "revision": 5, "workspaces": []})
        );
        fs::write(&file, &future).unwrap();
        for (method, body) in [
            (Method::GET, json!({})),
            (
                Method::POST,
                json!({"name": "Future", "remote": {"kind": "ssh", "host": "example.com", "cwd": "/srv/app"}}),
            ),
        ] {
            let response = call(&state, method, "/api/remote-workspaces", &[], body).unwrap_err();
            assert_eq!(response.status.as_u16(), 409);
            assert_eq!(response.body.code.as_deref(), Some("STORE_VERSION_AHEAD"));
            assert!(response.body.error.contains("拒绝覆盖"));
            assert_eq!(fs::read_to_string(&file).unwrap(), future);
        }
        let entries: Vec<String> = fs::read_dir(&state.config.home)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert!(
            !entries
                .iter()
                .any(|name| name.starts_with("remote-workspaces.json.corrupt-"))
        );

        let oversized = (MAX_STORE_BYTES * 2 + 1) as u64;
        fs::write(&file, "{").unwrap();
        let handle = fs::OpenOptions::new().write(true).open(&file).unwrap();
        handle.set_len(oversized).unwrap();
        drop(handle);
        for (method, body) in [
            (Method::GET, json!({})),
            (
                Method::POST,
                json!({"name": "Oversized", "remote": {"kind": "ssh", "host": "example.com", "cwd": "/srv/app"}}),
            ),
        ] {
            let response = call(&state, method, "/api/remote-workspaces", &[], body).unwrap_err();
            assert_eq!(response.status.as_u16(), 413);
            assert_eq!(response.body.code.as_deref(), Some("STORE_TOO_LARGE"));
            assert_eq!(fs::metadata(&file).unwrap().len(), oversized);
        }
    }

    #[test]
    fn validates_ids_and_rejects_unsupported_methods_and_paths() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let invalid = call(
            &state,
            Method::DELETE,
            "/api/remote-workspaces",
            &[("id", "bad id")],
            json!({}),
        )
        .unwrap_err();
        assert_eq!(invalid.status.as_u16(), 400);
        assert_eq!(invalid.body.code.as_deref(), Some("INVALID_WORKSPACE_ID"));
        let method = call(
            &state,
            Method::PUT,
            "/api/remote-workspaces",
            &[],
            json!({}),
        )
        .unwrap_err();
        assert_eq!(method.status.as_u16(), 405);
        let nested = call(
            &state,
            Method::GET,
            "/api/remote-workspaces/a/b",
            &[],
            json!({}),
        )
        .unwrap_err();
        assert_eq!(nested.status.as_u16(), 404);
        assert_eq!(nested.body.error, "远程工作区接口不存在");
        assert!(
            handle(
                &state,
                &Method::GET,
                "/api/other",
                &Query::new(),
                &json!({})
            )
            .is_none()
        );
    }

    #[test]
    fn enforces_limit_and_normalizes_stored_entries() {
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(&temp);
        let file = state.config.home.join("remote-workspaces.json");
        let mut workspaces = Vec::new();
        for index in 0..MAX_REMOTE_WORKSPACES {
            workspaces.push(json!({
                "id": format!("rw_{index}"),
                "name": format!("Host {index}"),
                "remote": {"kind": "docker", "container": format!("box{index}")},
            }));
        }
        fs::write(
            &file,
            serde_json::to_vec_pretty(&json!({
                "version": 1,
                "revision": 7.9,
                "workspaces": workspaces,
            }))
            .unwrap(),
        )
        .unwrap();
        let listed = call(
            &state,
            Method::GET,
            "/api/remote-workspaces",
            &[],
            json!({}),
        )
        .unwrap();
        assert_eq!(listed["revision"], 7);
        assert_eq!(
            listed["workspaces"].as_array().unwrap().len(),
            MAX_REMOTE_WORKSPACES
        );
        let full = call(
            &state,
            Method::POST,
            "/api/remote-workspaces",
            &[],
            json!({"name": "Overflow", "remote": {"kind": "ssh", "host": "overflow.example"}}),
        )
        .unwrap_err();
        assert_eq!(full.status.as_u16(), 413);
        assert_eq!(full.body.code.as_deref(), Some("WORKSPACE_LIMIT"));
    }
}
