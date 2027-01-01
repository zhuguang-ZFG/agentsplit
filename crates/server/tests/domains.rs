use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{path::Path, process::Command};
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
async fn request(
    app: &Router,
    method: &str,
    path: &str,
    body: Value,
    token: &str,
    mcp: bool,
) -> (u16, Value) {
    let mut req = Request::builder()
        .uri(path)
        .method(method)
        .header("host", "127.0.0.1:4310")
        .header("authorization", format!("Bearer {token}"));
    if mcp {
        req = req.header("x-agentsplit-client", "mcp");
    }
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
    let (status, data) = request(app, method, path, body, "writer", false).await;
    assert!(
        (200..300).contains(&status),
        "{method} {path}: {status} {data}"
    );
    data
}
fn git(path: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .args(args)
        .current_dir(path)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8_lossy(&result.stdout).trim().into()
}
fn repository(temp: &tempfile::TempDir) {
    // Test-only application data lives alongside the fixture repository.
    git(temp.path(), &["init", "-b", "main"]);
    std::fs::write(temp.path().join(".git/info/exclude"), "/home/\n").unwrap();
    git(temp.path(), &["config", "user.name", "Native Test"]);
    git(
        temp.path(),
        &["config", "user.email", "native@example.invalid"],
    );
    git(temp.path(), &["config", "core.autocrlf", "false"]);
    git(temp.path(), &["config", "commit.gpgSign", "false"]);
    std::fs::write(temp.path().join("hello.txt"), "hello\n").unwrap();
    git(temp.path(), &["add", "hello.txt"]);
    git(temp.path(), &["commit", "-m", "initial"]);
}

#[tokio::test]
async fn approval_and_escalation_cannot_be_bypassed() {
    let temp = tempfile::tempdir().unwrap();
    let router = app(&temp);
    let project = temp.path().to_string_lossy();
    let (status,err)=request(&router,"POST","/api/goals",json!({"title":"protected","projectPath":project,"policy":{"riskTier":"L3","integration":{"branch":"master","base":"main"}}}),"writer",false).await;
    assert_eq!(status, 403, "{err}");
    assert_eq!(err["code"], "PROTECTED_BRANCH");
    let goal=call(&router,"POST","/api/goals",json!({"title":"Inspect this workspace","projectPath":project,"policy":{"riskTier":"L0","autoDispatch":false}})).await;
    let base = format!("/api/goals/{}", goal["id"].as_str().unwrap());
    let denied = request(
        &router,
        "POST",
        &format!("{base}/runs"),
        json!({}),
        "writer",
        false,
    )
    .await;
    assert_eq!(denied.1["code"], "PLAN_NOT_APPROVED");
    let invalid=request(&router,"POST",&format!("{base}/plan"),json!({"steps":[{"id":"a","title":"Read","deps":["b"]},{"id":"b","title":"Write","deps":["a"]}]}),"writer",false).await;
    assert_eq!(invalid.0, 422, "{}", invalid.1);
    let planned=call(&router,"POST",&format!("{base}/plan"),json!({"steps":[{"id":"read","title":"Read docs","spec":"Check the workspace","acceptance":{"manualGate":true}}]})).await;
    assert_eq!(planned["goal"]["planRevision"], 1);
    let approved = call(&router, "POST", &format!("{base}/plan/approve"), json!({})).await;
    let task_id = approved["taskIds"]["read"].as_str().unwrap();
    assert!(!task_id.is_empty());
    let run = call(&router, "POST", &format!("{base}/runs"), json!({})).await;
    assert_eq!(run["steps"]["read"]["taskId"], task_id);
    let id = run["id"].as_str().unwrap();
    let runs = format!("/api/runs/{id}");
    let blocked = call(
        &router,
        "POST",
        &format!("{runs}/escalate"),
        json!({"question":"Proceed?"}),
    )
    .await;
    assert_eq!(blocked["status"], "blocked");
    let list = call(&router, "GET", "/api/decisions?status=open", json!({})).await;
    let decision = list["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["title"] == "Proceed?")
        .unwrap();
    let answer = format!("/api/decisions/{}/answer", decision["id"].as_str().unwrap());
    for (url, payload) in [
        (&answer, json!({"optionId":"retry"})),
        (&format!("{runs}/replan"), json!({"mode":"auto"})),
    ] {
        let forbidden = request(&router, "POST", url, payload, "writer", true).await;
        assert_eq!(forbidden.0, 403, "{}", forbidden.1);
        assert_eq!(forbidden.1["code"], "INSUFFICIENT_SCOPE");
    }
    let conflict = request(
        &router,
        "POST",
        &format!("{runs}/resume"),
        json!({}),
        "writer",
        false,
    )
    .await;
    assert_eq!(conflict.0, 409, "{}", conflict.1);
    let cancelled = call(&router, "POST", &format!("{runs}/cancel"), json!({})).await;
    assert_eq!(cancelled["status"], "cancelled");
}

#[tokio::test]
async fn push_requires_unambiguous_remote_and_honours_configured_precedence() {
    let temp = tempfile::tempdir().unwrap();
    repository(&temp);
    let router = app(&temp);
    let remotes = tempfile::tempdir().unwrap();
    for name in ["first", "second"] {
        let path = remotes.path().join(name);
        git(remotes.path(), &["init", "--bare", name]);
        git(
            temp.path(),
            &["remote", "add", name, path.to_str().unwrap()],
        );
    }
    let (status, error) =
        request(&router, "POST", "/api/git/push", json!({}), "writer", false).await;
    assert_eq!(status, 409, "{error}");
    assert_eq!(error["code"], "AMBIGUOUS_PUSH_REMOTE");
    git(temp.path(), &["config", "remote.pushDefault", "first"]);
    git(temp.path(), &["config", "branch.main.pushRemote", "second"]);
    call(&router, "POST", "/api/git/push", json!({})).await;
    assert_eq!(
        git(
            &remotes.path().join("second"),
            &["rev-parse", "refs/heads/main"]
        ),
        git(temp.path(), &["rev-parse", "HEAD"])
    );
    assert_eq!(
        git(&remotes.path().join("first"), &["branch", "--list"]),
        ""
    );
}
#[tokio::test]
async fn git_status_diff_hunks_commits_and_literal_paths() {
    let temp = tempfile::tempdir().unwrap();
    repository(&temp);
    let app = app(&temp);
    std::fs::write(temp.path().join("hello.txt"), "hello 世界\n").unwrap();
    let status = call(&app, "GET", "/api/git/changes", json!({})).await;
    assert_eq!(status["counts"]["unstaged"], 1);
    assert_eq!(status["changes"][0]["path"], "hello.txt");
    let diff = call(&app, "GET", "/api/v1/git/diff?file=hello.txt", json!({})).await;
    assert!(diff["diff"].as_str().unwrap().contains("+hello 世界"));
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/git/hunk",
            json!({"file":"hello.txt","hunkIndex":0,"expectedDiffHash":"stale"}),
            "writer",
            false
        )
        .await
        .0,
        409
    );
    call(
        &app,
        "POST",
        "/api/git/hunk",
        json!({"file":"hello.txt","hunkIndex":0,"expectedDiffHash":diff["diffHash"]}),
    )
    .await;
    let staged = call(
        &app,
        "GET",
        "/api/git/diff?file=hello.txt&staged=1",
        json!({}),
    )
    .await;
    call(&app,"POST","/api/git/hunk",json!({"file":"hello.txt","hunkIndex":0,"reverse":true,"expectedDiffHash":staged["diffHash"]})).await;
    call(&app, "POST", "/api/git/stage", json!({"file":"hello.txt"})).await;
    let commit = call(
        &app,
        "POST",
        "/api/git/commit",
        json!({"message":"中文提交"}),
    )
    .await;
    assert_eq!(commit["hash"].as_str().unwrap().len(), 40);
    let log = call(&app, "GET", "/api/git/commits?limit=1", json!({})).await;
    assert_eq!(log["commits"][0]["subject"], "中文提交");
    assert_eq!(log["hasMore"], true);
    let detail = call(
        &app,
        "GET",
        &format!("/api/git/commit?hash={}", commit["hash"].as_str().unwrap()),
        json!({}),
    )
    .await;
    assert_eq!(detail["files"][0]["path"], "hello.txt");
    std::fs::write(temp.path().join("[literal].txt"), "literal\n").unwrap();
    std::fs::write(temp.path().join("l.txt"), "other\n").unwrap();
    call(
        &app,
        "POST",
        "/api/git/stage",
        json!({"file":"[literal].txt"}),
    )
    .await;
    assert_eq!(
        git(temp.path(), &["diff", "--cached", "--name-only"]),
        "[literal].txt"
    );
    for file in ["../outside", ".git/config", "/absolute", "C:drive"] {
        assert_eq!(
            request(
                &app,
                "POST",
                "/api/git/stage",
                json!({"file":file}),
                "writer",
                false
            )
            .await
            .0,
            400
        );
    }
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/git/stage-all",
            json!({}),
            "reader",
            false
        )
        .await
        .0,
        403
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            "/api/git/changes",
            json!({}),
            "writer",
            false
        )
        .await
        .0,
        405
    );
}

#[tokio::test]
async fn git_stash_branch_and_worktree_roundtrip() {
    let temp = tempfile::tempdir().unwrap();
    repository(&temp);
    let app = app(&temp);
    call(
        &app,
        "POST",
        "/api/git/branch",
        json!({"name":"feature/native"}),
    )
    .await;
    let branches = call(&app, "GET", "/api/git/branches", json!({})).await;
    assert_eq!(branches["current"], "feature/native");
    std::fs::write(temp.path().join("hello.txt"), "stash content\n").unwrap();
    let stash = call(
        &app,
        "POST",
        "/api/git/stash",
        json!({"message":"native stash"}),
    )
    .await;
    assert_eq!(stash["stashes"].as_array().unwrap().len(), 1);
    let hash = stash["stashes"][0]["hash"].clone();
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/git/stash",
            json!({"action":"pop","index":0,"expectedHash":"bad"}),
            "writer",
            false
        )
        .await
        .0,
        409
    );
    call(
        &app,
        "POST",
        "/api/git/stash",
        json!({"action":"pop","index":0,"expectedHash":hash}),
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(temp.path().join("hello.txt")).unwrap(),
        "stash content\n"
    );
    call(
        &app,
        "POST",
        "/api/git/discard",
        json!({"file":"hello.txt"}),
    )
    .await;
    call(&app, "POST", "/api/git/switch", json!({"name":"main"})).await;
    let trees = tempfile::tempdir().unwrap();
    let target = trees.path().join("native-tree");
    call(
        &app,
        "POST",
        "/api/git/worktrees",
        json!({"branch":"native-tree","targetPath":target}),
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(target.join("hello.txt")).unwrap(),
        "hello\n"
    );
    let listed = call(&app, "GET", "/api/git/worktrees", json!({})).await;
    assert_eq!(listed["worktrees"].as_array().unwrap().len(), 2);
    call(
        &app,
        "DELETE",
        "/api/git/worktrees",
        json!({"worktreePath":target}),
    )
    .await;
    assert!(!target.exists());
    assert_eq!(
        request(
            &app,
            "DELETE",
            "/api/git/worktrees",
            json!({"worktreePath":temp.path()}),
            "writer",
            false
        )
        .await
        .0,
        409
    );
}

#[tokio::test]
async fn stash_removal_respects_git_locks_and_packed_refs() {
    let temp = tempfile::tempdir().unwrap();
    repository(&temp);
    let app = app(&temp);
    for content in ["first\n", "second\n", "third\n"] {
        std::fs::write(temp.path().join("hello.txt"), content).unwrap();
        git(temp.path(), &["stash", "push", "-m", content.trim()]);
    }
    let stashes = call(&app, "GET", "/api/git/stashes", json!({})).await;
    let middle = stashes["stashes"][1]["hash"].clone();
    let lock = temp.path().join(".git/refs/stash.lock");
    std::fs::write(&lock, "external git owns this lock").unwrap();
    let log = std::fs::read(temp.path().join(".git/logs/refs/stash")).unwrap();
    let (status, error) = request(
        &app,
        "POST",
        "/api/git/stash",
        json!({"action":"drop","index":1,"expectedHash":middle}),
        "writer",
        false,
    )
    .await;
    assert_eq!(status, 409, "{error}");
    assert_eq!(error["code"], "STASH_BUSY");
    assert_eq!(
        std::fs::read(temp.path().join(".git/logs/refs/stash")).unwrap(),
        log
    );
    std::fs::remove_file(lock).unwrap();
    call(
        &app,
        "POST",
        "/api/git/stash",
        json!({"action":"drop","index":1,"expectedHash":middle}),
    )
    .await;
    let remaining = call(&app, "GET", "/api/git/stashes", json!({})).await;
    assert_eq!(remaining["stashes"].as_array().unwrap().len(), 2);
    assert_eq!(
        remaining["stashes"][0]["hash"],
        stashes["stashes"][0]["hash"]
    );
    assert_eq!(
        remaining["stashes"][1]["hash"],
        stashes["stashes"][2]["hash"]
    );
    call(
        &app,
        "POST",
        "/api/git/stash",
        json!({"action":"drop","index":0,"expectedHash":remaining["stashes"][0]["hash"]}),
    )
    .await;
    git(temp.path(), &["pack-refs", "--all"]);
    assert!(!temp.path().join(".git/refs/stash").exists());
    call(
        &app,
        "POST",
        "/api/git/stash",
        json!({"action":"drop","index":0,"expectedHash":remaining["stashes"][1]["hash"]}),
    )
    .await;
    assert!(!temp.path().join(".git/logs/refs/stash").exists());
    assert!(
        !std::fs::read_to_string(temp.path().join(".git/packed-refs"))
            .unwrap()
            .contains(" refs/stash")
    );
    assert!(git(temp.path(), &["stash", "list"]).is_empty());
}

#[tokio::test]
async fn github_rejects_invalid_mutations_and_read_scope_without_external_writes() {
    let temp = tempfile::tempdir().unwrap();
    let app = app(&temp);
    let (status, _) = request(
        &app,
        "POST",
        "/api/github/pr/merge",
        json!({"number":1}),
        "reader",
        false,
    )
    .await;
    assert_eq!(status, 403);
    for (path, body) in [
        ("pr/merge", json!({"number":"--help"})),
        (
            "pr/review",
            json!({"number":1,"action":"approve","comments":[{"path":"../outside","line":1,"body":"x"}]}),
        ),
        ("issue/create", json!({"title":""})),
        (
            "pr/thread/resolve",
            json!({"threadId":"invalid!","resolved":true}),
        ),
        ("run/cancel", json!({"id":"1; write-file"})),
    ] {
        let (status, error) = request(
            &app,
            "POST",
            &format!("/api/github/{path}"),
            body,
            "writer",
            false,
        )
        .await;
        assert_eq!(status, 400, "{path}: {error}");
    }
    let (status, error) =
        request(&app, "GET", "/api/github/list", json!({}), "reader", false).await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "NOT_GIT");
    let (status, error) = request(&app, "GET", "/api/github/pr", json!({}), "reader", false).await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_PR");
    let (status, error) = request(
        &app,
        "GET",
        "/api/github/pr?number=1",
        json!({}),
        "reader",
        false,
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "NOT_GIT");
}

#[tokio::test]
async fn git_merge_checks_head_and_aborts_conflicts() {
    let temp = tempfile::tempdir().unwrap();
    repository(&temp);
    let app = app(&temp);
    git(temp.path(), &["switch", "-c", "other"]);
    std::fs::write(temp.path().join("hello.txt"), "other\n").unwrap();
    git(temp.path(), &["commit", "-am", "other"]);
    git(temp.path(), &["switch", "main"]);
    std::fs::write(temp.path().join("hello.txt"), "main\n").unwrap();
    git(temp.path(), &["commit", "-am", "main"]);
    let head = git(temp.path(), &["rev-parse", "HEAD"]);
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/git/merge",
            json!({"source":"other","expectedHead":"bad"}),
            "writer",
            false
        )
        .await
        .1["code"],
        "HEAD_CHANGED"
    );
    let (status, error) = request(
        &app,
        "POST",
        "/api/git/merge",
        json!({"source":"other","expectedHead":head}),
        "writer",
        false,
    )
    .await;
    assert_eq!(status, 409, "{error}");
    assert_eq!(error["details"]["aborted"], true);
    assert_eq!(git(temp.path(), &["rev-parse", "HEAD"]), head);
    assert!(!temp.path().join(".git/MERGE_HEAD").exists());
}

#[tokio::test]
async fn task_revisions_dependencies_cycles_readiness_and_reload() {
    let temp = tempfile::tempdir().unwrap();
    let app_instance = app(&temp);
    let first = call(
        &app_instance,
        "POST",
        "/api/tasks",
        json!({"title":"First"}),
    )
    .await;
    let a = first["task"]["id"].as_str().unwrap();
    let second = call(
        &app_instance,
        "POST",
        "/api/tasks",
        json!({"title":"Second","dependencies":[a]}),
    )
    .await;
    let b = second["task"]["id"].as_str().unwrap();
    assert_eq!(
        request(
            &app_instance,
            "PATCH",
            &format!("/api/tasks/{b}"),
            json!({"revision":2,"status":"in_progress"}),
            "writer",
            false
        )
        .await
        .0,
        409
    );
    assert_eq!(
        request(
            &app_instance,
            "PATCH",
            &format!("/api/tasks/{a}"),
            json!({"revision":2,"dependencies":[b]}),
            "writer",
            false
        )
        .await
        .0,
        400
    );
    let done = call(
        &app_instance,
        "PATCH",
        &format!("/api/tasks/{a}"),
        json!({"revision":2,"status":"done"}),
    )
    .await;
    assert_eq!(done["readyTasks"][0]["id"], b);
    assert_eq!(
        request(
            &app_instance,
            "PATCH",
            &format!("/api/tasks/{b}"),
            json!({"revision":2,"status":"done"}),
            "writer",
            false
        )
        .await
        .1["code"],
        "TASK_REVISION"
    );
    call(
        &app_instance,
        "PATCH",
        &format!("/api/tasks/{b}"),
        json!({"revision":3,"status":"in_progress"}),
    )
    .await;
    let persisted = call(&app(&temp), "GET", "/api/tasks", json!({})).await;
    assert_eq!(persisted["revision"], 4);
    assert_eq!(persisted["tasks"][1]["status"], "in_progress");
    call(
        &app_instance,
        "DELETE",
        &format!("/api/tasks/{a}?revision=4"),
        json!({}),
    )
    .await;
    let persisted = call(&app_instance, "GET", "/api/tasks", json!({})).await;
    assert_eq!(persisted["tasks"][0]["dependencies"], json!([]));
}

#[tokio::test]
async fn task_reviews_create_fix_and_require_recheck() {
    let temp = tempfile::tempdir().unwrap();
    let app = app(&temp);
    let task = call(
        &app,
        "POST",
        "/api/tasks",
        json!({"title":"Deliver","status":"done"}),
    )
    .await;
    let id = task["task"]["id"].as_str().unwrap();
    let route = format!("/api/tasks/{id}");
    let review=call(&app,"PATCH",&route,json!({"revision":1,"reviewAction":{"action":"record","reviewer":"reviewer","summary":"fix needed","verdict":"changes_requested","findings":[{"severity":"P1","text":"regression"}]}})).await;
    let r = &review["task"]["reviews"][0];
    let rid = r["id"].clone();
    let fid = r["findings"][0]["id"].clone();
    let fixed = call(
        &app,
        "PATCH",
        &route,
        json!({"revision":2,"reviewAction":{"action":"createFix","reviewId":rid,"findingId":fid}}),
    )
    .await;
    let fix_id = fixed["task"]["reviews"][0]["findings"][0]["fixTaskId"]
        .as_str()
        .unwrap();
    call(
        &app,
        "PATCH",
        &format!("/api/tasks/{fix_id}"),
        json!({"revision":3,"status":"done"}),
    )
    .await;
    let approved=call(&app,"PATCH",&route,json!({"revision":4,"reviewAction":{"action":"record","reviewer":"reviewer","summary":"verified","verdict":"approved","findings":[],"recheckDecisions":[{"findingId":fid,"verdict":"approved"}]}})).await;
    assert!(
        !approved["task"]["reviews"][0]["findings"][0]["resolvedAt"]
            .as_str()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn memory_dedup_expiration_secrets_scopes_and_reload() {
    let temp = tempfile::tempdir().unwrap();
    let app_instance = app(&temp);
    let entry = call(
        &app_instance,
        "POST",
        "/api/memory",
        json!({"scope":"global","text":"Use cargo test","confidence":0.5}),
    )
    .await;
    let duplicate = call(
        &app_instance,
        "POST",
        "/api/memory",
        json!({"scope":"global","text":"use   cargo test","confidence":0.9}),
    )
    .await;
    assert_eq!(entry["entry"]["id"], duplicate["entry"]["id"]);
    assert_eq!(duplicate["count"], 1);
    assert_eq!(
        request(
            &app_instance,
            "POST",
            "/api/memory",
            json!({"scope":"global","text":"password=abcdefghijklmnop"}),
            "writer",
            false
        )
        .await
        .1["code"],
        "MEMORY_SECRET"
    );
    call(
        &app_instance,
        "POST",
        "/api/memory",
        json!({"projectPath":"D:/Example/Project","text":"项目约定"}),
    )
    .await;
    let listed = call(
        &app(&temp),
        "GET",
        "/api/memory/entries?projectPath=D%3A%2FExample%2FProject",
        json!({}),
    )
    .await;
    assert_eq!(listed["counts"]["project"], 1);
    assert_eq!(listed["counts"]["global"], 1);
    let recalled = call(&app_instance, "GET", "/api/memory?q=cargo", json!({})).await;
    assert_eq!(recalled["entries"][0]["id"], entry["entry"]["id"]);
    let deleted = call(
        &app_instance,
        "DELETE",
        &format!(
            "/api/memory/entries/{}?scope=global",
            entry["entry"]["id"].as_str().unwrap()
        ),
        json!({}),
    )
    .await;
    assert_eq!(deleted["deleted"], true);
}

#[tokio::test]
async fn knowledge_crud_history_conflicts_search_and_mcp_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let app = app(&temp);
    let markdown = "---\ntitle: Native 文档\ntags: [rust, tests]\nscope: personal\n---\n# Heading\nKnowledge needle\n";
    let doc = call(
        &app,
        "POST",
        "/api/knowledge/doc",
        json!({"path":"notes/native.md","content":markdown}),
    )
    .await;
    assert_eq!(doc["title"], "Native 文档");
    assert_eq!(doc["tags"], json!(["rust", "tests"]));
    let saved=call(&app,"PUT","/api/knowledge/doc",json!({"path":"notes/native.md","content":"# Changed\nKnowledge needle","expectedHash":doc["hash"],"keepHistory":true})).await;
    assert_eq!(
        request(
            &app,
            "PUT",
            "/api/knowledge/doc",
            json!({"path":"notes/native.md","content":"stale","expectedHash":doc["hash"]}),
            "writer",
            false
        )
        .await
        .1["code"],
        "KNOWLEDGE_CONFLICT"
    );
    let history = call(
        &app,
        "POST",
        "/api/knowledge/history",
        json!({"path":"notes/native.md"}),
    )
    .await;
    assert_eq!(history["versions"][0]["markdown"], markdown);
    let found = call(
        &app,
        "GET",
        "/api/v1/knowledge?q=needle&folder=notes",
        json!({}),
    )
    .await;
    assert_eq!(found["matched"], 1);
    assert_eq!(found["documents"][0]["path"], "notes/native.md");
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/knowledge/doc",
            json!({"path":"agent.md","content":"denied"}),
            "writer",
            true
        )
        .await
        .1["code"],
        "KNOWLEDGE_READ_ONLY"
    );
    for path in [
        "../escape.md",
        ".hidden.md",
        "C:/escape.md",
        "bad:stream.md",
        "con.md",
    ] {
        assert_eq!(
            request(
                &app,
                "POST",
                "/api/knowledge/doc",
                json!({"path":path,"content":"denied"}),
                "writer",
                false
            )
            .await
            .0,
            400
        );
    }
    let moved = call(
        &app,
        "POST",
        "/api/knowledge/doc/move",
        json!({"path":"notes/native.md","newPath":"moved.md","expectedHash":saved["hash"]}),
    )
    .await;
    call(
        &app,
        "DELETE",
        &format!(
            "/api/knowledge/doc?path=moved.md&expectedHash={}",
            moved["hash"].as_str().unwrap()
        ),
        json!({}),
    )
    .await;
    assert_eq!(
        request(
            &app,
            "GET",
            "/api/knowledge/doc?path=moved.md",
            json!({}),
            "writer",
            false
        )
        .await
        .0,
        404
    );
}
