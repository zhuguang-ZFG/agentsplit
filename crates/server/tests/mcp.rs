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

#[tokio::test]
async fn standalone_external_agents_match_legacy_workbuddy_and_zcode_contract() {
    use std::path::{Path, PathBuf};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    let home = temp.path().join("home");
    let wb_config = temp.path().join("workbuddy-config");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let plugin_dir = wb_config
        .join("plugins")
        .join("marketplaces")
        .join("experts")
        .join("plugins")
        .join("demo-experts");
    std::fs::create_dir_all(plugin_dir.join("agents")).unwrap();
    std::fs::write(
        plugin_dir.join("agents").join("demo-expert.md"),
        "---\nname: demo-expert\n---\n",
    )
    .unwrap();
    let fake = temp.path().join("fake-external-agent.js");
    std::fs::write(
        &fake,
        [
            "const fs = require('node:fs');",
            "const args = process.argv.slice(2);",
            "const prompt = args[args.indexOf('-p') + 1] || '';",
            "if (prompt.includes('FAIL_AUTH')) {",
            "  process.stderr.write('Authentication required. Please use /login command\\n');",
            "  process.exit(0);",
            "}",
            "let mcpConfig = null;",
            "const at = args.indexOf('--mcp-config');",
            "if (at >= 0 && fs.existsSync(args[at + 1])) {",
            "  mcpConfig = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'));",
            "}",
            "process.stdout.write(JSON.stringify({ argv: args, cwd: process.cwd(), mcpConfig }) + '\\n');",
        ]
        .join("\n"),
    )
    .unwrap();

    let call_external = |name: &'static str, args: Value| {
        let home = home.clone();
        let fake = fake.clone();
        let wb_config = wb_config.clone();
        async move {
            let output = cli_process(&home, &["call", name, &args.to_string()])
                .env("AGENTSPLIT_WORKBUDDY_CLI", &fake)
                .env("AGENTSPLIT_ZCODE_CLI", &fake)
                .env("WORKBUDDY_CONFIG_DIR", &wb_config)
                .output()
                .await
                .unwrap();
            assert_eq!(
                output.status.code(),
                Some(0),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            serde_json::from_slice::<Value>(&output.stdout).unwrap()
        }
    };

    let workbuddy = call_external(
        "run_workbuddy",
        json!({"prompt":"hello workbuddy","cwd":root}),
    )
    .await;
    assert_eq!(workbuddy["ok"], true, "{workbuddy}");
    let wb_object = workbuddy.as_object().unwrap();
    for absent in ["cancelled", "error", "hint"] {
        assert!(
            !wb_object.contains_key(absent),
            "legacy success omits {absent}: {workbuddy}"
        );
    }
    let wb_argv = workbuddy["output"]["argv"].as_array().unwrap();
    let mcp_flag = wb_argv
        .iter()
        .position(|value| value == "--mcp-config")
        .expect("WorkBuddy must receive --mcp-config");
    let mcp_file = PathBuf::from(wb_argv[mcp_flag + 1].as_str().unwrap());
    assert_eq!(mcp_file, home.join("agent-mcp").join("claude.json"));
    assert!(mcp_file.is_file());
    let mcp_config = &workbuddy["output"]["mcpConfig"];
    let server = &mcp_config["mcpServers"]["agentsplit"];
    assert!(
        server["command"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    assert_eq!(
        PathBuf::from(server["env"]["AGENTSPLIT_HOME"].as_str().unwrap()),
        home
    );
    let wb_cwd = workbuddy["output"]["cwd"].as_str().unwrap();
    assert!(!wb_cwd.starts_with(r"\\?\"));
    assert_eq!(
        Path::new(wb_cwd).canonicalize().unwrap(),
        root.canonicalize().unwrap()
    );

    let zcode = call_external("run_zcode", json!({"prompt":"hello zcode","cwd":root})).await;
    assert_eq!(zcode["ok"], true, "{zcode}");
    let zc_object = zcode.as_object().unwrap();
    for absent in ["cancelled", "error", "hint"] {
        assert!(
            !zc_object.contains_key(absent),
            "legacy success omits {absent}: {zcode}"
        );
    }
    let zc_argv = zcode["output"]["argv"].as_array().unwrap();
    assert_eq!(
        zc_argv
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["-p", "hello zcode", "--json", "--cwd", wb_cwd]
    );
    assert!(!zc_argv.iter().any(|value| value == "--mcp-config"));

    let expert = call_external(
        "run_workbuddy",
        json!({"prompt":"expert workbuddy","cwd":root,"expert":"demo-expert"}),
    )
    .await;
    assert_eq!(expert["ok"], true, "{expert}");
    let expert_argv = expert["output"]["argv"].as_array().unwrap();
    let agent_flag = expert_argv
        .iter()
        .position(|value| value == "--agent")
        .expect("expert must select --agent");
    assert_eq!(expert_argv[agent_flag + 1], "demo-expert");
    let plugin_flag = expert_argv
        .iter()
        .position(|value| value == "--plugin-dir")
        .expect("expert must pass --plugin-dir");
    assert_eq!(
        PathBuf::from(expert_argv[plugin_flag + 1].as_str().unwrap()),
        plugin_dir
    );
    let expert_mcp_flag = expert_argv
        .iter()
        .position(|value| value == "--mcp-config")
        .unwrap();
    assert!(expert_mcp_flag < agent_flag);

    let auth = call_external("run_workbuddy", json!({"prompt":"FAIL_AUTH","cwd":root})).await;
    assert_eq!(auth["ok"], false);
    assert!(
        auth["hint"]
            .as_str()
            .is_some_and(|value| value.contains("登录"))
    );
    assert!(auth.get("error").is_none());
    assert!(auth.get("cancelled").is_none());
}
