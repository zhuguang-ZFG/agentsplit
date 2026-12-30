//! Remote command validation, safety policy and execution preparation.
//!
//! Legacy reference: `src/remote-command.js` and
//! `src/capabilities/command-policy.js`.
use crate::remote_ssh::{remote_run_invocation, shell_quote};
use crate::{ApiError, ApiResult};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, sync::LazyLock};

pub(crate) const MAX_COMMAND_CHARS: usize = 20_000;
const MIN_TIMEOUT_MS: u64 = 1_000;
pub(crate) const MAX_SYNC_TIMEOUT_MS: u64 = 600_000;
pub(crate) const MAX_BACKGROUND_TIMEOUT_MS: u64 = 3_600_000;
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_QUEUE_TIMEOUT_MS: u64 = 30_000;
const MAX_QUEUE_TIMEOUT_MS: u64 = 600_000;

static POSIX_DOCKER_SHELL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:/bin/|/usr/bin/)?(?:sh|bash|zsh|ash|dash|ksh)(?:\s.*)?\z")
        .expect("docker shell pattern")
});
static CATASTROPHIC_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (
            r#"(?:^|[\r\n;&|]|\s)rm\s+(?:-[^\s;|&]+\s+)*(?:--\s+)*(?:"|')?(?:/(?:\*|\.\.?)?|~/(?:\*|\.\.?)?|~|\$HOME(?:/(?:\*|\.\.?)?)?)(?:"|')?(?:\s|$|[;&|])"#,
            "删除根目录或用户主目录",
        ),
        (
            r#"(?:^|[\r\n;&|]|\s)rm\s+(?:-[^\s;|&]+\s+)*(?:--\s+)*(?:"|')?/(?:etc|usr|bin|sbin|boot|dev|proc|sys|lib|lib64|var|root)(?:"|')?/?(?:\s|$|[;&|])"#,
            "删除受保护的系统目录",
        ),
        (
            r#"(?:^|[\r\n;&|]|\s)rm\s+(?:-[^\s;|&]+\s+)*(?:--\s+)*(?:"|')?/root/\.ssh(?:/[^\s;|&]*)?(?:"|')?(?:\s|$|[;&|])"#,
            "删除 SSH 密钥目录",
        ),
        (
            r"(?:^|[\r\n;&|])\s*(?:sudo\s+)?mkfs(?:\.[a-z0-9]+)?\b",
            "格式化文件系统",
        ),
        (r"\bdd\s+[^\n]*\bof=/dev/", "直接写入块设备"),
        (
            r"(?:^|[\r\n;&|])\s*(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt)\b",
            "关闭或重启主机",
        ),
        (r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:", "fork bomb"),
        (
            r"\b(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|zsh|powershell|pwsh)\b",
            "管道执行远程脚本",
        ),
        (
            r"\bchmod\s+-R\s+777\s+/(?:\s|$)",
            "递归修改根目录权限",
        ),
        (
            r"\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f(?:\s|$))",
            "强制推送 Git 分支",
        ),
    ]
    .into_iter()
    .map(|(pattern, reason)| {
        (
            Regex::new(&format!("(?i){pattern}")).expect("command policy pattern"),
            reason,
        )
    })
    .collect()
});

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn has_control(text: &str) -> bool {
    text.chars()
        .any(|ch| matches!(ch as u32, 0x00..=0x1f | 0x7f))
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn js_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Number(number) => number.as_f64(),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        Value::Array(items) => {
            if items.is_empty() {
                Some(0.0)
            } else if items.len() == 1 {
                js_number(items.first())
            } else {
                None
            }
        }
        Value::Object(_) => None,
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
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

pub(crate) fn clean_command(value: Option<&Value>) -> ApiResult<String> {
    let Some(Value::String(text)) = value else {
        return Err(error(400, "INVALID_ARGUMENTS", "command 必须是非空字符串"));
    };
    if text.trim().is_empty() {
        return Err(error(400, "INVALID_ARGUMENTS", "command 必须是非空字符串"));
    }
    if utf16_len(text) > MAX_COMMAND_CHARS {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("command 过长（最多 {MAX_COMMAND_CHARS} 字符）"),
        ));
    }
    if text
        .chars()
        .any(|ch| matches!(ch as u32, 0x00..=0x08 | 0x0b..=0x1f | 0x7f))
    {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "command 包含非法控制字符（仅允许换行与制表符）",
        ));
    }
    Ok(text.clone())
}

pub(crate) fn clean_cwd(value: Option<&Value>) -> ApiResult<String> {
    let raw = match value {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(Value::String(raw)) if raw.is_empty() => return Ok(String::new()),
        Some(Value::String(raw)) => raw.as_str(),
        _ => return Err(error(400, "INVALID_ARGUMENTS", "cwd 必须是字符串")),
    };
    let text = raw.trim();
    if text.is_empty()
        || utf16_len(text) > 4096
        || has_control(text)
        || !text.starts_with('/')
        || text.contains('\\')
    {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            "cwd 必须是绝对 POSIX 路径（以 / 开头，且不能包含反斜杠）",
        ));
    }
    Ok(posix_normalize(text))
}

pub(crate) fn clean_timeout(value: Option<&Value>, max: u64) -> ApiResult<u64> {
    clean_timeout_with_fallback(value, max, DEFAULT_TIMEOUT_MS)
}

pub(crate) fn clean_timeout_with_fallback(
    value: Option<&Value>,
    max: u64,
    fallback: u64,
) -> ApiResult<u64> {
    if matches!(value, None | Some(Value::Null)) {
        return Ok(fallback);
    }
    let Some(parsed) = js_number(value) else {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("timeoutMs 必须是 {MIN_TIMEOUT_MS}–{max} 的整数"),
        ));
    };
    if !parsed.is_finite()
        || parsed.fract() != 0.0
        || parsed < MIN_TIMEOUT_MS as f64
        || parsed > max as f64
    {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("timeoutMs 必须是 {MIN_TIMEOUT_MS}–{max} 的整数"),
        ));
    }
    Ok(parsed as u64)
}

pub(crate) fn clean_queue_timeout(value: Option<&Value>) -> ApiResult<u64> {
    if matches!(value, None | Some(Value::Null)) {
        return Ok(DEFAULT_QUEUE_TIMEOUT_MS);
    }
    let Some(parsed) = js_number(value) else {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("queueTimeoutMs 必须是 0–{MAX_QUEUE_TIMEOUT_MS} 的整数"),
        ));
    };
    if !parsed.is_finite()
        || parsed.fract() != 0.0
        || parsed < 0.0
        || parsed > MAX_QUEUE_TIMEOUT_MS as f64
    {
        return Err(error(
            400,
            "INVALID_ARGUMENTS",
            format!("queueTimeoutMs 必须是 0–{MAX_QUEUE_TIMEOUT_MS} 的整数"),
        ));
    }
    Ok(parsed as u64)
}

pub(crate) fn build_remote_exec_script(command: &str, cwd: &str) -> String {
    let quoted = shell_quote(command);
    let runner = format!(
        "if command -v bash >/dev/null 2>&1; then exec bash -lc {quoted}; else exec sh -lc {quoted}; fi"
    );
    if cwd.is_empty() {
        runner
    } else {
        format!("cd -- {} && {runner}", shell_quote(cwd))
    }
}

pub(crate) fn assert_remote_executable(workspace: &Value) -> ApiResult<()> {
    let Some(remote) = workspace.get("remote").filter(|value| value.is_object()) else {
        return Err(error(
            400,
            "REMOTE_TYPE_UNSUPPORTED",
            "不支持远程执行的工作区类型",
        ));
    };
    match remote.get("kind").and_then(Value::as_str) {
        Some("ssh") => Ok(()),
        Some("docker") => {
            let shell = remote
                .get("shell")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !shell.is_empty() && !POSIX_DOCKER_SHELL_RE.is_match(shell) {
                return Err(error(
                    400,
                    "REMOTE_TYPE_UNSUPPORTED",
                    "远程操作仅支持 POSIX shell 的 Docker 工作区",
                ));
            }
            Ok(())
        }
        _ => Err(error(
            400,
            "REMOTE_TYPE_UNSUPPORTED",
            "不支持远程执行的工作区类型",
        )),
    }
}

pub(crate) fn evaluate_command_policy(
    command: &str,
    allow_dangerous: bool,
) -> (bool, &'static str, String) {
    if command.trim().is_empty() {
        return (true, "none", String::new());
    }
    for (pattern, reason) in CATASTROPHIC_PATTERNS.iter() {
        if pattern.is_match(command) {
            if allow_dangerous {
                return (true, "high", format!("override:{reason}"));
            }
            return (false, "critical", (*reason).to_string());
        }
    }
    (true, "normal", String::new())
}

pub(crate) fn assert_command_allowed(
    command: &str,
    env: &HashMap<String, String>,
) -> ApiResult<()> {
    let allow_dangerous = env
        .get("AGENTSPLIT_ALLOW_DANGEROUS_COMMANDS")
        .is_some_and(|value| value == "1");
    let (allowed, risk, reason) = evaluate_command_policy(command, allow_dangerous);
    if !allowed {
        let mut failure = error(
            403,
            "DANGEROUS_COMMAND_BLOCKED",
            format!(
                "命令被安全策略拒绝（{reason}）；如确需执行，请由操作者设置 AGENTSPLIT_ALLOW_DANGEROUS_COMMANDS=1"
            ),
        );
        failure.body.details = Some(json!({
            "allowed": false,
            "risk": risk,
            "reason": reason,
        }));
        return Err(failure);
    }
    Ok(())
}

pub(crate) fn describe_remote_workspace(workspace: &Value) -> Value {
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let id = workspace.get("id").cloned().unwrap_or(Value::Null);
    let name = workspace.get("name").cloned().unwrap_or(Value::Null);
    let mut output = Map::new();
    output.insert("id".into(), id);
    output.insert("name".into(), name);
    if let Some(role) = workspace.get("role").filter(|value| truthy(Some(value))) {
        output.insert("role".into(), role.clone());
    }
    if remote.get("kind").and_then(Value::as_str) == Some("docker") {
        output.insert("kind".into(), json!("docker"));
        output.insert(
            "container".into(),
            remote.get("container").cloned().unwrap_or(Value::Null),
        );
        if let Some(user) = remote.get("user").filter(|value| truthy(Some(value))) {
            output.insert("user".into(), user.clone());
        }
        if let Some(limit) = workspace
            .get("maxConcurrent")
            .filter(|value| truthy(Some(value)))
        {
            output.insert("maxConcurrent".into(), limit.clone());
        }
        if let Some(workdir) = remote.get("workdir").filter(|value| truthy(Some(value))) {
            output.insert("cwd".into(), workdir.clone());
        }
    } else {
        output.insert("kind".into(), json!("ssh"));
        output.insert(
            "host".into(),
            remote.get("host").cloned().unwrap_or(Value::Null),
        );
        if let Some(user) = remote.get("user").filter(|value| truthy(Some(value))) {
            output.insert("user".into(), user.clone());
        }
        if let Some(port) = remote.get("port").filter(|value| truthy(Some(value))) {
            output.insert("port".into(), port.clone());
        }
        if let Some(limit) = workspace
            .get("maxConcurrent")
            .filter(|value| truthy(Some(value)))
        {
            output.insert("maxConcurrent".into(), limit.clone());
        }
        if let Some(cwd) = remote.get("cwd").filter(|value| truthy(Some(value))) {
            output.insert("cwd".into(), cwd.clone());
        }
    }
    Value::Object(output)
}

pub(crate) fn prepare_workspace_summary(workspace: &Value) -> Value {
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    let mut output = Map::new();
    output.insert(
        "id".into(),
        workspace.get("id").cloned().unwrap_or(Value::Null),
    );
    output.insert(
        "name".into(),
        workspace.get("name").cloned().unwrap_or(Value::Null),
    );
    if let Some(role) = workspace.get("role").filter(|value| truthy(Some(value))) {
        output.insert("role".into(), role.clone());
    }
    let kind = remote
        .get("kind")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("ssh");
    output.insert("kind".into(), json!(kind));
    if kind == "docker" {
        output.insert(
            "container".into(),
            remote.get("container").cloned().unwrap_or(Value::Null),
        );
    } else {
        output.insert(
            "host".into(),
            remote.get("host").cloned().unwrap_or(Value::Null),
        );
        if let Some(user) = remote.get("user").filter(|value| truthy(Some(value))) {
            output.insert("user".into(), user.clone());
        }
        if let Some(port) = remote.get("port").filter(|value| truthy(Some(value))) {
            output.insert("port".into(), port.clone());
        }
    }
    if let Some(cwd) = remote.get("cwd").filter(|value| truthy(Some(value))) {
        output.insert("cwd".into(), cwd.clone());
    }
    if let Some(limit) = workspace
        .get("maxConcurrent")
        .filter(|value| truthy(Some(value)))
    {
        output.insert("maxConcurrent".into(), limit.clone());
    }
    Value::Object(output)
}

#[derive(Debug)]
pub(crate) struct PreparedRemoteExecution {
    pub(crate) cwd: String,
    pub(crate) executable: String,
    pub(crate) args: Vec<String>,
}

pub(crate) fn prepare_remote_execution(
    workspace: &Value,
    command: &str,
    cwd: &str,
    env: &HashMap<String, String>,
) -> ApiResult<PreparedRemoteExecution> {
    assert_remote_executable(workspace)?;
    assert_command_allowed(command, env)?;
    let remote = workspace.get("remote").cloned().unwrap_or(Value::Null);
    if remote.get("kind").and_then(Value::as_str) == Some("docker") {
        let workdir = remote.get("workdir").and_then(Value::as_str).unwrap_or("");
        let effective_cwd = if cwd.is_empty() {
            workdir.to_string()
        } else {
            cwd.to_string()
        };
        let script = build_remote_exec_script(command, "");
        let target = if effective_cwd.is_empty() {
            remote.clone()
        } else {
            let mut target = remote.clone();
            if let Some(object) = target.as_object_mut() {
                object.insert("workdir".into(), json!(effective_cwd));
            }
            target
        };
        let Some((executable, args)) = remote_run_invocation(&target, &script, env) else {
            return Err(error(
                400,
                "REMOTE_TYPE_UNSUPPORTED",
                "不支持远程执行的工作区类型",
            ));
        };
        return Ok(PreparedRemoteExecution {
            cwd: effective_cwd,
            executable,
            args,
        });
    }
    let remote_cwd = remote.get("cwd").and_then(Value::as_str).unwrap_or("");
    let effective_cwd = if cwd.is_empty() {
        remote_cwd.to_string()
    } else {
        cwd.to_string()
    };
    let script = build_remote_exec_script(command, &effective_cwd);
    let Some((executable, args)) = remote_run_invocation(&remote, &script, env) else {
        return Err(error(
            400,
            "REMOTE_TYPE_UNSUPPORTED",
            "不支持远程执行的工作区类型",
        ));
    };
    Ok(PreparedRemoteExecution {
        cwd: effective_cwd,
        executable,
        args,
    })
}

pub(crate) fn command_preview(command: &str, max: usize) -> String {
    let mut text: String = command
        .chars()
        .map(|ch| {
            if matches!(ch as u32, 0x00..=0x1f | 0x7f) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    text = text.trim().to_string();
    let patterns: [(Regex, &str); 4] = [
        (
            Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+").expect("bearer pattern"),
            "Bearer [redacted]",
        ),
        (
            Regex::new(r"\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs]|AKIA|AIza)[A-Za-z0-9_-]{8,}\b")
                .expect("token pattern"),
            "[redacted]",
        ),
        (
            Regex::new(r"(?i)([?&](?:token|key|api[_-]?key|apikey|secret|password|sig|signature)=)[^&\s#]+")
                .expect("query secret pattern"),
            "$1[redacted]",
        ),
        (
            Regex::new(r#"(?i)\b(token|secret|password|api[_-]?key|apikey)\s*[:=]\s*["']?[^\s"',;]+"#)
                .expect("assignment secret pattern"),
            "$1=[redacted]",
        ),
    ];
    for (pattern, replacement) in patterns {
        text = pattern.replace_all(&text, replacement).into_owned();
    }
    if text.encode_utf16().count() <= max {
        return text;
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_commands_cwds_and_timeouts() {
        assert_eq!(clean_command(Some(&json!("echo ok"))).unwrap(), "echo ok");
        assert_eq!(
            clean_command(Some(&json!("   "))).unwrap_err().body.error,
            "command 必须是非空字符串"
        );
        assert!(clean_command(Some(&json!("a\u{0000}b"))).is_err());
        assert_eq!(clean_command(Some(&json!("a\nb\tc"))).unwrap(), "a\nb\tc");
        assert_eq!(
            clean_cwd(Some(&json!("/srv//app/../app/"))).unwrap(),
            "/srv/app/"
        );
        assert!(clean_cwd(Some(&json!("relative"))).is_err());
        assert!(clean_cwd(Some(&json!("/bad\\path"))).is_err());
        assert_eq!(clean_cwd(Some(&json!(""))).unwrap(), "");
        assert_eq!(clean_service_timeout(), 120_000);
        assert_eq!(
            clean_timeout(Some(&json!("5000")), MAX_SYNC_TIMEOUT_MS).unwrap(),
            5000
        );
        assert!(clean_timeout(Some(&json!(999)), MAX_SYNC_TIMEOUT_MS).is_err());
        assert_eq!(clean_queue_timeout(None).unwrap(), 30_000);
        assert_eq!(clean_queue_timeout(Some(&json!(0))).unwrap(), 0);
        assert!(clean_queue_timeout(Some(&json!(600_001))).is_err());
    }

    fn clean_service_timeout() -> u64 {
        clean_timeout(None, MAX_SYNC_TIMEOUT_MS).unwrap()
    }

    #[test]
    fn blocks_catastrophic_commands_unless_overridden() {
        assert!(evaluate_command_policy("echo ok", false).0);
        assert!(!evaluate_command_policy("rm -rf /", false).0);
        assert!(!evaluate_command_policy("rm -rf ~", false).0);
        assert!(!evaluate_command_policy("echo hi && mkfs.ext4 /dev/sda", false).0);
        assert!(!evaluate_command_policy("git push origin main --force", false).0);
        let mut env = HashMap::new();
        let blocked = assert_command_allowed("rm -rf /", &env).unwrap_err();
        assert_eq!(blocked.status.as_u16(), 403);
        assert_eq!(
            blocked.body.code.as_deref(),
            Some("DANGEROUS_COMMAND_BLOCKED")
        );
        env.insert("AGENTSPLIT_ALLOW_DANGEROUS_COMMANDS".into(), "1".into());
        assert!(assert_command_allowed("rm -rf /", &env).is_ok());
    }

    #[test]
    fn prepares_ssh_and_docker_execution() {
        let env = HashMap::new();
        let ssh = json!({
            "id": "rw_ssh", "name": "ssh", "role": "build", "maxConcurrent": 2,
            "remote": {"kind": "ssh", "host": "example.com", "user": "deploy", "port": 2222, "identityFile": "", "cwd": "/srv/app"}
        });
        let prepared = prepare_remote_execution(&ssh, "printf ok", "/other", &env).unwrap();
        assert_eq!(prepared.cwd, "/other");
        assert_eq!(prepared.executable, "ssh");
        assert!(prepared.args.last().unwrap().contains("cd -- '/other' &&"));
        assert!(
            prepared
                .args
                .last()
                .unwrap()
                .contains("exec bash -lc 'printf ok'")
        );
        let summary = describe_remote_workspace(&ssh);
        assert_eq!(summary["kind"], "ssh");
        assert_eq!(summary["host"], "example.com");
        assert_eq!(summary["port"], 2222);
        assert_eq!(summary["cwd"], "/srv/app");
        let job_summary = prepare_workspace_summary(&ssh);
        assert_eq!(job_summary["maxConcurrent"], 2);

        let docker = json!({
            "id": "rw_docker", "name": "docker",
            "remote": {"kind": "docker", "container": "dev-box", "workdir": "/workspace", "shell": "/bin/sh", "user": ""}
        });
        let prepared = prepare_remote_execution(&docker, "printf ok", "/other", &env).unwrap();
        assert_eq!(prepared.cwd, "/other");
        assert!(prepared.args.contains(&"/other".to_string()));
        let bad = json!({
            "id": "rw_win", "name": "win",
            "remote": {"kind": "docker", "container": "dev-box", "shell": "powershell"}
        });
        assert_eq!(
            prepare_remote_execution(&bad, "echo ok", "", &env)
                .unwrap_err()
                .body
                .code
                .as_deref(),
            Some("REMOTE_TYPE_UNSUPPORTED")
        );
        assert_eq!(
            command_preview(
                "curl -H 'Authorization: Bearer abcdef123456' https://x?token=secret",
                160
            ),
            "curl -H 'Authorization: Bearer [redacted]' https://x?token=[redacted]"
        );
    }
}
