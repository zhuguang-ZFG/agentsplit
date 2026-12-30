use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::fs;
use tower::ServiceExt;

fn make_app(temp: &tempfile::TempDir) -> (Router, AppState) {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config.port = 4310;
    let state = AppState::new(config).unwrap();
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

fn today() -> String {
    chrono::Local::now().format("%a %b %d %Y").to_string()
}

fn write_workbench(home: &std::path::Path, day: &str, focus: Value) {
    fs::create_dir_all(home).unwrap();
    fs::write(
        home.join("workbench.json"),
        json!({
            "openOnStart": false,
            "pins": [],
            "revision": 1,
            "day": day,
            "focus": focus,
            "previousFocus": []
        })
        .to_string(),
    )
    .unwrap();
}

async fn create_task(app: &Router, title: &str, status: &str) -> (String, u64) {
    let created = call(
        app,
        "POST",
        "/api/tasks",
        json!({"title": title, "status": status}),
    )
    .await;
    (
        created["task"]["id"].as_str().unwrap().to_string(),
        created["revision"].as_u64().unwrap(),
    )
}

#[tokio::test]
async fn task_reopen_respects_workbench_focus_capacity_and_day_scope() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let (app, _state) = make_app(&temp);
    let (d1, _) = create_task(&app, "done one", "done").await;
    let (d2, _) = create_task(&app, "done two", "done").await;
    let (o1, _) = create_task(&app, "open one", "todo").await;
    let (o2, _) = create_task(&app, "open two", "todo").await;
    let (o3, revision) = create_task(&app, "open three", "todo").await;
    assert_eq!(revision, 5);
    let day = today();
    write_workbench(&home, &day, json!([d1, d2, o1, o2, o3]));

    let blocked = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{d1}"),
        json!({"revision": 5, "status": "todo"}),
        "writer",
    )
    .await;
    assert_eq!(blocked.0, 409);
    assert_eq!(blocked.1["code"], "WORKBENCH_FOCUS_LIMIT");
    assert!(
        blocked.1["error"]
            .as_str()
            .unwrap()
            .contains("今日重点已有 3 项")
    );
    let board = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["revision"], 5);
    assert_eq!(
        board["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|task| task["id"] == d1)
            .unwrap()["status"],
        "done"
    );

    let finished = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{o3}"),
        json!({"revision": 5, "status": "done"}),
    )
    .await;
    assert_eq!(finished["revision"], 6);
    let reopened = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{d1}"),
        json!({"revision": 6, "status": "todo"}),
    )
    .await;
    assert_eq!(reopened["revision"], 7);
    assert_eq!(reopened["task"]["status"], "todo");
    let blocked_again = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{d2}"),
        json!({"revision": 7, "status": "todo"}),
        "writer",
    )
    .await;
    assert_eq!(blocked_again.0, 409);
    assert_eq!(blocked_again.1["code"], "WORKBENCH_FOCUS_LIMIT");
    let board = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["revision"], 7);

    let (d3, revision) = create_task(&app, "done three", "done").await;
    assert_eq!(revision, 8);
    write_workbench(&home, "Sun Jan 01 2020", json!([d3, o1, o2, o3]));
    let next_day = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{d3}"),
        json!({"revision": 8, "status": "todo"}),
    )
    .await;
    assert_eq!(next_day["revision"], 9);
    assert_eq!(next_day["task"]["status"], "todo");
}

#[tokio::test]
async fn task_reopen_reports_unavailable_workbench_only_when_focus_is_needed() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let (app, _state) = make_app(&temp);
    let (done, _) = create_task(&app, "done task", "done").await;
    let (open, revision) = {
        let created = call(
            &app,
            "POST",
            "/api/tasks",
            json!({"title": "open task", "status": "todo"}),
        )
        .await;
        (
            created["task"]["id"].as_str().unwrap().to_string(),
            created["revision"].as_u64().unwrap(),
        )
    };
    assert_eq!(revision, 2);
    write_workbench(&home, &today(), json!([done]));
    fs::write(home.join("workbench.json"), "{not json").unwrap();
    let corrupt = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{done}"),
        json!({"revision": 2, "status": "todo"}),
        "writer",
    )
    .await;
    assert_eq!(corrupt.0, 503);
    assert_eq!(corrupt.1["code"], "WORKBENCH_UNAVAILABLE");
    let board = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["revision"], 2);

    let renamed = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{open}"),
        json!({"revision": 2, "title": "renamed without reopening"}),
    )
    .await;
    assert_eq!(renamed["revision"], 3);

    fs::write(
        home.join("workbench.json"),
        json!({"day": today(), "focus": "not-an-array"}).to_string(),
    )
    .unwrap();
    let invalid_focus = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{done}"),
        json!({"revision": 3, "status": "todo"}),
        "writer",
    )
    .await;
    assert_eq!(invalid_focus.0, 503);
    assert_eq!(invalid_focus.1["code"], "WORKBENCH_UNAVAILABLE");
    let board = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["revision"], 3);
}
