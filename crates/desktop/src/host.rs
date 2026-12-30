use agentsplit_server::{ApiError, ApiResult, AppState, desktop::DesktopApi};
use base64::Engine;
use image::ImageEncoder;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

pub struct Host {
    app: tauri::AppHandle,
    backend: AppState,
    base_url: String,
    token: String,
    zooms: Mutex<HashMap<String, f64>>,
}
impl Host {
    pub fn new(app: tauri::AppHandle, backend: AppState, base_url: String, token: String) -> Self {
        Self {
            app,
            backend,
            base_url,
            token,
            zooms: Mutex::new(HashMap::new()),
        }
    }
    fn window(&self, payload: &Value) -> ApiResult<WebviewWindow> {
        self.app
            .get_webview_window(payload["windowLabel"].as_str().unwrap_or("main"))
            .ok_or_else(ApiError::not_found)
    }
    pub fn zoom_factor(&self, label: &str) -> f64 {
        *self.zooms.lock().unwrap().get(label).unwrap_or(&1.0)
    }
}
fn error(error: impl std::fmt::Display) -> ApiError {
    ApiError::new(500, "DESKTOP_ERROR", error.to_string())
}
fn string<'a>(payload: &'a Value, key: &str) -> ApiResult<&'a str> {
    payload[key]
        .as_str()
        .ok_or_else(|| ApiError::invalid(format!("{key} must be a string")))
}

impl DesktopApi for Host {
    fn call(&self, action: &str, payload: Value) -> ApiResult<Value> {
        match action {
            "stopDaemon" => {
                self.backend.panes.close_all();
                let app = self.app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    app.exit(0);
                });
                Ok(json!({"ok":true}))
            }
            "readClipboard" => Ok(json!(self.app.clipboard().read_text().map_err(error)?)),
            "readClipboardImage" => {
                let Ok(image) = self.app.clipboard().read_image() else {
                    return Ok(Value::Null);
                };
                if image.rgba().len() > 96 * 1024 * 1024 {
                    return Ok(json!({"tooLarge":true}));
                }
                let mut png = Vec::new();
                image::codecs::png::PngEncoder::new(&mut png)
                    .write_image(
                        image.rgba(),
                        image.width(),
                        image.height(),
                        image::ExtendedColorType::Rgba8,
                    )
                    .map_err(error)?;
                if png.len() > 8 * 1024 * 1024 {
                    return Ok(json!({"tooLarge":true}));
                }
                Ok(json!({"pngBase64":base64::engine::general_purpose::STANDARD.encode(png)}))
            }
            "writeClipboard" => {
                self.app
                    .clipboard()
                    .write_text(string(&payload, "text")?)
                    .map_err(error)?;
                Ok(json!({"ok":true}))
            }
            "openExternal" | "openMagpiePanel" => {
                let url = url::Url::parse(string(&payload, "url")?).map_err(error)?;
                if !["http", "https"].contains(&url.scheme())
                    || !url.username().is_empty()
                    || url.password().is_some()
                {
                    return Err(ApiError::invalid(
                        "Only HTTP(S) URLs without credentials are allowed",
                    ));
                }
                self.app
                    .opener()
                    .open_url(url.as_str(), None::<&str>)
                    .map_err(error)?;
                Ok(json!({"ok":true}))
            }
            "getInfo" => Ok(
                json!({"name":"AgentSplit","version":env!("CARGO_PKG_VERSION"),"runtime":"rust","platform":std::env::consts::OS,"isPackaged":!cfg!(debug_assertions),"configDir":self.backend.config.home}),
            ),
            "pickDirectory" => {
                let mut picker = self.app.dialog().file();
                if let Some(title) = payload["title"].as_str() {
                    picker = picker.set_title(title);
                }
                if let Some(directory) = payload["defaultPath"].as_str() {
                    picker = picker.set_directory(directory);
                }
                match picker.blocking_pick_folder() {
                    Some(path) => Ok(json!(path.to_string())),
                    None => Ok(Value::Null),
                }
            }
            "saveTextFile" => {
                let content = string(&payload, "content")?;
                if content.len() > 16 * 1024 * 1024 {
                    return Err(ApiError::invalid("File is too large"));
                }
                let mut picker = self.app.dialog().file();
                if let Some(name) = payload["defaultPath"]
                    .as_str()
                    .or(payload["filename"].as_str())
                {
                    picker = picker.set_file_name(name);
                }
                match picker.blocking_save_file() {
                    Some(path) => {
                        let path = path.into_path().map_err(error)?;
                        std::fs::write(&path, content)?;
                        Ok(json!({"canceled":false,"filePath":path}))
                    }
                    None => Ok(json!({"canceled":true})),
                }
            }
            "setUiTheme" => {
                let theme = match payload["theme"].as_str().or(payload["uiTheme"].as_str()) {
                    Some("dark") => Some(tauri::Theme::Dark),
                    Some("light") => Some(tauri::Theme::Light),
                    _ => None,
                };
                self.window(&payload)?.set_theme(theme).map_err(error)?;
                Ok(json!({"ok":true}))
            }
            "getWindowState" => {
                let window = self.window(&payload)?;
                let zoom = *self
                    .zooms
                    .lock()
                    .unwrap()
                    .get(window.label())
                    .unwrap_or(&1.0);
                Ok(webview_state(&window, zoom))
            }
            "setWindowZoom" | "stepWindowZoom" => {
                let window = self.window(&payload)?;
                let current = self.zoom_factor(window.label());
                let value = if action == "stepWindowZoom" {
                    current
                        + payload["delta"]
                            .as_f64()
                            .ok_or_else(|| ApiError::invalid("Invalid zoom delta"))?
                } else {
                    payload["value"]
                        .as_f64()
                        .ok_or_else(|| ApiError::invalid("Invalid zoom"))?
                };
                if !value.is_finite() {
                    return Err(ApiError::invalid("Invalid zoom"));
                }
                let value = value.clamp(0.5, 2.0);
                window.set_zoom(value).map_err(error)?;
                self.zooms
                    .lock()
                    .unwrap()
                    .insert(window.label().into(), value);
                Ok(webview_state(&window, value))
            }
            "setWindowFullscreen" => {
                let window = self.window(&payload)?;
                window
                    .set_fullscreen(
                        payload["enabled"]
                            .as_bool()
                            .ok_or_else(|| ApiError::invalid("Invalid fullscreen flag"))?,
                    )
                    .map_err(error)?;
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "setWindowAlwaysOnTop" => {
                let window = self.window(&payload)?;
                window
                    .set_always_on_top(
                        payload["enabled"]
                            .as_bool()
                            .ok_or_else(|| ApiError::invalid("Invalid always-on-top flag"))?,
                    )
                    .map_err(error)?;
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "resetWindowPosition" => {
                let window = self.window(&payload)?;
                window.center().map_err(error)?;
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "moveWindowToNextDisplay" => {
                let window = self.window(&payload)?;
                let monitors = window.available_monitors().map_err(error)?;
                if !monitors.is_empty() {
                    let current = window.current_monitor().map_err(error)?;
                    let index = current
                        .as_ref()
                        .and_then(|current| {
                            monitors
                                .iter()
                                .position(|monitor| monitor.position() == current.position())
                        })
                        .unwrap_or(0);
                    window
                        .set_position(*monitors[(index + 1) % monitors.len()].position())
                        .map_err(error)?;
                }
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "openNewWindow" => {
                let label = format!("window-{}", uuid::Uuid::new_v4().simple());
                open_window(&self.app, &label, &self.base_url, &self.token).map_err(error)?;
                Ok(json!({"ok":true,"id":label}))
            }
            "notify" => {
                self.app
                    .notification()
                    .builder()
                    .title(payload["title"].as_str().unwrap_or("AgentSplit"))
                    .body(payload["body"].as_str().unwrap_or(""))
                    .show()
                    .map_err(error)?;
                Ok(json!({"ok":true}))
            }
            "updateTray" => {
                if let Some(tray) = self.app.tray_by_id("agentsplit") {
                    tray.set_tooltip(Some(payload["tooltip"].as_str().unwrap_or("AgentSplit")))
                        .map_err(error)?;
                }
                Ok(json!({"ok":true}))
            }
            "getUpdateStatus" => Ok(
                json!({"supported":false,"state":"unconfigured","message":"Native updater signing and release feed are not configured"}),
            ),
            "checkForUpdates" | "downloadUpdate" | "installUpdate" => Err(ApiError::new(
                409,
                "UPDATE_NOT_CONFIGURED",
                "Native updater signing and release feed are not configured",
            )),
            _ => Err(ApiError::new(
                501,
                "DESKTOP_CAPABILITY_PENDING",
                format!("Native desktop capability is not implemented: {action}"),
            )),
        }
    }
}

pub fn window_state(window: &Window, zoom: f64) -> Value {
    json!({"fullscreen":window.is_fullscreen().unwrap_or(false),"alwaysOnTop":window.is_always_on_top().unwrap_or(false),"maximized":window.is_maximized().unwrap_or(false),"zoomFactor":zoom,"zoomPercent":(zoom*100.0).round(),"windowId":window.label()})
}
fn webview_state(window: &WebviewWindow, zoom: f64) -> Value {
    let webview: &tauri::Webview = window.as_ref();
    window_state(&webview.window(), zoom)
}
pub fn open_window(
    app: &tauri::AppHandle,
    label: &str,
    base_url: &str,
    token: &str,
) -> tauri::Result<WebviewWindow> {
    let mut url = url::Url::parse(base_url).expect("Internally generated listener URL");
    url.set_fragment(Some(&format!("token={token}")));
    let origin = url.origin().ascii_serialization();
    let script = include_str!("bridge.js")
        .replace(
            "__ACCESS_TOKEN__",
            &serde_json::to_string(token).expect("Access token is valid JSON"),
        )
        .replace("__WINDOW_LABEL__", label)
        .replace(
            "__PLATFORM__",
            if cfg!(windows) {
                "win32"
            } else if cfg!(target_os = "macos") {
                "darwin"
            } else {
                "linux"
            },
        );
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("AgentSplit")
        .inner_size(1365.0, 860.0)
        .min_inner_size(520.0, 500.0)
        .initialization_script(&script)
        .on_navigation(move |url| url.origin().ascii_serialization() == origin)
        .build()
}
