//! Shared desktop/server pane lifecycle. The legacy host uses the same v2 file and lease.
use crate::{
    ApiResult, AppState, agent_probe::RESUMABLE_AGENTS, mcp_injection::write_atomic,
    routes::panes::launch_options, session_usage::valid_session_id, state::display_path,
};
use agentsplit_terminal::SpawnOptions;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};

const FILE_LIMIT: u64 = 2 * 1024 * 1024;
const RENEW: Duration = Duration::from_secs(30);
const EXPIRED: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(crate) struct PaneStore {
    initialized: bool,
    closed: bool,
    pub(crate) shell_integration: bool,
    history: bool,
    auto_restart: bool,
    lease: Option<Lease>,
    last_saved: Option<String>,
    injections: HashMap<String, (u64, crate::mcp_injection::Injection)>,
}

fn read_json(path: &Path, limit: u64) -> Option<Value> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > limit {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

struct Lease {
    path: PathBuf,
    token: String,
    file: File,
    renewed: Instant,
}

impl Lease {
    fn acquire(home: &Path) -> io::Result<Self> {
        fs::create_dir_all(home)?;
        let path = home.join("panes.json.lock");
        let token = uuid::Uuid::new_v4().to_string();
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = match opts.open(&path) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                let meta = path.symlink_metadata()?;
                if !meta.is_file() {
                    return Err(err);
                }
                let old = read_json(&path, 4096);
                let stale = meta.modified()?.elapsed().is_ok_and(|age| age > EXPIRED);
                let dead = old
                    .as_ref()
                    .and_then(|v| v["pid"].as_u64())
                    .and_then(|pid| u32::try_from(pid).ok())
                    .is_some_and(|pid| pid != 0 && !crate::agent_resources::process_alive(pid));
                if !stale && !dead {
                    return Err(err);
                }
                // Another host may have replaced or refreshed the lease during the PID check.
                let moved = home.join(format!("panes.json.lock.{token}"));
                fs::rename(&path, &moved)?;
                let unchanged = moved
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.modified().ok() == meta.modified().ok())
                    && read_json(&moved, 4096) == old;
                if !unchanged {
                    let _ = fs::hard_link(&moved, &path);
                }
                let _ = fs::remove_file(&moved);
                if !unchanged {
                    return Err(err);
                }
                opts.open(&path)?
            }
            Err(err) => return Err(err),
        };
        let payload = json!({"pid":std::process::id(),"token":token,"updatedAt":chrono::Utc::now().timestamp_millis()});
        if let Err(err) = file.write_all(payload.to_string().as_bytes()) {
            let _ = fs::remove_file(path);
            return Err(err);
        }
        Ok(Self {
            path,
            token,
            file,
            renewed: Instant::now(),
        })
    }
    fn owns(&self) -> bool {
        read_json(&self.path, 4096).is_some_and(|v| v["token"] == self.token)
    }
    fn refresh(&mut self) -> bool {
        if !self.owns() {
            return false;
        }
        if self.renewed.elapsed() >= RENEW {
            if self.file.set_modified(SystemTime::now()).is_err() || !self.owns() {
                return false;
            }
            self.renewed = Instant::now();
        }
        true
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        if self.owns() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn pane_id(id: &str) -> bool {
    id.strip_prefix('p').is_some_and(|s| {
        !s.starts_with('0') && s.bytes().all(|c| c.is_ascii_digit()) && s.parse::<u32>().is_ok()
    })
}

fn saved_session(pane: &Value) -> Value {
    for key in ["agentSession", "resumeSession", "exitedSession"] {
        let session = &pane[key];
        if key == "resumeSession" && pane["agentSession"]["source"] == "claude:fork-pending" {
            continue;
        }
        let Some(agent) = session["agent"]
            .as_str()
            .filter(|id| RESUMABLE_AGENTS.contains(id))
        else {
            continue;
        };
        let id = session["id"].as_str().filter(|s| valid_session_id(s));
        let path = session["path"]
            .as_str()
            .filter(|p| Path::new(p).is_absolute());
        if (id.is_none() && path.is_none())
            || (pane["requestedAdapterId"] == "codex" && (agent != "codex" || id.is_none()))
        {
            continue;
        }
        if pane["requestedAdapterId"] != "shell" && pane["requestedAdapterId"] != agent {
            continue;
        }
        return json!({"agent":agent,"id":id,"path":path,"source":session["source"]});
    }
    Value::Null
}

pub(crate) fn persisted(pane: &Value) -> Value {
    let shell = pane["requestedAdapterId"] == "shell";
    json!({"id":pane["id"],"title":pane["title"],"cwd":pane["cwd"],"projectPath":pane["projectPath"],
        "requestedAdapterId":pane["requestedAdapterId"],"shellProfileId":shell.then_some(&pane["shellProfileId"]),
        "resumeSession":saved_session(pane),"initialCommand":(shell && pane["remote"].is_null()).then_some(&pane["scriptCommand"]),"remote":pane["remote"]})
}

pub(crate) fn launch_body(entry: &Value) -> Value {
    let requested = entry["requestedAdapterId"].as_str().unwrap_or("shell");
    let resume = &entry["resumeSession"];
    let target =
        if requested == "shell" && entry["remote"].is_null() && entry["initialCommand"].is_null() {
            resume["agent"]
                .as_str()
                .filter(|id| RESUMABLE_AGENTS.contains(id))
                .unwrap_or(requested)
        } else {
            requested
        };
    let mut body = json!({"adapterId":target, "cwd":entry["cwd"], "title":entry["title"], "projectPath":entry["projectPath"],
        "shellProfileId":entry["shellProfileId"], "remote":entry["remote"], "initialCommand":(target=="shell").then_some(&entry["initialCommand"])});
    if resume["agent"] == target && RESUMABLE_AGENTS.contains(&target) {
        body["resumeSession"] = resume.clone();
    }
    body
}

fn history_dir(home: &Path) -> Option<PathBuf> {
    let dir = home.join("pane-history");
    match dir.symlink_metadata() {
        Ok(meta) if meta.is_dir() => Some(dir),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Some(dir),
        _ => None,
    }
}
fn clear_history(home: &Path) {
    let Some(dir) = history_dir(home) else {
        return;
    };
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "json")
                && path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(pane_id)
            {
                let _ = fs::remove_file(path);
            }
        }
        let _ = fs::remove_dir(dir);
    }
}
fn read_history(file: &Path, id: &str, options: &SpawnOptions) -> Option<String> {
    let mut history = read_json(file, FILE_LIMIT)?;
    if history["version"] != 1
        || history["paneId"] != id
        || !crate::task_execution::same_path(history["cwd"].as_str()?, &display_path(&options.cwd))
    {
        return None;
    }
    if options.adapter_id == "codex" || history.get("codexSessionId").is_some() {
        let thread = history["codexSessionId"]
            .as_str()
            .filter(|id| valid_session_id(id))?;
        if options.adapter_id != "codex" || options.resume_session["id"] != thread {
            return None;
        }
    }
    match history["data"].take() {
        Value::String(data) if !data.is_empty() && data.len() <= 2 * 1024 * 1024 - 1024 => {
            Some(data)
        }
        _ => None,
    }
}
fn read_state(file: &Path) -> Option<Value> {
    read_json(file, FILE_LIMIT).filter(|v| v["version"] == 2 && v["panes"].is_array())
}
impl PaneStore {
    fn owns(&mut self) -> bool {
        if self.lease.as_mut().is_some_and(Lease::refresh) {
            return true;
        }
        self.lease = None;
        false
    }
    fn save(&mut self, state: &AppState, panes: &[Value]) -> io::Result<()> {
        let entries: Vec<_> = panes.iter().map(persisted).collect();
        let payload = json!({"version":2,"panes":entries}).to_string();
        if self.last_saved.as_ref() == Some(&payload) {
            return Ok(());
        }
        let home = &state.config.home;
        let file = home.join("panes.json");
        if let Some(previous) = read_state(&file) {
            write_atomic(&home.join("panes.json.bak"), &previous.to_string(), 0o600)?;
        }
        write_atomic(&file, &payload, 0o600)?;
        self.last_saved = Some(payload);
        Ok(())
    }
}

impl AppState {
    pub(crate) fn start_pane(
        &self,
        mut options: SpawnOptions,
        start: impl FnOnce(SpawnOptions) -> Result<Value, agentsplit_terminal::TerminalError>,
    ) -> ApiResult<Value> {
        if options.adapter_id == "embit" {
            crate::routes::panes::finalize_embit(self, &mut options)?;
        }
        let mut store = self.pane_store.lock().unwrap();
        if store.closed {
            return Err(crate::ApiError::new(409, "SERVER_CLOSING", "服务正在退出"));
        }
        let injection = crate::mcp_injection::Injection::start(self, &mut options);
        let pane = start(options)?;
        let id = pane["id"].as_str().unwrap();
        if let Some(injection) = injection {
            store.injections.insert(
                id.to_owned(),
                (pane["processGeneration"].as_u64().unwrap(), injection),
            );
        } else {
            store.injections.remove(id);
        }
        Ok(pane)
    }
    pub(crate) fn remove_pane(&self, id: &str) -> ApiResult<()> {
        let mut store = self.pane_store.lock().unwrap();
        self.panes.remove(id)?;
        store.injections.remove(id);
        if pane_id(id)
            && store.owns()
            && let Some(dir) = history_dir(&self.config.home)
        {
            let _ = fs::remove_file(dir.join(format!("{id}.json")));
        }
        Ok(())
    }
    pub(crate) fn apply_pane_settings(&self, settings: &Value) {
        let mut store = self.pane_store.lock().unwrap();
        store.shell_integration = settings["shellAutoIntegration"] == true;
        store.auto_restart = settings["autoRestartPanes"] == true;
        store.history = settings["restorePaneHistory"] == true;
        self.panes
            .set_scrollback(settings["terminalScrollback"].as_u64().unwrap_or(8000) as usize);
        if !store.history && store.owns() {
            clear_history(&self.config.home);
        }
    }
    pub fn initialize_panes(&self) {
        let home = &self.config.home;
        {
            let mut store = self.pane_store.lock().unwrap();
            if store.initialized || store.closed {
                return;
            }
            store.initialized = true;
            if self.config.restore_panes {
                match Lease::acquire(home) {
                    Ok(lease) => store.lease = Some(lease),
                    Err(err) => self.log("warn", &format!("窗格持久化已停用：{err}")),
                }
            }
        }
        let settings = read_json(&home.join("settings.json"), FILE_LIMIT).unwrap_or_default();
        self.apply_pane_settings(&crate::settings::normalize_settings(&settings));
        if !self.config.restore_panes {
            return;
        }
        let owner = self.pane_store.lock().unwrap().owns();
        if owner
            && let Some(data) = read_state(&home.join("panes.json"))
                .or_else(|| read_state(&home.join("panes.json.bak")))
        {
            for entry in data["panes"]
                .as_array()
                .unwrap()
                .iter()
                .take(self.panes.max_panes())
            {
                let Some(id) = entry["id"].as_str().filter(|id| pane_id(id)) else {
                    continue;
                };
                if self.panes.get(id).is_ok() {
                    continue;
                }
                if !self.pane_store.lock().unwrap().owns() {
                    break;
                }
                if let Err(err) = self.restore_pane(id, entry) {
                    self.log("warn", &format!("无法恢复窗格 {id}：{err}"));
                }
            }
        }
        if self.panes.list().is_empty()
            && let Err(err) = launch_options(self, &json!({}))
                .and_then(|opts| self.start_pane(opts, |opts| self.panes.spawn(opts)))
        {
            self.log("warn", &format!("无法启动初始窗格：{err}"));
        }
    }
    fn restore_pane(&self, id: &str, entry: &Value) -> ApiResult<()> {
        let mut body = launch_body(entry);
        if let Some(profile) = body["shellProfileId"].as_str()
            && !self.shell_profiles.iter().any(|p| p.id == profile)
        {
            body["shellProfileId"] = json!("default");
        }
        let options = launch_options(self, &body)?;
        let file = history_dir(&self.config.home).map(|dir| dir.join(format!("{id}.json")));
        let history = if self.pane_store.lock().unwrap().history {
            file.as_ref().and_then(|f| read_history(f, id, &options))
        } else {
            None
        };
        self.start_pane(options, |options| self.panes.restore(options, id, history))?;
        if let Some(file) = file
            && self.pane_store.lock().unwrap().owns()
        {
            let _ = fs::remove_file(file);
        }
        Ok(())
    }
    pub fn shutdown_panes(&self, clear: bool) {
        let mut store = self.pane_store.lock().unwrap();
        if store.closed {
            return;
        }
        store.closed = true;
        let home = &self.config.home;
        if store.owns() {
            clear_history(home);
            if clear {
                for name in ["panes.json", "panes.json.bak"] {
                    let _ = fs::remove_file(home.join(name));
                }
            } else {
                let panes = self.panes.list();
                if let Err(err) = store.save(self, &panes) {
                    self.log("warn", &format!("无法保存窗格：{err}"));
                } else if store.history
                    && let Some(dir) = history_dir(home)
                {
                    for pane in &panes {
                        let Some(id) = pane["id"].as_str().filter(|id| pane_id(id)) else {
                            continue;
                        };
                        let Ok(mut history) = self.panes.history(id) else {
                            continue;
                        };
                        if pane["requestedAdapterId"] == "codex" {
                            let session = saved_session(pane);
                            if session["id"].is_null() {
                                continue;
                            }
                            history["codexSessionId"] = session["id"].clone();
                        }
                        if let Err(err) = write_atomic(
                            &dir.join(format!("{id}.json")),
                            &history.to_string(),
                            0o600,
                        ) {
                            self.log("warn", &format!("无法保存窗格历史 {id}：{err}"));
                        }
                    }
                }
            }
        }
        self.panes.close_all();
        store.injections.clear();
        store.lease = None;
    }

    pub(crate) async fn watch_panes(&self) {
        let mut versions = self.panes.watch_version();
        let mut restarts: HashMap<String, RestartBudget> = HashMap::new();
        let mut tick = tokio::time::interval(Duration::from_millis(400));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut first = true;
        loop {
            tick.tick().await;
            let dirty = first || versions.has_changed().unwrap_or(false);
            first = false;
            if dirty {
                versions.borrow_and_update();
            }
            let (save, auto, cleanup) = {
                let store = self.pane_store.lock().unwrap();
                if store.closed {
                    return;
                }
                (
                    store
                        .lease
                        .as_ref()
                        .is_some_and(|l| dirty || l.renewed.elapsed() >= RENEW),
                    store.auto_restart,
                    dirty && !store.injections.is_empty(),
                )
            };
            if !auto {
                restarts.clear();
            }
            if !save
                && !cleanup
                && (!auto || (!dirty && !restarts.values().any(|r| r.due.is_some())))
            {
                continue;
            }
            if auto {
                let panes = self.panes.list();
                restarts
                    .retain(|id, _| panes.iter().any(|p| p["id"].as_str() == Some(id.as_str())));
                for pane in &panes {
                    let Some(id) = pane["id"].as_str() else {
                        continue;
                    };
                    let retry = restarts.entry(id.to_owned()).or_default();
                    if retry.ready(pane, Instant::now()) {
                        match crate::routes::panes::restart(self, pane).await {
                            Ok(next) => {
                                retry.generation =
                                    next["processGeneration"].as_u64().unwrap_or_default()
                            }
                            Err(err) => self.log("warn", &format!("自动重启 {id} 失败：{err}")),
                        }
                    }
                }
            }
            if save || cleanup {
                let state = self.clone();
                let result = tokio::task::spawn_blocking(move || {
                    let mut store = state.pane_store.lock().unwrap();
                    if cleanup {
                        store.injections.retain(|id, (generation, _)| {
                            state.panes.get(id).is_ok_and(|p| {
                                p["running"] == true && p["processGeneration"] == *generation
                            })
                        });
                    }
                    if save && !store.closed && store.owns() && dirty {
                        store.save(&state, &state.panes.list())?;
                    }
                    io::Result::Ok(())
                })
                .await;
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => self.log("warn", &format!("无法写入窗格：{err}")),
                    Err(err) => self.log("error", &err.to_string()),
                }
            }
        }
    }
}

#[derive(Default)]
struct RestartBudget {
    generation: u64,
    healthy_generation: u64,
    attempts: usize,
    due: Option<Instant>,
}
impl RestartBudget {
    fn ready(&mut self, pane: &Value, now: Instant) -> bool {
        let created = pane["createdAt"].as_u64().unwrap_or(0);
        let generation = pane["processGeneration"].as_u64().unwrap_or_default();
        if self.generation != generation {
            *self = Self {
                generation,
                ..Default::default()
            };
        }
        if pane["running"] != false || pane["exitCode"].as_i64().unwrap_or_default() == 0 {
            self.due = None;
            return false;
        }
        if self.healthy_generation != generation
            && created != 0
            && pane["stateChangedAt"]
                .as_u64()
                .unwrap_or(0)
                .saturating_sub(created)
                > 30_000
        {
            self.attempts = 0;
            self.healthy_generation = generation;
        }
        let Some(&secs) = [1, 3, 7].get(self.attempts) else {
            return false;
        };
        let due = self.due.get_or_insert(now + Duration::from_secs(secs));
        if now < *due {
            return false;
        }
        self.due = None;
        self.attempts += 1;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    fn state(home: &Path) -> AppState {
        let cfg = ServerConfig {
            home: home.to_path_buf(),
            cwd: home.to_path_buf(),
            ..ServerConfig::default()
        };
        AppState::new(cfg).unwrap()
    }
    #[test]
    fn restore_uses_backup_consumes_history_and_reserves_the_id() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let cwd = display_path(home);
        let entry = json!({"id":"p9","title":"Recovered","cwd":cwd,"requestedAdapterId":"shell"});
        fs::write(home.join("settings.json"), r#"{"restorePaneHistory":true}"#).unwrap();
        fs::write(home.join("panes.json"), "{broken").unwrap();
        fs::write(
            home.join("panes.json.bak"),
            json!({"version":2,"panes":[{"id":"../outside"},entry.clone(),entry]}).to_string(),
        )
        .unwrap();
        let file = home.join("pane-history/p9.json");
        write_atomic(
            &file,
            &json!({"version":1,"paneId":"p9","cwd":cwd,"data":"persisted-line\r\n"}).to_string(),
            0o600,
        )
        .unwrap();
        let app = state(home);
        app.initialize_panes();
        assert_eq!(app.panes.list().len(), 1);
        assert_eq!(app.panes.get("p9").unwrap()["title"], "Recovered");
        assert!(
            app.panes
                .replay("p9", None)
                .unwrap()
                .data
                .contains("persisted-line")
        );
        assert!(
            app.panes.screen("p9", 20).unwrap()["text"]
                .as_str()
                .unwrap()
                .contains("persisted-line")
        );
        assert!(
            !app.panes
                .recording("p9")
                .unwrap()
                .to_string()
                .contains("persisted-line")
        );
        assert!(!file.exists());
        let next = app
            .panes
            .spawn(SpawnOptions::shell(home.to_owned()))
            .unwrap();
        assert_eq!(next["id"], "p10");
        app.shutdown_panes(false);
        assert!(file.is_file());
        assert!(!home.join("panes.json.lock").exists());
        assert_eq!(
            read_state(&home.join("panes.json")).unwrap()["panes"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let app = state(home);
        app.initialize_panes();
        app.shutdown_panes(true);
        app.shutdown_panes(false);
        assert!(!file.exists());
        assert!(!home.join("panes.json").exists());
        assert!(!home.join("panes.json.bak").exists());
    }
    #[test]
    fn history_is_bound_to_thread_directory_and_pane() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("p8.json");
        let mut options = SpawnOptions::shell(dir.path().into());
        options.adapter_id = "codex".into();
        let history = json!({"version":1,"paneId":"p8","cwd":display_path(dir.path()),"codexSessionId":"old","data":"secret"});
        fs::write(&file, history.to_string()).unwrap();
        assert!(read_history(&file, "p8", &options).is_none());
        options.resume_session = json!({"id":"new"});
        assert!(read_history(&file, "p8", &options).is_none());
        options.resume_session = json!({"id":"old"});
        assert_eq!(
            read_history(&file, "p8", &options).as_deref(),
            Some("secret")
        );
        assert!(read_history(&file, "p1", &options).is_none());
        options.cwd.push("other");
        assert!(read_history(&file, "p8", &options).is_none());
    }
    #[test]
    fn foreign_lease_prevents_restore_write_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut first = Lease::acquire(home).unwrap();
        assert!(Lease::acquire(home).is_err());
        let replacement = json!({"pid":std::process::id(),"token":"different"}).to_string();
        write_atomic(&first.path, &replacement, 0o600).unwrap();
        assert!(!first.refresh());
        drop(first);
        assert_eq!(
            fs::read_to_string(home.join("panes.json.lock")).unwrap(),
            replacement
        );
        let app = state(home);
        fs::write(home.join("panes.json"), "reserved").unwrap();
        let file = home.join("pane-history/p1.json");
        write_atomic(&file, "reserved", 0o600).unwrap();
        app.initialize_panes();
        app.shutdown_panes(true);
        assert_eq!(
            fs::read_to_string(home.join("panes.json")).unwrap(),
            "reserved"
        );
        assert_eq!(fs::read_to_string(file).unwrap(), "reserved");
    }
    #[test]
    fn disabled_restore_never_opens_or_saves_a_shell() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = ServerConfig {
            home: tmp.path().into(),
            cwd: tmp.path().into(),
            restore_panes: false,
            ..ServerConfig::default()
        };
        let app = AppState::new(cfg).unwrap();
        app.initialize_panes();
        assert!(app.panes.list().is_empty());
        app.shutdown_panes(false);
        assert!(!tmp.path().join("panes.json").exists());
    }
    #[test]
    fn retry_budget_stops_and_manual_restart_resets_it() {
        let mut budget = RestartBudget::default();
        let mut now = Instant::now();
        let mut pane = json!({"running":false,"exitCode":1,"processGeneration":2});
        for delay in [1, 3, 7] {
            assert!(!budget.ready(&pane, now));
            now += Duration::from_secs(delay);
            assert!(budget.ready(&pane, now));
        }
        assert!(!budget.ready(&pane, now + Duration::from_secs(60)));
        pane["processGeneration"] = json!(3);
        assert!(!budget.ready(&pane, now));
        assert!(budget.ready(&pane, now + Duration::from_secs(1)));
        pane["exitCode"] = json!(0);
        assert!(!budget.ready(&pane, now + Duration::from_secs(60)));
    }
    #[test]
    fn agent_commands_never_become_persisted_shell_input() {
        let entry = persisted(
            &json!({"requestedAdapterId":"embit","scriptCommand":"secret-in-command","agentSession":{"agent":"embit","id":"session_1","apiKey":"secret-in-env"}}),
        );
        assert!(!entry.to_string().contains("secret"));
        let body = launch_body(&entry);
        assert_eq!(body["resumeSession"]["id"], "session_1");
        assert!(body["initialCommand"].is_null());
    }
}
