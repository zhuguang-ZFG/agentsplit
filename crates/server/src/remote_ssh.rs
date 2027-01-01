//! SSH / Docker remote command execution helpers.
//!
//! Legacy reference: `src/remote-ssh.js`.
use serde_json::Value;
use std::{collections::HashMap, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

pub(crate) const MAX_REMOTE_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct RemoteOutcome {
    pub(crate) ok: bool,
    pub(crate) code: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stdout_bytes: Vec<u8>,
    pub(crate) stderr: String,
    pub(crate) message: String,
    pub(crate) too_large: bool,
    pub(crate) timed_out: bool,
}

impl RemoteOutcome {
    fn failure(
        code: Option<i32>,
        stdout: String,
        stderr: String,
        message: String,
        too_large: bool,
        timed_out: bool,
    ) -> Self {
        Self {
            ok: false,
            code,
            stdout_bytes: stdout.as_bytes().to_vec(),
            stdout,
            stderr,
            message,
            too_large,
            timed_out,
        }
    }
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn remote_string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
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

fn remote_port_text(value: Option<&Value>) -> Option<String> {
    if !truthy(value) {
        return None;
    }
    match value {
        Some(Value::Number(number)) => Some(number.to_string()),
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Bool(_)) => Some("true".into()),
        _ => None,
    }
}

/// Build a direct non-interactive SSH argv for a normalized remote target.
pub(crate) fn ssh_invocation(
    remote: &Value,
    env: &HashMap<String, String>,
) -> (String, Vec<String>) {
    let mut args: Vec<String> = [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "StrictHostKeyChecking=accept-new",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    if let Some(port) = remote_port_text(remote.get("port")) {
        args.push("-p".into());
        args.push(port);
    }
    let identity_file = remote_string(remote, "identityFile");
    if !identity_file.is_empty() {
        args.push("-i".into());
        args.push(identity_file.into());
        args.push("-o".into());
        args.push("IdentitiesOnly=yes".into());
    }
    if !cfg!(windows) && env.get("AGENTSPLIT_SSH_NO_MULTIPLEX").map(String::as_str) != Some("1") {
        for value in [
            "-o",
            "ControlMaster=auto",
            "-o",
            "ControlPath=/tmp/agentsplit-ssh-%C",
            "-o",
            "ControlPersist=60",
        ] {
            args.push(value.into());
        }
    }
    add_forwards(remote, &mut args);
    args.push(destination(remote));
    let command = env
        .get("AGENTSPLIT_SSH")
        .filter(|value| !value.is_empty())
        .cloned()
        .unwrap_or_else(|| "ssh".to_string());
    (command, args)
}

fn add_forwards(remote: &Value, args: &mut Vec<String>) {
    if let Some(forwards) = remote.get("forwards").and_then(Value::as_array) {
        for rule in forwards {
            let kind = rule.get("type").and_then(Value::as_str).unwrap_or("local");
            let bind = rule
                .get("bind")
                .and_then(Value::as_str)
                .unwrap_or("127.0.0.1");
            let port = rule
                .get("port")
                .and_then(Value::as_u64)
                .map(|value| value.to_string())
                .unwrap_or_default();
            let flag = match kind {
                "remote" => "-R",
                "dynamic" => "-D",
                _ => "-L",
            };
            args.push(flag.into());
            if kind == "dynamic" {
                args.push(format!("{bind}:{port}"));
            } else {
                let host = rule.get("host").and_then(Value::as_str).unwrap_or("");
                let target_port = rule
                    .get("targetPort")
                    .and_then(Value::as_u64)
                    .map(|value| value.to_string())
                    .unwrap_or_default();
                args.push(format!("{bind}:{port}:{host}:{target_port}"));
            }
        }
    }
}

fn destination(remote: &Value) -> String {
    let host = remote_string(remote, "host");
    let user = remote_string(remote, "user");
    if user.is_empty() {
        host.to_owned()
    } else {
        format!("{user}@{host}")
    }
}

/// Interactive PTYs must not use the BatchMode/-T flags of the job runner.
pub(crate) fn terminal_invocation(remote: &Value) -> (String, Vec<String>) {
    let executable = |key, default: &str| {
        std::env::var(key)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default.to_owned())
    };
    if remote["kind"] == "ssh" {
        let mut args = vec!["-t".to_string()];
        add_forwards(remote, &mut args);
        if let Some(port) = remote_port_text(remote.get("port")) {
            args.extend(["-p".into(), port]);
        }
        let identity = remote_string(remote, "identityFile");
        if !identity.is_empty() {
            args.extend(["-i".into(), identity.to_owned()]);
        }
        args.push(destination(remote));
        let cwd = remote_string(remote, "cwd");
        if !cwd.is_empty() {
            args.push(format!(
                r#"cd -- {} && exec "${{SHELL:-/bin/sh}}" -l"#,
                shell_quote(cwd)
            ));
        }
        (executable("AGENTSPLIT_SSH", "ssh"), args)
    } else {
        let mut args = vec!["exec".into(), "-it".into()];
        for (key, flag) in [("user", "-u"), ("workdir", "-w")] {
            let value = remote_string(remote, key);
            if !value.is_empty() {
                args.extend([flag.into(), value.to_owned()]);
            }
        }
        args.push(remote_string(remote, "container").to_owned());
        let shell = remote_string(remote, "shell");
        if !shell.is_empty() {
            args.push(shell.to_owned());
        }
        (executable("AGENTSPLIT_DOCKER", "docker"), args)
    }
}

/// Build an argv invocation for an SSH shell or a POSIX Docker container.
pub(crate) fn remote_run_invocation(
    remote: &Value,
    script: &str,
    env: &HashMap<String, String>,
) -> Option<(String, Vec<String>)> {
    match remote.get("kind").and_then(Value::as_str) {
        Some("ssh") => {
            let (command, mut args) = ssh_invocation(remote, env);
            args.push(script.to_string());
            Some((command, args))
        }
        Some("docker") => {
            let mut args: Vec<String> = vec!["exec".into(), "-i".into()];
            let user = remote_string(remote, "user");
            if !user.is_empty() {
                args.push("-u".into());
                args.push(user.into());
            }
            let workdir = remote_string(remote, "workdir");
            if !workdir.is_empty() {
                args.push("-w".into());
                args.push(workdir.into());
            }
            args.push(remote_string(remote, "container").into());
            let shell = remote_string(remote, "shell");
            args.push(if shell.is_empty() {
                "/bin/sh".into()
            } else {
                shell.into()
            });
            args.push("-c".into());
            args.push(script.to_string());
            let command = env
                .get("AGENTSPLIT_DOCKER")
                .filter(|value| !value.is_empty())
                .cloned()
                .unwrap_or_else(|| "docker".to_string());
            Some((command, args))
        }
        _ => None,
    }
}

/// Classify transport/auth failures without exposing credentials or bodies.
pub(crate) fn classify_remote_outcome(result: &RemoteOutcome) -> &'static str {
    if result.ok {
        return "ok";
    }
    if result.timed_out {
        return "timeout";
    }
    if result.too_large {
        return "output_limit";
    }
    let text = format!("{}\n{}", result.stderr, result.message)
        .trim()
        .to_ascii_lowercase();
    if text.contains("permission denied")
        || text.contains("authentication failed")
        || text.contains("too many authentication failures")
        || text.contains("no supported authentication")
    {
        return "auth";
    }
    if text.contains("host key verification failed")
        || text.contains("remote host identification has changed")
    {
        return "hostkey";
    }
    if [
        "could not resolve",
        "connection refused",
        "connection timed out",
        "no route to host",
        "network is unreachable",
        "operation timed out",
        "connection closed",
        "connection reset",
    ]
    .iter()
    .any(|needle| text.contains(needle))
    {
        return "network";
    }
    "exit"
}

fn kill_process_tree(child: &mut tokio::process::Child, pid: Option<u32>) {
    if let Some(pid) = pid {
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(not(windows))]
        {
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &format!("-{pid}")])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    let _ = child.start_kill();
}

async fn run_remote_invocation(
    executable: &str,
    args: &[String],
    env: &HashMap<String, String>,
    input: Option<&[u8]>,
    timeout_ms: u64,
    max_bytes: usize,
) -> RemoteOutcome {
    #[cfg(windows)]
    {
        let lower = executable.to_lowercase();
        if lower.ends_with(".cmd") || lower.ends_with(".bat") {
            if let Err(message) = crate::open_file::quote_batch_argument(executable) {
                return RemoteOutcome::failure(
                    None,
                    String::new(),
                    String::new(),
                    message,
                    false,
                    false,
                );
            }
            for arg in args {
                if let Err(message) = crate::open_file::quote_batch_argument(arg) {
                    return RemoteOutcome::failure(
                        None,
                        String::new(),
                        String::new(),
                        message,
                        false,
                        false,
                    );
                }
            }
        }
    }
    let (program, arguments, verbatim) =
        crate::open_file::resolve_command_invocation(executable, args, env);
    let mut command = Command::new(&program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if verbatim && !arguments.is_empty() {
            command.args(&arguments[..arguments.len() - 1]);
            command.as_std_mut().raw_arg(arguments.last().unwrap());
        } else {
            command.args(&arguments);
        }
        command.creation_flags(0x08000000);
    }
    #[cfg(not(windows))]
    {
        let _ = verbatim;
        command.args(&arguments);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return RemoteOutcome::failure(
                None,
                String::new(),
                String::new(),
                error.to_string(),
                false,
                false,
            );
        }
    };
    let pid = child.id();
    let mut stdout = child.stdout.take().expect("stdout piped");
    let mut stderr = child.stderr.take().expect("stderr piped");
    if let Some(data) = input {
        let mut stdin = child.stdin.take();
        let bytes = data.to_vec();
        tokio::spawn(async move {
            if let Some(mut stdin) = stdin.take() {
                let _ = stdin.write_all(&bytes).await;
                let _ = stdin.shutdown().await;
            }
        });
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.max(1));
    let mut out_bytes = Vec::new();
    let mut err_bytes = Vec::new();
    let mut out_buf = [0u8; 8192];
    let mut err_buf = [0u8; 8192];
    let mut out_done = false;
    let mut err_done = false;
    let mut status: Option<std::io::Result<std::process::ExitStatus>> = None;
    let mut timed_out = false;
    let mut too_large = false;
    let mut too_large_stream = "stdout";
    loop {
        if status.is_some() && out_done && err_done {
            break;
        }
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                timed_out = true;
                break;
            }
            read = stdout.read(&mut out_buf), if !out_done => {
                match read {
                    Ok(0) => out_done = true,
                    Ok(n) => {
                        out_bytes.extend_from_slice(&out_buf[..n]);
                        if out_bytes.len() > max_bytes {
                            too_large = true;
                            too_large_stream = "stdout";
                            break;
                        }
                    }
                    Err(_) => out_done = true,
                }
            }
            read = stderr.read(&mut err_buf), if !err_done => {
                match read {
                    Ok(0) => err_done = true,
                    Ok(n) => {
                        err_bytes.extend_from_slice(&err_buf[..n]);
                        if err_bytes.len() > max_bytes {
                            too_large = true;
                            too_large_stream = "stderr";
                            break;
                        }
                    }
                    Err(_) => err_done = true,
                }
            }
            result = child.wait(), if status.is_none() => {
                status = Some(result);
            }
        }
    }
    if timed_out || too_large {
        kill_process_tree(&mut child, pid);
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
    let stdout_bytes = out_bytes.clone();
    let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
    if timed_out {
        let mut outcome = RemoteOutcome::failure(
            None,
            stdout,
            stderr,
            format!("命令超时（{timeout_ms}ms）"),
            false,
            true,
        );
        outcome.stdout_bytes = stdout_bytes;
        return outcome;
    }
    if too_large {
        let mut outcome = RemoteOutcome::failure(
            None,
            stdout,
            stderr,
            format!("{too_large_stream} maxBuffer length exceeded"),
            true,
            false,
        );
        outcome.stdout_bytes = stdout_bytes;
        return outcome;
    }
    match status {
        Some(Ok(exit)) if exit.success() => RemoteOutcome {
            ok: true,
            code: Some(0),
            stdout,
            stdout_bytes,
            stderr,
            message: String::new(),
            too_large: false,
            timed_out: false,
        },
        Some(Ok(exit)) => {
            let code = exit.code();
            let mut cmd_text = executable.to_string();
            for arg in args {
                cmd_text.push(' ');
                cmd_text.push_str(arg);
            }
            let message = if stderr.is_empty() {
                format!("Command failed: {cmd_text}")
            } else {
                format!("Command failed: {cmd_text}\n{stderr}")
            };
            let mut outcome = RemoteOutcome::failure(code, stdout, stderr, message, false, false);
            outcome.stdout_bytes = stdout_bytes;
            outcome
        }
        Some(Err(error)) => {
            let mut outcome =
                RemoteOutcome::failure(None, stdout, stderr, error.to_string(), false, false);
            outcome.stdout_bytes = stdout_bytes;
            outcome
        }
        None => {
            let mut outcome =
                RemoteOutcome::failure(None, stdout, stderr, String::new(), false, false);
            outcome.stdout_bytes = stdout_bytes;
            outcome
        }
    }
}

pub(crate) async fn run_invocation(
    executable: &str,
    args: &[String],
    env: &HashMap<String, String>,
    timeout_ms: u64,
    max_bytes: usize,
) -> RemoteOutcome {
    run_remote_invocation(executable, args, env, None, timeout_ms, max_bytes).await
}

pub(crate) async fn run_remote_binary(
    remote: &Value,
    script: &str,
    env: &HashMap<String, String>,
    input: Option<&[u8]>,
    timeout_ms: u64,
    max_bytes: usize,
) -> RemoteOutcome {
    let Some((executable, args)) = remote_run_invocation(remote, script, env) else {
        return RemoteOutcome::failure(
            None,
            String::new(),
            String::new(),
            "不支持的远程执行目标".into(),
            false,
            false,
        );
    };
    run_remote_invocation(&executable, &args, env, input, timeout_ms, max_bytes).await
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) type FakeRemoteRunner<'a> =
    &'a (dyn Fn(&Value, &str, Option<&str>, u64, usize) -> RemoteOutcome + Sync);

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum RemoteRunner<'a> {
    Default,
    Fake(FakeRemoteRunner<'a>),
}

pub(crate) async fn run_remote_with(
    runner: &RemoteRunner<'_>,
    remote: &Value,
    script: &str,
    env: &HashMap<String, String>,
    input: Option<&str>,
    timeout_ms: u64,
    max_bytes: usize,
) -> RemoteOutcome {
    if !remote.is_object() {
        return RemoteOutcome::failure(
            None,
            String::new(),
            String::new(),
            "不支持的远程执行目标".into(),
            false,
            false,
        );
    }
    if let RemoteRunner::Fake(function) = runner {
        return function(remote, script, input, timeout_ms, max_bytes);
    }
    let Some((executable, args)) = remote_run_invocation(remote, script, env) else {
        return RemoteOutcome::failure(
            None,
            String::new(),
            String::new(),
            "不支持的远程执行目标".into(),
            false,
            false,
        );
    };
    run_remote_invocation(
        &executable,
        &args,
        env,
        input.map(str::as_bytes),
        timeout_ms,
        max_bytes,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn builds_ssh_invocation_with_forwarding_and_options() {
        let remote = json!({
            "kind": "ssh",
            "host": "example.com",
            "user": "deploy",
            "port": 2222,
            "identityFile": "/tmp/key",
            "forwards": [
                {"type": "local", "bind": "127.0.0.1", "port": 8080, "host": "localhost", "targetPort": 80},
                {"type": "remote", "bind": "localhost", "port": 9000, "host": "127.0.0.1", "targetPort": 3000},
                {"type": "dynamic", "bind": "127.0.0.1", "port": 1080}
            ]
        });
        let env = HashMap::from([("AGENTSPLIT_SSH".to_string(), "ssh-bin".to_string())]);
        let (command, args) = ssh_invocation(&remote, &env);
        assert_eq!(command, "ssh-bin");
        assert_eq!(
            args,
            vec![
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-p",
                "2222",
                "-i",
                "/tmp/key",
                "-o",
                "IdentitiesOnly=yes",
                "-L",
                "127.0.0.1:8080:localhost:80",
                "-R",
                "localhost:9000:127.0.0.1:3000",
                "-D",
                "127.0.0.1:1080",
                "deploy@example.com"
            ]
        );
    }

    #[test]
    fn shell_quote_escapes_single_quotes() {
        assert_eq!(shell_quote("/srv/a'b"), "'/srv/a'\\''b'");
    }

    #[test]
    fn builds_docker_invocation_and_classifies_failures() {
        let docker = json!({
            "kind": "docker",
            "container": "dev-box",
            "user": "root",
            "workdir": "/workspace",
            "shell": "/bin/bash"
        });
        let env = HashMap::from([(
            "AGENTSPLIT_DOCKER".to_string(),
            "/usr/bin/docker".to_string(),
        )]);
        let (command, args) = remote_run_invocation(&docker, "echo ok", &env).unwrap();
        assert_eq!(command, "/usr/bin/docker");
        assert_eq!(
            args,
            vec![
                "exec",
                "-i",
                "-u",
                "root",
                "-w",
                "/workspace",
                "dev-box",
                "/bin/bash",
                "-c",
                "echo ok"
            ]
        );
        let minimal = json!({"kind": "docker", "container": "box"});
        let (command, args) = remote_run_invocation(&minimal, "true", &HashMap::new()).unwrap();
        assert_eq!(command, "docker");
        assert_eq!(args, vec!["exec", "-i", "box", "/bin/sh", "-c", "true"]);
        assert!(remote_run_invocation(&json!({"kind": "other"}), "x", &HashMap::new()).is_none());

        let auth = RemoteOutcome::failure(
            Some(255),
            String::new(),
            "Permission denied (publickey).".into(),
            "failed".into(),
            false,
            false,
        );
        assert_eq!(classify_remote_outcome(&auth), "auth");
        let hostkey = RemoteOutcome::failure(
            Some(255),
            String::new(),
            "Host key verification failed.".into(),
            String::new(),
            false,
            false,
        );
        assert_eq!(classify_remote_outcome(&hostkey), "hostkey");
        let network = RemoteOutcome::failure(
            Some(255),
            String::new(),
            "ssh: Could not resolve hostname missing".into(),
            String::new(),
            false,
            false,
        );
        assert_eq!(classify_remote_outcome(&network), "network");
        let timeout = RemoteOutcome::failure(
            None,
            String::new(),
            String::new(),
            "timeout".into(),
            false,
            true,
        );
        assert_eq!(classify_remote_outcome(&timeout), "timeout");
        let large = RemoteOutcome::failure(
            None,
            String::new(),
            String::new(),
            "large".into(),
            true,
            false,
        );
        assert_eq!(classify_remote_outcome(&large), "output_limit");
        let exit = RemoteOutcome::failure(
            Some(2),
            String::new(),
            "boom".into(),
            "failed".into(),
            false,
            false,
        );
        assert_eq!(classify_remote_outcome(&exit), "exit");
    }
}
