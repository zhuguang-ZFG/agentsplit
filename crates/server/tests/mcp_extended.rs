use agentsplit_server::{
    AppState, build_app,
    config::ServerConfig,
    mcp::{Client, tools_for_profile},
};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Request as AxumRequest, State},
    http::Request,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};
use tower::ServiceExt;

async fn record_mcp_api(
    State(records): State<Arc<Mutex<Vec<Value>>>>,
    request: AxumRequest,
) -> axum::Json<Value> {
    let method = request.method().to_string();
    let uri = request.uri().clone();
    let bytes = to_bytes(request.into_body(), usize::MAX).await.unwrap();
    let body: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    records.lock().unwrap().push(json!({
        "method": method,
        "path": uri.path(),
        "query": uri.query(),
        "body": body,
    }));
    axum::Json(json!({"ok": true}))
}

fn config(root: &Path, home: &Path, port: u16) -> ServerConfig {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = root.into();
    config.home = home.into();
    config.port = port;
    config
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    body: Value,
    token: &str,
    port: u16,
) -> (u16, Value) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("127.0.0.1:{port}"))
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn call(app: &Router, method: &str, path: &str, body: Value, port: u16) -> Value {
    let (status, body) = request(app, method, path, body, "writer", port).await;
    assert!(
        (200..300).contains(&status),
        "{method} {path} failed: {status} {body}"
    );
    body
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {:?} failed: {}{}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn init_repo(path: &Path) {
    fs::create_dir_all(path).unwrap();
    run_git(path, &["init"]);
    run_git(path, &["config", "user.name", "AgentSplit"]);
    run_git(path, &["config", "user.email", "agentsplit@example.com"]);
    fs::write(path.join("README.md"), "hello\n").unwrap();
    run_git(path, &["add", "README.md"]);
    run_git(path, &["commit", "-m", "init"]);
}

#[tokio::test]
async fn mcp_extended_tools_are_profile_visible_and_callable() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    let home = temp.path().join("home");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&home).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = config(&root, &home, port);
    config.port = port;
    let state = AppState::new(config.clone()).unwrap();
    let (app, state) = (build_app(state.clone()), state);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });

    let client = Client::new(&format!("http://127.0.0.1:{port}"), "writer".into()).unwrap();

    let full = tools_for_profile("full");
    for name in [
        "audit_log",
        "agent_collab",
        "git_fetch",
        "git_pull",
        "git_merge",
        "close_pane",
        "restart_pane",
        "worktree_list",
        "worktree_create",
        "worktree_prune",
        "project_budget",
        "session_usage",
    ] {
        assert!(
            full.iter().any(|tool| tool["name"] == name),
            "missing {name} in full profile"
        );
    }
    // Profile visibility follows existing mcp.json metadata (not edited): agent_collab is in planner/core/executor;
    // the other new tools are currently exposed in full only.
    let planner = tools_for_profile("planner");
    assert!(
        planner.iter().any(|tool| tool["name"] == "agent_collab"),
        "missing agent_collab in planner profile"
    );
    for name in [
        "audit_log",
        "git_fetch",
        "git_pull",
        "git_merge",
        "close_pane",
        "restart_pane",
        "worktree_list",
        "worktree_create",
        "worktree_prune",
    ] {
        assert!(
            !planner.iter().any(|tool| tool["name"] == name),
            "{name} should not be in planner profile"
        );
    }

    // audit_log
    let audit = client
        .call("audit_log", &json!({"limit": 5}), "full")
        .await
        .unwrap();
    assert!(
        audit["entries"].is_array(),
        "audit entries should be array: {audit}"
    );

    // project_budget + session_usage read-only routes
    let budget = client
        .call(
            "project_budget",
            &json!({"path": root.to_string_lossy()}),
            "full",
        )
        .await
        .unwrap();
    assert!(budget["budget"].is_object(), "{budget}");
    assert!(
        budget["projectPath"].as_str().unwrap().ends_with("project"),
        "{budget}"
    );
    let checked = client
        .call(
            "project_budget",
            &json!({"action": "check", "path": root.to_string_lossy()}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(checked["enabled"], false);
    assert_eq!(checked["exceeded"], false);
    let usage = client
        .call(
            "session_usage",
            &json!({"path": root.to_string_lossy()}),
            "full",
        )
        .await
        .unwrap();
    assert!(usage["rows"].is_array(), "{usage}");
    assert!(usage["coverage"].is_object(), "{usage}");

    // agent_collab: send/inbox/ack/clear + unknown action rejection
    let sent = client
        .call(
            "agent_collab",
            &json!({"action":"send","to":"  coder  ","from":" planner ","kind":"handoff","goal":" g ","summary":" s ","files":["a.rs"]}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(sent["ok"], true);
    let id = sent["message"]["id"].as_str().unwrap().to_string();
    assert_eq!(sent["message"]["to"], "coder");
    assert_eq!(sent["message"]["from"], "planner");

    let inbox = client
        .call(
            "agent_collab",
            &json!({"action":"inbox","to":"coder","limit":10}),
            "full",
        )
        .await
        .unwrap();
    let messages = inbox["messages"].as_array().cloned().unwrap_or_default();
    assert!(
        messages.iter().any(|m| m["id"] == id),
        "inbox missing sent message: {inbox}"
    );

    let acked = client
        .call("agent_collab", &json!({"action":"ack","id":id}), "full")
        .await
        .unwrap();
    assert_eq!(acked["ok"], true);
    assert_eq!(acked["message"]["status"], "acked");

    let cleared = client
        .call(
            "agent_collab",
            &json!({"action":"clear","to":"coder"}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(cleared["ok"], true);
    let removed = cleared["removed"]
        .as_u64()
        .or_else(|| cleared["cleared"].as_u64())
        .unwrap_or(0);
    assert!(removed >= 1, "clear result: {cleared}");

    // remote_workspaces validates optional projectPath length and keeps the legacy missing-id message.
    let saved_remote = client
        .call(
            "remote_workspaces",
            &json!({
                "action":"save",
                "name":"Backend",
                "remote":{"kind":"ssh","host":"example.com","cwd":"/srv/app"}
            }),
            "full",
        )
        .await
        .unwrap();
    let workspace_id = saved_remote["workspace"]["id"].as_str().unwrap();
    let too_long_path = "x".repeat(2049);
    let too_long = client
        .call(
            "remote_workspaces",
            &json!({"action":"open","id":workspace_id,"projectPath":too_long_path}),
            "full",
        )
        .await
        .unwrap_err();
    assert_eq!(too_long.status, 400);
    assert_eq!(too_long.body.error, "projectPath 超过 2048 字符");
    let missing_workspace = client
        .call(
            "remote_workspaces",
            &json!({"action":"open","id":"rw_missing"}),
            "full",
        )
        .await
        .unwrap_err();
    assert_eq!(missing_workspace.status, 404);
    assert_eq!(missing_workspace.body.error, "远程工作区不存在：rw_missing");
    assert_eq!(
        missing_workspace.body.code.as_deref(),
        Some("WORKSPACE_NOT_FOUND")
    );

    let bad = client
        .call("agent_collab", &json!({"action":"nope"}), "full")
        .await;
    let err = bad.unwrap_err();
    assert_eq!(err.status, 400);
    let msg = err.body.error.as_str();
    assert!(msg.contains("arguments.action"), "{msg}");

    // worktree_list + worktree_prune on temp git repo
    let repo = temp.path().join("repo");
    init_repo(&repo);
    let listed = client
        .call(
            "worktree_list",
            &json!({"path": repo.to_string_lossy()}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(listed["isGit"], true);
    assert!(
        listed["worktrees"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["isMain"] == true)
    );

    let pruned = client
        .call(
            "worktree_prune",
            &json!({"path": repo.to_string_lossy(), "dryRun": true}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(pruned["ok"], true);
    assert_eq!(pruned["dryRun"], true);

    let created_wt = temp.path().join("mcp-created-worktree");
    let created = client
        .call(
            "worktree_create",
            &json!({"path": repo.to_string_lossy(), "branch": "mcp-branch", "targetPath": created_wt}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(created["worktree"]["branch"], "mcp-branch");
    assert!(created_wt.join("README.md").is_file());

    // git_fetch / git_pull / git_merge path mapping (local bare remote + local branch)
    let remote = temp.path().join("remote.git");
    run_git(temp.path(), &["init", "--bare", remote.to_str().unwrap()]);
    run_git(
        &repo,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    run_git(&repo, &["push", "-u", "origin", "HEAD"]);
    let fetched = client
        .call(
            "git_fetch",
            &json!({"path": repo.to_string_lossy(), "remote": "origin", "prune": true}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(fetched["ok"], true);

    let other = temp.path().join("other");
    run_git(
        temp.path(),
        &["clone", remote.to_str().unwrap(), other.to_str().unwrap()],
    );
    run_git(&other, &["config", "user.name", "AgentSplit"]);
    run_git(&other, &["config", "user.email", "agentsplit@example.com"]);
    fs::write(other.join("README.md"), "hello\nremote\n").unwrap();
    run_git(&other, &["add", "README.md"]);
    run_git(&other, &["commit", "-m", "remote change"]);
    run_git(&other, &["push"]);

    let pulled = client
        .call(
            "git_pull",
            &json!({"path": repo.to_string_lossy(), "rebase": false, "ffOnly": false}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(pulled["ok"], true);
    assert!(
        fs::read_to_string(repo.join("README.md"))
            .unwrap()
            .contains("remote")
    );

    run_git(&repo, &["checkout", "-b", "feature/merge"]);
    fs::write(repo.join("feature.txt"), "feature\n").unwrap();
    run_git(&repo, &["add", "feature.txt"]);
    run_git(&repo, &["commit", "-m", "feature"]);
    run_git(&repo, &["checkout", "-"]);
    let main_branch = run_git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let merged = client
        .call(
            "git_merge",
            &json!({"path": repo.to_string_lossy(), "source": "feature/merge", "noFf": true, "message": "merge feature"}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(merged["ok"], true);
    assert!(
        repo.join("feature.txt").exists(),
        "merge should bring feature.txt into {main_branch}"
    );

    // close_pane / restart_pane via real spawned pane
    let spawned = call(
        &Router::new().merge(build_app(state.clone())),
        "POST",
        "/api/panes",
        json!({
            "title": "mcp-ext",
            "cwd": root.to_string_lossy(),
            "adapterId": "shell"
        }),
        port,
    )
    .await;
    let pane_id = spawned["pane"]["id"].as_str().unwrap().to_string();
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;

    let closed = client
        .call("close_pane", &json!({"paneId": pane_id}), "full")
        .await
        .unwrap();
    assert_eq!(closed["ok"], true);

    // restart after close should fail with PANE_NOT_FOUND (mapped) - proves route mapping
    let restarted = client
        .call("restart_pane", &json!({"paneId": pane_id}), "full")
        .await;
    assert!(restarted.is_err(), "restart of closed pane should fail");

    stop.send(()).unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn extra_mcp_tools_validate_legacy_arguments() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    let home = temp.path().join("home");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&home).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut server_config = config(&root, &home, port);
    server_config.port = port;
    let state = AppState::new(server_config).unwrap();
    let app = build_app(state);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let client = Client::new(&format!("http://127.0.0.1:{port}"), "writer".into()).unwrap();

    let archive_list = client
        .call(
            "comparison_archive",
            &json!({"projectPath": root.to_string_lossy()}),
            "full",
        )
        .await
        .unwrap();
    assert!(archive_list.is_object(), "{archive_list}");
    let archive_clear = client
        .call(
            "comparison_archive",
            &json!({"projectPath": root.to_string_lossy(), "action":"clear"}),
            "full",
        )
        .await
        .unwrap();
    assert!(archive_clear.is_object(), "{archive_clear}");
    let history_list = client
        .call(
            "delegation_history",
            &json!({"projectPath": root.to_string_lossy()}),
            "full",
        )
        .await
        .unwrap();
    assert!(history_list.is_object(), "{history_list}");
    let history_clear = client
        .call(
            "delegation_history",
            &json!({"projectPath": root.to_string_lossy(), "action":"clear"}),
            "full",
        )
        .await
        .unwrap();
    assert!(history_clear.is_object(), "{history_clear}");

    let missing_job = client
        .call("remote_job", &json!({}), "full")
        .await
        .unwrap_err();
    assert_eq!(missing_job.status, 400);
    assert_eq!(missing_job.body.error, "jobId 必须是非空字符串");
    let missing_outbox_id = client
        .call("webhook_outbox", &json!({"action":"retry"}), "full")
        .await
        .unwrap_err();
    assert_eq!(missing_outbox_id.status, 400);
    assert_eq!(missing_outbox_id.body.error, "id 必须是非空字符串");
    let empty_task_id = client
        .call("preview_dispatch", &json!({"taskIds":[""]}), "full")
        .await
        .unwrap_err();
    assert_eq!(empty_task_id.status, 400);
    assert_eq!(empty_task_id.body.error, "taskIds 只能包含非空字符串");
    let invalid_dispatch_item = client
        .call(
            "dispatch_tasks",
            &json!({"revision":0,"items":[{}]}),
            "full",
        )
        .await
        .unwrap_err();
    assert_eq!(invalid_dispatch_item.status, 400);
    assert_eq!(
        invalid_dispatch_item.body.error,
        "items 每项必须包含任务 id"
    );
    let empty_checkpoint_path = client
        .call("checkpoint_diff", &json!({"path":"","id":"x"}), "full")
        .await
        .unwrap_err();
    assert_eq!(empty_checkpoint_path.status, 400);
    assert_eq!(empty_checkpoint_path.body.error, "path 必须是非空字符串");
    let empty_restore_files = client
        .call(
            "restore_checkpoint",
            &json!({"path":root.to_string_lossy(),"id":"x","files":[""]}),
            "full",
        )
        .await
        .unwrap_err();
    assert_eq!(empty_restore_files.status, 400);
    assert_eq!(empty_restore_files.body.error, "files 只能包含非空字符串");
    let empty_command = client
        .call(
            "remote_exec",
            &json!({"command":"   ","workspaceId":"rw_test"}),
            "full",
        )
        .await
        .unwrap_err();
    assert_eq!(empty_command.status, 400);
    assert_eq!(empty_command.body.error, "command 必须是非空字符串");
    let missing_selector = client
        .call("remote_exec", &json!({"command":"echo hi"}), "full")
        .await
        .unwrap_err();
    assert_eq!(missing_selector.status, 400);
    assert_eq!(
        missing_selector.body.error,
        "必须提供 workspaceId、role 或 name 之一"
    );
    let sync_timeout = client
        .call(
            "remote_exec",
            &json!({"command":"echo hi","workspaceId":"rw_test","timeoutMs":700000}),
            "full",
        )
        .await
        .unwrap_err();
    assert_eq!(sync_timeout.status, 400);
    assert_eq!(
        sync_timeout.body.error,
        "timeoutMs 必须是 1000–600000 的整数"
    );

    stop.send(()).unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn remote_mcp_tools_map_legacy_requests() {
    let records = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .fallback(record_mcp_api)
        .with_state(records.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let client = Client::new(&format!("http://127.0.0.1:{port}"), "writer".into()).unwrap();

    assert_eq!(
        client
            .call(
                "remote_probe",
                &json!({"role":" build ","timeoutMs":5000}),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call(
                "remote_sync",
                &json!({
                    "workspaceId":" rw_1 ",
                    "localPath":"/a ",
                    "remotePath":" ",
                    "queueTimeoutMs":0,
                    "incremental":false
                }),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call(
                "remote_exec",
                &json!({
                    "workspaceId":" rw_1 ",
                    "command":"echo hi",
                    "background":true,
                    "timeoutMs":60000,
                    "queueTimeoutMs":1000
                }),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call(
                "remote_worker",
                &json!({
                    "action":"run",
                    "workspaceId":" rw_1 ",
                    "command":" echo hi ",
                    "jobId":" rj_1 ",
                    "source":"auto",
                    "incremental":true
                }),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call(
                "remote_fetch",
                &json!({"name":" node ","remotePath":" ","queueTimeoutMs":2000}),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call(
                "review_diff",
                &json!({"path":" /p ","timeoutMs":60000}),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call("code_intelligence", &json!({"action":"outline"}), "full")
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call("model_route", &json!({"action":"route"}), "full")
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        client
            .call(
                "model_route",
                &json!({"action":"outcome","ok":true,"model":"m","durationMs":1.0}),
                "full"
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );

    let requests = records.lock().unwrap().clone();
    assert_eq!(requests.len(), 9);
    assert_eq!(requests[0]["method"], "GET");
    assert_eq!(requests[0]["path"], "/api/remote-probe");
    let query = requests[0]["query"].as_str().unwrap();
    assert!(query.contains("role=build"), "{query}");
    assert!(query.contains("timeoutMs=5000"), "{query}");
    assert_eq!(requests[1]["method"], "POST");
    assert_eq!(requests[1]["path"], "/api/remote-sync");
    assert_eq!(
        requests[1]["body"],
        json!({
            "workspaceId":"rw_1",
            "localPath":"/a",
            "remotePath":"",
            "queueTimeoutMs":0,
            "incremental":false
        })
    );
    assert_eq!(requests[2]["path"], "/api/remote-exec");
    assert_eq!(
        requests[2]["body"],
        json!({
            "workspaceId":"rw_1",
            "command":"echo hi",
            "background":true,
            "timeoutMs":60000,
            "queueTimeoutMs":1000
        })
    );
    assert_eq!(requests[3]["path"], "/api/remote-worker");
    assert_eq!(
        requests[3]["body"],
        json!({
            "action":"run",
            "workspaceId":"rw_1",
            "command":"echo hi",
            "jobId":"rj_1",
            "source":"auto",
            "incremental":true
        })
    );
    assert_eq!(requests[4]["path"], "/api/remote-fetch");
    assert_eq!(
        requests[4]["body"],
        json!({"name":"node","remotePath":"","queueTimeoutMs":2000})
    );
    assert_eq!(requests[5]["path"], "/api/review-diff");
    assert_eq!(
        requests[5]["body"],
        json!({"path":" /p ","timeoutMs":60000})
    );
    assert_eq!(requests[6]["method"], "GET");
    assert_eq!(requests[6]["path"], "/api/code-index/outline");
    assert!(requests[6]["query"].is_null(), "{}", requests[6]);
    assert_eq!(requests[7]["path"], "/api/model-route");
    assert_eq!(
        requests[7]["body"],
        json!({
            "role":"executor",
            "adapterId":null,
            "executorModel":"",
            "taskType":"general",
            "escalate":false,
            "difficulty":"auto",
            "excludeModels":[]
        })
    );
    assert_eq!(requests[8]["path"], "/api/model-outcome");
    assert_eq!(
        requests[8]["body"],
        json!({
            "model":"m",
            "role":"executor",
            "taskType":"general",
            "ok":true,
            "escalated":false,
            "durationMs":1
        })
    );

    stop.send(()).unwrap();
    server.await.unwrap();
}
