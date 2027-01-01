use portable_pty::CommandBuilder;

pub(crate) fn isolate(command: &mut CommandBuilder, id: &str) {
    for key in [
        "ELECTRON_RUN_AS_NODE",
        "OMPCODE",
        "AGENTSPLIT_DAEMON_CHILD",
        "AGENTSPLIT_DAEMON_CWD",
        "AGENTSPLIT_DAEMON_PORT",
        "AGENTSPLIT_MAX_PANES",
        "AGENTSPLIT_MAX_TOTAL_PANES",
        "HERDR_ENV",
        "HERDR_SOCKET_PATH",
        "HERDR_PANE_ID",
    ] {
        command.env_remove(key);
    }
    command.env("AGENTSPLIT", "1");
    command.env("AGENTSPLIT_PANE_ID", id);
    if let Some(options) = command
        .get_env("NODE_OPTIONS")
        .and_then(|value| value.to_str())
        && options.contains("_omp_preload")
    {
        let cleaned = remove_touch_hook(options);
        if cleaned.is_empty() {
            command.env_remove("NODE_OPTIONS");
        } else {
            command.env("NODE_OPTIONS", cleaned);
        }
    }
}

// Preserve unrelated Node flags, including quoted paths with spaces.
fn remove_touch_hook(mut rest: &str) -> String {
    let mut output = String::with_capacity(rest.len());
    while let Some(index) = rest.find("--require") {
        output.push_str(&rest[..index]);
        rest = &rest[index + "--require".len()..];
        let arg = rest.strip_prefix('=').unwrap_or_else(|| rest.trim_start());
        let end = match arg.as_bytes().first() {
            Some(b'\'' | b'"') => arg[1..].find(char::from(arg.as_bytes()[0])).map(|i| i + 2),
            _ => arg.find(char::is_whitespace),
        }
        .unwrap_or(arg.len());
        if rest.len() != arg.len() && arg[..end].contains("_omp_preload") {
            rest = &arg[end..];
        } else {
            output.push_str("--require");
        }
    }
    output.push_str(rest);
    output.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remove_only_omp_preloads() {
        assert_eq!(
            remove_touch_hook(
                r#"--trace-warnings --require "C:\tools here\_omp_preload.js" --require 'normal.js'"#
            ),
            "--trace-warnings  --require 'normal.js'"
        );
        assert_eq!(remove_touch_hook("--require=/tmp/_omp_preload.cjs"), "");
        assert_eq!(
            remove_touch_hook("--require ./local.js --no-warnings"),
            "--require ./local.js --no-warnings"
        );
    }
}
