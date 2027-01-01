use agentsplit_server::{ApiError, ApiResult};
use serde_json::{Value, json};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

pub(crate) fn pick_directory(window: &WebviewWindow, options: &Value) -> ApiResult<Value> {
    let mut picker = window
        .dialog()
        .file()
        .set_parent(window)
        .set_title(options["title"].as_str().unwrap_or("选择工程文件夹"))
        .set_can_create_directories(true);
    if let Some(dir) = options["defaultPath"]
        .as_str()
        .filter(|dir| !dir.is_empty())
    {
        picker = picker.set_directory(dir);
    }
    match picker.blocking_pick_folder() {
        Some(path) => Ok(json!(path.into_path().map_err(crate::host::error)?)),
        None => Ok(Value::Null),
    }
}

fn export_name(raw: &str) -> String {
    let mut name = String::new();
    let mut invalid = false;
    for c in raw.chars() {
        if c <= '\x1f' || r#"<>:"/\|?*"#.contains(c) {
            if !invalid {
                name.push('-');
            }
            invalid = true;
        } else {
            name.push(c);
            invalid = false;
        }
    }
    let name = name.trim_matches(|c: char| c == '.' || c == '-' || c.is_whitespace());
    if name.is_empty() {
        "agentsplit-export.log".to_string()
    } else {
        name.chars().take(120).collect()
    }
}

pub(crate) fn save_text(window: &WebviewWindow, options: &Value) -> ApiResult<Value> {
    let content = options["content"]
        .as_str()
        .ok_or_else(|| ApiError::invalid("content must be a string"))?;
    if content.len() > 10 * 1024 * 1024 {
        return Ok(json!({"ok":false, "error":"导出内容超过 10 MB"}));
    }
    let title: String = options["title"]
        .as_str()
        .unwrap_or("导出文本文件")
        .chars()
        .take(120)
        .collect();
    let name = export_name(options["defaultName"].as_str().unwrap_or_default());
    let mut dialog = window
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .set_file_name(name)
        .add_filter("日志 / 文本", &["log", "txt"])
        .add_filter("所有文件", &["*"]);
    if let Ok(dir) = window.path().document_dir() {
        dialog = dialog.set_directory(dir);
    }
    let Some(selected) = dialog.blocking_save_file() else {
        return Ok(json!({"ok":false,"canceled":true}));
    };
    let path = selected.into_path().map_err(crate::host::error)?;
    match std::fs::write(&path, content) {
        Ok(()) => Ok(json!({"ok":true, "path":path, "bytes":content.len()})),
        Err(error) => Ok(json!({"ok":false, "error":error.to_string()})),
    }
}
