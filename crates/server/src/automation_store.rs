//! Automation persistence, rule validation, cron parsing and delivery tracking.
//!
//! Legacy reference: `src/automation-store.js`.
use crate::session_usage::{is_absolute_like_js, resolve_path};
use crate::{ApiError, ApiResult};
use agentsplit_persistence::{JsonStore, StoreSpec};
use chrono::{DateTime, Datelike, Days, Months, SecondsFormat, TimeZone, Timelike, Utc};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};

pub(crate) const AUTOMATION_STORE_VERSION: u32 = 1;
pub(crate) const AUTOMATION_DEFAULT_RULE_LIMIT: usize = 200;
pub(crate) const AUTOMATION_DEFAULT_RUN_LIMIT: usize = 500;
pub(crate) const AUTOMATION_DEFAULT_DELIVERY_LIMIT: usize = 2000;
pub(crate) const AUTOMATION_MAX_ACTIONS: usize = 10;
pub(crate) const AUTOMATION_CRON_MAX_DAYS: u32 = 1465;
pub(crate) const EVENT_TYPES: [&str; 7] = [
    "task.completed",
    "pr.updated",
    "project.file.changed",
    "verify.failed",
    "remote.job.failed",
    "remote.node.unhealthy",
    "ci.failed",
];
pub(crate) const ACTION_TYPES: [&str; 5] = [
    "create_task",
    "dispatch_task",
    "run_script",
    "notify",
    "remote_worker",
];
pub(crate) const CRON_TIMEZONE: &str = "utc";
const PRIORITIES: [&str; 4] = ["low", "normal", "high", "urgent"];
const DELIVERY_STATUSES: [&str; 5] = ["running", "done", "failed", "skipped", "interrupted"];
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn error_with_details(
    status: u16,
    code: &str,
    message: impl Into<String>,
    details: Option<Value>,
) -> ApiError {
    let mut error = ApiError::new(status, code, message);
    error.body.details = details;
    error
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::new(400, "AUTOMATION_INVALID_RULE", message)
}

fn invalid_fields(message: impl Into<String>, code: &str, field: &str) -> ApiError {
    error_with_details(400, code, message, Some(json!({"field": field})))
}

pub(crate) fn automation_error(status: u16, message: impl Into<String>, code: &str) -> ApiError {
    ApiError::new(status, code, message)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn clip_utf16(text: &str, limit: usize) -> String {
    if utf16_len(text) <= limit {
        return text.to_string();
    }
    let mut used = 0usize;
    let mut output = String::new();
    for ch in text.chars() {
        let units = ch.len_utf16();
        if used + units > limit {
            break;
        }
        used += units;
        output.push(ch);
    }
    output
}

fn has_control(text: &str) -> bool {
    text.chars()
        .any(|ch| matches!(ch as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f))
}

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn js_number_text(number: &serde_json::Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    if let Some(value) = number.as_f64()
        && value.is_finite()
        && value.fract() == 0.0
        && value.abs() <= MAX_SAFE_INTEGER
    {
        return (value as i64).to_string();
    }
    number.to_string()
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => js_number_text(number),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn js_string_or_empty(value: Option<&Value>) -> String {
    if !js_truthy(value) {
        String::new()
    } else {
        js_string(value)
    }
}

pub(crate) fn js_number_value(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => {
            if items.is_empty() {
                0.0
            } else if items.len() == 1 {
                js_number_value(items.first())
            } else {
                f64::NAN
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn js_number_json(value: f64) -> Value {
    if value.is_finite() {
        crate::session_usage::js_number(value)
    } else {
        Value::Null
    }
}

pub(crate) fn to_iso(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    match value {
        Value::Null => String::new(),
        Value::String(text) if text.is_empty() => String::new(),
        Value::String(text) => match DateTime::parse_from_rfc3339(text) {
            Ok(parsed) => format_iso(parsed.with_timezone(&Utc)),
            Err(_) => String::new(),
        },
        Value::Number(number) => {
            let Some(ms) = number.as_f64().filter(|value| value.is_finite()) else {
                return String::new();
            };
            Utc.timestamp_millis_opt(ms.trunc() as i64)
                .single()
                .map(format_iso)
                .unwrap_or_default()
        }
        _ => String::new(),
    }
}

fn format_iso(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_time_ms(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    match value {
        Value::String(text) => DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|value| value.timestamp_millis() as f64),
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn required_text(
    value: Option<&Value>,
    limit: usize,
    label: &str,
    code: &str,
) -> ApiResult<String> {
    let Some(Value::String(raw)) = value else {
        return Err(invalid_fields(format!("{label} 必须是字符串"), code, label));
    };
    let text = raw.trim().to_string();
    if text.is_empty() {
        return Err(invalid_fields(format!("{label} 不能为空"), code, label));
    }
    if utf16_len(&text) > limit {
        let mut error = invalid_fields(format!("{label} 不能超过 {limit} 个字符"), code, label);
        if let Some(details) = error.body.details.as_mut().and_then(Value::as_object_mut) {
            details.insert("limit".into(), json!(limit));
        }
        return Err(error);
    }
    if has_control(&text) {
        return Err(invalid_fields(
            format!("{label} 包含非法控制字符"),
            code,
            label,
        ));
    }
    Ok(text)
}

fn optional_text(
    value: Option<&Value>,
    limit: usize,
    label: &str,
    code: &str,
) -> ApiResult<String> {
    if matches!(value, None | Some(Value::Null))
        || matches!(value, Some(Value::String(text)) if text.is_empty())
    {
        return Ok(String::new());
    }
    required_text(value, limit, label, code)
}

fn single_line(value: Option<&Value>, limit: usize, label: &str, code: &str) -> ApiResult<String> {
    let text = required_text(value, limit, label, code)?;
    if text.contains(['\r', '\n', '\t']) {
        return Err(invalid_fields(
            format!("{label} 必须是单行文本"),
            code,
            label,
        ));
    }
    Ok(text)
}

pub(crate) fn require_absolute_path(value: Option<&Value>, label: &str) -> ApiResult<String> {
    let text = required_text(value, 4096, label, "AUTOMATION_INVALID_RULE")?;
    if !is_absolute_like_js(&text) {
        return Err(invalid_fields(
            format!("{label} 必须是绝对路径"),
            "AUTOMATION_INVALID_RULE",
            label,
        ));
    }
    Ok(resolve_path(Path::new(&text)).to_string_lossy().to_string())
}

pub(crate) fn same_path(left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }
    let normalized = |value: &str| {
        let resolved = resolve_path(Path::new(value)).to_string_lossy().to_string();
        if cfg!(windows) {
            resolved.to_lowercase()
        } else {
            resolved
        }
    };
    normalized(left) == normalized(right)
}

fn normalize_relative_path(value: Option<&Value>, label: &str) -> ApiResult<String> {
    let raw = required_text(value, 1024, label, "AUTOMATION_INVALID_RULE")?.replace('\\', "/");
    if raw.starts_with('/')
        || (raw.len() >= 2 && raw.as_bytes()[0].is_ascii_alphabetic() && raw.as_bytes()[1] == b':')
    {
        return Err(invalid_fields(
            format!("{label} 必须是相对路径"),
            "AUTOMATION_INVALID_RULE",
            label,
        ));
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let normalized = parts.join("/");
    if normalized.is_empty()
        || normalized == "."
        || normalized == ".."
        || normalized.starts_with("../")
        || normalized.contains("/../")
    {
        return Err(invalid_fields(
            format!("{label} 不能越出工程目录"),
            "AUTOMATION_INVALID_RULE",
            label,
        ));
    }
    Ok(normalized
        .strip_prefix("./")
        .unwrap_or(&normalized)
        .to_string())
}

#[derive(Clone, Debug)]
pub(crate) struct CronParsed {
    pub expression: String,
    minute: HashSet<u32>,
    hour: HashSet<u32>,
    day_of_month: HashSet<u32>,
    month: HashSet<u32>,
    day_of_week: HashSet<u32>,
    dom_restricted: bool,
    dow_restricted: bool,
}

const CRON_FIELDS: [(u32, u32); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];

fn cron_error(message: impl Into<String>) -> ApiError {
    ApiError::new(400, "AUTOMATION_INVALID_CRON", message)
}

fn resolve_cron_token(token: &str, index: usize) -> ApiResult<u32> {
    let upper = token.trim().to_ascii_uppercase();
    if index == 3 {
        let months = [
            ("JAN", 1),
            ("FEB", 2),
            ("MAR", 3),
            ("APR", 4),
            ("MAY", 5),
            ("JUN", 6),
            ("JUL", 7),
            ("AUG", 8),
            ("SEP", 9),
            ("OCT", 10),
            ("NOV", 11),
            ("DEC", 12),
        ];
        if let Some((_, value)) = months.iter().find(|(name, _)| *name == upper) {
            return Ok(*value);
        }
    }
    if index == 4 {
        let days = [
            ("SUN", 0),
            ("MON", 1),
            ("TUE", 2),
            ("WED", 3),
            ("THU", 4),
            ("FRI", 5),
            ("SAT", 6),
        ];
        if let Some((_, value)) = days.iter().find(|(name, _)| *name == upper) {
            return Ok(*value);
        }
    }
    if upper.is_empty() || !upper.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(cron_error(format!("cron 字段包含非法值：{token}")));
    }
    upper
        .parse::<u32>()
        .map_err(|_| cron_error(format!("cron 字段包含非法值：{token}")))
}

fn parse_cron_field(raw: &str, index: usize) -> ApiResult<HashSet<u32>> {
    let field = CRON_FIELDS[index];
    let mut value = raw.trim().to_string();
    if value.is_empty() {
        return Err(cron_error(format!("cron 第 {} 个字段为空", index + 1)));
    }
    if value == "?" && (index == 2 || index == 4) {
        value = "*".to_string();
    }
    let mut values = HashSet::new();
    for part in value.split(',') {
        if part.is_empty() {
            return Err(cron_error(format!("cron 第 {} 个字段包含空项", index + 1)));
        }
        let slash: Vec<&str> = part.split('/').collect();
        if slash.len() > 2 {
            return Err(cron_error(format!("cron 步进格式无效：{part}")));
        }
        let step_raw = slash.get(1).copied();
        let mut step = 1u32;
        if let Some(step_raw) = step_raw {
            if step_raw.is_empty() || !step_raw.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(cron_error(format!("cron 步进必须是正整数：{part}")));
            }
            step = step_raw
                .parse::<u32>()
                .map_err(|_| cron_error(format!("cron 步进必须是正整数：{part}")))?;
            if step < 1 || step > field.1 - field.0 + 1 {
                return Err(cron_error(format!("cron 步进越界：{part}")));
            }
        }
        let base = slash[0];
        let (start, end) = if base == "*" {
            (field.0, field.1)
        } else if base.contains('-') {
            let pieces: Vec<&str> = base.split('-').collect();
            if pieces.len() != 2 || pieces[0].is_empty() || pieces[1].is_empty() {
                return Err(cron_error(format!("cron 范围格式无效：{part}")));
            }
            let start = resolve_cron_token(pieces[0], index)?;
            let end = resolve_cron_token(pieces[1], index)?;
            if start > end {
                return Err(cron_error(format!("cron 范围起点大于终点：{part}")));
            }
            (start, end)
        } else {
            let start = resolve_cron_token(base, index)?;
            let end = if step_raw.is_some() { field.1 } else { start };
            (start, end)
        };
        if start < field.0 || start > field.1 || end < field.0 || end > field.1 {
            return Err(cron_error(format!("cron 值越界：{part}")));
        }
        let mut current = start;
        while current <= end {
            values.insert(current);
            current = match current.checked_add(step) {
                Some(next) => next,
                None => break,
            };
        }
    }
    if index == 4 && values.remove(&7) {
        values.insert(0);
    }
    if values.is_empty() {
        return Err(cron_error(format!(
            "cron 第 {} 个字段没有有效值",
            index + 1
        )));
    }
    Ok(values)
}

pub(crate) fn parse_cron(expression: &str) -> ApiResult<CronParsed> {
    let required = required_text(
        Some(&Value::String(expression.to_string())),
        200,
        "cron",
        "AUTOMATION_INVALID_CRON",
    )?;
    let raw = required.split_whitespace().collect::<Vec<_>>().join(" ");
    let expanded = match raw.to_ascii_lowercase().as_str() {
        "@yearly" | "@annually" => "0 0 1 1 *".to_string(),
        "@monthly" => "0 0 1 * *".to_string(),
        "@weekly" => "0 0 * * 0".to_string(),
        "@daily" | "@midnight" => "0 0 * * *".to_string(),
        "@hourly" => "0 * * * *".to_string(),
        _ => raw.clone(),
    };
    let parts: Vec<&str> = expanded.split(' ').collect();
    if parts.len() != 5 {
        return Err(error_with_details(
            400,
            "AUTOMATION_INVALID_CRON",
            "cron 需要 5 个字段：分 时 日 月 周",
            Some(json!({"cron": raw})),
        ));
    }
    let minute = parse_cron_field(parts[0], 0)?;
    let hour = parse_cron_field(parts[1], 1)?;
    let day_of_month = parse_cron_field(parts[2], 2)?;
    let month = parse_cron_field(parts[3], 3)?;
    let day_of_week = parse_cron_field(parts[4], 4)?;
    Ok(CronParsed {
        expression: parts.join(" "),
        dom_restricted: day_of_month.len() != 31,
        dow_restricted: day_of_week.len() != 7,
        minute,
        hour,
        day_of_month,
        month,
        day_of_week,
    })
}

fn day_matches(parsed: &CronParsed, date: &DateTime<Utc>) -> bool {
    let dom = parsed.day_of_month.contains(&date.day());
    let dow = parsed
        .day_of_week
        .contains(&date.weekday().num_days_from_sunday());
    if parsed.dom_restricted && parsed.dow_restricted {
        dom || dow
    } else if parsed.dom_restricted {
        dom
    } else if parsed.dow_restricted {
        dow
    } else {
        true
    }
}

pub(crate) fn cron_matches(parsed: &CronParsed, date: DateTime<Utc>) -> bool {
    parsed.month.contains(&date.month())
        && day_matches(parsed, &date)
        && parsed.hour.contains(&date.hour())
        && parsed.minute.contains(&date.minute())
}

fn utc_at(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> Option<DateTime<Utc>> {
    let date = chrono::NaiveDate::from_ymd_opt(year, month, day)?;
    let naive = date.and_hms_opt(hour, minute, 0)?;
    Some(Utc.from_utc_datetime(&naive))
}

pub(crate) fn next_cron_occurrence(
    parsed: &CronParsed,
    after: DateTime<Utc>,
    max_days: u32,
) -> Option<DateTime<Utc>> {
    let start_ms = after.timestamp_millis();
    let floor_ms = start_ms - start_ms.rem_euclid(60_000) + 60_000;
    let mut cursor = Utc.timestamp_millis_opt(floor_ms).single()?;
    let end_ms = cursor.timestamp_millis() + max_days.max(1) as i64 * 86_400_000;
    while cursor.timestamp_millis() <= end_ms {
        if !parsed.month.contains(&cursor.month()) {
            let first = chrono::NaiveDate::from_ymd_opt(cursor.year(), cursor.month(), 1)?
                .and_hms_opt(0, 0, 0)?;
            let next = first.checked_add_months(Months::new(1))?;
            cursor = Utc.from_utc_datetime(&next);
            continue;
        }
        if !day_matches(parsed, &cursor) {
            let date =
                chrono::NaiveDate::from_ymd_opt(cursor.year(), cursor.month(), cursor.day())?
                    .and_hms_opt(0, 0, 0)?
                    .checked_add_days(Days::new(1))?;
            cursor = Utc.from_utc_datetime(&date);
            continue;
        }
        if !parsed.hour.contains(&cursor.hour()) {
            let base =
                chrono::NaiveDate::from_ymd_opt(cursor.year(), cursor.month(), cursor.day())?
                    .and_hms_opt(0, 0, 0)?;
            let next =
                base.checked_add_signed(chrono::Duration::hours(cursor.hour() as i64 + 1))?;
            cursor = Utc.from_utc_datetime(&next);
            continue;
        }
        if !parsed.minute.contains(&cursor.minute()) {
            cursor += chrono::Duration::minutes(1);
            continue;
        }
        return Some(cursor);
    }
    None
}

pub(crate) fn validate_cron_expression(
    expression: &str,
    now: DateTime<Utc>,
    max_days: u32,
) -> ApiResult<CronParsed> {
    let parsed = parse_cron(expression)?;
    if next_cron_occurrence(&parsed, now, max_days).is_none() {
        return Err(error_with_details(
            400,
            "AUTOMATION_INVALID_CRON",
            format!(
                "cron 在未来 {max_days} 天内没有触发时间：{}",
                parsed.expression
            ),
            Some(json!({"cron": parsed.expression})),
        ));
    }
    Ok(parsed)
}

fn single_line_default(value: Option<&Value>, limit: usize, label: &str) -> ApiResult<String> {
    single_line(value, limit, label, "AUTOMATION_INVALID_RULE")
}

fn optional_text_default(value: Option<&Value>, limit: usize, label: &str) -> ApiResult<String> {
    optional_text(value, limit, label, "AUTOMATION_INVALID_RULE")
}

fn normalize_filters(raw: Option<&Value>) -> ApiResult<Option<Value>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if matches!(raw, Value::Null) {
        return Ok(None);
    }
    let Some(object) = raw.as_object() else {
        return Err(error_with_details(
            400,
            "AUTOMATION_INVALID_EVENT",
            "trigger.filters 必须是对象",
            None,
        ));
    };
    let mut filters = Map::new();
    if let Some(value) = object.get("projectPath")
        && value != &Value::String(String::new())
    {
        filters.insert(
            "projectPath".into(),
            json!(require_absolute_path(
                Some(value),
                "trigger.filters.projectPath"
            )?),
        );
    }
    if let Some(value) = object.get("pathPrefix")
        && value != &Value::String(String::new())
    {
        let prefix = normalize_relative_path(Some(value), "trigger.filters.pathPrefix")?;
        filters.insert(
            "pathPrefix".into(),
            json!(prefix.trim_end_matches('/').to_string()),
        );
    }
    if let Some(value) = object.get("taskId")
        && value != &Value::String(String::new())
    {
        filters.insert(
            "taskId".into(),
            json!(single_line_default(
                Some(value),
                100,
                "trigger.filters.taskId"
            )?),
        );
    }
    if let Some(value) = object.get("prNumber").filter(|value| !value.is_null()) {
        let number = js_number_value(Some(value));
        if !number.is_finite() || number.fract() != 0.0 || number <= 0.0 {
            return Err(error_with_details(
                400,
                "AUTOMATION_INVALID_EVENT",
                "trigger.filters.prNumber 必须是正整数",
                None,
            ));
        }
        filters.insert("prNumber".into(), json!(number as i64));
    }
    if let Some(value) = object.get("workspaceId")
        && value != &Value::String(String::new())
    {
        filters.insert(
            "workspaceId".into(),
            json!(single_line_default(
                Some(value),
                200,
                "trigger.filters.workspaceId"
            )?),
        );
    }
    if let Some(value) = object.get("role")
        && value != &Value::String(String::new())
    {
        filters.insert(
            "role".into(),
            json!(single_line_default(
                Some(value),
                40,
                "trigger.filters.role"
            )?),
        );
    }
    if let Some(value) = object.get("jobId")
        && value != &Value::String(String::new())
    {
        filters.insert(
            "jobId".into(),
            json!(single_line_default(
                Some(value),
                80,
                "trigger.filters.jobId"
            )?),
        );
    }
    if filters.is_empty() {
        Ok(None)
    } else {
        Ok(Some(Value::Object(filters)))
    }
}

fn now_datetime(now_ms: i64) -> ApiResult<DateTime<Utc>> {
    Utc.timestamp_millis_opt(now_ms)
        .single()
        .ok_or_else(|| invalid("time 不是有效时间"))
}

fn normalize_trigger(raw: Option<&Value>, now_ms: i64) -> ApiResult<Value> {
    let Some(object) = raw.and_then(Value::as_object) else {
        return Err(invalid("trigger 必须是对象"));
    };
    let trigger_type = js_string_or_empty(object.get("type")).trim().to_string();
    if trigger_type == "schedule" {
        let cron = required_text(
            object.get("cron"),
            200,
            "trigger.cron",
            "AUTOMATION_INVALID_CRON",
        )?;
        let timezone = js_string_or_empty(object.get("timezone"))
            .trim()
            .to_lowercase();
        let timezone = if timezone.is_empty() {
            CRON_TIMEZONE.to_string()
        } else {
            timezone
        };
        if timezone != CRON_TIMEZONE {
            return Err(error_with_details(
                400,
                "AUTOMATION_INVALID_CRON",
                format!("仅支持 {CRON_TIMEZONE} 时区"),
                Some(json!({"timezone": timezone})),
            ));
        }
        let parsed =
            validate_cron_expression(&cron, now_datetime(now_ms)?, AUTOMATION_CRON_MAX_DAYS)?;
        return Ok(json!({
            "type": "schedule",
            "cron": parsed.expression,
            "timezone": CRON_TIMEZONE,
        }));
    }
    if trigger_type == "event" {
        let event = js_string_or_empty(object.get("event")).trim().to_string();
        if !EVENT_TYPES.contains(&event.as_str()) {
            return Err(error_with_details(
                400,
                "AUTOMATION_INVALID_EVENT",
                format!(
                    "不支持的事件类型：{}",
                    if event.is_empty() {
                        "(空)"
                    } else {
                        event.as_str()
                    }
                ),
                Some(json!({"event": event, "supported": EVENT_TYPES})),
            ));
        }
        let filters = normalize_filters(object.get("filters"))?;
        let mut trigger = Map::new();
        trigger.insert("type".into(), json!("event"));
        trigger.insert("event".into(), json!(event));
        if let Some(filters) = filters {
            trigger.insert("filters".into(), filters);
        }
        return Ok(Value::Object(trigger));
    }
    Err(invalid(format!(
        "不支持的触发器类型：{}",
        if trigger_type.is_empty() {
            "(空)"
        } else {
            trigger_type.as_str()
        }
    )))
}

fn normalize_action(raw: &Value, index: usize) -> ApiResult<Value> {
    let label = format!("actions[{index}]");
    let Some(object) = raw.as_object() else {
        return Err(ApiError::new(
            400,
            "AUTOMATION_INVALID_ACTION",
            format!("{label} 必须是对象"),
        ));
    };
    let action_type = js_string_or_empty(object.get("type")).trim().to_string();
    if !ACTION_TYPES.contains(&action_type.as_str()) {
        return Err(error_with_details(
            400,
            "AUTOMATION_INVALID_ACTION",
            format!(
                "不支持的动作类型：{}",
                if action_type.is_empty() {
                    "(空)"
                } else {
                    action_type.as_str()
                }
            ),
            Some(json!({"type": action_type, "supported": ACTION_TYPES})),
        ));
    }
    let action_code = "AUTOMATION_INVALID_ACTION";
    if action_type == "notify" {
        let title = optional_text(
            object.get("title"),
            120,
            &format!("{label}.title"),
            action_code,
        )?;
        let body = optional_text(
            object.get("body"),
            500,
            &format!("{label}.body"),
            action_code,
        )?;
        if title.is_empty() && body.is_empty() {
            return Err(ApiError::new(
                400,
                action_code,
                format!("{label} 需要 title 或 body"),
            ));
        }
        return Ok(json!({
            "type": "notify",
            "title": title,
            "body": body,
            "silent": object.get("silent") == Some(&Value::Bool(true)),
        }));
    }
    if action_type == "create_task" {
        let title = single_line(
            object.get("title"),
            200,
            &format!("{label}.title"),
            action_code,
        )?;
        let description = optional_text(
            object.get("description"),
            4000,
            &format!("{label}.description"),
            action_code,
        )?;
        let priority = match object.get("priority") {
            None => "normal".to_string(),
            Some(value) => js_string(Some(value)).trim().to_string(),
        };
        if !PRIORITIES.contains(&priority.as_str()) {
            return Err(error_with_details(
                400,
                action_code,
                format!("{label}.priority 无效：{priority}"),
                Some(json!({"priority": priority, "supported": PRIORITIES})),
            ));
        }
        let empty_project_path = match object.get("projectPath") {
            None => true,
            Some(Value::String(text)) if text.is_empty() => true,
            _ => false,
        };
        let project_path = if empty_project_path {
            String::new()
        } else {
            require_absolute_path(object.get("projectPath"), &format!("{label}.projectPath"))?
        };
        return Ok(json!({
            "type": "create_task",
            "title": title,
            "description": description,
            "priority": priority,
            "projectPath": project_path,
        }));
    }
    if action_type == "dispatch_task" {
        let task_id = single_line(
            object.get("taskId"),
            100,
            &format!("{label}.taskId"),
            action_code,
        )?;
        let prompt = single_line(
            object.get("prompt"),
            6000,
            &format!("{label}.prompt"),
            action_code,
        )?;
        return Ok(json!({
            "type": "dispatch_task",
            "taskId": task_id,
            "prompt": prompt,
        }));
    }
    if action_type == "remote_worker" {
        let command = optional_text(
            object.get("command"),
            20_000,
            &format!("{label}.command"),
            action_code,
        )?;
        if command.trim().is_empty() {
            return Err(ApiError::new(
                400,
                action_code,
                format!("{label}.command 不能为空"),
            ));
        }
        let workspace_id = optional_text(
            object.get("workspaceId"),
            200,
            &format!("{label}.workspaceId"),
            action_code,
        )?;
        let role = optional_text(
            object.get("role"),
            40,
            &format!("{label}.role"),
            action_code,
        )?;
        let name = optional_text(
            object.get("name"),
            80,
            &format!("{label}.name"),
            action_code,
        )?;
        if workspace_id.is_empty() && role.is_empty() && name.is_empty() {
            return Err(ApiError::new(
                400,
                action_code,
                format!("{label} 需要 workspaceId、role 或 name"),
            ));
        }
        let project_path = if js_truthy(object.get("projectPath")) {
            require_absolute_path(object.get("projectPath"), &format!("{label}.projectPath"))?
        } else {
            String::new()
        };
        if object.get("sync") == Some(&Value::Bool(true)) && project_path.is_empty() {
            return Err(ApiError::new(
                400,
                action_code,
                format!("{label}.projectPath 在 sync=true 时必填"),
            ));
        }
        let remote_path = if js_truthy(object.get("remotePath")) {
            clip_utf16(js_string(object.get("remotePath")).trim(), 1024)
        } else {
            String::new()
        };
        if !remote_path.is_empty() && !remote_path.starts_with('/') {
            return Err(ApiError::new(
                400,
                action_code,
                format!("{label}.remotePath 必须是远端绝对路径"),
            ));
        }
        let cwd = if js_truthy(object.get("cwd")) {
            clip_utf16(js_string(object.get("cwd")).trim(), 4096)
        } else {
            String::new()
        };
        if !cwd.is_empty() && !cwd.starts_with('/') {
            return Err(ApiError::new(
                400,
                action_code,
                format!("{label}.cwd 必须是远端绝对路径"),
            ));
        }
        let timeout_ms = if object.contains_key("timeoutMs") {
            js_number_value(object.get("timeoutMs"))
        } else {
            600_000.0
        };
        if !timeout_ms.is_finite()
            || timeout_ms.fract() != 0.0
            || !(1000.0..=3_600_000.0).contains(&timeout_ms)
        {
            return Err(error_with_details(
                400,
                action_code,
                format!("{label}.timeoutMs 必须在 1000–3600000 之间"),
                Some(json!({"timeoutMs": js_number_json(timeout_ms)})),
            ));
        }
        let queue_timeout_ms = if object.contains_key("queueTimeoutMs") {
            js_number_value(object.get("queueTimeoutMs"))
        } else {
            30_000.0
        };
        if !queue_timeout_ms.is_finite()
            || queue_timeout_ms.fract() != 0.0
            || !(0.0..=600_000.0).contains(&queue_timeout_ms)
        {
            return Err(error_with_details(
                400,
                action_code,
                format!("{label}.queueTimeoutMs 必须在 0–600000 之间"),
                Some(json!({"queueTimeoutMs": js_number_json(queue_timeout_ms)})),
            ));
        }
        return Ok(json!({
            "type": "remote_worker",
            "command": command,
            "workspaceId": workspace_id,
            "role": role,
            "name": name,
            "projectPath": project_path,
            "remotePath": remote_path,
            "cwd": cwd,
            "timeoutMs": js_number_json(timeout_ms),
            "queueTimeoutMs": js_number_json(queue_timeout_ms),
            "sync": object.get("sync") == Some(&Value::Bool(true)),
        }));
    }
    let project_path =
        require_absolute_path(object.get("projectPath"), &format!("{label}.projectPath"))?;
    let script = single_line(
        object.get("script"),
        100,
        &format!("{label}.script"),
        action_code,
    )?;
    if !valid_script_name(&script) {
        return Err(error_with_details(
            400,
            action_code,
            format!("{label}.script 名称不合法"),
            Some(json!({"script": script})),
        ));
    }
    let timeout_ms = if object.contains_key("timeoutMs") {
        js_number_value(object.get("timeoutMs"))
    } else {
        120_000.0
    };
    if !timeout_ms.is_finite()
        || timeout_ms.fract() != 0.0
        || !(1000.0..=600_000.0).contains(&timeout_ms)
    {
        return Err(error_with_details(
            400,
            action_code,
            format!("{label}.timeoutMs 必须在 1000–600000 之间"),
            Some(json!({"timeoutMs": js_number_json(timeout_ms)})),
        ));
    }
    Ok(json!({
        "type": "run_script",
        "projectPath": project_path,
        "script": script,
        "timeoutMs": js_number_json(timeout_ms),
    }))
}

fn valid_script_name(script: &str) -> bool {
    let bytes = script.as_bytes();
    if bytes.is_empty() || bytes.len() > 100 {
        return false;
    }
    let first_ok =
        bytes[0].is_ascii_alphanumeric() || matches!(bytes[0], b':' | b'_' | b'.' | b'/');
    first_ok
        && bytes[1..].iter().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'.' | b'/' | b'-')
        })
}

pub(crate) fn normalize_rule_input(input: &Value, now_ms: i64) -> ApiResult<Value> {
    let Some(object) = input.as_object() else {
        return Err(invalid("规则必须是对象"));
    };
    let name = single_line_default(object.get("name"), 120, "name")?;
    let description = optional_text_default(object.get("description"), 500, "description")?;
    let enabled = match object.get("enabled") {
        None => true,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(invalid("enabled 必须是布尔值")),
    };
    let trigger = normalize_trigger(object.get("trigger"), now_ms)?;
    let Some(actions_raw) = object.get("actions").and_then(Value::as_array) else {
        return Err(ApiError::new(
            400,
            "AUTOMATION_INVALID_ACTION",
            "规则至少需要一个动作",
        ));
    };
    if actions_raw.is_empty() {
        return Err(ApiError::new(
            400,
            "AUTOMATION_INVALID_ACTION",
            "规则至少需要一个动作",
        ));
    }
    if actions_raw.len() > AUTOMATION_MAX_ACTIONS {
        return Err(ApiError::new(
            400,
            "AUTOMATION_INVALID_ACTION",
            format!("单个规则最多 {AUTOMATION_MAX_ACTIONS} 个动作"),
        ));
    }
    let mut actions = Vec::with_capacity(actions_raw.len());
    for (index, action) in actions_raw.iter().enumerate() {
        actions.push(normalize_action(action, index)?);
    }
    let next_run_at = if enabled && trigger["type"] == json!("schedule") {
        let cron = trigger["cron"].as_str().unwrap_or("");
        let parsed = parse_cron(cron)?;
        let next = next_cron_occurrence(&parsed, now_datetime(now_ms)?, AUTOMATION_CRON_MAX_DAYS);
        match next {
            Some(next) => Some(format_iso(next)),
            None => {
                return Err(error_with_details(
                    400,
                    "AUTOMATION_INVALID_CRON",
                    format!("cron 没有触发时间：{cron}"),
                    None,
                ));
            }
        }
    } else {
        None
    };
    Ok(json!({
        "name": name,
        "description": description,
        "enabled": enabled,
        "trigger": trigger,
        "actions": actions,
        "nextRunAt": next_run_at,
    }))
}

pub(crate) fn normalize_event(raw: &Value) -> ApiResult<Value> {
    let Some(object) = raw.as_object() else {
        return Err(ApiError::new(
            400,
            "AUTOMATION_INVALID_EVENT",
            "事件必须是对象",
        ));
    };
    let event_type = js_string_or_empty(object.get("type")).trim().to_string();
    if !EVENT_TYPES.contains(&event_type.as_str()) {
        return Err(error_with_details(
            400,
            "AUTOMATION_INVALID_EVENT",
            format!(
                "不支持的事件类型：{}",
                if event_type.is_empty() {
                    "(空)"
                } else {
                    event_type.as_str()
                }
            ),
            Some(json!({"type": event_type, "supported": EVENT_TYPES})),
        ));
    }
    let code = "AUTOMATION_INVALID_EVENT";
    let mut event = Map::new();
    event.insert("type".into(), json!(event_type));
    if let Some(value) = object.get("id")
        && value != &Value::String(String::new())
    {
        event.insert(
            "id".into(),
            json!(single_line(Some(value), 200, "event.id", code)?),
        );
    }
    if let Some(value) = object.get("projectPath")
        && value != &Value::String(String::new())
    {
        event.insert(
            "projectPath".into(),
            json!(require_absolute_path(Some(value), "event.projectPath")?),
        );
    }
    if let Some(payload) = object.get("payload") {
        let serialized = serde_json::to_string(payload).unwrap_or_default();
        if utf16_len(&serialized) > 16_384 {
            return Err(ApiError::new(400, code, "event.payload 不能超过 16 KB"));
        }
        event.insert("payload".into(), payload.clone());
    }
    if [
        "verify.failed",
        "remote.job.failed",
        "remote.node.unhealthy",
        "ci.failed",
    ]
    .contains(&event_type.as_str())
    {
        for key in [
            "workspaceId",
            "role",
            "jobId",
            "status",
            "command",
            "repo",
            "sha",
        ] {
            if let Some(value) = object.get(key)
                && value != &Value::String(String::new())
            {
                let limit = if key == "command" { 500 } else { 200 };
                event.insert(
                    key.into(),
                    json!(single_line(
                        Some(value),
                        limit,
                        &format!("event.{key}"),
                        code
                    )?),
                );
            }
        }
        if let Some(value) = object.get("causationDepth") {
            let depth = js_number_value(Some(value));
            if !depth.is_finite() || depth.fract() != 0.0 || !(0.0..=10.0).contains(&depth) {
                return Err(ApiError::new(
                    400,
                    code,
                    "event.causationDepth 必须是 0–10 的整数",
                ));
            }
            event.insert("causationDepth".into(), json!(depth as i64));
        }
        if let Some(value) = object.get("path")
            && value != &Value::String(String::new())
        {
            event.insert(
                "path".into(),
                json!(normalize_relative_path(Some(value), "event.path")?),
            );
        }
        if event_type == "verify.failed" && !event.contains_key("projectPath") {
            return Err(ApiError::new(
                400,
                code,
                "verify.failed 事件需要 projectPath",
            ));
        }
        return Ok(Value::Object(event));
    }
    if event_type == "task.completed" {
        event.insert(
            "taskId".into(),
            json!(single_line(
                object.get("taskId"),
                100,
                "event.taskId",
                code
            )?),
        );
        if let Some(value) = object.get("finishedAt")
            && value != &Value::String(String::new())
        {
            event.insert(
                "finishedAt".into(),
                json!(single_line(Some(value), 100, "event.finishedAt", code)?),
            );
        }
        return Ok(Value::Object(event));
    }
    if event_type == "pr.updated" {
        let number = js_number_value(object.get("prNumber"));
        if !number.is_finite() || number.fract() != 0.0 || number <= 0.0 {
            return Err(ApiError::new(400, code, "event.prNumber 必须是正整数"));
        }
        event.insert("prNumber".into(), json!(number as i64));
        for (key, limit) in [("repo", 200), ("headSha", 100), ("updatedAt", 100)] {
            if let Some(value) = object.get(key)
                && value != &Value::String(String::new())
            {
                event.insert(
                    key.into(),
                    json!(single_line(
                        Some(value),
                        limit,
                        &format!("event.{key}"),
                        code
                    )?),
                );
            }
        }
        if !event.contains_key("repo") && !event.contains_key("projectPath") {
            return Err(ApiError::new(
                400,
                code,
                "pr.updated 事件需要 repo 或 projectPath",
            ));
        }
        return Ok(Value::Object(event));
    }
    event.insert(
        "projectPath".into(),
        json!(require_absolute_path(
            object.get("projectPath"),
            "event.projectPath"
        )?),
    );
    event.insert(
        "path".into(),
        json!(normalize_relative_path(object.get("path"), "event.path")?),
    );
    if let Some(value) = object.get("hash")
        && value != &Value::String(String::new())
    {
        event.insert(
            "hash".into(),
            json!(single_line(Some(value), 128, "event.hash", code)?),
        );
    }
    if let Some(value) = object.get("mtimeMs") {
        let mtime = js_number_value(Some(value));
        if !mtime.is_finite() || mtime < 0.0 {
            return Err(ApiError::new(400, code, "event.mtimeMs 无效"));
        }
        event.insert("mtimeMs".into(), crate::session_usage::js_number(mtime));
    }
    if let Some(value) = object.get("size") {
        let size = js_number_value(Some(value));
        if !size.is_finite() || size.fract() != 0.0 || size < 0.0 {
            return Err(ApiError::new(400, code, "event.size 无效"));
        }
        event.insert("size".into(), json!(size as i64));
    }
    if let Some(value) = object.get("changeType")
        && value != &Value::String(String::new())
    {
        event.insert(
            "changeType".into(),
            json!(single_line(Some(value), 20, "event.changeType", code)?),
        );
    }
    Ok(Value::Object(event))
}

pub(crate) fn event_key(event: &Value) -> ApiResult<String> {
    let Some(object) = event.as_object() else {
        return Err(ApiError::new(400, "AUTOMATION_INVALID_EVENT", "事件为空"));
    };
    let field = |key: &str| js_string_or_empty(object.get(key));
    let event_type = object.get("type").and_then(Value::as_str).unwrap_or("");
    let raw = if js_truthy(object.get("id")) {
        format!("id:{}", field("id"))
    } else if event_type == "task.completed" {
        format!("task:{}:{}", field("taskId"), field("finishedAt"))
    } else if event_type == "pr.updated" {
        let repo = if js_truthy(object.get("projectPath")) {
            field("projectPath")
        } else {
            field("repo")
        };
        let suffix = if js_truthy(object.get("headSha")) {
            field("headSha")
        } else {
            field("updatedAt")
        };
        format!("pr:{repo}:{}:{suffix}", field("prNumber"))
    } else if event_type == "project.file.changed" {
        let suffix = if js_truthy(object.get("hash")) {
            field("hash")
        } else {
            field("mtimeMs")
        };
        format!("file:{}:{}:{}", field("projectPath"), field("path"), suffix)
    } else if event_type == "ci.failed" {
        format!(
            "ci:{}:{}:{}:{}:{}:{}",
            field("repo"),
            field("sha"),
            field("status"),
            field("projectPath"),
            field("workspaceId"),
            field("role")
        )
    } else {
        format!(
            "{}:{}:{}:{}:{}:{}:{}",
            event_type,
            field("projectPath"),
            field("workspaceId"),
            field("role"),
            field("jobId"),
            field("status"),
            field("path")
        )
    };
    if utf16_len(&raw) <= 512 {
        return Ok(raw);
    }
    let digest = Sha256::digest(raw.as_bytes());
    Ok(format!(
        "h:{}",
        digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ))
}

fn string_field_equals(object: &Map<String, Value>, key: &str, expected: &str) -> bool {
    object
        .get(key)
        .and_then(Value::as_str)
        .is_some_and(|value| value == expected)
}

pub(crate) fn event_matches_rule(rule: &Value, event: &Value) -> bool {
    let Some(trigger) = rule.get("trigger").and_then(Value::as_object) else {
        return false;
    };
    if trigger.get("type").and_then(Value::as_str) != Some("event") {
        return false;
    }
    let Some(event_type) = event.get("type").and_then(Value::as_str) else {
        return false;
    };
    if trigger.get("event").and_then(Value::as_str) != Some(event_type) {
        return false;
    }
    let Some(event_object) = event.as_object() else {
        return false;
    };
    let filters = trigger.get("filters").and_then(Value::as_object);
    let Some(filters) = filters else {
        return true;
    };
    if let Some(project) = filters.get("projectPath").and_then(Value::as_str)
        && !project.is_empty()
    {
        let matched = event_object
            .get("projectPath")
            .and_then(Value::as_str)
            .is_some_and(|value| same_path(project, value));
        if !matched {
            return false;
        }
    }
    if let Some(prefix) = filters.get("pathPrefix").and_then(Value::as_str)
        && !prefix.is_empty()
    {
        let value = event_object
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .replace('\\', "/");
        if value.is_empty() || !(value == prefix || value.starts_with(&format!("{prefix}/"))) {
            return false;
        }
    }
    if let Some(task_id) = filters.get("taskId").and_then(Value::as_str)
        && !task_id.is_empty()
        && !string_field_equals(event_object, "taskId", task_id)
    {
        return false;
    }
    if let Some(pr_number) = filters.get("prNumber").and_then(Value::as_f64)
        && event_object.get("prNumber").and_then(Value::as_f64) != Some(pr_number)
    {
        return false;
    }
    for key in ["workspaceId", "role", "jobId"] {
        if let Some(expected) = filters.get(key).and_then(Value::as_str)
            && !expected.is_empty()
            && !string_field_equals(event_object, key, expected)
        {
            return false;
        }
    }
    true
}

fn delivery_storage_key(value: &str) -> String {
    if utf16_len(value) <= 512 {
        return value.to_string();
    }
    let digest = Sha256::digest(value.as_bytes());
    format!(
        "delivery:{}",
        digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

fn normalize_stored_delivery(key: &str, raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let status = object
        .get("status")
        .and_then(Value::as_str)
        .filter(|status| DELIVERY_STATUSES.contains(status))
        .unwrap_or("failed");
    let rule_id = object
        .get("ruleId")
        .and_then(Value::as_str)
        .map(|text| clip_utf16(text, 120))
        .unwrap_or_default();
    let event_type = object
        .get("eventType")
        .and_then(Value::as_str)
        .map(|text| clip_utf16(text, 80))
        .unwrap_or_default();
    let event_key = object
        .get("eventKey")
        .and_then(Value::as_str)
        .map(|text| clip_utf16(text, 512))
        .unwrap_or_else(|| clip_utf16(key, 512));
    let error = object
        .get("error")
        .and_then(Value::as_str)
        .map(|text| clip_utf16(text, 500))
        .unwrap_or_default();
    Some(json!({
        "ruleId": rule_id,
        "eventType": event_type,
        "eventKey": event_key,
        "status": status,
        "claimedAt": to_iso(object.get("claimedAt")),
        "finishedAt": to_iso(object.get("finishedAt")),
        "error": error,
    }))
}

fn prune_deliveries(deliveries: &mut Map<String, Value>, limit: usize) {
    if deliveries.len() <= limit {
        return;
    }
    let mut removable: Vec<(String, f64)> = deliveries
        .iter()
        .filter(|(_, entry)| entry.get("status").and_then(Value::as_str) != Some("running"))
        .map(|(key, entry)| {
            let time = parse_time_ms(entry.get("finishedAt"))
                .or_else(|| parse_time_ms(entry.get("claimedAt")))
                .unwrap_or(0.0);
            (key.clone(), time)
        })
        .collect();
    removable.sort_by(|left, right| {
        left.1
            .partial_cmp(&right.1)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut count = deliveries.len();
    for (key, _) in removable {
        if count <= limit {
            break;
        }
        deliveries.remove(&key);
        count -= 1;
    }
}

fn normalize_envelope(
    data: Value,
    rule_limit: usize,
    run_limit: usize,
    delivery_limit: usize,
) -> Result<Value, agentsplit_persistence::StoreError> {
    let source = data.as_object().cloned().unwrap_or_default();
    let mut rules = Vec::new();
    let mut seen = HashSet::new();
    if let Some(raw_rules) = source.get("rules").and_then(Value::as_array) {
        for raw in raw_rules {
            let Some(object) = raw.as_object() else {
                continue;
            };
            let id = object
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if id.is_empty() || utf16_len(id) > 120 || !seen.insert(id.to_string()) {
                continue;
            }
            let mut rule = object.clone();
            rule.insert("id".into(), json!(id));
            rules.push(Value::Object(rule));
        }
    }
    let mut deliveries = Map::new();
    if let Some(raw_deliveries) = source.get("deliveries").and_then(Value::as_object) {
        for (key, raw) in raw_deliveries {
            if key.is_empty() || utf16_len(key) > 512 {
                continue;
            }
            let Some(entry) = normalize_stored_delivery(key, raw) else {
                continue;
            };
            let full = format!(
                "{}|{}|{}",
                entry["ruleId"].as_str().unwrap_or(""),
                entry["eventType"].as_str().unwrap_or(""),
                entry["eventKey"].as_str().unwrap_or("")
            );
            let legacy =
                utf16_len(key) == 512 && utf16_len(&full) > 512 && full.starts_with(key.as_str());
            let storage_key = if legacy {
                delivery_storage_key(&full)
            } else {
                key.clone()
            };
            deliveries.insert(storage_key, entry);
        }
    }
    prune_deliveries(&mut deliveries, delivery_limit);
    let mut runs: Vec<Value> = source
        .get("runs")
        .and_then(Value::as_array)
        .map(|runs| runs.iter().filter(|run| run.is_object()).cloned().collect())
        .unwrap_or_default();
    if runs.len() > run_limit {
        runs = runs[runs.len() - run_limit..].to_vec();
    }
    let revision = source
        .get("revision")
        .and_then(Value::as_f64)
        .filter(|value| {
            value.is_finite() && value.fract() == 0.0 && *value >= 0.0 && *value <= MAX_SAFE_INTEGER
        })
        .map(|value| value as u64)
        .unwrap_or(0);
    Ok(json!({
        "version": AUTOMATION_STORE_VERSION,
        "revision": revision,
        "rules": rules.into_iter().take(rule_limit).collect::<Vec<_>>(),
        "deliveries": Value::Object(deliveries),
        "runs": runs,
    }))
}

#[derive(Clone)]
pub(crate) struct AutomationStore {
    store: JsonStore,
    rule_limit: usize,
    run_limit: usize,
    delivery_limit: usize,
}

impl AutomationStore {
    pub(crate) fn open(
        config_dir: &Path,
        file: Option<&Path>,
        rule_limit: usize,
        run_limit: usize,
        delivery_limit: usize,
    ) -> ApiResult<Self> {
        if config_dir.as_os_str().is_empty() {
            return Err(automation_error(
                500,
                "createAutomationStore 需要 configDir",
                "AUTOMATION_CONFIG",
            ));
        }
        let target = match file {
            Some(file) => resolve_path(file),
            None => resolve_path(config_dir).join("automation.json"),
        };
        let mut spec = StoreSpec::new(
            target,
            json!({
                "version": AUTOMATION_STORE_VERSION,
                "revision": 0,
                "rules": [],
                "deliveries": {},
                "runs": [],
            }),
        );
        spec.version = Some(AUTOMATION_STORE_VERSION);
        let limits = (rule_limit, run_limit, delivery_limit);
        spec.validate = Some(std::sync::Arc::new(move |raw| {
            normalize_envelope(raw, limits.0, limits.1, limits.2)
        }));
        let store = JsonStore::new(spec).map_err(ApiError::from)?;
        Ok(Self {
            store,
            rule_limit,
            run_limit,
            delivery_limit,
        })
    }

    pub(crate) fn read(&self) -> ApiResult<Value> {
        self.store.read().map_err(ApiError::from)
    }

    pub(crate) fn get_rule(&self, id: &str) -> ApiResult<Option<Value>> {
        let data = self.read()?;
        Ok(data["rules"]
            .as_array()
            .and_then(|rules| rules.iter().find(|rule| rule["id"] == id))
            .cloned())
    }

    pub(crate) fn list_rules(&self, enabled: Option<bool>) -> ApiResult<Vec<Value>> {
        let data = self.read()?;
        Ok(data["rules"]
            .as_array()
            .map(|rules| {
                rules
                    .iter()
                    .filter(|rule| enabled.is_none_or(|enabled| rule["enabled"] == json!(enabled)))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default())
    }

    pub(crate) fn create_rule(&self, input: &Value, now_ms: i64) -> ApiResult<Value> {
        let normalized = normalize_rule_input(input, now_ms)?;
        let timestamp = {
            let iso = to_iso(Some(&json!(now_ms)));
            if iso.is_empty() {
                format_iso(
                    Utc.timestamp_millis_opt(now_ms)
                        .single()
                        .unwrap_or_else(Utc::now),
                )
            } else {
                iso
            }
        };
        let mut rule = normalized.as_object().cloned().unwrap_or_default();
        rule.insert("id".into(), json!(format!("auto_{}", uuid::Uuid::new_v4())));
        rule.insert("createdAt".into(), json!(timestamp));
        rule.insert("updatedAt".into(), json!(timestamp));
        rule.insert("lastRunAt".into(), json!(""));
        rule.insert("lastStatus".into(), json!("never"));
        rule.insert("lastError".into(), json!(""));
        rule.insert(
            "stats".into(),
            json!({"runs": 0, "ok": 0, "failed": 0, "skipped": 0}),
        );
        let rule = Value::Object(rule);
        let rule_limit = self.rule_limit;
        let rule_to_insert = rule.clone();
        let data = self
            .store
            .update(move |data| {
                let mut data = data;
                let count = data["rules"].as_array().map_or(0, Vec::len);
                if count >= rule_limit {
                    return Err(agentsplit_persistence::StoreError::new(
                        "AUTOMATION_RULE_LIMIT",
                        413,
                        format!("自动化规则数量已达上限 {rule_limit}"),
                    ));
                }
                if let Some(object) = data.as_object_mut() {
                    if let Some(rules) = object.get_mut("rules").and_then(Value::as_array_mut) {
                        rules.push(rule_to_insert.clone());
                    }
                    let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    object.insert("revision".into(), json!(revision + 1));
                }
                Ok(data)
            })
            .map_err(ApiError::from)?;
        let id = rule["id"].as_str().unwrap_or("");
        Ok(rules_get_updated(&data, id).unwrap_or(rule))
    }

    pub(crate) fn update_rule(&self, id: &str, patch: &Value, now_ms: i64) -> ApiResult<Value> {
        let Some(patch_object) = patch.as_object() else {
            return Err(invalid("更新内容必须是对象"));
        };
        let data = self.read()?;
        let existing = data["rules"]
            .as_array()
            .and_then(|rules| rules.iter().find(|rule| rule["id"] == id))
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| {
                automation_error(
                    404,
                    format!("自动化规则不存在：{id}"),
                    "AUTOMATION_RULE_NOT_FOUND",
                )
            })?;
        let pick = |key: &str| {
            patch_object
                .get(key)
                .cloned()
                .unwrap_or_else(|| existing.get(key).cloned().unwrap_or(Value::Null))
        };
        let merged = json!({
            "name": pick("name"),
            "description": pick("description"),
            "enabled": pick("enabled"),
            "trigger": pick("trigger"),
            "actions": pick("actions"),
        });
        let normalized = normalize_rule_input(&merged, now_ms)?;
        let mut next = existing;
        if let Some(normalized) = normalized.as_object() {
            for (key, value) in normalized {
                next.insert(key.clone(), value.clone());
            }
        }
        next.insert("id".into(), json!(id));
        next.insert("updatedAt".into(), json!(to_iso_or_now(now_ms)));
        let next_value = Value::Object(next);
        let id_owned = id.to_string();
        let write_value = next_value.clone();
        let data = self
            .store
            .update(move |data| {
                let mut data = data;
                let Some(rules) = data.get_mut("rules").and_then(Value::as_array_mut) else {
                    return Err(agentsplit_persistence::StoreError::new(
                        "AUTOMATION_RULE_NOT_FOUND",
                        404,
                        format!("自动化规则不存在：{id_owned}"),
                    ));
                };
                let Some(index) = rules.iter().position(|rule| rule["id"] == id_owned) else {
                    return Err(agentsplit_persistence::StoreError::new(
                        "AUTOMATION_RULE_NOT_FOUND",
                        404,
                        format!("自动化规则不存在：{id_owned}"),
                    ));
                };
                rules[index] = write_value.clone();
                if let Some(object) = data.as_object_mut() {
                    let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    object.insert("revision".into(), json!(revision + 1));
                }
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(rules_get_updated(&data, id).unwrap_or(next_value))
    }

    pub(crate) fn delete_rule(&self, id: &str) -> ApiResult<Value> {
        let data = self.read()?;
        let removed = data["rules"]
            .as_array()
            .and_then(|rules| rules.iter().find(|rule| rule["id"] == id))
            .cloned()
            .ok_or_else(|| {
                automation_error(
                    404,
                    format!("自动化规则不存在：{id}"),
                    "AUTOMATION_RULE_NOT_FOUND",
                )
            })?;
        let id_owned = id.to_string();
        self.store
            .update(move |data| {
                let mut data = data;
                let Some(rules) = data.get_mut("rules").and_then(Value::as_array_mut) else {
                    return Err(agentsplit_persistence::StoreError::new(
                        "AUTOMATION_RULE_NOT_FOUND",
                        404,
                        format!("自动化规则不存在：{id_owned}"),
                    ));
                };
                let Some(index) = rules.iter().position(|rule| rule["id"] == id_owned) else {
                    return Err(agentsplit_persistence::StoreError::new(
                        "AUTOMATION_RULE_NOT_FOUND",
                        404,
                        format!("自动化规则不存在：{id_owned}"),
                    ));
                };
                rules.remove(index);
                if let Some(deliveries) = data.get_mut("deliveries").and_then(Value::as_object_mut)
                {
                    deliveries.retain(|_, entry| entry["ruleId"] != id_owned.as_str());
                }
                if let Some(object) = data.as_object_mut() {
                    let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    object.insert("revision".into(), json!(revision + 1));
                }
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(removed)
    }

    pub(crate) fn set_rule_state(&self, id: &str, patch: &Value) -> ApiResult<Option<Value>> {
        let patch = patch.as_object().cloned().unwrap_or_default();
        let id_owned = id.to_string();
        let data = self
            .store
            .update(move |data| {
                let mut data = data;
                let mut changed = false;
                if let Some(rules) = data.get_mut("rules").and_then(Value::as_array_mut)
                    && let Some(rule) = rules.iter_mut().find(|rule| rule["id"] == id_owned)
                    && let Some(rule) = rule.as_object_mut()
                {
                    if let Some(Value::Bool(enabled)) = patch.get("enabled") {
                        rule.insert("enabled".into(), json!(enabled));
                        changed = true;
                    }
                    if let Some(value) = patch.get("lastStatus") {
                        rule.insert(
                            "lastStatus".into(),
                            json!(clip_utf16(&js_string(Some(value)), 40)),
                        );
                        changed = true;
                    }
                    if let Some(value) = patch.get("lastError") {
                        rule.insert(
                            "lastError".into(),
                            json!(clip_utf16(&js_string(Some(value)), 500)),
                        );
                        changed = true;
                    }
                    if let Some(value) = patch.get("nextRunAt") {
                        rule.insert(
                            "nextRunAt".into(),
                            if value.is_null() {
                                Value::Null
                            } else {
                                json!(to_iso(Some(value)))
                            },
                        );
                        changed = true;
                    }
                }
                if changed {
                    let revision = data.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    if let Some(object) = data.as_object_mut() {
                        object.insert("revision".into(), json!(revision + 1));
                    }
                }
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(
            if data["rules"]
                .as_array()
                .is_some_and(|rules| rules.iter().any(|rule| rule["id"] == id))
            {
                rules_get_updated(&data, id)
            } else {
                None
            },
        )
    }

    pub(crate) fn record_run(
        &self,
        run: &Value,
        next_run_at: Option<&Value>,
        expected_next_run_at: Option<&Value>,
    ) -> ApiResult<Value> {
        let result_run = run.clone();
        let mut run = run.clone();
        let next_run_at = next_run_at.cloned();
        let expected_next_run_at = expected_next_run_at.cloned();
        self.store
            .update(move |data| {
                let mut data = data;
                let Some(run_object) = run.as_object_mut() else {
                    return Ok(data);
                };
                let run_id = run_object.get("ruleId").cloned().unwrap_or(Value::Null);
                let started_at = run_object.get("startedAt").cloned().unwrap_or(json!(""));
                let status = run_object
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let error = run_object.get("error").cloned().unwrap_or(json!(""));
                let run_limit = self.run_limit;
                if let Some(object) = data.as_object_mut() {
                    let runs = object.entry("runs").or_insert_with(|| json!([]));
                    if let Some(runs) = runs.as_array_mut() {
                        runs.push(Value::Object(run_object.clone()));
                        if runs.len() > run_limit {
                            let start = runs.len() - run_limit;
                            *runs = runs[start..].to_vec();
                        }
                    }
                    if let Some(rule) = object
                        .get_mut("rules")
                        .and_then(Value::as_array_mut)
                        .and_then(|rules| rules.iter_mut().find(|rule| rule["id"] == run_id))
                        && let Some(rule) = rule.as_object_mut()
                    {
                        rule.insert("lastRunAt".into(), json!(started_at));
                        rule.insert("lastStatus".into(), json!(status));
                        rule.insert("lastError".into(), json!(error));
                        let mut stats = rule
                            .get("stats")
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default();
                        let count = stats.get("runs").and_then(Value::as_u64).unwrap_or(0);
                        stats.insert("runs".into(), json!(count + 1));
                        let inc = if status == "ok" {
                            "ok"
                        } else if status == "skipped" {
                            "skipped"
                        } else {
                            "failed"
                        };
                        let previous = stats.get(inc).and_then(Value::as_u64).unwrap_or(0);
                        stats.insert(inc.into(), json!(previous + 1));
                        rule.insert("stats".into(), Value::Object(stats));
                        if let Some(next) = &next_run_at {
                            let matches = match &expected_next_run_at {
                                None => true,
                                Some(expected) => rule.get("nextRunAt") == Some(expected),
                            };
                            if matches {
                                rule.insert(
                                    "nextRunAt".into(),
                                    if next.is_null() {
                                        Value::Null
                                    } else {
                                        json!(to_iso(Some(next)))
                                    },
                                );
                            }
                        }
                    }
                    let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    object.insert("revision".into(), json!(revision + 1));
                }
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(result_run)
    }

    pub(crate) fn list_runs(
        &self,
        rule_id: Option<&str>,
        limit: Option<f64>,
    ) -> ApiResult<Vec<Value>> {
        let data = self.read()?;
        let mut runs: Vec<Value> = data["runs"]
            .as_array()
            .map(|runs| {
                runs.iter()
                    .filter(|run| rule_id.is_none_or(|id| run["ruleId"] == id))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let max = limit
            .filter(|value| value.is_finite() && *value != 0.0)
            .map(|value| value.trunc().clamp(1.0, 200.0) as usize)
            .unwrap_or(50);
        runs.truncate(max);
        runs.reverse();
        Ok(runs)
    }

    pub(crate) fn claim_delivery(
        &self,
        key: &str,
        rule_id: &str,
        event_type: &str,
        event_key: &str,
        now_ms: i64,
        claim_timeout_ms: i64,
    ) -> ApiResult<Value> {
        let clean_key = delivery_storage_key(key);
        if clean_key.is_empty() {
            return Err(ApiError::new(
                400,
                "AUTOMATION_INVALID_DELIVERY",
                "投递键不能为空",
            ));
        }
        let delivery_limit = self.delivery_limit;
        let outcome_slot = Arc::new(Mutex::new(None::<Value>));
        let outcome_writer = Arc::clone(&outcome_slot);
        self.store
            .update(move |data| {
                let mut data = data;
                let result: Option<Value>;
                {
                    let Some(object) = data.as_object_mut() else {
                        return Ok(data);
                    };
                    let deliveries = object
                        .entry("deliveries".to_string())
                        .or_insert_with(|| json!({}));
                    let Some(deliveries_map) = deliveries.as_object_mut() else {
                        return Ok(data);
                    };
                    if let Some(existing) = deliveries_map.get_mut(&clean_key) {
                        let claimed_at =
                            parse_time_ms(existing.get("claimedAt")).unwrap_or(f64::NAN);
                        if existing["status"] == json!("running")
                            && claimed_at.is_finite()
                            && (now_ms as f64 - claimed_at) >= claim_timeout_ms as f64
                        {
                            existing["status"] = json!("interrupted");
                            existing["finishedAt"] = json!(to_iso(Some(&json!(now_ms))));
                            existing["error"] =
                                json!("进程重启或执行超时，按至多一次语义不自动重试");
                            result = Some(json!({
                                "claimed": false,
                                "reason": "interrupted",
                                "entry": existing.clone(),
                            }));
                        } else {
                            result = Some(json!({
                                "claimed": false,
                                "reason": if existing["status"] == json!("running") {
                                    "in-flight"
                                } else {
                                    existing["status"].as_str().unwrap_or("")
                                },
                                "entry": existing.clone(),
                            }));
                        }
                    } else {
                        let entry = json!({
                            "ruleId": clip_utf16(rule_id, 120),
                            "eventType": clip_utf16(event_type, 80),
                            "eventKey": clip_utf16(event_key, 512),
                            "status": "running",
                            "claimedAt": to_iso(Some(&json!(now_ms))),
                            "finishedAt": "",
                            "error": "",
                        });
                        deliveries_map.insert(clean_key.clone(), entry.clone());
                        prune_deliveries(deliveries_map, delivery_limit);
                        result = Some(json!({"claimed": true, "entry": entry}));
                    }
                    let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    object.insert("revision".into(), json!(revision + 1));
                }
                if let Some(result) = result {
                    *outcome_writer.lock().unwrap() = Some(result);
                }
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(outcome_slot
            .lock()
            .unwrap()
            .clone()
            .unwrap_or(json!({"claimed": false})))
    }

    pub(crate) fn finish_delivery(
        &self,
        key: &str,
        status: &str,
        now_ms: i64,
        error: &str,
    ) -> ApiResult<Option<Value>> {
        let clean_key = delivery_storage_key(key);
        let updated_slot = Arc::new(Mutex::new(None::<Value>));
        let updated_writer = Arc::clone(&updated_slot);
        self.store
            .update(move |data| {
                let mut data = data;
                let found = {
                    let Some(object) = data.as_object_mut() else {
                        return Ok(data);
                    };
                    let updated = {
                        let Some(entry) = object
                            .get_mut("deliveries")
                            .and_then(Value::as_object_mut)
                            .and_then(|deliveries| deliveries.get_mut(&clean_key))
                        else {
                            return Ok(data);
                        };
                        entry["status"] = json!(if DELIVERY_STATUSES.contains(&status) {
                            status
                        } else {
                            "failed"
                        });
                        entry["finishedAt"] = json!(to_iso(Some(&json!(now_ms))));
                        entry["error"] = json!(clip_utf16(error, 500));
                        entry.clone()
                    };
                    let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                    object.insert("revision".into(), json!(revision + 1));
                    Some(updated)
                };
                *updated_writer.lock().unwrap() = found;
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(updated_slot.lock().unwrap().clone())
    }

    pub(crate) fn get_delivery(&self, key: &str) -> ApiResult<Option<Value>> {
        let data = self.read()?;
        Ok(data["deliveries"].get(delivery_storage_key(key)).cloned())
    }

    pub(crate) fn recover_inflight(&self, now_ms: i64, stale_ms: i64) -> ApiResult<Vec<Value>> {
        let recovered = Arc::new(Mutex::new(Vec::<Value>::new()));
        let recovered_writer = Arc::clone(&recovered);
        self.store
            .update(move |data| {
                let mut data = data;
                let mut found = Vec::new();
                {
                    let Some(object) = data.as_object_mut() else {
                        return Ok(data);
                    };
                    let Some(deliveries) =
                        object.get_mut("deliveries").and_then(Value::as_object_mut)
                    else {
                        return Ok(data);
                    };
                    for (key, entry) in deliveries.iter_mut() {
                        if entry["status"] != json!("running") {
                            continue;
                        }
                        let claimed_at = parse_time_ms(entry.get("claimedAt")).unwrap_or(f64::NAN);
                        if !claimed_at.is_finite() || (now_ms as f64 - claimed_at) < stale_ms as f64
                        {
                            continue;
                        }
                        entry["status"] = json!("interrupted");
                        entry["finishedAt"] = json!(to_iso(Some(&json!(now_ms))));
                        entry["error"] = json!("进程重启前未完成，按至多一次语义不自动重试");
                        found.push(json!({"key": key, "entry": entry.clone()}));
                    }
                    if !found.is_empty() {
                        let revision = object.get("revision").and_then(Value::as_u64).unwrap_or(0);
                        object.insert("revision".into(), json!(revision + 1));
                    }
                }
                *recovered_writer.lock().unwrap() = found;
                Ok(data)
            })
            .map_err(ApiError::from)?;
        Ok(recovered.lock().unwrap().clone())
    }
}

fn to_iso_or_now(now_ms: i64) -> String {
    let iso = to_iso(Some(&json!(now_ms)));
    if iso.is_empty() {
        format_iso(
            Utc.timestamp_millis_opt(now_ms)
                .single()
                .unwrap_or_else(Utc::now),
        )
    } else {
        iso
    }
}

fn rules_get_updated(data: &Value, id: &str) -> Option<Value> {
    data["rules"]
        .as_array()
        .and_then(|rules| rules.iter().find(|rule| rule["id"] == id))
        .cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cron_fields_aliases_and_next_occurrence() {
        let parsed = parse_cron("*/15 9-17 * JAN-MAR MON-FRI").unwrap();
        assert_eq!(parsed.expression, "*/15 9-17 * JAN-MAR MON-FRI");
        assert_eq!(parsed.minute.len(), 4);
        assert_eq!(parsed.hour.len(), 9);
        assert_eq!(parsed.month, HashSet::from([1, 2, 3]));
        assert_eq!(parsed.day_of_week, HashSet::from([1, 2, 3, 4, 5]));
        let base = Utc.with_ymd_and_hms(2026, 1, 5, 8, 0, 0).single().unwrap();
        let next = next_cron_occurrence(&parsed, base, 30).unwrap();
        assert_eq!(
            next,
            Utc.with_ymd_and_hms(2026, 1, 5, 9, 0, 0).single().unwrap()
        );
        assert!(!cron_matches(&parsed, base));
        assert!(cron_matches(&parsed, utc_at(2026, 1, 5, 9, 0).unwrap()));
        let weekly = parse_cron("@weekly").unwrap();
        assert_eq!(weekly.expression, "0 0 * * 0");
        assert_eq!(weekly.day_of_week, HashSet::from([0]));
        assert!(parse_cron("61 * * * *").is_err());
        let near = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).single().unwrap();
        assert!(validate_cron_expression("0 0 31 2 *", near, 1465).is_err());
        assert!(validate_cron_expression("0 0 29 2 *", near, AUTOMATION_CRON_MAX_DAYS).is_ok());
        assert!(validate_cron_expression("0 0 30 2 *", near, 1465).is_err());
    }

    #[test]
    fn normalizes_rules_actions_and_events() {
        let now = Utc
            .with_ymd_and_hms(2026, 1, 1, 0, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis();
        let rule = normalize_rule_input(&json!({
            "name": "nightly", "enabled": true,
            "trigger": {"type": "schedule", "cron": "0 0 * * *"},
            "actions": [
                {"type": "notify", "title": "hi"},
                {"type": "run_script", "projectPath": "/srv/app", "script": "build"},
                {"type": "remote_worker", "command": "echo ok", "role": "build", "sync": true, "projectPath": "/srv/app", "timeoutMs": 5000}
            ]
        }), now).unwrap();
        assert_eq!(rule["name"], "nightly");
        assert_eq!(rule["trigger"]["cron"], "0 0 * * *");
        assert_eq!(
            rule["nextRunAt"],
            json!(to_iso(Some(&json!(now + 86_400_000))))
        );
        assert_eq!(rule["actions"][1]["type"], "run_script");
        assert_eq!(rule["actions"][2]["trigger"], Value::Null);
        assert_eq!(rule["actions"][2]["timeoutMs"], 5000);
        let missing = normalize_rule_input(
            &json!({
                "name": "bad", "trigger": {"type": "event", "event": "task.completed"},
                "actions": [{"type": "notify", "title": "", "body": ""}]
            }),
            now,
        )
        .unwrap_err();
        assert_eq!(
            missing.body.code.as_deref(),
            Some("AUTOMATION_INVALID_ACTION")
        );
        let event = normalize_event(&json!({
            "type": "task.completed", "taskId": "t1", "finishedAt": "done"
        }))
        .unwrap();
        assert_eq!(event_key(&event).unwrap(), "task:t1:done");
        let pr = normalize_event(&json!({
            "type": "pr.updated", "prNumber": 5, "repo": "o/r"
        }))
        .unwrap();
        assert!(event_matches_rule(
            &json!({
                "trigger": {"type": "event", "event": "pr.updated", "filters": {"prNumber": 5}}
            }),
            &pr
        ));
    }

    #[test]
    fn store_crud_filters_runs_and_deliveries() {
        let temp = tempfile::tempdir().unwrap();
        let store = AutomationStore::open(
            temp.path(),
            None,
            AUTOMATION_DEFAULT_RULE_LIMIT,
            AUTOMATION_DEFAULT_RUN_LIMIT,
            AUTOMATION_DEFAULT_DELIVERY_LIMIT,
        )
        .unwrap();
        let now = 1_700_000_000_000i64;
        let rule = store
            .create_rule(
                &json!({
                    "name": "r1", "enabled": true,
                    "trigger": {"type": "event", "event": "task.completed"},
                    "actions": [{"type": "notify", "title": "done"}]
                }),
                now,
            )
            .unwrap();
        assert_eq!(rule["stats"]["runs"], 0);
        let updated = store
            .update_rule(
                rule["id"].as_str().unwrap(),
                &json!({"name": "r2"}),
                now + 1,
            )
            .unwrap();
        assert_eq!(updated["name"], "r2");
        let paused = store
            .set_rule_state(rule["id"].as_str().unwrap(), &json!({"enabled": false}))
            .unwrap()
            .unwrap();
        assert_eq!(paused["enabled"], false);
        let resumed = store
            .set_rule_state(rule["id"].as_str().unwrap(), &json!({"enabled": true}))
            .unwrap()
            .unwrap();
        assert_eq!(resumed["enabled"], true);
        let listed = store.list_rules(Some(true)).unwrap();
        assert_eq!(listed.len(), 1);
        let claim = store
            .claim_delivery(
                "key-1",
                rule["id"].as_str().unwrap(),
                "task.completed",
                "event-1",
                now,
                600_000,
            )
            .unwrap();
        assert_eq!(claim["claimed"], true);
        let second = store
            .claim_delivery(
                "key-1",
                rule["id"].as_str().unwrap(),
                "task.completed",
                "event-1",
                now,
                600_000,
            )
            .unwrap();
        assert_eq!(second["claimed"], false);
        assert_eq!(second["reason"], "in-flight");
        let finished = store
            .finish_delivery("key-1", "done", now + 1, "")
            .unwrap()
            .unwrap();
        assert_eq!(finished["status"], "done");
        assert_eq!(
            store.get_delivery("key-1").unwrap().unwrap()["status"],
            "done"
        );
        let recovered = store.recover_inflight(now + 10, 5).unwrap();
        assert!(recovered.is_empty());
        let run = json!({"ruleId": rule["id"], "status": "ok", "startedAt": to_iso(Some(&json!(now + 2))), "error": ""});
        store.record_run(&run, None, None).unwrap();
        let runs = store
            .list_runs(Some(rule["id"].as_str().unwrap()), None)
            .unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(
            store
                .get_rule(rule["id"].as_str().unwrap())
                .unwrap()
                .unwrap()["stats"]["ok"],
            1
        );
        let removed = store.delete_rule(rule["id"].as_str().unwrap()).unwrap();
        assert_eq!(removed["id"], rule["id"]);
        assert!(store.get_delivery("key-1").unwrap().is_none());
    }
}
