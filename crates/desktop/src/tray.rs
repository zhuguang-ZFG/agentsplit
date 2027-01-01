use crate::NativeState;
use serde_json::json;
use std::path::Path;
use tauri::{
    AppHandle, Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
};

const ACTION_NEW_WINDOW: &str = "new-window";
const ACTION_NEW_PANE: &str = "new-pane";
const ACTION_COMMAND_PALETTE: &str = "command-palette";
const ACTION_PICK_PROJECT: &str = "pick-project";
const ACTION_SETTINGS: &str = "settings";
const ACTION_SETTINGS_UPDATE: &str = "settings-update";
const ACTION_MAGPIE_MANAGE: &str = "magpie-manage";
const ACTION_QUIT: &str = "quit";
const ACTION_SHOW: &str = "show";
const SWITCH_PROJECT_PREFIX: &str = "switch-project:";

pub(crate) fn rebuild(app: &AppHandle, state: &crate::host::TrayState) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id("agentsplit") else {
        return Ok(());
    };

    let mut status_parts: Vec<String> = Vec::new();
    if state.pane_count > 0 {
        status_parts.push(format!("{} 个窗格", state.pane_count));
    }
    if state.working_count > 0 {
        status_parts.push(format!("{} 个工作", state.working_count));
    }
    if state.blocked_count > 0 {
        status_parts.push(format!("{} 个等待输入", state.blocked_count));
    }

    let header = if state.project_name.trim().is_empty() {
        "AgentSplit".to_string()
    } else {
        format!("当前工程：{}", state.project_name)
    };
    let status = if status_parts.is_empty() {
        "无运行窗格".to_string()
    } else {
        status_parts.join(" · ")
    };

    let header_item = MenuItem::with_id(app, "header", header, false, None::<&str>)?;
    let status_item = MenuItem::with_id(app, "status", status, false, None::<&str>)?;
    let show = MenuItem::with_id(app, ACTION_SHOW, "显示主窗口", true, None::<&str>)?;
    let new_window = MenuItem::with_id(app, ACTION_NEW_WINDOW, "新建窗口", true, None::<&str>)?;
    let new_pane = MenuItem::with_id(
        app,
        ACTION_NEW_PANE,
        "新建智能体 / 窗格…",
        true,
        None::<&str>,
    )?;
    let command_palette =
        MenuItem::with_id(app, ACTION_COMMAND_PALETTE, "命令面板…", true, None::<&str>)?;
    let pick_project =
        MenuItem::with_id(app, ACTION_PICK_PROJECT, "选择工程…", true, None::<&str>)?;

    let recent = if state.recent_projects.is_empty() {
        let empty = MenuItem::with_id(app, "recent-empty", "暂无最近工程", false, None::<&str>)?;
        Submenu::with_items(app, "快速切换工程", false, &[&empty])?
    } else {
        let mut items: Vec<MenuItem<tauri::Wry>> = Vec::new();
        for (index, project_path) in state.recent_projects.iter().take(10).enumerate() {
            let name = Path::new(project_path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| project_path.clone());
            let label = format!("{name} — {project_path}");
            let id = format!("{SWITCH_PROJECT_PREFIX}{index}");
            items.push(MenuItem::with_id(app, id, label, true, None::<&str>)?);
        }
        let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items
            .iter()
            .map(|i| i as &dyn tauri::menu::IsMenuItem<tauri::Wry>)
            .collect();
        Submenu::with_items(app, "快速切换工程", true, &refs)?
    };

    let settings = MenuItem::with_id(app, ACTION_SETTINGS, "设置…", true, None::<&str>)?;
    let settings_update =
        MenuItem::with_id(app, ACTION_SETTINGS_UPDATE, "检查更新…", true, None::<&str>)?;
    let magpie = MenuItem::with_id(
        app,
        ACTION_MAGPIE_MANAGE,
        "Magpie 管理…",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        ACTION_QUIT,
        "彻底退出（关闭所有终端与守护）",
        true,
        None::<&str>,
    )?;

    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;

    let menu = Menu::with_items(
        app,
        &[
            &header_item,
            &status_item,
            &sep1,
            &show,
            &new_window,
            &new_pane,
            &command_palette,
            &pick_project,
            &recent,
            &sep2,
            &settings,
            &settings_update,
            &magpie,
            &sep3,
            &quit,
        ],
    )?;
    tray.set_menu(Some(menu))?;

    let mut tooltip_parts = vec!["AgentSplit".to_string()];
    if !state.project_name.trim().is_empty() {
        tooltip_parts.push(state.project_name.clone());
    }
    if state.blocked_count > 0 {
        tooltip_parts.push(format!("{} 个等待输入", state.blocked_count));
    }
    tray.set_tooltip(Some(&tooltip_parts.join(" · ")))?;
    Ok(())
}

pub(crate) fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        ACTION_SHOW => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        ACTION_NEW_WINDOW => {
            // Creating WebView2 from a synchronous tray callback can deadlock.
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = crate::host::open_new_window(&app) {
                    eprintln!("Cannot open another window: {err}");
                }
            });
        }
        ACTION_QUIT => {
            if let Some(native) = app.try_state::<NativeState>() {
                native.backend.shutdown_panes(true);
            }
            app.exit(0);
        }
        "header" | "status" | "recent-empty" => {}
        action => {
            let (action_name, data) =
                if let Some(index) = action.strip_prefix(SWITCH_PROJECT_PREFIX) {
                    let path = index.parse::<usize>().ok().and_then(|i| {
                        app.try_state::<NativeState>()
                            .and_then(|n| n.desktop.tray_state().recent_projects.get(i).cloned())
                    });
                    match path {
                        Some(path) => ("switch-project".to_string(), json!({"path": path})),
                        None => return,
                    }
                } else {
                    (action.to_string(), json!({}))
                };
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Some(native) = app.try_state::<NativeState>() {
                native.backend.panes.publish_event(json!({
                    "type": "desktop-tray-action",
                    "windowLabel": "main",
                    "payload": { "action": action_name, "data": data }
                }));
            }
        }
    }
}
