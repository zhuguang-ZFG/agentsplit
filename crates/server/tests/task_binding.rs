use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};
use tower::ServiceExt;

fn config(root: &Path, home: &Path) -> ServerConfig {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = root.into();
    config.home = home.into();
    config.port = 4310;
    config
}

fn make_app(temp: &tempfile::TempDir) -> (Router, AppState) {
    let state = AppState::new(config(temp.path(), &temp.path().join("home"))).unwrap();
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

fn board(revision: u64, tasks: Vec<Value>) -> Value {
    json!({"version": 2, "revision": revision, "tasks": tasks, "templates": []})
}

fn write_board(home: &Path, value: &Value) {
    fs::create_dir_all(home).unwrap();
    fs::write(
        home.join("task-board.json"),
        serde_json::to_string(value).unwrap(),
    )
    .unwrap();
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let result = Command::new(std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into()))
        .args(args)
        .current_dir(cwd)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8_lossy(&result.stdout).trim().to_string()
}

fn repository(root: &Path) -> std::path::PathBuf {
    let repo = root.join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.name", "Native Test"]);
    git(&repo, &["config", "user.email", "native@example.invalid"]);
    git(&repo, &["config", "core.autocrlf", "false"]);
    git(&repo, &["config", "commit.gpgSign", "false"]);
    fs::write(repo.join("base.txt"), "base\n").unwrap();
    git(&repo, &["add", "base.txt"]);
    git(&repo, &["commit", "-m", "initial"]);
    repo
}

fn stored_task(id: &str, extra: Value) -> Value {
    let mut task = json!({
        "id": id,
        "title": "Seeded task",
        "status": "in_progress",
        "priority": "normal",
        "projectPath": "",
        "worktreePath": "",
        "branch": "",
        "paneId": "",
        "paneCreatedAt": "",
        "agentId": "",
        "sessionId": "",
        "dependencies": [],
        "workspaceReleased": false,
        "startedAt": "2026-01-01T00:00:00.000Z",
        "finishedAt": "",
        "elapsedMs": 0,
        "activity": [],
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z"
    });
    if let (Some(target), Some(extra)) = (task.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
    task
}

#[tokio::test]
async fn pane_binding_validates_identity_project_and_records_activity() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("project");
    let other = temp.path().join("other");
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(&other).unwrap();
    let project_text = project.to_string_lossy().to_string();
    let other_text = other.to_string_lossy().to_string();
    let (app, state) = make_app(&temp);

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
    let created = pane["createdAt"].to_string();

    let missing = request(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Missing pane", "projectPath": project_text, "paneId": "missing", "paneCreatedAt": created}),
        "writer",
    )
    .await;
    assert_eq!(missing.0, 409);
    assert_eq!(missing.1["code"], "TASK_CONFLICT");
    assert!(missing.1["error"].as_str().unwrap().contains("所选窗格"));
    let empty = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(empty["revision"], 0);
    assert_eq!(empty["tasks"], json!([]));

    let created_task = call(
        &app,
        "POST",
        "/api/tasks",
        json!({
            "title": "Bound task",
            "projectPath": project_text,
            "paneId": pane_id,
            "paneCreatedAt": created
        }),
    )
    .await;
    assert_eq!(created_task["revision"], 1);
    let task = &created_task["task"];
    let id = task["id"].as_str().unwrap();
    assert_eq!(task["paneId"], pane_id);
    assert_eq!(task["paneCreatedAt"], created);
    assert_eq!(task["activity"][0]["text"], "创建任务");

    let mismatch = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{id}"),
        json!({"revision": 1, "paneId": pane_id, "paneCreatedAt": "0"}),
        "writer",
    )
    .await;
    assert_eq!(mismatch.0, 409);
    assert_eq!(mismatch.1["code"], "TASK_CONFLICT");
    let wrong_project = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{id}"),
        json!({"revision": 1, "projectPath": other_text}),
        "writer",
    )
    .await;
    assert_eq!(wrong_project.0, 409);
    assert_eq!(wrong_project.1["code"], "TASK_CONFLICT");
    let unchanged = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(unchanged["revision"], 1);
    let persisted = unchanged["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == id)
        .unwrap();
    assert_eq!(persisted["paneId"], pane_id);

    let unbound = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{id}"),
        json!({"revision": 1, "paneId": ""}),
    )
    .await;
    assert_eq!(unbound["revision"], 2);
    assert_eq!(unbound["task"]["paneId"], "");
    assert_eq!(unbound["task"]["paneCreatedAt"], "");
    assert_eq!(
        unbound["task"]["activity"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["text"],
        "取消关联窗格"
    );

    let rebound = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{id}"),
        json!({"revision": 2, "paneId": pane_id}),
    )
    .await;
    assert_eq!(rebound["revision"], 3);
    assert_eq!(rebound["task"]["paneId"], pane_id);
    assert_eq!(rebound["task"]["paneCreatedAt"], created);
    assert_eq!(
        rebound["task"]["activity"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["text"],
        format!("关联窗格：{pane_id}")
    );
    let readonly = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{id}"),
        json!({"revision": 3, "paneId": ""}),
        "reader",
    )
    .await;
    assert_eq!(readonly.0, 403);
    state.panes.close_all();
}

#[tokio::test]
async fn detaching_worktree_and_changing_pane_clear_dispatch_and_keep_directory() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().to_string_lossy().to_string();
    let worktree = temp
        .path()
        .join("feature-worktree")
        .to_string_lossy()
        .to_string();
    let home = temp.path().join("home");
    fs::create_dir_all(temp.path().join("feature-worktree")).unwrap();
    write_board(
        &home,
        &board(
            3,
            vec![stored_task(
                "wt-task",
                json!({
                    "projectPath": project,
                    "worktreePath": worktree,
                    "branch": "feat/worktree",
                    "paneId": "p1",
                    "paneCreatedAt": "11",
                    "agentId": "claude",
                    "dispatch": {"delivery": "assigned", "restarts": 0, "pid": 1}
                }),
            )],
        ),
    );
    let (app, state) = make_app(&temp);
    let detached = call(
        &app,
        "PATCH",
        "/api/tasks/wt-task",
        json!({"revision": 3, "detachWorktree": true}),
    )
    .await;
    assert_eq!(detached["revision"], 4);
    let task = &detached["task"];
    assert_eq!(task["worktreePath"], "");
    assert_eq!(task["paneId"], "");
    assert_eq!(task["paneCreatedAt"], "");
    assert!(task.get("dispatch").is_none());
    assert_eq!(task["branch"], "feat/worktree");
    assert!(
        task["activity"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["text"] == format!("已解除工作区关联，保留目录：{worktree}"))
    );
    assert!(temp.path().join("feature-worktree").is_dir());
    state.panes.close_all();

    let temp2 = tempfile::tempdir().unwrap();
    let home2 = temp2.path().join("home");
    write_board(
        &home2,
        &board(
            1,
            vec![stored_task(
                "pane-task",
                json!({
                    "paneId": "p1",
                    "paneCreatedAt": "11",
                    "dispatch": {"delivery": "assigned"}
                }),
            )],
        ),
    );
    let (app2, state2) = make_app(&temp2);
    let cleared = call(
        &app2,
        "PATCH",
        "/api/tasks/pane-task",
        json!({"revision": 1, "paneId": ""}),
    )
    .await;
    assert_eq!(cleared["revision"], 2);
    assert_eq!(cleared["task"]["paneId"], "");
    assert!(cleared["task"].get("dispatch").is_none());
    assert_eq!(
        cleared["task"]["activity"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["text"],
        "取消关联窗格"
    );
    state2.panes.close_all();
}

#[tokio::test]
async fn worktree_allocation_creates_reuses_and_routes_task_worktrees() {
    let temp = tempfile::tempdir().unwrap();
    let repo = repository(temp.path());
    let repo_text = repo.to_string_lossy().to_string();
    let (app, _state) = make_app(&temp);
    let first = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Worktree task", "projectPath": repo_text}),
    )
    .await;
    assert_eq!(first["revision"], 1);
    let first_id = first["task"]["id"].as_str().unwrap().to_string();
    let allocated = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{first_id}"),
        json!({"revision": 1, "allocateWorktree": {"branch": "feat/wt-autonomy"}}),
    )
    .await;
    assert_eq!(allocated["revision"], 2);
    let task = &allocated["task"];
    let worktree_path = task["worktreePath"].as_str().unwrap().to_string();
    assert_eq!(task["status"], "todo");
    assert_eq!(task["branch"], "feat/wt-autonomy");
    assert_eq!(task["paneId"], "");
    assert!(!task["checkpointPath"].as_str().unwrap().is_empty());
    let expected = temp.path().join("repo-worktrees").join("feat-wt-autonomy");
    assert_eq!(
        fs::canonicalize(&expected).unwrap(),
        fs::canonicalize(&worktree_path).unwrap()
    );
    assert_eq!(
        fs::read_to_string(Path::new(&worktree_path).join("base.txt")).unwrap(),
        "base\n"
    );
    assert_eq!(allocated["worktree"]["path"], worktree_path);
    assert_eq!(allocated["worktree"]["branch"], "feat/wt-autonomy");
    assert_eq!(allocated["worktree"]["exists"], true);
    assert_eq!(allocated["worktree"]["isMain"], false);
    assert_eq!(
        task["activity"].as_array().unwrap().last().unwrap()["text"],
        format!("已分配独立 Worktree：feat/wt-autonomy · {worktree_path}")
    );

    let repeated = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{first_id}"),
        json!({"revision": 2, "allocateWorktree": {"branch": "feat/wt-autonomy"}}),
    )
    .await;
    assert_eq!(repeated["revision"], 3);
    assert_eq!(repeated["task"]["worktreePath"], worktree_path);
    assert_eq!(repeated["worktree"]["path"], worktree_path);
    assert_eq!(repeated["task"]["activity"].as_array().unwrap().len(), 2);

    let early = call(
        &app,
        "POST",
        &format!("/api/tasks/{first_id}/worktree"),
        json!({"revision": 3, "branch": "feat/wt-autonomy"}),
    )
    .await;
    assert_eq!(early["revision"], 3);
    assert_eq!(early["task"]["worktreePath"], worktree_path);
    assert_eq!(early["worktree"]["branch"], "feat/wt-autonomy");
    assert_eq!(early["readyTasks"], json!([]));

    let wrong_branch = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{first_id}"),
        json!({"revision": 3, "allocateWorktree": {"branch": "other-branch"}}),
        "writer",
    )
    .await;
    assert_eq!(wrong_branch.0, 409);
    assert!(
        wrong_branch.1["error"]
            .as_str()
            .unwrap()
            .contains("关联工作区或分支已变化")
    );
    let both = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{first_id}"),
        json!({"revision": 3, "detachWorktree": true, "allocateWorktree": {"branch": "feat/wt-autonomy"}}),
        "writer",
    )
    .await;
    assert_eq!(both.0, 400);
    assert!(
        both.1["error"]
            .as_str()
            .unwrap()
            .contains("不能同时分配和解除工作区")
    );
    let wrong_method = request(
        &app,
        "GET",
        &format!("/api/tasks/{first_id}/worktree"),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(wrong_method.0, 404);

    let second = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Second", "projectPath": repo_text}),
    )
    .await;
    assert_eq!(second["revision"], 4);
    let second_id = second["task"]["id"].as_str().unwrap().to_string();
    let routed = call(
        &app,
        "POST",
        &format!("/api/tasks/{second_id}/worktree"),
        json!({"revision": 4, "branch": "route-branch"}),
    )
    .await;
    assert_eq!(routed["revision"], 5);
    assert_eq!(routed["task"]["branch"], "route-branch");
    let routed_path = routed["task"]["worktreePath"].as_str().unwrap().to_string();
    assert!(Path::new(&routed_path).join("base.txt").is_file());
    assert_eq!(routed["worktree"]["branch"], "route-branch");

    git(&repo, &["branch", "existing"]);
    let third = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Third", "projectPath": repo_text}),
    )
    .await;
    assert_eq!(third["revision"], 6);
    let third_id = third["task"]["id"].as_str().unwrap().to_string();
    let reused = call(
        &app,
        "PATCH",
        &format!("/api/tasks/{third_id}"),
        json!({"revision": 6, "allocateWorktree": {"branch": "existing"}}),
    )
    .await;
    assert_eq!(reused["revision"], 7);
    assert_eq!(reused["task"]["branch"], "existing");
    let reused_path = reused["task"]["worktreePath"].as_str().unwrap();
    assert!(Path::new(reused_path).join("base.txt").is_file());
    assert_eq!(reused["worktree"]["branch"], "existing");
    let readonly = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{third_id}"),
        json!({"revision": 7, "allocateWorktree": {"branch": "existing"}}),
        "reader",
    )
    .await;
    assert_eq!(readonly.0, 403);
}

#[tokio::test]
async fn worktree_allocation_rejects_invalid_state_branch_base_and_non_git() {
    let temp = tempfile::tempdir().unwrap();
    let repo = repository(temp.path());
    let repo_text = repo.to_string_lossy().to_string();
    let plain = temp.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    let (app, _state) = make_app(&temp);

    let done = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Done task", "status": "done", "projectPath": repo_text}),
    )
    .await;
    assert_eq!(done["revision"], 1);
    let done_id = done["task"]["id"].as_str().unwrap();
    let rejected_done = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{done_id}"),
        json!({"revision": 1, "allocateWorktree": {"branch": "done-branch"}}),
        "writer",
    )
    .await;
    assert_eq!(rejected_done.0, 400);
    assert!(
        rejected_done.1["error"]
            .as_str()
            .unwrap()
            .contains("待办或进行中")
    );

    let relative = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Relative", "projectPath": "relative/path"}),
    )
    .await;
    assert_eq!(relative["revision"], 2);
    let relative_id = relative["task"]["id"].as_str().unwrap();
    let rejected_relative = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{relative_id}"),
        json!({"revision": 2, "allocateWorktree": {"branch": "any-branch"}}),
        "writer",
    )
    .await;
    assert_eq!(rejected_relative.0, 400);
    assert!(
        rejected_relative.1["error"]
            .as_str()
            .unwrap()
            .contains("有效工程路径")
    );

    let valid = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Valid", "projectPath": repo_text}),
    )
    .await;
    assert_eq!(valid["revision"], 3);
    let valid_id = valid["task"]["id"].as_str().unwrap();
    let missing_branch = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"revision": 3, "allocateWorktree": {}}),
        "writer",
    )
    .await;
    assert_eq!(missing_branch.0, 400);
    assert!(
        missing_branch.1["error"]
            .as_str()
            .unwrap()
            .contains("分支名")
    );
    let bad_branch = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"revision": 3, "allocateWorktree": {"branch": "bad..branch"}}),
        "writer",
    )
    .await;
    assert_eq!(bad_branch.0, 400);
    assert_eq!(bad_branch.1["code"], "INVALID_BRANCH");
    let bad_base = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"revision": 3, "allocateWorktree": {"branch": "valid-branch", "base": "missing-ref"}}),
        "writer",
    )
    .await;
    assert_eq!(bad_base.0, 400);
    assert_eq!(bad_base.1["code"], "INVALID_BASE");
    let bad_shape = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"revision": 3, "allocateWorktree": ["branch"]}),
        "writer",
    )
    .await;
    assert_eq!(bad_shape.0, 400);
    assert!(
        bad_shape.1["error"]
            .as_str()
            .unwrap()
            .contains("工作区参数")
    );
    let review_conflict = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"revision": 3, "reviewAction": {"action": "record"}, "allocateWorktree": {"branch": "valid-branch"}}),
        "writer",
    )
    .await;
    assert_eq!(review_conflict.0, 400);
    assert!(
        review_conflict.1["error"]
            .as_str()
            .unwrap()
            .contains("审阅请求")
    );
    let missing_revision = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"allocateWorktree": {"branch": "valid-branch"}}),
        "writer",
    )
    .await;
    assert_eq!(missing_revision.0, 400);
    assert!(
        missing_revision.1["error"]
            .as_str()
            .unwrap()
            .contains("revision")
    );
    let stale = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{valid_id}"),
        json!({"revision": 2, "allocateWorktree": {"branch": "valid-branch"}}),
        "writer",
    )
    .await;
    assert_eq!(stale.0, 409);
    assert_eq!(stale.1["code"], "TASK_REVISION");
    let board = call(&app, "GET", "/api/tasks", json!({})).await;
    assert_eq!(board["revision"], 3);

    let non_git = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title": "Non git", "projectPath": plain.to_string_lossy()}),
    )
    .await;
    assert_eq!(non_git["revision"], 4);
    let non_git_id = non_git["task"]["id"].as_str().unwrap();
    let rejected_non_git = request(
        &app,
        "PATCH",
        &format!("/api/tasks/{non_git_id}"),
        json!({"revision": 4, "allocateWorktree": {"branch": "no-git"}}),
        "writer",
    )
    .await;
    assert_eq!(rejected_non_git.0, 400);
    assert_eq!(rejected_non_git.1["code"], "NOT_GIT");
}
