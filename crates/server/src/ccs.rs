use crate::{ApiError, ApiResult, AppState, routes::Output};
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    fs,
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    time::Duration,
};

const CCS_PROXY_PORT: u16 = 15721;

static NO_PROVIDER_RE: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"(?i)no provider").unwrap());
static ADDED_ID_RE: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r#"(?i)added[^\n]*\(([^()\s]+)\)"#).unwrap());

fn env_value(key: &str) -> Option<String> {
    std::env::var(key).ok()
}

fn home_dir() -> PathBuf {
    env_value("USERPROFILE")
        .or_else(|| env_value("HOME"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn resolve_ccs_home() -> PathBuf {
    let raw = env_value("AGENTSPLIT_CCS_HOME")
        .or_else(|| env_value("CC_SWITCH_HOME"))
        .unwrap_or_default()
        .trim()
        .to_string();
    if raw.is_empty() {
        home_dir().join(".cc-switch")
    } else {
        std::path::absolute(PathBuf::from(&raw)).unwrap_or_else(|_| PathBuf::from(&raw))
    }
}

fn clean_string(value: Option<&str>) -> String {
    value
        .map(|text| text.trim().to_string())
        .unwrap_or_default()
}

fn json_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn uses_ccs_proxy_pattern(text: &str) -> bool {
    text.to_ascii_lowercase().contains("127.0.0.1:15721")
        || text.to_ascii_lowercase().contains("localhost:15721")
}

fn file_uses_ccs_proxy(file: &Path) -> bool {
    let Ok(metadata) = fs::metadata(file) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() > 1024 * 1024 {
        return false;
    }
    match fs::read_to_string(file) {
        Ok(text) => uses_ccs_proxy_pattern(&text),
        Err(_) => false,
    }
}

fn agent_config_files() -> Vec<(String, PathBuf)> {
    let home = home_dir();
    let mut files = vec![
        ("Claude Code", home.join(".claude/settings.json")),
        ("Codex", home.join(".codex/config.toml")),
        ("Grok Build", home.join(".grok/config.toml")),
        ("OpenCode", home.join(".config/opencode/opencode.jsonc")),
        ("OpenCode", home.join(".config/opencode/opencode.json")),
        ("OpenClaw", home.join(".openclaw/openclaw.json")),
        ("Kimi Code", home.join(".kimi/config.toml")),
        ("Kimi Code", home.join(".kimi-code/config.toml")),
        ("Reasonix", home.join(".reasonix/config.toml")),
        ("Pi", home.join(".pi/agent/settings.json")),
    ];
    if let Some(appdata) = env_value("APPDATA")
        && !appdata.trim().is_empty()
    {
        files.push((
            "Grok Build",
            PathBuf::from(appdata).join("grokbuild/config.toml"),
        ));
    }
    files
        .into_iter()
        .map(|(agent, path)| (agent.to_string(), path))
        .collect()
}

fn probe_tcp_port(port: u16, host: &str, timeout_ms: u64) -> bool {
    let Ok(socket) = format!("{host}:{port}").parse::<SocketAddr>() else {
        return false;
    };
    let timeout = Duration::from_millis(timeout_ms);
    TcpStream::connect_timeout(&socket, timeout).is_ok()
}

// --- Embit config (for status.projectEmbit) ---

fn resolve_embit_root(executable: &Path) -> PathBuf {
    let mut current = executable.to_path_buf();
    if let Ok(canonical) = fs::canonicalize(&current) {
        current = canonical;
    }
    let mut dir = current.parent().map(Path::to_path_buf).unwrap_or_default();
    let base = current
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if (base == "embit-agent.mjs" || base == "embit-agent.js")
        && dir
            .file_name()
            .map(|name| name.to_string_lossy().eq_ignore_ascii_case("bin"))
            .unwrap_or(false)
    {
        dir = dir.parent().map(Path::to_path_buf).unwrap_or(dir);
    }
    dir
}

fn resolve_embit_executable(state: &AppState) -> Option<PathBuf> {
    if let Some(raw) = env_value("EMBIT_AGENT_CMD") {
        let cleaned = raw.trim().trim_matches(['"', '\'']).to_string();
        if !cleaned.is_empty() {
            let path = PathBuf::from(&cleaned);
            if path.is_file() {
                return Some(path);
            }
            if let Some(found) = crate::state::find_executable(&cleaned) {
                return Some(found);
            }
            let resolved = std::path::absolute(&path).unwrap_or(path);
            if resolved.is_file() {
                return Some(resolved);
            }
        }
    }
    let catalog = state.catalog();
    if let Some(adapters) = catalog.get("adapters").and_then(Value::as_array) {
        for adapter in adapters {
            if adapter.get("id").and_then(Value::as_str) != Some("embit") {
                continue;
            }
            if let Some(path) = adapter.get("path").and_then(Value::as_str)
                && !path.is_empty()
            {
                let candidate = PathBuf::from(path);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            if let Some(paths) = adapter.get("searchPaths").and_then(Value::as_array) {
                let home = home_dir();
                for entry in paths.iter().filter_map(Value::as_str) {
                    let expanded = if let Some(rest) = entry.strip_prefix("~/") {
                        home.join(rest)
                    } else {
                        PathBuf::from(entry)
                    };
                    if expanded.is_file() {
                        return Some(expanded);
                    }
                }
            }
        }
    }
    crate::state::find_executable("embit-agent")
}

fn toml_to_json(value: &toml::Value) -> Value {
    match value {
        toml::Value::String(text) => Value::String(text.clone()),
        toml::Value::Integer(number) => json!(number),
        toml::Value::Float(number) => json!(number),
        toml::Value::Boolean(flag) => Value::Bool(*flag),
        toml::Value::Datetime(datetime) => Value::String(datetime.to_string()),
        toml::Value::Array(items) => Value::Array(items.iter().map(toml_to_json).collect()),
        toml::Value::Table(table) => {
            let mut map = Map::new();
            for (key, item) in table {
                map.insert(key.clone(), toml_to_json(item));
            }
            Value::Object(map)
        }
    }
}

fn parse_json_or_toml(text: &str) -> Value {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        && parsed.is_object()
    {
        return parsed;
    }
    if let Ok(parsed) = toml::from_str::<toml::Value>(trimmed) {
        return toml_to_json(&parsed);
    }
    json!({})
}

fn read_embit_project_config(state: &AppState, cwd: &Path) -> Option<Value> {
    let executable = resolve_embit_executable(state)?;
    let root = resolve_embit_root(&executable);
    let state_root = if let Some(embit_home) = env_value("EMBIT_HOME")
        && !embit_home.trim().is_empty()
    {
        let path = PathBuf::from(embit_home.trim());
        if path.is_absolute() {
            path
        } else {
            cwd.join(path)
        }
    } else {
        root.join(".embit")
    };
    let canonical = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let canonical_text = {
        let text = canonical.to_string_lossy();
        match text.strip_prefix(r"\\?\") {
            Some(stripped) => stripped.to_string(),
            None => text.to_string(),
        }
    };
    let digest = ring::digest::digest(&ring::digest::SHA256, canonical_text.as_bytes());
    let hash: String = digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..20]
        .to_string();
    let config_file = state_root.join("projects").join(hash).join("config.toml");
    let Ok(metadata) = fs::metadata(&config_file) else {
        return None;
    };
    if !metadata.is_file() || metadata.len() > 512 * 1024 {
        return None;
    }
    let text = fs::read_to_string(&config_file).ok()?;
    let parsed = toml::from_str::<toml::Value>(&text)
        .ok()
        .map(|value| toml_to_json(&value))
        .unwrap_or(Value::Null);
    let default_model = parsed
        .get("default_model")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            Regex::new(r#"(?m)^\s*default_model\s*=\s*"([^"]+)""#)
                .ok()
                .and_then(|regex| regex.captures(&text))
                .and_then(|captures| captures.get(1))
                .map(|matched| matched.as_str().to_string())
        });
    let model_block = default_model
        .as_deref()
        .and_then(|key| parsed.get("models").and_then(|models| models.get(key)))
        .cloned();
    let provider_key = model_block
        .as_ref()
        .and_then(|block| block.get("provider"))
        .and_then(Value::as_str)
        .unwrap_or("embit");
    let provider_block = parsed
        .get("providers")
        .and_then(|providers| {
            providers
                .get(provider_key)
                .or_else(|| providers.get("embit"))
        })
        .cloned();
    let regex_field = |name: &str| -> Option<String> {
        let pattern = format!(r#"(?m)^\s*{name}\s*=\s*"([^"]*)""#);
        Regex::new(&pattern)
            .ok()
            .and_then(|regex| regex.captures(&text))
            .and_then(|captures| captures.get(1))
            .map(|matched| matched.as_str().to_string())
    };
    let model = model_block
        .as_ref()
        .and_then(|block| block.get("model"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| regex_field("model"));
    let base_url = provider_block
        .as_ref()
        .and_then(|block| block.get("base_url"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| regex_field("base_url"));
    Some(json!({
        "configFile": config_file.to_string_lossy(),
        "baseUrl": base_url,
        "model": model,
    }))
}

// --- Status ---

fn status(state: &AppState, query: &crate::routes::Query) -> Value {
    let ccs_home = resolve_ccs_home();
    let found = ccs_home.is_dir();
    let has_database = found && ccs_home.join("cc-switch.db").exists();
    let has_settings = found && ccs_home.join("settings.json").exists();
    let configs: Vec<Value> = agent_config_files()
        .into_iter()
        .map(|(agent, file)| {
            let exists = file.exists();
            let uses_proxy = if exists {
                file_uses_ccs_proxy(&file)
            } else {
                false
            };
            json!({
                "agent": agent,
                "file": file.to_string_lossy(),
                "exists": exists,
                "usesProxy": uses_proxy,
            })
        })
        .collect();
    let mut affected: Vec<String> = Vec::new();
    for entry in &configs {
        if entry
            .get("usesProxy")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && let Some(agent) = entry.get("agent").and_then(Value::as_str)
        {
            affected.push(agent.to_string());
        }
    }
    let mut project_embit = Value::Null;
    let raw_path = query.get("path").map(String::as_str).unwrap_or("");
    if let Ok(target) = agentsplit_projects::resolve_directory(raw_path, &state.config.cwd)
        && let Some(config) = read_embit_project_config(state, &target)
    {
        let base_url = config.get("baseUrl").and_then(Value::as_str);
        let uses_proxy = base_url.map(uses_ccs_proxy_pattern).unwrap_or(false);
        if uses_proxy {
            affected.push("Embit".to_string());
        }
        project_embit = json!({
            "configFile": config.get("configFile").cloned().unwrap_or(Value::Null),
            "baseUrl": config.get("baseUrl").cloned().unwrap_or(Value::Null),
            "model": config.get("model").cloned().unwrap_or(Value::Null),
            "usesProxy": uses_proxy,
        });
    }
    let mut affected_agents: Vec<String> = Vec::new();
    for agent in affected {
        if !affected_agents.contains(&agent) {
            affected_agents.push(agent);
        }
    }
    let proxy_listening = probe_tcp_port(CCS_PROXY_PORT, "127.0.0.1", 400);
    let mut steps: Vec<String> = Vec::new();
    if !found && !proxy_listening && affected_agents.is_empty() {
        steps.push("未检测到 CC Switch 数据或代理，无需迁移。".to_string());
    } else {
        if found {
            steps.push(format!(
                "已检测到 CC Switch 数据目录：{}",
                ccs_home.to_string_lossy()
            ));
        }
        if proxy_listening {
            steps.push(
                "CC Switch 代理 127.0.0.1:15721 仍在监听：请先在 CC Switch 中关闭代理接管并退出程序。"
                    .to_string(),
            );
        }
        if !affected_agents.is_empty() {
            steps.push(format!(
                "以下 Agent 配置仍指向 CC Switch 代理（15721）：{}。请先在 CC Switch 中恢复/断开这些 Agent，再让 Magpie 接管配置。",
                affected_agents.join("、")
            ));
        }
        steps.push("迁移前先点击「备份 CCS 数据」保存 ~/.cc-switch。".to_string());
        steps.push("打开 Magpie 管理界面，导入 CC Switch 的 Provider（Magpie 支持读取 CC Switch / Claude Code / Codex 配置），再为各 Agent 选择模型。".to_string());
        steps.push(
            "先在一个 Agent 上验证请求走 127.0.0.1:3425，确认正常后再停用 CC Switch。".to_string(),
        );
    }
    json!({
        "found": found,
        "ccsHome": ccs_home.to_string_lossy(),
        "hasDatabase": has_database,
        "hasSettings": has_settings,
        "proxyPort": CCS_PROXY_PORT,
        "proxyListening": proxy_listening,
        "configs": configs,
        "affectedAgents": affected_agents,
        "projectEmbit": project_embit,
        "needsMigration": found || proxy_listening || !affected_agents.is_empty(),
        "steps": steps,
        "checkedAt": crate::magpie_manager::now_ms(),
    })
}

// --- Provider extraction ---

fn app_label(app_type: &str) -> &str {
    match app_type {
        "claude" => "Claude Code",
        "claude-desktop" => "Claude Desktop",
        "codex" => "Codex",
        "gemini" => "Gemini",
        "kimicode" => "Kimi Code",
        "kimi" => "Kimi",
        "opencode" => "OpenCode",
        "openclaw" => "OpenClaw",
        "grokbuild" => "Grok Build",
        "pi" => "Pi",
        "omp" => "Oh My Pi",
        "qoder" => "Qoder",
        "copilot" => "GitHub Copilot",
        "dsh" => "DSH",
        "agy" => "Antigravity",
        "zcode" => "ZCode",
        _ => app_type,
    }
}

fn find_nested_string(value: &Value, keys: &[&str], depth: usize, skip: Option<&Regex>) -> String {
    if !value.is_object() || depth > 6 {
        return String::new();
    }
    if let Some(object) = value.as_object() {
        for key in keys {
            if let Some(candidate) = object.get(*key).and_then(Value::as_str)
                && !candidate.trim().is_empty()
            {
                return candidate.trim().to_string();
            }
        }
        for (key, child) in object {
            if let Some(pattern) = skip
                && pattern.is_match(key)
            {
                continue;
            }
            if child.is_object() {
                let found = find_nested_string(child, keys, depth + 1, skip);
                if !found.is_empty() {
                    return found;
                }
            }
        }
    }
    String::new()
}

fn regex_capture(text: &str, pattern: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    Regex::new(pattern)
        .ok()
        .and_then(|regex| regex.captures(text))
        .and_then(|captures| captures.get(1))
        .map(|matched| matched.as_str().trim().to_string())
        .unwrap_or_default()
}

fn protocol_from_hint(hint: &str) -> &'static str {
    let value = hint.to_ascii_lowercase();
    if value.is_empty() {
        return "";
    }
    if value.contains("anthropic") || value == "claude" {
        return "anthropic";
    }
    if value.contains("response") {
        return "responses";
    }
    if value.contains("gemini") || value.contains("google") || value == "agy" {
        return "gemini";
    }
    if value.contains("openai") || value.contains("chat") || value.contains("kimi") {
        return "chat";
    }
    ""
}

fn normalize_base_url(raw: &str) -> String {
    let value = raw.trim();
    if value.is_empty() {
        return String::new();
    }
    let Ok(url) = url::Url::parse(value) else {
        return String::new();
    };
    if url.scheme() != "http" && url.scheme() != "https" {
        return String::new();
    }
    if !url.username().is_empty() || url.password().is_some() {
        return String::new();
    }
    url.to_string().trim_end_matches('/').to_string()
}

fn display_base_url(raw: &str) -> String {
    let Ok(url) = url::Url::parse(raw) else {
        return String::new();
    };
    let origin = format!(
        "{}://{}{}",
        url.scheme(),
        url.host_str().unwrap_or(""),
        url.port()
            .map(|port| format!(":{port}"))
            .unwrap_or_default()
    );
    let path = url.path();
    if path == "/" {
        origin
    } else {
        format!("{origin}{path}")
    }
}

fn normalize_api_key(raw: &str) -> String {
    let value = raw.trim();
    if value.is_empty() || value == "-" || value.chars().any(char::is_whitespace) {
        return String::new();
    }
    static PLACEHOLDER: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"(?i)^(none|null|undefined|your[_-]?api[_-]?key)$").unwrap()
    });
    if PLACEHOLDER.is_match(value) {
        return String::new();
    }
    let env_like = Regex::new(r"^[A-Z][A-Z0-9_]*_(KEY|TOKEN)$").unwrap();
    if env_like.is_match(value) {
        return String::new();
    }
    value.to_string()
}

fn push_model(list: &mut Vec<String>, value: &str) {
    let id = value.trim();
    if id.is_empty() || id.len() > 200 || id.contains(',') || id.contains('\r') || id.contains('\n')
    {
        return;
    }
    if list.len() < 200 && !list.iter().any(|existing| existing == id) {
        list.push(id.to_string());
    }
}

fn visit_models(models: &mut Vec<String>, value: Option<&Value>) {
    let Some(value) = value else {
        return;
    };
    match value {
        Value::String(text) => {
            for part in text.split(',') {
                push_model(models, part);
            }
        }
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::String(text) => push_model(models, text),
                    Value::Object(_) => {
                        let id = json_str(item, "model")
                            .or_else(|| json_str(item, "id"))
                            .or_else(|| json_str(item, "modelId"))
                            .or_else(|| json_str(item, "name"));
                        if let Some(id) = id {
                            push_model(models, id);
                        }
                    }
                    _ => {}
                }
            }
        }
        Value::Object(object) => {
            for (key, item) in object {
                if item.is_object() {
                    let id = json_str(item, "model")
                        .or_else(|| json_str(item, "id"))
                        .unwrap_or(key);
                    push_model(models, id);
                } else if let Some(text) = item.as_str() {
                    push_model(models, text);
                } else {
                    push_model(models, key);
                }
            }
        }
        _ => {}
    }
}

fn collect_models(cfg: &Value, nested: &Value, env_obj: &Value) -> Vec<String> {
    let mut models = Vec::new();
    for key in [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "GEMINI_MODEL",
        "OPENAI_MODEL",
    ] {
        if let Some(value) = env_obj.get(key).and_then(Value::as_str) {
            push_model(&mut models, value);
        }
    }
    if let Some(model) = cfg.get("model").and_then(Value::as_str) {
        push_model(&mut models, model);
    }
    visit_models(&mut models, cfg.get("models"));
    visit_models(
        &mut models,
        cfg.get("modelCatalog")
            .and_then(|catalog| catalog.get("models")),
    );
    if nested.is_object() {
        if let Some(model) = nested.get("model").and_then(Value::as_str) {
            push_model(&mut models, model);
        }
        if let Some(object) = nested.get("model").and_then(Value::as_object) {
            for (key, item) in object {
                let id = if item.is_object() {
                    json_str(item, "model")
                        .or_else(|| json_str(item, "id"))
                        .unwrap_or(key)
                } else {
                    key
                };
                push_model(&mut models, id);
            }
        }
        visit_models(&mut models, nested.get("models"));
        visit_models(
            &mut models,
            nested
                .get("modelCatalog")
                .and_then(|catalog| catalog.get("models")),
        );
    }
    models.truncate(100);
    models
}

fn make_provider_id(app_type: &str, name: &str, source_id: &str) -> String {
    let digest =
        crate::mcp_injection::sha1_hex(format!("{app_type}|{source_id}|{name}").as_bytes());
    let hash = &digest[..6.min(digest.len())];
    let lower = format!("{app_type}-{name}").to_ascii_lowercase();
    let slug: String = {
        let mut out = String::new();
        let mut last_dash = false;
        for ch in lower.chars() {
            if ch.is_ascii_alphanumeric() {
                out.push(ch);
                last_dash = false;
            } else if !last_dash {
                out.push('-');
                last_dash = true;
            }
        }
        out.trim_matches('-').chars().take(28).collect()
    };
    let base = if slug.is_empty() {
        "provider".to_string()
    } else {
        slug
    };
    format!("ccs-{base}-{hash}")
}

struct CcsProvider {
    id: String,
    app_type: String,
    app_label: String,
    source_name: String,
    display_name: String,
    protocol: String,
    base_url: String,
    display_url: String,
    api_key: String,
    models: Vec<String>,
    proposed_id: String,
    importable: bool,
    reason: String,
}

fn nested_value<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

fn extract_provider(row: &Value, index: usize) -> CcsProvider {
    let app_type = {
        let raw = clean_string(row.get("app_type").and_then(Value::as_str));
        if raw.is_empty() {
            "unknown".to_string()
        } else {
            raw
        }
    };
    let label = app_label(&app_type).to_string();
    let source_name = {
        let raw = clean_string(row.get("name").and_then(Value::as_str));
        if raw.is_empty() { label.clone() } else { raw }
    };
    let source_id = match row.get("id") {
        None | Some(Value::Null) => format!("{app_type}-{index}"),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    };
    let cfg = match row.get("settings_config") {
        Some(Value::String(text)) => parse_json_or_toml(text),
        Some(Value::Object(_)) => row.get("settings_config").cloned().unwrap_or(json!({})),
        _ => json!({}),
    };
    let env_obj = cfg
        .get("env")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or(json!({}));
    let nested = match cfg.get("config") {
        Some(Value::String(text)) => parse_json_or_toml(text),
        Some(value @ Value::Object(_)) => value.clone(),
        _ => json!({}),
    };
    let config_text = cfg.get("config").and_then(Value::as_str).unwrap_or("");

    let mut protocol = String::new();
    let mut base_url = String::new();
    let mut api_key = String::new();
    let anthropic_base = clean_string(env_obj.get("ANTHROPIC_BASE_URL").and_then(Value::as_str));
    let gemini_base = clean_string(
        env_obj
            .get("GOOGLE_GEMINI_BASE_URL")
            .and_then(Value::as_str),
    );
    let openai_base = clean_string(env_obj.get("OPENAI_BASE_URL").and_then(Value::as_str));
    let openai_api_base = clean_string(env_obj.get("OPENAI_API_BASE").and_then(Value::as_str));
    if !anthropic_base.is_empty() {
        base_url = anthropic_base;
        protocol = "anthropic".to_string();
        api_key = clean_string(env_obj.get("ANTHROPIC_AUTH_TOKEN").and_then(Value::as_str));
        if api_key.is_empty() {
            api_key = clean_string(env_obj.get("ANTHROPIC_API_KEY").and_then(Value::as_str));
        }
    } else if !gemini_base.is_empty() {
        base_url = gemini_base;
        protocol = "gemini".to_string();
        api_key = clean_string(env_obj.get("GEMINI_API_KEY").and_then(Value::as_str));
    } else if !openai_base.is_empty() || !openai_api_base.is_empty() {
        base_url = if !openai_base.is_empty() {
            openai_base
        } else {
            openai_api_base
        };
        api_key = clean_string(env_obj.get("OPENAI_API_KEY").and_then(Value::as_str));
    }
    if base_url.is_empty() {
        for key in ["base_url", "baseUrl", "baseURL", "url"] {
            let value = clean_string(cfg.get(key).and_then(Value::as_str));
            if !value.is_empty() {
                base_url = value;
                break;
            }
        }
        if base_url.is_empty() {
            for path in [
                &["provider", "base_url"][..],
                &["provider", "baseUrl"][..],
                &["options", "baseURL"][..],
                &["options", "baseUrl"][..],
                &["options", "base_url"][..],
            ] {
                let value = clean_string(nested_value(&cfg, path).and_then(Value::as_str));
                if !value.is_empty() {
                    base_url = value;
                    break;
                }
            }
        }
    }
    if api_key.is_empty() {
        for key in ["api_key", "apiKey", "key"] {
            let value = clean_string(cfg.get(key).and_then(Value::as_str));
            if !value.is_empty() {
                api_key = value;
                break;
            }
        }
        if api_key.is_empty() {
            for path in [
                &["provider", "api_key"][..],
                &["provider", "apiKey"][..],
                &["options", "apiKey"][..],
                &["options", "api_key"][..],
            ] {
                let value = clean_string(nested_value(&cfg, path).and_then(Value::as_str));
                if !value.is_empty() {
                    api_key = value;
                    break;
                }
            }
        }
    }
    if api_key.is_empty()
        && let Some(auth) = cfg.get("auth").and_then(Value::as_object)
    {
        for key in ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] {
            let value = clean_string(auth.get(key).and_then(Value::as_str));
            if !value.is_empty() {
                api_key = value;
                break;
            }
        }
        if api_key.is_empty() {
            api_key = auth
                .values()
                .find_map(Value::as_str)
                .map(|text| text.trim().to_string())
                .unwrap_or_default();
        }
    }
    if base_url.is_empty() && nested.is_object() {
        for key in ["base_url", "baseUrl", "baseURL"] {
            let value = clean_string(nested.get(key).and_then(Value::as_str));
            if !value.is_empty() {
                base_url = value;
                break;
            }
        }
        if base_url.is_empty() {
            base_url = find_nested_string(&nested, &["base_url", "baseUrl", "baseURL"], 0, None);
        }
    }
    if api_key.is_empty() && nested.is_object() {
        for key in ["api_key", "apiKey"] {
            let value = clean_string(nested.get(key).and_then(Value::as_str));
            if !value.is_empty() {
                api_key = value;
                break;
            }
        }
        if api_key.is_empty() {
            api_key = find_nested_string(&nested, &["api_key", "apiKey"], 0, None);
        }
        if api_key.is_empty()
            && let Some(auth) = nested.get("auth").and_then(Value::as_object)
        {
            for key in ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"] {
                let value = clean_string(auth.get(key).and_then(Value::as_str));
                if !value.is_empty() {
                    api_key = value;
                    break;
                }
            }
            if api_key.is_empty() {
                api_key = auth
                    .values()
                    .find_map(Value::as_str)
                    .map(|text| text.trim().to_string())
                    .unwrap_or_default();
            }
        }
    }
    if base_url.is_empty() {
        let skip = Regex::new(r"^config$").ok();
        base_url = find_nested_string(&cfg, &["base_url", "baseUrl", "baseURL"], 0, skip.as_ref());
    }
    if api_key.is_empty() {
        let skip = Regex::new(r"(?i)oauth|^config$").ok();
        api_key = find_nested_string(&cfg, &["api_key", "apiKey"], 0, skip.as_ref());
    }
    if base_url.is_empty() {
        base_url = regex_capture(config_text, r#"(?i)base_url\s*=\s*"([^"]+)""#);
        if base_url.is_empty() {
            base_url = regex_capture(config_text, r#"(?i)"baseUrl"\s*:\s*"([^"]+)""#);
        }
    }
    if api_key.is_empty() {
        api_key = regex_capture(config_text, r#"(?i)api_key\s*=\s*"([^"]+)""#);
        if api_key.is_empty() {
            api_key = regex_capture(config_text, r#"(?i)"apiKey"\s*:\s*"([^"]+)""#);
        }
    }
    if protocol.is_empty() {
        let hints = [
            cfg.get("api"),
            cfg.get("protocol"),
            cfg.get("kind"),
            cfg.get("type"),
            cfg.get("api_backend"),
            cfg.get("wire_api"),
            nested_value(&cfg, &["provider", "type"]),
            nested_value(&cfg, &["provider", "api"]),
            nested_value(&cfg, &["options", "api"]),
            nested.get("api"),
            nested.get("protocol"),
            nested.get("wire_api"),
            nested.get("api_backend"),
        ];
        for hint in hints.into_iter().flatten() {
            if let Some(text) = hint.as_str() {
                let found = protocol_from_hint(text);
                if !found.is_empty() {
                    protocol = found.to_string();
                    break;
                }
            }
        }
        if protocol.is_empty() {
            let app_protocol = if app_type == "claude" || app_type == "claude-desktop" {
                "anthropic"
            } else if app_type == "gemini" || app_type == "agy" {
                "gemini"
            } else {
                ""
            };
            if !app_protocol.is_empty() {
                protocol = app_protocol.to_string();
            }
        }
        if protocol.is_empty() {
            let skip = Regex::new(r"^config$").ok();
            let nested_hint = find_nested_string(
                &nested,
                &["wire_api", "api_backend", "protocol", "api"],
                0,
                None,
            );
            let hint = if !nested_hint.is_empty() {
                nested_hint
            } else {
                find_nested_string(
                    &cfg,
                    &["wire_api", "api_backend", "protocol", "api"],
                    0,
                    skip.as_ref(),
                )
            };
            let found = protocol_from_hint(&hint);
            if !found.is_empty() {
                protocol = found.to_string();
            }
        }
        if protocol.is_empty() {
            protocol = "chat".to_string();
        }
    }

    let clean_url = normalize_base_url(&base_url);
    let clean_key = normalize_api_key(&api_key);
    let models = collect_models(&cfg, &nested, &env_obj);
    let proposed_id = make_provider_id(&app_type, &source_name, &source_id);
    let display_name: String = format!("CCS · {label} · {source_name}")
        .chars()
        .take(80)
        .collect();
    let mut reason = String::new();
    if clean_url.is_empty() {
        if base_url.is_empty() {
            reason = "未找到 Base URL（可能是官方 OAuth / 订阅配置）".to_string();
        } else {
            reason = "Base URL 不合法或包含凭据".to_string();
        }
    } else if clean_key.is_empty() {
        reason = "未找到 API Key（可能是 OAuth / 订阅登录，请在 Magpie 管理界面登录）".to_string();
    }
    CcsProvider {
        id: source_id,
        app_type,
        app_label: label,
        source_name,
        display_name,
        protocol,
        base_url: clean_url.clone(),
        display_url: display_base_url(&clean_url),
        api_key: clean_key.clone(),
        models,
        proposed_id,
        importable: !clean_url.is_empty() && !clean_key.is_empty(),
        reason,
    }
}

fn row_text(row: &rusqlite::Row<'_>, index: usize) -> String {
    match row.get_ref(index) {
        Ok(rusqlite::types::ValueRef::Text(bytes)) | Ok(rusqlite::types::ValueRef::Blob(bytes)) => {
            String::from_utf8_lossy(bytes).to_string()
        }
        Ok(rusqlite::types::ValueRef::Integer(number)) => number.to_string(),
        Ok(rusqlite::types::ValueRef::Real(number)) => number.to_string(),
        _ => String::new(),
    }
}

fn read_provider_rows(db_file: &Path) -> Result<Vec<Value>, String> {
    let connection = Connection::open_with_flags(db_file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| error.to_string())?;
    let ordered = "select id, app_type, name, settings_config, category from providers order by sort_index, created_at";
    let fallback = "select id, app_type, name, settings_config, category from providers";
    let read = |sql: &str| -> Result<Vec<Value>, rusqlite::Error> {
        let mut statement = connection.prepare(sql)?;
        let mut rows = statement.query([])?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            let id = row_text(row, 0);
            let app_type = row_text(row, 1);
            let name = row_text(row, 2);
            let settings = row_text(row, 3);
            let category = row_text(row, 4);
            items.push(json!({
                "id": id,
                "app_type": app_type,
                "name": name,
                "settings_config": settings,
                "category": category,
            }));
        }
        Ok(items)
    };
    match read(ordered) {
        Ok(items) => Ok(items),
        Err(_) => read(fallback).map_err(|error| error.to_string()),
    }
}

struct CollectedProviders {
    found: bool,
    ccs_home: PathBuf,
    database: PathBuf,
    items: Vec<CcsProvider>,
    error: Option<String>,
}

fn collect_providers() -> CollectedProviders {
    let ccs_home = resolve_ccs_home();
    let database = ccs_home.join("cc-switch.db");
    if !database.exists() {
        return CollectedProviders {
            found: false,
            ccs_home,
            database,
            items: Vec::new(),
            error: None,
        };
    }
    match read_provider_rows(&database) {
        Ok(rows) => CollectedProviders {
            found: true,
            ccs_home,
            database,
            items: rows
                .iter()
                .enumerate()
                .map(|(index, row)| extract_provider(row, index))
                .collect(),
            error: None,
        },
        Err(error) => CollectedProviders {
            found: true,
            ccs_home,
            database,
            items: Vec::new(),
            error: Some(format!("无法读取 CC Switch 数据库：{error}")),
        },
    }
}

fn provider_fingerprint(item: &CcsProvider) -> String {
    if item.importable {
        format!("{}|{}|{}", item.protocol, item.base_url, item.api_key)
    } else {
        String::new()
    }
}

fn preview_json(item: &CcsProvider) -> Value {
    let host = url::Url::parse(&item.base_url)
        .ok()
        .and_then(|url| {
            url.host_str().map(|host| match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            })
        })
        .unwrap_or_default();
    json!({
        "id": item.id,
        "appType": item.app_type,
        "appLabel": item.app_label,
        "name": item.source_name,
        "displayName": item.display_name,
        "protocol": item.protocol,
        "baseUrl": item.display_url,
        "host": host,
        "modelCount": item.models.len(),
        "sampleModels": item.models.iter().take(5).collect::<Vec<_>>(),
        "hasKey": !item.api_key.is_empty(),
        "importable": item.importable,
        "reason": item.reason,
        "proposedId": item.proposed_id,
    })
}

fn list_providers() -> Value {
    let data = collect_providers();
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut providers: Vec<Value> = Vec::new();
    for item in &data.items {
        let mut preview = preview_json(item);
        let fingerprint = provider_fingerprint(item);
        if !fingerprint.is_empty() {
            if let Some(previous) = seen.get(&fingerprint) {
                preview["duplicate"] = json!(true);
                preview["duplicateOf"] = json!(previous);
            } else {
                seen.insert(fingerprint, item.id.clone());
            }
        }
        if preview.get("duplicate").is_none() {
            preview["duplicate"] = json!(false);
        }
        providers.push(preview);
    }
    let total = providers.len();
    let importable = providers
        .iter()
        .filter(|item| {
            item.get("importable")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .count();
    let duplicate = providers
        .iter()
        .filter(|item| {
            item.get("duplicate")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .count();
    json!({
        "found": data.found,
        "ccsHome": data.ccs_home.to_string_lossy(),
        "database": data.database.to_string_lossy(),
        "totalCount": total,
        "importableCount": importable,
        "duplicateCount": duplicate,
        "providers": providers,
        "error": data.error,
    })
}

// --- Import history ---

fn history_file(state: &AppState) -> PathBuf {
    state.config.home.join("ccs-imports.json")
}

fn read_history(file: &Path) -> ApiResult<Vec<Value>> {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(ApiError::new(
                503,
                "CCS_HISTORY_UNREADABLE",
                format!("无法读取 CCS 导入历史：{error}"),
            ));
        }
    };
    let parsed: Value = serde_json::from_str(&text).map_err(|_| {
        ApiError::new(
            500,
            "CCS_HISTORY_CORRUPT",
            format!(
                "CCS 导入历史文件已损坏，请修复或移走后重试：{}",
                file.to_string_lossy()
            ),
        )
    })?;
    let batches = parsed
        .get("batches")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(batches
        .into_iter()
        .filter(|item| item.is_object() && item.get("id").and_then(Value::as_str).is_some())
        .collect())
}

fn write_history(file: &Path, batches: &[Value]) -> ApiResult<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| ApiError::new(500, "CCS_HISTORY_WRITE", error.to_string()))?;
    }
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({ "batches": batches })).unwrap_or_default()
    );
    let tmp = file.with_extension("json.tmp");
    fs::write(&tmp, text)
        .map_err(|error| ApiError::new(500, "CCS_HISTORY_WRITE", error.to_string()))?;
    fs::rename(&tmp, file)
        .map_err(|error| ApiError::new(500, "CCS_HISTORY_WRITE", error.to_string()))?;
    Ok(())
}

fn scrub_secret(text: &str, secret: &str) -> String {
    let mut output = text.to_string();
    if !secret.is_empty() {
        output = output.replace(secret, "<redacted>");
    }
    Regex::new(r#"(?i)\b(key|api_key|apiKey)=([^\s'"<>]+)"#)
        .ok()
        .map(|regex| regex.replace_all(&output, "$1=<redacted>").to_string())
        .unwrap_or(output)
}

// --- Magpie CLI helpers ---

struct CliRun {
    ok: bool,
    output: String,
}

async fn run_magpie(
    executable: &Path,
    args: &[String],
    cwd: &Path,
    timeout_seconds: u64,
    input: Option<&str>,
) -> CliRun {
    let exe_text = executable.to_string_lossy().to_string();
    let lower = exe_text.to_ascii_lowercase();
    let outcome = if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let command = env_value("ComSpec").unwrap_or_else(|| "cmd.exe".to_string());
        let mut cmd_args: Vec<String> = vec![
            "/d".into(),
            "/s".into(),
            "/e:ON".into(),
            "/v:OFF".into(),
            "/c".into(),
            exe_text,
        ];
        cmd_args.extend(args.iter().cloned());
        crate::process::capture(&command, &cmd_args, cwd, input, timeout_seconds).await
    } else {
        crate::process::capture(&exe_text, args, cwd, input, timeout_seconds).await
    };
    match outcome {
        Ok(captured) => {
            let mut combined = captured.stdout.trim().to_string();
            let stderr = captured.stderr.trim();
            if !stderr.is_empty() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(stderr);
            }
            CliRun {
                ok: captured.code == 0,
                output: combined.trim().to_string(),
            }
        }
        Err(error) => CliRun {
            ok: false,
            output: error.body.error,
        },
    }
}

fn resolve_magpie(state: &AppState) -> Option<PathBuf> {
    crate::magpie_cli::resolve_magpie_executable(state).map(|info| info.path)
}

fn pending_key() -> &'static str {
    "__agentsplit_pending__"
}

fn show_indicates_provider(output: &str) -> bool {
    let text = output.trim();
    !text.is_empty() && !text.to_ascii_lowercase().contains("no provider")
}

async fn import_providers(state: &AppState, body: &Value) -> ApiResult<Value> {
    let Some(ids_value) = body.get("ids").and_then(Value::as_array) else {
        return Err(ApiError::new(
            400,
            "INVALID_IDS",
            "请选择要导入的 CCS Provider",
        ));
    };
    if ids_value.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_IDS",
            "请选择要导入的 CCS Provider",
        ));
    }
    let mut clean_ids: Vec<String> = Vec::new();
    for item in ids_value {
        let text = match item {
            Value::String(text) => text.trim().to_string(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        if !text.is_empty() && !clean_ids.contains(&text) {
            clean_ids.push(text);
        }
    }
    clean_ids.truncate(100);
    if clean_ids.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_IDS",
            "请选择要导入的 CCS Provider",
        ));
    }
    let data = collect_providers();
    if !data.found {
        return Err(ApiError::new(
            404,
            "CCS_DB_NOT_FOUND",
            format!(
                "未找到 CC Switch 数据库：{}",
                data.database.to_string_lossy()
            ),
        ));
    }
    if let Some(error) = &data.error {
        return Err(ApiError::new(400, "CCS_DB_ERROR", error.clone()));
    }
    let executable = resolve_magpie(state)
        .ok_or_else(|| ApiError::new(400, "MAGPIE_UNAVAILABLE", "未找到内置 Magpie 可执行文件"))?;
    let by_id: HashMap<String, &CcsProvider> = data
        .items
        .iter()
        .map(|item| (item.id.clone(), item))
        .collect();
    let mut imported: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut seen_fingerprints: HashMap<String, String> = HashMap::new();
    for id in &clean_ids {
        let Some(item) = by_id.get(id) else {
            skipped.push(json!({
                "id": id,
                "name": format!("#{id}"),
                "reason": "CC Switch 中未找到该 Provider",
            }));
            continue;
        };
        if !item.importable {
            let reason = if item.reason.is_empty() {
                "无法导入".to_string()
            } else {
                item.reason.clone()
            };
            skipped.push(json!({
                "id": id,
                "name": item.display_name,
                "reason": reason,
            }));
            continue;
        }
        let fingerprint = provider_fingerprint(item);
        if !fingerprint.is_empty() {
            if let Some(previous) = seen_fingerprints.get(&fingerprint) {
                skipped.push(json!({
                    "id": id,
                    "name": item.display_name,
                    "reason": format!("与本次选择的 #{previous} 重复（相同协议、URL 与 Key）"),
                }));
                continue;
            }
            seen_fingerprints.insert(fingerprint, id.clone());
        }
        let endpoint_field = match item.protocol.as_str() {
            "anthropic" => "anthropic",
            "responses" => "responses",
            "gemini" => "gemini",
            _ => "url",
        };
        let mut args: Vec<String> = vec![
            "provider".into(),
            "add".into(),
            item.proposed_id.clone(),
            format!("id={}", item.proposed_id),
            format!("name={}", item.display_name),
            format!("{endpoint_field}={}", item.base_url),
        ];
        if !item.models.is_empty() {
            args.push(format!("models={}", item.models.join(",")));
        }
        args.push(format!("key={}", pending_key()));
        let cwd = &state.config.cwd;
        let show = run_magpie(
            &executable,
            &["provider".into(), "show".into(), item.proposed_id.clone()],
            cwd,
            15,
            None,
        )
        .await;
        if show_indicates_provider(&show.output) {
            skipped.push(json!({
                "id": id,
                "name": item.display_name,
                "reason": "Magpie 中已存在该 Provider（未覆盖原有配置）",
            }));
            continue;
        }
        let added = run_magpie(&executable, &args, cwd, 60, None).await;
        let output = scrub_secret(&added.output, &item.api_key);
        let lower_output = output.to_ascii_lowercase();
        if lower_output.contains("already added") || output.contains("已经添加") {
            skipped.push(json!({
                "id": id,
                "name": item.display_name,
                "reason": "Magpie 中已存在该 Provider（未覆盖原有配置）",
            }));
            continue;
        }
        if added.ok {
            let added_id = ADDED_ID_RE
                .captures(&output)
                .and_then(|captures| captures.get(1))
                .map(|matched| matched.as_str().trim().to_string())
                .unwrap_or_default();
            let actual_id = if added_id.is_empty() {
                item.proposed_id.clone()
            } else {
                added_id.clone()
            };
            if !added_id.is_empty() && added_id != item.proposed_id {
                let _ = run_magpie(
                    &executable,
                    &["provider".into(), "rm".into(), added_id.clone()],
                    cwd,
                    15,
                    None,
                )
                .await;
                skipped.push(json!({
                    "id": id,
                    "name": item.display_name,
                    "reason": format!("Magpie 中已存在同名 Provider（生成 {added_id}），已跳过"),
                }));
                continue;
            }
            let key_input = format!("{}\n", item.api_key);
            let key_result = run_magpie(
                &executable,
                &[
                    "provider".into(),
                    "key".into(),
                    actual_id.clone(),
                    "-".into(),
                ],
                cwd,
                60,
                Some(&key_input),
            )
            .await;
            if key_result.ok {
                let shown = run_magpie(
                    &executable,
                    &["provider".into(), "show".into(), actual_id.clone()],
                    cwd,
                    15,
                    None,
                )
                .await;
                let finger = {
                    let collapsed: String = shown
                        .output
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    if collapsed.is_empty() || NO_PROVIDER_RE.is_match(&collapsed) {
                        String::new()
                    } else {
                        let digest =
                            ring::digest::digest(&ring::digest::SHA256, collapsed.as_bytes());
                        digest
                            .as_ref()
                            .iter()
                            .map(|byte| format!("{byte:02x}"))
                            .collect::<String>()[..32]
                            .to_string()
                    }
                };
                let mut entry = json!({
                    "id": id,
                    "name": item.display_name,
                    "providerId": actual_id,
                    "protocol": item.protocol,
                    "baseUrl": item.display_url,
                    "modelCount": item.models.len(),
                });
                if !finger.is_empty() {
                    entry["fingerprint"] = json!(finger);
                }
                imported.push(entry);
            } else {
                let _ = run_magpie(
                    &executable,
                    &["provider".into(), "rm".into(), actual_id.clone()],
                    cwd,
                    15,
                    None,
                )
                .await;
                let message: String = {
                    let text = scrub_secret(&key_result.output, &item.api_key);
                    let text = text.trim().to_string();
                    if text.is_empty() {
                        "Magpie 设置 Provider Key 失败".to_string()
                    } else {
                        text.chars().take(360).collect()
                    }
                };
                failed.push(json!({
                    "id": id,
                    "name": item.display_name,
                    "error": format!("Provider 已创建但设置 Key 失败（已尝试清理）：{message}"),
                }));
            }
        } else {
            let raw = if added.output.trim().is_empty() {
                "Magpie 添加 Provider 失败".to_string()
            } else {
                added.output.trim().to_string()
            };
            let message: String = scrub_secret(&raw, &item.api_key)
                .chars()
                .take(400)
                .collect();
            let lower_message = message.to_ascii_lowercase();
            if lower_message.contains("already added") || message.contains("已经添加") {
                skipped.push(json!({
                    "id": id,
                    "name": item.display_name,
                    "reason": "Magpie 中已存在相同 Provider 和 Key",
                }));
            } else {
                failed.push(json!({
                    "id": id,
                    "name": item.display_name,
                    "error": message,
                }));
            }
        }
    }
    let mut batch_id = Value::Null;
    let mut history_error = Value::Null;
    if !imported.is_empty() {
        let file = history_file(state);
        let result: ApiResult<()> = (|| {
            let mut batches = read_history(&file)?;
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis())
                .unwrap_or(0);
            let next_id = format!(
                "ccs-{nanos:x}-{}",
                uuid::Uuid::new_v4()
                    .simple()
                    .to_string()
                    .chars()
                    .take(6)
                    .collect::<String>()
            );
            let recorded: Vec<Value> = imported
                .iter()
                .map(|item| {
                    let mut entry = json!({
                        "providerId": item.get("providerId").cloned().unwrap_or(Value::Null),
                        "name": item.get("name").cloned().unwrap_or(Value::Null),
                    });
                    if let Some(finger) = item.get("fingerprint") {
                        entry["fingerprint"] = finger.clone();
                    }
                    entry
                })
                .collect();
            batches.push(json!({
                "id": next_id,
                "createdAt": nanos,
                "imported": recorded,
                "rolledBackAt": null,
            }));
            if batches.len() > 20 {
                let drop_count = batches.len() - 20;
                batches.drain(0..drop_count);
            }
            write_history(&file, &batches)?;
            batch_id = json!(next_id);
            Ok(())
        })();
        if let Err(error) = result {
            history_error = json!(format!(
                "导入已完成，但未能记录回滚历史：{}",
                error.body.error
            ));
        }
    }
    Ok(json!({
        "ok": failed.is_empty(),
        "batchId": batch_id,
        "historyError": history_error,
        "requested": clean_ids.len(),
        "imported": imported,
        "skipped": skipped,
        "failed": failed,
        "counts": {
            "requested": clean_ids.len(),
            "imported": imported.len(),
            "skipped": skipped.len(),
            "failed": failed.len(),
        },
    }))
}

async fn rollback(state: &AppState, body: &Value) -> ApiResult<Value> {
    let batch_id = clean_string(body.get("batchId").and_then(Value::as_str));
    if batch_id.is_empty() {
        return Err(ApiError::new(400, "INVALID_BATCH", "缺少要回滚的导入批次"));
    }
    let file = history_file(state);
    let batches = read_history(&file)?;
    let Some(batch) = batches
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(batch_id.as_str()))
        .cloned()
    else {
        return Err(ApiError::new(404, "BATCH_NOT_FOUND", "导入批次不存在"));
    };
    if batch
        .get("rolledBackAt")
        .map(|value| !value.is_null())
        .unwrap_or(false)
    {
        return Err(ApiError::new(
            409,
            "BATCH_ALREADY_ROLLED_BACK",
            "该批次已经回滚",
        ));
    }
    let executable = resolve_magpie(state)
        .ok_or_else(|| ApiError::new(400, "MAGPIE_UNAVAILABLE", "未找到内置 Magpie 可执行文件"))?;
    let id_pattern = Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$").unwrap();
    let cwd = &state.config.cwd;
    let mut removed: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let entries = batch
        .get("imported")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for entry in entries {
        let provider_id = clean_string(entry.get("providerId").and_then(Value::as_str));
        if provider_id.is_empty() {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| provider_id.clone());
        if !id_pattern.is_match(&provider_id) {
            failed.push(json!({
                "providerId": provider_id,
                "name": name,
                "error": "Provider ID 不合法，已拒绝删除",
            }));
            continue;
        }
        if let Some(expected) = entry.get("fingerprint").and_then(Value::as_str)
            && !expected.is_empty()
        {
            let shown = run_magpie(
                &executable,
                &["provider".into(), "show".into(), provider_id.clone()],
                cwd,
                30,
                None,
            )
            .await;
            if !shown.ok {
                let message: String = scrub_secret(&shown.output, "").chars().take(300).collect();
                failed.push(json!({
                    "providerId": provider_id,
                    "name": name,
                    "error": if message.is_empty() { "校验 Provider 归属失败".to_string() } else { message },
                }));
                continue;
            }
            let actual = {
                let collapsed: String = shown
                    .output
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if collapsed.is_empty() || NO_PROVIDER_RE.is_match(&collapsed) {
                    String::new()
                } else {
                    let digest = ring::digest::digest(&ring::digest::SHA256, collapsed.as_bytes());
                    digest
                        .as_ref()
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()[..32]
                        .to_string()
                }
            };
            if actual != expected {
                if actual.is_empty() {
                    skipped.push(json!({
                        "providerId": provider_id,
                        "name": name,
                        "reason": "Magpie 中已不存在",
                    }));
                } else {
                    failed.push(json!({
                        "providerId": provider_id,
                        "name": name,
                        "error": "Provider 配置已变化，无法确认属于本批次，已跳过删除",
                    }));
                }
                continue;
            }
        }
        let result = run_magpie(
            &executable,
            &["provider".into(), "rm".into(), provider_id.clone()],
            cwd,
            30,
            None,
        )
        .await;
        if result.ok {
            removed.push(json!({ "providerId": provider_id, "name": name }));
        } else {
            let message: String = scrub_secret(&result.output, "").chars().take(300).collect();
            let lower_message = message.to_ascii_lowercase();
            if lower_message.contains("no provider") || lower_message.contains("not found") {
                skipped.push(json!({
                    "providerId": provider_id,
                    "name": name,
                    "reason": "Magpie 中已不存在",
                }));
            } else {
                failed.push(json!({
                    "providerId": provider_id,
                    "name": name,
                    "error": if message.is_empty() { "移除失败".to_string() } else { message },
                }));
            }
        }
    }
    // Re-read after CLI awaits to preserve externally appended batches.
    let mut latest = read_history(&file)?;
    let Some(current) = latest
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(batch_id.as_str()))
    else {
        return Err(ApiError::new(
            409,
            "CCS_HISTORY_CHANGED",
            "导入历史已改变，请刷新后重试",
        ));
    };
    current["rolledBackAt"] = if failed.is_empty() {
        json!(crate::magpie_manager::now_ms())
    } else {
        Value::Null
    };
    current["imported"] = Value::Array(failed.clone());
    write_history(&file, &latest)?;
    Ok(json!({
        "ok": failed.is_empty(),
        "batchId": batch_id,
        "removed": removed,
        "skipped": skipped,
        "failed": failed,
        "counts": {
            "removed": removed.len(),
            "skipped": skipped.len(),
            "failed": failed.len(),
        },
    }))
}

fn copy_dir_recursive(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let path = entry.path();
        let destination = target.join(entry.file_name());
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.is_dir() {
            copy_dir_recursive(&path, &destination)?;
        } else if metadata.is_file() {
            if destination.exists() {
                continue;
            }
            fs::copy(&path, &destination)?;
        } else if metadata.file_type().is_symlink() {
            let resolved = fs::canonicalize(&path)?;
            if resolved.is_file() && !destination.exists() {
                fs::copy(&resolved, &destination)?;
            }
        }
    }
    Ok(())
}

fn count_files(dir: &Path) -> usize {
    let mut count = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                count += 1;
            }
        }
    }
    count
}

fn backup(state: &AppState) -> ApiResult<Output> {
    let source = resolve_ccs_home();
    let Ok(metadata) = fs::metadata(&source) else {
        return Err(ApiError::new(
            404,
            "CCS_NOT_FOUND",
            format!("未找到 CC Switch 数据目录：{}", source.to_string_lossy()),
        ));
    };
    if !metadata.is_dir() {
        return Err(ApiError::new(
            400,
            "CCS_NOT_FOUND",
            format!("CC Switch 路径不是目录：{}", source.to_string_lossy()),
        ));
    }
    let root = state.config.home.join("backups");
    let timestamp = chrono::Utc::now()
        .format("%Y-%m-%dT%H-%M-%S-%3fZ")
        .to_string();
    let target = root.join(format!("ccs-{timestamp}"));
    fs::create_dir_all(&root)
        .map_err(|error| ApiError::new(500, "CCS_BACKUP_FAILED", error.to_string()))?;
    copy_dir_recursive(&source, &target)
        .map_err(|error| ApiError::new(500, "CCS_BACKUP_FAILED", error.to_string()))?;
    let files = count_files(&target);
    Ok(crate::routes::created(json!({
        "ok": true,
        "source": source.to_string_lossy(),
        "target": target.to_string_lossy(),
        "files": files,
    })))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &axum::http::Method,
    path: &str,
    query: &crate::routes::Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let route = path.trim_start_matches("/api");
    match (method.as_str(), route) {
        ("GET", "/ccs/status") => Some(Ok(crate::routes::ok(status(state, query)))),
        ("GET", "/ccs/providers") => Some(Ok(crate::routes::ok(list_providers()))),
        ("POST", "/ccs/import") => Some(import_providers(state, body).await.map(crate::routes::ok)),
        ("POST", "/ccs/rollback") => Some(rollback(state, body).await.map(crate::routes::ok)),
        ("POST", "/ccs/backup") => Some(backup(state)),
        (
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
            "/ccs/status" | "/ccs/providers" | "/ccs/import" | "/ccs/rollback" | "/ccs/backup",
        ) => Some(Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "Method Not Allowed",
        ))),
        _ => None,
    }
}
