//! Per-project USD budgets, local session usage checks and REST routes.
use crate::{
    ApiError, ApiResult, AppState,
    session_usage::{
        SessionUsageEnv, collect_project_usage_with_cache, is_absolute_like_js, js_number,
        resolve_path,
    },
};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const PROJECT_BUDGETS_VERSION: u32 = 2;
const MAX_BUDGET_USD: f64 = 1_000_000.0;
const STORE_CORRUPT_MESSAGE: &str = "工程预算文件结构不合法";

#[derive(Clone, Debug)]
struct StoredBudget {
    project_path: String,
    day_limit: Option<f64>,
    month_limit: Option<f64>,
    updated_at: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn empty_data() -> Value {
    json!({
        "version": PROJECT_BUDGETS_VERSION,
        "revision": 0,
        "projects": {},
    })
}

fn budget_file(home: &Path) -> Option<PathBuf> {
    if home.as_os_str().is_empty() {
        None
    } else {
        Some(home.join("project-budgets.json"))
    }
}

fn require_project_path_value(value: Option<&Value>) -> ApiResult<String> {
    let raw = value.and_then(Value::as_str).unwrap_or("").trim();
    if raw.is_empty()
        || raw.encode_utf16().count() > 4096
        || !is_absolute_like_js(raw)
        || raw
            .chars()
            .any(|ch| (ch as u32) <= 0x1f || ch as u32 == 0x7f)
    {
        return Err(ApiError::new(
            400,
            "INVALID_PROJECT_PATH",
            "projectPath 必须是绝对路径",
        ));
    }
    let resolved = resolve_path(Path::new(raw));
    Ok(resolved.to_string_lossy().to_string())
}

fn budget_key(project_path: &str) -> String {
    let resolved = resolve_path(Path::new(project_path));
    let mut text = resolved.to_string_lossy().to_string();
    if cfg!(windows) {
        text = text.replace('/', "\\").to_lowercase();
    }
    let trimmed = text.trim_end_matches(['/', '\\']).to_string();
    if trimmed.is_empty() { text } else { trimmed }
}

fn normalize_limit(value: Option<&Value>, label: &str) -> ApiResult<Option<f64>> {
    let invalid = || {
        ApiError::new(
            400,
            "INVALID_BUDGET",
            format!("{label}必须是 0–{MAX_BUDGET_USD} 的正数，留空或 0 关闭"),
        )
    };
    let Some(value) = value else {
        return Ok(None);
    };
    // JS treats only undefined/null/''/0/'0' as disabled; other values go
    // through Number() and must then be positive. Bool(false) and '0.0' are errors.
    match value {
        Value::Null => return Ok(None),
        Value::Number(number) if number.as_f64() == Some(0.0) => return Ok(None),
        Value::String(text) if text.is_empty() || text == "0" => return Ok(None),
        _ => {}
    }
    let number = match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => text.trim().parse::<f64>().map_err(|_| invalid())?,
        Value::Bool(value) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        _ => return Err(invalid()),
    };
    if !number.is_finite() || number <= 0.0 || number > MAX_BUDGET_USD {
        return Err(invalid());
    }
    Ok(Some((number * 1_000_000.0).round() / 1_000_000.0))
}

fn normalize_stored_budget(raw: &Value) -> Option<StoredBudget> {
    let object = raw.as_object()?;
    let project_path = require_project_path_value(object.get("projectPath")).ok()?;
    let day_limit = normalize_limit(object.get("dayLimitUsd"), "dayLimitUsd").ok()?;
    let month_limit = normalize_limit(object.get("monthLimitUsd"), "monthLimitUsd").ok()?;
    if day_limit.is_none() && month_limit.is_none() {
        return None;
    }
    let updated_at = object
        .get("updatedAt")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.trunc() as i64)
        .unwrap_or(0);
    Some(StoredBudget {
        project_path,
        day_limit,
        month_limit,
        updated_at,
    })
}

fn validate_data(value: Value) -> agentsplit_persistence::Result<Value> {
    if !value.is_object() {
        return Err(StoreError::new("STORE_CORRUPT", 500, STORE_CORRUPT_MESSAGE));
    }
    if let Some(projects) = value.get("projects")
        && !projects.is_object()
    {
        return Err(StoreError::new("STORE_CORRUPT", 500, STORE_CORRUPT_MESSAGE));
    }
    let revision = value
        .get("revision")
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number >= 0.0)
        .map(|number| number.floor() as u64)
        .unwrap_or(0);
    let mut projects = Map::new();
    if let Some(entries) = value.get("projects").and_then(Value::as_object) {
        for (key, raw) in entries {
            let Some(budget) = normalize_stored_budget(raw) else {
                continue;
            };
            if budget_key(&budget.project_path) != *key {
                continue;
            }
            let mut object = Map::new();
            object.insert("projectPath".into(), Value::String(budget.project_path));
            object.insert(
                "dayLimitUsd".into(),
                budget.day_limit.map(js_number).unwrap_or(Value::Null),
            );
            object.insert(
                "monthLimitUsd".into(),
                budget.month_limit.map(js_number).unwrap_or(Value::Null),
            );
            object.insert("updatedAt".into(), js_number(budget.updated_at as f64));
            projects.insert(key.clone(), Value::Object(object));
        }
    }
    Ok(json!({
        "version": PROJECT_BUDGETS_VERSION,
        "revision": js_number(revision as f64),
        "projects": projects,
    }))
}

fn budget_store(file: PathBuf) -> Result<JsonStore, StoreError> {
    let mut spec = StoreSpec::new(file, empty_data());
    spec.version = Some(PROJECT_BUDGETS_VERSION);
    spec.quarantine = false;
    spec.migrations.insert(
        1,
        Arc::new(|value: Value| {
            let mut object = Map::new();
            if let Some(revision) = value.get("revision") {
                object.insert("revision".into(), revision.clone());
            }
            if let Some(projects) = value.get("projects") {
                object.insert("projects".into(), projects.clone());
            }
            Ok(Value::Object(object))
        }),
    );
    spec.validate = Some(Arc::new(validate_data));
    JsonStore::new(spec)
}

fn read_error(error: StoreError) -> ApiError {
    if error.code == "STORE_VERSION_AHEAD" {
        return ApiError::new(
            409,
            error.code,
            format!("工程预算文件来自较新版本，当前版本拒绝覆盖：{error}"),
        );
    }
    ApiError::new(
        503,
        "BUDGET_UNREADABLE",
        format!("无法读取工程预算：{error}"),
    )
}

fn store_error(error: StoreError) -> ApiError {
    ApiError::new(error.status, error.code, error.to_string())
}

fn quarantine(file: &Path) {
    let target = PathBuf::from(format!("{}.corrupt-{}", file.to_string_lossy(), now_ms()));
    let _ = std::fs::rename(file, target);
}

fn read_data(file: &Path) -> ApiResult<Value> {
    let store = budget_store(file.to_path_buf()).map_err(read_error)?;
    match store.read() {
        Ok(data) => Ok(data),
        Err(error) if error.code == "STORE_CORRUPT" => {
            quarantine(file);
            Ok(empty_data())
        }
        Err(error) => Err(read_error(error)),
    }
}

fn public_budget(budget: Option<&StoredBudget>) -> Value {
    let Some(budget) = budget else {
        return json!({
            "dayLimitUsd": null,
            "monthLimitUsd": null,
            "updatedAt": null,
        });
    };
    json!({
        "dayLimitUsd": budget.day_limit.map(js_number).unwrap_or(Value::Null),
        "monthLimitUsd": budget.month_limit.map(js_number).unwrap_or(Value::Null),
        "updatedAt": if budget.updated_at == 0 { Value::Null } else { js_number(budget.updated_at as f64) },
    })
}

fn budget_period_spent(usage: Option<&Value>, month: bool, today: &str) -> f64 {
    let Some(rows) = usage
        .and_then(|usage| usage.get("rows"))
        .and_then(Value::as_array)
    else {
        return 0.0;
    };
    let month_prefix: String = today.chars().take(7).collect();
    let mut spent = 0.0;
    for row in rows {
        let Some(day) = row.get("day").and_then(Value::as_str) else {
            continue;
        };
        if day.is_empty() || day > today {
            continue;
        }
        if month {
            if !day.starts_with(&month_prefix) {
                continue;
            }
        } else if day != today {
            continue;
        }
        spent += row
            .get("reportedUsd")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            + row
                .get("estimatedUsd")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
    }
    (spent * 1_000_000.0).round() / 1_000_000.0
}

fn period_status(label: &str, limit: f64, spent: f64) -> (Value, bool, i64) {
    let ratio = if limit != 0.0 { spent / limit } else { 0.0 };
    let level = if ratio >= 1.0 {
        100
    } else if ratio >= 0.8 {
        80
    } else {
        0
    };
    let exceeded = ratio >= 1.0;
    (
        json!({
            "label": label,
            "limit": js_number(limit),
            "spent": js_number(spent),
            "ratio": js_number(ratio),
            "level": level,
            "exceeded": exceeded,
        }),
        exceeded,
        level,
    )
}

fn evaluate_budget_status(budget: Option<&StoredBudget>, usage: Option<&Value>) -> Value {
    let today = usage
        .and_then(|usage| usage.get("today"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut periods = Vec::new();
    let mut exceeded = false;
    let mut level = 0i64;
    if let Some(budget) = budget {
        if let Some(limit) = budget.day_limit {
            let (period, is_exceeded, period_level) =
                period_status("今日", limit, budget_period_spent(usage, false, today));
            periods.push(period);
            exceeded |= is_exceeded;
            level = level.max(period_level);
        }
        if let Some(limit) = budget.month_limit {
            let (period, is_exceeded, period_level) =
                period_status("本月", limit, budget_period_spent(usage, true, today));
            periods.push(period);
            exceeded |= is_exceeded;
            level = level.max(period_level);
        }
    }
    let coverage_incomplete = usage.is_some_and(|usage| {
        usage.get("limited") == Some(&json!(true))
            || usage
                .get("truncated")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                > 0.0
            || usage
                .get("unreadable")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                > 0.0
            || usage.get("incomplete") == Some(&json!(true))
    });
    let indeterminate = coverage_incomplete && !periods.is_empty() && !exceeded;
    let enabled = !periods.is_empty();
    let usage_summary = usage.map(|usage| {
        let count = |key: &str| -> Value {
            usage
                .get(key)
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
                .map(js_number)
                .unwrap_or(json!(0))
        };
        json!({
            "today": today,
            "scanned": count("scanned"),
            "truncated": count("truncated"),
            "unreadable": count("unreadable"),
            "limited": usage.get("limited") == Some(&json!(true)),
            "coverage": usage.get("coverage").cloned().unwrap_or(Value::Null),
        })
    });
    json!({
        "enabled": enabled,
        "exceeded": exceeded,
        "coverageIncomplete": coverage_incomplete,
        "indeterminate": indeterminate,
        "warning": level >= 80,
        "level": level,
        "today": today,
        "periods": periods,
        "usage": usage_summary.unwrap_or(Value::Null),
    })
}

fn status_for_budget(project: &str, budget: Option<&StoredBudget>, usage: Option<&Value>) -> Value {
    let evaluated = evaluate_budget_status(budget, usage);
    let mut object = Map::new();
    object.insert("projectPath".into(), Value::String(project.to_string()));
    object.insert("budget".into(), public_budget(budget));
    if let Value::Object(evaluated) = evaluated {
        for (key, value) in evaluated {
            object.insert(key, value);
        }
    }
    Value::Object(object)
}

fn stored_budget(data: &Value, target: &str) -> Option<StoredBudget> {
    data.get("projects")
        .and_then(Value::as_object)
        .and_then(|projects| projects.get(&budget_key(target)))
        .and_then(normalize_stored_budget)
}

fn stored_budgets(data: &Value) -> HashMap<String, StoredBudget> {
    let mut budgets = HashMap::new();
    if let Some(projects) = data.get("projects").and_then(Value::as_object) {
        for (key, raw) in projects {
            if let Some(budget) = normalize_stored_budget(raw) {
                budgets.insert(key.clone(), budget);
            }
        }
    }
    budgets
}

fn get_project_budget_sync(file: Option<&Path>, raw_project: Option<&Value>) -> ApiResult<Value> {
    let target = require_project_path_value(raw_project)?;
    let Some(file) = file else {
        return Ok(json!({
            "revision": 0,
            "projectPath": target,
            "budget": public_budget(None),
        }));
    };
    let data = read_data(file)?;
    let budget = stored_budget(&data, &target);
    Ok(json!({
        "revision": data.get("revision").cloned().unwrap_or(json!(0)),
        "projectPath": target,
        "budget": public_budget(budget.as_ref()),
    }))
}

fn save_project_budget_sync(
    file: Option<&Path>,
    raw_project: Option<&Value>,
    day_limit: Option<&Value>,
    month_limit: Option<&Value>,
) -> ApiResult<Value> {
    let Some(file) = file else {
        return Err(ApiError::new(
            503,
            "BUDGET_UNAVAILABLE",
            "未配置数据目录，无法保存工程预算",
        ));
    };
    let target = require_project_path_value(raw_project)?;
    let day = normalize_limit(day_limit, "dayLimitUsd")?;
    let month = normalize_limit(month_limit, "monthLimitUsd")?;
    let store = budget_store(file.to_path_buf()).map_err(store_error)?;
    let key = budget_key(&target);
    let now = now_ms();
    let target_for_update = target.clone();
    let key_for_update = key.clone();
    let data = store
        .update(move |current| {
            let mut object = current.as_object().cloned().unwrap_or_default();
            let mut projects = object
                .get("projects")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let mut revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
            if day.is_none() && month.is_none() {
                if projects.remove(&key_for_update).is_some() {
                    revision += 1;
                }
            } else {
                let mut budget = Map::new();
                budget.insert(
                    "projectPath".into(),
                    Value::String(target_for_update.clone()),
                );
                budget.insert(
                    "dayLimitUsd".into(),
                    day.map(js_number).unwrap_or(Value::Null),
                );
                budget.insert(
                    "monthLimitUsd".into(),
                    month.map(js_number).unwrap_or(Value::Null),
                );
                budget.insert("updatedAt".into(), js_number(now as f64));
                projects.insert(key_for_update.clone(), Value::Object(budget));
                revision += 1;
            }
            object.insert("revision".into(), js_number(revision as f64));
            object.insert("projects".into(), Value::Object(projects));
            Ok(Value::Object(object))
        })
        .map_err(store_error)?;
    let budget = stored_budget(&data, &target);
    Ok(json!({
        "revision": data.get("revision").cloned().unwrap_or(json!(0)),
        "projectPath": target,
        "budget": public_budget(budget.as_ref()),
    }))
}

fn clear_project_budget_sync(file: Option<&Path>, raw_project: Option<&Value>) -> ApiResult<Value> {
    let target = require_project_path_value(raw_project)?;
    let Some(file) = file else {
        return Ok(json!({
            "revision": 0,
            "projectPath": target,
            "cleared": false,
        }));
    };
    let store = budget_store(file.to_path_buf()).map_err(store_error)?;
    let key = budget_key(&target);
    let mut cleared = false;
    let data = store
        .update(|current| {
            let mut object = current.as_object().cloned().unwrap_or_default();
            let mut revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
            if let Some(projects) = object.get_mut("projects").and_then(Value::as_object_mut)
                && projects.remove(&key).is_some()
            {
                cleared = true;
                revision += 1;
            }
            object.insert("revision".into(), js_number(revision as f64));
            Ok(Value::Object(object))
        })
        .map_err(store_error)?;
    Ok(json!({
        "revision": data.get("revision").cloned().unwrap_or(json!(0)),
        "projectPath": target,
        "cleared": cleared,
    }))
}

fn check_project_budget_sync(
    file: Option<&Path>,
    env: &SessionUsageEnv,
    raw_project: Option<&Value>,
) -> ApiResult<Value> {
    let target = require_project_path_value(raw_project)?;
    let Some(file) = file else {
        return Ok(status_for_budget(&target, None, None));
    };
    let data = read_data(file)?;
    let budget = stored_budget(&data, &target);
    let Some(budget) = budget else {
        return Ok(status_for_budget(&target, None, None));
    };
    let usage = collect_project_usage_with_cache(&target, env, file.parent());
    Ok(status_for_budget(&target, Some(&budget), Some(&usage)))
}

fn table_aggregate(statuses: Vec<Value>) -> Value {
    let exceeded = statuses
        .iter()
        .any(|status| status.get("exceeded") == Some(&json!(true)));
    let indeterminate = statuses
        .iter()
        .any(|status| status.get("indeterminate") == Some(&json!(true)));
    let warning = statuses
        .iter()
        .any(|status| status.get("warning") == Some(&json!(true)));
    json!({
        "projects": statuses,
        "exceeded": exceeded,
        "indeterminate": indeterminate,
        "warning": warning,
    })
}

pub(crate) async fn check_projects(state: &AppState, projects: &[String]) -> ApiResult<Value> {
    let file = budget_file(&state.config.home);
    let data = if let Some(file) = file {
        tokio::task::spawn_blocking(move || read_data(&file))
            .await
            .map_err(ApiError::from)??
    } else {
        empty_data()
    };
    let budgets = stored_budgets(&data);
    let mut statuses = Vec::with_capacity(projects.len());
    for project in projects {
        let target = require_project_path_value(Some(&Value::String(project.clone())))?;
        let budget = budgets.get(&budget_key(&target)).cloned();
        let usage = if let Some(_budget) = &budget {
            let target = target.clone();
            let env = state.session_usage.clone();
            let cache_dir = state.config.home.clone();
            Some(
                tokio::task::spawn_blocking(move || {
                    collect_project_usage_with_cache(&target, &env, Some(&cache_dir))
                })
                .await
                .map_err(ApiError::from)?,
            )
        } else {
            None
        };
        statuses.push(status_for_budget(&target, budget.as_ref(), usage.as_ref()));
    }
    Ok(table_aggregate(statuses))
}

async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> ApiResult<Value> {
    let file = budget_file(&state.config.home);
    if path == "/api/project-budgets/check" {
        if *method != Method::GET {
            return Err(ApiError::new(
                405,
                "METHOD_NOT_ALLOWED",
                "预算检查仅支持 GET",
            ));
        }
        let project = query
            .get("path")
            .filter(|value| !value.is_empty())
            .or_else(|| query.get("projectPath"))
            .cloned()
            .unwrap_or_default();
        let env = state.session_usage.clone();
        return tokio::task::spawn_blocking(move || {
            check_project_budget_sync(file.as_deref(), &env, Some(&Value::String(project)))
        })
        .await
        .map_err(ApiError::from)?;
    }
    match method.as_str() {
        "GET" => {
            let project = query
                .get("path")
                .filter(|value| !value.is_empty())
                .or_else(|| query.get("projectPath"))
                .cloned()
                .unwrap_or_default();
            tokio::task::spawn_blocking(move || {
                get_project_budget_sync(file.as_deref(), Some(&Value::String(project)))
            })
            .await
            .map_err(ApiError::from)?
        }
        "PUT" | "POST" | "PATCH" => {
            let project = body
                .get("projectPath")
                .filter(|value| !value.is_null())
                .or_else(|| body.get("path"))
                .cloned();
            let day = body.get("dayLimitUsd").cloned();
            let month = body.get("monthLimitUsd").cloned();
            tokio::task::spawn_blocking(move || {
                save_project_budget_sync(
                    file.as_deref(),
                    project.as_ref(),
                    day.as_ref(),
                    month.as_ref(),
                )
            })
            .await
            .map_err(ApiError::from)?
        }
        "DELETE" => {
            let project = query
                .get("path")
                .filter(|value| !value.is_empty())
                .or_else(|| query.get("projectPath"))
                .cloned()
                .unwrap_or_default();
            tokio::task::spawn_blocking(move || {
                clear_project_budget_sync(file.as_deref(), Some(&Value::String(project)))
            })
            .await
            .map_err(ApiError::from)?
        }
        _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
    }
}

pub(crate) async fn route(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> Option<ApiResult<Value>> {
    if path != "/api/project-budgets" && path != "/api/project-budgets/check" {
        return None;
    }
    Some(handle(state, method, path, query, body).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn budget(day: Option<f64>, month: Option<f64>) -> StoredBudget {
        StoredBudget {
            project_path: "C:/repo".into(),
            day_limit: day,
            month_limit: month,
            updated_at: 1,
        }
    }

    #[test]
    fn evaluates_warning_and_exceeded_thresholds() {
        let usage = json!({
            "today": "2026-02-03",
            "rows": [
                {"day": "2026-02-03", "reportedUsd": 3.0, "estimatedUsd": 1.0},
                {"day": "2026-02-02", "reportedUsd": 4.0, "estimatedUsd": 0.0},
                {"day": "2026-01-20", "reportedUsd": 10.0, "estimatedUsd": 0.0},
            ],
        });
        let warning = evaluate_budget_status(Some(&budget(Some(5.0), Some(100.0))), Some(&usage));
        assert_eq!(warning["enabled"], true);
        assert_eq!(warning["exceeded"], false);
        assert_eq!(warning["warning"], true);
        assert_eq!(warning["level"], 80);
        assert_eq!(warning["periods"][0]["spent"], 4.0);
        assert_eq!(warning["periods"][1]["spent"], 8.0);

        let over = evaluate_budget_status(Some(&budget(Some(4.0), Some(8.0))), Some(&usage));
        assert_eq!(over["exceeded"], true);
        assert_eq!(over["level"], 100);
        assert_eq!(
            evaluate_budget_status(Some(&budget(None, None)), Some(&usage))["enabled"],
            false
        );
    }

    #[test]
    fn incomplete_coverage_marks_below_limit_indeterminate() {
        let status = evaluate_budget_status(
            Some(&budget(Some(5.0), None)),
            Some(&json!({
                "today": "2026-12-27",
                "rows": [{"day": "2026-12-27", "reportedUsd": 1.0, "estimatedUsd": 0.0}],
                "limited": true,
            })),
        );
        assert_eq!(status["exceeded"], false);
        assert_eq!(status["coverageIncomplete"], true);
        assert_eq!(status["indeterminate"], true);
        let complete = evaluate_budget_status(
            Some(&budget(Some(5.0), None)),
            Some(&json!({
                "today": "2026-12-27",
                "rows": [{"day": "2026-12-27", "reportedUsd": 1.0, "estimatedUsd": 0.0}],
            })),
        );
        assert_eq!(complete["indeterminate"], false);
    }

    #[test]
    fn normalizes_limits_and_migrates_store_data() {
        assert_eq!(normalize_limit(None, "x").unwrap(), None);
        assert_eq!(normalize_limit(Some(&json!("0")), "x").unwrap(), None);
        assert_eq!(
            normalize_limit(Some(&json!("1.23456789")), "x").unwrap(),
            Some(1.234568)
        );
        assert!(normalize_limit(Some(&json!(-1)), "x").is_err());
        assert!(normalize_limit(Some(&json!(1_000_001)), "x").is_err());
        let key = budget_key("C:/repo");
        let mut projects = Map::new();
        projects.insert(
            key,
            json!({
                "projectPath": "C:/repo",
                "dayLimitUsd": 5,
                "monthLimitUsd": null,
                "updatedAt": 10,
            }),
        );
        projects.insert(
            "bad".into(),
            json!({"projectPath": "relative", "dayLimitUsd": 5}),
        );
        let migrated = validate_data(json!({
            "revision": 4,
            "projects": projects,
        }))
        .unwrap();
        assert_eq!(migrated["revision"], 4);
        assert_eq!(migrated["projects"].as_object().unwrap().len(), 1);
    }

    #[test]
    fn budget_store_quarantines_corrupt_json() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("project-budgets.json");
        std::fs::write(&file, b"not json").unwrap();
        let data = read_data(&file).unwrap();
        assert_eq!(data["revision"], 0);
        assert!(!file.exists());
        let quarantined = std::fs::read_dir(temp.path())
            .unwrap()
            .flatten()
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("project-budgets.json.corrupt-")
            });
        assert!(quarantined);
    }
}
