use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{fs, path::Path};
use tower::ServiceExt;

fn make_app(temp: &tempfile::TempDir) -> Router {
    app_with_tokens(temp, "writer", Some("reader"))
}

fn app_with_tokens(temp: &tempfile::TempDir, token: &str, read_token: Option<&str>) -> Router {
    let mut config = ServerConfig::default()
        .with_token(token.into())
        .with_read_token(read_token.map(str::to_string));
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config.port = 4320;
    build_app(AppState::new(config).unwrap())
}

async fn request(app: &Router, method: &str, path: &str, body: Value, token: &str) -> (u16, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(path)
                .method(method)
                .header("host", "127.0.0.1:4320")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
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

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[tokio::test]
async fn audit_route_filters_sanitizes_and_limits() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let audit_path = home.join("audit.jsonl");
    // Pre-seed malformed + valid lines; secrets/control chars should be sanitized.
    let lines = [
        "{not json".to_string(),
        json!({"actor":"ui","method":"post","route":"/api/tasks?token=abc123","status":201,"ms":1000,"reqId":"r-a","project":temp.path().join("repo").to_string_lossy(),"summary":"Bearer sk-secret123456789 api_key=supersecret"}).to_string(),
        json!({"actor":"mcp","method":"POST","route":"/api/panes","status":200,"ms":2000,"reqId":"r-b","project":temp.path().join("repo").to_string_lossy()}).to_string(),
        json!({"actor":"read","method":"POST","route":"/api/tasks","status":403,"ms":3000,"reqId":"r-c","project":temp.path().join("other").to_string_lossy()}).to_string(),
        "".to_string(),
    ];
    fs::write(&audit_path, lines.join("\n") + "\n").unwrap();

    let app = make_app(&temp);
    let all = call(&app, "GET", "/api/audit", json!({})).await;
    let entries = all["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0]["reqId"], "r-c"); // newest first
    assert_eq!(entries[1]["reqId"], "r-b");
    assert_eq!(entries[2]["reqId"], "r-a");
    // sanitization
    assert!(!entries[2]["route"].as_str().unwrap().contains("abc123"));
    let summary = entries[2]["summary"].as_str().unwrap();
    assert!(!summary.contains("secret123456789"));
    assert!(!summary.contains("supersecret"));
    assert!(summary.contains("[redacted]") || summary.to_lowercase().contains("bearer"));
    assert_eq!(entries[2]["result"], "ok");
    assert_eq!(entries[0]["result"], "denied");

    let by_actor = call(&app, "GET", "/api/audit?actor=mcp", json!({})).await;
    assert_eq!(by_actor["entries"].as_array().unwrap().len(), 1);
    assert_eq!(by_actor["entries"][0]["reqId"], "r-b");

    let by_project = call(
        &app,
        "GET",
        &format!(
            "/api/audit?project={}",
            urlencoding(temp.path().join("repo").to_string_lossy().as_ref())
        ),
        json!({}),
    )
    .await;
    let ids: Vec<_> = by_project["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["reqId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["r-b", "r-a"]);

    let since = call(&app, "GET", "/api/audit?since=2500", json!({})).await;
    assert_eq!(since["entries"][0]["reqId"], "r-c");
    assert_eq!(since["entries"].as_array().unwrap().len(), 1);

    let limited = call(&app, "GET", "/api/audit?limit=1", json!({})).await;
    assert_eq!(limited["entries"].as_array().unwrap().len(), 1);
    assert_eq!(limited["entries"][0]["reqId"], "r-c");
}

fn urlencoding(s: &str) -> String {
    // minimal percent-encoding for query value
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                out.push(b as char)
            }
            b'\\' => {
                out.push_str("%5C");
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[tokio::test]
async fn inbox_rule_crud_validation_and_persistence() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let (status, bad) = request(
        &app,
        "POST",
        "/api/inbox/rules",
        json!({"name":"x"}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert!(bad["error"].as_str().unwrap().contains("匹配条件"));

    let created = call(
        &app,
        "POST",
        "/api/inbox/rules",
        json!({"name":"Err","match":{"kind":"error","keyword":"panic"},"actions":{"mute":false,"system":true,"webhook":true}}),
    )
    .await;
    assert!(
        created["rule"]["id"]
            .as_str()
            .unwrap()
            .starts_with("inbox_")
    );
    assert_eq!(created["rule"]["name"], "Err");
    assert_eq!(created["rule"]["enabled"], true);
    assert_eq!(created["rule"]["match"]["kind"], "error");
    assert_eq!(created["rule"]["actions"]["webhook"], true);
    assert!(created["rule"]["createdAt"].as_str().is_some());
    assert!(created["rule"]["updatedAt"].as_str().is_some());

    let id = created["rule"]["id"].as_str().unwrap().to_string();
    let listed = call(&app, "GET", "/api/inbox/rules", json!({})).await;
    assert_eq!(listed["rules"].as_array().unwrap().len(), 1);

    let patched = call(
        &app,
        "PATCH",
        &format!("/api/inbox/rules/{id}"),
        json!({"enabled":false,"name":"Err2"}),
    )
    .await;
    assert_eq!(patched["rule"]["enabled"], false);
    assert_eq!(patched["rule"]["name"], "Err2");
    assert_eq!(patched["rule"]["id"], id);

    let (status, missing) = request(
        &app,
        "PATCH",
        "/api/inbox/rules/nope",
        json!({"name":"x","match":{"kind":"error"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(missing["code"], "NOT_FOUND");

    let deleted = call(&app, "DELETE", &format!("/api/inbox/rules/{id}"), json!({})).await;
    assert_eq!(deleted["ok"], true);
    assert_eq!(deleted["rule"]["id"], id);
    let listed = call(&app, "GET", "/api/inbox/rules", json!({})).await;
    assert_eq!(listed["rules"].as_array().unwrap().len(), 0);

    // persistence/reload
    let created2 = call(
        &app,
        "POST",
        "/api/inbox/rules",
        json!({"name":"Persist","match":{"agent":"claude"}}),
    )
    .await;
    let id2 = created2["rule"]["id"].as_str().unwrap();
    let app2 = make_app(&temp); // reload from same home
    let listed2 = call(&app2, "GET", "/api/inbox/rules", json!({})).await;
    assert_eq!(listed2["rules"][0]["id"], id2);
    let store = read_json(&temp.path().join("home/inbox-rules.json"));
    assert!(store["rules"].is_array());
    assert!(store["history"].is_array());
}

#[tokio::test]
async fn inbox_events_match_dedupe_mute_webhook_and_history() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    // webhook-only rule (no system) and muted rule
    call(&app, "POST", "/api/inbox/rules", json!({"name":"Web","match":{"keyword":"boom"},"actions":{"mute":false,"system":false,"webhook":true}})).await;
    call(&app, "POST", "/api/inbox/rules", json!({"name":"Mute","match":{"kind":"error"},"actions":{"mute":true,"system":true,"webhook":true}})).await;

    let event = json!({"paneId":"p1","kind":"error","agent":"Claude","project":"C:/repo","detail":"boom happened","createdAt":1000,"restarts":2,"since":900,"key":"k1"});
    let first = call(&app, "POST", "/api/inbox/events", event.clone()).await;
    assert_eq!(first["duplicate"], false);
    assert_eq!(first["matched"], 2);
    assert_eq!(first["muted"], true);
    // when muted, system/webhook flags still report matched actions? legacy: muted true, system false (because !muted && ...), webhook false.
    assert_eq!(first["system"], false);
    assert_eq!(first["webhook"], false);
    let entry = first["event"].clone();
    assert_eq!(entry["read"], true); // muted => read
    assert_eq!(entry["resolved"], false);
    assert_eq!(entry["ruleNames"].as_array().unwrap().len(), 2);
    assert_eq!(entry["key"], "k1");

    let dup = call(&app, "POST", "/api/inbox/events", event.clone()).await;
    assert_eq!(dup["duplicate"], true);
    assert_eq!(dup["matched"], 0);

    // non-muted matching: system true, webhook false
    call(&app, "POST", "/api/inbox/rules", json!({"name":"Sys","match":{"kind":"question"},"actions":{"mute":false,"system":true,"webhook":false}})).await;
    let second = call(&app, "POST", "/api/inbox/events", json!({"paneId":"p2","kind":"question","agent":"Codex","project":"P","detail":"need input"})).await;
    assert_eq!(second["duplicate"], false);
    assert_eq!(second["muted"], false);
    assert_eq!(second["system"], true);
    assert_eq!(second["webhook"], false);
    assert_eq!(second["event"]["read"], false);

    let history = call(&app, "GET", "/api/inbox/history", json!({})).await;
    let items = history["history"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    // newest first
    assert_eq!(items[0]["paneId"], "p2");
    assert_eq!(items[1]["paneId"], "p1");

    let unread = call(&app, "GET", "/api/inbox/history?status=unread", json!({})).await;
    assert_eq!(unread["history"].as_array().unwrap().len(), 1);
    assert_eq!(unread["history"][0]["paneId"], "p2");

    let mark = call(
        &app,
        "POST",
        &format!("/api/inbox/history/{}", items[0]["id"].as_str().unwrap()),
        json!({"resolved":true}),
    )
    .await;
    assert_eq!(mark["entry"]["resolved"], true);
    assert!(mark["entry"]["resolvedAt"].as_str().unwrap().len() > 10);

    let read_all = call(&app, "POST", "/api/inbox/history/read-all", json!({})).await;
    assert!(read_all["updated"].as_i64().unwrap() >= 0);
    let unread_after = call(&app, "GET", "/api/inbox/history?status=unread", json!({})).await;
    assert_eq!(unread_after["history"].as_array().unwrap().len(), 0);

    // audit appended for ingested (matched) events
    let audit = call(&app, "GET", "/api/audit", json!({})).await;
    let audit_entries = audit["entries"].as_array().unwrap();
    assert!(
        audit_entries.iter().any(|e| e["route"] == "inbox:event"
            && e["summary"].as_str().unwrap_or("").contains("question"))
    );
}

#[tokio::test]
async fn inbox_event_dedupe_is_atomic_and_read_only_rejected() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);
    call(
        &app,
        "POST",
        "/api/inbox/rules",
        json!({"name":"Q","match":{"kind":"question"}}),
    )
    .await;

    let mut handles = Vec::new();
    for _ in 0..8 {
        let app = app.clone();
        handles.push(tokio::spawn(async move {
            request(&app, "POST", "/api/inbox/events", json!({"key":"same","paneId":"p","kind":"question","agent":"A","project":"P","detail":"d"}), "writer").await
        }));
    }
    let mut inserted = 0;
    for handle in handles {
        let (status, data) = handle.await.unwrap();
        assert_eq!(status, 200);
        if data.get("event").is_some() {
            inserted += 1;
        }
    }
    assert_eq!(
        inserted, 1,
        "only one concurrent ingest should insert the same key"
    );
    let history = call(&app, "GET", "/api/inbox/history", json!({})).await;
    assert_eq!(history["history"].as_array().unwrap().len(), 1);

    // read-only token rejected for writes
    let (status, data) = request(
        &app,
        "POST",
        "/api/inbox/rules",
        json!({"name":"No","match":{"kind":"error"}}),
        "reader",
    )
    .await;
    assert_eq!(status, 403, "{data}");
    assert_eq!(data["code"], "INSUFFICIENT_SCOPE");
}

#[tokio::test]
async fn audit_rotation_and_read_tail() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    // small max bytes to force rotation by writing directly as the module would
    // (rotation is exercised via public append behavior through route-ingested events/audit? no direct route;
    // instead verify file layout contract by pre-creating an oversize file and then appending via event ingest).
    let big = "x".repeat(5 * 1024 * 1024 + 100) + "\n";
    fs::write(home.join("audit.jsonl"), &big).unwrap();
    // Append 4 more via event ingest which calls audit::append (best effort).
    let app = make_app(&temp);
    call(
        &app,
        "POST",
        "/api/inbox/rules",
        json!({"name":"R","match":{"kind":"error"}}),
    )
    .await;
    for i in 0..4 {
        call(&app, "POST", "/api/inbox/events", json!({"key":format!("k{i}"),"paneId":"p","kind":"error","agent":"A","project":"P","detail":format!("d{i}")})).await;
    }
    // Current audit.jsonl exists; at least one rotated generation should exist after oversize trigger.
    let file = home.join("audit.jsonl");
    assert!(file.exists());
    let rotated = home.join("audit.jsonl.1").exists()
        || home.join("audit.jsonl.2").exists()
        || home.join("audit.jsonl.3").exists();
    assert!(rotated, "expected rotation after oversize append");
    let (status, data) = request(&app, "GET", "/api/audit?limit=10", json!({}), "writer").await;
    assert_eq!(status, 200);
    let entries = data["entries"].as_array().unwrap();
    assert!(!entries.is_empty());
    // newest first
    assert!(
        entries[0]["ms"].as_u64().unwrap_or(0)
            >= entries.last().unwrap()["ms"].as_u64().unwrap_or(0)
    );
}
