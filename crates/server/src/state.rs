use crate::{ApiResult, config::ServerConfig};
use agentsplit_persistence::{JsonStore, StoreSpec};
use agentsplit_terminal::PaneManager;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};

#[derive(Clone)]
pub struct AppState {
    pub(crate) desktop: Option<Arc<dyn crate::desktop::DesktopApi>>,
    pub config: Arc<ServerConfig>,
    pub panes: PaneManager,
    pub(crate) shell_profiles: Arc<Vec<crate::shell::Profile>>,
    pub(crate) session_usage: Arc<crate::SessionUsageEnv>,
    pub server_id: Arc<String>,
    pub catalog: Arc<RwLock<Value>>,
    pub(crate) write_limits: Arc<Mutex<crate::security::McpWriteLimits>>,
    pub(crate) repository_locks: Arc<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>>,
    pub(crate) resources: Arc<Mutex<crate::processes::ResourceStore>>,
    pub(crate) manifest_versions: Arc<Mutex<HashMap<String, Value>>>,
    pub(crate) magpie: Arc<crate::magpie_manager::MagpieManager>,
    pub(crate) automation: crate::automation::AutomationService,
    pub(crate) autonomy: Arc<crate::autonomy::Orchestrator>,
    pub(crate) pane_store: Arc<Mutex<crate::pane_store::PaneStore>>,
    pub(crate) settings_lock: Arc<tokio::sync::Mutex<()>>,
    pub(crate) logs: Arc<Mutex<std::collections::VecDeque<Value>>>,
    pub(crate) client_errors: Arc<Mutex<VecDeque<Value>>>,
    pub(crate) scan_health: Arc<Mutex<Value>>,
    pub(crate) shutdown_signal: Arc<tokio::sync::Notify>,
}
impl AppState {
    pub fn new(mut config: ServerConfig) -> Result<Self, String> {
        config.validate()?;
        config.cwd = config
            .cwd
            .canonicalize()
            .map_err(|error| error.to_string())?;
        let session_usage = config
            .session_usage_env
            .clone()
            .unwrap_or_else(crate::SessionUsageEnv::from_process);
        let mut catalog: Value = serde_json::from_str(include_str!("../data/catalog.json"))
            .map_err(|error| error.to_string())?;
        let env: HashMap<String, String> = std::env::vars().collect();
        for adapter in catalog["adapters"].as_array_mut().unwrap() {
            let executable = resolve_adapter_executable(adapter, &env);
            adapter["installed"] = executable.is_some().into();
            adapter["path"] = executable.map_or(Value::Null, |path| display_path(&path).into());
            adapter["manifestVersion"] = Value::Null;
        }
        let manifest_versions = crate::manifests::initial_manifest_versions(&config.home, &catalog);
        let magpie = Arc::new(crate::magpie_manager::MagpieManager::new(&config.home));
        let automation = crate::automation::AutomationService::open(&config.home)
            .map_err(|error| error.to_string())?;
        Ok(Self {
            desktop: None,
            panes: PaneManager::new(config.max_panes),
            shell_profiles: Arc::new(crate::shell::profiles()),
            session_usage: Arc::new(session_usage),
            autonomy: Arc::new(
                crate::autonomy::Orchestrator::new(&config.home).map_err(|e| e.to_string())?,
            ),
            config: Arc::new(config),
            server_id: Arc::new(uuid::Uuid::new_v4().to_string()),
            catalog: Arc::new(RwLock::new(catalog)),
            write_limits: Arc::new(Mutex::new(crate::security::McpWriteLimits::new(&env))),
            repository_locks: Arc::new(Mutex::new(HashMap::new())),
            resources: Arc::new(Mutex::new(crate::processes::ResourceStore::default())),
            manifest_versions: Arc::new(Mutex::new(manifest_versions)),
            magpie,
            automation,

            pane_store: Arc::default(),
            settings_lock: Arc::default(),
            logs: Arc::default(),
            client_errors: Arc::default(),
            scan_health: Arc::default(),
            shutdown_signal: Arc::new(tokio::sync::Notify::new()),
        })
    }
    pub(crate) fn log(&self, level: &'static str, message: &str) {
        let message = crate::audit::sanitize_audit_text(message, 2000);
        let mut logs = self.logs.lock().unwrap();
        if logs.len() == 500 {
            logs.pop_front();
        }
        logs.push_back(
            json!({"at":chrono::Utc::now().to_rfc3339(),"level":level,"message":message}),
        );
    }
    pub(crate) fn record_client_error(&self, value: &Value) {
        if !value.is_object() {
            return;
        }
        let kind = value
            .get("kind")
            .and_then(Value::as_str)
            .filter(|kind| !kind.is_empty())
            .unwrap_or("error");
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        let source = value.get("source").and_then(Value::as_str).unwrap_or("");
        let at = value
            .get("at")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis().max(0) as u64);
        let message = crate::audit::sanitize_audit_text(message, 500);
        let message = if message.is_empty() {
            "未知错误"
        } else {
            &message
        };
        let entry = json!({
            "at": at,
            "kind": crate::audit::sanitize_audit_text(kind, 40),
            "message": message,
            "source": crate::audit::sanitize_audit_text(source, 200),
        });
        let mut errors = self.client_errors.lock().unwrap();
        if errors.len() == 20 {
            errors.pop_front();
        }
        errors.push_back(entry);
    }
    pub(crate) fn client_errors(&self) -> Vec<Value> {
        self.client_errors.lock().unwrap().iter().cloned().collect()
    }
    pub(crate) fn catalog(&self) -> std::sync::RwLockReadGuard<'_, Value> {
        self.catalog
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
    }
    pub(crate) fn refresh_adapters(&self) {
        let env: HashMap<String, String> = std::env::vars().collect();
        let mut catalog = self
            .catalog
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(adapters) = catalog.get_mut("adapters").and_then(Value::as_array_mut) {
            for adapter in adapters {
                let executable = resolve_adapter_executable(adapter, &env);
                adapter["installed"] = executable.is_some().into();
                adapter["path"] = executable.map_or(Value::Null, |path| display_path(&path).into());
            }
        }
    }
    pub(crate) fn adapters_value(&self) -> Vec<Value> {
        let versions = self.manifest_versions.lock().unwrap();
        let catalog = self.catalog();
        let mut adapters = catalog["adapters"].as_array().cloned().unwrap_or_default();
        for adapter in &mut adapters {
            if let Some(id) = adapter.get("id").and_then(Value::as_str)
                && let Some(version) = versions.get(id)
            {
                adapter["manifestVersion"] = version.clone();
            }
        }
        adapters
    }
    pub(crate) fn process_scan_enabled(&self) -> bool {
        self.config.process_scan
    }
    pub fn snapshot(&self) -> Value {
        let adapters = self.adapters_value();
        let catalog = self.catalog();
        json!({"serverId":*self.server_id,"version":env!("CARGO_PKG_VERSION"),
            "protocolVersion":agentsplit_protocol::PROTOCOL_VERSION,"wsProtocolVersion":agentsplit_protocol::WS_PROTOCOL_VERSION,
            "platform":if cfg!(windows) {"win32"} else if cfg!(target_os="macos") {"darwin"} else {"linux"},
            "defaultCwd":display_path(&self.config.cwd),"home":dirs::home_dir().map(|path|display_path(&path)),
            "configDir":display_path(&self.config.home),"shell":{"label":self.shell_profiles[0].label,"kind":self.shell_profiles[0].kind,"executable":self.shell_profiles[0].program},
            "shellProfiles":self.shell_profiles.iter().map(crate::shell::Profile::public).collect::<Vec<_>>(),"maxPanes":self.config.max_panes,"processScan":self.process_scan_enabled(),"idleSettleMs":600,
            "adapters":adapters,"shellAdapter":catalog["shellAdapter"],
            "panes":self.panes.list(),"issues":[],"stateVersion":self.panes.version(),"attentionVersion":self.panes.version(),
            "runtime":"rust"})
    }
    pub async fn read_store(&self, file: &str, defaults: Value) -> ApiResult<Value> {
        let mut spec = StoreSpec::new(self.config.home.join(file), defaults);
        spec.quarantine = false;
        Ok(tokio::task::spawn_blocking(move || JsonStore::new(spec)?.read()).await??)
    }
    pub async fn update_store(
        &self,
        file: &str,
        defaults: Value,
        change: impl FnOnce(Value) -> agentsplit_persistence::Result<Value> + Send + 'static,
    ) -> ApiResult<Value> {
        let mut spec = StoreSpec::new(self.config.home.join(file), defaults);
        spec.quarantine = false;
        Ok(tokio::task::spawn_blocking(move || JsonStore::new(spec)?.update(change)).await??)
    }
}
pub(crate) fn display_path(path: &Path) -> String {
    path.to_string_lossy()
        .strip_prefix(r"\\?\")
        .unwrap_or(&path.to_string_lossy())
        .to_string()
}
pub(crate) fn find_executable(command: &str) -> Option<PathBuf> {
    let path = Path::new(command);
    if path.is_absolute() {
        return path.is_file().then(|| path.to_path_buf());
    }
    let extensions = if cfg!(windows) {
        vec![".exe", ".cmd", ".bat", ""]
    } else {
        vec![""]
    };
    for directory in std::env::split_paths(&std::env::var_os("PATH")?) {
        for extension in &extensions {
            let candidate = directory.join(format!("{command}{extension}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn env_lookup<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    if name.is_empty() {
        return None;
    }
    env.get(name)
        .or_else(|| env.get(&name.to_lowercase()))
        .or_else(|| env.get(&name.to_uppercase()))
        .or_else(|| {
            env.iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value)
        })
        .map(String::as_str)
}

fn expand_env_percent(text: &str, env: &HashMap<String, String>) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        output.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let name = &after[..end];
            if let Some(found) = env_lookup(env, name) {
                output.push_str(found);
            } else {
                output.push('%');
                output.push_str(name);
                output.push('%');
            }
            rest = &after[end + 1..];
        } else {
            output.push('%');
            output.push_str(after);
            rest = "";
        }
    }
    output.push_str(rest);
    output
}

fn home_from_env(env: &HashMap<String, String>) -> PathBuf {
    env_lookup(env, "USERPROFILE")
        .or_else(|| env_lookup(env, "HOME"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn trim_quotes(value: &str) -> &str {
    value.trim().trim_matches(|ch| ch == '"' || ch == '\'')
}

fn expand_candidate_path(value: &str, env: &HashMap<String, String>) -> String {
    let text = trim_quotes(value);
    if text.is_empty() {
        return String::new();
    }
    let expanded = expand_env_percent(text, env);
    let path = if expanded == "~" {
        home_from_env(env)
    } else if let Some(rest) = expanded
        .strip_prefix("~/")
        .or_else(|| expanded.strip_prefix("~\\"))
    {
        home_from_env(env).join(rest)
    } else {
        PathBuf::from(&expanded)
    };
    let absolute = if path.is_absolute() {
        path
    } else {
        std::path::absolute(&path).unwrap_or(path)
    };
    display_path(&absolute)
}

fn is_file_path(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|metadata| metadata.is_file())
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

pub(crate) fn find_executable_in_env(
    command: &str,
    env: &HashMap<String, String>,
) -> Option<PathBuf> {
    let raw = trim_quotes(command);
    if raw.is_empty() {
        return None;
    }
    if raw.contains('/') || raw.contains('\\') || Path::new(raw).is_absolute() {
        let candidate = PathBuf::from(raw);
        let resolved = if candidate.is_absolute() {
            candidate
        } else {
            std::path::absolute(&candidate).unwrap_or(candidate)
        };
        return is_executable_file(&resolved).then_some(resolved);
    }
    let path_value = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("path"))
        .map(|(_, value)| value.as_str())
        .unwrap_or("");
    let separator = if cfg!(windows) { ';' } else { ':' };
    if cfg!(windows) {
        let pathext = env
            .get("PATHEXT")
            .filter(|value| !value.is_empty())
            .map(String::as_str)
            .unwrap_or(".COM;.EXE;.BAT;.CMD");
        let mut extensions: Vec<String> = pathext
            .split(';')
            .map(|extension| extension.trim().to_lowercase())
            .filter(|extension| !extension.is_empty() && extension != ".ps1")
            .collect();
        for extra in [".exe", ".cmd", ".bat", ".com"] {
            if !extensions.iter().any(|extension| extension == extra) {
                extensions.push(extra.to_string());
            }
        }
        let has_extension = Path::new(raw).extension().is_some();
        for directory in path_value
            .split(separator)
            .filter(|value| !value.is_empty())
        {
            let clean = trim_quotes(directory);
            if clean.is_empty() {
                continue;
            }
            let base = Path::new(clean);
            if has_extension {
                let direct = base.join(raw);
                if is_executable_file(&direct) {
                    return Some(direct);
                }
            }
            for extension in &extensions {
                let candidate = base.join(format!("{raw}{extension}"));
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
            if !has_extension {
                let bare = base.join(raw);
                if is_executable_file(&bare) {
                    return Some(bare);
                }
            }
        }
        None
    } else {
        for directory in path_value
            .split(separator)
            .filter(|value| !value.is_empty())
        {
            let clean = trim_quotes(directory);
            if clean.is_empty() {
                continue;
            }
            let candidate = Path::new(clean).join(raw);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
        None
    }
}

fn adapter_executable_command(adapter: &Value) -> String {
    if let Some(command) = adapter
        .get("command")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return command.to_string();
    }
    let launch = adapter
        .get("launch")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    launch
        .split_whitespace()
        .next()
        .map(|token| trim_quotes(token).to_string())
        .unwrap_or_default()
}

pub(crate) fn resolve_adapter_executable(
    adapter: &Value,
    env: &HashMap<String, String>,
) -> Option<PathBuf> {
    if let Some(command_env) = adapter
        .get("commandEnv")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        && let Some(override_value) = env_lookup(env, command_env)
    {
        let raw = trim_quotes(override_value);
        if !raw.is_empty() {
            let simple = !raw.contains('/')
                && !raw.contains('\\')
                && !raw.starts_with('~')
                && !raw.contains('%');
            if simple && let Some(found) = find_executable_in_env(raw, env) {
                return Some(found);
            }
            let expanded = expand_candidate_path(raw, env);
            if !expanded.is_empty()
                && let Some(found) = find_executable_in_env(&expanded, env)
            {
                return Some(found);
            }
        }
    }
    let executable = adapter_executable_command(adapter);
    if !executable.is_empty()
        && let Some(found) = find_executable_in_env(&executable, env)
    {
        return Some(found);
    }
    for candidate in adapter
        .get("searchPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let expanded = expand_candidate_path(candidate, env);
        if !expanded.is_empty() && is_file_path(Path::new(&expanded)) {
            return Some(PathBuf::from(expanded));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_file(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(path).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(path, permissions).unwrap();
        }
    }

    #[test]
    fn adapter_resolution_honors_path_command_env_and_search_paths() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("bin");
        let fake = bin.join("myagent");
        write_file(&fake);
        let env: HashMap<String, String> = [
            ("PATH".to_string(), bin.to_string_lossy().to_string()),
            (
                "USERPROFILE".to_string(),
                temp.path().to_string_lossy().to_string(),
            ),
            (
                "HOME".to_string(),
                temp.path().to_string_lossy().to_string(),
            ),
        ]
        .into_iter()
        .collect();
        let adapter = json!({"id": "myagent", "command": "myagent", "launch": "{executable} chat"});
        let resolved = resolve_adapter_executable(&adapter, &env).unwrap();
        assert_eq!(display_path(&resolved), display_path(&fake));

        let override_path = temp.path().join("custom").join("override-agent");
        write_file(&override_path);
        let mut override_env = env.clone();
        override_env.insert(
            "MY_AGENT_BIN".into(),
            override_path.to_string_lossy().to_string(),
        );
        let override_adapter = json!({
            "id": "myagent",
            "command": "missing-command",
            "commandEnv": "MY_AGENT_BIN",
        });
        let resolved = resolve_adapter_executable(&override_adapter, &override_env).unwrap();
        assert_eq!(display_path(&resolved), display_path(&override_path));

        let search_path = temp.path().join("home-agent").join("agent.cmd");
        write_file(&search_path);
        let search_adapter = json!({
            "id": "search",
            "command": "definitely-missing-command",
            "searchPaths": ["~/home-agent/agent.cmd"],
        });
        let resolved = resolve_adapter_executable(&search_adapter, &env).unwrap();
        assert_eq!(resolved, search_path);

        let missing = json!({"id": "missing", "command": "definitely-missing-command"});
        assert!(resolve_adapter_executable(&missing, &env).is_none());
    }

    #[test]
    fn env_lookup_and_percent_expansion_match_case_variants() {
        let env: HashMap<String, String> = [
            ("Path".to_string(), "/bin".to_string()),
            ("MY_DIR".to_string(), "/opt/tools".to_string()),
        ]
        .into_iter()
        .collect();
        assert_eq!(env_lookup(&env, "PATH"), Some("/bin"));
        assert_eq!(env_lookup(&env, "my_dir"), Some("/opt/tools"));
        assert_eq!(
            expand_env_percent("%MY_DIR%/agent%UNKNOWN%/x", &env),
            "/opt/tools/agent%UNKNOWN%/x"
        );
    }
}
