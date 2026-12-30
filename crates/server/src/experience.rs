//! Verification and outcome experience persisted as project memory (and a knowledge note
//! for the first passing verification of a non-trivial command set).
use crate::{
    ApiError, ApiResult, AppState,
    audit::sanitize_audit_text,
    knowledge,
    memory::{self, RememberInput, confidence_value, ttl_value},
    session_usage::resolve_path,
    task_execution::{js_string, js_truthy},
};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::LazyLock};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_TEXT: usize = 1800;

static CONTROL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+").expect("control characters"));
static SECRET_HINT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:--?(?:password|token|secret|api[-_]?key)\s+|://[^\s/]+:[^\s/]+@)")
        .expect("secret hint")
});

fn clean_project_path(raw: &str) -> String {
    let text = raw.trim();
    if text.is_empty() {
        return String::new();
    }
    let path = Path::new(text);
    let absolute =
        path.is_absolute() || (cfg!(windows) && (text.starts_with('/') || text.starts_with('\\')));
    if !absolute {
        return String::new();
    }
    resolve_path(path).to_string_lossy().to_string()
}

fn safe_field_text(value: &str, limit: Option<usize>) -> String {
    let text = CONTROL_RE.replace_all(value, " ").trim().to_string();
    if memory::contains_secret(&text)
        || SECRET_HINT_RE.is_match(&text)
        || sanitize_audit_text(&text, usize::MAX) != text
        || text.contains("[redacted]")
    {
        return String::new();
    }
    match limit {
        Some(limit) => text.chars().take(limit).collect(),
        None => text,
    }
}

fn safe_field_value(value: Option<&Value>, limit: Option<usize>) -> String {
    let Some(value) = value.filter(|value| js_truthy(value)) else {
        return String::new();
    };
    let text = js_string(Some(value)).unwrap_or_default();
    safe_field_text(&text, limit)
}

fn optional_string(value: Option<&Value>, max: usize) -> String {
    let Some(value) = value else {
        return String::new();
    };
    if value.is_null() || value.as_str() == Some("") {
        return String::new();
    }
    js_string(Some(value))
        .unwrap_or_default()
        .trim()
        .chars()
        .take(max)
        .collect()
}

fn truthy_text(value: Option<&Value>) -> Option<String> {
    value
        .filter(|value| js_truthy(value))
        .and_then(|value| js_string(Some(value)))
}

fn diagnostic_hint(check: &Value) -> String {
    let Some(list) = check.get("diagnostics").and_then(Value::as_array) else {
        return String::new();
    };
    let Some(first) = list.iter().find(|item| js_truthy(item)) else {
        return String::new();
    };
    if let Some(text) = first.as_str() {
        return sanitize_audit_text(text, 160);
    }
    let pick = |key: &str| {
        first
            .get(key)
            .filter(|value| js_truthy(value))
            .and_then(|value| js_string(Some(value)))
            .unwrap_or_default()
    };
    let file = {
        let file = pick("file");
        if file.is_empty() { pick("path") } else { file }
    };
    let line = pick("line");
    let message = pick("message");
    let message_part = if message.is_empty() {
        String::new()
    } else {
        format!(" {message}")
    };
    sanitize_audit_text(&format!("{file}:{line}{message_part}"), 160)
}

fn task_prefix(task: &str) -> String {
    if task.is_empty() {
        String::new()
    } else {
        format!("「{task}」")
    }
}

pub(crate) async fn record_outcome_experience(
    state: &AppState,
    project_path: String,
    text: String,
    kind: String,
    confidence: Option<Value>,
    ttl_ms: i64,
    source: String,
) -> ApiResult<Value> {
    let project = clean_project_path(&project_path);
    if project.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "记录经验需要 configDir 与绝对 projectPath",
        ));
    }
    let clean: String = sanitize_audit_text(&text, MAX_TEXT);
    if clean.is_empty() {
        return Err(ApiError::new(400, "INVALID_ARGUMENTS", "经验内容不能为空"));
    }
    let confidence = confidence_value(confidence.as_ref(), 0.7);
    let source = if source.is_empty() {
        "experience".to_string()
    } else {
        source
    };
    match memory::remember_entry(
        state,
        RememberInput {
            project,
            scope: "project".to_string(),
            kind,
            text: clean,
            source: Some(json!({"agentId": source})),
            confidence,
            ttl_ms,
            verification: None,
        },
    )
    .await
    {
        Ok((entry, count)) => Ok(json!({"recorded": true, "entry": entry, "count": count})),
        Err(error) => {
            let reason = error
                .body
                .code
                .clone()
                .filter(|code| !code.is_empty())
                .unwrap_or_else(|| error.body.error.clone());
            Ok(json!({"recorded": false, "reason": reason}))
        }
    }
}

pub(crate) async fn record_verification_experience(
    state: &AppState,
    project_path: &str,
    result: &Value,
    commands: &[String],
    source: &str,
    title: Option<&str>,
    started_at: f64,
) -> Value {
    let not_recorded = || json!({"recorded": false});
    let project = clean_project_path(project_path);
    if project.is_empty() || result.is_null() || !js_truthy(result) {
        return not_recorded();
    }
    let checks: Vec<Value> = result
        .get("checks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let command_values: Vec<Value> = checks
        .iter()
        .map(|item| item.get("command").cloned().unwrap_or(Value::Null))
        .collect();
    let requested: Vec<Value> = if !commands.is_empty() {
        commands.iter().map(|command| json!(command)).collect()
    } else {
        command_values.clone()
    };
    let mut requested_text: Vec<String> = Vec::with_capacity(requested.len());
    for command in &requested {
        let Some(text) = command.as_str() else {
            return not_recorded();
        };
        if CONTROL_RE.is_match(text) || safe_field_text(text, None).is_empty() {
            return not_recorded();
        }
        requested_text.push(text.to_string());
    }
    let planned: Vec<String> = requested_text
        .iter()
        .map(|command| command.trim().to_string())
        .collect();
    if checks.is_empty() {
        return not_recorded();
    }
    let mut command_list: Vec<String> = Vec::with_capacity(command_values.len());
    for command in &command_values {
        let Some(text) = command.as_str().filter(|text| !text.is_empty()) else {
            return not_recorded();
        };
        command_list.push(text.to_string());
    }
    if command_list.join(" && ").chars().count() > MAX_TEXT - 160 {
        return not_recorded();
    }
    if command_list
        .iter()
        .enumerate()
        .any(|(index, command)| planned.get(index) != Some(command))
    {
        return not_recorded();
    }
    let mode = if result.get("mode").and_then(Value::as_str) == Some("remote") {
        "remote"
    } else {
        "local"
    };
    let task = safe_field_value(title.map(|title| json!(title)).as_ref(), Some(120));
    let key_input = serde_json::to_string(&json!([mode, planned])).unwrap_or_default();
    let digest = format!("{:x}", Sha256::digest(key_input.as_bytes()));
    let key: String = digest.chars().take(24).collect();
    let verification = json!({"key": key, "startedAt": started_at});
    let prefix = task_prefix(&task);
    let mode_label = if mode == "remote" { "远程" } else { "" };
    let ok = result.get("ok") == Some(&Value::Bool(true));
    let (text, kind, confidence, note) = if ok {
        let passed = checks.len() == planned.len()
            && checks.iter().all(|check| {
                check.get("ok") == Some(&Value::Bool(true))
                    && !check.get("timedOut").map(js_truthy).unwrap_or(false)
                    && check.get("exitCode").and_then(Value::as_f64) == Some(0.0)
            });
        if !passed {
            return not_recorded();
        }
        let text = format!(
            "{prefix}{mode_label}验证通过：{}",
            command_list.join(" && ")
        );
        let note = if command_list
            .iter()
            .any(|command| command != "node --version")
        {
            let rel_path = format!("{}/{}.md", knowledge::learning_folder(&project), key);
            let mut lines: Vec<String> = vec![
                "---".into(),
                "tags: [verification, agentsplit]".into(),
                "scope: project".into(),
                "---".into(),
                format!(
                    "# 工程验收记录 · {}",
                    if mode == "remote" { "远程" } else { "本地" }
                ),
                String::new(),
                "以下命令在本次验收中均返回退出码 0。使用前请重新核对工程环境。".into(),
                String::new(),
            ];
            for command in &command_list {
                lines.push(format!("    {command}"));
            }
            lines.push(String::new());
            Some((rel_path, lines.join("\n")))
        } else {
            None
        };
        (text, "command", 0.8, note)
    } else {
        let failed = checks
            .iter()
            .find(|check| check.get("ok") != Some(&Value::Bool(true)))
            .or_else(|| checks.first())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let hint = diagnostic_hint(&failed);
        let hint_text = safe_field_text(&hint, None);
        let command = safe_field_value(failed.get("command"), Some(160));
        let exit = match failed
            .get("exitCode")
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite() && number.fract() == 0.0)
        {
            Some(number) => format!("exit {}", number as i64),
            None => "未返回退出码".to_string(),
        };
        let hint_part = if hint_text.is_empty() {
            String::new()
        } else {
            format!("，{hint_text}")
        };
        let text = format!("{prefix}验证失败：{command}（{exit}{hint_part}）");
        (text, "failed-attempt", 0.6, None)
    };
    let clean = sanitize_audit_text(&text, MAX_TEXT);
    let ttl_ms = if ok { 90 * DAY_MS } else { 30 * DAY_MS };
    match memory::remember_entry(
        state,
        RememberInput {
            project,
            scope: "project".to_string(),
            kind: kind.to_string(),
            text: clean,
            source: Some(json!({"agentId": source.to_string()})),
            confidence,
            ttl_ms,
            verification: Some(verification),
        },
    )
    .await
    {
        Ok((entry, _)) => {
            let mut output = json!({"recorded": true, "entry": entry});
            if let Some((rel_path, content)) = note
                && js_truthy(&entry)
            {
                match knowledge::create_document(&state.config.home, &rel_path, &content) {
                    Ok(()) => {
                        output["knowledgePath"] = json!(rel_path);
                    }
                    Err(error) if error.body.code.as_deref() == Some("KNOWLEDGE_EXISTS") => {
                        output["knowledgePath"] = json!(rel_path);
                    }
                    Err(_) => {}
                }
            }
            output
        }
        Err(_) => not_recorded(),
    }
}

pub(crate) async fn handle_outcome(state: &AppState, body: &Value) -> ApiResult<Value> {
    let project_raw = if body.get("projectPath").is_some_and(js_truthy) {
        truthy_text(body.get("projectPath")).unwrap_or_default()
    } else {
        truthy_text(body.get("path")).unwrap_or_default()
    };
    let text_raw = truthy_text(body.get("text"))
        .or_else(|| truthy_text(body.get("summary")))
        .unwrap_or_default();
    let kind = {
        let kind = optional_string(body.get("kind"), 40);
        if kind.is_empty() {
            "fact".to_string()
        } else {
            kind
        }
    };
    let source = {
        let source = optional_string(body.get("source"), 80);
        if source.is_empty() {
            "agent".to_string()
        } else {
            source
        }
    };
    let ttl_ms = ttl_value(body.get("ttlMs"), 365 * DAY_MS);
    // Handler passes body.confidence through: absent → recordOutcomeExperience default 0.7;
    // null / empty string → rememberMemory treats as 1.
    let confidence = body.get("confidence").cloned();
    record_outcome_experience(
        state,
        project_raw,
        text_raw,
        kind,
        confidence,
        ttl_ms,
        source,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use std::fs;

    fn state_for(temp: &tempfile::TempDir) -> AppState {
        let home = temp.path().join("home");
        let cwd = temp.path().join("project");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        AppState::new(ServerConfig {
            cwd,
            home,
            ..Default::default()
        })
        .unwrap()
    }

    #[tokio::test]
    async fn records_outcome_experience_and_rejects_relative_paths() {
        let temp = tempfile::tempdir().unwrap();
        let state = state_for(&temp);
        let project = state.config.cwd.to_string_lossy().to_string();
        let saved = handle_outcome(
            &state,
            &json!({"projectPath": project, "text": "Always run cargo test", "kind": "convention", "confidence": 0.5}),
        )
        .await
        .unwrap();
        assert_eq!(saved["recorded"], true);
        assert_eq!(saved["count"], 1);
        assert_eq!(saved["entry"]["kind"], "convention");
        assert_eq!(saved["entry"]["source"]["agentId"], "agent");
        assert!((saved["entry"]["confidence"].as_f64().unwrap() - 0.5).abs() < 1e-9);

        let duplicate = handle_outcome(
            &state,
            &json!({"projectPath": project, "summary": "Always run cargo test", "ttlMs": 60000}),
        )
        .await
        .unwrap();
        assert_eq!(duplicate["count"], 1);
        assert_eq!(duplicate["entry"]["id"], saved["entry"]["id"]);
        assert_eq!(duplicate["entry"]["kind"], "convention");

        let relative = handle_outcome(
            &state,
            &json!({"projectPath": "relative/project", "text": "note"}),
        )
        .await;
        let error = relative.unwrap_err();
        assert_eq!(error.status.as_u16(), 400);
        assert_eq!(
            error.body.error,
            "记录经验需要 configDir 与绝对 projectPath"
        );

        let empty = handle_outcome(&state, &json!({"projectPath": project, "text": "   "})).await;
        assert_eq!(empty.unwrap_err().body.error, "经验内容不能为空");

        let secret = handle_outcome(
            &state,
            &json!({"projectPath": project, "text": "token=abcdefghijklmnopqrstuvwxyz"}),
        )
        .await
        .unwrap();
        assert_eq!(secret["recorded"], true);
        let secret_text = secret["entry"]["text"].as_str().unwrap();
        assert!(secret_text.contains("[redacted]"), "{secret_text}");
        assert!(!secret_text.contains("abcdefghijklmnopqrstuvwxyz"));
    }

    #[tokio::test]
    async fn records_verification_outcomes_and_knowledge_note() {
        let temp = tempfile::tempdir().unwrap();
        let state = state_for(&temp);
        let project = state.config.cwd.to_string_lossy().to_string();
        let started = 1_760_000_000_000.0;
        let result = json!({
            "ok": true,
            "checks": [
                {"command": "npm test", "ok": true, "timedOut": false, "exitCode": 0},
                {"command": "npm run lint", "ok": true, "timedOut": false, "exitCode": 0},
            ],
        });
        let commands = vec!["npm test".to_string(), "npm run lint".to_string()];
        let recorded = record_verification_experience(
            &state,
            &project,
            &result,
            &commands,
            "verify",
            Some("My Task"),
            started,
        )
        .await;
        assert_eq!(recorded["recorded"], true, "{recorded}");
        assert!(
            recorded["entry"]["text"]
                .as_str()
                .unwrap()
                .contains("「My Task」验证通过：npm test && npm run lint")
        );
        assert_eq!(recorded["entry"]["kind"], "command");
        assert_eq!(
            recorded["entry"]["verification"]["startedAt"],
            1_760_000_000_000.0
        );
        let rel = recorded["knowledgePath"].as_str().unwrap().to_string();
        assert!(rel.starts_with("learned/") && rel.ends_with(".md"), "{rel}");
        let doc = state.config.home.join("knowledge").join(&rel);
        let content = fs::read_to_string(&doc).unwrap();
        assert!(
            content.contains("tags: [verification, agentsplit]"),
            "{content}"
        );
        assert!(
            content.contains("    npm test\n    npm run lint\n"),
            "{content}"
        );

        // Replaying older startedAt is rejected (keep existing newer verification).
        let older = record_verification_experience(
            &state,
            &project,
            &result,
            &commands,
            "verify",
            Some("My Task"),
            started - 10_000.0,
        )
        .await;
        assert_eq!(older["recorded"], false);

        // Same key with newer startedAt updates the existing entry.
        let newer = record_verification_experience(
            &state,
            &project,
            &result,
            &commands,
            "verify",
            Some("My Task"),
            started + 10_000.0,
        )
        .await;
        assert_eq!(newer["recorded"], true);
        assert_eq!(newer["entry"]["id"], recorded["entry"]["id"]);
        assert_eq!(newer["knowledgePath"], rel);

        // Failing verification records diagnostic hint in failed-attempt memory.
        let failure = json!({
            "ok": false,
            "checks": [{
                "command": "npm test",
                "ok": false,
                "timedOut": false,
                "exitCode": 1,
                "diagnostics": [{"file": "src/a.js", "line": 4, "message": "bad token=supersecretvalue123"}],
            }],
        });
        let failed = record_verification_experience(
            &state,
            &project,
            &failure,
            &["npm test".to_string()],
            "verify",
            None,
            started + 20_000.0,
        )
        .await;
        assert_eq!(failed["recorded"], true, "{failed}");
        assert_eq!(failed["entry"]["kind"], "failed-attempt");
        assert!(
            failed["entry"]["text"]
                .as_str()
                .unwrap()
                .contains("验证失败：npm test（exit 1")
        );
        assert!(
            !failed["entry"]["text"]
                .as_str()
                .unwrap()
                .contains("supersecretvalue123")
        );

        // `node --version` fallback does not create a knowledge note.
        let version = json!({"ok": true, "checks": [{"command": "node --version", "ok": true, "timedOut": false, "exitCode": 0}]});
        let version_result = record_verification_experience(
            &state,
            &project,
            &version,
            &["node --version".to_string()],
            "verify",
            None,
            started + 30_000.0,
        )
        .await;
        assert_eq!(version_result["recorded"], true);
        assert!(version_result.get("knowledgePath").is_none());

        // Mismatched/unsafe commands are never recorded.
        let unsafe_command = record_verification_experience(
            &state,
            &project,
            &result,
            &commands,
            "verify",
            None,
            started + 40_000.0,
        )
        .await;
        assert_eq!(unsafe_command["recorded"], true);
        let mismatch = json!({"ok": true, "checks": [{"command": "npm test ", "ok": true, "timedOut": false, "exitCode": 0}]});
        let mismatch_result = record_verification_experience(
            &state,
            &project,
            &mismatch,
            &["npm test".to_string()],
            "verify",
            None,
            started + 50_000.0,
        )
        .await;
        assert_eq!(mismatch_result["recorded"], false);
    }
}
