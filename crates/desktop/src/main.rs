#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod host;

use agentsplit_server::{AppState, build_app, config::ServerConfig};
use std::sync::{Arc, Mutex};
use tauri::{
    Manager,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};

struct NativeState {
    registration: agentsplit_server::discovery::Registration,
    backend: AppState,
    desktop: Arc<host::Host>,
    stop: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app|{
            let mut config=ServerConfig::default();
            config.port=0;
            if !cfg!(debug_assertions){
                let resources=app.path().resource_dir()?.join("native-assets");
                config.assets_dir=resources.join("public");
                config.vendor_dir=resources.join("node_modules");
            }
            let listener=std::net::TcpListener::bind((config.host,0))?;
            listener.set_nonblocking(true)?;
            config.port=listener.local_addr()?.port();
            let base_url=format!("http://{}:{}",config.host,config.port);
            let token=config.token().to_string();
            let state=AppState::new(config).map_err(std::io::Error::other)?;
            let registration=agentsplit_server::discovery::Registration::new(&state)?;
            let desktop=Arc::new(host::Host::new(app.handle().clone(),state.clone(),base_url.clone(),token.clone()));
            let state=state.with_desktop(desktop.clone());
            let background_state=state.clone();
            tauri::async_runtime::spawn(async move{let _=background_state.spawn_background_services();});
            let (stop_tx,stop_rx)=tokio::sync::oneshot::channel();
            app.manage(NativeState{registration,backend:state.clone(),desktop,stop:Mutex::new(Some(stop_tx))});
            tauri::async_runtime::spawn(async move{
                let listener=match tokio::net::TcpListener::from_std(listener){Ok(listener)=>listener,Err(error)=>{eprintln!("Native listener failed: {error}");return;}};
                let manager=state.panes.clone();
                if let Err(error)=axum_serve(listener,state,stop_rx).await{eprintln!("Native service failed: {error}");}
                manager.close_all();
            });
            host::open_window(app.handle(),"main",&base_url,&token)?;
            let show=MenuItem::with_id(app,"show","显示 AgentSplit",true,None::<&str>)?;
            let quit=MenuItem::with_id(app,"quit","彻底退出",true,None::<&str>)?;
            let menu=Menu::with_items(app,&[&show,&quit])?;
            let mut tray=TrayIconBuilder::with_id("agentsplit").menu(&menu).tooltip("AgentSplit")
                .on_menu_event(|app,event|match event.id().as_ref(){
                    "show"=>{if let Some(window)=app.get_webview_window("main"){let _=window.show();let _=window.set_focus();}},
                    "quit"=>app.exit(0),_=>{}
                });
            if let Some(icon)=app.default_window_icon(){tray=tray.icon(icon.clone());}
            tray.build(app)?;
            Ok(())
        })
        .on_webview_event(|webview,event| {
            if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop{paths,position,..})=event
                && let Some(native)=webview.app_handle().try_state::<NativeState>() {
                    native.backend.panes.publish_event(serde_json::json!({
                        "type":"desktop-file-drop","windowLabel":webview.label(),"paths":paths,
                        "payload":{"paths":paths,"physicalPosition":{"x":position.x,"y":position.y}}
                    }));
                }
        })
        .on_window_event(|window,event|{
            if let tauri::WindowEvent::CloseRequested{api,..}=event{api.prevent_close();let _=window.hide();}
            if matches!(event,tauri::WindowEvent::Resized(_)|tauri::WindowEvent::Moved(_)|tauri::WindowEvent::Focused(_))
                && let Some(native)=window.app_handle().try_state::<NativeState>(){
                    native.backend.panes.publish_event(serde_json::json!({"type":"desktop-window-state","windowLabel":window.label(),"payload":host::window_state(window,native.desktop.zoom_factor(window.label()))}));
            }
        })
        .build(tauri::generate_context!())
        .expect("Cannot initialize AgentSplit native desktop")
        .run(|app,event|{
            if matches!(event,tauri::RunEvent::Exit)
                && let Some(native)=app.try_state::<NativeState>(){
                    native.backend.panes.close_all();
                    native.registration.cleanup();
                    if let Some(stop)=native.stop.lock().unwrap().take(){let _=stop.send(());}
            }
        });
}

async fn axum_serve(
    listener: tokio::net::TcpListener,
    state: AppState,
    stop: tokio::sync::oneshot::Receiver<()>,
) -> std::io::Result<()> {
    axum::serve(listener, build_app(state))
        .with_graceful_shutdown(async {
            let _ = stop.await;
        })
        .await
}
