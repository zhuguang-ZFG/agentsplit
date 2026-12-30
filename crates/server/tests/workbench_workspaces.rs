use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use tower::ServiceExt;

fn app(home: &std::path::Path, cwd: &std::path::Path) -> Router {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = cwd.into();
    config.home = home.into();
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

fn encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn project(name: &str) -> String {
    if cfg!(windows) {
        format!("D:\\Work\\{name}")
    } else {
        format!("/work/{name}")
    }
}

#[tokio::test]
async fn project_workspaces_roundtrip_isolation_sanitization_and_delete() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let app = app(&home, temp.path());
    let first = project("Alpha");
    let second = project("Beta");

    let empty = call(
        &app,
        "GET",
        &format!("/api/project/workspace?path={}", encode(&first)),
        json!({}),
    )
    .await;
    assert!(empty["workspace"].is_null());

    let saved = call(
        &app,
        "PUT",
        "/api/project/workspace",
        json!({
            "path": first,
            "panes": [
                {
                    "id": "p1",
                    "title": "Shell",
                    "cwd": first,
                    "adapterId": "shell",
                    "shellProfileId": "pwsh",
                    "initialCommand": "npm run dev"
                },
                {
                    "id": "p2",
                    "title": "Agent",
                    "cwd": format!("{first}/sub"),
                    "adapterId": "pi",
                    "resumeSession": {"agent": "pi", "id": "s1", "path": "C:/s.jsonl"}
                },
                {"id": "bad", "title": "missing cwd"},
                {"id": "p1", "title": "duplicate", "cwd": first},
                {
                    "id": "p3",
                    "cwd": first,
                    "adapterId": "shell",
                    "remote": {
                        "kind": "ssh",
                        "host": "example.com",
                        "user": "deploy",
                        "port": 2222,
                        "identityFile": "C:/keys/id",
                        "cwd": "/srv/app",
                        "forwards": [{"type": "local", "bind": "127.0.0.1", "port": 8080, "host": "localhost", "targetPort": 80}]
                    }
                },
                {
                    "id": "p4",
                    "cwd": first,
                    "adapterId": "shell",
                    "remote": {"kind": "docker", "container": "dev-box", "shell": "bash", "user": "root", "workdir": "/workspace"}
                },
                {"id": "bad-host", "cwd": first, "adapterId": "shell", "remote": {"kind": "ssh", "host": "bad host"}},
                {"id": "bad-agent", "cwd": first, "adapterId": "claude", "remote": {"kind": "ssh", "host": "example.com"}}
            ],
            "layout": {
                "type": "split",
                "dir": "column",
                "ratio": 0.99,
                "a": {"type": "leaf", "paneId": "p1"},
                "b": {"type": "leaf", "paneId": "p2"}
            },
            "focusedPaneId": "p2"
        }),
    )
    .await;
    let workspace = &saved["workspace"];
    assert_eq!(workspace["panes"].as_array().unwrap().len(), 4);
    assert_eq!(workspace["panes"][0]["shellProfileId"], "pwsh");
    assert_eq!(workspace["panes"][1]["resumeSession"]["id"], "s1");
    assert_eq!(workspace["layout"]["dir"], "col");
    assert_eq!(workspace["layout"]["ratio"], 0.88);
    assert_eq!(workspace["focusedPaneId"], "p2");
    assert_eq!(
        workspace["panes"][2]["remote"],
        json!({
            "kind": "ssh", "host": "example.com", "user": "deploy", "port": 2222,
            "identityFile": "C:/keys/id", "cwd": "/srv/app",
            "forwards": [{"type": "local", "bind": "127.0.0.1", "port": 8080, "host": "localhost", "targetPort": 80}]
        })
    );
    assert_eq!(
        workspace["panes"][3]["remote"],
        json!({"kind": "docker", "container": "dev-box", "shell": "bash", "user": "root", "workdir": "/workspace"})
    );

    let lookup = if cfg!(windows) {
        first.to_lowercase().replace('\\', "/")
    } else {
        first.clone()
    };
    let loaded = call(
        &app,
        "GET",
        &format!("/api/project/workspace?path={}", encode(&lookup)),
        json!({}),
    )
    .await;
    assert_eq!(loaded["workspace"], *workspace);

    call(
        &app,
        "POST",
        "/api/project/workspace",
        json!({"path": second, "panes": [], "layout": null}),
    )
    .await;
    let all = call(&app, "GET", "/api/projects/workspaces", json!({})).await;
    assert_eq!(all["workspaces"].as_array().unwrap().len(), 2);

    let deleted = call(
        &app,
        "DELETE",
        &format!("/api/project/workspace?path={}", encode(&second)),
        json!({}),
    )
    .await;
    assert!(deleted["deleted"].as_str().unwrap().len() > 3);
    let missing = request(
        &app,
        "DELETE",
        &format!("/api/project/workspace?path={}", encode(&second)),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(missing.0, 404);
    assert_eq!(missing.1["code"], "WORKSPACE_NOT_FOUND");

    let empty_path = request(
        &app,
        "GET",
        "/api/project/workspace?path=",
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(empty_path.0, 400);
    assert_eq!(empty_path.1["code"], "INVALID_PROJECT_PATH");

    let readonly = request(
        &app,
        "PUT",
        "/api/project/workspace",
        json!({"path": second, "panes": []}),
        "reader",
    )
    .await;
    assert_eq!(readonly.0, 403);
    assert_eq!(readonly.1["code"], "INSUFFICIENT_SCOPE");
}

#[tokio::test]
async fn project_workspaces_corrupt_files_are_quarantined_on_read_and_never_overwritten_on_write() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let app = app(&home, temp.path());
    let target = project("Corrupt");

    std::fs::write(home.join("workspaces.json"), "{not json").unwrap();
    let read = call(
        &app,
        "GET",
        &format!("/api/project/workspace?path={}", encode(&target)),
        json!({}),
    )
    .await;
    assert!(read["workspace"].is_null());

    std::fs::write(
        home.join("workspaces.json"),
        r#"{"version":2,"workspaces":[]}"#,
    )
    .unwrap();
    let write = request(
        &app,
        "PUT",
        "/api/project/workspace",
        json!({"path": target, "panes": []}),
        "writer",
    )
    .await;
    assert_eq!(write.0, 500);
    assert_eq!(write.1["code"], "WORKSPACES_CORRUPT");
    let persisted = std::fs::read_to_string(home.join("workspaces.json")).unwrap();
    assert_eq!(persisted, r#"{"version":2,"workspaces":[]}"#);
}

#[tokio::test]
async fn project_workspaces_support_sixteen_panes_and_deep_layouts() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let app = app(&home, temp.path());
    let target = project("Vertical");
    let panes: Vec<Value> = (1..=16)
        .map(|index| json!({"id": format!("p{index}"), "cwd": target, "adapterId": "shell"}))
        .collect();
    let layout = json!({
        "type": "split", "dir": "row", "ratio": 0.5,
        "a": {"type": "leaf", "paneId": "p1"},
        "b": {
            "type": "split", "dir": "col", "ratio": 0.4,
            "a": {"type": "leaf", "paneId": "p2"},
            "b": {"type": "leaf", "paneId": "p3"}
        }
    });
    let saved = call(
        &app,
        "POST",
        "/api/project/workspace",
        json!({"path": target, "panes": panes, "layout": layout}),
    )
    .await;
    assert_eq!(saved["workspace"]["panes"].as_array().unwrap().len(), 16);
    assert_eq!(saved["workspace"]["layout"], layout);

    let mut deep = json!({"type": "leaf", "paneId": "p1"});
    for index in 2..=16 {
        deep = json!({
            "type": "split",
            "dir": if index % 2 == 0 { "col" } else { "row" },
            "ratio": 0.5,
            "a": deep,
            "b": {"type": "leaf", "paneId": format!("p{index}")}
        });
    }
    let deep_saved = call(
        &app,
        "PUT",
        "/api/project/workspace",
        json!({"path": project("Deep"), "panes": panes, "layout": deep}),
    )
    .await;
    assert_eq!(deep_saved["workspace"]["layout"], deep);
}

fn task_board(tasks: Value) -> Value {
    json!({"version":2, "revision":1, "tasks":tasks, "templates":[]})
}

async fn workbench_app(temp: &tempfile::TempDir) -> (std::path::PathBuf, Router) {
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("task-board.json"),
        task_board(json!([
            {"id": "t1", "title": "One", "status": "todo", "dependencies": []},
            {"id": "t2", "title": "Two", "status": "done", "dependencies": []},
            {"id": "t3", "title": "Three", "status": "todo", "dependencies": []},
            {"id": "t4", "title": "Four", "status": "in_progress", "dependencies": []},
            {"id": "t5", "title": "Five", "status": "todo", "dependencies": []}
        ]))
        .to_string(),
    )
    .unwrap();
    let app = app(&home, temp.path());
    (home, app)
}

#[tokio::test]
async fn workbench_focus_pins_previous_focus_and_conflicts() {
    let temp = tempfile::tempdir().unwrap();
    let (_home, app) = workbench_app(&temp).await;
    let initial = call(&app, "GET", "/api/workbench", json!({})).await;
    assert_eq!(initial["revision"], 0);
    assert_eq!(initial["openOnStart"], false);
    assert_eq!(initial["pins"], json!([]));
    assert!(initial["day"].as_str().unwrap().len() > 5);
    let day = initial["day"].as_str().unwrap().to_string();

    let stale = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 99, "openOnStart": true}),
        "writer",
    )
    .await;
    assert_eq!(stale.0, 409);
    assert_eq!(stale.1["code"], "PREF_CHANGED");

    let pinned = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 0, "pinned": true, "toolId": "notes"}),
    )
    .await;
    assert_eq!(pinned["revision"], 1);
    assert_eq!(pinned["pins"], json!(["notes"]));
    let bad_tool = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 1, "pinned": true, "toolId": "bad id!"}),
        "writer",
    )
    .await;
    assert_eq!(bad_tool.0, 400);

    let focused = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 1, "day": day, "focused": true, "taskId": "t1"}),
    )
    .await;
    assert_eq!(focused["revision"], 2);
    assert_eq!(focused["focus"], json!(["t1"]));

    let done = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 2, "day": day, "focused": true, "taskId": "t2"}),
        "writer",
    )
    .await;
    assert_eq!(done.0, 400);
    assert!(done.1["error"].as_str().unwrap().contains("已完成"));
    let missing = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 2, "day": day, "focused": true, "taskId": "nope"}),
        "writer",
    )
    .await;
    assert_eq!(missing.0, 400);
    let wrong_day = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 2, "day": "Sun Jan 01 2020", "focused": true, "taskId": "t3"}),
        "writer",
    )
    .await;
    assert_eq!(wrong_day.0, 409);
    assert_eq!(wrong_day.1["code"], "DAY_CHANGED");

    let focused = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 2, "day": day, "focused": true, "taskId": "t3"}),
    )
    .await;
    let focused = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": focused["revision"], "day": day, "focused": true, "taskId": "t4"}),
    )
    .await;
    assert_eq!(focused["focus"], json!(["t1", "t3", "t4"]));
    let limit = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": focused["revision"], "day": day, "focused": true, "taskId": "t5"}),
        "writer",
    )
    .await;
    assert_eq!(limit.0, 400);
    assert!(limit.1["error"].as_str().unwrap().contains("3 项"));

    let unfocused = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": focused["revision"], "day": day, "focused": false, "taskId": "t1", "returnToPrevious": true}),
    )
    .await;
    assert_eq!(unfocused["focus"], json!(["t3", "t4"]));
    assert_eq!(unfocused["previousFocus"], json!(["t1"]));

    let restored = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({
            "baseRevision": unfocused["revision"],
            "day": day,
            "restorePreviousFocus": ["t5", "t2", "t1"]
        }),
    )
    .await;
    assert_eq!(restored["previousFocus"], json!(["t1", "t5"]));

    let clear = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": restored["revision"], "day": day, "clearPreviousFocus": true}),
    )
    .await;
    assert_eq!(clear["previousFocus"], json!([]));

    let typed = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": clear["revision"], "expectedFocus": ["t3", "t4"], "openOnStart": true}),
    )
    .await;
    assert_eq!(typed["openOnStart"], true);
    let stale_focus = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": typed["revision"], "expectedFocus": ["t3"], "openOnStart": false}),
        "writer",
    )
    .await;
    assert_eq!(stale_focus.0, 409);
    assert_eq!(stale_focus.1["code"], "PREF_CHANGED");

    let readonly = request(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": typed["revision"], "openOnStart": false}),
        "reader",
    )
    .await;
    assert_eq!(readonly.0, 403);
}

#[tokio::test]
async fn workbench_day_rollover_moves_focus_to_previous_and_reconciles_closed_tasks() {
    let temp = tempfile::tempdir().unwrap();
    let (home, app) = workbench_app(&temp).await;
    let initial = call(&app, "GET", "/api/workbench", json!({})).await;
    let day = initial["day"].as_str().unwrap().to_string();
    let focused = call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": 0, "day": day, "focused": true, "taskId": "t1"}),
    )
    .await;
    call(
        &app,
        "PUT",
        "/api/workbench",
        json!({"baseRevision": focused["revision"], "day": day, "focused": true, "taskId": "t3"}),
    )
    .await;
    let mut stored: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join("workbench.json")).unwrap())
            .unwrap();
    stored["day"] = json!("Sun Jan 01 2020");
    std::fs::write(
        home.join("workbench.json"),
        serde_json::to_string_pretty(&stored).unwrap(),
    )
    .unwrap();
    let rolled = call(&app, "GET", "/api/workbench", json!({})).await;
    assert_eq!(rolled["focus"], json!([]));
    assert_eq!(rolled["previousFocus"], json!(["t1", "t3"]));
    assert_ne!(rolled["day"], "Sun Jan 01 2020");
    assert_eq!(rolled["revision"], stored["revision"].as_u64().unwrap() + 1);
}

#[tokio::test]
async fn workbench_notes_validate_paths_and_isolate_conflicts() {
    let temp = tempfile::tempdir().unwrap();
    let (home, app) = workbench_app(&temp).await;
    let first = project("NotesA");
    let second = project("NotesB");
    let read = call(
        &app,
        "GET",
        &format!("/api/workbench/note?path={}", encode(&first)),
        json!({}),
    )
    .await;
    assert_eq!(read["text"], "");

    let saved = call(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": first, "text": "hello", "previous": ""}),
    )
    .await;
    assert_eq!(saved["text"], "hello");
    let repeated = call(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": first, "text": "hello", "previous": "hello"}),
    )
    .await;
    assert_eq!(repeated["text"], "hello");
    let other = call(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": second, "text": "second", "previous": ""}),
    )
    .await;
    assert_eq!(other["text"], "second");
    let conflict = request(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": first, "text": "draft", "previous": "stale"}),
        "writer",
    )
    .await;
    assert_eq!(conflict.0, 409);
    assert_eq!(conflict.1["code"], "NOTE_CHANGED");
    let too_long = request(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": first, "text": "x".repeat(10001), "previous": "hello"}),
        "writer",
    )
    .await;
    assert_eq!(too_long.0, 400);
    let relative = request(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": "relative/path", "text": "x", "previous": ""}),
        "writer",
    )
    .await;
    assert_eq!(relative.0, 400);
    let deleted = call(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": second, "text": "", "previous": "second"}),
    )
    .await;
    assert_eq!(deleted["text"], "");
    let stored: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join("workbench-notes.json")).unwrap())
            .unwrap();
    assert_eq!(stored["notes"].as_object().unwrap().len(), 1);
    let readonly = request(
        &app,
        "PUT",
        "/api/workbench/note",
        json!({"path": first, "text": "blocked", "previous": "hello"}),
        "reader",
    )
    .await;
    assert_eq!(readonly.0, 403);
}
