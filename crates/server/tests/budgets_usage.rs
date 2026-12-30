use agentsplit_server::{AppState, SessionUsageEnv, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{fs, path::Path};
use tower::ServiceExt;

fn make_app(temp: &tempfile::TempDir, port: u16) -> (Router, String) {
    let project = temp.path().join("project");
    fs::create_dir_all(&project).unwrap();
    let project = project.canonicalize().unwrap();
    let home = temp.path().join("home");
    let user_home = temp.path().join("userhome");
    let pi_dir = temp.path().join("pi");
    fs::create_dir_all(pi_dir.join("sessions")).unwrap();
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_session_usage_env(
            SessionUsageEnv::for_home(&user_home).with_pi_coding_agent_dir(&pi_dir),
        );
    config.cwd = project.clone();
    config.home = home;
    config.port = port;
    let state = AppState::new(config).unwrap();
    let root = project.to_string_lossy().to_string();
    let root = root.strip_prefix(r"\\?\").unwrap_or(&root).to_string();
    write_pi_cost(&pi_dir, &root);
    (build_app(state), root)
}

fn write_pi_cost(pi_dir: &Path, project: &str) {
    let at = chrono::Local::now().to_rfc3339();
    let content = [
        json!({"cwd": project}).to_string(),
        json!({
            "type": "message",
            "timestamp": at,
            "message": {
                "role": "assistant",
                "model": "budget-test-model",
                "timestamp": at,
                "usage": {
                    "input": 100,
                    "output": 50,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "cost": {"total": 5.5, "totalFromProvider": true},
                },
            },
        })
        .to_string(),
    ]
    .join("\n");
    fs::write(
        pi_dir.join("sessions").join("budget-session.jsonl"),
        content,
    )
    .unwrap();
}

async fn request(app: &Router, method: &str, path: &str, body: Value, port: u16) -> (u16, Value) {
    let request = Request::builder()
        .uri(path)
        .method(method)
        .header("host", format!("127.0.0.1:{port}"))
        .header("content-type", "application/json")
        .header("authorization", "Bearer writer")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

fn encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

#[tokio::test]
async fn project_budget_crud_and_usage_check_are_consistent() {
    let temp = tempfile::tempdir().unwrap();
    let port = 4330;
    let (app, root) = make_app(&temp, port);
    let query = encode(&root);

    let (status, usage) = request(
        &app,
        "GET",
        &format!("/api/session-history/usage?path={query}"),
        json!({}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{usage}");
    assert_eq!(usage["scanned"], 1);
    assert_eq!(usage["limited"], false);
    assert_eq!(usage["coverage"]["openCode"], "missing");
    let rows = usage["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["tool"], "Pi");
    assert_eq!(rows[0]["id"], "budget-session");
    assert_eq!(rows[0]["reportedUsd"], 5.5);
    assert_eq!(rows[0]["input"], 100);
    assert_eq!(rows[0]["output"], 50);

    let (status, empty) = request(
        &app,
        "GET",
        &format!("/api/project-budgets?path={query}"),
        json!({}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{empty}");
    assert_eq!(empty["revision"], 0);
    assert_eq!(empty["budget"]["dayLimitUsd"], Value::Null);

    let (status, saved) = request(
        &app,
        "PUT",
        "/api/project-budgets",
        json!({"projectPath": root, "dayLimitUsd": 5, "monthLimitUsd": 20}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{saved}");
    assert_eq!(saved["revision"], 1);
    assert_eq!(saved["budget"]["dayLimitUsd"], 5);
    assert_eq!(saved["budget"]["monthLimitUsd"], 20);

    let (status, checked) = request(
        &app,
        "GET",
        &format!("/api/project-budgets/check?path={query}"),
        json!({}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{checked}");
    assert_eq!(checked["enabled"], true);
    assert_eq!(checked["exceeded"], true);
    assert_eq!(checked["warning"], true);
    assert_eq!(checked["level"], 100);
    assert_eq!(checked["periods"][0]["label"], "今日");
    assert_eq!(checked["periods"][0]["spent"], 5.5);
    assert_eq!(checked["periods"][1]["exceeded"], false);
    assert_eq!(checked["usage"]["scanned"], 1);

    // JS Number() coercion: only null/''/0/'0' disable a limit; false and '0.0' are invalid.
    for invalid in [json!(false), json!("0.0"), json!(-1), json!(1_000_001)] {
        let (status, error) = request(
            &app,
            "PUT",
            "/api/project-budgets",
            json!({"projectPath": root, "dayLimitUsd": invalid}),
            port,
        )
        .await;
        assert_eq!(status, 400, "{invalid}: {error}");
        assert_eq!(error["code"], "INVALID_BUDGET");
    }

    let (status, relaxed) = request(
        &app,
        "PATCH",
        "/api/project-budgets",
        json!({"path": root, "dayLimitUsd": "10"}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{relaxed}");
    assert_eq!(relaxed["revision"], 2);
    assert_eq!(relaxed["budget"]["dayLimitUsd"], 10);
    assert_eq!(relaxed["budget"]["monthLimitUsd"], Value::Null);

    let (status, cleared) = request(
        &app,
        "DELETE",
        &format!("/api/project-budgets?path={query}"),
        json!({}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{cleared}");
    assert_eq!(cleared["cleared"], true);
    assert_eq!(cleared["revision"], 3);

    let (status, after) = request(
        &app,
        "GET",
        &format!("/api/project-budgets/check?path={query}"),
        json!({}),
        port,
    )
    .await;
    assert_eq!(status, 200, "{after}");
    assert_eq!(after["enabled"], false);
    assert_eq!(after["periods"].as_array().unwrap().len(), 0);

    let (status, error) = request(
        &app,
        "POST",
        &format!("/api/project-budgets/check?path={query}"),
        json!({}),
        port,
    )
    .await;
    assert_eq!(status, 405, "{error}");

    let (status, error) = request(&app, "GET", "/api/session-history/usage", json!({}), port).await;
    assert_eq!(status, 400, "{error}");

    let (status, error) = request(
        &app,
        "PUT",
        "/api/project-budgets",
        json!({"projectPath": "relative", "dayLimitUsd": 5}),
        port,
    )
    .await;
    assert_eq!(status, 400, "{error}");
    assert_eq!(error["code"], "INVALID_PROJECT_PATH");
}
