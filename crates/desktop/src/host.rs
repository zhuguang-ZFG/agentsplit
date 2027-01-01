use crate::window_state::{Bounds, NormalBounds, Preferences, WindowState, clamp_zoom};
use agentsplit_server::{ApiError, ApiResult, AppState, desktop::DesktopApi};
use base64::Engine;
use image::ImageEncoder;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window};
use tauri_plugin_clipboard_manager::ClipboardExt;
#[cfg(not(windows))]
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Default, PartialEq)]
pub(crate) struct TrayState {
    pub project_name: String,
    pub recent_projects: Vec<String>,
    pub pane_count: u64,
    pub working_count: u64,
    pub blocked_count: u64,
}

pub struct Host {
    app: tauri::AppHandle,
    backend: AppState,
    base_url: String,
    token: String,
    pub(crate) windows: Arc<WindowState>,
    secondary: Mutex<Vec<String>>,
    zooms: Mutex<HashMap<String, f64>>,
    tray_state: Mutex<TrayState>,
    pub(crate) shortcuts: std::sync::atomic::AtomicBool,
    shortcut_lock: Mutex<()>,
    panel: crate::magpie_panel::Panel,
}
impl Host {
    pub fn new(
        app: tauri::AppHandle,
        backend: AppState,
        base_url: String,
        token: String,
    ) -> agentsplit_persistence::Result<Self> {
        let windows = Arc::new(WindowState::new(&backend.config.home)?);
        Ok(Self {
            windows,
            secondary: Mutex::default(),
            app,
            backend,
            base_url,
            token,
            zooms: Mutex::new(HashMap::new()),
            tray_state: Mutex::new(TrayState::default()),
            shortcuts: Default::default(),
            shortcut_lock: Mutex::new(()),
            panel: Default::default(),
        })
    }
    fn window(&self, payload: &Value) -> ApiResult<WebviewWindow> {
        self.app
            .get_webview_window(payload["windowLabel"].as_str().unwrap_or("main"))
            .filter(|window| is_app_window(window.label()))
            .ok_or_else(ApiError::not_found)
    }
    pub fn zoom_factor(&self, label: &str) -> f64 {
        if label == "main" {
            return self.windows.main().map_or(1.0, |prefs| prefs.zoom);
        }
        *self.zooms.lock().unwrap().get(label).unwrap_or(&1.0)
    }
    pub fn forget_window(&self, label: &str) {
        self.zooms.lock().unwrap().remove(label);
    }
    pub fn open_main_window(&self) -> tauri::Result<()> {
        let (prefs, shortcuts) = self.windows.load();
        open_window(self, "main", prefs, 0)?;
        if shortcuts && let Err(err) = self.shortcuts(true, false) {
            eprintln!("Cannot restore global shortcuts: {err}");
        }
        Ok(())
    }
    fn shortcuts(&self, enabled: bool, save: bool) -> ApiResult<()> {
        let _guard = self.shortcut_lock.lock().unwrap();
        let current = self.shortcuts.load(std::sync::atomic::Ordering::Acquire);
        if current == enabled {
            return Ok(());
        }
        let store = &self.windows.store;
        crate::shortcuts::register(&self.app, enabled)?;
        self.shortcuts
            .store(enabled, std::sync::atomic::Ordering::Release);
        if save
            && let Err(err) = store.update(|mut value| {
                value["globalShortcuts"] = json!(enabled);
                Ok(value)
            })
        {
            crate::shortcuts::register(&self.app, current)?;
            self.shortcuts
                .store(current, std::sync::atomic::Ordering::Release);
            return Err(error(err));
        }
        Ok(())
    }

    pub(crate) fn tray_state(&self) -> TrayState {
        self.tray_state.lock().unwrap().clone()
    }
    pub(crate) fn set_tray_state(&self, state: TrayState) {
        *self.tray_state.lock().unwrap() = state;
    }
}
pub(crate) fn is_app_window(label: &str) -> bool {
    label == "main" || label.starts_with("window-")
}
fn platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}
pub(crate) fn error(error: impl std::fmt::Display) -> ApiError {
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
                let clear = payload["clearPanes"].as_bool().unwrap_or(true);
                self.backend.shutdown_panes(clear);
                let app = self.app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    app.exit(0);
                });
                Ok(json!({"ok":true,"clearPanes":clear}))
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
            "openMagpiePanel" => self
                .panel
                .open(&self.window(&payload)?, string(&payload, "url")?),
            "openExternal" => {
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
            "getInfo" => Ok(json!({
                "name":"AgentSplit", "version":env!("CARGO_PKG_VERSION"), "runtime":"rust",
                "platform":platform(), "isDesktop":true,"isPackaged":!cfg!(debug_assertions),
                "configDir":self.backend.config.home
            })),
            "pickDirectory" => crate::dialogs::pick_directory(&self.window(&payload)?, &payload),
            "saveTextFile" => crate::dialogs::save_text(&self.window(&payload)?, &payload),
            "setUiTheme" => {
                let preference = payload["preference"].as_str().unwrap_or("system");
                let theme = match preference {
                    "dark" => Some(tauri::Theme::Dark),
                    "light" => Some(tauri::Theme::Light),
                    _ => None,
                };
                for window in self
                    .app
                    .webview_windows()
                    .values()
                    .filter(|w| is_app_window(w.label()))
                {
                    window.set_theme(theme).map_err(error)?;
                }
                Ok(json!({"ok":true,"preference":preference,"resolved":payload["resolved"]}))
            }
            "getWindowState" => {
                let window = self.window(&payload)?;
                Ok(webview_state(&window, self.zoom_factor(window.label())))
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
                let value = clamp_zoom(value);
                window.set_zoom(value).map_err(error)?;
                if window.label() == "main" {
                    self.windows
                        .change(window.label(), |main| main.zoom = value);
                } else {
                    self.zooms
                        .lock()
                        .unwrap()
                        .insert(window.label().to_owned(), value);
                }
                Ok(webview_state(&window, value))
            }
            "setWindowFullscreen" => {
                let window = self.window(&payload)?;
                let enabled = payload["enabled"]
                    .as_bool()
                    .ok_or_else(|| ApiError::invalid("Invalid fullscreen flag"))?;
                window.set_fullscreen(enabled).map_err(error)?;
                self.windows
                    .change(window.label(), |main| main.fullscreen = enabled);
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "setWindowAlwaysOnTop" => {
                let window = self.window(&payload)?;
                let enabled = payload["enabled"]
                    .as_bool()
                    .ok_or_else(|| ApiError::invalid("Invalid always-on-top flag"))?;
                window.set_always_on_top(enabled).map_err(error)?;
                self.windows
                    .change(window.label(), |main| main.always_on_top = enabled);
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "resetWindowPosition" | "moveWindowToNextDisplay" => {
                let window = self.window(&payload)?;
                let target = if action == "resetWindowPosition" {
                    Placement::Reset
                } else {
                    Placement::Next
                };
                let normal = position_window(&window, target)?;
                self.windows.change(window.label(), |main| {
                    main.bounds = Some(normal);
                    main.fullscreen = false;
                });
                Ok(webview_state(&window, self.zoom_factor(window.label())))
            }
            "openNewWindow" => open_new_window(&self.app).map_err(error),
            "notify" => {
                let title = payload["title"].as_str().unwrap_or("AgentSplit");
                let body = payload["body"].as_str().unwrap_or("");
                #[cfg(windows)]
                {
                    let app = self.app.clone();
                    let label = self.window(&payload)?.label().to_owned();
                    let pane = payload["paneId"].as_str().unwrap_or_default().to_owned();
                    let mut toast =
                        tauri_winrt_notification::Toast::new(&self.app.config().identifier)
                            .title(title)
                            .text1(body);
                    if payload["silent"] == true {
                        toast = toast.sound(None);
                    }
                    toast.on_activated(move |_| {
                        if let Some(window)=app.get_webview_window(&label).or_else(||app.get_webview_window("main")) {
                            let _=window.show();let _=window.unminimize();let _=window.set_focus();
                            if window.label()==label && !pane.is_empty() && let Some(native)=app.try_state::<crate::NativeState>() {
                                native.backend.panes.publish_event(json!({"type":"desktop-notification-click","windowLabel":label,"payload":{"paneId":pane}}));
                            }
                        }
                        Ok(())
                    }).show().map_err(error)?;
                }
                #[cfg(not(windows))]
                self.app
                    .notification()
                    .builder()
                    .title(title)
                    .body(body)
                    .show()
                    .map_err(error)?;
                Ok(json!(true))
            }
            "updateTray" => {
                let state = TrayState {
                    project_name: payload["projectName"]
                        .as_str()
                        .unwrap_or_default()
                        .trim()
                        .to_owned(),
                    recent_projects: payload["recentProjects"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .filter(|p| !p.is_empty() && !p.chars().any(char::is_control))
                        .take(10)
                        .map(str::to_owned)
                        .collect(),
                    pane_count: payload["paneCount"].as_u64().unwrap_or_default(),
                    working_count: payload["workingCount"].as_u64().unwrap_or_default(),
                    blocked_count: payload["blockedCount"].as_u64().unwrap_or_default(),
                };
                if state != self.tray_state() {
                    crate::tray::rebuild(&self.app, &state).map_err(error)?;
                    self.set_tray_state(state);
                }
                Ok(json!({"ok":true}))
            }
            "setGlobalShortcuts" => {
                let window = self.window(&payload)?;
                let enabled = payload["enabled"]
                    .as_bool()
                    .ok_or_else(|| ApiError::invalid("Invalid shortcuts flag"))?;
                let result = self.shortcuts(enabled, true);
                let snapshot = webview_state(&window, self.zoom_factor(window.label()));
                if let Err(err) = result {
                    return Ok(json!({"ok":false,"error":err.body.error,"state":snapshot}));
                }
                for target in self
                    .app
                    .webview_windows()
                    .values()
                    .filter(|w| is_app_window(w.label()))
                {
                    self.backend.panes.publish_event(json!({"type":"desktop-window-state","windowLabel":target.label(),"payload":webview_state(target,self.zoom_factor(target.label()))}));
                }
                Ok(json!({"ok":true,"state":snapshot}))
            }
            "getUpdateStatus" => Ok(
                json!({"supported":false,"state":"unconfigured","message":"Native updater signing and release feed are not configured"}),
            ),
            "checkForUpdates" | "downloadUpdate" | "installUpdate" => Err(ApiError::new(
                409,
                "UPDATE_NOT_CONFIGURED",
                "Native updater signing and release feed are not configured",
            )),
            _ => Err(ApiError::not_found()),
        }
    }
}

fn bounds_json(bounds: Bounds) -> Value {
    json!({
        "x": bounds.position.x, "y": bounds.position.y,
        "width": bounds.size.width, "height": bounds.size.height,
    })
}

fn monitor_index(monitors: &[tauri::Monitor], target: Option<&tauri::Monitor>) -> Option<usize> {
    let target = target?;
    monitors.iter().position(|monitor| {
        monitor.position() == target.position() && monitor.name() == target.name()
    })
}

// Work areas and outer positions use physical desktop coordinates. Only the
// requested window size and its frame need scaling between monitors.
fn centered_window(
    area: Bounds,
    desired: tauri::LogicalSize<f64>,
    frame: tauri::LogicalSize<f64>,
    scale: f64,
) -> Bounds {
    let frame = frame.to_physical::<u32>(scale);
    let desired = desired.to_physical::<u32>(scale);
    let width = desired.width.min(area.size.width);
    let height = desired.height.min(area.size.height);
    Bounds {
        position: tauri::PhysicalPosition::new(
            area.position.x + (area.size.width - width).div_ceil(2) as i32,
            area.position.y + (area.size.height - height).div_ceil(2) as i32,
        ),
        // Tauri sets the client size, not the size including window decorations.
        size: tauri::PhysicalSize::new(
            width.saturating_sub(frame.width).max(1),
            height.saturating_sub(frame.height).max(1),
        ),
    }
}

enum Placement {
    Reset,
    Next,
    Restore(NormalBounds, u32),
}
fn position_window(window: &WebviewWindow, target: Placement) -> ApiResult<NormalBounds> {
    let monitors = window.available_monitors().map_err(error)?;
    let restored = if let Placement::Restore(saved, offset) = target {
        monitors
            .iter()
            .enumerate()
            .filter_map(|(index, m)| {
                saved
                    .placement(*m.work_area(), m.scale_factor(), offset)
                    .map(|(score, area)| (score, index, area))
            })
            .max_by_key(|(score, _, _)| *score)
    } else {
        None
    };
    let index = if let Some((_, index, _)) = restored {
        index
    } else if matches!(target, Placement::Next) {
        let current = window.current_monitor().map_err(error)?;
        monitor_index(&monitors, current.as_ref())
            .map(|i| (i + 1) % monitors.len())
            .unwrap_or(0)
    } else {
        let primary = window.primary_monitor().map_err(error)?;
        monitor_index(&monitors, primary.as_ref()).unwrap_or(0)
    };
    let monitor = monitors
        .get(index)
        .ok_or_else(|| error("No display available"))?;
    if window.is_fullscreen().map_err(error)? {
        window.set_fullscreen(false).map_err(error)?;
    }
    if window.is_maximized().map_err(error)? {
        window.unmaximize().map_err(error)?;
    }
    let outer = window.outer_size().map_err(error)?;
    let inner = window.inner_size().map_err(error)?;
    let scale = window.scale_factor().map_err(error)?;
    let frame = tauri::PhysicalSize::new(
        outer.width.saturating_sub(inner.width),
        outer.height.saturating_sub(inner.height),
    );
    let target_scale = monitor.scale_factor();
    let area = restored.map_or(*monitor.work_area(), |(_, _, area)| area);
    let desired = if restored.is_some() {
        area.size.to_logical(target_scale)
    } else if matches!(target, Placement::Next) {
        outer.to_logical(scale)
    } else {
        tauri::LogicalSize::new(1440.0, 920.0)
    };
    let placement = centered_window(area, desired, frame.to_logical(scale), target_scale);
    window.set_position(placement.position).map_err(error)?;
    window.set_size(placement.size).map_err(error)?;
    let frame = frame
        .to_logical::<f64>(scale)
        .to_physical::<u32>(target_scale);
    Ok(NormalBounds::capture(
        Bounds {
            position: placement.position,
            size: tauri::PhysicalSize::new(
                placement.size.width + frame.width,
                placement.size.height + frame.height,
            ),
        },
        target_scale,
    ))
}

pub fn window_state(window: &Window, zoom: f64, changed: bool) -> Value {
    let monitors = window.available_monitors().unwrap_or_default();
    let current = monitor_index(&monitors, window.current_monitor().ok().flatten().as_ref());
    let primary = monitor_index(&monitors, window.primary_monitor().ok().flatten().as_ref());
    let displays: Vec<_> = monitors.iter().enumerate().map(|(id, monitor)| {
        json!({
            "id": id,
            "label": monitor.name(),
            "primary": primary == Some(id),
            "scaleFactor": monitor.scale_factor(),
            "bounds": bounds_json(Bounds { position: *monitor.position(), size: *monitor.size() }),
            "workArea": bounds_json(*monitor.work_area()),
        })
    }).collect();
    let bounds = window
        .outer_position()
        .ok()
        .zip(window.outer_size().ok())
        .map(|(position, size)| Bounds { position, size });
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    let native = window.try_state::<crate::NativeState>();
    if changed
        && window.label() == "main"
        && let Some(n) = &native
        && !window.is_minimized().unwrap_or(true)
    {
        let normal = if !fullscreen && !maximized {
            bounds
                .zip(window.scale_factor().ok())
                .map(|(b, scale)| NormalBounds::capture(b, scale))
        } else {
            None
        };
        n.desktop.windows.change(window.label(), |main| {
            main.fullscreen = fullscreen;
            if normal.is_some() {
                main.bounds = normal;
            }
        });
    }
    let shortcuts = native.is_some_and(|n| {
        n.desktop
            .shortcuts
            .load(std::sync::atomic::Ordering::Acquire)
    });
    json!({
        "globalShortcuts": shortcuts,
        "fullscreen": fullscreen,
        "alwaysOnTop": window.is_always_on_top().unwrap_or(false),
        "maximized": maximized,
        "zoomFactor": zoom, "zoomPercent": (zoom * 100.0).round(),
        "windowId": window.label(),
        "bounds": bounds.map(bounds_json), "displays": displays, "currentDisplayId": current,
    })
}
fn webview_state(window: &WebviewWindow, zoom: f64) -> Value {
    let webview: &tauri::Webview = window.as_ref();
    window_state(&webview.window(), zoom, false)
}
pub fn open_new_window(app: &tauri::AppHandle) -> tauri::Result<Value> {
    const MAX_WINDOWS: usize = 4;
    let native = app.state::<crate::NativeState>();
    let host = &native.desktop;
    // Tray and RPC requests can arrive together. Never hold this lock in a UI callback.
    let mut secondary = host.secondary.lock().unwrap();
    secondary.retain(|id| app.get_webview_window(id).is_some());
    if secondary.len() >= MAX_WINDOWS - 1
        && let Some(window) = secondary.last().and_then(|id| app.get_webview_window(id))
    {
        window.show()?;
        window.unminimize()?;
        window.set_focus()?;
        return Ok(json!({"ok":true,"id":window.label(),"windowId":window.label(),"reused":true}));
    }
    let mut prefs = host
        .windows
        .main()
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("Primary window not ready")))?;
    prefs.fullscreen = false;
    let label = format!("window-{}", uuid::Uuid::new_v4().simple());
    open_window(host, &label, prefs, 36 * (secondary.len() as u32 + 1))?;
    secondary.push(label.clone());
    Ok(json!({"ok":true,"id":label,"windowId":label}))
}
fn open_window(host: &Host, label: &str, prefs: Preferences, offset: u32) -> tauri::Result<()> {
    let token = &host.token;
    let mut url = url::Url::parse(&host.base_url).expect("Internally generated listener URL");
    url.set_fragment(Some(&format!("token={token}")));
    let origin = url.origin().ascii_serialization();
    let script = include_str!("bridge.js")
        .replace(
            "__ACCESS_TOKEN__",
            &serde_json::to_string(token).expect("Access token is valid JSON"),
        )
        .replace("__WINDOW_LABEL__", label)
        .replace("__PLATFORM__", platform());
    let window = WebviewWindowBuilder::new(&host.app, label, WebviewUrl::External(url))
        .title("AgentSplit")
        .visible(false)
        .inner_size(1365.0, 860.0)
        .min_inner_size(520.0, 500.0)
        .initialization_script(&script)
        .on_navigation(move |url| url.origin().ascii_serialization() == origin)
        .build()?;
    let result = (|| {
        let target = prefs.bounds.map_or(Placement::Reset, |bounds| {
            Placement::Restore(bounds, offset)
        });
        let normal = position_window(&window, target)
            .map_err(|err| tauri::Error::Io(std::io::Error::other(err.body.error)))?;
        if prefs.zoom != 1.0 {
            window.set_zoom(prefs.zoom)?;
        }
        if prefs.always_on_top {
            window.set_always_on_top(true)?;
        }
        if prefs.fullscreen {
            window.set_fullscreen(true)?;
        }
        if label == "main" {
            host.windows.start(prefs);
            host.windows
                .change(label, |main| main.bounds = Some(normal));
        } else {
            host.zooms
                .lock()
                .unwrap()
                .insert(label.to_owned(), prefs.zoom);
        }
        window.show()
    })();
    if result.is_err() {
        let _ = window.destroy();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::{LogicalSize, PhysicalPosition, PhysicalSize};

    #[test]
    fn centers_on_a_negative_origin_display_with_destination_scaling() {
        let placement = centered_window(
            Bounds {
                position: PhysicalPosition::new(-1920, -120),
                size: PhysicalSize::new(1920, 1040),
            },
            LogicalSize::new(1000.0, 640.0),
            LogicalSize::new(16.0, 40.0),
            1.5,
        );
        assert_eq!(placement.position, PhysicalPosition::new(-1710, -80));
        assert_eq!(placement.size, PhysicalSize::new(1476, 900));
    }

    #[test]
    fn reset_fits_frame_inside_work_area_excluding_taskbar() {
        let area = Bounds {
            position: PhysicalPosition::new(48, 32),
            size: PhysicalSize::new(1232, 768),
        };
        let placement = centered_window(
            area,
            LogicalSize::new(1440.0, 920.0),
            LogicalSize::new(16.0, 40.0),
            1.0,
        );
        assert_eq!(placement.position, area.position);
        assert_eq!(placement.size, PhysicalSize::new(1216, 728));
    }
}
