use crate::{ApiError, AppState};
use axum::{
    extract::{Request, State},
    http::{HeaderValue, Method, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    collections::{HashMap, VecDeque},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

const WS_TOKEN_PROTOCOL_PREFIX: &str = "agentsplit.token.";

pub(crate) struct McpWriteLimits {
    rate: usize,
    windows: HashMap<String, VecDeque<Instant>>,
}

impl McpWriteLimits {
    pub(crate) fn new(env: &HashMap<String, String>) -> Self {
        let rate = env
            .get("AGENTSPLIT_MCP_WRITE_RATE")
            .filter(|s| !s.is_empty())
            .and_then(|s| crate::settings::parse_number_text(s))
            .filter(|rate| *rate >= 0.0)
            .unwrap_or(120.0) as usize;
        Self {
            rate,
            windows: HashMap::new(),
        }
    }

    fn admit(&mut self, project: Option<&str>) -> Result<(), ApiError> {
        const WINDOW: Duration = Duration::from_secs(60);
        const MAX_BUCKETS: usize = 500;
        if self.rate == 0 {
            return Ok(());
        }
        let key = project.unwrap_or("global").to_lowercase();
        let denied = || ApiError::new(429, "WRITE_RATE_LIMITED", "MCP 写操作过于频繁，请稍后再试");
        let now = Instant::now();
        if self.windows.len() >= MAX_BUCKETS && !self.windows.contains_key(&key) {
            // Never evict a live window to make room for a new client-supplied key.
            self.windows.retain(|_, times| {
                times
                    .back()
                    .is_some_and(|last| now.duration_since(*last) < WINDOW)
            });
            if self.windows.len() >= MAX_BUCKETS {
                return Err(denied());
            }
        }
        let times = self.windows.entry(key).or_default();
        while times
            .front()
            .is_some_and(|at| now.duration_since(*at) >= WINDOW)
        {
            times.pop_front();
        }
        if times.len() >= self.rate {
            return Err(denied());
        }
        times.push_back(now);
        Ok(())
    }
}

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

pub(crate) async fn guard(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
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
    let req_id = format!("r-{:08x}", uuid::Uuid::new_v4().as_fields().0);
    let started = Instant::now();
    let audit = is_write && path.starts_with("/api/");
    let mut project = None;
    if path.starts_with("/api/")
        && let Some(raw) = request.uri().query()
    {
        let mut query = crate::routes::Query::new();
        for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
            // URLSearchParams.get uses the first occurrence, even if it is empty.
            query
                .entry(key.into_owned())
                .or_insert_with(|| value.into_owned());
        }
        if audit {
            project = ["path", "projectPath"]
                .into_iter()
                .filter_map(|key| query.get(key))
                .find(|path| !path.is_empty())
                .cloned();
        }
        request.extensions_mut().insert(query);
    }
    let access = check(&state, &request, is_write).and_then(|()| {
        if audit && actor == "mcp" {
            state
                .write_limits
                .lock()
                .unwrap()
                .admit(project.as_deref())?;
        }
        Ok(())
    });
    let (mut response, actor) = match access {
        Ok(()) => (next.run(request).await, actor),
        Err(error) if error.body.code.as_deref() == Some("INSUFFICIENT_SCOPE") => {
            (error.into_response(), "read")
        }
        Err(error) => (error.into_response(), actor),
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
    if audit {
        crate::audit::append(
            &state,
            serde_json::json!({
                "reqId": req_id, "actor": actor, "method": method.as_str(), "route": path,
                "project": project, "target": path,
                "status": status, "durationMs": started.elapsed().as_millis(),
            }),
        )
        .await;
    }
    response
}

fn equal(left: &str, right: &str) -> bool {
    bool::from(left.as_bytes().ct_eq(right.as_bytes()))
}
fn check(state: &AppState, request: &Request, write: bool) -> Result<(), ApiError> {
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
        host_name.parse::<std::net::IpAddr>().is_ok_and(|host| {
            host == state.config.host || host == state.config.client_address().ip()
        })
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
    Ok(())
}
