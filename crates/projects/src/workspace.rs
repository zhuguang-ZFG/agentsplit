use crate::{Result, display_path, millis, resolve_directory};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::SystemTime,
};

fn hidden_directory(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules"
                | "AppData"
                | "Application Data"
                | "Library"
                | "Local Settings"
                | "Cookies"
                | "NetHood"
                | "PrintHood"
                | "Recent"
                | "SendTo"
                | "Templates"
                | "$RECYCLE.BIN"
                | "System Volume Information"
                | "Windows"
                | "Program Files"
                | "Program Files (x86)"
                | "ProgramData"
                | "Recovery"
                | "PerfLogs"
        )
}
fn name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| display_path(path))
}
pub fn list_directories(raw: &str, default: &Path) -> Result<Value> {
    let directory = resolve_directory(raw, default)?;
    let mut directories = Vec::new();
    for entry in std::fs::read_dir(&directory)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if hidden_directory(&name) || !path.is_dir() {
            continue;
        }
        directories.push(
            json!({"name":name,"path":display_path(&path),"isGit":path.join(".git").exists()}),
        );
    }
    directories.sort_by_key(|item| {
        (
            item["isGit"] != true,
            item["name"].as_str().unwrap_or("").to_lowercase(),
        )
    });
    let mut shortcuts = Vec::new();
    if cfg!(windows) {
        for drive in b'A'..=b'Z' {
            let path = PathBuf::from(format!("{}:\\", drive as char));
            if path.is_dir() {
                shortcuts
                    .push(json!({"name":format!("{}:",drive as char),"path":display_path(&path)}));
            }
        }
    } else {
        shortcuts.push(json!({"name":"根目录","path":"/"}));
    }
    for (label, path) in [
        ("主目录", dirs::home_dir()),
        ("默认目录", Some(default.to_path_buf())),
    ] {
        if let Some(path) = path {
            let path = display_path(&path);
            if !shortcuts.iter().any(|item| item["path"] == path) {
                shortcuts.push(json!({"name":label,"path":path}));
            }
        }
    }
    Ok(
        json!({"path":display_path(&directory),"name":name(&directory),"parent":directory.parent().map(display_path),
        "shortcuts":shortcuts,"directories":directories}),
    )
}
pub fn discover_projects(default: &Path) -> Result<Value> {
    let mut roots = Vec::new();
    let nearest = default
        .ancestors()
        .take(16)
        .find(|path| path.join(".git").exists());
    if let Some(path) = nearest {
        roots.push(path.to_path_buf());
    }
    if let Some(path) = dirs::home_dir() {
        roots.push(path);
    }
    if let Some(value) = std::env::var_os("AGENTSPLIT_PROJECT_ROOTS") {
        roots.extend(std::env::split_paths(&value));
    }
    if nearest.is_none() {
        roots.push(default.into());
    }
    let mut seen = HashSet::new();
    let mut scanned_roots = Vec::new();
    let mut projects = Vec::new();
    let mut visited = 0;
    for root in roots {
        let Ok(root) = root.canonicalize() else {
            continue;
        };
        if !seen.insert(root.clone()) {
            continue;
        }
        scanned_roots.push(display_path(&root));
        let mut pending = vec![(root, 0)];
        while let Some((directory, depth)) = pending.pop() {
            if projects.len() >= 48 || visited >= 700 {
                break;
            }
            visited += 1;
            if directory.join(".git").exists() {
                let path = display_path(&directory);
                if !projects.iter().any(|item: &Value| item["path"] == path) {
                    let modified = std::fs::metadata(directory.join(".git"))
                        .and_then(|meta| meta.modified())
                        .map(millis)
                        .unwrap_or(0);
                    projects.push(json!({"name":name(&directory),"path":path,"isGit":true,"mtimeMs":modified}));
                }
                continue;
            }
            if depth >= 2 {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&directory) else {
                continue;
            };
            let mut children = Vec::new();
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_dir())
                    || hidden_directory(&entry.file_name().to_string_lossy())
                {
                    continue;
                }
                children.push(entry.path());
            }
            children.sort();
            pending.extend(children.into_iter().rev().map(|path| (path, depth + 1)));
        }
    }
    projects.sort_by(|a, b| {
        b["mtimeMs"]
            .as_u64()
            .cmp(&a["mtimeMs"].as_u64())
            .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });
    if projects.is_empty() {
        projects.push(
            json!({"name":name(default),"path":display_path(default),"isGit":false,"mtimeMs":0}),
        );
    }
    Ok(json!({"projects":projects,"scannedAt":millis(SystemTime::now()),"roots":scanned_roots}))
}
