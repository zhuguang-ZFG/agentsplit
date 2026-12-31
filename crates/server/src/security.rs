use crate::{ApiError, AppState};
use axum::{
    extract::{Request, State},
    http::{HeaderValue, Method, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{fs::OpenOptions, io::Write, time::Instant};
use subtle::ConstantTimeEq;

const WS_TOKEN_PROTOCOL_PREFIX: &str = "agentsplit.token.";

fn ws_protocol_token(request: &Request) -> Option<String> {
    for value in request.headers().get_all("sec-websocket-protocol") {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for protocol in raw.split(',') {
            let protocol = protocol.trim();
            let Some(encoded) = protocol.strip_prefix(WS_TOKEN_PROTOCOL_PREFIX) else {
                continue;
            };
            let bytes = crate::github::base64url_decode(encoded)?;
            return String::from_utf8(bytes).ok();
        }
    }
    None
}

pub(crate) async fn guard(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let method = request.method().clone();
    let is_write = !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS);
    let actor = if request
        .headers()
        .get("x-agentsplit-client")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("mcp"))
    {
        "mcp"
    } else {
        "ui"
    };
    let req_id = uuid::Uuid::new_v4().simple().to_string();
    let started = Instant::now();
    let validation = check(&state, &request, is_write, actor);
    let mut response = match validation {
        Ok(()) => next.run(request).await,
        Err(error) => error.into_response(),
    };
    let status = response.status().as_u16();
    let headers = response.headers_mut();
    headers.insert("x-request-id", HeaderValue::from_str(&req_id).unwrap());
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert("content-security-policy", HeaderValue::from_static("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"));
    if path.starts_with("/api/") || path == "/healthz" {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if is_write && path.starts_with("/api/") {
        let home = state.config.home.clone();
        let duration = started.elapsed().as_millis();
        let _ = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            std::fs::create_dir_all(&home)?;
            let mut options = OpenOptions::new();
            options.create(true).read(true).append(true);
            #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
            let mut file = options.open(home.join("audit.jsonl"))?;
            file.lock()?;
            let entry = serde_json::json!({"at":chrono::Utc::now().to_rfc3339(),"reqId":req_id,"actor":actor,
                "method":method.as_str(),"route":path,"status":status,"durationMs":duration});
            writeln!(file, "{entry}")?;
            Ok(())
        }).await;
    }
    response
}

fn equal(left: &str, right: &str) -> bool {
    bool::from(left.as_bytes().ct_eq(right.as_bytes()))
}
fn check(state: &AppState, request: &Request, write: bool, actor: &str) -> Result<(), ApiError> {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| ApiError::new(403, "FORBIDDEN_HOST", "Missing Host header"))?;
    let authority: axum::http::uri::Authority = host
        .parse()
        .map_err(|_| ApiError::new(403, "FORBIDDEN_HOST", "Invalid Host header"))?;
    let host_name = authority.host().trim_matches(['[', ']']);
    let allowed_host = if state.config.host.is_loopback() {
        host_name.eq_ignore_ascii_case("localhost")
            || host_name
                .parse::<std::net::IpAddr>()
                .is_ok_and(|host| host.is_loopback())
    } else {
        host_name == state.config.host.to_string()
    };
    if !allowed_host || authority.port_u16().unwrap_or(80) != state.config.port {
        return Err(ApiError::new(
            403,
            "FORBIDDEN_HOST",
            "Host is not this AgentSplit listener",
        ));
    }
    if let Some(origin) = request.headers().get(header::ORIGIN) {
        let origin = origin
            .to_str()
            .ok()
            .and_then(|origin| url::Url::parse(origin).ok())
            .ok_or_else(|| ApiError::new(403, "FORBIDDEN_ORIGIN", "Invalid Origin"))?;
        if origin.scheme() != "http"
            || origin
                .host_str()
                .map(|value| value.trim_matches(['[', ']']))
                != Some(host_name)
            || origin.port_or_known_default() != Some(state.config.port)
        {
            return Err(ApiError::new(
                403,
                "FORBIDDEN_ORIGIN",
                "Origin is not this AgentSplit listener",
            ));
        }
    }
    let path = request.uri().path();
    if !path.starts_with("/api/") && path != "/ws" {
        return Ok(());
    }
    let authorization = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_string);
    let query_token = if path == "/ws" {
        url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
            .find(|(name, _)| name == "token")
            .map(|(_, value)| value.into_owned())
    } else {
        None
    };
    let protocol_token = if path == "/ws" {
        ws_protocol_token(request)
    } else {
        None
    };
    let token = authorization.or(query_token).unwrap_or_default();
    if !state.config.token.is_empty() {
        let full_match = equal(&token, &state.config.token)
            || protocol_token
                .as_deref()
                .is_some_and(|value| equal(value, &state.config.token));
        if !full_match {
            let read_match = state.config.read_token.as_ref().is_some_and(|read| {
                equal(&token, read)
                    || protocol_token
                        .as_deref()
                        .is_some_and(|value| equal(value, read))
            });
            if read_match {
                if write || path == "/ws" {
                    return Err(ApiError::new(403, "INSUFFICIENT_SCOPE", "令牌权限不足"));
                }
            } else {
                return Err(ApiError::new(401, "UNAUTHORIZED", "需要有效的访问令牌"));
            }
        }
    }
    if actor == "mcp" && write {
        let mut limits = state.write_limits.lock().unwrap();
        let (start, count) = limits.entry("mcp".into()).or_insert((Instant::now(), 0));
        if start.elapsed().as_secs() >= 60 {
            *start = Instant::now();
            *count = 0;
        }
        if *count >= 120 {
            return Err(ApiError::new(
                429,
                "WRITE_RATE_LIMITED",
                "MCP 写请求过于频繁",
            ));
        }
        *count += 1;
    }
    Ok(())
}
