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

fn make_app(temp: &tempfile::TempDir) -> Router {
    build_app(AppState::new(config(temp.path(), &temp.path().join("home"), 4310)).unwrap())
}

async fn request(app: &Router, method: &str, path: &str, body: Value, token: &str) -> (u16, Value) {
    let req = Request::builder()
        .uri(path)
        .method(method)
        .header("host", "127.0.0.1:4310")
        .header("authorization", format!("Bearer {token}"));
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 8 * 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn call(app: &Router, method: &str, path: &str, body: Value) -> Value {
    let (status, data) = request(app, method, path, body, "writer").await;
    assert!(
        (200..300).contains(&status),
        "{method} {path}: {status} {data}"
    );
    data
}

fn encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn query(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(key, value)| format!("{}={}", encode(key), encode(value)))
        .collect::<Vec<_>>()
        .join("&")
}

fn write(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn fixture(root: &Path) {
    write(
        root,
        "src/math.js",
        "export function add(a, b) {\n  return a + b;\n}\nfunction hidden() {\n  return 0;\n}\nconst ANSWER = 42;\nclass Calculator {\n  multiply(a, b) {\n    return a * b;\n  }\n}\n",
    );
    write(
        root,
        "src/use-math.ts",
        "import {\n  add,\n  hidden,\n} from './math.js';\n\nexport function useAdd() {\n  return add(1, 2) + hidden();\n}\nconst dynamic = require('./math');\n",
    );
    write(
        root,
        "src/cycle-a.ts",
        "import { b } from './cycle-b';\nexport function a() {\n  return b();\n}\n",
    );
    write(
        root,
        "src/cycle-b.ts",
        "import { a } from './cycle-a';\nexport function b() {\n  return a();\n}\n",
    );
    write(
        root,
        "src/new-feature.js",
        "export function newFeature() {\n  return 1;\n}\n",
    );
    write(root, "src/word.js", "const address = 1;\n");
    write(root, "src/space name.js", "function spaced() {}\n");
    fs::write(root.join("src/binary.js"), [0u8, 1, 2, 3]).unwrap();
    write(
        root,
        "tests/math.test.js",
        "import { add } from '../src/math.js';\nconsole.log(add(1, 2));\n",
    );
    write(
        root,
        "tests/use-math.test.js",
        "import { useAdd } from '../src/use-math.js';\nconsole.log(useAdd());\n",
    );
    write(
        root,
        "tests/math-name.test.js",
        "// math related test\nconsole.log('ok');\n",
    );
    write(root, "tests/other.test.js", "console.log('other');\n");
    write(root, "tests/new-feature.test.js", "console.log('new');\n");
    write(
        root,
        "py/app.py",
        "def run_job(value):\n    return value\n\nclass Worker:\n    pass\n",
    );
    write(
        root,
        "go/main.go",
        "package main\n\nfunc BuildThing() {}\n\ntype Config struct{}\n",
    );
    write(
        root,
        "rust/lib.rs",
        "pub async fn load_rust() {}\n\npub struct Loader;\n",
    );
    write(root, "README.md", "# Fixture\n");
    write(root, "package.json", "{\"name\":\"fixture\"}\n");
    write(
        root,
        "node_modules/ignored.js",
        "export function ignored() {}\n",
    );
    write(root, "target/ignored.rs", "fn ignored_target() {}\n");
    write(
        root,
        "dist/ignored.js",
        "export function ignoredDist() {}\n",
    );
}

fn git(root: &Path, args: &[&str]) {
    let status = Command::new(std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into()))
        .arg("-C")
        .arg(root)
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "git {args:?}");
}

fn file_uri(path: &Path) -> String {
    let text = path
        .to_string_lossy()
        .replace('\\', "/")
        .replace(' ', "%20");
    if cfg!(windows) {
        format!("file:///{text}")
    } else {
        format!("file://{text}")
    }
}

#[tokio::test]
async fn code_index_summary_outline_symbols_references_search_and_impact() {
    let temp = tempfile::tempdir().unwrap();
    fixture(temp.path());
    let app = make_app(&temp);

    let summary = call(&app, "GET", "/api/code-index/summary", json!({})).await;
    assert_eq!(summary["files"], 17);
    assert_eq!(summary["truncated"], false);
    assert!(summary["bytes"].as_u64().unwrap() > 0);
    assert!(summary["symbols"].as_u64().unwrap() >= 15);
    assert!(summary["builtAt"].as_u64().unwrap() > 0);
    assert!(summary["examinedEntries"].as_u64().unwrap() >= 17);
    assert!(summary["root"].as_str().unwrap().len() > 3);

    let app_with_path = format!(
        "/api/code-index/summary?{}",
        query(&[("path", &temp.path().to_string_lossy())])
    );
    let summary_with_path = call(&app, "GET", &app_with_path, json!({})).await;
    assert_eq!(summary_with_path["files"], 17);

    let outline_path = format!(
        "/api/code-index/outline?{}",
        query(&[
            ("path", summary["root"].as_str().unwrap()),
            ("file", "src/math.js")
        ])
    );
    let outline = call(&app, "GET", &outline_path, json!({})).await;
    assert_eq!(outline["file"], "src/math.js");
    assert_eq!(outline["symbolsTruncated"], false);
    assert_eq!(outline["indexTruncated"], false);
    assert_eq!(outline["resultsTruncated"], false);
    assert_eq!(outline["truncated"], false);
    assert!(outline.get("root").is_none());
    let symbols = outline["symbols"].as_array().unwrap();
    let pairs: Vec<(&str, &str)> = symbols
        .iter()
        .map(|symbol| {
            (
                symbol["name"].as_str().unwrap(),
                symbol["kind"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        pairs,
        vec![
            ("add", "function"),
            ("hidden", "function"),
            ("Calculator", "class"),
            ("ANSWER", "variable"),
            ("multiply", "method")
        ]
    );
    assert_eq!(symbols[0]["line"], 1);
    assert_eq!(symbols[0]["exported"], true);
    assert!(symbols[1].get("exported").is_none());
    assert_eq!(outline["imports"], json!({"raw": [], "resolved": []}));

    let use_outline = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("file", "src/use-math.ts")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(
        use_outline["imports"]["raw"],
        json!(["./math.js", "./math"])
    );
    assert_eq!(use_outline["imports"]["resolved"], json!(["src/math.js"]));

    let python = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("file", "py/app.py")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(
        python["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .map(|symbol| (
                symbol["name"].as_str().unwrap(),
                symbol["kind"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        vec![("run_job", "function"), ("Worker", "class")]
    );
    let go = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("file", "go/main.go")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(
        go["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .map(|symbol| (
                symbol["name"].as_str().unwrap(),
                symbol["kind"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        vec![("BuildThing", "function"), ("Config", "type")]
    );
    let rust = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("file", "rust/lib.rs")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(
        rust["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .map(|symbol| (
                symbol["name"].as_str().unwrap(),
                symbol["kind"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        vec![("load_rust", "function"), ("Loader", "type")]
    );

    for (path, expected_file) in [
        ("src/ignored.js", "node_modules/ignored.js"),
        ("target/ignored.rs", "target/ignored.rs"),
        ("dist/ignored.js", "dist/ignored.js"),
        ("src/binary.js", "src/binary.js"),
        ("../outside.js", "../outside.js"),
    ] {
        let (status, error) = request(
            &app,
            "GET",
            &format!(
                "/api/code-index/outline?{}",
                query(&[("path", summary["root"].as_str().unwrap()), ("file", path)])
            ),
            json!({}),
            "writer",
        )
        .await;
        assert_eq!(status, 400, "{expected_file}: {error}");
        assert_eq!(error["code"], "INVALID_ARGUMENTS");
    }
    let missing = request(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[("path", summary["root"].as_str().unwrap())])
        ),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(missing.0, 400);
    assert!(missing.1["error"].as_str().unwrap().contains("file"));

    let sym = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/symbols?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("query", "add"),
                ("kind", "function")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(sym["query"], "add");
    assert_eq!(sym["kind"], "function");
    let sym_results = sym["results"].as_array().unwrap();
    assert_eq!(sym_results[0]["name"], "add");
    assert_eq!(sym_results[0]["score"], 100);
    assert_eq!(sym_results[1]["name"], "useAdd");
    assert_eq!(sym_results[1]["score"], 40);
    assert_eq!(sym["truncated"], false);

    let limited = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/symbols?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("q", "add"),
                ("limit", "1")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(limited["results"].as_array().unwrap().len(), 1);
    assert_eq!(limited["resultsTruncated"], true);
    assert_eq!(limited["indexTruncated"], false);
    assert_eq!(limited["truncated"], true);
    assert_eq!(limited["kind"], Value::Null);

    let zero_limit = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/symbols?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("query", "add"),
                ("limit", "0")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(zero_limit["results"].as_array().unwrap().len(), 3);
    let negative_limit = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/symbols?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("query", "add"),
                ("limit", "-5")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(negative_limit["results"].as_array().unwrap().len(), 1);
    let missing_query = request(
        &app,
        "GET",
        &format!(
            "/api/code-index/symbols?{}",
            query(&[("path", summary["root"].as_str().unwrap())])
        ),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(missing_query.0, 400);
    assert!(missing_query.1["error"].as_str().unwrap().contains("query"));

    let references = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/references?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("symbol", "add")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(references["symbol"], "add");
    let refs = references["results"].as_array().unwrap();
    assert!(refs.len() >= 5);
    let reference_files: Vec<&str> = refs
        .iter()
        .map(|item| item["file"].as_str().unwrap())
        .collect();
    assert!(reference_files.contains(&"src/math.js"));
    assert!(reference_files.contains(&"src/use-math.ts"));
    assert!(reference_files.contains(&"tests/math.test.js"));
    assert!(!reference_files.contains(&"src/word.js"));
    assert!(
        refs.iter()
            .all(|item| !item["text"].as_str().unwrap().contains("useAdd"))
    );
    assert_eq!(references["resultsTruncated"], false);
    let limited_references = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/references?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("symbol", "add"),
                ("limit", "1")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(limited_references["results"].as_array().unwrap().len(), 1);
    assert_eq!(limited_references["resultsTruncated"], true);
    assert_eq!(limited_references["truncated"], true);
    let invalid_symbol = request(
        &app,
        "GET",
        &format!(
            "/api/code-index/references?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("symbol", "bad symbol")
            ])
        ),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(invalid_symbol.0, 400);
    assert!(
        invalid_symbol.1["error"]
            .as_str()
            .unwrap()
            .contains("symbol")
    );

    let impact = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/impact?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("file", "src/math.js"),
                ("depth", "2")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(impact["depth"], 2);
    assert_eq!(
        impact["seeds"],
        json!([{"file": "src/math.js", "reason": "changed"}])
    );
    let affected = impact["affected"].as_array().unwrap();
    assert_eq!(affected[0]["file"], "src/use-math.ts");
    assert_eq!(affected[0]["depth"], 1);
    assert_eq!(affected[0]["reason"], "imports src/math.js (depth 1)");
    assert_eq!(affected[1]["file"], "tests/math.test.js");
    assert!(
        affected
            .iter()
            .any(|item| item["file"] == "tests/use-math.test.js" && item["depth"] == 2)
    );
    assert_eq!(impact["truncated"], false);

    let shallow = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/impact?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("file", "src/math.js"),
                ("depth", "1")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(shallow["affected"].as_array().unwrap().len(), 2);
    assert!(
        shallow["affected"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["depth"] == 1)
    );

    let symbol_impact = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/impact?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("symbol", "add"),
                ("depth", "1")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(
        symbol_impact["seeds"],
        json!([{"file": "src/math.js", "reason": "defines add"}])
    );
    assert!(symbol_impact["references"].as_array().unwrap().len() >= 5);
    assert!(
        symbol_impact["references"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["file"] == "tests/math.test.js")
    );
    assert!(
        symbol_impact["affected"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["depth"] == 1)
    );

    let unknown_impact = request(
        &app,
        "GET",
        &format!(
            "/api/code-index/impact?{}",
            query(&[("path", summary["root"].as_str().unwrap())])
        ),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(unknown_impact.0, 400);
    assert!(unknown_impact.1["error"].as_str().unwrap().contains("file"));

    let search = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/search?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("q", "add hidden")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(search["tokens"], json!(["add", "hidden"]));
    assert!(!search["results"].as_array().unwrap().is_empty());
    let top = &search["results"][0];
    assert!(top["score"].as_i64().unwrap() > 0);
    assert!(top["line"].as_u64().unwrap() > 0);

    let duplicate_tokens = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/search?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("q", "add add"),
                ("limit", "1")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(duplicate_tokens["tokens"], json!(["add", "add"]));
    assert_eq!(duplicate_tokens["results"].as_array().unwrap().len(), 1);
    assert_eq!(duplicate_tokens["resultsTruncated"], true);
    let fallback_query = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/search?{}",
            query(&[
                ("path", summary["root"].as_str().unwrap()),
                ("query", "hidden")
            ])
        ),
        json!({}),
    )
    .await;
    assert_eq!(fallback_query["tokens"], json!(["hidden"]));
    let short = request(
        &app,
        "GET",
        &format!(
            "/api/code-index/search?{}",
            query(&[("path", summary["root"].as_str().unwrap()), ("q", "a")])
        ),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(short.0, 400);
    assert!(short.1["error"].as_str().unwrap().contains("过短"));

    let wrong_method = request(&app, "POST", "/api/code-index/summary", json!({}), "writer").await;
    assert_eq!(wrong_method.0, 405);
    let read_only = request(&app, "GET", "/api/code-index/summary", json!({}), "reader").await;
    assert_eq!(read_only.0, 200);
}

#[tokio::test]
async fn code_index_reports_oversized_file_truncation() {
    let temp = tempfile::tempdir().unwrap();
    write(
        temp.path(),
        "src/ok.js",
        "export function ok() { return 1; }\n",
    );
    let mut huge = String::new();
    while huge.len() <= 1024 * 1024 {
        huge.push_str("export function huge() { return 1; }\n");
    }
    write(temp.path(), "src/huge.js", &huge);
    let app = make_app(&temp);
    let summary = call(&app, "GET", "/api/code-index/summary", json!({})).await;
    assert_eq!(summary["files"], 1);
    assert_eq!(summary["truncated"], true);
    assert_eq!(
        summary["bytes"],
        "export function ok() { return 1; }\n".len()
    );
    let outline = call(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[("file", "src/ok.js")])
        ),
        json!({}),
    )
    .await;
    assert_eq!(outline["indexTruncated"], true);
    assert_eq!(outline["resultsTruncated"], false);
    assert_eq!(outline["truncated"], true);
    let (status, error) = request(
        &app,
        "GET",
        &format!(
            "/api/code-index/outline?{}",
            query(&[("file", "src/huge.js")])
        ),
        json!({}),
        "writer",
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(error["code"], "INVALID_ARGUMENTS");
}

#[tokio::test]
async fn test_impact_ranks_related_tests_and_uses_git_fallback() {
    let temp = tempfile::tempdir().unwrap();
    fixture(temp.path());
    let app = make_app(&temp);
    let root = temp.path().to_string_lossy().to_string();

    let response = call(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": root, "changedFiles": ["src/math.js"]}),
    )
    .await;
    assert_eq!(response["changedFiles"], json!(["src/math.js"]));
    assert_eq!(response["testFileCount"], 5);
    assert_eq!(response["truncated"], false);
    let tests = response["tests"].as_array().unwrap();
    assert_eq!(tests.len(), 3);
    assert_eq!(
        tests[0],
        json!({"file": "tests/math.test.js", "score": 90, "reason": "imports changed file src/math.js"})
    );
    assert_eq!(
        tests[1],
        json!({"file": "tests/use-math.test.js", "score": 60, "reason": "imports direct dependent src/use-math.ts"})
    );
    assert_eq!(
        tests[2],
        json!({"file": "tests/math-name.test.js", "score": 30, "reason": "name matches math"})
    );

    let limited = call(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": root, "files": ["src/math.js"], "maxTests": "2"}),
    )
    .await;
    assert_eq!(limited["tests"].as_array().unwrap().len(), 2);
    assert_eq!(limited["truncated"], true);
    let zero_cap = call(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": root, "changedFiles": ["src/math.js"], "maxTests": 0}),
    )
    .await;
    assert_eq!(zero_cap["tests"].as_array().unwrap().len(), 3);

    let invalid = call(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": root, "changedFiles": ["../outside.js", "/absolute.js", ""]}),
    )
    .await;
    assert_eq!(invalid["changedFiles"], json!([]));
    assert_eq!(invalid["tests"], json!([]));
    assert_eq!(invalid["reason"], "no-changed-files");

    git(temp.path(), &["init", "-q"]);
    git(temp.path(), &["add", "src/math.js"]);
    let detected = call(&app, "POST", "/api/test-impact", json!({"path": root})).await;
    let changed: Vec<&str> = detected["changedFiles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    assert!(changed.contains(&"src/math.js"), "{detected}");
    assert!(changed.contains(&"tests/math.test.js"), "{detected}");
    assert!(changed.contains(&"src/new-feature.js"), "{detected}");
    assert!(
        detected["tests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["file"] == "tests/math.test.js")
    );
    let empty_array_fallback = call(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": root, "changedFiles": []}),
    )
    .await;
    assert!(
        empty_array_fallback["changedFiles"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "src/math.js")
    );

    let read_only = request(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": root, "changedFiles": ["src/math.js"]}),
        "reader",
    )
    .await;
    assert_eq!(read_only.0, 403);
    assert_eq!(read_only.1["code"], "INSUFFICIENT_SCOPE");

    let missing_dir = request(
        &app,
        "POST",
        "/api/test-impact",
        json!({"path": temp.path().join("missing").to_string_lossy(), "changedFiles": ["src/math.js"]}),
        "writer",
    )
    .await;
    assert_eq!(missing_dir.0, 400);
    assert_eq!(missing_dir.1["code"], "INVALID_DIR");
    let wrong_method = request(&app, "GET", "/api/test-impact", json!({}), "writer").await;
    assert_eq!(wrong_method.0, 405);
}

#[tokio::test]
async fn diagnose_failure_parses_stack_frames_tests_and_repair_plan() {
    let temp = tempfile::tempdir().unwrap();
    fixture(temp.path());
    let app = make_app(&temp);
    let summary = call(&app, "GET", "/api/code-index/summary", json!({})).await;
    let root = summary["root"].as_str().unwrap().to_string();
    let root_path = Path::new(&root);
    let abs_math = root_path.join("src").join("math.js");
    let abs_space = root_path.join("src").join("space name.js");
    let abs_py = root_path.join("py").join("app.py");
    let output = format!(
        "Error: boom\n    at add ({abs_math}:2:3)\n    at spaced ({space_uri}:1:2)\nFile \"{abs_py}\", line 4, in Worker\n    at src/math.js:3:1\n    at /definitely/outside.js:1:1\n    at add ({abs_math}:2:3)\nFAILED tests/math.test.js\nFAILED suite::case one\nFAIL src/other.spec.ts\n",
        abs_math = abs_math.to_string_lossy(),
        space_uri = file_uri(&abs_space),
        abs_py = abs_py.to_string_lossy(),
    );
    let response = call(
        &app,
        "POST",
        "/api/diagnose-failure",
        json!({
            "path": root,
            "output": output,
            "changedFiles": ["src/math.js", "../outside.js"],
            "maxAttempts": 9
        }),
    )
    .await;
    let locations = response["locations"].as_array().unwrap();
    assert_eq!(locations.len(), 4, "{response}");
    assert_eq!(locations[0]["file"], "src/math.js");
    assert_eq!(locations[0]["line"], 2);
    assert_eq!(locations[0]["column"], 3);
    assert!(locations[0]["raw"].as_str().unwrap().contains("at add"));
    assert_eq!(locations[1]["file"], "src/space name.js");
    assert_eq!(locations[1]["line"], 1);
    assert_eq!(locations[1]["column"], 2);
    assert_eq!(locations[2]["file"], "py/app.py");
    assert_eq!(locations[2]["line"], 4);
    assert_eq!(locations[2]["column"], Value::Null);
    assert_eq!(locations[3]["file"], "src/math.js");
    assert_eq!(locations[3]["line"], 3);
    assert_eq!(
        response["failedTests"],
        json!(["tests/math.test.js", "suite::case", "src/other.spec.ts"])
    );
    let focus: Vec<&str> = response["focusFiles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    assert!(focus.contains(&"src/math.js"));
    assert!(focus.contains(&"src/space name.js"));
    assert!(focus.contains(&"py/app.py"));
    assert!(focus.contains(&"tests/math.test.js"));
    assert!(!focus.iter().any(|value| value.contains("outside")));
    assert_eq!(response["repairPlan"]["maxAttempts"], 5);
    let steps = response["repairPlan"]["steps"].as_array().unwrap();
    assert_eq!(steps[0], "Fix first failing location: src/math.js:2");
    assert!(steps.iter().any(|step| {
        step.as_str()
            .unwrap()
            .starts_with("Cover failing tests: tests/math.test.js, suite::case, src/other.spec.ts")
    }));
    assert!(steps.iter().any(|step| {
        step.as_str()
            .unwrap()
            .starts_with("Run related tests first: ")
    }));
    assert_eq!(response["repairPlan"]["focusFiles"], response["focusFiles"]);

    let empty = call(
        &app,
        "POST",
        "/api/diagnose-failure",
        json!({
            "path": root,
            "output": 17,
            "changedFiles": [],
            "maxAttempts": "not-a-number"
        }),
    )
    .await;
    assert_eq!(empty["locations"], json!([]));
    assert_eq!(empty["failedTests"], json!([]));
    assert_eq!(empty["repairPlan"]["maxAttempts"], 3);
    assert_eq!(
        empty["repairPlan"]["steps"][0],
        "Inspect the first failing command output and reproduce locally."
    );

    let read_only = request(
        &app,
        "POST",
        "/api/diagnose-failure",
        json!({"path": root, "output": ""}),
        "reader",
    )
    .await;
    assert_eq!(read_only.0, 403);
    assert_eq!(read_only.1["code"], "INSUFFICIENT_SCOPE");
    let wrong_method = request(&app, "GET", "/api/diagnose-failure", json!({}), "writer").await;
    assert_eq!(wrong_method.0, 405);
}

#[tokio::test]
async fn mcp_code_intelligence_maps_all_actions() {
    let temp = tempfile::tempdir().unwrap();
    fixture(temp.path());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = AppState::new(config(temp.path(), &temp.path().join("home"), port)).unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, build_app(state)).await.unwrap();
    });
    let root = temp.path().to_string_lossy().to_string();
    let client = Client::new(&format!("http://127.0.0.1:{port}"), "writer".into()).unwrap();
    assert!(
        tools_for_profile("full")
            .iter()
            .any(|tool| tool["name"] == "code_intelligence")
    );
    assert!(
        tools_for_profile("reviewer")
            .iter()
            .any(|tool| tool["name"] == "code_intelligence")
    );

    let summary = client
        .call("code_intelligence", &json!({"path": root}), "full")
        .await
        .unwrap();
    assert_eq!(summary["files"], 17);
    let outline = client
        .call(
            "code_intelligence",
            &json!({"action": "outline", "path": root, "file": "src/math.js"}),
            "reviewer",
        )
        .await
        .unwrap();
    assert_eq!(outline["symbols"][0]["name"], "add");
    let symbols = client
        .call(
            "code_intelligence",
            &json!({"action": "symbols", "path": root, "query": "add", "limit": 1}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(symbols["results"].as_array().unwrap().len(), 1);
    assert_eq!(symbols["resultsTruncated"], true);
    let references = client
        .call(
            "code_intelligence",
            &json!({"action": "references", "path": root, "symbol": "add", "limit": 1}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(references["results"].as_array().unwrap().len(), 1);
    assert_eq!(references["resultsTruncated"], true);
    let impact = client
        .call(
            "code_intelligence",
            &json!({"action": "impact", "path": root, "file": "src/math.js", "depth": 1}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(impact["affected"].as_array().unwrap().len(), 2);
    let search = client
        .call(
            "code_intelligence",
            &json!({"action": "search", "path": root, "query": "add", "limit": 1}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(search["results"].as_array().unwrap().len(), 1);
    assert_eq!(search["resultsTruncated"], true);
    let tests = client
        .call(
            "code_intelligence",
            &json!({"action": "test_impact", "path": root, "changedFiles": ["src/math.js"], "limit": 2}),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(tests["tests"].as_array().unwrap().len(), 2);
    assert_eq!(tests["truncated"], true);
    let diagnose = client
        .call(
            "code_intelligence",
            &json!({
                "action": "diagnose",
                "path": root,
                "output": "    at src/math.js:2:1\nFAILED tests/math.test.js",
                "changedFiles": ["src/math.js"],
                "maxAttempts": 4
            }),
            "full",
        )
        .await
        .unwrap();
    assert_eq!(diagnose["locations"][0]["file"], "src/math.js");
    assert_eq!(diagnose["repairPlan"]["maxAttempts"], 4);

    let fallback = client.call("code_intelligence", &json!({}), "full").await;
    // The default cwd is the fixture root and summary is selected when action is absent.
    assert_eq!(fallback.unwrap()["files"], 17);

    let invalid = client
        .call(
            "code_intelligence",
            &json!({"action": "bogus", "path": root}),
            "full",
        )
        .await;
    assert!(invalid.is_err());
    server.abort();
}
