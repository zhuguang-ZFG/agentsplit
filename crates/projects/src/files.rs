use crate::{
    ProjectError, ProjectRoot, Result, display_path, ignored, millis, posix, relative_path,
};
use cap_std::fs::OpenOptions;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::Path,
    sync::{Arc, Mutex, OnceLock, Weak},
};

const MAX_BYTES: usize = 2 * 1024 * 1024;
fn write_lock(path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS.get_or_init(Mutex::default).lock().unwrap();
    locks.retain(|_, value| value.strong_count() > 0);
    let key = if cfg!(windows) {
        path.to_string_lossy().to_lowercase()
    } else {
        path.to_string_lossy().into_owned()
    };
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}
pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || bytes.contains(&0xff)
}

pub fn tree(root: &Path, directory: &str, limit: usize) -> Result<Value> {
    let project = ProjectRoot::open(root)?;
    let relative = relative_path(&project.path, directory, true)?;
    let target = if relative.as_os_str().is_empty() {
        Path::new(".")
    } else {
        &relative
    };
    let metadata = project
        .dir
        .symlink_metadata(target)
        .map_err(|_| ProjectError::new(404, "DIR_NOT_FOUND", "目录不存在"))?;
    if metadata.is_symlink() || !metadata.is_dir() {
        return Err(ProjectError::new(
            400,
            "INVALID_PATH",
            "目标必须是工程内目录",
        ));
    }
    let mut entries = Vec::new();
    for entry in project.dir.read_dir(target)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if kind.is_symlink() || name == ".git" || (kind.is_dir() && ignored(&name)) {
            continue;
        }
        let path = posix(&relative.join(&name));
        if kind.is_dir() {
            entries.push(json!({"name":name,"path":path,"type":"dir"}));
        } else if kind.is_file() {
            entries.push(
                json!({"name":name,"path":path,"type":"file","size":entry.metadata()?.len()}),
            );
        }
    }
    entries.sort_by_key(|entry| {
        (
            entry["type"] != "dir",
            entry["name"].as_str().unwrap_or("").to_lowercase(),
        )
    });
    let limit = limit.clamp(1, 200);
    let truncated = entries.len() > limit;
    entries.truncate(limit);
    Ok(
        json!({"projectPath":display_path(&project.path),"dir":posix(&relative),"entries":entries,"truncated":truncated}),
    )
}

pub fn read(root: &Path, file: &str, max_bytes: usize) -> Result<Value> {
    let project = ProjectRoot::open(root)?;
    let relative = relative_path(&project.path, file, false)?;
    project.regular_file(&relative)?;
    let mut handle = project.dir.open(&relative)?;
    let metadata = handle.metadata()?;
    if !metadata.is_file() {
        return Err(ProjectError::new(400, "INVALID_FILE", "目标不是文件"));
    }
    let limit = max_bytes.clamp(1, MAX_BYTES);
    let mut bytes = Vec::new();
    Read::by_ref(&mut handle)
        .take(limit as u64)
        .read_to_end(&mut bytes)?;
    let binary = binary(&bytes);
    let truncated = metadata.len() > bytes.len() as u64;
    let utf8 = match std::str::from_utf8(&bytes) {
        Ok(_) => true,
        Err(error) => truncated && error.error_len().is_none(),
    };
    let editable = !binary && !truncated && utf8;
    let encoding = if binary {
        Value::Null
    } else if !utf8 {
        json!("unknown")
    } else if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        json!("utf-8-bom")
    } else {
        json!("utf-8")
    };
    let content = if binary {
        String::new()
    } else {
        String::from_utf8_lossy(&bytes).to_string()
    };
    Ok(
        json!({"projectPath":display_path(&project.path),"file":posix(&relative),"size":metadata.len(),
        "bytesRead":bytes.len(),"truncated":truncated,"binary":binary,"encoding":encoding,"editable":editable,
        "hash":if editable {json!(hash(&bytes))} else {Value::Null},"mtimeMs":metadata.modified().map(|time|millis(time.into_std())).unwrap_or(0),"content":content}),
    )
}

pub fn write(
    root: &Path,
    file: &str,
    content: &str,
    expected_hash: &str,
    force: bool,
) -> Result<Value> {
    let project = ProjectRoot::open(root)?;
    let relative = relative_path(&project.path, file, false)?;
    let lock = write_lock(&project.path.join(&relative));
    let _guard = lock.lock().unwrap();
    project.regular_file(&relative)?;
    if content.len() > MAX_BYTES {
        return Err(ProjectError::new(413, "FILE_TOO_LARGE", "保存内容过大"));
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    let mut current = project.dir.open_with(&relative, &options)?.into_std();
    current.lock()?;
    let metadata = current.metadata()?;
    if !metadata.is_file() {
        return Err(ProjectError::new(400, "INVALID_FILE", "目标不是文件"));
    }
    if metadata.len() > MAX_BYTES as u64 {
        return Err(ProjectError::new(
            413,
            "FILE_TOO_LARGE",
            "文件过大，无法在应用内编辑",
        ));
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut current)
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BYTES {
        return Err(ProjectError::new(413, "FILE_TOO_LARGE", "文件过大"));
    }
    if binary(&bytes) {
        return Err(ProjectError::new(
            400,
            "BINARY_FILE",
            "二进制文件不支持编辑",
        ));
    }
    if std::str::from_utf8(&bytes).is_err() {
        return Err(ProjectError::new(
            400,
            "UNSUPPORTED_ENCODING",
            "文件不是 UTF-8 编码",
        ));
    }
    let current_hash = hash(&bytes);
    if !force && !expected_hash.is_empty() && expected_hash != current_hash {
        let mut error = ProjectError::new(
            409,
            "FILE_CHANGED",
            "文件已被外部修改，请重新加载或强制保存",
        );
        error.details = Some(
            json!({"currentHash":current_hash,"mtimeMs":metadata.modified().map(millis).unwrap_or(0)}),
        );
        return Err(error);
    }
    let mut next = content.as_bytes().to_vec();
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) && !next.starts_with(&[0xef, 0xbb, 0xbf]) {
        next.splice(0..0, [0xef, 0xbb, 0xbf]);
    }
    if next.len() > MAX_BYTES {
        return Err(ProjectError::new(413, "FILE_TOO_LARGE", "保存内容过大"));
    }
    let temporary =
        relative.with_file_name(format!(".agentsplit-{}.tmp", uuid::Uuid::new_v4().simple()));
    let operation = || -> Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        let mut output = project.dir.open_with(&temporary, &options)?;
        output.set_permissions(cap_std::fs::Permissions::from_std(metadata.permissions()))?;
        output.write_all(&next)?;
        output.sync_all()?;
        drop(output);
        project.dir.rename(&temporary, &project.dir, &relative)?;
        Ok(())
    };
    let result = operation();
    if result.is_err() {
        let _ = project.dir.remove_file(&temporary);
    }
    result?;
    let metadata = project.dir.metadata(&relative)?;
    Ok(
        json!({"ok":true,"projectPath":display_path(&project.path),"file":posix(&relative),"size":next.len(),"hash":hash(&next),
        "mtimeMs":metadata.modified().map(|time|millis(time.into_std())).unwrap_or(0)}),
    )
}
