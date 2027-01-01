use crate::command_marks::{CommandMarkOp, CommandMarkScanner, CommandMarkTracker};
use crate::program_status::{PROGRAM_STATUS_QUERY_REPLY, ProgramStatusOp, ProgramStatusScanner};
use crate::queries::{Callbacks, QueryFilter};
use crate::recording::CastRecorder;
use crate::{Replay, ReplayBuffer, utf8::Utf8Decoder};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fmt, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, watch};

#[derive(Debug)]
pub struct TerminalError {
    pub code: &'static str,
    pub status: u16,
    pub message: String,
}
impl TerminalError {
    fn new(code: &'static str, status: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            status,
            message: message.into(),
        }
    }
    fn io(error: impl fmt::Display) -> Self {
        Self::new("PTY_ERROR", 500, error.to_string())
    }
}
impl fmt::Display for TerminalError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.message.fmt(formatter)
    }
}
impl std::error::Error for TerminalError {}
type Result<T> = std::result::Result<T, TerminalError>;

#[derive(Clone)]
pub struct SpawnOptions {
    pub cwd: PathBuf,
    pub project_path: Option<String>,
    pub title: String,
    pub adapter_id: String,
    pub program: String,
    pub args: Vec<String>,
    pub initial_command: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub env: BTreeMap<String, String>,
    /// A per-launch fallback, never copied into the retained restart options.
    pub runtime_env: Option<(String, String)>,
    pub magpie_model: Option<String>,
    pub mcp_warning: Option<String>,
    pub shell_profile: Value,
    pub resume_session: Value,
    pub agent_session: Value,
    pub remote: Value,
    pub embit_session_baseline: Vec<String>,
}

impl SpawnOptions {
    pub fn shell(cwd: PathBuf) -> Self {
        #[cfg(windows)]
        let (program, args) = ("powershell.exe".to_string(), vec!["-NoLogo".into()]);
        #[cfg(not(windows))]
        let (program, args) = (
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()),
            vec!["-l".into()],
        );
        Self {
            cwd,
            project_path: None,
            title: "Shell".into(),
            adapter_id: "shell".into(),
            program,
            args,
            initial_command: None,
            cols: 100,
            rows: 30,
            env: BTreeMap::new(),
            runtime_env: None,
            magpie_model: None,
            mcp_warning: None,
            shell_profile: json!({"id":"default","label":"Shell","kind":if cfg!(windows){"powershell"}else{"posix"}}),
            resume_session: Value::Null,
            agent_session: Value::Null,
            remote: Value::Null,
            embit_session_baseline: Vec::new(),
        }
    }
}

struct Control {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}
struct ScreenState {
    meta: Value,
    parser: vt100::Parser<Callbacks>,
    query_filter: QueryFilter,
    program_status: ProgramStatusScanner,
    program_status_children: Vec<Value>,
    command_scanner: CommandMarkScanner,
    command_marks: CommandMarkTracker,
    replay: ReplayBuffer,
    generation: u64,
    recorder: CastRecorder,
}

fn apply_command_ops(state: &mut ScreenState, ops: Vec<CommandMarkOp>) -> bool {
    let mut changed = false;
    for op in ops {
        match op {
            CommandMarkOp::Write(data) => state
                .command_marks
                .write(&mut state.parser, data.as_bytes()),
            CommandMarkOp::Mark(mark) => {
                state
                    .command_marks
                    .handle(&mark, state.parser.screen_mut(), now_millis());
                changed = true;
            }
        }
    }
    if !changed {
        return false;
    }
    let (running, failure) = state.command_marks.status();
    if state.meta["commandRunning"] == running && state.meta["commandFailure"] == failure {
        return false;
    }
    state.meta["commandRunning"] = running.into();
    state.meta["commandFailure"] = failure;
    true
}

struct Session {
    state: Mutex<ScreenState>,
    control: Mutex<Option<Control>>,
    events: broadcast::Sender<Value>,
    version: watch::Sender<u64>,
    closed: AtomicBool,
    input_owner: Mutex<Option<String>>,
    options: SpawnOptions,
}

impl Session {
    fn publish_meta(&self) {
        let state = self.state.lock().unwrap();
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let _ = self.events.send(json!({"type":"pane","pane":state.meta}));
        self.version.send_modify(|version| *version += 1);
    }
    fn output(&self, text: String) {
        if text.is_empty() || self.closed.load(Ordering::Acquire) {
            return;
        }
        let mut state = self.state.lock().unwrap();
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let status_events = state.program_status.push(&text);
        if status_events.queries > 0 {
            for _ in 0..status_events.queries {
                state
                    .parser
                    .callbacks_mut()
                    .replies
                    .push(PROGRAM_STATUS_QUERY_REPLY.as_bytes().to_vec());
            }
        }
        let mut publish = !status_events.ops.is_empty();
        if publish {
            let mut children = std::mem::take(&mut state.program_status_children);
            for op in status_events.ops {
                match op {
                    ProgramStatusOp::Report(report) => {
                        apply_program_status(&mut state.meta, &mut children, &report, now_millis());
                    }
                    ProgramStatusOp::Prompt => {
                        clear_transient_program_status(&mut state.meta, &mut children);
                    }
                }
            }
            state.program_status_children = children;
        }
        if state.command_scanner.is_pending() || text.contains("\x1b]") || text.ends_with('\x1b') {
            let command_ops = state.command_scanner.push(&text);
            publish |= apply_command_ops(&mut state, command_ops);
        } else {
            let ScreenState {
                command_marks,
                parser,
                ..
            } = &mut *state;
            command_marks.write(parser, text.as_bytes());
        }
        let replies = std::mem::take(&mut state.parser.callbacks_mut().replies);
        if let Some(title) = state.parser.callbacks_mut().title.take() {
            state.meta["terminalTitle"] = title.into();
        }
        if let Some(cwd) = state.parser.callbacks_mut().cwd.take() {
            publish |= apply_terminal_cwd(&mut state.meta, &cwd);
        }
        let display = state.query_filter.push(&text);
        if !display.is_empty() {
            let seq = state.replay.append(display.clone());
            sync_recorder_title(&mut state);
            state.recorder.record_output(&display);
            let _ = self
                .events
                .send(json!({"type":"output","paneId":state.meta["id"],"data":display,"seq":seq}));
        }
        drop(state);
        if publish {
            self.publish_meta();
        }
        if !replies.is_empty()
            && let Some(control) = self.control.lock().unwrap().as_mut()
        {
            for reply in replies {
                let _ = control.writer.write_all(&reply);
            }
            let _ = control.writer.flush();
        }
    }
    fn stop(&self) {
        {
            let _state = self.state.lock().unwrap();
            self.closed.store(true, Ordering::Release);
        }
        if let Some(mut control) = self.control.lock().unwrap().take() {
            let _ = control.killer.kill();
            drop(control);
        }
    }
    fn finish_output(&self) {
        let mut state = self.state.lock().unwrap();
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let pending_commands = state.command_scanner.flush();
        apply_command_ops(&mut state, pending_commands);
        let display = state.query_filter.finish();
        if !display.is_empty() {
            let seq = state.replay.append(display.clone());
            sync_recorder_title(&mut state);
            state.recorder.record_output(&display);
            let _ = self
                .events
                .send(json!({"type":"output","paneId":state.meta["id"],"data":display,"seq":seq}));
        }
    }
}

#[derive(Clone)]
struct Claim {
    at_ms: u64,
    ttl_ms: u64,
    token: String,
}
const DELEGATE_CLAIM_TTL_MS: u64 = 60_000;
const DELEGATE_CLAIM_MAX_TTL_MS: u64 = 300_000;
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
struct ManagerInner {
    panes: Mutex<BTreeMap<String, Arc<Session>>>,
    claims: Mutex<BTreeMap<String, Claim>>,
    next_id: AtomicU64,
    scrollback: AtomicUsize,
    max_panes: usize,
    events: broadcast::Sender<Value>,
    version: watch::Sender<u64>,
}
impl Drop for ManagerInner {
    fn drop(&mut self) {
        for pane in self.panes.lock().unwrap().values() {
            pane.stop();
        }
    }
}
#[derive(Clone)]
pub struct PaneManager {
    inner: Arc<ManagerInner>,
}

impl PaneManager {
    pub fn new(max_panes: usize) -> Self {
        let (events, _) = broadcast::channel(512);
        let (version, _) = watch::channel(0);
        Self {
            inner: Arc::new(ManagerInner {
                panes: Mutex::new(BTreeMap::new()),
                claims: Mutex::new(BTreeMap::new()),
                next_id: AtomicU64::new(1),
                scrollback: AtomicUsize::new(8000),
                max_panes: max_panes.clamp(1, 24),
                events,
                version,
            }),
        }
    }
    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.inner.events.subscribe()
    }
    pub fn publish_event(&self, event: Value) {
        let _ = self.inner.events.send(event);
    }
    pub fn watch_version(&self) -> watch::Receiver<u64> {
        self.inner.version.subscribe()
    }
    pub fn version(&self) -> u64 {
        *self.inner.version.borrow()
    }
    pub fn max_panes(&self) -> usize {
        self.inner.max_panes
    }
    fn prune_claims(&self) -> Vec<String> {
        let now = now_ms();
        let mut expired = Vec::new();
        {
            let mut claims = self.inner.claims.lock().unwrap();
            claims.retain(|id, claim| {
                let alive = now.saturating_sub(claim.at_ms) < claim.ttl_ms;
                if !alive {
                    expired.push(id.clone());
                }
                alive
            });
        }
        for id in &expired {
            let pane = self.inner.panes.lock().unwrap().get(id).cloned();
            if let Some(pane) = pane {
                {
                    let mut state = pane.state.lock().unwrap();
                    if state.meta["delegatePending"] != false {
                        state.meta["delegatePending"] = false.into();
                        drop(state);
                        pane.publish_meta();
                    }
                }
            }
        }
        expired
    }
    pub fn list(&self) -> Vec<Value> {
        self.prune_claims();
        self.inner
            .panes
            .lock()
            .unwrap()
            .values()
            .map(|pane| pane.state.lock().unwrap().meta.clone())
            .collect()
    }
    fn pane(&self, id: &str) -> Result<Arc<Session>> {
        self.inner
            .panes
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| TerminalError::new("NOT_FOUND", 404, "窗格不存在"))
    }
    pub fn get(&self, id: &str) -> Result<Value> {
        self.prune_claims();
        Ok(self.pane(id)?.state.lock().unwrap().meta.clone())
    }

    pub fn set_scrollback(&self, lines: usize) {
        self.inner
            .scrollback
            .store(lines.clamp(1000, 50_000), Ordering::Relaxed);
    }

    pub fn spawn(&self, options: SpawnOptions) -> Result<Value> {
        self.spawn_inner(options, None, None)
    }

    pub fn restore(
        &self,
        options: SpawnOptions,
        id: &str,
        history: Option<String>,
    ) -> Result<Value> {
        let number = id
            .strip_prefix('p')
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0 && *n <= u64::from(u32::MAX) && id == format!("p{n}"))
            .ok_or_else(|| {
                TerminalError::new("INVALID_ARGUMENTS", 400, "Invalid persisted pane id")
            })?;
        self.inner.next_id.fetch_max(number + 1, Ordering::Relaxed);
        self.spawn_inner(options, None, Some((id, history)))
    }

    fn spawn_inner(
        &self,
        mut options: SpawnOptions,
        previous: Option<(String, u64, ReplayBuffer, u64, u64)>,
        restore: Option<(&str, Option<String>)>,
    ) -> Result<Value> {
        if !(2..=500).contains(&options.cols) || !(1..=300).contains(&options.rows) {
            return Err(TerminalError::new(
                "INVALID_ARGUMENTS",
                400,
                "Invalid terminal dimensions",
            ));
        }
        let canonical = options
            .cwd
            .canonicalize()
            .map_err(|error| TerminalError::new("INVALID_DIR", 400, error.to_string()))?;
        let cwd = {
            let text = canonical.to_string_lossy();
            match text.strip_prefix(r"\\?\") {
                Some(stripped) => PathBuf::from(stripped),
                None => canonical,
            }
        };
        if !cwd.is_dir() {
            return Err(TerminalError::new("INVALID_DIR", 400, "工作目录不存在"));
        }
        let mut panes = self.inner.panes.lock().unwrap();
        if previous.is_none() && panes.len() >= self.inner.max_panes {
            return Err(TerminalError::new("MAX_PANES", 409, "已达到最大窗格数"));
        }
        let (id, generation, mut replay, restarts, mark_seq) = previous.unwrap_or_else(|| {
            let id = restore.as_ref().map_or_else(
                || format!("p{}", self.inner.next_id.fetch_add(1, Ordering::Relaxed)),
                |(id, _)| (*id).to_owned(),
            );
            (id, 1, ReplayBuffer::new(2 * 1024 * 1024, 4096), 0, 0)
        });
        if (generation == 1 && panes.contains_key(&id))
            || (generation > 1
                && !panes.get(&id).is_some_and(|pane| {
                    pane.closed.load(Ordering::Acquire)
                        && pane.state.lock().unwrap().generation + 1 == generation
                }))
        {
            return Err(TerminalError::new(
                "PANE_PROCESS_CHANGED",
                409,
                "窗格进程已变化",
            ));
        }
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: options.rows,
                cols: options.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(TerminalError::io)?;
        let mut command = CommandBuilder::new(&options.program);
        command.args(&options.args);
        command.cwd(&cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        for (name, value) in &options.env {
            command.env(name, value);
        }
        // Credential overrides are PTY-only. The server rebuilds them on restart.
        options.env.remove("EMBIT_API_KEY");
        options.env.remove("OPENCODE_CONFIG_CONTENT");
        if let Some((name, value)) = options.runtime_env.take()
            && command
                .get_env(&name)
                .is_none_or(|existing| existing.is_empty())
        {
            command.env(name, value);
        }
        crate::child_env::isolate(&mut command, &id);
        let reader = pair.master.try_clone_reader().map_err(TerminalError::io)?;
        let writer = pair.master.take_writer().map_err(TerminalError::io)?;
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(TerminalError::io)?;
        let killer = child.clone_killer();
        let mut parser = vt100::Parser::new_with_callbacks(
            options.rows,
            options.cols,
            self.inner.scrollback.load(Ordering::Relaxed),
            Callbacks::default(),
        );
        if let Some((_, Some(history))) = restore {
            // Previous output belongs only to the mirror/replay, never to PTY input or recording.
            parser.process(history.as_bytes());
            *parser.callbacks_mut() = Callbacks::default();
            replay.append(history);
        }
        let mut meta = json!({
            "id":id,"title":options.title,"cwd":display_path(&cwd),"projectPath":options.project_path,
            "requestedAdapterId":options.adapter_id,"command":options.program,"scriptCommand":options.initial_command,
            "cols":options.cols,"rows":options.rows,"pid":child.process_id(),"processGeneration":generation,
            "running":true,"exitCode":null,"restarts":restarts,"agent":null,"manualAgentId":null,
            "role":null,"modelHint":null,"status":"idle","statusSource":"none","statusRule":null,
            "statusVisible":false,"statusMessage":null,"programStatus":null,"programStatusChildren":[],
            "agentSession":options.agent_session,"resumeSession":options.resume_session,"terminalTitle":null,"progress":null,
            "stateChangedAt":now_millis(),"createdAt":now_millis(),"inputLocked":false,"delegatePending":false,
            "remote":options.remote,"mcpWarning":options.mcp_warning
        });
        let profile = &options.shell_profile;
        meta["shellProfileId"] = profile["id"].clone();
        meta["shell"] =
            json!({"label":profile["label"],"kind":profile["kind"],"profileId":profile["id"]});
        meta["commandRunning"] = false.into();
        meta["commandFailure"] = Value::Null;
        if let Some(model) = &options.magpie_model {
            meta["magpieModel"] = json!(model);
        }
        meta["embitSessionBaseline"] = json!(options.embit_session_baseline);
        meta["lastEmbitSessionCheck"] = json!(0);
        meta["embitSessionAttempts"] = json!(0);
        let recorder = CastRecorder::new(
            options.cols,
            options.rows,
            options.initial_command.as_deref().unwrap_or(""),
            &options.title,
        );
        let session = Arc::new(Session {
            state: Mutex::new(ScreenState {
                meta: meta.clone(),
                parser,
                query_filter: QueryFilter::default(),
                program_status: ProgramStatusScanner::default(),
                program_status_children: Vec::new(),
                command_scanner: CommandMarkScanner::default(),
                command_marks: CommandMarkTracker::with_next_id(mark_seq),
                replay,
                generation,
                recorder,
            }),
            control: Mutex::new(Some(Control {
                master: pair.master,
                writer,
                killer,
            })),
            events: self.inner.events.clone(),
            version: self.inner.version.clone(),
            closed: AtomicBool::new(false),
            input_owner: Mutex::new(None),
            options,
        });
        drop(pair.slave);
        panes.insert(id.clone(), session.clone());
        session.publish_meta();
        drop(panes);
        let output_session = session.clone();
        thread::spawn(move || read_output(reader, &output_session));
        let exited_session = session.clone();
        thread::spawn(move || {
            let result = child.wait();
            if exited_session.closed.load(Ordering::Acquire) {
                return;
            }
            {
                let mut state = exited_session.state.lock().unwrap();
                state.meta["running"] = false.into();
                state.meta["status"] = "exited".into();
                state.meta["stateChangedAt"] = now_millis().into();
                if let Ok(exit) = result {
                    state.meta["exitCode"] = exit.exit_code().into();
                }
            }
            exited_session.publish_meta();
        });
        if let Some(command) = &session.options.initial_command {
            self.write(&id, &format!("{command}\r"), Some(generation))?;
        }
        Ok(meta)
    }
    pub fn restart(&self, id: &str, embit_session_baseline: Vec<String>) -> Result<Value> {
        let previous = self.pane(id)?;
        let mut options = previous.options.clone();
        options.embit_session_baseline = embit_session_baseline;
        self.replace(id, previous, options)
    }

    pub fn restart_with_options(
        &self,
        id: &str,
        generation: u64,
        options: SpawnOptions,
    ) -> Result<Value> {
        let previous = self.pane(id)?;
        if previous.state.lock().unwrap().generation != generation {
            return Err(TerminalError::new(
                "PANE_PROCESS_CHANGED",
                409,
                "窗格进程已变化",
            ));
        }
        self.replace(id, previous, options)
    }

    fn replace(
        &self,
        id: &str,
        previous: Arc<Session>,
        mut options: SpawnOptions,
    ) -> Result<Value> {
        if previous.closed.swap(true, Ordering::AcqRel) {
            return Err(TerminalError::new(
                "PANE_PROCESS_CHANGED",
                409,
                "窗格进程已变化",
            ));
        }
        previous.stop();
        let (generation, restarts, replay, mark_seq) = {
            let mut state = previous.state.lock().unwrap();
            options.cols = state.meta["cols"]
                .as_u64()
                .unwrap_or(u64::from(options.cols)) as u16;
            options.rows = state.meta["rows"]
                .as_u64()
                .unwrap_or(u64::from(options.rows)) as u16;
            if let Some(title) = state.meta["title"].as_str() {
                options.title = title.to_string();
            }
            state.meta["running"] = false.into();
            state.meta["status"] = "exited".into();
            let _ = self
                .inner
                .events
                .send(json!({"type":"pane","pane":state.meta}));
            self.inner.version.send_modify(|version| *version += 1);
            let mut replay =
                std::mem::replace(&mut state.replay, ReplayBuffer::new(2 * 1024 * 1024, 4096));
            replay.restart();
            (
                state.generation + 1,
                state.meta["restarts"].as_u64().unwrap_or(0) + 1,
                replay,
                state.command_marks.next_id(),
            )
        };
        let _ = self
            .inner
            .events
            .send(json!({"type":"pane-reset","paneId":id}));
        let result = self.spawn_inner(
            options,
            Some((id.into(), generation, replay, restarts, mark_seq)),
            None,
        );
        if result.is_err() {
            previous.closed.store(false, Ordering::Release);
            previous.publish_meta();
        }
        result
    }
    pub fn write(&self, id: &str, text: &str, generation: Option<u64>) -> Result<()> {
        self.write_with_client(id, text, generation, None)
    }
    pub fn write_with_client(
        &self,
        id: &str,
        text: &str,
        generation: Option<u64>,
        client_id: Option<&str>,
    ) -> Result<()> {
        if text.is_empty() || text.len() > 1024 * 1024 {
            return Err(TerminalError::new(
                "INVALID_ARGUMENTS",
                400,
                "Invalid input size",
            ));
        }
        let pane = self.pane(id)?;
        {
            let state = pane.state.lock().unwrap();
            if state.meta["running"] != true {
                return Err(TerminalError::new("PANE_NOT_RUNNING", 409, "窗格未在运行"));
            }
            if state.meta["inputLocked"] == true {
                return Err(TerminalError::new("INPUT_LOCKED", 409, "窗格输入已锁定"));
            }
            if generation.is_some_and(|generation| generation != state.generation) {
                return Err(TerminalError::new(
                    "STALE_GENERATION",
                    409,
                    "终端已重新启动",
                ));
            }
        }
        {
            let mut control = pane.control.lock().unwrap();
            let control = control
                .as_mut()
                .ok_or_else(|| TerminalError::new("PANE_NOT_RUNNING", 409, "窗格未在运行"))?;
            control
                .writer
                .write_all(text.as_bytes())
                .map_err(TerminalError::io)?;
            control.writer.flush().map_err(TerminalError::io)?;
        }
        if let Some(client) = client_id.filter(|value| !value.is_empty()) {
            *pane.input_owner.lock().unwrap() = Some(client.to_string());
        }
        Ok(())
    }
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        self.resize_with_client(id, cols, rows, None)
    }
    pub fn resize_with_client(
        &self,
        id: &str,
        cols: u16,
        rows: u16,
        client_id: Option<&str>,
    ) -> Result<()> {
        if !(2..=500).contains(&cols) || !(1..=300).contains(&rows) {
            return Err(TerminalError::new(
                "INVALID_ARGUMENTS",
                400,
                "Invalid terminal dimensions",
            ));
        }
        let pane = self.pane(id)?;
        if let Some(client) = client_id.filter(|value| !value.is_empty()) {
            let owner = pane.input_owner.lock().unwrap();
            if owner.as_deref().is_some_and(|current| current != client) {
                return Ok(());
            }
        }
        if let Some(control) = pane.control.lock().unwrap().as_ref() {
            control
                .master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(TerminalError::io)?;
        }
        {
            let mut state = pane.state.lock().unwrap();
            state.parser.screen_mut().set_size(rows, cols);
            state.meta["cols"] = cols.into();
            state.meta["rows"] = rows.into();
            state.recorder.resize(cols, rows);
        }
        pane.publish_meta();
        Ok(())
    }
    pub fn patch(&self, id: &str, patch: &Value) -> Result<Value> {
        // Recorder metadata is synced on output and when recording is requested.
        let pane = self.pane(id)?;
        for field in ["title", "role", "modelHint"] {
            if patch
                .get(field)
                .is_some_and(|value| !value.is_string() && !value.is_null())
            {
                return Err(TerminalError::new(
                    "INVALID_ARGUMENTS",
                    400,
                    "Invalid pane metadata",
                ));
            }
        }
        if patch
            .get("inputLocked")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(TerminalError::new(
                "INVALID_ARGUMENTS",
                400,
                "Invalid input lock",
            ));
        }
        {
            let mut state = pane.state.lock().unwrap();
            for field in ["title", "role", "modelHint"] {
                if let Some(value) = patch.get(field) {
                    state.meta[field] = value.clone();
                }
            }
            if let Some(locked) = patch.get("inputLocked") {
                state.meta["inputLocked"] = locked.clone();
            }
            sync_recorder_title(&mut state);
        }
        pane.publish_meta();
        self.get(id)
    }
    /// Reserve an idle agent pane for one delegation. Returns the claim token or `None`
    /// when the pane is missing, stopped, locked or already claimed.
    pub fn claim_idle_agent(&self, id: &str, ttl_ms: Option<f64>, token: &str) -> Option<String> {
        self.prune_claims();
        let pane = self.inner.panes.lock().unwrap().get(id).cloned()?;
        {
            let state = pane.state.lock().unwrap();
            if state.meta["running"] != true || state.meta["inputLocked"] == true {
                return None;
            }
        }
        let mut claims = self.inner.claims.lock().unwrap();
        if claims.contains_key(id) {
            return None;
        }
        let ttl = match ttl_ms {
            Some(number) if number.is_finite() && number != 0.0 => {
                (number.trunc() as i64).clamp(100, DELEGATE_CLAIM_MAX_TTL_MS as i64) as u64
            }
            _ => DELEGATE_CLAIM_TTL_MS,
        };
        claims.insert(
            id.to_string(),
            Claim {
                at_ms: now_ms(),
                ttl_ms: ttl,
                token: token.to_string(),
            },
        );
        drop(claims);
        {
            let mut state = pane.state.lock().unwrap();
            state.meta["delegatePending"] = true.into();
        }
        pane.publish_meta();
        Some(token.to_string())
    }
    /// Release a pending delegation claim when the token matches.
    pub fn release_delegate_claim(&self, id: &str, token: Option<&str>) -> Result<bool> {
        self.prune_claims();
        let pane = self.inner.panes.lock().unwrap().get(id).cloned();
        let Some(pane) = pane else {
            return Ok(false);
        };
        let mut claims = self.inner.claims.lock().unwrap();
        let Some(claim) = claims.get(id) else {
            return Ok(false);
        };
        let expected = claim.token.as_bytes();
        let actual = token.unwrap_or("").as_bytes();
        let mut diff = expected.len() ^ actual.len();
        for index in 0..expected.len().min(actual.len()) {
            diff |= usize::from(expected[index] ^ actual[index]);
        }
        if expected.is_empty() || diff != 0 {
            return Err(TerminalError::new(
                "CLAIM_TOKEN_INVALID",
                403,
                "委派认领令牌无效",
            ));
        }
        claims.remove(id);
        drop(claims);
        {
            let mut state = pane.state.lock().unwrap();
            state.meta["delegatePending"] = false.into();
        }
        pane.publish_meta();
        Ok(true)
    }
    /// Set the pane input lock; locking drops any pending delegation claim.
    pub fn set_input_lock(&self, id: &str, locked: bool) -> Result<Value> {
        self.prune_claims();
        let pane = self.pane(id)?;
        {
            let mut state = pane.state.lock().unwrap();
            if state.meta["inputLocked"] == locked {
                return Ok(state.meta.clone());
            }
            state.meta["inputLocked"] = locked.into();
        }
        if locked {
            self.inner.claims.lock().unwrap().remove(id);
            let mut state = pane.state.lock().unwrap();
            state.meta["delegatePending"] = false.into();
        }
        pane.publish_meta();
        self.get(id)
    }
    /// Apply runtime detection metadata (agent identity, status, program hints/state)
    /// to a live pane without changing its PTY process.
    pub fn update_runtime(&self, id: &str, patch: &Value) -> Result<Value> {
        let pane = self.pane(id)?;
        let Some(patch) = patch.as_object() else {
            return Err(TerminalError::new(
                "INVALID_ARGUMENTS",
                400,
                "Invalid runtime metadata",
            ));
        };
        apply_runtime_patch(&mut pane.state.lock().unwrap().meta, patch);
        pane.publish_meta();
        self.get(id)
    }
    pub fn update_runtime_if_process(
        &self,
        id: &str,
        generation: u64,
        created_at: u64,
        patch: &Value,
    ) -> Result<Value> {
        let pane = self.pane(id)?;
        let Some(patch) = patch.as_object() else {
            return Err(TerminalError::new(
                "INVALID_ARGUMENTS",
                400,
                "Invalid runtime metadata",
            ));
        };
        {
            let mut state = pane.state.lock().unwrap();
            if state.meta["running"] != true
                || state.meta["processGeneration"].as_u64() != Some(generation)
                || state.meta["createdAt"].as_u64() != Some(created_at)
            {
                return Err(TerminalError::new(
                    "PANE_PROCESS_CHANGED",
                    409,
                    "窗格进程已变化",
                ));
            }
            apply_runtime_patch(&mut state.meta, patch);
        }
        pane.publish_meta();
        self.get(id)
    }
    pub fn screen(&self, id: &str, lines: usize) -> Result<Value> {
        let pane = self.pane(id)?;
        let mut state = pane.state.lock().unwrap();
        let (text, total, truncated) =
            crate::snapshot::tail(state.parser.screen_mut(), lines.clamp(1, 2000));
        Ok(
            json!({"paneId":id,"text":text,"totalLines":total,"truncated":truncated,"pane":state.meta}),
        )
    }
    pub fn history(&self, id: &str) -> Result<Value> {
        let pane = self.pane(id)?;
        let mut state = pane.state.lock().unwrap();
        let snapshot = crate::snapshot::capture(state.parser.screen_mut(), true);
        Ok(
            json!({"version":1,"paneId":id,"cwd":state.meta["cwd"],"title":state.meta["title"],
            "savedAt":now_millis(),"lineCount":snapshot.lines,"omitted":snapshot.start>0,"data":snapshot.data}),
        )
    }
    pub fn recording(&self, id: &str) -> Result<Value> {
        let pane = self.pane(id)?;
        let mut state = pane.state.lock().unwrap();
        sync_recorder_title(&mut state);
        let cols = state.meta["cols"].as_u64().unwrap_or(80) as u16;
        let rows = state.meta["rows"].as_u64().unwrap_or(24) as u16;
        state.recorder.resize(cols, rows);
        Ok(state.recorder.snapshot())
    }
    pub fn replay(&self, id: &str, after: Option<u64>) -> Result<Replay> {
        let pane = self.pane(id)?;
        let mut state = pane.state.lock().unwrap();
        let ScreenState {
            replay,
            parser,
            command_marks,
            ..
        } = &mut *state;
        Ok(replay.replay_with_marks(after, || {
            let screen = parser.screen_mut();
            let snapshot = crate::snapshot::capture(screen, false);
            let marks = if screen.alternate_screen() {
                command_marks.snapshot(0, 0, false)
            } else {
                command_marks.snapshot(
                    snapshot.start as i64,
                    snapshot.lines as i64,
                    snapshot.start > 0,
                )
            };
            (snapshot.data, marks)
        }))
    }
    pub fn remove(&self, id: &str) -> Result<()> {
        let pane = self
            .inner
            .panes
            .lock()
            .unwrap()
            .remove(id)
            .ok_or_else(|| TerminalError::new("NOT_FOUND", 404, "窗格不存在"))?;
        pane.stop();
        let _ = self
            .inner
            .events
            .send(json!({"type":"pane-removed","paneId":id}));
        self.inner.version.send_modify(|version| *version += 1);
        Ok(())
    }
    /// Clear resize ownership held by a disconnected client so another client can resize.
    pub fn release_client_ownership(&self, client_id: &str) {
        if client_id.is_empty() {
            return;
        }
        let panes = self.inner.panes.lock().unwrap();
        for pane in panes.values() {
            let mut owner = pane.input_owner.lock().unwrap();
            if owner.as_deref() == Some(client_id) {
                *owner = None;
            }
        }
    }
    pub fn close_all(&self) {
        let ids: Vec<_> = self.inner.panes.lock().unwrap().keys().cloned().collect();
        for id in ids {
            let _ = self.remove(&id);
        }
    }
}

fn sync_program_status_children(meta: &mut Value, children: &[Value]) {
    let mut sorted: Vec<&Value> = children.iter().collect();
    sorted.sort_by(|left, right| {
        left.get("receivedAt")
            .and_then(Value::as_u64)
            .cmp(&right.get("receivedAt").and_then(Value::as_u64))
            .then_with(|| {
                left.get("id")
                    .and_then(Value::as_str)
                    .cmp(&right.get("id").and_then(Value::as_str))
            })
    });
    let list: Vec<Value> = sorted
        .into_iter()
        .map(|child| {
            json!({
                "id": child.get("id").cloned().unwrap_or(Value::Null),
                "state": child.get("state").cloned().unwrap_or(Value::Null),
                "app": child.get("app").cloned().unwrap_or(Value::Null),
                "kind": child.get("kind").cloned().unwrap_or(Value::Null),
                "progress": child.get("progress").cloned().unwrap_or(Value::Null),
                "title": child.get("title").cloned().unwrap_or(Value::Null),
                "message": child.get("message").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    meta["programStatusChildren"] = Value::Array(list);
}

fn clear_transient_program_status(meta: &mut Value, children: &mut Vec<Value>) -> bool {
    let raw_state = meta
        .pointer("/programStatus/state")
        .and_then(Value::as_str)
        .unwrap_or("");
    if matches!(raw_state, "done" | "error") {
        return false;
    }
    if meta["programStatus"].is_null() && children.is_empty() {
        return false;
    }
    meta["programStatus"] = Value::Null;
    children.clear();
    sync_program_status_children(meta, children);
    true
}

fn apply_program_status(meta: &mut Value, children: &mut Vec<Value>, report: &Value, now: u64) {
    let report_id = report
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    if report.get("type").and_then(Value::as_str) == Some("clear") {
        if let Some(id) = report_id {
            children.retain(|child| child.get("id").and_then(Value::as_str) != Some(id));
            sync_program_status_children(meta, children);
        } else {
            meta["programStatus"] = Value::Null;
            children.clear();
            sync_program_status_children(meta, children);
        }
        return;
    }
    let Some(raw_state) = report.get("state").and_then(Value::as_str) else {
        return;
    };
    if !["idle", "working", "done", "blocked", "error"].contains(&raw_state) {
        return;
    }
    let mapped = match raw_state {
        "working" => "working",
        "blocked" => "blocked",
        _ => "idle",
    };
    let app = report.get("app").cloned().unwrap_or(Value::Null);
    let kind = report.get("kind").cloned().unwrap_or(Value::Null);
    let progress = report.get("progress").cloned().unwrap_or(Value::Null);
    let title = report.get("title").cloned().unwrap_or(Value::Null);
    let message = report.get("message").cloned().unwrap_or(Value::Null);
    if let Some(id) = report_id {
        let child = json!({
            "id": id,
            "rawState": raw_state,
            "state": mapped,
            "app": app,
            "kind": kind,
            "progress": progress,
            "title": title,
            "message": message,
            "receivedAt": now
        });
        if let Some(existing) = children
            .iter_mut()
            .find(|child| child.get("id").and_then(Value::as_str) == Some(id))
        {
            *existing = child;
        } else {
            if children.len() >= 16 {
                let oldest = children
                    .iter()
                    .enumerate()
                    .min_by_key(|(index, child)| {
                        (
                            child.get("receivedAt").and_then(Value::as_u64).unwrap_or(0),
                            *index,
                        )
                    })
                    .map(|(index, _)| index);
                if let Some(index) = oldest {
                    children.remove(index);
                }
            }
            children.push(child);
        }
        sync_program_status_children(meta, children);
        return;
    }
    let mut root = serde_json::Map::new();
    root.insert("state".into(), json!(raw_state));
    root.insert("app".into(), app);
    root.insert("kind".into(), kind);
    root.insert("progress".into(), progress);
    root.insert("title".into(), title);
    root.insert("message".into(), message);
    root.insert("updatedAt".into(), json!(now));
    if let Some(hints) = report.get("hints").and_then(Value::as_object)
        && !hints.is_empty()
    {
        root.insert("hints".into(), Value::Object(hints.clone()));
    }
    meta["programStatus"] = Value::Object(root);
}

fn sync_recorder_title(state: &mut ScreenState) {
    let title = state
        .meta
        .get("terminalTitle")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| state.meta.get("title").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    state.recorder.set_meta(None, Some(&title));
}

fn read_output(mut reader: Box<dyn Read + Send>, pane: &Session) {
    let mut bytes = [0; 16384];
    let mut decoder = Utf8Decoder::default();
    loop {
        match reader.read(&mut bytes) {
            Ok(0) => break,
            Ok(length) => pane.output(decoder.push(&bytes[..length])),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    pane.output(decoder.finish());
    pane.finish_output();
}
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn display_path(path: &std::path::Path) -> String {
    path.to_string_lossy()
        .trim_start_matches("\\\\?\\")
        .to_string()
}

fn same_terminal_directory(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn apply_terminal_cwd(meta: &mut Value, raw: &str) -> bool {
    if meta.get("remote").is_some_and(|value| !value.is_null()) {
        return false;
    }
    let candidate = raw.trim();
    if candidate.is_empty()
        || candidate.len() > 1024
        || candidate.chars().any(|ch| ch <= '\u{1f}' || ch == '\u{7f}')
    {
        return false;
    }
    let path = Path::new(candidate);
    if !path.is_absolute() {
        return false;
    }
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_dir() {
        return false;
    }
    let Ok(canonical) = fs::canonicalize(path) else {
        return false;
    };
    let resolved = display_path(&canonical);
    let current = meta.get("cwd").and_then(Value::as_str).unwrap_or("");
    if same_terminal_directory(&resolved, current) {
        return false;
    }
    let owns_project = meta
        .get("projectPath")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty());
    if !owns_project && let Some(previous) = meta.get("cwd").cloned() {
        meta["projectPath"] = previous;
    }
    meta["cwd"] = json!(resolved);
    true
}

fn apply_runtime_patch(meta: &mut Value, patch: &serde_json::Map<String, Value>) {
    for key in [
        "agent",
        "agentOverride",
        "manualAgentId",
        "agentSession",
        "resumeSession",
        "status",
        "statusSource",
        "statusRule",
        "statusVisible",
        "statusMessage",
        "programStatus",
        "programStatusChildren",
        "screenHints",
        "delegatePending",
        "stateChangedAt",
        "running",
        "exitCode",
        "restarts",
    ] {
        if let Some(value) = patch.get(key) {
            meta[key] = value.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn osc7_cwd_updates_metadata_preserves_project_and_skips_remote_panes() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("parent");
        let child = parent.join("child");
        fs::create_dir_all(&child).unwrap();
        let parent_text = display_path(&fs::canonicalize(&parent).unwrap());
        let child_text = display_path(&fs::canonicalize(&child).unwrap());
        let mut meta = json!({
            "cwd": parent_text,
            "projectPath": Value::Null,
            "remote": Value::Null,
        });
        assert!(apply_terminal_cwd(&mut meta, &child_text));
        assert_eq!(meta["cwd"], child_text);
        assert_eq!(meta["projectPath"], parent_text);
        assert!(!apply_terminal_cwd(&mut meta, &child_text));

        let mut owned = json!({
            "cwd": parent_text,
            "projectPath": "D:/explicit-project",
            "remote": Value::Null,
        });
        assert!(apply_terminal_cwd(&mut owned, &child_text));
        assert_eq!(owned["projectPath"], "D:/explicit-project");

        let mut remote = json!({
            "cwd": parent_text,
            "projectPath": parent_text,
            "remote": {"id": "node-1"},
        });
        assert!(!apply_terminal_cwd(&mut remote, &child_text));
        assert_eq!(remote["cwd"], parent_text);
    }

    #[test]
    fn embit_baseline_metadata_resets_on_spawn_and_restart() {
        let temp = tempfile::tempdir().unwrap();
        let manager = PaneManager::new(2);
        let mut options = SpawnOptions::shell(temp.path().to_path_buf());
        options.embit_session_baseline = vec!["old-session".into()];
        let pane = manager.spawn(options).unwrap();
        assert_eq!(pane["embitSessionBaseline"], json!(["old-session"]));
        assert_eq!(pane["embitSessionAttempts"], 0);
        assert_eq!(pane["lastEmbitSessionCheck"], 0);
        let id = pane["id"].as_str().unwrap().to_string();
        let restarted = manager.restart(&id, vec!["new-session".into()]).unwrap();
        assert_eq!(restarted["embitSessionBaseline"], json!(["new-session"]));
        assert_eq!(restarted["embitSessionAttempts"], 0);
        assert_eq!(restarted["lastEmbitSessionCheck"], 0);
        let generation = restarted["processGeneration"].as_u64().unwrap();
        let created_at = restarted["createdAt"].as_u64().unwrap();
        let error = manager
            .update_runtime_if_process(
                &id,
                generation - 1,
                created_at,
                &json!({"agentSession": {"agent": "embit"}}),
            )
            .unwrap_err();
        assert_eq!(error.code, "PANE_PROCESS_CHANGED");
        assert_eq!(manager.get(&id).unwrap()["agentSession"], Value::Null);
        manager
            .update_runtime_if_process(
                &id,
                generation,
                created_at,
                &json!({"agentSession": {"agent": "embit", "id": "session"}}),
            )
            .unwrap();
        assert_eq!(manager.get(&id).unwrap()["agentSession"]["id"], "session");
        manager.remove(&id).unwrap();
    }

    #[test]
    fn recording_captures_shell_output_and_tracks_resize() {
        let temp = tempfile::tempdir().unwrap();
        let manager = PaneManager::new(2);
        let mut options = SpawnOptions::shell(temp.path().to_path_buf());
        options.title = "Cast Test".into();
        options.cols = 100;
        options.rows = 30;
        let pane = manager.spawn(options).unwrap();
        let id = pane["id"].as_str().unwrap().to_string();
        manager.resize(&id, 120, 40).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        let mut saw_marker = false;
        while std::time::Instant::now() < deadline {
            let recording = manager.recording(&id).unwrap();
            let joined: String = recording["frames"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|frame| frame["data"].as_str())
                .collect();
            if joined.contains("CAST_MARKER_123") {
                saw_marker = true;
                break;
            }
            let _ = manager.write(&id, "echo CAST_MARKER_123\r", None);
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
        assert!(saw_marker, "recording should include shell output");
        let recording = manager.recording(&id).unwrap();
        assert_eq!(recording["width"], 120);
        assert_eq!(recording["height"], 40);
        assert_eq!(recording["command"], "");
        assert!(recording["startedAtMs"].as_u64().unwrap() > 0);
        assert_eq!(recording["truncated"], false);
        assert!(!recording["frames"].as_array().unwrap().is_empty());
        manager.remove(&id).unwrap();
        assert_eq!(manager.recording(&id).unwrap_err().code, "NOT_FOUND");
    }

    #[test]
    fn program_status_metadata_tracks_root_children_and_clear() {
        let mut meta = json!({"programStatus": Value::Null, "programStatusChildren": []});
        let mut children = Vec::new();
        apply_program_status(
            &mut meta,
            &mut children,
            &json!({
                "type": "report",
                "state": "working",
                "app": "claude",
                "kind": Value::Null,
                "progress": 50,
                "title": Value::Null,
                "message": "reading",
                "hints": {"context": 40}
            }),
            1000,
        );
        assert_eq!(meta["programStatus"]["state"], "working");
        assert_eq!(meta["programStatus"]["progress"], 50);
        assert_eq!(meta["programStatus"]["updatedAt"], 1000);
        assert_eq!(meta["programStatus"]["hints"]["context"], 40);
        apply_program_status(
            &mut meta,
            &mut children,
            &json!({
                "type": "report",
                "id": "child1",
                "state": "blocked",
                "app": "claude",
                "kind": "permission",
                "progress": 30,
                "title": Value::Null,
                "message": "Approve?"
            }),
            1001,
        );
        assert_eq!(meta["programStatus"]["state"], "working");
        assert_eq!(meta["programStatusChildren"][0]["id"], "child1");
        assert_eq!(meta["programStatusChildren"][0]["state"], "blocked");
        assert_eq!(meta["programStatusChildren"][0]["kind"], "permission");
        assert!(meta["programStatusChildren"][0].get("receivedAt").is_none());
        apply_program_status(
            &mut meta,
            &mut children,
            &json!({"type": "clear", "id": "child1"}),
            1002,
        );
        assert_eq!(meta["programStatusChildren"], json!([]));
        apply_program_status(&mut meta, &mut children, &json!({"type": "clear"}), 1003);
        assert_eq!(meta["programStatus"], Value::Null);
        assert_eq!(meta["programStatusChildren"], json!([]));

        apply_program_status(
            &mut meta,
            &mut children,
            &json!({
                "type": "report",
                "state": "working",
                "app": "claude",
                "kind": Value::Null,
                "progress": 10,
                "title": Value::Null,
                "message": Value::Null
            }),
            1004,
        );
        apply_program_status(
            &mut meta,
            &mut children,
            &json!({"type": "report", "id": "child", "state": "working"}),
            1005,
        );
        assert!(clear_transient_program_status(&mut meta, &mut children));
        assert_eq!(meta["programStatus"], Value::Null);
        assert_eq!(meta["programStatusChildren"], json!([]));
        apply_program_status(
            &mut meta,
            &mut children,
            &json!({
                "type": "report",
                "state": "done",
                "app": "claude",
                "kind": Value::Null,
                "progress": Value::Null,
                "title": Value::Null,
                "message": Value::Null
            }),
            1006,
        );
        assert!(!clear_transient_program_status(&mut meta, &mut children));
        assert_eq!(meta["programStatus"]["state"], "done");
    }

    #[test]
    fn delegate_claims_and_input_locks_track_pane_state() {
        let temp = tempfile::tempdir().unwrap();
        let manager = PaneManager::new(2);
        let pane = manager
            .spawn(SpawnOptions::shell(temp.path().to_path_buf()))
            .unwrap();
        let id = pane["id"].as_str().unwrap().to_string();
        {
            let session = manager.pane(&id).unwrap();
            let mut state = session.state.lock().unwrap();
            state.meta["agent"] = json!({"id": "claude", "source": "process"});
            state.meta["status"] = json!("idle");
        }
        assert!(!manager.release_delegate_claim(&id, None).unwrap());
        let claimed = "a".repeat(48);
        let token = manager
            .claim_idle_agent(&id, None, &claimed)
            .expect("claim");
        assert_eq!(token, claimed);
        assert_eq!(manager.get(&id).unwrap()["delegatePending"], true);
        assert!(
            manager
                .claim_idle_agent(&id, Some(5000.0), &"b".repeat(48))
                .is_none()
        );
        let error = manager
            .release_delegate_claim(&id, Some("wrong-token"))
            .unwrap_err();
        assert_eq!(error.code, "CLAIM_TOKEN_INVALID");
        assert_eq!(error.status, 403);
        assert!(
            manager
                .release_delegate_claim(&id, Some(token.as_str()))
                .unwrap()
        );
        assert_eq!(manager.get(&id).unwrap()["delegatePending"], false);
        assert!(
            !manager
                .release_delegate_claim(&id, Some(token.as_str()))
                .unwrap()
        );

        let token = manager
            .claim_idle_agent(&id, Some(50.0), &"c".repeat(48))
            .expect("short claim clamps to 100ms");
        assert_eq!(token, "c".repeat(48));
        let locked = manager.set_input_lock(&id, true).unwrap();
        assert_eq!(locked["inputLocked"], true);
        assert_eq!(locked["delegatePending"], false);
        assert!(
            manager
                .claim_idle_agent(&id, None, &"d".repeat(48))
                .is_none()
        );
        let write_error = manager.write(&id, "x", None).unwrap_err();
        assert_eq!(write_error.code, "INPUT_LOCKED");
        let unlocked = manager.set_input_lock(&id, false).unwrap();
        assert_eq!(unlocked["inputLocked"], false);
        assert_eq!(
            manager.set_input_lock("missing", true).unwrap_err().code,
            "NOT_FOUND"
        );

        let token = manager
            .claim_idle_agent(&id, None, &"e".repeat(48))
            .expect("claim again");
        manager.remove(&id).unwrap();
        assert!(
            !manager
                .release_delegate_claim(&id, Some(token.as_str()))
                .unwrap()
        );
    }
}
