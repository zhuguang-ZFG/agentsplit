//! Temporary MCP server injection into Pi / Embit config files.
//!
//! Legacy reference: `src/agents/mcp-injection.js`, `src/agent-mcp-config.js`,
//! `src/embit.js`, `src/features/adapters.js`.
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_RECORDS: usize = 100;

static ACTIVE_REFS: LazyLock<Mutex<HashMap<PathBuf, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static RECORD_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{40}\.json$").expect("record name pattern"));
static WRAPPER_SKIP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:rem\b|@echo\b|setlocal\b|endlocal\b|exit\b|if\b)").expect("wrapper skip")
});
static WRAPPER_QUOTED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)"([^"\r\n]+\.(?:cmd|bat|mjs|js|exe))""#).expect("quoted wrapper target")
});
static WRAPPER_BARE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(?:^|\s)([A-Za-z]:[\\/][^\s"]+\.(?:cmd|bat|mjs|js))"#)
        .expect("bare wrapper target")
});

fn active_refs() -> &'static Mutex<HashMap<PathBuf, usize>> {
    &ACTIVE_REFS
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) fn sha1_hex(input: &[u8]) -> String {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut data = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in data.chunks_exact(64) {
        let mut w = [0u32; 80];
        for (i, slot) in w.iter_mut().enumerate().take(16) {
            let offset = i * 4;
            *slot = u32::from_be_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    h.iter().map(|value| format!("{value:08x}")).collect()
}

fn sha256_hex(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn resolve_path(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn get_env(env: &HashMap<String, String>, key: &str) -> String {
    env.get(key).cloned().unwrap_or_default()
}

fn env_snapshot() -> HashMap<String, String> {
    std::env::vars().collect()
}

fn pi_agent_config_dir(env: &HashMap<String, String>) -> PathBuf {
    let home_raw = [
        get_env(env, "USERPROFILE"),
        get_env(env, "HOME"),
        get_env(env, "USERPROFILE"),
        get_env(env, "HOME"),
        ".".to_string(),
    ]
    .into_iter()
    .find(|value| !value.is_empty())
    .unwrap_or_else(|| ".".to_string());
    let home = resolve_path(Path::new(&home_raw));
    let override_dir = get_env(env, "PI_CODING_AGENT_DIR").trim().to_string();
    if !override_dir.is_empty() {
        let expanded = if override_dir == "~" {
            home.clone()
        } else if let Some(rest) = override_dir
            .strip_prefix("~/")
            .or_else(|| override_dir.strip_prefix("~\\"))
        {
            home.join(rest)
        } else {
            PathBuf::from(override_dir)
        };
        return resolve_path(&expanded);
    }
    home.join(".pi").join("agent")
}

pub(crate) fn read_json_file(file: &Path, max_bytes: u64) -> Option<Value> {
    let metadata = fs::metadata(file).ok()?;
    if !metadata.is_file() || metadata.len() > max_bytes {
        return None;
    }
    let text = fs::read_to_string(file).ok()?;
    serde_json::from_str(&text).ok()
}

fn is_embit_install_root(dir: &Path) -> bool {
    if dir.join("bin").join("embit-agent.mjs").exists() {
        return true;
    }
    if dir.join("runtime").join("embit").exists() || dir.join("runtime").join("kimi-code").exists()
    {
        return true;
    }
    read_json_file(&dir.join("package.json"), 256 * 1024)
        .and_then(|value| {
            value
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .is_some_and(|name| name == "embit-embedded-agent")
}

fn wrapper_target_file(file: &Path) -> Option<PathBuf> {
    let name = file.file_name()?.to_string_lossy().to_lowercase();
    if !name.ends_with(".cmd") && !name.ends_with(".bat") {
        return None;
    }
    let metadata = fs::metadata(file).ok()?;
    if !metadata.is_file() || metadata.len() > 16 * 1024 {
        return None;
    }
    let text = fs::read_to_string(file).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with(':') || WRAPPER_SKIP_RE.is_match(trimmed) {
            continue;
        }
        let candidate = WRAPPER_QUOTED_RE
            .captures(trimmed)
            .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
            .or_else(|| {
                WRAPPER_BARE_RE
                    .captures(trimmed)
                    .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
            })
            .unwrap_or_default();
        if candidate.is_empty() || candidate.contains('%') {
            continue;
        }
        let path = PathBuf::from(&candidate);
        if path.is_absolute() && path.exists() {
            return Some(path);
        }
    }
    None
}

pub(crate) fn resolve_embit_root(agent_executable: &Path) -> Option<PathBuf> {
    if agent_executable.as_os_str().is_empty() {
        return None;
    }
    let mut current = resolve_path(agent_executable);
    if let Ok(canonical) = fs::canonicalize(&current) {
        current = canonical;
    }
    let mut seen: HashSet<String> = HashSet::new();
    for _ in 0..4 {
        let visit_key = if cfg!(windows) {
            current.to_string_lossy().to_lowercase()
        } else {
            current.to_string_lossy().to_string()
        };
        if !seen.insert(visit_key) {
            break;
        }
        let mut dir = current.parent().map(Path::to_path_buf).unwrap_or_default();
        let base = current
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if (base == "embit-agent.mjs" || base == "embit-agent.js")
            && dir
                .file_name()
                .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("bin"))
        {
            dir = dir.parent().map(Path::to_path_buf).unwrap_or_default();
        }
        if is_embit_install_root(&dir) {
            return Some(dir);
        }
        match wrapper_target_file(&current) {
            Some(next) => current = next,
            None => return Some(dir),
        }
    }
    current.parent().map(Path::to_path_buf).or(Some(current))
}

pub(crate) fn embit_project_home(
    agent_executable: &Path,
    cwd: &str,
    env: &HashMap<String, String>,
) -> PathBuf {
    let agent_root = resolve_embit_root(agent_executable).unwrap_or_else(|| {
        resolve_path(agent_executable)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default()
    });
    let cwd_path = if cwd.is_empty() {
        PathBuf::from(".")
    } else {
        PathBuf::from(cwd)
    };
    let embit_home = get_env(env, "EMBIT_HOME");
    let state_base = if embit_home.is_empty() {
        agent_root.join(".embit")
    } else {
        PathBuf::from(embit_home)
    };
    let state_root = resolve_path(&cwd_path.join(state_base));
    let canonical = fs::canonicalize(&cwd_path).unwrap_or_else(|_| resolve_path(&cwd_path));
    let canonical_text = canonical.to_string_lossy().to_string();
    let canonical_text = if let Some(rest) = canonical_text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = canonical_text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        canonical_text
    };
    let key: String = sha256_hex(&canonical_text).chars().take(20).collect();
    state_root.join("projects").join(key)
}

fn injection_target(
    agent_id: &str,
    adapter_executable: Option<&Path>,
    cwd: &str,
    env: &HashMap<String, String>,
) -> Option<PathBuf> {
    match agent_id {
        "pi" => Some(pi_agent_config_dir(env).join("mcp.json")),
        "embit" => {
            let executable = adapter_executable?;
            if executable.as_os_str().is_empty() {
                return None;
            }
            Some(embit_project_home(executable, cwd, env).join("mcp.json"))
        }
        _ => None,
    }
}

struct ReadText {
    exists: bool,
    text: Option<String>,
    too_large: bool,
}

fn read_text_capped(file: &Path) -> ApiResult<ReadText> {
    match fs::metadata(file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ReadText {
            exists: false,
            text: None,
            too_large: false,
        }),
        Err(error) => Err(ApiError::new(
            500,
            "MCP_INJECTION_UNREADABLE",
            format!("无法读取 {}：{error}", file.display()),
        )),
        Ok(metadata) => {
            if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
                return Ok(ReadText {
                    exists: false,
                    text: None,
                    too_large: metadata.len() > MAX_CONFIG_BYTES,
                });
            }
            let bytes = fs::read(file).map_err(|error| {
                ApiError::new(
                    500,
                    "MCP_INJECTION_UNREADABLE",
                    format!("无法读取 {}：{error}", file.display()),
                )
            })?;
            Ok(ReadText {
                exists: true,
                text: Some(String::from_utf8_lossy(&bytes).into_owned()),
                too_large: false,
            })
        }
    }
}

fn parse_object(text: Option<&str>, file: &Path) -> ApiResult<Map<String, Value>> {
    let Some(text) = text else {
        return Ok(Map::new());
    };
    let parsed: Value = serde_json::from_str(text).map_err(|_| {
        ApiError::new(
            409,
            "MCP_INJECTION_INVALID_JSON",
            format!("{} 不是合法 JSON，未写入以免破坏用户配置", file.display()),
        )
    })?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(ApiError::new(
            409,
            "MCP_INJECTION_INVALID_JSON",
            format!("{} 不是 JSON 对象，未写入以免破坏用户配置", file.display()),
        )),
    }
}

pub(crate) fn write_atomic(path: &Path, text: &str, mode: u32) -> Result<(), std::io::Error> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".agentsplit-{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options.open(&temp)?;
    let result = std::io::Write::write_all(&mut file, text.as_bytes());
    drop(file);
    match result.and_then(|_| fs::rename(&temp, path)) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = fs::remove_file(&temp);
            Err(error)
        }
    }
}

fn record_dir(config_dir: &str) -> PathBuf {
    resolve_path(Path::new(config_dir))
        .join("agent-mcp")
        .join("injections")
}

fn record_file_for(config_dir: &str, target_file: &Path) -> PathBuf {
    record_dir(config_dir).join(format!(
        "{}.json",
        sha1_hex(target_file.to_string_lossy().as_bytes())
    ))
}

fn clean_record_file(record_file: &str, config_dir: &str) -> ApiResult<PathBuf> {
    let trimmed = record_file.trim();
    if trimmed.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "缺少 MCP 注入记录路径",
        ));
    }
    let resolved = resolve_path(Path::new(trimmed));
    let name = resolved
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    if !RECORD_NAME_RE.is_match(&name) {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "MCP 注入记录路径不合法",
        ));
    }
    if !config_dir.is_empty() {
        let dir = record_dir(config_dir);
        let parent_ok = resolved.parent().is_some_and(|parent| parent == dir);
        if !parent_ok {
            return Err(ApiError::new(
                400,
                "INVALID_ARGUMENTS",
                "MCP 注入记录不在配置目录内",
            ));
        }
        match fs::symlink_metadata(&resolved) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_file() {
                    return Err(ApiError::new(
                        400,
                        "INVALID_ARGUMENTS",
                        "MCP 注入记录不是普通文件",
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(resolved)
}

fn read_record(file: &Path) -> Option<Value> {
    let text = fs::read_to_string(file).ok()?;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    parsed.is_object().then_some(parsed)
}

fn remove_record(file: &Path) {
    let _ = fs::remove_file(file);
}

fn set_ref(file: &Path, count: usize) {
    if let Ok(mut refs) = active_refs().lock() {
        if count == 0 {
            refs.remove(file);
        } else {
            refs.insert(file.to_path_buf(), count);
        }
    }
}

fn ref_count(file: &Path) -> usize {
    active_refs()
        .lock()
        .ok()
        .and_then(|refs| refs.get(file).copied())
        .unwrap_or(0)
}

fn increment_ref(file: &Path) -> usize {
    if let Ok(mut refs) = active_refs().lock() {
        let count = refs.entry(file.to_path_buf()).or_insert(0);
        *count += 1;
        *count
    } else {
        1
    }
}

pub(crate) struct ApplyInjection<'a> {
    pub agent_id: &'a str,
    pub adapter_executable: Option<&'a Path>,
    pub cwd: &'a str,
    pub project_path: &'a str,
    pub config_dir: &'a str,
    pub env: &'a HashMap<String, String>,
    pub server: Value,
    pub now: i64,
}

pub(crate) fn apply_mcp_injection(args: ApplyInjection<'_>) -> ApiResult<Value> {
    if args.config_dir.is_empty() {
        return Err(ApiError::new(
            500,
            "MCP_INJECTION_CONFIG",
            "缺少 AgentSplit 配置目录",
        ));
    }
    let command = args
        .server
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("");
    if command.is_empty() {
        return Err(ApiError::new(
            500,
            "MCP_INJECTION_SERVER",
            "缺少 AgentSplit MCP 启动命令",
        ));
    }
    let target_cwd = if args.cwd.is_empty() {
        args.project_path
    } else {
        args.cwd
    };
    let Some(target) =
        injection_target(args.agent_id, args.adapter_executable, target_cwd, args.env)
    else {
        return Ok(json!({
            "active": false,
            "skipped": true,
            "reason": "target-unavailable",
            "agentId": args.agent_id,
        }));
    };
    let target = resolve_path(&target);
    let existing = read_text_capped(&target)?;
    if existing.too_large {
        return Ok(json!({
            "active": false,
            "skipped": true,
            "reason": "config-too-large",
            "agentId": args.agent_id,
            "file": target.to_string_lossy(),
        }));
    }
    let mut doc = parse_object(existing.text.as_deref(), &target)?;
    let mut current_servers = doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let desired = json!({
        "command": args.server.get("command").cloned().unwrap_or(Value::Null),
        "args": args.server.get("args").and_then(Value::as_array).map(|items| {
            Value::Array(items.iter().map(|item| Value::String(match item {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })).collect())
        }).unwrap_or_else(|| json!([])),
        "env": args.server.get("env").and_then(Value::as_object).cloned().unwrap_or_default(),
    });
    let already = current_servers
        .get("agentsplit")
        .is_some_and(|value| value == &desired);
    let record_file = record_file_for(args.config_dir, &target);
    let record = read_record(&record_file);
    if !already {
        if record.is_none() {
            let record_text = serde_json::to_string_pretty(&json!({
                "version": 1,
                "agentId": args.agent_id,
                "file": target.to_string_lossy(),
                "originalExists": existing.exists,
                "originalText": existing.text,
                "createdAt": args.now,
                "projectPath": if args.project_path.is_empty() { args.cwd } else { args.project_path },
            }))
            .unwrap_or_default();
            write_atomic(&record_file, &format!("{record_text}\n"), 0o600)?;
        }
        current_servers.insert("agentsplit".into(), desired);
        doc.insert("mcpServers".into(), Value::Object(current_servers));
        if let Some(disabled) = doc.get_mut("disabledServers").and_then(Value::as_array_mut) {
            disabled.retain(|item| item.as_str() != Some("agentsplit"));
        }
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&Value::Object(doc)).unwrap_or_default()
        );
        write_atomic(&target, &text, 0o644)?;
        let written_hash = sha256_hex(&text);
        if let Some(mut latest) = read_record(&record_file)
            && latest.get("writtenHash").and_then(Value::as_str) != Some(written_hash.as_str())
        {
            latest["writtenHash"] = json!(written_hash);
            let record_text = serde_json::to_string_pretty(&latest).unwrap_or_default();
            write_atomic(&record_file, &format!("{record_text}\n"), 0o600)?;
        }
    }
    if record.is_some() || !already {
        increment_ref(&record_file);
    }
    Ok(json!({
        "active": true,
        "changed": !already,
        "already": already,
        "agentId": args.agent_id,
        "file": target.to_string_lossy(),
        "recordFile": record_file.to_string_lossy(),
    }))
}

fn restore_record_file(file: &Path, force: bool) -> ApiResult<Value> {
    set_ref(file, 0);
    let Some(record) = read_record(file) else {
        remove_record(file);
        return Ok(json!({"restored": [], "conflicts": []}));
    };
    let Some(target_text) = record.get("file").and_then(Value::as_str) else {
        remove_record(file);
        return Ok(json!({"restored": [], "conflicts": []}));
    };
    let expected_name = format!("{}.json", sha1_hex(target_text.as_bytes()));
    let actual_name = file
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    if !Path::new(target_text).is_absolute()
        || target_text
            .chars()
            .any(|ch| (ch as u32) <= 0x1f || ch as u32 == 0x7f)
        || actual_name != expected_name
    {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "MCP 注入记录目标不合法",
        ));
    }
    let target = PathBuf::from(target_text);
    let current = read_text_capped(&target)?;
    let written_hash = record
        .get("writtenHash")
        .and_then(Value::as_str)
        .filter(|hash| !hash.is_empty());
    if !force
        && let Some(written_hash) = written_hash
        && current.exists
        && sha256_hex(current.text.as_deref().unwrap_or("")) != written_hash
    {
        return Ok(json!({
            "restored": [],
            "conflicts": [{"file": target_text, "reason": "config-changed"}],
        }));
    }
    let original_exists = record
        .get("originalExists")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let write_result = if original_exists {
        let original = record
            .get("originalText")
            .and_then(Value::as_str)
            .unwrap_or("");
        write_atomic(&target, original, 0o644)
    } else if target.exists() {
        fs::remove_file(&target)
    } else {
        Ok(())
    };
    if let Err(error) = write_result {
        return Err(ApiError::new(
            500,
            "MCP_INJECTION_RESTORE_FAILED",
            format!("还原 {target_text} 失败：{error}"),
        ));
    }
    remove_record(file);
    Ok(json!({
        "restored": [{"file": target_text, "agentId": record.get("agentId").and_then(Value::as_str)}],
        "conflicts": [],
    }))
}

fn restore_stale_injections(config_dir: &str, force: bool, ignore_refs: bool) -> Value {
    let dir = record_dir(config_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return json!({"restored": [], "conflicts": []}),
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.ends_with(".json"))
        .take(MAX_RECORDS)
        .collect();
    names.sort();
    let mut restored: Vec<Value> = Vec::new();
    let mut conflicts: Vec<Value> = Vec::new();
    for name in names {
        let file = dir.join(name);
        let refs = ref_count(&file);
        if !ignore_refs && !force && refs > 1 {
            set_ref(&file, refs - 1);
            continue;
        }
        if let Ok(result) = restore_record_file(&file, force) {
            if let Some(list) = result.get("restored").and_then(Value::as_array) {
                restored.extend(list.iter().cloned());
            }
            if let Some(list) = result.get("conflicts").and_then(Value::as_array) {
                conflicts.extend(list.iter().cloned());
            }
        }
    }
    json!({"restored": restored, "conflicts": conflicts})
}

fn restore_mcp_injection(
    record_file: Option<&str>,
    config_dir: &str,
    force: bool,
) -> ApiResult<Value> {
    let record_file = record_file.map(str::trim).filter(|value| !value.is_empty());
    let Some(record_file) = record_file else {
        if !config_dir.is_empty() {
            return Ok(restore_stale_injections(config_dir, force, true));
        }
        return Ok(json!({"restored": [], "conflicts": []}));
    };
    let file = clean_record_file(record_file, config_dir)?;
    if !force {
        let count = ref_count(&file);
        if count > 1 {
            set_ref(&file, count - 1);
            return Ok(json!({
                "restored": [],
                "conflicts": [],
                "retained": true,
                "remaining": count - 1,
            }));
        }
    }
    restore_record_file(&file, force)
}

fn injection_status(config_dir: &str) -> Value {
    let dir = record_dir(config_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return json!({"records": []}),
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.ends_with(".json"))
        .take(MAX_RECORDS)
        .collect();
    names.sort();
    let mut records = Vec::new();
    for name in names {
        let Some(record) = read_record(&dir.join(name)) else {
            continue;
        };
        let original_exists = record
            .get("originalExists")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        records.push(json!({
            "agentId": record.get("agentId").cloned().unwrap_or(Value::Null),
            "file": record.get("file").cloned().unwrap_or(Value::Null),
            "projectPath": record.get("projectPath").cloned().unwrap_or(Value::Null),
            "createdAt": record.get("createdAt").cloned().unwrap_or(Value::Null),
            "originalExists": original_exists,
        }));
    }
    json!({"records": records})
}

fn resolve_root(body: &Value, default_cwd: &str) -> String {
    let raw = ["cwd", "projectPath"]
        .into_iter()
        .find_map(|key| {
            body.get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
        .or(if default_cwd.is_empty() {
            None
        } else {
            Some(default_cwd)
        });
    match raw {
        Some(raw) => std::path::absolute(Path::new(raw))
            .unwrap_or_else(|_| PathBuf::from(raw))
            .to_string_lossy()
            .to_string(),
        None => String::new(),
    }
}

fn resolve_optional_path(value: Option<&Value>) -> String {
    match value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        Some(raw) => std::path::absolute(Path::new(raw))
            .unwrap_or_else(|_| PathBuf::from(raw))
            .to_string_lossy()
            .to_string(),
        None => String::new(),
    }
}

fn mcp_launch_spec(state: &AppState) -> Value {
    mcp_launch_spec_for_home(&state.config.home)
}

fn mcp_launch_spec_for_home(config_dir: &Path) -> Value {
    let current = std::env::current_exe().unwrap_or_default();
    let sibling = if cfg!(windows) {
        "agentsplit-mcp-native.exe"
    } else {
        "agentsplit-mcp-native"
    };
    let command = current
        .parent()
        .map(|parent| {
            let bundled = parent.join("bin").join(sibling);
            if current
                .file_stem()
                .is_some_and(|name| name == "agentsplit-desktop")
                && bundled.is_file()
            {
                bundled
            } else {
                parent.join(sibling)
            }
        })
        .unwrap_or_else(|| PathBuf::from(sibling));
    let mut env = Map::new();
    env.insert(
        "AGENTSPLIT_HOME".into(),
        Value::String(config_dir.to_string_lossy().to_string()),
    );
    if let Ok(profile) = std::env::var("AGENTSPLIT_MCP_PROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            env.insert(
                "AGENTSPLIT_MCP_PROFILE".into(),
                Value::String(trimmed.to_string()),
            );
        }
    }
    json!({
        "command": command.to_string_lossy(),
        "args": [],
        "env": Value::Object(env),
    })
}

fn write_config(path: &Path, text: &str) -> ApiResult<()> {
    if fs::read_to_string(path).as_deref().ok() != Some(text) {
        write_atomic(path, text, 0o600)?;
    }
    Ok(())
}

/// Best-effort standalone WorkBuddy MCP config, mirroring
/// `prepareAgentMcpConfig(...).claudeFile` in `src/agent-mcp-config.js`.
pub(crate) fn prepare_claude_mcp_config(home: &Path) -> Option<PathBuf> {
    let file = home.join("agent-mcp").join("claude.json");
    let spec = mcp_launch_spec_for_home(home);
    write_config(
        &file,
        &json!({"mcpServers":{"agentsplit":spec}}).to_string(),
    )
    .ok()?;
    Some(file)
}

fn opencode_config(existing: &str, spec: &Value) -> ApiResult<String> {
    let mut base: Value = if existing.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(existing)
            .map_err(|_| ApiError::invalid("OPENCODE_CONFIG_CONTENT 不是合法 JSON"))?
    };
    if !base.is_object() {
        return Err(ApiError::invalid("OPENCODE_CONFIG_CONTENT 必须是对象"));
    }
    if base["mcp"].get("agentsplit").is_none() && base["mcp"]["servers"].get("agentsplit").is_none()
    {
        if !base["mcp"].is_object() {
            base["mcp"] = json!({});
        }
        if !base["mcp"]["servers"].is_object() {
            base["mcp"]["servers"] = json!({});
        }
        let command: Vec<_> = std::iter::once(&spec["command"])
            .chain(spec["args"].as_array().into_iter().flatten())
            .collect();
        base["mcp"]["servers"]["agentsplit"] =
            json!({"type":"local","command":command,"environment":spec["env"]});
    }
    Ok(base.to_string())
}

pub(crate) fn launch_args(
    state: &AppState,
    options: &mut agentsplit_terminal::SpawnOptions,
) -> ApiResult<Vec<String>> {
    if !matches!(
        options.adapter_id.as_str(),
        "claude" | "codex" | "opencode" | "omp"
    ) {
        return Ok(Vec::new());
    }
    let spec = mcp_launch_spec(state);
    let binary = spec["command"].as_str().unwrap_or_default();
    if !Path::new(binary).is_file() {
        return Err(ApiError::internal("未找到原生 MCP 可执行文件，未注入工具"));
    }
    let root = state.config.home.join("agent-mcp");
    match options.adapter_id.as_str() {
        "claude" => {
            let file = root.join("claude.json");
            write_config(
                &file,
                &json!({"mcpServers":{"agentsplit":spec}}).to_string(),
            )?;
            Ok(vec![
                "--mcp-config".into(),
                crate::state::display_path(&file),
            ])
        }
        "codex" => {
            let home = std::env::var_os("CODEX_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
                .filter(|dir| dir.is_dir())
                .ok_or_else(|| ApiError::internal("未找到 CODEX_HOME，未注入工具"))?;
            let profile = toml::to_string(&json!({"mcp_servers":{"agentsplit":spec}}))
                .map_err(|err| ApiError::internal(err.to_string()))?;
            write_config(&home.join("agentsplit-mcp.config.toml"), &profile)?;
            Ok(vec!["-p".into(), "agentsplit-mcp".into()])
        }
        "opencode" => {
            let content = opencode_config(
                &std::env::var("OPENCODE_CONFIG_CONTENT").unwrap_or_default(),
                &spec,
            )?;
            options
                .env
                .insert("OPENCODE_CONFIG_CONTENT".into(), content);
            Ok(vec!["--standalone".into()])
        }
        "omp" => {
            let file = root.join("tools-hint-native.md");
            let hint = format!(
                "AgentSplit workspace tools: run \"{binary}\" list to inspect available tools and \"{binary}\" call <tool> - to pass JSON on stdin. Use knowledge_search and knowledge_read for read-only reference data. Confirm the target before writing to a pane or changing files.\n"
            );
            write_config(&file, &hint)?;
            options.env.insert(
                "AGENTSPLIT_HOME".into(),
                crate::state::display_path(&state.config.home),
            );
            Ok(vec![
                "--append-system-prompt".into(),
                crate::state::display_path(&file),
            ])
        }
        _ => unreachable!(),
    }
}

// Bind each temporary merge to one living process generation, not just a pane id.
pub(crate) struct Injection {
    record: String,
    home: String,
}
impl Injection {
    pub(crate) fn start(
        state: &AppState,
        options: &mut agentsplit_terminal::SpawnOptions,
    ) -> Option<Self> {
        if !matches!(options.adapter_id.as_str(), "pi" | "embit") {
            return None;
        }
        let spec = mcp_launch_spec(state);
        if !Path::new(spec["command"].as_str().unwrap_or_default()).is_file() {
            options.mcp_warning = Some("未找到原生 MCP 可执行文件，未注入工具".into());
            return None;
        }
        let home = crate::state::display_path(&state.config.home);
        let executable = adapter_executable(state, &options.adapter_id);
        let result = apply_mcp_injection(ApplyInjection {
            agent_id: &options.adapter_id,
            adapter_executable: executable.as_deref(),
            cwd: &crate::state::display_path(&options.cwd),
            project_path: options.project_path.as_deref().unwrap_or_default(),
            config_dir: &home,
            env: &env_snapshot(),
            server: spec,
            now: now_ms(),
        });
        match result {
            Ok(info) if info["active"] == true => Some(Self {
                record: info["recordFile"].as_str()?.to_owned(),
                home,
            }),
            Ok(info) => {
                options.mcp_warning = Some(format!("MCP 注入未生效：{}", info["reason"]));
                None
            }
            Err(err) => {
                options.mcp_warning = Some(err.to_string());
                None
            }
        }
    }
}
impl Drop for Injection {
    fn drop(&mut self) {
        match restore_mcp_injection(Some(&self.record), &self.home, false) {
            Ok(value)
                if value["conflicts"]
                    .as_array()
                    .is_some_and(|items| !items.is_empty()) =>
            {
                eprintln!("[agentsplit-native] MCP 配置已改变，保留外部更改")
            }
            Err(err) => eprintln!("[agentsplit-native] MCP 配置还原失败：{err}"),
            _ => {}
        }
    }
}

fn adapter_executable(state: &AppState, agent_id: &str) -> Option<PathBuf> {
    let catalog = state.catalog();
    catalog
        .get("adapters")
        .and_then(Value::as_array)?
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some(agent_id))
        .and_then(|adapter| adapter.get("path").and_then(Value::as_str))
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn handle(state: &AppState, method: &Method, body: &Value) -> ApiResult<Value> {
    let config_dir = state.config.home.to_string_lossy().to_string();
    if *method == Method::GET {
        return Ok(injection_status(&config_dir));
    }
    if *method != Method::POST {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let action = body
        .get("action")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("apply");
    if action == "status" {
        return Ok(injection_status(&config_dir));
    }
    if action == "restore" {
        let record_file = body
            .get("recordFile")
            .and_then(Value::as_str)
            .map(str::to_string);
        let force = body.get("force").and_then(Value::as_bool).unwrap_or(false);
        return restore_mcp_injection(record_file.as_deref(), &config_dir, force);
    }
    if action != "apply" {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("未知操作：{action}"),
        ));
    }
    let agent_id = body.get("agentId").and_then(Value::as_str).unwrap_or("");
    if !matches!(agent_id, "pi" | "embit") {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "仅支持为 Pi / Embit 合并 MCP 配置",
        ));
    }
    let executable = adapter_executable(state, agent_id);
    let Some(executable) = executable else {
        return Err(ApiError::new(
            400,
            "AGENT_NOT_INSTALLED",
            format!("未检测到 {agent_id} 可执行文件"),
        ));
    };
    let cwd = resolve_root(body, &state.config.cwd.to_string_lossy());
    let project_path = resolve_optional_path(body.get("projectPath"));
    let env = env_snapshot();
    let server = mcp_launch_spec(state);
    apply_mcp_injection(ApplyInjection {
        agent_id,
        adapter_executable: Some(&executable),
        cwd: &cwd,
        project_path: &project_path,
        config_dir: &config_dir,
        env: &env,
        server,
        now: now_ms(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_preserves_existing_server_and_rejects_corrupt_input() {
        let spec = json!({"command":"native","args":["--stdio"],"env":{"AGENTSPLIT_HOME":"home"}});
        let existing = json!({"mcp":{"servers":{"agentsplit":{"command":["user"]}}},"other":1});
        let parsed: Value =
            serde_json::from_str(&opencode_config(&existing.to_string(), &spec).unwrap()).unwrap();
        assert_eq!(parsed, existing);
        let added: Value =
            serde_json::from_str(&opencode_config(r#"{"other":1}"#, &spec).unwrap()).unwrap();
        assert_eq!(
            added["mcp"]["servers"]["agentsplit"]["command"],
            json!(["native", "--stdio"])
        );
        assert_eq!(added["other"], 1);
        assert!(opencode_config("[broken", &spec).is_err());
    }

    fn env_with(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn sha1_matches_known_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    #[test]
    fn pi_injection_roundtrip_conflict_and_validation() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let config_dir = temp.path().join("config");
        let project = temp.path().join("project");
        for dir in [&home, &config_dir, &project] {
            fs::create_dir_all(dir).unwrap();
        }
        let env = env_with(&[
            ("USERPROFILE", home.to_string_lossy().as_ref()),
            ("HOME", home.to_string_lossy().as_ref()),
            ("PI_CODING_AGENT_DIR", ""),
        ]);
        let target = home.join(".pi").join("agent").join("mcp.json");
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        let original = "{\n  \"mcpServers\": {\n    \"other\": {\"command\": \"x\"}\n  },\n  \"disabledServers\": [\"agentsplit\", \"other\"]\n}\n";
        fs::write(&target, original).unwrap();
        let server = json!({"command": "mcp-server", "args": ["--stdio"], "env": {"AGENTSPLIT_HOME": config_dir.to_string_lossy()}});
        let project_text = project.to_string_lossy().to_string();
        let config_text = config_dir.to_string_lossy().to_string();
        let args = || ApplyInjection {
            agent_id: "pi",
            adapter_executable: None,
            cwd: &project_text,
            project_path: "",
            config_dir: &config_text,
            env: &env,
            server: server.clone(),
            now: 1234,
        };
        let applied = apply_mcp_injection(args()).unwrap();
        assert_eq!(applied["active"], true);
        assert_eq!(applied["changed"], true);
        assert_eq!(applied["already"], false);
        let record_file = PathBuf::from(applied["recordFile"].as_str().unwrap());
        assert!(record_file.exists());
        let record: Value =
            serde_json::from_str(&fs::read_to_string(&record_file).unwrap()).unwrap();
        assert_eq!(record["originalExists"], true);
        assert_eq!(record["originalText"], original);
        assert_eq!(record["createdAt"], 1234);
        assert_eq!(record["agentId"], "pi");
        let written: Value = serde_json::from_str(&fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(written["mcpServers"]["agentsplit"], server);
        assert_eq!(written["mcpServers"]["other"]["command"], "x");
        assert_eq!(written["disabledServers"], json!(["other"]));

        let again = apply_mcp_injection(args()).unwrap();
        assert_eq!(again["changed"], false);
        assert_eq!(again["already"], true);
        assert_eq!(ref_count(&record_file), 2);

        let retained = restore_mcp_injection(
            Some(record_file.to_string_lossy().as_ref()),
            config_dir.to_string_lossy().as_ref(),
            false,
        )
        .unwrap();
        assert_eq!(retained["retained"], true);
        assert_eq!(retained["remaining"], 1);
        assert!(record_file.exists());

        let restored = restore_mcp_injection(
            Some(record_file.to_string_lossy().as_ref()),
            config_dir.to_string_lossy().as_ref(),
            false,
        )
        .unwrap();
        assert_eq!(restored["restored"].as_array().unwrap().len(), 1);
        assert!(!record_file.exists());
        assert_eq!(fs::read_to_string(&target).unwrap(), original);

        // Missing original file, then a user edit produces a conflict unless forced.
        fs::remove_file(&target).unwrap();
        let applied = apply_mcp_injection(args()).unwrap();
        assert_eq!(applied["changed"], true);
        let record_file = PathBuf::from(applied["recordFile"].as_str().unwrap());
        let mut edited: Value =
            serde_json::from_str(&fs::read_to_string(&target).unwrap()).unwrap();
        edited["mcpServers"]["user"] = json!({"command": "u"});
        fs::write(&target, serde_json::to_string_pretty(&edited).unwrap()).unwrap();
        let conflict = restore_mcp_injection(
            Some(record_file.to_string_lossy().as_ref()),
            config_dir.to_string_lossy().as_ref(),
            false,
        )
        .unwrap();
        assert_eq!(conflict["conflicts"][0]["reason"], "config-changed");
        assert!(record_file.exists());
        let forced = restore_mcp_injection(
            Some(record_file.to_string_lossy().as_ref()),
            config_dir.to_string_lossy().as_ref(),
            true,
        )
        .unwrap();
        assert_eq!(forced["restored"].as_array().unwrap().len(), 1);
        assert!(!target.exists());

        // Invalid JSON is refused without writing.
        fs::write(&target, "{bad").unwrap();
        let invalid = apply_mcp_injection(args()).unwrap_err();
        assert_eq!(invalid.status.as_u16(), 409);
        assert_eq!(
            invalid.body.code.as_deref(),
            Some("MCP_INJECTION_INVALID_JSON")
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "{bad");

        // Oversized config is skipped.
        fs::write(&target, "x".repeat((MAX_CONFIG_BYTES + 1) as usize)).unwrap();
        let skipped = apply_mcp_injection(args()).unwrap();
        assert_eq!(skipped["skipped"], true);
        assert_eq!(skipped["reason"], "config-too-large");

        // Unsupported agents and unknown actions.
        let unavailable = apply_mcp_injection(ApplyInjection {
            agent_id: "codex",
            adapter_executable: None,
            cwd: "",
            project_path: "",
            config_dir: config_dir.to_string_lossy().as_ref(),
            env: &env,
            server: server.clone(),
            now: 1,
        })
        .unwrap();
        assert_eq!(unavailable["skipped"], true);

        // Stale restore-all rewrites the injected file back to its original.
        fs::write(&target, original).unwrap();
        let applied = apply_mcp_injection(args()).unwrap();
        assert_eq!(applied["changed"], true);
        let status = injection_status(config_dir.to_string_lossy().as_ref());
        assert_eq!(status["records"].as_array().unwrap().len(), 1);
        let stale =
            restore_mcp_injection(None, config_dir.to_string_lossy().as_ref(), false).unwrap();
        assert_eq!(stale["restored"].as_array().unwrap().len(), 1);
        assert_eq!(fs::read_to_string(&target).unwrap(), original);
        assert_eq!(
            injection_status(config_dir.to_string_lossy().as_ref())["records"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn validates_injection_record_paths() {
        let temp = tempfile::tempdir().unwrap();
        let config_dir = temp.path().join("config");
        let dir = record_dir(config_dir.to_string_lossy().as_ref());
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            clean_record_file("", "").unwrap_err().body.error,
            "缺少 MCP 注入记录路径"
        );
        assert_eq!(
            clean_record_file("bad.json", "").unwrap_err().body.error,
            "MCP 注入记录路径不合法"
        );
        let outside = temp.path().join(format!("{}.json", "a".repeat(40)));
        fs::write(&outside, "{}").unwrap();
        assert_eq!(
            clean_record_file(
                outside.to_string_lossy().as_ref(),
                config_dir.to_string_lossy().as_ref()
            )
            .unwrap_err()
            .body
            .error,
            "MCP 注入记录不在配置目录内"
        );
        let nested = dir.join("sub");
        fs::create_dir_all(&nested).unwrap();
        let nested_file = nested.join(format!("{}.json", "b".repeat(40)));
        fs::write(&nested_file, "{}").unwrap();
        assert_eq!(
            clean_record_file(
                nested_file.to_string_lossy().as_ref(),
                config_dir.to_string_lossy().as_ref()
            )
            .unwrap_err()
            .body
            .error,
            "MCP 注入记录不在配置目录内"
        );
        let ok_file = dir.join(format!("{}.json", "c".repeat(40)));
        fs::write(&ok_file, "{}").unwrap();
        assert_eq!(
            clean_record_file(
                ok_file.to_string_lossy().as_ref(),
                config_dir.to_string_lossy().as_ref()
            )
            .unwrap(),
            ok_file
        );
    }
}
