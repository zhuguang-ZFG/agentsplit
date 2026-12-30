//! Open a file in the detected editor (or OS default opener) and reveal paths in the file manager.
use crate::{
    ApiError, ApiResult, AppState,
    session_usage::resolve_path,
    task_execution::{js_string, js_truthy},
};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::LazyLock,
};

const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
const WINDOWS_LAUNCHABLE_EXTENSIONS: &[&str] = &[
    ".lnk",
    ".url",
    ".pif",
    ".scf",
    ".scr",
    ".cpl",
    ".hta",
    ".msi",
    ".msp",
    ".mst",
    ".msix",
    ".msixbundle",
    ".appx",
    ".appxbundle",
    ".appinstaller",
    ".application",
    ".appref-ms",
    ".ps1",
    ".psm1",
    ".psd1",
    ".vb",
    ".vbs",
    ".vbe",
    ".js",
    ".jse",
    ".wsf",
    ".wsh",
    ".wsc",
    ".reg",
    ".jar",
    ".chm",
    ".inf",
    ".gadget",
    ".settingcontent-ms",
    ".library-ms",
    ".search-ms",
    ".searchconnector-ms",
    ".diagcab",
    ".xll",
    ".website",
];
const DARWIN_LAUNCHABLE_EXTENSIONS: &[&str] = &[
    ".app",
    ".command",
    ".tool",
    ".terminal",
    ".workflow",
    ".action",
    ".pkg",
    ".mpkg",
    ".scpt",
    ".scptd",
    ".applescript",
    ".jar",
    ".webloc",
    ".inetloc",
    ".fileloc",
    ".prefpane",
    ".qlgenerator",
    ".saver",
];
const LINUX_LAUNCHABLE_EXTENSIONS: &[&str] = &[".desktop", ".appimage", ".run", ".jar"];

pub(crate) type EnvMap = HashMap<String, String>;

static CLION_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^clion(?:64)?(?:\.(?:exe|cmd|bat|sh))?$").expect("clion"));
static CLION_DIR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^clion\b").expect("clion dir"));

fn env_get<'a>(env: &'a EnvMap, key: &str) -> Option<&'a str> {
    if let Some(value) = env.get(key) {
        return Some(value.as_str());
    }
    if cfg!(windows) {
        let lower = key.to_lowercase();
        for (name, value) in env {
            if name.to_lowercase() == lower {
                return Some(value.as_str());
            }
        }
    }
    None
}

fn process_env() -> EnvMap {
    std::env::vars().collect()
}

fn is_absolute_raw(raw: &str) -> bool {
    Path::new(raw).is_absolute()
        || raw.starts_with('/')
        || (cfg!(windows)
            && (raw.starts_with('\\')
                || (raw.len() >= 2
                    && raw.as_bytes()[0].is_ascii_alphabetic()
                    && raw.as_bytes()[1] == b':')))
}

fn trim_quotes(raw: &str) -> &str {
    let mut text = raw.trim();
    if text.starts_with('"') || text.starts_with('\'') {
        text = &text[1..];
    }
    if text.ends_with('"') || text.ends_with('\'') {
        text = &text[..text.len() - 1];
    }
    text
}

fn is_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|meta| meta.is_file())
        .unwrap_or(false)
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path)
            .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        is_file(path)
    }
}

fn find_executable(command: &str, env: &EnvMap) -> Option<String> {
    let raw = trim_quotes(command);
    if raw.is_empty() {
        return None;
    }
    if is_absolute_raw(raw) || raw.contains('/') || raw.contains('\\') {
        return is_file(Path::new(raw)).then(|| raw.to_string());
    }
    let path_value = env_get(env, "PATH").unwrap_or("");
    let separator = if cfg!(windows) { ';' } else { ':' };
    let dirs: Vec<&str> = path_value
        .split(separator)
        .filter(|dir| !dir.is_empty())
        .collect();
    if cfg!(windows) {
        let pathext = env_get(env, "PATHEXT").unwrap_or(DEFAULT_PATHEXT);
        let mut exts: Vec<String> = pathext
            .split(';')
            .map(|item| item.trim().to_lowercase())
            .filter(|item| !item.is_empty() && item != ".ps1")
            .collect();
        for extra in [".exe", ".cmd", ".bat", ".com"] {
            if !exts.iter().any(|ext| ext == extra) {
                exts.push(extra.to_string());
            }
        }
        let tail = raw.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
        let has_ext = !tail.is_empty() && tail.chars().all(|ch| ch.is_ascii_alphanumeric());
        for dir in dirs {
            let clean = trim_quotes(dir);
            if clean.is_empty() {
                continue;
            }
            if has_ext && is_file(&Path::new(clean).join(raw)) {
                return Some(Path::new(clean).join(raw).to_string_lossy().to_string());
            }
            for ext in &exts {
                let candidate = Path::new(clean).join(format!("{raw}{ext}"));
                if is_file(&candidate) {
                    return Some(candidate.to_string_lossy().to_string());
                }
            }
            if !has_ext {
                let bare = Path::new(clean).join(raw);
                if is_file(&bare) {
                    return Some(bare.to_string_lossy().to_string());
                }
            }
        }
        return None;
    }
    for dir in dirs {
        let clean = trim_quotes(dir);
        if clean.is_empty() {
            continue;
        }
        let candidate = Path::new(clean).join(raw);
        if is_executable(&candidate) {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

fn is_windows_network_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2
        && (bytes[0] == b'\\' || bytes[0] == b'/')
        && (bytes[1] == b'\\' || bytes[1] == b'/')
}

struct Editor {
    command: String,
    family: &'static str,
}

fn editor_family_for(command: &str) -> &'static str {
    let base = command.rsplit(['/', '\\']).next().unwrap_or(command);
    if CLION_NAME_RE.is_match(base) {
        "jetbrains"
    } else {
        "vscode"
    }
}

fn natural_key(value: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut digits = false;
    for ch in value.chars() {
        let is_digit = ch.is_ascii_digit();
        if !current.is_empty() && is_digit != digits {
            parts.push(std::mem::take(&mut current));
        }
        digits = is_digit;
        current.push(ch);
    }
    if !current.is_empty() {
        parts.push(current);
    }
    parts
}

fn natural_desc(left: &str, right: &str) -> std::cmp::Ordering {
    let a = natural_key(left);
    let b = natural_key(right);
    for (x, y) in a.iter().zip(b.iter()) {
        let ordering = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(nx), Ok(ny)) => ny.cmp(&nx),
            _ => y
                .to_lowercase()
                .cmp(&x.to_lowercase())
                .then_with(|| y.cmp(x)),
        };
        if ordering != std::cmp::Ordering::Equal {
            return ordering;
        }
    }
    b.len().cmp(&a.len())
}

fn subdirectories(dir: &Path, pattern: Option<&Regex>) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() && !file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(pattern) = pattern
            && !pattern.is_match(&name)
        {
            continue;
        }
        names.push(name);
    }
    names.sort_by(|left, right| natural_desc(left, right));
    names
}

fn add_candidate(candidates: &mut Vec<String>, candidate: impl Into<String>) {
    let candidate = candidate.into();
    if !candidate.is_empty() && !candidates.contains(&candidate) {
        candidates.push(candidate);
    }
}

fn add_clion_candidates(env: &EnvMap, candidates: &mut Vec<String>) {
    let names: &[&str] = if cfg!(windows) {
        &["clion64", "clion"]
    } else {
        &["clion", "clion.sh"]
    };
    for name in names {
        if let Some(found) = find_executable(name, env) {
            add_candidate(candidates, found);
        }
    }
    if cfg!(windows) {
        let local = env_get(env, "LOCALAPPDATA").unwrap_or("").to_string();
        if !local.is_empty() {
            let base = Path::new(&local);
            let scripts = base.join("JetBrains").join("Toolbox").join("scripts");
            for name in ["clion.cmd", "clion.bat", "clion"] {
                add_candidate(candidates, scripts.join(name).to_string_lossy().to_string());
            }
            let toolbox = base
                .join("JetBrains")
                .join("Toolbox")
                .join("apps")
                .join("CLion");
            for channel in subdirectories(&toolbox, None) {
                let channel_dir = toolbox.join(&channel);
                add_candidate(
                    candidates,
                    channel_dir
                        .join("bin")
                        .join("clion64.exe")
                        .to_string_lossy()
                        .to_string(),
                );
                add_candidate(
                    candidates,
                    channel_dir
                        .join("bin")
                        .join("clion.exe")
                        .to_string_lossy()
                        .to_string(),
                );
                for version in subdirectories(&channel_dir, None) {
                    let bin = channel_dir.join(version).join("bin");
                    add_candidate(
                        candidates,
                        bin.join("clion64.exe").to_string_lossy().to_string(),
                    );
                    add_candidate(
                        candidates,
                        bin.join("clion.exe").to_string_lossy().to_string(),
                    );
                }
            }
        }
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(value) = env_get(env, "ProgramFiles").filter(|v| !v.is_empty()) {
            roots.push(Path::new(value).join("JetBrains"));
        }
        if let Some(value) = env_get(env, "ProgramFiles(x86)").filter(|v| !v.is_empty()) {
            roots.push(Path::new(value).join("JetBrains"));
        }
        if !local.is_empty() {
            roots.push(Path::new(&local).join("Programs").join("JetBrains"));
        }
        for root in roots {
            for dir in subdirectories(&root, Some(&CLION_DIR_RE)) {
                let bin = root.join(dir).join("bin");
                for name in ["clion64.exe", "clion.exe", "clion.bat"] {
                    add_candidate(candidates, bin.join(name).to_string_lossy().to_string());
                }
            }
        }
    } else if cfg!(target_os = "macos") {
        add_candidate(candidates, "/Applications/CLion.app/Contents/MacOS/clion");
        if let Some(home) = env_get(env, "HOME").filter(|v| !v.is_empty()) {
            add_candidate(
                candidates,
                Path::new(home)
                    .join("Applications/CLion.app/Contents/MacOS/clion")
                    .to_string_lossy()
                    .to_string(),
            );
        }
    } else if let Some(home) = env_get(env, "HOME").filter(|v| !v.is_empty()) {
        add_candidate(
            candidates,
            Path::new(home)
                .join(".local/share/JetBrains/Toolbox/scripts/clion")
                .to_string_lossy()
                .to_string(),
        );
        add_candidate(
            candidates,
            Path::new(home)
                .join(".local/bin/clion")
                .to_string_lossy()
                .to_string(),
        );
    }
}

fn resolve_file_editor(env: &EnvMap) -> Option<Editor> {
    let override_value = env_get(env, "AGENTSPLIT_EDITOR")
        .unwrap_or("")
        .trim()
        .to_string();
    let override_value = trim_quotes(&override_value).to_string();
    if !override_value.is_empty() {
        let resolved = if is_absolute_raw(&override_value) {
            override_value.clone()
        } else {
            find_executable(&override_value, env).unwrap_or_default()
        };
        if !resolved.is_empty() && is_file(Path::new(&resolved)) {
            return Some(Editor {
                family: editor_family_for(&resolved),
                command: resolved,
            });
        }
    }
    let mut candidates: Vec<String> = Vec::new();
    if cfg!(windows) {
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(local) = env_get(env, "LOCALAPPDATA").filter(|v| !v.is_empty()) {
            roots.push(Path::new(local).join("Programs"));
        }
        if let Some(value) = env_get(env, "ProgramFiles").filter(|v| !v.is_empty()) {
            roots.push(PathBuf::from(value));
        }
        if let Some(value) = env_get(env, "ProgramFiles(x86)").filter(|v| !v.is_empty()) {
            roots.push(PathBuf::from(value));
        }
        let app_dirs = [
            ("Microsoft VS Code", "Code.exe"),
            ("Microsoft VS Code Insiders", "Code - Insiders.exe"),
            ("Cursor", "Cursor.exe"),
            ("cursor", "Cursor.exe"),
            ("Windsurf", "Windsurf.exe"),
        ];
        for root in &roots {
            for (dir, exe) in app_dirs {
                add_candidate(
                    &mut candidates,
                    root.join(dir).join(exe).to_string_lossy().to_string(),
                );
            }
        }
        for name in ["code", "code-insiders", "cursor", "windsurf"] {
            if let Some(found) = find_executable(name, env) {
                add_candidate(&mut candidates, found);
            }
        }
    } else if cfg!(target_os = "macos") {
        for candidate in [
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code",
            "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
            "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
        ] {
            add_candidate(&mut candidates, candidate);
        }
    } else {
        for name in ["code", "code-insiders", "cursor", "windsurf"] {
            if let Some(found) = find_executable(name, env) {
                add_candidate(&mut candidates, found);
            }
        }
    }
    add_clion_candidates(env, &mut candidates);
    for candidate in candidates {
        if is_file(Path::new(&candidate)) {
            return Some(Editor {
                family: editor_family_for(&candidate),
                command: candidate,
            });
        }
    }
    None
}

fn extension_of(file_path: &str) -> String {
    let base = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    let Some(index) = base.rfind('.') else {
        return String::new();
    };
    if index == 0 {
        return String::new();
    }
    base[index..].to_lowercase()
}

fn is_launchable_file(file_path: &str, env: &EnvMap, mode: u32) -> bool {
    let ext = extension_of(file_path);
    if cfg!(windows) {
        let pathext = env_get(env, "PATHEXT").unwrap_or(DEFAULT_PATHEXT);
        let list: Vec<String> = pathext
            .split(';')
            .map(|item| item.trim().to_lowercase())
            .filter(|item| item.starts_with('.'))
            .collect();
        return !ext.is_empty()
            && (list.contains(&ext) || WINDOWS_LAUNCHABLE_EXTENSIONS.contains(&ext.as_str()));
    }
    if mode & 0o111 != 0 {
        return true;
    }
    let list: &[&str] = if cfg!(target_os = "macos") {
        DARWIN_LAUNCHABLE_EXTENSIONS
    } else {
        LINUX_LAUNCHABLE_EXTENSIONS
    };
    !ext.is_empty() && list.contains(&ext.as_str())
}

pub(crate) fn quote_batch_argument(value: &str) -> Result<String, String> {
    if value.contains(['\r', '\n', '\0']) {
        return Err("批处理命令参数不能包含换行或空字符".to_string());
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in value.chars() {
        if ch == '\\' {
            backslashes += 1;
            out.push(ch);
            continue;
        }
        if ch == '"' {
            out.push_str(&"\\".repeat(backslashes));
            out.push('"');
        } else if ch == '%' {
            out.push_str("%%cd:~,");
        }
        backslashes = 0;
        out.push(ch);
    }
    out.push_str(&"\\".repeat(backslashes));
    out.push('"');
    Ok(out)
}

pub(crate) fn resolve_command_invocation(
    command: &str,
    args: &[String],
    env: &EnvMap,
) -> (String, Vec<String>, bool) {
    let lower = command.to_lowercase();
    let batch = cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat"));
    if !batch {
        return (command.to_string(), args.to_vec(), false);
    }
    let mut parts = Vec::with_capacity(args.len() + 1);
    match quote_batch_argument(command) {
        Ok(value) => parts.push(value),
        Err(_) => return (command.to_string(), args.to_vec(), false),
    }
    for arg in args {
        match quote_batch_argument(arg) {
            Ok(value) => parts.push(value),
            Err(_) => return (command.to_string(), args.to_vec(), false),
        }
    }
    let line = format!("\"{}\"", parts.join(" "));
    let comspec = env_get(env, "ComSpec").unwrap_or("cmd.exe").to_string();
    (
        comspec,
        vec![
            "/d".to_string(),
            "/s".to_string(),
            "/e:ON".to_string(),
            "/v:OFF".to_string(),
            "/c".to_string(),
            line,
        ],
        true,
    )
}

fn launch(command: &str, args: &[String], env: &EnvMap) -> bool {
    let (program, arguments, verbatim) = resolve_command_invocation(command, args, env);
    let mut process = Command::new(&program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if verbatim && !arguments.is_empty() {
            process.args(&arguments[..arguments.len() - 1]);
            process.raw_arg(arguments.last().unwrap());
        } else {
            process.args(&arguments);
        }
        process.creation_flags(0x0000_0008 | 0x0000_0200);
    }
    #[cfg(not(windows))]
    {
        let _ = verbatim;
        process.args(&arguments);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        process.process_group(0);
    }
    process
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_clear()
        .envs(env);
    match process.spawn() {
        Ok(child) => {
            drop(child);
            true
        }
        Err(_) => false,
    }
}

fn to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => {
            if text.is_empty() {
                0.0
            } else {
                text.trim().parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        _ => f64::NAN,
    }
}

fn clamp_int(value: Option<&Value>, fallback: i64, max: i64) -> i64 {
    let number = to_number(value);
    if !number.is_finite() || number < 1.0 {
        return fallback;
    }
    (number.trunc() as i64).min(max)
}

fn local_path_allowed(raw: &str, resolved: &str) -> bool {
    !(cfg!(windows) && (is_windows_network_path(raw) || is_windows_network_path(resolved)))
}

fn metadata_mode(metadata: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode()
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        0
    }
}

fn open_file_location(
    raw_path: &str,
    line_value: Option<&Value>,
    column_value: Option<&Value>,
    env: &EnvMap,
) -> ApiResult<Value> {
    if raw_path.is_empty() {
        return Err(ApiError::new(400, "INVALID_PATH", "缺少文件路径"));
    }
    let file_path = resolve_path(Path::new(raw_path))
        .to_string_lossy()
        .to_string();
    if !local_path_allowed(raw_path, &file_path) {
        return Err(ApiError::new(
            403,
            "NETWORK_PATH_REFUSED",
            "不允许打开网络（UNC）或设备路径",
        ));
    }
    let Ok(metadata) = fs::metadata(&file_path) else {
        return Err(ApiError::new(
            404,
            "FILE_NOT_FOUND",
            format!("文件不存在：{file_path}"),
        ));
    };
    if !metadata.is_file() {
        return Err(ApiError::new(
            400,
            "INVALID_PATH",
            format!("不是文件：{file_path}"),
        ));
    }
    let line = clamp_int(line_value, 1, 1_000_000);
    let column = clamp_int(column_value, 1, 100_000);
    let target = format!("{file_path}:{line}:{column}");
    if let Some(editor) = resolve_file_editor(env) {
        let args: Vec<String> = if editor.family == "jetbrains" {
            vec![
                "--line".into(),
                line.to_string(),
                "--column".into(),
                column.to_string(),
                file_path.clone(),
            ]
        } else {
            vec!["--goto".into(), target]
        };
        if launch(&editor.command, &args, env) {
            return Ok(json!({
                "ok": true,
                "opener": "editor",
                "command": editor.command,
                "file": file_path,
                "line": line,
                "column": column,
            }));
        }
    }
    if is_launchable_file(&file_path, env, metadata_mode(&metadata)) {
        return Err(ApiError::new(
            403,
            "EXECUTABLE_REFUSED",
            format!(
                "未检测到编辑器，且该文件类型交给系统默认程序会被直接执行，已拒绝打开：{file_path}"
            ),
        ));
    }
    let (command, args, extra_env): (&str, Vec<String>, Option<(&str, String)>) = if cfg!(windows) {
        (
            "powershell.exe",
            vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                "Start-Process -FilePath $env:AGENTSPLIT_OPEN_FILE".into(),
            ],
            Some(("AGENTSPLIT_OPEN_FILE", file_path.clone())),
        )
    } else if cfg!(target_os = "macos") {
        ("open", vec![file_path.clone()], None)
    } else {
        ("xdg-open", vec![file_path.clone()], None)
    };
    let child_env = {
        let mut map = env.clone();
        if let Some((key, value)) = extra_env {
            map.insert(key.to_string(), value);
        }
        map
    };
    if !launch(command, &args, &child_env) {
        return Err(ApiError::new(
            500,
            "OPEN_FAILED",
            "无法启动编辑器或系统默认打开方式",
        ));
    }
    Ok(json!({
        "ok": true,
        "opener": "default",
        "command": command,
        "file": file_path,
        "line": line,
        "column": column,
    }))
}

fn reveal_file_location(
    raw_path: &str,
    mode_value: Option<&Value>,
    env: &EnvMap,
) -> ApiResult<Value> {
    if raw_path.is_empty() {
        return Err(ApiError::new(400, "INVALID_PATH", "缺少文件路径"));
    }
    let target_path = resolve_path(Path::new(raw_path))
        .to_string_lossy()
        .to_string();
    if !local_path_allowed(raw_path, &target_path) {
        return Err(ApiError::new(
            403,
            "NETWORK_PATH_REFUSED",
            "不允许打开网络（UNC）或设备路径",
        ));
    }
    let Ok(metadata) = fs::metadata(&target_path) else {
        return Err(ApiError::new(
            404,
            "FILE_NOT_FOUND",
            format!("路径不存在：{target_path}"),
        ));
    };
    let is_directory = metadata.is_dir();
    let mode = if mode_value.and_then(Value::as_str) == Some("openDir") {
        "openDir"
    } else {
        "reveal"
    };
    let target_dir = if is_directory {
        target_path.clone()
    } else {
        Path::new(&target_path)
            .parent()
            .map(|path| path.to_string_lossy().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| target_path.clone())
    };
    let (command, args): (&str, Vec<String>) = if cfg!(windows) {
        if mode == "reveal" && !is_directory {
            ("explorer.exe", vec!["/select,".into(), target_path.clone()])
        } else {
            ("explorer.exe", vec![target_dir.clone()])
        }
    } else if cfg!(target_os = "macos") {
        if mode == "reveal" && !is_directory {
            ("open", vec!["-R".into(), target_path.clone()])
        } else {
            ("open", vec![target_dir.clone()])
        }
    } else {
        ("xdg-open", vec![target_dir.clone()])
    };
    if !launch(command, &args, env) {
        return Err(ApiError::new(
            500,
            "REVEAL_FAILED",
            "无法打开系统文件管理器",
        ));
    }
    Ok(json!({
        "ok": true,
        "mode": mode,
        "isDirectory": is_directory,
        "path": target_path,
        "directory": target_dir,
        "command": command,
    }))
}

fn input_path(body: &Value) -> String {
    body.get("path")
        .filter(|value| js_truthy(value))
        .and_then(|value| js_string(Some(value)))
        .unwrap_or_default()
}

pub(crate) async fn handle_open(
    _state: &AppState,
    method: &Method,
    body: &Value,
) -> ApiResult<Value> {
    if *method != Method::POST {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let raw = input_path(body);
    let line = body.get("line").cloned();
    let column = body.get("column").cloned();
    tokio::task::spawn_blocking(move || {
        let env = process_env();
        open_file_location(&raw, line.as_ref(), column.as_ref(), &env)
    })
    .await?
}

pub(crate) async fn handle_reveal(
    _state: &AppState,
    method: &Method,
    body: &Value,
) -> ApiResult<Value> {
    if *method != Method::POST {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let raw = input_path(body);
    let mode = body.get("mode").cloned();
    tokio::task::spawn_blocking(move || {
        let env = process_env();
        reveal_file_location(&raw, mode.as_ref(), &env)
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_with(pairs: &[(&str, &str)]) -> EnvMap {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn detects_network_paths_and_launchable_files() {
        assert!(is_windows_network_path("\\\\server\\share"));
        assert!(is_windows_network_path("//server/share"));
        assert!(!is_windows_network_path("/tmp/file"));
        assert!(!is_windows_network_path("C:\\file"));

        let env = env_with(&[("PATHEXT", ".COM;.EXE;.BAT")]);
        if cfg!(windows) {
            assert!(is_launchable_file("C:\\x\\tool.exe", &env, 0));
            assert!(is_launchable_file("C:\\x\\run.bat", &env, 0));
            assert!(is_launchable_file("C:\\x\\script.ps1", &env, 0));
            assert!(!is_launchable_file("C:\\x\\notes.txt", &env, 0));
        } else {
            assert!(is_launchable_file("/tmp/tool.sh", &env, 0o755));
            assert!(!is_launchable_file("/tmp/tool.txt", &env, 0o644));
            let ext = if cfg!(target_os = "macos") {
                ".app"
            } else {
                ".desktop"
            };
            assert!(is_launchable_file(&format!("/tmp/x{ext}"), &env, 0o644));
        }
        assert_eq!(extension_of("/a/b/.bashrc"), "");
        assert_eq!(extension_of("a/b.TXT"), ".txt");
    }

    #[test]
    fn quotes_batch_arguments() {
        assert_eq!(quote_batch_argument("plain").unwrap(), "\"plain\"");
        assert_eq!(quote_batch_argument("a b").unwrap(), "\"a b\"");
        assert_eq!(quote_batch_argument("50%").unwrap(), "\"50%%cd:~,%\"");
        assert_eq!(
            quote_batch_argument("C:\\dir\\").unwrap(),
            "\"C:\\dir\\\\\""
        );
        assert!(quote_batch_argument("bad\nline").is_err());
    }

    #[test]
    fn resolves_editor_override_and_families() {
        let temp = tempfile::tempdir().unwrap();
        let clion = temp.path().join("clion.cmd");
        fs::write(&clion, "echo clion").unwrap();
        let env = env_with(&[("AGENTSPLIT_EDITOR", clion.to_string_lossy().as_ref())]);
        let editor = resolve_file_editor(&env).expect("override editor");
        assert_eq!(editor.command, clion.to_string_lossy().to_string());
        assert_eq!(editor.family, "jetbrains");

        let code = temp.path().join("code");
        fs::write(&code, "#!/bin/sh\n").unwrap();
        let env = env_with(&[("AGENTSPLIT_EDITOR", code.to_string_lossy().as_ref())]);
        let editor = resolve_file_editor(&env).unwrap();
        assert_eq!(editor.family, "vscode");

        let env = env_with(&[
            (
                "AGENTSPLIT_EDITOR",
                temp.path().join("missing").to_string_lossy().as_ref(),
            ),
            ("PATH", ""),
        ]);
        assert!(resolve_file_editor(&env).is_none());
        assert_eq!(editor_family_for("C:\\tools\\CLION64.EXE"), "jetbrains");
        assert_eq!(editor_family_for("/usr/bin/code"), "vscode");
    }

    #[test]
    fn rejects_invalid_open_and_reveal_inputs() {
        let temp = tempfile::tempdir().unwrap();
        let env = env_with(&[
            (
                "AGENTSPLIT_EDITOR",
                temp.path().join("missing").to_string_lossy().as_ref(),
            ),
            ("PATH", ""),
        ]);
        let file = temp.path().join("notes.txt");
        fs::write(&file, "hello").unwrap();
        let dir = temp.path().join("folder");
        fs::create_dir_all(&dir).unwrap();

        let empty = open_file_location("", None, None, &env).unwrap_err();
        assert_eq!(empty.status.as_u16(), 400);
        assert_eq!(empty.body.code.as_deref(), Some("INVALID_PATH"));

        let missing = open_file_location(
            &temp.path().join("missing.txt").to_string_lossy(),
            None,
            None,
            &env,
        )
        .unwrap_err();
        assert_eq!(missing.status.as_u16(), 404);
        assert_eq!(missing.body.code.as_deref(), Some("FILE_NOT_FOUND"));
        assert!(missing.body.error.starts_with("文件不存在："));

        let not_file = open_file_location(&dir.to_string_lossy(), None, None, &env).unwrap_err();
        assert_eq!(not_file.status.as_u16(), 400);
        assert!(not_file.body.error.starts_with("不是文件："));

        if cfg!(windows) {
            let unc =
                open_file_location("\\\\server\\share\\file.txt", None, None, &env).unwrap_err();
            assert_eq!(unc.status.as_u16(), 403);
            assert_eq!(unc.body.code.as_deref(), Some("NETWORK_PATH_REFUSED"));
        }

        let launchable_path = {
            #[cfg(windows)]
            {
                let path = temp.path().join("tool.bat");
                fs::write(&path, "echo hi").unwrap();
                path
            }
            #[cfg(not(windows))]
            {
                use std::os::unix::fs::PermissionsExt;
                let path = temp.path().join("tool.desktop");
                fs::write(&path, "[Desktop Entry]").unwrap();
                fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
                path
            }
        };
        let refused =
            open_file_location(&launchable_path.to_string_lossy(), None, None, &env).unwrap_err();
        assert_eq!(refused.status.as_u16(), 403);
        assert_eq!(refused.body.code.as_deref(), Some("EXECUTABLE_REFUSED"));

        let reveal_empty = reveal_file_location("", None, &env).unwrap_err();
        assert_eq!(reveal_empty.status.as_u16(), 400);
        let reveal_missing =
            reveal_file_location(&temp.path().join("nope.txt").to_string_lossy(), None, &env)
                .unwrap_err();
        assert_eq!(reveal_missing.status.as_u16(), 404);
        assert_eq!(reveal_missing.body.code.as_deref(), Some("FILE_NOT_FOUND"));
        assert!(reveal_missing.body.error.starts_with("路径不存在："));
    }

    #[test]
    fn clamps_line_and_column_numbers() {
        assert_eq!(clamp_int(None, 1, 1000), 1);
        assert_eq!(clamp_int(Some(&json!(0)), 1, 1000), 1);
        assert_eq!(clamp_int(Some(&json!(-5)), 1, 1000), 1);
        assert_eq!(clamp_int(Some(&json!("42")), 1, 1000), 42);
        assert_eq!(clamp_int(Some(&json!(99999)), 1, 1000), 1000);
        assert_eq!(clamp_int(Some(&json!(12.9)), 1, 1000), 12);
        assert_eq!(clamp_int(Some(&json!("abc")), 1, 1000), 1);
    }
}
