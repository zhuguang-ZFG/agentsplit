#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod dialogs;
mod host;
mod magpie_panel;
mod shortcuts;
mod tray;
mod window_state;

use agentsplit_server::{AppState, config::ServerConfig, serve_listener};
use std::sync::{Arc, Mutex};
use tauri::{Manager, tray::TrayIconBuilder};

pub(crate) struct NativeState {
    pub(crate) registration: agentsplit_server::discovery::Registration,
    pub(crate) backend: AppState,
    pub(crate) desktop: Arc<host::Host>,
    pub(crate) stop: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

fn publish_drag_drop(native: &NativeState, label: &str, event: &tauri::DragDropEvent) {
    use serde_json::json;
    use tauri::DragDropEvent;

    let payload = match event {
        DragDropEvent::Drop {
            paths, position, ..
        } => {
            let names: Vec<_> = paths
                .iter()
                .filter_map(|path| path.file_name().map(|name| name.to_string_lossy()))
                .collect();
            native.backend.panes.publish_event(json!({
                "type": "desktop-file-drop", "windowLabel": label, "paths": paths,
                "payload": {"paths": paths, "names": names, "physicalPosition": position}
            }));
            return;
        }
        DragDropEvent::Enter { paths, position } => {
            json!({"kind": "enter", "count": paths.len(), "physicalPosition": position})
        }
        DragDropEvent::Over { position } => json!({"kind": "over", "physicalPosition": position}),
        DragDropEvent::Leave => json!({"kind": "leave"}),
        _ => return,
    };
    native.backend.panes.publish_event(json!({
        "type": "desktop-file-drop-hover", "windowLabel": label, "payload": payload
    }));
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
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
            let desktop=Arc::new(host::Host::new(app.handle().clone(),state.clone(),base_url,token)?);
            let state=state.with_desktop(desktop.clone());
            let (stop_tx,stop_rx)=tokio::sync::oneshot::channel();
            let managed=NativeState{registration,backend:state.clone(),desktop,stop:Mutex::new(Some(stop_tx))};
            app.manage(managed);
            tauri::async_runtime::spawn(async move{
                let listener=match tokio::net::TcpListener::from_std(listener){Ok(listener)=>listener,Err(error)=>{eprintln!("Native listener failed: {error}");return;}};
                if let Err(error)=serve_listener(listener,state,async move {let _=stop_rx.await;}).await{
                    eprintln!("Native service failed: {error}");
                }
            });
            let native=app.state::<NativeState>();
            native.desktop.open_main_window()?;
            let mut tray=TrayIconBuilder::with_id("agentsplit").tooltip("AgentSplit")
                .on_menu_event(|app,event|tray::handle_menu_event(app,event.id().as_ref()))
                .on_tray_icon_event(|tray, event| {
                    if matches!(event, tauri::tray::TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, .. }) {
                        let app=tray.app_handle();
                        if let Some(window)=app.get_webview_window("main"){let _=window.show();let _=window.unminimize();let _=window.set_focus();}
                    }
                });
            if let Some(icon)=app.default_window_icon(){tray=tray.icon(icon.clone());}
            tray.build(app)?;
            tray::rebuild(app.handle(),&native.desktop.tray_state())?;
            Ok(())
        })
        .on_window_event(|window,event|{
            if !host::is_app_window(window.label()) { return; }
            let Some(native)=window.app_handle().try_state::<NativeState>() else{return;};
            match event {
                // WebviewWindow delivers its content's drops as window events, not child webview events.
                tauri::WindowEvent::DragDrop(drop) => publish_drag_drop(&native, window.label(), drop),
                tauri::WindowEvent::CloseRequested{api,..} if window.label()=="main" => {
                    api.prevent_close();
                    native.desktop.windows.flush();
                    let _=window.hide();
                }
                tauri::WindowEvent::Destroyed => native.desktop.forget_window(window.label()),
                tauri::WindowEvent::Resized(_)|tauri::WindowEvent::Moved(_)|tauri::WindowEvent::Focused(_)|tauri::WindowEvent::ScaleFactorChanged{..} => {
                    let changed=!matches!(event,tauri::WindowEvent::Focused(_));
                    let snapshot=host::window_state(window,native.desktop.zoom_factor(window.label()),changed);
                    native.backend.panes.publish_event(serde_json::json!({"type":"desktop-window-state","windowLabel":window.label(),"payload":snapshot}));
                }
                _=>{}
            }
        })
        .build(tauri::generate_context!())
        .expect("Cannot initialize AgentSplit native desktop")
        .run(|app,event|{
            if matches!(event,tauri::RunEvent::Exit)
                && let Some(native)=app.try_state::<NativeState>(){
                    native.desktop.windows.flush();
                    native.backend.shutdown_panes(false);
                    tauri::async_runtime::block_on(native.backend.shutdown_magpie());
                    native.registration.cleanup();
                    if let Some(stop)=native.stop.lock().unwrap().take(){let _=stop.send(());}
            }
        });
}
