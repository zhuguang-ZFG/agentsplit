//! Save base64 PNG clipboard images into a private temporary directory.
use crate::{
    ApiError, ApiResult, AppState,
    session_usage::resolve_path,
    task_execution::{js_string, js_truthy},
};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

const PNG_SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILE_AGE_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

static DATA_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^data:([^;,]+)?(;base64)?,(.*)$").expect("data url pattern"));
static BASE64_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9+/]+={0,2}$").expect("base64 pattern"));
static PASTE_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^paste-.*\.png$").expect("paste name pattern"));

#[cfg(unix)]
fn current_uid() -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    let probe = std::env::temp_dir().join(format!(".agentsplit-uid-{}", std::process::id()));
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .ok()?;
    let uid = file.metadata().ok().map(|metadata| metadata.uid());
    drop(file);
    let _ = fs::remove_file(&probe);
    uid
}

#[cfg(not(unix))]
fn current_uid() -> Option<u32> {
    None
}

fn env_var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

pub(crate) fn clipboard_image_dir(env: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    if let Some(dir) = env("AGENTSPLIT_PASTE_DIR") {
        return resolve_path(Path::new(&dir));
    }
    let uid = current_uid();
    let name = if !cfg!(windows) && uid.is_some() {
        format!("agentsplit-paste-{}", uid.unwrap_or(0))
    } else {
        "agentsplit-paste".to_string()
    };
    std::env::temp_dir().join(name)
}

fn ensure_private_dir(target: &Path) -> ApiResult<()> {
    if let Err(error) = fs::create_dir_all(target) {
        return Err(ApiError::new(
            500,
            "PASTE_DIR_FAILED",
            format!("无法创建图片目录：{error}"),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let Some(uid) = current_uid() else {
            return Ok(());
        };
        let display = target.to_string_lossy();
        let metadata = match fs::symlink_metadata(target) {
            Ok(metadata) => metadata,
            Err(_) => {
                return Err(ApiError::new(
                    500,
                    "PASTE_DIR_UNSAFE",
                    format!("图片目录不是普通目录：{display}"),
                ));
            }
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(ApiError::new(
                500,
                "PASTE_DIR_UNSAFE",
                format!("图片目录不是普通目录：{display}"),
            ));
        }
        if metadata.uid() != uid {
            return Err(ApiError::new(
                500,
                "PASTE_DIR_UNSAFE",
                format!("图片目录属于其他用户，拒绝写入：{display}"),
            ));
        }
        if metadata.mode() & 0o077 != 0 {
            let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o700));
        }
    }
    Ok(())
}

fn decode_base64(raw: &str) -> Vec<u8> {
    let mut output = Vec::new();
    let mut bits: u32 = 0;
    let mut bit_count: u32 = 0;
    for byte in raw.bytes() {
        if byte == b'=' {
            break;
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        bit_count += 6;
        if bit_count >= 8 {
            bit_count -= 8;
            output.push(((bits >> bit_count) & 0xff) as u8);
        }
    }
    output
}

fn stamp_from_ms(now_ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now_ms)
        .unwrap_or_else(chrono::Utc::now)
        .format("%Y%m%d%H%M%S%3f")
        .to_string()
}

fn mtime_ms(metadata: &fs::Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn save_clipboard_image(
    input: &str,
    env: &dyn Fn(&str) -> Option<String>,
    dir: Option<&Path>,
    now_ms: i64,
) -> ApiResult<Value> {
    let mut raw = input.trim().to_string();
    if raw.is_empty() {
        return Err(ApiError::new(400, "INVALID_IMAGE", "缺少图片数据"));
    }
    if let Some(captures) = DATA_URL_RE.captures(&raw) {
        let has_base64 = captures
            .get(2)
            .is_some_and(|value| !value.as_str().is_empty());
        if !has_base64 {
            return Err(ApiError::new(
                400,
                "INVALID_IMAGE",
                "仅支持 base64 图片数据",
            ));
        }
        raw = captures
            .get(3)
            .map(|value| value.as_str().to_string())
            .unwrap_or_default();
    }
    raw.retain(|ch| !ch.is_whitespace());
    if raw.is_empty() || !BASE64_RE.is_match(&raw) {
        return Err(ApiError::new(
            400,
            "INVALID_IMAGE",
            "图片数据不是有效的 base64",
        ));
    }
    let buffer = decode_base64(&raw);
    if buffer.is_empty() {
        return Err(ApiError::new(400, "INVALID_IMAGE", "图片数据为空"));
    }
    if buffer.len() > MAX_IMAGE_BYTES {
        let size_mb = buffer.len() as f64 / 1024.0 / 1024.0;
        let limit_mb = MAX_IMAGE_BYTES as f64 / 1024.0 / 1024.0;
        return Err(ApiError::new(
            413,
            "IMAGE_TOO_LARGE",
            format!("图片过大（{size_mb:.1} MB），上限 {limit_mb:.0} MB"),
        ));
    }
    if !buffer.starts_with(&PNG_SIGNATURE) {
        return Err(ApiError::new(
            400,
            "INVALID_IMAGE",
            "仅支持 PNG 图片（截图默认格式）",
        ));
    }
    let target_dir = match dir {
        Some(dir) => resolve_path(dir),
        None => clipboard_image_dir(env),
    };
    ensure_private_dir(&target_dir)?;
    let stamp = stamp_from_ms(now_ms);
    let nonce: String = uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(6)
        .collect();
    let target = target_dir.join(format!("paste-{stamp}-{nonce}.png"));
    let write = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&target)?;
        file.write_all(&buffer)?;
        Ok(())
    })();
    if let Err(error) = write {
        return Err(ApiError::new(
            500,
            "PASTE_WRITE_FAILED",
            format!("无法保存图片：{error}"),
        ));
    }
    if let Ok(entries) = fs::read_dir(&target_dir) {
        for entry in entries.flatten().take(200) {
            let name = entry.file_name().to_string_lossy().to_string();
            if !PASTE_NAME_RE.is_match(&name) {
                continue;
            }
            let full = entry.path();
            let Ok(metadata) = fs::metadata(&full) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            if now_ms as f64 - mtime_ms(&metadata) > MAX_FILE_AGE_MS {
                let _ = fs::remove_file(&full);
            }
        }
    }
    Ok(json!({
        "path": target.to_string_lossy(),
        "bytes": buffer.len(),
    }))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) async fn handle(_state: &AppState, method: &Method, body: &Value) -> ApiResult<Value> {
    if *method != Method::POST {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let input = ["dataUrl", "base64", "pngBase64"]
        .iter()
        .find_map(|key| {
            body.get(*key)
                .filter(|value| js_truthy(value))
                .and_then(|value| js_string(Some(value)))
        })
        .unwrap_or_default();
    let now = now_ms();
    tokio::task::spawn_blocking(move || save_clipboard_image(&input, &env_var, None, now)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(value: Option<&str>) -> impl Fn(&str) -> Option<String> + '_ {
        let value = value.map(str::to_string);
        move |name| {
            if name == "AGENTSPLIT_PASTE_DIR" {
                value.clone()
            } else {
                None
            }
        }
    }

    fn png_data_url(payload: &[u8]) -> String {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(payload);
        let mut encoded = String::new();
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
            let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
            encoded.push(TABLE[(b0 >> 2) as usize] as char);
            encoded.push(TABLE[(((b0 & 3) << 4) | (b1 >> 4)) as usize] as char);
            if chunk.len() > 1 {
                encoded.push(TABLE[(((b1 & 15) << 2) | (b2 >> 6)) as usize] as char);
            } else {
                encoded.push('=');
            }
            if chunk.len() > 2 {
                encoded.push(TABLE[(b2 & 63) as usize] as char);
            } else {
                encoded.push('=');
            }
        }
        format!("data:image/png;base64,{encoded}")
    }

    #[test]
    fn decodes_png_and_rejects_invalid_input() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("explicit");
        let env_fn = env(None);
        let now = 1_760_000_000_000i64;

        let saved =
            save_clipboard_image(&png_data_url(b"hello"), &env_fn, Some(&dir), now).unwrap();
        let path_text = saved["path"].as_str().unwrap();
        assert!(path_text.ends_with(".png"), "{path_text}");
        assert_eq!(saved["bytes"], 13);
        assert_eq!(fs::read(path_text).unwrap(), {
            let mut expected = PNG_SIGNATURE.to_vec();
            expected.extend_from_slice(b"hello");
            expected
        });
        assert!(path_text.contains("explicit"));

        let raw_base64 = {
            let data = png_data_url(b"raw");
            data.split_once(',').unwrap().1.to_string()
        };
        let with_spaces = format!("data:image/png;base64,\n  {raw_base64}  \n");
        let saved_raw = save_clipboard_image(&with_spaces, &env_fn, Some(&dir), now).unwrap();
        assert_eq!(saved_raw["bytes"], PNG_SIGNATURE.len() + 3);

        // AGENTSPLIT_PASTE_DIR provides the directory when no explicit dir is passed.
        let env_dir = temp.path().join("from-env");
        let env_dir_text = env_dir.to_string_lossy().to_string();
        let env_fn = env(Some(env_dir_text.as_str()));
        let saved_env = save_clipboard_image(&raw_base64, &env_fn, None, now).unwrap();
        assert!(saved_env["path"].as_str().unwrap().contains("from-env"));

        for (input, status, code) in [
            ("", 400, "INVALID_IMAGE"),
            ("data:image/png,abc", 400, "INVALID_IMAGE"),
            ("%%%notbase64", 400, "INVALID_IMAGE"),
            ("QUJD", 400, "INVALID_IMAGE"),
        ] {
            let error = save_clipboard_image(input, &env_fn, Some(&dir), now).unwrap_err();
            assert_eq!(error.status.as_u16(), status, "{input}");
            assert_eq!(error.body.code.as_deref(), Some(code), "{input}");
        }

        let big = vec![0u8; MAX_IMAGE_BYTES + 1];
        let mut big_bytes = PNG_SIGNATURE.to_vec();
        big_bytes.extend_from_slice(&big[..MAX_IMAGE_BYTES]);
        let encoded = {
            let data = png_data_url(&big_bytes[PNG_SIGNATURE.len()..]);
            data.split_once(',').unwrap().1.to_string()
        };
        let error = save_clipboard_image(&encoded, &env_fn, Some(&dir), now).unwrap_err();
        assert_eq!(error.status.as_u16(), 413);
        assert_eq!(error.body.code.as_deref(), Some("IMAGE_TOO_LARGE"));
    }

    #[test]
    fn rejects_non_png_and_non_directory_target() {
        let temp = tempfile::tempdir().unwrap();
        let env_fn = env(None);
        let dir = temp.path().join("dir");
        let not_png = {
            let data = b"GIF89a".to_vec();
            let mut bytes = Vec::new();
            const TABLE: &[u8; 64] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            for chunk in data.chunks(3) {
                let b0 = chunk[0] as u32;
                let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
                let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
                bytes.push(TABLE[(b0 >> 2) as usize]);
                bytes.push(TABLE[(((b0 & 3) << 4) | (b1 >> 4)) as usize]);
                bytes.push(if chunk.len() > 1 {
                    TABLE[(((b1 & 15) << 2) | (b2 >> 6)) as usize]
                } else {
                    b'='
                });
                bytes.push(if chunk.len() > 2 {
                    TABLE[(b2 & 63) as usize]
                } else {
                    b'='
                });
            }
            String::from_utf8(bytes).unwrap()
        };
        let error = save_clipboard_image(&not_png, &env_fn, Some(&dir), 1).unwrap_err();
        assert_eq!(error.body.code.as_deref(), Some("INVALID_IMAGE"));

        // A regular file at the target directory path fails with PASTE_DIR_FAILED.
        let file_target = temp.path().join("file-target");
        fs::write(&file_target, b"x").unwrap();
        let error =
            save_clipboard_image(&png_data_url(b"x"), &env_fn, Some(&file_target), 1).unwrap_err();
        assert_eq!(error.status.as_u16(), 500);
        assert_eq!(error.body.code.as_deref(), Some("PASTE_DIR_FAILED"));
    }
}
