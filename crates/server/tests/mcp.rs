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
        8,
        "notifications must not generate responses"
    );
    let by_id = |id: i64| responses.iter().find(|r| r["id"] == id).unwrap();
    assert_eq!(by_id(1)["result"]["protocolVersion"], "2024-11-05");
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
