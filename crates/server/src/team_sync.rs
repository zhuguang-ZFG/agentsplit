//! Team sync snapshots: Ed25519-signed settings/templates over a git remote.
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use ring::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

const FORMAT: &str = "agentsplit-team-sync";
const FORMAT_VERSION: u64 = 1;
const SNAPSHOT_FILE: &str = "agentsplit-team-sync.json";
const MAX_REMOTE: usize = 1024;
const SAFE_SETTINGS: [&str; 13] = [
    "uiTheme",
    "terminalTheme",
    "terminalThemeFollowUi",
    "terminalFontSize",
    "terminalFontFamily",
    "terminalLineHeight",
    "terminalCursorStyle",
    "terminalCursorBlink",
    "terminalScrollback",
    "terminalBell",
    "confirmMultilinePaste",
    "copyOnSelect",
    "shortcuts",
];
const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

static TEAM_SYNC_ALLOWED: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9._][A-Za-z0-9._-]*$").expect("remote host"));

fn sync_error(
    status: u16,
    code: &str,
    message: impl Into<String>,
    details: Option<Value>,
) -> ApiError {
    let mut error = ApiError::new(status, code, message.into());
    if let Some(details) = details {
        error.body.details = Some(details);
    }
    error
}

fn base64_encode(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((triple >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((triple >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((triple >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(triple & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut values = Vec::with_capacity(text.len());
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        values.push(value as u32);
    }
    if values.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(values.len() / 4 * 3 + 2);
    for chunk in values.chunks(4) {
        let mut triple = 0u32;
        for (index, value) in chunk.iter().enumerate() {
            triple |= value << (18 - 6 * index);
        }
        out.push((triple >> 16) as u8);
        if chunk.len() > 2 {
            out.push((triple >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(triple as u8);
        }
    }
    Some(out)
}

fn pem_encode(label: &str, der: &[u8]) -> String {
    let encoded = base64_encode(der);
    let mut out = format!("-----BEGIN {label}-----\n");
    for chunk in encoded.as_bytes().chunks(64) {
        out.push_str(&String::from_utf8_lossy(chunk));
        out.push('\n');
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

fn pem_decode(text: &str) -> Option<Vec<u8>> {
    let mut body = String::new();
    let mut inside = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("-----BEGIN ") {
            inside = true;
            continue;
        }
        if trimmed.starts_with("-----END ") {
            break;
        }
        if inside {
            body.push_str(trimmed);
        }
    }
    base64_decode(&body)
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn js_number_text(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() <= i64::MAX as f64 {
        (value as i64).to_string()
    } else {
        value.to_string()
    }
}

fn stable_stringify(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number
            .as_f64()
            .map(js_number_text)
            .unwrap_or_else(|| number.to_string()),
        Value::String(text) => serde_json::to_string(text).unwrap_or_default(),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(stable_stringify).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(object) => {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .filter_map(|key| {
                    let value = object.get(key)?;
                    let key_json = serde_json::to_string(key).ok()?;
                    Some(format!("{key_json}:{}", stable_stringify(value)))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn canonical_remote(remote: &str) -> String {
    let raw = Path::new(remote);
    if raw.is_absolute() {
        let resolved = std::path::absolute(raw).unwrap_or_else(|_| raw.to_path_buf());
        return resolved.to_string_lossy().to_string();
    }
    let mut text = remote.trim_end_matches('/').to_string();
    if text.ends_with(".git") {
        text.truncate(text.len() - 4);
        text = text.trim_end_matches('/').to_string();
    }
    text
}

fn clean_remote(value: Option<&Value>) -> ApiResult<String> {
    let text = match value {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string().trim().to_string(),
    };
    if text.is_empty()
        || text.chars().count() > MAX_REMOTE
        || text.chars().any(|ch| (ch as u32) <= 0x1f || ch == '\u{7f}')
        || text.starts_with('-')
    {
        return Err(sync_error(
            400,
            "INVALID_REMOTE",
            "Git 远端地址不合法",
            None,
        ));
    }
    if Path::new(&text).is_absolute() {
        let raw = PathBuf::from(&text);
        let resolved = std::path::absolute(&raw).unwrap_or(raw);
        return Ok(resolved.to_string_lossy().to_string());
    }
    let url_like = ["https://", "http://", "ssh://", "git://", "file://"]
        .iter()
        .any(|prefix| text.starts_with(prefix));
    let scp_like = text
        .split_once('@')
        .and_then(|(user, rest)| {
            let (host, rest) = rest.split_once(':')?;
            Some((user, host, rest))
        })
        .is_some_and(|(user, host, _)| {
            !user.is_empty() && TEAM_SYNC_ALLOWED.is_match(user) && TEAM_SYNC_ALLOWED.is_match(host)
        });
    if url_like || scp_like {
        return Ok(text);
    }
    Err(sync_error(
        400,
        "INVALID_REMOTE",
        "Git 远端仅支持 https/ssh/git/file URL、git@host:path 或本地绝对路径",
        None,
    ))
}

fn clean_branch(value: Option<&Value>) -> ApiResult<String> {
    let raw = match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    let text = raw.trim().to_string();
    let valid = !text.is_empty()
        && text.chars().count() <= 100
        && !text.starts_with('-')
        && !text.contains("..")
        && !text.contains("//")
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "._/-".contains(ch));
    if !valid {
        return Err(sync_error(400, "INVALID_BRANCH", "分支名不合法", None));
    }
    Ok(text)
}

fn clean_layout(layout: Option<&Value>) -> Value {
    let Some(object) = layout.and_then(Value::as_object) else {
        return Value::Null;
    };
    match object.get("type").and_then(Value::as_str) {
        Some("leaf") => {
            let adapter = object
                .get("adapterId")
                .filter(|value| crate::task_execution::js_truthy(value))
                .map(|value| crate::task_execution::js_string(Some(value)).unwrap_or_default())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "shell".to_string());
            let title: String = object
                .get("title")
                .filter(|value| crate::task_execution::js_truthy(value))
                .map(|value| crate::task_execution::js_string(Some(value)).unwrap_or_default())
                .unwrap_or_default()
                .chars()
                .take(120)
                .collect();
            json!({"type": "leaf", "adapterId": adapter, "title": title})
        }
        Some("split") => {
            let dir = if object.get("dir").and_then(Value::as_str) == Some("col") {
                "col"
            } else {
                "row"
            };
            let mut out = Map::new();
            out.insert("type".into(), json!("split"));
            out.insert("dir".into(), json!(dir));
            if let Some(ratio) = object.get("ratio") {
                out.insert("ratio".into(), ratio.clone());
            }
            out.insert("a".into(), clean_layout(object.get("a")));
            out.insert("b".into(), clean_layout(object.get("b")));
            Value::Object(out)
        }
        _ => Value::Null,
    }
}

fn safe_payload(raw: &Value) -> Value {
    let payload = raw.get("payload").cloned().unwrap_or(Value::Null);
    let object = payload.as_object();
    let mut settings = Map::new();
    if let Some(settings_raw) = object
        .and_then(|object| object.get("settings"))
        .and_then(Value::as_object)
    {
        for key in SAFE_SETTINGS {
            if let Some(value) = settings_raw.get(key) {
                settings.insert(key.to_string(), value.clone());
            }
        }
    }
    let mut templates = Vec::new();
    if let Some(list) = object
        .and_then(|object| object.get("templates"))
        .and_then(Value::as_array)
    {
        for item in list {
            let name: String = item
                .get("name")
                .filter(|value| crate::task_execution::js_truthy(value))
                .map(|value| crate::task_execution::js_string(Some(value)).unwrap_or_default())
                .unwrap_or_default()
                .chars()
                .take(60)
                .collect();
            let layout = clean_layout(item.get("layout"));
            if name.is_empty() || layout.is_null() {
                continue;
            }
            let mut entry = Map::new();
            entry.insert("name".into(), json!(name));
            entry.insert("layout".into(), layout);
            for key in ["createdAt", "updatedAt"] {
                if let Some(number) = item.get(key).and_then(Value::as_f64)
                    && number.is_finite()
                    && number != 0.0
                {
                    entry.insert(key.to_string(), json!(number));
                }
            }
            templates.push(Value::Object(entry));
        }
    }
    json!({"settings": Value::Object(settings), "templates": templates})
}

fn diff_payload(local: &Value, remote: &Value) -> Value {
    let local_settings = local.get("settings").and_then(Value::as_object);
    let remote_settings = remote.get("settings").and_then(Value::as_object);
    let mut setting_changes = Vec::new();
    for key in SAFE_SETTINGS {
        let left = local_settings.and_then(|object| object.get(key));
        let right = remote_settings.and_then(|object| object.get(key));
        let left_text = left.map(stable_stringify);
        let right_text = right.map(stable_stringify);
        if left_text != right_text {
            let mut change = Map::new();
            change.insert("key".into(), json!(key));
            if let Some(value) = left {
                change.insert("local".into(), value.clone());
            }
            if let Some(value) = right {
                change.insert("remote".into(), value.clone());
            }
            setting_changes.push(Value::Object(change));
        }
    }
    let to_map = |value: &Value| -> Vec<(String, Value)> {
        value
            .get("templates")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let name = item.get("name").and_then(Value::as_str)?.to_string();
                Some((name, item.clone()))
            })
            .collect()
    };
    let local_templates = to_map(local);
    let remote_templates = to_map(remote);
    let local_names: Vec<&String> = local_templates.iter().map(|(name, _)| name).collect();
    let remote_names: Vec<&String> = remote_templates.iter().map(|(name, _)| name).collect();
    let added: Vec<String> = remote_names
        .iter()
        .filter(|name| !local_names.contains(name))
        .map(|name| (*name).clone())
        .collect();
    let removed: Vec<String> = local_names
        .iter()
        .filter(|name| !remote_names.contains(name))
        .map(|name| (*name).clone())
        .collect();
    let mut changed = Vec::new();
    for name in &remote_names {
        let Some((_, remote_item)) = remote_templates.iter().find(|(key, _)| key == *name) else {
            continue;
        };
        if let Some((_, local_item)) = local_templates.iter().find(|(key, _)| key == *name) {
            let left = local_item.get("layout").map(stable_stringify);
            let right = remote_item.get("layout").map(stable_stringify);
            if left != right {
                changed.push((*name).clone());
            }
        }
    }
    json!({
        "settings": setting_changes,
        "templates": {
            "added": added,
            "removed": removed,
            "changed": changed,
        },
        "totalRemoteTemplates": remote_templates.len(),
    })
}

struct SyncKeyPair {
    public_key: String,
    private_key: String,
    fingerprint: String,
}

fn load_or_create_key_pair(config_dir: &Path) -> ApiResult<SyncKeyPair> {
    let file = config_dir.join("team-sync-key.json");
    let read_existing = || -> ApiResult<Option<SyncKeyPair>> {
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(sync_error(500, "TEAM_SYNC_FAILED", error.to_string(), None));
            }
        };
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|_| sync_error(500, "TEAM_SYNC_KEY_CORRUPT", "团队同步密钥文件损坏", None))?;
        let valid = parsed.get("version").and_then(Value::as_u64) == Some(1);
        let public_key = parsed
            .get("publicKeyPem")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let private_key = parsed
            .get("privateKeyPem")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        match (valid, public_key, private_key) {
            (true, Some(public_key), Some(private_key)) => {
                let fingerprint = sha256_hex(&public_key)[..32].to_string();
                Ok(Some(SyncKeyPair {
                    public_key,
                    private_key,
                    fingerprint,
                }))
            }
            _ => Err(sync_error(
                500,
                "TEAM_SYNC_KEY_CORRUPT",
                "团队同步密钥文件损坏",
                None,
            )),
        }
    };
    if let Some(existing) = read_existing()? {
        return Ok(existing);
    }
    let rng = ring::rand::SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng)
        .map_err(|_| sync_error(500, "TEAM_SYNC_FAILED", "无法生成团队同步密钥", None))?;
    let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref())
        .map_err(|_| sync_error(500, "TEAM_SYNC_FAILED", "无法生成团队同步密钥", None))?;
    let mut spki = ED25519_SPKI_PREFIX.to_vec();
    spki.extend_from_slice(pair.public_key().as_ref());
    let public_key = pem_encode("PUBLIC KEY", &spki);
    let private_key = pem_encode("PRIVATE KEY", pkcs8.as_ref());
    let fingerprint = sha256_hex(&public_key)[..32].to_string();
    std::fs::create_dir_all(config_dir)
        .map_err(|error| sync_error(500, "TEAM_SYNC_FAILED", error.to_string(), None))?;
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "version": 1,
            "publicKeyPem": public_key,
            "privateKeyPem": private_key,
        }))
        .unwrap_or_default()
    );
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&file) {
        Ok(mut handle) => {
            use std::io::Write;
            let _ = handle.write_all(body.as_bytes());
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if let Some(existing) = read_existing()? {
                return Ok(existing);
            }
        }
        Err(error) => {
            return Err(sync_error(500, "TEAM_SYNC_FAILED", error.to_string(), None));
        }
    }
    Ok(SyncKeyPair {
        public_key,
        private_key,
        fingerprint,
    })
}

fn sign_payload(body: &str, private_key_pem: &str) -> ApiResult<String> {
    let der = pem_decode(private_key_pem)
        .ok_or_else(|| sync_error(500, "TEAM_SYNC_FAILED", "无法解析团队同步私钥", None))?;
    let pair = Ed25519KeyPair::from_pkcs8(&der)
        .map_err(|_| sync_error(500, "TEAM_SYNC_FAILED", "无法解析团队同步私钥", None))?;
    Ok(base64_encode(pair.sign(body.as_bytes()).as_ref()))
}

fn verify_signature(body: &str, public_key_pem: &str, signature_b64: &str) -> bool {
    let Some(der) = pem_decode(public_key_pem) else {
        return false;
    };
    if der.len() != 44 || der[..12] != ED25519_SPKI_PREFIX {
        return false;
    }
    let Some(signature) = base64_decode(signature_b64) else {
        return false;
    };
    UnparsedPublicKey::new(&ED25519, &der[12..])
        .verify(body.as_bytes(), &signature)
        .is_ok()
}

struct VerifiedSnapshot {
    payload: Value,
    fingerprint: String,
    checksum: String,
    signer_public_key: String,
}

fn verify_snapshot(raw: &Value) -> ApiResult<VerifiedSnapshot> {
    let object = raw.as_object().ok_or_else(|| {
        sync_error(
            422,
            "SNAPSHOT_INVALID",
            "不是有效的 AgentSplit 团队同步快照",
            None,
        )
    })?;
    if object.get("format").and_then(Value::as_str) != Some(FORMAT)
        || object.get("version").and_then(Value::as_u64) != Some(FORMAT_VERSION)
    {
        return Err(sync_error(
            422,
            "SNAPSHOT_INVALID",
            "不是有效的 AgentSplit 团队同步快照",
            None,
        ));
    }
    let payload = object.get("payload").filter(|value| value.is_object());
    let checksum = object.get("checksum").and_then(Value::as_str);
    let public_key = object.get("publicKey").and_then(Value::as_str);
    let signature = object.get("signature").and_then(Value::as_str);
    let (Some(payload), Some(checksum), Some(public_key), Some(signature)) =
        (payload, checksum, public_key, signature)
    else {
        return Err(sync_error(
            422,
            "SNAPSHOT_INVALID",
            "快照缺少完整性字段",
            None,
        ));
    };
    let body = stable_stringify(payload);
    if sha256_hex(&body) != checksum {
        return Err(sync_error(
            422,
            "SNAPSHOT_CHECKSUM_MISMATCH",
            "快照校验和不匹配，内容可能被修改",
            None,
        ));
    }
    if !verify_signature(&body, public_key, signature) {
        return Err(sync_error(
            422,
            "SNAPSHOT_SIGNATURE_INVALID",
            "快照签名校验失败",
            None,
        ));
    }
    Ok(VerifiedSnapshot {
        payload: payload.clone(),
        fingerprint: sha256_hex(public_key)[..32].to_string(),
        checksum: checksum.to_string(),
        signer_public_key: public_key.to_string(),
    })
}

fn trust_file(config_dir: &Path) -> PathBuf {
    config_dir.join("team-sync-trust.json")
}

fn read_trust(config_dir: &Path) -> ApiResult<Value> {
    let file = trust_file(config_dir);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"trusted": []}));
        }
        Err(error) => return Err(sync_error(500, "TEAM_SYNC_FAILED", error.to_string(), None)),
    };
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| sync_error(500, "TEAM_SYNC_FAILED", "团队同步信任文件结构不合法", None))?;
    let trusted = parsed
        .get("trusted")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| sync_error(500, "TEAM_SYNC_FAILED", "团队同步信任文件结构不合法", None))?;
    Ok(json!({"trusted": trusted}))
}

fn write_trust(config_dir: &Path, trusted: &[Value]) -> ApiResult<()> {
    let file = trust_file(config_dir);
    let text = serde_json::to_string_pretty(&json!({"trusted": trusted})).unwrap_or_default();
    let tmp = config_dir.join(format!(
        "team-sync-trust.json.tmp-{}-{}",
        std::process::id(),
        crate::processes::now_ms()
    ));
    std::fs::write(&tmp, format!("{text}\n"))
        .and_then(|_| std::fs::rename(&tmp, &file))
        .map_err(|error| sync_error(500, "TEAM_SYNC_FAILED", error.to_string(), None))
}

fn is_trusted(config_dir: &Path, remote: &str, branch: &str, fingerprint: &str) -> bool {
    let Ok(data) = read_trust(config_dir) else {
        return false;
    };
    let key = canonical_remote(remote);
    data.get("trusted")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|item| {
            item.get("fingerprint").and_then(Value::as_str) == Some(fingerprint)
                && item.get("branch").and_then(Value::as_str) == Some(branch)
                && item
                    .get("remote")
                    .and_then(Value::as_str)
                    .map(canonical_remote)
                    .as_deref()
                    == Some(key.as_str())
        })
}

fn remember_trust(
    config_dir: &Path,
    remote: &str,
    branch: &str,
    fingerprint: &str,
) -> ApiResult<()> {
    let data = read_trust(config_dir)?;
    let mut trusted = data
        .get("trusted")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let key = canonical_remote(remote);
    let exists = trusted.iter().any(|item| {
        item.get("fingerprint").and_then(Value::as_str) == Some(fingerprint)
            && item.get("branch").and_then(Value::as_str) == Some(branch)
            && item
                .get("remote")
                .and_then(Value::as_str)
                .map(canonical_remote)
                .as_deref()
                == Some(key.as_str())
    });
    if !exists {
        trusted.push(json!({
            "remote": key,
            "branch": branch,
            "fingerprint": fingerprint,
            "at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        }));
        if trusted.len() > 100 {
            trusted = trusted.split_off(trusted.len() - 100);
        }
        write_trust(config_dir, &trusted)?;
    }
    Ok(())
}

fn cache_dir(config_dir: &Path, remote: &str) -> PathBuf {
    config_dir
        .join("team-sync")
        .join(&sha256_hex(&canonical_remote(remote))[..20])
}

static QUEUE_LOCKS: LazyLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn queue_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut locks = QUEUE_LOCKS.lock().unwrap();
    locks
        .entry(key.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn git_program() -> String {
    std::env::var("AGENTSPLIT_GIT")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "git".to_string())
}

struct GitResult {
    ok: bool,
    stdout: String,
    stderr: String,
    message: String,
}

async fn git(cwd: &Path, args: &[&str], timeout_seconds: u64) -> GitResult {
    let args: Vec<String> = args.iter().map(|value| (*value).to_string()).collect();
    match crate::process::capture(&git_program(), &args, cwd, None, timeout_seconds).await {
        Ok(captured) => GitResult {
            ok: captured.code == 0,
            stdout: captured.stdout,
            stderr: captured.stderr,
            message: if captured.code == 0 {
                String::new()
            } else {
                format!("git exited with code {}", captured.code)
            },
        },
        Err(error) => GitResult {
            ok: false,
            stdout: String::new(),
            stderr: String::new(),
            message: error.body.error,
        },
    }
}

fn git_error_detail(result: &GitResult) -> String {
    let stderr = result.stderr.trim();
    if !stderr.is_empty() {
        stderr.to_string()
    } else if !result.message.is_empty() {
        result.message.clone()
    } else {
        result.stdout.trim().to_string()
    }
}

async fn ensure_repo(config_dir: &Path, remote: &str) -> ApiResult<(PathBuf, GitResult)> {
    let dir = cache_dir(config_dir, remote);
    let cloned = dir.exists();
    if let Some(parent) = dir.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if !cloned {
        let parent = dir.parent().unwrap_or(config_dir);
        let target = dir.to_string_lossy().to_string();
        let result = git(
            parent,
            &["clone", "--no-checkout", "--", remote, &target],
            120,
        )
        .await;
        if !result.ok {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
            let init = git(&dir, &["init"], 30).await;
            if !init.ok {
                return Err(sync_error(
                    502,
                    "GIT_FAILED",
                    format!("无法初始化同步缓存：{}", git_error_detail(&init)),
                    None,
                ));
            }
            let added = git(&dir, &["remote", "add", "origin", remote], 30).await;
            if !added.ok {
                return Err(sync_error(
                    502,
                    "GIT_FAILED",
                    format!("无法设置同步远端：{}", git_error_detail(&added)),
                    None,
                ));
            }
        }
    }
    let fetched = git(&dir, &["fetch", "--prune", "origin"], 120).await;
    Ok((dir, fetched))
}

async fn ensure_branch(repo_dir: &Path, branch: &str, create: bool) -> ApiResult<bool> {
    let remote_ref = format!("refs/remotes/origin/{branch}");
    let rev = git(repo_dir, &["rev-parse", "--verify", &remote_ref], 30).await;
    if rev.ok {
        let checkout = git(
            repo_dir,
            &["checkout", "-B", branch, &format!("origin/{branch}")],
            30,
        )
        .await;
        if !checkout.ok {
            return Err(sync_error(
                502,
                "GIT_FAILED",
                format!("无法检出分支 {branch}：{}", git_error_detail(&checkout)),
                None,
            ));
        }
        return Ok(true);
    }
    if !create {
        return Ok(false);
    }
    let orphan = git(repo_dir, &["checkout", "--orphan", branch], 30).await;
    if !orphan.ok {
        return Err(sync_error(
            502,
            "GIT_FAILED",
            format!("无法创建分支 {branch}：{}", git_error_detail(&orphan)),
            None,
        ));
    }
    let cleaned = git(repo_dir, &["rm", "-rf", "--ignore-unmatch", "."], 30).await;
    if !cleaned.ok {
        return Err(sync_error(
            502,
            "GIT_FAILED",
            format!("无法清理同步缓存分支：{}", git_error_detail(&cleaned)),
            None,
        ));
    }
    Ok(false)
}

struct RemoteSnapshot {
    snapshot: Value,
    verified: VerifiedSnapshot,
}

async fn fetch_remote_snapshot(
    config_dir: &Path,
    remote: &str,
    branch: &str,
) -> ApiResult<RemoteSnapshot> {
    let (dir, fetched) = ensure_repo(config_dir, remote).await?;
    if !fetched.ok {
        let ref_name = format!("refs/remotes/origin/{branch}");
        let reference = git(&dir, &["rev-parse", "--verify", &ref_name], 30).await;
        if !reference.ok {
            return Err(sync_error(
                502,
                "GIT_FETCH_FAILED",
                format!("无法获取远端分支 {branch}：{}", git_error_detail(&fetched)),
                None,
            ));
        }
    }
    let _ = ensure_branch(&dir, branch, false).await?;
    let spec = format!("origin/{branch}:{SNAPSHOT_FILE}");
    let shown = git(&dir, &["show", &spec], 30).await;
    if !shown.ok {
        return Err(sync_error(
            404,
            "SNAPSHOT_NOT_FOUND",
            format!("远端分支 {branch} 没有 {SNAPSHOT_FILE}"),
            None,
        ));
    }
    let snapshot: Value = serde_json::from_str(&shown.stdout)
        .map_err(|_| sync_error(422, "SNAPSHOT_INVALID", "远端快照不是合法 JSON", None))?;
    let verified = verify_snapshot(&snapshot)?;
    Ok(RemoteSnapshot { snapshot, verified })
}

async fn collect_local_snapshot(state: &AppState) -> ApiResult<Value> {
    let defaults: Value =
        serde_json::from_str(include_str!("../data/settings.json")).unwrap_or_else(|_| json!({}));
    let stored = state.read_store("settings.json", defaults).await?;
    let normalized = crate::settings::normalize_settings(&stored);
    let mut settings = Map::new();
    for key in SAFE_SETTINGS {
        if let Some(value) = normalized.get(key) {
            settings.insert(key.to_string(), value.clone());
        }
    }
    let templates_file = state.config.home.join("templates.json");
    let templates: Vec<Value> = crate::routes::templates::list_templates(templates_file, 32)?
        .into_iter()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?.to_string();
            let layout = clean_layout(item.get("layout"));
            if name.is_empty() || layout.is_null() {
                return None;
            }
            Some(json!({"name": name, "layout": layout}))
        })
        .collect();
    Ok(json!({
        "version": FORMAT_VERSION,
        "exportedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "settings": Value::Object(settings),
        "templates": templates,
    }))
}

async fn route_status(state: &AppState) -> ApiResult<Value> {
    let pair = load_or_create_key_pair(&state.config.home)?;
    let data = read_trust(&state.config.home)?;
    Ok(json!({
        "keyFingerprint": pair.fingerprint,
        "publicKey": pair.public_key,
        "trusted": data.get("trusted").cloned().unwrap_or_else(|| json!([])),
    }))
}

async fn route_preview(state: &AppState, body: &Value) -> ApiResult<Value> {
    let remote = clean_remote(body.get("remote"))?;
    let branch_value = body
        .get("branch")
        .filter(|value| crate::task_execution::js_truthy(value));
    let branch = if branch_value.is_none() {
        "main".to_string()
    } else {
        clean_branch(branch_value)?
    };
    let lock = queue_lock(&cache_dir(&state.config.home, &remote).to_string_lossy());
    let _guard = lock.lock().await;
    let remote_snapshot = fetch_remote_snapshot(&state.config.home, &remote, &branch).await?;
    let payload = safe_payload(&Value::Object({
        let mut map = Map::new();
        map.insert("payload".into(), remote_snapshot.verified.payload.clone());
        map
    }));
    let local = collect_local_snapshot(state).await?;
    let trusted = is_trusted(
        &state.config.home,
        &remote,
        &branch,
        &remote_snapshot.verified.fingerprint,
    );
    Ok(json!({
        "ok": true,
        "remote": remote,
        "branch": branch,
        "trusted": trusted,
        "fingerprint": remote_snapshot.verified.fingerprint,
        "checksum": remote_snapshot.verified.checksum,
        "signatureOk": true,
        "diff": diff_payload(&local, &payload),
        "payload": payload,
        "signerPublicKey": remote_snapshot.verified.signer_public_key,
        "exportedAt": remote_snapshot.snapshot.get("payload").and_then(|value| value.get("exportedAt")).cloned().unwrap_or_else(|| json!("")),
    }))
}

async fn route_import(state: &AppState, body: &Value) -> ApiResult<Value> {
    let remote = clean_remote(body.get("remote"))?;
    let branch_value = body
        .get("branch")
        .filter(|value| crate::task_execution::js_truthy(value));
    let branch = if branch_value.is_none() {
        "main".to_string()
    } else {
        clean_branch(branch_value)?
    };
    if body.get("confirm") != Some(&Value::Bool(true)) {
        return Err(sync_error(
            400,
            "CONFIRM_REQUIRED",
            "导入团队配置需要显式 confirm=true",
            None,
        ));
    }
    let lock = queue_lock(&cache_dir(&state.config.home, &remote).to_string_lossy());
    let _guard = lock.lock().await;
    let remote_snapshot = fetch_remote_snapshot(&state.config.home, &remote, &branch).await?;
    let fingerprint = remote_snapshot.verified.fingerprint.clone();
    let trusted = is_trusted(&state.config.home, &remote, &branch, &fingerprint);
    if !trusted {
        let supplied = body
            .get("trustFingerprint")
            .and_then(Value::as_str)
            .unwrap_or("");
        if supplied != fingerprint {
            return Err(sync_error(
                409,
                "TRUST_REQUIRED",
                "签名公钥尚未受信任，请在预览后提交 trustFingerprint 确认",
                Some(json!({
                    "fingerprint": fingerprint,
                    "publicKey": remote_snapshot.verified.signer_public_key,
                })),
            ));
        }
        remember_trust(&state.config.home, &remote, &branch, &fingerprint)?;
    }
    let payload = safe_payload(&Value::Object({
        let mut map = Map::new();
        map.insert("payload".into(), remote_snapshot.verified.payload.clone());
        map
    }));
    let settings = payload
        .get("settings")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let settings_keys: Vec<String> = settings
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    if !settings_keys.is_empty() {
        let patch = settings.clone();
        let defaults: Value = serde_json::from_str(include_str!("../data/settings.json"))
            .unwrap_or_else(|_| json!({}));
        let patch_for_store = patch.clone();
        state
            .update_store("settings.json", defaults, move |value| {
                let current = crate::settings::normalize_settings(&value);
                let mut merged = current.as_object().cloned().unwrap_or_default();
                if let Some(patch_object) = patch_for_store.as_object() {
                    for (key, value) in patch_object {
                        merged.insert(key.clone(), value.clone());
                    }
                }
                Ok(crate::settings::normalize_settings(&Value::Object(merged)))
            })
            .await?;
    }
    let templates = payload
        .get("templates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let replace_mode = body.get("mode").and_then(Value::as_str) == Some("replace");
    let template_result = if !templates.is_empty() || replace_mode {
        let file = state.config.home.join("templates.json");
        let now = chrono::Utc::now().timestamp_millis();
        crate::routes::templates::import_templates(
            file,
            &templates,
            if replace_mode { "replace" } else { "merge" },
            now,
        )?
    } else {
        json!({"added": 0, "updated": 0, "total": 0})
    };
    let warnings: Vec<&str> = if settings
        .get("shortcuts")
        .is_some_and(crate::task_execution::js_truthy)
    {
        vec!["快捷键配置已按安全白名单导入"]
    } else {
        Vec::new()
    };
    Ok(json!({
        "ok": true,
        "remote": remote,
        "branch": branch,
        "fingerprint": fingerprint,
        "settingsKeys": settings_keys,
        "templates": template_result,
        "warnings": warnings,
    }))
}

async fn route_publish(state: &AppState, body: &Value) -> ApiResult<Value> {
    let remote = clean_remote(body.get("remote"))?;
    let branch_value = body
        .get("branch")
        .filter(|value| crate::task_execution::js_truthy(value));
    let branch = if branch_value.is_none() {
        "main".to_string()
    } else {
        clean_branch(branch_value)?
    };
    if body.get("confirm") != Some(&Value::Bool(true)) {
        return Err(sync_error(
            400,
            "CONFIRM_REQUIRED",
            "发布团队快照需要显式 confirm=true",
            None,
        ));
    }
    let push = body.get("push") == Some(&Value::Bool(true));
    let lock = queue_lock(&cache_dir(&state.config.home, &remote).to_string_lossy());
    let _guard = lock.lock().await;
    let pair = load_or_create_key_pair(&state.config.home)?;
    let payload = collect_local_snapshot(state).await?;
    let body_text = stable_stringify(&payload);
    let checksum = sha256_hex(&body_text);
    let signature = sign_payload(&body_text, &pair.private_key)?;
    let envelope = json!({
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "payload": payload,
        "checksum": checksum,
        "publicKey": pair.public_key,
        "signature": signature,
    });
    let (dir, fetched) = ensure_repo(&state.config.home, &remote).await?;
    if !fetched.ok {
        let ref_name = format!("refs/remotes/origin/{branch}");
        let reference = git(&dir, &["rev-parse", "--verify", &ref_name], 30).await;
        if !reference.ok {
            return Err(sync_error(
                502,
                "GIT_FETCH_FAILED",
                format!("无法访问远端：{}", git_error_detail(&fetched)),
                None,
            ));
        }
    }
    let _ = ensure_branch(&dir, &branch, true).await?;
    let snapshot_path = dir.join(SNAPSHOT_FILE);
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&envelope).unwrap_or_default()
    );
    std::fs::write(&snapshot_path, text)
        .map_err(|error| sync_error(500, "TEAM_SYNC_FAILED", error.to_string(), None))?;
    let added = git(&dir, &["add", "--", SNAPSHOT_FILE], 30).await;
    if !added.ok {
        return Err(sync_error(
            502,
            "GIT_FAILED",
            format!("暂存快照失败：{}", git_error_detail(&added)),
            None,
        ));
    }
    let diff = git(&dir, &["diff", "--cached", "--quiet"], 30).await;
    let mut committed = false;
    let commit;
    if diff.ok {
        commit = git(&dir, &["rev-parse", "HEAD"], 30)
            .await
            .stdout
            .trim()
            .to_string();
    } else {
        let raw_message = body
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Update AgentSplit team snapshot")
            .trim()
            .chars()
            .take(200)
            .collect::<String>();
        let message = if raw_message.is_empty() {
            "Update AgentSplit team snapshot".to_string()
        } else {
            raw_message
        };
        let commit_result = git(
            &dir,
            &[
                "-c",
                "user.name=AgentSplit",
                "-c",
                "user.email=agentsplit@local",
                "commit",
                "-m",
                &message,
            ],
            30,
        )
        .await;
        if !commit_result.ok {
            return Err(sync_error(
                502,
                "GIT_COMMIT_FAILED",
                format!("提交快照失败：{}", git_error_detail(&commit_result)),
                None,
            ));
        }
        committed = true;
        commit = git(&dir, &["rev-parse", "HEAD"], 30)
            .await
            .stdout
            .trim()
            .to_string();
    }
    let mut pushed = false;
    if push {
        let push_result = git(&dir, &["push", "-u", "origin", &branch], 120).await;
        if !push_result.ok {
            return Err(sync_error(
                502,
                "GIT_PUSH_FAILED",
                format!("推送团队快照失败：{}", git_error_detail(&push_result)),
                None,
            ));
        }
        pushed = true;
    }
    Ok(json!({
        "ok": true,
        "remote": remote,
        "branch": branch,
        "commit": commit,
        "committed": committed,
        "pushed": pushed,
        "checksum": checksum,
        "fingerprint": pair.fingerprint,
    }))
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Value>> {
    let result = match path {
        "/api/team-sync/status" => {
            if method != Method::GET {
                Err(sync_error(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "不支持的请求方法",
                    None,
                ))
            } else {
                route_status(state).await
            }
        }
        "/api/team-sync/preview" => {
            if method != Method::POST {
                Err(sync_error(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "不支持的请求方法",
                    None,
                ))
            } else {
                route_preview(state, body).await
            }
        }
        "/api/team-sync/import" => {
            if method != Method::POST {
                Err(sync_error(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "不支持的请求方法",
                    None,
                ))
            } else {
                route_import(state, body).await
            }
        }
        "/api/team-sync/publish" => {
            if method != Method::POST {
                Err(sync_error(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "不支持的请求方法",
                    None,
                ))
            } else {
                route_publish(state, body).await
            }
        }
        _ => return None,
    };
    Some(result)
}
