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
use std::{fs, path::Path, process::Command};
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
