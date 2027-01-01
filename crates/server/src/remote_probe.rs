//! Remote node probing, health parsing and `/api/remote-probe`.
//!
//! Legacy reference: `src/remote-probe.js` and the probe route in
//! `src/features/remote-exec.js`.
use crate::remote_command::assert_remote_executable;
use crate::remote_runtime::{get_remote_health, is_remote_health_fresh, set_remote_health};
use crate::remote_ssh::{RemoteRunner, classify_remote_outcome, run_remote_with};
use crate::remote_workspace_select::{matching_remote_workspaces, normalize_selector};
use crate::routes::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use futures_util::StreamExt;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, sync::LazyLock};

const DEFAULT_TIMEOUT_MS: u64 = 8000;
const PROBE_MAX_BYTES: usize = 64 * 1024;

static PROBE_SCRIPT: LazyLock<String> = LazyLock::new(|| {
    let tools = [
        "node",
        "npm",
        "python3",
        "pip3",
        "git",
        "cmake",
        "make",
        "gcc",
        "g++",
        "clang",
        "dotnet",
        "java",
        "go",
        "rustc",
        "cargo",
        "kicad-cli",
        "tar",
        "rsync",
        "curl",
        "bash",
    ];
    format!(
        r#"
printf 'hostname=%s\n' "$(hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown)"
printf 'kernel=%s\n' "$(uname -sr 2>/dev/null)"
printf 'cpus=%s\n' "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"
printf 'load=%s\n' "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
printf 'disk=%s\n' "$(df -Pk / 2>/dev/null | awk 'NR==2 {{print $4, $2}}')"
for c in {}; do p=$(command -v "$c" 2>/dev/null) && printf 'cap.%s=%s\n' "$c" "$p"; done
true
"#,
        tools.join(" ")
    )
});

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn truncate_utf16(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let mut used = 0;
    let mut output = String::new();
    for ch in text.chars() {
        let units = ch.len_utf16();
        if used + units > max {
            break;
        }
        used += units;
        output.push(ch);
    }
    output
}

fn json_number(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn parse_number(text: &str) -> f64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn parse_probe_output(stdout: &str) -> Map<String, Value> {
    let mut fields: HashMap<String, String> = HashMap::new();
    for line in stdout.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(index) = line.find('=') else {
            continue;
        };
        if index == 0 {
            continue;
        }
        let key = line[..index].trim().to_string();
        let value = line[index + 1..].trim().to_string();
        fields.insert(key, value);
    }
    let numbers = |key: &str| -> Vec<f64> {
        fields
            .get(key)
            .map(|value| {
                value
                    .split_whitespace()
                    .map(parse_number)
                    .filter(|value| value.is_finite())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    let load = numbers("load");
    let disk = numbers("disk");
    let disk_free_kb = disk
        .first()
        .copied()
        .filter(|value| *value != 0.0)
        .unwrap_or(0.0);
    let disk_total_kb = disk
        .get(1)
        .copied()
        .filter(|value| *value != 0.0)
        .unwrap_or(0.0);
    let mut capabilities = Map::new();
    for (key, value) in &fields {
        if let Some(name) = key.strip_prefix("cap.")
            && !value.is_empty()
        {
            capabilities.insert(name.to_string(), json!(truncate_utf16(value, 240)));
        }
    }
    let field = |key: &str| fields.get(key).map(String::as_str).unwrap_or("");
    let cpus = parse_number(field("cpus"));
    let mut output = Map::new();
    output.insert("hostname".into(), json!(field("hostname")));
    output.insert("capabilities".into(), Value::Object(capabilities));
    output.insert("kernel".into(), json!(field("kernel")));
    output.insert(
        "cpus".into(),
        if cpus.is_finite() && cpus != 0.0 {
            json_number(cpus)
        } else {
            Value::Null
        },
    );
    output.insert(
        "load1".into(),
        load.first()
            .map_or(Value::Null, |value| json_number(*value)),
    );
    output.insert(
        "load5".into(),
        load.get(1).map_or(Value::Null, |value| json_number(*value)),
    );
    output.insert(
        "load15".into(),
        load.get(2).map_or(Value::Null, |value| json_number(*value)),
    );
    output.insert(
        "diskFreeBytes".into(),
        if disk_free_kb > 0.0 {
            json_number(disk_free_kb * 1024.0)
        } else {
            Value::Null
        },
    );
    output.insert(
        "diskTotalBytes".into(),
        if disk_total_kb > 0.0 {
            json_number(disk_total_kb * 1024.0)
        } else {
            Value::Null
        },
    );
    output.insert(
        "diskFreePct".into(),
        if disk_total_kb > 0.0 {
            json_number((disk_free_kb / disk_total_kb * 1000.0).round() / 10.0)
        } else {
            Value::Null
        },
    );
    output
}

fn emit_node_unhealthy(
    automation_hook: &crate::automation::EventSink,
    workspace: &Value,
    health: &Value,
) {
    let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
    let mut event = Map::new();
    event.insert("type".into(), json!("remote.node.unhealthy"));
    event.insert(
        "id".into(),
        json!(format!("node:{id}:{}", now_ms() / 300_000)),
    );
    event.insert("workspaceId".into(), json!(id));
    if let Some(role) = workspace
        .get("role")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        event.insert("role".into(), json!(role));
    }
    event.insert("status".into(), json!("unhealthy"));
    event.insert(
        "payload".into(),
        json!({
            "name": workspace.get("name").cloned().unwrap_or(Value::Null),
            "error": health.get("error").cloned().unwrap_or(json!("")),
            "failureKind": health.get("failureKind").cloned().unwrap_or(json!("ssh")),
            "latencyMs": health.get("latencyMs").cloned().unwrap_or(Value::Null),
        }),
    );
    automation_hook(Value::Object(event));
}

/// Probe one remote workspace and optionally emit a dedupe-keyed unhealthy event.
///
/// Legacy reference: `src/remote-probe.js` probeRemoteWorkspace().
pub(crate) async fn probe_remote_workspace(
    workspace: &Value,
    env: &HashMap<String, String>,
    timeout_ms: u64,
    force: bool,
    record: bool,
    runner: &RemoteRunner<'_>,
    automation_hook: Option<crate::automation::EventSink>,
) -> ApiResult<Value> {
    let Some(id) = workspace
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return Err(error(400, "INVALID_ARGUMENTS", "缺少远程工作区"));
    };
    let Some(remote) = workspace.get("remote").filter(|value| value.is_object()) else {
        return Err(error(400, "INVALID_ARGUMENTS", "缺少远程工作区"));
    };
    if !force {
        let cached = get_remote_health(id);
        if is_remote_health_fresh(&cached) {
            let mut result = cached.as_object().cloned().unwrap_or_default();
            result.insert("cached".into(), json!(true));
            return Ok(Value::Object(result));
        }
    }
    assert_remote_executable(workspace)?;
    let started = now_ms();
    let result = run_remote_with(
        runner,
        remote,
        PROBE_SCRIPT.as_str(),
        env,
        None,
        timeout_ms,
        PROBE_MAX_BYTES,
    )
    .await;
    let latency_ms = (now_ms() - started).max(0);
    if result.ok {
        let mut health = Map::new();
        health.insert("status".into(), json!("healthy"));
        health.insert("latencyMs".into(), json!(latency_ms));
        for (key, value) in parse_probe_output(&result.stdout) {
            health.insert(key, value);
        }
        let health = Value::Object(health);
        if record {
            Ok(set_remote_health(id, &health))
        } else {
            let mut value = health.as_object().cloned().unwrap_or_default();
            value.insert("checkedAt".into(), json!(now_ms()));
            value.insert("stale".into(), json!(false));
            Ok(Value::Object(value))
        }
    } else {
        let failure_kind = classify_remote_outcome(&result);
        let raw_error = if !result.stderr.is_empty() {
            result.stderr.as_str()
        } else if !result.message.is_empty() {
            result.message.as_str()
        } else {
            "probe failed"
        };
        let health = json!({
            "status": "unhealthy",
            "latencyMs": latency_ms,
            "error": truncate_utf16(raw_error.trim(), 240),
            "failureKind": failure_kind,
        });
        if record && let Some(hook) = &automation_hook {
            emit_node_unhealthy(hook, workspace, &health);
        }
        if record {
            Ok(set_remote_health(id, &health))
        } else {
            let mut value = health.as_object().cloned().unwrap_or_default();
            value.insert("checkedAt".into(), json!(now_ms()));
            value.insert("stale".into(), json!(false));
            Ok(Value::Object(value))
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn probe_remote_workspaces(
    workspaces: &[Value],
    env: &HashMap<String, String>,
    timeout_ms: u64,
    force: bool,
    record: bool,
    concurrency: usize,
    runner: &RemoteRunner<'_>,
    automation_hook: Option<crate::automation::EventSink>,
) -> Vec<Value> {
    let list: Vec<Value> = workspaces
        .iter()
        .filter(|workspace| {
            matches!(
                workspace
                    .get("remote")
                    .and_then(|remote| remote.get("kind"))
                    .and_then(Value::as_str),
                Some("ssh" | "docker")
            )
        })
        .cloned()
        .collect();
    let workers = concurrency.max(1).min(list.len().max(1));
    let results: Vec<(usize, Value)> = futures_util::stream::iter(list.into_iter().enumerate())
        .map(|(index, workspace)| {
            let automation_hook = automation_hook.clone();
            async move {
                let health = match probe_remote_workspace(
                    &workspace,
                    env,
                    timeout_ms,
                    force,
                    record,
                    runner,
                    automation_hook,
                )
                .await
                {
                    Ok(health) => health,
                    Err(failure) => {
                        let message = failure.body.error.clone();
                        let code = failure.body.code.clone().unwrap_or_else(|| "probe".into());
                        let mut health = json!({
                            "status": "unhealthy",
                            "latencyMs": Value::Null,
                            "error": truncate_utf16(&message, 240),
                            "failureKind": code,
                        });
                        if record {
                            let id = workspace.get("id").and_then(Value::as_str).unwrap_or("");
                            let stored = set_remote_health(
                                id,
                                &json!({
                                    "status": "unhealthy",
                                    "error": message,
                                    "failureKind": code,
                                }),
                            );
                            if let (Some(target), Some(stored)) =
                                (health.as_object_mut(), stored.as_object())
                            {
                                for (key, value) in stored {
                                    target.insert(key.clone(), value.clone());
                                }
                            }
                        }
                        health
                    }
                };
                let mut entry = Map::new();
                entry.insert(
                    "workspaceId".into(),
                    workspace.get("id").cloned().unwrap_or(Value::Null),
                );
                entry.insert(
                    "name".into(),
                    workspace.get("name").cloned().unwrap_or(Value::Null),
                );
                if let Some(role) = workspace.get("role").filter(|value| match value {
                    Value::String(text) => !text.is_empty(),
                    Value::Null => false,
                    _ => true,
                }) {
                    entry.insert("role".into(), role.clone());
                }
                entry.insert("health".into(), health);
                (index, Value::Object(entry))
            }
        })
        .buffer_unordered(workers)
        .collect()
        .await;
    let mut ordered = results;
    ordered.sort_by_key(|(index, _)| *index);
    ordered.into_iter().map(|(_, item)| item).collect()
}

fn query_selector(query: &Query) -> (Option<String>, Option<String>, Option<String>) {
    let value = |key: &str| query.get(key).filter(|text| !text.is_empty()).cloned();
    (value("workspaceId"), value("role"), value("name"))
}

async fn handle_with_runner(
    state: &AppState,
    query: &Query,
    env: &HashMap<String, String>,
    runner: &RemoteRunner<'_>,
) -> ApiResult<Output> {
    if state.config.home.as_os_str().is_empty() {
        return Err(error(
            503,
            "INVALID_ARGUMENTS",
            "未配置数据目录，无法读取远程工作区",
        ));
    }
    let data = crate::remote_workspaces::read_workspace_data(state)?;
    let workspaces: Vec<Value> = data
        .get("workspaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (raw_workspace_id, raw_role, raw_name) = query_selector(query);
    let has_selector = raw_workspace_id.is_some() || raw_role.is_some() || raw_name.is_some();
    let targets = if has_selector {
        let workspace_id_value = raw_workspace_id.map(Value::String);
        let role_value = raw_role.map(Value::String);
        let name_value = raw_name.map(Value::String);
        let selector = normalize_selector(
            workspace_id_value.as_ref(),
            role_value.as_ref(),
            name_value.as_ref(),
        )?;
        let matches = matching_remote_workspaces(&workspaces, &selector)?;
        if matches.is_empty() {
            return Err(error(
                404,
                "REMOTE_WORKSPACE_NOT_FOUND",
                "未找到匹配的远程工作区；请先调用 remote_workspaces(action=\"list\")",
            ));
        }
        matches
    } else {
        workspaces
    };
    if targets.is_empty() {
        return Ok(ok(json!({
            "ok": true,
            "probedAt": now_ms(),
            "results": [],
        })));
    }
    let force = query
        .get("refresh")
        .map(|value| value != "0")
        .unwrap_or(true);
    let timeout = match query.get("timeoutMs") {
        None => DEFAULT_TIMEOUT_MS,
        Some(value) if value.is_empty() => DEFAULT_TIMEOUT_MS,
        Some(value) => {
            let parsed = parse_number(value);
            if parsed.is_finite() && parsed.fract() == 0.0 {
                parsed.clamp(1000.0, 30000.0) as u64
            } else {
                DEFAULT_TIMEOUT_MS
            }
        }
    };
    let results = probe_remote_workspaces(
        &targets,
        env,
        timeout,
        force,
        true,
        6,
        runner,
        Some(crate::automation::event_sink(state)),
    )
    .await;
    Ok(ok(json!({
        "ok": true,
        "probedAt": now_ms(),
        "results": results,
    })))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
) -> Option<ApiResult<Output>> {
    if path != "/api/remote-probe" {
        return None;
    }
    if *method != Method::GET {
        return Some(Err(error(405, "METHOD_NOT_ALLOWED", "不支持的请求方法")));
    }
    let env: HashMap<String, String> = std::env::vars().collect();
    Some(handle_with_runner(state, query, &env, &RemoteRunner::Default).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use crate::remote_runtime::{get_remote_health, lock_test_runtime, reset_remote_runtime};
    use crate::remote_ssh::RemoteOutcome;
    use crate::remote_workspace_select::WorkspaceSelector;
    use axum::Json;
    use std::fs;

    fn test_state(temp: &tempfile::TempDir, workspaces: Value) -> AppState {
        let project = temp.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        fs::write(
            home.join("remote-workspaces.json"),
            serde_json::to_vec(&json!({"version": 1, "revision": 1, "workspaces": workspaces}))
                .unwrap(),
        )
        .unwrap();
        let config = ServerConfig {
            cwd: project,
            home,
            ..ServerConfig::default()
        };
        AppState::new(config).unwrap()
    }

    fn workspace(id: &str, name: &str, role: Value, remote: Value) -> Value {
        let mut map = Map::new();
        map.insert("id".into(), json!(id));
        map.insert("name".into(), json!(name));
        if !role.is_null() {
            map.insert("role".into(), role);
        }
        map.insert("remote".into(), remote);
        Value::Object(map)
    }

    fn ssh_workspace(id: &str, name: &str, role: Value) -> Value {
        workspace(
            id,
            name,
            role,
            json!({"kind": "ssh", "host": "example.com", "user": "deploy", "port": null, "identityFile": ""}),
        )
    }

    fn ok_outcome(stdout: &str) -> RemoteOutcome {
        RemoteOutcome {
            ok: true,
            code: Some(0),
            stdout: stdout.to_string(),
            stderr: String::new(),
            message: String::new(),
            too_large: false,
            timed_out: false,
            stdout_bytes: Vec::new(),
        }
    }

    fn failure_outcome(
        code: Option<i32>,
        stdout: &str,
        stderr: &str,
        too_large: bool,
    ) -> RemoteOutcome {
        RemoteOutcome {
            ok: false,
            code,
            stdout: stdout.to_string(),
            stderr: stderr.to_string(),
            message: "Command failed".into(),
            too_large,
            timed_out: false,
            stdout_bytes: Vec::new(),
        }
    }

    fn query(pairs: &[(&str, &str)]) -> Query {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    async fn call_with<F>(state: &AppState, query: &Query, runner: &F) -> ApiResult<Value>
    where
        F: Fn(&Value, &str, Option<&str>, u64, usize) -> RemoteOutcome + Sync,
    {
        let env = HashMap::new();
        let runner = RemoteRunner::Fake(runner);
        handle_with_runner(state, query, &env, &runner)
            .await
            .map(|(_, Json(value))| value)
    }

    #[test]
    fn parses_probe_output_fields_capabilities_and_disk() {
        let parsed = parse_probe_output(
            "hostname=devbox\nkernel=Linux 6.8\ncpus=8\nload=0.10 0.20 0.30\ndisk=1048576 2097152\ncap.node=/usr/bin/node\ncap.git=/usr/bin/git\ncap.empty=\n",
        );
        assert_eq!(parsed["hostname"], "devbox");
        assert_eq!(parsed["kernel"], "Linux 6.8");
        assert_eq!(parsed["cpus"], 8);
        assert_eq!(parsed["load1"], 0.1);
        assert_eq!(parsed["load5"], 0.2);
        assert_eq!(parsed["load15"], 0.3);
        assert_eq!(parsed["diskFreeBytes"], 1073741824i64);
        assert_eq!(parsed["diskTotalBytes"], 2147483648i64);
        assert_eq!(parsed["diskFreePct"], 50);
        assert_eq!(parsed["capabilities"]["node"], "/usr/bin/node");
        assert!(parsed["capabilities"].get("empty").is_none());
    }

    #[tokio::test]
    async fn probes_workspaces_records_health_and_uses_cache() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(
            &temp,
            json!([
                ssh_workspace("rw_a", "A", json!("build")),
                workspace(
                    "rw_b",
                    "B",
                    json!("build"),
                    json!({"kind": "docker", "container": "box", "shell": "/bin/bash", "user": "", "workdir": ""})
                )
            ]),
        );
        let calls = std::sync::Mutex::new(Vec::new());
        let runner =
            |remote: &Value, script: &str, _input: Option<&str>, timeout: u64, max: usize| {
                calls.lock().unwrap().push((
                    remote["kind"].as_str().unwrap().to_string(),
                    script.to_string(),
                    timeout,
                    max,
                ));
                if remote["kind"] == "ssh" {
                    ok_outcome("hostname=devbox\ncpus=4\nload=0.5 0.25\ncap.node=/usr/bin/node\n")
                } else {
                    failure_outcome(None, "", "permission denied (publickey)", false)
                }
            };
        let listed = call_with(&state, &query(&[]), &runner).await.unwrap();
        assert_eq!(listed["ok"], true);
        assert!(listed["probedAt"].as_i64().unwrap() > 0);
        let results = listed["results"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0]["workspaceId"], "rw_a");
        assert_eq!(results[0]["name"], "A");
        assert_eq!(results[0]["role"], "build");
        assert_eq!(results[0]["health"]["status"], "healthy");
        assert_eq!(results[0]["health"]["hostname"], "devbox");
        assert_eq!(results[0]["health"]["cpus"], 4);
        assert_eq!(results[0]["health"]["load1"], 0.5);
        assert_eq!(results[0]["health"]["load15"], 0);
        assert_eq!(results[0]["health"]["stale"], false);
        assert_eq!(results[1]["health"]["status"], "unhealthy");
        assert_eq!(results[1]["health"]["failureKind"], "auth");
        assert_eq!(
            results[1]["health"]["error"],
            "permission denied (publickey)"
        );
        {
            let captured = calls.lock().unwrap();
            assert_eq!(captured[0].0, "ssh");
            assert_eq!(captured[0].2, 8000);
            assert_eq!(captured[0].3, PROBE_MAX_BYTES);
            assert_eq!(captured[1].0, "docker");
        }
        assert_eq!(get_remote_health("rw_a")["status"], "healthy");
        assert_eq!(get_remote_health("rw_b")["status"], "unhealthy");

        let cached = call_with(
            &state,
            &query(&[("workspaceId", "rw_a"), ("refresh", "0")]),
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(cached["results"].as_array().unwrap().len(), 1);
        assert_eq!(cached["results"][0]["health"]["cached"], true);
        assert_eq!(calls.lock().unwrap().len(), 2);

        let refreshed = call_with(
            &state,
            &query(&[("workspaceId", "rw_a"), ("refresh", "0")]),
            &runner,
        )
        .await
        .unwrap();
        assert_eq!(refreshed["results"][0]["health"]["cached"], true);
        reset_remote_runtime();
    }

    #[tokio::test]
    async fn filters_selector_validates_and_surfaces_probe_errors() {
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let temp = tempfile::tempdir().unwrap();
        let state = test_state(
            &temp,
            json!([
                ssh_workspace("rw_a", "Alpha", json!("build")),
                ssh_workspace("rw_b", "Beta", json!("test")),
                ssh_workspace("rw_c", "", Value::Null)
            ]),
        );
        let runner = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            ok_outcome("hostname=ok\n")
        };
        let selected = call_with(&state, &query(&[("role", " build ")]), &runner)
            .await
            .unwrap();
        assert_eq!(selected["results"].as_array().unwrap().len(), 1);
        assert_eq!(selected["results"][0]["workspaceId"], "rw_a");
        let missing = call_with(&state, &query(&[("role", "nope")]), &runner)
            .await
            .unwrap_err();
        assert_eq!(missing.status.as_u16(), 404);
        assert_eq!(
            missing.body.code.as_deref(),
            Some("REMOTE_WORKSPACE_NOT_FOUND")
        );
        let empty_selector = call_with(&state, &query(&[("role", "   ")]), &runner)
            .await
            .unwrap_err();
        assert_eq!(empty_selector.status.as_u16(), 400);
        assert_eq!(
            empty_selector.body.code.as_deref(),
            Some("INVALID_ARGUMENTS")
        );
        let too_long = call_with(&state, &query(&[("name", &"x".repeat(81))]), &runner)
            .await
            .unwrap_err();
        assert_eq!(too_long.status.as_u16(), 400);
        assert_eq!(too_long.body.error, "远程工作区选择参数过长");
        let empty_state = test_state(&temp, json!([]));
        let empty = call_with(&empty_state, &query(&[]), &runner).await.unwrap();
        assert_eq!(empty["results"], json!([]));
        reset_remote_runtime();
    }

    #[tokio::test]
    async fn select_remote_workspace_prefers_healthy_nodes_and_fails_over() {
        let home = tempfile::tempdir().unwrap();
        let state = test_state(&home, json!([]));
        let _guard = lock_test_runtime().await;
        reset_remote_runtime();
        let workspaces = vec![
            ssh_workspace("rw_a", "bad", json!("build")),
            ssh_workspace("rw_b", "good", json!("build")),
        ];
        let env = HashMap::new();
        let runner = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("should use cached health")
        };
        set_remote_health(
            "rw_a",
            &json!({"status": "unhealthy", "latencyMs": 50, "error": "connection refused", "failureKind": "network"}),
        );
        set_remote_health(
            "rw_b",
            &json!({"status": "healthy", "latencyMs": 120, "load1": 0.2}),
        );
        let selected = crate::remote_workspace_select::select_remote_workspace(
            &workspaces,
            &WorkspaceSelector {
                role: "build".into(),
                ..Default::default()
            },
            &env,
            Some(&state),
            8000,
            &RemoteRunner::Fake(&runner),
        )
        .await
        .unwrap();
        assert_eq!(selected["workspace"]["id"], "rw_b");
        assert_eq!(selected["selectedBy"], "failover");
        assert_eq!(selected["probed"], false);
        assert_eq!(selected["alternatives"].as_array().unwrap().len(), 0);
        set_remote_health(
            "rw_b",
            &json!({"status": "unhealthy", "latencyMs": 50, "error": "auth failed", "failureKind": "auth"}),
        );
        let all_down = crate::remote_workspace_select::select_remote_workspace(
            &workspaces,
            &WorkspaceSelector {
                role: "build".into(),
                ..Default::default()
            },
            env_placeholder(),
            Some(&state),
            8000,
            &RemoteRunner::Fake(&runner),
        )
        .await
        .unwrap_err();
        assert_eq!(all_down.status.as_u16(), 502);
        assert_eq!(
            all_down.body.code.as_deref(),
            Some("REMOTE_NODES_UNAVAILABLE")
        );
        let exact_runner = |_r: &Value, _s: &str, _i: Option<&str>, _t: u64, _m: usize| {
            panic!("exact matches must not probe")
        };
        let exact = crate::remote_workspace_select::select_remote_workspace(
            &workspaces,
            &WorkspaceSelector {
                workspace_id: "rw_a".into(),
                ..Default::default()
            },
            env_placeholder(),
            Some(&state),
            8000,
            &RemoteRunner::Fake(&exact_runner),
        )
        .await
        .unwrap();
        assert_eq!(exact["workspace"]["id"], "rw_a");
        assert_eq!(exact["selectedBy"], "exact");
        reset_remote_runtime();
    }

    fn env_placeholder() -> &'static HashMap<String, String> {
        static EMPTY: LazyLock<HashMap<String, String>> = LazyLock::new(HashMap::new);
        &EMPTY
    }
}
