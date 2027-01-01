//! Opt-in shell integration. The same source scripts ship in both runtimes.
use crate::{ApiResult, AppState, mcp_injection::write_atomic, state::display_path};
use agentsplit_terminal::SpawnOptions;
use std::{fs, path::Path};

macro_rules! script {
    ($file:literal) => {
        include_str!(concat!("../../../src/shell-integration/", $file))
    };
}

fn install(root: &Path, name: &str, content: &str) -> ApiResult<String> {
    let file = root.join(name);
    if fs::read_to_string(&file).as_deref().ok() != Some(content) {
        write_atomic(&file, content, 0o600)?;
    }
    Ok(display_path(&file))
}

pub(crate) struct Profile {
    pub(crate) id: &'static str,
    pub(crate) program: String,
    pub(crate) label: &'static str,
    pub(crate) kind: &'static str,
}
impl Profile {
    pub(crate) fn public(&self) -> serde_json::Value {
        let command = Path::new(&self.program)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        serde_json::json!({"id":self.id,"label":self.label,"kind":self.kind,"command":command,"available":true,"isDefault":self.id=="default"})
    }
}

pub(crate) fn profiles() -> Vec<Profile> {
    use crate::state::find_executable;
    let mut profiles = Vec::new();
    let mut add = |id, label, kind, program: String| {
        if !profiles
            .iter()
            .any(|p: &Profile| crate::task_execution::same_path(&p.program, &program))
        {
            profiles.push(Profile {
                id,
                label,
                kind,
                program,
            });
        }
    };
    let default = SpawnOptions::shell(Default::default()).program;
    let default = find_executable(&default).map_or(default, |p| display_path(&p));
    add(
        "default",
        "Shell",
        if cfg!(windows) { "powershell" } else { "posix" },
        default,
    );
    let extra = if cfg!(windows) {
        &[
            ("pwsh", "PowerShell 7", "powershell", "pwsh.exe"),
            (
                "windows-powershell",
                "Windows PowerShell",
                "powershell",
                "powershell.exe",
            ),
            ("cmd", "命令提示符 (cmd)", "cmd", "cmd.exe"),
            ("wsl", "WSL", "wsl", "wsl.exe"),
        ][..]
    } else {
        &[
            ("bash", "Bash", "posix", "bash"),
            ("zsh", "Zsh", "posix", "zsh"),
            ("fish", "Fish", "posix", "fish"),
        ][..]
    };
    for &(id, label, kind, name) in extra {
        if let Some(path) = find_executable(name) {
            add(id, label, kind, display_path(&path));
        }
    }
    if cfg!(windows) {
        let git = find_executable("git.exe");
        let roots = [
            std::env::var_os("ProgramFiles").map(|root| std::path::PathBuf::from(root).join("Git")),
            std::env::var_os("ProgramFiles(x86)")
                .map(|root| std::path::PathBuf::from(root).join("Git")),
            std::env::var_os("LOCALAPPDATA")
                .map(|root| std::path::PathBuf::from(root).join("Programs/Git")),
            git.as_ref()
                .and_then(|p| Some(p.parent()?.parent()?.to_owned())),
        ];
        let custom = std::env::var("AGENTSPLIT_GIT_BASH")
            .ok()
            .filter(|v| !v.is_empty())
            .and_then(|v| find_executable(&v));
        if let Some(path) = custom.or_else(|| {
            roots
                .into_iter()
                .flatten()
                .flat_map(|root| [root.join("bin/bash.exe"), root.join("usr/bin/bash.exe")])
                .find(|p| p.is_file())
        }) {
            add("git-bash", "Git Bash", "posix", display_path(&path));
        }
    }
    profiles
}

pub(crate) fn select(
    state: &AppState,
    options: &mut SpawnOptions,
    profile: Option<&str>,
) -> ApiResult<()> {
    let id = profile
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    let selected = state
        .shell_profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| {
            crate::ApiError::new(
                400,
                "UNKNOWN_SHELL_PROFILE",
                format!("未知的 Shell 类型：{id}"),
            )
        })?;
    options.program = selected.program.clone();
    options.args = match selected.kind {
        "powershell" => vec!["-NoLogo".into()],
        "posix" => vec!["-l".into()],
        _ => Vec::new(),
    };
    options.shell_profile = selected.public();
    Ok(())
}

pub(crate) fn configure(state: &AppState, options: &mut SpawnOptions) -> ApiResult<()> {
    let program = Path::new(&options.program)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let powershell = matches!(program.as_str(), "pwsh" | "powershell");
    if powershell && std::env::var("AGENTSPLIT_SHELL_NO_PROFILE").as_deref() == Ok("1") {
        options.args.push("-NoProfile".into());
    }
    if !state.pane_store.lock().unwrap().shell_integration || options.initial_command.is_some() {
        return Ok(());
    }
    let root = state.config.home.join("shell-integration");
    if powershell {
        let file = install(
            &root,
            "agentsplit-powershell.ps1",
            script!("agentsplit-powershell.ps1"),
        )?;
        options.env.insert("AGENTSPLIT_OSC133_SCRIPT".into(), file);
        options.args.extend([
            "-NoExit".into(),
            "-Command".into(),
            ". $env:AGENTSPLIT_OSC133_SCRIPT".into(),
        ]);
    } else if program == "fish" {
        let file = install(
            &root,
            "agentsplit-fish.fish",
            script!("agentsplit-fish.fish"),
        )?;
        options
            .env
            .insert("AGENTSPLIT_OSC133_SCRIPT".into(), file.replace('\\', "/"));
        options
            .args
            .extend(["-C".into(), "source \"$AGENTSPLIT_OSC133_SCRIPT\"".into()]);
    } else if matches!(program.as_str(), "bash" | "zsh") {
        let file = install(&root, "agentsplit-posix.sh", script!("agentsplit-posix.sh"))?;
        options
            .env
            .insert("AGENTSPLIT_OSC133_SCRIPT".into(), file.replace('\\', "/"));
        if program == "bash" {
            let file = install(
                &root,
                "agentsplit-bash-bootstrap.sh",
                script!("agentsplit-bash-bootstrap.sh"),
            )?;
            options.args = vec!["--rcfile".into(), file.replace('\\', "/"), "-i".into()];
        } else {
            let dir = root.join("zsh");
            install(&dir, ".zshenv", script!("zshenv"))?;
            install(&dir, ".zprofile", script!("zprofile"))?;
            install(&dir, ".zshrc", script!("zshrc"))?;
            options.env.insert(
                "AGENTSPLIT_ZDOTDIR_BASE".into(),
                std::env::var("ZDOTDIR").unwrap_or_default(),
            );
            options
                .env
                .insert("ZDOTDIR".into(), display_path(&dir).replace('\\', "/"));
        }
    }
    Ok(())
}
