//! Bounded, non-interactive child processes. Cancellation also terminates the child.
use crate::{ApiError, ApiResult};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
};

pub struct Captured {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

async fn read(stream: impl AsyncRead + Unpin, limit: usize) -> ApiResult<String> {
    let mut bytes = Vec::new();
    stream
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > limit {
        return Err(ApiError::new(
            413,
            "OUTPUT_TOO_LARGE",
            "Command output exceeds the limit",
        ));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub async fn capture(
    program: &str,
    args: &[String],
    cwd: &Path,
    input: Option<&str>,
    seconds: u64,
) -> ApiResult<Captured> {
    capture_in(program, args, cwd, input, seconds, None).await
}

pub(crate) fn isolate_git(command: &mut Command) {
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_NAMESPACE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_QUARANTINE_PATH",
        "GIT_PREFIX",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG",
        "GIT_REPLACE_REF_BASE",
        "GIT_SHALLOW_FILE",
    ] {
        command.env_remove(key);
    }
    command.env("GIT_OPTIONAL_LOCKS", "0");
}

pub(crate) async fn capture_in(
    program: &str,
    args: &[String],
    cwd: &Path,
    input: Option<&str>,
    seconds: u64,
    git_env: Option<&[(String, String)]>,
) -> ApiResult<Captured> {
    let mut command = Command::new(program);
    if let Some(overrides) = git_env {
        isolate_git(&mut command);
        for (key, value) in overrides {
            command.env(key, value);
        }
    }
    command
        .args(args)
        .current_dir(cwd)
        .kill_on_drop(true)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_EDITOR", "true")
        .env("GIT_PAGER", "cat")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|error| ApiError::new(502, "COMMAND_UNAVAILABLE", error.to_string()))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let stdin = child.stdin.take();
    let operation = async {
        let write = async {
            if let Some(mut stdin) = stdin {
                stdin.write_all(input.unwrap_or("").as_bytes()).await?;
                stdin.shutdown().await?;
            }
            Ok::<_, ApiError>(())
        };
        let wait = async { child.wait().await.map_err(ApiError::from) };
        let (stdout, stderr, _, status) = tokio::try_join!(
            read(stdout, 16 * 1024 * 1024),
            read(stderr, 64 * 1024),
            write,
            wait
        )?;
        Ok(Captured {
            code: status.code().unwrap_or(-1),
            stdout,
            stderr,
        })
    };
    tokio::time::timeout(Duration::from_secs(seconds), operation)
        .await
        .map_err(|_| ApiError::new(504, "COMMAND_TIMEOUT", "Command timed out"))?
}
