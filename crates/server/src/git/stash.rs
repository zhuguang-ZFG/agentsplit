//! Use Git's mandatory files-backend locks so an external stash push cannot change an index during pop/drop.
use super::{git, run, strings};
use crate::{ApiError, ApiResult};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

struct Locks(Vec<(PathBuf, File)>);
impl Locks {
    fn acquire(&mut self, path: &Path) -> ApiResult<()> {
        let path = PathBuf::from(format!("{}.lock", path.to_string_lossy()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    ApiError::new(409, "STASH_BUSY", "Git 正在修改 Stash，请稍后重试")
                } else {
                    e.into()
                }
            })?;
        self.0.push((path, file));
        Ok(())
    }
}
impl Drop for Locks {
    fn drop(&mut self) {
        while let Some((path, file)) = self.0.pop() {
            drop(file);
            let _ = fs::remove_file(path);
        }
    }
}
fn invalid() -> ApiError {
    ApiError::new(
        409,
        "STASH_STORAGE_INVALID",
        "Stash 引用与日志不一致，已停止操作",
    )
}
fn read(path: &Path) -> ApiResult<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(meta) => {
            if !meta.is_file() || meta.is_symlink() || meta.len() > 16 * 1024 * 1024 {
                return Err(invalid());
            }
            let mut bytes = Vec::new();
            File::open(path)?
                .take(16 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() > 16 * 1024 * 1024 {
                return Err(invalid());
            }
            Ok(Some(bytes))
        }
    }
}
fn replace(path: &Path, bytes: Option<&[u8]>) -> ApiResult<()> {
    let Some(bytes) = bytes else {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        };
        return Ok(());
    };
    let temp = path.with_file_name(format!(".agentsplit-{}.tmp", uuid::Uuid::new_v4().simple()));
    let operation = (|| -> ApiResult<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)?;
        Ok(())
    })();
    if operation.is_err() {
        let _ = fs::remove_file(&temp);
    }
    operation
}
pub(super) async fn remove(
    root: &Path,
    index: usize,
    expected: &str,
    apply: bool,
) -> ApiResult<String> {
    let format = run(root, &strings(&["rev-parse", "--show-ref-format"]), None).await?;
    let format = format.stdout.trim();
    let format = if format.is_empty() || format == "--show-ref-format" {
        let configured = run(
            root,
            &strings(&["config", "--get", "extensions.refStorage"]),
            None,
        )
        .await?;
        if configured.code == 1 {
            "files".into()
        } else {
            configured.stdout.trim().to_string()
        }
    } else {
        format.to_string()
    };
    if format != "files" {
        return Err(ApiError::new(
            409,
            "STASH_STORAGE_UNSUPPORTED",
            "当前 Git 引用存储不支持安全删除 Stash，请使用 apply 保留原条目",
        ));
    }
    let common = git(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let common = PathBuf::from(common.trim()).canonicalize()?;
    let reference = common.join("refs/stash");
    let log = common.join("logs/refs/stash");
    let packed = common.join("packed-refs");
    fs::create_dir_all(reference.parent().unwrap())?;
    let mut locks = Locks(Vec::new());
    locks.acquire(&reference)?;
    let original_log = read(&log)?.ok_or_else(invalid)?;
    if original_log.last() != Some(&b'\n') {
        return Err(invalid());
    }
    let mut entries: Vec<Vec<u8>> = original_log
        .split_inclusive(|b| *b == b'\n')
        .map(|b| b.to_vec())
        .collect();
    let n = expected.len();
    if ![40, 64].contains(&n) || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    if entries.iter().any(|e| {
        e.len() < n * 2 + 3
            || e[n] != b' '
            || e[n * 2 + 1] != b' '
            || !e[..n]
                .iter()
                .chain(&e[n + 1..n * 2 + 1])
                .all(u8::is_ascii_hexdigit)
    }) {
        return Err(invalid());
    }
    let selected = entries
        .len()
        .checked_sub(index + 1)
        .ok_or_else(|| ApiError::new(409, "STASH_CHANGED", "Stash 列表已更新"))?;
    if &entries[selected][n + 1..n * 2 + 1] != expected.as_bytes() {
        return Err(ApiError::new(409, "STASH_CHANGED", "Stash 列表已更新"));
    }
    if entries.len() == 1 {
        locks.acquire(&packed)?;
    }
    locks.acquire(&log)?;
    if read(&log)?.as_deref() != Some(original_log.as_slice()) {
        return Err(ApiError::new(
            409,
            "STASH_CHANGED",
            "Stash 日志已更新，请刷新后重试",
        ));
    }
    let original_ref = read(&reference)?;
    let original_packed = if entries.len() == 1 {
        read(&packed)?
    } else {
        None
    };
    let tip = git(root, &["rev-parse", "--verify", "refs/stash"]).await?;
    if tip.trim().as_bytes() != &entries.last().unwrap()[n + 1..n * 2 + 1]
        || original_ref
            .as_ref()
            .is_some_and(|r| String::from_utf8_lossy(r).trim() != tip.trim())
    {
        return Err(invalid());
    }
    let output = if apply {
        git(root, &["stash", "apply", expected]).await?
    } else {
        String::new()
    };
    entries.remove(selected);
    let mut next_log = Vec::new();
    let mut previous = "0".repeat(n).into_bytes();
    for entry in &entries {
        next_log.extend_from_slice(&previous);
        next_log.push(b' ');
        next_log.extend_from_slice(&entry[n + 1..]);
        previous = entry[n + 1..n * 2 + 1].to_vec();
    }
    previous.push(b'\n');
    let next_packed = original_packed.as_ref().map(|bytes| {
        let mut retained = Vec::new();
        let mut skip = false;
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            if skip && line.first() == Some(&b'^') {
                skip = false;
                continue;
            }
            skip = String::from_utf8_lossy(line)
                .trim_end()
                .ends_with(" refs/stash");
            if !skip {
                retained.extend_from_slice(line);
            }
        }
        retained
    });
    let operation = (|| -> ApiResult<()> {
        if let Some(next) = &next_packed {
            replace(&packed, Some(next))?;
        }
        replace(
            &log,
            if entries.is_empty() {
                None
            } else {
                Some(&next_log)
            },
        )?;
        replace(
            &reference,
            if entries.is_empty() {
                None
            } else {
                Some(&previous)
            },
        )?;
        Ok(())
    })();
    if let Err(error) = operation {
        let mut failed = false;
        for (path, original) in [
            (&reference, original_ref.as_deref()),
            (&log, Some(original_log.as_slice())),
            (&packed, original_packed.as_deref()),
        ] {
            if path != &packed || original_packed.is_some() {
                failed |= replace(path, original).is_err();
            }
        }
        if failed {
            return Err(ApiError::new(
                500,
                "STASH_ROLLBACK_FAILED",
                "Stash 写入失败且回滚未完成，请检查 Git 引用文件",
            ));
        }
        return Err(error);
    }
    Ok(output)
}
