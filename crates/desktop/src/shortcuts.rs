use agentsplit_server::{ApiError, ApiResult, desktop::DesktopApi};
use serde_json::json;
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const KEYS: [&str; 5] = [
    "CommandOrControl+Alt+ArrowUp",
    "CommandOrControl+Alt+ArrowDown",
    "CommandOrControl+Alt+0",
    "CommandOrControl+Alt+F",
    "CommandOrControl+Alt+T",
];

pub(crate) fn register(app: &AppHandle, enabled: bool) -> ApiResult<()> {
    let shortcuts = app.global_shortcut();
    let unavailable = |err| {
        ApiError::new(
            409,
            "SHORTCUT_UNAVAILABLE",
            format!("无法更改全局快捷键：{err}"),
        )
    };
    if !enabled {
        return shortcuts.unregister_all().map_err(unavailable);
    }
    for (index, key) in KEYS.iter().enumerate() {
        if let Err(err) = shortcuts.on_shortcut(*key, move |app, _, event| {
            if event.state() == ShortcutState::Pressed {
                apply(app, index);
            }
        }) {
            shortcuts.unregister_all().map_err(unavailable)?;
            return Err(unavailable(err));
        }
    }
    Ok(())
}

fn apply(app: &AppHandle, index: usize) {
    let Some(native) = app.try_state::<crate::NativeState>() else {
        return;
    };
    let Some(window) = app
        .webview_windows()
        .into_values()
        .find(|w| crate::host::is_app_window(w.label()) && w.is_focused().unwrap_or(false))
        .or_else(|| app.get_webview_window("main"))
    else {
        return;
    };
    let (action, mut args) = match index {
        0 | 1 => (
            "stepWindowZoom",
            json!({"delta": if index==0 {0.1}else{-0.1}}),
        ),
        2 => ("setWindowZoom", json!({"value":1})),
        3 => (
            "setWindowFullscreen",
            json!({"enabled":!window.is_fullscreen().unwrap_or(false)}),
        ),
        _ => (
            "setWindowAlwaysOnTop",
            json!({"enabled":!window.is_always_on_top().unwrap_or(false)}),
        ),
    };
    args["windowLabel"] = json!(window.label());
    match native.desktop.call(action, args) {
        Ok(snapshot) => {
            native.backend.panes.publish_event(json!({"type":"desktop-window-state","windowLabel":window.label(),"payload":snapshot}));
        }
        Err(err) => eprintln!("Cannot apply desktop shortcut: {err}"),
    }
}
