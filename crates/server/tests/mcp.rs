use agentsplit_server::{
    AppState, build_app, config::ServerConfig, discovery::Registration, mcp::Client,
};
use serde_json::{Value, json};
use std::process::Stdio;
use tokio::io::AsyncWriteExt;

fn config(temp: &tempfile::TempDir) -> ServerConfig {
    let mut config = ServerConfig::default().with_token("mcp-test-secret".into());
    config.cwd = temp.path().into();
    config.home = temp.path().join("home");
    config
}

#[tokio::test]
async fn stdio_process_discovers_authenticated_server_and_calls_tools() {
    let temp = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = config(&temp);
    config.port = listener.local_addr().unwrap().port();
    let state = AppState::new(config.clone()).unwrap();
    let registration = Registration::new(&state).unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, build_app(state))
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_agentsplit-mcp-native"));
    command
        .env("AGENTSPLIT_HOME", &config.home)
        .env("AGENTSPLIT_MCP_PROFILE", "full")
        .env_remove("AGENTSPLIT_URL")
        .env_remove("AGENTSPLIT_BASE_URL")
        .env_remove("AGENTSPLIT_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn().unwrap();
    let requests = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_task","arguments":{"title":"stdio 中文"}}}),
        json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"create_task","arguments":{"title":false}}}),
        json!({"jsonrpc":"2.0","id":5,"method":"missing"}),
        json!({"jsonrpc":"2.0"}),
        json!({"jsonrpc":"2.0","id":true,"method":"ping"}),
        json!({"jsonrpc":"2.0","id":9,"method":"initialize","params":{"protocolVersion":"2026-07-28"}}),
        json!({"jsonrpc":"2.0","id":10,"method":"server/discover","params":{}}),
        json!({"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"missing_tool","arguments":{}}}),
        json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"delegate_prompt","arguments":{"paneId":"missing","prompt":"test"}}}),
        json!({"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"remote_workspaces","arguments":{"action":"save","remote":{"kind":"ssh","host":"bad host"}}}}),
    ];
    let mut stdin = child.stdin.take().unwrap();
    for request in requests {
        stdin
            .write_all(format!("{request}\n").as_bytes())
            .await
            .unwrap();
    }
    stdin.write_all(b"broken JSON\n").await.unwrap();
    drop(stdin);
    let output = tokio::time::timeout(std::time::Duration::from_secs(20), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let responses: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        responses.len(),
        13,
        "notifications must not generate responses"
    );
    let by_id = |id: i64| responses.iter().find(|r| r["id"] == id).unwrap();
    assert_eq!(by_id(1)["result"]["protocolVersion"], "2024-11-05");
    assert_eq!(
        by_id(1)["result"]["capabilities"]["tools"]["listChanged"],
        false
    );
    assert_eq!(by_id(9)["result"]["protocolVersion"], "2026-07-28");
    assert_eq!(by_id(10)["result"]["resultType"], "complete");
    assert_eq!(by_id(10)["result"]["ttlMs"], 0);
    assert_eq!(by_id(10)["result"]["cacheScope"], "private");
    assert!(
        by_id(10)["result"]["supportedVersions"]
            .as_array()
            .unwrap()
            .contains(&json!("2026-07-28"))
    );
    assert_eq!(by_id(2)["result"]["resultType"], "complete");
    assert_eq!(by_id(2)["result"]["ttlMs"], 0);
    assert_eq!(by_id(2)["result"]["cacheScope"], "private");
    assert_eq!(by_id(3)["result"]["resultType"], "complete");
    assert_eq!(by_id(4)["result"]["resultType"], "complete");
    let invalid_argument: Value =
        serde_json::from_str(by_id(4)["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(invalid_argument["code"], "INVALID_ARGUMENTS");
    assert!(invalid_argument.get("status").is_none());
    assert_eq!(by_id(11)["error"]["code"], -32602);
    assert_eq!(by_id(12)["result"]["isError"], true);
    let pane_error: Value =
        serde_json::from_str(by_id(12)["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(
        pane_error,
        json!({
            "error":"窗格不存在：missing",
            "status":404,
            "code":"PANE_NOT_FOUND"
        })
    );
    assert_eq!(by_id(13)["result"]["isError"], true);
    let api_error: Value =
        serde_json::from_str(by_id(13)["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(api_error["status"], 400);
    assert_eq!(api_error["code"], "INVALID_REMOTE");
    assert!(api_error.get("details").is_none());
    assert!(
        by_id(2)["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "create_task")
    );
    assert_eq!(by_id(3)["result"]["isError"], false, "{}", by_id(3));
    assert_eq!(
        by_id(3)["result"]["structuredContent"]["task"]["title"],
        "stdio 中文"
    );
    assert_eq!(by_id(4)["result"]["isError"], true);
    assert_eq!(by_id(5)["error"]["code"], -32601);
    assert!(responses.iter().any(|r| r["error"]["code"] == -32700));
    assert_eq!(
        responses
            .iter()
            .filter(|r| r["error"]["code"] == -32600 && r["id"].is_null())
            .count(),
        2
    );
    let wrong = Client::new(&format!("http://127.0.0.1:{}", config.port), "wrong".into()).unwrap();
    assert!(wrong.call("list_tasks", &json!({}), "full").await.is_err());
    let client = Client::discover(&config.home).await.unwrap();
    assert_eq!(
        client.call("list_tasks", &json!({}), "full").await.unwrap()["tasks"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(
        client
            .call("create_task", &json!({"title":"forbidden"}), "reviewer")
            .await
            .is_err()
    );
    stop.send(()).unwrap();
    server.await.unwrap();
    drop(registration);
    assert!(!config.home.join("native-session.json").exists());
}

#[test]
fn registration_locks_home_and_preserves_replacement_session() {
    let temp = tempfile::tempdir().unwrap();
    let config = config(&temp);
    let state = AppState::new(config.clone()).unwrap();
    let registration = Registration::new(&state).unwrap();
    assert!(Registration::new(&state).is_err());
    let session = config.home.join("native-session.json");
    std::fs::write(&session, r#"{"serverId":"replacement"}"#).unwrap();
    drop(registration);
    assert!(session.exists());
    let replacement = Registration::new(&state).unwrap();
    drop(replacement);
    assert!(!session.exists());
}

fn cli_process(home: &std::path::Path, args: &[&str]) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_agentsplit-mcp-native"));
    command
        .args(args)
        .env("AGENTSPLIT_HOME", home)
        .env("AGENTSPLIT_MCP_PROFILE", "full")
        .env_remove("AGENTSPLIT_URL")
        .env_remove("AGENTSPLIT_BASE_URL")
        .env_remove("AGENTSPLIT_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
}

async fn run_cli(home: &std::path::Path, args: &[&str]) -> std::process::Output {
    cli_process(home, args).output().await.unwrap()
}

#[tokio::test]
async fn cli_matches_legacy_commands_and_status_shape() {
    let temp = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = config(&temp);
    config.port = listener.local_addr().unwrap().port();
    let state = AppState::new(config.clone()).unwrap();
    let registration = Registration::new(&state).unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, build_app(state))
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let home = &config.home;

    let listed = run_cli(home, &["list"]).await;
    assert_eq!(listed.status.code(), Some(0));
    let listed_json: Value = serde_json::from_slice(&listed.stdout).unwrap();
    assert!(
        listed_json["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "list_panes")
    );
    assert!(String::from_utf8_lossy(&listed.stdout).contains("\n  \"tools\""));

    let status = run_cli(home, &["status"]).await;
    assert_eq!(status.status.code(), Some(0));
    let status_json: Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(
        status_json["baseUrl"],
        format!("http://127.0.0.1:{}", config.port)
    );
    assert_eq!(status_json["source"], "native-session.json");
    assert!(status_json["externalAgents"].is_object());

    let called = run_cli(home, &["call", "list_panes", "{}"]).await;
    assert_eq!(called.status.code(), Some(0));
    let called_json: Value = serde_json::from_slice(&called.stdout).unwrap();
    assert!(called_json["panes"].is_array());

    let args_file = temp.path().join("args.json");
    std::fs::write(&args_file, "{}").unwrap();
    let file_arg = format!("@{}", args_file.display());
    let from_file = run_cli(home, &["call", "list_panes", &file_arg]).await;
    assert_eq!(from_file.status.code(), Some(0));

    let missing = run_cli(home, &["call", "read_pane", r#"{"paneId":"missing"}"#]).await;
    assert_eq!(missing.status.code(), Some(1));
    let missing_json: Value = serde_json::from_slice(&missing.stderr).unwrap();
    assert_eq!(missing_json["status"], 404);
    assert!(missing_json["code"].is_string());

    let invalid = run_cli(home, &["call", "list_panes", "{"]).await;
    assert_eq!(invalid.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&invalid.stderr).starts_with("参数不是有效 JSON："));

    let missing_tool = run_cli(home, &["call"]).await;
    assert_eq!(missing_tool.status.code(), Some(2));
    assert!(
        String::from_utf8_lossy(&missing_tool.stderr).contains("用法：agentsplit-mcp call <tool>")
    );

    let unknown = run_cli(home, &["unknown"]).await;
    assert_eq!(unknown.status.code(), Some(2));
    assert_eq!(
        String::from_utf8_lossy(&unknown.stderr),
        "未知命令：unknown\n"
    );

    let served = run_cli(home, &["serve"]).await;
    assert_eq!(served.status.code(), Some(0));

    let help = run_cli(home, &["--help"]).await;
    assert_eq!(help.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&help.stdout).contains("serve"));

    stop.send(()).unwrap();
    server.await.unwrap();
    drop(registration);
}
