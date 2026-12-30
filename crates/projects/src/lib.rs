//! Native project filesystem, discovery, search and task configuration services.
pub mod code_index;
pub mod files;
pub mod scripts;
pub mod search;
pub mod test_impact;
mod workspace;
pub use workspace::{discover_projects, list_directories};

use cap_std::{ambient_authority, fs::Dir};
use serde_json::Value;
use std::{
    fmt,
    path::{Component, Path, PathBuf},
    time::SystemTime,
};

#[derive(Debug)]
pub struct ProjectError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}
pub type Result<T> = std::result::Result<T, ProjectError>;
impl ProjectError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: None,
        }
    }
}
impl fmt::Display for ProjectError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.message.fmt(output)
    }
}
impl std::error::Error for ProjectError {}
impl From<std::io::Error> for ProjectError {
    fn from(error: std::io::Error) -> Self {
        Self::new(500, "PROJECT_IO", error.to_string())
    }
}
pub fn display_path(path: &Path) -> String {
    path.to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_string()
}
pub fn resolve_directory(raw: &str, base: &Path) -> Result<PathBuf> {
    let raw = raw.trim();
    if raw.contains('\0') {
        return Err(ProjectError::new(400, "INVALID_DIR", "目录参数不合法"));
    }
    let home = dirs::home_dir().unwrap_or_else(|| base.into());
    let expanded = if raw == "~" {
        home
    } else if raw.starts_with("~/") || raw.starts_with("~\\") {
        home.join(&raw[2..])
    } else if raw.is_empty() {
        base.into()
    } else {
        base.join(raw)
    };
    let path = expanded
        .canonicalize()
        .map_err(|_| ProjectError::new(400, "INVALID_DIR", "目录不存在"))?;
    if !path.is_dir() {
        return Err(ProjectError::new(400, "INVALID_DIR", "目标不是目录"));
    }
    Ok(path)
}
pub(crate) fn relative_path(root: &Path, raw: &str, directory: bool) -> Result<PathBuf> {
    let invalid = || {
        ProjectError::new(
            400,
            if directory {
                "INVALID_PATH"
            } else {
                "INVALID_FILE"
            },
            "只接受工程内相对路径",
        )
    };
    if raw.contains('\0')
        || raw.starts_with(['/', '\\'])
        || (raw.as_bytes().get(1) == Some(&b':') && raw.as_bytes()[0].is_ascii_alphabetic())
    {
        return Err(invalid());
    }
    let normalized = if cfg!(windows) || !root.join(raw).exists() {
        raw.replace('\\', "/")
    } else {
        raw.into()
    };
    if normalized.is_empty() && !directory {
        return Err(invalid());
    }
    let path = PathBuf::from(normalized);
    if path.components().any(|part| {
        matches!(
            part,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err(invalid());
    }
    Ok(path)
}
pub(crate) struct ProjectRoot {
    pub path: PathBuf,
    pub dir: Dir,
}
impl ProjectRoot {
    pub fn open(path: &Path) -> Result<Self> {
        let path = resolve_directory("", path)?;
        let dir = Dir::open_ambient_dir(&path, ambient_authority())?;
        Ok(Self { path, dir })
    }
    pub fn regular_file(&self, relative: &Path) -> Result<cap_std::fs::Metadata> {
        let meta = self.dir.symlink_metadata(relative).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                ProjectError::new(404, "FILE_NOT_FOUND", "文件不存在")
            } else {
                ProjectError::new(400, "INVALID_FILE", error.to_string())
            }
        })?;
        if !meta.is_file() || meta.is_symlink() {
            return Err(ProjectError::new(400, "INVALID_FILE", "目标必须是普通文件"));
        }
        Ok(meta)
    }
}
pub(crate) fn posix(path: &Path) -> String {
    if cfg!(windows) {
        path.to_string_lossy().replace('\\', "/")
    } else {
        path.to_string_lossy().into_owned()
    }
}
pub(crate) fn millis(time: SystemTime) -> u64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(crate) fn ignored(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | ".git"
            | "release"
            | "dist"
            | ".next"
            | ".cache"
            | "__pycache__"
            | "coverage"
            | "target"
            | ".venv"
            | "venv"
    ) || name.starts_with(".tmp")
}
