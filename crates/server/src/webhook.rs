//! Webhook URL validation, payload formatting, DNS-pinned delivery and outbox routes.
use crate::{
    ApiError, ApiResult, AppState,
    routes::Output,
    task_execution::{js_string, js_truthy},
    webhook_outbox,
};
use axum::{
    Json,
    http::{Method, StatusCode},
};
use serde_json::{Map, Value, json};
use std::{
    net::{IpAddr, Ipv6Addr, SocketAddr},
    time::Duration,
};

const WEBHOOK_TIMEOUT_MS: u64 = 5000;

fn normalize_host(hostname: &str) -> String {
    hostname
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_lowercase()
}

fn is_loopback_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.octets()[0] == 127,
        IpAddr::V6(v6) => {
            v6 == Ipv6Addr::LOCALHOST
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| is_loopback_address(IpAddr::V4(mapped)))
        }
    }
}

fn is_private_or_reserved(ip: IpAddr) -> bool {
    if is_loopback_address(ip) {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, d] = v4.octets();
            let _ = (c, d);
            if a == 0 || a == 10 || a == 127 {
                return true;
            }
            if a == 100 && (64..=127).contains(&b) {
                return true;
            }
            if a == 169 && b == 254 {
                return true;
            }
            if a == 172 && (16..=31).contains(&b) {
                return true;
            }
            if a == 192 && (b == 168 || b == 0) {
                return true;
            }
            if a == 198 && (b == 18 || b == 19) {
                return true;
            }
            a >= 224
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_reserved(IpAddr::V4(mapped));
            }
            let segments = v6.segments();
            if v6 == Ipv6Addr::UNSPECIFIED || v6 == Ipv6Addr::LOCALHOST {
                return true;
            }
            let first = segments[0];
            if (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || (first & 0xff00) == 0xff00
            {
                return true;
            }
            if segments[0] == 0x0064
                && segments[1] == 0xff9b
                && segments[2..6].iter().all(|segment| *segment == 0)
            {
                return true;
            }
            segments[0] == 0x2001 && segments[1] == 0x0db8
        }
    }
}

fn is_loopback_host(hostname: &str) -> bool {
    let host = normalize_host(hostname);
    if host == "localhost" {
        return true;
    }
    host.parse::<IpAddr>().is_ok_and(is_loopback_address)
}

fn is_blocked_webhook_host(hostname: &str) -> bool {
    let host = normalize_host(hostname);
    if host.is_empty() {
        return true;
    }
    if matches!(
        host.as_str(),
        "metadata.google.internal" | "metadata" | "instance-data"
    ) {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return is_private_or_reserved(ip) && !is_loopback_address(ip);
    }
    false
}

/// Validate a webhook URL value (undefined/null/empty string → empty URL).
pub(crate) fn validate_webhook_url(raw: Option<&Value>) -> Result<String, String> {
    match raw {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => validate_webhook_url_str(text),
        Some(_) => Err("Webhook URL 必须是字符串".to_string()),
    }
}

pub(crate) fn validate_webhook_url_str(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Ok(String::new());
    }
    let text = raw.trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.encode_utf16().count() > 2048 {
        return Err("Webhook URL 过长（最多 2048 字符）".to_string());
    }
    if text.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("Webhook URL 不能包含空白或控制字符".to_string());
    }
    let parsed = url::Url::parse(text).map_err(|_| "Webhook URL 格式不合法".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("Webhook 仅支持 https 或本机回环 http 地址".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Webhook URL 不能包含用户名或密码".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("Webhook 不能指向云元数据、内网、回环或链路本地地址".to_string());
    };
    if is_blocked_webhook_host(host) {
        return Err("Webhook 不能指向云元数据、内网、回环或链路本地地址".to_string());
    }
    if scheme == "http" && !is_loopback_host(host) {
        return Err("非本机地址的 Webhook 必须使用 https".to_string());
    }
    Ok(text.to_string())
}

pub(crate) fn normalize_webhook_format(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("json") => "json",
        Some("feishu") => "feishu",
        Some("dingtalk") => "dingtalk",
        Some("slack") => "slack",
        Some("ntfy") => "ntfy",
        _ => "auto",
    }
}

struct WebhookConfig {
    enabled: bool,
    url: String,
    format: &'static str,
    timeout_ms: u64,
}

fn to_number(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    let parsed = match value {
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            if text.is_empty() {
                0.0
            } else {
                text.trim().parse::<f64>().ok()?
            }
        }
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}

fn normalize_webhook_config(raw: &Value) -> WebhookConfig {
    let empty = json!({});
    let input = if raw.is_object() { raw } else { &empty };
    let url_value = input
        .get("webhookUrl")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("url"));
    let url = validate_webhook_url(url_value).unwrap_or_default();
    let enabled = input.get("webhookEnabled") == Some(&Value::Bool(true))
        || input.get("enabled") == Some(&Value::Bool(true));
    let format_value = input
        .get("webhookFormat")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("format"));
    let format = normalize_webhook_format(format_value);
    let timeout_value = input
        .get("webhookTimeoutMs")
        .filter(|value| !value.is_null())
        .or_else(|| input.get("timeoutMs"));
    let timeout_ms = match to_number(timeout_value) {
        Some(number) => (number.round() as i64).clamp(1000, 15000) as u64,
        None => WEBHOOK_TIMEOUT_MS,
    };
    WebhookConfig {
        enabled,
        url,
        format,
        timeout_ms,
    }
}

pub(crate) fn detect_webhook_format(url: &str, format: Option<&Value>) -> &'static str {
    let chosen = normalize_webhook_format(format);
    if chosen != "auto" {
        return chosen;
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return "json";
    };
    let host = parsed.host_str().unwrap_or("").to_lowercase();
    if host == "open.feishu.cn" || host == "open.larksuite.com" || host.ends_with(".feishu.cn") {
        return "feishu";
    }
    if host == "oapi.dingtalk.com" || host.ends_with(".dingtalk.com") {
        return "dingtalk";
    }
    if host == "hooks.slack.com" || host == "hooks.slack-gov.com" {
        return "slack";
    }
    if host == "ntfy.sh" || host.starts_with("ntfy.") || host.contains("ntfy") {
        return "ntfy";
    }
    "json"
}

fn event_label(event_type: &str) -> &'static str {
    match event_type {
        "waiting_input" => "等待输入",
        "agent_idle" => "任务完成 / 空闲",
        "pane_exited" => "窗格退出",
        "command_done" => "命令完成",
        "test" => "测试通知",
        _ => "通知",
    }
}

fn truthy_string(value: Option<&Value>) -> String {
    value
        .filter(|value| js_truthy(value))
        .and_then(|value| js_string(Some(value)))
        .unwrap_or_default()
}

fn integer_value(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    if let Some(number) = value.as_i64() {
        return Some(number);
    }
    if let Some(number) = value.as_u64() {
        return i64::try_from(number).ok();
    }
    value
        .as_f64()
        .filter(|number| number.is_finite() && number.fract() == 0.0)
        .map(|number| number as i64)
}

fn encode_header_safe(value: &str) -> String {
    let text: String = value
        .chars()
        .map(|ch| if (' '..='~').contains(&ch) { ch } else { '?' })
        .take(120)
        .collect();
    if text.is_empty() {
        "AgentSplit".to_string()
    } else {
        text
    }
}

fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn build_webhook_request(
    event: &Value,
    format: &str,
) -> (Vec<(String, String)>, String) {
    let event_type = truthy_string(event.get("type"));
    let title_raw = match event.get("title") {
        Some(value) if js_truthy(value) => js_string(Some(value)).unwrap_or_default(),
        _ => format!("AgentSplit · {}", event_label(&event_type)),
    };
    let title: String = title_raw.chars().take(160).collect();
    let body: String = truthy_string(event.get("body"))
        .chars()
        .take(1000)
        .collect();
    let mut meta_parts: Vec<String> = Vec::new();
    let pane_title = truthy_string(event.get("paneTitle"));
    if !pane_title.is_empty() {
        meta_parts.push(format!("窗格：{pane_title}"));
    }
    let agent = truthy_string(event.get("agent"));
    if !agent.is_empty() {
        meta_parts.push(format!("Agent：{agent}"));
    }
    let project_path = truthy_string(event.get("projectPath"));
    if !project_path.is_empty() {
        meta_parts.push(format!("工程：{project_path}"));
    }
    if let Some(exit_code) = integer_value(event.get("exitCode")) {
        meta_parts.push(format!("退出码：{exit_code}"));
    }
    let meta = meta_parts.join(" · ");
    let mut lines: Vec<&str> = Vec::new();
    if !title.is_empty() {
        lines.push(&title);
    }
    if !body.is_empty() {
        lines.push(&body);
    }
    if !meta.is_empty() {
        lines.push(&meta);
    }
    let text = lines.join("\n");
    let content_type = "application/json; charset=utf-8";
    match format {
        "feishu" => (
            vec![("Content-Type".into(), content_type.into())],
            serde_json::to_string(&json!({"msg_type": "text", "content": {"text": text}}))
                .unwrap_or_default(),
        ),
        "dingtalk" => (
            vec![("Content-Type".into(), content_type.into())],
            serde_json::to_string(&json!({"msgtype": "text", "text": {"content": text}}))
                .unwrap_or_default(),
        ),
        "slack" => (
            vec![("Content-Type".into(), content_type.into())],
            serde_json::to_string(&json!({"text": text})).unwrap_or_default(),
        ),
        "ntfy" => {
            let tags = match event_type.as_str() {
                "waiting_input" => "bell",
                "pane_exited" => "warning",
                _ => "white_check_mark",
            };
            let mut parts: Vec<&str> = Vec::new();
            if !body.is_empty() {
                parts.push(&body);
            }
            if !meta.is_empty() {
                parts.push(&meta);
            }
            let body_text = if parts.is_empty() {
                title.clone()
            } else {
                parts.join("\n")
            };
            (
                vec![
                    ("Content-Type".into(), "text/plain; charset=utf-8".into()),
                    ("Title".into(), encode_header_safe(&title)),
                    ("Tags".into(), tags.into()),
                ],
                body_text,
            )
        }
        _ => {
            let or_null = |key: &str| {
                event
                    .get(key)
                    .filter(|value| js_truthy(value))
                    .cloned()
                    .unwrap_or(Value::Null)
            };
            let timestamp = event
                .get("timestamp")
                .filter(|value| js_truthy(value))
                .and_then(|value| js_string(Some(value)))
                .unwrap_or_else(iso_now);
            let event_name: String = if event_type.is_empty() {
                "notification".to_string()
            } else {
                event_type.clone()
            }
            .chars()
            .take(60)
            .collect();
            let payload = json!({
                "source": "AgentSplit",
                "event": event_name,
                "eventLabel": event_label(&event_type),
                "title": title,
                "body": body,
                "text": text,
                "paneId": or_null("paneId"),
                "paneTitle": or_null("paneTitle"),
                "agent": or_null("agent"),
                "projectPath": or_null("projectPath"),
                "cwd": or_null("cwd"),
                "exitCode": integer_value(event.get("exitCode")).map(|value| json!(value)).unwrap_or(Value::Null),
                "timestamp": timestamp,
            });
            (
                vec![("Content-Type".into(), content_type.into())],
                serde_json::to_string(&payload).unwrap_or_default(),
            )
        }
    }
}

fn address_family(ip: IpAddr) -> u8 {
    match ip {
        IpAddr::V4(_) => 4,
        IpAddr::V6(_) => 6,
    }
}

async fn resolve_webhook_addresses(url: &url::Url) -> Result<Vec<(IpAddr, u8)>, String> {
    let Some(host) = url.host_str() else {
        return Err("Webhook 地址缺少主机名".to_string());
    };
    let normalized = normalize_host(host);
    if normalized.is_empty() {
        return Err("Webhook 地址缺少主机名".to_string());
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        if is_loopback_address(ip) {
            return Ok(vec![(ip, address_family(ip))]);
        }
        if is_private_or_reserved(ip) {
            return Err("Webhook 不能指向内网、回环或保留地址".to_string());
        }
        return Ok(vec![(ip, address_family(ip))]);
    }
    let port = url.port_or_known_default().unwrap_or_default();
    let resolved = tokio::net::lookup_host((normalized.as_str(), port))
        .await
        .map_err(|error| format!("无法解析 Webhook 主机：{error}"))?;
    let mut addresses: Vec<(IpAddr, u8)> = Vec::new();
    for socket in resolved {
        let ip = socket.ip();
        if !addresses.iter().any(|(existing, _)| *existing == ip) {
            addresses.push((ip, address_family(ip)));
        }
    }
    if addresses.is_empty() {
        return Err("Webhook 主机没有可用地址".to_string());
    }
    if is_loopback_host(host) {
        if !addresses.iter().all(|(ip, _)| is_loopback_address(*ip)) {
            return Err("Webhook 主机解析到非回环地址，已拒绝".to_string());
        }
        return Ok(addresses);
    }
    if addresses.iter().any(|(ip, _)| is_private_or_reserved(*ip)) {
        return Err("Webhook 主机解析到内网、回环或保留地址，已拒绝".to_string());
    }
    Ok(addresses)
}

async fn post_webhook_request(
    url: &str,
    parsed: &url::Url,
    headers: &[(String, String)],
    body: &str,
    addresses: &[(IpAddr, u8)],
    limit_ms: u64,
) -> Result<u16, Option<String>> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(limit_ms));
    let host = normalize_host(parsed.host_str().unwrap_or(""));
    if host.parse::<IpAddr>().is_err() {
        let port = parsed.port_or_known_default().unwrap_or_default();
        let (ip, _) = addresses[0];
        builder = builder.resolve(&host, SocketAddr::new(ip, port));
    }
    let client = builder.build().map_err(|error| Some(error.to_string()))?;
    let mut request = client.post(url).body(body.to_string());
    for (key, value) in headers {
        request = request.header(key.as_str(), value.as_str());
    }
    match request.send().await {
        Ok(response) => Ok(response.status().as_u16()),
        Err(error) => {
            if error.is_timeout() {
                Err(None)
            } else {
                Err(Some(error.to_string()))
            }
        }
    }
}

/// Send one webhook event. Never fails; returns a structured result object.
pub(crate) async fn send_webhook(
    config: &Value,
    event: &Value,
    timeout_override_ms: Option<f64>,
) -> Value {
    let normalized = normalize_webhook_config(config);
    if !normalized.enabled {
        return json!({"ok": false, "skipped": true, "reason": "disabled"});
    }
    if normalized.url.is_empty() {
        return json!({"ok": false, "skipped": true, "reason": "no-url"});
    }
    let checked = match validate_webhook_url_str(&normalized.url) {
        Ok(url) => url,
        Err(reason) => return json!({"ok": false, "error": reason}),
    };
    let Ok(parsed) = url::Url::parse(&checked) else {
        return json!({"ok": false, "error": "Webhook URL 格式不合法"});
    };
    let format = detect_webhook_format(&checked, Some(&json!(normalized.format)));
    let (headers, body) = build_webhook_request(event, format);
    let limit = timeout_override_ms
        .filter(|value| value.is_finite() && *value != 0.0)
        .unwrap_or(normalized.timeout_ms as f64)
        .clamp(500.0, 15000.0) as u64;
    let deadline = Duration::from_millis(limit);
    let addresses = match tokio::time::timeout(deadline, resolve_webhook_addresses(&parsed)).await {
        Ok(Ok(addresses)) => addresses,
        Ok(Err(reason)) => return json!({"ok": false, "error": reason}),
        Err(_) => {
            return json!({
                "ok": false,
                "format": format,
                "error": format!("Webhook 请求超时（{limit}ms）"),
            });
        }
    };
    match post_webhook_request(&checked, &parsed, &headers, &body, &addresses, limit).await {
        Ok(status) => {
            if (300..400).contains(&status) {
                json!({"ok": false, "status": status, "format": format, "error": "Webhook 返回重定向，已拒绝跟随"})
            } else if !(200..300).contains(&status) {
                json!({"ok": false, "status": status, "format": format, "error": format!("Webhook 响应 HTTP {status}")})
            } else {
                json!({"ok": true, "status": status, "format": format})
            }
        }
        Err(None) => json!({
            "ok": false,
            "format": format,
            "error": format!("Webhook 请求超时（{limit}ms）"),
        }),
        Err(Some(error)) => json!({"ok": false, "format": format, "error": error}),
    }
}

fn merge(target: &mut Value, patch: &Value) {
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

async fn read_settings(state: &AppState) -> ApiResult<Value> {
    let _guard = state.settings_lock.lock().await;
    let defaults: Value =
        serde_json::from_str(include_str!("../data/settings.json")).unwrap_or_else(|_| json!({}));
    let mut stored = state.read_store("settings.json", defaults.clone()).await?;
    crate::settings::resolve_settings_webhook(&state.config.home, &mut stored, false).await?;
    let mut merged = defaults;
    merge(&mut merged, &stored);
    Ok(merged)
}

fn outbox_summary(entries: Vec<Value>) -> Value {
    let pending = entries
        .iter()
        .filter(|entry| entry["state"] == "pending")
        .count();
    let dead = entries
        .iter()
        .filter(|entry| entry["state"] == "dead")
        .count();
    json!({"entries": entries, "pending": pending, "dead": dead})
}

fn status_output(status: u16, value: Value) -> Output {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(value),
    )
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    _query: &crate::routes::Query,
    body: &Value,
) -> ApiResult<Output> {
    let home = state.config.home.clone();
    match path {
        "/api/webhook/outbox" => match method.as_str() {
            "GET" => {
                let entries =
                    tokio::task::spawn_blocking(move || webhook_outbox::list_entries(&home))
                        .await?;
                Ok(status_output(200, outbox_summary(entries)))
            }
            "POST" => {
                let action = body
                    .get("action")
                    .filter(|value| js_truthy(value))
                    .and_then(|value| js_string(Some(value)))
                    .unwrap_or_else(|| "drain".into());
                match action.as_str() {
                    "drain" => {
                        let settings = read_settings(state).await?;
                        let home_drain = home.clone();
                        let result = webhook_outbox::drain_with(&home_drain, &settings).await;
                        let home_list = home.clone();
                        let entries = tokio::task::spawn_blocking(move || {
                            webhook_outbox::list_entries(&home_list)
                        })
                        .await?;
                        let summary = outbox_summary(entries);
                        let mut response = Map::new();
                        if let Value::Object(result) = result {
                            for (key, value) in result {
                                response.insert(key, value);
                            }
                        }
                        if let Value::Object(summary) = summary {
                            for (key, value) in summary {
                                response.insert(key, value);
                            }
                        }
                        Ok(status_output(200, Value::Object(response)))
                    }
                    "retry" => {
                        let id = match body.get("id").and_then(Value::as_str) {
                            Some(id) if !id.trim().is_empty() => id.trim().to_string(),
                            _ => {
                                return Err(ApiError::new(
                                    400,
                                    "OUTBOX_ID_REQUIRED",
                                    "retry 需要条目 id",
                                ));
                            }
                        };
                        let home_retry = home.clone();
                        let result = tokio::task::spawn_blocking(move || {
                            webhook_outbox::retry(&home_retry, &id)
                        })
                        .await??;
                        let home_list = home.clone();
                        let entries = tokio::task::spawn_blocking(move || {
                            webhook_outbox::list_entries(&home_list)
                        })
                        .await?;
                        let retried = result["retried"] == true;
                        let mut response = Map::new();
                        if let Value::Object(result) = result {
                            for (key, value) in result {
                                response.insert(key, value);
                            }
                        }
                        response.insert("entries".into(), Value::Array(entries));
                        Ok(status_output(
                            if retried { 200 } else { 404 },
                            Value::Object(response),
                        ))
                    }
                    "purge-dead" => {
                        let home_purge = home.clone();
                        let result = tokio::task::spawn_blocking(move || {
                            webhook_outbox::purge_dead(&home_purge)
                        })
                        .await??;
                        let home_list = home.clone();
                        let entries = tokio::task::spawn_blocking(move || {
                            webhook_outbox::list_entries(&home_list)
                        })
                        .await?;
                        let removed = result["removed"].clone();
                        Ok(status_output(
                            200,
                            json!({"removed": removed, "entries": entries}),
                        ))
                    }
                    _ => Err(ApiError::new(
                        400,
                        "INVALID_OUTBOX_ACTION",
                        "不支持的 outbox 操作",
                    )),
                }
            }
            _ => Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")),
        },
        "/api/webhook/test" => {
            if *method != Method::POST {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
            }
            let current = read_settings(state).await?;
            let candidate_value = match body.get("url").and_then(Value::as_str) {
                Some(url) if !url.trim().is_empty() => json!(url),
                _ => current.get("webhookUrl").cloned().unwrap_or(Value::Null),
            };
            let checked = validate_webhook_url(Some(&candidate_value))
                .map_err(|reason| ApiError::new(400, "INVALID_WEBHOOK_URL", reason))?;
            if checked.is_empty() {
                return Err(ApiError::new(
                    400,
                    "WEBHOOK_URL_REQUIRED",
                    "请先填写 Webhook URL",
                ));
            }
            let format_value = body
                .get("format")
                .filter(|value| js_truthy(value))
                .cloned()
                .or_else(|| current.get("webhookFormat").cloned())
                .unwrap_or_else(|| json!("auto"));
            let config = json!({
                "webhookEnabled": true,
                "webhookUrl": checked,
                "webhookFormat": format_value,
            });
            let event = json!({
                "type": "test",
                "title": "AgentSplit 测试通知",
                "body": "这是一条来自 AgentSplit 的测试 Webhook 通知。",
            });
            let result = send_webhook(&config, &event, None).await;
            let status = if result["ok"] == true { 200 } else { 502 };
            Ok(status_output(status, result))
        }
        _ => Err(ApiError::not_found()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn validates_webhook_urls_and_formats() {
        assert_eq!(validate_webhook_url(None).unwrap(), "");
        assert_eq!(validate_webhook_url(Some(&json!(""))).unwrap(), "");
        assert_eq!(validate_webhook_url(Some(&json!("   "))).unwrap(), "");
        assert_eq!(
            validate_webhook_url(Some(&json!("http://127.0.0.1:8080/hook?x=1"))).unwrap(),
            "http://127.0.0.1:8080/hook?x=1"
        );
        assert_eq!(
            validate_webhook_url(Some(&json!("http://localhost/hook"))).unwrap(),
            "http://localhost/hook"
        );
        assert_eq!(
            validate_webhook_url(Some(&json!("http://[::1]:9000/hook"))).unwrap(),
            "http://[::1]:9000/hook"
        );
        assert_eq!(
            validate_webhook_url(Some(&json!("https://hooks.slack.com/services/T/B/X"))).unwrap(),
            "https://hooks.slack.com/services/T/B/X"
        );
        for (value, expected) in [
            (json!(123), "Webhook URL 必须是字符串"),
            (
                json!("ftp://example.com/x"),
                "Webhook 仅支持 https 或本机回环 http 地址",
            ),
            (
                json!("http://example.com/x"),
                "非本机地址的 Webhook 必须使用 https",
            ),
            (
                json!("https://user:pass@example.com/x"),
                "Webhook URL 不能包含用户名或密码",
            ),
            (
                json!("https://169.254.169.254/latest"),
                "Webhook 不能指向云元数据、内网、回环或链路本地地址",
            ),
            (
                json!("https://10.0.0.5/hook"),
                "Webhook 不能指向云元数据、内网、回环或链路本地地址",
            ),
            (
                json!("https://metadata.google.internal/x"),
                "Webhook 不能指向云元数据、内网、回环或链路本地地址",
            ),
            (
                json!("https://example.com/a b"),
                "Webhook URL 不能包含空白或控制字符",
            ),
        ] {
            assert_eq!(
                validate_webhook_url(Some(&value)).unwrap_err(),
                expected,
                "{value}"
            );
        }
        let long = format!("https://example.com/{}", "a".repeat(2100));
        assert_eq!(
            validate_webhook_url(Some(&json!(long))).unwrap_err(),
            "Webhook URL 过长（最多 2048 字符）"
        );
        assert_eq!(
            validate_webhook_url(Some(&json!("not-a-url"))).unwrap_err(),
            "Webhook URL 格式不合法"
        );

        assert_eq!(normalize_webhook_format(Some(&json!("slack"))), "slack");
        assert_eq!(normalize_webhook_format(Some(&json!("bogus"))), "auto");
        assert_eq!(normalize_webhook_format(None), "auto");
        assert_eq!(
            detect_webhook_format("https://open.feishu.cn/open-apis/bot/v2/hook/x", None),
            "feishu"
        );
        assert_eq!(
            detect_webhook_format("https://oapi.dingtalk.com/robot/send?access_token=x", None),
            "dingtalk"
        );
        assert_eq!(
            detect_webhook_format("https://hooks.slack.com/services/x", None),
            "slack"
        );
        assert_eq!(detect_webhook_format("https://ntfy.sh/topic", None), "ntfy");
        assert_eq!(
            detect_webhook_format("https://example.com/hook", Some(&json!("dingtalk"))),
            "dingtalk"
        );
        assert_eq!(
            detect_webhook_format("https://example.com/hook", None),
            "json"
        );
    }

    #[test]
    fn builds_webhook_payloads_for_each_format() {
        let event = json!({
            "type": "test",
            "title": "AgentSplit 测试通知",
            "body": "这是一条测试通知。",
        });
        let (headers, body) = build_webhook_request(&event, "json");
        assert_eq!(headers[0].1, "application/json; charset=utf-8");
        let payload: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(payload["source"], "AgentSplit");
        assert_eq!(payload["event"], "test");
        assert_eq!(payload["eventLabel"], "测试通知");
        assert_eq!(payload["title"], "AgentSplit 测试通知");
        assert_eq!(payload["body"], "这是一条测试通知。");
        assert_eq!(payload["text"], "AgentSplit 测试通知\n这是一条测试通知。");
        assert_eq!(payload["paneId"], Value::Null);

        let (_, feishu) = build_webhook_request(&event, "feishu");
        let feishu: Value = serde_json::from_str(&feishu).unwrap();
        assert_eq!(feishu["msg_type"], "text");
        assert_eq!(feishu["content"]["text"], payload["text"]);

        let (_, dingtalk) = build_webhook_request(&event, "dingtalk");
        let dingtalk: Value = serde_json::from_str(&dingtalk).unwrap();
        assert_eq!(dingtalk["msgtype"], "text");
        assert_eq!(dingtalk["text"]["content"], payload["text"]);

        let (_, slack) = build_webhook_request(&event, "slack");
        assert_eq!(
            serde_json::from_str::<Value>(&slack).unwrap()["text"],
            payload["text"]
        );

        let event_meta = json!({
            "type": "pane_exited",
            "title": "窗格退出",
            "body": "shell exited",
            "paneTitle": "项目 A",
            "agent": "Claude Code",
            "projectPath": "D:/repo",
            "exitCode": 0,
        });
        let (headers, ntfy) = build_webhook_request(&event_meta, "ntfy");
        assert_eq!(headers[0].1, "text/plain; charset=utf-8");
        let title_header = headers.iter().find(|(key, _)| key == "Title").unwrap();
        assert_eq!(title_header.1, "????");
        let tags = headers.iter().find(|(key, _)| key == "Tags").unwrap();
        assert_eq!(tags.1, "warning");
        assert!(ntfy.contains(
            "shell exited\n窗格：项目 A · Agent：Claude Code · 工程：D:/repo · 退出码：0"
        ));

        let (_, plain_json) = build_webhook_request(&event_meta, "json");
        let parsed: Value = serde_json::from_str(&plain_json).unwrap();
        assert_eq!(parsed["exitCode"], 0);
        assert_eq!(parsed["paneTitle"], "项目 A");
        assert_eq!(parsed["projectPath"], "D:/repo");
    }

    #[tokio::test]
    async fn sends_to_loopback_and_rejects_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buffer = [0u8; 8192];
                let read = socket.read(&mut buffer).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]);
                let response = if request.starts_with("POST /redirect") {
                    "HTTP/1.1 302 Found\r\nLocation: http://example.com/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else if request.starts_with("POST /fail") {
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                };
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        let event = json!({"type": "test", "title": "t", "body": "b"});
        let config = json!({
            "webhookEnabled": true,
            "webhookUrl": format!("http://{addr}/hook"),
            "webhookFormat": "json",
        });
        let ok = send_webhook(&config, &event, None).await;
        assert_eq!(ok["ok"], true, "{ok}");
        assert_eq!(ok["status"], 200);
        assert_eq!(ok["format"], "json");

        let redirect_config = json!({
            "webhookEnabled": true,
            "webhookUrl": format!("http://{addr}/redirect"),
        });
        let redirect = send_webhook(&redirect_config, &event, None).await;
        assert_eq!(redirect["ok"], false);
        assert_eq!(redirect["status"], 302);
        assert_eq!(redirect["error"], "Webhook 返回重定向，已拒绝跟随");

        let fail_config = json!({
            "webhookEnabled": true,
            "webhookUrl": format!("http://{addr}/fail"),
        });
        let fail = send_webhook(&fail_config, &event, None).await;
        assert_eq!(fail["ok"], false);
        assert_eq!(fail["status"], 500);
        assert_eq!(fail["error"], "Webhook 响应 HTTP 500");

        let disabled = send_webhook(&json!({"webhookEnabled": false}), &event, None).await;
        assert_eq!(disabled["skipped"], true);
        assert_eq!(disabled["reason"], "disabled");
        let no_url = send_webhook(
            &json!({"webhookEnabled": true, "webhookUrl": ""}),
            &event,
            None,
        )
        .await;
        assert_eq!(no_url["reason"], "no-url");

        // Outbox drain delivers a due entry using the supplied config and removes it.
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("webhook-outbox.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "revision": 1,
                "entries": [{
                    "id": "whk_deliver",
                    "event": {"type": "test", "title": "outbox"},
                    "enqueuedAt": 1,
                    "attempts": 0,
                    "maxAttempts": 3,
                    "nextAttemptAt": 1,
                    "state": "pending",
                }],
            }))
            .unwrap(),
        )
        .unwrap();
        let drained = webhook_outbox::drain_with(&home, &config).await;
        assert_eq!(drained["processed"], 1, "{drained}");
        assert_eq!(drained["delivered"], 1, "{drained}");
        assert!(webhook_outbox::list_entries(&home).is_empty());
    }

    #[test]
    fn host_and_private_address_rules() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("LOCALHOST."));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("::ffff:127.0.0.1"));
        assert!(!is_loopback_host("example.com"));
        assert!(is_private_or_reserved("10.1.2.3".parse().unwrap()));
        assert!(is_private_or_reserved("172.16.0.1".parse().unwrap()));
        assert!(is_private_or_reserved("192.168.1.1".parse().unwrap()));
        assert!(is_private_or_reserved("169.254.169.254".parse().unwrap()));
        assert!(is_private_or_reserved("100.64.1.1".parse().unwrap()));
        assert!(is_private_or_reserved("::1".parse().unwrap()));
        assert!(is_private_or_reserved("fd00::1".parse().unwrap()));
        assert!(is_private_or_reserved("fe80::1".parse().unwrap()));
        assert!(!is_private_or_reserved("8.8.8.8".parse().unwrap()));
        assert!(!is_private_or_reserved(IpAddr::V4(Ipv4Addr::new(
            8, 8, 4, 4
        ))));
    }
}
