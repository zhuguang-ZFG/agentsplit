//! Local syntax, lint, TypeScript and verification diagnostics (never edits files).
use crate::{
    ApiError, ApiResult, AppState,
    session_usage::{js_number, resolve_path},
    task_execution::{js_string, js_truthy},
    verify::{parse_command_diagnostics, read_tail, run_verification, terminate_process_tree},
};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::process::Command;

const MAX_TARGETS: usize = 40;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: f64 = 30_000.0;
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_DIAGNOSTICS: usize = 500;
const JS_EXTS: [&str; 4] = [".js", ".mjs", ".cjs", ".jsx"];
const TS_EXTS: [&str; 4] = [".ts", ".tsx", ".mts", ".cts"];

static TSC_PAREN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.*)$")
        .expect("tsc paren pattern")
});
static TSC_COLON_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.*)$")
        .expect("tsc colon pattern")
});
static ESLINT_TEXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.+?):(\d+):(\d+):\s+(error|warning)\s+(.+?)(?:\s+([A-Za-z0-9_/@.-]+))?$")
        .expect("eslint text pattern")
});
static LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:\(|:)(\d+)(?:[:,)]|\s)").expect("line pattern"));

fn number_value(value: Option<&Value>) -> Option<f64> {
    let parsed = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        Value::Bool(value) => f64::from(u8::from(*value)),
        Value::Null => 0.0,
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}

fn numeric_or_zero(value: Option<&Value>) -> f64 {
    match number_value(value) {
        Some(number) if number != 0.0 => number,
        _ => 0.0,
    }
}

fn json_line_number(value: f64) -> Value {
    js_number(value)
}

fn string_value(value: Option<&Value>) -> String {
    value
        .filter(|value| js_truthy(value))
        .and_then(|value| js_string(Some(value)))
        .unwrap_or_default()
}

fn command_value(value: &Value) -> String {
    if !js_truthy(value) {
        String::new()
    } else {
        js_string(Some(value)).unwrap_or_default()
    }
}

fn extension_of(value: &str) -> String {
    Path::new(value)
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

fn relative_inside(root: &Path, candidate: &Path) -> String {
    let root_text = resolve_path(root).to_string_lossy().replace('\\', "/");
    let candidate_text = resolve_path(candidate).to_string_lossy().replace('\\', "/");
    let (root_cmp, candidate_cmp) = if cfg!(windows) {
        (root_text.to_lowercase(), candidate_text.to_lowercase())
    } else {
        (root_text.clone(), candidate_text.clone())
    };
    if candidate_cmp == root_cmp {
        return String::new();
    }
    let prefix = if root_cmp.ends_with('/') {
        root_cmp.clone()
    } else {
        format!("{root_cmp}/")
    };
    if candidate_cmp.starts_with(&prefix) {
        candidate_text
            .get(prefix.len()..)
            .map(str::to_string)
            .unwrap_or_default()
    } else {
        String::new()
    }
}

fn parse_tsc_output(stdout: &str, stderr: &str, cwd: &Path) -> Vec<Value> {
    let mut diagnostics = Vec::new();
    let text = format!("{stdout}\n{stderr}");
    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let captures = TSC_PAREN_RE
            .captures(trimmed)
            .or_else(|| TSC_COLON_RE.captures(trimmed));
        let Some(captures) = captures else {
            continue;
        };
        let raw_file = captures.get(1).map(|value| value.as_str()).unwrap_or("");
        let candidate = resolve_path(&cwd.join(raw_file));
        let relative = relative_inside(cwd, &candidate);
        let file = if relative.is_empty() {
            raw_file.to_string()
        } else {
            relative
        };
        let line = captures
            .get(2)
            .and_then(|value| value.as_str().parse::<u64>().ok())
            .unwrap_or(0);
        let column = captures
            .get(3)
            .and_then(|value| value.as_str().parse::<u64>().ok())
            .unwrap_or(0);
        let severity = if captures.get(4).map(|value| value.as_str()) == Some("error") {
            "error"
        } else {
            "warning"
        };
        let rule = captures
            .get(5)
            .map(|value| value.as_str().to_string())
            .unwrap_or_default();
        let message: String = captures
            .get(6)
            .map(|value| value.as_str().chars().take(1000).collect())
            .unwrap_or_default();
        diagnostics.push(json!({
            "file": file,
            "line": line,
            "column": column,
            "severity": severity,
            "source": "tsc",
            "rule": rule,
            "message": message,
        }));
    }
    diagnostics
}

fn parse_eslint_output(stdout: &str, stderr: &str, cwd: &Path) -> Vec<Value> {
    let mut diagnostics = Vec::new();
    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(stdout) {
        for item in items {
            let file_raw = string_value(item.get("filePath"));
            let candidate = resolve_path(&cwd.join(&file_raw));
            let relative = relative_inside(cwd, &candidate);
            let file = if relative.is_empty() {
                file_raw
            } else {
                relative
            };
            let messages = item
                .get("messages")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for message in messages {
                let line = numeric_or_zero(message.get("line"));
                let column = numeric_or_zero(message.get("column"));
                let severity = if numeric_or_zero(message.get("severity")) >= 2.0 {
                    "error"
                } else {
                    "warning"
                };
                let rule = string_value(message.get("ruleId"));
                let text = string_value(message.get("message"));
                diagnostics.push(json!({
                    "file": file,
                    "line": json_line_number(line),
                    "column": json_line_number(column),
                    "severity": severity,
                    "source": "eslint",
                    "rule": rule,
                    "message": text.chars().take(1000).collect::<String>(),
                }));
            }
        }
        return diagnostics;
    }
    let text = format!("{stdout}\n{stderr}");
    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        let Some(captures) = ESLINT_TEXT_RE.captures(trimmed) else {
            continue;
        };
        let raw_file = captures.get(1).map(|value| value.as_str()).unwrap_or("");
        let candidate = resolve_path(&cwd.join(raw_file));
        let relative = relative_inside(cwd, &candidate);
        let file = if relative.is_empty() {
            raw_file.to_string()
        } else {
            relative
        };
        let line = captures
            .get(2)
            .and_then(|value| value.as_str().parse::<u64>().ok())
            .unwrap_or(0);
        let column = captures
            .get(3)
            .and_then(|value| value.as_str().parse::<u64>().ok())
            .unwrap_or(0);
        let severity = captures
            .get(4)
            .map(|value| value.as_str())
            .unwrap_or("error");
        let message: String = captures
            .get(5)
            .map(|value| value.as_str().chars().take(1000).collect())
            .unwrap_or_default();
        let rule = captures
            .get(6)
            .map(|value| value.as_str().trim().to_string())
            .unwrap_or_default();
        diagnostics.push(json!({
            "file": file,
            "line": line,
            "column": column,
            "severity": severity,
            "source": "eslint",
            "rule": rule,
            "message": message,
        }));
    }
    diagnostics
}

fn line_from_output(text: &str) -> u64 {
    LINE_RE
        .captures(text)
        .and_then(|captures| captures.get(1))
        .and_then(|value| value.as_str().parse::<u64>().ok())
        .unwrap_or(0)
}

fn local_bin(cwd: &Path, package_path: &str) -> Option<PathBuf> {
    let candidate = cwd.join("node_modules").join(package_path);
    fs::metadata(&candidate).is_ok().then_some(candidate)
}

fn node_program() -> String {
    std::env::var("AGENTSPLIT_NODE").unwrap_or_else(|_| "node".into())
}

struct Capture {
    stdout: String,
    stderr: String,
    code: Option<i32>,
    timed_out: bool,
    unavailable: bool,
    duration_ms: u64,
}

async fn run_capture(program: &str, args: &[String], cwd: &Path, timeout_ms: u64) -> Capture {
    let started = Instant::now();
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.as_std_mut().creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Capture {
                stdout: String::new(),
                stderr: String::new(),
                code: None,
                timed_out: false,
                unavailable: error.kind() == io::ErrorKind::NotFound,
                duration_ms: started.elapsed().as_millis() as u64,
            };
        }
    };
    let stdout_task = child
        .stdout
        .take()
        .map(|stream| tokio::spawn(read_tail(stream, MAX_OUTPUT_BYTES)));
    let stderr_task = child
        .stderr
        .take()
        .map(|stream| tokio::spawn(read_tail(stream, MAX_OUTPUT_BYTES)));
    let (timed_out, code) =
        match tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()).await {
            Ok(Ok(status)) => (false, status.code()),
            Ok(Err(_)) => (false, Some(-1)),
            Err(_) => {
                terminate_process_tree(&mut child).await;
                (true, None)
            }
        };
    let stdout_bytes = match stdout_task {
        Some(task) => task.await.unwrap_or_default(),
        None => Vec::new(),
    };
    let stderr_bytes = match stderr_task {
        Some(task) => task.await.unwrap_or_default(),
        None => Vec::new(),
    };
    Capture {
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        code,
        timed_out,
        unavailable: false,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

#[derive(Debug)]
struct Target {
    abs: PathBuf,
    rel: String,
}

fn normalize_targets(cwd: &Path, paths: &[String]) -> ApiResult<Vec<Target>> {
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    let root_real = fs::canonicalize(cwd).unwrap_or_else(|_| resolve_path(cwd));
    for raw in paths.iter().take(MAX_TARGETS * 2) {
        if raw.trim().is_empty() {
            continue;
        }
        let candidate = resolve_path(&cwd.join(raw));
        let rel = relative_inside(cwd, &candidate);
        if rel.is_empty() {
            return Err(ApiError::new(
                400,
                "DIAGNOSTICS_PATH_OUTSIDE",
                format!("路径越出项目目录：{raw}"),
            ));
        }
        if seen.contains(&rel) {
            continue;
        }
        let Ok(stat) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if stat.file_type().is_symlink() {
            return Err(ApiError::new(
                400,
                "DIAGNOSTICS_PATH_OUTSIDE",
                format!("不支持检查符号链接：{raw}"),
            ));
        }
        if !stat.is_file() {
            continue;
        }
        let real = fs::canonicalize(&candidate).unwrap_or_default();
        if real.as_os_str().is_empty() || relative_inside(&root_real, &real).is_empty() {
            return Err(ApiError::new(
                400,
                "DIAGNOSTICS_PATH_OUTSIDE",
                format!("路径越出项目目录：{raw}"),
            ));
        }
        if stat.len() > MAX_FILE_BYTES {
            continue;
        }
        seen.insert(rel.clone());
        targets.push(Target {
            abs: candidate,
            rel,
        });
        if targets.len() >= MAX_TARGETS {
            break;
        }
    }
    Ok(targets)
}

fn tail_chars(value: &str, limit: usize) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= limit {
        value.to_string()
    } else {
        chars[chars.len() - limit..].iter().collect()
    }
}

fn check_entry(name: &str, kind: &str, status: &str, extra: Value) -> Value {
    let mut object = Map::new();
    object.insert("name".into(), Value::String(name.to_string()));
    object.insert("kind".into(), Value::String(kind.to_string()));
    object.insert("status".into(), Value::String(status.to_string()));
    if let Value::Object(extra) = extra {
        for (key, value) in extra {
            object.insert(key, value);
        }
    }
    Value::Object(object)
}

pub(crate) async fn get_diagnostics(
    cwd: &Path,
    paths: Vec<String>,
    timeout_ms: Option<f64>,
    commands: Option<Vec<String>>,
    include_tests: bool,
) -> ApiResult<Value> {
    let root = resolve_path(cwd);
    let is_directory = fs::metadata(&root)
        .map(|metadata| metadata.is_dir())
        .unwrap_or(false);
    if !is_directory {
        return Err(ApiError::new(
            400,
            "DIAGNOSTICS_DIR_INVALID",
            format!("诊断目录不存在：{}", root.to_string_lossy()),
        ));
    }
    let budget = match timeout_ms {
        Some(value) if value.is_finite() && value != 0.0 => value.clamp(1000.0, 120_000.0) as u64,
        _ => DEFAULT_TIMEOUT_MS as u64,
    };
    let started = Instant::now();
    let targets = normalize_targets(&root, &paths)?;
    let target_rels: Vec<String> = targets.iter().map(|target| target.rel.clone()).collect();
    let mut checks: Vec<Value> = Vec::new();
    let mut diagnostics: Vec<Value> = Vec::new();

    let node_targets: Vec<&Target> = targets
        .iter()
        .filter(|target| JS_EXTS.contains(&extension_of(&target.rel).as_str()))
        .collect();
    if !node_targets.is_empty() {
        let mut issues: Vec<Value> = Vec::new();
        for target in node_targets.iter().take(20) {
            let args = vec![
                "--check".to_string(),
                target.abs.to_string_lossy().to_string(),
            ];
            let result = run_capture(&node_program(), &args, &root, budget.min(10_000)).await;
            if result.unavailable {
                checks.push(check_entry(
                    "syntax",
                    "syntax",
                    "unavailable",
                    json!({"message": "Node.js --check 不可用"}),
                ));
                break;
            }
            if result.code != Some(0) {
                let source_text = if !result.stderr.is_empty() {
                    result.stderr.as_str()
                } else {
                    result.stdout.as_str()
                };
                let message = source_text
                    .lines()
                    .find(|line| !line.trim().is_empty())
                    .map(|line| line.to_string())
                    .unwrap_or_else(|| "语法检查失败".into());
                issues.push(json!({
                    "file": target.rel,
                    "line": line_from_output(&result.stderr),
                    "column": 0,
                    "severity": "error",
                    "source": "node",
                    "rule": "syntax",
                    "message": message.chars().take(1000).collect::<String>(),
                }));
            }
        }
        diagnostics.extend(issues.clone());
        checks.push(check_entry(
            "syntax",
            "syntax",
            if issues.is_empty() {
                "passed"
            } else {
                "failed"
            },
            json!({"diagnosticCount": issues.len(), "targetCount": node_targets.len()}),
        ));
    } else {
        checks.push(check_entry(
            "syntax",
            "syntax",
            "skipped",
            json!({"message": "没有可检查的 JavaScript 文件"}),
        ));
    }

    let eslint_bin = local_bin(&root, "eslint/bin/eslint.js");
    let eslint_targets: Vec<String> = if target_rels.is_empty() {
        vec![".".to_string()]
    } else {
        target_rels.clone()
    };
    let mut eslint_args: Vec<String> = vec![
        "--format".into(),
        "json".into(),
        "--no-warn-ignored".into(),
        "--".into(),
    ];
    eslint_args.extend(eslint_targets);
    let eslint_result = match &eslint_bin {
        Some(bin) => {
            let mut args = vec![bin.to_string_lossy().to_string()];
            args.extend(eslint_args.clone());
            run_capture(&node_program(), &args, &root, budget.min(30_000)).await
        }
        None => run_capture("eslint", &eslint_args, &root, budget.min(30_000)).await,
    };
    if eslint_result.unavailable {
        checks.push(check_entry(
            "eslint",
            "lint",
            "unavailable",
            json!({"message": "未找到 ESLint"}),
        ));
    } else {
        let parsed = parse_eslint_output(&eslint_result.stdout, &eslint_result.stderr, &root);
        let errors = parsed
            .iter()
            .filter(|item| item["severity"] == "error")
            .count();
        diagnostics.extend(parsed.clone());
        let status = if eslint_result.timed_out {
            "timed_out"
        } else if errors > 0 {
            "failed"
        } else if eslint_result.code == Some(0) {
            "passed"
        } else {
            "failed"
        };
        let mut extra = Map::new();
        extra.insert(
            "exitCode".into(),
            eslint_result
                .code
                .map(|code| json!(code))
                .unwrap_or(Value::Null),
        );
        extra.insert("timedOut".into(), json!(eslint_result.timed_out));
        extra.insert("durationMs".into(), json!(eslint_result.duration_ms));
        extra.insert("diagnosticCount".into(), json!(parsed.len()));
        if eslint_result.code != Some(0) && parsed.is_empty() {
            let message_source = if !eslint_result.stderr.trim().is_empty() {
                eslint_result.stderr.trim()
            } else {
                eslint_result.stdout.trim()
            };
            extra.insert(
                "message".into(),
                Value::String(message_source.chars().take(500).collect()),
            );
        }
        checks.push(check_entry("eslint", "lint", status, Value::Object(extra)));
    }

    let has_tsconfig = root.join("tsconfig.json").exists();
    let ts_targets: Vec<&Target> = targets
        .iter()
        .filter(|target| TS_EXTS.contains(&extension_of(&target.rel).as_str()))
        .collect();
    if has_tsconfig || !ts_targets.is_empty() {
        let tsc_bin = local_bin(&root, "typescript/bin/tsc");
        let mut tsc_args: Vec<String> = vec!["--noEmit".into(), "--pretty".into(), "false".into()];
        if !has_tsconfig && !ts_targets.is_empty() {
            tsc_args.push("--skipLibCheck".into());
            for target in &ts_targets {
                tsc_args.push(target.abs.to_string_lossy().to_string());
            }
        }
        let tsc_result = match &tsc_bin {
            Some(bin) => {
                let mut args = vec![bin.to_string_lossy().to_string()];
                args.extend(tsc_args.clone());
                run_capture(&node_program(), &args, &root, budget.min(60_000)).await
            }
            None => run_capture("tsc", &tsc_args, &root, budget.min(60_000)).await,
        };
        if tsc_result.unavailable {
            checks.push(check_entry(
                "tsc",
                "type",
                "unavailable",
                json!({"message": "未找到 TypeScript 编译器"}),
            ));
        } else {
            let parsed = parse_tsc_output(&tsc_result.stdout, &tsc_result.stderr, &root);
            let errors = parsed
                .iter()
                .filter(|item| item["severity"] == "error")
                .count();
            diagnostics.extend(parsed.clone());
            let status = if tsc_result.timed_out {
                "timed_out"
            } else if errors > 0 {
                "failed"
            } else if tsc_result.code == Some(0) {
                "passed"
            } else {
                "failed"
            };
            let mut extra = Map::new();
            extra.insert(
                "exitCode".into(),
                tsc_result
                    .code
                    .map(|code| json!(code))
                    .unwrap_or(Value::Null),
            );
            extra.insert("timedOut".into(), json!(tsc_result.timed_out));
            extra.insert("durationMs".into(), json!(tsc_result.duration_ms));
            extra.insert("diagnosticCount".into(), json!(parsed.len()));
            if tsc_result.code != Some(0) && parsed.is_empty() {
                let message_source = if !tsc_result.stderr.trim().is_empty() {
                    tsc_result.stderr.trim()
                } else {
                    tsc_result.stdout.trim()
                };
                extra.insert(
                    "message".into(),
                    Value::String(message_source.chars().take(500).collect()),
                );
            }
            checks.push(check_entry("tsc", "type", status, Value::Object(extra)));
        }
    } else {
        checks.push(check_entry(
            "tsc",
            "type",
            "skipped",
            json!({"message": "项目没有 tsconfig.json 或 TypeScript 文件"}),
        ));
    }

    if let Some(commands) = commands.filter(|items| !items.is_empty()) {
        let verified = run_verification(&root, &commands, Some(budget as f64)).await?;
        for check in verified
            .get("checks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let command = check
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let output_tail = check
                .get("outputTail")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let parsed = parse_command_diagnostics(&output_tail);
            diagnostics.extend(parsed.clone());
            let mut extra = Map::new();
            extra.insert(
                "exitCode".into(),
                check.get("exitCode").cloned().unwrap_or(Value::Null),
            );
            extra.insert(
                "timedOut".into(),
                check.get("timedOut").cloned().unwrap_or(json!(false)),
            );
            extra.insert(
                "durationMs".into(),
                check.get("durationMs").cloned().unwrap_or(json!(0)),
            );
            extra.insert("diagnosticCount".into(), json!(parsed.len()));
            extra.insert(
                "message".into(),
                Value::String(tail_chars(&output_tail, 500)),
            );
            checks.push(check_entry(
                &command,
                "verify",
                if check.get("ok") == Some(&json!(true)) {
                    "passed"
                } else {
                    "failed"
                },
                Value::Object(extra),
            ));
        }
    } else if include_tests {
        checks.push(check_entry(
            "tests",
            "test",
            "skipped",
            json!({"message": "未指定测试命令"}),
        ));
    }

    let errors = diagnostics
        .iter()
        .filter(|item| item["severity"] == "error")
        .count();
    let failed_checks = checks
        .iter()
        .filter(|check| check["status"] == "failed" || check["status"] == "timed_out")
        .count();
    if diagnostics.len() > MAX_DIAGNOSTICS {
        diagnostics.truncate(MAX_DIAGNOSTICS);
    }
    Ok(json!({
        "ok": errors == 0 && failed_checks == 0,
        "cwd": root.to_string_lossy(),
        "durationMs": started.elapsed().as_millis() as u64,
        "files": target_rels,
        "diagnostics": diagnostics,
        "checks": checks,
    }))
}

pub(crate) async fn after_write(cwd: &Path, paths: Vec<String>, timeout_ms: Option<f64>) -> Value {
    let budget = timeout_ms
        .filter(|value| value.is_finite() && *value != 0.0)
        .unwrap_or(12_000.0)
        .min(20_000.0);
    match get_diagnostics(cwd, paths, Some(budget), None, false).await {
        Ok(mut value) => {
            let status = if value.get("ok") == Some(&json!(true)) {
                "passed"
            } else {
                "failed"
            };
            if let Some(object) = value.as_object_mut() {
                object.insert("status".into(), Value::String(status.into()));
                object.insert("automatic".into(), Value::Bool(true));
            }
            value
        }
        Err(error) => json!({
            "ok": false,
            "status": "unverified",
            "automatic": true,
            "error": error.body.error,
            "code": error.body.code.clone().unwrap_or_else(|| "DIAGNOSTICS_FAILED".into()),
            "diagnostics": [],
            "checks": [],
            "durationMs": 0,
        }),
    }
}

pub(crate) async fn handle(state: &AppState, method: &Method, body: &Value) -> ApiResult<Value> {
    if *method != Method::POST {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    if let Some(client_error) = body.get("clientError") {
        if !client_error.is_object() {
            return Err(ApiError::invalid("clientError must be an object"));
        }
        state.record_client_error(client_error);
        return Ok(json!({"ok": true}));
    }
    let raw = body
        .get("path")
        .filter(|value| js_truthy(value))
        .or_else(|| body.get("cwd").filter(|value| js_truthy(value)))
        .map(command_value)
        .unwrap_or_default();
    let root = if raw.is_empty() {
        resolve_path(&state.config.cwd)
    } else {
        resolve_path(Path::new(&raw))
    };
    let paths: Vec<String> = match body.get("paths") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        _ => match body.get("file") {
            Some(Value::String(file)) => vec![file.clone()],
            _ => Vec::new(),
        },
    };
    let commands: Vec<String> = body
        .get("commands")
        .and_then(Value::as_array)
        .map(|items| items.iter().map(command_value).collect())
        .unwrap_or_default();
    let include_tests = body.get("includeTests") == Some(&Value::Bool(true));
    let timeout_ms = number_value(body.get("timeoutMs"));
    get_diagnostics(
        &root,
        paths,
        timeout_ms,
        if commands.is_empty() {
            None
        } else {
            Some(commands)
        },
        include_tests,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tsc_eslint_and_command_output() {
        let tsc = parse_tsc_output(
            "src/a.ts(12,4): error TS2322: Bad type\nsrc\\b.ts:3:2 - warning TS6133: Unused\nplain\n",
            "",
            Path::new("C:/repo"),
        );
        assert_eq!(tsc.len(), 2);
        assert_eq!(tsc[0]["file"], "src/a.ts");
        assert_eq!(tsc[0]["line"], 12);
        assert_eq!(tsc[0]["column"], 4);
        assert_eq!(tsc[0]["severity"], "error");
        assert_eq!(tsc[0]["rule"], "TS2322");
        assert_eq!(tsc[1]["severity"], "warning");

        let eslint = parse_eslint_output(
            r#"[{"filePath":"C:/repo/src/a.js","messages":[{"line":2,"column":3,"severity":2,"ruleId":"no-undef","message":"bad"}]}]"#,
            "",
            Path::new("C:/repo"),
        );
        assert_eq!(eslint.len(), 1);
        assert_eq!(eslint[0]["source"], "eslint");
        assert_eq!(eslint[0]["line"], 2);
        assert_eq!(eslint[0]["severity"], "error");
        assert_eq!(eslint[0]["rule"], "no-undef");

        let text = parse_eslint_output(
            "src/b.js:3:2: warning Unexpected x no-unused-vars\n",
            "",
            Path::new("C:/repo"),
        );
        assert_eq!(text.len(), 1);
        assert_eq!(text[0]["severity"], "warning");
        assert_eq!(text[0]["rule"], "no-unused-vars");
        assert_eq!(text[0]["message"], "Unexpected x");

        let parsed = parse_command_diagnostics("src/a.ts:5:1: error TS1005: ';' expected\n");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["source"], "tsc");
    }

    #[test]
    fn rejects_targets_outside_project_and_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.js"), "const a = 1;\n").unwrap();
        let outside = temp.path().join("outside.js");
        fs::write(&outside, "x\n").unwrap();
        let error = normalize_targets(&root, &["../outside.js".into()]).unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("DIAGNOSTICS_PATH_OUTSIDE"));
        let error = normalize_targets(&root, &[".".into()]).unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("DIAGNOSTICS_PATH_OUTSIDE"));
        let targets = normalize_targets(&root, &["a.js".into(), "missing.js".into()]).unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].rel, "a.js");
    }

    #[tokio::test]
    async fn reports_node_syntax_errors_and_after_write() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("bad.js"), "function broken( {\n").unwrap();
        let result = get_diagnostics(&root, vec!["bad.js".into()], Some(10_000.0), None, false)
            .await
            .unwrap();
        assert_eq!(result["ok"], false);
        let checks = result["checks"].as_array().unwrap();
        let syntax = checks
            .iter()
            .find(|check| check["name"] == "syntax")
            .unwrap();
        assert_eq!(syntax["status"], "failed");
        let diagnostics = result["diagnostics"].as_array().unwrap();
        assert!(
            diagnostics
                .iter()
                .any(|item| item["file"] == "bad.js" && item["source"] == "node")
        );
        let ts_skipped = checks.iter().find(|check| check["name"] == "tsc").unwrap();
        assert_eq!(ts_skipped["status"], "skipped");

        fs::write(root.join("bad.js"), "const ok = 1;\n").unwrap();
        let after = after_write(&root, vec!["bad.js".into()], Some(10_000.0)).await;
        assert_eq!(after["automatic"], true);
        let syntax = after["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|check| check["name"] == "syntax")
            .unwrap();
        assert_eq!(syntax["status"], "passed", "{after}");
        let missing = after_write(&temp.path().join("missing"), vec![], None).await;
        assert_eq!(missing["status"], "unverified");
        assert_eq!(missing["code"], "DIAGNOSTICS_DIR_INVALID");

        let with_commands = get_diagnostics(
            &root,
            vec!["bad.js".into()],
            Some(10_000.0),
            Some(vec!["echo hello".into()]),
            true,
        )
        .await
        .unwrap();
        assert!(
            with_commands["checks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|check| {
                    check["kind"] == "verify"
                        && check["name"] == "echo hello"
                        && check["status"] == "passed"
                }),
            "{with_commands}"
        );
    }
}
