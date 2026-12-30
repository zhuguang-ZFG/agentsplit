use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::path::Path;
use tower::ServiceExt;

fn make_app(temp: &tempfile::TempDir) -> Router {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config.magpie_config_dir = Some(temp.path().join(".config").join("magpie"));
    config.port = 4320;
    build_app(AppState::new(config).unwrap())
}

async fn request(app: &Router, method: &str, path: &str, body: Value, token: &str) -> (u16, Value) {
    let req = Request::builder()
        .uri(path)
        .method(method)
        .header("host", "127.0.0.1:4320")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 4 * 1024 * 1024).await.unwrap();
    let data = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"raw": String::from_utf8_lossy(&bytes).to_string()}));
    (status, data)
}

async fn call(app: &Router, method: &str, path: &str, body: Value) -> Value {
    let (status, data) = request(app, method, path, body, "writer").await;
    assert!(
        (200..300).contains(&status),
        "{method} {path}: {status} {data}"
    );
    data
}

fn write_magpie_providers(home: &Path, providers: Value) {
    let dir = home.join(".config").join("magpie");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("providers.json"),
        serde_json::to_string(&json!({"providers": providers})).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn collab_roundtrip_filter_ack_clear_limits_validation() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let created = call(&app, "POST", "/api/agent-collab/messages", json!({
        "from":"planner","to":"executor","kind":"handoff","goal":"Ship it","summary":"Do the thing",
        "files":["a.rs"],"acceptance":["passes"],"artifacts":[{"name":"patch","path":"a.patch"}]
    })).await;
    assert_eq!(created["ok"], true);
    assert_eq!(created["message"]["status"], "unread");
    assert_eq!(created["message"]["from"], "planner");
    assert_eq!(created["message"]["to"], "executor");
    assert_eq!(created["message"]["kind"], "handoff");
    assert!(
        created["message"]["id"]
            .as_str()
            .unwrap()
            .starts_with("msg_")
    );
    assert!(created["revision"].as_u64().unwrap() >= 1);

    let listed = call(
        &app,
        "GET",
        "/api/agent-collab/messages?to=executor&status=unread&limit=10",
        json!({}),
    )
    .await;
    assert_eq!(listed["ok"], true);
    assert_eq!(listed["unread"], 1);
    assert_eq!(listed["messages"].as_array().unwrap().len(), 1);
    assert_eq!(listed["messages"][0]["goal"], "Ship it");

    let id = created["message"]["id"].as_str().unwrap();
    let acked = call(
        &app,
        "POST",
        &format!("/api/agent-collab/messages/{id}/ack"),
        json!({}),
    )
    .await;
    assert_eq!(acked["ok"], true);
    assert_eq!(acked["message"]["status"], "acked");
    assert!(acked["message"]["ackedAt"].as_str().is_some());

    let cleared = call(
        &app,
        "DELETE",
        "/api/agent-collab/messages?to=executor",
        json!({}),
    )
    .await;
    assert_eq!(cleared["ok"], true);
    assert_eq!(cleared["removed"], 1);

    let after = call(
        &app,
        "GET",
        "/api/agent-collab/messages?to=executor",
        json!({}),
    )
    .await;
    assert_eq!(after["messages"].as_array().unwrap().len(), 0);

    // invalid: missing to
    let (status, data) = request(
        &app,
        "POST",
        "/api/agent-collab/messages",
        json!({"kind":"note","summary":"x"}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_ARGUMENTS");
    // invalid: missing goal/summary
    let (status, data) = request(
        &app,
        "POST",
        "/api/agent-collab/messages",
        json!({"to":"x"}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_ARGUMENTS");
    // bad body shape
    let (status, data) = request(
        &app,
        "POST",
        "/api/agent-collab/messages",
        json!([]),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_ARGUMENTS");

    // ack missing
    let (status, data) = request(
        &app,
        "POST",
        "/api/agent-collab/messages/msg_missing/ack",
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(data["code"], "MESSAGE_NOT_FOUND");
}

#[tokio::test]
async fn model_policy_get_put_reset_and_invalid_input() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let got = call(&app, "GET", "/api/adapters/model-policy", json!({})).await;
    assert_eq!(got["policy"]["enabled"], true);
    assert!(got["policy"]["roles"]["planner"].is_object());
    assert!(got["providers"].is_array());
    assert_eq!(got["supportedAdapters"], json!(["claude", "codex", "omp"]));
    assert_eq!(got["envAdapters"], json!(["opencode", "embit"]));

    let put = call(&app, "PUT", "/api/adapters/model-policy", json!({
        "roles": {"planner": {"model": "gpt-4.1", "provider": "openai"}, "reviewer": {"differentFamily": true}}
    })).await;
    assert_eq!(put["policy"]["roles"]["planner"]["model"], "gpt-4.1");
    assert_eq!(put["policy"]["roles"]["planner"]["provider"], "openai");
    assert_eq!(put["policy"]["roles"]["reviewer"]["differentFamily"], true);

    let (status, data) = request(
        &app,
        "PUT",
        "/api/adapters/model-policy",
        json!({"roles":{"planner":{"model":"bad model!"}}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_MODEL");

    let (status, data) = request(
        &app,
        "PUT",
        "/api/adapters/model-policy",
        json!({"roles":{"planner":{"provider":"bad provider!"}}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_PROVIDER");

    let (status, data) = request(
        &app,
        "PUT",
        "/api/adapters/model-policy",
        json!([]),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_ARGUMENTS");

    let reset = call(
        &app,
        "PUT",
        "/api/adapters/model-policy",
        json!({"reset": true}),
    )
    .await;
    assert_eq!(reset["policy"]["roles"]["planner"]["model"], "");
    assert_eq!(reset["policy"]["enabled"], true);
}

#[tokio::test]
async fn role_routing_uses_magpie_providers_and_reviewer_family_fallback() {
    let temp = tempfile::tempdir().unwrap();
    write_magpie_providers(
        temp.path(),
        json!([
            {"id":"openai","name":"OpenAI","models":["gpt-4.1","gpt-4o"]},
            {"id":"anthropic","name":"Anthropic","models":["claude-3-7-sonnet"]}
        ]),
    );
    let app = make_app(&temp);

    let routed = call(
        &app,
        "POST",
        "/api/adapters/model-route",
        json!({
            "role":"reviewer","adapterId":"claude","executorModel":"gpt-4.1"
        }),
    )
    .await;
    assert_eq!(routed["enabled"], true);
    assert_eq!(routed["role"], "reviewer");
    // no policy model set, so candidates come from providers; reviewer must avoid executor family when possible
    assert_eq!(routed["model"], "claude-3-7-sonnet");
    assert_eq!(routed["family"], "anthropic");
    assert_eq!(routed["supported"], true);
    assert_eq!(routed["args"], json!(["--model", "claude-3-7-sonnet"]));

    // same-family only -> fallback to best available with warning
    let temp2 = tempfile::tempdir().unwrap();
    write_magpie_providers(
        temp2.path(),
        json!([
            {"id":"openai","name":"OpenAI","models":["gpt-4.1","gpt-4o"]}
        ]),
    );
    let app2 = make_app(&temp2);
    let routed2 = call(
        &app2,
        "POST",
        "/api/adapters/model-route",
        json!({
            "role":"reviewer","adapterId":"claude","executorModel":"gpt-4o"
        }),
    )
    .await;
    assert_eq!(routed2["model"], "gpt-4.1");
    let warnings = routed2["warnings"].as_array().unwrap();
    assert!(
        warnings
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("不同家族")),
        "warnings: {warnings:?}"
    );

    // missing providers file => empty list, no error
    let temp3 = tempfile::tempdir().unwrap();
    let app3 = make_app(&temp3);
    let routed3 = call(
        &app3,
        "POST",
        "/api/adapters/model-route",
        json!({"role":"planner","adapterId":"claude"}),
    )
    .await;
    assert_eq!(routed3["enabled"], true);
    assert!(routed3["model"].is_null());
    assert_eq!(routed3["candidates"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn adapters_registry_shape_and_read_only_rejection() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let reg = call(&app, "GET", "/api/adapters/registry", json!({})).await;
    assert!(reg["registrySize"].as_u64().unwrap() >= 1);
    assert_eq!(
        reg["statusSources"],
        json!(["manifest", "extension", "program-status", "none"])
    );
    assert_eq!(
        reg["mcpInjectionModes"],
        json!(["mcp", "cli-hint", "merge", "none"])
    );
    let adapters = reg["adapters"].as_array().unwrap();
    let claude = adapters.iter().find(|a| a["id"] == "claude").unwrap();
    assert_eq!(claude["name"], "Claude Code");
    assert!(claude["capabilities"].is_object());
    assert_eq!(claude["mcpInjection"]["mode"], "mcp");
    assert_eq!(claude["mcpInjection"]["active"], false);
    assert!(claude["statusSource"].is_string());

    // read-only token rejection for mutating endpoints
    let (status, _data) = request(
        &app,
        "POST",
        "/api/agent-collab/messages",
        json!({"to":"x","summary":"y"}),
        "reader",
    )
    .await;
    assert_eq!(status, 403);
    let (status, _data) = request(
        &app,
        "PUT",
        "/api/adapters/model-policy",
        json!({"reset":true}),
        "reader",
    )
    .await;
    assert_eq!(status, 403);
    let (status, _data) = request(&app, "POST", "/api/model-route", json!({}), "reader").await;
    assert_eq!(status, 403);
    let (status, _data) = request(
        &app,
        "POST",
        "/api/model-outcome",
        json!({"model":"m","ok":true}),
        "reader",
    )
    .await;
    assert_eq!(status, 403);
    // GET remains readable
    let (status, _data) = request(&app, "GET", "/api/adapters/registry", json!({}), "reader").await;
    assert_eq!(status, 200);
}

#[tokio::test]
async fn adaptive_route_and_outcome_effects() {
    let temp = tempfile::tempdir().unwrap();
    write_magpie_providers(
        temp.path(),
        json!([
            {"id":"openai","name":"OpenAI","models":["gpt-4.1","gpt-4o-mini"]},
            {"id":"anthropic","name":"Anthropic","models":["claude-3-7-sonnet"]}
        ]),
    );
    let app = make_app(&temp);
    // set policy default to prefer openai
    call(
        &app,
        "PUT",
        "/api/adapters/model-policy",
        json!({
            "roles": {"executor": {"provider":"openai","model":"gpt-4o-mini"}}
        }),
    )
    .await;

    // record bad outcomes for gpt-4o-mini and good for gpt-4.1
    for _ in 0..2 {
        call(&app, "POST", "/api/model-outcome", json!({"model":"gpt-4o-mini","role":"executor","taskType":"code","ok":false,"durationMs":100})).await;
        call(&app, "POST", "/api/model-outcome", json!({"model":"gpt-4.1","role":"executor","taskType":"code","ok":true,"durationMs":100})).await;
    }
    let routed = call(
        &app,
        "POST",
        "/api/model-route",
        json!({
            "role":"executor","adapterId":"codex","taskType":"code","difficulty":"high"
        }),
    )
    .await;
    assert_eq!(routed["adaptive"]["enabled"], true);
    assert_eq!(routed["adaptive"]["taskType"], "code");
    assert_eq!(routed["source"], "adaptive");
    // gpt-4.1 should be ranked above gpt-4o-mini after outcomes
    assert_eq!(routed["model"], "gpt-4.1");
    let candidates = routed["candidates"].as_array().unwrap();
    assert!(candidates.iter().any(|c| c["model"] == "gpt-4.1"));
    let gpt41 = candidates.iter().find(|c| c["model"] == "gpt-4.1").unwrap();
    assert!(gpt41["attempts"].as_u64().unwrap() >= 2);
    assert!(gpt41["successRate"].as_f64().unwrap() > 90.0);

    // outcome validation
    let (status, data) = request(
        &app,
        "POST",
        "/api/model-outcome",
        json!({"model":"x"}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_ARGUMENTS");
    let (status, data) = request(
        &app,
        "POST",
        "/api/model-outcome",
        json!({"ok":true}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(data["code"], "INVALID_ARGUMENTS");
}
