//! Unified diff parser and atomic multi-file patch applier with rollback.
use crate::{
    ApiError, ApiResult, AppState,
    task_execution::{js_string, js_truthy},
};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_DIFF_CHARS: usize = 8 * 1024 * 1024;
const UTF8_BOM: [u8; 3] = [0xef, 0xbb, 0xbf];

static HUNK_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").expect("hunk header pattern")
});

#[derive(Clone, Debug, PartialEq, Eq)]
struct PatchLine {
    kind: char,
    text: String,
}

#[derive(Clone, Debug)]
struct Hunk {
    old_start: i64,
    old_lines: i64,
    new_start: i64,
    new_lines: i64,
    lines: Vec<PatchLine>,
    old_no_newline: bool,
    new_no_newline: bool,
}

#[derive(Clone, Debug)]
struct FilePatch {
    old_path: String,
    new_path: String,
    hunks: Vec<Hunk>,
}

struct TargetContent {
    exists: bool,
    bytes: Vec<u8>,
}

struct PlannedWrite {
    abs: PathBuf,
    rel: String,
    next_bytes: Vec<u8>,
    original_bytes: Vec<u8>,
    exists: bool,
}

fn hunk_complete(hunk: &Hunk) -> bool {
    let mut old_seen = 0i64;
    let mut new_seen = 0i64;
    for line in &hunk.lines {
        if line.kind != '+' {
            old_seen += 1;
        }
        if line.kind != '-' {
            new_seen += 1;
        }
    }
    old_seen >= hunk.old_lines && new_seen >= hunk.new_lines
}

fn split_js_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

fn clean_patch_path(raw: &str) -> ApiResult<String> {
    let mut value = raw.trim().to_string();
    if value.is_empty() || value == "/dev/null" {
        return Ok(String::new());
    }
    if value.contains('\0') {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "补丁路径包含非法字符",
        ));
    }
    value = value.replace('\\', "/");
    if value.starts_with('"') {
        value.remove(0);
    }
    if value.ends_with('"') {
        value.pop();
    }
    if let Some(rest) = value
        .strip_prefix("a/")
        .or_else(|| value.strip_prefix("b/"))
    {
        value = rest.to_string();
    }
    let bytes = value.as_bytes();
    let drive_letter = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if value.starts_with('/') || drive_letter || value.starts_with("..") || value.contains("/../") {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("补丁包含越界路径：{value}"),
        ));
    }
    let trailing_slash = value.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for part in value.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    let mut normalized = segments.join("/");
    let invalid = normalized.is_empty() || normalized == "." || normalized.starts_with("../");
    if invalid {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("补丁路径无效：{value}"),
        ));
    }
    if trailing_slash {
        normalized.push('/');
    }
    Ok(normalized)
}

fn parse_hunk_header(line: &str) -> Option<(i64, i64, i64, i64)> {
    let captures = HUNK_HEADER_RE.captures(line)?;
    let number = |index: usize, fallback: Option<i64>| -> Option<i64> {
        match captures.get(index) {
            Some(value) => value.as_str().parse::<i64>().ok(),
            None => fallback,
        }
    };
    let old_start = number(1, None)?;
    let old_lines = number(2, Some(1))?;
    let new_start = number(3, None)?;
    let new_lines = number(4, Some(1))?;
    Some((old_start, old_lines, new_start, new_lines))
}

fn parse_unified_diff(diff: &str) -> ApiResult<Vec<FilePatch>> {
    if diff.trim().is_empty() || diff.chars().count() > MAX_DIFF_CHARS {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "补丁为空或超过 8 MB 上限",
        ));
    }
    let lines = split_js_lines(diff);
    let mut files: Vec<FilePatch> = Vec::new();
    let mut hunk: Option<Hunk> = None;
    let mut index = 0usize;
    while index < lines.len() {
        let line = lines[index];
        if line.starts_with("--- ") && (hunk.is_none() || hunk.as_ref().is_some_and(hunk_complete))
        {
            if let Some(done) = hunk.take()
                && let Some(file) = files.last_mut()
            {
                file.hunks.push(done);
            }
            let old_raw = line[4..].split('\t').next().unwrap_or("");
            let old_path = clean_patch_path(old_raw)?;
            let next_line = lines.get(index + 1).copied().unwrap_or("");
            if !next_line.starts_with("+++ ") {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    "补丁缺少 +++ 文件头",
                ));
            }
            let new_raw = next_line[4..].split('\t').next().unwrap_or("");
            let new_path = clean_patch_path(new_raw)?;
            files.push(FilePatch {
                old_path,
                new_path,
                hunks: Vec::new(),
            });
            index += 2;
            continue;
        }
        if line.starts_with("diff --git")
            || line.starts_with("index ")
            || line.starts_with("new file mode")
            || line.starts_with("deleted file mode")
            || line.starts_with("Binary files")
        {
            if line.starts_with("Binary files") {
                return Err(ApiError::new(400, "INVALID_ARGUMENTS", "不支持二进制补丁"));
            }
            index += 1;
            continue;
        }
        if line.starts_with("@@") {
            if files.is_empty() {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    "补丁 hunk 缺少文件头",
                ));
            }
            let Some((old_start, old_lines, new_start, new_lines)) = parse_hunk_header(line) else {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    format!("无法解析 hunk 头：{line}"),
                ));
            };
            if let Some(done) = hunk.take()
                && let Some(file) = files.last_mut()
            {
                file.hunks.push(done);
            }
            hunk = Some(Hunk {
                old_start,
                old_lines,
                new_start,
                new_lines,
                lines: Vec::new(),
                old_no_newline: false,
                new_no_newline: false,
            });
            index += 1;
            continue;
        }
        if line.starts_with("\\ No newline at end of file") {
            if let Some(active) = hunk.as_mut()
                && let Some(previous) = active.lines.last()
            {
                if previous.kind == '+' {
                    active.new_no_newline = true;
                } else if previous.kind == ' ' {
                    active.old_no_newline = true;
                    active.new_no_newline = true;
                } else {
                    active.old_no_newline = true;
                }
            }
            index += 1;
            continue;
        }
        let is_hunk_line = hunk.is_some()
            && (line.starts_with(' ')
                || line.starts_with('+')
                || line.starts_with('-')
                || line.is_empty());
        if is_hunk_line {
            let active = hunk.as_mut().expect("hunk checked");
            if line.is_empty()
                && active.lines.len() >= active.old_lines.max(active.new_lines) as usize
                && !active.lines.is_empty()
            {
                index += 1;
                continue;
            }
            let kind = if line.is_empty() {
                ' '
            } else {
                line.chars().next().unwrap_or(' ')
            };
            active.lines.push(PatchLine {
                kind,
                text: line.get(1..).unwrap_or("").to_string(),
            });
            index += 1;
            continue;
        }
        if hunk.is_some() && line.trim().is_empty() {
            let done = hunk.take().expect("hunk checked");
            if let Some(file) = files.last_mut() {
                file.hunks.push(done);
            }
        }
        index += 1;
    }
    if let Some(done) = hunk
        && let Some(file) = files.last_mut()
    {
        file.hunks.push(done);
    }
    for file in &files {
        if file.hunks.is_empty() {
            let label = if !file.new_path.is_empty() {
                &file.new_path
            } else {
                &file.old_path
            };
            return Err(ApiError::new(
                400,
                "INVALID_ARGUMENTS",
                format!("补丁缺少有效 hunk：{label}"),
            ));
        }
        if !file.old_path.is_empty() && file.new_path.is_empty() {
            return Err(ApiError::new(
                400,
                "INVALID_ARGUMENTS",
                "不支持通过补丁删除文件，请改用显式删除流程",
            ));
        }
        for hunk in &file.hunks {
            let old_count = hunk.lines.iter().filter(|line| line.kind != '+').count() as i64;
            let new_count = hunk.lines.iter().filter(|line| line.kind != '-').count() as i64;
            if old_count != hunk.old_lines || new_count != hunk.new_lines {
                return Err(ApiError::new(
                    400,
                    "INVALID_ARGUMENTS",
                    format!(
                        "hunk 行数与头部声明不符（@@ -{},{} +{},{} @@）",
                        hunk.old_start, hunk.old_lines, hunk.new_start, hunk.new_lines
                    ),
                ));
            }
        }
    }
    if files.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "未找到可应用的补丁内容",
        ));
    }
    Ok(files)
}

fn find_hunk_position(
    source_lines: &[String],
    hunk: &Hunk,
    expected: i64,
    min_index: usize,
) -> i64 {
    let pattern: Vec<&str> = hunk
        .lines
        .iter()
        .filter(|line| line.kind != '+')
        .map(|line| line.text.as_str())
        .collect();
    if pattern.is_empty() {
        return (min_index as i64).max((source_lines.len() as i64).min(expected));
    }
    let first = pattern[0];
    let last = pattern[pattern.len() - 1];
    let start = min_index as i64;
    let limit = source_lines.len() as i64 - pattern.len() as i64;
    let mut best_pos = -1i64;
    let mut best_dist = i64::MAX;
    let mut pos = start;
    while pos <= limit {
        let offset = pos as usize;
        if source_lines[offset] == first
            && source_lines[offset + pattern.len() - 1] == last
            && (1..pattern.len().saturating_sub(1)).all(|j| source_lines[offset + j] == pattern[j])
        {
            let distance = (pos - expected).abs();
            if distance < best_dist {
                best_dist = distance;
                best_pos = pos;
            } else if distance == best_dist && best_dist > 0 {
                return -1;
            }
        }
        pos += 1;
    }
    best_pos
}

fn apply_hunks_to_text(original_text: &str, hunks: &[Hunk]) -> ApiResult<String> {
    let eol = if original_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let trailing_newline = original_text.ends_with('\n');
    let mut source: Vec<String> = if original_text.is_empty() {
        Vec::new()
    } else {
        split_js_lines(original_text)
            .into_iter()
            .map(str::to_string)
            .collect()
    };
    if trailing_newline && source.last().is_some_and(|line| line.is_empty()) {
        source.pop();
    }
    let mut output = source.clone();
    let mut offset = 0i64;
    let mut min_index = 0usize;
    for hunk in hunks {
        let expected_raw = if hunk.old_lines == 0 {
            hunk.old_start + offset
        } else if hunk.old_start == 0 {
            0
        } else {
            hunk.old_start - 1 + offset
        };
        let pos = find_hunk_position(&output, hunk, expected_raw.max(0), min_index);
        if pos < 0 {
            let context = hunk
                .lines
                .iter()
                .filter(|line| line.kind != '+')
                .take(3)
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>()
                .join(" | ");
            return Err(ApiError::new(
                409,
                "PATCH_CONFLICT",
                format!("无法匹配补丁上下文（@@ -{} @@）：{context}", hunk.old_start),
            ));
        }
        let replacement: Vec<String> = hunk
            .lines
            .iter()
            .filter(|line| line.kind != '-')
            .map(|line| line.text.clone())
            .collect();
        let removed = hunk.lines.iter().filter(|line| line.kind != '+').count();
        let start = pos as usize;
        let end = (start + removed).min(output.len());
        output.splice(start..end, replacement.iter().cloned());
        offset += replacement.len() as i64 - removed as i64;
        min_index = start + replacement.len();
    }
    let text = output.join(eol);
    let old_end = hunks
        .last()
        .map(|hunk| {
            if hunk.old_lines == 0 {
                hunk.old_start
            } else {
                hunk.old_start - 1 + hunk.old_lines
            }
        })
        .unwrap_or(0);
    let touches_end = original_text.is_empty() || old_end >= source.len() as i64;
    let want_trailing = match hunks.last() {
        Some(hunk) if hunk.new_no_newline => false,
        _ => {
            if touches_end {
                true
            } else {
                trailing_newline
            }
        }
    };
    let suffix = if want_trailing && !output.is_empty() {
        eol
    } else {
        ""
    };
    Ok(format!("{text}{suffix}"))
}

fn comparable_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text.to_string()
    }
}

fn is_real_path_inside(root_real: &Path, target_real: &Path) -> bool {
    let root = comparable_path(root_real);
    let target = comparable_path(target_real);
    if target == root {
        return true;
    }
    let prefix = if root.ends_with('/') {
        root
    } else {
        format!("{root}/")
    };
    target.starts_with(&prefix)
}

fn resolve_patch_target(root_real: &Path, rel: &str) -> ApiResult<PathBuf> {
    if rel.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "文件路径越出工作区：",
        ));
    }
    let abs = root_real.join(rel);
    if !is_real_path_inside(root_real, &abs) {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("文件路径越出工作区：{rel}"),
        ));
    }
    let mut existing = abs
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| root_real.to_path_buf());
    loop {
        match fs::canonicalize(&existing) {
            Ok(real_parent) => {
                if !is_real_path_inside(root_real, &real_parent) {
                    return Err(ApiError::new(
                        400,
                        "INVALID_ARGUMENTS",
                        format!("文件路径越出工作区：{rel}"),
                    ));
                }
                break;
            }
            Err(error) if missing_ancestor(&error) => {
                let parent = existing.parent().map(Path::to_path_buf);
                match parent {
                    Some(parent) if parent != existing => existing = parent,
                    _ => break,
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(abs)
}

fn missing_ancestor(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
        || error.raw_os_error() == Some(20)
        || error.raw_os_error() == Some(267)
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || bytes.contains(&0xff)
}

fn read_patch_target(abs: &Path, root_real: &Path, rel: &str) -> ApiResult<TargetContent> {
    let metadata = match fs::symlink_metadata(abs) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(TargetContent {
                exists: false,
                bytes: Vec::new(),
            });
        }
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("不支持通过补丁修改符号链接：{rel}"),
        ));
    }
    if !metadata.is_file() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("补丁目标不是文件：{rel}"),
        ));
    }
    if metadata.len() > MAX_FILE_BYTES as u64 {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("补丁目标文件超过单文件 2 MB 上限：{rel}"),
        ));
    }
    if let Ok(real) = fs::canonicalize(abs)
        && !is_real_path_inside(root_real, &real)
    {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("文件路径越出工作区：{rel}"),
        ));
    }
    let bytes = fs::read(abs)?;
    Ok(TargetContent {
        exists: true,
        bytes,
    })
}

fn write_file_atomic(
    target: &Path,
    content: &[u8],
    permissions: Option<fs::Permissions>,
) -> ApiResult<()> {
    let dir = target.parent().unwrap_or(Path::new("."));
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temporary = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| -> io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        if let Some(permissions) = permissions {
            let _ = file.set_permissions(permissions);
        }
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        let mut last_error = None;
        for attempt in 0..5u32 {
            match fs::rename(&temporary, target) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    last_error = Some(error);
                    if attempt < 4 {
                        std::thread::sleep(Duration::from_millis(10 * u64::from(attempt + 1)));
                    }
                }
            }
        }
        Err(last_error.unwrap_or_else(|| io::Error::other("rename failed")))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(ApiError::from)
}

fn apply_unified_patch(root: &Path, diff: &str, dry_run: bool) -> ApiResult<Value> {
    let resolved_root = root.to_string_lossy().to_string();
    let root_real = fs::canonicalize(root).map_err(|_| {
        ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            format!("工作区不存在：{resolved_root}"),
        )
    })?;
    let files = parse_unified_diff(diff)?;
    let mut results: Vec<Value> = Vec::new();
    let mut writes: Vec<PlannedWrite> = Vec::new();
    for file_patch in &files {
        let rel = if !file_patch.new_path.is_empty() {
            file_patch.new_path.clone()
        } else {
            file_patch.old_path.clone()
        };
        let abs = resolve_patch_target(&root_real, &rel)?;
        let target = read_patch_target(&abs, &root_real, &rel)?;
        if !target.exists && !file_patch.old_path.is_empty() {
            return Err(ApiError::new(
                409,
                "PATCH_CONFLICT",
                format!("补丁目标文件不存在：{rel}"),
            ));
        }
        if target.exists && file_patch.old_path.is_empty() {
            return Err(ApiError::new(
                409,
                "PATCH_CONFLICT",
                format!("补丁目标文件已存在：{rel}"),
            ));
        }
        if target.exists
            && (looks_binary(&target.bytes) || std::str::from_utf8(&target.bytes).is_err())
        {
            return Err(ApiError::new(
                400,
                "INVALID_ARGUMENTS",
                format!("二进制或非 UTF-8 文件不支持应用补丁：{rel}"),
            ));
        }
        let bom = target.exists && target.bytes.starts_with(&UTF8_BOM);
        let original = if target.exists {
            let payload = if bom {
                &target.bytes[UTF8_BOM.len()..]
            } else {
                &target.bytes[..]
            };
            String::from_utf8(payload.to_vec()).unwrap_or_default()
        } else {
            String::new()
        };
        let next_text = apply_hunks_to_text(&original, &file_patch.hunks)?;
        let mut next_bytes = Vec::with_capacity(next_text.len() + 3);
        if bom {
            next_bytes.extend_from_slice(&UTF8_BOM);
        }
        next_bytes.extend_from_slice(next_text.as_bytes());
        if next_bytes.len() > MAX_FILE_BYTES {
            return Err(ApiError::new(
                400,
                "INVALID_ARGUMENTS",
                format!("补丁结果超过单文件 2 MB 上限：{rel}"),
            ));
        }
        let added: u64 = file_patch
            .hunks
            .iter()
            .map(|hunk| hunk.lines.iter().filter(|line| line.kind == '+').count() as u64)
            .sum();
        let removed: u64 = file_patch
            .hunks
            .iter()
            .map(|hunk| hunk.lines.iter().filter(|line| line.kind == '-').count() as u64)
            .sum();
        let mut preview: Vec<String> = Vec::new();
        for hunk in file_patch.hunks.iter().take(6) {
            for line in hunk.lines.iter().take(12) {
                if line.kind != ' ' {
                    let text = format!("{}{}", line.kind, line.text);
                    preview.push(text.chars().take(160).collect());
                }
                if preview.len() >= 30 {
                    break;
                }
            }
            if preview.len() >= 30 {
                break;
            }
        }
        preview.truncate(30);
        let sha256 = format!("{:x}", Sha256::digest(&next_bytes));
        results.push(json!({
            "file": rel,
            "created": !target.exists,
            "changed": original != next_text,
            "hunks": file_patch.hunks.len(),
            "added": added,
            "removed": removed,
            "sha256": sha256,
            "preview": preview,
        }));
        writes.push(PlannedWrite {
            abs,
            rel,
            next_bytes,
            original_bytes: target.bytes,
            exists: target.exists,
        });
    }
    if !dry_run {
        let mut applied: Vec<usize> = Vec::new();
        let mut failure: Option<ApiError> = None;
        for (index, item) in writes.iter().enumerate() {
            let attempt = (|| -> ApiResult<()> {
                let abs = resolve_patch_target(&root_real, &item.rel)?;
                let current = read_patch_target(&abs, &root_real, &item.rel)?;
                if !item.exists && current.exists {
                    return Err(ApiError::new(
                        409,
                        "PATCH_CONFLICT",
                        format!("补丁目标文件在应用前已被创建：{}", item.rel),
                    ));
                }
                if item.exists && (!current.exists || current.bytes != item.original_bytes) {
                    return Err(ApiError::new(
                        409,
                        "PATCH_CONFLICT",
                        format!("补丁目标文件在应用前已被修改：{}", item.rel),
                    ));
                }
                let permissions = if item.exists {
                    fs::metadata(&abs).ok().map(|meta| meta.permissions())
                } else {
                    None
                };
                write_file_atomic(&abs, &item.next_bytes, permissions)
            })();
            match attempt {
                Ok(()) => applied.push(index),
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        if let Some(mut error) = failure {
            let mut rollback_skipped = Vec::new();
            for index in applied.into_iter().rev() {
                let item = &writes[index];
                let current = fs::read(&item.abs);
                let unchanged = match &current {
                    Ok(bytes) => bytes.as_slice() == item.next_bytes.as_slice(),
                    Err(_) => false,
                };
                if !unchanged {
                    rollback_skipped.push(item.rel.clone());
                    continue;
                }
                if item.exists {
                    let permissions = fs::metadata(&item.abs).ok().map(|meta| meta.permissions());
                    let _ = write_file_atomic(&item.abs, &item.original_bytes, permissions);
                } else {
                    let _ = fs::remove_file(&item.abs);
                }
            }
            if !rollback_skipped.is_empty() {
                let message = error.body.error.clone();
                error.body.error = format!(
                    "{message}；以下文件已被并发修改，未回滚：{}",
                    rollback_skipped.join("、")
                );
                error.body.details = Some(json!({"rollbackSkipped": rollback_skipped}));
            }
            return Err(error);
        }
    }
    Ok(json!({
        "ok": true,
        "dryRun": dry_run,
        "root": resolved_root,
        "files": results,
    }))
}

fn number_value(value: Option<&Value>) -> Option<f64> {
    let parsed = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        Value::Bool(value) => f64::from(u8::from(*value)),
        Value::Null => 0.0,
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}

pub(crate) async fn handle(state: &AppState, method: &Method, body: &Value) -> ApiResult<Value> {
    if *method != Method::POST {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let raw_path = body
        .get("path")
        .filter(|value| js_truthy(value))
        .and_then(|value| js_string(Some(value)))
        .unwrap_or_default();
    let root = agentsplit_projects::resolve_directory(&raw_path, &state.config.cwd)?;
    let diff = match body.get("diff") {
        Some(Value::String(text)) if !text.trim().is_empty() => text.clone(),
        _ => {
            return Err(ApiError::new(400, "INVALID_ARGUMENTS", "diff 不能为空"));
        }
    };
    let dry_run = body.get("dryRun") == Some(&Value::Bool(true));
    let root_key = {
        let text = root.to_string_lossy().to_string();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let lock = {
        let mut locks = state.repository_locks.lock().unwrap();
        locks.entry(PathBuf::from(root_key)).or_default().clone()
    };
    let _guard = lock.lock().await;
    let task_root = root.clone();
    let mut result =
        tokio::task::spawn_blocking(move || apply_unified_patch(&task_root, &diff, dry_run))
            .await??;
    if !dry_run {
        let changed: Vec<String> = result["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["changed"] == true)
            .filter_map(|item| item["file"].as_str().map(str::to_string))
            .collect();
        let timeout_ms = number_value(body.get("diagnosticsTimeoutMs"))
            .filter(|value| *value != 0.0)
            .unwrap_or(12_000.0);
        let diagnostics = crate::diagnostics::after_write(&root, changed, Some(timeout_ms)).await;
        if let Some(object) = result.as_object_mut() {
            object.insert("diagnostics".into(), diagnostics);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_paths_and_rejects_escapes() {
        assert_eq!(clean_patch_path("a/src/main.rs").unwrap(), "src/main.rs");
        assert_eq!(clean_patch_path("b/src\\main.rs").unwrap(), "src/main.rs");
        assert_eq!(clean_patch_path("/dev/null").unwrap(), "");
        assert_eq!(clean_patch_path("\"a/x.txt\"").unwrap(), "x.txt");
        for rejected in ["/etc/passwd", "C:/x", "../x", "a/../b", "a/..", "."] {
            let error = clean_patch_path(rejected).unwrap_err();
            assert_eq!(error.status.as_u16(), 400, "{rejected}");
            assert_eq!(error.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        }
        let nul = clean_patch_path("a\0b").unwrap_err();
        assert_eq!(nul.body.error, "补丁路径包含非法字符");
    }

    #[test]
    fn parses_and_applies_hunks() {
        let diff = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n";
        let files = parse_unified_diff(diff).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].old_path, "src/a.txt");
        assert_eq!(files[0].new_path, "src/a.txt");
        assert_eq!(files[0].hunks.len(), 1);
        let next = apply_hunks_to_text("one\ntwo\nthree\n", &files[0].hunks).unwrap();
        assert_eq!(next, "one\nTWO\nthree\n");

        let conflict = apply_hunks_to_text("one\nother\nthree\n", &files[0].hunks).unwrap_err();
        assert_eq!(conflict.status.as_u16(), 409);
        assert_eq!(conflict.body.code.as_deref(), Some("PATCH_CONFLICT"));

        let create =
            parse_unified_diff("--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n").unwrap();
        let created = apply_hunks_to_text("", &create[0].hunks).unwrap();
        assert_eq!(created, "a\nb\n");

        let newline = parse_unified_diff("--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n").unwrap();
        let trimmed = apply_hunks_to_text("old", &newline[0].hunks).unwrap();
        assert_eq!(trimmed, "new");

        let crlf =
            parse_unified_diff("--- a/x.txt\n+++ b/x.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n").unwrap();
        let kept = apply_hunks_to_text("a\r\nb\r\n", &crlf[0].hunks).unwrap();
        assert_eq!(kept, "a\r\nc\r\n");

        for invalid in [
            "",
            "--- a/x\n@@ -1 +1 @@\n-a\n+b\n",
            "--- a/x\n+++ b/x\n@@ bad @@\n-a\n+b\n",
            "--- a/x\n+++ b/x\n@@ -1,2 +1 @@\n-a\n+b\n",
            "--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n",
            "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n--- a/y\n",
            "Binary files a/x and b/x differ\n",
        ] {
            let error = parse_unified_diff(invalid).unwrap_err();
            assert_eq!(error.status.as_u16(), 400, "{invalid}");
            assert_eq!(error.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
        }
    }

    #[test]
    fn applies_patch_atomically_with_dry_run_and_conflicts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.txt"), "one\ntwo\nthree\n").unwrap();
        let diff = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1 @@\n+fresh\n";

        let preview = apply_unified_patch(&root, diff, true).unwrap();
        assert_eq!(preview["ok"], true);
        assert_eq!(preview["dryRun"], true);
        assert_eq!(preview["files"].as_array().unwrap().len(), 2);
        assert_eq!(preview["files"][0]["changed"], true);
        assert_eq!(preview["files"][0]["added"], 1);
        assert_eq!(preview["files"][0]["removed"], 1);
        assert_eq!(preview["files"][1]["created"], true);
        assert_eq!(
            fs::read_to_string(root.join("src/a.txt")).unwrap(),
            "one\ntwo\nthree\n"
        );
        assert!(!root.join("src/new.txt").exists());

        let applied = apply_unified_patch(&root, diff, false).unwrap();
        assert_eq!(applied["dryRun"], false);
        assert_eq!(
            fs::read_to_string(root.join("src/a.txt")).unwrap(),
            "one\nTWO\nthree\n"
        );
        assert_eq!(
            fs::read_to_string(root.join("src/new.txt")).unwrap(),
            "fresh\n"
        );

        let stale = apply_unified_patch(&root, diff, false).unwrap_err();
        assert_eq!(stale.status.as_u16(), 409);
        assert_eq!(stale.body.code.as_deref(), Some("PATCH_CONFLICT"));

        fs::write(root.join("binary.txt"), [0u8, 1, 2]).unwrap();
        let binary = apply_unified_patch(
            &root,
            "--- a/binary.txt\n+++ b/binary.txt\n@@ -1 +1 @@\n-a\n+b\n",
            true,
        )
        .unwrap_err();
        assert_eq!(binary.status.as_u16(), 400);
        assert_eq!(binary.body.code.as_deref(), Some("INVALID_ARGUMENTS"));
    }
}
