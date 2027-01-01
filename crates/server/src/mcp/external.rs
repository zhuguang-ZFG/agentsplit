use crate::{ApiError, ApiResult};
use serde_json::{Value, json};
type Progress = std::sync::Arc<dyn Fn(&str, &str) + Send + Sync>;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, process::Command};

const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_PROMPT_CHARS: usize = 8000;
const DEFAULT_TIMEOUT_MS: u64 = 180_000;
const MIN_TIMEOUT_MS: u64 = 1_000;
const MAX_TIMEOUT_MS: u64 = 600_000;

const WORKBUDDY_PERMISSION_MODES: &[&str] = &[
    "acceptEdits",
    "bypassPermissions",
    "default",
    "plan",
    "dontAsk",
    "auto",
];
const ZCODE_MODES: &[&str] = &["build", "edit", "plan", "yolo", "guarded"];

#[derive(Clone, Debug)]
struct Invocation {
    command: PathBuf,
    args: Vec<String>,
    env: Vec<(String, String)>,
    source: String,
}

#[derive(Clone, Debug)]
pub(crate) struct ExternalRunResult {
    pub agent: String,
    pub ok: bool,
    pub exit_code: i32,
    pub timed_out: bool,
    pub cancelled: bool,
    pub duration_ms: u128,
    pub output: Value,
    pub stderr: String,
    pub error: Option<String>,
    pub hint: Option<String>,
}

pub(super) async fn run(name: &str, args: &Value, home: &Path) -> ApiResult<Value> {
    let prepared;
    let input = if normalize_agent_name(name) == "workbuddy" && args.get("mcpConfigFile").is_none()
    {
        match crate::mcp_injection::prepare_claude_mcp_config(home) {
            Some(file) => {
                let mut object = args.as_object().cloned().unwrap_or_default();
                object.insert(
                    "mcpConfigFile".into(),
                    Value::String(crate::state::display_path(&file)),
                );
                prepared = Value::Object(object);
                &prepared
            }
            None => args,
        }
    } else {
        args
    };
    let result = run_external_agent(name, input, home).await?;
    let mut payload = serde_json::Map::new();
    payload.insert("agent".into(), json!(result.agent));
    payload.insert("ok".into(), json!(result.ok));
    payload.insert("exitCode".into(), json!(result.exit_code));
    payload.insert("timedOut".into(), json!(result.timed_out));
    if result.cancelled {
        payload.insert("cancelled".into(), json!(true));
    }
    payload.insert("durationMs".into(), json!(result.duration_ms));
    payload.insert("output".into(), result.output);
    payload.insert("stderr".into(), json!(result.stderr));
    if result.cancelled
        && let Some(error) = result.error
    {
        payload.insert("error".into(), json!(error));
    }
    if let Some(hint) = result.hint {
        payload.insert("hint".into(), json!(hint));
    }
    Ok(Value::Object(payload))
}

pub(super) async fn record_standalone_audit(
    name: &str,
    args: &Value,
    home: &Path,
    elapsed: Duration,
    result: &ApiResult<Value>,
) {
    let (ok, status) = match result {
        Ok(_) => (true, 200),
        Err(error) => (
            false,
            if error.body.code.as_deref() == Some("EXPERT_NOT_FOUND") {
                400
            } else {
                500
            },
        ),
    };
    let project = args
        .get("path")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            args.get("cwd")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("");
    let entry = json!({
        "actor": "mcp",
        "method": "TOOL",
        "route": name,
        "status": status,
        "durationMs": elapsed.as_millis().min(i64::MAX as u128) as i64,
        "project": project,
        "target": name,
        "summary": format!("{name} {}", if ok { "ok" } else { "failed" }),
    });
    let _ = crate::audit::append_audit(home, entry, None).await;
}

pub(crate) async fn run_external_agent(
    name: &str,
    input: &Value,
    home: &Path,
) -> ApiResult<ExternalRunResult> {
    run_external_agent_with_progress(name, input, home, None).await
}

pub(crate) async fn run_external_agent_with_progress(
    name: &str,
    input: &Value,
    home: &Path,
    progress: Option<Progress>,
) -> ApiResult<ExternalRunResult> {
    let name = normalize_agent_name(name);
    if name != "workbuddy" && name != "zcode" {
        return Err(ApiError::invalid("agent 必须是 workbuddy 或 zcode"));
    }
    let prompt = input
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::invalid("prompt 须为字符串"))?;
    if prompt.trim().is_empty()
        || prompt.encode_utf16().count() > MAX_PROMPT_CHARS
        || prompt.contains('\0')
    {
        return Err(ApiError::invalid(format!(
            "prompt 须为 1–{MAX_PROMPT_CHARS} 字符且不含 NUL"
        )));
    }
    let cwd_raw = input
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cwd = cwd_raw
        .map(PathBuf::from)
        .map(|path| std::path::absolute(&path).unwrap_or(path))
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let cwd_text = crate::state::display_path(&cwd);
    let meta = fs::metadata(&cwd).map_err(|_| {
        ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("cwd 不是有效目录：{cwd_text}"),
        )
    })?;
    if !meta.is_dir() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("cwd 不是有效目录：{cwd_text}"),
        ));
    }
    let timeout_ms = clamp_timeout(input.get("timeoutMs"));

    let agent = resolve_external_agent(&name, home)?;
    let mut cmd_args: Vec<String> = agent.args.clone();
    if name == "workbuddy" {
        if let Some(mcp_config) = input
            .get("mcpConfigFile")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let p = PathBuf::from(mcp_config);
            if p.is_file() {
                cmd_args.push("--mcp-config".into());
                cmd_args.push(p.to_string_lossy().to_string());
            }
        }
        let mut agent_name = input
            .get("agent")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let mut plugin_dir = input
            .get("pluginDir")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if let Some(expert) = input.get("expert") {
            let expert_name = expert.as_str().unwrap_or("").trim();
            let found = resolve_workbuddy_expert(expert_name, home).ok_or_else(|| {
                let available = list_workbuddy_experts(home)
                    .into_iter()
                    .map(|e| e.id)
                    .collect::<Vec<_>>();
                let hint = if available.is_empty() {
                    "未找到本地 WorkBuddy 专家插件".to_string()
                } else {
                    format!("可用专家：{}", available.join(", "))
                };
                let mut err = ApiError::new(
                    400,
                    "EXPERT_NOT_FOUND",
                    format!(
                        "未找到 WorkBuddy 专家：{}",
                        if expert_name.is_empty() {
                            "(空)"
                        } else {
                            expert_name
                        }
                    ),
                );
                err.body.details = Some(json!({"hint": hint}));
                err
            })?;
            agent_name = found.id;
            plugin_dir = found.plugin_dir.to_string_lossy().to_string();
        }
        if !agent_name.is_empty() {
            if !valid_workbuddy_agent_name(&agent_name) {
                return Err(ApiError::invalid("agent 名称不合法"));
            }
            cmd_args.push("--agent".into());
            cmd_args.push(agent_name);
        }
        if !plugin_dir.is_empty() {
            let resolved = PathBuf::from(&plugin_dir);
            let resolved = std::path::absolute(&resolved).unwrap_or(resolved);
            if !resolved.is_dir() {
                return Err(ApiError::invalid(format!(
                    "pluginDir 不是有效目录：{plugin_dir}"
                )));
            }
            cmd_args.push("--plugin-dir".into());
            cmd_args.push(crate::state::display_path(&resolved));
        }
        cmd_args.push("-p".into());
        cmd_args.push(prompt.to_string());
        cmd_args.push("--output-format".into());
        cmd_args.push("json".into());
        if let Some(mode) = input.get("permissionMode") {
            let mode = mode
                .as_str()
                .ok_or_else(|| ApiError::invalid("permissionMode 须为字符串"))?;
            if !WORKBUDDY_PERMISSION_MODES.contains(&mode) {
                return Err(ApiError::invalid(format!(
                    "permissionMode 须为 {}",
                    WORKBUDDY_PERMISSION_MODES.join(" / ")
                )));
            }
            cmd_args.push("--permission-mode".into());
            cmd_args.push(mode.to_string());
        }
        if let Some(model) = input
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd_args.push("--model".into());
            cmd_args.push(model.chars().take(100).collect());
        }
        if let Some(resume) = input
            .get("resume")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd_args.push("--resume".into());
            cmd_args.push(resume.chars().take(100).collect());
        }
    } else {
        cmd_args.push("-p".into());
        cmd_args.push(prompt.to_string());
        cmd_args.push("--json".into());
        cmd_args.push("--cwd".into());
        cmd_args.push(cwd_text.clone());
        if let Some(mode) = input.get("mode") {
            let mode = mode
                .as_str()
                .ok_or_else(|| ApiError::invalid("mode 须为字符串"))?;
            if !ZCODE_MODES.contains(&mode) {
                return Err(ApiError::invalid(format!(
                    "mode 须为 {}",
                    ZCODE_MODES.join(" / ")
                )));
            }
            cmd_args.push("--mode".into());
            cmd_args.push(mode.to_string());
        }
        if let Some(resume) = input
            .get("resume")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd_args.push("--resume".into());
            cmd_args.push(resume.chars().take(100).collect());
        }
    }

    let started = Instant::now();
    let mut command = Command::new(&agent.command);
    command.args(&cmd_args);
    command.current_dir(&cwd);
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    command.kill_on_drop(true);
    for (k, v) in &agent.env {
        command.env(k, v);
    }
    // Preserve parent env by default (Command inherits). Added env vars override.

    let mut child = command.spawn().map_err(|e| {
        ApiError::new(
            502,
            "EXTERNAL_AGENT_UNAVAILABLE",
            format!("启动 {} 失败：{e}", agent.source),
        )
    })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| ApiError::internal("无法读取外部代理输出"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| ApiError::internal("无法读取外部代理错误流"))?;
    let operation = async {
        tokio::try_join!(
            read_stream_limited(stdout, "stdout", progress.as_ref()),
            read_stream_limited(stderr, "stderr", progress.as_ref()),
            async { child.wait().await.map_err(ApiError::from) }
        )
    };
    let (stdout_bytes, stderr_bytes, exit_code, timed_out) =
        match tokio::time::timeout(Duration::from_millis(timeout_ms), operation).await {
            Ok(result) => {
                let (out, err, status) = result?;
                (out, err, status.code().unwrap_or(-1), false)
            }
            Err(_) => {
                let _ = child.kill().await;
                (Vec::new(), Vec::new(), -1, true)
            }
        };
    let stdout_text = String::from_utf8_lossy(&stdout_bytes);
    let stderr_text = String::from_utf8_lossy(&stderr_bytes);
    let stdout_trimmed = stdout_text.trim().to_string();
    let mut output = if stdout_trimmed.is_empty() {
        Value::String(String::new())
    } else {
        serde_json::from_str::<Value>(&stdout_trimmed)
            .unwrap_or_else(|_| Value::String(clip(&stdout_trimmed, MAX_OUTPUT_BYTES)))
    };
    // Keep output bounded.
    let output_string = output.to_string();
    if output_string.len() > MAX_OUTPUT_BYTES {
        output = Value::String(clip(&output_string, MAX_OUTPUT_BYTES));
    }
    let combined = format!("{}\n{}", stdout_text, stderr_text);
    let hint = hint_for_failure(&name, &combined, timed_out);
    let ok = !timed_out && exit_code == 0 && hint.is_none();
    let error = if ok {
        None
    } else if timed_out {
        Some("调用超时".to_string())
    } else if let Some(h) = hint.clone() {
        Some(h)
    } else if !stderr_text.trim().is_empty() {
        Some(clip(stderr_text.trim(), 2000))
    } else if exit_code != 0 {
        Some(format!("{} 退出码 {}", name, exit_code))
    } else {
        None
    };
    Ok(ExternalRunResult {
        agent: name,
        ok,
        exit_code,
        timed_out,
        cancelled: false,
        duration_ms: started.elapsed().as_millis(),
        output,
        stderr: clip(stderr_text.trim(), MAX_OUTPUT_BYTES),
        error,
        hint,
    })
}

fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...(truncated)", &s[..end])
}

fn normalize_agent_name(name: &str) -> String {
    let n = name.trim().to_ascii_lowercase();
    n.strip_prefix("run_").unwrap_or(&n).to_string()
}

async fn read_stream_limited(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    label: &str,
    progress: Option<&Progress>,
) -> ApiResult<Vec<u8>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            return Ok(buf);
        }
        if buf.len() + n > MAX_OUTPUT_BYTES {
            return Err(ApiError::new(
                413,
                "OUTPUT_TOO_LARGE",
                "外部代理输出超过限制",
            ));
        }
        if let Some(cb) = progress {
            cb(label, &String::from_utf8_lossy(&chunk[..n]));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn clamp_timeout(value: Option<&Value>) -> u64 {
    let n = match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    match n {
        Some(v) if v.is_finite() => {
            let ms = if v < 0.0 {
                DEFAULT_TIMEOUT_MS as f64
            } else {
                v
            };
            (ms.round() as u64).clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
        }
        _ => DEFAULT_TIMEOUT_MS,
    }
}

fn hint_for_failure(name: &str, text: &str, timed_out: bool) -> Option<String> {
    if timed_out {
        return Some("调用超时；可增大 timeoutMs 或让任务在后台运行后轮询。".into());
    }
    if name == "workbuddy"
        && (text.contains("Authentication required") || text.contains("Please use /login"))
    {
        return Some("WorkBuddy（CodeBuddy CLI）尚未登录：在终端运行 codebuddy 并完成 /login，或设置 CODEBUDDY_AUTH_TOKEN / CODEBUDDY_API_KEY 后重试。".into());
    }
    if name == "zcode" && text.contains("Select a model before sending") {
        return Some(
            "ZCode CLI 尚未选择模型：运行 zcode 进入 TUI，用 /model 选择模型后重试。".into(),
        );
    }
    if name == "zcode" && text.contains("Built-in Provider Config") {
        return Some("ZCode CLI 缺少内置 Provider 配置；确认 ZCode 安装完整，或设置 AGENTSPLIT_ZCODE_CLI 指向可用的 zcode.cjs。".into());
    }
    None
}

fn valid_workbuddy_agent_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphanumeric()) {
        return false;
    }
    let mut count = 1usize;
    for c in chars {
        if !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-')) {
            return false;
        }
        count += 1;
        if count > 100 {
            return false;
        }
    }
    true
}

#[derive(Clone, Debug)]
struct WorkBuddyExpert {
    id: String,
    plugin_dir: PathBuf,
}

fn workbuddy_config_dir(home: &Path) -> PathBuf {
    if let Ok(v) = std::env::var("WORKBUDDY_CONFIG_DIR") {
        let t = v.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    dirs_next_home()
        .unwrap_or_else(|| home.to_path_buf())
        .join(".workbuddy-ai")
}

fn dirs_next_home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn read_agent_name(file: &Path, fallback: &str) -> String {
    const MAX_FRONT_MATTER_BYTES: u64 = 64 * 1024;
    let file = match fs::File::open(file) {
        Ok(file) => file,
        Err(_) => return fallback.to_string(),
    };
    let mut bytes = Vec::new();
    if file
        .take(MAX_FRONT_MATTER_BYTES)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return fallback.to_string();
    }
    // Bounded read; invalid UTF-8 at the read boundary is replaced instead of
    // slicing the string at an arbitrary byte and risking a Rust panic.
    let text = String::from_utf8_lossy(&bytes);
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return fallback.to_string();
    }
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        if let Some(rest) = line.strip_prefix("name:") {
            let name = rest.trim().trim_matches('"').trim_matches('\'').trim();
            if !name.is_empty() {
                return name.chars().take(100).collect();
            }
        }
    }
    fallback.to_string()
}

fn list_workbuddy_experts(home: &Path) -> Vec<WorkBuddyExpert> {
    let base = workbuddy_config_dir(home);
    let roots = [
        base.join("plugins")
            .join("marketplaces")
            .join("experts")
            .join("plugins"),
        base.join("plugins")
            .join("marketplaces")
            .join("my-experts")
            .join("plugins"),
    ];
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for root in roots {
        let entries = match fs::read_dir(&root) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut bundles: Vec<PathBuf> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.path())
            .collect();
        bundles.sort();
        for plugin_dir in bundles {
            let agents_dir = plugin_dir.join("agents");
            let files = match fs::read_dir(&agents_dir) {
                Ok(e) => e,
                Err(_) => continue,
            };
            let mut names: Vec<PathBuf> = files
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("md"))
                .collect();
            names.sort();
            for file in names {
                let fallback = file
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("expert");
                let id = read_agent_name(&file, fallback);
                if !valid_workbuddy_agent_name(&id) {
                    continue;
                }
                let key = id.to_ascii_lowercase();
                if !seen.insert(key) {
                    continue;
                }
                out.push(WorkBuddyExpert {
                    id,
                    plugin_dir: plugin_dir.clone(),
                });
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn resolve_workbuddy_expert(name: &str, home: &Path) -> Option<WorkBuddyExpert> {
    let wanted = name.trim().to_ascii_lowercase();
    if wanted.is_empty() {
        return None;
    }
    list_workbuddy_experts(home)
        .into_iter()
        .find(|e| e.id.to_ascii_lowercase() == wanted)
}

fn is_file(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

fn is_executable_file(path: &Path) -> bool {
    is_file(path)
}

fn which(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into())
            .split(';')
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string())
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&path_var) {
        if cfg!(windows) {
            let p = dir.join(name);
            if is_executable_file(&p) {
                return Some(p);
            }
            for ext in &exts {
                let ext = if ext.starts_with('.') {
                    ext.clone()
                } else {
                    format!(".{ext}")
                };
                let p = dir.join(format!("{name}{ext}"));
                if is_executable_file(&p) {
                    return Some(p);
                }
            }
        } else {
            let p = dir.join(name);
            if is_executable_file(&p) {
                return Some(p);
            }
        }
    }
    None
}

fn command_words(command: &str) -> Vec<String> {
    // Minimal shell-like split for configured commands (quotes supported).
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else if c == '\\' && q == '"' {
                    if let Some(n) = chars.next() {
                        cur.push(n);
                    } else {
                        cur.push('\\');
                    }
                } else {
                    cur.push(c);
                }
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                } else if c.is_whitespace() {
                    if !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                } else {
                    cur.push(c);
                }
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn resolve_script_from_cmd_shim(cmd_path: &Path) -> Option<PathBuf> {
    // Parse common npm cmd shim: "%~dp0\..\pkg\bin.js" %*
    let text = fs::read_to_string(cmd_path).ok()?;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty()
            || line.to_ascii_lowercase().starts_with("@echo")
            || line.to_ascii_lowercase().starts_with("setlocal")
        {
            continue;
        }
        // Look for a quoted or unquoted path ending in .js/.cjs/.mjs
        let mut candidates: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut quote: Option<char> = None;
        for c in line.chars() {
            match quote {
                Some(q) => {
                    if c == q {
                        candidates.push(std::mem::take(&mut cur));
                        quote = None;
                    } else {
                        cur.push(c);
                    }
                }
                None => {
                    if c == '"' || c == '\'' {
                        quote = Some(c);
                        cur.clear();
                    } else if c.is_whitespace() {
                        if !cur.is_empty() {
                            candidates.push(std::mem::take(&mut cur));
                        }
                    } else {
                        cur.push(c);
                    }
                }
            }
        }
        if !cur.is_empty() {
            candidates.push(cur);
        }
        for tok in candidates {
            let lower = tok.to_ascii_lowercase();
            if !(lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs")) {
                continue;
            }
            let expanded = tok
                .replace(
                    "%~dp0",
                    &format!(
                        "{}\\",
                        cmd_path
                            .parent()
                            .unwrap_or_else(|| Path::new("."))
                            .display()
                    ),
                )
                .replace(
                    "%dp0%",
                    &format!(
                        "{}\\",
                        cmd_path
                            .parent()
                            .unwrap_or_else(|| Path::new("."))
                            .display()
                    ),
                );
            let p = PathBuf::from(expanded);
            let p = if p.is_absolute() {
                p
            } else {
                cmd_path.parent().unwrap_or_else(|| Path::new(".")).join(p)
            };
            if is_file(&p) {
                return Some(p);
            }
            // try without cmd-style prefixes
            let raw = tok.replace("%~dp0", "").replace("%dp0%", "");
            let p2 = cmd_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join(raw);
            if is_file(&p2) {
                return Some(p2.canonicalize().unwrap_or(p2));
            }
        }
    }
    None
}

fn resolve_node_script(invocation: &Path) -> Option<(PathBuf, Vec<String>)> {
    if !is_file(invocation) {
        return None;
    }
    let ext = invocation
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "js" || ext == "cjs" || ext == "mjs" {
        return Some((invocation.to_path_buf(), vec![]));
    }
    if matches!(ext.as_str(), "cmd" | "bat")
        && let Some(script) = resolve_script_from_cmd_shim(invocation)
    {
        return Some((script, vec![]));
    }
    // Try sibling/nearby bin script for extensionless shim.
    None
}

fn node_program() -> PathBuf {
    // Prefer node on PATH; fall back to current exe if it's node.
    which("node").unwrap_or_else(|| PathBuf::from("node"))
}

fn resolve_command_from_override(raw: &str, _home: &Path) -> Option<Invocation> {
    let parts = command_words(raw);
    if parts.is_empty() {
        return None;
    }
    let first = PathBuf::from(&parts[0]);
    let resolved = if first.is_absolute() || first.components().count() > 1 {
        if is_file(&first) {
            Some(first)
        } else {
            which(&parts[0])
        }
    } else {
        which(&parts[0])
    }?;
    let mut env = Vec::new();
    let mut args: Vec<String> = parts.into_iter().skip(1).collect();
    // If it's a node script or cmd shim to node script, run via node.
    if let Some((script, extra)) = resolve_node_script(&resolved) {
        let mut final_args = vec![script.to_string_lossy().to_string()];
        final_args.extend(extra);
        final_args.extend(args);
        // Electron needs ELECTRON_RUN_AS_NODE=1 when node is electron binary; harmless otherwise.
        env.push(("ELECTRON_RUN_AS_NODE".into(), "1".into()));
        return Some(Invocation {
            command: node_program(),
            args: final_args,
            env,
            source: resolved.to_string_lossy().to_string(),
        });
    }
    // Direct executable.
    Some(Invocation {
        command: resolved.clone(),
        args: std::mem::take(&mut args),
        env,
        source: resolved.to_string_lossy().to_string(),
    })
}

fn resolve_workbuddy(home: &Path) -> ApiResult<Invocation> {
    if let Ok(override_cmd) = std::env::var("AGENTSPLIT_WORKBUDDY_CLI") {
        let t = override_cmd.trim();
        if !t.is_empty() {
            if let Some(inv) = resolve_command_from_override(t, home) {
                return Ok(with_workbuddy_env(inv, home));
            }
            return Err(ApiError::new(
                503,
                "EXTERNAL_AGENT_UNAVAILABLE",
                format!("未找到 WorkBuddy CLI：{t}"),
            ));
        }
    }
    for name in ["codebuddy", "workbuddy", "codebuddy.cmd", "workbuddy.cmd"] {
        if let Some(found) = which(name) {
            if let Some(inv) = resolve_command_from_override(&found.to_string_lossy(), home) {
                return Ok(with_workbuddy_env(inv, home));
            }
            if is_file(&found) {
                return Ok(with_workbuddy_env(
                    Invocation {
                        command: found.clone(),
                        args: vec![],
                        env: vec![],
                        source: found.to_string_lossy().to_string(),
                    },
                    home,
                ));
            }
        }
    }
    // Common Windows install locations.
    if cfg!(windows) {
        let mut roots: Vec<PathBuf> = Vec::new();
        for key in [
            "LOCALAPPDATA",
            "APPDATA",
            "ProgramFiles",
            "ProgramFiles(x86)",
        ] {
            if let Ok(v) = std::env::var(key) {
                let p = PathBuf::from(v);
                if p.exists() {
                    roots.push(p);
                }
            }
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        for root in &roots {
            candidates.push(
                root.join("Programs")
                    .join("WorkBuddy")
                    .join("resources")
                    .join("app.asar.unpacked")
                    .join("bin")
                    .join("codebuddy.cmd"),
            );
            candidates.push(
                root.join("WorkBuddy")
                    .join("resources")
                    .join("app.asar.unpacked")
                    .join("bin")
                    .join("codebuddy.cmd"),
            );
            candidates.push(
                root.join("Programs")
                    .join("CodeBuddy")
                    .join("codebuddy.cmd"),
            );
        }
        for c in candidates {
            if is_file(&c)
                && let Some(inv) = resolve_command_from_override(&c.to_string_lossy(), home)
            {
                return Ok(with_workbuddy_env(inv, home));
            }
        }
    }
    Err(ApiError::new(
        503,
        "EXTERNAL_AGENT_UNAVAILABLE",
        "未找到 WorkBuddy/CodeBuddy CLI；请安装后重试，或设置 AGENTSPLIT_WORKBUDDY_CLI",
    ))
}

fn with_workbuddy_env(mut inv: Invocation, home: &Path) -> Invocation {
    // Match JS defaults.
    if std::env::var("CODEBUDDY_FORCE_LITE_WB_BUNDLE")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .is_none()
    {
        inv.env
            .push(("CODEBUDDY_FORCE_LITE_WB_BUNDLE".into(), "1".into()));
    }
    if std::env::var("CODEBUDDY_HOST")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .is_none()
    {
        inv.env
            .push(("CODEBUDDY_HOST".into(), "workbuddy-desktop".into()));
    }
    let config_dir = workbuddy_config_dir(home);
    if std::env::var("WORKBUDDY_CONFIG_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .is_none()
        && config_dir.exists()
    {
        inv.env.push((
            "WORKBUDDY_CONFIG_DIR".into(),
            config_dir.to_string_lossy().to_string(),
        ));
    }
    inv
}

fn resolve_zcode(_home: &Path) -> ApiResult<Invocation> {
    if let Ok(override_cmd) = std::env::var("AGENTSPLIT_ZCODE_CLI") {
        let t = override_cmd.trim();
        if !t.is_empty() {
            if let Some(inv) = resolve_command_from_override(t, _home) {
                return Ok(inv);
            }
            return Err(ApiError::new(
                503,
                "EXTERNAL_AGENT_UNAVAILABLE",
                format!("未找到 ZCode CLI：{t}"),
            ));
        }
    }
    for name in ["zcode", "zcode.cmd"] {
        if let Some(found) = which(name) {
            if let Some(inv) = resolve_command_from_override(&found.to_string_lossy(), _home) {
                return Ok(inv);
            }
            return Ok(Invocation {
                command: found.clone(),
                args: vec![],
                env: vec![],
                source: found.to_string_lossy().to_string(),
            });
        }
    }
    // Windows common install.
    if cfg!(windows) {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let base = PathBuf::from(local).join("Programs").join("ZCode");
            candidates.push(base.join("zcode.cmd"));
            candidates.push(base.join("resources").join("bin").join("zcode.cmd"));
            candidates.push(
                base.join("resources")
                    .join("app.asar.unpacked")
                    .join("bin")
                    .join("zcode.cmd"),
            );
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            let base = PathBuf::from(pf).join("ZCode");
            candidates.push(base.join("zcode.cmd"));
            candidates.push(base.join("resources").join("bin").join("zcode.cmd"));
        }
        for c in candidates {
            if is_file(&c)
                && let Some(inv) = resolve_command_from_override(&c.to_string_lossy(), _home)
            {
                return Ok(inv);
            }
        }
    }
    Err(ApiError::new(
        503,
        "EXTERNAL_AGENT_UNAVAILABLE",
        "未找到 ZCode CLI；请安装后重试，或设置 AGENTSPLIT_ZCODE_CLI",
    ))
}

fn resolve_external_agent(name: &str, home: &Path) -> ApiResult<Invocation> {
    match name {
        "workbuddy" => resolve_workbuddy(home),
        "zcode" => resolve_zcode(home),
        _ => Err(ApiError::invalid("unknown external agent")),
    }
}

pub(crate) fn describe_external_agent_available(name: &str, home: &Path) -> bool {
    resolve_external_agent(name, home).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_agent_name_handles_multibyte_descriptions_across_old_byte_limit() {
        let dir = tempfile::tempdir().unwrap();
        for pad in [4093usize, 4094, 4095] {
            for glyph in ["汉", "😀"] {
                let head = "---\nname: 中文专家\ndescription: ";
                let mut text = String::from(head);
                text.push_str(&"x".repeat(pad.saturating_sub(head.len())));
                text.push_str(glyph);
                text.push_str("\n---\n正文\n");
                let path = dir.path().join(format!("expert-{pad}.md"));
                fs::write(&path, text).unwrap();
                let result = std::panic::catch_unwind(|| read_agent_name(&path, "fallback"));
                assert!(result.is_ok(), "read_agent_name panicked at pad {pad}");
                assert_eq!(result.unwrap(), "中文专家");
            }
        }
    }

    #[test]
    fn read_agent_name_still_parses_small_and_invalid_front_matter() {
        let dir = tempfile::tempdir().unwrap();
        let valid = dir.path().join("valid.md");
        fs::write(&valid, "---\nname: \"Alpha\"\n---\n").unwrap();
        assert_eq!(read_agent_name(&valid, "fallback"), "Alpha");
        let invalid = dir.path().join("invalid.md");
        fs::write(&invalid, "not front matter").unwrap();
        assert_eq!(read_agent_name(&invalid, "fallback"), "fallback");
        assert_eq!(
            read_agent_name(&dir.path().join("missing.md"), "fallback"),
            "fallback"
        );
    }
}
