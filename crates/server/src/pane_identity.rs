//! Runtime pane identity, manifest status and manual agent override evaluation.
use crate::AppState;
use crate::processes::{self, ProcessMap};
use crate::sessions::{
    CatalogIndex, build_catalog_index, detect_agent_from_signals, select_foreground_agent,
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

const IDLE_SETTLE_MS: u64 = 600;
const MAX_SCREEN_LINES: usize = 2000;

pub(crate) struct PendingIdle {
    rule: Value,
    visible: bool,
    deadline: u64,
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
        if let Some(manifest) = manifests.get(agent_id) {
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

pub(crate) async fn refresh_all_panes(
    state: &AppState,
    pending: &mut HashMap<String, PendingIdle>,
) {
    let panes = state.panes.list();
    let running: Vec<Value> = panes
        .into_iter()
        .filter(|pane| pane.get("running") == Some(&Value::Bool(true)))
        .collect();
    if running.is_empty() {
        pending.clear();
        return;
    }
    let snapshot = processes::snapshot(&state.config.cwd)
        .await
        .unwrap_or_default();
    let index = build_catalog_index(&state.catalog());
    let manifests = manifest_map(state);
    let now = processes::now_ms();
    let mut updates: Vec<(String, Value)> = Vec::new();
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
            updates.push((id.to_string(), Value::Object(patch)));
        }
    }
    for (id, patch) in updates {
        let _ = state.panes.update_runtime(&id, &patch);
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
        state.panes.update_runtime(id, &Value::Object(patch))?;
    }
    Ok(())
}
