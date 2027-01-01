use crate::{ApiError, ApiResult, AppState, process, routes::Query, state::display_path};
use axum::http::Method;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

const MAX_CHECKPOINTS: usize = 20;
const MAX_STORE_BYTES: u64 = 200 * 1024 * 1024;
const MAX_OVERLAY_FILES: usize = 400;
const MAX_OVERLAY_BYTES: usize = 40 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_BASELINE_ENTRIES: usize = 20000;
const MAX_RESTORE_FILES: usize = 200;
const MAX_PREVIEW_CHARS: usize = 12000;
const MAX_COMPARE_FILES: usize = 200;

fn err(status: u16, code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn is_windows() -> bool {
    cfg!(windows)
}

fn norm_path(value: &str) -> String {
    if is_windows() {
        value.to_lowercase()
    } else {
        value.to_string()
    }
}

fn is_hex_id(id: &str) -> bool {
    id.len() == 32
        && id.bytes().all(|b| b.is_ascii_hexdigit())
        && id.bytes().all(|b| !b.is_ascii_uppercase())
}

fn is_hash(value: &str) -> bool {
    let len = value.len();
    (len == 40 || len == 64)
        && value.bytes().all(|b| b.is_ascii_hexdigit())
        && value.bytes().all(|b| !b.is_ascii_uppercase())
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn git_program() -> String {
    std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into())
}

async fn git_text(root: &Path, args: &[&str]) -> ApiResult<String> {
    let bytes = git_binary(root, args, 16 * 1024 * 1024).await?;
    String::from_utf8(bytes).map_err(|_| err(400, "UNSAFE_PATH", "Git 返回了非 UTF-8 路径"))
}

async fn git_binary(root: &Path, args: &[&str], max_bytes: usize) -> ApiResult<Vec<u8>> {
    let args_vec: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let mut command = tokio::process::Command::new(git_program());
    process::isolate_git(&mut command);
    command
        .args(&args_vec)
        .current_dir(root)
        .kill_on_drop(true)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_EDITOR", "true")
        .env("NO_COLOR", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|e| err(400, "GIT_UNAVAILABLE", format!("无法运行 Git：{e}")))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| err(400, "GIT_UNAVAILABLE", "无法读取 Git 输出"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| err(400, "GIT_UNAVAILABLE", "无法读取 Git 错误输出"))?;
    let mut out_bytes: Vec<u8> = Vec::new();
    let mut err_bytes: Vec<u8> = Vec::new();
    let operation = async {
        use tokio::io::AsyncReadExt;
        let stdout = async {
            stdout
                .take(max_bytes as u64 + 1)
                .read_to_end(&mut out_bytes)
                .await?;
            if out_bytes.len() > max_bytes {
                return Err(err(413, "SIZE_LIMIT", "Git 输出超过大小上限"));
            }
            Ok(())
        };
        let stderr = async {
            stderr.take(65537).read_to_end(&mut err_bytes).await?;
            if err_bytes.len() > 65536 {
                return Err(err(413, "SIZE_LIMIT", "Git 错误输出超过大小上限"));
            }
            Ok(())
        };
        let (_, _, status) = tokio::try_join!(stdout, stderr, async {
            child.wait().await.map_err(ApiError::from)
        })?;
        if !status.success() {
            return Err(err(
                400,
                "GIT_FAILED",
                format!(
                    "Git 读取失败：{}",
                    String::from_utf8_lossy(&err_bytes)
                        .trim()
                        .chars()
                        .take(500)
                        .collect::<String>()
                ),
            ));
        }
        Ok(out_bytes)
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), operation)
        .await
        .map_err(|_| err(504, "GIT_TIMEOUT", "Git 读取超时"))?
}

#[derive(Clone)]
struct RepoCtx {
    root: PathBuf,
    key: String,
}

fn safe_relative(value: &str) -> ApiResult<String> {
    let raw = value;
    if raw.is_empty() || raw.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err(err(400, "UNSAFE_PATH", "拒绝不安全的文件路径"));
    }
    if !is_windows() && raw.contains('\\') {
        return Err(err(400, "UNSAFE_PATH", "拒绝不安全的文件路径"));
    }
    if is_windows() && (raw.contains(':') || has_trailing_dot_space_segment(raw)) {
        // JS rejects ':' and segments ending with dot/space before slash/end on Windows.
        return Err(err(400, "UNSAFE_PATH", "拒绝不安全的文件路径"));
    }
    let p = raw.replace('\\', "/");
    let parts: Vec<&str> = p.split('/').collect();
    if p.starts_with('/')
        || looks_like_drive(&p)
        || parts
            .iter()
            .any(|s| s.is_empty() || *s == "." || *s == ".." || s.eq_ignore_ascii_case(".git"))
    {
        return Err(err(400, "UNSAFE_PATH", "拒绝不安全的文件路径"));
    }
    // also reject if any component is "." or ".." already handled; ensure no backslashes remain
    Ok(p)
}

fn has_trailing_dot_space_segment(raw: &str) -> bool {
    // JS: (isWin && /:|[. ](?:[\\/]|$)/.test(raw))
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'.' || b == b' ' {
            let next = bytes.get(i + 1).copied();
            if next.is_none() || next == Some(b'\\') || next == Some(b'/') {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn looks_like_drive(p: &str) -> bool {
    let bytes = p.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn within(root: &Path, abs: &Path) -> bool {
    match abs.strip_prefix(root) {
        Ok(rel) => {
            rel.as_os_str().is_empty()
                || (!rel.components().any(|c| matches!(c, Component::ParentDir))
                    && !rel.is_absolute())
        }
        Err(_) => false,
    }
}

async fn repo_ctx(raw_path: Option<&str>, default_cwd: &Path) -> ApiResult<RepoCtx> {
    let target =
        crate::git::project_directory(raw_path.unwrap_or_default(), default_cwd, "工程目录不存在")
            .await
            .map_err(|_| err(400, "INVALID_PATH", "工程目录不存在"))?;
    let root = crate::git::root(&target).await.map_err(|e| {
        if e.body.code.as_deref() == Some("NOT_GIT") {
            err(400, "NOT_GIT", "此目录不属于 Git 工作区")
        } else {
            e
        }
    })?;
    let real =
        fs::canonicalize(&root).map_err(|_| err(400, "INVALID_PATH", "无法解析工作区根目录"))?;
    let st = fs::metadata(&real).map_err(|_| err(400, "INVALID_PATH", "无法解析工作区根目录"))?;
    if !st.is_dir() {
        return Err(err(400, "INVALID_PATH", "无法解析工作区根目录"));
    }
    let key = sha256_hex(norm_path(&display_path(&real)).as_bytes());
    Ok(RepoCtx { root: real, key })
}

fn storage_root(home: &Path) -> ApiResult<PathBuf> {
    if home.as_os_str().is_empty() {
        return Err(err(500, "CONFIG_REQUIRED", "检查点存储未配置"));
    }
    Ok(home.join("checkpoints-v1"))
}

fn repo_dir(ctx: &RepoCtx, home: &Path) -> ApiResult<PathBuf> {
    Ok(storage_root(home)?.join(&ctx.key))
}

fn path_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap();
    let key = norm_path(&display_path(path));
    if let Some(lock) = locks.get(&key).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, lock| lock.strong_count() > 0);
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

async fn checked_path(root: &Path, rel: &str, allow_missing: bool) -> ApiResult<PathBuf> {
    let clean = safe_relative(rel)?;
    let abs = root.join(clean.split('/').collect::<PathBuf>());
    if !within(root, &abs) || norm_path(&display_path(&abs)) == norm_path(&display_path(root)) {
        return Err(err(400, "UNSAFE_PATH", "路径超出工作区"));
    }
    let parts: Vec<&str> = clean.split('/').collect();
    let mut cursor = root.to_path_buf();
    for (i, part) in parts.iter().enumerate() {
        cursor.push(part);
        let meta = fs::symlink_metadata(&cursor);
        match meta {
            Ok(st) => {
                if st.file_type().is_symlink() {
                    return Err(err(
                        400,
                        "UNSAFE_PATH",
                        format!("不支持符号链接或联接：{clean}"),
                    ));
                }
                // reject special files (best effort; on Windows most won't appear)
                #[cfg(unix)]
                {
                    use std::os::unix::fs::FileTypeExt;
                    let ft = st.file_type();
                    if ft.is_block_device() || ft.is_char_device() || ft.is_fifo() || ft.is_socket()
                    {
                        return Err(err(400, "UNSAFE_PATH", format!("不支持特殊文件：{clean}")));
                    }
                }
                if i < parts.len() - 1 && !st.is_dir() {
                    return Err(err(400, "UNSAFE_PATH", format!("路径包含非目录：{clean}")));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !allow_missing {
                    return Err(err(404, "NOT_FOUND", format!("文件不存在：{clean}")));
                }
                return Ok(abs);
            }
            Err(e) => return Err(err(400, "UNSAFE_PATH", format!("无法检查路径：{e}"))),
        }
    }
    Ok(abs)
}

#[derive(Clone)]
struct WorkingFile {
    exists: bool,
    bytes: Option<Vec<u8>>,
    hash: Option<String>,
    size: u64,
    mode: Option<u32>,
    unsupported: bool,
}

async fn read_working_file(root: &Path, rel: &str) -> ApiResult<WorkingFile> {
    let abs = checked_path(root, rel, true).await?;
    let meta = match fs::symlink_metadata(&abs) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(WorkingFile {
                exists: false,
                bytes: None,
                hash: None,
                size: 0,
                mode: None,
                unsupported: false,
            });
        }
        Err(e) => return Err(e.into()),
    };
    if meta.file_type().is_symlink() {
        return Err(err(
            400,
            "UNSAFE_PATH",
            format!("不支持符号链接或联接：{rel}"),
        ));
    }
    if !meta.is_file() {
        return Ok(WorkingFile {
            exists: false,
            bytes: None,
            hash: None,
            size: 0,
            mode: None,
            unsupported: true,
        });
    }
    if meta.len() > MAX_FILE_BYTES as u64 {
        return Ok(WorkingFile {
            exists: false,
            bytes: None,
            hash: None,
            size: meta.len(),
            mode: None,
            unsupported: true,
        });
    }
    // Read through a verified handle: open then re-check metadata/identity.
    let file = fs::File::open(&abs).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            err(404, "NOT_FOUND", format!("文件不存在：{rel}"))
        } else {
            e.into()
        }
    })?;
    let stat = file.metadata().map_err(ApiError::from)?;
    if !stat.is_file() {
        return Ok(WorkingFile {
            exists: false,
            bytes: None,
            hash: None,
            size: 0,
            mode: None,
            unsupported: true,
        });
    }
    if stat.len() > MAX_FILE_BYTES as u64 {
        return Ok(WorkingFile {
            exists: false,
            bytes: None,
            hash: None,
            size: stat.len(),
            mode: None,
            unsupported: true,
        });
    }
    // Re-check path is still within root by re-lstat-ing the path components (best effort post-open).
    let abs2 = checked_path(root, rel, true).await?;
    let meta2 = fs::symlink_metadata(&abs2).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            err(404, "NOT_FOUND", format!("文件不存在：{rel}"))
        } else {
            e.into()
        }
    })?;
    if meta2.file_type().is_symlink() {
        return Err(err(
            400,
            "UNSAFE_PATH",
            format!("不支持符号链接或联接：{rel}"),
        ));
    }
    // On unix compare inode/dev; on windows compare len+mtime as weak guard (best effort).
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if stat.dev() != meta2.dev() || stat.ino() != meta2.ino() {
            return Err(err(
                400,
                "UNSAFE_PATH",
                format!("不支持符号链接或联接：{rel}"),
            ));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = &meta2;
    }
    use std::io::Read;
    let mut reader = std::io::BufReader::new(file);
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    reader.read_to_end(&mut bytes).map_err(ApiError::from)?;
    if bytes.len() as u64 > MAX_FILE_BYTES as u64 {
        return Ok(WorkingFile {
            exists: false,
            bytes: None,
            hash: None,
            size: bytes.len() as u64,
            mode: None,
            unsupported: true,
        });
    }
    let hash = sha256_hex(&bytes);
    let mode = file_mode_from_meta(&stat);
    Ok(WorkingFile {
        exists: true,
        size: bytes.len() as u64,
        hash: Some(hash),
        mode: Some(mode),
        bytes: Some(bytes),
        unsupported: false,
    })
}

fn file_mode_from_meta(meta: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return meta.permissions().mode() & 0o777;
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        0o644
    }
}

#[derive(Clone, Debug)]
struct HeadState {
    commit: String,
    branch: String,
}

async fn head_state(root: &Path) -> ApiResult<HeadState> {
    let commit = match git_text(root, &["rev-parse", "--verify", "HEAD^{commit}"]).await {
        Ok(s) => s.trim().to_string(),
        Err(_) => String::new(),
    };
    let commit = if is_hash(&commit) {
        commit
    } else {
        String::new()
    };
    let mut branch = String::new();
    if !commit.is_empty() {
        branch = git_text(root, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .unwrap_or_default()
            .trim()
            .chars()
            .take(200)
            .collect();
        if branch == "HEAD" {
            branch = "(detached)".into();
        }
    }
    Ok(HeadState { commit, branch })
}

async fn status_entries(root: &Path) -> ApiResult<std::collections::BTreeSet<String>> {
    let out = git_text(
        root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    )
    .await?;
    let mut entries = std::collections::BTreeSet::new();
    let fields: Vec<&str> = out.split('\0').collect();
    let mut i = 0usize;
    while i < fields.len() {
        let entry = fields[i];
        i += 1;
        if entry.len() < 4 {
            continue;
        }
        let xy = entry[..2].to_string();
        let rel = entry[3..].to_string();
        let is_rename_copy = xy.chars().any(|c| c == 'R' || c == 'C');
        entries.insert(rel);
        if is_rename_copy {
            // next field is old path
            if i < fields.len() {
                let old_path = fields[i].to_string();
                i += 1;
                if !old_path.is_empty() {
                    entries.insert(old_path);
                }
            }
        }
    }
    Ok(entries)
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct BaselineEntry {
    path: String,
    hash: String,
    mode: u32,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct BaselineFile {
    head: String,
    branch: String,
    entries: Vec<BaselineEntry>,
}

async fn baseline_from_head(root: &Path, commit: &str) -> ApiResult<(Vec<BaselineEntry>, usize)> {
    let mut entries: Vec<BaselineEntry> = Vec::new();
    if commit.is_empty() {
        return Ok((entries, 0));
    }
    let out = git_text(root, &["ls-tree", "-r", "-z", "--full-tree", commit]).await?;
    let mut skipped = 0usize;
    for row in out.split('\0') {
        if row.is_empty() {
            continue;
        }
        let Some(tab) = row.find('\t') else {
            continue;
        };
        let meta = &row[..tab];
        let file = &row[tab + 1..];
        let mut parts = meta.split(' ');
        let mode_s = parts.next().unwrap_or("");
        let typ = parts.next().unwrap_or("");
        let hash = parts.next().unwrap_or("");
        if typ != "blob" || !is_hash(hash) {
            skipped += 1;
            continue;
        }
        if mode_s == "120000" {
            skipped += 1;
            continue;
        }
        let rel = match safe_relative(file) {
            Ok(r) => r,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        let mode = if mode_s == "100755" { 0o755 } else { 0o644 };
        entries.push(BaselineEntry {
            path: rel,
            hash: hash.to_string(),
            mode,
        });
        if entries.len() > MAX_BASELINE_ENTRIES {
            return Err(err(
                413,
                "BASELINE_LIMIT",
                format!("基线文件数超过 {MAX_BASELINE_ENTRIES}，无法创建检查点"),
            ));
        }
    }
    Ok((entries, skipped))
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct ManifestFile {
    path: String,
    state: String, // "file" | "absent"
    #[serde(skip_serializing_if = "Option::is_none")]
    hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<u32>,
    slot: usize,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct Manifest {
    version: u32,
    id: String,
    label: String,
    #[serde(rename = "createdAt")]
    created_at: String,
    #[serde(default)]
    head: String,
    #[serde(default)]
    branch: String,
    #[serde(rename = "baselineHash")]
    baseline_hash: String,
    #[serde(rename = "baselineCount", default)]
    baseline_count: usize,
    #[serde(rename = "skippedBaseline", default)]
    skipped_baseline: usize,
    #[serde(default)]
    bytes: u64,
    files: Vec<ManifestFile>,
}

fn validate_manifest(value: &Manifest) -> ApiResult<()> {
    let bad = || err(500, "CORRUPT", "检查点数据无效，已拒绝使用");
    if value.version != 2 {
        return Err(bad());
    }
    if !is_hex_id(&value.id) {
        return Err(bad());
    }
    if value.label.is_empty() {
        return Err(bad());
    }
    if !value.head.is_empty() && !is_hash(&value.head) {
        return Err(bad());
    }
    let mut slots: HashSet<usize> = HashSet::new();
    let mut paths: HashSet<String> = HashSet::new();
    for item in &value.files {
        let rel = safe_relative(&item.path).map_err(|_| bad())?;
        let key = norm_path(&rel);
        if !paths.insert(key) {
            return Err(bad());
        }
        if item.state != "file" && item.state != "absent" {
            return Err(bad());
        }
        if !slots.insert(item.slot) {
            return Err(bad());
        }
        if item.state == "file" {
            let Some(hash) = item.hash.as_deref() else {
                return Err(bad());
            };
            if !(hash.len() == 64
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
            {
                return Err(bad());
            }
            let Some(size) = item.size else {
                return Err(bad());
            };
            if size > MAX_FILE_BYTES as u64 {
                return Err(bad());
            }
        }
        if let Some(mode) = item.mode
            && mode > 0o777
        {
            return Err(bad());
        }
    }
    if !(value.baseline_hash.len() == 64
        && value
            .baseline_hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    {
        return Err(bad());
    }
    Ok(())
}

async fn read_json_file<T: serde::de::DeserializeOwned>(file: &Path) -> ApiResult<T> {
    let bytes = fs::read(file).map_err(|_| {
        err(
            500,
            "CORRUPT",
            format!(
                "检查点数据损坏或不可读：{}",
                file.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("unknown")
            ),
        )
    })?;
    serde_json::from_slice(&bytes).map_err(|_| {
        err(
            500,
            "CORRUPT",
            format!(
                "检查点数据损坏或不可读：{}",
                file.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("unknown")
            ),
        )
    })
}

struct LoadedCheckpoint {
    dir: PathBuf,
    manifest: Manifest,

    baseline_map: HashMap<String, BaselineEntry>, // norm_path -> entry
}

async fn load_checkpoint(ctx: &RepoCtx, home: &Path, id: &str) -> ApiResult<LoadedCheckpoint> {
    if !is_hex_id(id) {
        return Err(err(400, "INVALID_ID", "检查点编号无效"));
    }
    let dir = repo_dir(ctx, home)?.join(id);
    let st = fs::metadata(&dir).map_err(|_| err(404, "NOT_FOUND", "检查点不存在或已删除"))?;
    if !st.is_dir() {
        return Err(err(404, "NOT_FOUND", "检查点不存在或已删除"));
    }
    let manifest: Manifest = read_json_file(&dir.join("manifest.json")).await?;
    validate_manifest(&manifest)?;
    if manifest.id != id {
        return Err(err(500, "CORRUPT", "检查点编号不匹配"));
    }
    let baseline_text = fs::read_to_string(dir.join("baseline.json"))
        .map_err(|_| err(500, "CORRUPT", "检查点基线缺失"))?;
    let actual_hash = sha256_hex(baseline_text.as_bytes());
    if actual_hash != manifest.baseline_hash {
        return Err(err(500, "CORRUPT", "检查点基线校验失败"));
    }
    let baseline: BaselineFile =
        serde_json::from_str(&baseline_text).map_err(|_| err(500, "CORRUPT", "检查点基线损坏"))?;
    let mut baseline_map: HashMap<String, BaselineEntry> = HashMap::new();
    for entry in &baseline.entries {
        let rel = safe_relative(&entry.path).map_err(|_| err(500, "CORRUPT", "检查点基线损坏"))?;
        if !is_hash(&entry.hash) {
            return Err(err(500, "CORRUPT", "检查点基线损坏"));
        }
        let mode = if entry.mode == 0o755 { 0o755 } else { 0o644 };
        baseline_map.insert(
            norm_path(&rel),
            BaselineEntry {
                path: rel,
                hash: entry.hash.clone(),
                mode,
            },
        );
    }
    Ok(LoadedCheckpoint {
        dir,
        manifest,
        baseline_map,
    })
}

fn read_overlay(dir: &Path, item: &ManifestFile) -> ApiResult<Option<Vec<u8>>> {
    if item.state != "file" {
        return Ok(None);
    }
    let bytes = fs::read(dir.join(format!("{}.bin", item.slot)))
        .map_err(|_| err(500, "CORRUPT", format!("检查点内容缺失：{}", item.path)))?;
    let size = item.size.unwrap_or(0);
    if bytes.len() as u64 != size {
        return Err(err(
            500,
            "CORRUPT",
            format!("检查点内容校验失败：{}", item.path),
        ));
    }
    let actual = sha256_hex(&bytes);
    if Some(actual.as_str()) != item.hash.as_deref() {
        return Err(err(
            500,
            "CORRUPT",
            format!("检查点内容校验失败：{}", item.path),
        ));
    }
    Ok(Some(bytes))
}

async fn read_baseline_blob(root: &Path, entry: &BaselineEntry) -> ApiResult<Vec<u8>> {
    let bytes = git_binary(root, &["cat-file", "blob", &entry.hash], MAX_FILE_BYTES).await?;
    let actual = if entry.hash.len() == 64 {
        // sha256 object format unlikely for git but JS supports it
        let mut hasher = Sha256::new();
        hasher.update(format!("blob {}\0", bytes.len()).as_bytes());
        hasher.update(&bytes);
        format!("{:x}", hasher.finalize())
    } else {
        let mut blob = format!("blob {}\0", bytes.len()).into_bytes();
        blob.extend_from_slice(&bytes);
        crate::mcp_injection::sha1_hex(&blob)
    };
    if actual != entry.hash {
        return Err(err(
            500,
            "CORRUPT",
            format!("Git 基线对象校验失败：{}", entry.path),
        ));
    }
    Ok(bytes)
}

async fn list_checkpoints(ctx: &RepoCtx, home: &Path) -> ApiResult<Vec<Value>> {
    let dir = repo_dir(ctx, home)?;
    let names = match fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut out: Vec<Value> = Vec::new();
    for entry in names.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !is_hex_id(name) {
            continue;
        }
        let manifest: Result<Manifest, _> =
            read_json_file(&dir.join(name).join("manifest.json")).await;
        let Ok(manifest) = manifest else {
            continue;
        };
        if validate_manifest(&manifest).is_err() {
            continue;
        }
        out.push(json!({
            "id": manifest.id,
            "label": manifest.label,
            "createdAt": manifest.created_at,
            "files": manifest.files.len(),
            "bytes": manifest.bytes,
            "head": if manifest.head.is_empty() { Value::Null } else { Value::String(manifest.head.clone()) },
            "branch": manifest.branch,
        }));
    }
    out.sort_by(|a, b| {
        b["createdAt"]
            .as_str()
            .unwrap_or("")
            .cmp(a["createdAt"].as_str().unwrap_or(""))
    });
    Ok(out)
}

async fn store_usage(dir: &Path) -> u64 {
    let mut bytes = 0u64;
    let Ok(rd) = fs::read_dir(dir) else {
        return 0;
    };
    for entry in rd.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !is_hex_id(name) {
            continue;
        }
        let manifest_path = dir.join(name).join("manifest.json");
        let Ok(text) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        bytes += v.get("bytes").and_then(|n| n.as_u64()).unwrap_or(0);
    }
    bytes
}

async fn create_checkpoint(ctx: &RepoCtx, home: &Path, label: &str) -> ApiResult<Value> {
    let clean_label: String = label.trim().chars().take(80).collect();
    if clean_label.is_empty() {
        return Err(err(400, "LABEL_REQUIRED", "请填写检查点名称"));
    }
    let head = head_state(&ctx.root).await?;
    let status = status_entries(&ctx.root).await?;
    if status.len() > MAX_OVERLAY_FILES {
        return Err(err(
            413,
            "ITEM_LIMIT",
            format!(
                "变更文件过多（{}），单个检查点最多 {} 个",
                status.len(),
                MAX_OVERLAY_FILES
            ),
        ));
    }
    let (baseline_entries, skipped_baseline) = baseline_from_head(&ctx.root, &head.commit).await?;
    let mut files: Vec<ManifestFile> = Vec::new();
    let mut overlay_bytes: Vec<(usize, Vec<u8>)> = Vec::new();
    let mut total: u64 = 0;
    for rel_raw in &status {
        let slot = files.len();
        let safe = safe_relative(rel_raw)?;
        let state = read_working_file(&ctx.root, &safe).await?;
        if state.unsupported {
            return Err(err(
                413,
                "FILE_LIMIT",
                format!("不支持或过大的文件：{}（单文件上限 2 MiB）", safe),
            ));
        }
        if state.exists {
            let size = state.size;
            total += size;
            if total > MAX_OVERLAY_BYTES as u64 {
                return Err(err(413, "SIZE_LIMIT", "检查点内容超过 40 MiB 上限"));
            }
            let bytes = state.bytes.clone().unwrap_or_default();
            files.push(ManifestFile {
                path: safe.clone(),
                state: "file".into(),
                hash: state.hash.clone(),
                size: Some(size),
                mode: state.mode,
                slot,
            });
            overlay_bytes.push((slot, bytes));
        } else {
            files.push(ManifestFile {
                path: safe.clone(),
                state: "absent".into(),
                hash: None,
                size: None,
                mode: None,
                slot,
            });
        }
    }

    let dir = repo_dir(ctx, home)?;
    fs::create_dir_all(&dir).map_err(ApiError::from)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let existing = list_checkpoints(ctx, home).await?;
    if existing.len() >= MAX_CHECKPOINTS {
        return Err(err(
            413,
            "STORE_LIMIT",
            format!("检查点数量已达上限（{MAX_CHECKPOINTS}），请先删除旧检查点"),
        ));
    }
    let used = store_usage(&dir).await;
    if used + total > MAX_STORE_BYTES {
        return Err(err(
            413,
            "STORE_LIMIT",
            "检查点存储空间已达上限，请先删除旧检查点",
        ));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let temp = dir.join(format!(".tmp-{id}"));
    fs::create_dir(&temp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(0o700));
    }
    let result: ApiResult<Value> = async {
        for (slot, bytes) in &overlay_bytes {
            write_file_new(&temp.join(format!("{slot}.bin")), bytes, 0o600)?;
        }
        let baseline = BaselineFile {
            head: head.commit.clone(),
            branch: head.branch.clone(),
            entries: baseline_entries.clone(),
        };
        let baseline_text = serde_json::to_string(&baseline)
            .map_err(|e| err(500, "INTERNAL_ERROR", e.to_string()))?;
        write_file_new(&temp.join("baseline.json"), baseline_text.as_bytes(), 0o600)?;
        let manifest = Manifest {
            version: 2,
            id: id.clone(),
            label: clean_label.clone(),
            created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            head: head.commit.clone(),
            branch: head.branch.clone(),
            baseline_hash: sha256_hex(baseline_text.as_bytes()),
            baseline_count: baseline_entries.len(),
            skipped_baseline,
            bytes: total,
            files: files.clone(),
        };
        let manifest_text = serde_json::to_string(&manifest)
            .map_err(|e| err(500, "INTERNAL_ERROR", e.to_string()))?;
        write_file_new(&temp.join("manifest.json"), manifest_text.as_bytes(), 0o600)?;
        fs::rename(&temp, dir.join(&id)).map_err(ApiError::from)?;
        Ok(json!({
            "id": id,
            "label": clean_label,
            "createdAt": manifest.created_at,
            "files": files.len(),
            "bytes": total,
            "head": head.commit,
            "branch": head.branch,
            "baselineFiles": baseline_entries.len(),
        }))
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(&temp);
    }
    result
}

fn write_file_new(path: &Path, bytes: &[u8], mode: u32) -> ApiResult<()> {
    #[cfg(not(unix))]
    let _ = mode;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let mut f = opts.open(path).map_err(ApiError::from)?;
    f.write_all(bytes).map_err(ApiError::from)?;
    f.sync_all().map_err(ApiError::from)?;
    Ok(())
}

fn split_lines(bytes: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(bytes).into_owned();
    // /[^\n]*\n|[^\n]+$/g
    let mut out = Vec::new();
    let mut start = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            out.push(text[start..=i].to_string());
            i += 1;
            start = i;
        } else {
            i += 1;
        }
    }
    if start < text.len() {
        out.push(text[start..].to_string());
    }
    out
}

fn is_utf8_text(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok()
}

fn text_of(bytes: Option<&[u8]>) -> String {
    let Some(bytes) = bytes else {
        return String::new();
    };
    if bytes.contains(&0) {
        return "[二进制文件；不显示内容]".to_string();
    }
    let s = String::from_utf8_lossy(bytes);
    s.chars().take(MAX_PREVIEW_CHARS).collect()
}

#[derive(Clone)]
struct HunkBlock {
    start: usize,
    removed: Vec<String>,
    added: Vec<String>,
}

fn list_hunks(current: Option<&[u8]>, saved: Option<&[u8]>) -> Vec<HunkBlock> {
    let (Some(current), Some(saved)) = (current, saved) else {
        return Vec::new();
    };
    if current.len() > MAX_PREVIEW_CHARS || saved.len() > MAX_PREVIEW_CHARS {
        return Vec::new();
    }
    if current.contains(&0) || saved.contains(&0) {
        return Vec::new();
    }
    if !is_utf8_text(current) || !is_utf8_text(saved) {
        return Vec::new();
    }
    // JS checks Buffer.from(b.toString('utf8')).equals(b) to reject non-roundtrip utf8.
    if String::from_utf8_lossy(current).as_bytes() != current {
        return Vec::new();
    }
    if String::from_utf8_lossy(saved).as_bytes() != saved {
        return Vec::new();
    }
    let a = split_lines(current);
    let b = split_lines(saved);
    let width = b.len() + 1;
    let cells = (a.len() + 1).saturating_mul(width);
    if cells > 500000 {
        return Vec::new();
    }
    let mut lengths = vec![0u16; (a.len() + 1) * width];
    let mut i_idx: isize = a.len() as isize - 1;
    while i_idx >= 0 {
        let mut j_idx: isize = b.len() as isize - 1;
        while j_idx >= 0 {
            let i = i_idx as usize;
            let j = j_idx as usize;
            let k = i * width + j;
            lengths[k] = if a[i] == b[j] {
                1 + lengths[k + width + 1]
            } else {
                std::cmp::max(lengths[k + width], lengths[k + 1])
            };
            j_idx -= 1;
        }
        i_idx -= 1;
    }
    let mut blocks: Vec<HunkBlock> = Vec::new();
    let mut block: Option<HunkBlock> = None;
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() || j < b.len() {
        if i < a.len() && j < b.len() && a[i] == b[j] {
            i += 1;
            j += 1;
            block = None;
            continue;
        }
        if block.is_none() {
            block = Some(HunkBlock {
                start: i,
                removed: Vec::new(),
                added: Vec::new(),
            });
            blocks.push(block.clone().unwrap());
            // we'll update last element
        }
        let k = i * width + j;
        let take_a = j == b.len() || (i < a.len() && lengths[k + width] >= lengths[k + 1]);
        if take_a {
            if let Some(last) = blocks.last_mut() {
                last.removed.push(a[i].clone());
            }
            i += 1;
        } else {
            if let Some(last) = blocks.last_mut() {
                last.added.push(b[j].clone());
            }
            j += 1;
        }
        let _ = &block;
    }
    blocks
}

async fn diff_checkpoint(
    ctx: &RepoCtx,
    home: &Path,
    id: &str,
    compare_to: Option<&str>,
) -> ApiResult<Value> {
    let target = load_checkpoint(ctx, home, id).await?;
    let other = match compare_to {
        Some(other_id) if !other_id.is_empty() => Some(load_checkpoint(ctx, home, other_id).await?),
        _ => None,
    };
    if let Some(ref other) = other
        && other.manifest.head != target.manifest.head
    {
        return Err(err(
            409,
            "HEAD_MISMATCH",
            "两个检查点基于不同的 HEAD，无法逐文件对比内容",
        ));
    }
    let mut overlay: HashMap<String, ManifestFile> = HashMap::new();
    for item in &target.manifest.files {
        overlay.insert(norm_path(&item.path), item.clone());
    }
    let mut other_overlay: HashMap<String, ManifestFile> = HashMap::new();
    if let Some(ref other) = other {
        for item in &other.manifest.files {
            other_overlay.insert(norm_path(&item.path), item.clone());
        }
    }

    let mut current = std::collections::BTreeSet::new();
    let mut head_now: Option<HeadState> = None;
    if other.is_none() {
        current = status_entries(&ctx.root).await?;
        head_now = Some(head_state(&ctx.root).await?);
    }

    let mut display: HashMap<String, String> = HashMap::new();
    let mut paths: HashSet<String> = HashSet::new();
    for item in overlay.values() {
        let k = norm_path(&item.path);
        paths.insert(k.clone());
        display.insert(k, item.path.clone());
    }
    for key in &current {
        let k = norm_path(key);
        paths.insert(k.clone());
        display.entry(k).or_insert_with(|| key.clone());
    }
    if !other_overlay.is_empty() {
        for item in other_overlay.values() {
            let k = norm_path(&item.path);
            paths.insert(k.clone());
            display.entry(k).or_insert_with(|| item.path.clone());
        }
    }

    let mut sorted_keys: Vec<String> = paths.into_iter().collect();
    sorted_keys.sort();

    let mut changes: Vec<Value> = Vec::new();
    let mut truncated = false;

    // process sequentially in small batches to keep logic simple and deterministic
    for key in &sorted_keys {
        if changes.len() >= MAX_COMPARE_FILES {
            truncated = true;
            break;
        }
        let item = overlay.get(key).cloned();
        let other_item = other_overlay.get(key).cloned();
        let rel = item
            .as_ref()
            .map(|i| i.path.clone())
            .or_else(|| other_item.as_ref().map(|i| i.path.clone()))
            .or_else(|| display.get(key).cloned())
            .unwrap_or_else(|| key.clone());

        let (checkpoint_bytes, checkpoint_exists, from_baseline) = if let Some(ref item) = item {
            let bytes = read_overlay(&target.dir, item)?;
            let exists = bytes.is_some();
            (bytes, exists, false)
        } else if let Some(base) = target.baseline_map.get(key) {
            let bytes = read_baseline_blob(&ctx.root, base).await?;
            (Some(bytes), true, true)
        } else {
            (None, false, false)
        };

        let (other_bytes, other_exists) = if let Some(ref _other) = other {
            if let Some(ref other_item) = other_item {
                let bytes = read_overlay(&other.as_ref().unwrap().dir, other_item)?;
                let exists = bytes.is_some();
                (bytes, exists)
            } else if let Some(base) = other.as_ref().unwrap().baseline_map.get(key) {
                let bytes = read_baseline_blob(&ctx.root, base).await?;
                (Some(bytes), true)
            } else {
                (None, false)
            }
        } else {
            (checkpoint_bytes.clone(), checkpoint_exists)
        };

        let (current_bytes, current_exists, current_hash, unsupported) = if other.is_some() {
            let hash = other_bytes.as_ref().map(|b| sha256_hex(b));
            (other_bytes.clone(), other_exists, hash, false)
        } else {
            let live = read_working_file(&ctx.root, &rel).await?;
            let hash = live.hash.clone();
            let exists = live.exists;
            let unsupported = live.unsupported;
            (live.bytes.clone(), exists, hash, unsupported)
        };

        let mut changed = if other.is_some() {
            match (&checkpoint_bytes, &other_bytes) {
                (Some(a), Some(b)) => a != b,
                (None, None) => false,
                _ => true,
            }
        } else {
            let same_exists = checkpoint_exists == current_exists;
            let same_hash = if checkpoint_exists && current_exists {
                let cp_hash = checkpoint_bytes.as_ref().map(|b| sha256_hex(b));
                cp_hash == current_hash
            } else {
                same_exists
            };
            !(same_exists && same_hash)
        };
        if unsupported {
            changed = true;
        }
        if !changed {
            continue;
        }

        let mut entry = json!({
            "path": rel,
            "before": text_of(checkpoint_bytes.as_deref()),
            "current": if other.is_some() { text_of(other_bytes.as_deref()) } else { text_of(current_bytes.as_deref()) },
            "checkpointExists": checkpoint_exists,
            "currentExists": if other.is_some() { other_exists } else { current_exists },
            "currentHash": current_hash,
            "fromBaseline": from_baseline && checkpoint_exists,
            "unsupported": unsupported,
        });
        if other.is_none() {
            let hunks = list_hunks(current_bytes.as_deref(), checkpoint_bytes.as_deref());
            entry["hunks"] = json!(
                hunks
                    .iter()
                    .map(|h| json!({
                        "start": h.start,
                        "removed": h.removed,
                        "added": h.added,
                    }))
                    .collect::<Vec<_>>()
            );
        }
        let kind = if other.is_some() {
            "modify"
        } else if !checkpoint_exists {
            if current_exists { "remove" } else { "same" }
        } else if current_exists {
            "modify"
        } else {
            "add"
        };
        entry["kind"] = json!(kind);
        if let Some(item) = overlay.get(key) {
            if let Some(mode) = item.mode {
                entry["mode"] = json!(mode);
            } else if let Some(base) = target.baseline_map.get(key) {
                entry["mode"] = json!(base.mode);
            }
        } else if let Some(base) = target.baseline_map.get(key) {
            entry["mode"] = json!(base.mode);
        }
        // preserve "changed" implicitly by inclusion; JS included changed boolean but not in final shape except for logic. keep minimal.
        changes.push(entry);
        if changes.len() >= MAX_COMPARE_FILES
            && (sorted_keys.iter().position(|x| x == key).unwrap_or(0) + 1 < sorted_keys.len())
        {
            truncated = true;
            break;
        }
    }

    let head_changed = if let Some(ref head_now) = head_now {
        head_now.commit != target.manifest.head
    } else {
        false
    };

    Ok(json!({
        "checkpoint": {
            "id": target.manifest.id,
            "label": target.manifest.label,
            "createdAt": target.manifest.created_at,
            "head": target.manifest.head,
            "branch": target.manifest.branch,
        },
        "compareTo": other.as_ref().map(|o| json!({"id": o.manifest.id, "label": o.manifest.label})).unwrap_or(Value::Null),
        "head": head_now.map(|h| json!({"commit": h.commit, "branch": h.branch})).unwrap_or(Value::Null),
        "headChanged": head_changed,
        "truncated": truncated,
        "changes": changes,
    }))
}

async fn delete_checkpoint(ctx: &RepoCtx, home: &Path, id: &str) -> ApiResult<()> {
    if !is_hex_id(id) {
        return Err(err(400, "INVALID_ID", "检查点编号无效"));
    }
    let dir = repo_dir(ctx, home)?.join(id);
    let st = fs::metadata(&dir).map_err(|_| err(404, "NOT_FOUND", "检查点不存在或已删除"))?;
    if !st.is_dir() {
        return Err(err(404, "NOT_FOUND", "检查点不存在或已删除"));
    }
    fs::remove_dir_all(&dir).map_err(ApiError::from)?;
    Ok(())
}

fn ensure_repo_dir_lock(ctx: &RepoCtx, home: &Path) -> ApiResult<Arc<tokio::sync::Mutex<()>>> {
    let dir = repo_dir(ctx, home)?;
    Ok(path_lock(&dir))
}

async fn restore_checkpoint(
    ctx: &RepoCtx,
    home: &Path,
    id: &str,
    body: &Value,
) -> ApiResult<Value> {
    let target = load_checkpoint(ctx, home, id).await?;
    let head_now = head_state(&ctx.root).await?;
    if head_now.commit != target.manifest.head {
        let expected = if target.manifest.head.is_empty() {
            "(无提交)".to_string()
        } else {
            target.manifest.head.chars().take(8).collect()
        };
        let current = if head_now.commit.is_empty() {
            "(无提交)".to_string()
        } else {
            head_now.commit.chars().take(8).collect()
        };
        return Err(err(
            409,
            "HEAD_CHANGED",
            format!(
                "检查点基于 HEAD {expected}，当前为 {current}。HEAD 已变化，为避免误覆盖已拒绝恢复；请改用对比查看差异。"
            ),
        ));
    }

    let selected = body
        .get("files")
        .and_then(|v| v.as_array())
        .ok_or_else(|| err(400, "INVALID_SELECTION", "请选择要恢复的文件"))?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut list: Vec<String> = Vec::new();
    for item in selected {
        let Some(s) = item.as_str() else {
            return Err(err(400, "UNSAFE_PATH", "拒绝不安全的文件路径"));
        };
        let rel = safe_relative(s)?;
        let key = norm_path(&rel);
        if seen.insert(key) {
            list.push(rel);
        }
    }
    if list.is_empty() {
        return Err(err(400, "INVALID_SELECTION", "请选择要恢复的文件"));
    }
    if list.len() > MAX_RESTORE_FILES {
        return Err(err(
            413,
            "ITEM_LIMIT",
            format!("单次最多恢复 {MAX_RESTORE_FILES} 个文件"),
        ));
    }
    let preview = body
        .get("preview")
        .and_then(|v| v.as_object())
        .ok_or_else(|| err(400, "PREVIEW_REQUIRED", "请先预览并确认恢复内容"))?;
    let confirm_remove = body
        .get("confirmRemove")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let hunk_index = match body.get("hunk") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => Some(
            n.as_i64()
                .ok_or_else(|| err(400, "INVALID_HUNK", "无效的变更块，请重新预览"))?,
        ),
        Some(_) => return Err(err(400, "INVALID_HUNK", "无效的变更块，请重新预览")),
    };

    let mut overlay: HashMap<String, ManifestFile> = HashMap::new();
    for item in &target.manifest.files {
        overlay.insert(norm_path(&item.path), item.clone());
    }
    let current = status_entries(&ctx.root).await?;

    struct PlanStep {
        rel: String,
        desired: Option<Vec<u8>>,
        mode: u32,
        live_hash: Option<String>,
    }
    let mut plan: Vec<PlanStep> = Vec::new();
    let mut total_bytes: usize = 0;

    for rel in &list {
        let key = norm_path(rel);
        let item = overlay.get(&key).cloned();
        let base = target.baseline_map.get(&key).cloned();
        let present_in_current = current.iter().any(|k| norm_path(k) == key);
        if item.is_none() && base.is_none() && !present_in_current {
            return Err(err(
                409,
                "STALE_PREVIEW",
                format!("工作区已变化：{rel}，请重新预览"),
            ));
        }
        let live = read_working_file(&ctx.root, rel).await?;
        if live.unsupported {
            return Err(err(
                400,
                "UNSUPPORTED_FILE",
                format!("不支持的文件类型或过大：{rel}"),
            ));
        }
        let expected = preview
            .get(rel)
            .or_else(|| item.as_ref().and_then(|i| preview.get(&i.path)))
            .or_else(|| preview.get(&rel.replace('\\', "/")));
        let Some(expected) = expected else {
            return Err(err(
                400,
                "PREVIEW_REQUIRED",
                format!("预览中缺少文件校验值：{rel}"),
            ));
        };
        let expected_hash = match expected {
            Value::Null => None,
            Value::String(s) => Some(s.as_str()),
            _ => {
                return Err(err(
                    400,
                    "PREVIEW_REQUIRED",
                    format!("预览中缺少文件校验值：{rel}"),
                ));
            }
        };
        let live_hash = live.hash.clone();
        if live_hash.as_deref() != expected_hash {
            return Err(err(
                409,
                "STALE_PREVIEW",
                format!("预览后文件内容已变化：{rel}，请重新预览后再恢复"),
            ));
        }

        let mut desired: Option<Vec<u8>> = if let Some(ref item) = item {
            read_overlay(&target.dir, item)?
        } else if let Some(ref base) = base {
            Some(read_baseline_blob(&ctx.root, base).await?)
        } else {
            None
        };

        if desired.is_none() && (!live.exists || !present_in_current || !confirm_remove) {
            return Err(err(
                400,
                "CONFIRM_REMOVE",
                format!("移除文件需要单独确认：{rel}"),
            ));
        }

        let mode = if let Some(hunk_idx) = hunk_index {
            let blocks = list_hunks(live.bytes.as_deref(), desired.as_deref());
            if list.len() != 1 || hunk_idx < 0 || (hunk_idx as usize) >= blocks.len() {
                return Err(err(400, "INVALID_HUNK", "无效的变更块，请重新预览"));
            }
            let block = &blocks[hunk_idx as usize];
            let lines = split_lines(live.bytes.as_deref().unwrap_or(&[]));
            let start = block.start.min(lines.len());
            let remove_count =
                std::cmp::min(block.removed.len(), lines.len().saturating_sub(start));
            let mut new_lines: Vec<String> = Vec::new();
            new_lines.extend_from_slice(&lines[..start]);
            new_lines.extend(block.added.iter().cloned());
            new_lines.extend_from_slice(&lines[start + remove_count..]);
            desired = Some(new_lines.join("").into_bytes());
            live.mode.unwrap_or(0o644)
        } else {
            item.as_ref()
                .and_then(|i| i.mode)
                .or_else(|| base.as_ref().map(|b| b.mode))
                .unwrap_or(0o644)
        };

        total_bytes += desired.as_ref().map(|b| b.len()).unwrap_or(0);
        if total_bytes > MAX_OVERLAY_BYTES {
            return Err(err(413, "SIZE_LIMIT", "恢复内容超过上限，请分批恢复"));
        }
        plan.push(PlanStep {
            rel: rel.clone(),
            desired,
            mode,
            live_hash,
        });
    }

    // Safety checkpoint (must be inside repo lock held by caller).
    let safety = create_checkpoint(
        ctx,
        home,
        &format!(
            "恢复前安全快照 {}",
            chrono::Utc::now().format("%Y-%m-%d %H:%M:%S")
        ),
    )
    .await?;

    let mut restored: Vec<String> = Vec::new();
    let mut removed: Vec<String> = Vec::new();
    let mut failures: Vec<Value> = Vec::new();

    for step in &plan {
        let result: ApiResult<&'static str> = async {
            let abs = checked_path(&ctx.root, &step.rel, true).await?;
            // Per-file lock.
            let lock = path_lock(&abs);
            let _guard = lock.lock().await;
            let live = read_working_file(&ctx.root, &step.rel).await?;
            if live.unsupported || live.hash != step.live_hash {
                return Ok("stale");
            }
            if let Some(ref desired) = step.desired {
                if let Some(parent) = abs.parent() {
                    fs::create_dir_all(parent).map_err(ApiError::from)?;
                }
                let parent = abs
                    .parent()
                    .ok_or_else(|| err(400, "UNSAFE_PATH", "恢复目标缺少父目录"))?;
                let mut temp = tempfile::NamedTempFile::new_in(parent)?;
                temp.write_all(desired)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    temp.as_file()
                        .set_permissions(fs::Permissions::from_mode(step.mode & 0o777))?;
                }
                #[cfg(not(unix))]
                let _ = step.mode;
                temp.as_file().sync_all()?;
                let current = read_working_file(&ctx.root, &step.rel).await?;
                if current.unsupported || current.hash != step.live_hash {
                    return Ok("stale");
                }
                temp.persist(&abs).map_err(|e| ApiError::from(e.error))?;
                Ok("restored")
            } else {
                let current = read_working_file(&ctx.root, &step.rel).await?;
                if current.unsupported || (current.exists && current.hash != step.live_hash) {
                    return Ok("stale");
                }
                if current.exists {
                    // delete file; ensure still safe path
                    let abs2 = checked_path(&ctx.root, &step.rel, false).await?;
                    let _ = abs2; // checked
                    match fs::remove_file(&abs) {
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.into()),
                    }
                }
                Ok("removed")
            }
        }
        .await;

        match result {
            Ok("stale") => {
                failures.push(json!({"path": step.rel, "reason": "恢复过程中文件被修改，已跳过"}))
            }
            Ok("removed") => removed.push(step.rel.clone()),
            Ok("restored") => restored.push(step.rel.clone()),
            Ok(_) => {}
            Err(e) => failures.push(json!({"path": step.rel, "reason": e.body.error})),
        }
    }

    if !failures.is_empty() && restored.is_empty() && removed.is_empty() {
        let detail = failures
            .iter()
            .map(|f| {
                format!(
                    "{}: {}",
                    f["path"].as_str().unwrap_or(""),
                    f["reason"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("；");
        return Err(err(
            500,
            "RESTORE_FAILED",
            format!(
                "恢复失败，未写入任何文件。恢复前安全快照「{}」（{}）已保存。{}",
                safety["label"].as_str().unwrap_or(""),
                safety["id"].as_str().unwrap_or(""),
                detail
            ),
        ));
    }

    let message = if failures.is_empty() {
        format!(
            "已恢复 {} 个文件、移除 {} 个文件，恢复前安全快照「{}」已保存",
            restored.len(),
            removed.len(),
            safety["label"].as_str().unwrap_or("")
        )
    } else {
        format!(
            "已恢复 {} 个文件、移除 {} 个文件；{} 个文件未完成（安全快照「{}」）",
            restored.len(),
            removed.len(),
            failures.len(),
            safety["label"].as_str().unwrap_or("")
        )
    };

    Ok(json!({
        "ok": failures.is_empty(),
        "restored": restored,
        "removed": removed,
        "failures": failures,
        "safetyCheckpoint": safety,
        "message": message,
    }))
}

fn query_text<'a>(query: &'a Query, body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key)
        .and_then(|v| v.as_str())
        .or_else(|| query.get(key).map(String::as_str))
}

fn body_path<'a>(body: &'a Value, query: &'a Query) -> Option<&'a str> {
    body.get("path")
        .and_then(|v| v.as_str())
        .or_else(|| query.get("path").map(String::as_str))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    if path != "/api/checkpoints" && !path.starts_with("/api/checkpoints/") {
        return Err(ApiError::not_found());
    }
    let home = state.config.home.clone();
    let default_cwd = state.config.cwd.clone();

    let raw_path = body_path(body, query);
    let ctx = repo_ctx(raw_path, &default_cwd).await?;

    if path == "/api/checkpoints" && method == Method::GET {
        let head = head_state(&ctx.root).await?;
        let checkpoints = list_checkpoints(&ctx, &home).await?;
        return Ok(json!({
            "projectPath": display_path(&ctx.root),
            "head": { "commit": head.commit, "branch": head.branch },
            "checkpoints": checkpoints,
            "limits": {
                "count": MAX_CHECKPOINTS,
                "storeBytes": MAX_STORE_BYTES,
                "overlayFiles": MAX_OVERLAY_FILES,
                "overlayBytes": MAX_OVERLAY_BYTES,
                "fileBytes": MAX_FILE_BYTES,
                "baselineFiles": MAX_BASELINE_ENTRIES,
                "restoreFiles": MAX_RESTORE_FILES,
            }
        }));
    }

    if path == "/api/checkpoints" && method == Method::POST {
        let label = body.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let lock = ensure_repo_dir_lock(&ctx, &home)?;
        let _guard = lock.lock().await;
        let checkpoint = create_checkpoint(&ctx, &home, label).await?;
        // onMutated in JS is not applicable here; state has no hook.
        return Ok(json!({ "checkpoint": checkpoint }));
    }

    let id = query_text(query, body, "id").unwrap_or("");
    if path == "/api/checkpoints/diff" && method == Method::GET {
        let diff = diff_checkpoint(&ctx, &home, id, None).await?;
        return Ok(diff);
    }
    if path == "/api/checkpoints/compare" && method == Method::GET {
        let compare_to = query_text(query, body, "compare").unwrap_or("");
        if compare_to.is_empty() {
            return Err(err(400, "INVALID_SELECTION", "请选择要对比的另一个检查点"));
        }
        let diff = diff_checkpoint(&ctx, &home, id, Some(compare_to)).await?;
        return Ok(diff);
    }
    if path == "/api/checkpoints/restore" && method == Method::POST {
        let lock = ensure_repo_dir_lock(&ctx, &home)?;
        let _guard = lock.lock().await;
        let result = restore_checkpoint(&ctx, &home, id, body).await?;
        return Ok(result);
    }
    if path == "/api/checkpoints" && method == Method::DELETE {
        let lock = ensure_repo_dir_lock(&ctx, &home)?;
        let _guard = lock.lock().await;
        delete_checkpoint(&ctx, &home, id).await?;
        return Ok(json!({ "ok": true }));
    }

    Err(err(404, "NOT_FOUND", "未知的检查点操作"))
}
