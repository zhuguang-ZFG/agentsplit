use agentsplit_server::{AppState, build_app, config::ServerConfig};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use tower::ServiceExt;

fn make_app(temp: &tempfile::TempDir) -> Router {
    app_with_max_panes(temp, 6)
}

fn app_with_max_panes(temp: &tempfile::TempDir, max_panes: usize) -> Router {
    let mut config = ServerConfig::default()
        .with_token("writer".into())
        .with_read_token(Some("reader".into()));
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config.port = 4310;
    config.max_panes = max_panes;
    build_app(AppState::new(config).unwrap())
}

async fn request(app: &Router, method: &str, path: &str, body: Value, token: &str) -> (u16, Value) {
    let req = Request::builder()
        .uri(path)
        .method(method)
        .header("host", "127.0.0.1:4310")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 4 * 1024 * 1024).await.unwrap();
    let data = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"_raw": String::from_utf8_lossy(&bytes).to_string()}));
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

fn snippets_file(temp: &tempfile::TempDir) -> PathBuf {
    temp.path().join("home").join("snippets.json")
}

fn templates_file(temp: &tempfile::TempDir) -> PathBuf {
    temp.path().join("home").join("templates.json")
}

#[tokio::test]
async fn snippets_get_empty_post_put_delete_and_persistence() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let empty = call(&app, "GET", "/api/snippets", json!({})).await;
    assert_eq!(empty, json!({"snippets": []}));

    let (status, created) = request(
        &app,
        "POST",
        "/api/snippets",
        json!({"title":"  Build  ", "description":" run tests\n", "command":"npm test\r\n\u{0000}echo done  "}),
        "writer",
    )
    .await;
    assert_eq!(status, 201);
    let snippet = created["snippet"].clone();
    let id = snippet["id"].as_str().unwrap().to_string();
    assert!(id.starts_with("sn_"));
    assert_eq!(snippet["title"], "Build");
    assert_eq!(snippet["description"], "run tests");
    assert_eq!(snippet["command"], "npm test\necho done");
    assert!(snippet["createdAt"].as_i64().unwrap() > 0);
    assert_eq!(snippet["createdAt"], snippet["updatedAt"]);
    assert_eq!(created["snippets"].as_array().unwrap().len(), 1);

    let (status2, created2) = request(
        &app,
        "POST",
        "/api/snippets",
        json!({"title":"Two", "command":"echo 2"}),
        "writer",
    )
    .await;
    assert_eq!(status2, 201);
    assert_eq!(created2["snippets"][0]["title"], "Two");
    assert_eq!(created2["snippets"].as_array().unwrap().len(), 2);

    // PUT/update existing by id => 200, moves to front
    let (status3, updated) = request(
        &app,
        "PUT",
        "/api/snippets",
        json!({"id": id, "title":"One!", "command":"echo 11"}),
        "writer",
    )
    .await;
    assert_eq!(status3, 200);
    assert_eq!(updated["snippet"]["id"], id);
    assert_eq!(updated["snippet"]["title"], "One!");
    assert_eq!(updated["snippet"]["command"], "echo 11");
    assert_eq!(updated["snippets"][0]["id"], id);
    assert_eq!(updated["snippets"].as_array().unwrap().len(), 2);
    assert!(
        updated["snippet"]["updatedAt"].as_i64().unwrap()
            >= updated["snippet"]["createdAt"].as_i64().unwrap()
    );

    // persisted
    let listed = call(&app, "GET", "/api/snippets", json!({})).await;
    assert_eq!(listed["snippets"], updated["snippets"]);

    // delete by query
    let (status4, removed) = request(
        &app,
        "DELETE",
        &format!("/api/snippets?id={id}"),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(status4, 200);
    assert_eq!(removed["deleted"], id);
    assert_eq!(removed["snippets"].as_array().unwrap().len(), 1);

    let (status5, missing) = request(
        &app,
        "DELETE",
        &format!("/api/snippets?id={id}"),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(status5, 404);
    assert_eq!(missing["code"], "SNIPPET_NOT_FOUND");
}

#[tokio::test]
async fn snippets_validation_and_limits_and_corrupt_file() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    for (body, msg) in [
        (json!({"title":"", "command":"x"}), "标题不能为空"),
        (json!({"title":"x", "command":"   "}), "命令不能为空"),
        (
            json!({"id":"bad id", "title":"x", "command":"y"}),
            "ID 不合法",
        ),
    ] {
        let (status, data) = request(&app, "POST", "/api/snippets", body, "writer").await;
        assert_eq!(status, 400, "{data}");
        assert!(data["error"].as_str().unwrap().contains(msg), "{data}");
    }

    // limit
    let snippets: Vec<Value> = (0..200)
        .map(|i| json!({"id": format!("s{i}"), "title": format!("T{i}"), "command": format!("echo {i}")}))
        .collect();
    std::fs::create_dir_all(temp.path().join("home")).unwrap();
    std::fs::write(
        snippets_file(&temp),
        serde_json::to_string(&json!({"version":1, "snippets": snippets})).unwrap(),
    )
    .unwrap();
    let (status, data) = request(
        &app,
        "POST",
        "/api/snippets",
        json!({"title":"Overflow","command":"x"}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");
    assert!(
        data["error"].as_str().unwrap().contains("最多保存"),
        "{data}"
    );

    // corrupt file => strict read-modify-write path surfaces error (upsert/delete)
    let temp2 = tempfile::tempdir().unwrap();
    let app2 = make_app(&temp2);
    std::fs::create_dir_all(temp2.path().join("home")).unwrap();
    std::fs::write(snippets_file(&temp2), "{not json").unwrap();
    // GET is tolerant like JS readSnippets default strict=false
    let listed = call(&app2, "GET", "/api/snippets", json!({})).await;
    assert_eq!(listed, json!({"snippets": []}));
    // but a write must not overwrite corrupt file silently
    let (status, data) = request(
        &app2,
        "POST",
        "/api/snippets",
        json!({"title":"A","command":"B"}),
        "writer",
    )
    .await;
    assert_eq!(status, 500, "{data}");
    assert_eq!(data["code"], "SNIPPETS_CORRUPT");
    // file remains corrupt
    assert_eq!(
        std::fs::read_to_string(snippets_file(&temp2)).unwrap(),
        "{not json"
    );
}

#[tokio::test]
async fn snippets_delete_accepts_body_id_and_rejects_read_token() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);
    let created = call(
        &app,
        "POST",
        "/api/snippets",
        json!({"title":"A","command":"echo a"}),
    )
    .await;
    let id = created["snippet"]["id"].as_str().unwrap();

    let (status, data) =
        request(&app, "DELETE", "/api/snippets", json!({"id": id}), "reader").await;
    assert_eq!(status, 403, "{data}");

    let (status, data) =
        request(&app, "DELETE", "/api/snippets", json!({"id": id}), "writer").await;
    assert_eq!(status, 200, "{data}");
    assert_eq!(data["deleted"], id);
}

#[tokio::test]
async fn templates_crud_validation_and_persistence() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let empty = call(&app, "GET", "/api/templates", json!({})).await;
    assert_eq!(empty, json!({"templates": []}));

    let (status, created) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":" Claude + Codex ", "layout":{"type":"leaf","adapterId":"claude","cwd":" /p ","title":" A "}}),
        "writer",
    )
    .await;
    assert_eq!(status, 201, "{created}");
    let t1 = &created["template"];
    assert_eq!(t1["name"], "Claude + Codex");
    assert!(t1["id"].as_str().unwrap().len() > 10);
    assert_eq!(t1["layout"]["adapterId"], "claude");
    assert_eq!(t1["layout"]["cwd"], "/p");
    assert_eq!(t1["layout"]["title"], "A");
    assert!(t1["createdAt"].as_i64().unwrap() > 0);

    let (status, created2) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"Shell","layout":{"type":"leaf","adapterId":"shell","cwd":"/p","initialCommand":"npm run dev"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 201, "{created2}");
    assert_eq!(
        created2["template"]["layout"]["initialCommand"],
        "npm run dev"
    );

    let listed = call(&app, "GET", "/api/templates", json!({})).await;
    let ids: Vec<&str> = listed["templates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 2);
    assert_eq!(ids[0], created2["template"]["id"].as_str().unwrap()); // newest first

    // update by name keeps id
    let (status, updated) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"Claude + Codex", "layout":{"type":"split","dir":"col","ratio":0.5,"a":{"type":"leaf","adapterId":"claude"},"b":{"type":"leaf","adapterId":"shell"}}}),
        "writer",
    )
    .await;
    assert_eq!(status, 201, "{updated}");
    assert_eq!(updated["template"]["id"], t1["id"]);
    assert_eq!(updated["template"]["createdAt"], t1["createdAt"]);
    assert!(
        updated["template"]["updatedAt"].as_i64().unwrap() >= t1["updatedAt"].as_i64().unwrap()
    );
    assert_eq!(updated["template"]["layout"]["type"], "split");

    // persisted and sorted by updatedAt
    let listed = call(&app, "GET", "/api/templates", json!({})).await;
    assert_eq!(listed["templates"][0]["id"], t1["id"]);

    // delete missing => 404
    let (status, missing) =
        request(&app, "DELETE", "/api/templates/nope", json!({}), "writer").await;
    assert_eq!(status, 404, "{missing}");
    // delete existing
    let id1 = t1["id"].as_str().unwrap();
    let (status, ok) = request(
        &app,
        "DELETE",
        &format!("/api/templates/{id1}"),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(status, 200, "{ok}");
    assert_eq!(ok, json!({"ok": true}));

    let listed = call(&app, "GET", "/api/templates", json!({})).await;
    assert_eq!(listed["templates"].as_array().unwrap().len(), 1);
    assert_eq!(listed["templates"][0]["id"], created2["template"]["id"]);

    // reload from disk (new app instance)
    let app2 = make_app(&temp);
    let listed2 = call(&app2, "GET", "/api/templates", json!({})).await;
    assert_eq!(listed2, listed);
}

#[tokio::test]
async fn templates_layout_validation_limits_and_adapter_profile_rules() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    // bad name
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"   ","layout":{"type":"leaf","adapterId":"shell"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");
    assert!(data["error"].as_str().unwrap().contains("不能为空"));

    // name too long
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"x".repeat(61),"layout":{"type":"leaf","adapterId":"shell"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");

    // unknown adapter
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":{"type":"leaf","adapterId":"unknown"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");
    assert!(data["error"].as_str().unwrap().contains("未知智能体"));

    // invalid adapter id
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":{"type":"leaf","adapterId":"bad id!"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");

    // unknown shell profile
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":{"type":"leaf","adapterId":"shell","shellProfileId":"nope"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");
    assert!(
        data["error"]
            .as_str()
            .unwrap()
            .contains("未知的 Shell 类型")
    );

    // invalid shell profile id
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":{"type":"leaf","adapterId":"shell","shellProfileId":"bad id!"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");

    // bad split dir
    let (status, data) = request(&app, "POST", "/api/templates", json!({"name":"T","layout":{"type":"split","dir":"diag","ratio":0.5,"a":{"type":"leaf"},"b":{"type":"leaf"}}}), "writer").await;
    assert_eq!(status, 400, "{data}");

    // malformed layout
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":null}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");

    // pane limit (default max 6)
    let mut seven = json!({"type":"leaf","adapterId":"shell"});
    for _ in 0..6 {
        seven = json!({"type":"split","dir":"row","ratio":0.5,"a":seven,"b":{"type":"leaf","adapterId":"shell"}});
    }
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"Big","layout":seven}),
        "writer",
    )
    .await;
    assert_eq!(status, 400, "{data}");
    assert!(
        data["error"]
            .as_str()
            .unwrap()
            .contains("最多包含 6 个窗格")
    );

    // ratio clamp and command/profile normalization
    let (status, created) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"Norm","layout":{
            "type":"split","dir":"col","ratio":0.01,
            "a":{"type":"leaf","adapterId":"shell","shellProfileId":"git-bash","initialCommand":"  npm run dev\u{0007}  "},
            "b":{"type":"leaf","adapterId":"claude","initialCommand":"ignored"}
        }}),
        "writer",
    )
    .await;
    assert_eq!(status, 201, "{created}");
    let layout = &created["template"]["layout"];
    assert_eq!(layout["ratio"], 0.12);
    assert_eq!(layout["a"]["shellProfileId"], "git-bash");
    assert_eq!(layout["a"]["initialCommand"], "npm run dev");
    assert!(layout["b"].get("initialCommand").is_none());
}

#[tokio::test]
async fn templates_read_only_rejection_and_corrupt_file_handling() {
    let temp = tempfile::tempdir().unwrap();
    let app = make_app(&temp);

    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":{"type":"leaf","adapterId":"shell"}}),
        "reader",
    )
    .await;
    assert_eq!(status, 403, "{data}");

    // corrupt file: GET tolerant, POST/DELETE fail without overwriting
    std::fs::create_dir_all(temp.path().join("home")).unwrap();
    std::fs::write(templates_file(&temp), "not-json").unwrap();
    let listed = call(&app, "GET", "/api/templates", json!({})).await;
    assert_eq!(listed, json!({"templates": []}));
    let (status, data) = request(
        &app,
        "POST",
        "/api/templates",
        json!({"name":"T","layout":{"type":"leaf","adapterId":"shell"}}),
        "writer",
    )
    .await;
    assert_eq!(status, 500, "{data}");
    assert_eq!(data["code"], "TEMPLATES_CORRUPT");
    assert_eq!(
        std::fs::read_to_string(templates_file(&temp)).unwrap(),
        "not-json"
    );

    let (status, data) = request(
        &app,
        "DELETE",
        "/api/templates/anything",
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(status, 500, "{data}");
    assert_eq!(data["code"], "TEMPLATES_CORRUPT");
}
