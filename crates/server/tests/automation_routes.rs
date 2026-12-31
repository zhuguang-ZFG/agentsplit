use agentsplit_server::{AppState, SessionUsageEnv, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{fs, path::Path};
use tower::ServiceExt;

fn clean_path(path: &Path) -> String {
    let text = path.to_string_lossy().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

fn make_app(temp: &tempfile::TempDir) -> (Router, AppState, String, String) {
    let root = temp.path().join("project");
    fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let home = temp.path().join("home");
    let mut config = ServerConfig::default().with_token("writer".into());
    config.cwd = root.clone();
    config.home = home;
    config.port = 4310;
    config.session_usage_env = Some(SessionUsageEnv::for_home(temp.path().join("userhome")));
    let state = AppState::new(config).unwrap();
    (
        build_app(state.clone()),
        state,
        clean_path(&root),
        temp.path().join("home").to_string_lossy().to_string(),
    )
}

async fn request_raw(
    app: &Router,
    method: &str,
    path: &str,
    body: Value,
    mcp: bool,
) -> (u16, Value) {
    let mut builder = Request::builder()
        .uri(path)
        .method(method)
        .header("host", "127.0.0.1:4310")
        .header("authorization", "Bearer writer");
    if mcp {
        builder = builder.header("x-agentsplit-client", "mcp");
    }
    let res = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 4 * 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn request(app: &Router, method: &str, path: &str, body: Value) -> (u16, Value) {
    request_raw(app, method, path, body, false).await
}

fn notify_rule(name: &str) -> Value {
    json!({
        "name": name,
        "enabled": true,
        "trigger": {"type": "schedule", "cron": "* * * * *"},
        "actions": [{"type": "notify", "title": "hello", "body": "world"}]
    })
}

#[tokio::test]
async fn rules_crud_status_validation_and_mcp_guard() {
    let temp = tempfile::tempdir().unwrap();
    let (app, state, root, _home) = make_app(&temp);
    let _ = root;

    let (status, list) = request(&app, "GET", "/api/automation/rules", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(list["rules"], json!([]));
    assert_eq!(list["status"]["running"], true);
    assert_eq!(list["status"]["tickMs"], 15000);
    assert_eq!(list["status"]["actionTypes"].as_array().unwrap().len(), 5);
    assert_eq!(list["eventSources"].as_array().unwrap().len(), 7);

    let (status, error) = request_raw(
        &app,
        "POST",
        "/api/automation/rules",
        notify_rule("mcp-denied"),
        true,
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(error["code"], "INSUFFICIENT_SCOPE");

    let (status, error) = request(&app, "POST", "/api/automation/rules", json!({})).await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "AUTOMATION_INVALID_RULE");

    let (status, created) = request(
        &app,
        "POST",
        "/api/automation/rules",
        notify_rule("nightly"),
    )
    .await;
    assert_eq!(status, 201);
    let rule_id = created["rule"]["id"].as_str().unwrap().to_string();
    assert!(rule_id.starts_with("auto_"));
    assert!(created["rule"]["nextRunAt"].is_string());
    assert_eq!(created["rule"]["stats"]["runs"], 0);

    let (status, status_body) = request(&app, "GET", "/api/automation/status", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(status_body["rules"], 1);
    assert_eq!(status_body["enabled"], 1);
    assert_eq!(status_body["watchers"]["scheduler"], true);
    assert_eq!(status_body["eventSources"][0]["type"], "task.completed");

    let (status, updated) = request(
        &app,
        "PATCH",
        &format!("/api/automation/rules/{rule_id}"),
        json!({"enabled": false}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(updated["rule"]["enabled"], false);

    let (status, missing) = request(
        &app,
        "PATCH",
        "/api/automation/rules/auto_missing",
        json!({"enabled": true}),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(missing["code"], "AUTOMATION_RULE_NOT_FOUND");

    let (status, deleted) = request(
        &app,
        "DELETE",
        &format!("/api/automation/rules/{rule_id}"),
        json!({}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(deleted["ok"], true);
    assert_eq!(deleted["rule"]["id"], rule_id);

    let (status, runs) = request(&app, "GET", "/api/automation/runs?limit=10", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(runs["runs"], json!([]));
    let _ = state;
}

#[tokio::test]
async fn manual_run_notify_and_scheduled_tick_record_runs_and_audit() {
    let temp = tempfile::tempdir().unwrap();
    let (app, _state, _root, home) = make_app(&temp);
    let (_, created) = request(
        &app,
        "POST",
        "/api/automation/rules",
        notify_rule("notify-rule"),
    )
    .await;
    let rule_id = created["rule"]["id"].as_str().unwrap().to_string();

    let (status, outcome) = request(
        &app,
        "POST",
        &format!("/api/automation/rules/{rule_id}/run"),
        json!({}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(outcome["ok"], true);
    assert_eq!(outcome["status"], "ok");
    assert_eq!(outcome["run"]["trigger"], "manual");
    assert_eq!(outcome["run"]["actions"][0]["type"], "notify");
    assert_eq!(outcome["run"]["actions"][0]["status"], "ok");
    assert_eq!(outcome["run"]["actions"][0]["result"]["ok"], true);

    let (status, tick) = request(
        &app,
        "POST",
        "/api/automation/tick",
        json!({"now": "2099-01-01T00:00:00.000Z"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(tick["at"], "2099-01-01T00:00:00.000Z");
    assert_eq!(tick["ran"].as_array().unwrap().len(), 1);
    assert_eq!(tick["ran"][0]["trigger"], "schedule");
    assert_eq!(tick["ran"][0]["status"], "ok");
    assert_eq!(tick["ran"][0]["eventType"], "");

    let (_, runs) = request(&app, "GET", "/api/automation/runs?limit=10", json!({})).await;
    let runs = runs["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0]["trigger"], "schedule");
    assert_eq!(runs[1]["trigger"], "manual");

    let (_, rules) = request(&app, "GET", "/api/automation/rules", json!({})).await;
    let rule = rules["rules"].as_array().unwrap().first().unwrap();
    assert_eq!(rule["nextRunAt"], "2099-01-01T00:01:00.000Z");
    assert_eq!(rule["stats"]["runs"], 2);
    assert_eq!(rule["stats"]["ok"], 2);

    let (status, tick) = request(
        &app,
        "POST",
        "/api/automation/tick",
        json!({"now": "2099-01-01T00:00:30.000Z"}),
    )
    .await;
    assert_eq!(status, 200);
    assert!(tick["ran"].as_array().unwrap().is_empty());

    let (status, invalid) = request(
        &app,
        "POST",
        "/api/automation/tick",
        json!({"now": "not-a-date"}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(invalid["code"], "AUTOMATION_INVALID_TIME");

    let audit = fs::read_to_string(Path::new(&home).join("audit.jsonl")).unwrap();
    let entries: Vec<Value> = audit
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(entries.iter().any(|entry| {
        entry["route"] == "automation:manual"
            && entry["actor"] == "system"
            && entry["summary"].as_str().unwrap().contains("notify:ok")
    }));
}

#[tokio::test]
async fn event_ingestion_runs_create_task_and_dedupes_delivery() {
    let temp = tempfile::tempdir().unwrap();
    let (app, _state, root, _home) = make_app(&temp);
    let rule = json!({
        "name": "auto-task",
        "enabled": true,
        "trigger": {"type": "event", "event": "task.completed"},
        "actions": [{
            "type": "create_task",
            "title": "Follow up",
            "description": "created by automation",
            "priority": "high",
            "projectPath": root
        }]
    });
    let (status, created) = request(&app, "POST", "/api/automation/rules", rule).await;
    assert_eq!(status, 201);
    assert!(created["rule"]["id"].is_string());

    let event = json!({
        "type": "task.completed",
        "taskId": "task-1",
        "projectPath": root,
        "finishedAt": "2026-12-31T00:00:00.000Z"
    });
    let (status, outcome) = request(&app, "POST", "/api/automation/events", event.clone()).await;
    assert_eq!(status, 200);
    assert_eq!(outcome["matched"], 1);
    assert_eq!(outcome["event"]["type"], "task.completed");
    assert!(
        outcome["event"]["key"]
            .as_str()
            .unwrap()
            .starts_with("task:task-1:")
    );
    let result = &outcome["results"][0];
    assert_eq!(result["ok"], true);
    assert_eq!(result["status"], "ok");
    assert_eq!(result["duplicate"], false);
    let task_id = result["run"]["actions"][0]["result"]["id"]
        .as_str()
        .expect("created task id")
        .to_string();

    let (_, board) = request(&app, "GET", "/api/tasks", json!({})).await;
    let tasks = board["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["id"], task_id);
    assert_eq!(tasks[0]["title"], "Follow up");
    assert_eq!(tasks[0]["priority"], "high");

    let (status, duplicate) = request(&app, "POST", "/api/automation/events", event).await;
    assert_eq!(status, 200);
    assert_eq!(duplicate["matched"], 1);
    assert_eq!(duplicate["results"][0]["duplicate"], true);
    assert_eq!(duplicate["results"][0]["reason"], "done");
    let (_, board) = request(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["tasks"].as_array().unwrap().len(), 1);

    let (status, invalid) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "unknown.event"}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(invalid["code"], "AUTOMATION_INVALID_EVENT");

    let (status, denied) = request_raw(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "task-2"}),
        true,
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(denied["code"], "INSUFFICIENT_SCOPE");
}

#[tokio::test]
async fn run_script_action_reports_success_and_stops_after_failure() {
    let temp = tempfile::tempdir().unwrap();
    let (app, _state, root, _home) = make_app(&temp);
    fs::write(
        Path::new(&root).join("package.json"),
        json!({
            "name": "automation-fixture",
            "scripts": {
                "check": "node --version",
                "fail": "node -e \"process.exit(3)\""
            }
        })
        .to_string(),
    )
    .unwrap();
    let rule = json!({
        "name": "script-rule",
        "enabled": true,
        "trigger": {"type": "event", "event": "task.completed"},
        "actions": [
            {"type": "run_script", "projectPath": root, "script": "check", "timeoutMs": 10000},
            {"type": "notify", "title": "after-ok"}
        ]
    });
    let (status, _) = request(&app, "POST", "/api/automation/rules", rule).await;
    assert_eq!(status, 201);
    let (status, outcome) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "script-ok"}),
    )
    .await;
    assert_eq!(status, 200);
    let result = &outcome["results"][0];
    assert_eq!(result["status"], "ok", "{}", result);
    assert_eq!(result["run"]["actions"][0]["status"], "ok");
    assert_eq!(result["run"]["actions"][1]["status"], "ok");
    assert_eq!(result["run"]["actions"][0]["result"]["ok"], true);
    assert_eq!(result["run"]["actions"][0]["result"]["exitCode"], 0);
    assert!(
        result["run"]["actions"][0]["result"]
            .get("command")
            .is_none()
    );

    let failing_rule = json!({
        "name": "failing-script",
        "enabled": true,
        "trigger": {"type": "event", "event": "task.completed"},
        "actions": [
            {"type": "run_script", "projectPath": root, "script": "fail", "timeoutMs": 10000},
            {"type": "notify", "title": "must-not-run"}
        ]
    });
    let (status, _) = request(&app, "POST", "/api/automation/rules", failing_rule).await;
    assert_eq!(status, 201);
    let (status, outcome) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "script-fail"}),
    )
    .await;
    assert_eq!(status, 200);
    let failed = outcome["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|result| result["run"]["ruleName"] == "failing-script")
        .expect("failing rule result");
    assert_eq!(failed["status"], "failed");
    let actions = failed["run"]["actions"].as_array().unwrap();
    assert_eq!(actions.len(), 2);
    assert_eq!(actions[0]["status"], "failed");
    assert_eq!(actions[0]["code"], "AUTOMATION_SCRIPT_FAILED");
    assert_eq!(actions[1]["status"], "skipped");
    assert_eq!(actions[1]["error"], "前序动作未成功");
}

#[tokio::test]
async fn queued_events_run_fifo_after_active_rule_finishes() {
    let temp = tempfile::tempdir().unwrap();
    let (app, state, root, _home) = make_app(&temp);
    fs::write(
        Path::new(&root).join("package.json"),
        json!({
            "name": "automation-queue-fixture",
            "scripts": {"slow": "node -e \"setTimeout(()=>{},500)\""}
        })
        .to_string(),
    )
    .unwrap();
    let rule = json!({
        "name": "queue-rule",
        "enabled": true,
        "trigger": {"type": "event", "event": "task.completed"},
        "actions": [{"type": "run_script", "projectPath": root, "script": "slow", "timeoutMs": 10000}]
    });
    let (status, created) = request(&app, "POST", "/api/automation/rules", rule).await;
    assert_eq!(status, 201);
    let rule_id = created["rule"]["id"].as_str().unwrap().to_string();

    let first_app = app.clone();
    let first = tokio::spawn(async move {
        request(
            &first_app,
            "POST",
            "/api/automation/events",
            json!({"type": "task.completed", "taskId": "fifo-1"}),
        )
        .await
    });
    let mut active = false;
    for _ in 0..50 {
        let (_, status) = request(&app, "GET", "/api/automation/status", json!({})).await;
        if status["activeRules"]
            .as_array()
            .is_some_and(|rules| rules.iter().any(|id| id == rule_id.as_str()))
        {
            active = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(active, "first event should be running");
    let (status, queued) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "fifo-2"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(queued["results"][0]["status"], "queued");
    assert_eq!(queued["results"][0]["queued"], true);
    let (_, status) = request(&app, "GET", "/api/automation/status", json!({})).await;
    assert_eq!(status["pendingEvents"], 1);

    let (status, first_result) = first.await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(first_result["results"][0]["status"], "ok");
    let (_, runs) = request(&app, "GET", "/api/automation/runs?limit=10", json!({})).await;
    let runs = runs["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0]["eventKey"], "task:fifo-2:");
    assert_eq!(runs[1]["eventKey"], "task:fifo-1:");
    assert_eq!(runs[0]["status"], "ok");
    assert_eq!(runs[1]["status"], "ok");
    let (_, status) = request(&app, "GET", "/api/automation/status", json!({})).await;
    assert_eq!(status["pendingEvents"], 0);
    assert_eq!(status["activeRules"], json!([]));
    let _ = state;
}

#[tokio::test]
async fn rule_update_interrupts_queued_event() {
    let temp = tempfile::tempdir().unwrap();
    let (app, _state, root, home) = make_app(&temp);
    fs::write(
        Path::new(&root).join("package.json"),
        json!({
            "name": "automation-queue-fixture",
            "scripts": {"slow": "node -e \"setTimeout(()=>{},500)\""}
        })
        .to_string(),
    )
    .unwrap();
    let rule = json!({
        "name": "cancel-queue",
        "enabled": true,
        "trigger": {"type": "event", "event": "task.completed"},
        "actions": [{"type": "run_script", "projectPath": root, "script": "slow", "timeoutMs": 10000}]
    });
    let (status, created) = request(&app, "POST", "/api/automation/rules", rule).await;
    assert_eq!(status, 201);
    let rule_id = created["rule"]["id"].as_str().unwrap().to_string();
    let first_app = app.clone();
    let first = tokio::spawn(async move {
        request(
            &first_app,
            "POST",
            "/api/automation/events",
            json!({"type": "task.completed", "taskId": "cancel-1"}),
        )
        .await
    });
    let mut active = false;
    for _ in 0..50 {
        let (_, status) = request(&app, "GET", "/api/automation/status", json!({})).await;
        if status["activeRules"]
            .as_array()
            .is_some_and(|rules| rules.iter().any(|id| id == rule_id.as_str()))
        {
            active = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(active, "first event should be running");
    let (status, queued) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "cancel-2"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(queued["results"][0]["status"], "queued");
    let (status, updated) = request(
        &app,
        "PATCH",
        &format!("/api/automation/rules/{rule_id}"),
        json!({"name": "cancel-queue-renamed"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(updated["rule"]["name"], "cancel-queue-renamed");
    let (status, first_result) = first.await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(first_result["results"][0]["status"], "ok");
    let (_, runs) = request(&app, "GET", "/api/automation/runs?limit=10", json!({})).await;
    assert_eq!(runs["runs"].as_array().unwrap().len(), 1);
    let data: Value = serde_json::from_str(
        &fs::read_to_string(Path::new(&home).join("automation.json")).unwrap(),
    )
    .unwrap();
    let mut statuses: Vec<String> = data["deliveries"]
        .as_object()
        .unwrap()
        .values()
        .map(|entry| entry["status"].as_str().unwrap_or("").to_string())
        .collect();
    statuses.sort();
    assert_eq!(statuses, vec!["done", "interrupted"]);
}

#[tokio::test]
async fn dispatch_task_requires_todo_and_existing_task() {
    let temp = tempfile::tempdir().unwrap();
    let (app, _state, root, _home) = make_app(&temp);
    let board = json!({
        "version": 2,
        "revision": 2,
        "tasks": [{
            "id": "t-done",
            "title": "Done",
            "description": "done",
            "status": "done",
            "priority": "normal",
            "projectPath": root,
            "dependencies": [],
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z",
            "finishedAt": "2026-01-01T00:00:00.000Z",
            "startedAt": "2026-01-01T00:00:00.000Z",
            "elapsedMs": 0,
            "workspaceReleased": false,
            "activity": []
        }],
        "templates": []
    });
    fs::create_dir_all(&_home).unwrap();
    fs::write(
        Path::new(&_home).join("task-board.json"),
        serde_json::to_vec(&board).unwrap(),
    )
    .unwrap();
    let rule = json!({
        "name": "dispatch-missing",
        "enabled": true,
        "trigger": {"type": "event", "event": "task.completed"},
        "actions": [{"type": "dispatch_task", "taskId": "missing", "prompt": "go"}]
    });
    let (status, _) = request(&app, "POST", "/api/automation/rules", rule).await;
    assert_eq!(status, 201);
    let (status, outcome) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "dispatch-missing-event"}),
    )
    .await;
    assert_eq!(status, 200);
    let result = &outcome["results"][0];
    assert_eq!(result["status"], "failed");
    assert_eq!(result["run"]["actions"][0]["status"], "failed");
    assert_eq!(
        result["run"]["actions"][0]["code"],
        "AUTOMATION_TASK_NOT_FOUND"
    );

    let (status, _) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "dispatch-done-event"}),
    )
    .await;
    assert_eq!(status, 200);
    let rule_id = {
        let (_, list) = request(&app, "GET", "/api/automation/rules", json!({})).await;
        list["rules"][0]["id"].as_str().unwrap().to_string()
    };
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/automation/rules/{rule_id}"),
        json!({"actions": [{"type": "dispatch_task", "taskId": "t-done", "prompt": "go"}]}),
    )
    .await;
    assert_eq!(status, 200);
    let (status, outcome) = request(
        &app,
        "POST",
        "/api/automation/events",
        json!({"type": "task.completed", "taskId": "dispatch-done-event-2"}),
    )
    .await;
    assert_eq!(status, 200);
    let result = &outcome["results"][0];
    assert_eq!(
        result["run"]["actions"][0]["code"],
        "AUTOMATION_TASK_NOT_APPROVED"
    );
}

#[tokio::test]
async fn verify_failure_hook_creates_automation_task() {
    let temp = tempfile::tempdir().unwrap();
    let (app, _state, root, _home) = make_app(&temp);
    let rule = json!({
        "name": "verify-repair",
        "enabled": true,
        "trigger": {"type": "event", "event": "verify.failed"},
        "actions": [{
            "type": "create_task",
            "title": "Repair failing verification",
            "description": "auto-created",
            "priority": "urgent",
            "projectPath": root
        }]
    });
    let (status, _) = request(&app, "POST", "/api/automation/rules", rule).await;
    assert_eq!(status, 201);
    let (status, verify) = request(
        &app,
        "POST",
        "/api/verify",
        json!({"path": root, "commands": ["node -e \"process.exit(2)\""], "experience": false}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(verify["ok"], false);

    let mut created = false;
    for _ in 0..80 {
        let (_, board) = request(&app, "GET", "/api/tasks", json!({})).await;
        if board["tasks"].as_array().is_some_and(|tasks| {
            tasks
                .iter()
                .any(|task| task["title"] == "Repair failing verification")
        }) {
            created = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        created,
        "verify.failed should trigger automation task creation"
    );
}
