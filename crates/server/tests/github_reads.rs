use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use tower::ServiceExt;

fn make_app(temp: &tempfile::TempDir, program: &std::path::Path) -> Router {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config.port = 4310;
    config.gh_program = Some(program.to_string_lossy().into_owned());
    build_app(AppState::new(config).unwrap())
}

async fn get(app: &Router, path: &str) -> (u16, Value) {
    let request = Request::builder()
        .uri(path)
        .method("GET")
        .header("host", "127.0.0.1:4310")
        .header("authorization", "Bearer reader")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn github_read_routes_report_missing_cli_and_validate_search_inputs() {
    let temp = tempfile::tempdir().unwrap();
    let missing = temp.path().join("gh-not-installed");
    let app = make_app(&temp, &missing);

    let (status, notifications) = get(&app, "/api/github/notifications?limit=5").await;
    assert_eq!(status, 200, "{notifications}");
    assert_eq!(notifications["available"], false);
    assert_eq!(notifications["authenticated"], false);
    assert_eq!(notifications["notifications"], json!([]));
    assert_eq!(notifications["unreadCount"], 0);
    assert_eq!(notifications["error"], Value::Null);
    assert!(
        notifications["reason"]
            .as_str()
            .unwrap()
            .contains("未检测到 GitHub CLI")
    );
    assert!(notifications["checkedAt"].as_u64().unwrap() > 0);

    let (status, repos) = get(&app, "/api/github/repos").await;
    assert_eq!(status, 200, "{repos}");
    assert_eq!(repos["available"], false);
    assert_eq!(repos["authenticated"], false);
    assert_eq!(repos["repos"], json!([]));
    assert!(
        repos["reason"]
            .as_str()
            .unwrap()
            .contains("未检测到 GitHub CLI")
    );

    let (status, repos) = get(&app, "/api/github/repos?q=octo%2Frepo&sort=stars&limit=10").await;
    assert_eq!(status, 200, "{repos}");
    assert_eq!(repos["available"], false);
    assert_eq!(repos["authenticated"], false);
    assert_eq!(repos["query"], "octo/repo");
    assert_eq!(repos["sort"], "stars");
    assert_eq!(repos["repos"], json!([]));

    let (status, error) = get(&app, "/api/github/repos?q=demo&sort=bad").await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_SORT");
    let long_query = "a".repeat(201);
    let (status, error) = get(&app, &format!("/api/github/repos?q={long_query}")).await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_QUERY");

    let (status, error) = get(&app, "/api/github/list?kind=bogus").await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_LIST_KIND");
    let (status, error) = get(&app, "/api/github/list?search=bad%0Asearch").await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_SEARCH");
    let (status, error) = get(&app, "/api/github/list").await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "NOT_GIT");
    let (status, error) = get(&app, "/api/github/pr").await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_PR");
    let (status, error) = get(&app, "/api/github/pr?number=1").await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "NOT_GIT");
}
