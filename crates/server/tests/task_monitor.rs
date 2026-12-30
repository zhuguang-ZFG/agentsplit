use agentsplit_server::{
    AppState, build_app,
    config::ServerConfig,
    mcp::{Client, tools_for_profile},
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{fs, path::Path};
use tower::ServiceExt;

fn config(root: &Path, home: &Path, port: u16) -> ServerConfig {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = root.into();
    config.home = home.into();
    config.port = port;
    config
}

fn make_app(temp: &tempfile::TempDir) -> (Router, AppState) {
    let state = AppState::new(config(temp.path(), &temp.path().join("home"), 4310)).unwrap();
    (build_app(state.clone()), state)
}

async fn request(app: &Router, method: &str, path: &str, body: Value, token: &str) -> (u16, Value) {
    let req = Request::builder()
        .uri(path)
        .method(method)
        .header("host", "127.0.0.1:4310")
        .header("authorization", format!("Bearer {token}"));
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 4 * 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn call(app: &Router, method: &str, path: &str, body: Value) -> Value {
    let (status, data) = request(app, method, path, body, "writer").await;
    assert!(
        (200..300).contains(&status),
        "{method} {path}: {status} {data}"
    );
    data
}

fn task(id: &str, status: &str, extra: Value) -> Value {
    let mut value = json!({
        "id": id,
        "title": format!("Task {id}"),
        "status": status,
        "projectPath": "",
        "worktreePath": "",
        "agentId": "",
        "sessionId": "",
        "paneId": "",
        "paneCreatedAt": "",
        "startedAt": "",
        "finishedAt": "",
        "activity": [],
    });
    if let (Some(target), Some(extra)) = (value.as_object_mut(), extra.as_object()) {
        for (key, item) in extra {
            target.insert(key.clone(), item.clone());
        }
    }
    value
}

fn board(revision: u64, tasks: Vec<Value>) -> Value {
    json!({"version": 2, "revision": revision, "tasks": tasks, "templates": []})
}

fn write_board(home: &Path, board: &Value) {
    fs::create_dir_all(home).unwrap();
    fs::write(
        home.join("task-board.json"),
        serde_json::to_string(board).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn task_monitor_revision_cache_active_filter_and_signals() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let root = temp.path().to_string_lossy().to_string();
    let tasks = vec![
        task("t-todo", "todo", json!({})),
        task("t-blocked", "blocked", json!({})),
        task(
            "t-active",
            "in_progress",
            json!({
                "projectPath": root,
                "paneId": "gone",
                "paneCreatedAt": "123",
                "dispatch": {"delivery": "unknown", "restarts": 0, "pid": 42},
                "agentId": "claude",
                "startedAt": "2026-01-01T00:00:00.000Z"
            }),
        ),
        task(
            "t-done",
            "done",
            json!({"projectPath": root, "dispatch": {"delivery": "assigned"}, "finishedAt": "2026-01-01T00:01:00.000Z"}),
        ),
        task("t-done-plain", "done", json!({})),
        task(
            "t-todo-dispatch",
            "todo",
            json!({"projectPath": root, "dispatch": {"delivery": "failed"}, "paneId": "pane-x"}),
        ),
    ];
    write_board(&home, &board(5, tasks));
    let (app, state) = make_app(&temp);

    let snapshot = call(&app, "GET", "/api/tasks/monitor", json!({})).await;
    assert_eq!(snapshot["revision"], 5);
    let listed = snapshot["tasks"].as_array().unwrap();
    let ids: Vec<&str> = listed
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec!["t-blocked", "t-active", "t-done", "t-todo-dispatch"]
    );
    assert!(snapshot.get("signals").is_none());
    let active = &listed[1];
    assert_eq!(active["worktreePath"], "");
    assert_eq!(active["paneId"], "gone");
    assert_eq!(active["dispatch"]["delivery"], "unknown");
    assert_eq!(active["agentId"], "claude");
    assert_eq!(listed[3]["dispatch"]["delivery"], "failed");

    let revision_hit = call(&app, "GET", "/api/tasks/monitor?revision=5", json!({})).await;
    assert_eq!(revision_hit, json!({"revision": 5}));

    let revision_miss = call(&app, "GET", "/api/tasks/monitor?revision=4", json!({})).await;
    assert_eq!(revision_miss["tasks"].as_array().unwrap().len(), 4);
    assert!(revision_miss.get("signals").is_none());

    let live = call(
        &app,
        "GET",
        "/api/tasks/monitor?revision=5&live=1",
        json!({}),
    )
    .await;
    assert!(live.get("tasks").is_none());
    let signals = live["signals"].as_array().unwrap();
    assert_eq!(signals.len(), 3);
    assert_eq!(signals[0]["id"], "t-blocked");
    assert_eq!(signals[0]["tone"], "missing");
    assert_eq!(signals[0]["label"], "未关联窗格");
    assert_eq!(signals[0]["needsAction"], true);
    assert!(signals[0].get("delivery").is_none());
    assert_eq!(signals[1]["id"], "t-active");
    assert_eq!(signals[1]["delivery"], "unknown");
    assert_eq!(signals[1]["label"], "窗格已关闭或关联已变化");
    assert_eq!(signals[1]["needsAction"], true);
    assert_eq!(signals[2]["id"], "t-todo-dispatch");
    assert_eq!(signals[2]["delivery"], "failed");
    assert_eq!(signals[2]["needsAction"], true);

    let (status, data) = request(
        &app,
        "GET",
        "/api/tasks/monitor?live=1",
        json!({}),
        "reader",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(data["tasks"].as_array().unwrap().len(), 4);
    let bad_method = request(&app, "POST", "/api/tasks/monitor", json!({}), "writer").await;
    assert_eq!(bad_method.0, 405);
    assert_eq!(bad_method.1["code"], "METHOD_NOT_ALLOWED");
    state.panes.close_all();
}

#[tokio::test]
async fn task_monitor_uses_live_pane_identity_project_and_input_lock() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let home = temp.path().join("home");
    let (app, state) = make_app(&temp);
    let project_text = project.to_string_lossy().to_string();
    let spawned = call(
        &app,
        "POST",
        "/api/panes",
        json!({
            "cwd": project_text,
            "projectPath": project_text,
            "title": "Shell",
            "cols": 80,
            "rows": 24
        }),
    )
    .await;
    let pane = &spawned["pane"];
    let pane_id = pane["id"].as_str().unwrap().to_string();
    let pane_created = pane["createdAt"].to_string();

    let tasks = vec![
        task(
            "t-live",
            "in_progress",
            json!({
                "projectPath": project_text,
                "paneId": pane_id,
                "paneCreatedAt": pane_created,
                "title": "Live signal"
            }),
        ),
        task(
            "t-wrong-project",
            "in_progress",
            json!({
                "projectPath": temp.path().join("other").to_string_lossy(),
                "paneId": pane_id,
                "paneCreatedAt": pane_created
            }),
        ),
        task(
            "t-wrong-created",
            "in_progress",
            json!({
                "projectPath": project_text,
                "paneId": pane_id,
                "paneCreatedAt": "1"
            }),
        ),
        task(
            "t-run-check",
            "in_progress",
            json!({
                "projectPath": project_text,
                "paneId": pane_id,
                "paneCreatedAt": pane_created,
                "agentId": "claude",
                "dispatch": {"delivery": "assigned", "restarts": 0, "pid": 12345}
            }),
        ),
    ];
    write_board(&home, &board(9, tasks));
    let live = call(&app, "GET", "/api/tasks/monitor?live=1", json!({})).await;
    let signals = live["signals"].as_array().unwrap();
    assert_eq!(signals.len(), 4);
    assert_eq!(signals[0]["id"], "t-live");
    assert_eq!(signals[0]["tone"], "idle");
    assert_eq!(signals[0]["label"], "空闲（不代表完成）");
    assert_eq!(signals[0]["needsAction"], false);
    assert_eq!(signals[1]["tone"], "missing");
    assert_eq!(signals[1]["label"], "窗格已关闭或关联已变化");
    assert_eq!(signals[2]["tone"], "missing");
    assert_eq!(signals[3]["delivery"], "assigned");
    assert_eq!(signals[3]["label"], "窗格已关闭或关联已变化");

    let patched = call(
        &app,
        "PATCH",
        &format!("/api/panes/{pane_id}"),
        json!({"inputLocked": true}),
    )
    .await;
    assert_eq!(patched["pane"]["inputLocked"], true);
    let locked = call(&app, "GET", "/api/tasks/monitor?live=1", json!({})).await;
    let locked_signals = locked["signals"].as_array().unwrap();
    assert_eq!(
        locked_signals[0]["label"],
        "空闲（不代表完成） · 输入已锁定"
    );
    assert_eq!(locked_signals[0]["needsAction"], true);
    let pane_count = state.panes.list().len();
    assert_eq!(pane_count, 1);
    state.panes.close_all();
}

#[tokio::test]
async fn task_monitor_mcp_action_sets_live_and_respects_profiles() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    write_board(
        &home,
        &board(
            3,
            vec![task(
                "t-blocked",
                "blocked",
                json!({"projectPath": temp.path().to_string_lossy()}),
            )],
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = AppState::new(config(temp.path(), &home, port)).unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, build_app(state)).await.unwrap();
    });
    assert!(
        tools_for_profile("planner")
            .iter()
            .any(|tool| tool["name"] == "task_monitor")
    );
    assert!(
        tools_for_profile("executor")
            .iter()
            .any(|tool| tool["name"] == "task_monitor")
    );
    let client = Client::new(&format!("http://127.0.0.1:{port}"), "writer".into()).unwrap();
    let hit = client
        .call("task_monitor", &json!({"revision": 3}), "planner")
        .await
        .unwrap();
    assert!(hit.get("tasks").is_none());
    assert_eq!(hit["signals"][0]["id"], "t-blocked");
    assert_eq!(hit["signals"][0]["label"], "未关联窗格");
    let miss = client
        .call("task_monitor", &json!({}), "planner")
        .await
        .unwrap();
    assert_eq!(miss["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(miss["signals"][0]["needsAction"], true);
    let invalid = client
        .call("task_monitor", &json!({"unknown": true}), "planner")
        .await;
    assert!(invalid.is_err());
    server.abort();
}
