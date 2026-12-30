use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use tower::ServiceExt;

fn app(temp: &tempfile::TempDir) -> Router {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config.port = 4310;
    build_app(AppState::new(config).unwrap())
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

fn project_path() -> String {
    if cfg!(windows) {
        "D:\\Work\\Templates".into()
    } else {
        "/work/templates".into()
    }
}

fn project_query() -> String {
    url::form_urlencoded::byte_serialize(project_path().as_bytes()).collect()
}

#[tokio::test]
async fn task_templates_persist_create_update_delete_and_project_isolation() {
    let temp = tempfile::tempdir().unwrap();
    let app = app(&temp);
    let query = project_query();
    let listed = call(
        &app,
        "GET",
        &format!("/api/tasks/templates?path={query}"),
        json!({}),
    )
    .await;
    assert_eq!(listed["revision"], 0);
    assert_eq!(listed["templates"].as_array().unwrap().len(), 2);
    assert_eq!(listed["templates"][0]["id"], "parallel");
    assert_eq!(listed["templates"][0]["builtin"], true);

    let created = call(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({
            "action": "create",
            "revision": 0,
            "name": "  Custom flow  ",
            "steps": [
                {"title": "Step one", "priority": "high", "agentId": "claude"},
                {"title": "Step two", "dependencies": [0]}
            ]
        }),
    )
    .await;
    assert_eq!(created["revision"], 1);
    let id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["templates"].as_array().unwrap().len(), 3);
    assert_eq!(created["templates"][2]["name"], "Custom flow");

    let other = if cfg!(windows) {
        "D:\\Work\\Other"
    } else {
        "/work/other"
    };
    let other_query: String = url::form_urlencoded::byte_serialize(other.as_bytes()).collect();
    let other_list = call(
        &app,
        "GET",
        &format!("/api/tasks/templates?path={other_query}"),
        json!({}),
    )
    .await;
    assert_eq!(other_list["templates"].as_array().unwrap().len(), 2);

    let duplicate = request(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({
            "action": "create",
            "revision": 1,
            "name": "Custom flow",
            "steps": [{"title": "Step"}]
        }),
        "writer",
    )
    .await;
    assert_eq!(duplicate.0, 409);

    let updated = call(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({
            "action": "update",
            "revision": 1,
            "id": id,
            "name": "Renamed",
            "steps": [{"title": "Only"}]
        }),
    )
    .await;
    assert_eq!(updated["revision"], 2);
    assert_eq!(updated["id"], id);
    assert_eq!(updated["templates"][2]["name"], "Renamed");
    assert_eq!(
        updated["templates"][2]["steps"].as_array().unwrap().len(),
        1
    );

    let builtin_edit = request(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({"action": "update", "revision": 2, "id": "parallel", "name": "Nope", "steps": [{"title": "x"}]}),
        "writer",
    )
    .await;
    assert_eq!(builtin_edit.0, 403);

    let removed = call(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({"action": "delete", "revision": 2, "id": id}),
    )
    .await;
    assert_eq!(removed["revision"], 3);
    assert_eq!(removed["templates"].as_array().unwrap().len(), 2);

    let persisted = call(
        &app,
        "GET",
        &format!("/api/tasks/templates?path={query}"),
        json!({}),
    )
    .await;
    assert_eq!(persisted["revision"], 3);
    assert_eq!(persisted["templates"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn task_template_apply_creates_linked_tasks_and_checks_revision() {
    let temp = tempfile::tempdir().unwrap();
    let app = app(&temp);
    let query = project_query();
    let created = call(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({
            "action": "create",
            "revision": 0,
            "name": "Release",
            "steps": [
                {"title": "Build", "priority": "high"},
                {"title": "Verify", "dependencies": [0], "acceptance": "checks pass"},
                {"title": "Publish", "dependencies": [1]}
            ]
        }),
    )
    .await;
    let template_id = created["id"].as_str().unwrap().to_string();

    let applied = call(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({"action": "apply", "revision": 1, "id": template_id, "goal": "  v1  "}),
    )
    .await;
    assert_eq!(applied["revision"], 2);
    let ids: Vec<String> = applied["createdIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids.len(), 3);

    let tasks = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(tasks["revision"], 2);
    let list = tasks["tasks"].as_array().unwrap();
    assert_eq!(list.len(), 3);
    assert_eq!(list[0]["title"], "v1 · Build");
    assert_eq!(list[0]["priority"], "high");
    assert_eq!(list[0]["status"], "todo");
    assert_eq!(list[0]["projectPath"], project_path());
    assert_eq!(list[1]["dependencies"], json!([ids[0]]));
    assert_eq!(list[2]["dependencies"], json!([ids[1]]));
    assert_eq!(list[1]["acceptance"], "checks pass");
    assert_eq!(list[0]["activity"][0]["text"], "创建任务");

    let stale = request(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({"action": "apply", "revision": 1, "id": template_id}),
        "writer",
    )
    .await;
    assert_eq!(stale.0, 409);
    assert_eq!(stale.1["code"], "TASK_REVISION");

    let missing_revision = request(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({"action": "create", "name": "No rev", "steps": [{"title": "x"}]}),
        "writer",
    )
    .await;
    assert_eq!(missing_revision.0, 400);

    let read_only = request(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({"action": "create", "revision": 2, "name": "Denied", "steps": [{"title": "x"}]}),
        "reader",
    )
    .await;
    assert_eq!(read_only.0, 403);
    assert_eq!(read_only.1["code"], "INSUFFICIENT_SCOPE");
}

#[tokio::test]
async fn task_template_validation_rejects_bad_paths_steps_and_cycles() {
    let temp = tempfile::tempdir().unwrap();
    let app = app(&temp);
    let bad_paths = [
        "/api/tasks/templates",
        "/api/tasks/templates?path=relative/path",
        "/api/tasks/templates?path=%00bad",
    ];
    for path in bad_paths {
        let (status, error) = request(&app, "GET", path, json!({}), "writer").await;
        assert_eq!(status, 400, "{path}: {error}");
    }
    let query = project_query();
    let cyclic = request(
        &app,
        "POST",
        &format!("/api/tasks/templates?path={query}"),
        json!({
            "action": "create",
            "revision": 0,
            "name": "Cycle",
            "steps": [
                {"title": "A", "dependencies": [1]},
                {"title": "B", "dependencies": [0]}
            ]
        }),
        "writer",
    )
    .await;
    assert_eq!(cyclic.0, 400);
    assert!(cyclic.1["error"].as_str().unwrap().contains("循环"));

    for (body, expected) in [
        (json!({"action": "bogus", "revision": 0}), 400),
        (
            json!({"action": "update", "revision": 0, "id": "missing", "name": "x", "steps": [{"title": "x"}]}),
            404,
        ),
        (
            json!({"action": "create", "revision": 0, "name": "", "steps": [{"title": "x"}]}),
            400,
        ),
        (
            json!({"action": "create", "revision": 0, "name": "Bad steps", "steps": []}),
            400,
        ),
        (
            json!({"action": "create", "revision": 0, "name": "Self dep", "steps": [{"title": "A", "dependencies": [0]}]}),
            400,
        ),
        (
            json!({"action": "create", "revision": 0, "name": "Bad priority", "steps": [{"title": "A", "priority": "extreme"}]}),
            400,
        ),
        (
            json!({"action": "apply", "revision": 0, "id": "parallel", "goal": "x".repeat(81)}),
            400,
        ),
    ] {
        let (status, data) = request(
            &app,
            "POST",
            &format!("/api/tasks/templates?path={query}"),
            body,
            "writer",
        )
        .await;
        assert_eq!(status, expected, "{data}");
    }
    let board = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["revision"], 0);
    assert!(board["tasks"].as_array().unwrap().is_empty());
}
