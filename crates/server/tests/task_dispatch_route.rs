use agentsplit_server::{AppState, SessionUsageEnv, build_app, config::ServerConfig};
use agentsplit_terminal::SpawnOptions;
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

fn make_app(temp: &tempfile::TempDir, port: u16) -> (Router, AppState, String, String) {
    let root = temp.path().join("project");
    fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let home = temp.path().join("home");
    let mut config = ServerConfig::default().with_token("writer".into());
    config.cwd = root.clone();
    config.home = home;
    config.port = port;
    config.session_usage_env = Some(SessionUsageEnv::for_home(temp.path().join("userhome")));
    let state = AppState::new(config).unwrap();
    (
        build_app(state.clone()),
        state,
        clean_path(&root),
        temp.path().join("home").to_string_lossy().to_string(),
    )
}

async fn request(app: &Router, method: &str, path: &str, body: Value, port: u16) -> (u16, Value) {
    let req = Request::builder()
        .uri(path)
        .method(method)
        .header("host", format!("127.0.0.1:{port}"))
        .header("authorization", "Bearer writer");
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 4 * 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

fn write_board(home: &str, board: &Value) {
    fs::create_dir_all(home).unwrap();
    fs::write(
        Path::new(home).join("task-board.json"),
        serde_json::to_string(board).unwrap(),
    )
    .unwrap();
}

fn read_board(home: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(Path::new(home).join("task-board.json")).unwrap())
        .unwrap()
}

fn board(revision: u64, tasks: Vec<Value>) -> Value {
    json!({
        "version": 2,
        "revision": revision,
        "tasks": tasks,
        "templates": [],
    })
}

fn task(id: &str, title: &str, project: &str) -> Value {
    json!({
        "id": id,
        "title": title,
        "description": "dispatch fixture",
        "status": "todo",
        "priority": "normal",
        "projectPath": project,
        "worktreePath": "",
        "branch": "",
        "agentId": "",
        "sessionId": "",
        "paneId": "",
        "paneCreatedAt": "",
        "workspaceReleased": false,
        "startedAt": "",
        "finishedAt": "",
        "elapsedMs": 0,
        "dependencies": [],
        "activity": [],
        "reviews": [],
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z",
    })
}

fn spawn_idle_agent(state: &AppState, root: &str) -> String {
    let mut options = SpawnOptions::shell(root.into());
    options.project_path = Some(root.to_string());
    let pane = state.panes.spawn(options).unwrap();
    let id = pane["id"].as_str().unwrap().to_string();
    state
        .panes
        .update_runtime(
            &id,
            &json!({
                "agent": {"id": "claude", "name": "Claude", "source": "process", "process": {"pid": 4242}},
                "agentSession": null,
                "status": "idle",
                "statusSource": "process",
                "inputLocked": false,
                "delegatePending": false,
                "remote": null,
                "programStatus": null,
                "screenHints": {},
                "stateChangedAt": 1,
            }),
        )
        .unwrap();
    id
}

fn plan_item(id: &str, plan: &Value) -> Value {
    json!({
        "id": id,
        "target": plan["target"],
        "root": plan["root"],
        "branch": plan["branch"],
        "head": plan["head"],
    })
}

#[tokio::test]
async fn dispatch_preview_assign_and_send_flow() {
    let temp = tempfile::tempdir().unwrap();
    let port = 4321;
    let (app, state, root, home) = make_app(&temp, port);
    let second_root = temp.path().join("project2");
    fs::create_dir_all(&second_root).unwrap();
    let second_root = clean_path(&second_root.canonicalize().unwrap());
    write_board(
        &home,
        &board(
            1,
            vec![
                task("t-assign", "Only task", &root),
                task("t-send", "Please task", &second_root),
            ],
        ),
    );
    let pane_id = spawn_idle_agent(&state, &root);
    let second_pane_id = spawn_idle_agent(&state, &second_root);

    let (status, preview) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "preview", "items": [{"id": "t-assign"}]}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{preview}");
    assert_eq!(preview["revision"], 1);
    let plan = preview["plan"].as_array().unwrap();
    assert_eq!(plan.len(), 1);
    assert_eq!(plan[0]["id"], "t-assign");
    assert_eq!(plan[0]["target"]["id"], pane_id);
    assert_eq!(plan[0]["target"]["agentId"], "claude");
    assert_eq!(plan[0]["branch"], Value::Null);
    assert_eq!(preview["budget"]["projects"][0]["enabled"], false);
    assert_eq!(preview["budget"]["indeterminate"], false);

    let (status, stale) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "assign", "items": [{"id": "t-assign"}]}),
        port,
    )
    .await;
    assert_eq!(status, 409, "{stale}");
    assert_eq!(stale["code"], "TASK_CONFLICT");
    assert!(
        stale["error"].as_str().unwrap().contains("请重新预览"),
        "{stale}"
    );

    let (status, assigned) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({
            "action": "assign",
            "items": [plan_item("t-assign", &plan[0])],
        }),
        port,
    )
    .await;
    assert_eq!(status, 200, "{assigned}");
    assert_eq!(assigned["revision"], 2);
    assert_eq!(assigned["deliveries"]["t-assign"], "assigned");
    assert_eq!(assigned["sent"], json!([]));
    assert!(
        assigned["batchId"]
            .as_str()
            .is_some_and(|id| id.len() == 36)
    );
    let saved = read_board(&home);
    let assigned_task = &saved["tasks"][0];
    assert_eq!(assigned_task["status"], "in_progress");
    assert_eq!(assigned_task["paneId"], pane_id);
    assert_eq!(assigned_task["agentId"], "claude");
    assert_eq!(assigned_task["sessionId"], "");
    assert_eq!(assigned_task["dispatch"]["delivery"], "assigned");
    assert_eq!(assigned_task["dispatch"]["pid"], 4242);
    assert_eq!(assigned_task["workspaceReleased"], false);
    assert!(
        assigned_task["activity"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("仅关联，未发送")
    );

    let (status, preview) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "preview", "items": [{"id": "t-send"}]}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{preview}");
    let plan = preview["plan"].as_array().unwrap();
    assert_eq!(plan[0]["target"]["id"], second_pane_id);
    let (status, sent) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({
            "action": "send",
            "items": [{
                "id": "t-send",
                "target": plan[0]["target"],
                "root": plan[0]["root"],
                "branch": plan[0]["branch"],
                "head": plan[0]["head"],
                "prompt": "please run task",
            }],
        }),
        port,
    )
    .await;
    assert_eq!(status, 200, "{sent}");
    assert_eq!(sent["revision"], 4);
    assert_eq!(sent["sent"], json!(["t-send"]));
    assert_eq!(sent["deliveries"]["t-send"], "written");
    let saved = read_board(&home);
    let sent_task = &saved["tasks"][1];
    assert_eq!(sent_task["status"], "in_progress");
    assert_eq!(sent_task["dispatch"]["delivery"], "written");
    assert!(
        sent_task["activity"].as_array().unwrap().last().unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("已写入窗格")
    );
    assert_eq!(state.panes.get(&pane_id).unwrap()["status"], "idle");
}

#[tokio::test]
async fn dispatch_rejects_invalid_requests_and_missing_agents() {
    let temp = tempfile::tempdir().unwrap();
    let port = 4322;
    let (app, _state, root, home) = make_app(&temp, port);
    write_board(&home, &board(3, vec![task("t1", "Task", &root)]));

    let (status, body) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "preview", "items": []}),
        port,
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["code"], "INVALID_ARGUMENTS");

    let (status, body) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "preview", "items": [{"id": "t1"}, {"id": "t1"}]}),
        port,
    )
    .await;
    assert_eq!(status, 400, "{body}");

    let (status, body) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({
            "action": "send",
            "items": [{"id": "t1", "prompt": "line1\nline2"}],
        }),
        port,
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("1–6000 字符的单行提示")
    );

    let (status, body) = request(&app, "GET", "/api/tasks/dispatch", json!({}), port).await;
    assert_eq!(status, 405, "{body}");
    assert_eq!(body["code"], "METHOD_NOT_ALLOWED");

    // No idle agent exists yet: planning fails before any board mutation.
    let (status, body) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "preview", "items": [{"id": "t1"}]}),
        port,
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["code"], "TASK_CONFLICT");
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("此目录暂无可用 Agent"),
        "{body}"
    );
    assert_eq!(read_board(&home)["revision"], 3);
}

#[tokio::test]
async fn dispatch_budget_indeterminate_blocks_until_operator_override() {
    let temp = tempfile::tempdir().unwrap();
    let port = 4323;
    let (app, state, root, home) = make_app(&temp, port);
    // An oversized Pi session tail marks usage truncated, which makes the budget
    // indeterminate regardless of the host machine.
    let pi_session = temp
        .path()
        .join("userhome")
        .join(".pi")
        .join("agent")
        .join("sessions")
        .join("--project--")
        .join("truncated.jsonl");
    fs::create_dir_all(pi_session.parent().unwrap()).unwrap();
    let header = json!({
        "type": "session", "id": "truncated", "cwd": root,
        "timestamp": "2026-01-01T00:00:00Z",
    });
    fs::write(
        &pi_session,
        format!("{header}\n{}\n", "x".repeat(2 * 1024 * 1024 + 16)),
    )
    .unwrap();
    write_board(
        &home,
        &board(7, vec![task("t-budget", "Budget task", &root)]),
    );
    let budget_key = if cfg!(windows) {
        root.to_lowercase()
    } else {
        root.clone()
    };
    fs::write(
        Path::new(&home).join("project-budgets.json"),
        serde_json::to_string(&json!({
            "version": 2,
            "revision": 1,
            "projects": {
                budget_key: {
                    "projectPath": root,
                    "dayLimitUsd": 5.0,
                    "monthLimitUsd": null,
                    "updatedAt": 1700000000000i64,
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    spawn_idle_agent(&state, &root);

    let (status, preview) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({"action": "preview", "items": [{"id": "t-budget"}]}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{preview}");
    let budget = &preview["budget"];
    assert_eq!(budget["indeterminate"], true);
    assert_eq!(budget["exceeded"], false);
    assert_eq!(budget["projects"][0]["enabled"], true);
    assert_eq!(budget["projects"][0]["budget"]["dayLimitUsd"], 5.0);
    assert_eq!(budget["projects"][0]["periods"][0]["label"], "今日");
    assert_eq!(budget["projects"][0]["usage"]["truncated"], 1);
    assert_eq!(
        budget["projects"][0]["usage"]["coverage"]["openCode"],
        "missing"
    );
    let plan = preview["plan"].as_array().unwrap();
    assert_eq!(plan.len(), 1);

    let (status, blocked) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({
            "action": "assign",
            "items": [plan_item("t-budget", &plan[0])],
        }),
        port,
    )
    .await;
    assert_eq!(status, 409, "{blocked}");
    assert_eq!(blocked["code"], "BUDGET_INDETERMINATE");
    assert!(
        blocked["error"]
            .as_str()
            .unwrap()
            .contains("工程用量统计不完整")
    );
    assert_eq!(blocked["details"]["budget"]["projects"][0]["enabled"], true);
    assert_eq!(read_board(&home)["revision"], 7);

    let (status, forbidden) = request(
        &app,
        "POST",
        "/api/tasks/dispatch",
        json!({
            "action": "assign",
            "overrideBudget": true,
            "items": [plan_item("t-budget", &plan[0])],
        }),
        port,
    )
    .await;
    assert_eq!(status, 409, "{forbidden}");
    assert_eq!(forbidden["code"], "BUDGET_OVERRIDE_FORBIDDEN");
    assert!(
        forbidden["error"]
            .as_str()
            .unwrap()
            .contains("AGENTSPLIT_ALLOW_BUDGET_OVERRIDE=1")
    );
    assert_eq!(forbidden["details"]["budget"]["indeterminate"], true);
    assert_eq!(read_board(&home)["revision"], 7);
}
