//! Runtime pane identity, manifest status and manual agent override evaluation.
use crate::AppState;
use crate::processes::{self, ProcessMap};
use crate::sessions::{
    CatalogIndex, build_catalog_index, detect_agent_from_signals, select_foreground_agent,
};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

const IDLE_SETTLE_MS: u64 = 600;
const MAX_SCREEN_LINES: usize = 2000;

pub(crate) struct PendingIdle {
    rule: Value,
    visible: bool,
    deadline: u64,
}

struct EmbitTrack {
    generation: u64,
    started_at: u64,
    baseline: HashSet<String>,
    attempts: u32,
    last_check: u64,
}

#[derive(Default)]
pub(crate) struct MonitorState {
    pending: HashMap<String, PendingIdle>,
    embit: HashMap<String, EmbitTrack>,
    sessions: HashMap<String, SessionPoll>,
}

struct Identity {
    agent_id: Option<String>,
    source: &'static str,
    via: Option<String>,
    process: Value,
}

fn text_nonempty(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

fn resolve_identity(
    pane: &Value,
    snapshot: &ProcessMap,
    index: &CatalogIndex,
    screen: &str,
) -> Identity {
    if let Some(override_id) = text_nonempty(pane.get("agentOverride"))
        && index.by_id.contains_key(override_id)
    {
        return Identity {
            agent_id: Some(override_id.to_string()),
            source: "manual",
            via: Some("manual".to_string()),
            process: Value::Null,
        };
    }
    if let Some(app) = pane
        .pointer("/programStatus/app")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        && let Some(agent_id) = index.program_status_agent(app)
    {
        return Identity {
            agent_id: Some(agent_id),
            source: "program-status",
            via: Some("osc7501".to_string()),
            process: Value::Null,
        };
    }
    let root_pid = pane
        .get("pid")
        .and_then(Value::as_u64)
        .filter(|pid| *pid > 0)
        .map(|pid| pid as u32);
    if let Some(root_pid) = root_pid {
        if let Some(candidate) = select_foreground_agent(snapshot, Some(root_pid), index) {
            let command_line: String = candidate.command_line.chars().take(300).collect();
            return Identity {
                agent_id: Some(candidate.agent_id),
                source: "process",
                via: Some(candidate.via.to_string()),
                process: json!({
                    "pid": candidate.pid,
                    "ppid": candidate.ppid,
                    "name": candidate.name,
                    "commandLine": command_line,
                    "depth": candidate.depth,
                    "matched": candidate.matched,
                }),
            };
        }
        if snapshot.contains_key(&root_pid) {
            return Identity {
                agent_id: None,
                source: "none",
                via: None,
                process: Value::Null,
            };
        }
    }
    let title = text_nonempty(pane.get("terminalTitle"))
        .or_else(|| text_nonempty(pane.get("title")))
        .unwrap_or("");
    if let Some(signal) = detect_agent_from_signals(index, title, screen) {
        return Identity {
            agent_id: Some(signal.agent_id),
            source: signal.source,
            via: Some("signal".to_string()),
            process: Value::Null,
        };
    }
    Identity {
        agent_id: None,
        source: "none",
        via: None,
        process: Value::Null,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_patch(
    pane: &Value,
    snapshot: &ProcessMap,
    index: &CatalogIndex,
    manifests: &HashMap<String, crate::manifests::Manifest>,
    screen: &str,
    pending: &mut HashMap<String, PendingIdle>,
    force: bool,
    now: u64,
) -> Map<String, Value> {
    let Some(pane_id) = pane.get("id").and_then(Value::as_str) else {
        return Map::new();
    };
    let identity = resolve_identity(pane, snapshot, index, screen);
    let previous_agent_id = text_nonempty(pane.get("agent").and_then(|agent| agent.get("id")));
    let identity_changed = previous_agent_id != identity.agent_id.as_deref();
    let running = pane.get("running") != Some(&Value::Bool(false));
    let current_status = pane.get("status").and_then(Value::as_str).unwrap_or("idle");
    let from_active = matches!(current_status, "working" | "blocked");
    let program_status = pane.get("programStatus").filter(|value| value.is_object());
    let program_active = program_status.is_some()
        && program_status
            .and_then(|status| status.get("app"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .and_then(|app| index.program_status_agent(app))
            .is_none_or(|mapped| Some(mapped.as_str()) == identity.agent_id.as_deref());

    if identity_changed {
        pending.remove(pane_id);
    }

    let mut status_update: Option<(String, &'static str, Value, bool, Value)> = None;

    if !running {
        pending.remove(pane_id);
        status_update = Some((
            "exited".to_string(),
            "none",
            Value::Null,
            false,
            Value::Null,
        ));
    } else if let Some(agent_id) = identity.agent_id.as_deref() {
        if identity_changed {
            status_update = Some((
                "unknown".to_string(),
                "identity",
                Value::Null,
                false,
                Value::Null,
            ));
        }
        if program_active {
            pending.remove(pane_id);
            let status = program_status.unwrap();
            let raw = status
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("idle");
            let state = match raw {
                "working" => "working",
                "blocked" => "blocked",
                _ => "idle",
            };
            let visible = matches!(state, "working" | "blocked");
            let message = status
                .get("message")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    status
                        .get("title")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
                .map(|value| Value::String(value.to_string()))
                .unwrap_or(Value::Null);
            status_update = Some((
                state.to_string(),
                "program-status",
                Value::Null,
                visible,
                message,
            ));
        } else if let Some(manifest) = manifests.get(agent_id) {
            let title = text_nonempty(pane.get("terminalTitle"))
                .or_else(|| text_nonempty(pane.get("title")))
                .unwrap_or("");
            let progress = pane.get("progress").and_then(Value::as_str).unwrap_or("");
            let raw = crate::manifests::detect_state(manifest, screen, title, progress);
            let skip = raw.get("skipUpdate") == Some(&Value::Bool(true));
            if !skip {
                let state = raw
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("idle")
                    .to_string();
                let rule = raw.get("rule").cloned().unwrap_or(Value::Null);
                let visible = raw.get("visible") == Some(&Value::Bool(true));
                let awaiting_settle = state == "idle" && !force && !identity_changed && from_active;
                if awaiting_settle {
                    let deadline = match pending.get_mut(pane_id) {
                        Some(existing) => {
                            existing.rule = rule.clone();
                            existing.visible = visible;
                            existing.deadline
                        }
                        None => {
                            let deadline = now.saturating_add(IDLE_SETTLE_MS);
                            pending.insert(
                                pane_id.to_string(),
                                PendingIdle {
                                    rule: rule.clone(),
                                    visible,
                                    deadline,
                                },
                            );
                            deadline
                        }
                    };
                    if now >= deadline {
                        pending.remove(pane_id);
                        status_update = Some((state, "manifest", rule, visible, Value::Null));
                    }
                } else {
                    pending.remove(pane_id);
                    status_update = Some((state, "manifest", rule, visible, Value::Null));
                }
            }
        } else {
            pending.remove(pane_id);
            status_update = Some((
                "unknown".to_string(),
                "identity",
                Value::Null,
                false,
                Value::Null,
            ));
        }
    } else {
        pending.remove(pane_id);
        status_update = Some(("idle".to_string(), "shell", Value::Null, false, Value::Null));
    }

    let mut patch = Map::new();
    let agent_value = match identity.agent_id.as_deref() {
        Some(agent_id) => index.by_id.get(agent_id).map(|adapter| {
            let manifest = manifests.get(agent_id);
            let manifest_version = manifest
                .map(|manifest| manifest.version.clone())
                .filter(|version| !version.is_empty())
                .map(Value::String)
                .unwrap_or(Value::Null);
            json!({
                "id": agent_id,
                "name": adapter.get("name").and_then(Value::as_str).unwrap_or(""),
                "glyph": adapter.get("glyph").cloned().unwrap_or(Value::Null),
                "color": adapter.get("color").cloned().unwrap_or(Value::Null),
                "source": identity.source,
                "via": identity.via,
                "manifestVersion": manifest_version,
                "hasManifest": manifest.is_some(),
                "process": identity.process,
            })
        }),
        None => None,
    }
    .unwrap_or(Value::Null);
    let manual = text_nonempty(pane.get("agentOverride"))
        .map(|value| Value::String(value.to_string()))
        .unwrap_or(Value::Null);

    let mut set = |key: &str, value: Value| {
        if pane.get(key) != Some(&value) {
            patch.insert(key.to_string(), value);
        }
    };
    set("agent", agent_value);
    set("manualAgentId", manual.clone());
    set("agentOverride", manual);
    if let Some((status, source, rule, visible, message)) = status_update {
        let status_changed = pane.get("status").and_then(Value::as_str) != Some(status.as_str());
        set("status", Value::String(status));
        set("statusSource", Value::String(source.to_string()));
        set("statusRule", rule);
        set("statusVisible", Value::Bool(visible));
        set("statusMessage", message);
        if status_changed {
            patch.insert("stateChangedAt".into(), json!(now));
        }
    }
    patch
}

fn manifest_map(state: &AppState) -> HashMap<String, crate::manifests::Manifest> {
    crate::manifests::adapter_manifests(&state.config.home, &state.catalog())
}

pub(crate) async fn refresh_all_panes(state: &AppState, monitor: &mut MonitorState) {
    let pending = &mut monitor.pending;
    let panes = state.panes.list();
    let running: Vec<Value> = panes
        .into_iter()
        .filter(|pane| pane.get("running") == Some(&Value::Bool(true)))
        .collect();
    if running.is_empty() {
        pending.clear();
        monitor.embit.clear();
        monitor.sessions.clear();
        return;
    }
    let snapshot = if state.process_scan_enabled() {
        let started = processes::now_ms();
        let result = processes::snapshot(&state.config.cwd).await;
        let finished = processes::now_ms();
        let stats = json!({"enabled":true,"ok":result.is_ok(),"lastScanAt":finished,"durationMs":finished.saturating_sub(started),"snapshotProcesses":result.as_ref().map_or(0,|items|items.len())});
        *state.scan_health.lock().unwrap() = stats;
        result.unwrap_or_default()
    } else {
        ProcessMap::default()
    };
    let index = build_catalog_index(&state.catalog());
    let manifests = manifest_map(state);
    let now = processes::now_ms();
    let mut updates = Vec::new();
    for pane in &running {
        let Some(id) = pane.get("id").and_then(Value::as_str) else {
            continue;
        };
        let screen = state
            .panes
            .screen(id, MAX_SCREEN_LINES)
            .ok()
            .and_then(|value| {
                value
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_default();
        let patch = build_patch(
            pane, &snapshot, &index, &manifests, &screen, pending, false, now,
        );
        if !patch.is_empty() {
            updates.push((
                id.to_string(),
                pane["processGeneration"].as_u64().unwrap_or(0),
                pane["createdAt"].as_u64().unwrap_or(0),
                Value::Object(patch),
            ));
        }
    }
    for (id, generation, created, patch) in updates {
        let _ = state
            .panes
            .update_runtime_if_process(&id, generation, created, &patch);
    }
    track_embit_sessions(state, &mut monitor.embit);
    track_new_sessions(state, &running, &mut monitor.sessions, now).await;
}

#[derive(Default)]
struct SessionPoll {
    generation: u64,
    attempts: u32,
    checked: u64,
}

// One filesystem scan per agent/directory per polling round. Candidate assignment is
// chronological and excludes sessions already owned by another pane or a fork parent.
async fn track_new_sessions(
    state: &AppState,
    panes: &[Value],
    tracks: &mut HashMap<String, SessionPoll>,
    now: u64,
) {
    tracks.retain(|id, _| {
        panes
            .iter()
            .any(|p| p["id"] == id.as_str() && needs_tracking(p))
    });
    let mut scan = HashSet::new();
    for pane in panes.iter().filter(|p| needs_tracking(p)) {
        let id = pane["id"].as_str().unwrap_or_default();
        let generation = pane["processGeneration"].as_u64().unwrap_or_default();
        let poll = tracks.entry(id.to_owned()).or_default();
        if poll.generation != generation {
            *poll = SessionPoll {
                generation,
                ..Default::default()
            };
        }
        if poll.attempts >= 80
            || now.saturating_sub(poll.checked) < session_track_delay(poll.attempts)
        {
            continue;
        }
        poll.attempts += 1;
        poll.checked = now;
        if let (Some(cwd), Some(adapter)) =
            (pane["cwd"].as_str(), pane["requestedAdapterId"].as_str())
        {
            scan.insert((cwd.to_owned(), adapter.to_owned()));
        }
    }
    let mut claimed: HashSet<String> = panes
        .iter()
        .flat_map(|p| [&p["agentSession"], &p["resumeSession"]])
        .filter_map(|s| s["id"].as_str().map(str::to_owned))
        .collect();
    for (cwd, adapter) in scan {
        let root = PathBuf::from(&cwd);
        let env = state.session_usage.clone();
        let codex = adapter == "codex";
        let Ok(mut sessions) = tokio::task::spawn_blocking(move || {
            if codex {
                crate::session_usage::read_codex_history(&root, &env, 48)
            } else {
                crate::session_usage::read_claude_sessions(&root, &env, 48)
            }
        })
        .await
        else {
            continue;
        };
        sessions.sort_by(|a, b| a.created_ms.total_cmp(&b.created_ms));
        let mut pending: Vec<_> = panes
            .iter()
            .filter(|p| {
                p["requestedAdapterId"] == adapter
                    && needs_tracking(p)
                    && p["cwd"]
                        .as_str()
                        .is_some_and(|v| crate::task_execution::same_path(v, &cwd))
            })
            .collect();
        pending.sort_by_key(|p| {
            (
                p["createdAt"].as_u64(),
                p["id"]
                    .as_str()
                    .and_then(|v| v.strip_prefix('p')?.parse::<u64>().ok()),
            )
        });
        for (i, pane) in pending.iter().enumerate() {
            let (Some(id), Some(generation), Some(started)) = (
                pane["id"].as_str(),
                pane["processGeneration"].as_u64(),
                pane["createdAt"].as_u64(),
            ) else {
                continue;
            };
            let end = pending[i + 1..]
                .iter()
                .filter_map(|p| p["createdAt"].as_u64())
                .find(|t| *t > started + 5000)
                .unwrap_or(u64::MAX);
            let Some(session) = sessions.iter().find(|s| {
                s.created_ms >= started as f64
                    && s.created_ms < end as f64
                    && !claimed.contains(&s.id)
            }) else {
                continue;
            };
            if !state.panes.get(id).is_ok_and(|p| {
                needs_tracking(&p)
                    && p["processGeneration"] == generation
                    && p["createdAt"] == started
            }) {
                continue;
            }
            let source = if codex {
                "codex:rollout"
            } else {
                "claude:fork"
            };
            let patch = json!({"agentSession":{"agent":adapter,"id":session.id,"path":crate::state::display_path(&session.path),"source":source,"updatedAt":now},"resumeSession":null});
            if state
                .panes
                .update_runtime_if_process(id, generation, started, &patch)
                .is_ok()
            {
                claimed.insert(session.id.clone());
            }
        }
    }
}
fn needs_tracking(pane: &Value) -> bool {
    pane["running"] == true
        && ((pane["requestedAdapterId"] == "codex"
            && pane["agentSession"]["id"].is_null()
            && pane["resumeSession"]["id"].is_null())
            || (pane["requestedAdapterId"] == "claude"
                && pane["agentSession"]["source"] == "claude:fork-pending"))
}

fn embit_executable(state: &AppState) -> Option<PathBuf> {
    let catalog = state.catalog();
    let adapter = catalog["adapters"]
        .as_array()?
        .iter()
        .find(|adapter| adapter.get("id").and_then(Value::as_str) == Some("embit"))?;
    if let Some(path) = adapter
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
    {
        return Some(PathBuf::from(path));
    }
    let command = adapter.get("command").and_then(Value::as_str)?;
    crate::state::find_executable(command)
}

pub(crate) fn embit_baseline(state: &AppState, cwd: &Path) -> Vec<String> {
    let Some(executable) = embit_executable(state) else {
        return Vec::new();
    };
    let env: HashMap<String, String> = std::env::vars().collect();
    crate::embit::read_embit_sessions(&executable, cwd, &env, 50)
        .iter()
        .filter_map(|session| {
            session
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect()
}

fn embit_pane_signal(pane: &Value) -> bool {
    pane.pointer("/identity/agentId").and_then(Value::as_str) == Some("embit")
        || pane.pointer("/agent/id").and_then(Value::as_str) == Some("embit")
        || pane.get("requestedAdapterId").and_then(Value::as_str) == Some("embit")
        || pane.pointer("/agentSession/agent").and_then(Value::as_str) == Some("embit")
}

fn is_clean_embit_session_id(id: &str) -> bool {
    (1..=200).contains(&id.len())
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn has_clean_embit_session(pane: &Value) -> bool {
    pane.pointer("/agentSession/agent").and_then(Value::as_str) == Some("embit")
        && pane
            .pointer("/agentSession/id")
            .and_then(Value::as_str)
            .is_some_and(is_clean_embit_session_id)
}

fn session_track_delay(attempts: u32) -> u64 {
    let delay = 1200.0 * 1.35_f64.powf(attempts.min(20) as f64);
    delay.round().clamp(0.0, 15_000.0) as u64
}

fn has_other_embit_pane(panes: &[Value], pane: &Value) -> bool {
    let id = pane.get("id").and_then(Value::as_str).unwrap_or("");
    let cwd = pane.get("cwd").and_then(Value::as_str).unwrap_or("");
    panes.iter().any(|other| {
        if other.get("id").and_then(Value::as_str) == Some(id)
            || other.get("running") != Some(&Value::Bool(true))
        {
            return false;
        }
        let other_cwd = other.get("cwd").and_then(Value::as_str).unwrap_or("");
        crate::task_execution::same_path(other_cwd, cwd) && embit_pane_signal(other)
    })
}

fn track_embit_sessions(state: &AppState, tracks: &mut HashMap<String, EmbitTrack>) {
    let panes = state.panes.list();
    let live: HashSet<String> = panes
        .iter()
        .filter_map(|pane| pane.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    tracks.retain(|id, _| live.contains(id));
    let Some(executable) = embit_executable(state) else {
        return;
    };
    let env: HashMap<String, String> = std::env::vars().collect();
    let now = processes::now_ms();
    for pane in &panes {
        if pane.get("running") != Some(&Value::Bool(true)) {
            continue;
        }
        let Some(id) = pane.get("id").and_then(Value::as_str) else {
            continue;
        };
        let generation = pane
            .get("processGeneration")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let started_at = pane.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
        let needs_entry = tracks
            .get(id)
            .is_none_or(|track| track.generation != generation || track.started_at != started_at);
        if needs_entry {
            let baseline = pane
                .get("embitSessionBaseline")
                .and_then(Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            tracks.insert(
                id.to_string(),
                EmbitTrack {
                    generation,
                    started_at,
                    baseline,
                    attempts: 0,
                    last_check: 0,
                },
            );
        }
        if !embit_pane_signal(pane) || has_clean_embit_session(pane) {
            continue;
        }
        let Some(cwd) = pane
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if has_other_embit_pane(&panes, pane) {
            continue;
        }
        let Some(track) = tracks.get_mut(id) else {
            continue;
        };
        if track.attempts >= 80 {
            continue;
        }
        if now.saturating_sub(track.last_check) < session_track_delay(track.attempts) {
            continue;
        }
        track.last_check = now;
        track.attempts += 1;
        let sessions = crate::embit::read_embit_sessions(&executable, Path::new(cwd), &env, 30);
        let current_id = pane
            .pointer("/agentSession/id")
            .and_then(Value::as_str)
            .filter(|_| {
                pane.pointer("/agentSession/agent").and_then(Value::as_str) == Some("embit")
            });
        let candidate = sessions.iter().find(|session| {
            let session_id = session
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let updated_at = session
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            !track.baseline.contains(session_id)
                && Some(session_id) != current_id
                && (updated_at == 0
                    || track.started_at == 0
                    || updated_at >= track.started_at.saturating_sub(5000))
        });
        let Some(candidate) = candidate else {
            continue;
        };
        let Ok(current) = state.panes.get(id) else {
            continue;
        };
        if current.get("running") != Some(&Value::Bool(true))
            || current.get("processGeneration").and_then(Value::as_u64) != Some(generation)
            || current.get("createdAt").and_then(Value::as_u64) != Some(started_at)
            || has_clean_embit_session(&current)
            || has_other_embit_pane(&state.panes.list(), &current)
        {
            continue;
        }
        let patch = json!({
            "agentSession": {
                "agent": "embit",
                "id": candidate.get("sessionId").cloned().unwrap_or(Value::Null),
                "path": candidate.get("sessionDir").cloned().unwrap_or(Value::Null),
                "source": "embit:session-index",
                "updatedAt": now
            },
            "resumeSession": Value::Null
        });
        let _ = state
            .panes
            .update_runtime_if_process(id, generation, started_at, &patch);
    }
}

pub(crate) async fn refresh_after_override(
    state: &AppState,
    id: &str,
) -> Result<(), crate::ApiError> {
    let pane = state.panes.get(id)?;
    let snapshot = processes::snapshot(&state.config.cwd)
        .await
        .unwrap_or_default();
    let index = build_catalog_index(&state.catalog());
    let manifests = manifest_map(state);
    let screen = state
        .panes
        .screen(id, MAX_SCREEN_LINES)
        .ok()
        .and_then(|value| {
            value
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let now = processes::now_ms();
    let mut pending = HashMap::new();
    let patch = build_patch(
        &pane,
        &snapshot,
        &index,
        &manifests,
        &screen,
        &mut pending,
        true,
        now,
    );
    if !patch.is_empty() {
        state.panes.update_runtime_if_process(
            id,
            pane["processGeneration"].as_u64().unwrap_or(0),
            pane["createdAt"].as_u64().unwrap_or(0),
            &Value::Object(patch),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::build_catalog_index;

    #[test]
    fn program_status_overrides_identity_and_status_when_app_matches() {
        let pane = json!({
            "id": "p1",
            "running": true,
            "title": "Shell",
            "status": "idle",
            "statusSource": "shell",
            "agent": null,
            "programStatus": {
                "state": "working",
                "app": "claude",
                "kind": null,
                "progress": 50,
                "title": null,
                "message": "reading files",
                "updatedAt": 1000
            },
            "programStatusChildren": []
        });
        let index = build_catalog_index(&json!({
            "adapters": [{"id": "claude", "name": "Claude", "command": "claude"}]
        }));
        let mut pending = HashMap::new();
        let patch = build_patch(
            &pane,
            &ProcessMap::new(),
            &index,
            &HashMap::new(),
            "",
            &mut pending,
            false,
            1000,
        );
        assert_eq!(patch["agent"]["id"], "claude");
        assert_eq!(patch["agent"]["source"], "program-status");
        assert_eq!(patch["agent"]["via"], "osc7501");
        assert_eq!(patch["status"], "working");
        assert_eq!(patch["statusSource"], "program-status");
        assert_eq!(patch["statusVisible"], true);
        assert_eq!(patch["statusMessage"], "reading files");
    }
}
