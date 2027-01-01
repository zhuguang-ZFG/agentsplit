//! Magpie gateway lifecycle manager: status probing, start/stop and logs.
use crate::magpie_cli::{
    parse_magpie_models, read_bundled_version, redact_magpie_log_line, resolve_magpie_executable,
    resolve_magpie_url,
};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::Mutex,
};

const DEFAULT_URL: &str = "http://127.0.0.1:3425";
const LOG_LIMIT: usize = 400;
const MAX_LOG_BYTES: u64 = 1024 * 1024;
const PROBE_TIMEOUT_MS: u64 = 1500;
const PROBE_CACHE_MS: u64 = 800;
const DEFAULT_TIMEOUT_MS: u64 = 12_000;

static WEB_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)magpie web on (https?://\S+)").expect("magpie web url"));

fn env_value(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}

fn explicit_api_key() -> String {
    for key in ["AGENTSPLIT_MAGPIE_KEY", "MAGPIE_API_KEY", "MAGPIE_KEY"] {
        if let Some(value) = env_value(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn resolve_api_key() -> String {
    let env: HashMap<String, String> = std::env::vars().collect();
    resolve_api_key_for(&env)
}

pub(crate) fn resolve_api_key_for(env: &HashMap<String, String>) -> String {
    for key in ["AGENTSPLIT_MAGPIE_KEY", "MAGPIE_API_KEY", "MAGPIE_KEY"] {
        if let Some(value) = env.get(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(config) = env.get("MAGPIE_CONFIG_DIR") {
        let raw = PathBuf::from(config.trim());
        let base = std::path::absolute(&raw).unwrap_or(raw);
        candidates.push(base.join("local-key"));
    }
    if let Some(xdg) = env.get("XDG_CONFIG_HOME") {
        candidates.push(PathBuf::from(xdg).join("magpie").join("local-key"));
    }
    let home = ["USERPROFILE", "HOME"]
        .into_iter()
        .find_map(|key| env.get(key).filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    candidates.push(home.join(".config").join("magpie").join("local-key"));
    if let Some(appdata) = env.get("APPDATA") {
        candidates.push(PathBuf::from(appdata).join("magpie").join("local-key"));
    }
    for file in candidates {
        let Ok(text) = std::fs::read_to_string(&file) else {
            continue;
        };
        let key = text.trim().to_string();
        if !key.is_empty() && key.chars().count() <= 512 && !key.chars().any(char::is_whitespace) {
            return key;
        }
    }
    "magpie".to_string()
}

fn is_local_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    matches!(
        parsed.host_str().map(|host| host.trim_matches(['[', ']'])),
        Some("127.0.0.1" | "localhost" | "::1")
    )
}

fn probe_error_auth() -> &'static str {
    "网关拒绝访问（需要 Magpie key：设置 AGENTSPLIT_MAGPIE_KEY / MAGPIE_API_KEY，或关闭 Magpie 的本机强制 key）"
}

async fn probe_gateway(url: &str, api_key: &str, timeout_ms: u64) -> Value {
    let client = reqwest::Client::new();
    let mut request = client
        .get(format!("{url}/v1/models"))
        .header("Accept", "application/json")
        .timeout(Duration::from_millis(timeout_ms.max(100)));
    if !api_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {api_key}"));
    }
    match request.send().await {
        Ok(response) => {
            let status = response.status();
            if !status.is_success() {
                let code = status.as_u16();
                let auth = code == 401 || code == 403;
                return json!({
                    "reachable": false,
                    "status": code,
                    "authRequired": auth,
                    "error": if auth { probe_error_auth().to_string() } else { format!("HTTP {code}") },
                });
            }
            let text = response.text().await.unwrap_or_default();
            let Ok(payload) = serde_json::from_str::<Value>(&text) else {
                return json!({"reachable": false, "error": "网关返回了非 JSON 响应"});
            };
            json!({"reachable": true, "models": parse_magpie_models(&payload)})
        }
        Err(error) => json!({
            "reachable": false,
            "error": if error.is_timeout() { "连接超时".to_string() } else { error.to_string() },
        }),
    }
}

struct Inner {
    logs: VecDeque<String>,
    web_url: Option<String>,
    last_error: Option<String>,
    last_exit: Option<Value>,
    managed_healthy: bool,
    started_at: u64,
    restart_pending: bool,
    restart_attempts: u64,
    restart_count: u64,
    last_probe_at: Option<u64>,
    last_probe_ms: u64,
    last_probe_cached: bool,
    probe_cache: Option<(u64, Value)>,
    starting: bool,
    pid: Option<u32>,
    generation: u64,
    stopping: bool,
    closed: bool,
    auto_start: bool,
    auto_restart: bool,
}

#[derive(Clone)]
pub(crate) struct MagpieManager {
    inner: Arc<Mutex<Inner>>,
    child_slot: Arc<Mutex<Option<Child>>>,
    log_file: Arc<PathBuf>,
    auto_start: bool,
}

pub(crate) fn now_ms() -> u64 {
    crate::processes::now_ms()
}

impl MagpieManager {
    pub(crate) fn new(home: &Path) -> Self {
        let auto_start = std::env::var("AGENTSPLIT_MAGPIE_AUTOSTART").ok().as_deref() != Some("0");
        let auto_restart = std::env::var("AGENTSPLIT_MAGPIE_AUTO_RESTART")
            .ok()
            .as_deref()
            != Some("0");
        Self {
            inner: Arc::new(Mutex::new(Inner {
                logs: VecDeque::new(),
                web_url: None,
                last_error: None,
                last_exit: None,
                managed_healthy: false,
                started_at: 0,
                restart_pending: false,
                restart_attempts: 0,
                restart_count: 0,
                last_probe_at: None,
                last_probe_ms: 0,
                last_probe_cached: false,
                probe_cache: None,
                starting: false,
                pid: None,
                generation: 0,
                stopping: false,
                closed: false,
                auto_start,
                auto_restart,
            })),
            child_slot: Arc::new(Mutex::new(None)),
            log_file: Arc::new(home.join("magpie.log")),
            auto_start,
        }
    }

    pub(crate) async fn is_panel_url(&self, target: Option<&str>) -> bool {
        let inner = self.inner.lock().await;
        inner.pid.is_some() && target.is_some() && inner.web_url.as_deref() == target
    }

    pub(crate) fn auto_start_enabled(&self) -> bool {
        self.auto_start
    }

    async fn append_log(&self, raw_line: &str) {
        let line = raw_line.trim();
        if line.is_empty() {
            return;
        }
        if let Some(captures) = WEB_URL_RE.captures(line)
            && let Some(url) = captures.get(1)
        {
            self.inner.lock().await.web_url = Some(url.as_str().to_string());
        }
        let safe = redact_magpie_log_line(line);
        {
            let mut inner = self.inner.lock().await;
            inner.logs.push_back(safe.clone());
            while inner.logs.len() > LOG_LIMIT {
                inner.logs.pop_front();
            }
        }
        let log_path = self.log_file.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(parent) = log_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(metadata) = std::fs::metadata(&*log_path)
                && metadata.len() > MAX_LOG_BYTES
            {
                let rotated = PathBuf::from(format!("{}.1", log_path.to_string_lossy()));
                let _ = std::fs::remove_file(&rotated);
                let _ = std::fs::rename(&*log_path, &rotated);
            }
            let stamp = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
            use std::io::Write;
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&*log_path)
            {
                let _ = writeln!(file, "{stamp} {safe}");
            }
        })
        .await;
    }

    fn read_probe_tail(
        log_file: &Path,
        count: usize,
        fallback: Vec<String>,
    ) -> (Vec<String>, Option<String>) {
        let mut rows: Vec<String> = Vec::new();
        if let Ok(metadata) = std::fs::metadata(log_file)
            && metadata.is_file()
            && metadata.len() > 0
        {
            let size = metadata.len();
            let max_bytes = 256 * 1024u64;
            let start_offset = size.saturating_sub(max_bytes);
            let length = size.min(max_bytes);
            if let Ok(mut file) = std::fs::File::open(log_file) {
                use std::io::{Read, Seek, SeekFrom};
                if file.seek(SeekFrom::Start(start_offset)).is_ok() {
                    let mut buffer = vec![0u8; length as usize];
                    if file.read_exact(&mut buffer).is_ok() {
                        let text = String::from_utf8_lossy(&buffer);
                        rows = text
                            .split('\n')
                            .map(|line| line.trim_end_matches('\r').to_string())
                            .filter(|line| !line.is_empty())
                            .collect();
                        if start_offset > 0 && !rows.is_empty() {
                            rows.remove(0);
                        }
                        rows = rows
                            .into_iter()
                            .rev()
                            .take(count)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .map(|line| redact_magpie_log_line(&line))
                            .collect();
                    }
                }
            }
        }
        if rows.is_empty() {
            rows = fallback;
        }
        (rows, Some(log_file.to_string_lossy().to_string()))
    }

    async fn probe_cached(&self) -> Value {
        let now = now_ms();
        {
            let mut inner = self.inner.lock().await;
            let cached = inner
                .probe_cache
                .as_ref()
                .filter(|(at, _)| now.saturating_sub(*at) < PROBE_CACHE_MS)
                .map(|(_, result)| result.clone());
            if let Some(mut cached) = cached {
                inner.last_probe_cached = true;
                cached["cached"] = json!(true);
                return cached;
            }
            inner.last_probe_cached = false;
        }
        self.probe_fresh().await
    }

    async fn probe_fresh(&self) -> Value {
        let started = Instant::now();
        let url = resolve_magpie_url();
        let key = if is_local_url(&url) {
            resolve_api_key()
        } else {
            explicit_api_key()
        };
        let result = probe_gateway(&url, &key, PROBE_TIMEOUT_MS).await;
        let now = now_ms();
        let mut inner = self.inner.lock().await;
        inner.last_probe_at = Some(now);
        inner.last_probe_ms = started.elapsed().as_millis() as u64;
        inner.probe_cache = Some((now, result.clone()));
        result
    }

    pub(crate) async fn status(&self, state: &AppState) -> Value {
        let url = resolve_magpie_url();
        let gateway = self.probe_cached().await;
        let reachable = gateway.get("reachable").and_then(Value::as_bool) == Some(true);
        let executable = resolve_magpie_executable(state);
        let (
            logs,
            log_file,
            web_url,
            last_exit,
            restart_count,
            last_error,
            child_pid,
            starting,
            auto_start,
            auto_restart,
            last_probe_at,
            last_probe_ms,
            probe_cached,
        ) = {
            let inner = self.inner.lock().await;
            let logs: Vec<String> = inner
                .logs
                .iter()
                .rev()
                .take(12)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            let log_file = Some(self.log_file.to_string_lossy().to_string());
            let last_probe_at = inner
                .last_probe_at
                .map(|value| json!(value))
                .unwrap_or(Value::Null);
            let last_probe_ms = inner.last_probe_ms;
            let cached = inner.last_probe_cached;
            let pid = inner.pid;
            (
                logs,
                log_file,
                inner.web_url.clone(),
                inner.last_exit.clone(),
                inner.restart_count,
                inner.last_error.clone(),
                pid,
                inner.starting,
                inner.auto_start,
                inner.auto_restart,
                last_probe_at,
                last_probe_ms,
                cached,
            )
        };
        let running = reachable;
        let managed = child_pid.is_some() && running;
        let probe_error = if !reachable && gateway.get("status").is_some() {
            gateway.get("error").cloned().unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let error = if running {
            Value::Null
        } else if let Some(last_error) = last_error {
            json!(last_error)
        } else {
            probe_error
        };
        let auth_required = gateway
            .get("authRequired")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let models = gateway
            .get("models")
            .cloned()
            .unwrap_or_else(|| json!({"count": 0, "groups": [], "providers": [], "sample": []}));
        let (version, bundled) = match &executable {
            Some(executable) => (
                if executable.bundled {
                    read_bundled_version(executable)
                } else {
                    None
                },
                executable.bundled,
            ),
            None => (None, false),
        };
        json!({
            "available": executable.is_some(),
            "bundled": bundled,
            "executable": executable.map(|executable| json!(executable.path.to_string_lossy())).unwrap_or(Value::Null),
            "version": version,
            "platformSupported": true,
            "url": url,
            "webUrl": if managed { web_url.map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
            "running": running,
            "managed": managed,
            "pid": child_pid.map(|pid| json!(pid)).unwrap_or(Value::Null),
            "starting": starting,
            "autoStart": auto_start,
            "autoRestart": auto_restart,
            "restartCount": restart_count,
            "lastExit": last_exit.unwrap_or(Value::Null),
            "authRequired": auth_required,
            "error": error,
            "models": models,
            "logs": logs,
            "logFile": log_file.map(Value::String).unwrap_or(Value::Null),
            "lastProbeAt": last_probe_at,
            "lastProbeMs": last_probe_ms,
            "probeCached": probe_cached,
        })
    }

    async fn read_stream(&self, stream: impl tokio::io::AsyncRead + Unpin + Send + 'static) {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            self.append_log(&line).await;
        }
    }

    async fn watch_child(self, generation: u64, state: AppState) {
        loop {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let code = {
                let mut slot = self.child_slot.lock().await;
                if self.inner.lock().await.generation != generation {
                    return;
                }
                let Some(child) = slot.as_mut() else {
                    return;
                };
                let code = match child.try_wait() {
                    Ok(Some(status)) => status.code(),
                    Ok(None) => continue,
                    Err(_) => None,
                };
                slot.take();
                code
            };
            let mut should_restart = false;
            let label = match code {
                Some(code) => format!("退出码 {code}"),
                None => "信号退出".to_string(),
            };
            let message = format!("Magpie 已退出（{label}）");
            {
                let mut inner = self.inner.lock().await;
                if inner.generation != generation || inner.stopping {
                    return;
                }
                inner.pid = None;
                inner.last_error = Some(message.clone());
                inner.last_exit =
                    Some(json!({"code": code, "signal": Value::Null, "at": now_ms()}));
                let was_healthy = inner.managed_healthy;
                let started_at = inner.started_at;
                inner.managed_healthy = false;
                inner.started_at = 0;
                if was_healthy {
                    if started_at > 0 && now_ms().saturating_sub(started_at) >= 30_000 {
                        inner.restart_attempts = 0;
                    }
                    should_restart = inner.auto_restart;
                }
            }
            self.append_log(&message).await;
            if should_restart {
                self.schedule_restart(generation, &message, state).await;
            }
            return;
        }
    }

    fn schedule_restart<'a>(
        &'a self,
        generation: u64,
        reason: &'a str,
        state: AppState,
    ) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        let owned_reason = reason.to_string();
        Box::pin(async move {
            let schedule = {
                let mut inner = self.inner.lock().await;
                if inner.closed
                    || !inner.auto_restart
                    || inner.stopping
                    || inner.restart_pending
                    || inner.pid.is_some()
                    || inner.starting
                {
                    None
                } else if inner.restart_attempts >= 3 {
                    let line = "Magpie 自动重启已达上限（3 次），请手动启动".to_string();
                    drop(inner);
                    self.append_log(&line).await;
                    return;
                } else {
                    inner.restart_pending = true;
                    let index = (inner.restart_attempts as usize).min(2);
                    let delay = [1000u64, 3000, 8000][index];
                    Some((delay, inner.restart_attempts + 1))
                }
            };
            let Some((delay, attempt)) = schedule else {
                return;
            };
            self.append_log(&format!(
                "Magpie 将在 {delay}ms 后自动重启（{attempt}/3）：{owned_reason}"
            ))
            .await;
            let manager = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                let allowed = {
                    let mut inner = manager.inner.lock().await;
                    inner.restart_pending = false;
                    if inner.closed
                        || inner.stopping
                        || inner.generation != generation
                        || !inner.auto_restart
                        || inner.pid.is_some()
                        || inner.starting
                    {
                        None
                    } else {
                        inner.restart_attempts += 1;
                        inner.restart_count += 1;
                        Some(inner.generation)
                    }
                };
                let Some(current_generation) = allowed else {
                    return;
                };
                let started = manager.start_with(&state, Some(current_generation)).await;
                match started {
                    Ok(result) => {
                        let running = result
                            .get("running")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let managed = result
                            .get("managed")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        if running && managed {
                            manager.inner.lock().await.managed_healthy = true;
                            manager.append_log("Magpie 自动重启成功").await;
                        } else if !running {
                            let message = format!(
                                "Magpie 自动重启失败：{}",
                                result
                                    .get("error")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Magpie 启动后未运行")
                            );
                            manager.inner.lock().await.last_error = Some(message.clone());
                            manager.append_log(&message).await;
                            manager
                                .schedule_restart(current_generation, &message, state)
                                .await;
                        }
                    }
                    Err(error) => {
                        let message = format!("Magpie 自动重启失败：{}", error.body.error);
                        manager.inner.lock().await.last_error = Some(message.clone());
                        manager.append_log(&message).await;
                        let generation_now = manager.inner.lock().await.generation;
                        manager
                            .schedule_restart(generation_now, &owned_reason, state)
                            .await;
                    }
                }
            });
        })
    }

    pub(crate) async fn start(&self, state: &AppState) -> ApiResult<Value> {
        self.start_with(state, None).await
    }

    async fn start_with(&self, state: &AppState, restart: Option<u64>) -> ApiResult<Value> {
        let cancelled = || ApiError::new(409, "MAGPIE_STOPPED", "Magpie 启动已取消");
        let before = {
            let mut inner = self.inner.lock().await;
            if inner.closed || inner.stopping || restart.is_some_and(|id| id != inner.generation) {
                return Err(cancelled());
            }
            inner.last_error = None;
            if restart.is_none() {
                inner.restart_attempts = 0;
            }
            inner.generation
        };
        let initial = self.probe_fresh().await;
        if initial.get("reachable") == Some(&json!(true)) {
            return self.finish_start(state).await;
        }
        if initial.get("authRequired") == Some(&json!(true)) {
            let message = probe_error_auth().to_string();
            self.inner.lock().await.last_error = Some(message.clone());
            return Err(ApiError::new(403, "MAGPIE_AUTH_REQUIRED", message));
        }
        let Some(executable) = resolve_magpie_executable(state) else {
            let message = "未找到内置 Magpie：当前平台未捆绑二进制，可设置 AGENTSPLIT_MAGPIE 指向 magpie 可执行文件".to_string();
            self.inner.lock().await.last_error = Some(message.clone());
            return Err(ApiError::new(400, "MAGPIE_UNAVAILABLE", message));
        };
        let url = resolve_magpie_url();
        if !is_local_url(&url) {
            let message = format!("Magpie 网关地址不是本机回环地址（{url}），无法启动内置进程");
            self.inner.lock().await.last_error = Some(message.clone());
            return Err(ApiError::new(400, "MAGPIE_REMOTE", message));
        }
        let url_obj = url::Url::parse(&url).ok();
        let auto_web = env_value("AGENTSPLIT_MAGPIE_WEB").unwrap_or_else(|| "1".to_string()) != "0";
        // Guard both spawn and publication. Stop may have completed during the probe.
        let generation = {
            let mut slot = self.child_slot.lock().await;
            let mut inner = self.inner.lock().await;
            if inner.closed || inner.stopping || inner.generation != before {
                return Err(cancelled());
            }
            if slot.is_some() {
                return Err(ApiError::new(409, "MAGPIE_STARTING", "Magpie 正在启动"));
            }
            let mut args: Vec<String> = vec!["serve".into()];
            if auto_web {
                let web_addr = env_value("AGENTSPLIT_MAGPIE_WEB_ADDR")
                    .unwrap_or_else(|| "127.0.0.1:0".to_string());
                args.push(format!("--web={web_addr}"));
            }
            let exe_text = executable.path.to_string_lossy().to_string();
            let lower = exe_text.to_ascii_lowercase();
            let mut command =
                if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
                    let comspec = env_value("ComSpec").unwrap_or_else(|| "cmd.exe".to_string());
                    let mut cmd = Command::new(comspec);
                    cmd.arg("/d")
                        .arg("/s")
                        .arg("/e:ON")
                        .arg("/v:OFF")
                        .arg("/c")
                        .arg(&exe_text);
                    cmd.args(&args);
                    cmd
                } else {
                    let mut cmd = Command::new(&exe_text);
                    cmd.args(&args);
                    cmd
                };
            if env_value("MAGPIE_ADDR").is_none()
                && url != DEFAULT_URL
                && let Some(parsed) = &url_obj
            {
                let host = parsed.host_str().unwrap_or("127.0.0.1");
                let addr = match parsed.port() {
                    Some(port) => format!("{host}:{port}"),
                    None => host.to_string(),
                };
                command.env("MAGPIE_ADDR", addr);
            }
            command
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            {
                command.creation_flags(0x08000000);
            }
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(error) => {
                    let message = format!("启动 Magpie 失败：{error}");
                    inner.last_error = Some(message.clone());
                    return Err(ApiError::new(500, "MAGPIE_START_FAILED", message));
                }
            };
            let pid = child.id();
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            *slot = Some(child);
            inner.generation += 1;
            let generation = inner.generation;
            inner.pid = pid;
            inner.web_url = None;
            inner.last_exit = None;
            inner.managed_healthy = false;
            inner.started_at = 0;
            inner.starting = true;
            inner.last_error = None;
            if let Some(stdout) = stdout {
                let manager = self.clone();
                tokio::spawn(async move {
                    manager.read_stream(stdout).await;
                });
            }
            if let Some(stderr) = stderr {
                let manager = self.clone();
                tokio::spawn(async move {
                    manager.read_stream(stderr).await;
                });
            }
            let manager = self.clone();
            let watcher_state = state.clone();
            tokio::spawn(async move {
                manager.watch_child(generation, watcher_state).await;
            });
            generation
        };
        let deadline = Instant::now() + Duration::from_millis(DEFAULT_TIMEOUT_MS);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let current = self.probe_fresh().await;
            if current.get("reachable") == Some(&json!(true)) {
                {
                    let mut inner = self.inner.lock().await;
                    if inner.generation != generation || inner.closed || inner.stopping {
                        return Err(cancelled());
                    }
                    if inner.pid.is_some() {
                        inner.managed_healthy = true;
                        inner.started_at = now_ms();
                    }
                }
                if auto_web {
                    let web_deadline = Instant::now() + Duration::from_millis(800);
                    while Instant::now() < web_deadline
                        && self.inner.lock().await.web_url.is_none()
                        && self.inner.lock().await.pid.is_some()
                    {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
                {
                    let mut inner = self.inner.lock().await;
                    if inner.generation != generation {
                        return Err(cancelled());
                    }
                    inner.starting = false;
                }
                return self.finish_start(state).await;
            }
            if self.inner.lock().await.pid.is_none() {
                break;
            }
        }
        if !self.kill_child(Some(generation)).await {
            return Err(cancelled());
        }
        let message = {
            let mut inner = self.inner.lock().await;
            inner.starting = false;
            if inner.last_error.is_none() {
                inner.last_error = Some("等待 Magpie 网关启动超时".to_string());
            }
            inner.last_error.clone().unwrap_or_default()
        };
        Err(ApiError::new(502, "MAGPIE_START_FAILED", message))
    }

    async fn finish_start(&self, state: &AppState) -> ApiResult<Value> {
        let snapshot = self.status(state).await;
        if snapshot.get("running") != Some(&json!(true)) {
            let message = snapshot
                .get("error")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("Magpie 在启动完成前已停止响应")
                .to_string();
            self.inner.lock().await.last_error = Some(message.clone());
            return Err(ApiError::new(502, "MAGPIE_START_FAILED", message));
        }
        Ok(snapshot)
    }

    async fn kill_child(&self, expected: Option<u64>) -> bool {
        let mut slot = self.child_slot.lock().await;
        if let Some(id) = expected
            && self.inner.lock().await.generation != id
        {
            return false;
        }
        let owned = slot.is_some();
        if let Some(mut child) = slot.take() {
            let pid = child.id();
            if cfg!(windows)
                && let Some(pid) = pid
            {
                let _ = Command::new("taskkill")
                    .args(["/pid", &pid.to_string(), "/T", "/F"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        }
        {
            let mut inner = self.inner.lock().await;
            inner.generation += 1;
            inner.pid = None;
            inner.starting = false;
            inner.web_url = None;
            inner.probe_cache = None;
            inner.managed_healthy = false;
        }
        owned || expected.is_some()
    }

    async fn shutdown(&self) {
        self.inner.lock().await.closed = true;
        self.kill_child(None).await;
    }

    pub(crate) async fn stop(&self, state: &AppState) -> Value {
        self.inner.lock().await.stopping = true;
        if !self.kill_child(None).await {
            self.inner.lock().await.stopping = false;
            let mut snapshot = self.status(state).await;
            if snapshot.get("running") == Some(&json!(true)) {
                snapshot["external"] = json!(true);
            }
            return snapshot;
        }
        for _ in 0..12 {
            let current = self.probe_fresh().await;
            if current.get("reachable") != Some(&json!(true)) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        {
            let mut inner = self.inner.lock().await;
            inner.stopping = false;
            inner.last_error = None;
        }
        self.status(state).await
    }

    pub(crate) async fn get_logs(&self, raw_lines: Option<&str>) -> Value {
        let parsed = raw_lines
            .and_then(|value| value.trim().parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value != 0.0)
            .unwrap_or(200.0);
        let count = (parsed.trunc().clamp(1.0, LOG_LIMIT as f64)) as usize;
        let fallback: Vec<String> = {
            let inner = self.inner.lock().await;
            inner
                .logs
                .iter()
                .rev()
                .take(count)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect()
        };
        let (lines, log_file) = Self::read_probe_tail(&self.log_file, count, fallback);
        json!({"lines": lines, "logFile": log_file.map(Value::String).unwrap_or(Value::Null)})
    }
}

impl AppState {
    /// Stop only the gateway owned by this instance, including when the desktop exits first.
    pub async fn shutdown_magpie(&self) {
        self.magpie.shutdown().await;
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &crate::routes::Query,
) -> Option<ApiResult<Value>> {
    let result = match path {
        "/api/magpie/logs" => {
            if method != Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(state
                    .magpie
                    .get_logs(query.get("lines").map(String::as_str))
                    .await)
            }
        }
        "/api/magpie/status" => {
            if method != Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(state.magpie.status(state).await)
            }
        }
        "/api/magpie/start" => {
            if method != Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                state.magpie.start(state).await
            }
        }
        "/api/magpie/stop" => {
            if method != Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(state.magpie.stop(state).await)
            }
        }
        _ => return None,
    };
    Some(result)
}
