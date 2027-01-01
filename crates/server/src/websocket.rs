use crate::AppState;
use agentsplit_protocol::ClientMessage;
use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    response::Response,
};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(crate) async fn upgrade(State(state): State<AppState>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(1024 * 1024 + 4096)
        .protocols(["agentsplit"])
        .on_upgrade(move |socket| connection(state, socket))
}
async fn send(socket: &mut WebSocket, value: Value) -> bool {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .is_ok()
}
async fn replay(
    state: &AppState,
    socket: &mut WebSocket,
    seqs: &HashMap<String, u64>,
    sent: &mut HashMap<String, u64>,
) -> bool {
    for pane in state.panes.list() {
        let Some(id) = pane["id"].as_str() else {
            continue;
        };
        if let Ok(replay) = state.panes.replay(id, seqs.get(id).copied()) {
            sent.insert(id.into(), replay.seq);
            let mut value = serde_json::to_value(replay).unwrap();
            value["type"] = "replay".into();
            value["paneId"] = id.into();
            if !send(socket, value).await {
                return false;
            }
        }
    }
    true
}
async fn connection(state: AppState, mut socket: WebSocket) {
    let mut events = state.panes.subscribe();
    let client_id = uuid::Uuid::new_v4().to_string();
    if !send(&mut socket,json!({"type":"hello","serverId":*state.server_id,"clientId":client_id,
        "version":env!("CARGO_PKG_VERSION"),"maxPanes":state.panes.max_panes(),"panes":state.panes.list(),
        "wsProtocolVersion":agentsplit_protocol::WS_PROTOCOL_VERSION})).await{return;}
    let mut attached = false;
    let mut sent = HashMap::new();
    loop {
        tokio::select! {
            message=socket.recv()=>{
                let Some(Ok(message))=message else{break};
                let raw=match message{Message::Text(text)=>text.to_string(),Message::Close(_)=>break,Message::Ping(data)=>{if socket.send(Message::Pong(data)).await.is_err(){break;}continue;},_=>continue};
                let message=match serde_json::from_str::<ClientMessage>(&raw){Ok(message)=>message,Err(_)=>{if !send(&mut socket,json!({"type":"error","error":"无效的消息格式"})).await{break;}continue;}};
                match message{
                    ClientMessage::Attach{seqs}=>{
                        attached=true;
                        if !replay(&state,&mut socket,&seqs.into_iter().collect(),&mut sent).await{break;}
                        if !send(&mut socket,json!({"type":"sync","panes":state.panes.list()})).await{break;}
                    },
                    ClientMessage::Ping{t}=>{let delivered=send(&mut socket,json!({"type":"pong","t":t})).await;if !delivered{break;}},
                    ClientMessage::Input{pane_id,data,process_generation} if attached=>{
                        let manager=state.panes.clone();let id=pane_id.clone();let client=client_id.clone();
                        if !matches!(tokio::task::spawn_blocking(move||manager.write_with_client(&id,&data,process_generation,Some(&client))).await, Ok(Ok(())))
                            && !send(&mut socket,json!({"type":"input-rejected","paneId":pane_id,"locked":state.panes.get(&pane_id).is_ok_and(|pane|pane["inputLocked"]==true)})).await{break;}
                    },
                    ClientMessage::Resize{pane_id,cols,rows} if attached=>{let _=state.panes.resize_with_client(&pane_id,cols,rows,Some(&client_id));},
                    ClientMessage::Hello{ws_protocol_version,..} if ws_protocol_version!=agentsplit_protocol::WS_PROTOCOL_VERSION=>{let _=send(&mut socket,json!({"type":"error","code":"PROTOCOL_VERSION","error":"Unsupported WebSocket protocol version"})).await;},
                    _=>{},
                }
            },
            event=events.recv()=>{
                if !attached && !event.as_ref().is_ok_and(|value|value["type"].as_str().is_some_and(|kind|kind.starts_with("desktop-"))){continue;}
                match event{
                    Ok(event)=>{
                        if event["type"]=="output"{
                            let Some(id)=event["paneId"].as_str()else{continue};
                            let seq=event["seq"].as_u64().unwrap_or(0);
                            if sent.get(id).is_some_and(|previous|*previous>=seq){continue;}
                            sent.insert(id.into(),seq);
                        }
                        if !send(&mut socket,event).await{break;}
                    },
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>{if !replay(&state,&mut socket,&HashMap::new(),&mut sent).await{break;}},
                    Err(_)=>break,
                }
            }
        }
    }
    state.panes.release_client_ownership(&client_id);
}
