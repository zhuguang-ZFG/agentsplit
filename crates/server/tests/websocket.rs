use agentsplit_server::{AppState, build_app, config::ServerConfig};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
struct Server {
    state: AppState,
    task: tokio::task::JoinHandle<()>,
    base: String,
    _temporary: tempfile::TempDir,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.state.panes.close_all();
        self.task.abort();
    }
}
impl Server {
    async fn start() -> Self {
        let temporary = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut config = ServerConfig::default().with_token("socket-test".into());
        config.port = address.port();
        config.cwd = temporary.path().into();
        config.home = temporary.path().join("home");
        let state = AppState::new(config).unwrap();
        let app = build_app(state.clone());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            state,
            task,
            base: format!("http://{address}"),
            _temporary: temporary,
        }
    }
    async fn request(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        let response = reqwest::Client::new()
            .request(method.parse().unwrap(), format!("{}{path}", self.base))
            .bearer_auth("socket-test")
            .json(&body)
            .send()
            .await
            .unwrap();
        (response.status().as_u16(), response.json().await.unwrap())
    }
    async fn socket(&self) -> Socket {
        tokio_tungstenite::connect_async(format!(
            "{}/ws?token=socket-test",
            self.base.replace("http:", "ws:")
        ))
        .await
        .unwrap()
        .0
    }
}
async fn send(socket: &mut Socket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}
async fn until(socket: &mut Socket, predicate: impl Fn(&Value) -> bool) -> Value {
    tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            let message = socket.next().await.expect("socket closed").unwrap();
            if let Message::Text(text) = message {
                let value = serde_json::from_str(&text).unwrap();
                if predicate(&value) {
                    return value;
                }
            }
        }
    })
    .await
    .expect("expected WebSocket event did not arrive")
}
fn echo(suffix: &str) -> String {
    if cfg!(windows) {
        format!("[Console]::WriteLine(('native_'+'你好_{suffix}'))\r")
    } else {
        format!("printf '%s%s\\n' 'native_' '你好_{suffix}'\r")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_transport_preserves_unicode_reconnect_replay_and_process_generations() {
    let server = Server::start().await;
    let mut socket = server.socket().await;
    let hello = until(&mut socket, |event| event["type"] == "hello").await;
    assert_eq!(hello["wsProtocolVersion"], 2);
    send(&mut socket, json!({"type":"attach","seqs":{}})).await;
    until(&mut socket, |event| event["type"] == "sync").await;

    let (status, response) = server
        .request(
            "POST",
            "/api/panes",
            json!({"adapterId":"shell","cols":100,"rows":30}),
        )
        .await;
    assert_eq!(status, 201, "{response}");
    let id = response["pane"]["id"].as_str().unwrap().to_string();
    let generation = response["pane"]["processGeneration"].as_u64().unwrap();
    assert_eq!(
        server
            .request(
                "POST",
                &format!("/api/panes/{id}/input/extra"),
                json!({"data":echo("invalid-route")})
            )
            .await
            .0,
        404
    );
    send(
        &mut socket,
        json!({"type":"input","paneId":id,"data":echo("one"),"processGeneration":generation}),
    )
    .await;
    let event = until(&mut socket, |event| {
        event["type"] == "output"
            && event["data"]
                .as_str()
                .is_some_and(|data| data.contains("native_你好_one"))
    })
    .await;
    let cursor = event["seq"].as_u64().unwrap();
    socket.close(None).await.unwrap();

    assert_eq!(
        server
            .request(
                "POST",
                &format!("/api/panes/{id}/input"),
                json!({"data":echo("two"),"processGeneration":generation})
            )
            .await
            .0,
        200
    );
    tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            let (_, value) = server
                .request(
                    "GET",
                    &format!("/api/panes/{id}/replay?afterSeq={cursor}"),
                    json!({}),
                )
                .await;
            if value["data"]
                .as_str()
                .is_some_and(|data| data.contains("native_你好_two"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    let mut socket = server.socket().await;
    until(&mut socket, |event| event["type"] == "hello").await;
    send(
        &mut socket,
        json!({"type":"attach","seqs":{id.clone():cursor}}),
    )
    .await;
    let replay = until(&mut socket, |event| {
        event["type"] == "replay" && event["paneId"] == id
    })
    .await;
    assert_eq!(replay["reset"], false);
    assert!(replay["data"].as_str().unwrap().contains("native_你好_two"));
    assert!(!replay["data"].as_str().unwrap().contains("native_你好_one"));

    send(
        &mut socket,
        json!({"type":"resize","paneId":id,"cols":120,"rows":40}),
    )
    .await;
    until(&mut socket, |event| {
        event["type"] == "pane" && event["pane"]["cols"] == 120
    })
    .await;
    assert_eq!(
        server
            .request(
                "PATCH",
                &format!("/api/panes/{id}"),
                json!({"inputLocked":true})
            )
            .await
            .0,
        200
    );
    send(
        &mut socket,
        json!({"type":"input","paneId":id,"data":echo("locked")}),
    )
    .await;
    assert_eq!(
        until(&mut socket, |event| event["type"] == "input-rejected").await["locked"],
        true
    );

    let (status, restarted) = server
        .request("POST", &format!("/api/panes/{id}/restart"), json!({}))
        .await;
    assert_eq!(status, 200, "{restarted}");
    assert_eq!(restarted["pane"]["processGeneration"], generation + 1);
    send(
        &mut socket,
        json!({"type":"input","paneId":id,"data":echo("stale"),"processGeneration":generation}),
    )
    .await;
    until(&mut socket, |event| event["type"] == "input-rejected").await;
    send(&mut socket, json!({"type":"ping","t":123})).await;
    assert_eq!(
        until(&mut socket, |event| event["type"] == "pong").await["t"],
        123
    );
    assert_eq!(
        server
            .request("DELETE", &format!("/api/panes/{id}"), json!({}))
            .await
            .0,
        200
    );
    until(&mut socket, |event| {
        event["type"] == "pane-removed" && event["paneId"] == id
    })
    .await;
    assert!(server.state.panes.list().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resize_ownership_follows_input_client_and_releases_on_disconnect() {
    let server = Server::start().await;
    let (status, response) = server
        .request(
            "POST",
            "/api/panes",
            json!({"adapterId":"shell","cols":100,"rows":30}),
        )
        .await;
    assert_eq!(status, 201, "{response}");
    let id = response["pane"]["id"].as_str().unwrap().to_string();
    let mut socket_a = server.socket().await;
    until(&mut socket_a, |event| event["type"] == "hello").await;
    send(&mut socket_a, json!({"type":"attach","seqs":{}})).await;
    until(&mut socket_a, |event| event["type"] == "sync").await;
    let mut socket_b = server.socket().await;
    until(&mut socket_b, |event| event["type"] == "hello").await;
    send(&mut socket_b, json!({"type":"attach","seqs":{}})).await;
    until(&mut socket_b, |event| event["type"] == "sync").await;

    send(
        &mut socket_a,
        json!({"type":"input","paneId":id,"data":echo("owner-a")}),
    )
    .await;
    until(&mut socket_a, |event| {
        event["type"] == "output"
            && event["data"]
                .as_str()
                .is_some_and(|data| data.contains("native_你好_owner-a"))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    send(
        &mut socket_b,
        json!({"type":"resize","paneId":id,"cols":80,"rows":24}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let pane = server.state.panes.get(&id).unwrap();
    assert_eq!(pane["cols"], 100);
    assert_eq!(pane["rows"], 30);

    send(
        &mut socket_a,
        json!({"type":"resize","paneId":id,"cols":120,"rows":40}),
    )
    .await;
    until(&mut socket_b, |event| {
        event["type"] == "pane" && event["pane"]["cols"] == 120 && event["pane"]["rows"] == 40
    })
    .await;

    send(
        &mut socket_b,
        json!({"type":"input","paneId":id,"data":echo("owner-b")}),
    )
    .await;
    until(&mut socket_b, |event| {
        event["type"] == "output"
            && event["data"]
                .as_str()
                .is_some_and(|data| data.contains("native_你好_owner-b"))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    send(
        &mut socket_a,
        json!({"type":"resize","paneId":id,"cols":70,"rows":20}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let pane = server.state.panes.get(&id).unwrap();
    assert_eq!(pane["cols"], 120);
    assert_eq!(pane["rows"], 40);

    send(
        &mut socket_b,
        json!({"type":"resize","paneId":id,"cols":90,"rows":25}),
    )
    .await;
    until(&mut socket_a, |event| {
        event["type"] == "pane" && event["pane"]["cols"] == 90 && event["pane"]["rows"] == 25
    })
    .await;

    socket_b.close(None).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        send(
            &mut socket_a,
            json!({"type":"resize","paneId":id,"cols":80,"rows":24}),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(40)).await;
        let pane = server.state.panes.get(&id).unwrap();
        if pane["cols"] == 80 && pane["rows"] == 24 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "disconnect never released resize ownership: {pane}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn websocket_accepts_token_browser_subprotocol_and_selects_agentsplit() {
    let server = Server::start().await;
    let uri: tokio_tungstenite::tungstenite::http::Uri =
        format!("{}/ws", server.base.replace("http:", "ws:"))
            .parse()
            .unwrap();
    let request = tokio_tungstenite::tungstenite::ClientRequestBuilder::new(uri)
        .with_sub_protocol("agentsplit")
        .with_sub_protocol("agentsplit.token.c29ja2V0LXRlc3Q");
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(
        response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok()),
        Some("agentsplit")
    );
    until(&mut socket, |event| event["type"] == "hello").await;
    send(&mut socket, json!({"type":"attach","seqs":{}})).await;
    until(&mut socket, |event| event["type"] == "sync").await;
    socket.close(None).await.unwrap();

    let bad_uri: tokio_tungstenite::tungstenite::http::Uri =
        format!("{}/ws", server.base.replace("http:", "ws:"))
            .parse()
            .unwrap();
    let bad = tokio_tungstenite::tungstenite::ClientRequestBuilder::new(bad_uri)
        .with_sub_protocol("agentsplit")
        .with_sub_protocol("agentsplit.token.d3Jvbmc");
    assert!(tokio_tungstenite::connect_async(bad).await.is_err());
}
