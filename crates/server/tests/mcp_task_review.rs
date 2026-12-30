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

fn make_config(root: &Path, home: &Path, port: u16) -> ServerConfig {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = root.into();
    config.home = home.into();
    config.port = port;
    config
}

async fn http(app: &Router, method: &str, path: &str, body: Value, port: u16) -> (u16, Value) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("127.0.0.1:{port}"))
        .header("content-type", "application/json")
        .header("authorization", "Bearer writer")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let data = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"raw": String::from_utf8_lossy(&bytes).to_string()}));
    (status, data)
}

async fn http_ok(app: &Router, method: &str, path: &str, body: Value, port: u16) -> Value {
    let (status, data) = http(app, method, path, body, port).await;
    assert!(
        (200..300).contains(&status),
        "{method} {path} failed: {status} {data}"
    );
    data
}

#[tokio::test]
async fn mcp_task_review_and_model_route_tools() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    let home = temp.path().join("home");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&home).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let cfg = make_config(&root, &home, port);
    let state = AppState::new(cfg.clone()).unwrap();
    let app = build_app(state.clone());
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn({
        let app = app.clone();
        async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
                .unwrap();
        }
    });

    let client = Client::new(&format!("http://127.0.0.1:{port}"), "writer".into()).unwrap();

    // Profile visibility
    let full = tools_for_profile("full");
    for name in [
        "model_route",
        "record_task_review",
        "create_task_fix",
        "recheck_task_findings",
        "list_task_findings",
    ] {
        assert!(
            full.iter().any(|tool| tool["name"] == name),
            "missing {name} in full profile"
        );
    }

    // model_route status/route/outcome
    let status = client
        .call("model_route", &json!({"action":"status"}), "full")
        .await
        .unwrap();
    assert!(
        status.get("policy").is_some()
            || status.get("enabled").is_some()
            || status.get("roles").is_some(),
        "status shape: {status}"
    );

    let routed = client.call("model_route", &json!({"action":"route","role":"executor","taskType":"general","difficulty":"auto","excludeModels":[]}), "full").await.unwrap();
    assert_eq!(routed["role"], "executor");
    // Native /api/model-route returns routing decision (may be enabled=false / ok absent depending on policy); tool must pass it through.
    assert!(
        routed.get("model").is_some()
            || routed.get("enabled").is_some()
            || routed.get("error").is_some(),
        "route shape: {routed}"
    );

    let outcome = client.call("model_route", &json!({"action":"outcome","model":"test/model","ok":true,"role":"executor","taskType":"general","durationMs":12,"escalated":false}), "full").await.unwrap();
    // /api/model-outcome returns recorded outcome payload
    assert!(outcome.is_object(), "outcome shape: {outcome}");

    let bad_outcome = client
        .call(
            "model_route",
            &json!({"action":"outcome","model":"x"}),
            "full",
        )
        .await;
    let err = bad_outcome.unwrap_err();
    assert!(err.body.error.contains("ok"), "{}", err.body.error);

    // Create a done task via HTTP
    let created = http_ok(
        &app,
        "POST",
        "/api/tasks",
        json!({
            "title":"review target",
            "status":"done",
            "projectPath": root.to_string_lossy(),
        }),
        port,
    )
    .await;
    let task_id = created["task"]["id"].as_str().unwrap().to_string();

    // record_task_review auto-creates fix task (revision omitted -> tool fetches board)
    let recorded = client
        .call(
            "record_task_review",
            &json!({
                "taskId": task_id,
                "reviewer": "reviewer-a",
                "summary": "needs fix",
                "verdict": "changes_requested",
                "findings": [{"severity":"P1","text":"fix me"}],
                "autoCreateFixTasks": true,
            }),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(
        recorded["errors"].as_array().unwrap().len(),
        0,
        "recorded: {recorded}"
    );
    assert_eq!(
        recorded["fixTasks"].as_array().unwrap().len(),
        1,
        "recorded: {recorded}"
    );
    let finding_id = recorded["findings"][0]["id"].as_str().unwrap().to_string();
    let review_id = recorded["reviewId"].as_str().unwrap().to_string();
    let fix_task_id = recorded["fixTasks"][0]["taskId"]
        .as_str()
        .unwrap()
        .to_string();
    let rev_after_record = recorded["revision"].as_u64().unwrap();

    // list_task_findings open
    let open = client
        .call(
            "list_task_findings",
            &json!({"taskId": task_id, "status":"open"}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(open["pending"], 1);
    assert_eq!(open["findings"].as_array().unwrap().len(), 1);
    assert_eq!(open["findings"][0]["findingId"], finding_id);

    // create_task_fix duplicate should conflict
    let dup = client.call("create_task_fix", &json!({"taskId":task_id,"revision":rev_after_record,"reviewId":review_id,"findingId":finding_id}), "full").await;
    assert!(dup.is_err(), "duplicate create should fail");

    // Mark fix task done, then recheck approve
    let fix_done = http_ok(
        &app,
        "PATCH",
        &format!("/api/tasks/{fix_task_id}"),
        json!({"revision": rev_after_record, "status":"done"}),
        port,
    )
    .await;
    let rev_fix_done = fix_done["revision"].as_u64().unwrap();
    let rechecked = client
        .call(
            "recheck_task_findings",
            &json!({
                "taskId": task_id,
                "reviewer": "reviewer-a",
                "summary": "looks good",
                "decisions": [{"findingId": finding_id, "verdict":"approved"}],
                "revision": rev_fix_done,
            }),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(rechecked["verdict"], "approved");
    assert_eq!(
        rechecked["openFindings"].as_array().unwrap().len(),
        0,
        "rechecked: {rechecked}"
    );

    // list_task_findings resolved/all
    let resolved = client
        .call(
            "list_task_findings",
            &json!({"taskId": task_id, "status":"resolved"}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(resolved["findings"].as_array().unwrap().len(), 1);
    let all = client
        .call(
            "list_task_findings",
            &json!({"taskId": task_id, "status":"all"}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(all["findings"].as_array().unwrap().len(), 1);

    // Error paths
    let missing = client
        .call(
            "record_task_review",
            &json!({
                "taskId":"nope","reviewer":"r","summary":"s","verdict":"approved","findings":[]
            }),
            "full",
        )
        .await;
    let err = missing.unwrap_err();
    assert_eq!(err.status, 404);
    assert_eq!(err.body.code.as_deref(), Some("TASK_NOT_FOUND"));

    let stale = client
        .call(
            "recheck_task_findings",
            &json!({
                "taskId": task_id,
                "reviewer": "reviewer-a",
                "summary": "stale",
                "decisions": [{"findingId": finding_id, "verdict":"approved"}],
                "revision": 0,
            }),
            "full",
        )
        .await;
    let err = stale.unwrap_err();
    assert_eq!(err.status, 409);

    let bad_decision = client
        .call(
            "recheck_task_findings",
            &json!({
                "taskId": task_id,
                "reviewer": "reviewer-a",
                "summary": "bad",
                "decisions": [{"findingId": "missing", "verdict":"approved"}],
            }),
            "full",
        )
        .await;
    let err = bad_decision.unwrap_err();
    assert_eq!(err.status, 409);

    stop.send(()).unwrap();
    server.await.unwrap();
}
