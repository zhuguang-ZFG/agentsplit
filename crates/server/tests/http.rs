use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;

fn app(temporary: &tempfile::TempDir) -> Router {
    let mut config = ServerConfig::default()
        .with_token("native-test-token".into())
        .with_read_token(Some("read-test-token".into()));
    config.cwd = temporary.path().into();
    config.home = temporary.path().join("home");
    config.port = 4310;
    build_app(AppState::new(config).unwrap())
}
async fn call(
    app: Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1:4310");
    if !token.is_empty() {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .oneshot(
            request
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let raw = to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    (status, serde_json::from_slice(&raw).unwrap())
}

#[tokio::test]
async fn health_is_public_state_requires_auth_and_protocol_alias_is_compatible() {
    let temporary = tempfile::tempdir().unwrap();
    let app = app(&temporary);
    let (status, health) = call(app.clone(), "GET", "/healthz", "", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(health["service"], "agentsplit");
    assert_eq!(
        call(app.clone(), "GET", "/api/state", "", json!({}))
            .await
            .0,
        401
    );
    let (status, state) = call(
        app.clone(),
        "GET",
        "/api/v1/state",
        "native-test-token",
        json!({}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(state["runtime"], "rust");
    assert_eq!(state["adapters"].as_array().unwrap().len(), 29);
    assert!(state["panes"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn missing_native_pane_is_not_a_method_mismatch() {
    let temporary = tempfile::tempdir().unwrap();
    let app = app(&temporary);
    for url in ["/api/panes/missing", "/api/v1/panes/missing"] {
        let (status, missing) = call(app.clone(), "GET", url, "native-test-token", json!({})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(missing["code"], "NOT_FOUND");
        assert!(missing.get("allowed").is_none());
        let (status, wrong) = call(app.clone(), "PUT", url, "native-test-token", json!({})).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(wrong["allowed"], "DELETE, PATCH");
    }
}

#[tokio::test]
async fn read_scope_can_read_but_cannot_modify_settings() {
    let temporary = tempfile::tempdir().unwrap();
    let app = app(&temporary);
    assert_eq!(
        call(
            app.clone(),
            "GET",
            "/api/settings",
            "read-test-token",
            json!({})
        )
        .await
        .0,
        200
    );
    let (status, error) = call(
        app.clone(),
        "PUT",
        "/api/settings",
        "read-test-token",
        json!({"uiTheme":"dark"}),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(error["code"], "INSUFFICIENT_SCOPE");
    assert_eq!(
        call(
            app.clone(),
            "PUT",
            "/api/settings",
            "native-test-token",
            json!({"uiTheme":"dark"})
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call(app, "GET", "/api/settings", "native-test-token", json!({}))
            .await
            .1["settings"]["uiTheme"],
        "dark"
    );
}

#[tokio::test]
async fn hostile_hosts_and_origins_are_rejected_before_serving_data() {
    let temporary = tempfile::tempdir().unwrap();
    let app = app(&temporary);
    for (host, origin) in [
        ("attacker.example:4310", None),
        ("127.0.0.1:9999", None),
        ("127.0.0.1:4310", Some("https://attacker.example")),
        ("127.0.0.1:4310", Some("null")),
    ] {
        let mut request = Request::builder().uri("/healthz").header("host", host);
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        assert_eq!(
            app.clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status(),
            403
        );
    }
}

#[tokio::test]
async fn settings_clamp_negative_numeric_values_like_legacy_js() {
    let temporary = tempfile::tempdir().unwrap();
    let app = app(&temporary);
    assert_eq!(
        call(
            app.clone(),
            "PUT",
            "/api/settings",
            "native-test-token",
            json!({"terminalFontSize":18})
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call(
            app.clone(),
            "PUT",
            "/api/settings",
            "native-test-token",
            json!({
                "terminalFontSize":-10,
                "terminalScrollback":-10,
                "terminalLineHeight":-0.4,
                "commandNotifyThresholdMs":-1
            })
        )
        .await
        .0,
        200
    );
    let settings = call(app, "GET", "/api/settings", "native-test-token", json!({}))
        .await
        .1["settings"]
        .clone();
    assert_eq!(settings["terminalFontSize"], 10);
    assert_eq!(settings["terminalScrollback"], 1000);
    assert_eq!(settings["terminalLineHeight"], 1);
    assert_eq!(settings["commandNotifyThresholdMs"], 1000);
}

#[tokio::test]
async fn audit_records_request_summary_without_request_body_or_tokens() {
    let temporary = tempfile::tempdir().unwrap();
    let app = app(&temporary);
    call(
        app,
        "PUT",
        "/api/client-prefs",
        "native-test-token",
        json!({"projectPath":"private-project-value"}),
    )
    .await;
    let audit = std::fs::read_to_string(temporary.path().join("home/audit.jsonl")).unwrap();
    assert!(!audit.contains("private-project-value"));
    assert!(!audit.contains("native-test-token"));
    let entry: Value = serde_json::from_str(audit.trim()).unwrap();
    assert_eq!(entry["route"], "/api/client-prefs");
}

#[tokio::test]
async fn native_project_file_routes_preserve_hash_conflicts_and_read_scope() {
    let temporary = tempfile::tempdir().unwrap();
    std::fs::write(temporary.path().join("hello.txt"), "hello 你好").unwrap();
    let app = app(&temporary);
    let (status, initial) = call(
        app.clone(),
        "GET",
        "/api/v1/project/file?file=hello.txt",
        "native-test-token",
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "{initial}");
    assert_eq!(initial["content"], "hello 你好");
    let (status, saved) = call(
        app.clone(),
        "PUT",
        "/api/project/file",
        "native-test-token",
        json!({"file":"hello.txt","content":"changed","expectedHash":initial["hash"]}),
    )
    .await;
    assert_eq!(status, 200, "{saved}");
    let (status, error) = call(
        app.clone(),
        "PUT",
        "/api/project/file",
        "native-test-token",
        json!({"file":"hello.txt","content":"stale","expectedHash":initial["hash"]}),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(error["code"], "FILE_CHANGED");
    assert_eq!(
        call(
            app.clone(),
            "PUT",
            "/api/project/file",
            "read-test-token",
            json!({"file":"hello.txt","content":"denied"})
        )
        .await
        .0,
        403
    );
    assert_eq!(
        call(
            app.clone(),
            "GET",
            "/api/project/file?file=..%2Foutside",
            "native-test-token",
            json!({})
        )
        .await
        .0,
        400
    );
    let (_, search) = call(
        app,
        "GET",
        "/api/project/search?q=changed&type=txt",
        "native-test-token",
        json!({}),
    )
    .await;
    assert_eq!(search["results"][0]["path"], "hello.txt");
    assert_eq!(
        std::fs::read_to_string(temporary.path().join("hello.txt")).unwrap(),
        "changed"
    );
}

#[tokio::test]
async fn root_group_crud_survives_reload_and_searches_each_root() {
    let temporary = tempfile::tempdir().unwrap();
    let first = temporary.path().join("first");
    let second = temporary.path().join("second");
    std::fs::create_dir(&first).unwrap();
    std::fs::create_dir(&second).unwrap();
    std::fs::write(first.join("first.txt"), "shared needle").unwrap();
    std::fs::write(second.join("second.txt"), "shared needle").unwrap();
    let app_instance = app(&temporary);
    let (status, created) = call(
        app_instance.clone(),
        "POST",
        "/api/root-groups",
        "native-test-token",
        json!({"name":"Root group","roots":[first,second,first]}),
    )
    .await;
    assert_eq!(status, 201, "{created}");
    assert_eq!(created["group"]["roots"].as_array().unwrap().len(), 2);
    let id = created["group"]["id"].as_str().unwrap();
    assert_eq!(
        call(
            app_instance.clone(),
            "POST",
            "/api/root-groups",
            "native-test-token",
            json!({"name":"ROOT GROUP","roots":[first]})
        )
        .await
        .0,
        409
    );
    let (_, listed) = call(
        app(&temporary),
        "GET",
        "/api/root-groups",
        "native-test-token",
        json!({}),
    )
    .await;
    assert_eq!(listed["groups"][0]["id"], id);
    let (status, search) = call(
        app_instance.clone(),
        "GET",
        &format!("/api/root-groups/{id}/search?q=needle"),
        "native-test-token",
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "{search}");
    assert_eq!(search["results"].as_array().unwrap().len(), 2);
    assert!(
        search["roots"]
            .as_array()
            .unwrap()
            .iter()
            .all(|root| root["ok"] == true)
    );
    let (status, renamed) = call(
        app_instance.clone(),
        "PATCH",
        &format!("/api/root-groups/{id}"),
        "native-test-token",
        json!({"name":"Renamed"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(renamed["group"]["name"], "Renamed");
    assert_eq!(
        call(
            app_instance.clone(),
            "DELETE",
            &format!("/api/root-groups/{id}"),
            "native-test-token",
            json!({})
        )
        .await
        .0,
        200
    );
    assert!(
        call(
            app_instance,
            "GET",
            "/api/root-groups",
            "native-test-token",
            json!({})
        )
        .await
        .1["groups"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}
