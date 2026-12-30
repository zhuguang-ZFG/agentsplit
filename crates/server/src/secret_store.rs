//! Secret vault: encrypted-at-rest storage, references and status reporting.
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    fs,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

const VAULT_VERSION: u64 = 1;
const VAULT_FILE: &str = "secrets.vault.json";
const KEY_FILE: &str = ".secret-store.key";
const DPAPI_ENTROPY: &str = "AgentSplit.SecretStore.v1";
const MAX_VAULT_BYTES: u64 = 4 * 1024 * 1024;
const REF_PREFIX: &str = "vault:";
static ENTRY_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("vault entry id pattern"));
static BASE64_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9+/]+={0,2}$").expect("base64 pattern"));
static MUTATION_LOCKS: LazyLock<std::sync::Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn vault_error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, bytes);
    digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(crate) fn secret_ref_for(name: &str) -> String {
    format!("{REF_PREFIX}{}", sha256_hex(name.as_bytes()))
}

pub(crate) fn is_secret_ref(value: &str) -> bool {
    value.starts_with(REF_PREFIX)
}

fn key_file(home: &Path) -> PathBuf {
    home.join(KEY_FILE)
}

pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 63) as usize] as char);
        out.push(TABLE[((triple >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub(crate) fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let trimmed = text.trim();
    if trimmed.is_empty() || !trimmed.len().is_multiple_of(4) {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let value = |ch: u8| -> Option<u8> {
        match ch {
            b'A'..=b'Z' => Some(ch - b'A'),
            b'a'..=b'z' => Some(ch - b'a' + 26),
            b'0'..=b'9' => Some(ch - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index == bytes.len() / 4 - 1;
        let pad = chunk.iter().filter(|byte| **byte == b'=').count();
        if pad > 2 || (!last && pad > 0) {
            return None;
        }
        let a = value(chunk[0])? as u32;
        let b = value(chunk[1])? as u32;
        let c = if chunk[2] == b'=' {
            0
        } else {
            value(chunk[2])? as u32
        };
        let d = if chunk[3] == b'=' {
            0
        } else {
            value(chunk[3])? as u32
        };
        if pad == 2 && chunk[2] != b'=' || pad == 1 && chunk[3] != b'=' {
            return None;
        }
        let triple = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((triple >> 16) & 255) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 255) as u8);
        }
        if pad < 1 {
            out.push((triple & 255) as u8);
        }
    }
    Some(out)
}

pub(crate) fn vault_file(home: &Path) -> PathBuf {
    home.join(VAULT_FILE)
}

fn protection_name() -> &'static str {
    if cfg!(windows) {
        "windows-dpapi"
    } else {
        "aes-256-gcm-file-key"
    }
}

fn read_vault(home: &Path) -> Result<Value, String> {
    let file = vault_file(home);
    let metadata = match fs::metadata(&file) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"version": VAULT_VERSION, "entries": {}}));
        }
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_file() || metadata.len() > MAX_VAULT_BYTES {
        return Err("密钥库文件过大或类型异常".to_string());
    }
    let text = fs::read_to_string(&file).map_err(|error| error.to_string())?;
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| "密钥库 JSON 已损坏".to_string())?;
    let Some(object) = parsed.as_object() else {
        return Err("密钥库格式无效".to_string());
    };
    if object.get("version").and_then(Value::as_u64) != Some(VAULT_VERSION) {
        return Err("密钥库格式无效".to_string());
    }
    let Some(entries) = object.get("entries").and_then(Value::as_object) else {
        return Err("密钥库格式无效".to_string());
    };
    let mut cleaned = Map::new();
    for (id, entry) in entries {
        if !ENTRY_ID_RE.is_match(id) {
            continue;
        }
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let protection = entry
            .get("protection")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !matches!(protection, "windows-dpapi" | "aes-256-gcm-file-key") {
            continue;
        }
        let Some(ciphertext) = entry.get("ciphertext").and_then(Value::as_str) else {
            continue;
        };
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(|name| name.chars().take(120).collect::<String>())
            .unwrap_or_default();
        let updated_at = entry
            .get("updatedAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        cleaned.insert(
            id.clone(),
            json!({
                "protection": protection,
                "ciphertext": ciphertext,
                "name": name,
                "updatedAt": updated_at,
            }),
        );
    }
    Ok(json!({"version": VAULT_VERSION, "entries": cleaned}))
}

fn write_atomic_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "vault".to_string());
    let mut temporary = None;
    for _ in 0..16 {
        let random = uuid::Uuid::new_v4().simple().to_string();
        let candidate = parent.join(format!(".{file_name}.{random}.tmp"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(mode);
        }
        match options.open(&candidate) {
            Ok(mut file) => {
                file.write_all(bytes).map_err(|error| error.to_string())?;
                file.flush().map_err(|error| error.to_string())?;
                temporary = Some(candidate);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    let Some(temporary) = temporary else {
        return Err("无法创建临时文件".to_string());
    };
    #[cfg(windows)]
    let _ = mode;
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        error.to_string()
    })
}

fn read_or_create_key(home: &Path) -> ApiResult<[u8; 32]> {
    let file = key_file(home);
    match fs::read(&file) {
        Ok(raw) if raw.len() == 32 => {
            let mut key = [0u8; 32];
            key.copy_from_slice(&raw);
            return Ok(key);
        }
        Ok(_) => {
            return Err(vault_error(500, "SECRET_STORE_CORRUPT", "本地密钥文件损坏"));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(vault_error(
                500,
                "SECRET_STORE_KEY_FAILED",
                format!("无法读取本地密钥文件：{error}"),
            ));
        }
    }
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            vault_error(
                500,
                "SECRET_STORE_KEY_FAILED",
                format!("无法创建本地密钥文件：{error}"),
            )
        })?;
    }
    let mut key = [0u8; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| vault_error(500, "SECRET_STORE_KEY_FAILED", "无法生成随机密钥"))?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&file) {
        Ok(mut handle) => {
            handle.write_all(&key).map_err(|error| {
                vault_error(
                    500,
                    "SECRET_STORE_KEY_FAILED",
                    format!("无法创建本地密钥文件：{error}"),
                )
            })?;
            Ok(key)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let raw = fs::read(&file).map_err(|error| {
                vault_error(
                    500,
                    "SECRET_STORE_KEY_FAILED",
                    format!("无法读取本地密钥文件：{error}"),
                )
            })?;
            if raw.len() == 32 {
                let mut existing = [0u8; 32];
                existing.copy_from_slice(&raw);
                Ok(existing)
            } else {
                Err(vault_error(500, "SECRET_STORE_CORRUPT", "本地密钥文件损坏"))
            }
        }
        Err(error) => Err(vault_error(
            500,
            "SECRET_STORE_KEY_FAILED",
            format!("无法创建本地密钥文件：{error}"),
        )),
    }
}

fn aes_encrypt(key: &[u8; 32], plain: &str) -> ApiResult<String> {
    let unbound = UnboundKey::new(&AES_256_GCM, key)
        .map_err(|_| vault_error(500, "SECRET_STORE_ERROR", "无法初始化 AES-256-GCM"))?;
    let sealing = LessSafeKey::new(unbound);
    let mut iv = [0u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| vault_error(500, "SECRET_STORE_ERROR", "无法生成随机 IV"))?;
    let mut data = plain.as_bytes().to_vec();
    let tag = sealing
        .seal_in_place_separate_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut data)
        .map_err(|_| vault_error(500, "SECRET_STORE_ERROR", "AES-256-GCM 加密失败"))?;
    let mut combined = Vec::with_capacity(12 + 16 + data.len());
    combined.extend_from_slice(&iv);
    combined.extend_from_slice(tag.as_ref());
    combined.extend_from_slice(&data);
    Ok(encode_base64(&combined))
}

fn aes_decrypt(key: &[u8; 32], ciphertext: &str) -> ApiResult<String> {
    let raw = decode_base64(ciphertext)
        .ok_or_else(|| vault_error(500, "SECRET_STORE_CORRUPT", "密钥条目损坏"))?;
    if raw.len() < 29 {
        return Err(vault_error(500, "SECRET_STORE_CORRUPT", "密钥条目损坏"));
    }
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&raw[..12]);
    let tag = &raw[12..28];
    let data = &raw[28..];
    let mut combined = Vec::with_capacity(data.len() + tag.len());
    combined.extend_from_slice(data);
    combined.extend_from_slice(tag);
    let unbound = UnboundKey::new(&AES_256_GCM, key)
        .map_err(|_| vault_error(500, "SECRET_STORE_ERROR", "无法初始化 AES-256-GCM"))?;
    let opening = LessSafeKey::new(unbound);
    let plain = opening
        .open_in_place(
            Nonce::assume_unique_for_key(iv),
            Aad::empty(),
            &mut combined,
        )
        .map_err(|_| vault_error(500, "SECRET_STORE_CORRUPT", "密钥条目无法解密"))?;
    String::from_utf8(plain.to_vec())
        .map_err(|_| vault_error(500, "SECRET_STORE_CORRUPT", "密钥条目不是有效文本"))
}

fn powershell_path() -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:/Windows".to_string());
    PathBuf::from(root)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

async fn dpapi(input_base64: &str, action: &str) -> ApiResult<String> {
    if !cfg!(windows) {
        return Err(vault_error(
            503,
            "SECRET_STORE_UNAVAILABLE",
            "Windows DPAPI unavailable",
        ));
    }
    let script = format!(
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $entropy = [Text.Encoding]::UTF8.GetBytes('{DPAPI_ENTROPY}'); $result = [Security.Cryptography.ProtectedData]::{action}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))"
    );
    let executable = powershell_path();
    let args: Vec<String> = vec![
        "-NoLogo".into(),
        "-NoProfile".into(),
        "-NonInteractive".into(),
        "-Command".into(),
        script,
    ];
    let captured = crate::process::capture(
        &executable.to_string_lossy(),
        &args,
        Path::new("."),
        Some(input_base64),
        15,
    )
    .await;
    let text = match captured {
        Ok(value) if value.code == 0 => value.stdout.trim().to_string(),
        _ => {
            return Err(vault_error(
                500,
                "SECRET_STORE_DPAPI_FAILED",
                "Windows DPAPI 操作失败",
            ));
        }
    };
    if text.is_empty() || !BASE64_RE.is_match(&text) {
        return Err(vault_error(
            500,
            "SECRET_STORE_DPAPI_FAILED",
            "Windows DPAPI 操作失败",
        ));
    }
    Ok(text)
}

async fn encrypt_value(home: &Path, value: &str) -> ApiResult<(String, String)> {
    if cfg!(windows) {
        let input = encode_base64(value.as_bytes());
        if let Ok(ciphertext) = dpapi(&input, "Protect").await {
            return Ok(("windows-dpapi".to_string(), ciphertext));
        }
    }
    let key = read_or_create_key(home)?;
    let ciphertext = aes_encrypt(&key, value)?;
    Ok(("aes-256-gcm-file-key".to_string(), ciphertext))
}

async fn decrypt_entry(home: &Path, entry: &Value) -> ApiResult<String> {
    let protection = entry
        .get("protection")
        .and_then(Value::as_str)
        .unwrap_or("");
    let ciphertext = entry
        .get("ciphertext")
        .and_then(Value::as_str)
        .unwrap_or("");
    match protection {
        "windows-dpapi" => {
            let out = dpapi(ciphertext, "Unprotect").await?;
            let bytes = decode_base64(&out)
                .ok_or_else(|| vault_error(500, "SECRET_STORE_CORRUPT", "密钥条目损坏"))?;
            String::from_utf8(bytes)
                .map_err(|_| vault_error(500, "SECRET_STORE_CORRUPT", "密钥条目不是有效文本"))
        }
        "aes-256-gcm-file-key" => {
            let key = read_or_create_key(home)?;
            aes_decrypt(&key, ciphertext)
        }
        _ => Err(vault_error(500, "SECRET_STORE_CORRUPT", "不支持的保护类型")),
    }
}

fn read_vault_entries(home: &Path) -> ApiResult<Map<String, Value>> {
    read_vault(home)
        .map_err(|error| vault_error(500, "SECRET_STORE_CORRUPT", error))?
        .get("entries")
        .and_then(Value::as_object)
        .cloned()
        .ok_or_else(|| vault_error(500, "SECRET_STORE_CORRUPT", "密钥库格式无效"))
}

fn write_vault_entries(home: &Path, entries: &Map<String, Value>) -> ApiResult<()> {
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({"version": VAULT_VERSION, "entries": entries}))
            .unwrap_or_default()
    );
    write_atomic_mode(&vault_file(home), text.as_bytes(), 0o600)
        .map_err(|error| vault_error(500, "SECRET_STORE_ERROR", error))
}

fn file_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut locks = MUTATION_LOCKS
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    locks
        .entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

async fn with_file_lock<T, F, Fut>(path: &Path, operation: F) -> T
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = T>,
{
    let lock = file_lock(path);
    let guard = lock.lock().await;
    let result = operation().await;
    drop(guard);
    result
}

pub(crate) async fn store_secret(home: &Path, name: &str, value: &str) -> ApiResult<String> {
    let reference = secret_ref_for(name);
    let id = reference.trim_start_matches(REF_PREFIX).to_string();
    let file = vault_file(home);
    let (protection, ciphertext) = encrypt_value(home, value).await?;
    let home_path = home.to_path_buf();
    let name_trimmed: String = name.chars().take(120).collect();
    let updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    with_file_lock(&file, || async move {
        let mut entries = read_vault_entries(&home_path)?;
        entries.insert(
            id,
            json!({
                "protection": protection,
                "ciphertext": ciphertext,
                "name": name_trimmed,
                "updatedAt": updated_at,
            }),
        );
        write_vault_entries(&home_path, &entries)?;
        Ok::<(), ApiError>(())
    })
    .await?;
    Ok(reference)
}

pub(crate) async fn delete_secret(home: &Path, name: &str) -> ApiResult<()> {
    let reference = secret_ref_for(name);
    let id = reference.trim_start_matches(REF_PREFIX).to_string();
    let file = vault_file(home);
    let home_path = home.to_path_buf();
    with_file_lock(&file, || async move {
        let Ok(mut entries) = read_vault_entries(&home_path) else {
            return Ok(());
        };
        if entries.remove(&id).is_none() {
            return Ok(());
        }
        write_vault_entries(&home_path, &entries)
    })
    .await
}

#[allow(dead_code)]
pub(crate) async fn get_stored_secret(home: &Path, name: &str) -> ApiResult<Option<String>> {
    let reference = secret_ref_for(name);
    let id = reference.trim_start_matches(REF_PREFIX).to_string();
    let entries = read_vault_entries(home)?;
    let Some(entry) = entries.get(&id) else {
        return Ok(None);
    };
    decrypt_entry(home, entry).await.map(Some)
}

pub(crate) async fn resolve_secret(home: &Path, value: &str) -> ApiResult<String> {
    if !is_secret_ref(value) {
        return Ok(value.to_string());
    }
    let id = value.trim_start_matches(REF_PREFIX);
    if !ENTRY_ID_RE.is_match(id) {
        return Err(vault_error(
            400,
            "SECRET_STORE_INVALID_REF",
            "密钥引用格式无效",
        ));
    }
    let entries = read_vault_entries(home)?;
    let Some(entry) = entries.get(id) else {
        return Err(vault_error(
            404,
            "SECRET_STORE_MISSING",
            "密钥库中找不到引用对应的凭据",
        ));
    };
    decrypt_entry(home, entry).await
}

pub(crate) fn secret_store_status(home: &Path) -> Value {
    let file = vault_file(home).to_string_lossy().to_string();
    let protection = protection_name();
    match read_vault(home) {
        Ok(vault) => {
            let count = vault["entries"]
                .as_object()
                .map(|entries| entries.len())
                .unwrap_or(0);
            json!({"file": file, "protection": protection, "count": count})
        }
        Err(error) => json!({
            "file": file,
            "protection": protection,
            "count": 0,
            "error": error,
        }),
    }
}

pub(crate) async fn handle_status(state: &AppState, method: &Method) -> ApiResult<Value> {
    if *method != Method::GET {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let home = state.config.home.clone();
    tokio::task::spawn_blocking(move || secret_store_status(&home))
        .await
        .map_err(ApiError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_vault_status_and_counts_valid_entries() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let missing = secret_store_status(&home);
        assert_eq!(missing["count"], 0);
        assert!(missing.get("error").is_none());
        assert!(
            missing["file"]
                .as_str()
                .unwrap()
                .ends_with("secrets.vault.json")
        );
        let protection = if cfg!(windows) {
            "windows-dpapi"
        } else {
            "aes-256-gcm-file-key"
        };
        assert_eq!(missing["protection"], protection);

        let valid_id = "a".repeat(64);
        let invalid_id = "not-hex";
        fs::write(
            vault_file(&home),
            serde_json::to_vec(&json!({
                "version": 1,
                "entries": {
                    valid_id: {"protection": "aes-256-gcm-file-key", "ciphertext": "abc", "name": "n".repeat(200), "updatedAt": "2026-01-01T00:00:00Z"},
                    invalid_id: {"protection": "windows-dpapi", "ciphertext": "abc"},
                    "b".repeat(64): {"protection": "bad", "ciphertext": "abc"},
                    "c".repeat(64): {"protection": "windows-dpapi", "name": "no ciphertext"},
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let status = secret_store_status(&home);
        assert_eq!(status["count"], 1);
        assert!(status.get("error").is_none());

        fs::write(vault_file(&home), "{not json").unwrap();
        let corrupt = secret_store_status(&home);
        assert_eq!(corrupt["count"], 0);
        assert_eq!(corrupt["error"], "密钥库 JSON 已损坏");

        fs::write(
            vault_file(&home),
            serde_json::to_vec(&json!({"version": 2, "entries": {}})).unwrap(),
        )
        .unwrap();
        let wrong_version = secret_store_status(&home);
        assert_eq!(wrong_version["count"], 0);
        assert_eq!(wrong_version["error"], "密钥库格式无效");
    }

    #[test]
    fn aes_entries_roundtrip_and_reject_tampering() {
        let key = [7u8; 32];
        let ciphertext = aes_encrypt(&key, "super-secret-value").unwrap();
        assert_ne!(ciphertext, "super-secret-value");
        assert_eq!(
            aes_decrypt(&key, &ciphertext).unwrap(),
            "super-secret-value"
        );
        let mut raw = decode_base64(&ciphertext).unwrap();
        raw[30] ^= 1;
        let tampered = encode_base64(&raw);
        let error = aes_decrypt(&key, &tampered).unwrap_err();
        assert_eq!(error.status.as_u16(), 500);
        assert_eq!(error.body.code.as_deref(), Some("SECRET_STORE_CORRUPT"));
    }

    #[tokio::test]
    async fn stores_resolves_and_deletes_secret_with_stable_reference() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let reference = store_secret(&home, "api-token", "value-123").await.unwrap();
        assert_eq!(reference, secret_ref_for("api-token"));
        assert!(reference.starts_with("vault:"));
        assert_eq!(
            get_stored_secret(&home, "api-token").await.unwrap(),
            Some("value-123".to_string())
        );
        assert_eq!(
            resolve_secret(&home, &reference).await.unwrap(),
            "value-123"
        );
        assert_eq!(resolve_secret(&home, "plain").await.unwrap(), "plain");
        let bad = resolve_secret(&home, "vault:not-hex").await.unwrap_err();
        assert_eq!(bad.status.as_u16(), 400);
        assert_eq!(bad.body.code.as_deref(), Some("SECRET_STORE_INVALID_REF"));
        let missing = resolve_secret(&home, &secret_ref_for("missing"))
            .await
            .unwrap_err();
        assert_eq!(missing.status.as_u16(), 404);
        assert_eq!(missing.body.code.as_deref(), Some("SECRET_STORE_MISSING"));
        let vault_text = fs::read_to_string(vault_file(&home)).unwrap();
        assert!(!vault_text.contains("value-123"));
        delete_secret(&home, "api-token").await.unwrap();
        assert_eq!(get_stored_secret(&home, "api-token").await.unwrap(), None);
    }
}
